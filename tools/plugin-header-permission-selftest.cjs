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
// 申报请求头 → 授予对应权限的对应关系自测。
//
// 此前存在的断裂：插件在签名清单里逐条写明了要读哪些请求头（`requestHeaders: [...]`），
// 但投递侧要求一个粗粒度权限开关，而该开关只走人工授权、授权面板又拿不到可选权限清单，
// 于是这条链路在结构上无法闭合——实际表现为清单里申报的头**一个都投不到**，
// 且缺权限时静默返回空头，与"上游本来不要求这些头"完全无法区分。
//
// 这里守三件事：① 精确申报能推出隐含权限（不多不少）；② 补发放只碰自动授权，
// 用户手选子集代表显式意愿，系统不得代为扩权；③ 真缺权限时必留可查记录。
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const host = require("../electron/backend/plugin-host.cjs");
const { impliedPermissions, mergeImpliedPermissions } = host;

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

const HEADERS = "request.headers.read";
const mk = (providers, optional = [HEADERS, "storage.private"]) => ({
  publisher: "agenthub",
  permissions: { required: ["pool.forward-scoped", "network.outbound"], optional },
  contributes: { providers },
});

// ── 1. 精确申报推出隐含权限 ───────────────────────────────────
check("1 申报了具体头名 → 推出读取权限", () => {
  const m = mk([{ id: "catpaw", channels: ["catpaw"], requestHeaders: ["x-session-id"] }]);
  assert.deepStrictEqual(impliedPermissions(m), [HEADERS]);
});
check("1 多家申报同一开关只推一次（不重复）", () => {
  const m = mk([
    { id: "catpaw", requestHeaders: ["x-session-id"] },
    { id: "autoclaw", requestHeaders: ["x-autoclaw-session-id", "x-autoclaw-agent-id"] },
  ]);
  assert.deepStrictEqual(impliedPermissions(m), [HEADERS]);
});
check("1 未申报任何头 → 不推出权限", () => {
  assert.deepStrictEqual(impliedPermissions(mk([{ id: "trae", channels: ["trae"] }])).length, 0);
});
check("1 申报为空数组 → 不算申报", () => {
  assert.deepStrictEqual(impliedPermissions(mk([{ id: "trae", requestHeaders: [] }])).length, 0);
});
check("1 清单 optional 里没有该权限时绝不越清单授予", () => {
  const m = mk([{ id: "catpaw", requestHeaders: ["x-session-id"] }], ["storage.private"]);
  assert.deepStrictEqual(impliedPermissions(m), []);
});
check("1 不顺手扩其它 optional（storage.private 仍须人工勾选）", () => {
  const m = mk([{ id: "catpaw", requestHeaders: ["x-session-id"] }]);
  assert.ok(!impliedPermissions(m).includes("storage.private"));
});

// ── 2. 畸形清单不得抛错（清单来自外部包）─────────────────────
check("2 完全缺字段不炸", () => {
  assert.deepStrictEqual(impliedPermissions({}), []);
  assert.deepStrictEqual(impliedPermissions(null), []);
  assert.deepStrictEqual(impliedPermissions(undefined), []);
});
check("2 contributes/providers 形态异常不炸", () => {
  assert.deepStrictEqual(impliedPermissions({ permissions: { optional: [HEADERS] }, contributes: null }), []);
  assert.deepStrictEqual(impliedPermissions({ permissions: { optional: [HEADERS] }, contributes: { providers: [null, {}, { requestHeaders: "not-array" }] } }), []);
});
check("2 permissions.optional 缺省不炸", () => {
  assert.deepStrictEqual(impliedPermissions({ permissions: { required: [] }, contributes: { providers: [{ requestHeaders: ["x"] }] } }), []);
});

// ── 3. 补发放的边界：只碰自动授权 ─────────────────────────────
check("3 auto:true 且缺该权限 → 补齐并返回变更", () => {
  const st = { authorization: { publisherId: "agenthub", permissions: ["pool.forward-scoped"], channels: ["catpaw"], auto: true } };
  const m = mk([{ id: "catpaw", channels: ["catpaw"], requestHeaders: ["x-session-id"] }]);
  assert.strictEqual(mergeImpliedPermissions(m, st), true);
  assert.ok(st.authorization.permissions.includes(HEADERS), "未写入隐含权限");
});
check("3 已有该权限 → 幂等、不重复、不报变更", () => {
  const st = { authorization: { publisherId: "agenthub", permissions: ["pool.forward-scoped", HEADERS], channels: ["a"], auto: true } };
  const m = mk([{ id: "catpaw", requestHeaders: ["x"] }]);
  assert.strictEqual(mergeImpliedPermissions(m, st), false);
  assert.strictEqual(st.authorization.permissions.filter(p => p === HEADERS).length, 1);
});
check("3 auto:false（用户手选子集）→ 绝不代扩权", () => {
  const st = { authorization: { publisherId: "agenthub", permissions: ["pool.forward-scoped"], channels: ["a"], auto: false } };
  const m = mk([{ id: "catpaw", requestHeaders: ["x"] }]);
  assert.strictEqual(mergeImpliedPermissions(m, st), false);
  assert.ok(!st.authorization.permissions.includes(HEADERS), "把用户显式选择的子集擅自扩权了");
});
check("3 auto 字段缺失视为非自动（保守不扩权）", () => {
  const st = { authorization: { publisherId: "agenthub", permissions: [], channels: ["a"] } };
  assert.strictEqual(mergeImpliedPermissions(mk([{ id: "x", requestHeaders: ["y"] }]), st), false);
});
check("3 publisher 与清单不符 → 不动（防止张冠李戴）", () => {
  const st = { authorization: { publisherId: "someone-else", permissions: [], channels: ["a"], auto: true } };
  const m = mk([{ id: "catpaw", requestHeaders: ["x"] }]);
  assert.strictEqual(mergeImpliedPermissions(m, st), false);
});
check("3 无 authorization 对象时安全返回、不抛错", () => {
  const st = {};
  assert.strictEqual(mergeImpliedPermissions(mk([{ id: "x", requestHeaders: ["y"] }]), st), false);
});
check("3 permissions 非数组时按缺失处理并正常补入", () => {
  const st = { authorization: { publisherId: "agenthub", permissions: undefined, channels: ["a"], auto: true } };
  const m = mk([{ id: "catpaw", requestHeaders: ["x"] }]);
  assert.strictEqual(mergeImpliedPermissions(m, st), true);
  assert.ok(Array.isArray(st.authorization.permissions) && st.authorization.permissions.includes(HEADERS));
});

// ── 4. 用真实插件清单验证（不是构造出来的理想情况）────────────
check("4 真实清单里申报了 requestHeaders 的渠道，均能推出权限", () => {
  const file = path.join(__dirname, "..", "..", "AgentHub_skill", "manifest.json");
  if (!fs.existsSync(file)) return;                      // 单仓检出时跳过，不视为失败
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  const withHeaders = m.contributes.providers.filter(p => (p.requestHeaders || []).length > 0);
  assert.ok(withHeaders.length >= 4, `预期至少 4 家申报了请求头，实际 ${withHeaders.length}`);
  assert.deepStrictEqual(impliedPermissions(m), ["request.headers.read"]);
  // 逐家确认申报的头名非空（防止"申报了字段名但值为空"这类空壳声明）
  for (const p of withHeaders) assert.ok(p.requestHeaders.every(h => typeof h === "string" && h.length), p.id);
});

// ── 5. 接线结构断言（防"写了判据但没接上"，本仓反复出现的病）───
const hostSrc = fs.readFileSync(require.resolve("../electron/backend/plugin-host.cjs"), "utf8");
const svcSrc = fs.readFileSync(require.resolve("../electron/backend/extensions/pool-service.cjs"), "utf8");
const ipcSrc = fs.readFileSync(path.join(__dirname, "..", "src", "api", "ipc.ts"), "utf8");

check("5 自动授权已并入隐含权限", () => assert.ok(/m\.permissions\.required, \.\.\.impliedPermissions\(m\)/.test(hostSrc), "auto-grant 仍只给 required"));
check("5 启动路径会补存量插件（不必等重装）", () => assert.ok(/mergeImpliedPermissions\(m, st\)\) writeState\(\);/.test(hostSrc)));
check("5 安装/升级路径同样补", () => assert.ok((hostSrc.match(/mergeImpliedPermissions\(m, st\)/g) || []).length >= 2));
check("5 status 如实暴露三类权限清单", () => {
  assert.ok(/optionalPermissions: m\.schema === 2/.test(hostSrc));
  assert.ok(/impliedPermissions: m\.schema === 2/.test(hostSrc));
});
check("5 缺权限时留有可查记录（不再静默返回空头）", () => {
  assert.ok(/noteHeadersBlocked\(current\)/.test(svcSrc));
  assert.ok(/request\.headers\.read/.test(svcSrc));
});
check("5 诊断只报头名、不报头值", () => {
  assert.ok(!/rawHeaders\[[^\]]*\]/.test(svcSrc.slice(svcSrc.indexOf("function noteHeadersBlocked"), svcSrc.indexOf("function noteHeadersBlocked") + 1400)));
});
check("5 诊断按插件去重（不在每请求热路径刷屏）", () => {
  assert.ok(/headersBlockedNoted/.test(svcSrc) && /if \(headersBlockedNoted\.has\(key\)\) return;/.test(svcSrc));
});
check("5 渲染层类型已同步（面板才能说明系统放了什么）", () => {
  assert.ok(ipcSrc.includes("optionalPermissions") && ipcSrc.includes("impliedPermissions"));
});

console.log(`  ✓ 请求头申报与授予：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
