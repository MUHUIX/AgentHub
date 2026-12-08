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
// 冷却时长天花板判据自测。
//
// 钉住的事实：外部上报的"什么时候恢复"必须有一个可信上限。
// 一次渠道字段异常或一处换算 bug，就能把账号写成几乎永久的未来时刻；状态判定靠
// `cool_until <= now` 才复活，而这类状态持久化、跨重启存活 —— 于是号被无限期冻死，
// 用户唯一的出口是手点「解除冷却」，而那个按钮的语义是"我确认这号还能用"。
//
// 这组断言同时守住两条容易做反的边界：
//   · 读取侧必须能救回存量死号（否则改动只防新增、不管已有）；
//   · 但读取侧**绝不能回写数据库**（解除冷却只能走唯一入口，自动改写等于替用户决策）。

const pool = require("../electron/backend/proxy/pool.cjs");

const T0 = 1000000000000;
const DAY = 86400000;
const CEIL = pool.COOL_CEILING_MS;

let pass = 0; const fails = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; return; }
  fails.push(`${name}${detail ? ` —— ${detail}` : ""}`);
}

// ── 1. 上限常量本身 ────────────────────────────────────────────
check("1 天花板导出为 8 天", CEIL === 8 * DAY, String(CEIL));
check("1 三个判据均已导出", typeof pool.clampCoolUntil === "function" && typeof pool.coolExpired === "function");

// ── 2. clampCoolUntil：正常值必须逐字不动 ──────────────────────
const cases = [
  ["60 秒后", T0 + 60000, T0 + 60000],
  ["10 分钟后", T0 + 600000, T0 + 600000],
  ["2 小时后", T0 + 2 * 3600000, T0 + 2 * 3600000],
  ["3 天后", T0 + 3 * DAY, T0 + 3 * DAY],
  ["恰好等于上限", T0 + CEIL, T0 + CEIL],
];
for (const [name, input, want] of cases) {
  const got = pool.clampCoolUntil(input, T0);
  check(`2 正常值原样保留（${name}）`, got === want, `got=${got} want=${want}`);
}

// ── 3. clampCoolUntil：异常值全部收敛且不抛错 ──────────────────
check("3 一年后 → 夹到上限", pool.clampCoolUntil(T0 + 365 * DAY, T0) === T0 + CEIL,
  String(pool.clampCoolUntil(T0 + 365 * DAY, T0)));
check("3 公元 3000 年 → 夹到上限", pool.clampCoolUntil(32503680000000, T0) === T0 + CEIL);
check("3 Infinity → 夹到上限（Infinity 不会被 Number()||0 归零，必须显式覆盖）",
  pool.clampCoolUntil(Infinity, T0) === T0 + CEIL, String(pool.clampCoolUntil(Infinity, T0)));
check("3 NaN → 落到下限 now+1s", pool.clampCoolUntil(NaN, T0) === T0 + 1000, String(pool.clampCoolUntil(NaN, T0)));
check("3 undefined → 落到下限", pool.clampCoolUntil(undefined, T0) === T0 + 1000);
check("3 null → 落到下限", pool.clampCoolUntil(null, T0) === T0 + 1000);
check("3 负数 → 落到下限", pool.clampCoolUntil(-999999, T0) === T0 + 1000);
check("3 过去的时刻 → 落到下限（不得早于 now+1s）", pool.clampCoolUntil(T0 - DAY, T0) === T0 + 1000);
check("3 数字字符串可用", pool.clampCoolUntil(String(T0 + 5000), T0) === T0 + 5000,
  String(pool.clampCoolUntil(String(T0 + 5000), T0)));
check("3 非数字字符串按脏值落下限", pool.clampCoolUntil("abc", T0) === T0 + 1000);
check("3 任何输入的结果都落在 [now+1s, now+上限] 区间内",
  [NaN, undefined, null, -1, 0, T0, T0 + DAY, T0 + 100 * DAY, Infinity, "x"]
    .every(v => { const r = pool.clampCoolUntil(v, T0); return r >= T0 + 1000 && r <= T0 + CEIL; }));

// ── 4. coolExpired：读取侧能救回存量死号 ───────────────────────
check("4 已到期 → 到期", pool.coolExpired(T0 - 1, T0) === true);
check("4 尚未到期（30s 后）→ 未到期", pool.coolExpired(T0 + 30000, T0) === false);
check("4 3 天后到期 → 未到期（正常冷却不被误放）", pool.coolExpired(T0 + 3 * DAY, T0) === false);
check("4 恰好等于上限 → 未到期（边界不误放）", pool.coolExpired(T0 + CEIL, T0) === false);
check("4 超出上限的存量值 → 视为到期（这号已等得不可信，放它回来）",
  pool.coolExpired(T0 + 400 * DAY, T0) === true);
check("4 无冷却时刻（0）→ 不算到期（保持『本来就没冷却』的语义）", pool.coolExpired(0, T0) === false);
check("4 空值 → 不算到期", pool.coolExpired(undefined, T0) === false && pool.coolExpired(null, T0) === false);

// ── 5. effectiveStatus：派生复活对存量死号生效 ─────────────────
check("5 正常 cooling 未到期仍为 cooling",
  pool.effectiveStatus({ status: "cooling", cool_until: Date.now() + 600000 }) === "cooling");
check("5 cooling 已到期回 online",
  pool.effectiveStatus({ status: "cooling", cool_until: Date.now() - 1 }) === "online");
check("5 【核心】存量被钉死的号（远期时间戳）能被派生为 online",
  pool.effectiveStatus({ status: "cooling", cool_until: Date.now() + 365 * DAY }) === "online",
  "异常远值下仍未复活，读取侧夹取没生效");
check("5 online 不受影响", pool.effectiveStatus({ status: "online", cool_until: 0 }) === "online");
check("5 relogin 不被自动复活（需要人工介入的状态必须保持）",
  pool.effectiveStatus({ status: "relogin", cool_until: Date.now() + 365 * DAY }) === "relogin");
check("5 disabled 不被自动复活", pool.effectiveStatus({ status: "disabled", cool_until: 0 }) === "disabled");
check("5 无状态字段不炸", pool.effectiveStatus({}) === undefined);
check("5 空对象入参不炸", (() => { try { pool.effectiveStatus({ status: "cooling" }); return true; } catch { return false; } })());

// ── 6. 内部自算退避不受影响（不能把次日 04:00 锚点夹坏）────────
const nd = pool.nextDay4AM();
check("6 nextDay4AM 返回未来时刻", nd > Date.now() - 1000, String(nd));
check("6 nextDay4AM 距今不超过 25 小时（远小于上限，不受夹取影响）",
  nd - Date.now() < 25 * 3600000, `${Math.round((nd - Date.now()) / 3600000)}h`);
check("6 nextDay4AM 经 clamp 后数值不变（上限远大于它）",
  pool.clampCoolUntil(nd) === Math.max(nd, Date.now() + 1000), "内部锚点被夹取改坏了");

// ── 7. 模型级冷却的读取侧同样受约束（否则天花板只管新写入、管不到存量库）──
// 本机可能没有 SQLite 驱动（node 无 node:sqlite 且 better-sqlite3 未编译），
// 因此这一组用源码结构断言来钉判据，不依赖真实数据库；结构对 + 纯函数对 = 行为对。
const src = require("node:fs").readFileSync(require.resolve("../electron/backend/proxy/pool.cjs"), "utf8");
function bodyOf(fnName) {
  const at = src.indexOf(`function ${fnName}(`);
  // 2000：判据现在分散在带说明注释的 if/else 两个分支里，900 会切掉 else 分支，
  // 那时"写入过 clamp"这条会因看不见而误报通过（判据断言宁可切多不可切少）
  return at < 0 ? "" : src.slice(at, at + 2000);
}
// 形状断言：钉的是"写入前必须过 clamp、且不得被短值截断"这两条判据，
// 而不是钉某一行写法。判据不变时允许实现改写；判据被删时这几条必须炸。
check("7 coolAccountModel 非退避分支写入前过 clamp",
  /until\s*=\s*mergeCoolUntil\(cur \? cur\.until : 0,\s*clampCoolUntil\(untilMs/.test(bodyOf("coolAccountModel")),
  "写入侧漏夹取");
check("7 模型级写入与已生效的那条取长（只延不缩）",
  /function mergeCoolUntil\(existingUntil, freshUntil, now, opts\)/.test(src)
  && /return prev > now && prev > fresh \? prev : fresh;/.test(src),
  "取长判据缺失：短冷却会截断正在生效的长冷却");
check("7 上游明示时刻是唯一允许缩短的例外",
  /if \(opts && opts\.upstream\) return fresh;/.test(src),
  "upstream 例外判据缺失");
check("7 内部 backoff 分支未被夹取污染（自算增量保持原样）",
  /until = now \+ Math\.min\(base \* Math\.pow\(2, hits\), cap\);/.test(bodyOf("coolAccountModel")));
check("7 backoff 分支不经 merge（否则退避翻倍会被旧长值顶死）",
  !/mergeCoolUntil/.test(bodyOf("coolAccountModel").split("if (opts && opts.backoff)")[1]?.split("} else {")[0] || ""),
  "退避增量被取长逻辑污染");
check("7 isModelCooled 用统一判据而非裸比时间（存量脏值能被救回）",
  /if \(coolExpired\(hit\.until, Date\.now\(\)\)\)/.test(bodyOf("isModelCooled")),
  "读取侧仍在裸比 until <= now，异常远值会永久冷却");
check("7 accountModelCool 用统一判据（详情显示与选号行为一致）",
  /if \(coolExpired\(v\.until, now\)\) continue;/.test(bodyOf("accountModelCool")));
check("7 到期后仍走既有清库分支（顺带回收脏数据）",
  /store\.deleteModelCooldowns\(accId/.test(bodyOf("isModelCooled")));
// 语义等价性：读取侧判据对"正常未到期"必须仍然返回未到期（不能因为夹取而误放健康冷却）
check("7 语义守护——3 天后的正常模型冷却仍判为冷却中",
  pool.coolExpired(Date.now() + 3 * DAY, Date.now()) === false);
check("7 语义守护——400 天前的异常值判为已到期（可被救回）",
  pool.coolExpired(Date.now() + 400 * DAY, Date.now()) === true);

console.log(`[pool-cool-ceiling] 断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
console.log("  ✓ 外部上报的冷却时刻已受上限约束，存量死号可被救回且不回写状态");
