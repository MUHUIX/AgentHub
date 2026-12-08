"use strict";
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
// 运行时版本声明与容器停机预算的一致性自测。
//
// 这两件事都是"错了不会立刻报"的类型：
//   · engines 写得比实际用到的 API 低 → 桌面形态（自带 Node）永远正常，
//     只有用系统 Node 跑自检脚本或独立部署时才在进请求路径的那一刻 TypeError，
//     症状迷惑且与改动内容毫无关联；
//   · 排空预算大于编排器停机宽限 → 每次滚动重启都被 SIGKILL 截断最后几秒，
//     而停机日志还会说"已排空"。
// 所以这里守的是三方口径：代码用到的 API、声明的 engines、镜像与编排取值。

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

/** 把 ">=22.5" / "22.5.0" / "v20" 这类值解析成可比较的三元组 */
function parseSemver(text) {
  const m = String(text || "").match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}
const cmp = (a, b) => { for (let i = 0; i < 3; i += 1) { if (a[i] !== b[i]) return a[i] - b[i]; } return 0; };

const rootPkg = JSON.parse(read("package.json"));
const gwPkg = JSON.parse(read("gateway/package.json"));
const dockerfile = read("gateway/Dockerfile");
const compose = read("gateway/docker-compose.yml");
const gwSrc = read("gateway/src/index.cjs");

// ── 1. engines 必须覆盖实际用到的 API ─────────────────────────
// AbortSignal.any 自 Node 20.3 提供；本仓有 20 个文件在用（AbortSignal.timeout 亦属较新 API）。
// 这里把"用到的最低版本"写成显式常量，engines 低于它就判红。
const API_MIN = [20, 3, 0];
check("1 根 engines 覆盖 AbortSignal.any 的最低版本", () => {
  const v = parseSemver(rootPkg.engines && rootPkg.engines.node);
  assert.ok(v, "根 package.json 缺少 engines.node");
  assert.ok(cmp(v, API_MIN) >= 0, `声明 ${v.join(".")} 低于实际使用要求 ${API_MIN.join(".")}`);
});
check("1 根 engines 与 gateway engines 同一口径（两套数字必然漂移）", () => {
  const a = parseSemver(rootPkg.engines.node), b = parseSemver(gwPkg.engines.node);
  assert.ok(cmp(a, b) === 0, `根 ${a.join(".")} vs gateway ${b.join(".")}`);
});
check("1 镜像基础版本满足 engines", () => {
  const tags = [...dockerfile.matchAll(/^FROM\s+node:([\d.]+)/gm)].map(m => parseSemver(m[1]));
  assert.ok(tags.length, "未从 Dockerfile 解析到 node 基础镜像版本");
  const need = parseSemver(rootPkg.engines.node);
  for (const t of tags) assert.ok(cmp(t, need) >= 0, `镜像 node:${t.join(".")} 低于声明 ${need.join(".")}`);
});
check("1 镜像版本锁定到具体 patch（浮动 tag 会让 node:sqlite 一类能力漂移）", () => {
  const floats = [...dockerfile.matchAll(/^FROM\s+node:(\d+)(?:-|\s|$)/gm)];
  assert.strictEqual(floats.length, 0, "存在只写主版本的浮动 tag");
});

// ── 2. 排空预算与停机宽限的关系 ───────────────────────────────
const num = (s) => { const m = String(s).match(/\d+/); return m ? Number(m[0]) : NaN; };
check("2 compose 声明了 stop_grace_period", () => {
  assert.ok(/stop_grace_period:\s*(\d+)s/.test(compose), "缺少 stop_grace_period，Docker 将按默认 10s 强杀");
});
check("2 排空预算严格小于停机宽限（否则必被 SIGKILL 截断）", () => {
  const grace = num(compose.match(/stop_grace_period:\s*(\d+)s/)[1]) * 1000;
  const m = gwSrc.match(/GATEWAY_DRAIN_TIMEOUT_MS\)\s*\|\|\s*(\d+)/);
  assert.ok(m, "未找到排空预算默认值（判据需同步更新）");
  const drain = Number(m[1]);
  assert.ok(drain < grace, `预算 ${drain}ms 不小于宽限 ${grace}ms`);
  assert.ok(grace - drain >= 3000, `余量仅 ${grace - drain}ms，不足以完成插件强杀与落盘`);
});
check("2 默认宽限在代码与 compose 中同源（两处数字不一致就是隐患）", () => {
  const inCode = gwSrc.match(/STOP_GRACE_PERIOD_S\)\s*\|\|\s*(\d+)/);
  assert.ok(inCode, "未找到代码侧默认宽限");
  assert.strictEqual(Number(inCode[1]), num(compose.match(/stop_grace_period:\s*(\d+)s/)[1]),
    "代码默认宽限与 compose 取值不一致");
});
check("2 不满足关系时有告警并自动收敛（而不是静默被杀）", () => {
  assert.ok(/不小于停机宽限/.test(gwSrc), "缺少越界告警");
  assert.ok(/Math\.floor\(ceiling \/ 2\)/.test(gwSrc), "缺少预算自动收敛");
});
check("2 停机结论可区分已排空与被强断（旧写法一律显示成功）", () => {
  assert.ok(/超预算主动强断/.test(gwSrc));
  assert.ok(/drainStartedAt/.test(gwSrc), "耗时基准未定义（会抛 ReferenceError）");
  assert.ok(!/drained\.drained \? "已排空" : "超时强断"/.test(gwSrc), "旧的粗粒度结论回潮");
});

// ── 3. 语法与结构未被破坏 ────────────────────────────────────
check("3 两个 package.json 仍是合法 JSON", () => {
  assert.ok(rootPkg.name && gwPkg.name);
});
check("3 compose 缩进未被写坏（stop_grace_period 与服务同级）", () => {
  const lines = compose.split(/\r?\n/);
  const at = lines.findIndex(l => /stop_grace_period:/.test(l));
  assert.ok(at > 0);
  const indent = lines[at].match(/^(\s*)/)[1].length;
  const restart = lines.findIndex(l => /restart: unless-stopped/.test(l));
  assert.strictEqual(indent, lines[restart].match(/^(\s*)/)[1].length, "缩进层级不一致，YAML 会解析到错误节点");
});

console.log(`  ✓ 版本与停机口径一致性：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
