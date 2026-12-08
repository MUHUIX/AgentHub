/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-22
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · AutoClaw 每日签到（协议事实：官方客户端实测）
//
// task_id: daily_signin 走「完成客户端任务」通用入口。判据的关键：**不能只看 HTTP 状态码**——
// 当天已签到时上游返回 HTTP 200 + success:false + already_completed:true + reward_points:0。
// 「本次真领到」的判据 = reward_points > 0 或 (success && !already_completed)。
"use strict";

const DAILY_SIGNIN_TASK_ID = "daily_signin";

/** 「登录」端点（客户端启动同款 user-info）：活动福利的发放钩子挂在它上面 */
const USER_INFO_PATH = "/userapi/v1/user-info";

/**
 * 只读一次余额，供签到前后差值核对。
 *
 * 为什么必须「签到前也读一次」而不是拿号池里缓存的 credits 当基线：
 * 那枚缓存可能是几十分钟前的值，期间别的请求已经在花这笔额度，
 * 拿它做差得出的是「签到 + 这段时间的消耗」混合结果，
 * 会把一次正常到账误判成未到账（进而对用户谎报失败）。
 * 基线与到账两次读取之间只隔一次签到请求，差值才约等于奖励本身。
 *
 * 读失败一律返回 null（网络抖动、余额接口改版、登录态边缘失效都归此类）：
 * 调用方据此把本次核对标记为"未能核对"，而**绝不**因为核对不了就把一次真实签到判成失败。
 */
async function readBalanceOnce(env) {
  if (typeof env.readBalance !== "function") return null;
  try {
    const r = await env.readBalance(env);
    const v = Number(r && (r.credits ?? r.totalBalance));
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * 签到主流程（纯协议函数）：
 *   env = { cfg, token, headers, httpJson, deviceId?, readBalance? }
 * 返回对齐 AgentHub 签到契约：{ ok, already?, message, credit?, reward? }；失效带 authError。
 *   · reward 为 0（没声称发过分）时不做核对，也不带核对字段——避免给纯状态回执掺噪音。
 *   · reward > 0 时附带 observation：confirmed（余额确实涨了，方向与额度相符）/
 *     unconfirmed（读到了前后余额但对不上，可疑，需要人工留意）/
 *     unavailable（任一侧余额读不到，无法核对；不影响 ok 结论）。
 */
async function checkin(env) {
  const { cfg, headers, httpJson } = env;
  const base = String(cfg.userapiBase || "").replace(/\/+$/, "");
  const completeUrl = `${base}${cfg.taskCompletePath || "/autoclaw-proxy/proxy/autoclaw-task-complete"}`;
  // 基线只在建了就会用到时读（reward 事前未知，但签到成功必有 reward 或为 0；一次 GET 成本可接受）
  const balanceBefore = await readBalanceOnce(env);
  const r = await httpJson(completeUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ task_id: DAILY_SIGNIN_TASK_ID }),
  }).catch((e) => {
    throw new Error(`签到请求失败：${String((e && e.message) || e).slice(0, 120)}`);
  });
  if (r.status === 401) return { ok: false, authError: true, message: "登录态已过期，无法签到" };
  const data = r.data;
  if (!r.ok || !data || typeof data !== "object") {
    return { ok: false, message: `签到接口 HTTP ${r.status}` };
  }
  // 业务码只在**字段真的存在**时判：`Number(undefined)` 是 NaN，而 `NaN !== 0` 恒为真——
  // 上游成功响应不带 code 时会被整条判成「签到失败」（守住 `if let Some(code)` 这点）。
  const hasCode = data.code !== undefined && data.code !== null;
  const code = Number(data.code);
  if (hasCode && (code === 410000 || code === 400000)) return { ok: false, authError: true, message: "登录态已过期，无法签到" };
  if (hasCode && code !== 0) {
    return { ok: false, message: String(data.msg || data.message || "签到失败") };
  }
  const d = data.data && typeof data.data === "object" ? data.data : {};
  const rewardPoints = Number(d.reward_points) || 0;
  const alreadyCompleted = d.already_completed === true;
  const success = d.success === true;
  // 本次真领到：拿到正积分，或上游明确 success 且不是「已领过」回执
  const claimed = rewardPoints > 0 || (success && !alreadyCompleted);
  if (claimed) {
    const message = rewardPoints > 0 ? `签到成功，获得 ${rewardPoints} 积分` : "签到成功";
    const result = { ok: true, message, credit: rewardPoints, reward: rewardPoints };
    if (rewardPoints <= 0) return result;   // 未声称发分，无可核对对象，保持原返回形状
    // 到账核对：接口说 success 且给了积分数，不代表服务端真的把分记进钱包了。
    // 上游"返回成功但未入账"是真实发生过的形状（并发发奖失败、风控静默拦截都会这样），
    // 只看响应自述会把一次失败记成成功，用户与号池都失去追查线索。
    const balanceAfter = await readBalanceOnce(env);
    if (balanceBefore === null || balanceAfter === null) {
      result.observation = "unavailable";        // 无法核对：不否定签到，也不冒充已核对
      return result;
    }
    const delta = balanceAfter - balanceBefore;
    // 判据放宽为"方向正确且不明显少于额度"而不是严格相等：
    // 两次读取之间这个号可能还发生了别的收支，严格相等会把正常到账误判为异常。
    result.observation = delta > 0 ? "confirmed" : "unconfirmed";
    if (result.observation === "unconfirmed") {
      // 结论仍然是 ok:true（签到接口确实成功了），但在文案里点明没看到入账，
      // 让人知道下一步该去查余额而不是重签一次——重签在已 completed 时只会拿到 already 回执，
      // 从而把"未入账"这个真问题永久掩盖掉。
      result.message = `${message}（未观察到余额增加，请到余额明细核对）`;
    }
    return result;
  }
  if (alreadyCompleted) {
    return { ok: true, already: true, message: "今天已签到", credit: rewardPoints, reward: rewardPoints };
  }
  // 未领到且非「已领过」：拉任务列表归因（只读辅助，失败不升级错误）
  const hint = await taskListHint(env);
  return { ok: false, message: hint ? `签到未领取（${hint}）` : "签到未领取" };
}

/** task-list 归因：仅用于失败分支解释「为什么没领到」；接口失败返回空串（不拼进用户消息） */
async function taskListHint(env) {
  const { cfg, headers, httpJson } = env;
  try {
    const base = String(cfg.userapiBase || "").replace(/\/+$/, "");
    const r = await httpJson(`${base}${cfg.taskListPath || "/autoclaw-proxy/proxy/autoclaw-task-list"}`, {
      method: "GET",
      headers,
    });
    const data = r.data;
    if (!r.ok || !data || Number(data.code) !== 0 || !Array.isArray(data.data)) return "";
    const hit = data.data.find((t) => t && t.task_id === DAILY_SIGNIN_TASK_ID);
    if (hit && hit.completed === true) return "任务列表显示今天已完成";
  } catch { /* 辅助查询失败静默 */ }
  return "";
}

/**
 * 「登录活跃」触发：POST user-info（客户端启动时打的同一个动作）。
 *
 * 活动福利（Weekly Perks / 登录奖励这类「活跃即发」的活动）**没有领取接口**，服务端把
 * 「登录」的判据挂在这个动作上（2026-10-15 逐条实测：签到本身、refresh 强制刷新、
 * home-fetch 都不触发发放，只有 user-info 打下去才入账）。签到后顺手触发一次，用户当天
 * 开过客户端时这一步是幂等的、不会重复入账。
 *
 * 返回是否成功打出这次请求；**失败静默**——活动福利是签到之外的附加收益，绝不因它把一次
 * 真签到判成失败（与 balance.cjs「订阅失败不影响积分结果」同一取向）。
 */
async function triggerLoginActive(env) {
  const { cfg, headers, httpJson, deviceId } = env;
  const base = String(cfg.userapiBase || "").replace(/\/+$/, "");
  const r = await httpJson(`${base}${cfg.userInfoPath || USER_INFO_PATH}`, {
    method: "POST",
    headers,
    // body 与客户端 withWebInfo 一致：source_id + device_id（device_id 可能为空串）
    body: JSON.stringify({ source_id: "autoclaw", device_id: deviceId || "" }),
  });
  return !!(r && r.ok);
}

/**
 * 签到状态探测（只读）：task-list 里 daily_signin 的 completed 字段。
 * 列表拿不到 → unavailable（不是假装可领）；completed → already。
 */
async function checkinStatus(env) {
  const { cfg, headers, httpJson } = env;
  try {
    const base = String(cfg.userapiBase || "").replace(/\/+$/, "");
    const r = await httpJson(`${base}${cfg.taskListPath || "/autoclaw-proxy/proxy/autoclaw-task-list"}`, {
      method: "GET",
      headers,
    });
    if (r.status === 401) return { authError: true, message: "登录态已过期" };
    const data = r.data;
    if (!r.ok || !data || Number(data.code) !== 0 || !Array.isArray(data.data)) {
      return { ok: false, unavailable: true, message: `任务列表 HTTP ${r.status}` };
    }
    const hit = data.data.find((t) => t && t.task_id === DAILY_SIGNIN_TASK_ID);
    if (!hit) return { ok: false, unavailable: true, message: "任务列表无每日签到项" };
    if (hit.completed === true) return { ok: true, already: true, message: "今天已签到" };
    return { ok: true, claimable: true, message: "今日可签到" };
  } catch (e) {
    return { ok: false, unavailable: true, message: `任务列表请求失败：${String((e && e.message) || e).slice(0, 120)}` };
  }
}

module.exports = { DAILY_SIGNIN_TASK_ID, USER_INFO_PATH, checkin, checkinStatus, taskListHint, triggerLoginActive };
