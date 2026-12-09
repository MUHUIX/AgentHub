/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-09
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 豆包家族适配器工厂 —— 服务两个独立软件：「豆包」(Doubao) 与「豆包工作」(DoubaoWork)。
// 实测二者是不同进程/不同安装目录/不同数据目录，但 Agent 会话轨迹格式完全一致：
//   <LOCALAPPDATA>\<AppFolder>\User Data\Default\<dotDir>\agent_mode\workspace\.sessions\<conv>\agents\<agent>\system\trajectory.jsonl
//   每行 {role,content,tool_calls,tool_call_id,image_link_list}，无 timestamp/model/usage（实测确认同构）。
// 唯一差异由参数注入：id/名称/provider/数据根 AppFolder/工作区前缀 dotDir/envDir 覆盖变量/默认模型 id。
// 纯本地：零网络、零 Cookie、零反代。token 估算、点数不可得(null)、缓存不可得(0)、模型尽力推断。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const DEFAULT_BASE = 34000;

function localAppData() { return process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"); }

function makeDoubaoAdapter(spec) {
  const ID = spec.id, NAME = spec.name, PROVIDER = spec.provider;
  const dotDir = spec.dotDir;                       // ".doubao" / ".doubaowork"
  const appFolders = spec.appFolders;               // ["Doubao"] / ["DoubaoWork"]
  const envDir = spec.envDir;                       // "DOUBAO_DATA_DIR" / "DOUBAOWORK_DATA_DIR"
  const defaultModel = spec.defaultModel;           // "doubao/auto" / "doubao-work/auto"
  const procName = spec.procName;                   // "Doubao.exe" / "DoubaoWork.exe"（供 watch_status 判进程是否在跑）

  function dataDirCandidates() {
    const arr = [];
    const env = (process.env[envDir] || "").trim();
    if (env) arr.push(env);
    for (const app of appFolders) arr.push(path.join(localAppData(), app, "User Data", "Default"));
    return arr;
  }
  function sessionsRoot(dir) {
    return path.join(dir || "", dotDir, "agent_mode", "workspace", ".sessions");
  }
  function detect() {
    for (const c of dataDirCandidates()) {
      try { if (c && fs.existsSync(sessionsRoot(c))) return c; } catch { /* 单候选异常忽略 */ }
    }
    // 无会话时也认「装过」特征：Local State 存在（避免清理会话后误判未安装）
    for (const c of dataDirCandidates()) {
      try { if (c && fs.existsSync(path.join(c, "Local State"))) return c; } catch { /* 忽略 */ }
    }
    return null;
  }
  function validate(dir) { try { return !!(dir && fs.existsSync(dir)); } catch { return false; } }
  function getDeviceId(dir) {
    try {
      const ls = JSON.parse(fs.readFileSync(path.join(dir || detect() || "", "Local State"), "utf8"));
      const dev = String((ls && ls.aha && ls.aha.device && ls.aha.device.device_id) || "").trim();
      if (dev) return crypto.createHash("sha256").update("doubao:" + dev).digest("hex").slice(0, 16);
    } catch { /* 回落 */ }
    try { return crypto.createHash("sha256").update(dir || ID).digest("hex").slice(0, 16); } catch { return ID + "-dev"; }
  }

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

  function readModelDir(dir) {
    const map = {};
    try {
      const raw = fs.readFileSync(path.join(dir, "Preferences"), "utf8");
      for (const m of raw.matchAll(/model_item_key\\*"\s*:\s*\\*"([a-z0-9._-]{4,60})\\*"[^{}]{0,120}?"name\\*"\s*:\s*\\*"([^"\\]{2,30})/g)) map[m[1]] = m[2];
    } catch { /* 空表 */ }
    return map;
  }
  function readCurrentModelKey(dir) {
    try {
      const raw = fs.readFileSync(path.join(dir, "Preferences"), "utf8");
      const at = raw.indexOf("default_active_model_web_v3_value");
      if (at < 0) return "";
      const seg = raw.slice(at, at + 500).replace(/\\\\+/g, "\\").replace(/\\"/g, '"');
      const cands = [];
      for (const m of seg.matchAll(/current_model_item_key"\s*:\s*"([^"]{1,60})"/g)) cands.push(m[1]);
      const concrete = cands.find((k) => /^(person-|doubao|deepseek|glm|kimi|qwen|hy|hunyuan|mimo|step|seed|dola)[a-z0-9.\-]*$/i.test(k));
      if (concrete) return concrete;
      return "auto";
    } catch { return ""; }
  }
  function normModelName(s) {
    const clean = String(s || "").trim().toLowerCase().replace(/[^a-z0-9._/-]+/g, "");
    return clean || defaultModel;
  }
  function inferModel(dir, index, now) {
    const dmap = readModelDir(dir);
    const cur = readCurrentModelKey(dir);
    let modelId = "", source = "";
    if (cur && cur !== "auto") {
      modelId = dmap[cur] ? String(dmap[cur]).trim() : normModelName(cur);
      source = "current";
      if (index) index.lastModel = { modelId, at: now };
    } else {
      const last = index && index.lastModel && index.lastModel.modelId;
      if (last) { modelId = last; source = "last-session"; }
      else { modelId = defaultModel; source = "default"; }
    }
    return { modelId, source };
  }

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
      for (const ag of agents) {
        const tf = path.join(agRoot, ag, "system", "trajectory.jsonl");
        if (!fs.existsSync(tf)) continue;
        out.push({ conv, agent: ag, tf, af: path.join(agRoot, ag, "system", "assignment.md") });
      }
    }
    return out;
  }
  function parseTurns(af) {
    const ts = [];
    try {
      const t = fs.readFileSync(af, "utf8");
      for (const m of t.matchAll(/##\s*\[([0-9T:\-+.Z]{10,40})\]/g)) { const v = Date.parse(m[1]); if (Number.isFinite(v)) ts.push(v); }
    } catch { /* 无 assignment */ }
    return ts;
  }
  function tailLines(tf, fromOffset) {
    let fd;
    try {
      fd = fs.openSync(tf, "r");
      const size = fs.fstatSync(fd).size;
      if (size < fromOffset) return { objs: [], newOffset: 0 };
      const len = size - fromOffset;
      if (len <= 0) return { objs: [], newOffset: fromOffset };
      const cap = Math.min(len, 32 * 1024 * 1024);
      const buf = Buffer.alloc(cap);
      const got = fs.readSync(fd, buf, 0, cap, fromOffset);
      const text = buf.subarray(0, got).toString("utf8");
      const endsNl = text.endsWith("\n");
      const lastNl = text.lastIndexOf("\n");
      const consumed = endsNl ? got : (lastNl < 0 ? 0 : lastNl + 1);
      const complete = endsNl ? text : text.slice(0, lastNl < 0 ? 0 : lastNl + 1);
      const objs = [];
      for (const line of complete.split("\n")) { const s = line.trim(); if (!s) continue; try { objs.push(JSON.parse(s)); } catch { /* 坏行 */ } }
      return { objs, newOffset: fromOffset + consumed };
    } catch {
      return { objs: [], newOffset: fromOffset };
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 忽略 */ }
    }
  }
  function relHash(rel) { try { return crypto.createHash("sha1").update(rel).digest("hex").slice(0, 10); } catch { return "h"; } }

  async function extractSessions(dir, deviceId, deviceName, index, opts) {
    const base = Math.max(0, Number(opts && opts.base) || DEFAULT_BASE);
    const prev = (index && index.files) || {};
    const workIdx = { files: Object.assign({}, prev), lastModel: (index && index.lastModel) || null };
    const out = [];
    const settledFiles = new Map();
    for (const { conv, agent, tf, af } of listTrajectories(dir)) {
      let st; try { st = fs.statSync(tf); } catch { continue; }
      const rel = path.relative(sessionsRoot(dir), tf).replace(/\\/g, "/");
      // 索引项 [bytes, offset, linesSeen, turnCursor, runCum]
      //   runCum = 截至上次消费、该会话累计的上下文 token（用于跨批续算"每轮全量输入"）
      const cur = workIdx.files[rel] || [0, 0, 0, 0, 0];
      const rotated = st.size < cur[0];
      const startOffset = rotated ? 0 : cur[1];
      const { objs, newOffset } = tailLines(tf, startOffset);
      const turns = parseTurns(af);
      const model = inferModel(dir, workIdx, st.mtimeMs);
      let run = rotated ? 0 : (cur[4] || 0);           // 累计上下文（含历史重发），跨批续接
      let turnCursor = rotated ? 0 : (cur[3] || 0);
      for (const o of objs) {
        const role = o && o.role;
        const t = estTokens(contentText(o && o.content));
        if (role === "assistant") {
          turnCursor++;
          const ts = turns.length ? turns[Math.min(turnCursor - 1, turns.length - 1)] : Math.round(st.mtimeMs);
          const startedAt = Number.isFinite(ts) && ts > 0 ? Math.round(ts) : Math.round(st.mtimeMs);
          // 本轮发给模型的输入 = 固定开销 + 截至本轮的全部上下文（与 qoder/dsh/minimax 的"每轮全量输入"口径一致）
          const inputTok = Math.max(0, Math.round(base + run));
          out.push({
            id: `${deviceId}:${ID}:${conv}:${agent}:${relHash(rel)}:${turnCursor}`,
            deviceId, deviceName, source: ID, providerId: PROVIDER,
            modelId: model.modelId, taskType: "agent", sessionId: conv, agent,
            mode: "local-estimate",
            inputTokens: inputTok, outputTokens: t,
            reasoningTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
            credits: null, startedAt, status: "success",
          });
          run += t;                                     // 助手产出并入后续轮的上下文
        } else {
          run += t;                                     // user 提问 / tool 返回都累加进上下文
        }
      }
      workIdx.files[rel] = [st.size, newOffset, (cur[2] || 0) + objs.length, turnCursor, run];
      settledFiles.set(rel, workIdx.files[rel]);
      // 逐文件让出 event loop：首扫全量（可能十几 MB / 数千行）不长时间冻结 Electron 主进程，
      // 每段只同步解析一个会话文件（数十 ms）后即让位给窗口/IPC。
      await new Promise((r) => setImmediate(r));
    }
    return { records: out, settledFiles, index: workIdx };
  }
  function buildSessionsIndex(dir) { void dir; return { v: 1, files: {} }; }
  function extract() { return []; }

  return {
    id: ID, name: NAME, providerId: PROVIDER, dotDir, appFolders, procName, defaultModel,
    detect, validate, getDeviceId, extract, extractSessions, buildSessionsIndex,
    sessionsRoot, listTrajectories, readModelDir, readCurrentModelKey, inferModel,
    DEFAULT_BASE,
  };
}

module.exports = { makeDoubaoAdapter, DEFAULT_BASE };
