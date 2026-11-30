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
// issue #96 回归守卫：未配置价格的模型 → 归并 → 确认归并，必须「有反应」
//
// 现象（GitHub issue #96）：部分模型没有价格 → 拉取价格 → 归并 → 确认归并后
// 模型仍滞留未配置列表、费用不变，看起来什么都没发生。
// 主根因（effective_from 晚于历史记录）已随 v1.59.1 修复（schema 5→6）；本守卫锁三件事：
//   A. 归并记录放开供应商限制（schema 6→7）：目标只有其它供应商精确价时回落套用，
//      通配价优先于错配精确价；无任何可匹配价格行时 addAlias 返回 unresolved>0 供前端明示
//   B. 别名记录放开生效下限（schema 5→6 的既有契约，防回退）
//   C. replacePrices 对未携带 aliases 的旧版远端 payload 不清空本机归并映射
// 场景 F–J 是「归并」从只并计费扩到也并统计时补的守卫（2026-11-23）：
//   F. 链式归并折到链尾（旧版只解析一层，链上记录会静默按中间层的价格计）
//   G. 成环归并被拒绝（旧版允许，环上的主模型自己反而掉出计价）
//   H. 目标名拼错时 targetKnown=false（旧版报「暂无用量记录」，掩盖了这批记录仍无价）
//   I. 模型维度的统计按归并后合成一行，且明细/下拉/CSV/趋势四处同口径、原始写法不丢
//   J. normalizeAliasRows 对历史脏链与环的清洗（schema 14 迁移的本体逻辑）
//
// 全部在沙箱数据目录内运行，带安全闸门，绝不触碰真实用量库。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "ah-issue96-"));
process.env.USERPROFILE = SANDBOX; // os.homedir() 在 Windows 上取 USERPROFILE，用量库随之进沙箱
process.env.APPDATA = path.join(SANDBOX, "appdata"); // 隔离真实 %APPDATA%，防止 migrateLegacyAppData 把旧版 DosageSync 库拷进沙箱

let pass = 0, fail = 0; const bad = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log("  ok   " + name); }
  else { fail++; bad.push(name + (extra ? "  <- " + extra : "")); console.log("  FAIL " + name + (extra ? "   <- " + extra : "")); }
}

const syncConfig = require("../electron/backend/sync-config.cjs");
const dbPath = syncConfig.dbPath();
console.log("=== 安全闸门 ===");
console.log("  沙箱 = " + SANDBOX);
console.log("  用量库 = " + dbPath);
ok("用量库路径在沙箱内（绝不写真实库）",
  path.resolve(dbPath).toLowerCase().startsWith(path.resolve(SANDBOX).toLowerCase()));
if (!path.resolve(dbPath).toLowerCase().startsWith(path.resolve(SANDBOX).toLowerCase())) {
  console.error("拒绝运行：用量库路径不在沙箱内"); process.exit(2);
}

const db = require("../electron/backend/db.cjs");
const day = 24 * 60 * 60 * 1000;
const oldTs = Date.now() - 90 * day; // 90 天前的老记录

function rec(id, model, provider, tokens, startedAt) {
  return {
    id, deviceId: "dev-a", deviceName: "测试机", source: "claude",
    providerId: provider, modelId: model,
    inputTokens: tokens, outputTokens: tokens, reasoningTokens: 0,
    cacheCreationTokens: 0, cacheReadTokens: 0,
    startedAt: startedAt ?? oldTs, status: "success",
  };
}
function unpricedHas(model) {
  return db.listUnpricedModels().some((u) => u.modelId === model);
}
function priceRowOf(model) {
  const d = db.get();
  // 业务侧所有费用读都走 costDb()（= get() + 价格段对账）；自测直接拿 get() 查视图必须补这一步，
  // 否则 schema 13 之后段表还没建就先查视图，price_id 恒为 NULL，测的是「没对账」而不是计费口径。
  // （本脚本 2026-11 前一直漏在 npm test 闸门外，这个断言坏了三个月无人发现）
  db.ensurePriceSegments(d);
  return d.prepare(
    "SELECT p.provider_id AS providerId, p.input_per_m AS inPrice FROM v_record_cost r JOIN model_price p ON p.id = r.price_id WHERE r.model_id = ? LIMIT 1"
  ).get(model);
}

console.log("");
console.log("=== 场景 A：目标只有其它供应商精确价 → 回落套用（#96 残留主场景）===");
db.savePrice({ modelId: "glm-5.3", providerId: "zcode", inputPerM: 2, outputPerM: 8, effectiveFrom: 0 }, "自测");
db.insertRecords([
  rec("a1", "sn-glm-5-3-flash", "claude", 1000),
  rec("a2", "sn-glm-5-3-flash", "trae", 2000),
]);
ok("归并前列入未配置列表", unpricedHas("sn-glm-5-3-flash"));
const rA = db.addAlias("sn-glm-5-3-flash", "glm-5.3");
ok("addAlias 返回摘要", rA && rA.affected === 2 && typeof rA.unresolved === "number", JSON.stringify(rA));
ok("归并后仍有记录数=0（供应商限制已放开）", rA.unresolved === 0, JSON.stringify(rA));
ok("归并后移出未配置列表", !unpricedHas("sn-glm-5-3-flash"));
const rowA = priceRowOf("sn-glm-5-3-flash");
ok("错配记录套用到目标价格（估算而非无价）", !!rowA && rowA.inPrice === 2, JSON.stringify(rowA));

console.log("");
console.log("=== 场景 B：目标完全无价格 → unresolved>0 供前端明示补价 ====");
db.insertRecords([rec("b1", "variant-x", "claude", 500)]);
const rB = db.addAlias("variant-x", "target-y");
ok("归并成功", !!rB);
ok("unresolved>0（无价可套要提示）", rB.affected === 1 && rB.unresolved === 1, JSON.stringify(rB));
ok("无价模型仍在未配置列表", unpricedHas("variant-x"));

console.log("");
console.log("=== 场景 C：拉取价格生效日晚于老记录 → 别名放开生效下限（5→6 既有契约）===");
db.savePrice({ modelId: "kimi-k3", providerId: null, inputPerM: 4, outputPerM: 16, effectiveFrom: Date.now() }, "自测");
db.insertRecords([rec("c1", "sk-kimi-k3", "claude", 800)]);
ok("归并前未配置（价格生效日晚于记录）", unpricedHas("sk-kimi-k3"));
const rC = db.addAlias("sk-kimi-k3", "kimi-k3");
ok("归并后仍有记录数=0", rC.unresolved === 0, JSON.stringify(rC));
ok("归并后移出未配置列表", !unpricedHas("sk-kimi-k3"));

console.log("");
console.log("=== 场景 D：replacePrices 旧 payload 不清空本机别名 ====");
ok("前置：本机有归并映射", db.listAliases().length >= 3);
db.replacePrices(db.listAllPrices(), Date.now(), undefined);
ok("远端无 aliases 字段（旧版格式）→ 本机别名保留", db.listAliases().length >= 3, JSON.stringify(db.listAliases().map((a) => a.alias)));
db.replacePrices(db.listAllPrices(), Date.now(), []);
ok("远端显式空数组 → 本机别名清空（LWW 语义不变）", db.listAliases().length === 0);

console.log("");
console.log("=== 场景 E：无别名时供应商精确价仍优先（不改变既有计费）===");
// 通配价生效更晚也必须让位精确价（审查整改后的三级排序：精确 > 通配 > 错配兜底）
db.savePrice({ modelId: "qwen3.7-flash", providerId: "trae", inputPerM: 1, outputPerM: 2, effectiveFrom: 0 }, "自测");
db.savePrice({ modelId: "qwen3.7-flash", providerId: null, inputPerM: 9, outputPerM: 9, effectiveFrom: Date.now() }, "自测");
db.insertRecords([rec("e1", "qwen3.7-flash", "trae", 1000)]);
const rowE = priceRowOf("qwen3.7-flash");
ok("精确价优先于通配价（通配生效更晚也一样）", !!rowE && rowE.providerId === "trae" && rowE.inPrice === 1, JSON.stringify(rowE));

console.log("");
console.log("=== 场景 F：链式归并自动折到链尾（旧版会静默按中间层价格计费）===");
db.savePrice({ modelId: "m6-target", providerId: null, inputPerM: 1, outputPerM: 4, effectiveFrom: 0 }, "自测");
db.savePrice({ modelId: "m6-mid", providerId: null, inputPerM: 8, outputPerM: 16, effectiveFrom: 0 }, "自测");
db.insertRecords([rec("f1", "m6-mid", "sn", 1000), rec("f2", "m6-leaf", "sn", 1000)]);
const rF1 = db.addAlias("m6-mid", "m6-target");
const rF2 = db.addAlias("m6-leaf", "m6-mid"); // 目标本身已是别名 → 必须落到链尾 m6-target
ok("F1 归并到「已是别名」的目标时折到链尾", rF2.targetModelId === "m6-target" && rF2.foldedFrom === "m6-mid", JSON.stringify(rF2));
ok("F2 首次归并未被误折叠", rF1.targetModelId === "m6-target" && !rF1.foldedFrom, JSON.stringify(rF1));
const aliasRows = db.listAliases();
ok("F3 别名表维持无链不变量（没有 alias 指向另一个 alias）",
  !aliasRows.some((x) => aliasRows.some((y) => y.alias === x.targetModelId)), JSON.stringify(aliasRows));
const segD = db.get();
db.ensurePriceSegments(segD); // 同 priceRowOf：绕开 costDb 直查视图前必须先对账
const rowF = segD.prepare(
  "SELECT model_id AS m, cost_native AS c FROM v_record_cost WHERE model_id IN ('m6-mid','m6-leaf') ORDER BY model_id"
).all();
// 两条记录 token 数相同，若链式没折叠，m6-leaf 会拿到 m6-mid 的 8/16 价（0.024 对比 0.005）
ok("F4 链上记录一律按链尾价格计（不是中间层价）",
  rowF.length === 2 && Math.abs(Number(rowF[0].c) - Number(rowF[1].c)) < 1e-12 && Math.abs(Number(rowF[0].c) - 0.005) < 1e-12,
  JSON.stringify(rowF));

console.log("");
console.log("=== 场景 G：成环的归并被拒绝（旧版允许，结果主模型自己失价）===");
let gErr = "";
try { db.addAlias("m6-target", "m6-leaf"); } catch (e) { gErr = String((e && e.message) || e); }
ok("G1 反向归并成环被拒绝并给出链路径", /环/.test(gErr) && gErr.includes("m6-leaf"), gErr);
ok("G2 被拒绝的归并未写入别名表", !db.listAliases().some((a) => a.alias === "m6-target"), JSON.stringify(db.listAliases()));
// m6-target 自己没有任何用量记录（链上只有 mid/leaf），要验的是「链没被打断、记录仍有价」
db.ensurePriceSegments(segD);
const rowG = segD.prepare(
  "SELECT model_id AS m, price_id AS pid FROM v_record_cost WHERE model_id IN ('m6-mid','m6-leaf')"
).all();
ok("G3 归并链保持完整（成环的写法不会把已有归并打断）",
  rowG.length === 2 && rowG.every((x) => x.pid != null), JSON.stringify(rowG));

console.log("");
console.log("=== 场景 H：目标名拼错必须看得见（旧版报「暂无用量记录」，掩盖了没价的事实）===");
db.insertRecords([rec("h1", "m8-variant", "sn", 500)]);
const rH = db.addAlias("m8-variant", "m8-typo-not-in-price-table");
ok("H1 目标无价格版本时 targetKnown=false", rH.targetKnown === false, JSON.stringify(rH));
ok("H2 unresolved 如实报出记录数", rH.affected === 1 && rH.unresolved === 1, JSON.stringify(rH));

console.log("");
console.log("=== 场景 I：模型维度的统计真的按归并后合成一行 ===");
const nowI = Date.now();
db.savePrice({ modelId: "m9-main", providerId: null, inputPerM: 2, outputPerM: 8, effectiveFrom: 0 }, "自测");
db.insertRecords([
  rec("i1", "m9-main", "sn", 1000),
  rec("i2", "sn-m9-main", "sn", 2000),
  rec("i3", "m9-main-sg", "sn", 3000),
]);
db.addAlias("sn-m9-main", "m9-main");
db.addAlias("m9-main-sg", "m9-main");
const aggI = db.getAggregate("compact", "model", nowI - 120 * day, nowI + day, null, null);
const mainRow = aggI.find((r) => r.key === "m9-main");
ok("I1 三条写法合成一行且记录数/token 相加", !!mainRow && mainRow.count === 3 && mainRow.inputTokens === 6000, JSON.stringify(mainRow));
ok("I2 聚合行带 variants 写法数", !!mainRow && mainRow.variants === 3, JSON.stringify(mainRow));
ok("I3 变体名不再单独成行", !aggI.some((r) => r.key === "sn-m9-main" || r.key === "m9-main-sg"), JSON.stringify(aggI.map((r) => r.key)));
const plainRowI = aggI.find((r) => r.key === "qwen3.7-flash");
ok("I4 没参与归并的行不带 variants（前端据此不显示标记）",
  !!plainRowI && plainRowI.variants === undefined, JSON.stringify(plainRowI));
const dimsI = db.getDimensions("model");
ok("I5 明细下拉里变体名不再单独成项", dimsI.includes("m9-main") && !dimsI.includes("sn-m9-main"), JSON.stringify(dimsI));
const recI = db.getRecords({ model: "m9-main", limit: 50, offset: 0 });
ok("I6 按归并名筛明细捞到整组 3 条", recI.total === 3 && recI.records.length === 3, JSON.stringify(recI.total));
ok("I7 明细行保留原始写法并附归并目标",
  recI.records.some((r) => r.modelId === "sn-m9-main" && r.modelGroup === "m9-main")
  && recI.records.every((r) => (r.modelGroup || "m9-main") === "m9-main"),
  JSON.stringify(recI.records.map((r) => [r.modelId, r.modelGroup])));
const recI2 = db.getRecords({ model: "m9-main-sg", limit: 50, offset: 0 });
ok("I8 传原始变体名也展开成整组（别的入口带名字进来不漏）", recI2.total === 3, JSON.stringify(recI2.total));
const csvI = db.exportCsv({ model: "m9-main" });
const csvHead = String(csvI.content).split("\r\n")[0];
ok("I9 CSV 有「归并到」列且按整组导出",
  csvHead === "时间,设备,软件源,模型,归并到,供应商,输入,输出,推理,缓存命中,缓存写入,状态,费用" && csvI.count === 3, csvHead);
const trendI = db.getTrend("compact", 365, null, null, null);
const modelsSeen = new Set();
for (const d of trendI) Object.keys(d.models || {}).forEach((m) => modelsSeen.add(m));
ok("I10 趋势图的按模型拆分同样只出现归并后的名字",
  modelsSeen.has("m9-main") && !modelsSeen.has("sn-m9-main"), JSON.stringify([...modelsSeen]));

console.log("");
console.log("=== 场景 J：normalizeAliasRows 清洗历史脏链与环（schema 14 迁移的逻辑本体）===");
const j1 = db.normalizeAliasRows([
  { alias: "a", targetModelId: "b" }, { alias: "b", targetModelId: "c" },
  { alias: "d", targetModelId: "e" }, { alias: "e", targetModelId: "d" },
  { alias: "f", targetModelId: "f" }, { alias: "g", targetModelId: "" },
]);
ok("J1 链折叠到链尾", !!j1.rows.find((r) => r.alias === "a" && r.targetModelId === "c"), JSON.stringify(j1.rows));
ok("J2 链上中间层保留自己的归并", !!j1.rows.find((r) => r.alias === "b" && r.targetModelId === "c"), JSON.stringify(j1.rows));
ok("J3 环上条目整条丢弃并回报",
  j1.dropped.includes("d") && j1.dropped.includes("e") && !j1.rows.some((r) => r.alias === "d" || r.alias === "e"),
  JSON.stringify(j1));
ok("J4 自归并与空目标被剔除", !j1.rows.some((r) => r.alias === "f" || r.alias === "g"), JSON.stringify(j1.rows));
ok("J5 内容有变化时 changed=true", j1.changed === true);
const j2 = db.normalizeAliasRows([{ alias: "x", targetModelId: "y" }]);
ok("J6 已合规的别名表 changed=false（迁移不白写一遍库）", j2.changed === false && j2.rows.length === 1, JSON.stringify(j2));

db.close();
fs.rmSync(SANDBOX, { recursive: true, force: true });

console.log("");
console.log(`=== 结果：${pass} 通过 / ${fail} 失败 ===`);
if (fail) { console.log("失败项：\n  - " + bad.join("\n  - ")); process.exit(1); }
