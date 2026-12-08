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
// 反代网关 · 通用错误分类（纯函数模块）：渠道私有业务码先走适配器 classifyError 扩展点，
// 未命中走跨渠道共用的通用码族（4008/6004/11102/11115/11101 等为多家共用）。
// 分类结果仅决定「冷却档位与是否换号」，不直接发请求/不操作账号——所有副作用由调用方按 kind 落地。
// 该模块从已下线的 server.cjs 提取：原实现与「废弃代码（禁止git提交推送）/electron/backend/proxy/server.cjs」
// 保持一致，且成为 scripts/test-retry-after-cooldown.cjs 等回归测试可直接 import 的单一事实源。
"use strict";
const adapters = require("./management-adapters.cjs");
const util = require("./util.cjs");

const isInputTooLargeMsg = util.isInputTooLargeMsg;

/** 错误作用域：这条失败该记在谁头上。三档：
 *   account        这个账号本身的问题（没钱 / 被封 / 凭据死）—— 冷却该号，换号有意义
 *   account-model  这个账号 + 这个模型的组合受限 —— 只记这个组合，该号跑别的模型照旧
 *   invocation     与账号无关（请求超限 / 参数错 / 单纯慢）—— 什么都不记
 *
 *  还有第四档「渠道 × 模型」（整条渠道的这个模型对谁都不行），它**刻意不在这里产出**：
 *  那是「多个不同的号在同一条墙上先后撞过」之后才能确立的事实，靠一次错误的措辞去猜迟早误伤——
 *  升级由 pool.noteChannelRateHit 按连撞的**不同账号数**判定，见 pool.cjs 渠道级冷却一节。
 *
 *  默认方向必须是「先记小的」：把一次上游报错放大成"整个账号关掉一整天"，代价是整池号
 *  被这样逐个关掉；而只记账号×模型，最坏情况是多试一个模型、再落一条正确的冷却。
 *  两侧代价不对称，所以判定不确定时选前者是错的。 */
const SCOPE = Object.freeze({ ACCOUNT: "account", ACCOUNT_MODEL: "account-model", INVOCATION: "invocation" });

/** 上游报错文本里「YYYY-MM-DD HH:mm[:ss]」→ 毫秒时间戳；过去的时间返回 0（不算重置依据） */
function parseRateResetMs(text) {
  const m = /([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2})[ T]([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?/.exec(String(text || ""));
  if (!m) return 0;
  const p2 = (n) => String(n).padStart(2, "0");
  const t = Date.parse(`${m[1]}-${p2(m[2])}-${p2(m[3])}T${p2(m[4])}:${m[5]}:${m[6] || "00"}+08:00`);
  return Number.isFinite(t) && t > Date.now() ? t : 0;
}

/** 确证「这是账号本身的墙」的文案特征族：命中才允许把限流从账号×模型升级到整号。
 *  词表刻意窄——只收"账号/钱包/订阅"级的主语。上游对模型级限额也常用「使用量已超出限制」
 *  这类没有主语的措辞，把它当账号级就是本次要修的那个错：一个模型到顶，整号连坐一整天。 */
const ACCOUNT_WALL_MARKERS = [
  /账户余额不足/, /账号余额不足/, /钱包余额/, /余额已用完/, /欠费/,
  /account\s+(?:has\s+)?no\s+credit/i, /insufficient\s+(?:account\s+)?balance/i,
  /account\s+(?:is\s+)?(?:suspended|disabled|blocked)/i, /subscription\s+(?:expired|exhausted|quota)/i,
];
function isAccountLevelWall(text) {
  const s = String(text || "");
  return !!s && ACCOUNT_WALL_MARKERS.some((re) => re.test(s));
}

/** 策略开关：没有主语的裸 429 是否连坐整个账号。默认 false（只记「账号×模型」）。
 *  由 proxy/index.cjs 在出号池视图与网关装配前从 `settings.proxy.coolPolicy` 灌入，
 *  本模块因此不是纯函数——但"纯"指的是**不发请求、不碰账号**，读一个进程内开关不破坏那条纪律。
 *  关掉后行为与收紧之前逐字一致，给"上游确实按账号记限流"的部署留一条回退路。 */
let rateScopesWholeAccount = false;
function setCoolPolicy(p) {
  if (!p || typeof p !== "object") return;
  if (typeof p.rateScopesWholeAccount === "boolean") rateScopesWholeAccount = p.rateScopesWholeAccount;
}
function coolPolicyView() {
  return { rateScopesWholeAccount };
}

/**
 * 通用错误分类（对齐 handler.applyErrorPolicy 全表 + SOLO 专项）：
 *  - channel 先问适配器渠道级 classifyError（返回非空即走渠道级分类）
 *  - planLimit（402 语义）与 e.status === 402 归 credit（换号）
 *  - 6004 模型级限流：模型×账号负缓存；11102 模型不支持：6h 指数负缓存；11115/11101/4001 零动作
 *  - 429：resetMs 对齐上游明示时间（墙钟优先，Retry-After 换算成绝对时刻）
 *  - 5xx / 网络 / 首字节/流中空闲超时归 server（熔断由 pool.noteServerError 计数阈值决定）
 *  - 每条结果都带 `scope`：见上面 SCOPE 的取舍说明。分类只决定"该记谁"，副作用由调用方落地
 */
function classifyUpstream(e, planLimit, channel) {
  if (channel) {
    const ad = adapters.get(channel);
    if (ad && typeof ad.classifyError === "function") {
      const r = ad.classifyError(e);
      if (r) return withScope(r);
    }
  }
  if (planLimit || (e && e.status === 402)) return { kind: "credit", switchable: true, status: 402, scope: SCOPE.ACCOUNT };
  const msg = String((e && e.message) || "");
  const code = Number(e && e.code) || 0;
  if (code === 4001 || /model config is empty|config.*is empty/i.test(msg)) {
    return { kind: "model_config", switchable: true, status: 502, scope: SCOPE.ACCOUNT_MODEL }; // 模型/配置问题：不罚整号
  }
  // 4008 是套餐/计划级限额（多家共用同码）——主语就是"这个账号的套餐"，按整号记
  if (code === 4008 || /\b4008\b/.test(msg)) return { kind: "rate", switchable: true, status: 429, scope: SCOPE.ACCOUNT };
  // 6004 模型级限流：code 字段与消息文本双通道判定——WB 流内 6004 的文案
  // （「您的使用量已超出频率限制，将在 XXX 重置」）不含数字码，只测文本会漏
  if (code === 6004 || /\b6004\b/.test(msg)) {
    // 重置时间优先取正文（英文 reset at / 中文「…重置」都能解析）；
    // 正文没给时再用上游的 Retry-After 头族——WB 的 6004 有时只在头里带等待时长
    return {
      kind: "model_rate", switchable: true, status: 429, scope: SCOPE.ACCOUNT_MODEL,
      resetMs: parseRateResetMs(msg) || (e.retryAfterMs ? Date.now() + e.retryAfterMs : 0),
    };
  }
  if (/\b11102\b/.test(msg) || /service info not found/i.test(msg)) return { kind: "model_blocked", switchable: true, status: 404, scope: SCOPE.ACCOUNT_MODEL };
  // 输入过大（413 / 上游的「too long」族文案）：同一份 body 换任何账号都同错，
  // 归 prompt_too_long 走零动作透传，绝不能冷却账号——否则一次超大 prompt 会把整条池逐个罚掉。
  // 词表对齐 trae 的 INPUT_TOO_LARGE_MARKERS（大小写不敏感、中文原样匹配），
  // 那里同时钉住了「413 排在最前」的顺序理由：body 恰好带 "1005…plan" 时不能被 plan 匹配劫持成硬冷却。
  // 顺序：11115 与 402/429 等已有判定在前（它们更具体），本条只兜「其它 4xx 的过大文案」。
  if (code === 413 || (e && e.status === 413) || isInputTooLargeMsg(msg)) {
    return { kind: "prompt_too_long", switchable: false, status: 413, scope: SCOPE.INVOCATION };
  }
  if (/\b11115\b/.test(msg) || /prompt is too long|prompt_too_long/i.test(msg)) {
    return { kind: "prompt_too_long", switchable: false, status: 400, scope: SCOPE.INVOCATION }; // 请求本身超限：零动作透传
  }
  if (/\b11101\b/.test(msg)) return { kind: "bad_params", switchable: true, status: 400, scope: SCOPE.INVOCATION };
  if (e && e.status === 429) {
    // resetMs 统一为绝对时刻：parseRateResetMs 本就返回墙钟；retryAfterMs 是剩余时长，必须换算。
    // 二者混装会让 coolAccountMs 把时长当时刻，Retry-After: 7200 被 Math.max(now+1s) 兜成 1s 冷却（墙钟对齐失效）
    //
    // 作用域：裸 429 默认**只记账号×模型**。这是本项目与"整号连坐"分道的地方——
    // 上游大量使用「您的使用量已超出限制，将在 X 重置」这类**没有主语**的文案表达模型级日额墙，
    // 一次报错无从判断墙是记在号上还是记在这个模型上。按账号记的代价是确定的：
    // 该号其余模型一起被关到次日，且 failover 会把下一个号在同一条墙上再撞一次、再关一次。
    // 只有文案/业务码明确点名账号级（isAccountLevelWall）才升级到整号；
    // 剩下的情形交给「同渠道同模型连撞不同账号」升级成渠道级，不靠猜。
    const wall = parseRateResetMs(msg) || (e.retryAfterMs ? Date.now() + e.retryAfterMs : 0);
    // 开关打开（连坐整号）与文案点名账号级走同一支；两者都不成立时才只记「账号×模型」
    if (rateScopesWholeAccount || isAccountLevelWall(msg)) {
      return { kind: "rate", switchable: true, status: 429, scope: SCOPE.ACCOUNT, resetMs: wall };
    }
    return { kind: "model_rate", switchable: true, status: 429, scope: SCOPE.ACCOUNT_MODEL, resetMs: wall };
  }
  if (e && e.status === 401) return { kind: "relogin", switchable: true, status: 401, scope: SCOPE.ACCOUNT };
  if (e && e.status === 404) return { kind: "not_found", switchable: true, status: 404, scope: SCOPE.ACCOUNT_MODEL }; // 短冷却不累计，防雪崩
  if (e && e.status === 400) return { kind: "fatal", switchable: false, status: 400, scope: SCOPE.INVOCATION };
  // 首字节超时（上游迟迟不吐第一个 token）：多为"这次 prompt 太大 / 上游这一刻忙"，
  // 不是账号故障——单独分类，只换号不冷却、也不计入 5xx/网络熔断
  if (e && e.firstByteTimeout) return { kind: "slow", switchable: true, status: 504, scope: SCOPE.INVOCATION };
  // 流中空闲超时（相邻两块数据之间超过 streamIdleMs 没有任何字节）：与首字节超时同一性质——
  // 保护性判定，不是账号故障。上游把连接挂住（风控软拦截、后端卡死）与下游网络抖动都长这样，
  // 罚号只会把整池逐个冻掉（实测：连续 3 次 idle 即触发 5xx 熔断 30 分钟）。
  // 归 slow：换号重试、不冷却、不进熔断；文案已由 pumpSse 给出「流中读超时（Ns）」，无需改写
  if (e && e.idleTimeout) return { kind: "slow", switchable: true, status: 504, scope: SCOPE.INVOCATION };
  return { kind: "server", switchable: true, status: 502, scope: SCOPE.ACCOUNT }; // 5xx / 网络 / 超时
}

/** 渠道适配器扩展点返回的分类兜底补 scope：
 *  适配器是在本模块之前写下的，多数只给 { kind, switchable, status }。缺 scope 时按 kind
 *  回落到与本表同一张默认映射——**不能默认整号**，那等于把上面刻意收窄的方向又放回去。 */
const KIND_SCOPE = Object.freeze({
  credit: SCOPE.ACCOUNT, relogin: SCOPE.ACCOUNT, server: SCOPE.ACCOUNT, account_blocked: SCOPE.ACCOUNT, rate: SCOPE.ACCOUNT,
  model_rate: SCOPE.ACCOUNT_MODEL, model_blocked: SCOPE.ACCOUNT_MODEL, model_config: SCOPE.ACCOUNT_MODEL, not_found: SCOPE.ACCOUNT_MODEL,
  prompt_too_long: SCOPE.INVOCATION, bad_params: SCOPE.INVOCATION, fatal: SCOPE.INVOCATION, slow: SCOPE.INVOCATION,
});
function withScope(r) {
  if (r && r.scope) return r;
  return { ...r, scope: KIND_SCOPE[r && r.kind] || SCOPE.ACCOUNT_MODEL };
}

/** 可触发渠道降级的错误类别：上游/余额/限流/凭证类。400 参数 / 11101 参数 / 11115 超长 /
 *  4001 模型配置类不降级——换渠道也救不了，罚渠道是冤枉 */
const DEGRADABLE = new Set(["credit", "rate", "server", "relogin", "model_rate", "model_blocked", "not_found"]);

module.exports = { classifyUpstream, parseRateResetMs, isAccountLevelWall, DEGRADABLE, SCOPE, KIND_SCOPE, setCoolPolicy, coolPolicyView };
