"use strict";
/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-08
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 失败作用域单源断言。
//
// 钉住的东西：**"这条失败与账号无关"这个判断，全仓只有一处定义**，
// 记账侧（是否给账号记退避/垫底）与重发侧（是否同号原地再打一次）都必须走它。
//
// 原先错误码归一表已经共用，但作用域是两侧各自硬写的：记账侧只认 egress、
// 重发侧认 egress + service。结果 service 类失败（插件未就绪、来源换代、
// 宿主↔插件通道断开）经由 server 码族落到「记一次退避 strike」，
// 把链路自身的毛病算在恰好承载它的账号头上——高并发时会逐个冻掉好号。
//
// 这组断言同时防两种回归：把表拆回两份、以及把缺省作用域顺手反转成不罚号。

const retryPolicy = require("../electron/backend/localgw/retry-policy.cjs");
const routeAssist = require("../electron/backend/localgw/route-assist.cjs");

let pass = 0; const fails = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; return; }
  fails.push(`${name}${detail ? ` —— ${detail}` : ""}`);
}

// ── 1. 单源：作用域集合只有一处定义，且被两侧共同引用 ──────────────
check("1 导出 NON_ACCOUNT_SCOPES 集合",
  retryPolicy.NON_ACCOUNT_SCOPES instanceof Set && retryPolicy.NON_ACCOUNT_SCOPES.size === 3,
  String(retryPolicy.NON_ACCOUNT_SCOPES && retryPolicy.NON_ACCOUNT_SCOPES.size));
check("1 导出判定函数", typeof retryPolicy.isNonAccountScope === "function");
check("1 非账号作用域恰为 egress / service / invocation",
  ["egress", "service", "invocation"].every(s => retryPolicy.isNonAccountScope(s)),
  [...retryPolicy.NON_ACCOUNT_SCOPES].join(","));
check("1 账号相关作用域不在豁免内",
  ["account", "account-model", undefined, null, ""].every(s => !retryPolicy.isNonAccountScope(s)),
  "有账号作用域被误豁免");

// ── 2. 记账侧：非账号作用域一律不罚号（改动前后的关键分界）────────
const act = (code, scope) => routeAssist.failureAction(code, scope);
for (const scope of ["egress", "service", "invocation"]) {
  check(`2 ${scope} 作用域下 server 类失败不记退避`, act("server", scope) === "none", `实际 ${act("server", scope)}`);
  check(`2 ${scope} 作用域下 timeout 类失败不记退避`, act("timeout", scope) === "none", `实际 ${act("timeout", scope)}`);
  // 这一条是本次修复的实质：service + server 原先返回 "rest"
  if (scope === "service") {
    check("2 【回归哨兵】service + server 不得再返回 rest",
      act("server", "service") !== "rest", "又变回给账号记 strike 了");
  }
}

// ── 3. 记账侧：账号自身的问题照旧要罚（不能豁免过头）───────────────
check("3 account 作用域下 429 仍垫底", act("rate", "account") === "sunk", `实际 ${act("rate", "account")}`);
check("3 account 作用域下额度类仍垫底", act("credit", "account") === "sunk", `实际 ${act("credit", "account")}`);
check("3 account 作用域下 server 仍记退避", act("server", "account") === "rest", `实际 ${act("server", "account")}`);
check("3 account-model 作用域下模型级限流不罚账号", act("model_rate", "account-model") === "none");
check("3 account-model 作用域下模型被拒不罚账号", act("model_blocked", "account-model") === "none");
// 缺省作用域必须保持既有语义（继续按码判定），不可顺手反转成不罚号
check("3 缺省作用域下 server 仍按既有行为记退避", act("server", undefined) === "rest", `实际 ${act("server", undefined)}`);
check("3 缺省作用域下 rate 仍垫底", act("rate", undefined) === "sunk", `实际 ${act("rate", undefined)}`);

// ── 4. 插件语义码同样受作用域豁免（走 CODE_ALIAS 归一后仍先看作用域）──
check("4 插件 RATE_LIMITED 在 account 作用域下垫底", act("RATE_LIMITED", "account") === "sunk", `实际 ${act("RATE_LIMITED", "account")}`);
check("4 插件 RATE_LIMITED 在 service 作用域下不罚号", act("RATE_LIMITED", "service") === "none", `实际 ${act("RATE_LIMITED", "service")}`);
check("4 UPSTREAM_ 前缀形态同样被豁免", act("UPSTREAM_SERVER", "invocation") === "none", `实际 ${act("UPSTREAM_SERVER", "invocation")}`);

// ── 5. 两侧同源：同一作用域在记账与重发上给出一致结论 ────────────────
// 重发侧只在"没有其它排除条件"时才会走到作用域，因此这里固定其余入参让作用域成为唯一变量。
const baseO = { errCode: "server", committed: false, switchable: true, cancelled: false, remaining: 3,
  transientUsed: 0, rateUsed: 0, retryAfterMs: 0, errorText: "", settings: { retrySameAccountCount: 3 }, rand: () => 0.5 };
const re = (scope) => retryPolicy.advice({ ...baseO, failureScope: scope }).action;
check("5 egress：两侧都不动作", re("egress") === "none" && act("server", "egress") === "none");
check("5 service：两侧都不动作", re("service") === "none" && act("server", "service") === "none");
check("5 invocation：两侧都不动作", re("invocation") === "none" && act("server", "invocation") === "none");
check("5 account：重发照旧允许（作用域不豁免时行为不变）", re("account") === "resend", `实际 ${re("account")}`);
check("5 account：记账照旧 rest", act("server", "account") === "rest");

// ── 6. 结构约束：两侧确实引用同一个 Set 实例，而非各自复制字面量 ─────
//    （复制一份字面量在语义上可能暂时等价，但下一次只改一侧就会分叉，必须从结构上堵死）
const srcAssist = require("node:fs").readFileSync(
  require.resolve("../electron/backend/localgw/route-assist.cjs"), "utf8");
const srcSrv = require("node:fs").readFileSync(
  require.resolve("../electron/backend/localgw/server.cjs"), "utf8");
check("6 记账侧不再硬写 egress 判等", !/failureScope === "egress"/.test(srcAssist), "又出现了单条判等");
check("6 记账侧改为引用单源", /isNonAccountScope\(/.test(srcAssist));
check("6 主循环渠道降级不再硬写 egress 判等", !/failureScope !== "egress"/.test(srcSrv), "渠道降级仍在用自己的作用域判据");
check("6 主循环渠道降级改为引用单源", (srcSrv.match(/isNonAccountScope\(forwardResult\.failureScope\)/g) || []).length === 2,
  `应为两处（组模式与单渠道模式各一）`);

console.log(`[localgw-failure-scope] 断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
console.log("  ✓ 失败作用域单源、两侧一致、缺省语义未反转");
