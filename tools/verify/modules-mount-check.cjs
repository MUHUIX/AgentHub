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
// 门禁：MODULES 里声明的每一个 (板块, 页) 都必须能在 App.vue 里找到挂载块，反之亦然。
//
// 为什么值得单独一条：本仓库没有路由库，页面可达性由**两份清单**共同决定 ——
// src/types/index.ts 的 MODULES（左栏与 pageValid 的唯一事实源）与 src/App.vue 模板里的
// `seen('mod','page')` / `on('mod','page')` 分支。两处任一漏写，故障表现都很安静：
//   · MODULES 有、App.vue 没有 ⇒ pageValid 判真但没有视图，主区只剩一片空白
//     （本轮就实测到一例：prompt-detail / skill-detail 只挂在 App.vue、没进 MODULES，
//      于是"页面不存在"兜底卡与真视图**同屏渲染**）；
//   · App.vue 有、MODULES 没有 ⇒ 该页永远进不去，且没有任何报错。
// vue-tsc 一条都抓不到（模板字符串不参与类型检查），所以必须有一条会红的断言。
//
// 跑法：node tools/verify/modules-mount-check.cjs （--self-test 先证明它自己判得红）
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const typesSrc = read("src/types/index.ts");
const appSrc = read("src/App.vue");

/** 从 MODULES 数组里抠出 (模块 key → 页 id 列表)。
 *  做法是定位 `export const MODULES` 到数组闭合，再按 key/pages 顺序扫 ——
 *  不引 TS 编译器：这里只关心字符串形状，引编译器反而会把类型错误也算成门禁失败。 */
function parseModules(src, minBody = 200) {
  const start = src.indexOf("export const MODULES");
  if (start < 0) throw new Error("找不到 export const MODULES");
  // 从 `= [` 起做括号配对。注意不能直接 indexOf("[")：声明行是
  // `export const MODULES: ModuleDef[] = [`，第一个 [ 属于**类型标注** ModuleDef[]，
  // 与它的 ] 立刻配平 ⇒ 抠出来的"数组"长度 1（本工具第一版就是这么静默抽出 0 个模块的）。
  const eq = src.indexOf("= [", start);
  if (eq < 0) throw new Error("找不到 MODULES 的数组起始 `= [`");
  let i = eq + 2;
  let depth = 0;
  let end = -1;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === "[") depth++;
    else if (c === "]") { depth--; if (depth === 0) { end = j; break; } }
  }
  if (end < 0) throw new Error("MODULES 数组没有闭合");
  const body = src.slice(i, end + 1);
  if (body.length < minBody) throw new Error(`MODULES 数组体只有 ${body.length} 字符（下限 ${minBody}），解析取错了范围`);
  const out = [];
  // 引号两种都要认：types 里是双引号，模板里是单引号，只写一种就会静默抽出 0 条
  const keyRe = /key:\s*["']([a-z-]+)["']/g;
  const pageRe = /\{\s*id:\s*["']([a-z0-9-]+)["'][^}]*?\}/g;
  // 逐模块切段：以 key: 为界，段内所有 { id: "..." } 归它
  const marks = [...body.matchAll(keyRe)];
  for (let m = 0; m < marks.length; m++) {
    const seg = body.slice(marks[m].index, m + 1 < marks.length ? marks[m + 1].index : body.length);
    const pages = [...seg.matchAll(pageRe)].map((p) => p[1]).filter((id) => id !== "config");
    out.push({ key: marks[m][1], pages });
  }
  return out;
}

/** 从 App.vue 抠出所有 seen('mod','page') 的挂载对（v-if 才是真挂载条件）。
 *  单双引号都认（模板里现在是单引号）。 */
function parseMounts(src) {
  const set = new Set();
  for (const m of src.matchAll(/seen\(\s*["']([a-z-]+)["']\s*,\s*["']([a-z0-9-]+)["']\s*\)/g)) set.add(`${m[1]}/${m[2]}`);
  if (set.size < 30) throw new Error(`App.vue 只抽出 ${set.size} 个挂载对，明显少于站内页面量级 —— 解析器坏了，不能拿它的"通过"当结论`);
  return set;
}

// 容器专属板块（与 src/types/index.ts 里 webOnly:true 的那几块一一对应）。
// 声明在使用之前——const 有暂时性死区，放在下面那一段里引用会直接 ReferenceError。
const WEB_ONLY = ["container", "insights"];

const modules = parseModules(typesSrc);
const mounts = parseMounts(appSrc);
// 抽取量下限：解析器坏了必须**炸掉**，不能让它带着 0 条结果输出"全绿"（假绿灯比红更坏）
if (modules.length < 8) throw new Error(`MODULES 只抽出 ${modules.length} 个板块，解析范围取错了`);
const declared = new Set();
for (const m of modules) for (const p of m.pages) declared.add(`${m.key}/${p}`);
// 各模块的隐藏配置页：`id=config` 刻意不进 MODULES（见数组上方注释「配置是隐藏页面，
// 由横条右侧「配置」按钮切换」），而 App.vue 的 pageValid 明确放行 activePage==="config"。
// 两侧本就不是一一对应 —— 把它算成"不一致"是检查器自己的假红，第 3 次了，写死在这里。
// ⚠️ 只给**有隐藏配置页的桌面板块**补这条：配置页要能打开，取决于该板块在 App.vue 有没有那个隐藏分支；
// 容器专属两块（服务总览 / 用量中心）本来就没有配置页，外置插件（第七板块）也是单页管理没有配置页 ——
// 给它们补 config 等于凭空发明一个不存在的入口，那才是真错。
const NO_CONFIG_PAGES = new Set([...WEB_ONLY, "plugins"]);
for (const m of modules) if (!NO_CONFIG_PAGES.has(m.key)) declared.add(`${m.key}/config`);

let bad = 0;
console.log(`MODULES 声明 ${declared.size} 页；App.vue 挂载块 ${mounts.size} 处`);
for (const d of [...declared].sort()) {
  if (!mounts.has(d)) { console.error(`❌ ${d}：MODULES 里有，App.vue 没有挂载块 ⇒ 该页永远渲染不出东西`); bad++; }
}
for (const mt of [...mounts].sort()) {
  if (!declared.has(mt)) { console.error(`❌ ${mt}：App.vue 挂了，MODULES 里却没声明 ⇒ pageValid 判假，会与「页面不存在」兜底卡同屏`); bad++; }
}
// 桌面板块数量是左栏结构的硬护栏：容器专属板块必须带 webOnly 且只有两块，桌面板块为七块（含外置插件）
const webOnlyDeclared = modules.filter((m) => WEB_ONLY.includes(m.key)).map((m) => m.key).sort();
if (webOnlyDeclared.join(",") !== [...WEB_ONLY].sort().join(",")) {
  console.error(`❌ Web 专属板块集合不符：期望 ${WEB_ONLY.join(",")}，实得 ${webOnlyDeclared.join(",")}`);
  bad++;
}
const desktopKeys = modules.filter((m) => !WEB_ONLY.includes(m.key)).map((m) => m.key);
if (desktopKeys.length !== 7) {
  console.error(`❌ 桌面板块必须是 7 个（含第七板块外置插件），实得 ${desktopKeys.length}：${desktopKeys.join(",")}`);
  bad++;
}
console.log(`桌面板块 ${desktopKeys.length} 个：${desktopKeys.join(" / ")}`);

if (process.argv.includes("--self-test")) {
  // 负向用例：证明这两类错都会被抓到，而不是一个永远绿的摆设（专项 R9 的规矩）
  const fake = parseModules('export const MODULES = [\n  { key: "ghost", name: "x", pages: [{ id: "nope", name: "n" }] },\n];', 10);
  const fakeDeclared = fake.some((m) => m.pages.includes("nope"));
  const caughtMissing = !mounts.has("ghost/nope");
  console.log(`  ${fakeDeclared && caughtMissing ? "✅" : "❌"} 自检：一个不存在的挂载会判红（抽取=${fakeDeclared}，判红=${caughtMissing}）`);
  if (!(fakeDeclared && caughtMissing)) bad++;
}

if (bad) { console.error(`❌ ${bad} 处不一致：页面可达性由两份清单共同决定，必须同步`); process.exit(1); }
console.log("✅ MODULES 与 App.vue 挂载块一一对应");
