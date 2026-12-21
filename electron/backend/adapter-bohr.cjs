/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-21
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 玻尔·科学空间（bohrium / scix 桌面端，SciMaster）用量适配器
// 权威数据源：~/.bohrium/brain.db（SQLite，WAL 模式）的 events 表。
//   玻尔客户端与 DeepSeek Harness 同用 cordis 框架，每次模型调用落一条 model/call-end，
//   data.usage = { inputTokens, outputTokens, totalTokens, cacheReadTokens }，并带
//   data.callId、顶层 session_id / run_id / seq、以及 $.time（毫秒）。
//   本适配器不读 assistant/message 那条（其 usage 与 model/call-end 是重复值），
//   只认 model/call-end 一条权威结算，避免同一次调用双计。
//
// 口径与 DSH 完全对齐：玻尔 inputTokens 不含缓存读，归一化后补入 cacheReadTokens
// 以统一缓存命中率分母（cacheHit = cacheRead / input）。玻尔实测 cacheWrite/reasoning
// 恒为 0/缺失，适配器写 0；某用户库若整库 cache_read 与 cache_creation 皆空，
// db.noCacheSources() 会自动把该源划为「缓存口径不可得」，命中率显示「-」、不进全局均值，
// token 总量与明细不受影响——这正是「缓存取不到显示 -、不计入总览」的既有机制，无需特殊处理。
//
// 设备标识：~/.bohrium/scix-ssh-bundled-install.sha256 存在时取其前缀作为稳定本机 id 指纹，
// 否则回退随机 UUID（sync.cjs 的 deviceId 探测链会先命中已配置的 ZCode/DSH 等，玻尔一般
// 只作附加数据源，不会改变用户既有 deviceId）。
//
// 幂等：记录 id = `${deviceId}:bohr:${sessionId}:${day}:${provider}:${model}`，
// 同一会话日×模型桶 INSERT OR REPLACE 覆盖；远端合并按「同 id 取大」——玻尔桶值只增不减。

"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { normalizeModel, providerName } = require("./adapter-zcode.cjs");
const { rmTempDir, sweepStale } = require("./temp-util.cjs");

const ID = "bohr";
const NAME = "玻尔科学";
const DB_FILE = "brain.db";

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || ".";
}

function defaultDir() {
  return path.join(homeDir(), ".bohrium");
}

function detect() {
  const dir = defaultDir();
  return fs.existsSync(path.join(dir, DB_FILE)) ? dir : null;
}

function validate(dir) {
  // 必须确认 brain.db 存在（只读打开失败时由 extract 上抛，sync 层单源失败只跳过该源）
  return fs.existsSync(path.join(dir, DB_FILE));
}

function getDeviceId(dir) {
  // 玻尔没有稳定的匿名 id 文件，取安装指纹的前缀作本机标识（同机重装一般稳定）；
  // 取不到返回 null 交回同步链回退 UUID，与所有无 id 源一致。
  try {
    const value = fs.readFileSync(path.join(dir, "scix-ssh-bundled-install.sha256"), "utf8").trim();
    return value ? value.slice(0, 16) : null;
  } catch {
    return null;
  }
}

/** 本地日期 YYYY-MM-DD（与 DSH session_rollups.day 同口径，按东八区本地日历日） */
function localDateStr(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 当天本地 0 点（startedAt 压成日粒度，与 DSH 账本通道同构：按本地日历日归一） */
function localDayStart(day) {
  const match = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [y, m, d] = [+match[1], +match[2], +match[3]];
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const value = new Date(y, m - 1, d).getTime();
  return Number.isFinite(value) ? value : null;
}

/** 只读读取 events 里全部带 usage 的 model/call-end 行。
 *  玻尔库为 WAL：直接只读打开即可（WAL 自洽）；若原库被客户端独占锁，退化为
 *  复制 .db 与 -wal / -shm 三件套到临时目录再读（同 DSH readWithWalFallback 的容灾，
 *  玻尔单库无大文件，无需 zstd 子进程）。 */
function readRows(dbFile) {
  const conn = new DatabaseSync(dbFile, { readOnly: true });
  try {
    // 玻尔的 usage 在 data 内层 $.data.usage；调用 id 在 $.data.callId，session/run 在表列
    return conn.prepare(`
      SELECT session_id, run_id, seq,
             json_extract(data, '$.time')              AS time_ms,
             json_extract(data, '$.data.usage')        AS usage,
             json_extract(data, '$.data.callId')       AS call_id,
             json_extract(data, '$.data.status')       AS call_status
      FROM events
      WHERE type = 'model/call-end'
        AND json_extract(data, '$.data.usage.totalTokens') IS NOT NULL
      ORDER BY session_id ASC, seq ASC
    `).all();
  } finally {
    conn.close();
  }
}

function readWithWalFallback(dir) {
  const dbFile = path.join(dir, DB_FILE);
  try {
    return readRows(dbFile);
  } catch (directError) {
    sweepStale("dosage-sync-bohr-"); // 崩溃遗留的上轮临时副本，本轮顺手清理
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dosage-sync-bohr-"));
    try {
      for (const suffix of ["", "-wal", "-shm"]) {
        const source = dbFile + suffix;
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(tempDir, `${DB_FILE}${suffix}`));
      }
      return readRows(path.join(tempDir, DB_FILE));
    } catch (fallbackError) {
      throw new Error(`读取玻尔·科学空间数据失败：${fallbackError.message || directError.message}`);
    } finally {
      rmTempDir(tempDir); // 删除失败静默：不掩盖正常结果/原始错误，残留由下轮 sweepStale 清理
    }
  }
}

/** usage 对象 → 三桶（缺字段按 0），玻尔无 cacheWrite/reasoning 故恒 0 */
function bucketFromUsage(usage) {
  const input = Number(usage.inputTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  const cacheRead = Number(usage.cacheReadTokens) || 0;
  return { input, output, cacheRead };
}

/**
 * 增量抽取：玻尔没有官方结算账本，只有 events 流水。按（会话 × 本地日 × provider × model）
 * 聚合为桶，再建为记录。since 语义：会话日桶用「日 ≥ since 前一天」宽松回扫，避免
 * 跨午夜会话把锚点卡死；重复桶靠幂等 id 入库覆盖（同键 INSERT OR REPLACE、远端合并取大）。
 * provider/model：玻尔 model/call-end 事件本身不含 provider/model，须回取同会话的路由事件
 * （model/selection / request/context / request/header），按 seq 逐条生效——每条 call-end
 * 取「它之前最近的一条路由」，会话中途切模型时历史调用仍归当时的模型。
 * 注意：session/title-llm-request 的 data.route 是标题生成模型（实测 provider=scix,
 * model=title），不是会话模型，必须剔除；否则只有首轮/末尾无后续请求的会话会被整个
 * 误归到 model=title 名下（实测本机 9 个会话里 6 个如此）。
 */
function extract(dir, deviceId, deviceName, since) {
  if (!validate(dir)) throw new Error(`未找到玻尔·科学空间数据（brain.db 不存在）：${dir}`);

  const rows = readWithWalFallback(dir);

  // 路由事件（已排除标题生成请求）按会话分组，组内按 seq 升序。
  const routesBySession = new Map();
  for (const r of readRouteEvents(dir)) {
    const provider = r.provider || r.h_provider;
    const model = r.model || r.h_model;
    if (!provider) continue;
    const sid = String(r.session_id || "");
    if (!sid) continue;
    let list = routesBySession.get(sid);
    if (!list) { list = []; routesBySession.set(sid, list); }
    list.push({ seq: Number(r.seq) || 0, provider, model: model || "unknown" });
  }

  // 聚合桶：key = session_id|day|provider|model
  const buckets = new Map();
  let curSession = null;
  let routeList = [];
  let routePos = 0;
  let routeNow = null;
  for (const row of rows) {
    const timeMs = Number(row.time_ms);
    if (!Number.isFinite(timeMs) || timeMs <= 0) continue;
    const day = localDateStr(timeMs);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;

    let usage = row.usage;
    if (typeof usage === "string") {
      try { usage = JSON.parse(usage); } catch { continue; }
    }
    if (!usage || typeof usage !== "object") continue;
    const b = bucketFromUsage(usage);
    if (b.input + b.output + b.cacheRead === 0) continue;

    const sessionId = String(row.session_id || "unknown");
    // 行按 session_id, seq 升序：会话切换时重置路由游标，推进到「seq ≤ 本条 call-end」的最后一条路由。
    if (sessionId !== curSession) {
      curSession = sessionId;
      routeList = routesBySession.get(sessionId) || [];
      routePos = 0;
      routeNow = null;
    }
    const seq = Number(row.seq) || 0;
    while (routePos < routeList.length && routeList[routePos].seq <= seq) {
      routeNow = routeList[routePos];
      routePos++;
    }
    // 兜底：该会话完全没有路由事件 → provider=scix（玻尔官方 provider）；
    // 有路由但本条 call-end 早于首条路由（异常数据）→ 取会话末条，避免整会话掉到 unknown。
    const effective = routeNow || (routeList.length ? routeList[routeList.length - 1] : null);
    const provider = (effective && effective.provider) || "scix";
    const model = (effective && effective.model) || "unknown";

    const key = `${sessionId}\u0000${day}\u0000${provider}\u0000${model}`;
    let acc = buckets.get(key);
    if (!acc) {
      acc = { sessionId, day, provider, model, input: 0, output: 0, cacheRead: 0, lastSeq: -1 };
      buckets.set(key, acc);
    }
    acc.input += b.input;
    acc.output += b.output;
    acc.cacheRead += b.cacheRead;
    acc.lastSeq = Math.max(acc.lastSeq, seq);
  }

  const minDay = since > 0 ? localDateStr(since - 86400000) : "";
  const out = [];
  for (const acc of buckets.values()) {
    if (minDay && String(acc.day) < minDay) continue;
    const startedAt = localDayStart(acc.day);
    if (startedAt === null) continue;
    const modelId = normalizeModel(acc.model || "unknown");
    // 供应商：沿用 ZCode 的模型前缀推断（kimi → Moonshot 等）；未命中归渠道名「玻尔科学」，
    // 不显示成「未知供应商:scix」（同 WorkBuddy 的处理）。
    const pid = providerName(acc.provider, modelId);
    // 归一化：玻尔 inputTokens 不含缓存读，补入 cacheRead 以对齐缓存命中率分母（同 DSH 通道2）
    out.push({
      id: `${deviceId}:bohr:${acc.sessionId}:${acc.day}:${acc.provider}:${acc.model}`,
      deviceId,
      deviceName,
      source: ID,
      providerId: pid.startsWith("未知供应商") ? NAME : pid,
      modelId,
      sessionId: acc.sessionId,
      inputTokens: acc.input + acc.cacheRead,
      outputTokens: acc.output,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: acc.cacheRead,
      startedAt,
      status: "success",
    });
  }
  return out;
}

/** 在（原库或 WAL 三件套副本上）只读跑一条 SQL，返回行数组；用完即关即清，不留悬空句柄。
 *  玻尔库小（本机实测 ~2MB），路由全表扫描成本可忽略；与 readRows/readWithWalFallback
 *  同策略：原库读失败 → 复制 .db + -wal + -shm 到临时目录再读。 */
function queryRows(dir, sql) {
  const dbFile = path.join(dir, DB_FILE);
  const runOn = (file) => {
    const conn = new DatabaseSync(file, { readOnly: true });
    try {
      return conn.prepare(sql).all();
    } finally {
      try { conn.close(); } catch { /* 已关闭 */ }
    }
  };
  try {
    return runOn(dbFile);
  } catch (directError) {
    sweepStale("dosage-sync-bohr-");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dosage-sync-bohr-"));
    try {
      for (const suffix of ["", "-wal", "-shm"]) {
        const source = dbFile + suffix;
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(tempDir, `${DB_FILE}${suffix}`));
      }
      return runOn(path.join(tempDir, DB_FILE));
    } catch (fallbackError) {
      throw new Error(`读取玻尔·科学空间数据失败：${fallbackError.message || directError.message}`);
    } finally {
      rmTempDir(tempDir);
    }
  }
}

/** 读取会话路由事件（按会话 + seq 升序）：model/selection / request/context / request/header。
 *  玻尔 model/call-end 不带 provider/model，须回取同会话的路由事件（与 DSH 同款会话级路由）。
 *  不含 session/title-llm-request：它的 data.route 是标题生成调用的模型（model=title），
 *  不是会话模型，纳入会把会话路由污染成 title。 */
function readRouteEvents(dir) {
  return queryRows(dir, `
    SELECT session_id, seq,
           json_extract(data, '$.data.provider')                 AS provider,
           json_extract(data, '$.data.model')                    AS model,
           json_extract(data, '$.data.header.config.provider')   AS h_provider,
           json_extract(data, '$.data.header.config.model')      AS h_model
    FROM events
    WHERE type IN ('model/selection','request/context','request/header')
    ORDER BY session_id ASC, seq ASC
  `);
}

module.exports = { id: ID, name: NAME, detect, validate, getDeviceId, extract };
