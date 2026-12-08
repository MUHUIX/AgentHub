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
// 密钥并发上限「0 = 不限制」的三处同源判据自测。
//
// 这一项的原始缺陷链条值得记下来，因为它是"后端改了但前端拦住、等于没改"的典型：
//   · 需求是允许填 0 表示不限制某密钥的并发。
//   · server.acquireKeySlot 若用 `raw > 0` 判合法，0 会掉进回落分支拿到默认 8
//     ——用户想"解除限流"反而得到一个更低的隐性上限，且界面看不出来。
//   · keys-store 的 clampInt 下界若是 1，0 根本无法落库（被夹成 1）。
//   · 前端若校验 `< 1` 就报错、input min="1"，用户在界面上压根填不进 0。
// 四处任一处没放开，功能都不成立。所以这里专门断言"三处口径一致"。

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { acquireKeySlot } = require("../electron/backend/localgw/server.cjs");

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}
const key = (id, concurrency) => ({ id, concurrency });

// ── 1. 0 = 不限制：反复申请都放行，且不占用在途计数 ────────────
check("1 concurrency=0 视为不限制（不再回落默认 8）", () => {
  const a = acquireKeySlot(key("k-zero", 0));
  assert.strictEqual(a.ok, true);
  assert.strictEqual(a.limit, 0, "limit 应为 0 表示无上限");
  const b = acquireKeySlot(key("k-zero", 0));
  assert.strictEqual(b.ok, true, "不限制时第二次不应被拒");
});
check("1 不限制的槽位 release 是安全的空操作", () => {
  const s = acquireKeySlot(key("k-zero2", 0));
  s.release(); s.release();   // 不应把别的 key 的计数减穿，也不应抛
});
check("1 字符串 0 同样识别为不限制（表单可能回传字符串）", () => {
  assert.strictEqual(acquireKeySlot(key("k-zero3", "0")).ok, true);
});

// ── 2. 脏值仍安全回落，不当作「不限制」───────────────────────
check("2 负数回落默认上限而非不限制", () => {
  const a = acquireKeySlot(key("k-neg", -1));
  // 负数是没设对，绝不能被当成「不限」放行
  assert.ok(a.limit >= 1, `负数不应得到无上限语义，实际 limit=${a.limit}`);
  for (let i = 1; i < a.limit; i += 1) assert.strictEqual(acquireKeySlot(key("k-neg", -1)).ok, true);
  assert.strictEqual(acquireKeySlot(key("k-neg", -1)).ok, false, "负数应回落到一个有限默认上限");
});
check("2 NaN / undefined 回落默认 8", () => {
  assert.strictEqual(acquireKeySlot(key("k-nan", NaN)).limit, 8);
  assert.strictEqual(acquireKeySlot(key("k-undef", undefined)).limit, 8);
});

// ── 3. 正常值上限生效、release 幂等 ──────────────────────────
check("3 正常上限：满则拒、释放一后再放行", () => {
  const id = "k-lim-" + Math.random();
  const s1 = acquireKeySlot(key(id, 1));
  assert.strictEqual(s1.ok, true);
  assert.strictEqual(acquireKeySlot(key(id, 1)).ok, false, "上限 1 时第二个应被拒");
  s1.release();
  const s2 = acquireKeySlot(key(id, 1));
  assert.strictEqual(s2.ok, true, "释放后应可再次申请");
  s2.release(); s2.release();   // 双 release 不得把计数减成负
  const s3 = acquireKeySlot(key(id, 1));
  assert.strictEqual(s3.ok, true, "重复 release 后仍应只有一个槽");
  s3.release();
});

// ── 4. 落库层：keys-store 下界必须放开到 0，否则 0 存不进去 ───
check("4 keys-store 两处 clampInt 下界已放到 0", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "localgw", "keys-store.cjs"), "utf8");
  const conc = [...src.matchAll(/clampInt\(concurrency,[^,]+,\s*(\d+)\s*,/g)].map(m => Number(m[1]));
  const concUpdate = [...src.matchAll(/clampInt\(p\.concurrency,[^,]+,\s*(\d+)\s*,/g)].map(m => Number(m[1]));
  assert.ok(conc.length >= 1 && concUpdate.length >= 1, "未定位到并发归一处（判据需同步更新）");
  for (const [name, arr] of [["create", conc], ["update", concUpdate]]) {
    assert.ok(arr.every(v => v === 0), `${name} 的并发下界应为 0（否则 0 无法落库），实际 ${arr}`);
  }
});

// ── 5. 界面层：填不进 0 等于功能不存在 ───────────────────────
check("5 前端两处并发校验都允许 0（用 < 0 而非 < 1）", () => {
  const vue = fs.readFileSync(path.join(__dirname, "..", "src", "views", "localgw", "LocalgwKeysView.vue"), "utf8");
  const bad = /concurrency\s*<\s*1/.test(vue);
  assert.ok(!bad, "仍有把 0 判成非法的 < 1 校验");
  const good = [...vue.matchAll(/concurrency\s*<\s*0/g)];
  assert.ok(good.length >= 2, `应有创建与编辑两处 < 0 校验，实际 ${good.length}`);
});
check("5 两处 input 的 min 已放到 0", () => {
  const vue = fs.readFileSync(path.join(__dirname, "..", "src", "views", "localgw", "LocalgwKeysView.vue"), "utf8");
  const minOnes = [...vue.matchAll(/concurrency[\s\S]{0,220}?min="1"/g)].length;
  assert.strictEqual(minOnes, 0, "仍有限制 min=1 的并发输入框");
});
check("5 编辑回填不被 || 把 0 吞成 8", () => {
  const vue = fs.readFileSync(path.join(__dirname, "..", "src", "views", "localgw", "LocalgwKeysView.vue"), "utf8");
  assert.ok(!/concurrency:\s*Number\(k\.concurrency\)\s*\|\|/.test(vue),
    "回填用了 || ，合法的 0 会被显示成 8，保存即篡改用户设置");
  assert.ok(/Number\.isFinite\(Number\(k\.concurrency\)\)/.test(vue), "回填未走显式有限性判断");
});

// ── 6. 跨层一致性：三处对 0 的语义必须完全相同 ───────────────
check("6 后端、落库、界面对 0 的语义一致（不限 / 可存 / 可填）", () => {
  const srv = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "localgw", "server.cjs"), "utf8");
  assert.ok(/if \(raw === 0\) return noop;/.test(srv), "server 未把 0 当不限制");
  const store = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "localgw", "keys-store.cjs"), "utf8");
  assert.ok(/clampInt\(concurrency,\s*8,\s*0,\s*64\)/.test(store), "keys-store create 下界不对");
  const vue = fs.readFileSync(path.join(__dirname, "..", "src", "views", "localgw", "LocalgwKeysView.vue"), "utf8");
  assert.ok(/不限制本密钥并发|0 表示不限制/.test(vue), "界面未向用户说明 0 的含义");
});
check("6 文档默认值未被改动（脏值仍回 8，只有显式 0 才不限）", () => {
  const srv = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "localgw", "server.cjs"), "utf8");
  assert.ok(/KEY_CONCURRENCY_DEFAULT = 8/.test(srv));
  assert.ok(/raw > 0 \? Math\.max\(1, Math\.floor\(raw\)\) : KEY_CONCURRENCY_DEFAULT/.test(srv));
});

console.log(`  ✓ 密钥并发不限制判据：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
