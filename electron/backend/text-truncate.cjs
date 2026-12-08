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
// 按码点安全截断。
//
// ── 为什么不能直接用 String.prototype.slice ────────────────────
// JS 的 slice 按 **UTF-16 码元** 切，而 emoji、部分生僻字、数学字母变体等字符由
// 一对代理项（高位 + 低位）表示。切在这一对的中间会留下一个**孤立代理项**：
//   · 写进 SQLite 的 TEXT 列后，渲染出来是替换符或乱码；
//   · 进 JSON.stringify 会产出 `\ud83c` 这类转义，对端解析出的字符串不再等于任何合法输入，
//     严格校验方会直接拒绝；
//   · 参与相等比较时永远不等，用于去重/映射会静默漏匹配。
// 纯中文（BMP 内单码元）不会被切断，所以这个缺陷日常不发作——一旦发作恰好落在
// 「上游返回带 emoji 的长错误」这类最需要看清原因的时刻，属于最坏时机才暴露的那类问题。
//
// ── 为什么单独成模块 ──────────────────────────────────────────
// 请求流水与跨边界 RPC 两条链路都需要它，且两处的截断语义必须一致：
// 若各写一份，很容易一边按码点、一边按码元，同一条数据在日志与错误上报里呈现出两种形态。
"use strict";

/** 高位代理区间：末位落在这里说明把一个双码元字符切开了。 */
function isHighSurrogate(code) {
  return code >= 0xD800 && code <= 0xDBFF;
}

/**
 * 把字符串截断到最多 `maxCodePoints` 个**码点**，保证结果不含孤立代理项。
 * 上限语义与调用点保持一致：只在超长时截，未超长的字符串逐字不变。
 *
 * @param {unknown} value 任意输入；非字符串按 `String(value ?? "")` 归一，保持既有调用方习惯
 * @param {number} maxCodePoints 目标码点数上限；`Infinity` = 不限制；非正数或脏值 = 返回空串
 * @returns {string} 合法字符串，其码点数不超过上限
 */
function truncateText(value, maxCodePoints) {
  const text = typeof value === "string" ? value : String(value == null ? "" : value);
  const max = Number(maxCodePoints);
  if (max === Infinity) return text;                     // 显式"不限制"
  if (!Number.isFinite(max) || max <= 0) return "";      // 脏值与 0/负数：空串
  if (text.length <= max) return text;                   // 快路：码元数不超则码点数必不超
  // 按码点取前 max 个再拼回：码点是代理对的完整单位，因此结果天然不会劈开任何字符。
  // 注意不可改用 `slice(0, max)` 手工算切点——码点数与码元索引不是一回事，
  // 任何"截点落在高代理后就退一位"这类局部修补都会漏掉成对字符跨界的其它情形。
  return Array.from(text).slice(0, max).join("");
}

/**
 * 是否含孤立（未配对）代理项。供自测与诊断使用：
 * 用它断言"任何经过截断的产物都可安全入库/序列化"。
 */
function hasLoneSurrogate(text) {
  const s = String(text == null ? "" : text);
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (isHighSurrogate(c)) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true;
      i += 1;                                    // 合法配对，整对跳过
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      return true;                               // 落单的低代理
    }
  }
  return false;
}

module.exports = { truncateText, hasLoneSurrogate, isHighSurrogate };
