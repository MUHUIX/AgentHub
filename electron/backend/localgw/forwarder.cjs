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
"use strict";
// Only standard custom providers and explicitly bound external execution.
// Proprietary model HTTP, remediation and error strings belong to the plugin.
const store = require("../proxy/store.cjs");
const pool = require("../proxy/pool.cjs");
const services = require("./services.cjs");
const outbound = require("./outbound.cjs");
const outboundHook = require("../proxy/outbound-hook.cjs");
const lgwConfig = require("./config.cjs");
const { executeStandard } = require("./standard/executor.cjs");
const { watchAuthority } = require("./requests.cjs");

/** 拟人抖动的上下界（毫秒）。对齐 `config.cjs:343` 的口径注释「40~220ms」。
 *  为什么存在：同一账号被网关驱动着「齐步走」地发请求是最典型的机器特征之一，
 *  在派号与真实出网之间插一个小额外延时即可打散节奏；上限 220ms 是「用户感觉不到、
 *  风控特征消得掉」的折中。关掉（humanizeJitter=false 或渠道 passthrough）零开销。 */
const JITTER_MIN_MS = 40;
const JITTER_MAX_MS = 220;

/** 取本渠道的**已编译**出站策略（body 脱敏 + 头覆盖 + 抖动三件事共用一份）。
 *  为什么单独抽出来：以前 scrubRequest 内部各取一次，头覆盖那一半（outbound-hook.run）
 *  压根没被任何调用方接进 ALS，导致 `headerOverride` 与档案 UA 在标准链上静默失效
 *  —— 用户界面显示「头覆盖 3 / 移除 1」，线上一个字节都没改（outbound-hook.cjs:41 的
 *  契约注释原本就假定「forwarder.forward 会 await run()」，是迁移时漏接的那一步）。
 *  取策略失败 = 无策略：脱敏与伪装一并跳过，请求原样出门，绝不因配置脏而打挂调用。 */
function policyFor(channel) {
  try { return outbound.policyFor(channel, lgwConfig.get()); }
  catch { return null; }
}

/**
 * 出站脱敏：把请求体按渠道策略洗一遍（自定义规则 + 内置指纹规则）。
 *
 * ── 为什么在这里接 ────────────────────────────────────────────
 * 渠道是在 server 的 failover 循环里才确定的，所以「渠道特有策略」只有到这里才拿得到。
 * 之前 outbound.cjs 只有 UI 试跑（localgw_outbound_preview）在用，转发链路一直没接，
 * 于是「内置指纹脱敏」开关虽然默认开着、日志里的「敏」列却永远是空的 —— 这条补上。
 *
 * ── 只对标准执行器生效 ────────────────────────────────────────
 * 插件执行器（extension）自己构造请求体、自己处理指纹（见各 provider 的 fingerprint/headers 模块），
 * 宿主再洗一遍会与插件的口径打架；而且插件入参形状由协议约定，宿主不该改。
 *
 * ── 失败一律原样放行 ──────────────────────────────────────────
 * 规则写坏 / 正则炸了 / JSON 循环引用：宁可少脱敏一次，也不能把请求打挂（sanitizeBody 内部已兜）。
 */
function scrubRequest(req, policy) {
  if (!policy) return { input: req, hits: "" };
  try {
    const r = outbound.sanitizeBody(req, policy);
    return r && r.changed ? { input: r.body, hits: r.hits || "" } : { input: req, hits: "" };
  } catch {
    return { input: req, hits: "" };
  }
}

/** 拟人抖动：策略要求且在模拟模式下才停一下。passthrough 时 `policy.jitter` 已被
 *  compilePolicy 短路成 false（outbound.cjs:427-445），所以这里只看一个字段就够。
 *  与退避重试的抖动是两回事：那个打散「同一批失败同时醒来」，这个打散「正常流量齐步走」。 */
function humanizePause(policy, signal) {
  if (!policy || policy.jitter !== true) return Promise.resolve();
  const ms = JITTER_MIN_MS + Math.floor(Math.random() * (JITTER_MAX_MS - JITTER_MIN_MS + 1));
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(timer); reject(signal.reason); }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/** 失败记账的三档落点。
 *
 *  **作用域（scope）决定记在谁头上，类别（kind）只决定记多久** —— 这两件事必须分开。
 *  原实现只按 kind 硬写名单，于是「上游回了一个没有主语的裸 429」和「上游说这个账号没钱了」
 *  会走进同一支 `coolAccountMs`，把一个模型的日额墙记成整个账号的账：该号其余模型一起被关到
 *  次日，并且 failover 接着把下一个号在同一条墙上再撞一次、再记一次，整池号就这样被逐个点名。
 *  现在作用域由 `proxy/classify.cjs` 单点判定（含插件扩展点），这里只照办，不再自行放大。
 *
 *  opts.upstream：恢复时刻来自上游明示时，允许覆盖我们自己退避算出的值；反之「只延不缩」。 */
function applyFailure(accountId, model, cls, message) {
  const now = Date.now();
  const reason = typeof message === "string" ? message.slice(0, 200) : "";
  const reset = Number(cls.resetMs);
  const upstream = reset > now;
  const policy = require("../proxy/classify.cjs");
  // 缺 scope 的旧分类（第三方适配器可能还没补这个字段）按 kind 回落同一张映射表，
  // 绝不回落成"整号"——那等于把刚收窄的方向又放开。
  let scope = cls.scope || policy.KIND_SCOPE[cls.kind] || "account-model";
  let kind = cls.kind;
  // 配置页「限流连坐整个账号」是一次有意的策略上调：只在这里放宽一次，
  // 标准链与插件链因此共用同一个开关，不可能出现"号池页改了、插件链没改"的分叉。
  // 只认限流两类——模型不支持 / 配置错 / 未找到不是"量到顶"，放宽只会把一个正常号白白关掉。
  if (scope === "account-model" && (kind === "model_rate" || kind === "rate")
    && policy.coolPolicyView().rateScopesWholeAccount) {
    scope = "account";
    kind = "rate";
  }
  if (scope === "invocation") return; // 与账号无关：请求超限 / 参数错 / 单纯慢，一个字节都不记

  if (scope === "account-model") {
    const fallback = kind === "model_rate" || kind === "rate"
      ? pool.softBackoffMs(accountId)
      : kind === "not_found" ? 60000 : 300000;
    const until = upstream ? Math.min(reset, now + 86400000) : now + fallback;
    // 只有「限流族」参与连撞升级：不支持此模型 / 模型配置错换一个号可能就通了，
    // 多号同错也证不出"这是渠道级共享墙"，让它们计数只会误封一条正常渠道。
    pool.coolAccountModel(accountId, model, until, reason, {
      upstream,
      escalate: kind === "model_rate" || kind === "rate",
    });
    return;
  }

  // 账号级
  if (["credit", "relogin", "account_blocked"].includes(kind)) pool.coolAccount(accountId, kind, reason);
  else if (kind === "rate") {
    const until = upstream ? Math.min(reset, now + 86400000) : now + pool.softBackoffMs(accountId);
    pool.coolAccountMs(accountId, until, reason, { upstream });
  } else if (kind === "server") {
    pool.coolAccountMs(accountId, pool.noteServerError(accountId) || now + 10000, reason);
  }
}

/** 插件链的失败记账：插件是渠道私有知识的唯一持有者，作用域与类别都由它申报，
 *  宿主只做机械映射，不在此处二次放大或收窄（可申报的作用域只有 account 与 account-model
 *  两档会走到这里，见 extensions/provider-protocol.cjs 的 scope 白名单）。
 *  account-model 会带 escalate 进「同渠道同模型连撞不同账号 → 升级渠道级共享冷却」的计数，
 *  所以渠道级这层事实不需要插件申报，宿主自己数得出来。 */
function applyExtensionFailure(accountId, model, error) {
  const scoped = error?.scope;
  if (!["account", "account-model"].includes(scoped)) return;
  const kind = scoped === "account-model"
    ? error.category === "rate" ? "model_rate" : error.status === 404 ? "not_found" : "model_blocked"
    : ({ auth: "relogin", quota: "credit", rate: "rate", account: "account_blocked", upstream: "server" })[error.category];
  if (kind) applyFailure(accountId, model, { kind, scope: scoped, resetMs: error.retryAfterMs > 0 ? Date.now() + error.retryAfterMs : 0 }, "模型执行服务报告账号限制");
}

async function forward(req, channel, realModel, modelRequested, ctx = {}, timeoutMs, onEvent = () => {}, signal) {
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timer, releaseAuthority;
  const budget = timeoutMs == null ? 120000 : Number(timeoutMs);
  const deadlineAt = budget > 0 ? Date.now() + budget : null;
  try {
    requestSignal.throwIfAborted();
    const ref = Object.hasOwn(ctx, "serviceRef") ? ctx.serviceRef : services.refFor(channel);
    const authorize = () => {
      if (requestSignal.aborted || ctx.authorize && ctx.authorize() !== true) return false;
      try { return JSON.stringify(services.refFor(channel)) === JSON.stringify(ref); }
      catch { return false; }
    };
    // Gate before selection/decryption. An absent plugin has no legacy fallback.
    const captured = services.capture(ref, channel, authorize);
    releaseAuthority = watchAuthority({ controller, tags: { keyId: ctx.apiKeyId, channel }, check() {
      if (authorize() !== true) return false;
      captured.assertCurrent?.();
      return true;
    } });
    requestSignal.throwIfAborted();
    if (budget > 0) timer = setTimeout(() => controller.abort(Object.assign(new Error("请求总时限已到"), { code: "TIMEOUT" })), budget);
    // 策略只取一次：脱敏（body）、头覆盖（ALS）、拟人抖动三件事必须同源，
    // 各自 policyFor 一遍会出现「同一渠道两种策略视图」这种查得出现象查不出根因的分歧。
    // 插件链不吃 body/头策略（见 scrubRequest 注释），但吃抖动——抖动不涉及请求内容，
    // 而且插件链才是绝大多数专有渠道的通路，只在标准链抖等于没抖。
    const policy = policyFor(channel);
    await humanizePause(policy, requestSignal);
    if (captured.ref.kind === "extension") {
      return await captured.executor.execute({ ref: captured.ref, model: realModel, input: req,
        authorize, signal: requestSignal, onEvent, deadlineAt, probe: !!ctx.probe,
        excludeAccounts: [...new Set([...(ctx.excludeAccounts || []), ...(ctx.catalogExcludeAccounts?.() || [])])], attempt: ctx.attempt || 1,
        attemptsRemaining: ctx.attemptsRemaining || 0, attemptLedger: ctx.attemptLedger, idempotencyKey: ctx.idempotencyKey,
        clientHeaders: ctx.clientHeaders, clientRawHeaders: ctx.clientRawHeaders, stateContext: ctx.stateContext,
        catalogModels: ctx.catalogModels, pinAccountId: ctx.pinAccountId || "", pinForced: ctx.pinForced === true,
        // 上层要「先罚后看」的延迟记账：见 localgw/server.cjs 的 retry-policy 接线处。
        // 传 undefined 时执行器沿用构造期注入的 applyExtensionFailure（行为与改动前逐字节一致）。
        onFailure: ctx.penaltySink || undefined });
    }
    // 出站脱敏：拿到渠道后才拿得到策略（见 scrubRequest 注释）
    const scrubbed = scrubRequest(req, policy);
    // 头覆盖必须**在 ALS 上下文内**执行：真正的头是 executeStandard 深处经
    // proxy/util.byteSafeHeaders → outbound-hook.applyHeaders 取当前 store 落地的。
    // run() 为空策略时直通执行（outbound-hook.cjs:46），非标准链/未配渠道零开销。
    const result = await outboundHook.run(policy, () => executeStandard({ provider: captured.provider, pool, store, model: realModel,
      input: scrubbed.input, signal: requestSignal, onEvent, authorize, probe: !!ctx.probe,
      excludeAccounts: ctx.excludeAccounts || [], attemptLedger: ctx.attemptLedger, deadlineAt,
      onFailure: ctx.penaltySink || applyFailure,
      pinAccountId: ctx.pinAccountId || "", pinForced: ctx.pinForced === true }));
    // 命中摘要回传给 server.cjs 落 oplog 的 sensitiveHits 列（日志页「敏」列的数据源）
    return scrubbed.hits ? { ...result, outboundHits: scrubbed.hits } : result;
  } catch (error) {
    const cancelled = requestSignal.aborted;
    return { ok: false, status: cancelled ? requestSignal.reason?.code === "TIMEOUT" ? 504 : 499 : error.status || 503,
      errCode: cancelled ? requestSignal.reason?.code === "TIMEOUT" ? "timeout" : "cancelled" : error.code || "EXECUTION_SERVICE_UNAVAILABLE",
      // 执行器在"派不出账号"时会带 noAccountCode（都忙 / 真没号 / 模型冷却…）。
      // 这里必须原样透传，否则上层拿不到原因，只能一律把渠道整条排除——
      // 于是繁忙但健康的插件渠道会在负载峰值被最先摘掉，正是这条判据要避免的反向负载分配。
      ...(error.noAccountCode ? { noAccountCode: String(error.noAccountCode) } : {}),
      failureScope: "service", switchable: false, committed: false, events: [],
      error: cancelled ? "模型调用已取消或超时" : String(error.message || "执行来源不可用") };
  } finally { releaseAuthority?.(); clearTimeout(timer); }
}
module.exports = { forward, applyFailure, applyExtensionFailure };
