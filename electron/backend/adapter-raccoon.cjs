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
// 商汤小浣熊数据源适配器
// 权威数据源：~/.office-raccoon/agent/sessions/<sessionId>/session.jsonl（新版 Raccoon Work）
//            %APPDATA%/office-raccoon/agent/sessions/<sessionId>/session.jsonl（新版 Electron profile 布局）
//            或 ~/.box-agent/sessions/<sessionId>/session.jsonl（旧版），逐事件 JSONL 流
// 设备标识：%APPDATA%\office-raccoon\desktop-device-identity.json 的 clientDeviceId
// 配对键：每个模型请求 = 一对事件，(turn, step) 唯一配对
//   - request/header    → data.{turn, step, header.config.model}
//   - assistant/message → data.{turn, step, message.usage}
// 实测：43 个 step 全部成功配对 model↔usage，无重复、无孤儿
// 口径：reasoning/cache 拆分本地不可得，恒 0 —— db.cjs 的 noCacheSources() 据此把本源排除在
//   命中率统计之外（总览命中率显示「-」、不计入「全部」平均），token 总量/费用/明细照常计入。
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { normalizeModel } = require("./adapter-zcode.cjs");

const ID = "raccoon";
const NAME = "商汤小浣熊";

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || ".";
}

/** Electron/系统应用数据根目录（Windows=Roaming，macOS=Application Support，Linux=XDG） */
function appDataDir() {
  if (process.platform === "win32") return process.env.APPDATA || path.join(homeDir(), "AppData", "Roaming");
  if (process.platform === "darwin") return path.join(homeDir(), "Library", "Application Support");
  return process.env.XDG_CONFIG_HOME || path.join(homeDir(), ".config");
}

/** 数据目录候选（新版优先）：新版小浣熊 agentHome 迁到 ~/.office-raccoon/agent（或应用数据目录下），旧版在 ~/.box-agent */
function candidateDirs() {
  return [...new Set([
    path.join(homeDir(), ".office-raccoon", "agent"),
    path.join(appDataDir(), "office-raccoon", "agent"),
    path.join(homeDir(), ".box-agent"),
  ])];
}

/** 会话日志目录 */
function sessionsDir(dir) {
  return path.join(dir, "sessions");
}

/** 设备标识文件（office-raccoon 桌面客户端目录） */
function deviceIdentityFile() {
  return path.join(appDataDir(), "office-raccoon", "desktop-device-identity.json");
}

/** sessions 下是否已真正产生会话日志（至少一个含 session.jsonl 的会话目录） */
function hasSessionData(dir) {
  const root = sessionsDir(dir);
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(root, entry.name, "session.jsonl"))) return true;
    }
  } catch { /* 目录不存在 / 不可读按无数据处理 */ }
  return false;
}

function detect() {
  const candidates = candidateDirs();
  // ① 优先真正已有会话数据的目录：新版首启会先建空 sessions 目录，不能让空目录或旧版空壳遮蔽另一边的历史数据
  for (const dir of candidates) {
    if (hasSessionData(dir)) return dir;
  }
  // ② 已有 sessions 目录但尚未产生会话：仍按候选顺序认，供健康检查展示「可读但暂无数据」
  for (const dir of candidates) {
    if (validate(dir)) return dir;
  }
  // ③ 只有数据根目录（还没初始化 sessions）：返回首个存在项，保持「已探测但不可读」语义
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

function validate(dir) {
  return fs.existsSync(sessionsDir(dir));
}

function getDeviceId() {
  try {
    const text = fs.readFileSync(deviceIdentityFile(), "utf8");
    const v = JSON.parse(text);
    return typeof v.clientDeviceId === "string" ? v.clientDeviceId : null;
  } catch {
    return null;
  }
}

/** 解析单个 session.jsonl，产出配对后的 UsageRecord 数组 */
function parseSessionFile(file, deviceId, deviceName, since) {
  const sessionId = path.basename(path.dirname(file));
  const byStep = {}; // key = `${turn}:${step}`
  const out = [];

  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      continue; // 坏行跳过，下轮重扫补齐
    }

    const t = item.type;
    const d = item.data || {};
    const turn = d.turn;
    const step = d.step;
    if (turn === undefined || step === undefined) continue;
    const key = `${turn}:${step}`;

    if (t === "request/header") {
      // 条目必须先初始化：header 缺 model 时（罕见）原实现未创建条目即赋值，
      // TypeError 会冒泡到 collectLocal 的单源 catch，导致整个 raccoon 源被跳过漏采
      byStep[key] = byStep[key] || {};
      const model = d.header?.config?.model;
      if (model) byStep[key].model = model;
      byStep[key].reqTime = item.time;
    } else if (t === "assistant/message") {
      const u = d.message?.usage;
      if (!u || typeof u.total_tokens !== "number" || u.total_tokens <= 0) continue;
      byStep[key] = byStep[key] || {};
      byStep[key].usage = u;
      byStep[key].msgTime = item.time;
    }
  }

  for (const key of Object.keys(byStep)) {
    const b = byStep[key];
    if (!b.usage) continue; // 无 usage 的 step 跳过（理论不出现，实测 43/43 有）
    const startedMs = b.reqTime ?? b.msgTime ?? 0;
    if (startedMs <= since) continue;

    const completedMs = b.msgTime;
    const durationMs = completedMs !== undefined && completedMs > startedMs ? completedMs - startedMs : undefined;
    const [turn, step] = key.split(":");

    out.push({
      id: `${deviceId}:${ID}:${sessionId}:${key}`,
      deviceId,
      deviceName,
      source: ID,
      providerId: "商汤",
      modelId: normalizeModel(b.model || "unknown"),
      variant: step,
      sessionId,
      inputTokens: b.usage.prompt_tokens ?? 0,
      outputTokens: b.usage.completion_tokens ?? 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      startedAt: startedMs,
      completedAt: completedMs,
      durationMs,
      status: "success",
    });
  }

  return out;
}

/** 增量抽取：遍历 sessions 下各 session.jsonl，mtime 预筛 + 事件时间过滤 */
function extract(dir, deviceId, deviceName, since) {
  const root = sessionsDir(dir);
  if (!fs.existsSync(root)) {
    throw new Error(`未找到小浣熊会话目录：${root}`);
  }

  const out = [];
  const RESCAN_WINDOW_MS = 24 * 60 * 60 * 1000;

  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, "session.jsonl");
    if (!fs.existsSync(file)) continue;

    // 文件级快速过滤：mtime 早于重扫窗口起点则跳过，避免每次全量解析
    if (since > 0) {
      try {
        if (fs.statSync(file).mtimeMs <= since - RESCAN_WINDOW_MS) continue;
      } catch {
        /* stat 失败按原逻辑解析 */
      }
    }

    out.push(...parseSessionFile(file, deviceId, deviceName, since));
  }

  return out.sort((a, b) => a.startedAt - b.startedAt);
}

module.exports = { id: ID, name: NAME, detect, validate, getDeviceId, extract };
