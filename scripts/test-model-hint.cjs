"use strict";
// 未知模型名的相近提示自测。
//
// 模型名记错是最高频的误用形态（漏后缀、少一段、只错分隔符、大小写不一致）。
// 这类请求按原文查不到，若只回一句"未配置"，用户无法区分"网关不支持"与"我打错了"。
// 本文件钉住提示的判据与边界，其中最重要的是**宁可不说，也不要说错**：
// 归一后过短就放弃包含判定、无相似项返回空、最多三条、最相近的排前面。
//
// 这个能力曾在一次链路迁移中随旧转发模块一起消失，本组断言同时防止它再次静默失踪，
// 因此除了函数判据，还断言它确实接在网关的未知模型分支上（见文件末尾的结构断言）。

const path = require("node:path");
const fs = require("node:fs");
const { nearModelIds, modelHintText, LOOSE_MIN_LENGTH, MAX_HINTS } =
  require("../electron/backend/localgw/model-hint.cjs");

let pass = 0; let failed = 0;
function ok(cond, name, detail) {
  if (cond) { pass += 1; return; }
  failed += 1;
  console.log("  ✗ " + name + (detail === undefined ? "" : " — " + JSON.stringify(detail)));
}

// 覆盖四种典型误写形态的真实目录样本
const all = [
  { id: "deepseek-v4.1-flash" },
  { id: "deepseek-v4-pro" },
  { id: "claude-sonnet-4.5" },
  { id: "gpt-5" },
  { id: "gpt-5-codex" },
  { id: "kimi-k2.7-code" },
];

// ── 1. 四种常见误写都要命中 ───────────────────────────────────
ok(nearModelIds("deepseek-v4.1", all).join() === "deepseek-v4.1-flash", "漏后缀：deepseek-v4.1 → deepseek-v4.1-flash");
ok(nearModelIds("claude-sonnet", all).join() === "claude-sonnet-4.5", "少一段：claude-sonnet → claude-sonnet-4.5");
// 同一前缀的 gpt-5-codex 也算形近项，因此这里断言的是"最相近的排首位"而非"只有一条"；
// 若要断言唯一命中，用下面的窄目录单独覆盖（避免夹具增删让判据断言变得脆弱）。
ok(nearModelIds("gpt5", all)[0] === "gpt-5", "只差分隔符：gpt5 → 首位是 gpt-5");
ok(nearModelIds("gpt5", [{ id: "gpt-5" }, { id: "zzz" }]).join() === "gpt-5", "窄目录下唯一命中 gpt-5");
ok(nearModelIds("Claude-Sonnet", all).join() === "claude-sonnet-4.5", "大小写不敏感");

// ── 2. 没把握时绝不乱猜 ───────────────────────────────────────
ok(nearModelIds("nope-xyz", all).length === 0, "完全不像 → 空（不乱猜）");
ok(nearModelIds("", all).length === 0, "空串 → 空");
ok(nearModelIds("model", []).length === 0, "目录为空 → 空");
ok(nearModelIds(null, all).length === 0, "null 入参不炸");
ok(nearModelIds(undefined, undefined).length === 0, "两侧都缺省不炸");

// ── 3. 归一后过短放弃包含判定，但保留"只差分隔符" ───────────────
ok(nearModelIds("a", [{ id: "a-b" }, { id: "a-c" }, { id: "a-d" }, { id: "a-e" }]).length === 0,
  `归一后过短（<${LOOSE_MIN_LENGTH}）不做包含判定：一个 "a" 不该把无关模型全列出来`);
ok(nearModelIds("gpt-5", [{ id: "gpt5" }, { id: "zzz" }]).join() === "gpt5",
  "归一后完全相同仍命中（只差分隔符的误用照旧提示）");
// 边界：刚好到达长度下限时要开始做包含判定
ok(nearModelIds("deep", all).includes("deepseek-v4.1-flash"), "达到长度下限后包含判定生效");
ok(nearModelIds("eep", all).length === 0, "低于下限即便形似也不列（避免噪音占满名额）");

// ── 4. 数量与排序 ─────────────────────────────────────────────
ok(nearModelIds("gpt5", [{ id: "gpt5-a" }, { id: "gpt5-b" }, { id: "gpt5-c" }, { id: "gpt5-d" }]).length === MAX_HINTS,
  `最多只给 ${MAX_HINTS} 个（不刷屏）`);
ok(nearModelIds("claude-sonnet", [{ id: "claude-sonnet-4.5-20260101" }, { id: "claude-sonnet-4.5" }])[0] === "claude-sonnet-4.5",
  "更接近的排前面（长度差小者优先）");
ok(nearModelIds("k", all).length === 0 && nearModelIds("kimi", all)[0] === "kimi-k2.7-code",
  "同一目录对不同长度给出不同严格度");

// ── 5. 畸形目录条目不能被带崩 ─────────────────────────────────
ok(nearModelIds("gpt-5", [null, undefined, {}, { id: "" }, { id: 123 }, { id: "gpt-5-x" }]).length > 0,
  "目录含畸形条目时仍能给出提示");
ok(nearModelIds("gpt-5", [{ id: { nested: 1 } }]).length === 0, "id 是对象时归一为空、不命中");

// ── 6. 文案形态 ───────────────────────────────────────────────
const text = modelHintText("deepseek-v4.1", all);
ok(text.startsWith("相近的模型有："), "文案沿用既有约定「相近的模型有：」", text);
ok(!text.includes("、") && text.includes("deepseek-v4.1-flash"), "以逗号分隔且含目标模型", text);
ok(modelHintText("nope-xyz", all) === "", "无相似项 → 空串（调用方据此不加提示）");
ok(modelHintText("claude", [{ id: "claude-1" }, { id: "claude-2" }, { id: "claude-3" }, { id: "claude-4" }])
  .split("：")[1].split(", ").length === 3, "文案里最多三条");
// 提示本身不得把用户原文回显成可疑结构（模型名可来自外部输入）
ok(modelHintText("deepseek-v4.1", all).length < 200, "提示长度有界", modelHintText("deepseek-v4.1", all).length);

// ── 7. 接入点结构断言（防止"实现了但没接上"，也防止接错分支）──────
const srvPath = path.join(__dirname, "..", "electron", "backend", "localgw", "server.cjs");
const srv = fs.readFileSync(srvPath, "utf8");
ok(/require\("\.\/model-hint\.cjs"\)/.test(srv), "网关未引入本模块（能力会静默失效）");
ok(/modelHint\(model, models\.list\(snapshot\)/.test(srv), "未知模型分支未接上相近提示");
ok(/if \(!allowed\) \{[\s\S]{0,240}modelHint\(/.test(srv),
  "提示必须只在未受限（404）分支给出——受限密钥下给提示会泄露未授权模型的存在性");
ok(/catch \{[\s\S]{0,80}(提示是附加价值|照常返回原错误)/.test(srv),
  "取目录失败必须被吞掉，不能把 404 变成 500");

console.log(`\n${failed ? "✗" : "OK"} 未知模型提示自测：${pass} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
