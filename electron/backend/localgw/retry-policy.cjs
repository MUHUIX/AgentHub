/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-03
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 *  ============================================================
 */
// 本地网关 · 失败后的「原地重发」退避建议（纯函数模块，零副作用、零 require 业务模块）
//
// ── 为什么要有这一层 ──────────────────────────────────────────
// 转发循环（localgw/server.cjs）原来只有「失败 → 记账 → 换号/换渠道」一条路：一次 TCP 抖动
// 就直接消耗一次渠道尝试，并可能把整条渠道 `excluded.add()` 掉。本项目的正确形状是把它拆成
// 两层互不抵扣的独立预算——
//     原地重发（`send_with_retry`，默认 3 次）  先在这个账号上多看一眼
//     换号顺延（`take_switch`，默认 32 次）     重发用尽才换人
// 判据「哪个码该退多久」是 provider 私有知识（留在适配器），**循环**归编排层。本模块就是
// 编排层那一侧的「建议表」：只回答「该不该原地重发、等多久」，不发请求、不碰账号、不写状态。
//
// ── 这不是新能力，是被接回来的旧能力 ──────────────────────────
// `settings.proxy.retrySameAccountCount / retrySameAccountIntervalMs / rateRetryDelayMs`
// 三个旋钮（config.cjs:366-369）连同「±15% 抖动」的实现，原来在**已下线**的
// `proxy/server.cjs:1166-1202` 里（废弃目录仍有存档）。数据面迁到 localgw 之后，
// 配置项、设置页文案、号池同步的「设备专属」标注都还在，**消费点没了** ——
// 用户把开关调到 5 也一次都不重发。本模块补齐消费侧，语义逐条对齐旧实现。
//
// ── 为什么抖动不能省 ──────────────────────────────────────────
// 旧实现注释（server.cjs:1192-1194）：多号池同时撞 429 时，固定延时会让同一批账号在
// **同一毫秒**醒来、再一起打上去——上游看到的正是「整齐划一的机器节奏」。抖动把这一批
// 打散到 0.85~1.15 倍区间，成本为零（平均延时不变）。这是**反识别**手段，不是玄学调参。
// jitter 不是装饰：固定延时会让同一批账号在同一毫秒醒来、再一起打回那个刚恢复的上游。
//
// ── 与 failureAction（route-assist.cjs:73）的分工 ─────────────
// failureAction 回答「这次失败给账号记什么状态」（退避 / 垫底 / 不记）；
// 本模块回答「在记状态之前，要不要先在同一个号上再发一次」。两问正交：
// 选了「原地重发」，调用方就**先不记账**（server.cjs 的 markFailure/excluded 一并推迟），
// 重发仍失败才落账——这正是旧实现 `attempt--` + `tried.delete(acc.id)` 的语义。
"use strict";
// 惰性 require：本模块要能被 tools/ 下的自测脚本在**纯 Node**里直接 require
// （config.cjs 顶层依赖 electron 的 app.getPath 等，纯 Node 下加载会抛）。
// 策略本体是纯函数，取值只是它的一个可选输入 —— 拿不到配置时退内置默认，
// 与「脏配置不得打穿转发」是同一条纪律。
let configModule;
function loadConfigSafe() {
  if (configModule !== undefined) return configModule;
  try { configModule = require("../config.cjs"); }
  catch { configModule = null; }
  return configModule;
}

// ===== 默认值与钳制区间（逐条对齐废弃实现的常量） =====
const RETRY_SAME_DEFAULT_COUNT = 1;          // 默认原地重发 1 次
const RETRY_SAME_MAX_COUNT = 5;              // 上限（config.cjs:366 注释承诺 0~5）
const RETRY_SAME_DEFAULT_INTERVAL_MS = 1000; // 默认退避间隔
const RETRY_SAME_MIN_INTERVAL_MS = 200;      // 下限：防 0ms 忙等
const RETRY_SAME_MAX_INTERVAL_MS = 10000;    // 上限：超过这个时长不如直接换号
const RATE_RETRY_DEFAULT_MS = 1000;          // 429 无明示重置时间时的同号退避基数
// 下限取 200 而不是设置页文案写的 1000：旧实现（废弃 server.cjs:1196）只判 `> 0`，
// 已有机器的配置里存在 500 这类值。按 1000 钳会把用户的既有取值静默抬高，
// 按 200 钳既留住了「故意调快」的余地，又不会 0ms 忙等。
const RATE_RETRY_MIN_MS = 200;
const RATE_RETRY_MAX_MS = 15000;             // 上游窗口更长时该调大，但不如直接冷却换号
const JITTER_RATIO = 0.15;                   // ±15%

/** 可原地重发的瞬时错误类别（归一后的 errCode）。
 *  刻意**不含**：
 *   · `slow`（首字节/流中空闲超时）——重发同一份 body 结果不会变，上游这一刻就是慢，
 *     换号才是有意义的动作（旧实现同口径：`cls.kind === "server" && !e.firstByteTimeout`）；
 *   · `timeout`（请求总时限已到）——预算已经用完，重发只是把 504 推后一点；
 *   · `rate`（429）——限额，走下面的专属短退避分支，且只在「上游没给重置时间」时才试；
 *   · `not_found` / `model_*` / `bad_params` / `prompt_too_long` / `fatal` ——
 *     结论只由「这份 body 长什么样」决定，同一账号重发必然同错。 */
const TRANSIENT_CODES = new Set(["server", "network"]);

/** 证书/TLS 类故障的特征串：这类失败是**配置错误**不是网络抖动，重发只会白等。
 *  判据即 `certificate_error → network_failure=false`
 *  （把配错根证书当成抖动去疯狂重试，是排查时最费时间的一类假象）。 */
const TLS_FAULT_MARKERS = [
  /unable to verify the first certificate/i,
  /self[- ]signed certificate/i,
  /certificate has expired/i,
  /certificate signature failure/i,
  /unable to get local issuer certificate/i,
  /ERR_TLS_CERT_ALTNAME_INVALID/i,
  /depth zero self[- ]signed/i,
  /证书/i,
];

/** `settings.proxy` 的短时缓存。
 *  为什么不直接每次读：`config.loadConfig()` 是**同步读盘 + JSON.parse + 深合并默认值**
 *  （config.cjs:703），一次转发循环里可能判好几次重发，多路并发时这是白给的磁盘放大。
 *  5s 的滞后仍然落在「改完即生效」的体感范围内（本项目对 proxy.* 的口径就是热生效，
 *  不是重启生效），并且对重发这种「本来就只影响下一次延时」的参数完全无害。
 *  测试用 `resetSettingsCache()` 清缓存拿确定值。 */
const SETTINGS_TTL_MS = 5000;
let settingsCache = null;
let settingsCacheAt = 0;
function proxySettings(now = Date.now()) {
  if (settingsCache && now - settingsCacheAt < SETTINGS_TTL_MS) return settingsCache;
  let next = {};
  try {
    const config = loadConfigSafe();
    next = (config && config.loadConfig && config.loadConfig().proxy) || {};
  } catch { next = settingsCache || {}; }   // 读盘炸了沿用上一份好值，绝不让配置读取打挂转发
  settingsCache = next;
  settingsCacheAt = now;
  return next;
}
function resetSettingsCache() { settingsCache = null; settingsCacheAt = 0; }

/** 原地重发次数：显式配置（**含 0 = 关闭**）时按配置封顶 5；缺省/脏值回默认 1。
 *  与旧实现一致地用 `raw == null` 而不是 `!raw` 判缺省——0 是合法值。 */
function retrySameAccountCount(settings) {
  const raw = settings && settings.retrySameAccountCount;
  if (raw == null) return RETRY_SAME_DEFAULT_COUNT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return RETRY_SAME_DEFAULT_COUNT;
  return Math.min(RETRY_SAME_MAX_COUNT, Math.round(n));
}

/** 原地重发退避间隔（毫秒），钳到 200~10000 */
function retrySameAccountIntervalMs(settings) {
  const n = Number(settings && settings.retrySameAccountIntervalMs);
  if (!Number.isFinite(n) || n <= 0) return RETRY_SAME_DEFAULT_INTERVAL_MS;
  return Math.min(RETRY_SAME_MAX_INTERVAL_MS, Math.max(RETRY_SAME_MIN_INTERVAL_MS, Math.round(n)));
}

/** 429 同号退避基数（毫秒），钳到 200~15000 */
function rateRetryDelayMs(settings) {
  const n = Number(settings && settings.rateRetryDelayMs);
  if (!Number.isFinite(n) || n <= 0) return RATE_RETRY_DEFAULT_MS;
  return Math.min(RATE_RETRY_MAX_MS, Math.max(RATE_RETRY_MIN_MS, Math.round(n)));
}

/** ±ratio 抖动：把同一批同步醒来的请求打散。rand 可注入以便单测给确定值。 */
function jittered(ms, rand = Math.random, ratio = JITTER_RATIO) {
  const base = Math.max(0, Number(ms) || 0);
  if (!base) return 0;
  return Math.round(base * (1 - ratio + rand() * ratio * 2));
}

/** 文案是否属于证书/TLS 配置错误 */
function isTlsFault(text) {
  const s = String(text || "");
  if (!s) return false;
  return TLS_FAULT_MARKERS.some((re) => re.test(s));
}

/** 插件侧错误码 → 号池 kind 的别名表（单一事实源，`route-assist.failureAction` 共用）。
 *
 *  ── 为什么需要 ────────────────────────────────────────────
 *  插件的 `code` 有两套并存写法：
 *   · workbuddy 走 `KIND_SHAPE` 映射，恒为 `UPSTREAM_<号池kind>`（provider.cjs:142 注释钉住了），
 *     剥前缀后与号池 kind 天然对齐；
 *   · 其余大多数渠道是各自手写的语义码（`RATE_LIMITED` / `PLAN_LIMIT` / `AUTH_REQUIRED`…），
 *     剥不掉前缀、也不等于号池 kind。
 *  结果是这些渠道的 429 在记账侧落到「什么都不记」（failureAction 返回 none），
 *  原地重发侧也认不出它是限流 —— 同一个错误在两边都被当成陌生人。
 *
 *  ── 刻意保守 ──────────────────────────────────────────────
 *  只登记我在插件代码里逐条看到过的字面量。认不出就落到 `none` / 不重发（= 现有行为），
 *  绝不按「名字看起来像」猜：把 `UPSTREAM_FAILED` 这种泛化码当瞬时错误去重发，
 *  等于给一个确定性失败的请求多烧一次上游额度。 */
const CODE_ALIAS = Object.freeze({
  rate_limited: "rate",
  plan_limit: "credit",
  auth_required: "relogin",
  quota_exhausted: "credit",
  account_blocked: "account_blocked",
  // 渠道报"账号被上游停用"（人工处理前永不自愈）→ 与账号风控同级处置：冷却该号并让其出池，
  // 而不是落到 relogin 反复刷一个永久失效的凭据。
  account_disabled: "account_blocked",
  model_not_found: "not_found",
  model_unavailable: "model_blocked",
  input_too_large: "prompt_too_long",
  first_byte_timeout: "slow",
});

/** 归一插件协议码：provider 侧 code 有 `UPSTREAM_<KIND>` 与语义码两种形态。 */
function normalizeCode(errCode) {
  let code = String(errCode || "").toLowerCase();
  if (code.startsWith("upstream_")) code = code.slice("upstream_".length);
  if (code === "timeout_error") code = "timeout";
  return CODE_ALIAS[code] || code;
}

/** 与"这个账号本身有问题"无关的失败作用域。
 *  记账侧（退避 / 垫底 / 渠道降级）与重发侧必须共用这一张表：一条只与出口、宿主链路
 *  或本次调用有关的失败，去罚一个账号既无因果也无收益，反而会在高并发时把整池好号
 *  逐个冻掉。缺省（未申报作用域）**不在**此列——保持既有语义，不因本表而反转默认行为。
 *   · egress     —— 出口不通：换出口才有意义，同号同出口重发必然同错（由出口健康层处理）
 *   · service    —— 宿主/插件链路自身：插件未就绪、来源换代、跨边界通道断开
 *   · invocation —— 本次调用自身：请求体超限等，与账号无关，罚号纯属误伤
 *  注意 `account-model` **不在**此列：它是"这个号 + 这个模型"的账，换一个号确实可能不同，
 *  仍值得换号与记账。整条渠道共享的墙也不靠错误作用域表达——那条事实由选号侧
 *  （proxy/pool.cjs 的渠道×模型冷却直接把全渠道该模型的候选清空）来挡，比在错误分类里
 *  多发明一档更可靠：作用域只有四个合法取值，插件与宿主之间不得私自扩档。
 */
const NON_ACCOUNT_SCOPES = Object.freeze(new Set(["egress", "service", "invocation"]));
function isNonAccountScope(scope) { return NON_ACCOUNT_SCOPES.has(scope); }

/**
 * 这次失败要不要在**同一账号**上原地重发。
 *
 * @param {object} o
 * @param {string} o.errCode         归一前的错误码（号池 kind 或插件 UPSTREAM_* 皆可）
 * @param {string} [o.failureScope]  account / account-model / invocation / service / egress
 * @param {boolean} [o.committed]    已向客户端产出过内容 —— 真则永不重发（防重复正文与重复计费）
 * @param {boolean} [o.switchable]   转发层判定「换个号有可能不同」；显式 false 时不重发
 * @param {boolean} [o.cancelled]    取消/超时收尾，不重发
 * @param {number} [o.retryAfterMs]  上游明示的等待时长；>0 表示限额是**有期限的**，
 *                                   重发必白费，直接落冷却换号（旧实现同判据 `!cls.resetMs`）
 * @param {string} [o.errorText]     错误文案（只用于证书类判定，不落日志、不出网）
 * @param {number} [o.transientUsed] 本账号本轮已用掉的原地重发次数
 * @param {number} [o.rateUsed]      本账号本轮是否已试过 429 同号短退避（0/1）
 * @param {number} [o.remaining]     attemptLedger.remaining - 1：本次重发之后宿主预算还剩几次。
 *                                   **必须 ≥1 才允许重发**——重发是真实的上游尝试，走同一份
 *                                   台账（审计口径不因「换了个号还是没换」而分叉），所以不能
 *                                   把最后一次尝试吃掉，否则外层故障转移直接被预算挡死。
 * @param {object} [o.settings]      settings.proxy（缺省时自己读盘）
 * @param {function} [o.rand]        Math.random（单测注入）
 * @returns {{action:"none"}|{action:"resend",delayMs:number,kind:"transient"|"rate",reason:string}}
 */
function advice(o = {}) {
  const none = { action: "none" };
  if (o.cancelled || o.committed || o.switchable === false) return none;
  // 出口与服务层故障不在这里重发：出口由 netproxy 的健康顺延处理（换出口才有意义，
  // 同号同出口重发必然同错），服务层（插件未就绪 / 来源被换 generation）重发是白等。
  // 判据取自 NON_ACCOUNT_SCOPES——与记账侧 failureAction 严格同源，不得在此另写一份。
  if (isNonAccountScope(o.failureScope)) return none;
  // 必须给外层故障转移留下至少一次尝试
  if (!(Number(o.remaining) >= 1)) return none;
  const settings = o.settings || proxySettings();
  const code = normalizeCode(o.errCode);
  if (!code) return none;
  // 证书/TLS 配置错误：确定性失败，重发只会把一次配置问题伪装成一次网络问题
  if (isTlsFault(o.errorText)) return none;
  const rand = typeof o.rand === "function" ? o.rand : Math.random;

  // 429 且上游**没有**明示重置时间：多为 1~3s 的短窗限流，同号退避一次通常就过。
  // 单号池场景下这一跳决定 429 是就地消化还是直接抛给客户端（旧实现 server.cjs:1185-1202）。
  if (code === "rate") {
    if (Number(o.retryAfterMs) > 0) return none;
    if (Number(o.rateUsed) >= 1) return none;
    return { action: "resend", delayMs: jittered(rateRetryDelayMs(settings), rand), kind: "rate",
      reason: "上游短窗限流（无明示重置时间），同账号退避后重发" };
  }

  if (!TRANSIENT_CODES.has(code)) return none;
  const max = retrySameAccountCount(settings);
  const used = Math.max(0, Number(o.transientUsed) || 0);
  if (used >= max) return none;
  return { action: "resend", delayMs: jittered(retrySameAccountIntervalMs(settings), rand), kind: "transient",
    reason: `上游瞬时错误，同账号原地重发（第 ${used + 1}/${max} 次）` };
}

module.exports = {
  RETRY_SAME_DEFAULT_COUNT,
  RETRY_SAME_MAX_COUNT,
  RETRY_SAME_DEFAULT_INTERVAL_MS,
  RETRY_SAME_MIN_INTERVAL_MS,
  RETRY_SAME_MAX_INTERVAL_MS,
  RATE_RETRY_DEFAULT_MS,
  RATE_RETRY_MAX_MS,
  JITTER_RATIO,
  SETTINGS_TTL_MS,
  TRANSIENT_CODES,
  CODE_ALIAS,
  NON_ACCOUNT_SCOPES,
  isNonAccountScope,
  proxySettings,
  resetSettingsCache,
  retrySameAccountCount,
  retrySameAccountIntervalMs,
  rateRetryDelayMs,
  jittered,
  isTlsFault,
  normalizeCode,
  advice,
};
