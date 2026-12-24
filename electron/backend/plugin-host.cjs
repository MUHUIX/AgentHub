/**
 * 外置插件宿主
 * 发现、校验、安装、启停、卸载外部插件。插件通过 manifest.json 声明入口、环境变量、
 * 健康检查与界面地址；本文件不包含任何具体插件的业务逻辑。
 *
 * ── 给插件作者的界面约定 ────────────────────────────────────
 * 插件界面是**独立文档**（独立 BrowserWindow，`sandbox: true` / `contextIsolation: true`
 * / `nodeIntegration: false`），读不到主壳的样式与 localStorage。宿主因此做两件事：
 *   1. 窗口底色跟随宿主主题（`themeBackground()`）—— 不再是一块写死的暗色；
 *   2. 每次页面加载后把宿主的设计令牌注入进去（`themeCss()` → `insertCSS`），
 *      插件页面直接用 `var(--panel)` / `var(--accent)` / `var(--text)` 这套变量写样式，
 *      就能与主壳同一套色板、自动跟随明暗主题切换。
 * 令牌表是生成物（`theme-tokens.json`，由 `tools/gen-theme-tokens.cjs` 从
 * `src/styles/global.css` 抽出），因此宿主换肤时插件无需改代码。
 * 插件若要用登录态，在 manifest 的 `ui.tokenStorageKey` 里声明键名，宿主会在加载后写入。
 */
"use strict";
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const config = require("./config.cjs");
const extensionManifest = require("./extensions/manifest.cjs");
const extensionPackage = require("./extensions/package.cjs");
const scriptLocal = require("./extensions/script-local.cjs");
const { StdioTransport } = require("./extensions/stdio-transport.cjs");
const { loadTrustStore } = require("./extensions/trust.cjs");
const { officialTrustStore, keyFingerprint } = require("./extensions/official-keys.cjs");
const { ActivationTransaction, recoverActivation } = require("./extensions/activation.cjs");
const pluginEnv = require("./plugin-env.cjs");

const MANIFEST = "manifest.json";
const ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
// 这 6 项由宿主统一设定，插件清单里**不得自行覆盖**（覆盖会改变子进程运行时语义，例如
// NODE_OPTIONS 能往插件注入代码、PATH 能换掉可执行文件解析结果）。
// 命名刻意写清作用范围：它只约束"插件自报的 env"，**不构成对继承源的裁剪**——
// 后者由 plugin-env.cjs 的最小权限白名单负责。早先它叫 RESERVED_ENV，容易被读成
// "保留变量已经管住了插件能看到什么"，而实际管的是插件能不能覆盖这 6 个键，两者无关。
const PLUGIN_ENV_FORBIDDEN_OVERRIDES = new Set([
  "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC",
]);
const MAX_ZIP_BYTES = 200 * 1024 * 1024;
const DEFAULT_HEALTH_TIMEOUT = 30000;
const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 10 * 60 * 1000;

/** 官方插件的对外显示名：包清单里的 name 与签名一起发布，改一个称呼不必重签重发包，
 *  因此只在展示层按「官方发布者 + 精确插件 id」改名；第三方插件一律用清单自带的名字。 */
const DISPLAY_NAMES = new Map([
  ["com.agenthub.forwarding-suite", "模型增强执行器"],
]);
function displayName(m) {
  const name = m && m.publisher === "agenthub" ? DISPLAY_NAMES.get(m.id) : "";
  return name || (m && m.name) || "";
}

let ctx = null; // { app }
let state = null; // { plugins: { id: { enabled, secret, token } } }
let installing = false;
const procs = new Map(); // id -> { child, starting, stopping, restarts, lastError }
const windows = new Map(); // id -> BrowserWindow
let nextGeneration = 0;

/** 同一个插件的管理操作按提交顺序排队（不再直接拒绝）：首次打开插件市场时
 *  「已装列表」与「脚本目录」会并发发出，两边都要过 OpenCode 脚本宿主的控制面 ——
 *  旧实现一撞就回「插件管理操作正在进行，请稍后重试」，用户点一下重试又好了。
 *  这里改为按插件 id 串成 FIFO，等待前一个操作收尾后继续执行。 */
const operationQueues = new Map(); // plugin id -> 队尾 promise（永不 reject）
function createGate() {
  let busy = false;
  const waiters = [];
  return {
    acquire() {
      if (!busy) { busy = true; return Promise.resolve(); }
      return new Promise(resolve => waiters.push(resolve));
    },
    release() {
      const next = waiters.shift();
      if (next) next();
      else busy = false;
    },
  };
}
/** 插件 zip 安装与任意插件操作互斥（安装会读改写 plugins.json 并唤醒/停止进程）：
 *  旧实现用 `installing` 直接拒绝后来的操作，现在改为排队等待，避免并发请求被平白打断。 */
const installGate = createGate();

function pluginOperation(id, operation) {
  const previous = operationQueues.get(id) || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    await installGate.acquire();
    try { return await operation(); } finally { installGate.release(); }
  });
  const tail = task.catch(() => {});
  operationQueues.set(id, tail);
  tail.then(() => { if (operationQueues.get(id) === tail) operationQueues.delete(id); });
  return task;
}

// 内置官方公钥 + 本地信任库。本地可以用同一个 keyId 声明撤销或有效期，
// 但不允许换成另一把公钥 —— 那等于把「官方签名」的定义改掉。
function mergedTrustStore() {
  const store = officialTrustStore();
  for (const [keyId, entry] of loadTrustStore(path.join(config.dataDir(), "plugin-trust.json"))) {
    const builtin = store.get(keyId);
    if (builtin && keyFingerprint(builtin.publicKey) !== keyFingerprint(entry.publicKey)) {
      throw new Error(`本地信任库的 ${keyId} 与内置官方公钥不一致，已拒绝加载`);
    }
    store.set(keyId, entry);
  }
  return store;
}

function extensionVerification() {
  const policy = ctx?.extensionPolicy || {};
  const store = mergedTrustStore();
  if (policy.trustStore instanceof Map) for (const [keyId, entry] of policy.trustStore) store.set(keyId, entry);
  const { trustStore: _policyTrust, ...rest } = policy;
  return {
    hostApi: "1.0.0",
    libc: process.platform === "linux" ? (process.report?.getReport().header.glibcVersionRuntime ? "glibc" : "musl") : undefined,
    ...rest,
    trustStore: store,
  };
}
function declaredChannelsOf(m) {
  return new Set((m.contributes?.providers || []).flatMap(provider => Array.isArray(provider.channels) ? provider.channels : []));
}

/** 因清单里的精确申报而**隐含需要**的 optional 权限。
 *
 * 自动授权默认只给 required，不替用户扩展 optional（见下方 auto-grant 处注释）。
 * 但有一条例外需要显式承认：插件在 `contributes.providers[].requestHeaders` 里
 * **逐个列出了要读哪些请求头**（如 `x-session-id`、`x-autoclaw-agent-id`）。
 * 该申报比 `request.headers.read` 这个粗粒度开关信息量更大、且随清单一起签名可审计——
 * 若仍要求用户再单独勾一次开关，实际后果是"签名清单里明写了要的头永远投不到"，
 * 且失败形态是静默返回空头（用户与运维都看不见）。这不是安全收紧，只是判据没接上。
 *
 * 只对本条精确申报生效：`storage.private` 等其它 optional 权限仍不自动授予。
 * @returns {string[]} 需要并入自动授权的权限名（可能为空）
 */
function impliedPermissions(m) {
  const out = [];
  const providers = (m && m.contributes && m.contributes.providers) || [];
  const wantsHeaders = providers.some(p => Array.isArray(p && p.requestHeaders) && p.requestHeaders.length > 0);
  if (wantsHeaders && (m.permissions.optional || []).includes("request.headers.read")) out.push("request.headers.read");
  return out;
}

function extensionAuthorized(m, st) {
  const a = st.authorization;
  if (!a || a.publisherId !== m.publisher || !Array.isArray(a.permissions) || !Array.isArray(a.channels)
    || !m.permissions.required.every(permission => a.permissions.includes(permission))) return false;
  // 脚本宿主的渠道来自用户单独安装的脚本包；宿主授权只校验签名权限，不要求静态渠道。
  if (m.capabilities?.includes("ai.opencode-host@1") && declaredChannelsOf(m).size === 0) return true;
  // 插件升级可能删掉旧渠道，而 plugins.json 里的授权仍保留旧渠道。那些渠道已经
  // 不在签名声明里，任何 capture 都会先检查声明、永远用不到；把整个插件判成未授权
  // 会让升级后直接停用（症状是模型目录全空、请求 503）。只要求至少还有一条当前
  // 声明内的授权渠道即可，其余由 pruneAuthorization 在启动/安装时清掉。
  const declared = declaredChannelsOf(m);
  return a.channels.some(channel => declared.has(channel));
}

/** 把"因精确申报而隐含需要的权限"补进既有自动授权。
 *  只动 auto:true 的授权对象，且只补 implied 集合内的项——用户手工勾选过的子集
 *  代表他的显式选择，系统不得代为扩权。返回是否发生变更（由调用方决定是否落盘）。
 *  这一路径的意义是让**已经装好的插件**也能受益：否则修复只对新装生效，
 *  存量插件会继续以"清单申报了却收不到头"的形态静默失效。 */
function mergeImpliedPermissions(m, st) {
  const a = st.authorization;
  if (!a || a.auto !== true || a.publisherId !== m.publisher) return false;
  const missing = impliedPermissions(m).filter(p => !Array.isArray(a.permissions) || !a.permissions.includes(p));
  if (!missing.length) return false;
  st.authorization = { ...a, permissions: [...new Set([...(a.permissions || []), ...missing])] };
  return true;
}

function pruneAuthorization(m, st) {
  const a = st.authorization;
  if (!a || !Array.isArray(a.channels)) return false;
  const declared = declaredChannelsOf(m);
  const channels = a.channels.filter(channel => declared.has(channel));
  if (channels.length === a.channels.length) return false;
  st.authorization = { ...a, channels };
  return true;
}

/** 安装/升级时把签名清单新声明的渠道并入既有授权，只增不减、不动权限集。
 *
 *  与全新安装「按签名声明一次性授权全部渠道」同一产品语义：安装/更新这个签过名的
 *  包，就是用户接受该清单的时刻。缺了这一步，升级新增渠道会永远卡在「渠道离线或被
 *  占用」——旧授权仍在（extensionAuthorized 判任一命中即已授权），前端只在
 *  !authorized 时补授权，UI 又没有单独的重授权入口（实锤：forwarding-suite 0.2.9
 *  新声明 minimax，plugins.json 旧授权没补，重启内核也无效）。
 *  刻意只挂在 install 路径、不挂 startExtension：「启动动作不得悄悄扩授权」是
 *  plugin-cline-selftest 锁定的不变量。
 *  authorization.auto === false = 用户经 authorize() 主动挑的子集，不是历史快照
 *  滞后，永不自动并回（他想要的渠道请显式重授权）。 */
function mergeDeclaredChannels(m, st) {
  const a = st.authorization;
  if (!a || !Array.isArray(a.channels) || a.auto === false) return false;
  const granted = new Set(a.channels);
  const additions = [...declaredChannelsOf(m)].filter(channel => !granted.has(channel));
  if (!additions.length) return false;
  st.authorization = { ...a, channels: [...a.channels, ...additions], auto: true };
  return true;
}

/** 「已签名声明、但自动授权快照还没覆盖」的渠道 = 授权滞后（drift），不是未授权。
 *  自动更新链路据此在版本相同时重下同版本包补授权（plugin-feed.plan 的 repair）。
 *  auto === false 是用户挑的子集，不算滞后。 */
function pendingChannelsOf(m, st) {
  if (m.schema !== 2) return [];
  const a = st.authorization;
  if (!a || !Array.isArray(a.channels) || a.auto === false) return [];
  const granted = new Set(a.channels);
  return [...declaredChannelsOf(m)].filter(channel => !granted.has(channel));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 结束进程树：Windows 下插件可能再派生子进程，只杀父进程会留孤儿 */
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    try {
      require("node:child_process").execFileSync(
        "taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }
      );
      return;
    } catch { /* 退回普通 kill */ }
  }
  try { child.kill(); } catch { /* 已退出 */ }
}

// ===== 路径 =====
function pluginsRoot() {
  if (process.env.AGENTHUB_PLUGIN_DIR) return process.env.AGENTHUB_PLUGIN_DIR;
  return path.join(config.dataDir(), "plugins");
}
function pluginDir(id) { return path.join(pluginsRoot(), id); }
function dataRoot() { return path.join(config.dataDir(), "plugin-data"); }
function dataDir(id) { return path.join(dataRoot(), id); }

function privateStoreKeyOf(m) {
  if (m?.id !== "com.agenthub.opencode-host" || !m.capabilities?.includes("ai.opencode-host@1")) return undefined;
  const valid = value => typeof value === "string" && /^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, "base64").length === 32;
  try {
    const keyFile = path.join(dataDir(m.id), "private-store-key.bin");
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    if (fs.existsSync(keyFile)) {
      const raw = fs.readFileSync(keyFile);
      const text = raw.toString("utf8");
      let decoded = "";
      if (valid(text)) decoded = text; // 明文降级文件（headless 且未设 AGENTHUB_SECRET_KEY）
      else if (text.startsWith("enc:v")) decoded = config.decryptSecret(text);
      else {
        // 旧格式：整个文件是 safeStorage.encryptString 的二进制密文。
        const { safeStorage } = require("electron");
        if (!safeStorage?.isEncryptionAvailable?.()) throw new Error("旧版私钥文件需要系统安全存储解密");
        decoded = safeStorage.decryptString(raw);
      }
      if (!valid(decoded)) throw new Error("OpenCode private-store key is invalid");
      return decoded;
    }
    const encoded = crypto.randomBytes(32).toString("base64");
    // 与 config 的凭据信封同口径：桌面用 safeStorage，headless 用 AGENTHUB_SECRET_KEY，
    // 两者都没有时沿用主仓既有的明文降级策略 —— 否则容器里的脚本登录态无法持久化。
    const stored = config.encryptSecret(encoded);
    const temporary = keyFile + ".tmp-" + process.pid;
    fs.writeFileSync(temporary, stored, { mode: 0o600 });
    fs.renameSync(temporary, keyFile);
    return encoded;
  } catch (error) {
    try { require("./proxy/oplog.cjs").log("error", "plugin-script-store", "脚本凭据主密钥不可用，本次宿主凭据不会持久化", { target: m.id }); } catch {}
    return undefined;
  }
}
function statePath() { return path.join(config.dataDir(), "plugins.json"); }

// ===== 状态 =====
function readState() {
  if (state) return state;
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(statePath(), "utf8")) || {};
  } catch {
    // 损坏的状态文件留档，避免反复解析失败
    try { fs.renameSync(statePath(), statePath() + ".bak"); } catch { /* 首次运行 */ }
  }
  state = { plugins: {}, suppressed: {} };
  const src = raw.plugins && typeof raw.plugins === "object" ? raw.plugins : {};
  for (const [id, v] of Object.entries(src)) {
    if ((!ID_RE.test(id) && !/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(id)) || id.length > 128 || !v || typeof v !== "object") continue;
    state.plugins[id] = {
      enabled: v.enabled === true,
      secret: config.decryptSecret(v.secret || ""),
      token: config.decryptSecret(v.token || ""),
      authorization: v.authorization || null,
    };
  }
  // suppressed：用户在界面上主动卸载过的官方插件 id。后台自动安装尊重这次卸载、
  // 不再静默装回；直到他在「外置插件」目录里手动点「安装」才清掉（见 install 成功分支）。
  const sup = raw.suppressed && typeof raw.suppressed === "object" ? raw.suppressed : {};
  for (const [id, v] of Object.entries(sup)) {
    if (v !== true) continue;
    if ((!ID_RE.test(id) && !/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(id)) || id.length > 128) continue;
    state.suppressed[id] = true;
  }
  return state;
}

function writeState() {
  if (!state) return;
  const out = { plugins: {}, suppressed: {} };
  for (const [id, v] of Object.entries(state.plugins)) {
    out.plugins[id] = {
      enabled: !!v.enabled,
      secret: config.encryptSecret(v.secret),
      token: config.encryptSecret(v.token),
      authorization: v.authorization || null,
    };
  }
  for (const [id, v] of Object.entries(state.suppressed || {})) {
    if (v === true) out.suppressed[id] = true;
  }
  fs.mkdirSync(path.dirname(statePath()), { recursive: true });
  const temp = statePath() + `.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  try {
    const file = fs.openSync(temp, "wx", 0o600);
    try { fs.writeFileSync(file, JSON.stringify(out, null, 2)); fs.fsyncSync(file); } finally { fs.closeSync(file); }
    fs.renameSync(temp, statePath());
  } finally { try { fs.unlinkSync(temp); } catch { /* Renamed or failed before creation. */ } }
  invalidateSessionSnapshot();
}

function pluginState(id) {
  const st = readState();
  const cur = st.plugins[id] || {};
  let dirty = false;
  if (!cur.secret) { cur.secret = crypto.randomBytes(32).toString("base64"); dirty = true; }
  if (!cur.token) { cur.token = crypto.randomBytes(24).toString("hex"); dirty = true; }
  if (cur.enabled === undefined) { cur.enabled = false; dirty = true; }
  st.plugins[id] = cur;
  if (dirty) writeState();
  return cur;
}

// ===== 版本 =====
function compareVersion(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function compatReason(m) {
  if (m.schema === 2) {
    try { extensionManifest.verifyManifest(m, extensionVerification()); return ""; }
    catch (error) { return String(error.message || "插件校验失败"); }
  }
  if (!ctx) return "";
  const appVersion = ctx.app.getVersion();
  if (m.minAppVersion && compareVersion(appVersion, m.minAppVersion) < 0) {
    return `需要 AgentHub >= ${m.minAppVersion}`;
  }
  if (m.maxAppVersion && compareVersion(appVersion, m.maxAppVersion) > 0) {
    return `仅支持 AgentHub <= ${m.maxAppVersion}`;
  }
  return "";
}

// ===== manifest =====
function validateManifest(m, dir) {
  if (!m || typeof m !== "object") return { ok: false, reason: "manifest 不是对象" };
  if (m.schema === 2) {
    try { extensionManifest.validateManifest(m); return { ok: true, manifest: m }; }
    catch (error) { return { ok: false, reason: String(error.message || "manifest 无效") }; }
  }
  if (m.schema !== undefined && m.schema !== 1) return { ok: false, reason: "manifest schema 不支持" };
  if (!ID_RE.test(String(m.id || ""))) return { ok: false, reason: "id 不合法" };
  if (!String(m.name || "").trim()) return { ok: false, reason: "缺少 name" };
  if (!String(m.version || "").trim()) return { ok: false, reason: "缺少 version" };

  const entry = String(m.entry || "");
  if (!entry || path.isAbsolute(entry)) return { ok: false, reason: "entry 必须是相对路径" };
  const entryAbs = path.resolve(dir, entry);
  if (entryAbs !== dir && !entryAbs.startsWith(dir + path.sep)) return { ok: false, reason: "entry 越界" };
  if (!fs.existsSync(entryAbs)) return { ok: false, reason: "entry 不存在" };

  const cwd = String(m.cwd || ".");
  const cwdAbs = path.resolve(dir, cwd);
  if (cwdAbs !== dir && !cwdAbs.startsWith(dir + path.sep)) return { ok: false, reason: "cwd 越界" };

  const env = m.env && typeof m.env === "object" ? m.env : {};
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) return { ok: false, reason: `环境变量名不合法：${k}` };
    if (PLUGIN_ENV_FORBIDDEN_OVERRIDES.has(k)) return { ok: false, reason: `该环境变量由宿主统一管控，插件不得覆盖：${k}` };
    if (typeof v !== "string") return { ok: false, reason: `环境变量值必须是字符串：${k}` };
  }

  const urlOk = (u) => !u || /^https?:\/\//i.test(String(u));
  if (m.ui && !urlOk(m.ui.url)) return { ok: false, reason: "ui.url 只允许 http/https" };
  if (m.health && !urlOk(m.health.url)) return { ok: false, reason: "health.url 只允许 http/https" };

  return { ok: true, manifest: m };
}

function readManifest(dir) {
  try {
    const filename = path.join(dir, MANIFEST), stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return { ok: false, reason: "manifest 不是普通文件或超过大小限制" };
    const raw = JSON.parse(fs.readFileSync(filename, "utf8"));
    return validateManifest(raw, dir);
  } catch (e) {
    return { ok: false, reason: "manifest 缺失或无法解析" };
  }
}

// ===== 扫描 =====
function scan() {
  ensureClean();
  const root = pluginsRoot();
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name);
  } catch {
    return [];
  }
  const out = [];
  for (const dirName of entries) {
    const dir = path.join(root, dirName);
    const parsed = readManifest(dir);
    if (!parsed.ok) {
      out.push({ id: dirName, dir, invalid: true, reason: parsed.reason, manifest: null });
      continue;
    }
    const m = parsed.manifest;
    if (m.id !== dirName) {
      out.push({ id: dirName, dir, invalid: true, reason: "目录名与 id 不一致", manifest: null });
      continue;
    }
    out.push({ id: m.id, dir, invalid: false, reason: "", manifest: m });
  }
  return out;
}

function find(id) {
  return scan().find((x) => x.id === id) || null;
}

function isRunning(id) {
  const p = procs.get(id);
  if (p?.transport) return p.transport.ready && !p.transport.closed;
  return !!p && !!p.child && p.child.exitCode === null;
}

function list() {
  return scan().map((item) => {
    if (item.invalid) {
      return {
        id: item.id, name: item.id, version: "", installed: false, invalid: true,
        reason: item.reason, enabled: false, running: false, starting: false, compatible: false,
        compatReason: item.reason, lastError: "", ui: null, sidebar: null,
        bridgeKinds: [], embed: false,
      };
    }
    const m = item.manifest;
    const st = pluginState(m.id);
    const p = procs.get(m.id);
    const reason = compatReason(m);
    const bridge = parseBridge(m);
    return {
      id: m.id,
      name: displayName(m),
      version: m.version,
      installed: true,
      invalid: false,
      reason: "",
      enabled: !!st.enabled,
      running: isRunning(m.id),
      starting: !!p?.starting,
      compatible: !reason,
      compatReason: reason,
      lastError: p ? p.lastError : "",
      minAppVersion: m.minAppVersion || "",
      maxAppVersion: m.maxAppVersion || "",
      ui: m.ui && m.ui.url ? { url: m.ui.url, title: m.ui.title || displayName(m) } : null,
      sidebar: m.sidebar ? { label: String(m.sidebar.label || displayName(m)) } : null,
      bridgeKinds: bridge ? bridge.kinds : [],
      embed: !!(m.ui && m.ui.url) && m.ui.embed !== false,
      schema: m.schema || 1,
      ready: m.schema === 2 ? !!p?.transport?.ready : isRunning(m.id),
      authorized: m.schema === 2 ? extensionAuthorized(m, st) : true,
      capabilities: m.schema === 2 ? m.capabilities : [],
      requiredPermissions: m.schema === 2 ? m.permissions.required : [],
      // 可选权限与"因精确申报而隐含给出"的那部分一并下发：授权面板要能如实说明
      // 系统替用户放了什么、为什么放，否则自动授权就成了不可解释的黑箱。
      optionalPermissions: m.schema === 2 ? (m.permissions.optional || []) : [],
      impliedPermissions: m.schema === 2 ? impliedPermissions(m) : [],
      channels: m.schema === 2 ? [...new Set(m.capabilities?.includes("ai.opencode-host@1")
        ? (p?.transport?.session?.providers || []).flatMap(provider => provider.channels)
        : m.contributes.providers.flatMap(provider => provider.channels))] : [],
      // 授权滞后（签名清单已声明、自动授权快照没覆盖）：自动更新据此在「版本已最新」时
      // 重下同版本包补授权，前端据此显示「修复」。判据与含义见 pendingChannelsOf。
      pendingChannels: pendingChannelsOf(m, st),
      // 插件内加载失败的渠道（空数组 = 全部正常）。渲染层据此显示"N 个渠道未就绪"并可展开原因。
      loadFailures: m.schema === 2 ? loadFailuresOf(m.id) : [],
      publisherId: m.schema === 2 ? m.publisher : "",
    };
  });
}

// ===== 桥接声明 / 内嵌地址 =====
/** manifest.bridge：插件愿意接收哪些宿主资源。宿主只认 kinds，不认插件身份 */
function parseBridge(m) {
  if (m?.schema === 2) return null; // Never broadcast a pool mirror to a provider.
  const b = m && m.bridge;
  if (!b || typeof b !== "object" || !b.url) return null;
  const kinds = Array.isArray(b.kinds) ? b.kinds.filter((k) => typeof k === "string" && k) : [];
  if (!kinds.length) return null;
  return { url: String(b.url), kinds };
}

function bridgeOf(id) {
  const item = find(id);
  if (!item || item.invalid) return null;
  return parseBridge(item.manifest);
}

/** 插件的管理令牌（桥接推送用，不外传渲染层） */
function tokenOf(id) { return pluginState(id).token; }

/** 内嵌地址：在 ui.url 上追加令牌，供跨域 iframe 首次自动登录。
 *  令牌由插件进程自己从地址栏读走并立即抹除（见插件侧 web-transport）。 */
function embedUrl(id) {
  const item = find(id);
  if (!item || item.invalid) return { ok: false, message: "插件未安装或已损坏" };
  const m = item.manifest;
  if (!m.ui || !m.ui.url) return { ok: false, message: "插件没有界面" };
  if (m.ui.embed === false) return { ok: false, message: "该插件不支持内嵌" };
  let u;
  try { u = new URL(String(m.ui.url)); } catch { return { ok: false, message: "插件界面地址非法" }; }
  u.searchParams.set("token", pluginState(id).token);
  return { ok: true, id, url: u.toString(), title: m.ui.title || displayName(m) };
}

// ===== 运行 =====
/** 插件启动期未能加载的渠道清单（插件把结果落在自己的数据目录里）。
 *  为什么必须让宿主知道：插件侧已改成"单家故障只摘那一家"，若这些被摘掉的渠道无人可见，
 *  就等于把原来"整个插件起不来"的明显故障，换成了"某几个渠道静默缺席"的隐蔽故障——
 *  那是退步而不是修复。宿主拿到清单后在插件状态里显示，用户才可能知道该去修配置。
 *  读不到文件 = 全部加载成功；文件坏 / 结构不合预期一律按"无清单"处理，
 *  绝不因为一份诊断数据就把插件判成异常或阻断启动。 */
function loadFailuresOf(id) {
  try {
    const file = path.join(dataDir(id), "provider-load-errors.json");
    if (!fs.existsSync(file)) return [];
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || !Array.isArray(raw.failures)) return [];
    // 条数与长度都设上限：这是插件自己写的文件，不可信任其体积
    return raw.failures.slice(0, 64).map(f => ({
      id: String((f && f.id) || "").slice(0, 80),
      reason: String((f && f.reason) || "").slice(0, 300),
    })).filter(f => f.id);
  } catch { return []; }
}

function buildEnv(m, id) {
  const st = pluginState(id);
  const vars = {
    id,
    dir: pluginDir(id),
    dataDir: dataDir(id),
    secret: st.secret,
    token: st.token,
    appVersion: ctx ? ctx.app.getVersion() : "",
  };
  // 插件清单自己申报的 env：由宿主展开模板后**原样保留**——这些值是宿主为该插件生成的
  // 专属凭据与路径，属于"该拿的"，不受继承白名单约束（判据见 plugin-env.cjs）。
  const declared = {};
  for (const [k, tpl] of Object.entries(m.env || {})) {
    declared[k] = String(tpl).replace(/\$\{(\w+)\}/g, (all, key) => (key in vars ? vars[key] : all));
  }
  // 诊断回退：AGENTHUB_PLUGIN_ENV_MODE=inherit 时恢复"全量继承"的旧行为，
  // 仅用于现场定位"是不是漏列了某个必需键"；默认必须是收紧态。
  const inheritAll = process.env.AGENTHUB_PLUGIN_ENV_MODE === "inherit";
  const { env, stripped } = pluginEnv.buildPluginEnv(process.env, declared, { inheritAll });
  if (stripped.length) reportStripped(id, stripped, inheritAll);
  return env;
}

/** 被剥掉的键名按插件记一次日志（只记名、绝不记值）。
 *  为什么必须记：白名单是"默认不给"，漏列一个必需键的表现是某渠道读不到本机路径，
 *  现场极难归因；有这条清单，运维一眼能看出该往白名单里补什么。
 *  只在首次或清单变化时输出，避免每次启动都刷屏。 */
const strippedSeen = new Map(); // id -> 已报告过的键名集合指纹
function reportStripped(id, stripped, inheritAll) {
  const fingerprint = `${inheritAll ? "inherit" : "strict"}|${stripped.slice().sort().join(",")}`;
  if (strippedSeen.get(id) === fingerprint) return;
  strippedSeen.set(id, fingerprint);
  try {
    console.warn(`[plugin-host] 插件 ${id} 的环境变量按最小权限裁剪：${inheritAll ? "（诊断回退态，仅记录未生效）" : ""}已剥离 ${stripped.length} 个键 → ${stripped.join(", ")}`);
  } catch { /* 诊断输出不影响启动 */ }
}

async function ping(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

function onExit(id, code) {
  const p = procs.get(id);
  if (!p) return;
  p.child = null;
  if (p.stopping) { p.stopping = false; return; }
  if (p.lastError.includes("端口被占用")) return;
  const st = readState();
  if (!st.plugins[id] || !st.plugins[id].enabled) return;

  p.restarts = p.restarts.filter((t) => Date.now() - t < RESTART_WINDOW_MS);
  if (p.restarts.length >= MAX_RESTARTS) {
    p.lastError = `连续退出（code=${code}），已停止自动重启`;
    return;
  }
  p.restarts.push(Date.now());
  setTimeout(() => {
    if (!p.stopping) start(id).catch(() => { /* 重启失败由下次状态查询体现 */ });
  }, 2000).unref?.();
}

async function start(id) {
  const item = find(id);
  if (!item || item.invalid) return { ok: false, message: "插件未安装或已损坏" };
  const m = item.manifest;
  const reason = compatReason(m);
  if (reason) return { ok: false, message: reason };
  if (m.schema === 2) return startExtension(item);
  if (isRunning(id)) return { ok: true, already: true };

  let p = procs.get(id);
  if (p && p.starting) return { ok: false, message: "正在启动" };
  if (!p) { p = { child: null, starting: false, stopping: false, restarts: [], lastError: "" }; procs.set(id, p); }
  p.starting = true;
  p.stopping = false;
  p.lastError = "";

  try {
    fs.mkdirSync(dataDir(id), { recursive: true });
    const child = spawn(process.execPath, [path.join(item.dir, m.entry)], {
      cwd: path.resolve(item.dir, m.cwd || "."),
      env: buildEnv(m, id),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    p.child = child;
    if (p.stopping) {
      killTree(child);
      return { ok: false, message: "已取消启动" };
    }

    const log = (prefix) => (b) => {
      const s = String(b).trimEnd();
      if (s.includes("EADDRINUSE")) p.lastError = "端口被占用";
      try { console.log(`[plugin:${id}] ${prefix}${s}`); } catch { /* 无控制台 */ }
    };
    child.stdout.on("data", log(""));
    child.stderr.on("data", log("! "));
    child.on("error", (e) => { p.lastError = e.message; p.child = null; });
    child.on("exit", (code) => onExit(id, code));

    const healthUrl = m.health && m.health.url ? String(m.health.url) : "";
    const timeout = Number(m.health && m.health.timeoutMs) || DEFAULT_HEALTH_TIMEOUT;
    if (!healthUrl) {
      await sleep(1500);
      if (isRunning(id)) return { ok: true };
      return { ok: false, message: p.lastError || "插件进程未保持运行" };
    }
    const rounds = Math.max(1, Math.ceil(timeout / 1000));
    for (let i = 0; i < rounds; i++) {
      await sleep(1000);
      if (!isRunning(id)) break;
      if (await ping(healthUrl)) return { ok: true };
    }
    p.lastError = p.lastError || "健康检查超时";
    p.stopping = true;
    killTree(p.child);
    return { ok: false, message: p.lastError };
  } catch (e) {
    p.lastError = String((e && e.message) || e);
    return { ok: false, message: p.lastError };
  } finally {
    p.starting = false;
  }
}

/** 脚本宿主下载/目录请求的出网代理：优先复用插件更新器记住的最近可用代理（plugin-update.json），
 *  其次系统代理环境变量。Electron 自带 Node 不认 NODE_USE_ENV_PROXY，且宿主按最小权限环境启动
 *  不透传代理；这里探测到可用代理后经 `--require` 引导只把市场下载白名单域名改走代理。
 *  只接受 http(s) 代理，且必须先 TCP 探测可达 —— 不把不可用的代理传给宿主。 */
const SCRIPT_PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
function normalizeProxy(value) {
  const text = String(value || "").trim().replace(/\/+$/, "");
  return /^https?:\/\/[^\s/]+$/i.test(text) ? text : "";
}
function probeProxy(rule, timeoutMs = 500) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(rule); } catch { resolve(false); return; }
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    const socket = net.connect({ host: url.hostname, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}
async function scriptHostLaunchOptions(m) {
  if (!m?.capabilities?.includes("ai.opencode-host@1")) return {};
  const candidates = [];
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(config.dataDir(), "plugin-update.json"), "utf8"));
    const remembered = normalizeProxy(saved && saved.lastGoodProxy);
    if (remembered) candidates.push(remembered);
  } catch { /* 没有更新器状态时只看环境变量 */ }
  for (const key of SCRIPT_PROXY_ENV_KEYS) {
    const value = normalizeProxy(process.env[key]);
    if (value && !candidates.includes(value)) candidates.push(value);
  }
  for (const rule of candidates) {
    if (!(await probeProxy(rule))) continue;
    return {
      nodeArgs: ["--require", path.join(__dirname, "extensions", "script-proxy-bootstrap.cjs")],
      extraEnv: { AGENTHUB_SCRIPT_PROXY: rule },
    };
  }
  return {};
}

async function startExtension(item) {
  const m = item.manifest, st = pluginState(m.id);
  if (pruneAuthorization(m, st)) writeState();
  // 启动即补隐含权限：否则清单里明写了要读的请求头，在下次重装之前都仍投不到（静默失效）
  if (m.schema === 2 && mergeImpliedPermissions(m, st)) writeState();
  if (!extensionAuthorized(m, st)) {
    return { ok: false, message: m.capabilities?.includes("ai.opencode-host@1") && declaredChannelsOf(m).size === 0
      ? "OpenCode 脚本宿主尚未授权，请在插件设置中完成授权"
      : "插件所需号池渠道或权限尚未授权" };
  }
  const previous = procs.get(m.id);
  if (previous?.transport?.ready) return { ok: true, already: true };
  // 首屏会并发请求“已装列表”和“脚本目录”，冷启动期间多个调用必须共享同一次启动，
  // 不能把后到者直接判成“正在启动”并让界面误以为启动失败。
  if (previous?.starting) {
    if (previous.startPromise) return previous.startPromise;
    return { ok: false, message: "正在启动" };
  }
  const generation = ++nextGeneration;
  const p = { child: null, starting: true, stopping: false, restarts: previous?.restarts || [], lastError: "", startPromise: null };
  procs.set(m.id, p);
  clearTimeout(previous?.restartTimer);
  let run;
  run = (async () => {
    try {
      if (previous?.transport) {
        try { await previous.transport.stop(); } catch { /* 旧进程停止失败不阻断新启动 */ }
      }
      if (p.stopping || procs.get(m.id) !== p) return { ok: false, message: "已取消启动" };
      const launch = await scriptHostLaunchOptions(m);
      const transport = p.transport = new StdioTransport({
        directory: item.dir, dataDir: dataDir(m.id), privateStoreKey: privateStoreKeyOf(m), generation,
        verification: extensionVerification(), killTree,
        nodeArgs: launch.nodeArgs || [],
        extraEnv: launch.extraEnv || {},
        bindSession: (peer, identity) => ctx?.bindExtensionSession?.(peer, identity, m) || (() => {}),
        onExit: event => {
          if (procs.get(m.id) !== p || p.transport !== transport || event.generation !== generation) return;
          p.child = null;
          invalidateSessionSnapshot();
          if (event.stopping || p.stopping || !readState().plugins[m.id]?.enabled) return;
          p.restarts = p.restarts.filter(time => Date.now() - time < RESTART_WINDOW_MS);
          if (p.restarts.length >= 5) { p.lastError = "插件连续退出，已熔断自动重启"; return; }
          p.restarts.push(Date.now());
          p.lastError = "插件进程退出，等待退避重启";
          p.restartTimer = setTimeout(() => {
            if (procs.get(m.id) === p && !p.stopping && readState().plugins[m.id]?.enabled) start(m.id).catch(() => {});
          }, Math.min(60000, 1000 * 2 ** (p.restarts.length - 1)));
          p.restartTimer.unref?.();
        },
      });
      try {
        await transport.start();
        p.child = transport.child;
        if (procs.get(m.id) !== p || p.stopping) { await transport.stop(); invalidateSessionSnapshot(); return { ok: false, message: "已取消启动" }; }
        invalidateSessionSnapshot();
        return { ok: true };
      } catch {
        p.lastError = "插件启动、完整性校验或握手失败";
        invalidateSessionSnapshot();
        return { ok: false, message: p.lastError };
      }
    } catch (error) {
      p.lastError = String(error?.message || error || "插件启动失败");
      invalidateSessionSnapshot();
      return { ok: false, message: p.lastError };
    } finally {
      p.starting = false;
      if (p.startPromise === run) p.startPromise = null;
    }
  })();
  p.startPromise = run;
  return run;
}

async function authorize(id, { permissions, channels } = {}) {
  const item = find(id);
  if (!item || item.invalid || item.manifest.schema !== 2) return { ok: false, message: "不是可授权的新版插件" };
  const m = item.manifest, reason = compatReason(m);
  if (reason) return { ok: false, message: reason };
  const declaredPermissions = [...m.permissions.required, ...m.permissions.optional];
  const declaredChannelSet = declaredChannelsOf(m);
  const declaredChannelList = [...declaredChannelSet];
  // 脚本宿主的渠道来自用户单独安装的脚本包，签名清单里允许为空；授权只校验签名权限。
  const opencodeHost = m.capabilities?.includes("ai.opencode-host@1") && declaredChannelSet.size === 0;
  if (!Array.isArray(permissions) || !Array.isArray(channels)
    || permissions.some(value => !declaredPermissions.includes(value))
    || (!opencodeHost && channels.some(value => !declaredChannelList.includes(value)))) return { ok: false, message: "授权超出插件已签声明" };
  await stop(id); // Changing authorization revokes the current process/session.
  const st = pluginState(id);
  // auto 标记 = 这次授权是否覆盖全部签名声明：true 是「系统代用户接受清单」，
  // 升级/自动更新可以放心补新渠道；false 是调用方主动挑的子集，merge 与 repair 都绕开。
  const grantedSet = new Set(opencodeHost ? [] : channels);
  st.authorization = { publisherId: m.publisher, permissions: [...new Set(permissions)], channels: [...grantedSet],
    auto: opencodeHost || declaredChannelList.every(channel => grantedSet.has(channel)) };
  writeState();
  return { ok: true, authorized: extensionAuthorized(m, st) };
}

// ===== 会话快照（热路径缓存）=====
// providerSessions() 处在转发链路的极热路径上：每次授权检查、authority.watch 的 250ms
// 周期巡检、插件流式响应的每个事件都会经由 resolve()/assertCurrent()/refFor() 调到这里。
// 原实现每次都全目录 readdirSync + 逐 manifest 读取校验 + Ed25519 验签，单次流式请求
// 可触发数百次同步 IO 与验签，全部阻塞在主进程 event loop 上。
// 快照在所有状态变更点显式失效（writeState / transport 退出 / 启停路径），
// 1s TTL 只是防漏网的兜底；未变更的窗口内快照与实时计算结果一致。
let sessionSnapshot = null;
function invalidateSessionSnapshot() { sessionSnapshot = null; }

function providerSessions() {
  if (sessionSnapshot && Date.now() - sessionSnapshot.at < 1000) return sessionSnapshot.value;
  const items = scan();
  const result = [...procs].flatMap(([id, p]) => {
    if (!p.transport?.ready || p.stopping || !readState().plugins[id]?.enabled) return [];
    const item = items.find(x => x.id === id);
    if (!item || item.invalid || item.manifest.schema !== 2 || compatReason(item.manifest) || !extensionAuthorized(item.manifest, pluginState(id))) return [];
    const authorization = pluginState(id).authorization;
    const isOpencodeHost = item.manifest.capabilities?.includes("ai.opencode-host@1");
    const declared = declaredChannelsOf(item.manifest);
    // OpenCode 脚本渠道在握手时由已安装包动态注册；其用户授权点是单独的脚本包安装。
    const runtimeChannels = isOpencodeHost
      ? (p.transport.session.providers || []).flatMap(provider => provider.channels)
      : [];
    return [{ id, manifest: item.manifest, identity: p.transport.session.identity, session: p.transport.session,
      permissions: [...authorization.permissions], channels: [...new Set(isOpencodeHost
        ? runtimeChannels
        : authorization.channels.filter(channel => declared.has(channel)))] }];
  });
  sessionSnapshot = { at: Date.now(), value: result };
  return snapshotView();
}

function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  return JSON.stringify(value);
}
function scriptPackageReady(pkg) {
  if (!pkg) return false;
  if (pkg.enabled === false) return true;
  if (pkg.runtimeLoaded === true) return true;
  return pkg.runtimeStatus === "channels-disabled";
}
function localSafePackage(pkg) {
  const providers = Array.isArray(pkg.providers) ? [...pkg.providers] : [];
  const channelEnabled = {};
  for (const provider of providers) channelEnabled[provider] = !(pkg.channelEnabled && pkg.channelEnabled[provider] === false);
  const enabledChannels = providers.filter(provider => channelEnabled[provider] !== false);
  return {
    id: String(pkg.id || ""),
    name: String(pkg.name || ""),
    version: String(pkg.version || ""),
    providers,
    channelEnabled,
    enabledChannels,
    enabled: pkg.enabled !== false,
    selector: pkg.selector || "",
    commitSha: pkg.commitSha || "",
    options: pkg.options && typeof pkg.options === "object" && !Array.isArray(pkg.options) ? pkg.options : {},
    source: pkg.source || "",
    icon: pkg.icon || "",
    installedAt: Number(pkg.installedAt) || 0,
    updatedAt: Number(pkg.updatedAt) || 0,
    error: pkg.error || "",
  };
}

/** 非本地来源更新/重装成功后，宿主已通过重启验证新版本；此时再清理旧版本目录。
 *  旧目录位于托管 script-packages 根内且仍未被登记引用时才允许删除，失败不影响操作结果。 */
function cleanupPreviousPackageDir(id, previousDir) {
  try {
    if (!previousDir || typeof previousDir !== "string") return;
    const root = path.resolve(dataDir(id), "script-packages");
    const target = path.resolve(previousDir);
    const rel = path.relative(root, target);
    if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) return;
    const registry = scriptLocal.readRegistry(path.join(dataDir(id), "opencode-packages.json"));
    if ((registry.packages || []).some(item => item && item.destDir && path.resolve(String(item.destDir)) === target)) return;
    fs.rmSync(target, { recursive: true, force: true });
  } catch { /* 旧目录清理失败不影响更新/重装结果 */ }
}

function publicPackageResult(result) {
  if (!result || typeof result !== "object" || !Object.hasOwn(result, "previousDir")) return result;
  const { previousDir: _previousDir, ...rest } = result;
  return rest;
}

/** 本地自制脚本包安装/更新/重装：签名宿主只开放 npm / magpie / GitHub 来源；本地目录、zip、tgz
 *  由主程序按宿主登记格式落盘为 script-packages 条目，再经宿主正常启动流程验证加载。
 *  更新与重装都使用登记中的原始本地来源路径；失败时恢复登记文件并重启旧宿主；不执行包内脚本，不跟随符号链接。 */
async function installLocalScriptPackage(id, payload, { restoreRegistry, mode = "install" } = {}) {
  const data = dataDir(id);
  const registryPath = path.join(data, "opencode-packages.json");
  const operation = mode === "update" ? "update" : mode === "reinstall" ? "reinstall" : "install";
  const actionLabel = operation === "update" ? "本地插件更新" : operation === "reinstall" ? "本地插件重装 / 修复" : "本地自制插件安装";
  let staged = null;
  let stagedName = "";
  let committedDir = "";
  let registryTouched = false;
  let wasEnabled = false;
  let previousVersion = "";
  let previousSha = "";
  try {
    if (typeof payload?.path !== "string" || !payload.path.trim()) {
      return { ok: false, message: operation === "install" ? "请先选择本地插件文件夹或压缩包" : "本地脚本包原始来源路径缺失，无法按原来源处理；可卸载后重新安装" };
    }
    staged = await scriptLocal.stageLocalPackage({
      sourcePath: payload.path,
      dataDir: data,
      providers: operation === "install" ? payload.providers : undefined,
    });
    stagedName = staged.name;
    const registry = scriptLocal.readRegistry(registryPath);
    const requestedTarget = String(payload?.id || payload?.name || "").slice(0, 180);
    const requestedExisting = requestedTarget
      ? registry.packages.find(item => item && (item.id === requestedTarget || item.name === requestedTarget)) || null
      : null;
    if (operation !== "install" && !requestedExisting) throw new Error("脚本包未安装或登记已失效");
    if (operation !== "install" && requestedExisting && requestedExisting.name !== staged.name) {
      throw new Error("原来源路径中的 package.json 包名已变化；不会覆盖原脚本包「" + requestedExisting.name + "」，请卸载后重新安装");
    }
    const existing = operation === "install"
      ? (registry.packages.find(item => item && item.name === staged.name) || null)
      : requestedExisting;
    if (operation === "install" && !existing) {
      const sameSourceOther = registry.packages.find(item => item && item.name !== staged.name && scriptLocal.sameLocalSource(item.source, staged.sourceLabel));
      if (sameSourceOther) {
        throw new Error("该本地来源已安装为其它脚本包「" + sameSourceOther.name + "」；不会静默覆盖，请先卸载原包");
      }
    }
    if (existing) {
      if (existing.source && !scriptLocal.sameLocalSource(existing.source, staged.sourceLabel)) {
        throw new Error("同名脚本包已从另一来源安装；不会静默覆盖，请先卸载原包再从新来源安装");
      }
      previousVersion = String(existing.version || "");
      previousSha = String(existing.sha256 || "");
    }
    const sameContent = !!(existing && existing.version === staged.version && existing.sha256 === staged.sha256);
    if (sameContent && operation !== "reinstall") {
      scriptLocal.cleanupStage(staged.stageDir);
      staged = null;
      if (operation === "update") {
        return { ok: true, unchanged: true, updated: false, reinstalled: false, message: "当前已是最新版本", package: localSafePackage(existing) };
      }
      return {
        ok: false, code: "ALREADY_INSTALLED", unchanged: true, package: localSafePackage(existing),
        message: "该本地插件的当前版本与内容已安装；如需覆盖修复请使用「同版本重装 / 修复」",
      };
    }
    if (!existing && registry.packages.length >= 64) throw new Error("脚本包数量已达 64 个上限，请先卸载一个");
    const finalEnabled = existing ? existing.enabled !== false : true;
    if (finalEnabled && registry.packages.filter(item => item && item.name !== staged.name && item.enabled !== false).length >= 16) {
      throw new Error("同时启用的脚本包已达 16 个上限；请先停用或卸载一个再安装");
    }
    wasEnabled = !!readState().plugins[id]?.enabled;
    if (wasEnabled) await stop(id);
    const committed = scriptLocal.commitLocalPackage({ staged, registry, existing, sourcePath: payload.path });
    committedDir = committed.destDir;
    staged = null;
    scriptLocal.writeRegistry(registryPath, registry);
    registryTouched = true;
    const updated = !!existing && (previousVersion !== committed.pkg.version || previousSha !== committed.pkg.sha256);
    const reinstalled = operation === "reinstall";
    if (!wasEnabled) {
      return { ok: true, updated, reinstalled, unchanged: false, package: localSafePackage(committed.pkg), message: operation === "update" ? "脚本包已更新" : operation === "reinstall" ? "脚本包已重装 / 修复" : "脚本包已安装" };
    }
    pluginState(id).enabled = true;
    writeState();
    const restarted = await start(id);
    if (!restarted.ok) throw new Error(restarted.message || "脚本宿主重启失败");
    let installed = null;
    try {
      const live = procs.get(id);
      const state = await live?.transport?.session?.manageScriptHost({ method: "list", payload: {} });
      installed = (state?.packages || []).find(item => item.name === stagedName || item.id === committed.pkg.id) || null;
    } catch { installed = null; }
    if (installed && installed.version === committed.pkg.version && scriptPackageReady(installed)) {
      if (committed.previousDir && path.resolve(committed.previousDir) !== path.resolve(committed.destDir)) {
        try {
          const pkgRoot = path.resolve(dataDir, "script-packages");
          const oldDir = path.resolve(committed.previousDir);
          const oldRel = path.relative(pkgRoot, oldDir);
          const stillReferenced = (registry.packages || []).some(item => item && item.destDir && path.resolve(String(item.destDir)) === oldDir);
          if (oldRel && !path.isAbsolute(oldRel) && oldRel !== ".." && !oldRel.startsWith(".." + path.sep) && !stillReferenced) {
            fs.rmSync(oldDir, { recursive: true, force: true });
          }
        } catch { /* 旧版本目录清理失败不影响安装结果 */ }
      }
      return {
        ok: true, updated, reinstalled, unchanged: false,
        package: localSafePackage(installed),
        message: operation === "update" ? "脚本包已更新" : operation === "reinstall" ? "脚本包已重装 / 修复" : "脚本包已安装",
      };
    }
    throw new Error("脚本包已登记但宿主未能加载它；请检查 package.json 入口、依赖与包名");
  } catch (error) {
    if (staged) { scriptLocal.cleanupStage(staged.stageDir); staged = null; }
    if (committedDir) {
      try { fs.rmSync(committedDir, { recursive: true, force: true }); } catch { /* 失败目录清理失败不覆盖原始错误 */ }
      committedDir = "";
    }
    let rolledBack = false;
    if (registryTouched && typeof restoreRegistry === "function") {
      if (wasEnabled) { pluginState(id).enabled = true; writeState(); }
      rolledBack = await restoreRegistry();
    } else if (wasEnabled) {
      pluginState(id).enabled = true;
      writeState();
      try { rolledBack = (await start(id)).ok; } catch { rolledBack = false; }
    } else {
      rolledBack = true;
    }
    return { ok: false, message: actionLabel + "失败：" + String(error?.message || error).slice(0, 500), rolledBack,
      ...(rolledBack ? { warning: "已恢复操作前的脚本包登记与宿主状态。" } : { warning: "操作失败且宿主恢复未完成，请重启 AgentHub 检查。" }) };
  }
}

/** 修改已安装脚本包的渠道声明（providers）与插件参数（options）：只改宿主登记文件，不动包内容。
 *  宿主启用中时重启并验证该包按新声明与参数加载；失败恢复登记与宿主。 */
async function updateScriptPackageMeta(id, payload, { restoreRegistry } = {}) {
  const data = dataDir(id);
  const registryPath = path.join(data, "opencode-packages.json");
  let registryTouched = false;
  let wasEnabled = false;
  try {
    const hasProviders = payload?.providers !== undefined;
    const hasOptions = payload?.options !== undefined;
    if (!hasProviders && !hasOptions) return { ok: false, message: "缺少要修改的渠道声明或插件参数" };
    if (hasProviders && (!Array.isArray(payload.providers) || !payload.providers.length)) {
      return { ok: false, message: "渠道 / Provider ID 至少填写 1 个" };
    }
    const updated = scriptLocal.updateRegistryMeta({
      registryPath,
      id: payload?.id,
      name: payload?.name,
      providers: payload.providers,
      options: payload.options,
      hasProviders,
      hasOptions,
    });
    if (updated.unchanged) return { ok: true, unchanged: true, package: localSafePackage(updated.pkg) };
    registryTouched = true;
    wasEnabled = !!readState().plugins[id]?.enabled;
    if (!wasEnabled) return { ok: true, updated: true, package: localSafePackage(updated.pkg) };
    // 修改渠道声明或 options 必须重建 worker：握手与入口初始化都会读取新值。
    await stop(id);
    pluginState(id).enabled = true;
    writeState();
    const restarted = await start(id);
    if (!restarted.ok) throw new Error(restarted.message || "脚本宿主重启失败");
    let installed = null;
    try {
      const live = procs.get(id);
      const state = await live?.transport?.session?.manageScriptHost({ method: "list", payload: {} });
      installed = (state?.packages || []).find(item => item.name === updated.pkg.name || item.id === updated.pkg.id) || null;
    } catch { installed = null; }
    const sameProviders = !!installed && JSON.stringify([...(installed.providers || [])].sort()) === JSON.stringify([...(updated.pkg.providers || [])].sort());
    const sameOptions = !!installed && stableJson(installed.options || {}) === stableJson(updated.pkg.options || {});
    if (installed && sameProviders && sameOptions && scriptPackageReady(installed)) {
      return { ok: true, updated: true, package: localSafePackage(installed),
        providersChanged: updated.providersChanged === true, optionsChanged: updated.optionsChanged === true };
    }
    if (installed && !sameProviders) {
      throw new Error("宿主未按新的渠道声明重新登记该脚本包；请确认渠道 ID 与插件入口的 provider / auth.provider 一致");
    }
    if (installed && !sameOptions) {
      throw new Error("宿主未按新的插件参数重新加载该脚本包，请检查入口是否接受第二个 options 参数");
    }
    throw new Error("配置已写入，但宿主未能加载该脚本包；请检查插件入口、依赖与参数后重试");
  } catch (error) {
    let rolledBack = false;
    if (registryTouched && typeof restoreRegistry === "function") {
      if (wasEnabled) { pluginState(id).enabled = true; writeState(); }
      rolledBack = await restoreRegistry();
    } else if (wasEnabled) {
      try { rolledBack = (await start(id)).ok; } catch { rolledBack = false; }
    } else {
      rolledBack = true;
    }
    return { ok: false, message: "修改脚本包配置失败：" + String(error?.message || error).slice(0, 500), rolledBack,
      ...(rolledBack ? { warning: "已恢复修改前的脚本包登记与宿主状态。" } : { warning: "修改失败且宿主恢复未完成，请重启 AgentHub 检查。" }) };
  }
}

/** Signed script-host package manager entry. Package operations are control
 * plane calls and remain separate from provider execution and account grants. */
async function manageScriptHost(id, method, payload = {}) {
  const item = find(id);
  if (!item || item.invalid || item.manifest.schema !== 2
    || !item.manifest.capabilities?.includes("ai.opencode-host@1")) {
    return { ok: false, message: "OpenCode 脚本宿主未安装或不可用" };
  }
  if (!extensionAuthorized(item.manifest, pluginState(id))) return { ok: false, message: "请先授权 OpenCode 脚本宿主" };
  if (!["catalog", "list", "install", "installLocal", "update", "reinstall", "updateMeta", "uninstall", "setEnabled", "setChannelEnabled", "auth"].includes(method)) {
    return { ok: false, message: "Unknown script host operation" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, message: "Invalid script host request" };
  }
  const registryPath = path.join(dataDir(id), "opencode-packages.json");
  const mutating = ["install", "installLocal", "update", "reinstall", "updateMeta", "uninstall", "setEnabled", "setChannelEnabled"].includes(method);
  const restoreRegistry = async () => {
    if (!mutating) return false;
    let rolledBack = false;
    try {
      if (previousRegistry) {
        const temporary = registryPath + ".rollback-" + crypto.randomBytes(6).toString("hex");
        try { fs.writeFileSync(temporary, previousRegistry, { flag: "wx", mode: 0o600 }); fs.renameSync(temporary, registryPath); }
        finally { try { fs.rmSync(temporary, { force: true }); } catch {} }
      } else fs.rmSync(registryPath, { force: true });
      if (readState().plugins[id]?.enabled) {
        await stop(id);
        pluginState(id).enabled = true;
        writeState();
        rolledBack = (await start(id)).ok;
      } else {
        rolledBack = true;
      }
    } catch { rolledBack = false; }
    return rolledBack;
  };
  let previousRegistry;
  return pluginOperation(id, async () => {
    try {
      // 控制面请求遇到“已启用但尚未就绪”的宿主时主动等待或拉起，而不是把冷启动的
      // 过渡态直接当成错误返回。首次打开插件市场会并发请求已装列表与目录，宿主启动
      // 需要数秒；旧行为会让首屏必现“正在启动”提示，用户点重试时宿主已就绪又立即成功。
      let hostProc = procs.get(id);
      if (!hostProc?.transport?.ready || !hostProc.transport.session) {
        if (readState().plugins[id]?.enabled !== true) return { ok: false, message: "请先启用 OpenCode 脚本宿主" };
        let started = null;
        if (hostProc?.starting && hostProc.startPromise) started = await hostProc.startPromise;
        else if (!hostProc?.starting) started = await start(id);
        else {
          // 兼容没有共享启动 Promise 的旧进程对象：有限等待其完成，避免无限挂起。
          const deadline = Date.now() + 45000;
          while (Date.now() < deadline) {
            hostProc = procs.get(id);
            if (hostProc?.transport?.ready && hostProc.transport.session) break;
            if (!hostProc?.starting) { started = await start(id); break; }
            await new Promise(resolve => setTimeout(resolve, 150));
          }
        }
        hostProc = procs.get(id);
        if ((!hostProc?.transport?.ready || !hostProc.transport.session) && started && !started.ok) {
          return { ok: false, message: started.message || "OpenCode 脚本宿主启动失败，请稍后重试" };
        }
        if (!hostProc?.transport?.ready || !hostProc.transport.session) {
          return { ok: false, message: "OpenCode 脚本宿主尚未就绪，请稍后重试" };
        }
      }
      if (mutating) {
        try {
          if (fs.statSync(registryPath).size > 2 * 1024 * 1024) return { ok: false, message: "脚本包登记文件超过安全读取上限，已取消操作" };
          previousRegistry = fs.readFileSync(registryPath);
        } catch (error) { if (error.code !== "ENOENT") return { ok: false, message: "无法备份脚本包登记文件，已取消操作" }; }
      }
      // 安装/卸载要下载与解包依赖：宿主内部下载总预算 10 分钟，RPC 超时要留出余量，
      // 否则宿主还在下载，这边已先判超时并回滚（旧值 5 分钟短于宿主自身预算）。
      if (method === "installLocal") {
        return await installLocalScriptPackage(id, payload, { restoreRegistry, mode: "install" });
      }
      if (method === "updateMeta") {
        return await updateScriptPackageMeta(id, payload, { restoreRegistry });
      }
      if (method === "update" || method === "reinstall") {
        let localPackage = null;
        try {
          const registry = scriptLocal.readRegistry(registryPath);
          const target = String(payload.id || payload.name || "").slice(0, 180);
          localPackage = (registry.packages || []).find(item => item && (item.id === target || item.name === target)) || null;
        } catch { localPackage = null; }
        if (localPackage && String(localPackage.source || "").startsWith("local:")) {
          const originalSourcePath = String(localPackage.source).slice(6).trim();
          if (!originalSourcePath) {
            return { ok: false, message: "本地脚本包原始来源路径缺失，无法按原来源更新或重装；请卸载后重新安装" };
          }
          // 更新/重装必须使用登记中的原始来源，不接受调用方临时改路径，避免静默换源。
          return await installLocalScriptPackage(id, { ...payload, path: originalSourcePath }, { restoreRegistry, mode: method });
        }
      }
      const result = await hostProc.transport.session.manageScriptHost({ method, payload },
        { timeoutMs: ["install", "update", "reinstall", "uninstall"].includes(method) ? 660000 : (method === "updateMeta" || method === "setChannelEnabled" ? 120000 : 60000) });
      const retryFailedPackage = method === "setEnabled" && payload?.enabled === true && payload?.retry === true;
      if (!result.ok || (result.unchanged && !retryFailedPackage) || !mutating) return publicPackageResult(result);
      const wasEnabled = !!readState().plugins[id]?.enabled;
      if (!wasEnabled) return publicPackageResult(result);
      await stop(id);
      pluginState(id).enabled = true;
      writeState();
      const restarted = await start(id);
      let operationReady = restarted.ok;
      if (operationReady) {
        try {
          const live = procs.get(id);
          const state = await live?.transport?.session?.manageScriptHost({ method: "list", payload: {} });
          const packages = Array.isArray(state?.packages) ? state.packages : [];
          const findInstalled = () => packages.find(pkg => (result.package?.name && pkg.name === result.package.name)
            || (result.package?.id && pkg.id === result.package.id) || (payload?.name && pkg.name === payload.name));
          if (method === "install" || method === "update" || method === "reinstall") {
            const installed = findInstalled() || (payload?.id ? packages.find(pkg => pkg.id === payload.id) : null);
            operationReady = !!installed && scriptPackageReady(installed)
              && (!result.package?.version || installed.version === result.package.version);
          } else if (method === "uninstall") {
            operationReady = !packages.some(pkg => pkg.id === payload?.id || pkg.name === payload?.name);
          } else if (method === "setChannelEnabled") {
            const installed = packages.find(pkg => pkg.id === payload?.id || pkg.name === payload?.name);
            if (!installed) operationReady = false;
            else {
              const channelEnabled = installed.channelEnabled && typeof installed.channelEnabled === "object" ? installed.channelEnabled : {};
              const enabledChannels = Array.isArray(installed.enabledChannels)
                ? installed.enabledChannels
                : (installed.providers || []).filter(channel => channelEnabled[channel] !== false);
              const stateSaved = channelEnabled[payload.channel] === payload.enabled;
              const channelApplied = payload.enabled ? enabledChannels.includes(payload.channel) : !enabledChannels.includes(payload.channel);
              const runtimeConsistent = installed.enabled === false
                || (enabledChannels.length === 0 ? installed.runtimeStatus === "channels-disabled" : installed.runtimeLoaded === true);
              operationReady = stateSaved && channelApplied && runtimeConsistent;
            }
          } else if (method === "updateMeta") {
            const installed = packages.find(pkg => (result.package?.id && pkg.id === result.package.id) || pkg.id === payload?.id || pkg.name === payload?.name);
            operationReady = !!installed && scriptPackageReady(installed);
            if (operationReady && result.providersChanged && Array.isArray(result.package?.providers)) {
              const liveProviders = Array.isArray(installed.providers) ? [...installed.providers].sort() : [];
              const savedProviders = [...result.package.providers].sort();
              operationReady = JSON.stringify(liveProviders) === JSON.stringify(savedProviders)
                && (installed.channelEnabled && typeof installed.channelEnabled === "object"
                  ? stableJson(installed.channelEnabled) === stableJson(result.package.channelEnabled || {}) : true);
            }
            if (operationReady && result.optionsChanged) {
              operationReady = stableJson(installed.options || {}) === stableJson(result.package?.options || {});
            }
          } else if (method === "setEnabled") {
            const installed = packages.find(pkg => pkg.id === payload?.id || pkg.name === payload?.name);
            operationReady = !!installed && installed.enabled === payload?.enabled
              && (payload?.enabled === false || scriptPackageReady(installed));
          } else {
            operationReady = false;
          }
        } catch { operationReady = false; }
      }
      if (operationReady) {
        if ((method === "install" || method === "update" || method === "reinstall") && result.previousDir) {
          cleanupPreviousPackageDir(id, result.previousDir);
        }
        return publicPackageResult(result);
      }
      const rolledBack = await restoreRegistry();
      return { ...publicPackageResult(result), hostRestartFailed: true, rolledBack,
        warning: rolledBack ? "新脚本包未能启动，已恢复原登记并重新启动旧版本。失败版本文件保留在本机数据目录。"
          : "脚本包变更后的宿主启动失败；旧登记已尝试恢复，但宿主未能重新启动，请重启 AgentHub 检查。" };
    } catch (error) {
      // RPC 超时/连接中断（宿主进程崩溃或被重启）在这里统一收敛：
      // 不把异常抛给渲染层当作 IPC 失败，而是给出可操作的说明；
      // 变更类操作还要恢复操作前的登记文件并重启宿主，避免半完成状态残留。
      const message = String(error?.message || error).slice(0, 300);
      const rolledBack = await restoreRegistry();
      return { ok: false, message: (method === "install" || method === "uninstall" ? "脚本宿主操作超时或连接中断" : "脚本宿主操作失败") + "：" + message,
        ...(mutating ? { rolledBack, ...(rolledBack ? { warning: "操作中断，已恢复操作前的脚本包登记并重新启动宿主。" } : { warning: "操作中断；已尝试恢复旧登记，但宿主未能重新启动，请重启 AgentHub 检查。" }) } : {}) };
    }
  });
}
// 调用方拿到的是快照的防御性拷贝（元素与数组都新建）：测试与上层有对 channels 原地
// sort 的用法，绝不能让它们变异到缓存本体。
function snapshotView() {
  return sessionSnapshot.value.map(item => ({ ...item, permissions: [...item.permissions], channels: [...item.channels] }));
}

async function stop(id) {
  const p = procs.get(id);
  if (p) {
    p.stopping = true;
    clearTimeout(p.restartTimer);
  }
  const st = readState();
  if (st.plugins[id]) {
    st.plugins[id].enabled = false;
    writeState();
  }
  if (p?.transport) await p.transport.stop();
  else if (p) killTree(p.child);
  invalidateSessionSnapshot();
  return { ok: true };
}

async function toggle(id, enabled) {
  const item = find(id);
  if (!item || item.invalid) return { ok: false, message: "插件未安装或已损坏" };
  const st = pluginState(id);
  if (enabled) {
    const r = await start(id);
    if (!r.ok) return r;
    st.enabled = true;
    writeState();
    return { ok: true };
  }
  st.enabled = false;
  writeState();
  await stop(id);
  return { ok: true };
}

async function resumeEnabled({ schema } = {}) {
  // 各插件进程相互独立，并行拉起可缩短应用启动后“脚本宿主已启用但还没就绪”的窗口；
  // 单个插件失败仍只影响自身，不阻断其它插件启动。
  const pending = [];
  for (const item of scan()) {
    if (item.invalid) continue;
    if (schema !== undefined && item.manifest.schema !== schema) continue;
    const st = pluginState(item.manifest.id);
    if (!st.enabled) continue;
    pending.push((async () => {
      try { await start(item.manifest.id); } catch { /* 单个失败不影响其它插件 */ }
    })());
  }
  await Promise.all(pending);
}

function killAll() {
  for (const [, p] of procs) {
    p.stopping = true;
    clearTimeout(p.restartTimer);
    if (p.transport) {
      p.transport.stopping = true;
      p.transport.closed = true;
      p.transport.ready = false;
      p.transport.revoke?.();
      p.transport.peer?.close(new Error("Host shutting down"));
      killTree(p.transport.child);
    }
    killTree(p.child);
  }
  invalidateSessionSnapshot();
  for (const [, w] of windows) {
    try { if (!w.isDestroyed()) w.close(); } catch { /* 已关闭 */ }
  }
}

// ===== 安装 / 卸载 =====
async function renameRetry(from, to, tries = 5) {
  for (let i = 0; i < tries; i++) {
    try { fs.renameSync(from, to); return; }
    catch (e) {
      if (i === tries - 1) {
        // Windows 上插件进程退出后 .node / DLL 可能还被扫描器或加载器占着
        if (process.platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
          throw new Error("文件被占用，插件目录暂时无法替换；请稍后重试，或关闭杀毒软件的实时扫描");
        }
        throw e;
      }
      await sleep(400);
    }
  }
}

async function install(zipPath) {
  await installGate.acquire();
  let stage;
  let hadOld = false;
  let transaction, installedId, wasRunning = false;
  const restoreState = (id, enabled) => { pluginState(id).enabled = enabled; writeState(); };
  try {
    ensureClean();
    installing = true;
    recoverActivation(pluginsRoot(), restoreState);
    const size = fs.statSync(zipPath).size;
    if (size > MAX_ZIP_BYTES) return { ok: false, message: "插件包超过 200MB" };
    const schema = await extensionPackage.packageSchema(zipPath);
    if (![1, 2].includes(schema)) return { ok: false, message: "插件 schema 不支持" };
    const prepared = schema === 2
      ? await extensionPackage.stagePackage(zipPath, { parentDir: pluginsRoot(), verification: extensionVerification() })
      : await extensionPackage.stageLegacyPackage(zipPath, { parentDir: pluginsRoot() });
    const root = stage = prepared.stageDir;
    const parsed = readManifest(root);
    if (!parsed.ok) return { ok: false, message: parsed.reason };
    const m = parsed.manifest;
    installedId = m.id;
    const dest = pluginDir(m.id);
    hadOld = fs.existsSync(dest);
    if (hadOld) {
      const old = readManifest(dest);
      if (!old.ok || (old.manifest.schema || 1) !== (m.schema || 1) || m.schema === 2 && old.manifest.publisher !== m.publisher) return { ok: false, message: "禁止跨 schema 或发布者替换已有插件" };
      if (m.schema === 2 && old.manifest.dataSchema !== m.dataSchema) return { ok: false, message: "插件私有数据版本变化需要迁移支持，已保持旧版" };
    }
    wasRunning = isRunning(m.id);
    // 全新安装 = 装完即用：签名声明内的权限与渠道在下面一次性授权，安装后直接启用并启动，
    // 用户不再需要先去开关一次才能看到执行来源。更新保持用户原有的启停选择。
    const wasEnabled = hadOld ? !!pluginState(m.id).enabled : true;
    // stop() 已等待子进程退出；这里只留一个很短的句柄释放窗口，替换时的 EPERM/EBUSY 由 renameRetry 继续覆盖。
    if (wasRunning) { await stop(m.id); await sleep(120); }

    fs.mkdirSync(pluginsRoot(), { recursive: true });
    transaction = new ActivationTransaction({ root: path.dirname(root), id: m.id, stageDir: root, priorEnabled: wasEnabled });
    await transaction.activate(renameRetry);

    const st = pluginState(m.id);
    let stChanged = pruneAuthorization(m, st);
    // 任意 schema2 安装（升级、重装、目录被手删但状态残留）：把清单新声明的渠道补进
    // 既有自动授权。无授权对象时它是 no-op，全新授权由下面的 auto-grant 整体覆盖。
    if (m.schema === 2 && mergeDeclaredChannels(m, st)) stChanged = true;
    // 存量自动授权同样要补隐含权限（仅 auto:true，用户手选子集不动）
    if (m.schema === 2 && mergeImpliedPermissions(m, st)) stChanged = true;
    if (stChanged) writeState();
    // 自动授权只给插件自己签名声明的 required 权限与全部声明渠道：
    // 不越出清单，也不替用户扩展 optional 权限（例如读取请求头）。
    // 唯一例外是 impliedPermissions()——它只认清单里已逐个列明头名的精确申报，
    // 那种情况下再要一次人工勾选只会造成静默失效，不带来任何安全收益。
    let autoGranted = false;
    if (!hadOld && m.schema === 2 && !extensionAuthorized(m, st)) {
      st.authorization = { publisherId: m.publisher, permissions: [...new Set([...m.permissions.required, ...impliedPermissions(m)])], channels: [...declaredChannelsOf(m)], auto: true };
      autoGranted = true;
    }
    st.enabled = wasEnabled && (m.schema !== 2 || extensionAuthorized(m, st));
    writeState();

    let warning = "";
    if (st.enabled && (wasRunning || !hadOld)) {
      const r = await start(m.id);
      if (!r.ok) {
        warning = r.message;
        st.enabled = false;
        writeState();
        if (hadOld) {
          await stop(m.id);
          transaction.rollback(restoreState);
          transaction = null;
          const restored = wasRunning ? await start(m.id) : { ok: true };
          return { ok: false, message: restored.ok ? "新版插件启动失败，已恢复旧版" : "新版失败，旧版目录已恢复但重启失败", rollback: restored.ok };
        }
      }
    }
    transaction.commit();
    // 装成功 = 用户（或自动流）把它装回来了：清掉卸载抑制标记，恢复对该插件的自动跟随。
    if (state && state.suppressed && state.suppressed[m.id]) {
      delete state.suppressed[m.id];
      writeState();
    }
    // 新装插件把声明渠道显式固定到它，等同于用户在「设置」里点一次「全部固定」。
    // 自定义提供商占用、已绑定到其它来源、当前不可用的渠道由回调自行跳过。
    let autoBound = null;
    if (!hadOld && m.schema === 2 && isRunning(m.id)) {
      try { autoBound = await (ctx?.onExtensionActivated?.(m) ?? null); } catch { autoBound = null; }
    }
    return { ok: true, id: m.id, name: displayName(m), version: m.version, updated: hadOld, warning, autoGranted,
      autoEnabled: !hadOld && st.enabled && isRunning(m.id), autoBound,
      requiresAuthorization: m.schema === 2 && !extensionAuthorized(m, st) };
  } catch (e) {
    if (transaction && !transaction.committed) {
      try {
        if (installedId) await stop(installedId);
        transaction.rollback(restoreState);
        if (wasRunning && installedId) await start(installedId);
      } catch { return { ok: false, message: "插件激活失败且恢复未完成，已保留 journal 与备份" }; }
    }
    return { ok: false, message: String((e && e.message) || e) };
  } finally {
    installing = false;
    installGate.release();
    if (stage) { try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* 忽略 */ } }
  }
}

function closeWindow(id) {
  const w = windows.get(id);
  if (w) {
    try { if (!w.isDestroyed()) w.close(); } catch { /* 已关闭 */ }
    windows.delete(id);
  }
}

// ===== 主题令牌：让插件界面与主壳同一套色板 =====
// 插件界面是**独立文档**（独立 BrowserWindow / iframe），读不到主壳的 :root 变量。
// 宿主把同一份设计令牌发过去，插件页面按这套变量写样式就能与主壳逐字同色。
// 令牌表由 tools/gen-theme-tokens.cjs 从 src/styles/global.css 生成（单一事实源，
// 不手抄，避免两处色板漂移；npm test 里有漂移检查兜底）。
let tokensCache;
function themeTokens() {
  if (tokensCache !== undefined) return tokensCache;
  try {
    tokensCache = JSON.parse(fs.readFileSync(path.join(__dirname, "theme-tokens.json"), "utf8"));
  } catch {
    // 生成物缺失（未跑生成脚本 / 打包漏带）：退化成"不注入"，绝不影响插件能否打开
    tokensCache = null;
  }
  return tokensCache;
}

/** 当前主题（只认 light，其余一律按暗色 —— 与 config.cjs 的归一化同口径） */
function currentTheme() {
  return config.get().theme === "light" ? "light" : "dark";
}

/** 当前主题的令牌表；生成物缺失时返回空对象 */
function themeVars(theme) {
  const t = themeTokens();
  if (!t) return {};
  const vars = theme === "light" ? t.light : t.dark;
  return vars && typeof vars === "object" ? vars : {};
}

/** 当前主题令牌 → 一段可直接 insertCSS 的 `:root{...}` 块（无令牌时返回空串） */
function themeCss(theme) {
  const vars = themeVars(theme);
  const body = Object.entries(vars).map(([k, v]) => `${k}:${v};`).join("");
  return body ? `:root{${body}}` : "";
}

/** 插件窗口的初始底色：跟随宿主主题。
 *  原来是写死的暗色 —— 亮色主题下开插件窗口会先闪一块纯黑，观感与主壳完全脱节。 */
function themeBackground() {
  return themeVars(currentTheme())["--bg"] || "#0a0c0f";
}

async function uninstall(id) {
  const item = find(id);
  if (!item) return { ok: false, message: "插件不存在" };
  await stop(id);
  closeWindow(id);
  const dir = pluginDir(id);
  try {
    if (fs.existsSync(dir)) {
      // stop 是异步收尾，Windows 下 .node/DLL 可能还被加载器占着，先让出卸载窗口（同 install 的做法）；
      // 随后的 renameRetry 会在文件仍被占用时继续重试。
      await sleep(120);
      // 垃圾桶必须放成点前缀的同级目录：scan 只走非点开头目录（否则半删的残留 manifest
      // 会被扫成第二个同 id 插件），cleanupStale 按 `.removed-` 前缀在下次启动清掉。
      // 旧写法 `dir + ".removed-…"` 既不在扫描盲区、也永远匹配不上清理前缀。
      const trash = path.join(pluginsRoot(), `.removed-${Date.now()}-${id}`);
      await renameRetry(dir, trash);
      try { fs.rmSync(trash, { recursive: true, force: true }); } catch { /* 下次启动清理 */ }
    }
  } catch (e) {
    return { ok: false, message: String((e && e.message) || e) };
  }
  const st = readState();
  delete st.plugins[id];
  // 用户主动卸载：记下抑制标记，后台自动安装据此不再把它静默装回（见 feed.plan）。
  // 直到他在外置插件目录里手动点「安装」，install 成功分支再清掉。
  st.suppressed[id] = true;
  writeState();
  procs.delete(id);
  invalidateSessionSnapshot();
  return { ok: true };
}

// ===== 打开界面 =====
async function open(id) {
  const item = find(id);
  if (!item || item.invalid) return { ok: false, message: "插件未安装或已损坏" };
  const m = item.manifest;
  if (!m.ui || !m.ui.url) return { ok: false, message: "插件没有界面" };
  const r = await start(id);
  if (!r.ok) return r;
  const st = pluginState(id);
  st.enabled = true;
  writeState();

  const { BrowserWindow } = require("electron");
  let win = windows.get(id);
  if (win && !win.isDestroyed()) { win.focus(); return { ok: true }; }

  try {
    win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: m.ui.title || displayName(m),
    autoHideMenuBar: true,
    show: false,
    // 底色跟随宿主主题（原来是写死的暗色，亮色主题下会先闪一块纯黑）
    backgroundColor: themeBackground(),
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
  } catch (e) {
    return { ok: false, message: String((e && e.message) || e) };
  }

  const key = m.ui.tokenStorageKey ? String(m.ui.tokenStorageKey) : "";
  const token = pluginState(id).token;
  const css = themeCss(currentTheme());
  let injected = false;
  win.webContents.on("did-finish-load", () => {
    // 每次加载都注入一次（含 reload 之后）：插件是独立文档，读不到主壳的 :root 变量。
    // 注入失败不能挡住窗口显示 —— 第三方页面可能带 CSP，insertCSS 会 reject。
    const show = () => { try { win.show(); } catch { /* 窗口已销毁 */ } };
    const apply = css ? win.webContents.insertCSS(css).catch(() => {}) : Promise.resolve();
    apply.then(() => {
      if (injected) { show(); return; }
      injected = true;
      if (!key) { show(); return; }
      win.webContents
        .executeJavaScript(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(token)}); true;`)
        .then(() => win.webContents.reload())
        .catch(show);
    });
  });
  win.on("closed", () => { windows.delete(id); });
  windows.set(id, win);
  win.loadURL(m.ui.url);
  return { ok: true };
}

// ===== 生命周期 =====
function cleanupStale() {
  let names = [];
  try { names = fs.readdirSync(pluginsRoot()); } catch { return; }
  for (const n of names) {
    if (n.startsWith(".incoming-") || n.startsWith(".bak-") || n.startsWith(".removed-")) {
      try { fs.rmSync(path.join(pluginsRoot(), n), { recursive: true, force: true }); } catch { /* 下次再清 */ }
    }
  }
}

let cleaned = false;
function ensureClean() {
  if (cleaned || installing) return; // 安装中不清理，避免误删暂存目录
  recoverActivation(pluginsRoot(), (id, enabled) => { pluginState(id).enabled = enabled; writeState(); });
  cleaned = true;
  cleanupStale();
}

function init(o) {
  ctx = o;
}

module.exports = {
  init, list, install,
  // 权限判据（纯函数）对外可见，便于被稳定断言：申报与授予之间的对应关系一旦断裂，
  // 表现是"清单里写了却收不到"，没有任何其它信号会提示，所以必须由断言守着。
  impliedPermissions, mergeImpliedPermissions,
  suppressedAutoInstall: () => new Set(Object.keys(readState().suppressed || {})),
  uninstall: id => pluginOperation(id, () => uninstall(id)),
  toggle: (id, enabled) => pluginOperation(id, () => toggle(id, enabled)),
  open: id => pluginOperation(id, () => open(id)),
  start: id => pluginOperation(id, () => start(id)),
  stop: id => pluginOperation(id, () => stop(id)),
  resumeEnabled, killAll,
  pluginDir, dataDir, pluginsRoot,
  embedUrl, bridgeOf, tokenOf,
  authorize: (id, args) => pluginOperation(id, () => authorize(id, args)),
  providerSessions,
  manageScriptHost,
};
