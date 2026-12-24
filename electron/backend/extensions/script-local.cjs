"use strict";
/**
 * 本地自制 Magpie / OpenCode 脚本包安装支持（AgentHub 宿主侧）。
 *
 * 签名脚本宿主 `ai.opencode-host@1` 的市场控制面只接受 npm / magpie / GitHub 来源；
 * 用户自制插件通常在本地目录或压缩包里，这里按宿主 `entry store` 的同一格式把包放进
 * `plugin-data/<host>/script-packages` 并写入 `opencode-packages.json`，再交给宿主加载。
 * 不执行 npm 生命周期脚本、不跟随符号链接、限制文件数量/体积；依赖需随包自带 node_modules。
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const MAX_FILES = 4096;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_OPTIONS_BYTES = 64 * 1024;
const PROVIDER_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const EXT_RE = /\.(mjs|cjs|js|ts|mts|cts)$/;
const HOST_PEER_RE = /^(?:@opencode\/|@earendil-works\/pi-|@mariozechner\/pi-)/;
const INDEX_FILES = [
  "server.ts", "server.mts", "server.cts", "server.js", "server.mjs", "server.cjs",
  "index.ts", "index.mts", "index.cts", "index.js", "index.mjs", "index.cjs",
];

function sha256Hex(input) { return crypto.createHash("sha256").update(input).digest("hex"); }
function pkgId(name) { return "script-" + sha256Hex(Buffer.from(name, "utf8")).slice(0, 24); }

function validPackageName(name) {
  if (!name || typeof name !== "string" || name.length > 180) return false;
  const isSeg = (s) => s && !s.startsWith(".") && !s.startsWith("-") && !s.endsWith(".")
    && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(s)
    && [...s].every(c => (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || "-_.".includes(c)) && s.length <= 100;
  if (name.startsWith("@")) { const parts = name.slice(1).split("/"); return parts.length === 2 && isSeg(parts[0]) && isSeg(parts[1]); }
  return isSeg(name);
}
function validVersion(v) {
  if (!v || typeof v !== "string" || v.length > 80) return false;
  return [...v].every(c => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || ".-_+".includes(c));
}

function safeRel(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 4096 || rel.includes("\\") || /[\x00-\x1f\x7f]/.test(rel)) return null;
  const normalized = rel.replace(/^\.?\//, "").replace(/\/+$/, "");
  if (!normalized) return null;
  const parts = normalized.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[<>"|?*]/.test(p) || /[. ]$/.test(p))) return null;
  return normalized;
}

/** npm 在 node_modules/.bin 下生成的可执行链接/shims 运行时不需要；
 *  跨平台打包时这些链接常是符号链接，跳过它们而不是拒绝整个插件包。 */
function isNodeModulesBin(rel) {
  return /(?:^|\/)node_modules\/\.bin(?:\/|$)/i.test(String(rel || ""));
}

function entryTargets(value, depth = 0, budget = { remaining: 256 }) {
  if (depth > 8 || budget.remaining-- <= 0) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.slice(0, 32).flatMap(item => entryTargets(item, depth + 1, budget));
  if (!value || typeof value !== "object") return [];
  const preferred = ["import", "node", "default", "require", "bun"];
  const ordered = [...preferred.filter(k => Object.hasOwn(value, k)), ...Object.keys(value).filter(k => !preferred.includes(k)).slice(0, 64)];
  return ordered.flatMap(k => entryTargets(value[k], depth + 1, budget));
}

function findEntry(dir, pkgJson) {
  const root = fs.realpathSync(dir);
  const tryFile = (...cands) => {
    for (const c of cands) {
      if (typeof c !== "string") continue;
      const candidate = path.resolve(root, c.replace(/^\.?\//, ""));
      if (!EXT_RE.test(candidate)) continue;
      let file;
      try { file = fs.realpathSync(candidate); } catch { continue; }
      const rel = path.relative(root, file);
      if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) continue;
      try { if (fs.statSync(file).isFile()) return rel.replace(/\\/g, "/"); } catch {}
    }
    return "";
  };
  const exp = pkgJson.exports;
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const subpath = Object.keys(exp).some(k => k.startsWith("."));
    const a = tryFile(...entryTargets(subpath ? exp["./server"] : undefined)); if (a) return a;
    const b = tryFile(...entryTargets(subpath ? exp["."] : exp)); if (b) return b;
  } else if (Array.isArray(exp)) {
    const c = tryFile(...entryTargets(exp)); if (c) return c;
  } else if (typeof exp === "string") {
    const c = tryFile(exp); if (c) return c;
  }
  const byMain = tryFile(pkgJson.main); if (byMain) return byMain;
  return tryFile(...INDEX_FILES);
}

/** 安全解析 tar.gz（只允许普通文件与目录，拒绝符号链接/硬链接/越界路径）。 */
function extractTarGz(buf, destDir) {
  let data;
  try { data = zlib.gunzipSync(buf, { maxOutputLength: MAX_BYTES + MAX_FILES * 1024 + 1024 }); }
  catch (error) { throw new Error("压缩包不是有效的 tar.gz 或体积超出限制：" + String(error?.message || error).slice(0, 160)); }
  let offset = 0, count = 0, entries = 0, total = 0;
  const seen = new Set();
  let pendingName = null, pendingPax = null;
  const parsePax = (raw) => {
    const out = {}; let off = 0;
    while (off < raw.length) {
      const space = raw.indexOf(0x20, off); if (space < 0) throw new Error("PAX 头格式无效");
      const len = Number(raw.subarray(off, space).toString("ascii"));
      if (!Number.isSafeInteger(len) || len <= space - off + 1 || off + len > raw.length || raw[off + len - 1] !== 0x0a) throw new Error("PAX 头长度无效");
      const rec = raw.subarray(space + 1, off + len - 1).toString("utf8");
      const eq = rec.indexOf("=");
      if (eq > 0) { const key = rec.slice(0, eq), val = rec.slice(eq + 1); if (key === "path" || key === "size") out[key] = val; }
      off += len;
    }
    return out;
  };
  while (offset < data.length) {
    const block = data.subarray(offset, offset + 512); offset += 512;
    if (block.length < 512 || block.every(b => b === 0)) break;
    const checksum = parseInt(block.subarray(148, 156).toString("ascii").replace(/\0.*$/, "").trim() || "", 8);
    const actual = block.reduce((sum, b, i) => sum + (i >= 148 && i < 156 ? 32 : b), 0);
    if (!Number.isSafeInteger(checksum) || checksum !== actual) throw new Error("tar.gz 文件头校验失败");
    if (++entries > MAX_FILES) throw new Error("压缩包条目数超过 " + MAX_FILES);
    const name = block.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = block.subarray(345, 500).toString("utf8").replace(/\0.*$/, "").trim();
    const size = parseInt(block.subarray(124, 136).toString("utf8").replace(/[^0-7].*$/, "").trim() || "0", 8);
    const mode = parseInt(block.subarray(100, 108).toString("utf8").replace(/[^0-7].*$/, "").trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + Math.ceil(size / 512) * 512 > data.length) throw new Error("tar 条目被截断");
    const type = block[156] === 0 ? "\0" : String.fromCharCode(block[156]);
    if (["x", "g", "L", "K"].includes(type)) {
      if (size > 64 * 1024) throw new Error("tar 元数据条目过大");
      const meta = data.subarray(offset, offset + size); offset += Math.ceil(size / 512) * 512;
      if (type === "x") pendingPax = Object.assign(pendingPax || {}, parsePax(meta));
      else if (type === "L") pendingName = meta.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    const effective = (pendingPax && typeof pendingPax.path === "string" ? pendingPax.path : pendingName) || (prefix ? prefix + "/" + name : name);
    const effectiveSize = pendingPax && typeof pendingPax.size === "string" ? Number(pendingPax.size) : size;
    pendingName = null; pendingPax = null;
    if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0 || offset + Math.ceil(effectiveSize / 512) * 512 > data.length) throw new Error("tar 条目大小无效");
    // 常见 tar（tar -czf ... .）会先写一个 "." 或 "./" 根目录条目，它不是包内文件。
    if (type === "5" && (effective === "." || /^\.\/+$/.test(effective))) { offset += Math.ceil(effectiveSize / 512) * 512; continue; }
    const rel = safeRel(effective);
    if (!rel) throw new Error("压缩包包含不安全的路径");
    if (type === "1" || type === "2") {
      if (isNodeModulesBin(rel)) { offset += Math.ceil(effectiveSize / 512) * 512; continue; }
      throw new Error("压缩包不允许包含符号链接或硬链接");
    }
    if (type === "0" || type === "\0" || type === "7") {
      const safe = path.resolve(destDir, rel); const root = path.resolve(destDir);
      if (safe !== root && !safe.startsWith(root + path.sep)) throw new Error("压缩包路径越界");
      const folded = rel.toLowerCase();
      if (seen.has(folded)) throw new Error("压缩包包含重复路径");
      seen.add(folded);
      const file = data.subarray(offset, offset + effectiveSize); offset += Math.ceil(effectiveSize / 512) * 512;
      total += effectiveSize; if (total > MAX_BYTES) throw new Error("压缩包解压后超过 128 MiB");
      fs.mkdirSync(path.dirname(safe), { recursive: true });
      fs.writeFileSync(safe, file, { flag: "wx", mode: mode & 0o111 ? 0o700 : 0o600 });
      count++;
    } else if (type === "5") {
      offset += Math.ceil(effectiveSize / 512) * 512;
    } else {
      throw new Error("压缩包包含不支持的条目类型：" + JSON.stringify(type));
    }
  }
  if (!entries) throw new Error("压缩包为空");
  return { count, total };
}

function extractZip(zipPath, destDir) {
  let yauzl;
  try { yauzl = require("yauzl"); } catch { throw new Error("当前环境缺少 zip 解压组件，请改用文件夹或 .tgz"); }
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true, validateEntrySizes: true, decodeStrings: true }, (error, zip) => {
      if (error || !zip) return reject(new Error("zip 文件无法打开：" + String(error?.message || error)));
      let settled = false, entries = 0, total = 0;
      const seen = new Set();
      const fail = (err) => { if (settled) return; settled = true; try { zip.close(); } catch {} reject(err); };
      const next = () => { if (!settled) { try { zip.readEntry(); } catch (e) { fail(e); } } };
      zip.on("error", fail);
      zip.on("end", () => { if (!settled) { settled = true; resolve({ entries, total }); } });
      zip.on("entry", (entry) => {
        try {
          if (entry.isEncrypted()) return fail(new Error("不支持加密 zip"));
          if (++entries > MAX_FILES) return fail(new Error("压缩包条目数超过 " + MAX_FILES));
          const name = String(entry.fileName || "").replace(/\\/g, "/");
          if (name.endsWith("/")) { next(); return; }
          const rel = safeRel(name);
          if (!rel) return fail(new Error("压缩包包含不安全的路径"));
          const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
          if ((unixMode & 0o170000) === 0o120000) {
            if (isNodeModulesBin(rel)) { next(); return; }
            return fail(new Error("压缩包不允许包含符号链接"));
          }
          const safe = path.resolve(destDir, rel); const root = path.resolve(destDir);
          if (safe !== root && !safe.startsWith(root + path.sep)) return fail(new Error("压缩包路径越界"));
          const folded = rel.toLowerCase();
          if (seen.has(folded)) return fail(new Error("压缩包包含重复路径"));
          seen.add(folded);
          const size = Number(entry.uncompressedSize) || 0;
          total += size; if (total > MAX_BYTES) return fail(new Error("压缩包解压后超过 128 MiB"));
          fs.mkdirSync(path.dirname(safe), { recursive: true });
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError || !stream) return fail(new Error("zip 条目读取失败：" + String(streamError?.message || streamError)));
            const out = fs.createWriteStream(safe, { flags: "wx", mode: 0o600 });
            let done = false;
            const finish = (err) => {
              if (done) return; done = true;
              out.close(() => {});
              if (err) fail(err); else next();
            };
            stream.on("error", err => finish(err));
            out.on("error", err => finish(err));
            out.on("finish", () => finish(null));
            stream.pipe(out);
          });
        } catch (err) { fail(err); }
      });
      next();
    });
  });
}

function copyTree(src, dest, state) {
  const root = path.resolve(dest);
  const walk = (dir, relBase) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.name === ".git" || item.name === ".DS_Store") continue;
      const rel = path.join(relBase, item.name);
      const relPosix = rel.replace(/\\/g, "/");
      if (item.isDirectory() && item.name === ".bin" && path.basename(dir).toLowerCase() === "node_modules") continue;
      if (item.isSymbolicLink()) {
        if (isNodeModulesBin(relPosix)) continue;
        throw new Error("插件目录不允许包含符号链接：" + rel);
      }
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) { fs.mkdirSync(path.join(root, rel), { recursive: true }); walk(abs, rel); continue; }
      if (!item.isFile()) continue;
      if (++state.files > MAX_FILES) throw new Error("插件文件数超过 " + MAX_FILES);
      const stat = fs.statSync(abs);
      state.bytes += stat.size;
      if (state.bytes > MAX_BYTES) throw new Error("插件解包体积超过 128 MiB");
      const target = path.join(root, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(abs, target);
      try { fs.chmodSync(target, 0o600); } catch {}
    }
  };
  walk(src, "");
}

function findRoot(rawDir) {
  if (fs.existsSync(path.join(rawDir, "package.json"))) return rawDir;
  const dirs = fs.readdirSync(rawDir, { withFileTypes: true }).filter(item => item.isDirectory() && !item.name.startsWith("."));
  const candidates = dirs.map(item => path.join(rawDir, item.name)).filter(dir => fs.existsSync(path.join(dir, "package.json")));
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) throw new Error("压缩包内存在多个 package.json，请只打包一个插件根目录");
  throw new Error("未找到 package.json（压缩包根目录或唯一子目录内必须包含 package.json）");
}

function missingDependencies(manifest, dir) {
  const optional = new Set([
    ...Object.keys(manifest.optionalDependencies && typeof manifest.optionalDependencies === "object" ? manifest.optionalDependencies : {}),
    ...Object.entries(manifest.peerDependenciesMeta && typeof manifest.peerDependenciesMeta === "object" ? manifest.peerDependenciesMeta : {}).filter(([, v]) => v && v.optional).map(([k]) => k),
  ]);
  const all = {
    ...(manifest.dependencies && typeof manifest.dependencies === "object" ? manifest.dependencies : {}),
    ...(manifest.optionalDependencies && typeof manifest.optionalDependencies === "object" ? manifest.optionalDependencies : {}),
    ...(manifest.peerDependencies && typeof manifest.peerDependencies === "object" ? manifest.peerDependencies : {}),
  };
  const missing = [];
  for (const name of Object.keys(all)) {
    if (HOST_PEER_RE.test(name)) continue;
    if (!validPackageName(name)) { if (!optional.has(name)) missing.push(name + "（包名无效）"); continue; }
    const pkgJson = path.join(dir, "node_modules", ...name.split("/"), "package.json");
    let ok = false;
    try { const st = fs.lstatSync(pkgJson); ok = st.isFile() && !st.isSymbolicLink(); } catch {}
    if (!ok && !optional.has(name)) missing.push(name);
  }
  return missing;
}

function normalizeProviders(providers, name) {
  if (providers !== undefined && !Array.isArray(providers)) throw new Error("渠道 / Provider ID 必须是数组");
  const list = Array.isArray(providers) ? providers : [];
  const cleaned = [...new Set(list.filter(v => typeof v === "string").map(v => v.trim()).filter(Boolean))];
  if (list.some(v => typeof v !== "string")) throw new Error("渠道 / Provider ID 必须是字符串");
  if (cleaned.length) {
    if (cleaned.length > 64) throw new Error("渠道 / Provider ID 数量超过 64 个");
    const bad = cleaned.filter(v => !PROVIDER_RE.test(v));
    if (bad.length) throw new Error("渠道 / Provider ID 格式无效（需以小写字母开头，仅含小写字母、数字、_、-，最长 64）：" + bad.slice(0, 3).join(", "));
    return cleaned;
  }
  const derived = String(name).split("/").pop().replace(/^(?:opencode-|magpie-)/, "").replace(/-auth$/, "").toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^[^a-z]+/, "").slice(0, 64);
  return [PROVIDER_RE.test(derived) ? derived : "opencode-plugin"];
}

function normalizeOptions(options) {
  if (options === undefined) return undefined;
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("插件参数（options）必须是 JSON 对象");
  let text;
  try { text = JSON.stringify(options); } catch { throw new Error("插件参数（options）无法序列化为 JSON"); }
  if (Buffer.byteLength(text, "utf8") > MAX_OPTIONS_BYTES) throw new Error("插件参数（options）超过 64 KiB 上限");
  return JSON.parse(text);
}

function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function channelStateFor(providers, previousState) {
  const state = {};
  for (const provider of providers || []) state[provider] = !(previousState && previousState[provider] === false);
  return state;
}

function sameLocalSource(left, right) {
  const normalize = value => {
    const text = String(value || "");
    if (!text.startsWith("local:")) return "";
    const raw = text.slice(6).trim();
    if (!raw) return "";
    const resolved = path.resolve(raw).replace(/\\/g, "/");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) !== "" && normalize(left) === normalize(right);
}

function treeDigest(dir) {
  const files = [];
  const walk = (current, base) => {
    for (const item of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(current, item.name);
      const rel = path.join(base, item.name).replace(/\\/g, "/");
      if (item.isDirectory()) walk(abs, rel);
      else if (item.isFile()) files.push([rel, abs]);
    }
  };
  walk(dir, "");
  files.sort((a, b) => a[0].localeCompare(b[0]));
  const hash = crypto.createHash("sha256");
  for (const [rel, abs] of files) { hash.update(rel); hash.update("\0"); hash.update(fs.readFileSync(abs)); hash.update("\0"); }
  return hash.digest("hex");
}

function cleanupStage(stageDir) {
  if (!stageDir) return;
  try {
    const base = path.basename(stageDir);
    if (!base.startsWith(".local-stage-")) return;
    fs.rmSync(stageDir, { recursive: true, force: true });
  } catch { /* 忽略清理失败 */ }
}

/** 将本地目录 / .zip / .tgz 校验并复制到 script-packages 下的临时 stage 目录。 */
async function stageLocalPackage({ sourcePath, dataDir, providers } = {}) {
  if (typeof sourcePath !== "string" || !sourcePath.trim() || sourcePath.length > 1200 || /[\x00-\x1f\x7f]/.test(sourcePath)) throw new Error("本地插件路径无效");
  const trimmed = sourcePath.trim();
  if (!path.isAbsolute(trimmed)) throw new Error("请提供本地插件的绝对路径");
  const abs = path.resolve(trimmed);
  let stat;
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) throw new Error("本地插件不能是符号链接");
    stat = fs.statSync(abs);
  } catch (error) {
    if (error && /符号链接/.test(String(error.message || error))) throw error;
    throw new Error("本地插件路径不存在或不可读取：" + abs);
  }
  const root = path.join(dataDir, "script-packages");
  fs.mkdirSync(root, { recursive: true });
  const stageDir = path.join(root, ".local-stage-" + crypto.randomUUID());
  const tempDir = path.join(root, ".local-unpack-" + crypto.randomUUID());
  try {
    if (stat.isDirectory()) {
      if (fs.lstatSync(abs).isSymbolicLink()) throw new Error("本地插件不能是符号链接");
      copyTree(abs, stageDir, { files: 0, bytes: 0 });
    } else if (stat.isFile()) {
      if (stat.size > MAX_ARCHIVE_BYTES) throw new Error("本地插件压缩包超过 32 MiB");
      const lower = abs.toLowerCase();
      fs.mkdirSync(tempDir, { recursive: true });
      if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
        extractTarGz(fs.readFileSync(abs), tempDir);
      } else if (lower.endsWith(".zip")) {
        await extractZip(abs, tempDir);
      } else {
        throw new Error("本地插件仅支持文件夹、.zip、.tgz / .tar.gz（npm pack 包）");
      }
      const packageRoot = findRoot(tempDir);
      copyTree(packageRoot, stageDir, { files: 0, bytes: 0 });
    } else {
      throw new Error("本地插件路径必须是文件夹或压缩包文件");
    }
    const pkgFile = path.join(stageDir, "package.json");
    let pkgStat;
    try { pkgStat = fs.lstatSync(pkgFile); } catch { throw new Error("插件根目录缺少 package.json"); }
    if (!pkgStat.isFile() || pkgStat.isSymbolicLink() || pkgStat.size > 1024 * 1024) throw new Error("package.json 不是有效文件");
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(pkgFile, "utf8").replace(/^\uFEFF/, "")); } catch (e) { throw new Error("package.json 解析失败：" + e.message); }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("package.json 必须是 JSON 对象");
    if (!validPackageName(manifest.name)) throw new Error("package.json name 无效：" + String(manifest.name || "").slice(0, 180));
    if (!validVersion(manifest.version)) throw new Error("package.json version 无效：" + String(manifest.version || "").slice(0, 80));
    const entry = findEntry(stageDir, manifest);
    if (!entry) throw new Error("未找到可运行的 OpenCode 插件入口（需要 exports[\"./server\"] / exports[\".\"] / main / server.* / index.*）");
    const missing = missingDependencies(manifest, stageDir);
    if (missing.length) throw new Error("插件声明了未随包自带的运行依赖，请把 node_modules 一并放入本地插件包，或改用 npm / GitHub 来源安装。缺少：" + missing.slice(0, 8).join("、") + (missing.length > 8 ? ` 等 ${missing.length} 个` : ""));
    const providerList = normalizeProviders(providers, manifest.name);
    const providersExplicit = Array.isArray(providers) && providers.some(v => typeof v === "string" && v.trim());
    const sha256 = treeDigest(stageDir);
    return {
      name: manifest.name,
      version: String(manifest.version),
      providers: providerList,
      providersExplicit,
      sha256,
      stageDir,
      entry,
      manifest,
      sourceLabel: "local:" + abs,
    };
  } catch (error) {
    cleanupStage(stageDir);
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    throw error;
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

function readRegistry(registryPath) {
  let raw;
  try {
    const stat = fs.lstatSync(registryPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("登记文件不是普通文件");
    if (stat.size > 2 * 1024 * 1024) throw new Error("登记文件超过 2 MiB");
    raw = fs.readFileSync(registryPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { packages: [], identities: {} };
    throw new Error("脚本包登记文件无法读取：" + String(error?.message || error));
  }
  let parsed;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch (e) { throw new Error("脚本包登记文件不是有效 JSON：" + e.message); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("脚本包登记文件格式无效");
  if (!Array.isArray(parsed.packages)) parsed.packages = [];
  if (!parsed.identities || typeof parsed.identities !== "object" || Array.isArray(parsed.identities)) parsed.identities = {};
  return parsed;
}

function commitLocalPackage({ staged, registry, existing, sourcePath } = {}) {
  const root = path.resolve(staged.stageDir, "..");
  const safeName = staged.name.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const safeVersion = staged.version.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const baseDest = path.join(root, safeName + "-" + safeVersion + "-" + staged.sha256.slice(0, 12));
  let destDir = baseDest;
  if (fs.existsSync(destDir) && existing && path.resolve(String(existing.destDir || "")) === path.resolve(destDir)) {
    // 同版本同内容重装/修复：保留旧目录用于失败回滚，新目录使用独立后缀。
    destDir = baseDest + "-r" + crypto.randomBytes(4).toString("hex");
  }
  if (fs.existsSync(destDir)) {
    const referencedByOther = (registry.packages || []).some(p => p && path.resolve(String(p.destDir || "")) === path.resolve(destDir));
    if (referencedByOther) throw new Error("目标版本目录已被其它登记项占用：" + destDir);
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  const parsedSource = sourcePath ? "local:" + path.resolve(sourcePath) : staged.sourceLabel;
  if (existing && existing.source && !sameLocalSource(existing.source, parsedSource)) {
    throw new Error("同名脚本包已从另一来源安装；不会静默覆盖，请先卸载原包再从新来源安装");
  }
  const providers = staged.providersExplicit || !existing?.providers?.length ? [...staged.providers] : [...existing.providers];
  fs.renameSync(staged.stageDir, destDir);
  const now = Date.now();
  const pkg = {
    id: pkgId(staged.name),
    name: staged.name,
    version: staged.version,
    destDir,
    sha256: staged.sha256,
    commitSha: existing?.commitSha || "",
    providers,
    channelEnabled: channelStateFor(providers, existing?.channelEnabled),
    selector: existing?.selector || "",
    icon: existing?.icon || "",
    source: String(parsedSource).slice(0, 500),
    options: existing && existing.options && typeof existing.options === "object" && !Array.isArray(existing.options) ? existing.options : {},
    enabled: existing ? existing.enabled !== false : true,
    error: null,
    installedAt: existing && Number(existing.installedAt) > 0 ? existing.installedAt : now,
    updatedAt: now,
  };
  const index = (registry.packages || []).findIndex(item => item && item.name === staged.name);
  if (index >= 0) registry.packages[index] = pkg; else registry.packages.push(pkg);
  return { pkg, destDir, previousDir: existing && existing.destDir ? existing.destDir : "" };
}

function writeRegistry(registryPath, registry) {
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  const tmp = registryPath + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  try {
    fs.writeFileSync(tmp, JSON.stringify({ packages: registry.packages || [], identities: registry.identities || {} }, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, registryPath);
  } finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
  try { fs.chmodSync(registryPath, 0o600); } catch {}
}

/**
 * 修改已安装脚本包的渠道声明（providers）与插件参数（options）。
 * 只改 `opencode-packages.json` 登记，不动包文件；是否重启脚本宿主并验证加载由调用方负责
 * （plugin-host.cjs 的 updateScriptPackageMeta 会在失败时恢复登记文件）。
 * 返回 { unchanged, previous, pkg }；登记文件损坏或包不存在时抛错。
 */
function updateRegistryMeta({ registryPath, id, name, providers, options, hasProviders, hasOptions } = {}) {
  const applyProviders = hasProviders === true || providers !== undefined;
  const applyOptions = hasOptions === true || options !== undefined;
  const registry = readRegistry(registryPath);
  const target = String(id || name || "").slice(0, 180);
  if (!target) throw new Error("缺少要修改的脚本包标识");
  const index = (registry.packages || []).findIndex(p => p && (p.id === target || p.name === target));
  if (index < 0) throw new Error("脚本包未安装或不在脚本包登记中");
  const existing = registry.packages[index];
  const previous = { providers: Array.isArray(existing.providers) ? [...existing.providers] : [], options: existing.options && typeof existing.options === "object" && !Array.isArray(existing.options) ? JSON.parse(JSON.stringify(existing.options)) : {} };
  let nextProviders = previous.providers;
  let providersChanged = false;
  if (applyProviders) {
    if (!Array.isArray(providers) || !providers.length) throw new Error("渠道 / Provider ID 至少填写 1 个");
    nextProviders = normalizeProviders(providers, existing.name);
    providersChanged = JSON.stringify([...nextProviders].sort()) !== JSON.stringify([...previous.providers].sort());
  }
  let nextOptions = previous.options;
  let optionsChanged = false;
  if (applyOptions) {
    const normalized = normalizeOptions(options);
    nextOptions = normalized === undefined ? previous.options : normalized;
    optionsChanged = stableJson(nextOptions) !== stableJson(previous.options);
  }
  if (!providersChanged && !optionsChanged) return { unchanged: true, previous, pkg: existing };
  const updated = { ...existing };
  if (providersChanged) {
    updated.providers = [...nextProviders];
    updated.channelEnabled = channelStateFor(nextProviders, existing.channelEnabled);
  }
  if (optionsChanged) updated.options = nextOptions;
  updated.error = null;
  updated.updatedAt = Date.now();
  registry.packages[index] = updated;
  writeRegistry(registryPath, registry);
  return { unchanged: false, previous, providersChanged, optionsChanged, pkg: updated };
}

function updateRegistryProviders(args = {}) {
  return updateRegistryMeta({ ...args, hasProviders: true, hasOptions: false });
}

module.exports = {
  stageLocalPackage, readRegistry, commitLocalPackage, writeRegistry, cleanupStage,
  updateRegistryProviders, updateRegistryMeta, normalizeOptions, normalizeProviders, sameLocalSource,
  validPackageName, validVersion, pkgId,
  MAX_FILES, MAX_BYTES, MAX_ARCHIVE_BYTES, MAX_OPTIONS_BYTES,
};
