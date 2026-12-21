/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-22
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · WorkBuddy 双区桌面客户端本机环境探测（进程检测 / 关闭 / 启动 / 安装定位）
//
// 为什么切号前必须关客户端：WorkBuddy 桌面端在内存里持有当前登录态，运行期间会刷新并把它
// 回写进登录文件（5.13.1 起 ~/.workbuddy/auth\workbuddy-desktop*.info；旧版在
// %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\）。
// 不关进程直接切号，客户端一刷新就把刚写入的新账号覆盖回旧账号。所以切号顺序是
// 「关进程 → 等退出 → 再读文件 → 写回 → 校验 → 拉起」，读文件必须在关进程之后（退出瞬间的回写已落定）。
//
// 进程名必须精确、绝不通配：WorkBuddy 的数据目录叫 CodeBuddyExtension，同机往往还装着腾讯
// CodeBuddy（CodeBuddy.exe）与 Trae 系列——进程名一旦带上 "CodeBuddy" 就是误杀他人进程的事故。
//   中国区 WorkBuddy.exe / 国际版 WorkBuddyAI.exe 是两个互不相干的进程，双区各自独立、互不牵连。
//   5.13.1 起加载器（WorkBuddy.exe / WorkBuddyAI.exe）把主程序拉成 versions\<ver>\WorkBuddy-app.exe
//   新进程名；taskkill 树只能从加载器这一头杀，但「是否在跑」的判定与「正跑的 exe 路径」反查
//   必须认新进程名——只认旧名会把跑着的 5.13.1 误判为没在跑，不关进程直接写文件，
//   客户端一刷新就把刚写入的新账号覆盖回旧账号（切号假成功）。双名都认，新旧客户端通吃。
//
// exe 定位三级（找不到就由调用方降级为「仅切换 + 提示手动重启」，绝不关掉打不开的东西）：
//   ① 运行中进程反查（切号时客户端通常正跑，最可靠；5.13.1 起新名 WorkBuddy-app.exe 排在旧名后兜底查）
//   ② 注册表 Uninstall 项的 DisplayIcon（覆盖装在非标准盘符的情况，本机实测装在 E:）
//   ③ 安装目录候选表
// 注册表反查按 DisplayIcon 的文件名（而非 DisplayName）归属渠道——「WorkBuddy AI 5.6.2」的
// DisplayName 也含 "WorkBuddy"，用名字匹配会串区，用可执行文件名匹配天然区分。
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execSync, spawn } = require("node:child_process");

/** 渠道 → 客户端显示名 + 进程/可执行文件名（双区共用一个 auth 目录，只能靠这两样区分） */
const WB_CLIENTS = {
  workbuddy: { label: "WorkBuddy CN", exe: "WorkBuddy.exe" },
  workbuddy_ai: { label: "WorkBuddy AI", exe: "WorkBuddyAI.exe" },
};

function clientOf(channel) {
  return WB_CLIENTS[channel] || WB_CLIENTS.workbuddy;
}

/** 渠道 → 进程名候选（加载器旧名在前 + 5.13.1+ 主程序新名）。
 *  ⚠ 只作信息用途；**杀进程与在跑判定都不走这张表**（分别在 killWorkbuddy /
 *  isWorkbuddyRunning 里按渠道加载器名与路径归属处理，绝不通配共用新名，防跨区误杀）。 */
function procNamesOf(channel) {
  return [clientOf(channel).exe, "WorkBuddy-app.exe"];
}

/** 200ms 粒度无损休眠（不占 CPU，对齐 raccoonClient.syncSleep） */
function syncSleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* 降级兜底 */ }
  }
}

/** tasklist 单进程探测：命中输出含 ".exe"，未命中输出中文提示（兜底输出乱码也不影响判定） */
function procRunning(name) {
  if (process.platform !== "win32") return false;
  try {
    const out = execSync(`tasklist /FI "IMAGENAME eq ${name}" /NH`, { encoding: "utf8", windowsHide: true, timeout: 8000 });
    return /\.exe/i.test(out);
  } catch {
    return false;
  }
}

/** 取运行中的主程序进程（5.13.1+ 的 WorkBuddy-app.exe），输出 [{pid, exe}]；取不到返回 []。
 *  一次调用同时拿 PID 与路径：双区共用同一进程名，只能按 exe 路径归属渠道（见 exeBelongsToChannel）。
 *  输出行格式 `PID|路径` 由 '-f' 格式化字符串拼出——整条命令只含单引号：内嵌双引号在
 *  cmd.exe /c 的二次解析里会把 `$` 泄漏成命令名（实测报「'$' 不是内部或外部命令」），绝不再踩。 */
function runningAppProcs() {
  if (process.platform !== "win32") return [];
  try {
    const out = execSync(
      `powershell -NoProfile -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process -Name WorkBuddy-app -ErrorAction SilentlyContinue | ForEach-Object { ('{0}|{1}' -f $_.Id, $_.Path) }"`,
      { encoding: "utf8", windowsHide: true, timeout: 8000 }
    );
    const rows = [];
    for (const line of String(out).split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\|(.+)$/);
      if (m && m[2].trim()) rows.push({ pid: Number(m[1]), exe: m[2].trim() });
    }
    return rows;
  } catch {
    return [];
  }
}

/** 进程 exe 路径是否落在本渠道的安装段之下（...\\WorkBuddy\\... 或 ...\\WorkBuddyAI\\...）。
 *  路径按目录段精确匹配（大小写不敏感），避免 WorkBuddyAI 误配 \\WorkBuddy\\ 前缀。 */
function exeBelongsToChannel(exePath, channel) {
  const stem = clientOf(channel).exe.replace(/\.exe$/i, "").toLowerCase();
  const parts = String(exePath).toLowerCase().replace(/\//g, "\\").split("\\");
  return parts.slice(0, -1).includes(stem);
}

/** 指定渠道的客户端是否在运行（双代都认：加载器旧名 + 5.13.1 主程序新名按路径归属渠道） */
function isWorkbuddyRunning(channel) {
  let main = procRunning(clientOf(channel).exe);
  if (!main) main = runningAppProcs().some((p) => exeBelongsToChannel(p.exe, channel));
  return { running: main, main };
}

/** 本渠道正在跑的 app 新名进程（pid + exe），供 killWorkbuddy 精确杀；另一渠道的同名进程绝不含在内 */
function channelAppProcs(channel) {
  return runningAppProcs().filter((p) => exeBelongsToChannel(p.exe, channel));
}

/**
 * 关闭指定渠道的客户端并等待退出。先发关闭请求（taskkill 不带 /F，编辑器得以正常收尾）
 * 给 3 秒；仍在跑（例如被「有未保存内容」的确认框拦住）再强杀进程树。
 * 默认 8s 总超时；杀不掉返回 false，调用方中止切换且不改动任何文件。
 * stdio 全静默：不带 /F 的那一趟对子进程必然报「只能强制终止此进程(带 /F 选项)」，
 * 强杀那趟也会对已退出的项报错——这些是预期噪音，漏到主进程 stderr 上只会刷屏。
 * 5.13.1+：真身进程是 WorkBuddy-app.exe（双区同名！）。旧名 /IM 树杀覆盖它——app 是
 * 加载器拉起的子进程，在 /T 的进程树里；**绝不按 "WorkBuddy-app" 通配 /IM 杀**，
 * 那是跨区误杀（会把另一区正在跑的会话连锅端）。兜底：按 PID 强杀本渠道 app 进程。
 */
function killWorkbuddy(channel, timeoutMs = 8000) {
  if (process.platform !== "win32") return true;
  const name = clientOf(channel).exe;
  const total = Math.max(1000, timeoutMs);
  const quiet = { encoding: "utf8", windowsHide: true, timeout: 8000, stdio: ["ignore", "ignore", "ignore"] };
  const stillUp = () => procRunning(name) || channelAppProcs(channel).length > 0;
  if (stillUp()) {
    // ① 优雅退出：向窗口发关闭请求，让编辑器保存/询问未保存内容
    try { execSync(`taskkill /IM "${name}" /T`, quiet); } catch { /* 可能已退出 */ }
    const softDeadline = Date.now() + Math.min(3000, total);
    while (Date.now() < softDeadline) {
      if (!stillUp()) return true;
      syncSleep(200);
    }
    // ② 强杀（连带 Chromium 多进程树；app 子进程一并带走）
    try { execSync(`taskkill /F /IM "${name}" /T`, quiet); } catch { /* 可能已退出 */ }
    // ③ 兜底：5.13.1 加载器可能提前退出、app 进程被移交父进程而脱离上面的树 → 按 PID 强杀本渠道的
    for (const p of channelAppProcs(channel)) {
      try { execSync(`taskkill /F /PID ${p.pid}`, quiet); } catch { /* 可能已退出 */ }
    }
  }
  const deadline = Date.now() + total;
  while (Date.now() < deadline) {
    if (!stillUp()) return true;
    syncSleep(200);
  }
  return !stillUp();
}

/** 注册表 Uninstall 项的 DisplayIcon 全量取值（可能为空行 / 带 ",0" 图标索引 / 带引号）。
 *  必须先 Where-Object 过滤：卸载项里大量条目没有 DisplayIcon，直接 -ExpandProperty 会对
 *  每一条缺失该属性的项报一条错（实测刷出 80KB 噪音），且 2>$null 抑制不了这种流内错误记录。 */
function registryDisplayIcons() {
  if (process.platform !== "win32") return [];
  try {
    const out = execSync(
      'powershell -NoProfile -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-ItemProperty \'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*\',\'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*\',\'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*\' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayIcon } | Select-Object -ExpandProperty DisplayIcon"',
      { encoding: "utf8", windowsHide: true, timeout: 8000 }
    );
    return String(out)
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^"|"$/g, "").replace(/,\s*-?\d+$/, "")) // 去引号与图标索引
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 安装路径候选表（注册表与进程反查都落空时的兜底；覆盖少数装在非标准位置的场景） */
function exeCandidates(channel) {
  const exe = clientOf(channel).exe;
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const dirs = [
    path.join(localAppData, "Programs", "WorkBuddy"),
    path.join(localAppData, "WorkBuddy"),
    path.join(pf, "WorkBuddy"),
    path.join(pf86, "WorkBuddy"),
    "C:\\WorkBuddy",
    "D:\\WorkBuddy",
    "E:\\WorkBuddy",
    "F:\\WorkBuddy",
  ];
  // 双区目录名与进程名同形（WorkBuddy / WorkBuddyAI），按渠道各拼一份
  const stem = exe.replace(/\.exe$/i, "");
  const list = dirs.map((d) => path.join(d, exe));
  for (const d of dirs) list.push(path.join(d.replace(/WorkBuddy$/, stem), exe));
  return list;
}

/** 从渠道安装根里取「真身」可执行：优先 5.13.1+ 的 versions\<ver>\WorkBuddy-app.exe，
 *  其次渠道根目录里加载器 exe。返回 { exe, priority } 或 null。 */
function resolveChannelExe(channel) {
  for (const loader of exeCandidates(channel)) {
    const root = path.dirname(loader);
    if (!fs.existsSync(root)) continue;
    const app = latestWbAppUnder(root);
    if (app) return { exe: app, priority: 2 };
    if (fs.existsSync(loader)) return { exe: loader, priority: 1 };
  }
  return null;
}

/** 定位客户端可执行文件（找不到返回空串，由调用方降级为「手动关闭/打开」提示）。
 *  顺序：① 运行进程反查（最可靠）② 注册表 ③ 安装目录候选；5.13.1+ 真身是
 *  versions\<ver>\WorkBuddy-app.exe，旧加载器与 app 都认，拉起时**优先 app 真身**
 *  （直接启动它才拿得到正确登录态，从加载器启有时会被版本检查多绕一圈）。 */
function findWorkbuddyExe(channel) {
  if (process.platform !== "win32") return "";
  const exe = clientOf(channel).exe;
  // ① 运行中进程反查：先按本渠道加载器旧名查（切号时客户端通常正跑，最可靠；一次调用拿
  //    全部同名进程路径，取第一个存在的）
  try {
    const out = execSync(
      `powershell -NoProfile -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process -Name '${exe.replace(/\.exe$/i, "")}' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path"`,
      { encoding: "utf8", windowsHide: true, timeout: 8000 }
    );
    for (const line of String(out).split(/\r?\n/)) {
      const p = line.trim();
      if (p && fs.existsSync(p)) return p;
    }
  } catch { /* 反查失败继续下一条线索 */ }
  // ①b 5.13.1+：加载器退场、真身是 versions\<ver>\WorkBuddy-app.exe（双区共用此名！）。
  //    取**本渠道**路径归属的进程 exe 拉起——它带 versions 上下文，由它再拉对应版次；
  //    绝不能拿另一区的同名进程（串区拉起 = 把 B 区的号启到 A 区窗口）。
  for (const p of channelAppProcs(channel)) {
    if (fs.existsSync(p.exe)) return p.exe;
  }
  // ② 注册表 DisplayIcon：按可执行文件名归属渠道（双区名称重叠，用名字匹配会串区）
  for (const icon of registryDisplayIcons()) {
    if (path.basename(icon).toLowerCase() === exe.toLowerCase() && fs.existsSync(icon)) return icon;
  }
  // ②b 安装根下的 versions 直查（覆盖"进程已全退 + 注册表还是旧版加载器"的装机）：
  //    E:\WorkBuddy\versions\<ver>\WorkBuddy-app.exe 这类新布局，取版本号最大的那份。
  //    安装根 = 旧候选表里已存在的渠道目录（exeCandidates 已含 C~F 盘 \WorkBuddy 形态）。
  for (const root of exeCandidates(channel)) {
    const ver = latestWbAppUnder(path.dirname(root));
    if (ver) return ver;
  }
  // ③ 候选目录表
  for (const cand of exeCandidates(channel)) {
    try {
      if (fs.existsSync(cand)) return cand;
    } catch { /* 下一个 */ }
  }
  return "";
}

/** 在渠道安装根下找 versions\<ver>\WorkBuddy-app.exe（ver 目录名字典序最大 ≈ 版本最新）。
 *  找不到返回空串；只做本地目录列举，失败静默。 */
function latestWbAppUnder(rootDir) {
  try {
    const stem = "WorkBuddy-app.exe";
    const versionsDir = path.join(rootDir, "versions");
    if (!fs.existsSync(versionsDir)) return "";
    const dirs = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
    for (let i = dirs.length - 1; i >= 0; i--) {
      const cand = path.join(versionsDir, dirs[i], stem);
      if (fs.existsSync(cand)) return cand;
    }
    // 没有 versions 分层：直接装在渠道根下
    const flat = path.join(rootDir, stem);
    if (fs.existsSync(flat)) return flat;
  } catch { /* 目录不可读按找不到处理 */ }
  return "";
}

/** 启动客户端（分离进程，不阻塞；失败如实返回，不影响已完成的切号） */
function launchWorkbuddy(exe) {
  if (!exe) return { ok: false, message: "未找到 WorkBuddy 可执行文件，请手动打开客户端" };
  try {
    const child = spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
    return { ok: true, file: exe };
  } catch (e) {
    return { ok: false, message: String((e && e.message) || e) };
  }
}

module.exports = { WB_CLIENTS, clientOf, procNamesOf, isWorkbuddyRunning, killWorkbuddy, findWorkbuddyExe, launchWorkbuddy };
