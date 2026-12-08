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
// 非对话端点准入自测。
//
// 核心要守的是**顺序**：必须先过闸、再读请求体。
// 顺序反了的话，带宽与内存已经为这个请求付出，攻击成本仍落在网关身上——
// 那就只剩下"拒绝得更晚一点"，限流的意义被削掉一半。而顺序这种东西，
// 重构时最容易在不经意间调反，所以除了行为断言，还补了源码顺序断言。

const assert = require("node:assert");
const fs = require("node:fs");
const srv = require("../electron/backend/localgw/server.cjs");
const { admitLightEndpoint, noteLightReject, checkRateLimit, acquireKeySlot, lightRejects } = srv;

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

/** 造一个最小可观测的 res：记录状态码与已注册的生命周期回调 */
function mockRes() {
  const h = {};
  return {
    status: null, body: "", ended: false, handlers: h,
    writeHead(code) { this.status = code; return this; },
    setHeader() { return this; },
    end(text) { this.ended = true; this.body = String(text || ""); },
    once(ev, cb) { (h[ev] = h[ev] || []).push(cb); },
    on() {}, removeListener() {},
    fire(ev) { (h[ev] || []).forEach(cb => cb()); },
  };
}
const key = (id, ratePerMin, concurrency) => ({ id, secret: "sk-test", name: id, ratePerMin, concurrency });

// ── 1. 无密钥（admin / readonly 令牌）不参与每密钥限额，照常放行 ──
check("1 无 key 直接放行", () => {
  const res = mockRes();
  assert.strictEqual(admitLightEndpoint(res, { key: null, apiKeyPrefix: "[admin]" }, { needSlot: true }), true);
  assert.strictEqual(res.status, null);
});

// ── 2. 速率闸生效 ────────────────────────────────────────────
check("2 超速率 → 拒绝且带 429 语义", () => {
  const k = key("rate-test-key", 1, 0);
  // 先把桶打满
  checkRateLimit(k);
  const rl = checkRateLimit(k);
  assert.strictEqual(rl.ok, false, "第二次请求应被判超限");
  const res = mockRes();
  assert.strictEqual(admitLightEndpoint(res, { key: k, apiKeyPrefix: "p" }, { needSlot: false }), false);
  assert.strictEqual(res.status, 429, `拒绝码应为 429，实际 ${res.status}`);
});
check("2 拒绝码必须是 429 而不是 403", () => {
  // 403 在客户端语义里是"鉴权失败"，会触发去重连、换密钥；
  // 限流是"慢一点再来"，回错码会让客户端做完全错误的反应。
  const k = key("rate-code-key", 1, 0);
  checkRateLimit(k); checkRateLimit(k);
  const res = mockRes();
  admitLightEndpoint(res, { key: k, apiKeyPrefix: "p" }, { needSlot: false });
  assert.notStrictEqual(res.status, 403);
  assert.ok(/429|限流|rate/i.test(JSON.stringify(res.body)), "文案未体现限流语义");
});

// ── 3. 并发槽：POST 计算类占槽，GET 目录类不占 ────────────────
check("3 needSlot 且槽位耗尽 → 拒绝", () => {
  const k = key("slot-test-key", 0, 1);
  const first = mockRes();
  assert.strictEqual(admitLightEndpoint(first, { key: k, apiKeyPrefix: "p" }, { needSlot: true }), true, "第一次应放行");
  const second = mockRes();
  assert.strictEqual(admitLightEndpoint(second, { key: k, apiKeyPrefix: "p" }, { needSlot: true }), false, "槽未释放时第二次应被拒");
  assert.strictEqual(second.status, 429);
});
check("3 GET 目录类不占并发槽（槽已被占满也能过）", () => {
  const k = key("slot-get-key", 0, 1);
  const held = mockRes();
  assert.strictEqual(admitLightEndpoint(held, { key: k, apiKeyPrefix: "p" }, { needSlot: true }), true);
  const get = mockRes();
  assert.strictEqual(admitLightEndpoint(get, { key: k, apiKeyPrefix: "p" }, { needSlot: false }), true,
    "GET 不应因并发槽被占而被拒");
});
check("3 响应结束必须归还槽位（finish 与 close 都覆盖，且幂等）", () => {
  const k = key("slot-release-key", 0, 1);
  const res = mockRes();
  assert.strictEqual(admitLightEndpoint(res, { key: k, apiKeyPrefix: "p" }, { needSlot: true }), true);
  // 归还前拿不到
  assert.strictEqual(acquireKeySlot(k).ok, false);
  res.fire("finish");
  res.fire("close");           // 两个事件都触发，release 必须幂等
  const got = acquireKeySlot(k);
  assert.strictEqual(got.ok, true, "finish/close 后槽位应可再次申请");
  got.release();
});

// ── 4. 拒绝计数与限次告警 ────────────────────────────────────
check("4 同一密钥重复拒绝只累计不刷屏", () => {
  lightRejects.clear();
  const k = key("warn-test-key", 1, 0);
  checkRateLimit(k);
  const res = mockRes();
  const realWarn = console.warn; let warns = 0;
  console.warn = () => { warns += 1; };
  try {
    for (let i = 0; i < 10; i += 1) { res.status = null; admitLightEndpoint(res, { key: k, apiKeyPrefix: "p" }, { needSlot: false }); }
  } finally { console.warn = realWarn; }
  assert.strictEqual(warns, 1, `10 次拒绝只应告警 1 次，实际 ${warns} 次`);
  const rec = lightRejects.get(`${k.id}|rate`);
  assert.ok(rec && rec.n >= 10, "拒绝次数未被统计（滥用将不可见）");
});
check("4 noteLightReject 对匿名与畸形 ctx 不抛", () => {
  noteLightReject({}, "rate");
  noteLightReject({ key: { id: "x" } }, "concurrency");
});

// ── 5. 源码结构断言：顺序是这一项的真正判据 ──────────────────
const src = fs.readFileSync(require.resolve("../electron/backend/localgw/server.cjs"), "utf8");
check("5 count_tokens 的闸在读体之前（顺序反了限流即失去一半意义）", () => {
  const at = src.indexOf('"/v1/messages/count_tokens"');
  const seg = src.slice(at, at + 700);
  const admit = seg.indexOf("admitLightEndpoint(");
  const readBody = seg.indexOf("readBody(");
  assert.ok(admit >= 0, "该端点未接入统一准入");
  assert.ok(readBody >= 0, "未找到读体调用（判据需更新）");
  assert.ok(admit < readBody, "准入被排在读体之后，先付出带宽内存再拒绝");
});
check("5 两个目录端点也已接入速率闸", () => {
  const m = src.indexOf('"/v1/models" && method === "GET"');
  const a = src.indexOf('"/v1/anthropic/models"');
  assert.ok(src.slice(m, m + 200).includes("admitLightEndpoint("), "models 未过闸");
  assert.ok(src.slice(a, a + 220).includes("admitLightEndpoint("), "anthropic/models 未过闸");
});
check("5 拒绝语义用 429（源码层再守一次，防文案与状态码一起被改错）", () => {
  const at = src.indexOf("function admitLightEndpoint");
  const seg = src.slice(at, at + 1200);
  assert.ok(seg.includes("429"), "并发拒绝未用 429");
  assert.ok(!/sendJson\(res, 403/.test(seg), "准入拒绝里混入了 403");
});
check("5 目录 GET 不占并发槽（避免目录查询挤掉对话请求的槽位）", () => {
  const m = src.indexOf('"/v1/models" && method === "GET"');
  assert.ok(!/admitLightEndpoint\(res, ctx, \{ needSlot: true \}\)/.test(src.slice(m, m + 200)));
});

console.log(`  ✓ 非对话端点准入：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
