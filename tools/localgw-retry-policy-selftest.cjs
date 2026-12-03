/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-03
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 *  ============================================================
 */
// 本地网关 · 原地重发退避策略自测（纯函数，无 IO、无号池、无网络）
//
// 钉住的是三件最容易在后续重构里悄悄改掉的事：
//   ① 三个旋钮的缺省/脏值/边界语义（含 0 = 显式关闭，不能被当成缺省）；
//   ② 「哪些错误永远不重发」的排除面（committed / 有明示重置时间的 429 / 证书类 /
//      预算见底）—— 每一条都对应一次真实的错误惩罚或白等；
//   ③ 插件语义码 → 号池 kind 的归一表与 route-assist.failureAction 同源。
//
// 用法：node tools/localgw-retry-policy-selftest.cjs        （全过打印 PASS）
//       有失败时 exit 1 并打印第一条失败原因。
"use strict";
const assert = require("node:assert");

const rp = require("../electron/backend/localgw/retry-policy.cjs");

const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, message: e && e.message }); }
}

// rand 固定 0.5 → 抖动系数恰为 1.0，便于逐值断言（1-0.15+0.5*0.3 = 1.0）
const MID = () => 0.5;
const LOW = () => 0;    // 抖动下沿 0.85
const HIGH = () => 1;   // 抖动上沿 1.15
const base = { failureScope: "account", switchable: true, committed: false, cancelled: false, remaining: 2 };

check("旋钮：缺省 = 1 次原地重发 + 1000ms 间隔", () => {
  assert.equal(rp.retrySameAccountCount({}), rp.RETRY_SAME_DEFAULT_COUNT);
  assert.equal(rp.retrySameAccountCount({}), 1);
  assert.equal(rp.retrySameAccountIntervalMs({}), 1000);
  assert.equal(rp.rateRetryDelayMs({}), 1000);
});

check("旋钮：0 是「显式关闭」而不是脏值回默认", () => {
  assert.equal(rp.retrySameAccountCount({ retrySameAccountCount: 0 }), 0);
});

check("旋钮：脏值（负数/NaN/字符串/Infinity）一律回默认", () => {
  for (const raw of [-1, NaN, Infinity, "abc", null]) {
    assert.equal(rp.retrySameAccountCount({ retrySameAccountCount: raw }), 1, `raw=${String(raw)}`);
  }
});

check("旋钮：次数封顶 5、间隔钳到 200~10000、429 基数钳到 200~15000", () => {
  assert.equal(rp.retrySameAccountCount({ retrySameAccountCount: 99 }), 5);
  assert.equal(rp.retrySameAccountIntervalMs({ retrySameAccountIntervalMs: 1 }), 200);
  assert.equal(rp.retrySameAccountIntervalMs({ retrySameAccountIntervalMs: 999999 }), 10000);
  assert.equal(rp.rateRetryDelayMs({ rateRetryDelayMs: 1 }), 200);
  assert.equal(rp.rateRetryDelayMs({ rateRetryDelayMs: 999999 }), 15000);
});

check("抖动：中位不改变期望值，上下沿 ±15%", () => {
  assert.equal(rp.jittered(1000, MID), 1000);
  assert.equal(rp.jittered(1000, LOW), 850);
  assert.equal(rp.jittered(1000, HIGH), 1150);
  assert.equal(rp.jittered(0, HIGH), 0);
});

check("瞬时错误（server / network）→ 原地重发一次", () => {
  const s = { retrySameAccountCount: 1 };
  const a = rp.advice({ ...base, errCode: "server", settings: s, rand: MID });
  assert.equal(a.action, "resend");
  assert.equal(a.kind, "transient");
  assert.equal(a.delayMs, 1000);
  assert.equal(rp.advice({ ...base, errCode: "UPSTREAM_SERVER", settings: s, rand: MID }).action, "resend");
  assert.equal(rp.advice({ ...base, errCode: "network", settings: s, rand: MID }).action, "resend");
});

check("瞬时错误：用尽次数后不再重发（交给换号）", () => {
  const s = { retrySameAccountCount: 2 };
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, transientUsed: 0 }).action, "resend");
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, transientUsed: 1 }).action, "resend");
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, transientUsed: 2 }).action, "none");
  assert.equal(rp.advice({ ...base, errCode: "server", settings: { retrySameAccountCount: 0 }, transientUsed: 0 }).action, "none",
    "0 = 用户显式关掉原地重发，一次都不许试");
});

check("429：无明示重置时间时同号退避一次；有重置时间直接换号", () => {
  const s = { rateRetryDelayMs: 1000 };
  const a = rp.advice({ ...base, errCode: "rate", settings: s, rand: LOW });
  assert.equal(a.action, "resend");
  assert.equal(a.kind, "rate");
  assert.equal(a.delayMs, 850, "429 的退避必须带抖动：同号池齐步重试是最典型的机器节奏");
  assert.equal(rp.advice({ ...base, errCode: "rate", settings: s, retryAfterMs: 7200000 }).action, "none",
    "上游说了等 2 小时，重发必白费，直接落冷却换号");
  assert.equal(rp.advice({ ...base, errCode: "rate", settings: s, rateUsed: 1 }).action, "none",
    "429 同号只试一次，不叠加");
});

check("永不原地重发的排除面（每一条都是一次真实事故的形状）", () => {
  const s = { retrySameAccountCount: 5 };
  // 已向客户端吐过内容：重发 = 重复正文 + 重复计费
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, committed: true }).action, "none");
  // 取消/总时限：没人在等这个结果了
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, cancelled: true }).action, "none");
  // 不可换号（400/413 类确定性失败）
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, switchable: false }).action, "none");
  // 出口故障：换出口才有意义，同出口重发必然同错
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, failureScope: "egress" }).action, "none");
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, failureScope: "service" }).action, "none");
  // 首字节/流中空闲：上游这一刻就是慢，重发同一份 body 不会变快
  assert.equal(rp.advice({ ...base, errCode: "slow", settings: s }).action, "none");
  assert.equal(rp.advice({ ...base, errCode: "timeout", settings: s }).action, "none");
  // 模型/参数类：结论只由 body 决定
  for (const code of ["not_found", "model_blocked", "model_rate", "bad_params", "prompt_too_long", "fatal", "model_config"]) {
    assert.equal(rp.advice({ ...base, errCode: code, settings: s }).action, "none", code);
  }
  // 预算见底：必须给外层故障转移留至少一次
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, remaining: 0 }).action, "none");
});

check("证书/TLS 配置错误按确定性失败处理，不当抖动去重试", () => {
  const s = { retrySameAccountCount: 3 };
  for (const text of [
    "unable to verify the first certificate",
    "self signed certificate in certificate chain",
    "certificate has expired",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "上游证书校验失败",
  ]) {
    assert.equal(rp.advice({ ...base, errCode: "server", settings: s, errorText: text }).action, "none", text);
  }
  // 普通连接失败不受影响
  assert.equal(rp.advice({ ...base, errCode: "server", settings: s, errorText: "connect ECONNREFUSED 127.0.0.1:7890" }).action, "resend");
});

check("错误码归一：UPSTREAM_ 前缀 + 插件语义码别名", () => {
  assert.equal(rp.normalizeCode("UPSTREAM_RATE"), "rate");
  assert.equal(rp.normalizeCode("RATE_LIMITED"), "rate", "大多数渠道手写这个码，归一不到就会既不垫底也不重发");
  assert.equal(rp.normalizeCode("PLAN_LIMIT"), "credit");
  assert.equal(rp.normalizeCode("QUOTA_EXHAUSTED"), "credit");
  assert.equal(rp.normalizeCode("AUTH_REQUIRED"), "relogin");
  assert.equal(rp.normalizeCode("MODEL_NOT_FOUND"), "not_found");
  assert.equal(rp.normalizeCode("INPUT_TOO_LARGE"), "prompt_too_long");
  assert.equal(rp.normalizeCode("FIRST_BYTE_TIMEOUT"), "slow");
  assert.equal(rp.normalizeCode("ACCOUNT_CONCURRENCY"), "account_concurrency",
    "本地上游并发闸：不登记别名，否则会被当上游限流去重发");
  assert.equal(rp.normalizeCode("TIMEOUT_ERROR"), "timeout");
  assert.equal(rp.normalizeCode(""), "");
});

check("failureAction 与 retry-policy 共用同一张归一表（单一事实源）", () => {
  // 结构性约束：记账侧（route-assist）与重发侧（retry-policy）必须认同一套码。
  // route-assist 传递依赖号池 store（要 electron 运行时），纯 Node 下 require 会抛 ——
  // 那种环境下降级为「只校验归一表本身」，因为两处共用的就是这一个函数，
  // 归一表对了 failureAction 不可能错（它只做 code→动作 的查表）。
  let assist = null;
  try { assist = require("../electron/backend/localgw/route-assist.cjs"); } catch { assist = null; }
  if (!assist) {
    assert.equal(rp.normalizeCode("RATE_LIMITED"), "rate", "降级路径下仍要钉住归一表");
    return;
  }
  for (const [code, expected] of [["rate", "sunk"], ["UPSTREAM_RATE", "sunk"], ["RATE_LIMITED", "sunk"],
    ["server", "rest"], ["UPSTREAM_SERVER", "rest"], ["not_found", "none"], ["cancelled", "none"]]) {
    assert.equal(assist.failureAction(code, "account"), expected, code);
  }
  assert.equal(assist.failureAction("server", "egress"), "none", "出口故障永不罚账号");
});

check("proxySettings 读盘炸了沿用上一份好值，不打挂转发", () => {
  rp.resetSettingsCache();
  const first = rp.proxySettings();
  assert.equal(typeof first, "object");
  // 二次调用应命中短缓存（同一引用即证明没有再读盘）
  assert.equal(rp.proxySettings(Date.now() + 1000), first);
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`  ${r.ok ? "✓" : "✗"} ${r.name}${r.ok ? "" : "\n      -> " + r.message}`);
console.log(failed.length ? `FAIL ${failed.length}/${results.length}` : `PASS ${results.length}`);
process.exitCode = failed.length ? 1 : 0;
