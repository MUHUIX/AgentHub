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
// 内容拒答的归因分档断言。
//
// 钉住的事实：**「上游安全策略拒绝了这次提问」不是一次模型故障**。
// 它曾经与断流一起复用 model_blocked，于是被三重误伤：
//   ① 该账号×该模型被记 5 分钟负缓存（罚了一个没做错的组合）；
//   ② 被判 hopeless 而放弃换号（而换一家恰恰最可能问出来）；
//   ③ 日志显示成模型级故障，把排查带到错误方向。
// 现在它独立成 content_refused + invocation 作用域，与账号健康度彻底解耦。
//
// 分层说明：请求主循环需要完整运行时才能跑起来，因此这里分两层——
//   A 层用纯函数（normalizeCode / advice / failureAction）验证归因结论；
//   B 层用源码结构断言验证主循环与 forwarder 里的分档判据没有被改回去。
// 两层都必红于"拒答重新复用 model_blocked"这一回归。

const fs = require("node:fs");
const path = require("node:path");
const retryPolicy = require("../electron/backend/localgw/retry-policy.cjs");
const routeAssist = require("../electron/backend/localgw/route-assist.cjs");

const BASE = path.join(__dirname, "..", "electron", "backend", "localgw");
const read = (f) => fs.readFileSync(path.join(BASE, f), "utf8");
const srv = read("server.cjs");
const fwd = read("forwarder.cjs");

let pass = 0; const fails = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; return; }
  fails.push(`${name}${detail ? ` —— ${detail}` : ""}`);
}

// ══ A 层：归因结论（纯函数）════════════════════════════════════
check("A1 content_refused 不被别名表改写成别的 kind",
  retryPolicy.normalizeCode("content_refused") === "content_refused",
  retryPolicy.normalizeCode("content_refused"));
check("A2 拒答在 invocation 作用域下不给账号记任何东西",
  routeAssist.failureAction("content_refused", "invocation") === "none",
  routeAssist.failureAction("content_refused", "invocation"));
check("A3 拒答即使作用域丢失也不会被当限流垫底",
  routeAssist.failureAction("content_refused", undefined) === "none",
  routeAssist.failureAction("content_refused", undefined));
check("A4 拒答不触发同账号原地重发（同一号再问一次大概率同结果）",
  retryPolicy.advice({ errCode: "content_refused", failureScope: "invocation",
    committed: false, switchable: true, cancelled: false, remaining: 3,
    transientUsed: 0, rateUsed: 0, retryAfterMs: 0, errorText: "",
    settings: { retrySameAccountCount: 3 }, rand: () => 0.5 }).action === "none");

// 对照：真·模型不可用必须照旧受罚，避免本次拆档把该罚的一起放宽
check("A5 对照——model_blocked 在 account-model 作用域下仍不罚账号（负缓存另计）",
  routeAssist.failureAction("model_blocked", "account-model") === "none");
check("A6 对照——model_unavailable 仍归一到 model_blocked（真不可用，语义未被削弱）",
  retryPolicy.normalizeCode("MODEL_UNAVAILABLE") === "model_blocked",
  retryPolicy.normalizeCode("MODEL_UNAVAILABLE"));
check("A7 对照——断流(timeout)在 upstream 作用域下仍记一次退避",
  routeAssist.failureAction("timeout", "upstream") === "rest",
  routeAssist.failureAction("timeout", "upstream"));

// ══ B 层：主循环与 forwarder 的分档判据 ══════════════════════════
check("B1 主循环不再把拒答写成 model_blocked",
  !/errCode:[^\n]*"STREAM_STALL"[^\n]*"model_blocked"/.test(srv)
  && !/REFUSAL_BLOCKED[\s\S]{0,200}errCode:\s*"model_blocked"/.test(srv));
check("B2 主循环显式产出 content_refused",
  /errCode:\s*refused \? "content_refused" : "timeout"/.test(srv),
  "没找到拒答分档赋值");
check("B3 拒答作用域取 invocation（复用非账号作用域单源，不再各写一份豁免）",
  /failureScope:\s*refused \? "invocation" : "upstream"/.test(srv));
check("B4 断流仍保持 upstream（本次只动拒答，未顺手改断流语义）",
  /failureScope:\s*refused \? "invocation" : "upstream"/.test(srv)
  && !/failureScope:\s*"upstream",\s*\n\s*error/.test(srv.replace(/failureScope:\s*refused[^\n]*\n/, "")));
check("B5 拒答不再被列进放弃换号的 hopeless 集合",
  !/hopeless[\s\S]{0,160}content_refused/.test(srv),
  "hopeless 里混进了拒答");
check("B6 hopeless 仍保留真正的模型级绝望码（放宽没有过头）",
  /hopeless[\s\S]{0,160}"model_blocked"/.test(srv) && /hopeless[\s\S]{0,160}"not_found"/.test(srv));
check("B7 forwarder 的负缓存分支集合里没有 content_refused（不给账号×模型记 5 分钟）",
  !/model_blocked[\s\S]{0,60}content_refused|content_refused[\s\S]{0,60}model_blocked/.test(
    fwd.slice(fwd.indexOf("model_blocked") - 80, fwd.indexOf("model_blocked") + 320)),
  "负缓存分支把拒答又收进去了");

// 展示面：新增取值必须有兜底，否则界面出现空白错误码
const statsView = fs.readFileSync(path.join(__dirname, "..", "src", "views", "localgw", "LocalgwStatsView.vue"), "utf8");
check("C1 统计视图对未知错误码有兜底显示",
  /errCode \|\| "Unknown"|String\(r\.errCode \|\| "Unknown"\)/.test(statsView),
  "新错误码可能在界面显示为空白");
check("C2 展示面是原样输出而非枚举映射（无需为每个新码改前端）",
  !/case "model_blocked"/.test(statsView));

console.log(`[localgw-refusal-attribution] 断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
console.log("  ✓ 内容拒答与账号健康度已解耦，真·模型故障的惩罚面未被削弱");
