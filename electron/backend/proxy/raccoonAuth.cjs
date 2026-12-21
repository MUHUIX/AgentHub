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
// 反代网关 · 商汤小浣熊本地登录文件读写
//
// 这个文件是 AgentHub 号池与官方桌面客户端共用的凭据真身，双方各自维护一份内存态。
// 只在一侧刷新并持有新 refresh_token 时，另一侧拿旧值去刷就会被 401 打回登录墙（实测掉登录根因），
// 因此刷新链路必须双向同步：刷前以文件里的最新 refresh_token 为准，刷新成功后原子写回。
// 写回口径对齐官方（会话1 §1.3 _write_auth_state）：合并式只改凭据键、其余字段不动，
// 临时文件 + rename 原子替换 + 回读校验。
//
// 路径解析（新版优先，与 adapter-raccoon 的数据目录候选同源）：
//   ~/.office-raccoon/agent/config/auth.json      新版 Raccoon Work 用户 profile
//   %APPDATA%/office-raccoon/agent/config/auth.json  新版 Electron profile 布局
//   ~/.box-agent/config/auth.json                  旧版
// 已有 auth.json 的候选优先；官方「退出登录」会删掉 auth.json，此时退回已安装的 agentHome 对应路径重建。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** 凭据三键（官方 Electron 刷新只回写这三键，见会话1 §3.1） */
const AUTH_KEYS = ["access_token", "refresh_token", "office_identity"];

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

/** Electron/系统应用数据根目录（Windows=Roaming，macOS=Application Support，Linux=XDG） */
function appDataDir() {
  if (process.platform === "win32") return process.env.APPDATA || path.join(homeDir(), "AppData", "Roaming");
  if (process.platform === "darwin") return path.join(homeDir(), "Library", "Application Support");
  return process.env.XDG_CONFIG_HOME || path.join(homeDir(), ".config");
}

/** 小浣熊 agentHome 候选（新版优先；旧版 .box-agent 本身即 agentHome 根） */
function agentHomeCandidates() {
  return [...new Set([
    path.join(homeDir(), ".office-raccoon", "agent"),
    path.join(appDataDir(), "office-raccoon", "agent"),
    path.join(homeDir(), ".box-agent"),
  ])];
}

/** auth.json 候选（与 agentHomeCandidates 一一对应） */
function candidateAuthFiles() {
  return agentHomeCandidates().map((home) => path.join(home, "config", "auth.json"));
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function isDir(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/** 当前生效的登录文件：已有文件的候选优先；文件被官方登出删除时选已安装的 agentHome；都没装沿用旧路径 */
function authFile() {
  const files = candidateAuthFiles();
  for (const file of files) {
    if (isFile(file)) return file;
  }
  const homes = agentHomeCandidates();
  for (let i = 0; i < files.length; i++) {
    if (isDir(homes[i])) return files[i];
  }
  return files[files.length - 1];
}

/** 读明文登录文件（不存在 / 坏 JSON / 结构异常一律返回 null，调用方按「文件不可用」处理） */
function readAuth() {
  try {
    const parsed = JSON.parse(fs.readFileSync(authFile(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 取文件里的凭据三元组 */
function readTokens() {
  const j = readAuth();
  if (!j) return null;
  return {
    accessToken: String(j.access_token || "").trim(),
    refreshToken: String(j.refresh_token || "").trim(),
    officeIdentity: String(j.office_identity || "").trim(),
  };
}

/** 从 JWT payload 解账号 ID。
 *  ⚠️ claim 语义（真实 token 实测）：
 *    iss = "xiaohuanxiong.com/iam"   ← **签发方**，所有账号都相同，**不是**账号 ID
 *    sub = "pu-00000000-…"           ← 账号 ID（每账号稳定唯一）—— 要的是它
 *    sid = "ses-00000000-…"          ← 登录**会话** ID，每次登录都变
 *  旧实现取 `iss || sid` 两个都错：取 iss 会让所有账号 uid 相同（号池里加不进第二个号），
 *  取 sid 则每次登录都新增一个；跨机时 uid 相同还会让号池把不同账号当成同一个互相覆盖凭据。 */
function tokenUid(token) {
  try {
    const p = String(token || "").trim().split(".");
    if (p.length < 2) return "";
    const payload = JSON.parse(Buffer.from(p[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return String((payload && (payload.sub || payload.uid || payload.id || payload.iss)) || "");
  } catch {
    return "";
  }
}

/**
 * 本地文件是否确属该账号。号池可多号而 auth.json 只有一份，回写串号会把桌面端别的号顶掉，
 * 必须先验明正身：access 的 uid（tokenUid 解 JWT 的 sub）与账号 uid 一致，
 * 或 refresh_token 与传入快照同值（同号铁证）。
 * 命中返回文件凭据（可安全采用/回写），否则返回 null（绝不碰该文件）。
 */
function ownedTokens(accountUid, secretsRefresh) {
  const t = readTokens();
  if (!t) return null;
  const fileUid = tokenUid(t.accessToken);
  if (fileUid && accountUid && String(fileUid) === String(accountUid)) return t;
  if (t.refreshToken && secretsRefresh && t.refreshToken === secretsRefresh) return t;
  return null;
}

/**
 * 合并式原子写回凭据：只覆盖传入的键，其余字段保持原样；写后回读校验 access 落位。
 * 一律返回 {ok, message} 而不抛——后台刷新同步是尽力而为，绝不因此中断刷新主流程。
 */
function writeTokens({ accessToken, refreshToken, officeIdentity } = {}) {
  const file = authFile();
  const cur = readAuth();
  if (!cur) return { ok: false, message: "本地登录文件不存在或不可解析" };
  const next = { ...cur };
  if (accessToken) next.access_token = String(accessToken);
  if (refreshToken) next.refresh_token = String(refreshToken);
  if (officeIdentity) next.office_identity = String(officeIdentity);
  // 临时文件带进程号（对齐上游）：双方同时刷新不互踩
  // （固定名会让并发写一方把另一方的半成品 rename 走）
  const tmp = `${file}.agenthub-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 残留临时文件不影响原文件 */ }
    return { ok: false, message: `写入登录文件失败：${(e && e.message) || e}` };
  }
  try {
    const back = JSON.parse(fs.readFileSync(file, "utf8"));
    if (accessToken && String(back.access_token || "") !== String(accessToken)) {
      return { ok: false, message: "回读校验失败：access_token 未落位" };
    }
  } catch (e) {
    return { ok: false, message: `回读解析失败：${(e && e.message) || e}` };
  }
  return { ok: true, file };
}

module.exports = { authFile, agentHomeCandidates, candidateAuthFiles, readAuth, readTokens, tokenUid, ownedTokens, writeTokens, AUTH_KEYS };
