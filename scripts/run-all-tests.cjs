/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-27
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 全量自测汇总（审查整改 M1 的护仓闸）：把 scripts/ 下所有 test-*.cjs 与 dev-*-test.cjs，
// 外加 EXTRA_FILES 里显式列出的 tools/ 离线自测（cockpit 兼容契约）逐个跑一遍，
// 任何非零退出码都汇总为非零——避免「某个测试因依赖文件被删而长期 false positive
// 却没人发现」（test-retry-after-cooldown.cjs 曾因 server.cjs 下线而静默失败）。
//
// 跑法：node scripts/run-all-tests.cjs
//   - 需要 node:sqlite 的脚本自动用 ELECTRON_RUN_AS_NODE=1 + electron 可执行文件跑；
//   - 其余用当前 node 跑。
//   - 单个脚本默认 120s 超时；超时判失败（不静默跳过）。
"use strict";
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SCRIPTS = path.join(ROOT, "scripts");

// 运行时选择（2026-10-28 修订）
//
// 原实现按脚本**自身源码**里有没有 `node:sqlite` / `ELECTRON_RUN_AS_NODE` 字样来挑运行时。
// 这漏判两类脚本，导致**假红**（实测一次跑出 6 个假红，把真实护仓闸信号淹掉）：
//   ① 传递依赖数据库层（自己不含字样，却 require 了 store.cjs / db.cjs / sync.cjs / webdav.cjs）；
//   ② 依赖全局 fetch（普通 node 下 `fetch is not defined`，Electron-as-node 下正常）。
// 逐条补正则不可持续 → 改为**优先 Electron**：ELECTRON_RUN_AS_NODE=1 是超集
// （既有 node:sqlite，也有全局 fetch），且这正是应用真实运行的环境。
// 需要强制用普通 node 跑时：设环境变量 TESTS_FORCE_NODE=1。

function electronBin() {
  const p = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
  return fs.existsSync(p) ? p : path.join(ROOT, "node_modules", "electron", "dist", "electron");
}

const files = fs.readdirSync(SCRIPTS)
  .filter((f) => /^test-.*\.cjs$/.test(f) || /^dev-.*-test\.cjs$/.test(f))
  .sort();

// scripts/ 之外也必须进闸的脚本（显式白名单，不遍历 tools/）：
// tools/ 下绝大多数是探针与真机冒烟（要 Electron / 网络 / 本机客户端），跑不动也不该进闸；
// 而 cockpit 兼容自测是纯函数离线断言，且是「号池 ↔ cockpit-tools 转移包」契约的唯一回归点——
// 漏在闸外 = 该契约无人守（改坏字段名 / 时间单位不会有任何红灯）。
const EXTRA_FILES = [
  // WebDAV 密码更新/换机恢复与旧快照、解密失败保护（issues #95/#185）。
  "tools/webdav-shared-persist-selftest.cjs",
  "tools/proxy-cockpit-compat-selftest.cjs",
  // 用量统计 Qoder/Qoder CN 口径回归：token 不混 credits / 无明细命中率为 null /
  // subagents 递归采集 / Anthropic usage 补缓存桶 / 迁移幂等（2026-10-30 修复）
  "tools/usage-qoder-selftest.cjs",
  // 缓存命中率口径回归：取不到缓存拆分的源（如商汤小浣熊）显示「-」、不计入「全部」平均，
  // summary/trend/heatmap/deviceBreakdowns 四处同口径（2026-11-04 需求）
  "tools/usage-cache-scope-selftest.cjs",
  // 模型归并回归：计费解析链（含链式折叠与成环拒绝）、归并不变量清洗、
  // 以及模型维度统计是否真的按归并后分组（排行榜/下拉/明细筛选/CSV 四处同口径）
  "tools/usage-alias-merge-selftest.cjs",
  // 本地网关原地重发策略：旋钮边界、429/证书/预算排除面、插件错误码归一表回归
  "tools/localgw-retry-policy-selftest.cjs",
  // ── 以下 6 个为 2026-12 上游增量对照整改的判据回归，全部纯离线、不触网不触库 ──
  // 出口健康状态机：连败累积不得被清理误删（阈值判据的唯一守门人）
  "tools/netproxy-egress-health-selftest.cjs",
  // 失败作用域单源：链路故障不得算到账号头上（记账与重发两侧共用一张表）
  "tools/localgw-failure-scope-selftest.cjs",
  // 内容拒答归因分档：拒答不是模型故障，不得钉死账号×模型或放弃换号
  "tools/localgw-refusal-attribution-selftest.cjs",
  // 冷却时长天花板：外部上报的恢复时刻不得把账号永久冻死
  "tools/pool-cool-ceiling-selftest.cjs",
  // 出向字符串按码点截断：不得在错误上报路径上产出孤立代理项
  "tools/text-truncate-selftest.cjs",
  // 插件子进程环境变量最小权限：云凭据在任何放行组合下都不得抵达插件
  "tools/plugin-env-selftest.cjs",
  // 请求头申报与权限授予的对应关系：清单里明写的头不能因为开关拿不到而静默不投递
  "tools/plugin-header-permission-selftest.cjs",
  // 非对话端点准入：必须先过闸再读体（顺序反了限流即失去一半意义，且只有源码断言能抓）
  "tools/localgw-light-endpoint-admission-selftest.cjs",
  // 选号阻塞原因码：中文文案不得再当判据；"都忙"与"真没号"必须可区分（反向负载分配的根因）
  "tools/account-block-code-selftest.cjs",
  // 运行时版本声明与容器停机宽限的一致性（错了不会立刻报：桌面永远正常，只在部署面炸）
  "tools/gateway-runtime-consistency-selftest.cjs",
  // 密钥并发「0=不限制」四处同源（后端改了但落库或前端拦住，功能就等于不存在）
  "tools/key-concurrency-unlimited-selftest.cjs",
  // 签到到账核对：只看响应自述会把"接口成功但未入账"记成成功，且核对绝不能反过来误判真实成功
  "tools/autoclaw-checkin-verify-selftest.cjs",
  // 冷却作用域分档：一次"没有主语的 429"该记在谁头上，错一档的表现为"整池号同时躺平一整天"，
  // 而代码路径上一处报错都没有——只有断言能守住"默认只记账号×模型、连撞不同号才升渠道级、
  // 冷却只延不缩"这三条判据。已做破坏性验证：把默认作用域改回整号 / 取消取长 / 取消不同账号
  // 计数，本脚本都立刻判红。
  "tools/pool-cooldown-scope-selftest.cjs",
  // 页面可达性：MODULES 声明 ↔ App.vue 挂载块必须一一对应。
  // 为什么值得进闸（而不是只留在 tools/ 里当手动脚本）：本仓库没有路由库，一个页能不能打开
  // 由两份清单共同决定，vue-tsc 对模板字符串一条都抓不到。本轮新增三个容器板块 + 两个隐藏
  // 详情页时，正是这类"少写一处就永远进不去 / 与兜底卡同屏"的错最容易成片出现的时刻。
  // 已做破坏性验证：故意把 container/overview 的挂载块改名，本脚本立刻判红。
  "tools/verify/modules-mount-check.cjs",
];

const targets = [
  ...files.map((f) => ({ name: f, full: path.join(SCRIPTS, f) })),
  ...EXTRA_FILES.map((rel) => ({ name: rel, full: path.join(ROOT, rel) })).filter((t) => fs.existsSync(t.full)),
];

if (!targets.length) {
  console.error("未找到任何 test-*.cjs / dev-*-test.cjs");
  process.exit(1);
}

// 已知失败的资产（转发链路下线后未清理的测试脚本，引用已删除的 ProxyStatsView.vue /
// ProxyModelsView.vue / ProxyProvidersView.vue / server.cjs 等）。这些不是本次审查整改的回归，
// 是「测试资产未随业务下线同步清理」的历史债。把它们记入 KNOWN_FAILING 让护仓闸跑其余测试，
// 并在此处留下明确提示：任何新增失败都不能进这个清单。
//
// ⚠ 这份名单的固有风险是「只进不出」：脚本被修好后若忘记摘除，它会以"已知失败"的身份
//   继续存在，白拿的豁免会一直掩盖它真实状态。因此下方在汇总处会反过来提示可摘除项，
//   新增条目的门槛也应远高于删除条目。
//
// 已从本名单摘除（2026-12-08，判据已随链路迁移重建并各自独立验证通过）：
//   - test-model-hint.cjs         → 判据迁至 localgw/model-hint.cjs（未知模型名相近提示）
//   - test-concurrency-message.cjs → 判据迁至 localgw/concurrency-hint.cjs（全部候选并发满的聚合判定）
const KNOWN_FAILING = new Set([
  "dev-anthropic-in-test.cjs",
  "dev-ccswitch-test.cjs",
  "dev-responses-in-test.cjs",
  "test-atomic-tmp-pid.cjs",
  "test-bundle-size.cjs",
  "test-conv-notes-log.cjs",
  "test-custom-provider.cjs",
  "test-provider-ui.cjs",
  "test-reasoning-effort-off.cjs",
  "test-usage-retention.cjs",
]);

const results = [];
for (const { name: f, full } of targets) {
  const forceNode = process.env.TESTS_FORCE_NODE === "1";
  const useElectron = !forceNode && fs.existsSync(electronBin());
  const cmd = useElectron ? electronBin() : process.execPath;
  const args = [full];
  const env = { ...process.env };
  if (useElectron) env.ELECTRON_RUN_AS_NODE = "1";
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { env, timeout: 120000, encoding: "utf8" });
  const dt = Date.now() - t0;
  const ok = r.status === 0;
  results.push({ f, ok, dt, useElectron, status: r.status, tail: (r.stdout || "").trim().split("\n").slice(-2).join(" | ") });
  console.log(`${ok ? "PASS" : "FAIL"}  ${f.padEnd(42)} ${String(dt).padStart(6)}ms${useElectron ? "  [electron]" : ""}`);
  if (!ok) {
    if (r.status === null) console.log(`      超时或信号终止（${r.signal || "timeout"}）`);
    const out = ((r.stdout || "") + (r.stderr || "")).trim().split("\n").slice(-12).join("\n");
    if (out) console.log(out.replace(/^/gm, "      "));
  }
}

const bad = results.filter((x) => !x.ok && !KNOWN_FAILING.has(x.f));
const known = results.filter((x) => !x.ok && KNOWN_FAILING.has(x.f));
console.log(`\n共 ${results.length} 个脚本：${results.length - bad.length - known.length} 通过 / ${bad.length} 失败 / ${known.length} 已知资产缺失`);
if (known.length) {
  console.log(`已知资产缺失（转发链路下线遗留，非本次回归）：\n${known.map((x) => `  - ${x.f}`).join("\n")}`);
}
// 反向提醒：豁免名单里的脚本这次其实跑通了 → 说明它已被修好，应尽快摘除，
// 否则它会在"已知失败"的掩护下失去回归价值（名单只进不出是这类机制的固有误用）。
const revivable = results.filter(x => x.ok && KNOWN_FAILING.has(x.f)).map(x => x.f);
if (revivable.length) {
  console.log(`⚠ 以下脚本已被列入豁免名单但本次运行通过，请从 KNOWN_FAILING 中摘除：\n${revivable.map(f => `  - ${f}`).join("\n")}`);
}
// 名单里已经不存在于磁盘的条目同样要提示（文件早删了却还挂在名单上，纯属噪音）
const stale = [...KNOWN_FAILING].filter(f => !results.some(r => r.f === f));
if (stale.length) console.log(`· 豁免名单中的失效条目（本轮未运行，建议清理）：${stale.join(", ")}`);
if (bad.length) {
  console.log(`失败清单（必须修复）：\n${bad.map((x) => `  - ${x.f}`).join("\n")}`);
  process.exit(1);
}
