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
// 容器管理面 REST 层（Docker 方案 P1/P2/P3 的前端唯一入口）。
//
// 为什么单独一个文件而不塞进 ipc.ts：这些端点是**容器专属的 REST 面**，桌面形态压根不存在
// （桌面走 IPC）。把它们和 IPC 混在一个 108KB 的文件里，等于把"这是服务器的说法还是本机的说法"
// 这层最重要的区分抹掉了。ipc.ts 管"两端同契约的命令"，本文件管"只有容器才有的东西"。
//
// 401 处理与 web-transport 同一口径（清 token + 回登录页），不另造一套登录态。
import { getToken, clearToken } from "./web-transport";
import type { PluginInfo, PluginInstallResult, PluginUpdateStatus, PluginCatalogEntry } from "./ipc";

/** 只在容器形态调用；桌面误调时给出可诊断的错误，而不是 undefined 崩在半路 */
function assertWeb(): void {
  if (typeof window === "undefined" || !window.location) throw new Error("容器管理面接口只能在网关托管的 Web 形态调用");
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  assertWeb();
  const token = getToken();
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  if (token) headers.authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch (e) {
    throw new Error(`无法连接管理面：${(e as Error).message || e}`);
  }
  if (res.status === 401) {
    clearToken();
    throw new Error("登录已失效，请重新输入管理令牌");
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON（反代返回的 HTML 错误页等）：下面按状态码报错，原文留进 message */
  }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || `管理面返回 HTTP ${res.status}${text && !data ? `：${text.slice(0, 160)}` : ""}`) as Error & { code?: string; rejected?: unknown };
    if (data && typeof data.code === "string") err.code = data.code;
    if (data && Array.isArray(data.rejected)) err.rejected = data.rejected;
    throw err;
  }
  return data as T;
}

// ===== /api/status：看板首屏的第一发请求 =====

export type GatewayStatus = {
  ok: boolean;
  localgw: Record<string, unknown>;
  today: Record<string, unknown>;
  prompts: Record<string, unknown>;
  memory: Record<string, unknown>;
  authRequired?: boolean;
  realtime?: Record<string, boolean>;
  channels: { id: string; display: string; onlineCount?: number; [k: string]: unknown }[];
  platform?: string;
  version?: string;
  dataDir?: string;
  encryption?: string;
};

export const getStatus = () => req<GatewayStatus>("/api/status");
/** 就绪 = 至少一个启用渠道有在线账号。**空池 503 是合法状态**，不是故障，界面文案必须区分 */
export async function getReady(): Promise<boolean> {
  try {
    const r = await req<{ ok: boolean }>("/api/readyz");
    return !!r.ok;
  } catch (e) {
    // 503 也进这里：空池的合法态与网络故障要能区分开，所以只有 401 才往上抛
    const m = String((e as Error).message || "");
    if (m.includes("401") || m.includes("登录已失效")) throw e;
    return false;
  }
}

// ===== /api/config/framework：容器安全的界面偏好读写（43 条路径白名单）=====

export type FrameworkConfig = {
  ok: boolean;
  config: Record<string, unknown>;
  writable: string[];
  pluginsFeed?: { feedUrl: string; source: string; lockedByEnv: boolean };
};

export const getFrameworkConfig = () => req<FrameworkConfig>("/api/config/framework");
/** **嵌套对象**入参（后端会摊平成点路径逐条按白名单裁决）；一条非法则整次写入被拒并回 rejected[]，
 *  不留半更新态。注意字段名是 `config` —— 后端 PUT 读的是 `body.config`，写成别的键会被当成
 *  裸对象整体拒绝（这里曾经踩过一次：前端发 `{changes}`、后端读 `{config}`，界面永远"保存成功却不生效"）。 */
export const putFrameworkConfig = (config: Record<string, unknown>) =>
  req<{ ok: boolean; accepted: string[]; rejected: { path: string; reason: string }[] }>("/api/config/framework", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config }),
  });

// ===== /api/stats/export：用量明细 CSV（容器专属，桌面那条"导出到本机目录"语义不适用）=====

export type StatsExportQuery = {
  from?: number;
  to?: number;
  channel?: string;
  model?: string;
  status?: string;
  apiKeyPrefix?: string;
  limit?: number;
};

/** 返回 Blob 触发浏览器下载：不能用 <a href> 直链，管理面要带 Bearer 头 */
export async function exportStatsCsv(q: StatsExportQuery = {}): Promise<void> {
  assertWeb();
  const sp = new URLSearchParams();
  Object.entries(q).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  });
  const token = getToken();
  const res = await fetch(`/api/stats/export?${sp.toString()}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (res.status === 401) {
    clearToken();
    throw new Error("登录已失效，请重新输入管理令牌");
  }
  if (!res.ok) {
    let message = `导出失败（HTTP ${res.status}）`;
    try {
      const j = await res.json();
      if (j && j.message) message = j.message;
    } catch {
      /* 保留状态码文案 */
    }
    throw new Error(message);
  }
  const cd = res.headers.get("content-disposition") || "";
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
  const name = m ? decodeURIComponent(m[1]) : "agenthub-usage.csv";
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 立刻 revoke 会让部分浏览器丢掉下载：留一个短延时
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// ===== /api/plugins*：容器里插件的唯一进出通道（plugin_* RPC 不在容器命令表内，调它必 404）=====

export type GatewayPlugin = PluginInfo & {
  /** 更新器状态（GET /api/plugins 一并回，前端不必拼多个请求） */
  updateStatus?: PluginUpdateStatus | null;
  feed?: string;
  feedSource?: "env" | "config" | "default";
  feedLockedByEnv?: boolean;
  trustOnInstall?: boolean;
};

export type PluginFeedInfo = { ok: boolean; feedUrl: string; source: string; lockedByEnv: boolean };

export const pluginsList = () => req<{ ok: boolean; plugins: GatewayPlugin[] }>("/api/plugins").then((r) => r.plugins || []);
/** zip 原始字节直传（后端按 application/zip 流式落盘，不是 base64、不是 multipart） */
export const pluginInstallZip = (buf: ArrayBuffer) =>
  req<PluginInstallResult>("/api/plugins/install", {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: buf,
  });
export const pluginToggle = (id: string, enabled: boolean) =>
  req<{ ok: boolean; message?: string }>(`/api/plugins/${encodeURIComponent(id)}/toggle`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
export const pluginUninstall = (id: string) =>
  req<{ ok: boolean; message?: string }>(`/api/plugins/${encodeURIComponent(id)}/uninstall`, { method: "POST" });
export const pluginAuthorize = (id: string, permissions: string[], channels: string[]) =>
  req<{ ok: boolean; authorized?: boolean; message?: string }>(`/api/plugins/${encodeURIComponent(id)}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissions, channels }),
  });
export const pluginUpdateStatus = () =>
  req<{ ok: boolean; status: PluginUpdateStatus | null; message?: string }>("/api/plugins/update/status");
export const pluginUpdateCheck = () =>
  req<{ ok: boolean; status?: PluginUpdateStatus; entries?: PluginCatalogEntry[]; message?: string }>("/api/plugins/update/check", { method: "POST" });
export const pluginUpdateApply = (ids?: string[]) =>
  req<{ ok: boolean; results?: { id: string; ok: boolean; version?: string; message?: string }[]; message?: string }>("/api/plugins/update/apply", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ids && ids.length ? { ids } : {}),
  });
export const pluginFeedGet = () => req<PluginFeedInfo>("/api/plugins/feed");
/** env 固定了来源时后端回 409（feed-locked-by-env）——这不是坏了，是"由 compose 固定"，前端要按 409 显示原因 */
export const pluginFeedPut = (feedUrl: string) =>
  req<PluginFeedInfo>("/api/plugins/feed", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ feedUrl }),
  });

// ===== /api/insights/usage：把「token 账本」乘上单价 = 成本视图（容器专属）=====

export type PricingRates = Record<string, { in: number; out: number; unit?: number }>;

export type PricingInfo = {
  ok: boolean;
  enabled: boolean;
  currency: string;
  /** 单价单位口径：per Million tokens（与后端 pricing.cjs 一致） */
  unit: number;
  source: "data" | "baseline";
  updatedAt: number;
  rates: PricingRates;
  /** 内置基线条目数（用于"已预置 X 条，可覆盖"的界面说明） */
  baselineCount: number;
};

export type InsightsUsage = {
  ok: boolean;
  range: string;
  from: number;
  to: number;
  pricing: { enabled: boolean; currency: string; unit: number; source: string };
  totals: {
    req: number;
    tokens: number;
    promptTokens: number;
    completionTokens: number;
    /** 估算成本：只对已定价模型求和；pricing.enabled=false 时恒 0 */
    cost: number;
    /** 已定价部分占多少 token / 请求 */
    costCoveredTokens: number;
    costCoveredReq: number;
    /** 未定价 = 不计费，如实单列，绝不静默当 0 混进总额 */
    costUncoveredTokens: number;
    costUncoveredReq: number;
    uncovered: { model: string; req: number; tokens: number }[];
  };
  byModel: { model: string; req: number; err: number; promptTokens: number; completionTokens: number; cost: number; priced: boolean }[];
  // byKey / byChannel 的 cost 是可选：某一维度的成本要按该维度内的模型分布分摊，聚合里没有
  // 这个交叉信息 —— 界面上就不出这一列，也不给一个编出来的分摊数（诚实优先于排版对齐）。
  byKey: { apiKeyPrefix: string; req: number; err: number; tokens: number; promptTokens: number; completionTokens: number; cost?: number }[];
  byChannel: { channel: string; req: number; err: number; tokens: number; promptTokens: number; completionTokens: number; cost?: number }[];
  trend: { ts: number; req: number; tokens: number; cost: number }[];
};

/** range 与后端 stats.resolveRange 同口径：today / 7d / 30d / custom(须给 from+to) */
export const insightsUsage = (q: { range?: string; from?: number; to?: number } = {}) => {
  const sp = new URLSearchParams();
  if (q.range) sp.set("range", q.range);
  if (q.from) sp.set("from", String(q.from));
  if (q.to) sp.set("to", String(q.to));
  return req<InsightsUsage>(`/api/insights/usage?${sp.toString()}`);
};

export const pricingGet = () => req<PricingInfo>("/api/config/pricing");
/** 整体替换单价表（无半更新态）；enabled=false 时页面仍可读 rates，只是不计费 */
export const pricingPut = (body: { enabled?: boolean; currency?: string; rates?: PricingRates }) =>
  req<PricingInfo>("/api/config/pricing", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
/** 把内置基线重新灌回（用户改乱了能一键回默认） */
export const pricingReset = () =>
  req<PricingInfo>("/api/config/pricing/reset", { method: "POST" });

// ===== WebDAV 配置（容器专用 REST；webdav_* RPC 在容器全 DENY）=====

export const webdavGet = () => req<{ ok: boolean; webdav: Record<string, unknown> }>("/api/config/webdav");
export const webdavPut = (body: Record<string, unknown>) =>
  req<{ ok: boolean; webdav: Record<string, unknown>; autoSyncTriggered?: boolean }>("/api/config/webdav", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

// ===== 备份 =====

/** 整库快照（VACUUM 一致快照）。注意：**不含** config.json 与 plugin 授权状态，界面要提示 */
export async function downloadBackup(): Promise<void> {
  assertWeb();
  const token = getToken();
  const res = await fetch("/api/backup", { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error(`备份下载失败（HTTP ${res.status}）`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `agenthub-stats-${new Date().toISOString().slice(0, 10)}.db`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
