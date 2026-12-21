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
// 玻尔·科学空间（bohr）用量适配器口径自测（沙箱临时库，不碰真实 ~/.bohrium）。
// 运行：node scripts/test-bohr-adapter.cjs（或经 run-all-tests.cjs 用 Electron 跑）
//
// 守的几条口径（改坏任何一条都会让总量/模型归属失真，而不是简单报错）：
//   1. session/title-llm-request 的 route 是标题生成模型（model=title），绝不能当会话路由；
//   2. 路由按 seq 逐条生效：每条 model/call-end 取「它之前最近的一条路由」，
//      会话中途切模型时历史调用仍归当时模型；
//   3. 无路由事件回退 provider=scix / model=unknown；缺失 usage 字段按 0；
//   4. input 含 cacheRead（玻尔 inputTokens 不含缓存读），id 幂等；
//   5. since 锚点按本地日宽松回扫（日 ≥ since 前一天）。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ah-bohr-test-"));
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;

const adapter = require("../electron/backend/adapter-bohr.cjs");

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

const BOHR_DIR = path.join(TMP, ".bohrium");
const DB_FILE = path.join(BOHR_DIR, "brain.db");

const T0 = new Date(2026, 11, 21, 12, 0, 0).getTime(); // 2026-12-21 12:00 本地时间
const DAY1_START = new Date(2026, 11, 21).getTime();
const T_NEXT = new Date(2026, 11, 22, 0, 30, 0).getTime(); // 2026-12-22 00:30
const DAY2_START = new Date(2026, 11, 22).getTime();

/** 与真实 brain.db 同构的最小库（只建适配器读的 events 表，STRICT 表同样支持） */
function buildDb() {
  fs.mkdirSync(BOHR_DIR, { recursive: true });
  const db = new DatabaseSync(DB_FILE);
  db.exec("CREATE TABLE events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, seq))");
  const insert = db.prepare("INSERT INTO events (session_id, seq, run_id, type, data) VALUES (?,?,?,?,?)");
  const ev = (session, seq, type, data) => insert.run(session, seq, "run-1", type, JSON.stringify({ type, seq, time: data.time, data: data.data ?? data }));
  const callEnd = (session, seq, time, callId, usage) => ev(session, seq, "model/call-end", { time, data: { callId, status: "completed", usage } });

  // 会话 A：正常首轮 + 标题生成请求（route.model=title 绝不能污染会话）+ 后续 call-end
  ev("sess_a", 1, "model/selection", { time: T0 - 1000, data: { provider: "scix", model: "dsflash-high", reasoningEffort: "max" } });
  ev("sess_a", 10, "request/header", { time: T0 - 500, data: { header: { config: { provider: "scix", model: "dsflash-high" } } } });
  callEnd("sess_a", 11, T0, "call-a1", { inputTokens: 100, outputTokens: 20, totalTokens: 420, cacheReadTokens: 300 });
  ev("sess_a", 12, "session/title-llm-request", { time: T0 + 100, data: { route: { provider: "scix", model: "title" }, titleProvider: "session-title-first-prompt-llm" } });
  callEnd("sess_a", 13, T0 + 2000, "call-a2", { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 0 });

  // 会话 B：中途切模型 → 两条 call-end 分别归当时的模型
  ev("sess_b", 1, "model/selection", { time: T0, data: { provider: "scix", model: "kimi-k3" } });
  callEnd("sess_b", 2, T0 + 10, "call-b1", { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 0 });
  ev("sess_b", 5, "model/selection", { time: T0 + 20, data: { provider: "scix", model: "dsflash-high" } });
  callEnd("sess_b", 6, T0 + 30, "call-b2", { inputTokens: 200, outputTokens: 20, totalTokens: 270, cacheReadTokens: 50 });

  // 会话 C：完全没有路由事件 + 跨天 → 回退 scix/unknown，按本地日分桶
  callEnd("sess_c", 1, T0, "call-c1", { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 });
  callEnd("sess_c", 2, T_NEXT, "call-c2", { inputTokens: 2, outputTokens: 2, totalTokens: 4, cacheReadTokens: 0 });

  // 会话 D：request/context 路由；零用量 / 缺 totalTokens / 缺字段的行过滤或按 0
  ev("sess_d", 1, "request/context", { time: T0, data: { provider: "scix", model: "gpt-5.4", contextWindow: 1000000 } });
  callEnd("sess_d", 2, T0 + 1, "call-d0", { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 });
  ev("sess_d", 3, "model/call-end", { time: T0 + 2, data: { callId: "call-dx", usage: { inputTokens: 9, outputTokens: 9 } } }); // 无 totalTokens：SQL 直接排除
  callEnd("sess_d", 4, T0 + 3, "call-d1", { inputTokens: 5, totalTokens: 6 }); // output/cacheRead 缺失按 0

  // 会话 E：request/header 路由（无 model/selection）
  ev("sess_e", 1, "request/header", { time: T0, data: { header: { config: { provider: "scix", model: "kimi-k3" } } } });
  callEnd("sess_e", 2, T0 + 1, "call-e1", { inputTokens: 7, outputTokens: 3, totalTokens: 10, cacheReadTokens: 0 });

  db.close();
}

buildDb();

console.log("玻尔·科学空间适配器口径自测");
ok(adapter.detect() === BOHR_DIR, "detect 命中沙箱 ~/.bohrium");
ok(adapter.validate(BOHR_DIR) === true, "validate 识别 brain.db");
ok(adapter.getDeviceId(BOHR_DIR) === null, "无安装指纹文件时 getDeviceId 返回 null");

fs.writeFileSync(path.join(BOHR_DIR, "scix-ssh-bundled-install.sha256"), "abcdef0123456789deadbeef\n", "utf8");
ok(adapter.getDeviceId(BOHR_DIR) === "abcdef0123456789", "getDeviceId 取安装指纹前 16 位");

const recs = adapter.extract(BOHR_DIR, "dev1", "测试机", 0);
ok(recs.length === 7, `按 会话×日×provider×model 聚合为 7 桶（实际 ${recs.length}）`);
ok(!recs.some((r) => r.modelId === "title"), "标题生成请求不进记录、不污染会话模型");

const byId = Object.fromEntries(recs.map((r) => [r.id, r]));
const a = byId["dev1:bohr:sess_a:2026-12-21:scix:dsflash-high"];
ok(!!a, "会话 A 归到真实模型 dsflash-high（不被 title 覆盖）");
ok(a && a.inputTokens === 410 && a.outputTokens === 25 && a.cacheReadTokens === 300, "会话 A：input 并入 cacheRead（110+300=410）");
ok(a && a.providerId === "玻尔科学", "未命中的供应商归渠道名「玻尔科学」，不显示未知供应商:scix");
ok(a && a.startedAt === DAY1_START && a.sessionId === "sess_a" && a.status === "success", "会话 A：按本地日归一到 0 点、会话号与状态正确");

const bKimi = byId["dev1:bohr:sess_b:2026-12-21:scix:kimi-k3"];
const bDs = byId["dev1:bohr:sess_b:2026-12-21:scix:dsflash-high"];
ok(!!bKimi && !!bDs, "会话 B 中途切模型：切前/切后的调用各归各的模型");
ok(bKimi && bKimi.inputTokens === 100 && bKimi.outputTokens === 10, "切前调用归 kimi-k3（input 100 / output 10）");
ok(bKimi && bKimi.providerId === "Moonshot", "kimi-k3 仍走模型前缀推断为 Moonshot");
ok(bDs && bDs.inputTokens === 250 && bDs.outputTokens === 20 && bDs.cacheReadTokens === 50, "切后调用归 dsflash-high（input 200+50=250 / output 20）");

const c1 = byId["dev1:bohr:sess_c:2026-12-21:scix:unknown"];
const c2 = byId["dev1:bohr:sess_c:2026-12-22:scix:unknown"];
ok(!!c1 && !!c2, "无路由事件回退 scix/unknown，跨天各成一桶");
ok(c1 && c1.startedAt === DAY1_START && c2 && c2.startedAt === DAY2_START, "跨天桶的 startedAt 分别为两天本地 0 点");

const d = byId["dev1:bohr:sess_d:2026-12-21:scix:gpt-5.4"];
ok(!!d, "request/context 路由生效；零用量与缺 totalTokens 的行不入库");
ok(d && d.inputTokens === 5 && d.outputTokens === 0 && d.cacheReadTokens === 0, "usage 缺失字段按 0");
ok(d && d.providerId === "OpenAI", "gpt 前缀模型走模型前缀推断为 OpenAI");
ok(!!byId["dev1:bohr:sess_e:2026-12-21:scix:kimi-k3"], "request/header 路由生效（无 model/selection 的会话）");

const again = adapter.extract(BOHR_DIR, "dev1", "测试机", 0);
ok(JSON.stringify(again.map((r) => r.id).sort()) === JSON.stringify(recs.map((r) => r.id).sort()), "重复抽取 id 集合一致（幂等）");

// since 语义：日 ≥ since 前一天宽松回扫。since=12-23 → minDay=12-22 → 只剩 12-22 的桶
const sinceLater = adapter.extract(BOHR_DIR, "dev1", "测试机", new Date(2026, 11, 23, 12, 0, 0).getTime());
ok(sinceLater.length === 1 && sinceLater[0].id === "dev1:bohr:sess_c:2026-12-22:scix:unknown", "since 锚点按本地日宽松回扫");

// 库缺失：抛出可读错误，由 sync 层记日志跳过
const missingDir = path.join(TMP, "not-exists");
ok(adapter.detect() === BOHR_DIR, "detect 只认默认 ~/.bohrium，不认任意目录");
let threw = false;
try {
  adapter.extract(missingDir, "dev1", "测试机", 0);
} catch (e) {
  threw = /未找到玻尔·科学空间数据/.test(e.message);
}
ok(threw, "库缺失时 extract 报可读错误");

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
