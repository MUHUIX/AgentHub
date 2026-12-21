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
// 小浣熊登录文件（auth.json）路径解析自测：新版 profile 优先、旧版兜底、登出后可重建
// 运行：node scripts/test-raccoon-auth-paths.cjs

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ah-raccoon-auth-"));
const HOME = path.join(TMP, "home");
const APPDATA = path.join(TMP, "appdata");
const XDG = path.join(TMP, "xdg-config");
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;
process.env.APPDATA = APPDATA;
process.env.XDG_CONFIG_HOME = XDG;
for (const dir of [HOME, APPDATA, XDG]) fs.mkdirSync(dir, { recursive: true });

const raccoonAuth = require("../electron/backend/proxy/raccoonAuth.cjs");

const NEW_HOME = path.join(HOME, ".office-raccoon", "agent");
const APP_NEW_HOME =
  process.platform === "win32"
    ? path.join(APPDATA, "office-raccoon", "agent")
    : process.platform === "darwin"
      ? path.join(HOME, "Library", "Application Support", "office-raccoon", "agent")
      : path.join(XDG, "office-raccoon", "agent");
const OLD_HOME = path.join(HOME, ".box-agent");
const NEW_AUTH = path.join(NEW_HOME, "config", "auth.json");
const APP_NEW_AUTH = path.join(APP_NEW_HOME, "config", "auth.json");
const OLD_AUTH = path.join(OLD_HOME, "config", "auth.json");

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

function writeAuth(file, token, refresh) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ access_token: token, refresh_token: refresh, office_identity: "personal" }, null, 2));
}

try {
  // 1. 候选顺序固定：~/.office-raccoon/agent（应用数据目录下同构）→ 旧版 ~/.box-agent
  resetHome();
  const homes = raccoonAuth.agentHomeCandidates();
  ok(homes[0] === NEW_HOME, "候选首位是 ~/.office-raccoon/agent");
  ok(homes.includes(OLD_HOME), "候选包含旧版 ~/.box-agent");
  if (process.platform !== "darwin") ok(homes[1] === APP_NEW_HOME, "第二候选是应用数据目录下的 office-raccoon/agent");
  ok(raccoonAuth.candidateAuthFiles().every((f) => f.endsWith(path.join("config", "auth.json"))), "auth 候选均落在各自 config/auth.json");

  // 2. 什么都没装：沿用旧路径（保持历史行为）
  resetHome();
  ok(raccoonAuth.authFile() === OLD_AUTH, "未安装任何客户端时回退旧版 auth.json 路径");

  // 3. 仅旧版 auth.json 存在：读取旧版
  resetHome();
  writeAuth(OLD_AUTH, "old-access", "old-refresh");
  ok(raccoonAuth.authFile() === OLD_AUTH, "仅旧版 login 文件存在时返回旧版路径");
  ok(raccoonAuth.readTokens().accessToken === "old-access", "旧版 auth.json 可正常读取");

  // 4. 新旧 auth.json 都在：新版优先，读写都走新版，旧版不被改动
  resetHome();
  writeAuth(OLD_AUTH, "old-access", "old-refresh");
  writeAuth(NEW_AUTH, "new-access", "new-refresh");
  ok(raccoonAuth.authFile() === NEW_AUTH, "新旧 auth.json 都在时优先新版");
  ok(raccoonAuth.readTokens().accessToken === "new-access", "读取到的是新版凭据");
  const w = raccoonAuth.writeTokens({ accessToken: "new-access-2", refreshToken: "new-refresh-2" });
  ok(w.ok && w.file === NEW_AUTH, "写回落在新版 auth.json");
  ok(JSON.parse(fs.readFileSync(NEW_AUTH, "utf8")).access_token === "new-access-2", "新版 auth.json 内容已更新");
  ok(JSON.parse(fs.readFileSync(OLD_AUTH, "utf8")).access_token === "old-access", "旧版 auth.json 不被误改");

  // 5. 新版 profile 已安装但 auth.json 被「退出登录」删除：目标仍是新版路径（供切号重建）
  resetHome();
  fs.mkdirSync(NEW_HOME, { recursive: true });
  ok(raccoonAuth.authFile() === NEW_AUTH, "新版 agentHome 在而 auth.json 缺失时返回新版路径（切号重建目标）");
  ok(raccoonAuth.readAuth() === null, "auth.json 缺失时 readAuth 返回 null");

  // 6. 仅应用数据目录下的新版 profile 有 auth.json
  resetHome();
  writeAuth(APP_NEW_AUTH, "app-access", "app-refresh");
  ok(raccoonAuth.authFile() === APP_NEW_AUTH, "应用数据目录新版 profile 的 auth.json 能被识别");
  ok(raccoonAuth.readTokens().accessToken === "app-access", "应用数据目录新版凭据可读取");

  // 7. 两个新版根都有 auth.json：~/.office-raccoon/agent 优先
  resetHome();
  writeAuth(APP_NEW_AUTH, "app-access", "app-refresh");
  writeAuth(NEW_AUTH, "new-access", "new-refresh");
  ok(raccoonAuth.authFile() === NEW_AUTH, "两个新版根都有 auth.json 时优先 ~/.office-raccoon/agent");

  // 8. 仅旧版目录存在（auth.json 被删）：重建目标仍是旧版
  resetHome();
  fs.mkdirSync(OLD_HOME, { recursive: true });
  ok(raccoonAuth.authFile() === OLD_AUTH, "仅旧版 agentHome 存在时重建目标为旧版路径");
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "OK" : "FAIL"} 小浣熊登录文件路径自测：${pass} 项通过，${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
