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
// 按码点截断自测。
//
// 与前面几项不同，这里不需要"临时还原旧实现"来做反向验证：
// 缺陷的旧行为就是 `String.prototype.slice` 本身，可以直接在同一断言里对照——
// 同一切点下 slice 产出孤立代理项、truncateText 不产出。判别力由对照自证。

const assert = require("node:assert");
const fs = require("node:fs");
const { truncateText, hasLoneSurrogate } = require("../electron/backend/text-truncate.cjs");

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

// ── 1. 与旧行为对照：证明"确实存在问题"且"确实被修掉" ─────────────
const emoji = "a😀bcdef";                       // index 1..2 是一个代理对
check("1 对照：slice 在切点为 2 时劈开代理对（旧行为确有缺陷）", () => {
  const cut = emoji.slice(0, 2);
  assert.strictEqual(hasLoneSurrogate(cut), true, "slice 未产出孤立半字符，前提不成立");
  assert.strictEqual(cut, "a\ud83d");                    // 高代理落单：这就是会写进库的坏值
});
check("1 对照：同一切点下 truncateText 不劈开（缺陷已修）", () => {
  const cut = truncateText(emoji, 2);
  assert.strictEqual(hasLoneSurrogate(cut), false, `产出坏字符串: ${JSON.stringify(cut)}`);
  assert.strictEqual(cut, "a😀");                // 上限按码点计：a 与一个 emoji 共 2 个码点
});
check("1 对照：切点为 3 时 slice 恰好未劈开，但两者语义本就不同", () => {
  // 这里**不能**断言两者相等：slice 取 3 个码元、truncateText 取 3 个码点，
  // 对含代理对的串本来就会截到不同位置。各自该满足的性质是：
  assert.strictEqual(hasLoneSurrogate(emoji.slice(0, 3)), false, "slice 此切点下本就合法");
  assert.strictEqual(truncateText(emoji, 3), "a😀b");           // 3 个码点
  assert.strictEqual([...truncateText(emoji, 3)].length, 3);
});

// ── 2. 常规输入：未超长必须逐字不变 ───────────────────────────────
check("2 ASCII 未超长原样返回", () => assert.strictEqual(truncateText("hello", 10), "hello"));
check("2 ASCII 恰好等于上限原样返回", () => assert.strictEqual(truncateText("hello", 5), "hello"));
check("2 ASCII 超限按上限截", () => assert.strictEqual(truncateText("hello world", 5), "hello"));
check("2 纯中文（BMP 单码元）可精确按字截", () => assert.strictEqual(truncateText("账号已被停用", 3), "账号已"));
check("2 空串返回空串", () => assert.strictEqual(truncateText("", 10), ""));

// ── 3. 码点计数：多字节字符不占两个额度 ───────────────────────────
check("3 四个 emoji 上限 4 时全部保留（slice 会把长度算成 8）", () => {
  const s = "😀😁😂🤣";
  assert.strictEqual(truncateText(s, 4), s);
  assert.strictEqual(s.length, 8, "前提校验：JS 码元长度确为 8");
});
check("3 上限 2 时保留两个 emoji", () => assert.strictEqual(truncateText("😀😁😂🤣", 2), "😀😁"));
check("3 中英混排按码点计", () => assert.strictEqual(truncateText("a😀b😁c", 3), "a😀b"));
check("3 截断结果的码点数不超过上限", () => {
  for (const s of ["😀".repeat(20), "账号😀已😁停用🤣", "𝕏𝕊𝕊", "a😀"]) {
    for (const n of [0, 1, 2, 3, 5, 9, 100]) {
      const r = truncateText(s, n);
      assert.ok([...r].length <= n, `码点数越界: ${JSON.stringify(s)} n=${n} → ${JSON.stringify(r)}`);
    }
  }
});
check("3 任何输入截断后都不含孤立代理项（穷举切点）", () => {
  const samples = ["a😀bcdef", "😀😁😂🤣", "账号😀已😁停用🤣", "𝕏𝕊𝕊-abc", "x😀", "😀x", "普通中文无特殊字符"];
  for (const s of samples) {
    for (let n = 0; n <= s.length + 2; n += 1) {
      const r = truncateText(s, n);
      assert.strictEqual(hasLoneSurrogate(r), false, `n=${n} 对 ${JSON.stringify(s)} 产出坏串 ${JSON.stringify(r)}`);
    }
  }
});

// ── 4. 非法与边界上限：一律确定收敛，不抛错 ───────────────────────
check("4 上限 0 → 空串", () => assert.strictEqual(truncateText("abc😀", 0), ""));
check("4 上限负数 → 空串", () => assert.strictEqual(truncateText("abc", -5), ""));
check("4 上限非数字 → 空串", () => assert.strictEqual(truncateText("abc", "x"), ""));
check("4 上限 undefined → 空串", () => assert.strictEqual(truncateText("abc", undefined), ""));
check("4 上限 Infinity → 原串", () => assert.strictEqual(truncateText("abc😀", Infinity), "abc😀"));
check("4 小数上限按整码元位切后回退合法", () => {
  const r = truncateText("a😀b", 2.5);
  assert.strictEqual(hasLoneSurrogate(r), false);
});

// ── 5. 非字符串入参：与调用点原有的 String(x || "") 语义对齐 ───────
check("5 null → 空串", () => assert.strictEqual(truncateText(null, 10), ""));
check("5 undefined → 空串", () => assert.strictEqual(truncateText(undefined, 10), ""));
check("5 数字入参转字符串后处理", () => assert.strictEqual(truncateText(12345, 3), "123"));
check("5 对象入参不抛错（调用点常在拼串前截）", () => {
  const r = truncateText({ a: 1 }, 50);
  assert.strictEqual(typeof r, "string");
});

// ── 6. 三处消费点必须已切换到码点截断（防回退）────────────────────
const read = (p) => fs.readFileSync(require.resolve(p), "utf8");
check("6 请求流水不再用 slice 截出向字符串", () => {
  const src = read("../electron/backend/localgw/oplog.cjs");
  assert.ok(/truncateText\(row\.sensitiveHits, 500\)/.test(src), "sensitiveHits 未切换");
  assert.ok(/truncateText\(a\.channel, 100\)/.test(src) && /truncateText\(a\.model, 200\)/.test(src), "attempts 内层未切换");
  assert.ok(!/String\(row\.sensitiveHits \|\| ""\)\.slice\(0, 500\)/.test(src), "旧写法回潮");
});
check("6 请求流水的数组截断保持 slice（那是数组不是字符串）", () => {
  assert.ok(/\(row\.attempts \|\| \[\]\)\.slice\(0, 128\)/.test(read("../electron/backend/localgw/oplog.cjs")));
});
check("6 跨边界错误文案已切换", () => {
  const src = read("../electron/backend/extensions/rpc.cjs");
  assert.ok(/truncateText\(error\.message \|\| "RPC handler failed", 512\)/.test(src));
  assert.ok(!/\.slice\(0, 512\)/.test(src), "旧写法回潮");
});
check("6 冷却原因已切换", () => {
  const src = read("../electron/backend/proxy/pool.cjs");
  assert.ok(/coolReason: truncateText\(msg, 400\)/.test(src));
  assert.ok(!/msg\.slice\(0, 400\)/.test(src), "旧写法回潮");
});

// ── 7. 分页次级键：必须落在 rowid（id 是随机 UUID，不能用作顺序）──
check("7 列表查询带 rowid 次级排序键", () => {
  const src = read("../electron/backend/localgw/oplog.cjs");
  assert.ok(/ORDER BY ts DESC, rowid DESC LIMIT/.test(src), "次级键缺失或写错");
  assert.ok(!/ORDER BY ts DESC LIMIT/.test(src), "旧的无次级键写法回潮");
});
check("7 次级键不是 id（id 来自 randomUUID，排序无时间意义）", () => {
  const src = read("../electron/backend/localgw/oplog.cjs");
  assert.ok(/crypto\.randomUUID\(\)/.test(src), "前提：id 确为随机 UUID");
  assert.ok(!/ORDER BY ts DESC, id DESC/.test(src), "不应以随机 UUID 作顺序键");
});
check("7 attempts 已进 SCHEMA 且与迁移清单同源", () => {
  const src = read("../electron/backend/localgw/oplog.cjs");
  assert.ok(/attempts TEXT NOT NULL DEFAULT '\[\]'/.test(src), "SCHEMA 缺列");
  assert.ok(/ADD COLUMN attempts TEXT NOT NULL DEFAULT '\[\]'/.test(src), "老库补列迁移缺失");
  assert.ok(!/try \{ proxyStore\.open\(\)\.exec\("ALTER TABLE localgw_logs ADD COLUMN attempts/.test(src),
    "内联 ALTER 应并入统一迁移清单");
});

console.log(`  ✓ 码点截断与分页顺序：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
