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
// 应用级状态：配置（主题 / 模块顺序 + 技能仓库配置）、当前模块与子页面、技能仓库全局数据
import { defineStore } from "pinia";
import { MODULES } from "../types";
import { moduleEnabled, isWebTransport, serverModules, pageHidden, moduleReason } from "../api/caps";
import type { AppConfig, SettingsTab, ModuleDef, ModuleKey, DesktopModuleKey, PageDef, Overview, ToolRow, ProxyChannelId } from "../types";
// 提示词库默认值：单一事实源在 types（配置页从 promptTypes re-export 拿同一份），
// 这里只做「后端缺字段 / 浏览器 mock」时的深合并基线
import { PROMPTS_CONFIG_DEFAULTS, LOCALGW_CONFIG_DEFAULTS, PET_CONFIG_DEFAULTS } from "../types";
import * as api from "../api/ipc";
import { getFrameworkConfig, putFrameworkConfig } from "../api/gateway";

/** 点路径读值（只服务 framework 白名单那 43 条，不接任意路径） */
function readPath(obj: Record<string, unknown> | undefined, dotted: string): unknown {
  if (!obj) return undefined;
  return dotted.split(".").reduce<unknown>((acc, k) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[k] : undefined), obj);
}
/** 点路径写值，中间层缺失时建对象（只用于把白名单路径摊回嵌套结构发 PUT，不碰任意路径） */
function writePath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const keys = dotted.split(".");
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]] = value;
}

/** 递归合并：以 base 为基线补全 patch 缺失的嵌套字段；数组与原始值一律整体取 patch（有则覆盖）。
 *  用途：后端返回的配置一旦缺某个嵌套字段（旧版后端 / 字段重命名 / mock 未同步），浅合并会让
 *  模板访问形如 proxy.poolsyncSchedule 时直接抛错白屏——这里保证任何层级都有 defaultConfig 兜底。 */
function mergeConfigDeep<T>(base: T, patch: unknown): T {
  if (Array.isArray(base) || Array.isArray(patch)) return (patch === undefined ? base : (patch as T));
  if (base && typeof base === "object" && patch && typeof patch === "object") {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const key of Object.keys(patch as Record<string, unknown>)) {
      out[key] = mergeConfigDeep((base as Record<string, unknown>)[key], (patch as Record<string, unknown>)[key]);
    }
    return out as T;
  }
  return patch === undefined ? base : (patch as T);
}

// 浏览器 mock / 后端加载失败时的兜底默认值；后端权威默认值见 electron/backend/config.cjs
const defaultConfig: AppConfig = {
  theme: "dark",
  // 动效默认开启（装饰层默认体验）；粒子尘场 / 光池追随默认关闭（背景层最吃性能的两项），
  // 个性化鼠标样式默认开启（轻量；保持老用户升级后液滴光标不断档）
  fx: true,
  fxParticles: false,
  fxPools: false,
  fxCursor: true,
  // moduleOrder 直接由 MODULES 派生：MODULES 里新增板块（如 prompts / plugins）时这里自动带上，
  // 不需要再手工补一份顺序，避免两处清单不同步导致新板块在左栏「不存在」。
  // ⚠️ 只派生桌面板块：Web 专属板块（服务总览 / 用量中心）不进这份持久化清单，
  // 否则桌面版会开始往 config.json 里写两个它永远用不到的键。
  moduleOrder: MODULES.filter((m) => !m.webOnly).map((m) => m.key),
  modules: { skills: { enabled: true }, sync: { enabled: true }, proxy: { enabled: true }, memory: { enabled: true }, prompts: { enabled: true }, localgw: { enabled: true }, plugins: { enabled: true } },
  tools: {},
  customDirs: [],
  mountMode: "junction",
  l3: { enabled: false, threshold: 0.85 },
  trashDays: 7,
  update: { channel: "stable", autoCheck: true, notifiedVersion: "" },
  plugins: { autoUpdate: true, autoDownload: true, feedUrl: "" },
  webdav: { endpoint: "", username: "", password: "", root: "/agent-skills", deviceId: "", deviceName: "" },
  schedule: { minimizeToTray: true, shortcutToggle: "Alt+`", lightweightMode: false, autoStart: false, hourly: false, daily: false, dailyTime: "09:00", notifyOnSuccess: false, dailyCheck: true, dailyCheckTime: "09:00", dailyCheckAutoMount: true },
  watch: { enabled: true, intervalSeconds: 15 },
  // 反代网关设置兜底（权威默认值见 electron/backend/config.cjs）
  proxy: {
    port: 9527,
    bind: "127.0.0.1",
    restoreOnLaunch: false,
    routeStrategy: "smart",
    fixedChannel: "trae",
    routeOrder: "score",
    rateLimitPerMin: 120,
    concurrency: 8,
    creditsRefreshMin: 30,
    usageRetentionDays: 90,
    expiringSoonDays: 1,
    poolsyncSchedule: { hourly: false, hourlyInterval: 6, daily: false, dailyTime: "04:00" },
    debugStatus: false,
    modelOverrides: {},
    humanizeJitter: true,
    disabledModels: [],
    modelFallback: {},
    modelAliases: {},
    modelReverseAliases: {},
    modelCustom: {},
    autoFallbackEnabled: true,
    checkinAutoRules: {},
    fallbackModel: "",
    channelFailover: true,
    channelFailoverMax: 3,
    channelCooldownMs: 120000,
    channelCooldownCapMs: 900000,
    // 冷却退避时长档位（"等多久"）与后端 pool.cjs 的模块级默认逐字对齐；越界值后端忽略保留现值
    cooldownTunables: {
      softBaseMs: 60000,
      softCapMs: 7200000,
      breakerThreshold: 3,
      breakerBaseMs: 1800000,
      breakerCapMs: 21600000,
    },
    // 冷却作用域策略（"记在谁头上"）。默认值就是"限流默认只冻结该号该模型"这一收敛方向，
    // 每一项的含义与代价写在配置页的问号提示里，这里只留一行口径说明。
    coolPolicy: {
      rateScopesWholeAccount: false,
      channelShareEnabled: true,
      channelRateThreshold: 2,
      poolWideRetryEnabled: false,
    },
    channelEnabled: {},
    ccSwitchModel: "",
  },
  // 记忆中枢指针（其余配置在 <仓库>/config/memory.config.json，由 memory 模块页读取）
  memory: { enabled: true, rootDir: "" },
  // 提示词库（配置与技能仓库/号池同源，走 app.save() 落 framework config.json）。
  // 深合并基线里必须有这一段：后端还没补 prompts 段时，配置页读 app.config.prompts.syncIntervalHours
  // 才不会因 undefined 直接抛错白屏
  prompts: { ...PROMPTS_CONFIG_DEFAULTS },
  // 本地网关：新增第五板块，深合并基线里必须有这一段（与 prompts 同款理由）。
  // 必须深拷贝：LOCALGW_CONFIG_DEFAULTS 里 security / routing / models / providers 是四层嵌套对象，
  // 浅展开会让「导出的默认值常量」与 defaultConfig、store.state 共用同一批子对象 ——
  // 配置页一次 Object.assign 写回（ConfigLocalgwSection 的 patch）就会把默认值常量本身改掉，
  // 此后任何走 defaultConfig 兜底的路径（load 失败回退 / 浏览器 mock）读到的都是被改脏的值。
  localgw: structuredClone(LOCALGW_CONFIG_DEFAULTS),
  // 桌宠组件（独立模块 electron/pet/）：深合并基线里必须有这一段，否则后端还没补 pet 段时
  // 配置页读 app.config.pet.size 会因 undefined 直接抛错白屏（与 prompts/localgw 同款理由）。
  // 必须深拷贝：PET_CONFIG_DEFAULTS 里 pos / rightMenu / optimize 是嵌套对象。
  pet: structuredClone(PET_CONFIG_DEFAULTS),
};

/** 技能仓库内的页面 id（skill-detail 为隐藏详情页，不进横条菜单，由技能库卡片进入） */
export type SkillsPageId = "dashboard" | "library" | "skill-detail" | "sync" | "webdav" | "dedup";

/** 桌面板块 key 清单（顺序取 MODULES 内置顺序） */
const DESKTOP_MODULE_KEYS: ModuleKey[] = MODULES.filter((m) => !m.webOnly).map((m) => m.key);
/** 新板块首次出现时紧跟的锚点板块：外置插件默认排在「本地网关」下方 */
const MODULE_ORDER_ANCHORS: Partial<Record<ModuleKey, ModuleKey>> = { plugins: "localgw" };
/** 模块顺序归一化（与 electron/backend/config.cjs 的 normalizeModuleOrder 对称）：
 *  剔除未知项，缺失的桌面板块优先插到锚点板块下方、无锚点时补尾。
 *  老配置的 moduleOrder 只有六个板块 ⇒ 外置插件会插在本地网关下方，而不是掉到最末尾。 */
function normalizeModuleOrder(order: unknown): ModuleKey[] {
  const known = new Set<string>(DESKTOP_MODULE_KEYS);
  const list = (Array.isArray(order) ? order : []).filter((k): k is ModuleKey => typeof k === "string" && known.has(k));
  for (const key of DESKTOP_MODULE_KEYS) {
    if (list.includes(key)) continue;
    const anchor = MODULE_ORDER_ANCHORS[key];
    const at = anchor ? list.indexOf(anchor) : -1;
    if (at >= 0) list.splice(at + 1, 0, key);
    else list.push(key);
  }
  return list;
}

/** 动效开关的 localStorage 镜像：main.ts 在配置异步加载前靠它同步判定首帧状态
    （写不进只影响下次冷启动首帧，不碍事） */
function mirrorFx(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    /* 私隐模式等场景写不进：忽略 */
  }
}

// ===== 界面位置镜像（轻量模式必需）=====
// 轻量模式关窗时会销毁整个渲染进程，Pinia 里的 activeModule/activePage 随之丢失。
// 若不落盘，用户每次唤回界面都会回到默认页 —— 等于轻量化把"我刚才在看哪"清一次。
// 用 localStorage 而非新增 IPC：与动效镜像同款做法，渲染层自己记住即可，
// 不必让主进程参与，Web/容器端（NAS）也不受影响。
const PAGE_MIRROR_KEY = "agenthub.lastPage";
/** 插件启动中的自动补拉定时器（同一时刻只留一个，见 refreshPlugins） */
let pluginPollTimer = 0;

function mirrorPage(moduleKey: string, pageId: string) {
  try {
    localStorage.setItem(PAGE_MIRROR_KEY, JSON.stringify({ module: moduleKey, id: pageId }));
  } catch {
    /* 写不进只影响下次恢复位置：忽略 */
  }
}

function readMirroredPage(): { module: string; id: string } | null {
  try {
    const raw = localStorage.getItem(PAGE_MIRROR_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && typeof v.module === "string" && typeof v.id === "string") {
      return { module: v.module, id: v.id };
    }
  } catch {
    /* 解析失败按没有处理 */
  }
  return null;
}

export const useAppStore = defineStore("app", {
  state: () => ({
    config: { ...defaultConfig } as AppConfig,
    loaded: false,
    /** 配置加载失败的可见原因。
     *  以前 load() 的 catch 会静默回落 defaultConfig（:271-273），界面照常渲染成"用户的
     *  默认值"—— 改了主题刷新就丢、却没有任何地方说为什么。撒谎比"不能用"伤害大得多
     *  （总纲 §4.2）。回落本身要保留（否则后端异常时整页白屏），但必须同时把原因暴露出来。
     *  注意这是 store 层的**事实字段**，横幅渲染在设置页（本轮未在解闸范围内，见交付说明）。 */
    configLoadError: "",
    // 首帧的默认位置：**必须同源**取 MODULES[0]，不能一处写死 "skills"、另一处取 MODULES[0]。
    // 内置顺序调整（用量统计打头）后，写死的 "skills" 会与 MODULES[0].pages[0]（"overview"）
    // 配成一对不存在的组合 —— 首帧主区空白，且会命中 App.vue 的「页面不存在」兜底卡。
    // config 异步加载完成后 loadConfig() 会按用户顺序再定一次，这里只是加载前那一两帧的基线。
    activeModule: MODULES[0].key,
    activePage: MODULES[0].pages[0].id,
    // ===== 全局设置弹窗（左下角设置按钮）：通用 / WebDAV 同步 / 数据与备份 =====
    settingsOpen: false,
    settingsTab: "general" as SettingsTab,
    /** 更新通知 / 托盘「发现新版本」跳转信号：自增计数，「检查更新」页据此滚动并高亮更新卡片 */
    configFocusUpdate: 0,
    /** 是否有更新待处理（available/downloaded）：侧栏设置齿轮与更新按钮红点的数据源 */
    updateAvailable: false,
    /** 模块配置页（各模块右上「配置」按钮切换，id=config）：进入前所在的子页面，完成时回去 */
    pageBeforeConfig: "",
    // ===== 技能仓库全局数据 =====
    toolMeta: [] as ToolRow[],   // 工具适配器显示名/图标的唯一来源，别处不许再硬编码
    skillsOverview: null as Overview | null, // 左栏概况卡 / 仪表盘徽标用
    conflictCount: 0,            // 去重与冲突徽标
    skillDetailName: "",         // 进详情页时带上技能名
    helpOpen: false,             // 技能仓库使用帮助对话框
    helpSection: "",             // 打开时定位到的帮助小节 id
    // ===== 记忆中枢：页签显隐白名单（由 memory store 的 loadAll 从 cfg["ui.tabs"] 写回）=====
    /** 空数组 = 未加载/未配置，pagesOf 兜底为默认 8 个（dashboard/browse/projects/profile/agents/auto/import/sync） */
    memoryTabs: [] as string[],
    /** 记忆中枢「接入与迁移」页内段落落点（"agents" | "import" | "sync"）：入口带过来，HubView 消费后清空 */
    hubSubHint: "",
    /** 号池页渠道定位信号：总览「渠道余额」点某行时带上目标渠道，号池页消费后清空 */
    proxyChannelHint: "" as ProxyChannelId | "",
    // ===== 外置插件：已安装插件清单（侧栏入口与设置板块的唯一数据源）=====
    plugins: [] as api.PluginInfo[],
    /** 插件清单是否至少拉取过一次（侧栏卡片在拿到数据前显示占位符，而不是把 0 当真实数量） */
    pluginsLoaded: false,
    /** 主区域正在内嵌的插件页；null = 显示普通模块页面 */
    pluginView: null as { id: string; url: string; title: string } | null,
    // ===== 容器形态的可写配置（/api/config/framework）=====
    /** 后端下发的可写路径清单（以那次 GET 返回的 writable 为准，前端不另存一份） */
    frameworkWritable: [] as string[],
    /** 上次读/写成功时各路径值的指纹：保存只发真的变过的，避免多带字段覆盖别人的改动 */
    frameworkSnapshot: {} as Record<string, string>,
  }),
  getters: {
    isDark: (s) => s.config.theme === "dark",
    moduleOf: () => (key: ModuleKey): ModuleDef => MODULES.find((m) => m.key === key) || MODULES[0],
    /** 左栏模块列表：用户自定义顺序优先，缺失模块按内置默认补尾；
     *  附 enabled 标志（issue #91）：关闭的板块左上角置灰不可点；
     *  Web 托管形态按服务端能力清单裁剪（容器版只有 proxy），桌面全量 */
    orderedModules(s): (ModuleDef & { enabled: boolean })[] {
      const byKey = new Map(MODULES.map((m) => [m.key, m]));
      const web = isWebTransport();
      // 容器（探到 capabilities）：板块的**存在**以服务端下发清单为准；但**用户顺序仍然有效** ——
      // 早先这里直接用 serverModules() 的原始顺序，等于让设置里的拖动/上移下移在容器里静默失效
      // （板块 key 在 moduleOrder 里换好了位置，渲染时却被服务端顺序覆盖掉，界面还显示"已保存"）。
      // 规则：桌面板块按用户顺序（缺失按锚点/补尾，与后端 normalizeModuleOrder 对称）；
      // Web 专属板块不参与排序（它不在 moduleOrder 的白名单里，硬排会写出被后端拒绝的配置），
      // 固定按 capabilities 的先后排在最前 —— 服务总览在第一屏是刻意的产品决定，不是排序结果。
      //
      // 桌面（caps===null）：同样按归一化后的顺序取，保证老配置缺 plugins 时也插在本地网关下方。
      const svr = (serverModules() || []) as ModuleKey[];
      const webOnlyKeys = new Set(MODULES.filter((m) => m.webOnly).map((m) => m.key));
      const deskOrder = normalizeModuleOrder(s.config.moduleOrder);
      const order: ModuleKey[] = web
        ? [...svr.filter((k) => webOnlyKeys.has(k)), ...deskOrder.filter((k) => svr.includes(k) && !webOnlyKeys.has(k))]
        : deskOrder;
      return order
        .map((k) => byKey.get(k))
        .filter((m): m is ModuleDef => !!m)
        // Web 专属板块只在容器渲染：桌面探不到 capabilities ⇒ 这里滤掉 ⇒ 桌面左栏只含桌面板块
        .filter((m) => (web ? true : !m.webOnly))
        .filter((m) => moduleEnabled(m.key))
        .map((m) => ({ ...m, enabled: !s.config.modules?.[m.key as DesktopModuleKey] || s.config.modules[m.key as DesktopModuleKey].enabled !== false }));
    },
    /** 本形态没有、但要**如实告诉用户为什么没有**的板块（容器里 = 用量统计 / 技能仓库）。
     *  为什么不干脆不渲染：凭空少两块会让用户以为"装坏了"；置灰 + 一句原因才是诚实降级。
     *  文案来自后端 moduleReasons（同一份事实只有一个出处，前端不重复维护提示语）。
     *  桌面形态 orderedModules 本就含全部桌面板块 ⇒ 本 getter 恒空 ⇒ 左栏不变。 */
    offPlatformModules(): { key: ModuleKey; name: string; reason: string }[] {
      const have = new Set(this.orderedModules.map((m) => m.key));
      return MODULES.filter((m) => !m.webOnly && !have.has(m.key) && moduleReason(m.key))
        .map((m) => ({ key: m.key, name: m.name, reason: moduleReason(m.key) as string }));
    },
    /** 当前模块的子页面：memory 模块按 ui.tabs 白名单过滤（空=默认核心页；dashboard/browse 保底），其余模块全量返回 */
    pagesOf(s): PageDef[] {
      const all = this.moduleOf(s.activeModule).pages;
      // hidden 页（技能详情 / 提示词详情）在 MODULES 里声明只为让 pageValid 认它，不能进横条页签
      let list = all.filter((p) => !p.hidden);
      // 形态级隐藏页：容器把 localgw/stats 并入「用量中心」，同一份 localgw_logs 不该出现两个入口
      if (isWebTransport()) list = list.filter((p) => !pageHidden(s.activeModule, p.id));
      // 容器形态的外置插件只有 PluginsView 管理面，桌面版的五个子页面不能出现在顶栏
      if (isWebTransport() && s.activeModule === "plugins") list = list.filter((p) => p.id === "list");
      if (s.activeModule !== "memory") return list;
      // 默认核心页：接入/导入/同步三段已并入 hub；老配置显式勾选 agents/import/sync 的仍照常显示
      const DEFAULT_TABS = ["dashboard", "browse", "projects", "profile", "hub", "auto", "sync", "logic"];
      const allow = new Set(s.memoryTabs.length ? s.memoryTabs : DEFAULT_TABS);
      allow.add("dashboard");
      allow.add("browse");
      if (allow.has("sync")) allow.add("logic");
      return list.filter((p) => allow.has(p.id));
    },
    /** 子页面徽标：技能仓库的待裁决数走实时数据，其余模块暂用静态 mock 值 */
    pageBadge(s): (pageId: string) => string | undefined {
      return (pageId: string) => {
        if (s.activeModule === "skills" && pageId === "dedup") {
          return s.conflictCount > 0 ? String(s.conflictCount) : undefined;
        }
        return this.moduleOf(s.activeModule).pages.find((p) => p.id === pageId)?.badge;
      };
    },
  },
  actions: {
    /** 外置插件状态：安装/卸载/启停后都要重拉，侧栏入口据此显隐。
     *  失败一律归零——插件不可用绝不能影响主程序启动。 */
    async refreshPlugins() {
      try {
        const list = await api.pluginList();
        this.plugins = Array.isArray(list) ? list : [];
      } catch { this.plugins = []; }
      this.pluginsLoaded = true;
      // 脚本宿主/插件启动握手要数秒：有插件仍在启动就自动补拉，别让侧栏长期停在「等待启动」
      if (this.plugins.some((p) => p.enabled && p.starting) && !pluginPollTimer) {
        pluginPollTimer = window.setTimeout(() => { pluginPollTimer = 0; void this.refreshPlugins(); }, 1200);
      }
      // 插件被停用/卸载时，正在内嵌的页面要跟着关掉
      if (this.pluginView) {
        const cur = this.plugins.find((p) => p.id === this.pluginView!.id);
        if (!cur || !cur.installed || cur.invalid || !cur.running) this.pluginView = null;
      }
    },
    /** 打开插件页：优先内嵌主区域；插件声明 ui.embed:false 或取地址失败时返回错误，由调用方回落独立窗口 */
    async openPluginView(id: string) {
      try {
        const r = await api.pluginEmbed(id);
        if (!r || !r.ok || !r.url) return { ok: false, message: (r && r.message) || "打开失败" };
        this.settingsOpen = false;
        this.pluginView = { id: r.id || id, url: r.url, title: r.title || id };
        this.refreshPlugins();
        return { ok: true };
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
    },
    closePluginView() { this.pluginView = null; },
    /** 板块开关切换（issue #91）：走主进程唯一写入口，成功后同步内存态供 UI 即时置灰。
     *  必须是 action 不能是 getter——Pinia getter 会被立即求值，函数值会被提前调用炸掉 */
    async toggleModule(key: string, enabled: boolean) {
      // 容器形态走 framework 白名单（modules.<key>.enabled 是可写路径之一），
      // 而不是 RPC module_toggle —— 后者在 DENY 表里，桌面语义是"唯一写入口"，但容器里
      // 它会给出一句「板块启停由容器编排管理」的误导文案：事实上容器**允许**在界面关板块
      // （白名单收了 proxy/memory/prompts/skills，只锁 self-disable 网关），两者不是一回事。
      // 少了这个分支，界面开关会 403 或静默不变 —— 正是本轮要消灭的"显示成功却不生效"。
      if (isWebTransport()) {
        const mods = this.config.modules as Record<string, { enabled: boolean }>;
        if (mods && mods[key]) mods[key].enabled = enabled;
        const r = await this.save();
        if (r && r.ok === false) {
          // 回滚内存态：写盘被拒（比如模块不在白名单）时不能留下一个"看着已关"的开关
          if (mods && mods[key]) mods[key].enabled = !enabled;
          return r;
        }
        return { ok: true, message: "" };
      }
      const r = await api.moduleToggle(key, enabled);
      if (r && r.ok) {
        const mods = this.config.modules as Record<string, { enabled: boolean }> | undefined;
        if (mods && mods[key]) mods[key].enabled = enabled;
      }
      return r;
    },
    async load() {
      try {
        // 深合并而非 Object.assign（浅合并会把 proxy 等嵌套对象整体替换，后端一旦缺字段即白屏）
        const remote = await api.loadConfig();
        Object.assign(this.config, mergeConfigDeep(structuredClone(defaultConfig), remote));
        // 老配置的 moduleOrder 只有六个板块：在内存里先归一化（外置插件插到本地网关下方），
        // 模块顺序列表的拖动/上下移与保存都按这份含七块的清单工作
        this.config.moduleOrder = normalizeModuleOrder(this.config.moduleOrder);
        // 成功要清掉上一轮的失败提示：否则后端恢复后界面仍挂着旧错误（另一个方向的撒谎）
        this.configLoadError = "";
      } catch (e) {
        // 不静默：回落默认值保渲染（否则后端异常整页白屏），但把原因留成可见字段。
        // 容器形态这里必然进 catch —— load_config 在 DENY 表里，ipc.ts:135-137 会抛
        // 「配置由 /api/config 统一管理，请用管理 API」，正是该让用户看到的那句话。
        this.config = JSON.parse(JSON.stringify(defaultConfig));
        this.configLoadError = e instanceof Error ? e.message : String(e || "配置加载失败");
      }
      // 容器形态的配置真身在下一条：load_config 被 DENY 是有意的（那是一条能把绝对路径、
      // 口令类写进来的通路），但 /api/config/framework 开了**路径白名单**的读写口 —— 主题、
      // 动效、板块顺序、号池与网关的限参这些"在容器里改了有意义"的项从那里读、也写回那里。
      // 缺这一步的后果不是"不能改"，而是改了不报错、刷新就丢、界面还显示保存成功 —— 撒谎。
      if (isWebTransport()) await this.loadFramework();
      this.config.moduleOrder = normalizeModuleOrder(this.config.moduleOrder);
      // 启动默认板块：左栏模块自定义排序的第一个【已启用】板块（关闭的板块置灰不可选），
      // 页面取其第一个子页；全部未启用时回落第一个（后端 module_toggle 有「至少留一个」守卫）
      const first = this.orderedModules.find((m) => m.enabled) || this.orderedModules[0];
      if (first) {
        this.activeModule = first.key;
        this.activePage = first.pages[0].id;
      }
      // 容器形态改落「服务总览」：按 moduleOrder 裁出来的第一个是 memory（桌面那份默认顺序里
      // 没有 container），而记忆中枢仪表盘在容器里几乎全是"写操作被拒"的入口 —— 首屏给人的
      // 感觉就是"哪儿都不能点"。服务总览才是"这台服务现在怎么样"的正确答案。
      // 前置 isWebTransport() 是硬要求：桌面 caps 为 null，绝不能进这个分支。
      if (isWebTransport() && moduleEnabled("container")) {
        const co = MODULES.find((m) => m.key === "container");
        if (co) {
          this.activeModule = "container";
          this.activePage = co.pages[0].id;
        }
      }
      // 恢复上次停留的页面（轻量模式销毁界面后唤回时，用户应回到原处而不是默认页）。
      // 只在模块与页面都仍然合法时恢复 —— 记忆页签白名单会变、模块顺序也可能被改过，
      // 失效就静默回落到上面的默认位置。
      const mirrored = readMirroredPage();
      if (mirrored) {
        const mod = this.orderedModules.find((m) => m.key === mirrored.module);
        if (mod && this.moduleOf(mod.key).pages.some((p) => p.id === mirrored.id)
          && !(isWebTransport() && mod.key === "plugins" && mirrored.id !== "list")) {
          this.activeModule = mod.key;
          this.activePage = mirrored.id;
        }
      }
      this.applyTheme(this.config.theme);
      // 界面动效默认开启：只有显式存的 false 才关（旧配置无此字段时跟随新默认）；
      // 粒子 / 光池默认关、显式 true 才开；鼠标样式默认开、显式 false 才关
      this.applyFx(this.config.fx !== false);
      this.applyFxParticles(this.config.fxParticles === true);
      this.applyFxPools(this.config.fxPools === true);
      this.applyFxCursor(this.config.fxCursor !== false);
      this.loaded = true;
      // 工具显示名全局一份；启动即拉取，设置保存后 refreshTools 刷新
      this.toolMeta = (await api.listTools().catch(() => null)) || [];
      if (this.activeModule === "skills") this.refreshSkillsStats();
    },
    async save() {
      try {
        // 容器形态：写 /api/config/framework（路径白名单，全有或全无）。
        // 桌面形态 api.saveConfig 原路不动 —— 这是"桌面行为不变"的落点，不是靠自觉。
        if (isWebTransport()) return await this.saveFramework();
        return await api.saveConfig(this.config);
      } catch (e) {
        // 保存失败不抛断：设置弹窗内的表单区有自己的错误展示
        console.warn("配置保存失败", e);
        return { ok: false, message: String((e as Error).message || e) };
      }
    },
    /** 读容器可写配置并覆盖到 this.config 的对应路径上。
     *  失败保持默认值并把原因留在 configLoadError —— 但**不覆盖** load_config 那条更具体的文案，
     *  除非 framework 自己也失败（两处都失败才说"配置未加载"）。 */
    async loadFramework() {
      try {
        const r = await getFrameworkConfig();
        if (!r || r.ok !== true || !r.config) return;
        this.frameworkWritable = Array.isArray(r.writable) ? r.writable : [];
        for (const p of this.frameworkWritable) {
          const v = readPath(r.config, p);
          if (v === undefined) continue;
          writePath(this.config as unknown as Record<string, unknown>, p, v);
          this.frameworkSnapshot[p] = JSON.stringify(v);
        }
        // framework 读成功 ⇒ 容器里"配置由 /api/config 统一管理"那句不再是障碍，清掉横幅；
        // 只在这一次真的拿到了数据时才清，否则等于把别的真实错误也抹了
        this.configLoadError = "";
        this.config.moduleOrder = normalizeModuleOrder(this.config.moduleOrder);
        // 外观类改动要立刻作用到 DOM（load() 里 applyTheme 在本函数之后，但设置弹窗内
        // 保存后重开、以及登录态恢复的路径不一定经过那里，这里补一次同源的 apply）
        this.applyThemeQuiet(this.config.theme);
      } catch {
        /* 容器未实现该端点（老镜像）或只读令牌无权：静默保持默认值，不阻塞整个界面 */
      }
    },
    async saveFramework() {
      // 只把"相对上次快照真的变了"的可写路径发回去：
      // ① 载荷小；② 不会因为前端多带了一个它以为没改的字段而覆盖别人的改动；
      // ③ 后端对未列出的路径是"明确拒绝"而非忽略 —— 少发比多发安全。
      const payload: Record<string, unknown> = {};
      const sent: string[] = [];
      for (const p of this.frameworkWritable) {
        let v = readPath(this.config as unknown as Record<string, unknown>, p);
        if (v === undefined) continue;
        // 容器左栏的板块顺序含 Web 专属板块，而白名单只认桌面七板块（后端 FRAMEWORK_MODULE_KEYS）：
        // 保序滤掉，改一个就整次被拒并不等于用户做错了什么。
        if (p === "moduleOrder" && Array.isArray(v)) {
          v = (v as string[]).filter((k) => !MODULES.find((m) => m.key === k)?.webOnly);
        }
        const sig = JSON.stringify(v);
        if (this.frameworkSnapshot[p] === sig) continue;
        writePath(payload, p, v);
        sent.push(p);
      }
      if (!sent.length) return { ok: true, message: "", accepted: [] as string[] };
      try {
        const r = await putFrameworkConfig(payload);
        for (const p of sent) this.frameworkSnapshot[p] = JSON.stringify(readPath(this.config as unknown as Record<string, unknown>, p));
        return { ok: true, message: "", accepted: r.accepted || sent };
      } catch (e) {
        const err = e as Error & { rejected?: { path: string; reason: string }[] };
        const list = Array.isArray(err.rejected) && err.rejected.length
          ? `（${err.rejected.map((x) => `${x.path}：${x.reason}`).join("；")}）`
          : "";
        // 逐项把被拒路径与原因带出去，不合并成一句"保存失败"—— 那是本方案要消灭的静默失败
        return { ok: false, message: `${err.message || "配置保存失败"}${list}` };
      }
    },
    applyThemeQuiet(theme: "dark" | "light") {
      document.documentElement.setAttribute("data-theme", theme);
      document.documentElement.classList.toggle("dark", theme === "dark");
    },
    applyTheme(theme: "dark" | "light") {
      this.config.theme = theme;
      document.documentElement.setAttribute("data-theme", theme);
      // Element Plus 的暗色方案认 html.dark，跟应用主题一起切
      document.documentElement.classList.toggle("dark", theme === "dark");
    },
    toggleTheme() {
      this.applyTheme(this.isDark ? "light" : "dark");
      this.save();
    },
    /** 设置弹窗里的外观切换（与侧栏亮暗按钮同源） */
    setTheme(theme: "dark" | "light") {
      if (this.config.theme === theme) return;
      this.applyTheme(theme);
      this.save();
    },
    /** 界面动效总开关（仅展示层）的即时应用：html.fx-off 供 CSS 压停装饰动画；
        localStorage 镜像供 main.ts 在配置异步加载前同步判定是否安装液滴光标，
        关闭动效的用户冷启动不闪系统箭头 */
    applyFx(on: boolean) {
      this.config.fx = on;
      document.documentElement.classList.toggle("fx-off", !on);
      mirrorFx("agenthub.fx", on);
    },
    /** 设置弹窗里的动效切换：即时生效并落盘 */
    setFx(on: boolean) {
      if (this.config.fx === on) return;
      this.applyFx(on);
      this.save();
    },
    /** 粒子尘场子开关（与光池互相独立）：html.fx-particles-off 隐藏画布层，
        防止关闭后最后一帧尘粒定格在屏上 */
    applyFxParticles(on: boolean) {
      this.config.fxParticles = on;
      document.documentElement.classList.toggle("fx-particles-off", !on);
      mirrorFx("agenthub.fxParticles", on);
    },
    setFxParticles(on: boolean) {
      if (this.config.fxParticles === on) return;
      this.applyFxParticles(on);
      this.save();
    },
    /** 光池追随子开关（与粒子、鼠标样式互相独立）：一类是鼠标互动光影——
        光池、玻璃反光、卡片聚光、背景光标视差；html.fx-pools-off 隐藏相关图层 */
    applyFxPools(on: boolean) {
      this.config.fxPools = on;
      document.documentElement.classList.toggle("fx-pools-off", !on);
      mirrorFx("agenthub.fxPools", on);
    },
    setFxPools(on: boolean) {
      if (this.config.fxPools === on) return;
      this.applyFxPools(on);
      this.save();
    },
    /** 个性化鼠标样式子开关（液滴光标 + 点击涟漪，默认开启）：只写配置与镜像，
        DOM 侧由 App.vue 的 watch 调 setCursorFX 装卸（与总开关联动） */
    applyFxCursor(on: boolean) {
      this.config.fxCursor = on;
      mirrorFx("agenthub.fxCursor", on);
    },
    setFxCursor(on: boolean) {
      if (this.config.fxCursor === on) return;
      this.applyFxCursor(on);
      this.save();
    },
    /** 把当前停留位置写进 localStorage 镜像（轻量模式销毁界面后唤回时据此恢复）。
     *  由 App.vue 的「loaded + 当前位置」watcher 调用，故只在配置加载完成、位置已定后记录。 */
    mirrorActivePage() {
      mirrorPage(this.activeModule, this.activePage);
    },
    /** 重拉配置到内存快照：main 侧托盘等直写配置后经 app:event 广播，渲染层据此刷新。
     *  与 load() 的区别：不动 activeModule/activePage（重拉不能把用户从当前页拽走）。 */
    async refreshConfig() {
      try {
        const remote = await api.loadConfig();
        Object.assign(this.config, mergeConfigDeep(structuredClone(defaultConfig), remote));
        this.config.moduleOrder = normalizeModuleOrder(this.config.moduleOrder);
      } catch {
        /* 拉取失败保留当前快照 */
      }
      this.applyTheme(this.config.theme);
    },
    /** 打开全局设置弹窗：tab 缺省保持当前模块；左下角齿轮给 general，跨模块入口给 webdav 等 */
    openSettings(tab?: SettingsTab) {
      if (tab) this.settingsTab = tab;
      this.settingsOpen = true;
    },
    closeSettings() {
      this.settingsOpen = false;
    },
    /** 右上「配置」按钮：切到当前模块的配置页（与左侧 tab 同一套页面切换逻辑，记住来时页） */
    openModuleConfig() {
      if (this.activePage === "config") return;
      this.pageBeforeConfig = this.activePage;
      this.settingsOpen = false;
      this.activePage = "config";
    },
    /** 配置页点「完成」：回到进配置前的子页面（来路失效则回模块第一页） */
    closeModuleConfig() {
      const pages = this.moduleOf(this.activeModule).pages;
      const back = this.pageBeforeConfig && pages.some((p) => p.id === this.pageBeforeConfig) ? this.pageBeforeConfig : pages[0].id;
      this.pageBeforeConfig = "";
      this.activePage = back;
    },
    /** 切换大模块：默认进入其第一个子页面；点模块卡 = 离开设置弹窗与配置页 */
    selectModule(key: ModuleKey) {
      this.settingsOpen = false;
      this.pageBeforeConfig = "";
      // 切模块即离开插件页面（插件页面不属于任何模块）
      this.pluginView = null;
      // 已停用的板块置灰不可点（issue #91）：入口拦在切换处，避免渲染层绕过。
      // ⚠️ 只对桌面板块查这份开关：config.modules 的类型是 Record<DesktopModuleKey,…>，
      // Web 专属板块（服务总览 / 用量中心）的显隐唯一依据是 capabilities，
      // 这里查不到就是"没被关掉"，不去造第二个真相来源。
      const toggleable = this.config.modules as Record<string, { enabled: boolean }> | undefined;
      if (toggleable?.[key] && toggleable[key].enabled === false) return;
      if (this.activeModule === key) return;
      this.activeModule = key;
      this.activePage = this.moduleOf(key).pages[0].id;
      // 进技能仓库时刷新概况/徽标数据（异步不阻塞切换）
      if (key === "skills") this.refreshSkillsStats();
    },
    setPage(id: string) {
      this.settingsOpen = false;
      // 点模块页签即离开插件页面
      this.pluginView = null;
      this.activePage = id;
    },
    /** 技能仓库模块内跳转（各技能页面里的「去同步 / 去裁决 / 返回技能库」都用它） */
    go(page: SkillsPageId) {
      this.settingsOpen = false;
      this.activeModule = "skills";
      this.activePage = page;
    },
    /** 从技能库卡片进详情页 */
    openSkillDetail(name: string) {
      this.skillDetailName = name;
      this.settingsOpen = false;
      this.activeModule = "skills";
      this.activePage = "skill-detail";
    },
    showHelp(section = "") {
      this.helpSection = section;
      this.helpOpen = true;
    },
    /** 模块排序：采用「设置 · 个性化」里算好的完整顺序并落盘 */
    async setModuleOrder(order: ModuleKey[]) {
      if (order.join() === this.config.moduleOrder.join()) return;
      this.config.moduleOrder = order;
      await this.save();
    },
    /** 刷新技能仓库概况（去重与冲突徽标数据源），失败静默保留旧值。
     *  只读冲突 JSON，不触发 get_overview 的全量扫描+逐技能哈希（那是仪表盘页的按需动作，
     *  侧栏切模块就全量哈希会把 UI 拖卡） */
    async refreshSkillsStats() {
      const conflicts = await api.listConflicts().catch(() => null);
      if (Array.isArray(conflicts)) this.conflictCount = conflicts.length;
    },
    /** 设置弹窗保存完工具配置后调用，立即刷新全站的工具显示名 */
    async refreshTools() {
      this.toolMeta = (await api.listTools().catch(() => [])) || [];
    },
    /** 拉一次更新状态维护红点（启动兜底；此后由 App.vue 的 update:event 回流实时增减） */
    async refreshUpdateStatus() {
      try {
        const st = await api.getUpdateStatus();
        this.updateAvailable = st.status === "available" || st.status === "downloaded";
      } catch {
        /* 取不到就保旧值（浏览器预览走 mock） */
      }
    },
    toolName(id: string): string {
      const t = this.toolMeta.find((x) => x.id === id);
      return t?.name || id;
    },
    toolIcon(id: string): string {
      const t = this.toolMeta.find((x) => x.id === id);
      return t?.icon || "ph-folder-open";
    },
  },
});
