/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-03
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 把 dist/ 同步到 gateway/public/（npm run gw:ui 的第二步）。
//
// 为什么需要这条脚本 —— 它是一个真实会误判人的坑：
// gateway/public/ 被 .gitignore 排除（仓库里不跟踪），但 gateway/src/index.cjs 的 UI_DIR
// 默认就指它。开发者在仓库里直接 `node gateway/src/index.cjs` 调试时，看到的就是这个目录里
// **上一次手工拷进去的旧产物**。磁盘实测过一份停在 2026-11-03 的副本，而同期 dist 已是 11-30：
// 表现是"我明明改了 src/，界面一点没变"，最容易归因成代码回归，白查半天。
// 镜像内不受影响（Dockerfile 的 ui 阶段现场 vite build 后 COPY --from=ui，单源真相）。
//
// 做法刻意保守：先清掉旧的 assets 再整份拷，避免"新旧哈希文件并存"让 index.html 引用到
// 已被替换掉的 chunk（那是最难复现的一类白屏）。
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "dist");
const DEST = path.join(ROOT, "gateway", "public");

function fail(msg) {
  console.error(`[gw:ui] ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(path.join(SRC, "index.html"))) {
  fail(`没有 ${path.relative(ROOT, SRC)}/index.html —— 先跑 vite build（npm run gw:ui 会自动带上构建）`);
}

// 只清 assets/ 与 index.html：gateway/public 下不该有别的受管内容，出现意外文件时报错而不是静默删
if (fs.existsSync(DEST)) {
  const entries = fs.readdirSync(DEST);
  const unexpected = entries.filter((n) => n !== "assets" && n !== "index.html");
  if (unexpected.length) {
    fail(`gateway/public 下有预期外的条目：${unexpected.join(", ")}；确认它们该留还是该删后再跑（本脚本不敢替你删未知文件）`);
  }
  fs.rmSync(path.join(DEST, "assets"), { recursive: true, force: true });
  fs.rmSync(path.join(DEST, "index.html"), { force: true });
} else {
  fs.mkdirSync(DEST, { recursive: true });
}

fs.cpSync(SRC, DEST, { recursive: true });

const count = (d) => (fs.existsSync(d) ? fs.readdirSync(d).length : 0);
console.log(`[gw:ui] dist → gateway/public 已同步：${count(path.join(DEST, "assets"))} 个资源文件`);
console.log("[gw:ui] 提醒：镜像里的 UI 以 Dockerfile 的 ui 构建层为准，本目录只服务本地直跑调试。");
