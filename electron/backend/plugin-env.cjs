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
// 插件子进程环境变量的构造规则。
//
// ── 要解决的问题 ──────────────────────────────────────────────
// 插件是独立进程，但它过去拿到的是宿主进程的**完整环境**。宿主跑在用户桌面上，
// 用户机器上的环境变量里通常装着云厂商 AK/SK、代码托管 token、各类服务密钥。
// 也就是说：一个已安装的插件（可能是第三方包）只要在进程内读一次环境，就能看到与它
// 完全无关的凭据。把 provider 实现隔离进独立进程，收益本来是"边界"，但在信息可见性
// 这一维度上并不成立——进程分开了，秘密没分开。
//
// ── 为什么是白名单而不是黑名单 ────────────────────────────────
// 凭据的命名形态无穷（各家 SDK 各不相同），黑名单必然漏。白名单反过来：默认什么都不给，
// 只放行"运行确实需要的"，漏了会立刻暴露成"某功能不可用"（可诊断），而不是静默泄露。
//
// ── 为什么还要再加一道凭据形态硬拦 ────────────────────────────
// 白名单里存在少量"路径锚点"类条目（如 ProgramFiles），若将来有人图省事往白名单里
// 加了个宽泛前缀（例如整个系统环境），单靠白名单就退化成全放行。第二道拦截保证：
// 名字看起来就是密钥的东西，**在任何配置下都不可能**被传给插件。
//
// ── 诊断与回退 ────────────────────────────────────────────────
// 收紧是行为收缩：漏列一个必需键，表现是"某渠道突然读不到东西"。因此
//   · 每次构造都产出"被剥离的键名清单"（只记名、绝不记值），由宿主落日志；
//   · 保留显式回退开关，仅用于现场定位；默认必须是收紧态。
"use strict";

/** 子进程启动本身必需的（Node/Windows 找不到这些会直接起不来或无法派生子进程）。 */
const BOOTSTRAP = [
  "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "WINDIR",
  "TEMP", "TMP", "HOME", "TMPDIR", "SHELL", "LANG", "LC_ALL",
];

/** 路径锚点：渠道实现依赖它们定位本机客户端的安装目录与登录态文件。
 *  逐项列在这里而不是通配，是为了让"新增一个锚点"必须经过一次显式审查。 */
const PATH_ANCHORS = [
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA",
  "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
];

/** 渠道功能开关：插件源码里确实读取的调试与覆盖位（各自用途见对应模块）。
 *  它们只改行为、不含凭据；不传会让用户已设置的覆盖项静默失效，属于回归。 */
const CHANNEL_FEATURES = [
  "ZCODE_BUNDLE_PATH",              // providers/zcode：指定官方包路径
  "QODERCLI_RUNTIME_PACKAGING",     // providers/qoder：签名器运行形态
  "MONKEYCODE_DEBUG",               // providers/monkeycode：调试开关
];

/** 本仓自有命名空间前缀：宿主显式下发或用户主动设置的自有配置。 */
const ALLOWED_PREFIXES = ["AGENTHUB_"];

const ALLOWED = new Set([...BOOTSTRAP, ...PATH_ANCHORS, ...CHANNEL_FEATURES]);

/** 名字命中即无条件剔除——即便它出现在白名单或带允许前缀。 */
const CREDENTIAL_SHAPES = [
  /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIAL|CREDENTIALS|APIKEY|API_KEY|ACCESSKEY|ACCESS_KEY|PRIVATEKEY|PRIVATE_KEY|SESSIONKEY|SESSION_KEY|SIGNINGKEY|AUTH|AUTHTOKEN|REFRESHTOKEN|BEARER|ACCESSTOKEN|IDTOKEN)($|_)/i,
  /^AWS_(SECRET|SESSION)_/i,
  /^ALIBABA_CLOUD_(ACCESS|STS)_/i,
  /^TENCENTCLOUD_(SECRET)_/i,
  /^GOOGLE_(API|OAUTH)_/i,
  /^AZURE_(CLIENT|TENANT)_/i,
  /^(GH|GITHUB|GITLAB)_TOKEN$/i,
  /^DBX_.*(_KEY|_TOKEN|_SECRET)$/i,
  /(_ACCESS_KEY_ID|_SECRET_ACCESS_KEY)$/i,
];

function isAllowedKey(key) {
  const name = String(key || "");
  if (!name) return false;
  if (CREDENTIAL_SHAPES.some(re => re.test(name))) return false;      // 第二道硬拦优先于一切放行
  if (ALLOWED.has(name)) return true;
  return ALLOWED_PREFIXES.some(p => name.startsWith(p));
}

/**
 * 构造传给插件子进程的环境变量。
 * @param {Record<string,string>} base 通常为宿主 process.env（也可能是测试用的构造输入）
 * @param {Record<string,string>} declared 插件清单里自己申报的 env（模板已展开），**始终保留**
 * @param {object} [opts]
 * @param {boolean} [opts.inheritAll] 诊断回退：不裁剪，直接继承（仅用于现场定位缺列的必需键）
 * @returns {{env: Record<string,string>, stripped: string[]}} env 给 spawn；stripped 给宿主落日志
 */
function buildPluginEnv(base, declared, opts = {}) {
  const src = base && typeof base === "object" ? base : {};
  const own = declared && typeof declared === "object" ? declared : {};
  const stripped = [];
  const env = {};

  if (opts.inheritAll) {
    // 回退态：行为与收紧前一致。仍然把"若按收紧规则会被剥掉的键名"算出来，
    // 这样开关期间也能收集到缺列证据，而不是仅仅"先放开再说"。
    for (const [k, v] of Object.entries(src)) {
      env[k] = v;
      if (!isAllowedKey(k)) stripped.push(k);
    }
    Object.assign(env, own);
    return { env, stripped };
  }

  for (const [k, v] of Object.entries(src)) {
    if (isAllowedKey(k)) env[k] = v;
    else stripped.push(k);
  }
  // 插件清单显式申报的 env 是它自己的东西（由宿主做模板展开），不受继承白名单约束；
  // 但申报值展开后同样不得覆盖成凭据形态的宿主变量，故放在最后且只写它自己声明的键。
  for (const [k, v] of Object.entries(own)) env[k] = v;

  // ELECTRON_RUN_AS_NODE 必须显式为 1（宿主是 Electron，靠它把子进程拉成纯 Node），
  // 且不接受来自继承面的值——避免环境里已存在的脏值影响运行时形态。
  env.ELECTRON_RUN_AS_NODE = "1";
  // NODE_OPTIONS 永不透传：一个继承来的 --require 就等于让宿主环境注入插件代码。
  delete env.NODE_OPTIONS;

  return { env, stripped };
}

module.exports = {
  BOOTSTRAP, PATH_ANCHORS, CHANNEL_FEATURES, ALLOWED_PREFIXES, ALLOWED,
  isAllowedKey, buildPluginEnv,
};
