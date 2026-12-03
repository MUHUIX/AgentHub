/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-03
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *      此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// Codex 适配器「模型归属」口径自测（合成 fixture，不碰真实 ~/.codex）。
// 运行：node scripts/test-codex-adapter-model.cjs （或经 run-all-tests.cjs 用 Electron 跑）
//
// 守的口径（改坏任何一条都会让总量归错模型，而不是简单报错）：
//   1. session_meta.base_instructions.provenance.model 是 Codex 内置 base prompt 的来源戳，
//      恒等于 config 默认 slug（如 gpt-5.6-luna），**绝不能**当作会话实际模型；
//   2. 权威模型取 turn_context.model（逐轮），回退 world_state / thread_settings；
//   3. 会话中途换模型时，每条 token_count 按「当时」的模型分别归属；
//   4. provenance 默认名在输出里必须 0 命中。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// adapter-zcode 顶层 require("node:sqlite")，但只在其自身 extract 里用 DatabaseSync；
// 本测试只走 codex 解析（不触达 zcode 库），故普通 node 缺 sqlite 时安全打桩。
try { require("node:sqlite"); }
catch {
  const Module = require("node:module");
  const orig = Module._load;
  Module._load = function (request) {
    if (request === "node:sqlite") return { DatabaseSync: function () { throw new Error("sqlite stubbed"); } };
    return orig.apply(this, arguments);
  };
}

const adapter = require("../electron/backend/adapter-codex.cjs");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ah-codex-test-"));
const SESS = path.join(TMP, "sessions", "2026", "12", "03");
fs.mkdirSync(SESS, { recursive: true });

const UUID = "01a239ca-e1ed-7ca3-b85a-eac062a1f950";
const PROV = "gpt-5.6-luna"; // provenance 默认名——绝不能出现在结果里

// 合成一段真实形状的事件流：provenance 是 luna，但每轮 turn_context 分别是 6.1-sol / 5.6-sol。
const lines = [
  { type: "session_meta", timestamp: "2026-12-03T02:45:27.302Z", ordinal: 0,
    payload: { id: UUID, model_provider: "croli",
      base_instructions: { text: "You are Codex…", provenance: { model: PROV } } } },
  { type: "world_state", timestamp: "2026-12-03T02:47:09.027Z", ordinal: 4,
    payload: { full: true, state: { collaboration_mode: { mode: "default", model: "gpt-6.1-sol" } } } },
  { type: "turn_context", timestamp: "2026-12-03T02:47:09.039Z", ordinal: 5,
    payload: { turn_id: "t1", model: "gpt-6.1-sol", effort: "ultra" } },
  { type: "event_msg", timestamp: "2026-12-03T02:47:27.266Z", ordinal: 14,
    payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, output_tokens: 10, reasoning_output_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, total_tokens: 110 } } } },
  // 会话中途切模型：
  { type: "turn_context", timestamp: "2026-12-03T02:50:00.000Z", ordinal: 20,
    payload: { turn_id: "t2", model: "gpt-5.6-sol", effort: "medium" } },
  { type: "event_msg", timestamp: "2026-12-03T02:50:20.000Z", ordinal: 21,
    payload: { type: "token_count", info: { last_token_usage: { input_tokens: 200, output_tokens: 20, reasoning_output_tokens: 0, cached_input_tokens: 50, cache_write_input_tokens: 0, total_tokens: 220 } } } },
];
fs.writeFileSync(path.join(SESS, `rollout-2026-12-03T10-45-27-${UUID}.jsonl`),
  lines.map((o) => JSON.stringify(o)).join("\n"), "utf8");

let pass = 0, failed = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log("  \u2713 " + name); }
  else { failed++; console.log("  \u2717 " + name + (extra ? "  → " + extra : "")); }
}

const recs = adapter.extract(TMP, "testdev", "testdev", 0);
const by = {};
for (const r of recs) { by[r.modelId] = (by[r.modelId] || 0) + (r.inputTokens + r.outputTokens); }
const models = Object.keys(by).sort();

console.log("records:", recs.length, "| model buckets:", models.join(", ") || "(none)");

ok(recs.length === 2, "两条 token_count 各成一记录", "got " + recs.length);
ok(!models.some((m) => m.includes("luna")), "provenance 默认名 gpt-5.6-luna 被完全忽略", JSON.stringify(models));
ok(by["gpt-6.1-sol"] === 110, "第 1 轮归到 gpt-6.1-sol（110 token）", "got " + by["gpt-6.1-sol"]);
ok(by["gpt-5.6-sol"] === 220, "第 2 轮（中途切换）归到 gpt-5.6-sol（220 token）", "got " + by["gpt-5.6-sol"]);
const total = recs.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0);
ok(total === 330, "总量按模型正确拆分且不重复", "got " + total);
ok(recs.every((r) => r.sessionId === UUID), "sessionId 仍取 payload.id 不受影响");

// 回归：无 turn_context / 无 world_state 的旧式 rollout（只有 provenance）→ 应 unknown，不得冒充默认 slug
const TMP2 = fs.mkdtempSync(path.join(os.tmpdir(), "ah-codex-test2-"));
const S2 = path.join(TMP2, "sessions", "2026", "01", "01");
fs.mkdirSync(S2, { recursive: true });
const LINES2 = [
  { type: "session_meta", timestamp: "2026-01-01T00:00:00.000Z", ordinal: 0,
    payload: { id: UUID, base_instructions: { provenance: { model: PROV } } } },
  { type: "event_msg", timestamp: "2026-01-01T00:00:10.000Z", ordinal: 1,
    payload: { type: "token_count", info: { last_token_usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } } },
];
fs.writeFileSync(path.join(S2, `rollout-x-${UUID}.jsonl`),
  LINES2.map((o) => JSON.stringify(o)).join("\n"), "utf8");
const recs2 = adapter.extract(TMP2, "d2", "d2", 0);
ok(recs2.length === 1 && recs2[0].modelId === "unknown",
  "缺权威字段时落 unknown 而非 provenance 默认名", JSON.stringify(recs2.map((r) => r.modelId)));

fs.rmSync(TMP, { recursive: true, force: true });
fs.rmSync(TMP2, { recursive: true, force: true });

console.log(`\ncodex-adapter-model: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
