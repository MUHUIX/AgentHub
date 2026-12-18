"use strict";
// 小浣熊数据目录探测自测：新版 ~/.office-raccoon/agent 优先，旧版空壳 ~/.box-agent 不得遮蔽
// 运行：node scripts/test-raccoon-usage-dirs.cjs

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ah-raccoon-dirs-"));
const HOME = path.join(TMP, "home");
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
fs.mkdirSync(HOME, { recursive: true });

const adapter = require("../electron/backend/adapter-raccoon.cjs");
const NEW_DIR = path.join(HOME, ".office-raccoon", "agent");
const OLD_DIR = path.join(HOME, ".box-agent");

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

function resetHome() {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
}

function addSession(root, sessionId, model, prompt, completion) {
  const dir = path.join(root, "sessions", sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const t0 = 1797557500000;
  const rows = [
    { type: "request/header", time: t0, data: { turn: 1, step: 1, header: { config: { model } } } },
    {
      type: "assistant/message",
      time: t0 + 1200,
      data: {
        turn: 1,
        step: 1,
        message: { usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } },
      },
    },
  ];
  fs.writeFileSync(path.join(dir, "session.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

try {
  // 1. 新版目录有会话，旧版仅存在空壳目录（本次修复的根因场景）
  resetHome();
  fs.mkdirSync(OLD_DIR, { recursive: true });
  addSession(NEW_DIR, "s-new", "sn-deepseek-v4-1-flash", 100, 20);
  ok(adapter.detect() === NEW_DIR, "旧版空壳 ~/.box-agent 存在时仍能探测到新版 ~/.office-raccoon/agent");
  ok(adapter.validate(NEW_DIR) === true, "新版目录 validate 通过");
  const recsNew = adapter.extract(NEW_DIR, "dev-test", "test-pc", 0);
  ok(recsNew.length === 1, "新版 session.jsonl 抽取 1 条记录");
  ok(recsNew[0] && recsNew[0].inputTokens === 100 && recsNew[0].outputTokens === 20, "新版记录 token 配对正确");

  // 2. 仅旧版目录有会话：向后兼容
  resetHome();
  addSession(OLD_DIR, "s-old", "sn-sensenova-6-9-flash", 50, 10);
  ok(adapter.detect() === OLD_DIR, "仅旧版目录有会话时回退到 ~/.box-agent");
  ok(adapter.extract(OLD_DIR, "dev-test", "test-pc", 0).length === 1, "旧版 session.jsonl 抽取正常");

  // 3. 两版都有会话：新版优先
  resetHome();
  addSession(OLD_DIR, "s-old", "sn-sensenova-6-9-flash", 50, 10);
  addSession(NEW_DIR, "s-new", "sn-deepseek-v4-1-flash", 100, 20);
  ok(adapter.detect() === NEW_DIR, "两版目录都有会话时优先新版");

  // 4. 新版目录已建但尚未产生会话，旧版有历史会话：选有数据的旧版
  resetHome();
  fs.mkdirSync(NEW_DIR, { recursive: true });
  addSession(OLD_DIR, "s-old", "sn-sensenova-6-9-flash", 50, 10);
  ok(adapter.detect() === OLD_DIR, "新版目录没有 sessions 时使用旧版有数据的目录");

  // 5. 只有新版空目录：可探测但不通过 validate
  resetHome();
  fs.mkdirSync(NEW_DIR, { recursive: true });
  ok(adapter.detect() === NEW_DIR, "仅新版空目录时 detect 仍返回该路径");
  ok(adapter.validate(NEW_DIR) === false, "无 sessions 时 validate 为 false");

  // 6. 两个目录都不存在
  resetHome();
  ok(adapter.detect() === null, "两版目录都不存在时返回 null");
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "OK" : "FAIL"} 小浣熊数据目录探测自测：${pass} 项通过，${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
