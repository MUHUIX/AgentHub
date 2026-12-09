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
// 「豆包」(Doubao，普通版 C 端助手) 用量适配器 —— 纯本地监听，零账号。
// 解析逻辑在 adapter-doubao-common.cjs（与「豆包工作」共用），此处仅注入本软件专有差异参数。
"use strict";
const { makeDoubaoAdapter } = require("./adapter-doubao-common.cjs");

module.exports = makeDoubaoAdapter({
  id: "doubao",
  name: "豆包",
  provider: "Doubao",
  dotDir: ".doubao",                 // 工作区前缀
  appFolders: ["Doubao"],            // %LOCALAPPDATA%\Doubao\User Data\Default
  envDir: "DOUBAO_DATA_DIR",
  procName: "Doubao.exe",
  defaultModel: "doubao/auto",
});
