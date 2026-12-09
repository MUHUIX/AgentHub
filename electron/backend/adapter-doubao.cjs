/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-08
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 豆包工作（Doubao，内部名 samantha）数据源适配器 —— 纯本地监听，完全不依赖账号
//
// 数据源（只读本地磁盘，零网络、零 Cookie、零反代）：
//   1) 会话轨迹  <UD>\.doubao\agent_mode\workspace\.sessions\<conv>\agents\<agent>\system\trajectory.jsonl
//        每行一条 {role,content,tool_calls,tool_call_id,image_link_list}，5 字段，无 timestamp/无 model/无 usage。
//   2) 任务指派  同目录 assignment.md：逐 turn 的 [ISO8601(UTC)] 时间戳 → 给会话记录打时间。
//   3) 当前模型  <UD>\Preferences → default_active_model_web_v3_value：按场景存的 current_model_item_key（可能是 0=自动）。
//   4) 模型目录  <UD>\Preferences 内嵌 / saman_shell_persistent_storage_v1：model_item_key → 展示名。
//
// 能拿到：模型调用次数、工具调用次数（精确）；token（估算）；会话时长/逐 turn 时间；模型（尽力推断）。
// 拿不到：官方 token 真值（豆包全域不落 token，已 1.9GB 实测）、真实点数（要账号）、缓存命中拆分（恒 0 → 自动归「缓存不可得」显「-」）。
//
// 【口径】credits 恒 null（纯本地拿不到点数，绝不填 0 造假）；cacheRead/Creation 恒 0 → db.noCacheSources() 自动判不可得。
// 【隐私】不落任何原文（content/工具参数/需求正文/图片链接），只落计数与长度估算；sessionId 用 conv 号。
// 【时区】assignment.md 的时间戳是 UTC（带 Z），必须 Date.parse 当 UTC 解析；解析失败回落 mtime，绝不留 0/undefined（否则被同步引擎静默丢弃）。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const ID = "doubao";
const NAME = "豆包工作";
const PROVIDER = "Doubao";

// 固定开销基线 B（每轮 system+tools+skills 重发，本地拿不到全文）。默认 34000，可被配置覆盖。
const DEFAULT_BASE = 34000;
// 取不到具体模型时的兜底展示（用户可配）：默认「豆包·自动」，诚实表示"本地无法确定具体模型"
const DEFAULT_MODEL = "doubao/auto";

function localAppData() {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
}
/** 候选豆包数据根（真实是 Doubao，历史/别处可能 DoubaoWork；再加环境变量覆盖，自测可用）。 */
function dataDirCandidates() {
  const arr = [];
  const env = (process.env.DOUBAO_DATA_DIR || "").trim();
  if (env) arr.push(env);
  arr.push(path.join(localAppData(), "Doubao", "User Data", "Default"));
  arr.push(path.join(localAppData(), "DoubaoWork", "User Data", "Default"));
  return arr;
}
function sessionsRoot(dir) {
  return path.join(dir || "", ".doubao", "agent_mode", "workspace", ".sessions");
}
function detect() {
  for (const c of dataDirCandidates()) {
    try {
      if (c && fs.existsSync(sessionsRoot(c))) return c;
    } catch { /* 忽略单个候选探测异常 */ }
  }
  // 没有 .sessions 也允许命中"装过豆包"的更强特征：Local State 存在（这样 detect 不至于因清理会话而误判未安装）
  for (const c of dataDirCandidates()) {
    try { if (c && fs.existsSync(path.join(c, "Local State"))) return c; } catch { /* 忽略 */ }
  }
  return null;
}
function validate(dir) {
  try { return !!(dir && fs.existsSync(dir)); } catch { return false; }
}
/** 设备标识：Local State 的 aha.device.device_id（仅哈希，不外泄原值）；缺失退数据目录哈希。 */
function getDeviceId(dir) {
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(dir || detect() || "", "Local State"), "utf8"));
    const dev = String((ls && ls.aha && ls.aha.device && ls.aha.device.device_id) || "").trim();
    if (dev) return crypto.createHash("sha256").update("doubao:" + dev).digest("hex").slice(0, 16);
  } catch { /* 回落 */ }
  try { return crypto.createHash("sha256").update(dir || "doubao").digest("hex").slice(0, 16); } catch { return "doubao-dev"; }
}

// ===== token 估算 =====
function estTokens(s) {
  let cjk = 0, other = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) ||
        (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x20000 && c <= 0x2fa1f)) cjk++;
    else other++;
  }
  return cjk + Math.round(other / 4);
}
function contentText(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : p && (p.text || p.content) ? String(p.text || p.content) : JSON.stringify(p))).join("");
  if (c == null) return "";
  try { return JSON.stringify(c); } catch { return ""; }
}

// ===== 模型推断（含"上次退出模型未切换"场景）=====
function readModelDir(dir) {
  // 从 Preferences 内嵌目录建 model_item_key → 展示名（多层转义，宽松匹配；文件是 UTF-8，中文模型名如"豆包 2.1 Lite"须按 utf8 读）
  const map = {};
  try {
    const raw = fs.readFileSync(path.join(dir, "Preferences"), "utf8");
    for (const m of raw.matchAll(/model_item_key\\*"\s*:\s*\\*"([a-z0-9._-]{4,60})\\*"[^{}]{0,120}?"name\\*"\s*:\s*\\*"([^"\\]{2,30})/g)) map[m[1]] = m[2];
  } catch { /* 读不到就空表 */ }
  return map;
}
function readCurrentModelKey(dir) {
  // 只取 current_model_item_key（last 是历史槽位，会误导"上次退出模型"判断）。
  // 具体模型 key 判定：命中人设/厂商前缀才算；"0"/"memory"/纯数字槽位一律视为服务端自动选路 → auto。
  try {
    const raw = fs.readFileSync(path.join(dir, "Preferences"), "utf8");
    const at = raw.indexOf("default_active_model_web_v3_value");
    if (at < 0) return "";
    let seg = raw.slice(at, at + 500).replace(/\\\\+/g, "\\").replace(/\\"/g, '"');
    const cands = [];
    for (const m of seg.matchAll(/current_model_item_key"\s*:\s*"([^"]{1,60})"/g)) cands.push(m[1]);
    const concrete = cands.find((k) => /^(person-|doubao|deepseek|glm|kimi|qwen|hy|hunyuan|mimo|step|seed|dola)[a-z0-9.\-]*$/i.test(k));
    if (concrete) return concrete;
    return cands.some((k) => k && k !== "0" && k !== "memory") ? "auto" : (cands.includes("0") || cands.includes("memory") ? "auto" : "");
  } catch { return ""; }
}
/** 推断模型展示名；concrete 命中→目录名；auto/无信号→上次记忆或兜底。记住本次具体模型供"未切换"场景。 */
function inferModel(dir, index, now) {
  const dmap = readModelDir(dir);
  const cur = readCurrentModelKey(dir);
  let modelId = "", source = "";
  if (cur && cur !== "auto") {
    modelId = dmap[cur] ? String(dmap[cur]).trim() : normModelName(cur);
    source = "current";
    if (index) index.lastModel = { modelId, at: now };     // 记住这次用的具体模型（下次自动选路时沿用）
  } else {
    const last = index && index.lastModel && index.lastModel.modelId;
    if (last) { modelId = last; source = "last-session"; } // "默认=上次退出模型、没切换" 场景
    else { modelId = DEFAULT_MODEL; source = "default"; }
  }
  return { modelId, source };
}
function normModelName(s) {
  const clean = String(s || "").trim().toLowerCase().replace(/[^a-z0-9._/-]+/g, "");
  return clean || DEFAULT_MODEL;
}

// ===== 会话发现与增量解析（offset 索引，append-only 文件天然稳定）=====
function listTrajectories(dir) {
  const root = sessionsRoot(dir);
  const out = [];
  if (!fs.existsSync(root)) return out;
  let convs = [];
  try { convs = fs.readdirSync(root); } catch { return out; }
  for (const conv of convs) {
    const agRoot = path.join(root, conv, "agents");
    let agents = [];
    try { agents = fs.readdirSync(agRoot); } catch { continue; }
    for (const ag of agRoot ? agents : []) {
      const sys = path.join(agRoot, ag, "system");
      const tf = path.join(sys, "trajectory.jsonl");
      if (!fs.existsSync(tf)) continue;
      const af = path.join(sys, "assignment.md");
      out.push({ conv, agent: ag, tf, af });
    }
  }
  return out;
}
function parseTurns(af) {
  const ts = [];
  try {
    const t = fs.readFileSync(af, "utf8");
    for (const m of t.matchAll(/##\s*\[([0-9T:\-+.Z]{10,40})\]/g)) { const v = Date.parse(m[1]); if (Number.isFinite(v)) ts.push(v); }
  } catch { /* 无 assignment 不阻断 */ }
  return ts;
}
function tailLines(tf, fromOffset) {
  // 从 fromOffset 起流式读新增字节，按完整行返回 [{obj, lineIndexBase}]，并返回新 offset
  let fd;
  try {
    fd = fs.openSync(tf, "r");
    const size = fs.fstatSync(fd).size;
    if (size < fromOffset) return { objs: [], newOffset: 0 };            // 文件被轮转/截断：从头来
    const len = size - fromOffset;
    if (len <= 0) return { objs: [], newOffset: fromOffset };
    const cap = Math.min(len, 32 * 1024 * 1024);
    const buf = Buffer.alloc(cap);
    const got = fs.readSync(fd, buf, 0, cap, fromOffset);
    const text = buf.subarray(0, got).toString("utf8");
    const endsNl = text.endsWith("\n");
    const lastNl = text.lastIndexOf("\n");
    // 只消费到最后一个完整换行；半行留待下次（避免把退出瞬间的半行当记录）
    const consumed = endsNl ? got : (lastNl < 0 ? 0 : lastNl + 1);
    const complete = endsNl ? text : text.slice(0, lastNl < 0 ? 0 : lastNl + 1);
    const objs = [];
    for (const line of complete.split("\n")) { const s = line.trim(); if (!s) continue; try { objs.push(JSON.parse(s)); } catch { /* 跳过坏行 */ } }
    return { objs, newOffset: fromOffset + consumed };
  } catch {
    return { objs: [], newOffset: fromOffset };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 忽略 */ }
  }
}

/**
 * 增量抽取会话流水（被 sync.cjs 的 collectDoubaoSessions 调用）。
 * index = { files:{ rel:[bytes,offset,linesSeen] }, lastModel:{modelId,at} }
 * 返回 { records, settledFiles }（settledFiles=rel→[bytes,offset,linesSeen]，仅成功消费的文件记账）。
 */
function extractSessions(dir, deviceId, deviceName, index, opts) {
  void opts;
  const prev = (index && index.files) || {};
  const workIdx = { files: Object.assign({}, prev), lastModel: (index && index.lastModel) || null };
  const out = [];
  const settledFiles = new Map();
  for (const { conv, agent, tf, af } of listTrajectories(dir)) {
    let st; try { st = fs.statSync(tf); } catch { continue; }
    const rel = path.relative(sessionsRoot(dir), tf).replace(/\\/g, "/");
    const cur = workIdx.files[rel] || [0, 0, 0, 0];   // [bytes, offset, linesSeen, turnCursor]
    const rotated = st.size < cur[0];                  // 文件变小 = 被轮转/清空重建
    const startOffset = rotated ? 0 : cur[1];
    const { objs, newOffset } = tailLines(tf, startOffset);
    const turns = parseTurns(af);
    const model = inferModel(dir, workIdx, st.mtimeMs);
    let pendingInput = 0;                 // 本轮相对上次新增的输入（净上下文，不含重发历史，避免全局总量爆炸）
    let turnCursor = rotated ? 0 : (cur[3] || 0); // 轮转后从头计数，turn 序号归零
    for (const o of objs) {
      const role = o && o.role;
      const t = estTokens(contentText(o && o && o.content));
      if (role === "assistant") {
        turnCursor++;
        const ts = turns.length ? turns[Math.min(turnCursor - 1, turns.length - 1)] : Math.round(st.mtimeMs);
        const startedAt = Number.isFinite(ts) && ts > 0 ? Math.round(ts) : Math.round(st.mtimeMs);
        const argTok = estTokens(Array.isArray(o.tool_calls) ? o.tool_calls.map((x) => { try { return JSON.stringify((x && x.function && x.function.arguments) || (x && x.arguments) || ""); } catch { return ""; } }).join("") : "");
        out.push({
          id: `${deviceId}:doubao:${conv}:${agent}:${relHash(rel)}:${turnCursor}`,
          deviceId, deviceName,
          source: ID, providerId: PROVIDER,
          modelId: model.modelId,
          taskType: "agent",
          sessionId: conv,
          agent,
          mode: "local-estimate",
          inputTokens: pendingInput + argTok,   // 本轮喂给模型的新增上下文（估算）
          outputTokens: t,                        // 助手正文（估算；中间工具轮 content 空会低估）
          reasoningTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          credits: null,
          startedAt,
          status: "success",
        });
        pendingInput = 0;
      } else {
        pendingInput += t;                        // user 提问 / tool 返回都是"喂给模型的新增输入"
      }
    }
    workIdx.files[rel] = [st.size, newOffset, (cur[2] || 0) + objs.length, turnCursor];
    settledFiles.set(rel, workIdx.files[rel]);
  }
  return { records: out, settledFiles, index: workIdx };
}

function buildSessionsIndex(dir) {
  // 空索引 = 首次全量扫描（豆包会话流无官方 token，首扫从 0 偏移全量处理；索引损坏时重建=全量重扫，靠幂等 id 去重）
  void dir;
  return { v: 1, files: {} };
}
function relHash(rel) {
  try { return crypto.createHash("sha1").update(rel).digest("hex").slice(0, 10); } catch { return "h"; }
}

function extract() {
  // 豆包是会话流源，真实抽取在 extractSessions；通用循环调用此函数返回空，避免重复计数。
  return [];
}

module.exports = {
  id: ID, name: NAME, providerId: PROVIDER,
  detect, validate, getDeviceId,
  extract, extractSessions, buildSessionsIndex,
  // 供 watcher/IPC 复用
  sessionsRoot, listTrajectories, readModelDir, readCurrentModelKey, inferModel,
  DEFAULT_BASE, DEFAULT_MODEL,
};
