"use strict";
const { makeAdapter } = require("./factory.cjs");
const transport = require("../../proxy/transport-context.cjs");
const { hasContent } = require("../../extensions/provider-protocol.cjs");
const { authority } = require("../../extensions/authority-watch.cjs");
const { createAttemptLedger } = require("../../extensions/attempt-ledger.cjs");
const lgwConfig = require("../config.cjs");
const { randomUUID } = require("node:crypto");

/** 通用错误分类模块（只借它的「账号级措辞」判据，与 proxy 侧共用同一份词表）。
 *  刻意惰性 require：classify.cjs 顶层拉起整条渠道适配器链（数 MB），
 *  标准执行器在健康路径上不该为它付这笔加载成本，只有真出错那一次才需要。 */
let upstreamErrorPolicy;
function errorPolicy() {
  if (upstreamErrorPolicy === undefined) {
    try { upstreamErrorPolicy = require("../../proxy/classify.cjs"); }
    catch { upstreamErrorPolicy = null; } // 分类模块不可用时按"最窄作用域"处理，绝不误罚整号
  }
  return upstreamErrorPolicy;
}

function classify(error) {
  const status = Number(error?.status) || 502;
  if (error?.netproxy) return { kind: "egress", status, scope: "service", switchable: true };
  if (error?.firstByteTimeout || error?.idleTimeout) return { kind: "slow", status: 504, scope: "invocation", switchable: true };
  const kind = status === 402 ? "credit" : status === 401 ? "relogin" : status === 429 ? "rate" : status === 404 ? "not_found" : status >= 500 ? "server" : "fatal";
  // 裸 429 的默认作用域是「账号×模型」，不是整号：上游表达"这个模型今天的量到顶了"用的往往
  // 是没有主语的「使用量已超出限制」，一次报错无从断定墙记在号上还是记在这个模型上。
  // 只有账号/钱包/订阅级措辞（判据与通用分类共用同一份）或明确是套餐级的业务码才升到整号。
  // 猜错的代价不对称：按账号记 = 该号其余模型一起被关到次日 + 下一个号在同一条墙上再撞一次；
  // 按组合记 = 最坏多试一个模型，然后由「同渠道同模型连撞不同账号」升级成渠道级共享冷却。
  const accountLevel = status === 402 || status === 401
    || (Number(error?.code) || 0) === 4008
    || (status === 429 && (!!errorPolicy()?.coolPolicyView?.().rateScopesWholeAccount
      || !!errorPolicy()?.isAccountLevelWall?.(error?.message)));
  const scope = status === 404 ? "account-model"
    : status === 429 ? (accountLevel ? "account" : "account-model")
    : accountLevel || status >= 500 ? "account" : "invocation";
  return { kind, status, scope,
    switchable: status !== 400 && status !== 413, resetMs: error?.retryAfterMs > 0 ? Date.now() + error.retryAfterMs : 0 };
}

async function executeStandard({ provider, pool, store, model, input, signal, onEvent, authorize, excludeAccounts = [], probe = false, onFailure, attemptLedger, deadlineAt = null, pinAccountId = "", pinForced = false }) {
  if (authorize() !== true) throw Object.assign(new Error("执行来源未授权"), { status: 403 });
  signal?.throwIfAborted();
  attemptLedger?.assertAvailable();
  // 派号失败必须带上"为什么失败"：都忙（concurrency）与真没号（no_account_at_all）
  // 在上层的正确处置完全相反——前者该等待或让位，后者才该把这条渠道整条排除本轮。
  // 改造前两者都只表现为 account 为空，于是繁忙但健康的高吞吐渠道会在负载峰值被整条摘掉。
  const squeezeOpt = { allowSqueeze: lgwConfig.get().routing.allowSqueeze === true, forcePreferred: pinForced === true };
  let account = null, blockedCode = "";
  if (probe) {
    const rows = pool.accountPlan(provider.id, undefined, excludeAccounts, 0, model);
    account = rows.find(row => row.eligible)?.account || null;
    blockedCode = account ? "" : (require("../../proxy/account-plan.cjs").soleBlockCode(rows) || "no_account_at_all");
  } else {
    const picked = pool.pickAccountWithReason(provider.id, undefined, excludeAccounts, 0, model, pinAccountId, squeezeOpt);
    account = picked.account;
    blockedCode = picked.blockedCode;
  }
  if (!account) return { ok: false, status: 503, errCode: "no_account", noAccountCode: blockedCode, error: "渠道当前无可用账号", switchable: true, events: [] };
  let leased = false, committed = false, firstAt = 0, usage, finish, releaseAuthority, attemptScope, reservation;
  const ownsLedger = !attemptLedger;
  const ledger = attemptLedger || createAttemptLedger({ deadlineAt, signal });
  const controller = new AbortController();
  signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const started = Date.now();
  try {
    signal?.throwIfAborted();
    if (authorize() !== true) throw Object.assign(new Error("执行来源未授权"), { status: 403 });
    pool.acquireAccount(account.id); leased = true;
    const live = store.getAccount(account.id);
    const identityStamp = row => JSON.stringify([row?.id, row?.channel, row?.uid, row?.created_at]);
    const originalIdentity = identityStamp(live);
    releaseAuthority = authority.watch({ controller, tags: { accountId: account.id, channel: provider.id }, check() {
      const current = store.getAccount(account.id);
      return authorize() === true && !!current && current.status !== "disabled" && identityStamp(current) === originalIdentity;
    } });
    signal.throwIfAborted();
    const secrets = live && store.accountSecrets(live);
    if (!secrets?.token) throw Object.assign(new Error("账号凭据缺失"), { status: 401 });
    // 协议档按 provider.kind 分派（openai_compat / anthropic_messages / openai_responses）
    const adapter = makeAdapter(provider);
    attemptScope = ledger.open({ invocationId: randomUUID(), accountId: account.id, connection: `standard:${provider.id}`, authorize });
    reservation = attemptScope.reserve("initial");
    attemptScope.start(reservation.attemptId);
    // 账号级出口：accountId 交给 transport 上下文，netproxy 据此优先用账号绑定的出口
    await transport.run({ signal, accountId: account.id }, () => adapter.chatAwaited({ secrets, model, body: input,
      async emit(event) {
        signal?.throwIfAborted();
        if (authorize() !== true) throw Object.assign(new Error("执行来源未授权"), { status: 403 });
        if (event.type === "error") throw event;
        if (event.type === "usage") { usage = event; return; }
        if (event.type === "finish") { if (event.reason || !finish) finish = event; return; }
        if (event.type === "delta") {
          if (hasContent(event.delta)) { ledger.preventReplay(); committed = true; if (!firstAt) firstAt = Date.now(); }
          await onEvent(event);
        }
      }
    }));
    signal?.throwIfAborted();
    if (!committed) throw Object.assign(new Error("上游返回空响应"), { status: 502 });
    attemptScope.complete(reservation.attemptId, "unsafe");
    const events = [];
    if (usage) { events.push(usage); await onEvent(usage); }
    if (finish) { events.push(finish); await onEvent(finish); }
    if (!probe) {
      try { pool.noteSuccess(account.id, model); }
      catch { /* A failed statistic must not rerun or fail an executed model. */ }
    }
    return { ok: true, accountId: account.id, accountName: account.name || "", committed, events, ms: Date.now() - started, firstByteMs: firstAt - started };
  } catch (error) {
    const cancelled = signal?.aborted;
    const reason = classify(error);
    if (reservation) {
      try { attemptScope.complete(reservation.attemptId, !cancelled && !committed && reason.switchable ? "safe" : "unknown"); }
      catch { /* Closed/expired authority cannot refund or reset a reservation. */ }
    }
    if (!cancelled && !probe && ["account", "account-model"].includes(reason.scope)) {
      try { onFailure(account.id, model, reason, error?.message); }
      catch { /* Preserve execution result and release the original lease. */ }
    }
    return { ok: false, accountId: account.id, committed, events: usage ? [usage] : [],
      status: cancelled ? signal.reason?.code === "TIMEOUT" ? 504 : 499 : reason.status,
      errCode: cancelled ? signal.reason?.code === "TIMEOUT" ? "timeout" : "cancelled" : reason.kind,
      failureScope: reason.kind === "egress" ? "egress" : reason.scope,
      // 上游明示的等待时长（相对毫秒）透传给转发循环：retry-policy 用它区分
      // 「429 带重置时间 → 重发必白费，直接冷却换号」与「429 没给时间 → 同号退避一次」。
      // 不透传的话，循环只能看见 errCode="rate"，会把「上游说等 2 小时」也当短窗限流重发。
      ...(reason.resetMs > 0 ? { retryAfterMs: Math.max(0, reason.resetMs - Date.now()) } : {}),
      error: cancelled ? "模型调用已取消或超时" : String(error?.message || "标准上游调用失败").slice(0, 200),
      switchable: !cancelled && !committed && reason.switchable, ms: Date.now() - started, firstByteMs: firstAt ? firstAt - started : 0 };
  } finally {
    releaseAuthority?.(); attemptScope?.close();
    try { if (leased) pool.releaseAccount(account.id); } finally { if (ownsLedger) ledger.close(); }
  }
}
module.exports = { executeStandard, classify };
