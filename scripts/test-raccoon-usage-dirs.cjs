/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-21
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 小浣熊数据目录探测自测：新版 ~/.office-raccoon/agent 优先，旧版空壳 ~/.box-agent 不得遮蔽；
// 新版首启建出的空 sessions 目录同样不得遮蔽旧版已产生的历史会话。
// 运行：node scripts/test-raccoon-usage-dirs.cjs

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ah-raccoon-dirs-"));
const HOME = path.join(TMP, "home");
const APPDATA = path.join(TMP, "appdata");
const XDG = path.join(TMP, "xdg-config");
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.APPDATA = APPDATA;
process.env.XDG_CONFIG_HOME = XDG;
for (const dir of [HOME, APPDATA, XDG]) fs.mkdirSync(dir, { recursive: true });

let adapter;
try {
  adapter = require("../electron/backend/adapter-raccoon.cjs");
} catch (e) {
  fs.rmSync(TMP, { recursive: true, force: true });
  throw e;
}

const NEW_DIR = path.join(HOME, ".office-raccoon", "agent");
// 新版 Electron profile 布局：Windows 在 %APPDATA%，macOS 在 Application Support，Linux 在 XDG
const APP_NEW_DIR =
  process.platform === "win32"
    ? path.join(APPDATA, "office-raccoon", "agent")
    : process.platform === "darwin"
      ? path.join(HOME, "Library", "Application Support", "office-raccoon", "agent")
      : path.join(XDG, "office-raccoon", "agent");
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
  for (const dir of [HOME, APPDATA, XDG]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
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

  // 5. 新版客户端首启先建出空 sessions 目录、旧版仍有历史会话：空目录不得遮蔽旧版数据
  resetHome();
  fs.mkdirSync(path.join(NEW_DIR, "sessions"), { recursive: true });
  addSession(OLD_DIR, "s-old", "sn-sensenova-6-9-flash", 50, 10);
  ok(adapter.detect() === OLD_DIR, "新版空 sessions 目录不遮蔽旧版有会话的目录");
  const recsOld = adapter.extract(adapter.detect(), "dev-test", "test-pc", 0);
  ok(recsOld.length === 1 && recsOld[0].inputTokens === 50, "选中旧版目录后能抽取到历史记录");

  // 6. 新版 sessions 下只有无 session.jsonl 的空会话子目录：同样按无数据处理
  resetHome();
  fs.mkdirSync(path.join(NEW_DIR, "sessions", "empty-session"), { recursive: true });
  addSession(OLD_DIR, "s-old", "sn-sensenova-6-9-flash", 50, 10);
  ok(adapter.detect() === OLD_DIR, "新版 sessions 下无 session.jsonl 时仍使用旧版有数据的目录");

  // 7. 只有新版空目录：可探测但不通过 validate
  resetHome();
  fs.mkdirSync(NEW_DIR, { recursive: true });
  ok(adapter.detect() === NEW_DIR, "仅新版空目录时 detect 仍返回该路径");
  ok(adapter.validate(NEW_DIR) === false, "无 sessions 时 validate 为 false");

  // 8. 只有新版空 sessions 目录（尚无会话）：按优先级认，validate 为 true
  resetHome();
  fs.mkdirSync(path.join(NEW_DIR, "sessions"), { recursive: true });
  ok(adapter.detect() === NEW_DIR, "仅新版空 sessions 目录时 detect 返回新版路径");
  ok(adapter.validate(NEW_DIR) === true, "空 sessions 目录存在时 validate 为 true");

  // 9. 应用数据目录下的新版 profile（%APPDATA%/office-raccoon/agent 等）有会话、旧版为空壳：识别新根
  resetHome();
  fs.mkdirSync(OLD_DIR, { recursive: true });
  addSession(APP_NEW_DIR, "s-app", "sn-deepseek-v4-1-flash", 70, 14);
  ok(adapter.detect() === APP_NEW_DIR, "应用数据目录下的新版 agent 目录有会话时能被探测到");
  ok(adapter.extract(APP_NEW_DIR, "dev-test", "test-pc", 0).length === 1, "应用数据目录新版 session.jsonl 抽取正常");

  // 10. ~/.office-raccoon/agent 与应用数据目录新版 profile 都有会话：~/.office-raccoon/agent 优先
  resetHome();
  addSession(APP_NEW_DIR, "s-app", "sn-deepseek-v4-1-flash", 70, 14);
  addSession(NEW_DIR, "s-home", "sn-deepseek-v4-1-flash", 100, 20);
  ok(adapter.detect() === NEW_DIR, "两个新版根都有会话时优先 ~/.office-raccoon/agent");

  // 11. 只有旧版空 sessions 目录：按旧版路径认
  resetHome();
  fs.mkdirSync(path.join(OLD_DIR, "sessions"), { recursive: true });
  ok(adapter.detect() === OLD_DIR, "仅旧版空 sessions 目录时 detect 返回旧版路径");
  ok(adapter.validate(OLD_DIR) === true, "旧版空 sessions 目录 validate 为 true");

  // 12. 所有目录都不存在
  resetHome();
  ok(adapter.detect() === null, "两版目录都不存在时返回 null");
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "OK" : "FAIL"} 小浣熊数据目录探测自测：${pass} 项通过，${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
