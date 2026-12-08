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
// 模型名相近提示。
//
// 模型名记错是最常见的误用：把 `deepseek-v4.1-flash` 写成 `deepseek4.1`、把
// `claude-sonnet-4.5` 写成 `claude-sonnet`。此时若只回一长串可用模型，人眼在那串里
// 对不上，用户第一反应是"网关不支持这个模型"，而不是"我名字写错了"——于是来反馈、来问，
// 白白多一轮试错。先给出最接近的几个，绝大多数情况一眼就能自我纠正。
//
// 本模块是纯函数：不读配置、不碰数据库、不出网，因此可以被直接喂入参穷举验证。
"use strict";

/** 归一化：大小写与分隔符差异（- _ .）是这类误写的主要形态，比较前先抹平。 */
function normalizeModelKey(value) {
  return String(value == null ? "" : value).toLowerCase().replace(/[-_.]/g, "");
}

/** 归一后长度低于此值时不做"包含"判定。
 *  一个 `a` 会命中目录里所有含 a 的模型，名额瞬间被无关名字占满，提示本身变成噪音，
 *  比不提示更误导。这一档只保留"归一后完全相同"——那正是只差分隔符的误写
 *  （`gpt5` vs `gpt-5`），且请求能走到这里说明按原文确实查不到，提示它恰恰是对的。 */
const LOOSE_MIN_LENGTH = 4;

/** 最多给 3 条：再多就变成把目录复述一遍，失去"提示"的意义。 */
const MAX_HINTS = 3;

/**
 * 从目录里挑出与误写模型名最接近的几个。
 * @param {string} model 用户请求里的模型名（查不到的那一个）
 * @param {Array<{id?:string}>} all 目录条目；只取每项的 id，其余字段忽略
 * @returns {string[]} 原样（未归一）的模型 id，按相近程度升序，最多 3 条；无把握时返回空数组
 */
function nearModelIds(model, all) {
  const key = normalizeModelKey(model);
  if (!key) return [];
  const loose = key.length >= LOOSE_MIN_LENGTH;
  const hits = [];
  for (const item of all || []) {
    const k = normalizeModelKey(item && item.id);
    if (!k) continue;
    if (k === key) {
      hits.push({ id: item.id, d: 0 });
    } else if (loose && (k.includes(key) || key.includes(k))) {
      hits.push({ id: item.id, d: Math.abs(k.length - key.length) });
    }
  }
  // 越接近的排前面（长度差小者优先）。目录顺序不保证与相近度相关，
  // 不排序时更可能匹配的名字会被挤在名额之外，用户拿到的仍是三条没用的。
  hits.sort((a, b) => a.d - b.d);
  return hits.slice(0, MAX_HINTS).map(h => h.id);
}

/**
 * 拼一句可直接放进错误响应的提示。
 * 返回空串表示"没把握提示"——调用方据此保持原文案，不硬凑。
 *
 * 措辞沿用本仓既有约定（`相近的模型有：`），便于既有的界面与自测口径不变。
 * 刻意**不**在无相似项时改列全量可用模型：那一串常有数百条，人眼在其中对不上号
 * 正是这个能力要解决的问题；把它塞进错误体还会撞上出向长度截断，截出来更没法读。
 * @param {string} model 误写的模型名
 * @param {Array<{id?:string}>} all 目录
 * @param {number} [max] 最多列几条（默认与提示函数一致）
 */
function modelHintText(model, all, max = MAX_HINTS) {
  const ids = nearModelIds(model, all);
  if (!ids.length) return "";
  return `相近的模型有：${ids.slice(0, max).join(", ")}`;
}

module.exports = { nearModelIds, modelHintText, normalizeModelKey, LOOSE_MIN_LENGTH, MAX_HINTS };
