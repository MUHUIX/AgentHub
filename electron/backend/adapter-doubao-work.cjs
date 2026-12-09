/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-09
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 「豆包工作」(DoubaoWork，办公版) 用量适配器 —— 纯本地监听，零账号。
// 与「豆包」是两个独立软件（不同进程 DoubaoWork.exe、不同数据根 %LOCALAPPDATA%\DoubaoWork、
// 工作区前缀 .doubaowork、IndexedDB chrome_doubaowork-*），但 Agent 会话轨迹格式实测完全一致，
// 故共用 adapter-doubao-common.cjs 工厂，仅注入本软件专有差异参数。
"use strict";
const { makeDoubaoAdapter } = require("./adapter-doubao-common.cjs");

module.exports = makeDoubaoAdapter({
  id: "doubao-work",
  name: "豆包工作",
  provider: "DoubaoWork",
  dotDir: ".doubaowork",             // 工作区前缀（实测：不是 .doubao）
  appFolders: ["DoubaoWork"],        // %LOCALAPPDATA%\DoubaoWork\User Data\Default
  envDir: "DOUBAOWORK_DATA_DIR",
  procName: "DoubaoWork.exe",
  defaultModel: "doubao-work/auto",
});
