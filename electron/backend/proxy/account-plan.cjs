"use strict";

function creditRank(a) {
  return a.credits === -1 ? Infinity : Number(a.credits) || 0;
}

function bucket(a, costTier, now) {
  const kind = a.meta?.gateway?.billingKind;
  if (kind === "free" || ((!kind || kind === "unknown") && costTier === "free")) return { rank: 0, label: "免费" };
  if (a.expiresAt > now) return { rank: 1, label: "有效到期" };
  if (kind === "permanent") return { rank: 2, label: "确认永久" };
  return { rank: 3, label: "期限未知" };
}

/** 阻塞原因的结构化码。
 *  中文 reason 继续用于界面展示，但**判据一律走 code**：文案是给人看的，随时可能改措辞，
 *  而 `reason === "余额耗尽"` 这类字符串相等比较一旦对上改动就会静默失效——
 *  失效表现是"该做的事不做了"，没有任何报错，属于最难发现的一类回归。
 *  键与下方 plan() 里赋的中文文案一一对应，两处必须同步修改。 */
const BLOCK_CODES = Object.freeze({
  "账号非在线状态": "status",
  "缺少凭据": "no_credential",
  "本轮已尝试": "tried_this_round",
  "余额耗尽": "no_balance",
  "余额已过期": "balance_expired",
  "该渠道此模型共享冷却中": "channel_model_cooled",
  "该账号模型冷却中": "model_cooled",
  "账号并发已满": "concurrency",
});

function plan(accounts, { strategy = "optimal", costTier = "", excludeIds = [], model = "", isModelCooled = () => false, inFlightCount = () => 0, zeroBalanceUsable = false, maxInFlight = 0, channelModelCooled = false, now = Date.now() } = {}) {
  const excluded = new Set(excludeIds);
  const rows = accounts.map((a) => {
    const group = bucket(a, costTier, now);
    const inFlight = inFlightCount(a.id);
    const configured = Number(a.meta?.gateway?.maxInFlight);
    const limit = configured > 0 ? configured : Number(maxInFlight) || 0;
    let reason = "";
    if (a.status !== "online") reason = "账号非在线状态";
    else if (!a.hasToken) reason = "缺少凭据";
    else if (excluded.has(a.id)) reason = "本轮已尝试";
    else if ((a.creditsKnown || a.creditsAt > 0) && a.credits === 0 && !zeroBalanceUsable) reason = "余额耗尽";
    else if (a.expiresAt > 0 && a.expiresAt <= now) reason = "余额已过期";
    // 渠道级判定排在账号级模型冷却之前：它是"整条渠道这个模型都对谁都不行"，
    // 与这个号此刻的自身状态无关。排在后面会让 10 个号各自显示"在线可用"，
    // 而实际每个都会被上游挡在同一堵墙上——界面上的"可用"就成了假信号。
    else if (model && channelModelCooled) reason = "该渠道此模型共享冷却中";
    else if (model && isModelCooled(a.id, model)) reason = "该账号模型冷却中";
    else if (limit > 0 && inFlight >= limit) reason = "账号并发已满";
    return { account: a, eligible: !reason, reason, code: reason ? (BLOCK_CODES[reason] || "other") : "", bucket: group.label, rank: group.rank, inFlight, limit };
  });
  rows.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    let diff = 0;
    const credits = () => {
      const ac = creditRank(a.account), bc = creditRank(b.account);
      return ac === bc ? 0 : ac > bc ? -1 : 1;
    };
    if (strategy === "manual") diff = (Number(a.account.meta?.gateway?.priority) || 0) - (Number(b.account.meta?.gateway?.priority) || 0);
    else if (strategy === "round_robin") diff = (a.account.lastUsed || 0) - (b.account.lastUsed || 0);
    else if (strategy === "credit_first") diff = credits();
    else if (strategy === "expire_first") diff = (a.account.expiresAt || Infinity) - (b.account.expiresAt || Infinity) || credits();
    else diff = a.rank - b.rank || credits() || (a.account.expiresAt || Infinity) - (b.account.expiresAt || Infinity);
    return diff || (a.account.lastUsed || 0) - (b.account.lastUsed || 0) || String(a.account.id).localeCompare(String(b.account.id));
  });
  return rows;
}

/** 一个渠道拿不到可用账号时，判断这些账号是否都因**同一个**原因被挡。
 *
 * 为什么必须"唯一原因"才给结论：把"一半并发满、一半余额耗尽"表述成"渠道都在忙"，
 * 会引导用户去做一件完全无效的事（降并发），比不给结论更糟。
 *
 * @param {Array<{eligible?:boolean, code?:string}>} rows plan() 的产出
 * @returns {string} "" = 仍有可用账号（不该走这条判定）；
 *                   "no_account_at_all" = 该渠道根本没配账号（结构性无号）；
 *                   其余为唯一阻塞原因码；"mixed" = 原因不一致，不可聚合表述
 */
function soleBlockCode(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return "no_account_at_all";
  if (list.some(r => r && r.eligible)) return "";
  const codes = new Set(list.map(r => (r && r.code) || "other"));
  return codes.size === 1 ? [...codes][0] : "mixed";
}

module.exports = { plan, bucket, creditRank, soleBlockCode, BLOCK_CODES };
