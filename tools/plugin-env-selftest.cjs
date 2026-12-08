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
// 插件环境变量最小权限构造自测。
//
// 这一组断言的性质与其它项不同：它守的是**边界不外扩**。
// 因此除了"该有的要有"，更重要的是反复确认"不该有的在任何组合下都不许有"——
// 包括白名单被误加宽前缀、插件自报键名伪装、继承值污染宿主注入键这几条路径。

const assert = require("node:assert");
const { isAllowedKey, buildPluginEnv, ALLOWED, BOOTSTRAP, PATH_ANCHORS, CHANNEL_FEATURES, ALLOWED_PREFIXES }
  = require("../electron/backend/plugin-env.cjs");

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

const SECRET_VALUE = "SHOULD-NEVER-REACH-PLUGIN";

// ── 1. 各类凭据形态一律不通过 ─────────────────────────────────
const CREDENTIALS = [
  "AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "AWS_SESSION_TOKEN",
  "ALIBABA_CLOUD_ACCESS_KEY_SECRET", "ALIBABA_CLOUD_ACCESS_KEY_ID",
  "TENCENTCLOUD_SECRET_ID", "TENCENTCLOUD_SECRET_KEY",
  "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_CLIENT_SECRET", "AZURE_TENANT_ID",
  "GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN",
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY",
  "DBX_MAIN_TOKEN", "DBX_MCP_SECRET",
  "MY_SERVICE_ACCESS_KEY_ID", "MY_SERVICE_SECRET_KEY",
  "REFRESH_TOKEN", "ACCESS_TOKEN", "ID_TOKEN", "BEARER", "AUTHORIZATION",
  "SESSION_KEY", "SIGNING_KEY", "PRIVATE_KEY", "PASSWORD", "PASSWD", "CREDENTIALS",
  // 大小写与分隔符变体不得绕过
  "aws_secret_access_key", "My_API_KEY", "MY-API-KEY", "TOKEN",
];
for (const k of CREDENTIALS) {
  check(`1 凭据形态被拒：${k}`, () => assert.strictEqual(isAllowedKey(k), false, `${k} 竟被放行`));
}
check("1 空键名不放行", () => assert.strictEqual(isAllowedKey(""), false));
check("1 undefined 不放行", () => assert.strictEqual(isAllowedKey(undefined), false));

// ── 2. 运行必需的锚点必须通过（否则是回归，不是安全）────────────
for (const k of [...BOOTSTRAP, ...PATH_ANCHORS, ...CHANNEL_FEATURES]) {
  check(`2 必需键放行：${k}`, () => assert.strictEqual(isAllowedKey(k), true, `${k} 被误拒，会让插件定位不到本机路径`));
}
check("2 渠道功能变量确实被枚举在内（不是靠通配混进来的）", () => {
  assert.ok(CHANNEL_FEATURES.includes("ZCODE_BUNDLE_PATH") && CHANNEL_FEATURES.includes("MONKEYCODE_DEBUG"));
});
check("2 自有命名空间前缀放行", () => {
  assert.strictEqual(isAllowedKey("AGENTHUB_PLUGIN_DATA_DIR"), true);
  assert.strictEqual(isAllowedKey("AGENTHUB_WHATEVER_NEW"), true);
});

// ── 3. 前缀不得成为绕过凭据硬拦的后门 ─────────────────────────
check("3 带允许前缀但名字是凭据 → 仍拒", () => {
  assert.strictEqual(isAllowedKey("AGENTHUB_PLUGIN_TOKEN"), false);
  assert.strictEqual(isAllowedKey("AGENTHUB_SECRET"), false);
  assert.strictEqual(isAllowedKey("AGENTHUB_AWS_SECRET_ACCESS_KEY"), false);
});
check("3 白名单集合与凭据硬拦不自相矛盾（防将来误加宽）", () => {
  // 不能用"名字里含 KEY 就算凭据"这类自造粗正则去判——MONKEYCODE_DEBUG 就含子串 KEY，
  // 那是误报。正确的性质是：凡列入白名单的键，经完整判定后必须真的被放行。
  // 一旦有人往白名单里加了个被硬拦规则命中的键，这里会立刻暴露两者打架。
  const conflict = [...ALLOWED].filter(k => isAllowedKey(k) === false);
  assert.deepStrictEqual(conflict, [], `白名单与硬拦规则冲突: ${conflict}`);
});
check("3 凭据形态确实由硬拦规则拦下（而非仅靠不在白名单）", () => {
  // 若将来有人图省事把宽泛前缀加进 ALLOWED_PREFIXES，这几条仍必须被拒。
  const saved = ALLOWED_PREFIXES.length;
  ALLOWED_PREFIXES.push("AWS_", "MY_", "DBX_");
  try {
    for (const k of ["AWS_SECRET_ACCESS_KEY", "MY_DB_PASSWORD", "DBX_MAIN_TOKEN"]) {
      assert.strictEqual(isAllowedKey(k), false, `前缀扩宽后 ${k} 被放行 → 硬拦失效`);
    }
  } finally {
    ALLOWED_PREFIXES.length = saved;
  }
});
check("3 前缀清单保持窄（只有自有命名空间，无系统通配）", () => {
  assert.deepStrictEqual(ALLOWED_PREFIXES, ["AGENTHUB_"]);
});

// ── 4. 端到端：构造结果不得含任何凭据值 ───────────────────────
const HOST_ENV = {
  PATH: "C:\\Windows\\System32", SYSTEMROOT: "C:\\Windows", COMSPEC: "C:\\Windows\\system32\\cmd.exe",
  PATHEXT: ".EXE;.CMD", USERPROFILE: "C:\\Users\\dev", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
  APPDATA: "C:\\Users\\dev\\AppData\\Roaming", HOME: "/home/dev", TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  ZCODE_BUNDLE_PATH: "D:\\zcode", MONKEYCODE_DEBUG: "1",
  LANG: "zh_CN.UTF-8",
  // 一批绝不该进插件的宿主凭据
  AWS_SECRET_ACCESS_KEY: SECRET_VALUE, ALIBABA_CLOUD_ACCESS_KEY_SECRET: SECRET_VALUE,
  GH_TOKEN: SECRET_VALUE, OPENAI_API_KEY: SECRET_VALUE, GOOGLE_API_KEY: SECRET_VALUE,
  DBX_MAIN_TOKEN: SECRET_VALUE, MY_BACKEND_PASSWORD: SECRET_VALUE,
  ELECTRON_RUN_AS_NODE: "0",           // 继承面来的脏值不得生效
  NODE_OPTIONS: "--require ./evil.js", // 等于让宿主环境往插件注入代码
};

function assertNoSecrets(env, label) {
  for (const [k, v] of Object.entries(env)) {
    assert.ok(!/TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|CREDENTIAL/i.test(k), `${label} 泄漏键名 ${k}`);
    assert.ok(String(v).indexOf(SECRET_VALUE) < 0, `${label} 泄漏了敏感值（键 ${k}）`);
  }
  assert.ok(!("NODE_OPTIONS" in env), `${label} 透传了 NODE_OPTIONS`);
}

check("4 收紧态：结果不含任何凭据键或值", () => {
  const { env } = buildPluginEnv(HOST_ENV, {}, {});
  assertNoSecrets(env, "收紧态");
});
check("4 收紧态：必需锚点齐备（安全不能以打挂功能为代价）", () => {
  const { env } = buildPluginEnv(HOST_ENV, {}, {});
  for (const k of ["PATH", "SYSTEMROOT", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "HOME", "ZCODE_BUNDLE_PATH", "MONKEYCODE_DEBUG", "LANG"]) {
    assert.ok(k in env, `缺 ${k}，插件将无法定位本机客户端`);
  }
  assert.strictEqual(env.ELECTRON_RUN_AS_NODE, "1", "必须强制为 1，且不受继承脏值影响");
});
check("4 诊断回退态：行为等同旧实现，但同样不泄露 NODE_OPTIONS 之外凭据？——只保证可用", () => {
  const { env, stripped } = buildPluginEnv(HOST_ENV, {}, { inheritAll: true });
  assert.strictEqual(env.AWS_SECRET_ACCESS_KEY, SECRET_VALUE, "回退态应当等同旧行为（这就是它只能用于诊断的原因）");
  assert.ok(stripped.includes("AWS_SECRET_ACCESS_KEY"), "回退态仍要算出收紧时会剥掉的键，便于收集缺列证据");
});

// ── 5. stripped 清单正确性 ────────────────────────────────────
check("5 stripped 恰好等于所有非白名单键，且不含值", () => {
  const { env, stripped } = buildPluginEnv(HOST_ENV, {}, {});
  const expect = Object.keys(HOST_ENV).filter(k => !isAllowedKey(k)).sort();
  assert.deepStrictEqual(stripped.slice().sort(), expect);
  assert.ok(stripped.every(k => /^[A-Za-z0-9_()\-]+$/.test(k)), "stripped 只能是键名");
  assert.ok(!JSON.stringify(stripped).includes(SECRET_VALUE), "stripped 不得带值");
  assert.ok(stripped.includes("NODE_OPTIONS"), "NODE_OPTIONS 不在白名单内，必须出现在剥离清单里");
  assert.ok(!("NODE_OPTIONS" in env), "NODE_OPTIONS 绝不可透传（等价于宿主环境往插件注入代码）");
});
check("5 白名单键不进 stripped", () => {
  const { stripped } = buildPluginEnv(HOST_ENV, {}, {});
  assert.ok(!stripped.includes("PATH") && !stripped.includes("USERPROFILE"));
});

// ── 6. 插件自报 declared 始终保留（含它自己的专属凭据）──────────
check("6 declared 覆盖并保留：宿主为该插件生成的 secret 必须能拿到", () => {
  const declared = { AGENTHUB_PLUGIN_SECRET: "per-plugin-secret", AGENTHUB_PLUGIN_TOKEN: "t", MY_PLUGIN_HOME: "/x" };
  const { env } = buildPluginEnv(HOST_ENV, declared, {});
  assert.strictEqual(env.AGENTHUB_PLUGIN_SECRET, "per-plugin-secret");
  assert.strictEqual(env.MY_PLUGIN_HOME, "/x");
  assert.strictEqual(env.ELECTRON_RUN_AS_NODE, "1");
});
check("6 declared 不得被继承面的同名值覆盖", () => {
  const { env } = buildPluginEnv({ PATH: "A", FOO: "from-host" }, { FOO: "declared-wins" }, {});
  assert.strictEqual(env.FOO, "declared-wins");
});
check("6 declared 无法借申报把凭据键名塞进继承面之外（申报键名不受白名单约束但受自身语义）", () => {
  // 申报键是清单里公开可见的，宿主已在安装期校验；这里只要求：申报值不覆盖运行形态键
  const { env } = buildPluginEnv(HOST_ENV, { ELECTRON_RUN_AS_NODE: "0" }, {});
  assert.strictEqual(env.ELECTRON_RUN_AS_NODE, "1", "运行形态键不得被申报面改写（会改变子进程语义）");
});

// ── 7. 入参容错 ──────────────────────────────────────────────
check("7 base 为 null / 非对象不抛", () => {
  const a = buildPluginEnv(null, null, {});
  assert.strictEqual(a.env.ELECTRON_RUN_AS_NODE, "1");
  assert.deepStrictEqual(a.stripped, []);
  const b = buildPluginEnv(undefined, undefined, undefined);
  assert.ok(b.env && Array.isArray(b.stripped));
});
check("7 base 是数组等畸形值不抛", () => {
  const { env } = buildPluginEnv(["x"], {}, {});
  assert.strictEqual(env.ELECTRON_RUN_AS_NODE, "1");
});
check("7 空 base 也保证 ELECTRON_RUN_AS_NODE", () => {
  assert.strictEqual(buildPluginEnv({}, {}, {}).env.ELECTRON_RUN_AS_NODE, "1");
});

// ── 8. 消费点确实接入（防"写了模块但没接线"）───────────────────
const fs = require("node:fs");
check("8 宿主构造环境走的是本模块而非 Object.assign(process.env)", () => {
  const src = fs.readFileSync(require.resolve("../electron/backend/plugin-host.cjs"), "utf8");
  assert.ok(/pluginEnv\.buildPluginEnv\(process\.env, declared/.test(src), "buildEnv 未接入最小权限构造");
  assert.ok(!/const out = Object\.assign\(\{\}, process\.env/.test(src), "旧的整份继承写法回潮");
  assert.ok(/require\("\.\/plugin-env\.cjs"\)/.test(src), "未 require 判据模块");
});
check("8 诊断回退开关存在且默认不是回退态", () => {
  const src = fs.readFileSync(require.resolve("../electron/backend/plugin-host.cjs"), "utf8");
  assert.ok(/AGENTHUB_PLUGIN_ENV_MODE === "inherit"/.test(src), "缺诊断开关");
});
check("8 剥离清单有落日志且带去重（避免每次启动刷屏）", () => {
  const src = fs.readFileSync(require.resolve("../electron/backend/plugin-host.cjs"), "utf8");
  assert.ok(/function reportStripped\(/.test(src) && /strippedSeen/.test(src));
});

console.log(`  ✓ 插件环境最小权限：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }
