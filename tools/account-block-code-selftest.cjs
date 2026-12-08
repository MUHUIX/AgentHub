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
// 选号阻塞原因判据自测。
//
// 守两件事：
//   ① 阻塞原因必须有结构化码，且与展示文案严格一一对应——判据一律用码。
//      此前 `reason === "余额耗尽"` 这类中文相等比较散落在派号热路径上，
//      改一次措辞就会让对应逻辑静默失效（表现为"该做的事不做了"，且无任何报错）。
//   ② "都忙"与"真没号"必须可区分：前者该等待或让位，后者才该整条排除。
//      混为一谈的后果是越繁忙的健康渠道越先被摘掉，流量被挤给冷闲渠道——反向负载分配。

const assert = require("node:assert");
const fs = require("node:fs");
const { plan, soleBlockCode, BLOCK_CODES } = require("../electron/backend/proxy/account-plan.cjs");
const pool = require("../electron/backend/proxy/pool.cjs");

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

const acc = (over = {}) => ({
  id: over.id || "a1", status: "online", hasToken: true, credits: 10, creditsKnown: true,
  creditsAt: Date.now(), expiresAt: 0, lastUsed: 0, meta: {}, ...over,
});
const opts = (over = {}) => ({ strategy: "optimal", excludeIds: [], model: "", inFlightCount: () => 0, ...over });

// ── 1. 原因码齐备且与文案同源 ─────────────────────────────────
const CASES = [
  [opts(), { status: "cooling" }, "status"],
  [opts(), { hasToken: false }, "no_credential"],
  [opts({ excludeIds: ["a1"] }), {}, "tried_this_round"],
  [opts(), { credits: 0 }, "no_balance"],
  [opts(), { expiresAt: 1 }, "balance_expired"],
  [opts({ model: "m1", isModelCooled: () => true }), {}, "model_cooled"],
  [opts({ maxInFlight: 2, inFlightCount: () => 2 }), {}, "concurrency"],
];
for (const [o, patch, want] of CASES) {
  check(`1 阻塞原因给出结构化码 ${want}`, () => {
    const rows = plan([acc(patch)], o);
    assert.strictEqual(rows[0].eligible, false);
    assert.strictEqual(rows[0].code, want, `实际 ${rows[0].code} / reason=${rows[0].reason}`);
    assert.ok(typeof rows[0].reason === "string" && rows[0].reason, "展示文案仍需保留");
  });
}
check("1 可用账号 code 为空串", () => {
  const rows = plan([acc()], opts());
  assert.strictEqual(rows[0].eligible, true);
  assert.strictEqual(rows[0].code, "");
});
check("1 码表覆盖 plan 可能产出的全部文案（防只加码不改判据）", () => {
  const produced = new Set();
  for (const [o, patch] of CASES) produced.add(plan([acc(patch)], o)[0].reason);
  const unmapped = [...produced].filter(r => !BLOCK_CODES[r]);
  assert.deepStrictEqual(unmapped, [], `这些文案没有对应码: ${unmapped}`);
});

// ── 2. soleBlockCode：只有原因唯一才允许聚合表述 ───────────────
check("2 空池 → no_account_at_all", () => assert.strictEqual(soleBlockCode([]), "no_account_at_all"));
check("2 仍有可用号 → 空串（不该给结论）", () => assert.strictEqual(soleBlockCode(plan([acc(), acc({ id: "a2", credits: 0 })], opts())), ""));
check("2 全部并发满 → concurrency（唯一可等待的原因）", () => {
  const rows = plan([acc({ id: "a1" }), acc({ id: "a2" })], opts({ maxInFlight: 1, inFlightCount: () => 1 }));
  assert.strictEqual(soleBlockCode(rows), "concurrency");
});
check("2 一半满一半没钱 → mixed（说'都满'会误导处置）", () => {
  const rows = plan([acc({ id: "a1" }), acc({ id: "a2", credits: 0 })], opts({ maxInFlight: 1, inFlightCount: () => 1 }));
  assert.strictEqual(soleBlockCode(rows), "mixed");
});
check("2 全部没钱 → no_balance", () => {
  const rows = plan([acc({ id: "a1", credits: 0 }), acc({ id: "a2", credits: 0 })], opts());
  assert.strictEqual(soleBlockCode(rows), "no_balance");
});
check("2 畸形入参安全", () => {
  assert.strictEqual(soleBlockCode(null), "no_account_at_all");
  assert.strictEqual(soleBlockCode([null, undefined]), "other");
});

// ── 3. forcable：判据换码后行为不变，且旧行形态也能识别 ─────────
check("3 本轮已尝试 → 可强制重派", () => assert.strictEqual(pool.forcable({ eligible: false, code: "tried_this_round" }), true));
check("3 模型冷却 → 可强制重派", () => assert.strictEqual(pool.forcable({ eligible: false, code: "model_cooled" }), true));
check("3 状态为 cooling → 可强制重派", () => assert.strictEqual(pool.forcable({ eligible: false, code: "status", account: { status: "cooling" } }), true));
check("3 状态为 relogin → 不可（需要人工介入）", () => assert.strictEqual(pool.forcable({ eligible: false, code: "status", account: { status: "relogin" } }), false));
for (const deny of ["no_credential", "no_balance", "balance_expired"]) {
  check(`3 ${deny} → 绝不放行（等了也没用）`, () => assert.strictEqual(pool.forcable({ eligible: false, code: deny, account: { status: "exhausted" } }), false));
}
check("3 仍兼容不带 code 的旧行形态（由文案反查，不静默少放号）", () => {
  assert.strictEqual(pool.forcable({ eligible: false, reason: "本轮已尝试" }), true);
  assert.strictEqual(pool.forcable({ eligible: false, reason: "账号非在线状态", account: { status: "cooling" } }), true);
  assert.strictEqual(pool.forcable({ eligible: false, reason: "余额耗尽" }), false);
});
check("3 可用行不需要强制", () => assert.strictEqual(pool.forcable({ eligible: true, code: "" }), false));

// ── 4. 选号接口的形状约定（不破坏既有调用方）──────────────────
check("4 pickAccount 与改造前签名一致：账号对象或 null", () => {
  const r = pool.pickAccountResult;
  assert.strictEqual(typeof r, "function");
  assert.strictEqual(typeof pool.pickAccountWithReason, "function");
  // pickAccount 必须仍是"只要号"的语义（返回 account），否则所有 `if (!account)` 判空会失真
  const src = fs.readFileSync(require.resolve("../electron/backend/proxy/pool.cjs"), "utf8");
  assert.ok(/function pickAccount\(channel[\s\S]{0,220}?\.account;\s*\}/.test(src),
    "pickAccount 未保持原返回形状，既有调用方的判空写法会全部失效");
});
check("4 带原因的选号返回 {account, blockedCode}", () => {
  const src = fs.readFileSync(require.resolve("../electron/backend/proxy/pool.cjs"), "utf8");
  assert.ok(/return \{ account: null, blockedCode:/.test(src));
  assert.ok(/return \{ account: picked, blockedCode: "" \}/.test(src));
});

// ── 5. 上层排除判据：暂时性不排、结构性才排 ───────────────────
const srv = fs.readFileSync(require.resolve("../electron/backend/localgw/server.cjs"), "utf8");
check("5 组模式的 hopeless 也区分暂时性（否则都忙会误判死组内成员）", () => {
  assert.ok(/const hopeless = \(!forwardResult\.accountId && !TEMPORARY_BLOCK_CODES\.has\(forwardResult\.noAccountCode\)\)/.test(srv),
    "hopeless 仍把暂时性无号当成成员失效");
  assert.ok(!/const hopeless = !forwardResult\.accountId \|\|/.test(srv), "旧判据回潮");
});
check("5 排除渠道前先看原因码", () => {
  assert.ok(/!forwardResult\.accountId && !TEMPORARY_BLOCK_CODES\.has\(forwardResult\.noAccountCode\)/.test(srv),
    "仍是没号就整条排除的旧判据");
});
check("5 暂时性原因集合不含'等了也没用'的码", () => {
  const at = srv.indexOf("const TEMPORARY_BLOCK_CODES");
  const seg = srv.slice(at, at + 260);
  for (const never of ["no_balance", "no_credential", "balance_expired", "no_account_at_all", "mixed"]) {
    assert.ok(!seg.includes(`"${never}"`), `${never} 不该被视为暂时性阻塞`);
  }
  assert.ok(seg.includes('"concurrency"'));
});
check("5 派号失败的审计细化到原因码", () => {
  assert.ok(/forwardResult\.errCode === "no_account" && forwardResult\.noAccountCode \? forwardResult\.noAccountCode/.test(srv));
});
check("5 聚合并发满提示已接入（且只在一次上游都没发出时说）", () => {
  assert.ok(/require\("\.\/concurrency-hint\.cjs"\)/.test(srv));
  assert.ok(/concurrencyBlockedMessage\(attempts, attemptLedger\?\.used \|\| 0\)/.test(srv));
  assert.ok(!/upstreamTries/.test(srv), "残留了不存在的标识（会抛 ReferenceError）");
});
check("5 插件链的派号原因必须被 forwarder 透传，否则修复只对标准链生效", () => {
  const fwd = fs.readFileSync(require.resolve("../electron/backend/localgw/forwarder.cjs"), "utf8");
  assert.ok(/\.\.\.\(error\.noAccountCode \? \{ noAccountCode: String\(error\.noAccountCode\) \} : \{\}\)/.test(fwd));
  const ext = fs.readFileSync(require.resolve("../electron/backend/localgw/extension-executor.cjs"), "utf8");
  assert.ok(/noAccountCode: blockedCode/.test(ext));
  const std = fs.readFileSync(require.resolve("../electron/backend/localgw/standard/executor.cjs"), "utf8");
  assert.ok(/noAccountCode: blockedCode/.test(std));
});

// ── 6. 判据不再依赖中文字面量（散点清扫）──────────────────────
check("6 派号与强制重派路径里没有遗留的中文相等判据", () => {
  const src = fs.readFileSync(require.resolve("../electron/backend/proxy/pool.cjs"), "utf8");
  const leftovers = [...src.matchAll(/(?:r|row)\.reason === "[^"]+"/g)].map(m => m[0]);
  assert.deepStrictEqual(leftovers, [], `仍以文案作判据: ${leftovers.join(", ")}`);
});
check("6 唯一还允许出现文案比较的地方是反查兜底", () => {
  const src = fs.readFileSync(require.resolve("../electron/backend/proxy/pool.cjs"), "utf8");
  assert.ok(/codes\[row\.reason\]/.test(src), "旧行形态的兜底反查被删掉了");
});

console.log(`  ✓ 选号阻塞原因判据：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
