/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-21
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *      此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 用量统计「数据源默认配置」护仓自测（沙箱临时目录，不碰真实 ~/.Dosage_sync 与真实配置）。
// 运行：node scripts/test-usage-source-defaults.cjs（或经 run-all-tests.cjs 用 Electron 跑）
//
// 为什么要有这条闸（v2.11.0 玻尔科学的真实事故）：
//   sync-config.loadConfig 的 sources 以 defaultConfig().sources 为主干做映射补齐——
//   新增适配器若只注册进 sync-adapter.cjs、漏登记 defaultConfig().sources，该源就永远
//   进不了 cfg.sources：顶栏可见但 enabled 恒 false、点开显示「未启用」、配置页开关与
//   「一键启用」点了没反应（toggleSource 找不到条目）。
// 守的判据：
//   1. 适配器注册表里的每个数据源都必须出现在默认 sources 与 sourceVisibility.order；
//   2. 存量旧配置（无新源条目）loadConfig 自动补出 bohr（enabled=true、dataDir=null）；
//   3. 用户显式停用/启用过的 bohr 不被默认值覆盖；
//   4. 首次启动（无配置）默认就启用 bohr。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ah-usage-source-defaults-"));
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
process.env.APPDATA = path.join(TMP, "appdata");
process.env.AGENTHUB_DATA_DIR = path.join(TMP, "data");
fs.mkdirSync(process.env.AGENTHUB_DATA_DIR, { recursive: true });

const adapter = require("../electron/backend/sync-adapter.cjs");
const syncConfig = require("../electron/backend/sync-config.cjs");

let pass = 0;
let failed = 0;
function ok(cond, name) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}`);
  }
}

console.log("用量统计数据源默认配置自测");

const def = syncConfig.defaultConfig();
const defIds = def.sources.map((s) => s.source);
const allIds = adapter.sources.map((s) => s.id);

console.log("  · 适配器注册表：" + allIds.join(", "));

// 口径 1：注册表 ↔ 默认配置一一对应（漏一个都会复现「渠道点不开/启用不了」）
const missingInSources = allIds.filter((id) => !defIds.includes(id));
ok(missingInSources.length === 0, `defaultConfig().sources 覆盖全部适配器（缺：${missingInSources.join(", ") || "无"}）`);
const missingInOrder = allIds.filter((id) => !def.sourceVisibility.order.includes(id));
ok(missingInOrder.length === 0, `sourceVisibility.order 覆盖全部适配器（缺：${missingInOrder.join(", ") || "无"}）`);
const unknownInSources = defIds.filter((id) => !allIds.includes(id));
ok(unknownInSources.length === 0, `默认 sources 不含未注册源（多：${unknownInSources.join(", ") || "无"}）`);

// 口径 2：存量旧配置（bohr 接入前的配置形态：sources/order 都没有 bohr、initialized=true）
const DATA_DIR = path.join(TMP, ".Dosage_sync");
fs.mkdirSync(DATA_DIR, { recursive: true });
const legacy = {
  deviceName: "旧电脑",
  sources: def.sources
    .filter((s) => s.source !== "bohr")
    .map((s) => ({ source: s.source, enabled: s.source !== "zcode", dataDir: null })),
  sourceVisibility: {
    order: def.sourceVisibility.order.filter((id) => id !== "bohr"),
    hidden: [],
    initialized: true,
  },
};
fs.writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify(legacy, null, 2), "utf8");

const loaded = syncConfig.loadConfig();
const bohr = loaded.sources.find((s) => s.source === "bohr");
ok(!!bohr, "旧配置 loadConfig 后自动补出 bohr 条目");
ok(bohr && bohr.enabled === true, "自动补出的 bohr 默认启用（装了就采，没装 detect 返回 null 自动跳过）");
ok(bohr && bohr.dataDir === null, "自动补出的 bohr dataDir=null（走自动探测）");
ok(loaded.sourceVisibility.order.includes("bohr"), "旧配置的 sourceVisibility.order 自动补入 bohr");
ok(loaded.sources.find((s) => s.source === "zcode")?.enabled === false, "旧配置里用户已有的开关值不被覆盖");

// 口径 3：用户显式停用/启用 → loadConfig 原样保留
legacy.sources.push({ source: "bohr", enabled: false, dataDir: null });
legacy.sourceVisibility.order.push("bohr");
fs.writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify(legacy, null, 2), "utf8");
const disabled = syncConfig.loadConfig();
ok(disabled.sources.find((s) => s.source === "bohr")?.enabled === false, "用户显式停用 bohr 后不被默认值改回启用");

// 口径 4：首次启动（无配置文件）默认启用 bohr
const EMPTY_HOME = path.join(TMP, "fresh");
fs.mkdirSync(path.join(EMPTY_HOME, ".Dosage_sync"), { recursive: true });
process.env.USERPROFILE = EMPTY_HOME;
process.env.HOME = EMPTY_HOME;
const fresh = syncConfig.loadConfig();
ok(fresh.sources.find((s) => s.source === "bohr")?.enabled === true, "首次启动（无配置）默认启用 bohr");
ok(fresh.sourceVisibility.order.includes("bohr"), "首次启动的 order 含 bohr");

fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\n结果：${pass} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
