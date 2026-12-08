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
// 出口健康状态机自测。
//
// 为什么要专门钉这一组断言：这一层的全部价值在于"连续失败达阈值就把坏出口摘掉"。
// 曾经存在一个跨函数契约错误——清理逻辑把"尚未摘除"（openUntil 仍为 0）误判成
// "已经过期"，于是第一次连败刚记上就被删除，fails 永远停在 1、阈值永不触发，
// 整层能力静默失效，且失效时的日志形态与"从没坏过"完全一样，人工阅读单个函数发现不了。
// 下面的用例就是把"记一次→清理→还在不在"这个最容易回归的时序固定住。
//
// 时间全部由参数注入，不依赖真实时钟，也不发起任何网络请求。

const np = require("../electron/backend/proxy/netproxy.cjs");

let pass = 0; const fails = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; return; }
  fails.push(`${name}${detail ? ` —— ${detail}` : ""}`);
}
/** 把某个出口恢复到干净状态，保证用例之间互不污染 */
function reset(id) { np.noteEgressSuccess(id); }

const T0 = 1000000000000;            // 固定基准时刻，与系统时钟无关
const DAY = 86400000;
const WINDOW = 300000;               // 连败观察窗 5min（与 netproxy 内常量一致）

// ── 1. 单次连败在清理后必须保留（原缺陷的直接回归点）────────────────
reset("e1");
np.noteEgressFailure("e1", T0);
np.pruneEgressHealth(T0);            // 原实现在这一行就会把条目删掉
const v1 = np.egressHealthView(T0);
const blocked1 = np.egressBlocked("e1", T0);
check("1 单次连败未达阈值：不被摘除", blocked1 === false, `egressBlocked=${blocked1}`);
check("1 单次连败经清理后仍能继续累计", (() => {
  np.noteEgressFailure("e1", T0 + 1000);
  const b = np.egressBlocked("e1", T0 + 1000);
  reset("e1");
  return b === true;                 // 第二次失败即达阈值 → 必须摘除
})(), "第二次连败后仍未摘除，说明计数被清掉了");

// ── 2. 连续两次失败即摘除，且摘除时长落在预期区间 ───────────────────
reset("e2");
np.noteEgressFailure("e2", T0);
const h2a = np.noteEgressFailure("e2", T0 + 10);
check("2 达阈值后 openUntil 在未来", h2a.openUntil > T0 + 10, `openUntil=${h2a.openUntil}`);
check("2 首次摘除时长为 30s", h2a.openUntil - (T0 + 10) === 30000, `实际 ${h2a.openUntil - (T0 + 10)}ms`);
check("2 egressBlocked 为真", np.egressBlocked("e2", T0 + 11) === true);
check("2 快照里能看到被摘除条目与连击次数",
  np.egressHealthView(T0 + 11).some(r => r.id === "e2" && r.strikes === 1),
  JSON.stringify(np.egressHealthView(T0 + 11)));

// ── 3. 摘除到点后自动放行，且条目可被清理回收 ──────────────────────
check("3 摘除到期后不再被拦", np.egressBlocked("e2", h2a.openUntil + 1) === false);
np.pruneEgressHealth(h2a.openUntil + 1);
check("3 到期条目被清理回收",
  !np.egressHealthView(h2a.openUntil + 1).some(r => r.id === "e2"));

// ── 4. 反复坏按时长翻倍，并封顶在 10 分钟 ──────────────────────────
reset("e4");
let last = 0;
for (let round = 1; round <= 8; round += 1) {
  const base = T0 + round * 1000000;
  np.noteEgressFailure("e4", base);
  const h = np.noteEgressFailure("e4", base + 1);
  const dur = h.openUntil - (base + 1);
  if (round <= 5) check(`4 第${round}轮摘除时长翻倍（${dur}ms）`, dur === 30000 * Math.pow(2, round - 1), `期望 ${30000 * Math.pow(2, round - 1)}`);
  else check(`4 第${round}轮封顶 10min`, dur === 600000, `实际 ${dur}`);
  last = dur;
}
check("4 封顶值确实是 600000", last === 600000, `last=${last}`);

// ── 5. 一次成功即整条清零（连败与摘除时长都不带走）──────────────────
reset("e5");
np.noteEgressFailure("e5", T0);
np.noteEgressSuccess("e5");
np.noteEgressFailure("e5", T0 + 20);
check("5 成功后连败重新计（第二次失败不触发摘除）",
  np.egressBlocked("e5", T0 + 21) === false, "成功未能清零连败");
np.noteEgressFailure("e5", T0 + 30);
check("5 清零后重新凑够阈值仍可摘除", np.egressBlocked("e5", T0 + 31) === true);

// ── 6. 跨观察窗的孤立失败不累计成摘除 ──────────────────────────────
reset("e6");
np.noteEgressFailure("e6", T0);
np.noteEgressFailure("e6", T0 + WINDOW + 1);   // 相隔超过 5min
check("6 相隔超出观察窗：两次失败不凑成摘除",
  np.egressBlocked("e6", T0 + WINDOW + 2) === false, "跨窗孤立失败被累计了");
np.noteEgressFailure("e6", T0 + WINDOW + 2);   // 与上一次相隔仅 1ms
check("6 窗内再次失败：立刻凑够阈值并摘除",
  np.egressBlocked("e6", T0 + WINDOW + 3) === true, "窗内累计失效");

// ── 7. 陈旧连败会被清理回收（不无限驻留）──────────────────────────
reset("e7");
np.noteEgressFailure("e7", T0);
np.pruneEgressHealth(T0 + WINDOW + 1);
check("7 陈旧且未摘除的条目被清理",
  np.egressBlocked("e7", T0 + WINDOW + 1) === false && (() => {
    // 清理后再记一次，等价于全新开始：不应因为残留计数立刻摘除
    const h = np.noteEgressFailure("e7", T0 + WINDOW + 2);
    const b = np.egressBlocked("e7", T0 + WINDOW + 2);
    reset("e7");
    return h.openUntil === 0 && b === false;
  })(), "陈旧条目未被回收");

// ── 8. 非法与极端 id 不炸，也不污染状态 ────────────────────────────
for (const bad of [undefined, null, "", 0, NaN, Infinity]) {
  let threw = null;
  try {
    np.noteEgressFailure(bad, T0);
    np.pruneEgressHealth(T0);
    np.egressBlocked(bad, T0);
    np.noteEgressSuccess(bad);
  } catch (e) { threw = e && e.message; }
  check(`8 非法 id ${String(bad)} 不抛错`, threw === null, String(threw));
}

// ── 9. 快照只暴露 id/时刻/次数，不含地址与凭据 ─────────────────────
reset("e9");
np.noteEgressFailure("e9", T0);
const h9 = np.noteEgressFailure("e9", T0 + 1);
const row9 = np.egressHealthView(T0 + 2).find(r => r.id === "e9") || {};
check("9 快照字段集合受约束", Object.keys(row9).sort().join(",") === "id,strikes,until",
  Object.keys(row9).join(","));
check("9 快照不泄露 host/port/token",
  !("host" in row9) && !("port" in row9) && !("password" in row9));

// ── 10. 一个远超上限的异常时间戳不会造成永久摘除 ────────────────────
reset("e10");
np.noteEgressFailure("e10", T0);
const h10 = np.noteEgressFailure("e10", T0 + 1);
check("10 摘除时长不超过 10min 上限", h10.openUntil - T0 <= 600000,
  `openUntil-t0 = ${h10.openUntil - T0}`);
check("10 给一个远期时刻也不会被钉死（等价 8 天上限的现网形状）",
  np.egressBlocked("e10", T0 + DAY * 365) === false,
  "一年后仍被判定为摘除，说明缺少时长天花板");

// 收尾：把测试期间的状态清干净，避免影响同进程后续用例
for (const id of ["e1", "e2", "e4", "e5", "e6", "e7", "e9", "e10"]) reset(id);

console.log(`[netproxy-egress-health] 断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
console.log("  ✓ 出口健康状态机全部判据符合预期");
