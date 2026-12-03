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
// 服务端能力清单（Web 托管形态的单一事实源）：
//   - 判定"这是网关托管的 Web UI 还是纯前端预览（dev:web）"——前者走 RPC，后者走 mock
//   - 板块裁剪：只渲染服务端声明支持的模块（容器形态只有 proxy）
//   - 命令门控：deny 命令在 call() 层统一拦下，文案由服务端下发（前端不重复维护）
export type CommandMode = "read" | "write" | "deny";

export interface CommandCaps {
  mode: CommandMode;
  reason?: string;
}

/** 各事件流在容器里是否真的接得通（memory/prompts 的广播出口依赖 BrowserWindow，容器内会丢）。
 *  后端把这件事变成一个可如实呈现的事实下发；前端据此标「非实时（轮询）」而不是挂一条永远不动的进度条。 */
export interface RealtimeCaps {
  proxy?: boolean;
  localgw?: boolean;
  pluginUpdate?: boolean;
  memory?: boolean;
  prompts?: boolean;
}

export interface Caps {
  platform: string;
  version: string;
  modules: string[];
  features: Record<string, boolean>;
  commands: Record<string, CommandCaps>;
  /** 本实例到底有没有启用管理令牌（免鉴权下发，登录页与总览都要读） */
  authRequired?: boolean;
  realtime?: RealtimeCaps;
  /** 被 capabilities.modules 裁掉的板块 → 一句可见原因（左栏置灰项用，而不是凭空消失） */
  moduleReasons?: Record<string, string>;
  /** 形态下要隐藏的页（如容器把 localgw/stats 并入「用量中心」，避免左栏出现两个同名页） */
  hiddenPages?: string[];
}

let caps: Caps | null = null;

export function isWebTransport(): boolean {
  return caps !== null;
}

/** 探测网关托管形态：3 秒超时；纯静态预览（无后端）或接口不可用时返回 null 走 mock */
export async function probeCaps(): Promise<Caps | null> {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 3000);
    const res = await fetch("/api/capabilities", { signal: ctl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<Caps> & { ok?: boolean };
    if (!data || data.ok !== true || !Array.isArray(data.modules) || !data.commands) return null;
    caps = data as Caps;
    return caps;
  } catch {
    return null; // 非 JSON / 网络失败：按"无后端"处理
  }
}

export function moduleEnabled(key: string): boolean {
  return !caps || caps.modules.includes(key);
}

/** 服务端下发的板块清单（**含顺序**）；桌面（无 caps）返回 null，调用方走用户自定义 moduleOrder。
 *  容器板块的先后由这里给，不再靠前端猜：新板块「服务总览」要排第一，而桌面版那条 moduleOrder
 *  默认清单里压根没有它 —— 让后端一处说了算，避免前后端各存一份板块顺序。 */
export function serverModules(): string[] | null {
  return caps ? caps.modules : null;
}

/** 命令模式：desktop（无 caps）返回 undefined，容器按服务端声明返回 read/write/deny */
export function commandMode(cmd: string): CommandMode | undefined {
  return caps?.commands[cmd]?.mode;
}

/** deny 命令的拦截文案：命中返回原因（调用层直接抛），未命中返回 null */
export function denyReason(cmd: string): string | null {
  const c = caps?.commands[cmd];
  return c && c.mode === "deny" ? c.reason || "该操作在容器形态不可用" : null;
}

/** 被裁板块的可见原因；桌面（无 caps）恒 null */
export function moduleReason(key: string): string | null {
  return caps?.moduleReasons?.[key] || null;
}

/** 页是否要在当前形态隐藏（如容器把网关用量并入「用量中心」）；桌面恒 false */
export function pageHidden(moduleKey: string, pageId: string): boolean {
  const hidden = caps?.hiddenPages;
  return Array.isArray(hidden) && hidden.includes(`${moduleKey}/${pageId}`);
}

/** 能力位（serviceControl / fileDialog / sse）；桌面未下发 → undefined，调用方按"有能力"处理 */
export function feature(name: string): boolean | undefined {
  return caps?.features?.[name];
}

/** 某板块的事件流是否接得通；桌面（无 caps）按接通处理，保持今天的行为 */
export function realtimeOf(section: keyof RealtimeCaps): boolean {
  const r = caps?.realtime;
  return r ? r[section] !== false : true;
}

/** 实例版本与平台（总览页状态条用）；桌面返回空串，由调用方回落既有来源 */
export function capsMeta(): { version: string; platform: string } {
  return { version: caps?.version || "", platform: caps?.platform || "" };
}
