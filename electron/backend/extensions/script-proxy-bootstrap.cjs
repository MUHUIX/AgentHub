"use strict";
/**
 * 脚本宿主出网代理引导（由 plugin-host.cjs 通过 CLI `--require` 注入 ai.opencode-host@1 宿主进程）
 *
 * 背景：签名脚本宿主用内置 fetch 直连 Magpie / npm / GitHub 下载脚本包与目录；Electron 自带 Node
 * （ELECTRON_RUN_AS_NODE=1）不认 NODE_USE_ENV_PROXY，宿主又按最小权限环境启动（不透传系统代理变量），
 * 直连不稳时目录拉取与安装会长时间挂起甚至超时失败。
 * 宿主主控进程探测到可用代理后经 AGENTHUB_SCRIPT_PROXY 传入本引导：
 *   · 宿主进程只把市场下载白名单域名的请求改走 undici ProxyAgent，其余请求保持原始 fetch；
 *   · 宿主进程启动隔离 worker 时，把同一引导与代理参数注入 plugin-worker.cjs 子进程，
 *     让第三方脚本渠道自身发起的上游请求（模型目录、登录、对话）也同样遵循用户系统代理，
 *     否则 Google/Kiro 等直连不可达的上游会全部失败；
 *   · worker 内代理作用于全部 http(s) 请求；代理不可用 / 请求失败时回落原始 fetch，不制造新的单点故障。
 * 注入内容只改变出网路由（走用户已配置的本地代理），不改变请求目标或 TLS 校验。
 */
(() => {
  const proxyUrl = String(process.env.AGENTHUB_SCRIPT_PROXY || "").trim();
  const proxyAll = process.env.AGENTHUB_SCRIPT_PROXY_ALL === "1";
  delete process.env.AGENTHUB_SCRIPT_PROXY;
  delete process.env.AGENTHUB_SCRIPT_PROXY_ALL;
  if (!/^https?:\/\/[^\s]+$/i.test(proxyUrl)) return;
  const originalFetch = globalThis.fetch;
  if (typeof originalFetch !== "function") return;
  let undici;
  try { undici = require("undici"); } catch { return; }
  if (typeof undici.fetch !== "function" || typeof undici.ProxyAgent !== "function") return;
  let proxyAgent;
  try { proxyAgent = new undici.ProxyAgent(proxyUrl); } catch { return; }
  const MARKET_HOSTS = new Set([
    "registry.npmjs.org",
    "api.github.com",
    "codeload.github.com",
    "raw.githubusercontent.com",
    "agent2api.dev",
    "cdn.agent2api.dev",
  ]);
  const toUrl = (input) => {
    try {
      if (typeof input === "string") return new URL(input);
      if (input instanceof URL) return input;
      if (input && typeof input.url === "string") return new URL(input.url);
    } catch { /* 非法 URL 交给原始 fetch 报错 */ }
    return null;
  };
  globalThis.fetch = async function scriptHostProxyFetch(input, init) {
    const url = toUrl(input);
    if (!url) return originalFetch(input, init);
    if (url.protocol !== "http:" && url.protocol !== "https:") return originalFetch(input, init);
    if (!proxyAll && !MARKET_HOSTS.has(url.hostname.toLowerCase())) return originalFetch(input, init);
    try {
      return await undici.fetch(input, { ...(init || {}), dispatcher: proxyAgent });
    } catch (error) {
      // 调用方主动取消/超时：原样抛出，不再二次直连拖时间
      if (init && init.signal && init.signal.aborted) throw error;
      return originalFetch(input, init);
    }
  };

  // 宿主进程（非 worker）：把代理引导传入它拉起的隔离脚本 worker。
  // 第三方脚本在 worker 里发起上游请求（模型目录、登录、对话），若不继承代理，直连不可达的上游会失败。
  if (!proxyAll) {
    try {
      const childProcess = require("node:child_process");
      const originalSpawn = childProcess.spawn;
      if (typeof originalSpawn === "function") {
        childProcess.spawn = function scriptHostSpawn(command, args, options) {
          if (!Array.isArray(args)) return originalSpawn.apply(this, arguments);
          const isPluginWorker = args.some(arg => typeof arg === "string" && /(^|[\\/])plugin-worker\.cjs$/i.test(arg));
          if (!isPluginWorker || args.includes("--require")) return originalSpawn.apply(this, arguments);
          const nextArgs = ["--require", __filename, ...args];
          const nextOptions = {
            ...(options && typeof options === "object" ? options : {}),
            env: {
              ...((options && options.env) || process.env),
              AGENTHUB_SCRIPT_PROXY: proxyUrl,
              AGENTHUB_SCRIPT_PROXY_ALL: "1",
            },
          };
          return originalSpawn.call(this, command, nextArgs, nextOptions);
        };
      }
    } catch { /* 引导失败不阻断宿主本身 */ }
  }
})();
