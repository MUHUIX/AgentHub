/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-03
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 容器形态的用量单价表（Docker 方案 P1.2c）。
//
// 【为什么不复用桌面那套定价引擎】—— 一条磁盘事实决定的，不是偷懒：
// 桌面的价目表在 electron/backend/db.cjs（model_price / price_segment / v_record_cost），
// 而它的库路径由 sync-config.cjs 的 dataDir() 决定 = os.homedir()/.Dosage_sync
// （sync-config.cjs:106-119）。容器里那既不是持久卷（/data 才是）、又会与桌面语义打架：
// 要么在镜像里多造一个"第二数据根"，要么改共用核心 —— 两条都违反"桌面行为不变"红线。
// 所以容器自持一张价目表，落在 /data/pricing.json，与 stats.db 同一个卷、同一套备份口径。
//
// 【成本是估算，不是账单】三条硬规矩：
//  ① enabled 默认 false：没开启就一个数都不算，界面显示"未启用计价"而不是 0；
//  ② 未定价的模型**不计费并单独列示**，绝不静默当 0 混进总额（那会把"没定价"伪装成"免费"）；
//  ③ 单价是公开列表价的近似基线，可能过期或分档不同，页面必须带"估算口径"标注。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

/** 单价单位：每 100 万 token 的货币数（与 model_price.input_per_m 同口径，便于将来对齐） */
const UNIT = 1e6;

/**
 * 内置基线（美元 / 百万 token）。刻意只放主流模型、并且把"这是近似值"写进数据本身：
 * 拉不到权威源时的兜底，用户可整体替换或删除。未列出的模型 = 不计费。
 */
const BASELINE_RATES = {
  "gpt-4o": { in: 2.5, out: 10 },
  "gpt-4o-mini": { in: 0.15, out: 0.6 },
  "gpt-4.1": { in: 2, out: 8 },
  "gpt-4.1-mini": { in: 0.4, out: 1.6 },
  "o3-mini": { in: 1.1, out: 4.4 },
  "claude-sonnet-4-20250514": { in: 3, out: 15 },
  "claude-3.5-haiku": { in: 0.8, out: 4 },
  "deepseek-chat": { in: 0.27, out: 1.1 },
  "deepseek-reasoner": { in: 0.55, out: 2.19 },
  "glm-4-plus": { in: 0.07, out: 0.07 },
  "kimi-k2-turbo": { in: 0.6, out: 2.5 },
  "qwen-max": { in: 1.6, out: 6.4 },
  "qwen-plus": { in: 0.115, out: 0.287 },
  "doubao-pro-32k": { in: 0.7, out: 2.8 },
  "minimax-abab6.5s-chat": { in: 0.1, out: 0.3 },
};

let _cache = null;
let _cacheKey = "";

function pricingFile() {
  const dir = process.env.AGENTHUB_DATA_DIR || path.join(__dirname, "..", "data");
  return path.join(dir, "pricing.json");
}

function normalizeRates(raw) {
  const out = {};
  if (raw && typeof raw === "object") {
    for (const [model, v] of Object.entries(raw)) {
      if (!v || typeof v !== "object") continue;
      const inP = Number(v.in);
      const outP = Number(v.out);
      if (!Number.isFinite(inP) || !Number.isFinite(outP)) continue;
      // 单价允许 0（真免费模型），但拒绝负数与离谱量级——一次手滑的 0 会让整个成本榜失真
      if (inP < 0 || outP < 0 || inP > 1e5 || outP > 1e5) continue;
      out[String(model)] = { in: inP, out: outP };
    }
  }
  return out;
}

/** 读价目表；文件不存在/损坏一律回内置基线，**不抛错**——用量看板不能因为定价文件坏了就白屏 */
function get() {
  const file = pricingFile();
  if (_cache && _cacheKey === file) return _cache;
  let data = null;
  try {
    if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    data = null;
  }
  const loaded = !!data;
  const rates = normalizeRates(data && data.rates);
  const merged = loaded ? rates : Object.assign({}, BASELINE_RATES);
  const cfg = {
    enabled: loaded ? data.enabled === true : false,
    currency: (loaded && typeof data.currency === "string" && data.currency) || "USD",
    rates: merged,
    source: loaded ? "data" : "baseline",
    updatedAt: Number(loaded && data.updatedAt) || 0,
  };
  _cache = cfg;
  _cacheKey = file;
  return cfg;
}

/** 整体写入（无半更新态）：一次 PUT 要么全成功要么不改盘 */
function save(input) {
  const cur = get();
  const next = {
    enabled: typeof input.enabled === "boolean" ? input.enabled : cur.enabled,
    currency: (typeof input.currency === "string" && input.currency.trim()) || cur.currency,
    rates: input.rates !== undefined ? normalizeRates(input.rates) : cur.rates,
    updatedAt: Date.now(),
  };
  const file = pricingFile();
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  _cache = null; // 下次读重新解析，缓存不留半态
  return Object.assign({}, next, { source: "data", baselineCount: Object.keys(BASELINE_RATES).length });
}

/** 恢复内置基线（清掉用户改动，enabled 归 false —— 回到"没配过"的状态） */
function reset() {
  const file = pricingFile();
  try {
    if (fs.existsSync(file)) fs.rmSync(file);
  } catch { /* 删不掉就用内存基线回显，不阻塞请求 */ }
  _cache = null;
  return Object.assign(get(), { baselineCount: Object.keys(BASELINE_RATES).length });
}

/** 模型名 → 单价：先精确命中，再剥掉日期后缀 / 渠道前缀做宽松命中，都不中就 undefined（= 不计费） */
function findRate(rates, model) {
  const m = String(model || "");
  if (rates[m]) return rates[m];
  const bare = m.replace(/@\d+$/, "").replace(/-\d{4}-?\d{2}-?\d{2}$/, "").replace(/-\d{4}\d{2}\d{2}$/);
  if (rates[bare]) return rates[bare];
  const tail = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : "";
  if (tail && rates[tail]) return rates[tail];
  return undefined;
}

/**
 * 一维聚合的成本网上算：入参是带 model / promptTokens / completionTokens 的桶数组，
 * 回 { cost, coveredReq, coveredTokens, uncoveredReq, uncoveredTokens, uncovered[], byModel[] }。
 * 只遍历内存数组，不再查库 —— 一次请求最多扫一遍明细。
 */
function costOfRows(rates, rows, keyField) {
  const bucket = (r) => String((keyField ? r[keyField] : r.model) || "—");
  let cost = 0;
  let coveredReq = 0;
  let coveredTokens = 0;
  let uncoveredReq = 0;
  let uncoveredTokens = 0;
  const uncovered = new Map();
  const per = new Map();
  for (const r of rows || []) {
    const pt = Number(r.promptTokens) || 0;
    const ct = Number(r.completionTokens) || 0;
    const name = bucket(r);
    const rate = findRate(rates, r.model);
    let rowCost = 0;
    if (rate) {
      rowCost = (pt / UNIT) * rate.in + (ct / UNIT) * rate.out;
      cost += rowCost;
      coveredReq += 1;
      coveredTokens += pt + ct;
    } else {
      uncoveredReq += 1;
      uncoveredTokens += pt + ct;
      const u = uncovered.get(name) || { model: name, req: 0, tokens: 0 };
      u.req += 1;
      u.tokens += pt + ct;
      uncovered.set(name, u);
    }
    const p = per.get(name) || {
      [keyField || "model"]: name,
      req: 0,
      err: 0,
      promptTokens: 0,
      completionTokens: 0,
      cost: 0,
      priced: !!rate,
    };
    p.req += Number(r.req) || 1;
    p.err += Number(r.err) || 0;
    p.promptTokens += pt;
    p.completionTokens += ct;
    p.cost += rowCost;
    per.set(name, p);
  }
  return {
    cost: Math.round(cost * 1e4) / 1e4,
    coveredReq,
    coveredTokens,
    uncoveredReq,
    uncoveredTokens,
    uncovered: Array.from(uncovered.values()).sort((a, b) => b.tokens - a.tokens).slice(0, 30),
    perModel: Array.from(per.values()).sort((a, b) => b.cost - a.cost || b.req - a.req),
  };
}

module.exports = { get, save, reset, costOfRows, findRate, UNIT, BASELINE_RATES, pricingFile };
