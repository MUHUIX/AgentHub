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
// 签到到账核对自测。
//
// 要钉住的是"接口说成功"与"分真的到账"是两件事。改造前 checkin 只看响应体里的
// reward_points/success 字段，上游返回 200 + success:true 但实际未入账时，本仓直接记成签到成功，
// 用户与号池都不会再追这件事。
//
// 同时钉住另一头的风险：核对本身绝不能把一次真实成功的签到判成失败。
// 判反了会更糟——用户看到一个假失败、然后反复重签，消耗掉的是真实签到机会。

const assert = require("node:assert");
const { checkin } = require("../electron/backend/proxy/autoclaw/checkin.cjs");

let pass = 0; const fails = [];
async function check(name, fn) {
  try { await fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

const OK_SIGNIN = { ok: true, status: 200, data: { code: 0, data: { reward_points: 30, success: true, already_completed: false } } };
const ALREADY = { ok: true, status: 200, data: { code: 0, data: { reward_points: 0, success: false, already_completed: true } } };

function envWith(signinResp, balances) {
  let calls = 0;
  return {
    cfg: { userapiBase: "https://x.test", taskCompletePath: "/complete" },
    headers: {},
    httpJson: async () => (typeof signinResp === "function" ? signinResp() : signinResp),
    readBalance: async () => {
      const v = Array.isArray(balances) ? balances[calls++] : balances;
      if (v instanceof Error) throw v;
      return { credits: v };
    },
    get balanceCalls() { return calls; },
  };
}

(async () => {
  // ── 1. 到账被余额证实 ────────────────────────────────────────
  await check("1 余额确实增长 → observation=confirmed", async () => {
    const r = await checkin(envWith(OK_SIGNIN, [100, 130]));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.reward, 30);
    assert.strictEqual(r.observation, "confirmed");
  });
  await check("1 前后各读一次余额（共两次，不拿缓存当基线）", async () => {
    const env = envWith(OK_SIGNIN, [100, 130]);
    await checkin(env);
    assert.strictEqual(env.balanceCalls, 2, `应读两次余额，实际 ${env.balanceCalls}`);
  });
  await check("1 小额增长也算 confirmed（两次读取之间可能有别的收支）", async () => {
    const r = await checkin(envWith(OK_SIGNIN, [100, 101]));
    assert.strictEqual(r.observation, "confirmed");
  });

  // ── 2. 成功但没看到入账：不能判失败，但必须显式标记 ─────────
  await check("2 接口成功而余额未涨 → unconfirmed 且仍 ok", async () => {
    const r = await checkin(envWith(OK_SIGNIN, [100, 100]));
    assert.strictEqual(r.ok, true, "核对结果不能把真实成功判成失败");
    assert.strictEqual(r.observation, "unconfirmed");
    assert.ok(/未观察到余额增加|核对/.test(r.message), "文案要点明没看到入账", r.message);
  });
  await check("2 余额不增反降 → unconfirmed（不猜测原因）", async () => {
    const r = await checkin(envWith(OK_SIGNIN, [100, 60]));
    assert.strictEqual(r.observation, "unconfirmed");
    assert.strictEqual(r.reward, 30, "响应声称的额度仍要带出去，便于比对");
  });
  // 这条最容易做反：若把 unconfirmed 当失败，用户会重签，而重签只会拿到 already 回执，
  // 于是"未入账"这个真问题被永久掩盖。
  await check("2 unconfirmed 时不得出现 already 语义或 ok:false", async () => {
    const r = await checkin(envWith(OK_SIGNIN, [100, 100]));
    assert.notStrictEqual(r.ok, false);
    assert.notStrictEqual(r.already, true);
  });

  // ── 3. 核对不可用时绝不影响结论 ─────────────────────────────
  await check("3 余额接口抛错 → unavailable 且 ok 不变", async () => {
    const env = envWith(OK_SIGNIN, new Error("network down"));
    const r = await checkin(env);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.observation, "unavailable");
  });
  await check("3 基线读到、事后读不到 → unavailable（不谎报已核对）", async () => {
    const env = envWith(OK_SIGNIN, [100, null]);
    const r = await checkin(env);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.observation, "unavailable");
  });
  await check("3 未注入 readBalance 能力 → unavailable，签到照常成功", async () => {
    const env = { cfg: { userapiBase: "https://x.test" }, headers: {}, httpJson: async () => OK_SIGNIN };
    const r = await checkin(env);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.observation, "unavailable");
  });
  await check("3 余额返回非数字脏值 → unavailable 而非误判", async () => {
    const r = await checkin(envWith(OK_SIGNIN, ["abc", NaN]));
    assert.strictEqual(r.observation, "unavailable");
    assert.strictEqual(r.ok, true);
  });

  // ── 4. 不该做核对的分支一律不掺噪音 ─────────────────────────
  await check("4 已签到（already）只做基线预读、不做核对、不带 observation", async () => {
    const env = envWith(ALREADY, [100, 100]);
    const r = await checkin(env);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.already, true);
    assert.strictEqual(r.observation, undefined);
    // 基线预读 1 次是有意的（同一次 GET 顺带刷新号池余额显示，每号每天一次成本可忽略）；
    // 关键约束是**不再读第二次去做差**——已领过的回执没有可核对的入账。
    assert.strictEqual(env.balanceCalls, 1, `already 分支应只读基线 1 次，实际 ${env.balanceCalls}`);
  });
  await check("4 签到失败（业务码非 0）不核对、不掩盖原始原因", async () => {
    const env = envWith({ ok: false, status: 200, data: { code: 410000 } }, [1, 1]);
    const r = await checkin(env);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.observation, undefined);
  });
  await check("4 鉴权失效仍走 authError 原语义", async () => {
    const r = await checkin(envWith({ status: 401, ok: false, data: null }, [1, 1]));
    assert.strictEqual(r.authError, true);
    assert.strictEqual(r.observation, undefined);
  });
  await check("4 reward 为 0 但 success 的幂等回执不做核对（仅基线预读）", async () => {
    const env = envWith({ ok: true, status: 200, data: { code: 0, data: { success: true, already_completed: false } } }, [5, 5]);
    const r = await checkin(env);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.observation, undefined);
    assert.strictEqual(env.balanceCalls, 1, "未声称发分就不该读第二次去算差");
  });

  // ── 5. 响应契约未破坏（这些字段被上层与界面消费）───────────
  await check("5 成功返回保留 ok/message/credit/reward", async () => {
    const r = await checkin(envWith(OK_SIGNIN, [100, 130]));
    for (const k of ["ok", "message", "credit", "reward"]) assert.ok(k in r, `缺字段 ${k}`);
  });
  await check("5 上游不带 code 时仍判成功（守住历史回归点）", async () => {
    const r = await checkin(envWith({ ok: true, status: 200, data: { data: { reward_points: 5, success: true, already_completed: false } } }, [0, 5]));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.observation, "confirmed");
  });
  await check("5 读余额失败不会污染 message 里的额度数字", async () => {
    const r = await checkin(envWith(OK_SIGNIN, new Error("x")));
    assert.ok(r.message.includes("30"), "应保留接口声称的 30 分", r.message);
  });

  // ── 6. 接线断言（判据写了但没注入，等于没做）──────────────
  const fs = require("node:fs");
  await check("6 管理层已注入只读余额能力", async () => {
    const src = fs.readFileSync(require.resolve("../electron/backend/proxy/autoclaw/management.cjs"), "utf8");
    assert.ok(/env\.readBalance = \(e\) => balanceMod\.queryBalance\(e\)/.test(src), "未注入 readBalance");
  });
  await check("6 checkin 前后各读一次余额（源码结构）", async () => {
    const src = fs.readFileSync(require.resolve("../electron/backend/proxy/autoclaw/checkin.cjs"), "utf8");
    assert.ok(/const balanceBefore = await readBalanceOnce\(env\)/.test(src));
    assert.ok(/const balanceAfter = await readBalanceOnce\(env\)/.test(src));
  });

  console.log(`  ✓ 签到到账核对：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
  if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
})();
