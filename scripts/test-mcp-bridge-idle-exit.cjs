/**
 * MCP 桥空闲看门狗自测：桌面端没了就自行退出，别锁着安装目录
 * 运行：node scripts/test-mcp-bridge-idle-exit.cjs
 * 纯本地：临时 runtime 文件 + 真实桥子进程，不启动 AgentHub。
 *
 * 背景：桌面端退出后会删除 memory-runtime.json，桥已经没有可服务的对象，却仍以
 * AgentHub.exe 的镜像常驻。Windows 不允许删除/替换正在运行的 exe，于是自动更新时
 * NSIS 卸载旧文件失败（"Failed to uninstall old application files … : 2"），
 * 用户只能手动去任务管理器结束进程。看门狗让桥在「runtime 连续缺失超过阈值」或
 * 「父进程已退出」时自行退出。
 */
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const BRIDGE = path.join(__dirname, "..", "tools", "mcp-memory-server.cjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ah-mcp-idle-"));
const RUNTIME = path.join(TMP, "memory-runtime.json");

let pass = 0;
let failed = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log(`  \u2713 ${name}`); }
  else { failed++; console.log(`  \u2717 ${name}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeRuntime() {
  fs.writeFileSync(RUNTIME, JSON.stringify({ port: 1, token: "t", pid: process.pid, startedAt: Date.now() }));
}

function startBridge(env = {}) {
  const child = spawn(process.execPath, [BRIDGE], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      AGENTHUB_MEMORY_RUNTIME: RUNTIME,
      AGENTHUB_BRIDGE_IDLE_EXIT_MS: "300",
      AGENTHUB_BRIDGE_IDLE_CHECK_MS: "100",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rec = { child, stderr: "" };
  child.stderr.on("data", (c) => { rec.stderr += c; });
  return rec;
}

/** 等子进程退出；返回 { exited, code } */
function waitExit(child, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ exited: false }), ms);
    child.once("exit", (code) => { clearTimeout(t); resolve({ exited: true, code }); });
  });
}

(async () => {
  try {
    // ① runtime 在：看门狗不得误杀
    writeRuntime();
    const a = startBridge();
    const alive = await waitExit(a.child, 1200);
    ok(alive.exited === false, "runtime 可用时桥保持存活（不误杀）");
    a.child.kill();

    // ② runtime 消失：阈值后自行退出，退出码 0
    writeRuntime();
    const b = startBridge();
    await sleep(300); // 先让它看到一个健康的 runtime
    fs.rmSync(RUNTIME, { force: true });
    const gone = await waitExit(b.child, 6000);
    ok(gone.exited === true, "runtime 消失后桥自行退出");
    ok(gone.code === 0, `退出码为 0（实得 ${gone.code}）`);

    // ③ 显式关闭看门狗：同样的场景下进程应继续存活
    writeRuntime();
    const c = startBridge({ AGENTHUB_BRIDGE_IDLE_EXIT_MS: "0" });
    await sleep(300);
    fs.rmSync(RUNTIME, { force: true });
    const still = await waitExit(c.child, 1500);
    ok(still.exited === false, "AGENTHUB_BRIDGE_IDLE_EXIT_MS=0 时看门狗关闭，桥不退出");
    c.child.kill();

    // ④ stdin 关闭（宿主结束对端管道）：桥应立即退出，不等 runtime 超时
    //    ——这是 DSH 等宿主会话退出后桥成孤儿常驻的正解；Windows 镜像进程收不到
    //    stdin end 的极端情况由看门狗周期兜底（见 ⑤）
    writeRuntime();
    const d = startBridge({ AGENTHUB_BRIDGE_IDLE_EXIT_MS: "60000", AGENTHUB_BRIDGE_IDLE_CHECK_MS: "5000" });
    await sleep(300); // 先确认活着（排除 spawn 即死的假绿）
    ok(d.child.exitCode === null && !d.child.killed, "④ 前置：stdin 未关时桥在跑");
    d.child.stdin.end(); // 模拟宿主关闭 stdin
    const std = await waitExit(d.child, 5000);
    ok(std.exited === true, "stdin 关闭后桥自行退出");
    ok(std.code === 0, `stdin 关闭退出码为 0（实得 ${std.code}）`);

    // ⑤ stdin 写端被外部进程关闭：桥收到 end → 退出，且即便看门狗处于极长阈值也能退
    //    （覆盖「runtime 文件还在、看门狗永不触发」的原孤儿常驻场景）
    writeRuntime();
    const e2 = startBridge({ AGENTHUB_BRIDGE_IDLE_EXIT_MS: "600000", AGENTHUB_BRIDGE_IDLE_CHECK_MS: "1000" });
    await sleep(200);
    // 用 OS 级手段关闭子进程 stdin 读端：先 kill 我们这边的写端管道，再等
    try { e2.child.stdin.destroy(); } catch { /* 已断开 */ }
    const ext = await waitExit(e2.child, 8000);
    ok(ext.exited === true, "stdin 管道被销毁后桥自行退出（runtime 仍在也不赖着）");
  } catch (e) {
    failed++;
    console.log(`  \u2717 运行异常：${e && e.message}`);
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  console.log(`\n${pass} 通过 / ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();
