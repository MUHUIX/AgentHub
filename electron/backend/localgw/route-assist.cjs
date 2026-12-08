/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-11-11
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 本地网关 · 选路辅助（把「计划」接到既有两层结构上的那层胶水）
//
// ── 它与 route-plan 的分工 ───────────────────────────────────
// route-plan 是纯函数：给账号数组，返回带原因的位次。
// 本模块负责从号池取出真实账号、把运行期状态喂进去、再把结果翻译成调用方要的东西：
//   · pinForBinding    同渠道多号时，算出「这一轮该钉哪个号」
//   · earliestRecovery 全渠道都没可用号时，算出最早恢复的时刻（只报时刻，不提前重发）
//   · failureAction    失败后该记退避、记垫底，还是什么都不记
//   · requestNeeds     这次请求要不要 tools / images / video
//   · previewModel     只读的计划预览（IPC 用，不产生任何副作用）
//
// ── 为什么 pin 而不是改执行器 ────────────────────────────────
// 执行器已经有 `pinAccountId`：积分优先选号就靠它把账号钉住，pin 失效时还会自己回落。
// 复用这条既有通道，比在执行器里再塞一套排序少一处分叉。
//
// ── 保守原则 ────────────────────────────────────────────────
// 所有增强只在「多候选 / 异常 / 兜底」时生效：
//   · 单账号渠道直接返回空 pin，不改变原有行为；
//   · 能力过滤后一个候选都不剩时保留原候选，宁可让上游回明确的 400；
//   · 全渠道都在冷却时只报最早恢复时刻、不提前重发（违约重发会把上游窗口续期）。
"use strict";
const pool = require("../proxy/pool.cjs");
const routePlan = require("./route-plan.cjs");
const routeState = require("./route-state.cjs");
const lgwConfig = require("./config.cjs");
// 只借它的「错误码归一表」。retry-policy 自身只 require ../config.cjs，
// 不会与 route-assist → pool → … 形成环（这点必须守住：一旦出现环，
// 这里的 require 会拿到半初始化的模块对象，表现是 failureAction 偶发不可用）。
const retryPolicy = require("./retry-policy.cjs");

/** 这次请求需要哪些能力。判据在此单点：计划预览与转发路径共用同一份，两处各写迟早分叉。 */
function requestNeeds(body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  const needs = { tools: false, images: false, video: false };
  if (Array.isArray(body && (body.tools || body.functions)) && (body.tools || body.functions).length) needs.tools = true;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "tool" || message.role === "function" || message.function_call) needs.tools = true;
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) needs.tools = true;
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const type = part && part.type;
      if (type === "image_url" || type === "input_image" || type === "image") needs.images = true;
      else if (type === "video_url" || type === "input_video" || type === "video") needs.video = true;
    }
  }
  return needs;
}

function hasNeeds(needs) {
  return !!needs && (needs.tools === true || needs.images === true || needs.video === true);
}

/** 该绑定声明的能力是否覆盖本次需求。未声明按「不覆盖」处理（与 plan 的文案一致）。 */
function supportsBinding(binding, needs) {
  if (!hasNeeds(needs)) return true;
  const capabilities = (binding && binding.capabilities) || {};
  return ["tools", "images", "video"].every((key) => !needs[key] || capabilities[key] === true);
}

/**
 * 失败后的状态动作：
 *   rest —— 记退避（上游 5xx / 超时 / 网络，账号本身可能没问题，凉一会儿再试）
 *   sunk —— 记限流垫底（429 / 额度类，疑似共享池被抢，30 分钟后自动回来）
 *   none —— 不记（模型级错误已有账号×模型冷却；取消与出口问题不该罚账号）
 *
 * ── 归一表与 retry-policy.cjs 共用同一份（CODE_ALIAS）──────────
 * 改造前这里只剥 `UPSTREAM_` 前缀，于是「插件自己写语义码」的那批渠道
 * （RATE_LIMITED / PLAN_LIMIT / AUTH_REQUIRED…，即除 workbuddy 之外的绝大多数）
 * 在这里一律落到 `none`：**429 不垫底、额度不沉底、5xx 不退避**，
 * 而它们又因为 category=account 被 `applyExtensionFailure` 冷了一次 ——
 * 结果就是 route-state 的退避/垫底/熔断三层对插件链完全空转。
 * 现在两处（记账 + 重发）共用一张表，新增码族只改 retry-policy 一处。
 *
 * ── 作用域也必须共用同一张表 ──────────────────────────────────
 * 上面那条"只改一处"的约定原先只对**错误码**兑现了：**作用域**这一维当时是两侧各自硬写的
 * （这里只挡 `egress`，重发侧挡 `egress` + `service`）。后果是插件未就绪、来源换代、
 * 宿主↔插件通道断开这类 `service` 故障仍然通过 `server` 码族落到 `rest`，
 * 给当时承载它的账号记一次退避 strike——链路自己的病，算在账号头上。
 * 现在两侧都取 `retryPolicy.NON_ACCOUNT_SCOPES`，作用域口径不可能再分叉。
 */
function failureAction(errCode, failureScope) {
  // 非账号作用域一律不罚号（出口 / 宿主链路 / 本次调用自身），判据单点见 retry-policy
  if (retryPolicy.isNonAccountScope(failureScope)) return "none";
  // 账号×模型这一档不给账号记位次账：那笔账已经落在那对组合上了，账号本身没被判故障。
  // 只看错误码会漏掉这条——插件申报 `scope:account-model` 的限流归一后就是 `rate`，
  // 光按码判会给一个本身健康的号垫底 30 分钟。
  if (failureScope === "account-model") return "none";
  // 归一（剥 UPSTREAM_ 前缀 + 语义码别名）由 retry-policy 单点负责，本函数只写动作表
  const code = retryPolicy.normalizeCode(errCode);
  // 模型级限流罚「账号×模型」负缓存（applyExtensionFailure/applyFailure 已落），不再让账号垫底
  if (code === "model_rate" || code === "model_blocked" || code === "not_found") return "none";
  if (["rate", "quota", "credit", "account_blocked", "429"].includes(code)) return "sunk";
  // slow = 首字节/流中空闲的保护性判定（不是账号故障）；network = 连接层抖动
  if (["server", "timeout", "network", "slow", "timeout_error"].includes(code)) return "rest";
  return "none";
}

/** 粘性开关：off 关闭；auto/on 都启用（auto 的 TTL 由 route-state 的 5 分钟兜底）。 */
function stickyMode() {
  const mode = String((lgwConfig.get().routing || {}).sticky || "auto");
  return ["auto", "on", "off"].includes(mode) ? mode : "auto";
}

/** 会话键：关闭粘性或没有模型时返回空串，调用方据此跳过整个粘性链路。
 *  body 一并传入：显式标识提取链要读 prompt_cache_key / metadata.user_id（见 route-state）。 */
function stickyKeyFor(body, headers) {
  if (stickyMode() === "off") return "";
  const model = String((body && body.model) || "").trim();
  if (!model) return "";
  return routeState.conversationKey({ model, messages: body && body.messages, headers, body });
}

/** 同渠道多号时算出该钉哪个号；单号 / 取不到账号时返回空串（保持原行为）。 */
function pinForBinding(binding, options = {}) {
  if (!binding || !binding.channel || !binding.realModel) return "";
  let rows;
  try {
    rows = pool.accountPlan(binding.channel, undefined, [], 0, String(binding.realModel));
  } catch {
    return "";
  }
  const eligible = (Array.isArray(rows) ? rows : []).filter((row) => row && row.eligible && row.account);
  if (eligible.length <= 1) return "";
  const accounts = eligible.map((row) => routePlan.adaptAccount(row.account, { inFlight: pool.inFlightCount(row.account.id) }));
  const plan = routePlan.buildPlan({
    accounts,
    strategy: "order",
    // 账号顺序已经由号池的 poolStrategy 排好（optimal / expire_first / manual…），
    // 这里只叠加粘性与退避/垫底/熔断，不重新按 priority 排。
    preserveOrder: true,
    state: options.state || {},
    stickyKey: options.stickyKey || "",
    needs: options.needs || null,
    excluded: options.tried || [],
    now: Number(options.now) || Date.now(),
  });
  return plan.ordered.length ? plan.ordered[0].id : "";
}

/**
 * 全渠道没有可用账号时，算出「最早可能恢复」的那一刻——**只报时刻，不提前重发**。
 *
 * 为什么不再强试一次：冷却本身就是一条"到点之前别碰上游"的记账。把它违约执行的那次请求
 * 几乎必然再撞一次同样的墙，而撞击本身会把上游的限流窗口重新续期——于是每个号都被这样
 * 一轮轮续下去，倒计时永远回不到零。用户看到的"全池同时冷却、永远等不到"就是这么来的。
 * 把最早恢复时刻随 429 + Retry-After 交回客户端，退避这件事才做得对（客户端会读）。
 *
 * 三处来源都要算，漏一处就会报出一个比真实更早、因而必然再撞的时刻：
 *   · 账号级 cooling；
 *   · 账号×模型负缓存；
 *   · 渠道×模型共享冷却。
 * 余额耗尽 / 无凭据 / 停用不参与：那不是"等一会儿就好"的状态。
 */
function earliestRecovery(bindings, now = Date.now()) {
  let best = 0;
  let bestAccount = null;
  let bestBinding = null;
  const note = (until) => {
    const at = Number(until) || 0;
    if (at > now && (!best || at < best)) best = at;
  };
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    if (!binding || !binding.channel || !binding.realModel) continue;
    const model = String(binding.realModel);
    note(pool.channelCoolUntil?.(binding.channel, model, now));
    let rows;
    try {
      rows = pool.accountPlan(binding.channel, undefined, [], 0, model);
    } catch {
      continue;
    }
    for (const row of Array.isArray(rows) ? rows : []) {
      const account = row && row.account;
      if (!account) continue;
      // 违约强试只在"配置允许"时才用得上这两个字段；时刻则三处来源都要算
      if (account.status === "cooling" && Number(account.coolUntil) > now
        && (!bestAccount || Number(account.coolUntil) < Number(bestAccount.coolUntil))) {
        bestAccount = account;
        bestBinding = binding;
      }
      note(account.status === "cooling" ? account.coolUntil : 0);
      for (const cool of pool.accountModelCool(account.id) || []) note(cool.until);
    }
  }
  if (!best) return null;
  return { resetAt: best, accountId: bestAccount ? bestAccount.id : "", binding: bestBinding };
}

/** 号池的中文原因 → 计划里的状态码（预览面板用；未知一律 blocked）。 */
function reasonState(reason) {
  const text = String(reason || "");
  if (text.includes("已尝试")) return "tried";
  if (text.includes("非在线")) return "offline";
  if (text.includes("凭据")) return "no-credentials";
  if (text.includes("余额耗尽")) return "exhausted";
  if (text.includes("过期")) return "expired";
  if (text.includes("冷却")) return "cooldown";
  if (text.includes("并发")) return "concurrency";
  return "blocked";
}

/** 只读预览：回答「这个模型的下一个请求会先落到谁、其余候选为什么排后面」。
 *  不推进游标、不写粘性、不改账号状态 —— 与转发路径共用 route-plan 的排序规则。 */
async function previewModel(model, options = {}) {
  const name = String(model || "").trim();
  if (!name) return { ok: false, message: "缺少模型名" };
  const models = require("./models.cjs");
  const snapshot = await models.prepare({});
  const bindings = models.bindings(name, new Set(), snapshot).filter((binding) => !binding.unavailable);
  if (!bindings.length) return { ok: false, message: "模型未配置或已关闭" };
  const state = routeState.snapshot();
  const stickyKey = String(options.stickyKey || "");
  const channels = bindings.map((binding) => {
    let rows = [];
    try {
      rows = pool.accountPlan(binding.channel, undefined, [], 0, binding.realModel);
    } catch {
      rows = [];
    }
    const eligible = rows.filter((row) => row && row.eligible && row.account);
    const accounts = eligible.map((row) => routePlan.adaptAccount(row.account, { inFlight: pool.inFlightCount(row.account.id) }));
    const plan = routePlan.buildPlan({
      accounts, strategy: "order", preserveOrder: true, state, stickyKey, now: Date.now(),
    });
    const blocked = rows.filter((row) => !(row && row.eligible)).map((row) => ({
      id: row.account && row.account.id,
      name: (row.account && (row.account.name || row.account.id)) || "",
      state: reasonState(row.reason),
      reason: String(row.reason || ""),
    }));
    // 渠道×模型共享冷却单独列一份，而不是只把它摊成"每个账号一条相同的原因"：
    // 十个号显示十行"该渠道此模型共享冷却中"会让人以为是十个号各自坏了，
    // 而事实是一条与号无关的墙。界面拿这一行去说"这一家这个模型整条在等"。
    const shared = pool.channelCoolUntil(binding.channel, binding.realModel, Date.now());
    return {
      channel: binding.channel,
      realModel: binding.realModel,
      group: binding.groupName || "",
      stickyHit: plan.stickyHit,
      channelCooling: shared ? { until: shared } : null,
      ordered: plan.ordered,
      blocked,
    };
  });
  return { ok: true, model: name, channels, sticky: stickyMode(), state: routeState.stats() };
}

module.exports = {
  requestNeeds,
  hasNeeds,
  supportsBinding,
  failureAction,
  stickyMode,
  stickyKeyFor,
  pinForBinding,
  earliestRecovery,
  reasonState,
  previewModel,
};
