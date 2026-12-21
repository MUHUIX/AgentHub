/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-27
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 本地网关 HTTP 入口。
"use strict";
const http = require("node:http");
const lgwConfig = require("./config.cjs");
const keysStore = require("./keys-store.cjs");
const routing = require("./routing.cjs");
const models = require("./models.cjs");
const oplog = require("./oplog.cjs");
const usagehook = require("./usagehook.cjs");
const forwarder = require("./forwarder.cjs");
const creditPicker = require("./credit-picker.cjs");
const routeState = require("./route-state.cjs");
const routeAssist = require("./route-assist.cjs");
const retryPolicy = require("./retry-policy.cjs");
// 模型名写错时给相近提示（判据与理由见 model-hint.cjs）
const { modelHintText: modelHint } = require("./model-hint.cjs");
const { concurrencyBlockedMessage } = require("./concurrency-hint.cjs");
const pool = require("../proxy/pool.cjs");
const services = require("./services.cjs");
const { waitForDrain } = require("./output-drain.cjs");
const { createAttemptLedger } = require("../extensions/attempt-ledger.cjs");
const memory = (() => { try { return require("../memory/index.cjs"); } catch { return null; } })();

const { Gate, BodyQueue } = require("./admission.cjs");
const concurrencyGuard = new Gate();
const bodyQueue = new BodyQueue();
const requests = require("./requests.cjs");
const openaiOut = require("./protocols/openai-out.cjs");
const anthropicOut = require("./protocols/anthropic-out.cjs");
const anthropicIn = require("./protocols/anthropic-in.cjs");
const responsesIn = require("./protocols/responses-in.cjs");
const responsesOut = require("./protocols/responses-out.cjs");
const protocolUtil = require("../proxy/util.cjs");

/** 运行状态 */
const state = {
  server: null,
  running: false,
  port: 0,
  bind: "",
  startedAt: 0,
};

/** 常量时间字符串比较：长度不等直接 false（长度本身不是秘密），等长走 timingSafeEqual。
 *  用于 adminToken / readonlyToken 这类"进程内共享口令"的比对，避免逐字符短路被计时侧信道利用。 */
function safeEqual(a, b) {
  const x = Buffer.from(String(a == null ? "" : a), "utf8");
  const y = Buffer.from(String(b == null ? "" : b), "utf8");
  if (x.length !== y.length || x.length === 0) return false;
  try {
    return require("node:crypto").timingSafeEqual(x, y);
  } catch {
    return false;
  }
}

/** 解析 Bearer Token（兼容 Anthropic 客户端的 x-api-key 头） */
function authenticate(req) {
  const h = req.headers.authorization || "";
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  // Claude Code / Anthropic SDK 走的是 x-api-key 头：原代码注释声称兼容但只读了 Authorization，
  // 结果 Anthropic 客户端 100% 401。这里补上（Bearer 优先，其次 x-api-key）。
  const raw = (m ? m[1] : (req.headers["x-api-key"] || "")).trim();
  if (!raw) return { ok: false, status: 401, message: "缺少 Bearer Token（或 x-api-key 头）" };
  const r = keysStore.authenticate(raw);
  if (r.ok) return { ok: true, kind: "apikey", key: r.key };
  const c = lgwConfig.get();
  if (c.security.adminToken && safeEqual(raw, c.security.adminToken)) return { ok: true, kind: "admin" };
  if (c.security.readonlyToken && safeEqual(raw, c.security.readonlyToken)) return { ok: true, kind: "readonly" };
  // 口径：吊销已改为「停用」（可再启用）/「删除」（不可逆），401 文案统一成「已停用」
  const reason = r.reason === "disabled" || r.reason === "revoked" ? "密钥已停用" : r.reason === "expired" ? "密钥已过期" : "无效密钥";
  return { ok: false, status: 401, message: reason };
}

/** 限流判定（key 粒度）：每 key 每分钟 ratePerMin 次 */
const rateBuckets = new Map(); // keyId -> { windowStart, count }
/** 桶上限：超过就整体清一遍过期桶（key 被删除后桶不会自己消失，长期运行会只增不减） */
const RATE_BUCKET_MAX = 5000;
function checkRateLimit(key) {
  if (!key) return { ok: true };
  const now = Date.now();
  const limit = Number(key.ratePerMin) > 0 ? Number(key.ratePerMin) : lgwConfig.get().apiKeyRatePerMin;
  const b = rateBuckets.get(key.id) || { windowStart: now, count: 0 };
  if (now - b.windowStart >= 60000) { b.windowStart = now; b.count = 0; }
  b.count++;
  rateBuckets.set(key.id, b);
  if (rateBuckets.size > RATE_BUCKET_MAX) {
    for (const [id, bucket] of rateBuckets) {
      if (now - bucket.windowStart >= 60000) rateBuckets.delete(id);
    }
  }
  if (b.count > limit) return { ok: false, status: 429, message: `超过限流（${limit} req/min）` };
  return { ok: true };
}

/** 每 key 在途计数（配置里 `key.concurrency` 的落地点）。
 *  为什么必须有：全局闸门（concurrencyGuard）只管"别把主进程打爆"，
 *  它管不住"某一个 key 把全局并发配额吃光"——而创建密钥时用户明确填了「并发」这一项，
 *  不生效就是界面承诺了没兑现（审查发现该字段落库但无任何消费点）。 */
const keyInFlight = new Map(); // keyId -> 在途数
/** 申请一个 key 槽位。返回 { ok, limit, release() }；release 幂等，多次调用不会把计数减穿。
 *  非 API Key（admin/readonly 令牌）不参与每 key 限额，返回空释放器。 */
function acquireKeySlot(key) {
  const noop = { ok: true, limit: 0, release() {} };
  if (!key || !key.id) return noop;
  const raw = Number(key.concurrency);
  // 0 是显式语义「不限制本密钥并发」，不是脏值：此前这里用 `raw > 0` 判合法，
  // 于是填 0 会回落到默认 8 —— 用户想解除限流反而拿到一个更低的隐性上限，
  // 且界面上看不出差别（同仓 retrySameAccountCount 已用 `raw == null` 正确处理 0，口径应一致）。
  // 脏值（负数 / 非数字）仍回落默认，不视为不限。
  if (raw === 0) return noop;
  const limit = Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : KEY_CONCURRENCY_DEFAULT;
  const cur = keyInFlight.get(key.id) || 0;
  if (cur >= limit) return { ok: false, limit, release() {} };
  keyInFlight.set(key.id, cur + 1);
  let released = false;
  return {
    ok: true,
    limit,
    release() {
      if (released) return;
      released = true;
      const n = (keyInFlight.get(key.id) || 1) - 1;
      if (n <= 0) keyInFlight.delete(key.id);
      else keyInFlight.set(key.id, n);
    },
  };
}

/** 指纹脱敏：私有渠道头由外部插件按其签名授权处理；本地网关只传递宿主允许的
 * 受限材料，不在主仓复制渠道名单或私有协议。 */

/** 发送 JSON 响应 */
function sendJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded) return;
  // headersSent 之后 writeHead 会抛 ERR_HTTP_HEADERS_SENT（例如流式响应中途改走错误分支）
  if (res.headersSent) { try { res.end(); } catch { /* 已断 */ } return; }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-cache",
    ...extraHeaders,
  });
  res.end(payload);
}

/** 发送 SSE 头（流式响应前调用） */
function applyCors(req, res) {
  const c = lgwConfig.get();
  const origin = req.headers.origin;
  if (!origin) return;
  if ((c.corsOrigins || []).includes(origin) || c.corsOrigins.includes("*")) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, x-api-key, anthropic-version");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
}

/** 请求体读取（受 bodyLimitMb 钳制）
 *  三处加固：
 *  ① maxMb 非法时回落 4MB（原实现会让 max 变成 NaN，"超限"判定恒为 false = 无上限）；
 *  ② 客户端中途断开（aborted/close）时立即 reject——原实现只监听 end/error，
 *     断连后 Promise 永不 settle，请求处理器与监听器一直挂着；
 *  ③ 无论成功失败都摘掉全部监听器，避免同一 req 上残留 data 回调。 */
function readBody(req, maxMb, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const max = (Number(maxMb) > 0 ? Number(maxMb) : 4) * 1024 * 1024;
    const cleanup = () => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAbort);
      req.removeListener("close", onClose);
      signal?.removeEventListener("abort", onSignalAbort);
    };
    const done = (fn, v) => { if (settled) return; settled = true; cleanup(); fn(v); };
    function onData(c) {
      size += c.length;
      if (size > max) {
        done(reject, Object.assign(new Error("PAYLOAD_TOO_LARGE"), { code: "PAYLOAD_TOO_LARGE" }));
        return;
      }
      chunks.push(c);
    }
    function onEnd() { done(resolve, Buffer.concat(chunks)); }
    function onError(e) { done(reject, e); }
    function onAbort() { done(reject, Object.assign(new Error("REQUEST_ABORTED"), { code: "REQUEST_ABORTED" })); }
    function onClose() { if (!settled) onAbort(); }
    function onSignalAbort() { done(reject, Object.assign(new Error("请求已取消"), { status: 499 })); }
    if (signal?.aborted) { onSignalAbort(); return; }
    signal?.addEventListener("abort", onSignalAbort, { once: true });
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAbort);
    req.on("close", onClose);
  });
}

/** 请求体解析失败的统一回应（400/413），流式与非流式共用一套文案 */
function replyBodyError(res, e, bodyLimitMb) {
  const code = String(e && e.code);
  if (code === "PAYLOAD_TOO_LARGE") {
    sendJson(res, 413, { error: { type: "invalid_request_error", message: `请求体超过 ${bodyLimitMb}MB 上限` } });
    return;
  }
  if (code === "REQUEST_ABORTED") {
    // 客户端已断开：回应只是尽力而为，不写成"JSON 非法"以免误导排查
    sendJson(res, 400, { error: { type: "invalid_request_error", message: "请求体传输中断" } });
    return;
  }
  sendJson(res, 400, { error: { type: "invalid_request_error", message: "请求体不是合法 JSON" } });
}

/** 提示词库的**存储层**（惰性 require）：注入只走它自己的公开 API（listItems / getItem），
 *  与提示词库模块读写库的口径完全一致，不另建一套目录约定。
 *  为什么不用 prompts/index.cjs：那个入口只导出 register/boot/shutdown/emit/isRunning，
 *  没有任何"取提示词正文"的接口；而 store.cjs 是提示词库自己的持久化层，稳定且已冻结。
 *  这里仍做惰性 + 兜底：提示词库模块缺失时注入开关退化为不生效，绝不拖垮转发。 */
let promptsStoreCache = null;
function promptsStoreMod() {
  if (promptsStoreCache !== null) return promptsStoreCache || null;
  try { promptsStoreCache = require("../prompts/store.cjs") || false; } catch { promptsStoreCache = false; }
  return promptsStoreCache || null;
}

/** 提示词注入：按配置把提示词库里的**指定条目正文**前置到 messages。
 *  语义（与配置页文案一一对应）：
 *   · injectPrompt=false            → 不注入
 *   · injectPromptName 为空         → 不注入（本仓库没有"active 提示词"这个概念，
 *                                      不做"按 model/channel 自动匹配"的猜测：那等于替用户选提示词）
 *   · injectPromptName 指定了名字   → 从个人库按名字精确取一条，取到才注入
 *  名字不存在、条目为空、提示词库不可用——一律原样返回 body，转发不受任何影响。 */
async function maybeInjectPrompt(body) {
  const c = lgwConfig.get();
  if (!c.injectPrompt) return body;
  const name = String(c.injectPromptName || "").trim();
  if (!name) return body;
  const store = promptsStoreMod();
  if (!store) return body;
  try {
    const listed = store.listItems({ includeTrash: false });
    const items = Array.isArray(listed && listed.items) ? listed.items : [];
    const hit = items.find((it) => it && String(it.name || "").trim() === name);
    if (!hit || !hit.id) return body;
    const full = store.getItem(String(hit.id));
    const text = String((full && full.body) || "").trim();
    if (!text) return body;
    const next = JSON.parse(JSON.stringify(body));
    const msgs = Array.isArray(next.messages) ? next.messages : [];
    // 已有 system 消息时**合并进那一条**，而不是再插一条：
    // 上游对"多条 system"的处理不一致（有的只认第一条、有的报错），合并是唯一到处都安全的形式
    const at = msgs.findIndex((m) => m && m.role === "system");
    if (at >= 0) {
      const cur = typeof msgs[at].content === "string" ? msgs[at].content : "";
      msgs[at] = { ...msgs[at], content: `${text}\n\n${cur}`.trim() };
    } else {
      msgs.unshift({ role: "system", content: text });
    }
    next.messages = msgs;
    return next;
  } catch {
    return body; // 注入失败绝不能影响转发本身
  }
}

/** 对话写入记忆：chatToMemoryEnabled 开启时把请求摘要落进记忆中枢。
 *  【本期明确不接线 · 有意为之，不是遗漏】
 *  能力其实具备（memory/index.cjs 导出了 `get service()`，service.writeMemory() 是公开写入接口），
 *  但**不接**的理由是产品语义而不是技术：
 *    · 网关是高频转发面，一次 API 调用写一条记忆 = 把用户的记忆库变成请求流水账，
 *      而记忆库是「用户资产」（参与 WebDAV 同步、进 FTS 索引、进画像蒸馏），污染代价不可逆；
 *    · writeMemory 在多条合法路径上会返回 { ok:false }（索引只读模式 / 隐私模式暂停 / 内容为空），
 *      静默失败时用户既拿不到记忆也看不到原因，等于把开关做成"看起来生效"的假象；
 *    · 记忆内容策略（写哪一条消息、写多少、要不要脱敏后写）没有方案层面的定论，
 *      替用户拍板一个策略，比不接线更危险。
 *  因此：开关与调用点保留（schema 稳定，将来定策略后可直接接），
 *  但配置页**不再展示这个开关**，改为一行"本期未接线"的说明（见 ConfigLocalgwSection.vue
 *  的「未接线能力」区块）——让用户看到事实，而不是一个点了没反应的开关。
 *  本函数保留为唯一落点：将来接线时只改这里，调用方不动。 */
async function maybeWriteToMemory(body, channel, model, status) {
  const c = lgwConfig.get();
  if (!c.chatToMemoryEnabled) return;
  if (!memory) return;
  try {
    if (typeof memory.writeChat !== "function") return;
    const userMsg = (body.messages || []).filter((m) => m && m.role === "user").pop();
    if (!userMsg) return;
    // content 可能是字符串，也可能是 OpenAI 多模态数组：非文本形态不写，避免落进 "[object Object]"
    const rawContent = userMsg.content;
    const prompt = typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((p) => (p && p.type === "text" ? String(p.text || "") : "")).join("")
        : "";
    if (!prompt) return;
    await memory.writeChat({
      channel,
      model,
      prompt: prompt.slice(0, 2000),
      status,
      ts: Date.now(),
    });
  } catch { /* 静默 */ }
}

function aggregatedUsage(events, direction) {
  const usage = (events || []).findLast((ev) => ev.type === "usage")?.usage;
  if (!usage) return 0;
  return Math.max(0, Number(direction === "in" ? usage.prompt_tokens ?? usage.input_tokens : usage.completion_tokens ?? usage.output_tokens) || 0);
}

/** 积分优先模式下的显式渠道指定：模型改名覆盖 > 渠道锁定（与 routing.pick 同优先级）。
 *  固定渠道属于 fixed 策略，credit-first 下不参与；组请求的成员本身就是显式声明，
 *  由组的成员顺序兜底，不看这里。 */
function explicitChannelFor(model) {
  const cfg = lgwConfig.get();
  const override = cfg.models.overrides && cfg.models.overrides[model];
  if (override && override.channel) return String(override.channel);
  try { return String(models.channelLockOf(model) || ""); } catch { return ""; }
}

/** 非对话端点的统一准入：速率闸（+ 可选的每密钥并发闸）。
 *
 * 为什么必须有：这三个端点原先**完全不走限流**——`checkRateLimit` 此前只在对话主链路里被调用一次。
 * 于是持一把合法密钥就能用 `count_tokens`（POST + 最大数 MB 请求体 + JSON.parse + token 估算，
 * 是纯 CPU 活）绕开设置页里那个"每分钟请求数"，也绕开每密钥并发上限把主进程打满
 * （网关与 UI 同进程，没有第二个进程挡着）。目录类 GET 端点虽不打上游，同样需要速率闸，
 * 否则枚举与探测流量不受任何约束。
 *
 * 顺序要求：必须在读请求体**之前**调用。先收完整个 body 再判断，带宽与内存已经被消耗掉了，
 * 攻击成本仍落在网关身上，限流就失去一半意义。
 *
 * @param {object} opts
 * @param {boolean} [opts.needSlot] 是否额外占用每密钥并发槽（POST 计算类要占，GET 目录类不占）
 * @returns {boolean} true = 放行；false = 已就地回复拒绝，调用方必须直接 return
 */
function admitLightEndpoint(res, ctx, opts = {}) {
  const rl = checkRateLimit(ctx.key);
  if (!rl.ok) { noteLightReject(ctx, "rate"); sendJson(res, rl.status, { error: { message: rl.message } }); return false; }
  if (!opts.needSlot) return true;
  const slot = acquireKeySlot(ctx.key);
  if (!slot.ok) { noteLightReject(ctx, "concurrency"); sendJson(res, 429, { error: { message: `超过该密钥的并发上限（${slot.limit}）` } }); return false; }
  // 槽位必须在响应结束时归还；release 幂等，重复调用不会把计数减穿
  res.once("finish", () => { try { slot.release(); } catch { /* 已释放 */ } });
  res.once("close", () => { try { slot.release(); } catch { /* 已释放 */ } });
  return true;
}

/** 轻端点被拒的计数与限次告警。
 *  为什么不写进请求流水表：那张表的语义是"一次模型调用"（按渠道、模型、token 组织），
 *  把 token 估算与目录查询混进去会让统计与筛选全部失真。被拒时刻才是最有信息量的
 *  观测点，所以计数留在这里并在首/每 50 次各提示一次——既不静默，也不在持续滥用时刷屏。 */
const lightRejects = new Map();
function noteLightReject(ctx, reason) {
  const id = `${(ctx.key && ctx.key.id) || ctx.apiKeyPrefix || "anon"}|${reason}`;
  const hit = lightRejects.get(id) || { n: 0, warned: false };
  hit.n += 1;
  lightRejects.set(id, hit);
  if (!hit.warned || hit.n % 50 === 0) {
    hit.warned = true;
    try { console.warn(`[localgw] 非对话端点限流生效：密钥 ${id.split("|")[0]} 触发 ${reason}，累计拒绝 ${hit.n} 次`); } catch { /* 告警不影响响应 */ }
  }
}

/** 密钥未显式设置并发时的默认上限，也是脏值（负数/非数字）的安全回落值。
 *  注意与 `0` 的区别：0 是用户显式表达的「不限制」，脏值才是"没设对"。
 *  取 0 时本密钥不受**每密钥**限制，但仍受全局 concurrencyGuard 与排队闸门约束
 *  ——两级限流的意义就在于此：放开单键不等于放开整个网关。 */
const KEY_CONCURRENCY_DEFAULT = 8;

/** 暂时性阻塞原因：这些情况下"等一会儿或让一下就有号"，不该把整条渠道本轮排除。
 *  与 proxy/account-plan.cjs 的 BLOCK_CODES 取值一一对应（那边改名这里必须同步）。
 *  刻意不含 `mixed`（原因不一致，无法断定等一下就有）与 `status`/`no_credential`/
 *  `no_balance`/`balance_expired`/`no_account_at_all`（这些都是"等了也没用"）。 */
const TEMPORARY_BLOCK_CODES = new Set(["concurrency", "tried_this_round", "model_cooled"]);

async function handleCompletion(req, res, ctx, protocol) {
  const t0 = Date.now();
  const c = lgwConfig.get();
  const ac = new AbortController();
  const close = () => { if (!res.writableEnded) ac.abort(new Error("客户端已断开")); };
  res.once("close", close);
  let releaseBody, releaseGlobal, slot, deadline, heartbeat, releaseAuthority, attemptLedger;
  let body, sink, channelUsed = "", forwardResult;
  // 被「同账号原地重发」推迟的号池记账（见下面 retryPolicy.advice 那段注释）。
  // 声明在函数作用域而不是循环内：转发抛出时也要能在外层 catch 里补记，
  // 否则一次异常就把「该罚的号没罚」变成偶发现象。
  let pendingPenalty = null;
  const replayPending = () => {
    if (!pendingPenalty) return;
    const p = pendingPenalty;
    pendingPenalty = null;
    try {
      if (p.mode === "extension") forwarder.applyExtensionFailure(p.accountId, p.model, p.error);
      else forwarder.applyFailure(p.accountId, p.model, p.cls, p.message);
    } catch { /* 记账失败绝不能反过来打挂这次转发（与执行器内层同一纪律） */ }
  };
  const attempts = [];
  let requestState, authorizedChannels;
  try {
    requestState = requests.begin(ctx.requestId, ac, ctx.apiKeyPrefix);
    releaseAuthority = watchKey(ctx, ac, () => requestState.channel ? [requestState.channel] : authorizedChannels);
    const raw = await readBody(req, c.bodyLimitMb, ac.signal);
    try { body = JSON.parse(raw.toString("utf8") || "{}"); }
    catch { sendJson(res, 400, { error: { message: "请求体不是有效 JSON" } }); return; }
    if (protocol === "anthropic" || protocol === "responses") {
      const converted = (protocol === "anthropic" ? anthropicIn : responsesIn).toInternal(body);
      if (!converted.ok) { sendJson(res, 400, { type: "error", error: { type: "invalid_request_error", message: converted.message } }); return; }
      body = converted.body;
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.messages) || !body.messages.length) {
      sendJson(res, 400, { error: { message: "messages 必须为非空数组" } }); return;
    }
    const invalid = protocolUtil.validateChatBody(body);
    if (invalid) { sendJson(res, 400, { error: { message: invalid } }); return; }
    body = await maybeInjectPrompt(body);
    requestState.model = String(body.model || "");
    requestState.phase = "排队";
    const model = String(body.model || "").trim();
    if (!model) { sendJson(res, 400, { error: { message: "缺少 model 字段" } }); return; }
    const allowed = ctx.isApiKey && ctx.key?.scopes?.length && !ctx.key.scopes.includes("*") ? new Set(ctx.key.scopes) : null;
    const authorizeChannel = catalogAuthorization(ctx);
    const snapshot = await models.prepare({ ...catalogContext(ctx, authorizeChannel), signal: ac.signal });
    const declared = models.bindings(model, new Set(), snapshot).filter((m) => !allowed || allowed.has(m.channel));
    // 模型组先解析：组存在但成员渠道全被关闭时 declared 是空数组，错误文案要说清是「组没有可用成员」
    const group = models.groupSpec(model, snapshot);
    if (!declared.length) {
      if (group && !allowed) {
        sendJson(res, 503, { error: { message: `模型组「${model}」当前没有可用成员（渠道被关闭或执行来源未打开）`, code: "MODEL_GROUP_EMPTY" } });
        return;
      }
      // 相近名提示只加在 404 分支：403 是受限密钥（scopes 不含 *），此时若按全目录给提示，
      // 等于把这个 key 本不该知道"存在哪些模型"泄露出去。
      let hintText = "";
      if (!allowed) {
        try {
          hintText = modelHint(model, models.list(snapshot).map(m => ({ id: m.display })));
        } catch { /* 提示是附加价值，取不到目录也照常返回原错误，绝不因它把 404 变成 500 */ }
      }
      sendJson(res, allowed ? 403 : 404, { error: { message: (allowed ? "模型没有已授权的渠道绑定" : "模型未配置或已关闭") + (hintText ? "。" + hintText : ""), code: "MODEL_NOT_CONFIGURED" } });
      return;
    }
    const bindings = [];
    for (const binding of declared) {
      if (binding.unavailable) continue;
      try {
        const captured = services.check(binding.channel, () => authorizeChannel(binding.channel));
        bindings.push({ ...binding, serviceRef: captured.ref, scriptHost: captured.scriptHost === true });
      } catch { /* Unavailable sources must not reach routing/account selection. */ }
    }
    if (!bindings.length) {
      sendJson(res, 503, { error: { message: group
        ? `模型组「${model}」的成员渠道当前都不可执行（执行插件未启用、未就绪或未打开该渠道）`
        : "执行插件未启用、未就绪或未打开该渠道", code: "FORWARD_PLUGIN_UNAVAILABLE" } });
      return;
    }
    // 能力过滤：请求明确要 tools/images/video 时，先剔除声明确实不支持的候选；
    // 过滤后一个都不剩就保留原候选（宁可让上游回明确的 400，也不在网关层制造无解）。
    const needs = routeAssist.requestNeeds(body);
    if (c.routing.needsFilter !== false && routeAssist.hasNeeds(needs)) {
      const capable = bindings.filter((binding) => routeAssist.supportsBinding(binding, needs));
      if (capable.length) bindings.splice(0, bindings.length, ...capable);
    }
    // 脚本宿主渠道（ai.opencode-host@1）没有号池账号，路由候选不能只从
    // channelsWithAccounts() 里选；这里只把本次实际捕获且确认由脚本宿主执行的渠道
    // 作为额外候选交给路由层，普通号池型插件渠道不在此列。
    const scriptChannels = [...new Set(
      bindings.filter((binding) => binding.scriptHost === true).map((binding) => binding.channel)
    )];
    // 组成员按「渠道 + 实际模型」逐个选：同一渠道可以挂多个成员，渠道级 pick 会永远只命中第一条。
    const groupRows = group ? bindings.filter((m) => m.groupName) : [];
    const groupMode = groupRows.length > 0;
    // While queued, loss of every candidate channel cancels the waiter. Once an
    // attempt starts, revocation is scoped to that attempt's actual channel.
    authorizedChannels = bindings.map(binding => binding.channel);
    if (ctx.isApiKey) {
      const rl = checkRateLimit(ctx.key);
      if (!rl.ok) { sendJson(res, rl.status, { error: { message: rl.message } }); return; }
    }
    slot = acquireKeySlot(ctx.key);
    if (!slot.ok) { sendJson(res, 429, { error: { message: `超过该密钥的并发上限（${slot.limit}）` } }); return; }
    const bodyKey = require("node:crypto").createHash("sha256").update(JSON.stringify(body)).digest("hex");
    // 同 body 去重（同一密钥对同一请求体的并发重试串行化）。总闸 settings.proxy.dedupeSameBody：
    // 改造前队列是无条件排的，用户在设置页关掉**没有任何效果**（配置项零消费），
    // 长流式期间的客户端重试一律被塞进 dedupeWaitMs 排队，观感就是「网关自己把重试吃了」。
    // 关掉 = 并发直发（会更像机器，也更容易把上游的拦截窗口续期），所以默认仍为开。
    const dedupeOn = retryPolicy.proxySettings().dedupeSameBody !== false;
    if (dedupeOn) {
      releaseBody = await bodyQueue.acquire(`${ctx.apiKeyId || ctx.apiKeyPrefix}:${protocol}:${bodyKey}`, c.dedupeWaitMs, ac.signal);
    }
    concurrencyGuard.max = c.concurrency;
    concurrencyGuard.maxQueue = Math.min(512, c.concurrency * 4);
    releaseGlobal = await concurrencyGuard.acquire(c.queueTimeoutMs, ac.signal);
    ac.signal.throwIfAborted();
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (value) => sendJson(res, res.statusCode || 200, value);
    sink = (protocol === "anthropic" ? anthropicOut : protocol === "responses" ? responsesOut : openaiOut).create({
      res, reqId: ctx.requestId, requestedModel: model, wantStream: !!body.stream,
      estInputTokens: () => 0,
    });
    if (body.stream) heartbeat = setInterval(() => {
      if (res.headersSent && !res.writableEnded && !res.destroyed && !res.writableNeedDrain) sink.keepAlive();
    }, 15000);
    const excluded = new Set(routing.channelsWithAccounts().filter((ch) => !bindings.some((m) => m.channel === ch)));
    // 组内成员级排重：同一渠道的不同模型要分开判死，不能因为一个模型失败把整条渠道排掉
    const blockedMembers = new Set();
    const triedAccounts = new Map();
    // 同账号原地重发的位次表：accountId → { transient, rate }。
    // 按**账号**而不是按请求计次：一次请求可能横跨好几个号，用全局计数会让第一个号
    // 把预算吃光、后面的号一次都不重发（与旧实现 transientRetried / rateRetried 同口径）。
    const resends = new Map();
    const budget = c.routing.failover === false ? 1 : Math.max(1, Math.min(10, Math.floor(c.routing.maxRetriesPerRequest || 3)));
    const totalBudget = body.stream ? c.streamTotalTimeoutMs : c.requestTimeoutMs;
    const until = totalBudget > 0 ? Date.now() + totalBudget : Infinity;
    attemptLedger = createAttemptLedger({ limit: budget, deadlineAt: Number.isFinite(until) ? until : null, signal: ac.signal });
    if (totalBudget > 0) deadline = setTimeout(() => ac.abort(Object.assign(new Error("请求总时限已到"), { code: "TIMEOUT" })), totalBudget);
    if (protocol !== "openai") sink.writeHead();
    // 积分优先：组策略 credit 或全局策略 credit-first 时，选号上提为「一次定号」——
    // 先跨渠道按积分档位挑出唯一账号+渠道+真实模型，再交给执行器并钉住，执行器不再换号。
    // 资格判定仍由 accountPlan 负责（credit-picker 不复制任何规则）。
    const creditCatalogExclude = (ch, realModel) => {
      try { return snapshot.catalog.excludedAccounts(ch, realModel); } catch { return []; }
    };
    const explicitChannel = groupMode ? "" : explicitChannelFor(model);
    // 会话粘性：同一个对话（模型 + 首条 user 消息）上次成功用过哪个号，下次优先还用它。
    // sticky=off 时返回空串，整条链路零开销。
    const convKey = routeAssist.stickyKeyFor(body, req.headers);

    // 全渠道都没有可用账号时的两条出路，由配置里的策略开关决定走哪条：
    //   ① 默认：不花掉一次上游请求，把「最早恢复时刻」随 429 + Retry-After 交回客户端（见循环出口）；
    //   ② 显式开启 poolWideRetryEnabled：违约强试恢复最早的号一次，能拿到上游真实错误与恢复时刻，
    //      代价是这一次撞击会把上游的限流窗口再续一次，整池因此更难自愈。
    // 开关关着时这里一次判定都不算（健康路径零额外开销）。
    let bestEffort = null;
    if (retryPolicy.proxySettings().coolPolicy?.poolWideRetryEnabled === true && c.routing.failover !== false) {
      const anyEligible = bindings.some((m) => {
        try { return pool.accountPlan(m.channel, undefined, [], 0, m.realModel).some((r) => r.eligible); } catch { return false; }
      });
      if (!anyEligible) {
        const recovery = routeAssist.earliestRecovery(bindings, Date.now());
        // 只有拿到"具体哪个 cooling 号"才谈得上强试；纯渠道级/模型级冷却没有可派的号，
        // 那正是更该走默认出口（换渠道或等）的情形。
        bestEffort = recovery && recovery.binding && recovery.accountId ? recovery : null;
      }
    }

    let loops = 0;
    // 强制派号：同账号原地重发与上面那条可选的违约强试都要求
    // 「就是这一号，别看它冷却了就悄悄换人」。
    // 形如 { accountId, channel, memberKey } —— 必须带渠道：round-robin / 模型组 / 积分优先
    // 这几条路，下一轮 pick 出来的渠道**不一定**还是刚才那个，把 A 渠道的号强制派给 B 渠道
    // 会静默落回 B 的首个可用号，于是「同账号重发」名不副实，且被推迟的那笔账会被无声丢掉。
    let forcedPin = null;
    while (attemptLedger.remaining > 0 && loops++ < 128) {
      ac.signal.throwIfAborted();
      let binding, pinAccountId = "";
      if (bestEffort) {
        // 强试只发生一次：这次要的就是上游那句真实 429 与它的恢复时刻。
        // 这个号**必定**处于 cooling，不加 forcePreferred 会被 eligible 闸挡回 no_account，
        // 整条兜底就此静默失效，所以走与原地重发同一条通道。
        binding = bestEffort.binding;
        pinAccountId = bestEffort.accountId;
        bestEffort = null;
        forcedPin = { accountId: pinAccountId, channel: binding.channel, memberKey: groupMode ? routing.groupMemberKey(binding) : "" };
      } else if (groupMode && group.strategy === "credit") {
        const picked = creditPicker.pick({
          bindings: groupRows, excludeChannels: excluded, excludeMembers: blockedMembers, triedAccounts,
          catalogExcludeAccounts: creditCatalogExclude,
          scopeOf: (item) => routing.groupMemberKey(item),
        });
        if (picked) {
          binding = picked.binding;
          pinAccountId = picked.row.account.id;
        } else {
          // 积分选号只认号池账号；全部落空时回落到组内其他可执行成员（含脚本宿主渠道）。
          binding = routing.pickGroupMember(groupRows, "priority", excluded, blockedMembers, `group:${group.name}`, scriptChannels);
          if (!binding) break;
        }
      } else if (!groupMode && c.routing.strategy === "credit-first") {
        const picked = creditPicker.pickWithExplicit({
          bindings, excludeChannels: excluded, triedAccounts,
          catalogExcludeAccounts: creditCatalogExclude,
          scopeOf: (item) => item.channel,
          explicitChannel, failover: c.routing.failover !== false,
        });
        if (picked) {
          binding = picked.binding;
          pinAccountId = picked.row.account.id;
        } else {
          const channel = routing.pick(model, [...excluded], scriptChannels);
          if (!channel) break;
          binding = bindings.find((m) => m.channel === channel);
          if (!binding) {
            excluded.add(channel);
            if (c.routing.failover === false) break;
            continue;
          }
        }
      } else if (groupMode) {
        // 组请求不看全局路由策略：成员顺序 / 轮询由组自己决定，失败自动换下一个还能用的成员
        binding = routing.pickGroupMember(groupRows, group.strategy, excluded, blockedMembers, `group:${group.name}`, scriptChannels);
        if (!binding) break;
      } else {
        const channel = routing.pick(model, [...excluded], scriptChannels);
        if (!channel) break;
        binding = bindings.find((m) => m.channel === channel);
        if (!binding) {
          // fixed / 模型覆盖 / 渠道锁定可能选出一个没有可用执行绑定的渠道。
          // failover 关掉时必须按「固定渠道不可用」直接失败，不能悄悄换到别的渠道。
          excluded.add(channel);
          if (c.routing.failover === false) break;
          continue;
        }
      }
      const channel = binding.channel;
      // 账号排重键：普通模型按渠道；组按「渠道 + 实际模型」（同渠道不同模型的可用账号可能不同）
      const accountScope = groupMode ? routing.groupMemberKey(binding) : channel;
      // 选号增强：同渠道多号时按计划钉住首选（单号渠道返回空串，行为与改动前完全一致）。
      // 顺序尊重号池自己的 poolStrategy，计划只叠加粘性、退避、垫底与熔断。
      if (!pinAccountId) {
        pinAccountId = routeAssist.pinForBinding(binding, {
          state: routeState.snapshot(),
          stickyKey: convKey,
          needs,
          tried: [...(triedAccounts.get(accountScope) || [])],
        });
      }
      // 强制派号：优先级最高，且必须**核对渠道归属**后才生效。
      // pinForBinding 的返回值在这里一并作废：它是按「可用」排序算出的首选，
      // 与「刻意重用一个刚失败的号」是两回事。
      let pinForced = false;
      if (forcedPin) {
        const want = forcedPin;
        forcedPin = null;
        const sameLane = want.channel === channel
          && (!groupMode || want.memberKey === routing.groupMemberKey(binding));
        if (sameLane) {
          pinAccountId = want.accountId;
          pinForced = true;
        } else {
          // 换渠道/换成员了 —— 同账号重发的前提不成立（把 A 的号派给 B 只会静默回落成
          // 「B 的首个可用号」，既不是原渠道也不是原账号）。这时**必须把上一轮推迟的账补记**，
          // 否则一次真实的 5xx 就这样悄悄免单，熔断计数被无声地少记一次。
          replayPending();
        }
      }
      channelUsed = channel;
      requestState.phase = "等待上游";
      requestState.channel = channel;
      requestState.attempts = attemptLedger.used + 1;
      sink.resetAttempt();
      let committed = false, outputBytes = 0, usage = null, finish = "stop";
      const REFUSAL_MARKERS = ["作为一个人工智能语言模型", "作为一个人工智能助手", "无法回答此类问题", "未学习如何回答这个问题"];
      let accumulatedText = "";

      const attemptAc = new AbortController();
      const combinedSignal = AbortSignal.any([ac.signal, attemptAc.signal]);
      // 数据块之间的空闲上限（可配 routing.streamIdleTimeoutMs）；首块的武装不从这里取，见下
      const idleLimitMs = body.stream ? Math.max(1000, Number(c.routing.streamIdleTimeoutMs) || 30000) : 0;
      let idleTimer = null;
      const armIdle = (ms) => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          attemptAc.abort(Object.assign(new Error(`上游响应静默超时（${Math.round(ms / 1000)}秒无新数据）`), { code: "STREAM_STALL" }));
        }, ms);
      };
      const resetIdle = () => {
        if (idleLimitMs > 0 && !attemptAc.signal.aborted) armIdle(idleLimitMs);
      };
      // 首块（含等响应头）按 prompt 规模放大预算，复用 network/http.cjs 的 firstByteBudgetMs
      //（基准 30s + 每万输入 token +1s、封顶 180s）：固定 30s 会从宿主层误杀超大 prompt 的
      // 慢首字节（实测 54 万 token 蒸馏请求首字节 35–38s）——与标准链当年引入 firstByteBudgetMs
      // 完全同一根因；第二块起才回到「相邻数据块空闲」的严判据。非流式（idleLimit=0）不武装。
      if (idleLimitMs > 0) armIdle(Math.max(idleLimitMs, require("../network/http.cjs").firstByteBudgetMs(raw)));

      const emit = async (ev) => {
        resetIdle();
        if (ev.type === "delta") {
          if (!protocolUtil.hasConsumableDelta(ev.delta || {})) return;
          const textChunk = String(ev.delta?.content || ev.delta?.text || "");
          accumulatedText += textChunk;
          // Refusal Guard：未提交给客户端前识别假 200 套话拒答
          if (!committed && accumulatedText.length < 250 && REFUSAL_MARKERS.some(m => accumulatedText.includes(m))) {
            throw Object.assign(new Error("上游安全套话拒答（触发容错避让）"), { code: "REFUSAL_BLOCKED", status: 502 });
          }
          outputBytes += Buffer.byteLength(JSON.stringify(ev.delta));
          if (outputBytes > 16 * 1024 * 1024) throw Object.assign(new Error("上游输出超过网关限制"), { status: 413 });
          if (body.stream && !committed) { if (protocol === "openai") sink.writeHead(); committed = true; }
          requestState.phase = "接收响应";
          sink.onDelta(ev.delta);
        } else if (ev.type === "usage") { usage = ev.usage; sink.onUsage(usage); }
        else if (ev.type === "finish") {
          finish = ev.reason || "stop";
          if (!committed && finish === "content_filter") {
            throw Object.assign(new Error("上游安全过滤拒答（content_filter）"), { code: "REFUSAL_BLOCKED", status: 502 });
          }
          sink.onFinish(finish);
        }
        await waitForDrain(res, ac.signal);
      };
      try {
        // 每次尝试前清掉上一轮的推迟记账：sink 是闭包，跨轮复用会把旧账号的失败记到新账号头上。
        pendingPenalty = null;
        // 标准链与插件链的 onFailure 签名不同（(id,model,cls,message) vs (id,model,cause)），
        // 用 mode 标签区分，补记时各走各的 forwarder 入口，不在这里做字段拼装翻译。
        const penaltySink = binding.serviceRef?.kind === "extension"
          ? (accountId, model, error) => { pendingPenalty = { mode: "extension", accountId, model, error }; }
          : (accountId, model, cls, message) => { pendingPenalty = { mode: "standard", accountId, model, cls, message }; };
        forwardResult = await forwarder.forward({ ...body, model: binding.realModel }, channel, binding.realModel, model,
          { ...ctx, serviceRef: binding.serviceRef, clientHeaders: req.headers, clientRawHeaders: req.rawHeaders,
            stateContext: () => executionStateContext(ctx), authorize: () => !combinedSignal.aborted && authorizeChannel(channel),
            catalogExcludeAccounts: () => snapshot.catalog.excludedAccounts(channel, binding.realModel),
            catalogModels: accountId => snapshot.catalog.accountModels(channel, accountId), attempt: attemptLedger.used + 1,
            attemptsRemaining: attemptLedger.remaining - 1, attemptLedger, excludeAccounts: [...(triedAccounts.get(accountScope) || [])],
            pinAccountId, pinForced, penaltySink }, Number.isFinite(until) ? Math.max(1, until - Date.now()) : 0, emit, combinedSignal);
      } catch (err) {
        if (!committed && (err.code === "STREAM_STALL" || err.code === "REFUSAL_BLOCKED")) {
          // 断流与内容拒答必须分档，二者语义完全不同：
          //   · 断流（STREAM_STALL）——可能与这个号此刻的链路状态有关，换号有意义，
          //     且该留一次退避观察，故作用域记 upstream（沿用既有行为，本次不动）；
          //   · 内容拒答（REFUSAL_BLOCKED）——是**本次提问**触发了安全策略，与"这个号
          //     能不能用这个模型"没有因果关系。原先它复用 model_blocked，后果是三重误伤：
          //     ①forwarder 给该账号×该模型记 5 分钟负缓存；②被判 hopeless 而放弃换号
          //     （而恰恰是"换一家"最可能问出来）；③日志把它显示成模型级故障，误导排查。
          // 作用域取 invocation：与账号无关的判定由 NON_ACCOUNT_SCOPES 单点负责，
          // 这里不再另写一份豁免条件。
          const refused = err.code === "REFUSAL_BLOCKED";
          forwardResult = {
            ok: false,
            status: refused ? 502 : 504,
            errCode: refused ? "content_refused" : "timeout",
            switchable: true,
            failureScope: refused ? "invocation" : "upstream",
            error: err.message,
            accountId: pinAccountId,
          };
        } else {
          throw err;
        }
      } finally {
        clearTimeout(idleTimer);
      }
      requestState.attempts = attemptLedger.used;
      // committed 取两者之或：本地 sink 已写响应头，或转发层已向客户端吐出可消费内容。
      // 只看局部变量时，非流式 / 降级重发路径会把「已输出」记成 false，日志漏标。
      attempts.push({ channel, model: binding.realModel,
        // 派号失败时把"为什么没号"记进 code（而不是笼统的 no_account）：
        // 这条审计链是"全部候选都因并发满被跳过"这一聚合结论的唯一数据来源，
        // 缺了它上层就只能猜，而猜错的文案会直接把人引向无效的处置。
        code: forwardResult.errCode === "no_account" && forwardResult.noAccountCode ? forwardResult.noAccountCode : (forwardResult.errCode || "ok"),
        ...(forwardResult.errCode === "no_account" && forwardResult.error ? { note: forwardResult.error } : {}),
        ms: forwardResult.ms || 0, committed: committed || forwardResult.committed === true,
        ...(forwardResult.accountId ? { accountId: forwardResult.accountId } : {}),
        ...(forwardResult.executionFacts?.length ? { executionFacts: forwardResult.executionFacts } : {}) });
      if (forwardResult.accountId) {
        if (!triedAccounts.has(accountScope)) triedAccounts.set(accountScope, new Set());
        triedAccounts.get(accountScope).add(forwardResult.accountId);
      }
      if (forwardResult.ok) {
        routing.markSucceeded(channel);
        // 成功写回：清退避/垫底，并把这个对话钉在刚成功的号上（下一轮优先复用它）。
        if (forwardResult.accountId) {
          routeState.markSuccess(forwardResult.accountId);
          if (convKey) routeState.stickySet(convKey, forwardResult.accountId);
        }
        sink.endOk(finish, protocol === "openai" && body.stream && body.stream_options?.include_usage === false ? null : usage);
        break;
      }
      // ── 同账号原地重发（把 retrySameAccountCount / rateRetryDelayMs 接回数据面）────────
      // 判据全部在 localgw/retry-policy.cjs（纯函数、可单测），这里只负责落地三件事：
      //   ① 把这次失败的**全部记账**（号池冷却 + 退避/沉底/excluded/渠道降级）整体推迟；
      //   ② 从 triedAccounts 里放掉这个号，并强制把它再派一次；
      //   ③ 把这一次如实记进 attempts（审计链里「同一个号连着打两次」必须看得见）。
      //
      // 为什么记账必须推迟：5xx 三连即触发账号熔断（pool.noteServerError 默认 3 次/30min），
      // 429 一次即沉底 30 分钟。而执行器是在自己的 catch 里就地调 applyFailure 的 ——
      // 不推迟的话，「吸收一次网络抖动」这个动作本身先把号罚停，重发沦为
      // 「等 1 秒再给这个号判死刑」。补记函数 replayPending 在循环外定义：
      // **只有决定不重发（或换渠道导致重发前提不成立）时才落账**，与已下线旧实现
      // （废弃 proxy/server.cjs:1166-1204 的 `continue` 跳过 `applyCool`）逐条同语义。
      if (forwardResult.accountId) {
        const used = resends.get(forwardResult.accountId) || { transient: 0, rate: 0 };
        const resend = retryPolicy.advice({
          errCode: forwardResult.errCode,
          failureScope: forwardResult.failureScope,
          committed: committed || forwardResult.committed === true,
          switchable: forwardResult.switchable,
          cancelled: ac.signal.aborted,
          retryAfterMs: forwardResult.retryAfterMs,
          errorText: forwardResult.error,
          transientUsed: used.transient,
          rateUsed: used.rate,
          // 减 1 = 排除「重发自己」即将占用的那一格；余量必须 ≥1，
          // 否则一次抖动会把整次请求的故障转移预算用光（外层直接 no_route）。
          remaining: attemptLedger.remaining - 1,
        });
        if (resend.action === "resend") {
          if (resend.kind === "rate") used.rate = 1; else used.transient += 1;
          resends.set(forwardResult.accountId, used);
          const tried = triedAccounts.get(accountScope);
          if (tried) tried.delete(forwardResult.accountId);
          forcedPin = { accountId: forwardResult.accountId, channel, memberKey: groupMode ? routing.groupMemberKey(binding) : "" };
          attempts.push({ channel, model: binding.realModel, code: "resend", ms: resend.delayMs,
            committed: false, accountId: forwardResult.accountId, note: resend.reason });
          if (resend.delayMs > 0) {
            // 可中断退避：客户端断开 / 总时限到点时必须立刻醒。退避不是无限等价的，
            // 让一个已经被放弃的请求再挂 1 秒，是拿真实用户体感换一次注定无人接收的重发。
            // 定时器**故意不 unref**：此刻响应还在飞行中，进程不该因为"只剩这个定时器在等"
            // 而提前退出（unref 会让这条 await 永远悬不到 resolve）。
            await new Promise((resolve) => {
              const done = () => { clearTimeout(t); ac.signal.removeEventListener?.("abort", done); resolve(); };
              const t = setTimeout(done, resend.delayMs);
              ac.signal.addEventListener?.("abort", done, { once: true });
            });
          }
          continue;
        }
      }
      // 决定不重发（含 committed / 不可换号 / 已取消这几条 break 路径）：把推迟的账补记上
      replayPending();
      if (committed || forwardResult.switchable === false || ac.signal.aborted) break;
      // 失败写回：只对「还没向客户端吐过内容」的失败记状态 —— 已吐字后的超时多半是客户端断开，
      // 罚账号会让它在接下来 15 分钟里被无谓地排到后面。
      if (forwardResult.accountId) {
        const action = routeAssist.failureAction(forwardResult.errCode, forwardResult.failureScope);
        if (action === "rest") routeState.markFailure(forwardResult.accountId);
        else if (action === "sunk") routeState.markSunk(forwardResult.accountId);
      }
      const accountsLeft = !!forwardResult.accountId
        && require("../proxy/pool.cjs").accountPlan(channel, undefined, [...(triedAccounts.get(accountScope) || [])], 0, binding.realModel).some((r) => r.eligible);
      if (groupMode) {
        // 组内成员级故障转移：模型不存在 / 账号都不可用时只判死这个成员，
        // 同渠道的其它成员（另一个模型）仍然保留在候选里。
        // hopeless 的判定同样要排除暂时性无号：都忙不代表这个组内成员不行，
        // 判死会让它在后续候选轮次里直接消失，与单渠道分支犯的是同一个错。
        const hopeless = (!forwardResult.accountId && !TEMPORARY_BLOCK_CODES.has(forwardResult.noAccountCode)) || ["not_found", "model_blocked", "model_config"].includes(forwardResult.errCode);
        if (!accountsLeft || hopeless) blockedMembers.add(routing.groupMemberKey(binding));
        if (!accountsLeft && !retryPolicy.isNonAccountScope(forwardResult.failureScope) && ["server", "timeout"].includes(forwardResult.errCode)) routing.markFailed(channel);
      } else {
        if (forwardResult.accountId && !accountsLeft) {
          excluded.add(channel);
          if (!retryPolicy.isNonAccountScope(forwardResult.failureScope) && ["server", "timeout"].includes(forwardResult.errCode)) routing.markFailed(channel);
        }
        // 无号时先看原因：暂时性阻塞（都忙 / 本轮已试 / 模型冷却）不该把整条渠道本轮排除，
        // 否则越繁忙的健康渠道越先被摘掉，流量被挤给冷闲渠道——这是一种反向负载分配。
        if (!forwardResult.accountId && !TEMPORARY_BLOCK_CODES.has(forwardResult.noAccountCode)) {
          excluded.add(channel);
        }
      }
      // 一次上游都没发出、且试过的候选全部因并发满被跳过 → 给出聚合结论。
      // 判据要求"原因唯一"，混着别的原因时宁可不说法（见 concurrency-hint.cjs）。
      if (!forwardResult?.ok && !forwardResult?.accountId && attempts.length) {
        // 上游尝试次数取台账实际用量：只有"一个上游请求都没发出去"时才有资格说"都没开始"。
        const agg = concurrencyBlockedMessage(attempts, attemptLedger?.used || 0);
        if (agg) forwardResult = { ...forwardResult, error: agg, errCode: "concurrency", status: 503 };
      }
      if (c.routing.failover === false) break;
    }
    // 循环出口兜底补记：走到这里若还压着一笔账，说明它是在某次 `break` 的前一刻
    // 被推迟的（渠道被 excluded、预算耗尽、failover 关闭等），不补就等于这次 5xx 免单。
    replayPending();
    // 「一个上游请求都没发出去」是这条分支的前提：只要真发出去过，客户端就该拿到上游的
    // 真实错误，而不是网关自己算出来的时刻。只有全渠道都无号可选时才会一次都没发。
    //
    // 为什么在这里回 429 而不是 503：503 在客户端语义里是"网关坏了"，会触发重连、
    // 换密钥这类完全错误的反应；真实情况是"这里的量到顶了，某个时刻会自己好"，
    // 429 + Retry-After 才是客户端能正确消费、并且真会照着等的那一档。
    // 时刻取**最早**而不是最晚：号是逐个恢复的，报最晚会让客户端多睡一段本不必睡的时间。
    let cooldownReplied = false;
    if (!forwardResult && !attempts.length && !groupMode && !res.writableEnded && !res.destroyed) {
      const recovery = routeAssist.earliestRecovery(bindings, Date.now());
      if (recovery) {
        const when = new Date(recovery.resetAt);
        const now = new Date();
        const sameDay = when.toDateString() === now.toDateString();
        const clock = `${sameDay ? "今天" : `${when.getMonth() + 1}月${when.getDate()}日`}${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
        const seconds = Math.max(1, Math.ceil((recovery.resetAt - now.getTime()) / 1000));
        // Retry-After 必须在写状态行之前挂上（各协议的 endErr 都不接受额外响应头参数）
        try { if (!res.headersSent) res.setHeader("retry-after", String(seconds)); } catch { /* 头已提交：退化成只靠文案带时刻 */ }
        forwardResult = { ok: false, status: 429, errCode: "routing_cooldown",
          error: `号池当前全部处于冷却期，${clock} 起陆续恢复；网关未提前重发（那只会把上游窗口再续一次）` };
        sink.endErr(429, forwardResult.error, "rate_limit_error", "routing_cooldown");
        cooldownReplied = true;
      }
    }
    if (!cooldownReplied && !forwardResult?.ok && !res.writableEnded && !res.destroyed) {
      const noRoute = group ? `模型组「${model}」当前没有可用成员` : "当前没有可用渠道";
      sink.endErr(forwardResult?.status || 503, forwardResult?.error || noRoute, "upstream_error",
        forwardResult?.errCode || (group ? "no_group_member" : "no_route"));
    }
    const ok = forwardResult?.ok === true;
    const ms = Date.now() - t0;
    const events = forwardResult?.events;
    oplog.insert({ ts: Date.now(), apiKeyPrefix: ctx.apiKeyPrefix, channel: channelUsed, model, status: ok ? "success" : forwardResult?.errCode === "cancelled" ? "cancelled" : "error", ms,
      promptTokens: aggregatedUsage(events, "in"), completionTokens: aggregatedUsage(events, "out"), errCode: forwardResult?.errCode,
      sensitiveHits: forwardResult?.outboundHits || "", attempts });
    // 落账必须带上 accountId：号池每行的「今日 N 次 · N」就靠它，缺了这一维，
    // "整池为什么同时冷却"这类问题在界面上永远查不出是哪个号烧的（历史回归）。
    if (ok) usagehook.afterRequest({
      apiKeyId: ctx.apiKeyId, channel: channelUsed, model, ms,
      promptTokens: aggregatedUsage(events, "in"), completionTokens: aggregatedUsage(events, "out"),
      accountId: forwardResult?.accountId || "", accountName: forwardResult?.accountName || "",
    });
    await maybeWriteToMemory(body, channelUsed, model, ok ? "success" : "error");
  } catch (e) {
    // 异常路径同样要把推迟的账补记：emit 抛错、sink 写失败这些都会在「执行器已经
    // 报告了失败」之后才炸，此时 pendingPenalty 里正压着一条真实的账号故障。
    replayPending();
    const status = ac.signal.aborted ? ac.signal.reason?.code === "TIMEOUT" ? 504 : 499 : /QUEUE/.test(e?.message) ? 429 : e?.status || 502;
    if (attempts.length) oplog.insert({ ts: Date.now(), apiKeyPrefix: ctx.apiKeyPrefix, channel: channelUsed, model: body?.model || "", status: status === 499 ? "cancelled" : "error", ms: Date.now() - t0, errCode: status === 504 ? "timeout" : status === 499 ? "cancelled" : "request_failed", attempts });
    if (!res.destroyed && !res.writableEnded) {
      if (sink) sink.endErr(status, status === 429 ? "网关排队已满或等待超时" : String(e?.message || e));
      else if (e?.code === "PAYLOAD_TOO_LARGE" || e instanceof SyntaxError) replyBodyError(res, e, c.bodyLimitMb);
      else sendJson(res, status, { error: { message: String(e?.message || e) } });
    }
  } finally {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    releaseAuthority?.();
    attemptLedger?.close();
    requests.end(ctx.requestId);
    // 顺手清掉过期的退避/垫底/粘性：长跑进程里这些表必须有人收，否则只增不减。
    try { routeState.prune(); } catch { /* 状态清理失败不影响本次请求 */ }
    releaseGlobal?.();
    releaseBody?.();
    slot?.release();
    res.removeListener("close", close);
  }
}

function handleChat(req, res, ctx) { return handleCompletion(req, res, ctx, "openai"); }
function handleMessages(req, res, ctx) { return handleCompletion(req, res, ctx, "anthropic"); }

/** 处理 OpenAI /v1/models */
async function handleModels(req, res, ctx) {
  const c = lgwConfig.get();
  if (!c.models.exposeInV1Models) {
    sendJson(res, 200, { object: "list", data: [] });
    return;
  }
  const allowed = ctx?.key?.scopes?.length && !ctx.key.scopes.includes("*") ? new Set(ctx.key.scopes) : null;
  const snapshot = await prepareRequestCatalog(req, res, ctx);
  if (res.destroyed) return;
  const rows = [...new Map(models.list(snapshot).filter((m) => (!allowed || allowed.has(m.channel)) && serviceReady(m.channel)).map((m) => [m.display, m])).values()].map((m) => ({
    id: m.display,
    object: "model",
    created: Math.floor(Date.now() / 1000),
    owned_by: m.channel,
  }));
  sendJson(res, 200, { object: "list", data: rows });
}

/** 处理 Anthropic /v1/models
 *  Anthropic 没有 /v1/models 端点；本模块返回空目录即可（不影响 Claude Code 等客户端） */
async function handleAnthropicModels(req, res, ctx) {
  const allowed = ctx?.key?.scopes?.length && !ctx.key.scopes.includes("*") ? new Set(ctx.key.scopes) : null;
  const snapshot = await prepareRequestCatalog(req, res, ctx);
  if (res.destroyed) return;
  const rows = [...new Map(models.list(snapshot).filter((m) => (!allowed || allowed.has(m.channel)) && serviceReady(m.channel)).map((m) => [m.display, m])).values()];
  sendJson(res, 200, { data: rows.map((m) => ({ id: m.display, type: "model", display_name: m.display })), has_more: false, first_id: rows[0]?.display || null, last_id: rows.at(-1)?.display || null });
}

// The shared directory refresh checks current credentials/permissions, independent
// of any one HTTP waiter's signal. Disconnect only cancels that waiter.
function catalogAuthorization(ctx) {
  return channel => {
    if (!ctx?.isApiKey) return ctx?.isAdmin === true || ctx?.isReadonly === true;
    const key = keysStore.getById(ctx.apiKeyId);
    return !!key && key.status === "active" && (!key.expiresAt || key.expiresAt > Date.now())
      && (!key.scopes?.length || key.scopes.includes("*") || key.scopes.includes(channel));
  };
}
function watchKey(ctx, controller, channelsFor = () => undefined) {
  if (!ctx?.isApiKey) return () => {};
  return requests.watchAuthority({ controller, tags: { keyId: ctx.apiKeyId }, check() {
    const key = keysStore.getById(ctx.apiKeyId);
    const channels = channelsFor();
    return !!key && key.status === "active" && (!key.expiresAt || key.expiresAt > Date.now())
      && (!channels?.length || !key.scopes?.length || key.scopes.includes("*") || channels.some(channel => key.scopes.includes(channel)));
  } });
}
function catalogContext(ctx, authorizeChannel = catalogAuthorization(ctx)) {
  const key = ctx?.isApiKey ? keysStore.getById(ctx.apiKeyId) : null;
  return { audience: ctx?.isApiKey ? `key:${ctx.apiKeyId}` : ctx?.isReadonly ? "readonly" : "admin", authorizeChannel,
    authorizationVersion: key ? require("node:crypto").createHash("sha256").update(JSON.stringify([key.status, key.expiresAt, key.scopes])).digest("hex") : "",
    ...(key?.scopes?.length && !key.scopes.includes("*") ? { channels: key.scopes } : {}) };
}
function executionStateContext(ctx) {
  if (ctx?.isApiKey) {
    const version = keysStore.authorizationVersion(ctx.apiKeyId);
    if (!version) throw Object.assign(new Error("网关密钥授权已失效"), { code: "AUTHORITY_REVOKED", status: 403 });
    return { audience: "key:" + ctx.apiKeyId, authorizationVersion: version };
  }
  if (ctx?.isAdmin === true || ctx?.isReadonly === true) {
    return { audience: ctx.isAdmin === true ? "admin" : "readonly", authorizationVersion: "local-role-v1" };
  }
  throw Object.assign(new Error("缺少已认证的执行主体"), { code: "AUTHORITY_REVOKED", status: 403 });
}
async function prepareRequestCatalog(req, res, ctx) {
  const controller = new AbortController();
  const close = () => { if (!res.writableEnded) controller.abort(new Error("客户端已断开")); };
  res.once("close", close);
  let releaseAuthority;
  try {
    releaseAuthority = watchKey(ctx, controller);
    const snapshot = await models.prepare({ ...catalogContext(ctx), signal: controller.signal });
    controller.signal.throwIfAborted();
    return snapshot;
  } finally { releaseAuthority?.(); res.off("close", close); }
}

function serviceReady(channel) {
  try { services.check(channel, () => true); return true; } catch { return false; }
}

/** 主请求分发 */
async function dispatch(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    sendJson(res, 400, { error: { message: "非法请求 URL" } });
    return;
  }
  const path = url.pathname;
  const method = req.method || "GET";

  // 探活：不需要鉴权
  if (path === "/health" && method === "GET") {
    sendJson(res, 200, { ok: true, running: state.running, port: state.port || lgwConfig.get().port, uptimeSec: state.running ? Math.floor((Date.now() - state.startedAt) / 1000) : 0 });
    return;
  }

  // CORS 预检：先放行再结束（浏览器只认预检响应里的 Allow-* 头）
  if (method === "OPTIONS") {
    applyCors(req, res);
    res.writeHead(204);
    res.end();
    return;
  }

  // CORS 头必须在鉴权之前挂上：否则 401/403 响应不带 Allow-Origin，
  // 浏览器里只能看到"网络错误"，看不到我们精心写的"密钥已吊销"。
  applyCors(req, res);

  // 鉴权（/v1/* 都需要；Authorization: Bearer 与 Anthropic 的 x-api-key 都支持）
  if (!path.startsWith("/v1/")) {
    sendJson(res, 404, { error: { message: "Not Found" } });
    return;
  }
  const auth = authenticate(req);
  if (!auth.ok) {
    sendJson(res, auth.status || 401, { error: { message: auth.message } });
    return;
  }
  // readonly 令牌只能读（GET）：它存在的意义是给监控/健康检查用，
  // 原实现允许它 POST /v1/chat/completions 消耗账号额度，属于权限越界。
  if (auth.kind === "readonly" && method !== "GET") {
    sendJson(res, 403, { error: { message: "只读令牌不允许写操作（仅支持 GET）" } });
    return;
  }

  // 上下文
  const crypto2 = require("node:crypto");
  const ctx = {
    requestId: crypto2.randomUUID(),
    apiKeyId: auth.kind === "apikey" ? auth.key.id : null,
    apiKeyPrefix: auth.kind === "apikey" ? auth.key.keyPrefix : `[${auth.kind}]`,
    isApiKey: auth.kind === "apikey",
    isAdmin: auth.kind === "admin",
    isReadonly: auth.kind === "readonly",
    humanizeJitter: lgwConfig.get().humanizeJitter,
    key: auth.kind === "apikey" ? auth.key : null,
  };

  // 注意：这里必须 **return** 处理器返回的 Promise。
  // dispatch 自己不 await 的话，处理器内部的 rejected promise 会逃出
  // http server 回调上的 .catch()，变成 unhandledRejection（主进程可能直接退出）。
  if (path === "/v1/chat/completions" && method === "POST") {
    return handleChat(req, res, ctx);
  }
  if (path === "/v1/responses" && method === "POST") return handleCompletion(req, res, ctx, "responses");
  if (path === "/v1/messages/count_tokens" && method === "POST") {
    // 先过闸再读体：本端点是纯 CPU 活（解析 + token 估算），不限流等于给绕过速率配置留了后门
    if (!admitLightEndpoint(res, ctx, { needSlot: true })) return;
    try {
      const raw = await readBody(req, lgwConfig.get().bodyLimitMb);
      sendJson(res, 200, anthropicIn.countTokens(JSON.parse(raw.toString("utf8"))));
    } catch (e) { replyBodyError(res, e, lgwConfig.get().bodyLimitMb); }
    return;
  }
  if (path === "/v1/models" && method === "GET") {
    if (!admitLightEndpoint(res, ctx)) return;
    return handleModels(req, res, ctx);
  }
  if (path === "/v1/messages" && method === "POST") {
    return handleMessages(req, res, ctx);
  }
  if (path === "/v1/anthropic/models" && method === "GET") {
    if (!admitLightEndpoint(res, ctx)) return;
    return handleAnthropicModels(req, res, ctx);
  }
  // 方法不匹配 vs 路径不存在分开报：前者 405 更贴近 HTTP 语义，也方便调用方排查
  const KNOWN = { "/v1/responses": "POST", "/v1/messages/count_tokens": "POST", "/v1/chat/completions": "POST", "/v1/messages": "POST", "/v1/models": "GET", "/v1/anthropic/models": "GET" };
  if (KNOWN[path]) {
    sendJson(res, 405, { error: { message: `方法不允许：${path} 只支持 ${KNOWN[path]}` } });
    return;
  }
  sendJson(res, 404, { error: { message: `未知端点：${method} ${path}` } });
}

function isPortFree(bind, port) {
  return new Promise((resolve) => {
    const s = http.createServer();
    // 探测用的临时 server 无论成功失败都必须关掉：出错时不 close 会留下一个已绑定的句柄
    const done = (v) => { try { s.close(() => resolve(v)); } catch { resolve(v); } };
    s.once("error", () => { try { s.close(); } catch { /* 未监听 */ } resolve(false); });
    s.once("listening", () => done(true));
    try {
      s.listen(port, bind);
    } catch {
      resolve(false);
    }
  });
}

/** 在途 start 的共享 Promise：boot() 与 IPC start 可能同时到达，
 *  没有它两次调用会各自走一遍端口探测（第二次 listen 撞 EADDRINUSE 报假失败）。 */
let startingPromise = null;

async function start() {
  if (state.running) return { ok: true, port: state.port, bind: state.bind };
  if (startingPromise) return startingPromise;
  startingPromise = doStart().finally(() => { startingPromise = null; });
  return startingPromise;
}

async function doStart() {
  const c = lgwConfig.get();
  const bind = c.bind || "127.0.0.1";

  // 端口候选：config.port 已在 normalize 里置顶到 portCandidates[0]，
  // 这里再兜一层空数组（手改 config 把 portCandidates 清空时不能直接崩在 join 上）
  const candidates = Array.isArray(c.portCandidates) && c.portCandidates.length ? c.portCandidates : [c.port];
  let port = 0;
  for (const candidate of candidates) {
    if (await isPortFree(bind, candidate)) {
      port = candidate;
      break;
    }
  }
  if (!port) {
    return { ok: false, message: `候选端口 ${candidates.join("/")} 全被占用` };
  }

  concurrencyGuard.max = Math.max(1, Number(c.concurrency) || 16);

  const server = http.createServer((req, res) => {
    dispatch(req, res).catch((e) => {
      if (!res.writableEnded) sendJson(res, 500, { error: { message: String((e && e.message) || e) } });
    });
  });
  // 客户端 keep-alive 长连接不应阻止 stop()：closeAllConnections 在 stop 里统一收
  server.keepAliveTimeout = 65000;

  return new Promise((resolve) => {
    server.once("error", (e) => {
      // 探测与实际 listen 之间有竞态（端口被别人抢走）：必须关掉 server 再回报，
      // 否则这个未监听的 server 对象会挂着 error 监听器泄漏
      try { server.close(); } catch { /* 未监听 */ }
      resolve({ ok: false, message: String((e && e.message) || e) });
    });
    server.listen(port, bind, () => {
      state.server = server;
      state.running = true;
      state.port = port;
      state.bind = bind;
      state.startedAt = Date.now();
      if (gcTimer) clearInterval(gcTimer);
      gcTimer = setInterval(() => { try { oplog.gc(); } catch { /* GC 失败不影响服务 */ } }, 24 * 3600 * 1000);
      if (gcTimer.unref) gcTimer.unref();
      resolve({ ok: true, port, bind });
    });
  });
}

let gcTimer = null;

function stop() {
  // 定时器与状态先收：无论 server 是否在跑，stop 之后都不能再有 gc 定时器存活
  if (gcTimer) { clearInterval(gcTimer); gcTimer = null; }
  const srv = state.server;
  state.server = null;
  state.running = false;
  state.port = 0;
  state.bind = "";
  state.startedAt = 0;
  if (!srv) return Promise.resolve({ ok: true });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      srv.close(() => finish({ ok: true }));
      // 只关空闲连接不够：SSE 长连接会一直占着，close 回调永远不来（表现为"停止按钮点了没反应"）
      if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
      else if (typeof srv.closeIdleConnections === "function") srv.closeIdleConnections();
      // 兜底：极少数情况下 close 回调不触发，5s 后也要让 IPC 返回，不能把渲染层吊死
      const t = setTimeout(() => finish({ ok: true, message: "close 回调超时，已强制返回" }), 5000);
      if (t.unref) t.unref();
    } catch (e) {
      finish({ ok: false, message: String((e && e.message) || e) });
    }
  });
}

function status() {
  let totals = { todayReq: 0, todayTokens: 0, errCount: 0 };
  try { totals = oplog.todayTotals() || totals; } catch { /* 库不可用时状态查询仍要能返回 */ }
  let activeChannels = 0;
  try { activeChannels = routing.activeCount(); } catch { /* 号池不可用 */ }
  return {
    running: state.running,
    port: state.port || lgwConfig.get().port,
    bind: state.bind || lgwConfig.get().bind,
    // 未运行时没有 pid 可言：前端契约是 number|null，返回进程 pid 会让"已停止"看起来仍在跑
    pid: state.running ? process.pid : null,
    uptimeSec: state.running ? Math.floor((Date.now() - state.startedAt) / 1000) : 0,
    todayReq: totals.todayReq,
    todayTokens: totals.todayTokens,
    errRate: totals.todayReq ? totals.errCount / totals.todayReq : 0,
    activeChannels,
    validKeys: keysStore.countActive(),
  };
}

// 限流与并发准入对外可见：这三个端点的准入顺序是安全判据（必须先过闸再读体），
// 只有能被直接断言，才不至于在某次重构里静默退化回"不限流的免检通道"。
module.exports = { start, stop, status, state, isPortFree,
  admitLightEndpoint, noteLightReject, checkRateLimit, acquireKeySlot, lightRejects };
