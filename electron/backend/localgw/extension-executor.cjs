"use strict";
// Provider-neutral gateway execution. Dependencies are the ORIGINAL pool and the
// manager-owned scoped service; no provider, private HTTP or management registry.
const { randomUUID } = require("node:crypto");
const { hasContent, failure } = require("../extensions/provider-protocol.cjs");
const { revoked } = require("../extensions/authority-watch.cjs");
const { createAttemptLedger } = require("../extensions/attempt-ledger.cjs");
const lgwConfig = require("./config.cjs");

function mergeUsage(previous, incoming, mode) {
  const result = { ...previous };
  for (const [key, value] of Object.entries(incoming)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      result[key] = mergeUsage(result[key] || {}, value, mode);
    } else if (typeof value === "number") {
      if (!Number.isFinite(value) || value < 0) throw failure("PLUGIN_PROTOCOL", "Invalid model usage", { scope: "service", replay: "unknown" });
      result[key] = mode === "delta" ? (Number(result[key]) || 0) + value : value;
    }
  }
  return result;
}

// 构造期注入的默认记账函数命名为 reportFailure（不是 onFailure）：`execute()` 也收一个
// 同名 per-call 参数用于「推迟记账」，两者若共用一个名字，默认值会被自己的参数遮蔽，
// 表现为「不传 onFailure 时静默不罚号」——这类错只有在真出故障时才看得见，务必避开。
function createExtensionExecutor({ pool, poolService, onSuccess = () => {}, onFailure: reportFailure = () => {}, onDiagnostic = () => {} }) {
  if (!["pickAccount", "accountPlan", "acquireAccount", "releaseAccount"].every(key => typeof pool?.[key] === "function")
    || typeof poolService?.capture !== "function") throw new TypeError("Extension executor requires the existing pool and service");

  async function execute({ ref, model, input, authorize, onEvent, signal, deadlineAt,
    invocationId = randomUUID(), excludeAccounts = [], probe = false, attempt = 1, attemptsRemaining = 0, attemptLedger, idempotencyKey, clientHeaders, clientRawHeaders, stateContext, catalogModels,
    // `pinForced` / `onFailure` 是转发循环做「同账号原地重发」时需要的两条控制通道：
    //   · pinForced —— 上一次尝试已经把该号冷却（applyFailure 落在 pool 侧），
    //     不加这个标志，pickAccount 会因 eligible=false 悄悄换到别的号，
    //     日志写着「同账号重发」实际却换了号（口径与事实必须一致）；
    //   · onFailure —— 让调用方把「记账」推迟到重发决议之后（见 localgw/server.cjs）。
    //     不传时沿用构造期注入的 applyExtensionFailure，行为与改动前完全一致。
    pinAccountId = "", pinForced = false, onFailure: onFailureOverride } = {}) {
    const onFailure = typeof onFailureOverride === "function" ? onFailureOverride : reportFailure;
    // Capture identity BEFORE touching the pool. Never adopt a newly restarted or
    // substituted service between selection and the invocation grant.
    const captured = poolService.capture(ref, authorize);
    ref = captured.ref;
    const requestHeaders = captured.requestHeaders?.(clientHeaders, clientRawHeaders) || {};
    // Internal probes get a fresh invocation-only partition, never a default
    // administrator. Model input cannot supply its own audience or stateScope.
    const stateScope = captured.session.supports?.("state-scope@1")
      ? captured.stateScope(stateContext === undefined
        ? { audience: "invocation:" + randomUUID(), authorizationVersion: "1" }
        : stateContext()) : undefined;
    const unbounded = deadlineAt === null;
    if ((!unbounded && (!Number.isFinite(deadlineAt) || deadlineAt <= Date.now())) || typeof onEvent !== "function") {
      throw failure("INVOCATION_INPUT", "Invalid model execution deadline or consumer", { status: 400, scope: "invocation", replay: "safe" });
    }
    if (!captured.session.supports?.("attempt-reservation@1") || (unbounded && !captured.session.supports?.("unbounded-deadline@1"))
      || ((unbounded || deadlineAt > Date.now() + poolService.maxGrantLifetimeMs) && !captured.session.supports?.("scoped-grant-rotation@1"))) {
      throw failure("PLUGIN_FEATURE_UNAVAILABLE", "插件不支持本次调用所需的协议能力", { status: 503, scope: "service", replay: "safe" });
    }
    signal?.throwIfAborted();
    attemptLedger?.assertAvailable();
    // 派号失败必须带原因（与标准链同一判据）：都忙与真没号在上层的处置相反。
    const squeezeOpt = { allowSqueeze: lgwConfig.get().routing.allowSqueeze === true, forcePreferred: pinForced === true };
    let account = null, blockedCode = "";
    if (probe) {
      const rows = pool.accountPlan(ref.channel, undefined, excludeAccounts, 0, model);
      account = rows.find(row => row.eligible)?.account || null;
      blockedCode = account ? "" : (require("../../proxy/account-plan.cjs").soleBlockCode(rows) || "no_account_at_all");
    } else {
      // 积分优先模式下 pinAccountId 是网关已经定好的号：仍然走带原因的选号以保留
      // 「余额耗尽自动标 exhausted / 更新 lastUsed」的既有副作用，只是优先取它。
      const picked = pool.pickAccountWithReason(ref.channel, undefined, excludeAccounts, 0, model, pinAccountId, squeezeOpt);
      account = picked.account;
      blockedCode = picked.blockedCode;
    }
    if (!account) throw failure("NO_ACCOUNT", "渠道当前无可用账号", { status: 503, scope: "invocation", replay: "safe", noAccountCode: blockedCode });
    const ownsLedger = !attemptLedger;
    const ledger = attemptLedger || createAttemptLedger({ limit: Math.min(10, Math.max(1, 1 + attemptsRemaining)), deadlineAt, signal });
    // Only facts for this invocation; never export connection identity or grant
    // material. A reported model does not change the binding or pool callbacks.
    const executionFacts = () => ledger.snapshot().filter(row => row.invocationId === invocationId && row.facts)
      .map(row => ({ attemptId: row.id, number: row.number, ...row.facts }));

    let leased = false, grant, committed = false, usage = {}, replay = "unknown", unsafe = false, rotationTimer, rotationTask, grantAbort;
    const controller = new AbortController();
    const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let firstContentAt = 0, finish;
    const startedAt = Date.now();
    function scheduleRotation() {
      if (runSignal.aborted || !unbounded && grant.expiresAt >= deadlineAt) return;
      rotationTimer = setTimeout(() => {
        rotationTask = captured.session.rotateGrant(invocationId, () => grant.renew())
          .then(rotated => { if (rotated) scheduleRotation(); })
          .catch(error => { controller.abort(error); });
      }, Math.max(1, Math.floor((grant.expiresAt - Date.now()) / 2)));
      rotationTimer.unref?.();
    }
    try {
      runSignal.throwIfAborted();
      captured.assertCurrent();
      pool.acquireAccount(account.id);
      leased = true;
      grant = captured.open({ invocationId, accountId: account.id, deadlineAt, purpose: "invoke", attemptLedger: ledger, catalogModels });
      grantAbort = () => controller.abort(grant.signal.reason);
      grant.signal?.addEventListener("abort", grantAbort, { once: true });
      if (grant.signal?.aborted) grantAbort();
      runSignal.throwIfAborted();
      scheduleRotation();
      // 首内容预算按**本次请求体规模**放大，与标准链共用同一个判据
      // （`network/http.cjs` 的 firstByteBudgetMs：基准 30s + 每万输入 token +1s、封顶 180s）。
      // 不在这里传，插件链就会被 provider-session 的构造期 30s 常量一刀切掐死：
      // 实测 54 万 token 的蒸馏请求首字节就要 35–38s，与标准链当年误杀是同一根因。
      // 预算算不出来（序列化炸/超大）时不传 → 落回构造值，行为与改动前一致。
      let firstContentBudget = 0;
      try { firstContentBudget = require("../network/http.cjs").firstByteBudgetMs(JSON.stringify(input ?? "")); }
      catch { firstContentBudget = 0; }
      await captured.session.invoke({ invocationId, providerId: ref.providerId, channel: ref.channel,
        model, input, grantId: grant.grantId, deadlineAt, attempt, attemptsRemaining, attemptBudget: true,
        ...(firstContentBudget > 0 ? { firstContentMs: firstContentBudget } : {}),
        onReplayBarrier: () => ledger.preventReplay(), idempotencyKey, requestHeaders, stateScope, signal: runSignal,
        async onEvent(event, consumeSignal) {
          grant.assertCurrent();
          runSignal.throwIfAborted();
          if (event.type === "checkpoint") {
            unsafe ||= event.replay === "unsafe";
            replay = unsafe ? "unsafe" : event.replay;
          } else if (event.type === "usage") {
            usage = mergeUsage(usage, event.usage, event.mode);
          } else if (event.type === "delta") {
            if (hasContent(event.delta)) {
              if (!firstContentAt) firstContentAt = Date.now();
              // Conservatively committed before handing off: a consumer may
              // write part of a multi-frame event and then throw.
              committed = true;
            }
            await onEvent(event, consumeSignal);
          } else if (event.type === "finish") {
            finish = event.reason;
          }
          captured.assertCurrent();
        }
      });
      const events = [];
      if (Object.keys(usage).length) {
        const event = { type: "usage", mode: "snapshot", usage };
        events.push(event);
        await onEvent(event, runSignal);
      }
      if (finish !== undefined) {
        const event = { type: "finish", reason: finish };
        events.push(event);
        await onEvent(event, runSignal);
      }
      runSignal.throwIfAborted();
      captured.assertCurrent();
      if (!probe) {
        try { await onSuccess(account.id, model); }
        catch { try { onDiagnostic({ code: "POOL_SUCCESS_RECORD_FAILED", invocationId }); } catch { /* Reporting cannot re-execute a model. */ } }
      }
      return { ok: true, accountId: account.id, accountName: account.name || "", committed, events, replay, executionFacts: executionFacts(),
        ms: Date.now() - startedAt, firstByteMs: firstContentAt ? firstContentAt - startedAt : 0 };
    } catch (cause) {
      // A permission/account mutation may race a pool callback and produce an
      // RPC error before the idle observer runs. Preserve cancellation semantics
      // and never cool the account for this revoked authority.
      if (grant && !runSignal.aborted) {
        try { grant.assertCurrent(); } catch { controller.abort(revoked()); }
      }
      const isCancelled = signal?.aborted || controller.signal.aborted && controller.signal.reason?.code === "AUTHORIZATION_REVOKED";
      const cancelReason = signal?.aborted ? signal.reason : controller.signal.reason;
      // The private classifier belongs to the plugin. A service/protocol fault
      // must never be fed into the management adapter's error classifier.
      const scope = cause?.scope || "service";
      const result = { ok: false, accountId: account.id, committed, executionFacts: executionFacts(),
        replay: unsafe || committed ? "unsafe" : cause?.replay || replay,
        status: isCancelled ? cancelReason?.code === "TIMEOUT" ? 504 : 499 : cause?.status || 502,
        errCode: isCancelled ? cancelReason?.code === "TIMEOUT" ? "timeout" : "cancelled" : cause?.code || "PLUGIN_EXECUTION_FAILED",
        category: cause?.category || "protocol", failureScope: scope,
        // 与标准链同口径：透传上游明示的等待时长，供转发循环区分
        // 「有明示重置时间的 429（直接冷却换号）」与「没给的（同号退避一次）」。
        ...(Number(cause?.retryAfterMs) > 0 ? { retryAfterMs: Math.min(86400000, Number(cause.retryAfterMs)) } : {}),
        // 真实失败原因必须透传，不能二次覆盖成笼统文案。
        //
        // ── 为什么这里是安全的 ────────────────────────────────
        // 跨边界的 `cause.message` 只有两个来源，两者都已经在插件侧洗过：
        //   ① provider 显式 `forwardError({message})` —— 由 `extensions/provider-protocol.cjs:59`
        //      的 `validateError` 卡住「必须是字符串且 ≤1024」，内容是各家自己写的
        //      **面向用户**的中文说明（例："小浣熊登录态已失效，请在号池检查凭据"、
        //      "请求内容超出 Trae 上游上限，请缩短上下文或附件"），本身就是给人看的；
        //   ② provider 里裸 throw 出来的任意异常 —— `provider-protocol.cjs:93-96` 的
        //      `publicError` 已经把它替换成固定串 `插件模型调用失败，请查看脱敏诊断`，
        //      可能含 token/URL/请求体的原文**根本过不了边界**。
        //
        // ── 原来错在哪 ────────────────────────────────────────
        // 改造前这里恒写 `"模型执行失败，请查看脱敏诊断"`：把 ① 那批已经写好、
        // 已经脱敏、本来能指导用户下一步的渠道文案整段丢掉。后果是
        //   · 用户只看到"模型执行失败"，去做任何正确的处置（重登、缩短上下文、换模型）都想不到；
        //   · 排障要跨进程去翻插件自己的诊断文件（`AgentHub_skill/src/diagnostics.cjs`
        //      写在插件数据目录里，宿主侧没有汇聚入口）并对时间戳，几乎没人真去做；
        //   · 示例接入规范 §2.6 把这条列为硬约束（"上游业务报错详情脱敏后要尽量透传
        //      真实原因与状态码，不要二次覆盖成笼统未知提示"）。
        // 兜底文案保留给「message 是空/异常形态」的情况，不做二次加工、不拼上游正文。
        error: isCancelled ? "模型调用已取消或超时"
          : typeof cause?.message === "string" && cause.message.trim()
            ? cause.message.slice(0, 200)
            : "模型执行失败，请查看脱敏诊断",
        events: Object.keys(usage).length ? [{ type: "usage", mode: "snapshot", usage }] : [],
        ms: Date.now() - startedAt, firstByteMs: firstContentAt ? firstContentAt - startedAt : 0 };
      // Replay safety and retry desirability are separate: a deterministic
      // rejection can be safe to replay yet cannot be fixed by switching accounts.
      result.switchable = !isCancelled && !committed && result.replay === "safe" && cause?.retryable !== false;
      if (!probe && ["account", "account-model"].includes(scope) && !isCancelled) {
        try { await onFailure(account.id, model, cause); }
        catch { try { onDiagnostic({ code: "POOL_FAILURE_RECORD_FAILED", invocationId }); } catch { /* Keep original result and cleanup. */ } }
      }
      return result;
    } finally {
      clearTimeout(rotationTimer);
      grant?.signal?.removeEventListener("abort", grantAbort);
      controller.abort();
      await rotationTask;
      // Even an injected cleanup/reporting exception must not leak the ORIGINAL
      // concurrency slot. The gateway does not create another account scheduler.
      try { grant?.close(); }
      finally { try { if (leased) pool.releaseAccount(account.id); } finally { if (ownsLedger) ledger.close(); } }
    }
  }
  return Object.freeze({ execute });
}
module.exports = { createExtensionExecutor };
