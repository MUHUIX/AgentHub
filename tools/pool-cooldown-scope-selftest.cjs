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
// 反代网关 · 冷却作用域回归自测
//
// 钉住四件事（都是"错了不会报错、只会悄悄多罚号"的那类判定，只能靠断言守住）：
//  ① 分类必须给每条结果带上作用域，且**裸 429 默认只记「账号×模型」**，不再默认整号；
//     只有业务码/文案明确点名账号级（402、4008、余额措辞）才升级到整号。
//  ② 同渠道同模型上连撞 channelRateThreshold 个**不同**的号 → 升级为「渠道×模型」共享冷却，
//     同一个号重复撞不得重复计数。
//  ③ 冷却写入一律「只延不缩」：短冷却不得截断正在生效的长冷却；唯一例外是上游明说的恢复时刻。
//  ④ 渠道级冷却命中后该渠道该模型全体不可派号（界面与调度同一口径），换模型/解除后恢复。
//
// 跑法（store.cjs 用 node:sqlite，需要 Electron 内建模块）：
//   ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe tools/pool-cooldown-scope-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-cool-scope-"));
process.env.APPDATA = path.join(WORK, "appdata");
process.env.AGENT_SKILLS_HOME = path.join(WORK, "hub");
fs.mkdirSync(process.env.APPDATA, { recursive: true });

const store = require(path.join(ROOT, "electron", "backend", "proxy", "store.cjs"));
const pool = require(path.join(ROOT, "electron", "backend", "proxy", "pool.cjs"));
const classify = require(path.join(ROOT, "electron", "backend", "proxy", "classify.cjs"));
const accountPlan = require(path.join(ROOT, "electron", "backend", "proxy", "account-plan.cjs"));

process.on("exit", () => { try { store.close(); } catch { /* 关不掉不影响结论 */ } });

let pass = 0;
let failed = 0;
const fails = [];
function ok(cond, name) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { failed++; fails.push(name); console.log(`  ✗ ${name}`); }
}
function eq(actual, expected, name) {
  ok(actual === expected, `${name}（期望 ${String(expected)}，实际 ${String(actual)}）`);
}

const NOW = Date.now();
const DAY = 86400000;

console.log("[1] 分类作用域：裸 429 默认只记「账号×模型」，账号级证据才升整号");
{
  // 真实形状：上游对模型日额墙回的是没有主语的中文文案 + 明示恢复时刻（截图里那一条）
  const wall = classify.classifyUpstream(
    { status: 429, message: "您的使用量已超出频率限制，将在 2026-12-31 04:00:00 重置" }, false, "workbuddy");
  eq(wall.kind, "model_rate", "没有主语的日额墙 → model_rate（不再整号连坐）");
  eq(wall.scope, "account-model", "日额墙作用域 = account-model");
  ok(wall.resetMs > NOW, "上游明写的恢复时刻被解析成绝对毫秒");

  const balance = classify.classifyUpstream(
    { status: 429, message: "账户余额不足，请充值后继续使用" }, false, "workbuddy");
  eq(balance.scope, "account", "文案点名账号余额 → 允许升到整号");

  const plan = classify.classifyUpstream({ status: 429, code: 4008, message: "plan quota exceeded" }, false, "");
  eq(plan.kind, "rate", "4008 套餐级仍按账号级 rate");
  eq(plan.scope, "account", "4008 作用域 = account（主语就是这号的套餐）");

  const http402 = classify.classifyUpstream({ status: 402 }, false, "");
  eq(http402.scope, "account", "402 → account");
  eq(http402.kind, "credit", "402 → credit");

  eq(classify.classifyUpstream({ status: 404 }, false, "").scope, "account-model", "404 → account-model");
  eq(classify.classifyUpstream({ status: 413 }, false, "").scope, "invocation", "413 过大 → invocation（零冷却）");
  eq(classify.classifyUpstream({ status: 500 }, false, "").scope, "account", "5xx → account");
  eq(classify.classifyUpstream({ status: 500, idleTimeout: true }, false, "").scope, "invocation", "流中空闲超时 → invocation（不罚号）");
  eq(classify.classifyUpstream({ code: 6004, message: "限流" }, false, "").scope, "account-model", "6004 → account-model");
  eq(classify.classifyUpstream({ status: 401 }, false, "").scope, "account", "401 → account");
}

console.log("[2] 结构约束：每条分类都必须带 scope，且取值只可能是三档之一");
{
  const probes = [
    { status: 429 }, { status: 402 }, { status: 401 }, { status: 404 }, { status: 413 }, { status: 400 },
    { status: 500 }, { status: 500, idleTimeout: true }, { status: 500, firstByteTimeout: true },
    { code: 6004 }, { code: 4008 }, { code: 4001 }, { message: "code 11102 service info not found" },
    { message: "prompt is too long" }, { message: "code 11101 bad params" },
  ];
  const legal = new Set(["account", "account-model", "invocation"]);
  const missing = probes.filter((p) => !classify.classifyUpstream(p, false, "").scope);
  const illegal = probes.map((p) => classify.classifyUpstream(p, false, "").scope).filter((s) => !legal.has(s));
  eq(missing.length, 0, `没有任何分类结果缺 scope（缺 ${missing.length} 条）`);
  eq(illegal.length, 0, `没有非法 scope 取值（非法 ${illegal.length} 条）`);
  // 适配器扩展点只给 {kind} 时由 withScope 兜底，且**绝不兜成整号**以外的意外
  const viaAdaper = classify.KIND_SCOPE.rate;
  ok(viaAdaper === "account", "KIND_SCOPE.rate = account（专有链显式申报的 rate 仍按整号，由插件自己负责）");
  ok(classify.KIND_SCOPE.model_rate === "account-model", "KIND_SCOPE.model_rate = account-model");
}

console.log("[3] mergeCoolUntil：只延不缩，唯一例外是上游明说的恢复时刻");
{
  const prev = NOW + 10 * 60000;
  eq(pool.mergeCoolUntil(prev, NOW + 60000, NOW), prev, "短冷却不截断长冷却");
  eq(pool.mergeCoolUntil(prev, NOW + 60000, NOW, { upstream: true }), NOW + 60000, "上游明示时刻允许覆盖猜值");
  eq(pool.mergeCoolUntil(NOW - 1000, NOW + 60000, NOW), NOW + 60000, "已过期的旧值不参与取长");
  eq(pool.mergeCoolUntil(0, NOW + 60000, NOW), NOW + 60000, "无旧值 → 用新值");
  eq(pool.mergeCoolUntil(undefined, undefined, NOW), 0, "两个都缺 → 0（不抛）");
  eq(pool.mergeCoolUntil(NaN, NOW + 5000, NOW), NOW + 5000, "脏旧值不得污染新值");
}

console.log("[4] 只延不缩真的落到账号行与模型行上");
{
  const accId = store.addAccount({ channel: "test", uid: "u-long", name: "Long", token: "tk", refreshToken: "rt" });
  pool.coolAccountMs(accId, NOW + 12 * 3600000, "上游说等到明早", { upstream: true });
  eq(store.getAccount(accId).cool_until, NOW + 12 * 3600000, "长冷却写入生效");
  pool.coolAccountMs(accId, NOW + 60000, "又一次短限流");
  ok(store.getAccount(accId).cool_until > NOW + 11 * 3600000, "60s 短冷却没有把 12h 长冷却截断");
  pool.coolAccount(accId, "rate", "分类档位");
  ok(store.getAccount(accId).cool_until > NOW + 11 * 3600000, "coolAccount 的固定档位同样不截断长冷却");
  pool.coolAccountMs(accId, NOW + 30000, "上游改口说 30s 后就好", { upstream: true });
  ok(store.getAccount(accId).cool_until < NOW + 60000, "上游明示的更短时刻允许覆盖（真值优先）");

  // 模型级同一套纪律
  pool.coolAccountModel(accId, "m-long", NOW + 6 * 3600000, "墙", { upstream: true });
  pool.coolAccountModel(accId, "m-long", NOW + 60000, "再撞");
  const rows = store.listModelCooldowns().filter((c) => c.accId === String(accId) && c.model === "m-long");
  eq(rows.length, 1, "模型级只留一条");
  ok(rows[0].until > NOW + 5 * 3600000, "模型级短冷却没有截断长冷却");
  // 内存与库必须写同一个值：夹取只管写入侧的话，重启回灌会带回未夹的脏值
  pool.coolAccountModel(accId, "m-ceiling", Date.now() + 30 * DAY, "异常远值");
  const dbRow = store.listModelCooldowns().find((c) => c.model === "m-ceiling");
  // 与"现在"比而不是与脚本启动时的 NOW 比：夹取发生在调用那一刻，两个时刻差几十毫秒是正常的
  ok(dbRow && dbRow.until - Date.now() <= pool.COOL_CEILING_MS, "模型级落库的值也过了天花板（内存与库同值）");
}

console.log("[5] 连撞升级：两个不同号 → 渠道×模型共享冷却；同号重复撞不重复计数");
{
  // 每段用独立渠道：账号级冷却会跨段存活，混在一条渠道上断言会被上一段的账号状态污染
  const ch = "share-ch";
  const model = "m-share";
  const a1 = store.addAccount({ channel: ch, uid: "u-1", name: "A1", token: "tk", refreshToken: "rt" });
  const a2 = store.addAccount({ channel: ch, uid: "u-2", name: "A2", token: "tk", refreshToken: "rt" });
  const resetAt = NOW + 8 * 3600000;

  eq(pool.isChannelModelCooled(ch, model), false, "起始无渠道级冷却");
  const r1 = pool.coolAccountModel(a1, model, resetAt, "日额墙", { upstream: true, escalate: true });
  eq(r1.escalated, false, "第一个号撞墙：还没到升级门槛");
  eq(pool.isChannelModelCooled(ch, model), false, "第一个号撞墙后不生成渠道级冷却");

  const r1b = pool.coolAccountModel(a1, model, resetAt, "同一个号再撞", { upstream: true, escalate: true });
  eq(r1b.escalated, false, "同号重复撞不计入连撞数（判据是不同账号数）");

  const r2 = pool.coolAccountModel(a2, model, resetAt, "第二个号也撞了", { upstream: true, escalate: true });
  eq(r2.escalated, true, "第二个**不同**的号撞上 → 升级为渠道级");
  eq(pool.isChannelModelCooled(ch, model), true, "渠道级冷却已生效");
  eq(pool.channelCoolUntil(ch, model), resetAt, "渠道级到期时刻 = 上游明示的恢复时刻");

  // 调度侧必须真的挡：全渠道该模型都不可派，而别的模型不受影响
  const rows = pool.accountPlan(ch, undefined, [], 0, model);
  eq(rows.length, 2, "这条渠道下有两个号");
  eq(rows.filter((r) => r.eligible).length, 0, "渠道级冷却期间该渠道该模型一个号都派不出");
  eq(rows.filter((r) => r.code === "channel_model_cooled").length, 2, "两个号的阻塞原因都是 channel_model_cooled");
  const other = pool.accountPlan(ch, undefined, [], 0, "m-other").filter((r) => r.code === "channel_model_cooled");
  eq(other.length, 0, "换一个模型不受渠道级冷却影响（键含模型名）");
  eq(accountPlan.soleBlockCode(rows), "channel_model_cooled", "聚合结论可给出唯一原因（上层据此换渠道而非等待）");

  // 白撞止血：这个码不许被强试
  eq(rows.map((r) => pool.forcable(r)).filter(Boolean).length, 0, "渠道级冷却的号不参与强制重派（换号改变不了渠道级事实）");

  // 手动出口 + 成功证伪
  const rel = pool.releaseChannelCool(ch, model);
  eq(rel.ok, true, "手动解除渠道级冷却返回 ok");
  eq(rel.releasedModels, 1, "解除条数如实报告");
  eq(pool.isChannelModelCooled(ch, model), false, "解除后渠道级判定消失");

  // 成功一次应当证伪：先制造冷却，再让某个号跑通
  pool.coolChannelModel(ch, model, NOW + 3600000, "重新计入");
  eq(pool.isChannelModelCooled(ch, model), true, "再次升级成功");
  pool.noteSuccess(a1, model);
  eq(pool.isChannelModelCooled(ch, model), false, "任一号此模型成功 → 渠道级判定被证伪并解除");

  // 非法入参不得写库也不得抛
  eq(pool.coolChannelModel("", model, NOW + 60000, "x"), 0, "缺渠道 → 不写");
  eq(pool.coolChannelModel(ch, "", NOW + 60000, "x"), 0, "缺模型 → 不写");
  eq(pool.isChannelModelCooled(ch, ""), false, "缺模型 → 判定为未冷却");
  eq(pool.channelCoolUntil(ch, model, NOW + 40 * DAY), 0, "超过天花板的存量值按已到期处理");
}

console.log("[6] 不参与升级的类别：model_blocked / not_found 多号同错也不得封渠道");
{
  const ch = "nosupport-ch";
  const model = "m-unsupport";
  const a1 = store.addAccount({ channel: ch, uid: "u-b1", name: "B1", token: "tk", refreshToken: "rt" });
  const a2 = store.addAccount({ channel: ch, uid: "u-b2", name: "B2", token: "tk", refreshToken: "rt" });
  // 不支持此模型换一个号可能就成了，两个号同错证不出"渠道级共享墙"
  pool.coolAccountModel(a1, model, NOW + 300000, "11102");
  pool.coolAccountModel(a2, model, NOW + 300000, "11102");
  eq(pool.isChannelModelCooled(ch, model), false, "不带 escalate 的模型级错误不升级渠道级");
}

console.log("[7] 门槛只有一个写入口：走 setCoolPolicy；旧的时长档位 setter 不得再认它");
{
  // 迁移防呆：门槛原先挂在 setCooldownTunables 上，后来移到 setCoolPolicy。
  // 两个入口都接受这个字段的话会互相覆盖、且没人说得清谁赢——所以旧入口必须彻底不认它。
  pool.setCoolPolicy({ channelRateThreshold: 2 });
  pool.setCooldownTunables({ channelRateThreshold: 1 });
  eq(pool.coolPolicyView().channelRateThreshold, 2, "时长档位 setter 不再接受门槛（只留一个写入口）");

  pool.setCoolPolicy({ channelRateThreshold: 1 });
  const ch1 = "tune1-ch";
  const model = "m-tune1";
  const a1 = store.addAccount({ channel: ch1, uid: "u-t1", name: "T1", token: "tk", refreshToken: "rt" });
  pool.coolAccountModel(a1, model, NOW + 600000, "墙", { upstream: true, escalate: true });
  eq(pool.isChannelModelCooled(ch1, model), true, "门槛取 1 时单号即升级（极端抗白撞配置可用）");
  pool.releaseChannelCool(ch1, model);

  // 脏值必须被忽略：门槛不能被一个读不懂的值悄悄改成 0 或 NaN（那会让升级判据永远不成立）
  pool.setCoolPolicy({ channelRateThreshold: "abc" });
  pool.setCoolPolicy(null);
  const ch2 = "tune2-ch";
  const a2 = store.addAccount({ channel: ch2, uid: "u-t2", name: "T2", token: "tk", refreshToken: "rt" });
  pool.coolAccountModel(a2, model, NOW + 600000, "墙", { upstream: true, escalate: true });
  eq(pool.isChannelModelCooled(ch2, model), true, "脏值没改掉门槛：仍按上一次的 1 生效（非法值不得让档位失效）");
  pool.releaseChannelCool(ch2, model);
  pool.setCoolPolicy({ channelRateThreshold: 2 });   // 复位给后面几段用
}

console.log("[8] 视图与出口：channelModelCool 列得出、清得空，且不污染账号级解除");
{
  const ch = "view-ch";
  const model = "m-view";
  const otherCh = "view2-ch";
  pool.coolChannelModel(ch, model, NOW + 3600000, "展示用");
  pool.coolChannelModel(otherCh, model, NOW + 3600000, "别的渠道");
  const list = pool.channelModelCool(ch);
  eq(list.length, 1, "按渠道过滤只回这一家的");
  eq(list[0].model, model, "列表带模型名");
  ok(typeof list[0].until === "number" && list[0].reason === "展示用", "列表带到期时刻与原因");
  ok(pool.channelModelCool().length >= 2, "省略渠道 = 全量（至少含这两条）");
  // 账号级解冷却**不得**顺手清掉渠道级：那是两个不同的事实，后者影响整条池子
  const accId = store.addAccount({ channel: ch, uid: "u-v", name: "V", token: "tk", refreshToken: "rt" });
  pool.coolAccountModel(accId, model, NOW + 1800000, "账号级");
  pool.releaseCool(accId);
  eq(pool.isChannelModelCooled(ch, model), true, "解号冷却没有连带解掉渠道级冷却（作用域不串）");
  eq(pool.channelModelCool(ch).length, 1, "账号级解除没有动到渠道级列表");
  pool.releaseChannelCool(ch);          // 整条渠道清空
  eq(pool.isChannelModelCooled(ch, model), false, "model 省略 = 解掉这条渠道全部共享冷却");
  eq(pool.isChannelModelCooled(otherCh, model), true, "别的渠道不受影响");
  eq(pool.releaseChannelCool(otherCh, "no-such-model").ok, false, "没有可解的条目如实报告失败");
  pool.releaseChannelCool(otherCh, model);
}

console.log("[10] 配置页策略开关：作用域可上调，共享冷却可关，门槛越界必须被忽略");
{
  const ch = "policy-ch";
  const model = "m-policy";
  const bare429 = { status: 429, message: "too many requests" };
  // 默认（关连坐）：裸 429 只记组合
  classify.setCoolPolicy({ rateScopesWholeAccount: false });
  eq(classify.classifyUpstream(bare429, false, "").scope, "account-model", "默认：裸 429 只记账号×模型");
  // 打开连坐：同一条错误必须整号放宽，且 kind 一起变成 rate
  classify.setCoolPolicy({ rateScopesWholeAccount: true });
  const widened = classify.classifyUpstream(bare429, false, "");
  eq(widened.scope, "account", "开关打开：作用域放宽到整号");
  eq(widened.kind, "rate", "开关打开：kind 同步变为 rate（不能 scope/kind 打架）");
  eq(classify.coolPolicyView().rateScopesWholeAccount, true, "生效值可回读（配置页要比对现值）");
  classify.setCoolPolicy({ rateScopesWholeAccount: false });
  eq(classify.classifyUpstream(bare429, false, "").scope, "account-model", "关掉后立刻回到默认口径");
  // 半截配置不得把已生效的策略重置成默认：只认显式布尔
  classify.setCoolPolicy({ rateScopesWholeAccount: true });
  classify.setCoolPolicy({});
  eq(classify.coolPolicyView().rateScopesWholeAccount, true, "缺字段保持现值，不静默回落默认");
  classify.setCoolPolicy({ rateScopesWholeAccount: "yes" });
  eq(classify.coolPolicyView().rateScopesWholeAccount, true, "非布尔值忽略（字符串真值不得当 true）");
  classify.setCoolPolicy({ rateScopesWholeAccount: false });

  // 共享冷却总开关：关掉后多号同错也不生成渠道级
  pool.setCoolPolicy({ channelShareEnabled: false });
  eq(pool.coolPolicyView().channelShareEnabled, false, "pool 侧生效值可读");
  const a1 = store.addAccount({ channel: ch, uid: "u-p1", name: "P1", token: "tk", refreshToken: "rt" });
  const a2 = store.addAccount({ channel: ch, uid: "u-p2", name: "P2", token: "tk", refreshToken: "rt" });
  pool.coolAccountModel(a1, model, NOW + 3600000, "墙", { upstream: true, escalate: true });
  const off = pool.coolAccountModel(a2, model, NOW + 3600000, "墙", { upstream: true, escalate: true });
  eq(off.escalated, false, "开关关掉：多号连撞也不升级为渠道级");
  eq(pool.isChannelModelCooled(ch, model), false, "关掉后渠道级判定恒为未冷却");
  eq(pool.accountPlan(ch, undefined, [], 0, model).filter((r) => r.code === "channel_model_cooled").length, 0,
    "关掉后不再有账号被渠道级原因挡住");
  pool.setCoolPolicy({ channelShareEnabled: true });
  pool.coolAccountModel(a1, model, NOW + 3600000, "墙", { upstream: true, escalate: true });
  const on = pool.coolAccountModel(a2, model, NOW + 3600000, "墙", { upstream: true, escalate: true });
  eq(on.escalated, true, "开关重新打开：升级判据恢复（同一个进程内可反复切换）");
  pool.releaseChannelCool(ch, model);

  // 门槛越界与脏值：必须逐条忽略并保留现值（配置页靠回读发现"我填的没生效"）
  for (const bad of [0, -1, 99, 11, NaN, "abc", null]) {
    pool.setCoolPolicy({ channelRateThreshold: bad });
    eq(pool.coolPolicyView().channelRateThreshold, 2, `门槛收到非法值 ${String(bad)} 时保持 2`);
  }
  pool.setCoolPolicy({ channelRateThreshold: 3 });
  eq(pool.coolPolicyView().channelRateThreshold, 3, "合法门槛生效");
  pool.setCoolPolicy({ channelRateThreshold: 2 });
}

console.log("[11] 兜底策略开关：违约强试的开关位存在且默认关");
{
  const src = fs.readFileSync(path.join(ROOT, "electron/backend/localgw/server.cjs"), "utf8");
  ok(/coolPolicy\?\.poolWideRetryEnabled === true/.test(src), "强试分支必须显式判开关（默认不走）");
  ok(/if \(bestEffort\) \{/.test(src), "开关打开时才进入一次性强试分支");
  // 默认出口必须仍然给出 429 + Retry-After，不能退化成 503（那会让客户端做完全错误的反应）
  ok(/setHeader\("retry-after"/.test(src), "全池冷却的默认出口带 Retry-After");
  ok(/errCode: "routing_cooldown"/.test(src), "全池冷却有可检索的错误码（日志页按它聚合）");
}

console.log("[12] 记账断链已接回：本地网关落账必须带 accountId 并写账号今日计数");
{
  const hook = fs.readFileSync(path.join(ROOT, "electron/backend/localgw/usagehook.cjs"), "utf8");
  ok(/store\.bumpAccountUsage\(row\.accountId, tokens\)/.test(hook), "落账钩子调用 bumpAccountUsage（号池「今日」列的唯一数据源）");
  ok(/store\.insertUsage\(/.test(hook), "同时写请求流水（用量统计页数据源）");
  const srv = fs.readFileSync(path.join(ROOT, "electron/backend/localgw/server.cjs"), "utf8");
  ok(/accountId: forwardResult\?\.accountId \|\| ""/.test(srv), "转发链把 accountId 传进落账钩子（漏了这一维号池就永远显示 0 次）");
  // 行为侧：bumpAccountUsage 自己跨天清零、同天累加
  const ch = "usage-ch";
  const acc = store.addAccount({ channel: ch, uid: "u-usg", name: "U", token: "tk", refreshToken: "rt" });
  store.bumpAccountUsage(acc, 120);
  store.bumpAccountUsage(acc, 80);
  const row = store.getAccount(acc);
  eq(Number(row.today_req), 2, "同一天内请求数累加");
  eq(Number(row.today_tokens), 200, "同一天内 token 累加");
}

console.log("[13] 全池冷却时「可用余额 0」与「号里还有积分」必须能在同一屏对上");
{
  // 回归钉子：poolSummary 的 totalCredits 只算 online 账号，全池冷却时必然为 0；
  // 只给它就会出现"总余额 0"与逐行 877 分同屏矛盾，用户据此误判"号被跑光"。
  const ch = "sum-ch";
  const a1 = store.addAccount({ channel: ch, uid: "u-s1", name: "S1", token: "tk", refreshToken: "rt" });
  store.updateAccount(a1, { credits: 877 });
  eq(pool.poolSummary(ch).totalCredits, 877, "在线时两个口径相等");
  pool.coolAccountMs(a1, NOW + 3600000, "墙", { upstream: true });
  const s = pool.poolSummary(ch);
  eq(s.totalCredits, 0, "全池冷却后可用量为 0（这是路由打分的口径，不许改）");
  eq(s.pooledCredits, 877, "但全池总量必须同时给出来，否则界面自相矛盾");
  pool.releaseCool(a1);
}

console.log("[14] 热生效不变式：配置保存钩子与号池视图两条注入路径都在");
{
  const idx = fs.readFileSync(path.join(ROOT, "electron/backend/proxy/index.cjs"), "utf8");
  const main = fs.readFileSync(path.join(ROOT, "electron/main.cjs"), "utf8");
  // 只挂 poolView 的话，用户改完配置要等到号池页被刷新才生效；只挂保存钩子的话，
  // 任何绕过保存的路径（号池同步带回远端配置、手改 config.json）就永远不生效。两条都要在。
  ok((idx.match(/applyCoolPolicies\(settings\(\)\)/g) || []).length >= 2,
    "index.cjs 里 poolView 与 register 两条注入路径都在（漏一条 = 改了设置不生效）");
  ok(/proxy\.applyCoolPolicies\(config\.loadConfig\(\)\.proxy/.test(main),
    "主进程「配置已保存」钩子调用 applyCoolPolicies（保存即热生效，不重启）");
  ok(/cool-policy-reload-failed/.test(main), "热注入失败要落崩溃日志，不能静默 catch 掉");
  // 作用域放宽只在记账入口做一次，标准链与插件链共用同一开关（分叉是这类配置最常见的死法）
  const fwd = fs.readFileSync(path.join(ROOT, "electron/backend/localgw/forwarder.cjs"), "utf8");
  eq((fwd.match(/rateScopesWholeAccount/g) || []).length, 1, "forwarder 里该开关只判一处（两处各判迟早分叉）");
  // 渠道级判定的阻塞原因必须走结构化码，中文文案只用于展示
  const ap = fs.readFileSync(path.join(ROOT, "electron/backend/proxy/account-plan.cjs"), "utf8");
  ok(/"该渠道此模型共享冷却中": "channel_model_cooled"/.test(ap), "渠道级阻塞原因有结构化码");
  ok(!/reason === "该渠道此模型共享冷却中"/.test(fwd + ap), "判据不得拿中文文案做字符串相等比较");
}

console.log("[15] 纪律：本轮动过的全部文件里不得出现指向外部项目的字样");
{
  // 机制说明必须写成本项目自己的因果，而不是"某某项目这么做"。
  // 这类引用一旦留存，改代码的人就会去核对一个不在依赖里的外部项目，而不是去看这里的判据。
  // 扫描范围 = 本轮实际改动过的文件（自测脚本本身不在内：它必须留着这些词才拦得住违规）
  const targets = [
    "electron/backend/proxy/store.cjs",
    "electron/backend/proxy/pool.cjs",
    "electron/backend/proxy/account-plan.cjs",
    "electron/backend/proxy/classify.cjs",
    "electron/backend/proxy/index.cjs",
    "electron/backend/config.cjs",
    "electron/backend/localgw/forwarder.cjs",
    "electron/backend/localgw/route-assist.cjs",
    "electron/backend/localgw/retry-policy.cjs",
    "electron/backend/localgw/server.cjs",
    "electron/backend/localgw/standard/executor.cjs",
    "electron/backend/localgw/usagehook.cjs",
    "electron/main.cjs",
    "src/types/index.ts",
    "src/api/ipc.ts",
    "src/api/mock.ts",
    "src/components/config/ConfigProxySection.vue",
    "src/views/proxy/ProxyAgentsView.vue",
  ];
  const re = /Agent2API|Agent2Providers|Agent2api|示例项目|参考项目|参考实现|示例反代|示例接入/;
  const dirty = [];
  for (const rel of targets) {
    fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/).forEach((l, i) => {
      if (re.test(l)) dirty.push(`${rel}:${i + 1}`);
    });
  }
  eq(dirty.length, 0, `${targets.length} 个文件均已无外部项目指向（残留 ${dirty.length} 处：${dirty.join(", ")}）`);
}

console.log(failed ? `\nFAIL ${pass} passed, ${failed} failed` : `\nPASS ${pass}/${pass + failed}`);
if (failed) { for (const f of fails) console.log("  ! " + f); process.exitCode = 1; }
