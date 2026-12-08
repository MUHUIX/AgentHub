"use strict";
// 「全部候选都因在途并发已满被跳过」的聚合判定自测（issue #106 的判据）。
//
// 这里要钉住的不是"能不能拼出一句话"，而是**这句话什么时候不该说**：
// 只有"一个上游请求都没发出去"且"每一条候选都是同一个并发满原因"时才成立。
// 任一条不满足就必须返回空串，交回通用文案——说一句覆盖不全的结论，
// 比不说更容易让人误判（用户会以为降并发就能解决，而真因可能是渠道被降级）。
//
// 判据比对的是结构化原因码，不是中文文案：文案随时会措辞调整，
// 拿它当判据会让这个提示在某次改文案后静默失效。

const { concurrencyBlockedMessage, CONCURRENT_LIMITED } =
  require("../electron/backend/localgw/concurrency-hint.cjs");

let pass = 0; let failed = 0;
function ok(cond, name, detail) {
  if (cond) { pass += 1; return; }
  failed += 1;
  console.log("  ✗ " + name + (detail === undefined ? "" : " — " + JSON.stringify(detail)));
}

/** 造一条"并发已满"的候选记录 */
const full = (channel, active, limit) => ({
  channel, code: CONCURRENT_LIMITED, note: `在途并发已满（${active}/${limit}）`,
});
/** 造一条其它原因的候选记录 */
const other = (channel, code, note) => ({ channel, code, note });

// ── 1. 成立面：全部并发满且一次上游都没发出 ───────────────────
{
  const r = concurrencyBlockedMessage([full("qoder", 8, 8), full("zcode", 8, 8)], 0);
  ok(typeof r === "string" && r.startsWith("所有候选渠道均在途并发已满"), "两个渠道都满 → 给聚合文案", r);
  ok(r.includes("qoder") && r.includes("zcode"), "聚合文案点名了每一个满的渠道", r);
}

// ── 2. 只要真发出过上游，就不说"都没开始" ─────────────────────
ok(concurrencyBlockedMessage([full("qoder", 8, 8)], 1) === "", "upstreamTries>0 → 空串");
ok(concurrencyBlockedMessage([full("qoder", 8, 8), full("zcode", 8, 8)], 2) === "", "多候选且已跑过上游 → 空串");

// ── 3. 混入任何其它原因，聚合结论就不成立 ─────────────────────
ok(concurrencyBlockedMessage([full("qoder", 8, 8), other("zcode", "degraded", "渠道降级中")], 0) === "",
  "并发满 + 渠道降级 → 空串（不能说'都是并发问题'）");
ok(concurrencyBlockedMessage([full("qoder", 8, 8), other("zcode", "no_mapping", "未配置反向映射")], 0) === "",
  "并发满 + 未配映射 → 空串");
ok(concurrencyBlockedMessage([other("qoder", "degraded", "渠道降级中"), other("zcode", "degraded", "渠道降级中")], 0) === "",
  "全降级中也不套并发口径");
ok(concurrencyBlockedMessage([full("qoder", 8, 8), other("zcode", "no_account", "没有可用账号")], 0) === "",
  "并发满 + 无账号 → 空串（两种原因处置建议不同）");

// ── 4. 缺失与畸形入参一律返回空串，不外抛 ─────────────────────
ok(concurrencyBlockedMessage([], 0) === "", "空数组 → 空串");
ok(concurrencyBlockedMessage(null, 0) === "", "null → 空串");
ok(concurrencyBlockedMessage(undefined, 0) === "", "undefined → 空串");
ok(concurrencyBlockedMessage("not-an-array", 0) === "", "非数组 → 空串");
ok(concurrencyBlockedMessage([full("qoder", 8, 8), null], 0) === "", "含 null 项 → 空串（不能当成都满）");
ok(concurrencyBlockedMessage([full("qoder", 8, 8), {}], 0) === "", "含空对象项 → 空串");
ok(concurrencyBlockedMessage([full("qoder", 8, 8)], "abc") === "", "上游次数非数字时不因脏值误判为已发出");

// ── 5. 文案去重与内容边界 ─────────────────────────────────────
{
  const dup = concurrencyBlockedMessage([full("qoder", 8, 8), full("qoder", 8, 8)], 0);
  ok((dup.match(/qoder/g) || []).length === 1, "同渠道重复项只出现一次（避免文案复读）", dup);
}
{
  const two = concurrencyBlockedMessage([full("qoder", 8, 8), full("zcode", 7, 8)], 0);
  ok(two.includes("8/8") && two.includes("7/8"), "不同满度各自保留（用于判断是否真该降并发）", two);
}
// note 由产出方给定，本函数不猜数值：这样"是否算满"的口径只有一处定义
ok(concurrencyBlockedMessage([{ channel: "a", code: CONCURRENT_LIMITED }], 0).includes("在途并发已满"),
  "note 缺失时仍能给出可读兜底文案");
ok(concurrencyBlockedMessage([{ code: CONCURRENT_LIMITED, note: "x" }], 0).includes("未知渠道"),
  "channel 缺失时不抛错，退化为占位名");
// 判据不得依赖文案字面量（换措辞不能让提示失效）
ok(concurrencyBlockedMessage([{ channel: "a", code: CONCURRENT_LIMITED, note: "换一种中文说法仍然算满" }], 0).length > 0,
  "文案措辞变化不影响判定（只看原因码）");

// ── 6. 与产出方的原因码必须同源（防止两侧各写一份字面量）────────
const fs = require("node:fs");
const path = require("node:path");
const plan = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "localgw", "route-plan.cjs"), "utf8");
ok(/blocked\.push\(entry\(account, "concurrency"/.test(plan),
  "产出方仍在用 concurrency 这个原因码，与本模块常量同源");

console.log(`\n${failed ? "✗" : "OK"} 并发满聚合提示自测：${pass} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
