#!/usr/bin/env node
/**
 * AgentHub · 记忆治理 CLI（本机手动触发）
 *
 * 用法：
 *   node tools/memory-governance-cli.cjs status  [--root <记忆目录>]
 *   node tools/memory-governance-cli.cjs scan    [--root <记忆目录>]
 *   node tools/memory-governance-cli.cjs plan    [--root <记忆目录>]
 *   node tools/memory-governance-cli.cjs apply <planId> [--stages noise,profile,exact,near,cold,cap,pending] --yes
 *   node tools/memory-governance-cli.cjs rollback <runId>
 *
 * 说明：
 *   - scan/plan 只读；apply 写本机侧表 mem_repair_state，不删任何记忆文件；
 *   - apply 必须显式 --yes，避免脚本误触；
 *   - 建议先退出 AgentHub 再跑，避免和应用内的写队列抢 SQLite 锁；
 *   - 默认记忆目录：AgentHub 默认根（Windows: %USERPROFILE%\AgentHub\memory）。
 */
"use strict";

const path = require("path");
const fs = require("fs");

const backend = path.resolve(__dirname, "../electron/backend/memory");
const { MemoryService } = require(path.join(backend, "service.cjs"));
const { MemoryConfig, defaultRoot } = require(path.join(backend, "config.cjs"));
const { MemoryGovernance } = require(path.join(backend, "governance.cjs"));

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function usage() {
  console.log(`用法：
  node tools/memory-governance-cli.cjs status
  node tools/memory-governance-cli.cjs scan
  node tools/memory-governance-cli.cjs plan
  node tools/memory-governance-cli.cjs apply <planId> --stages noise,profile,exact,near,cold,cap,pending --yes
  node tools/memory-governance-cli.cjs rollback <runId>
可选：--root <记忆目录>（默认 ${defaultRoot()}）`);
}

async function main() {
  const cmd = process.argv[2];
  if (!cmd || cmd === "-h" || cmd === "--help") { usage(); return; }
  const root = path.resolve(arg("root", defaultRoot()));
  if (!fs.existsSync(root)) throw new Error(`记忆目录不存在：${root}`);
  const cfg = new MemoryConfig(root);
  cfg.load();
  const service = new MemoryService(root, cfg, { deviceId: "governance-cli" }).init();
  const gov = new MemoryGovernance({ service, getConfig: () => service.flat() });
  try {
    if (cmd === "status") {
      console.log(JSON.stringify(gov.status(), null, 2));
    } else if (cmd === "scan") {
      const r = gov.scan({ persist: true });
      console.log(JSON.stringify({
        generatedAt: r.generatedAt,
        layers: r.layers,
        active: r.active,
        ratio: r.ratio,
        pending: r.pending,
        noise: r.noise.count,
        exact: r.exact,
        near: r.near,
        cold: r.cold.count,
        cap: r.cap,
        profile: r.profile.count,
        glossary: r.glossary,
        evidence: r.evidence,
      }, null, 2));
    } else if (cmd === "plan") {
      const r = gov.plan();
      console.log(JSON.stringify({ id: r.id, expiresAt: r.expiresAt, stages: r.stages, defaultStages: r.defaultStages }, null, 2));
    } else if (cmd === "apply") {
      const planId = process.argv[3];
      if (!planId) throw new Error("缺少 planId；先跑 plan");
      if (!process.argv.includes("--yes")) throw new Error("apply 会写治理侧表，必须显式加 --yes");
      const stages = String(arg("stages", "")).split(",").map((x) => x.trim()).filter(Boolean);
      const r = await gov.apply(planId, stages);
      console.log(JSON.stringify(r, null, 2));
      if (!r.ok) process.exitCode = 2;
    } else if (cmd === "rollback") {
      const runId = process.argv[3];
      if (!runId) throw new Error("缺少 runId");
      const r = gov.rollback(runId);
      console.log(JSON.stringify(r, null, 2));
      if (!r.ok) process.exitCode = 2;
    } else {
      usage();
      process.exitCode = 1;
    }
  } finally {
    service.close();
  }
}

main().catch((e) => {
  console.error(`[governance] ${e.message || e}`);
  process.exitCode = 1;
});
