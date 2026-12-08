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
// 「所有候选渠道都因在途并发已满被跳过」的聚合判定。
//
// 为什么单独判：队列耗尽时最终文案取自"第一条错误"，于是用户看到的是
// 「渠道 A 在途并发已满（8/8）」，但请求其实把 B、C 也试了、也一样满。
// 观感上就像"B 明明刚开始用怎么也报这个"，第一反应是怀疑错误串号了。
// 全部满就该明说"都满"。
//
// 与旧实现的一处口径差异：判据改为比对**结构化原因码**（`concurrency`），
// 不再用正则匹配中文文案。文案是要给人看的，随时可能措辞调整；
// 拿它当判据，改一次文案就会让这个提示静默失效且无人发现。
"use strict";

/** 与 localgw/route-plan.cjs 的 blocked 原因码保持一致（那边是产出方）。 */
const CONCURRENT_LIMITED = "concurrency";

/**
 * @param {Array<{channel?:string, code?:string, note?:string}|null>} tried 本次实际试过的候选记录
 * @param {number} upstreamTries 已发出的上游请求次数（>0 说明至少有一个渠道真跑过）
 * @returns {string} 聚合文案；不满足"全部因并发满被跳过"时返回空串
 */
function concurrencyBlockedMessage(tried, upstreamTries) {
  const list = Array.isArray(tried) ? tried : [];
  // 上游发出次数无法判读（脏值）时同样不说：这句话的成立前提之一是"一次都没发出去"，
  // 拿一个读不懂的值当"没发过"，就会在其实已经跑过上游的情况下给出误导性的"都满"结论。
  const tries = Number(upstreamTries);
  if (!Number.isFinite(tries) || tries > 0 || !list.length) return "";
  // 含任何缺失项或非并发类原因都不成立（宁可不说，也不说一句覆盖不全的结论）
  if (list.some(t => !t || t.code !== CONCURRENT_LIMITED)) return "";
  const detail = [...new Set(list.map(t => `${t.channel || "未知渠道"} ${t.note || "在途并发已满"}`))].join("、");
  return `所有候选渠道均在途并发已满（${detail}），请稍后重试或降低并发`;
}

module.exports = { concurrencyBlockedMessage, CONCURRENT_LIMITED };
