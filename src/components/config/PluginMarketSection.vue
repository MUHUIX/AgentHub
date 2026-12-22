<!--
  ============================================================
   作者：沐晖
   日期：2026-12-17
   版权声明：本代码归沐晖所有。
     · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
     · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
     此注释为版权与授权声明，禁止删除。
  ============================================================
-->
<!--
  插件市场（桌面用户可见入口）：市场 / 已安装 / 历史 三个内部 tab。
  · 市场：搜索框 + 自定义来源选择器 + 卡片网格，支持滚动到底自动加载与「加载更多」。
    - 默认来源为「Magpie 插件」（脚本市场 magpie 源，官方包优先排序并按发布者筛选），不再默认打开空的 AgentHub 内置插件目录。
    - 脚本渠道：Magpie 插件 / 全部脚本源 / 社区目录 / npm 搜索 / GitHub 搜索（npm、GitHub 需关键词）。
    - 内置插件：AgentHub 随主程序发布的签名插件（模型增强执行器、脚本宿主）。
  · 已安装：脚本插件与内置插件分区展示，支持启停、卸载、渠道登录/额度/签到与重试加载。
  · 历史：从本机脱敏操作日志读取，支持滚动加载更多与失败重试。
  · 布局：高度链由外层弹窗（.ps-market-dialog，样式写在 ConfigPluginsSection.vue 的非 scoped 块）
    提供；本组件只让当前 tab 的 .pm-body 滚动，顶栏 / 进度横幅固定，市场页的使用指引随内容滚动。
  颜色一律走 global.css 的 :root token。
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElMessageBox } from "element-plus";
import { toast as ElMessage } from "../../utils/toast";
import { useAppStore } from "../../stores/app";
import { formatDateTime, timeAgo } from "../../composables/useFormat";
import * as api from "../../api/ipc";

const app = useAppStore();

/** 当前内部 tab：市场 / 已安装 / 历史 */
const activeTab = ref<"market" | "installed" | "history">("market");
function switchTab(tab: "market" | "installed" | "history") {
  activeTab.value = tab;
  closeSourceMenu();
  if (tab === "market") {
    // 切回市场时保留上次的搜索词、分页与滚动位置；只有从未成功拉取过（首屏失败）才补拉一次。
    if (isScriptSource.value) {
      if (!needsKeyword.value && !scriptCatalogLoaded.value && !scriptLoading.value) void loadScriptCatalog();
    } else if (!catalogLoaded.value && !catalogLoading.value) {
      void loadCatalog();
    }
    void nextTick(ensureMarketFilled);
  } else if (tab === "installed") {
    void refreshInstalled();
    void refreshScriptPackages();
  } else if (!historyLoaded.value || historyError.value) {
    void loadHistory();
  } else {
    void nextTick(ensureHistoryFilled);
  }
}

/* ============ 来源定义：脚本市场渠道 + 主程序内置插件 ============ */
type SourceId = "magpie" | "all" | "community" | "npm" | "github" | "builtin";
type MarketSource = {
  id: SourceId;
  label: string;
  icon: string;
  desc: string;
  group: "script" | "builtin";
  keywordOnly?: boolean;
};
const SCRIPT_SOURCES: MarketSource[] = [
  { id: "magpie", label: "Magpie 插件", icon: "ph-seal-check", group: "script", desc: "Magpie 生态脚本插件（官方与第三方，默认来源）" },
  { id: "all", label: "全部脚本源", icon: "ph-stack", group: "script", desc: "社区目录全量；有搜索词时叠加 npm 与 GitHub 结果" },
  { id: "community", label: "社区目录", icon: "ph-users-three", group: "script", desc: "社区收录的 Magpie 插件目录（含官方与第三方）" },
  { id: "npm", label: "npm 搜索", icon: "ph-package", group: "script", keywordOnly: true, desc: "在 npm registry 搜索 OpenCode 脚本包，需先输入关键词" },
  { id: "github", label: "GitHub 搜索", icon: "ph-github-logo", group: "script", keywordOnly: true, desc: "搜索带 magpie-plugin 主题的 GitHub 仓库，需先输入关键词" },
];
const BUILTIN_SOURCES: MarketSource[] = [
  { id: "builtin", label: "AgentHub 内置插件", icon: "ph-puzzle-piece", group: "builtin", desc: "随主程序发布的签名插件（模型增强执行器、脚本宿主）" },
];
const allSources = [...SCRIPT_SOURCES, ...BUILTIN_SOURCES];

/**
 * 默认打开 Magpie 插件源：
 * 主程序内置插件（旧下拉里的「官方」）只有模型增强执行器与 OpenCode 脚本宿主两个，
 * 本机装完后就为空；脚本市场才是真正可浏览的插件渠道，所以默认落到 Magpie。
 */
const activeSource = ref<SourceId>("magpie");
const activeSourceMeta = computed(() => allSources.find(s => s.id === activeSource.value) || SCRIPT_SOURCES[0]);
const isScriptSource = computed(() => activeSourceMeta.value.group === "script");

/** 搜索关键字：按名称、ID、描述和作者/渠道过滤。 */
const keyword = ref("");
/** 脚本插件发布者筛选：Magpie 目录里官方与第三方混排，按 publisher 进一步收窄。 */
type PublisherFilter = "all" | "official" | "recommended" | "third-party";
const publisherFilter = ref<PublisherFilter>("all");
function normalizePublisher(publisher?: string): Exclude<PublisherFilter, "all"> {
  if (publisher === "official") return "official";
  if (publisher === "recommended") return "recommended";
  return "third-party";
}
const PUBLISHER_RANK: Record<Exclude<PublisherFilter, "all">, number> = { official: 0, recommended: 1, "third-party": 2 };
const needsKeyword = computed(() => activeSourceMeta.value.keywordOnly === true && !keyword.value.trim());
const searchPlaceholder = computed(() => {
  if (activeSource.value === "npm") return "输入名称搜索 npm 脚本包";
  if (activeSource.value === "github") return "输入名称搜索 GitHub 仓库";
  if (activeSource.value === "builtin") return "搜索 AgentHub 内置插件";
  return "搜索插件名称、描述或渠道";
});

/* ============ 下拉选择器状态 ============ */
const sourceMenuOpen = ref(false);
const sourcePickerRef = ref<HTMLElement | null>(null);
const sourceTriggerRef = ref<HTMLButtonElement | null>(null);
const sourceMenuRef = ref<HTMLElement | null>(null);
const searchInputRef = ref<HTMLInputElement | null>(null);
function closeSourceMenu() { sourceMenuOpen.value = false; }
function toggleSourceMenu() { sourceMenuOpen.value = !sourceMenuOpen.value; }
async function openSourceMenu(focusFirst = false) {
  if (sourceMenuOpen.value) return;
  sourceMenuOpen.value = true;
  if (focusFirst) {
    await nextTick();
    sourceMenuRef.value?.querySelector<HTMLElement>(".pm-picker-option")?.focus();
  }
}
function selectSource(id: SourceId) {
  activeSource.value = id;
  closeSourceMenu();
  void nextTick(() => sourceTriggerRef.value?.focus());
}
function onPickerKeydown(event: KeyboardEvent) {
  if (!sourceMenuOpen.value) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSourceMenu();
    sourceTriggerRef.value?.focus();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const options = Array.from(sourceMenuRef.value?.querySelectorAll<HTMLElement>(".pm-picker-option") || []);
  if (!options.length) return;
  event.preventDefault();
  const current = options.indexOf(document.activeElement as HTMLElement);
  const delta = event.key === "ArrowDown" ? 1 : -1;
  const next = current < 0 ? 0 : (current + delta + options.length) % options.length;
  options[next]?.focus();
}
function onDocPointerDown(event: PointerEvent) {
  const root = sourcePickerRef.value;
  if (root && !root.contains(event.target as Node)) closeSourceMenu();
}

/** 使用指引：默认折叠为一行四步流程，展开状态记到本机（避免每次打开都占掉半个可视区）。 */
const GUIDE_STORAGE_KEY = "agenthub.pluginMarket.guideOpen";
function readGuideOpen() {
  try { return localStorage.getItem(GUIDE_STORAGE_KEY) === "1"; } catch { return false; }
}
const guideOpen = ref(readGuideOpen());
function toggleGuide() {
  guideOpen.value = !guideOpen.value;
  try { localStorage.setItem(GUIDE_STORAGE_KEY, guideOpen.value ? "1" : "0"); } catch { /* 隐私模式下忽略 */ }
}

/* ============ 数据：目录（市场） / 已装列表 ============ */
/** AgentHub 内置插件全量目录（未装项也在内） */
const catalog = ref<api.PluginCatalogEntry[]>([]);
const catalogLoading = ref(false);
const catalogLoaded = ref(false);
const catalogError = ref("");
/** 已安装普通插件（走 pluginList，已装 tab 的数据源） */
const items = ref<api.PluginInfo[]>([]);
const installedError = ref("");
const installedLoaded = ref(false);
/** 正在执行操作的唯一 key（busy 锁：一次只允许一个安装 / 卸载 / 登录等动作） */
const busy = ref("");
const history = ref<api.PluginMarketHistoryEntry[]>([]);
const historyLoading = ref(false);
const historyError = ref("");
const historyLoaded = ref(false);
/** 下次读取的真实游标；失败时保持不动，重试不会跳页或回到第一页。 */
const historyCursor = ref(0);
const historyTotal = ref(0);
const historyLimit = 50;
const historyRetryMode = ref<"refresh" | "more">("refresh");
const scriptCatalog = ref<api.ScriptPluginEntry[]>([]);
const scriptCatalogLoaded = ref(false);
const scriptPackages = ref<api.ScriptPluginEntry[]>([]);
const scriptPackagesError = ref("");
const scriptPackagesLoaded = ref(false);
const scriptLoading = ref(false);
const scriptError = ref("");
const scriptHostPreparing = ref(false);
/** 宿主未安装/未启用不是错误：已安装 tab 显示准备提示，而不是红色失败条。 */
const scriptHostUnavailable = ref(false);
const SCRIPT_HOST_MISSING_RE = /脚本宿主.*(未安装|尚未安装|不可用|未启用|未授权|尚未提供)|请先(?:启用|授权).*脚本宿主|script host/i;
const scriptHostMissing = computed(() => SCRIPT_HOST_MISSING_RE.test(scriptError.value));
const SCRIPT_HOST_ID = "com.agenthub.opencode-host";
let scriptRequestGeneration = 0;
let scriptPackagesGeneration = 0;
let installedGeneration = 0;
let searchTimer: number | undefined;

/* ============ 卡片内反馈：错误提示 + 安装完成高亮 + 失效图标兜底 ============ */
const cardError = ref<Record<string, string>>({});
const brokenIcons = ref<Record<string, true>>({});
const installedPulse = ref("");
let pulseTimer: number | undefined;
const builtinKey = (id: string) => "b-" + id;
const scriptKey = (entry: Pick<api.ScriptPluginEntry, "name" | "source">) => "s-" + entry.name + "|" + (entry.source || "");
function pulseInstalled(key: string) {
  installedPulse.value = key;
  if (pulseTimer) clearTimeout(pulseTimer);
  pulseTimer = window.setTimeout(() => { installedPulse.value = ""; pulseTimer = undefined; }, 1400);
}
function scriptIconKey(entry: Pick<api.ScriptPluginEntry, "name" | "source">) {
  return "s:" + entry.name + "|" + (entry.source || "");
}
function scriptIconUrl(entry: api.ScriptPluginEntry) {
  if (brokenIcons.value[scriptIconKey(entry)]) return "";
  return safeIconUrl(entry.icon);
}
function onScriptIconError(entry: api.ScriptPluginEntry) {
  brokenIcons.value = { ...brokenIcons.value, [scriptIconKey(entry)]: true };
}
function builtinIconUrl(entry: Pick<api.PluginCatalogEntry, "id" | "icon">) {
  if (brokenIcons.value["b:" + entry.id]) return "";
  return safeIconUrl(entry.icon);
}
function onBuiltinIconError(entry: Pick<api.PluginCatalogEntry, "id">) {
  brokenIcons.value = { ...brokenIcons.value, ["b:" + entry.id]: true };
}

/* ============ 分页与滚动加载 ============ */
const PAGE_SIZE = 24;
const visibleCount = ref(PAGE_SIZE);
const marketBodyRef = ref<HTMLElement | null>(null);
const historyBodyRef = ref<HTMLElement | null>(null);
let marketMoreLocked = false;
let fillingMarket = false;
let fillingHistory = false;
let resizeObserver: ResizeObserver | undefined;

/** 重新分页并回到顶部；只在市场 tab 可见时调用（隐藏态写 scrollTop 会被浏览器忽略）。 */
function resetPaging() {
  visibleCount.value = PAGE_SIZE;
  if (marketBodyRef.value) marketBodyRef.value.scrollTop = 0;
}
function loadMoreCards() {
  if (!hasMore.value) return;
  visibleCount.value += PAGE_SIZE;
}
function onMarketScroll() {
  const el = marketBodyRef.value;
  if (!el || marketMoreLocked || !hasMore.value) return;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 140) {
    marketMoreLocked = true;
    loadMoreCards();
    // 等这一页 DOM 落地后再解锁，避免一次快速滚动连续吞掉好几页
    void nextTick(() => { marketMoreLocked = false; });
  }
}
/**
 * 首屏卡片不足一屏时不会产生 scroll 事件，自动加载永远不会触发。
 * 只要当前内容高度还没填满可视区且还有下一页，就主动补页（带上限防异常数据死循环）。
 */
async function ensureMarketFilled() {
  if (fillingMarket || activeTab.value !== "market") return;
  fillingMarket = true;
  try {
    await nextTick();
    let guard = 0;
    while (guard < 20) {
      const el = marketBodyRef.value;
      if (!el || !hasMore.value || el.clientHeight <= 0) break;
      if (el.scrollHeight > el.clientHeight + 32) break;
      visibleCount.value += PAGE_SIZE;
      guard += 1;
      await nextTick();
    }
  } finally {
    fillingMarket = false;
  }
}
function onHistoryScroll() {
  const el = historyBodyRef.value;
  if (!el || historyLoading.value || historyError.value) return;
  if (historyCursor.value >= historyTotal.value) return;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 140) void historyMore();
}
/** 历史首屏同样可能填不满容器；不足一屏时自动续读下一页。 */
async function ensureHistoryFilled() {
  if (fillingHistory || activeTab.value !== "history") return;
  fillingHistory = true;
  try {
    let guard = 0;
    while (guard < 20) {
      if (historyLoading.value || historyError.value) break;
      if (historyCursor.value >= historyTotal.value) break;
      const el = historyBodyRef.value;
      if (!el || el.clientHeight <= 0 || el.scrollHeight > el.clientHeight + 32) break;
      await historyMore();
      await nextTick();
      guard += 1;
    }
  } finally {
    fillingHistory = false;
  }
}

/* ============ 进度与安装阶段 ============ */
const updateEvent = ref<api.PluginUpdateStatus | null>(null);
let offUpdate: (() => void) | undefined;

function formatProgressBytes(bytes: number) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`;
  if (value >= 1024) return `${Math.round(value / 1024)}KB`;
  return `${value}B`;
}

/** 脚本包安装由签名宿主在单次 RPC 内完成，没有逐字节事件：用阶段文案 + 不确定进度条如实提示。 */
const SCRIPT_INSTALL_STAGES = [
  "准备 OpenCode 脚本宿主（首次安装会自动下载并授权）…",
  "连接来源，下载脚本包与依赖…",
  "校验完整性并解包…",
  "重启脚本宿主并加载渠道…",
];
const scriptInstallStage = ref("");
let stageTimer: number | undefined;
function startScriptStage() {
  if (stageTimer) clearInterval(stageTimer);
  scriptInstallStage.value = SCRIPT_INSTALL_STAGES[0];
  stageTimer = window.setInterval(() => {
    const index = SCRIPT_INSTALL_STAGES.indexOf(scriptInstallStage.value);
    if (index >= 0 && index < SCRIPT_INSTALL_STAGES.length - 1) scriptInstallStage.value = SCRIPT_INSTALL_STAGES[index + 1];
  }, 6000);
}
/** 只前进不回退：真实阶段到达时若计时器已推进更远，保持更靠后的提示。 */
function advanceScriptStage(index: number) {
  const current = SCRIPT_INSTALL_STAGES.indexOf(scriptInstallStage.value);
  const next = Math.max(current, index);
  if (next >= 0 && next < SCRIPT_INSTALL_STAGES.length) scriptInstallStage.value = SCRIPT_INSTALL_STAGES[next];
}
function stopScriptStage() {
  if (stageTimer) { clearInterval(stageTimer); stageTimer = undefined; }
  scriptInstallStage.value = "";
}

type ProgressBanner = { title: string; detail: string; percent: number | null };
/** 全局进度横幅：官方插件下载有真实字节进度；脚本包安装显示阶段 + 不确定进度。 */
const progressBanner = computed<ProgressBanner | null>(() => {
  const status = updateEvent.value;
  const current = status?.current;
  if (status && current) {
    const expectedId = busy.value.startsWith("apply-")
      ? busy.value.slice("apply-".length)
      : (busy.value.startsWith("script-install-") || busy.value === "script-prepare-host") ? SCRIPT_HOST_ID : "";
    if (expectedId && current.id === expectedId) {
      if (status.state === "downloading") {
        const received = Number(current.receivedBytes) || 0;
        const total = Number(current.totalBytes) || 0;
        if (total > 0) {
          return {
            title: `正在下载 ${current.id}`,
            detail: `${formatProgressBytes(received)} / ${formatProgressBytes(total)}`,
            percent: Math.min(100, Math.round((received / total) * 100)),
          };
        }
        return {
          title: `正在下载 ${current.id}`,
          detail: received > 0 ? `已接收 ${formatProgressBytes(received)}` : "正在连接更新源…",
          percent: null,
        };
      }
      if (status.state === "installing") {
        return { title: `下载完成，正在校验并安装 ${current.id}`, detail: "安装完成后会自动启用", percent: 100 };
      }
    }
  }
  if (busy.value.startsWith("script-install-")) {
    const name = busy.value.slice("script-install-".length);
    return {
      title: `正在安装脚本插件 ${name}`,
      detail: scriptInstallStage.value || SCRIPT_INSTALL_STAGES[0],
      percent: null,
    };
  }
  return null;
});

/* ============ 展示辅助 ============ */
function safeIconUrl(value?: string) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" ? url.toString() : "";
  } catch { return ""; }
}
function scriptDescription(entry: api.ScriptPluginEntry) {
  const summary = entry.summary || {};
  return summary.description || summary.zh || summary.en || "";
}
function publisherLabel(publisher?: string) {
  if (publisher === "official") return "Magpie 官方";
  if (publisher === "recommended") return "推荐";
  return "第三方";
}
function publisherClass(publisher?: string) {
  if (publisher === "official") return "official";
  if (publisher === "recommended") return "recommended";
  return "third";
}
/** 来源显示成短标识（如 github 仓库名 / magpie / npm），完整 source 放 title。 */
function sourceHost(source?: string) {
  const text = String(source || "");
  if (text.startsWith("magpie:")) return "Magpie";
  if (text.startsWith("github:")) return text.slice(7).split("#")[0];
  if (text.startsWith("npm:")) return "npm";
  return text || "脚本包";
}
function providerPreview(entry: api.ScriptPluginEntry) {
  return (entry.providers || []).slice(0, 4);
}
function providerRest(entry: api.ScriptPluginEntry) {
  return Math.max(0, (entry.providers || []).length - 4);
}
/** 卡片上的星标 / 安装量缩写（1200 → 1.2k，12000 → 12k）。 */
function formatStat(value?: number) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(n);
}
function hasStat(value?: number) {
  return Number.isFinite(Number(value)) && Number(value) > 0;
}
function scriptRuntimeLabel(pkg: api.ScriptPluginEntry) {
  if (pkg.enabled === false || pkg.runtimeStatus === "disabled") return "已停用";
  if (pkg.runtimeStatus === "capacity") return "超过宿主并发包数上限";
  if (pkg.runtimeStatus === "failed") return "加载失败";
  return pkg.runtimeLoaded ? "运行中" : "等待宿主加载";
}
function scriptPackageWarn(pkg: api.ScriptPluginEntry) {
  if (pkg.runtimeStatus === "capacity") return "已超过宿主并发包数上限：停用不用的脚本包后，再点击「重试加载」。";
  if (pkg.runtimeStatus === "failed") return "脚本加载失败：可点击「重试加载」让宿主重新启动该包。";
  return "";
}
function isScriptInstalling(name: string) {
  return busy.value === "script-install-" + name;
}
function isBuiltinInstalling(id: string) {
  return busy.value === "apply-" + id;
}

/** 已安装普通插件（含损坏项，便于卸载恢复） */
const installedCards = computed(() => items.value.filter((p) => p.installed || p.invalid));
const installedTotal = computed(() => installedCards.value.length + scriptPackages.value.length);

/** AgentHub 内置插件目录：按关键字过滤，已安装项不再出现在市场（更新走已安装 tab） */
const catalogById = computed(() => new Map(catalog.value.map((c) => [c.id, c])));
const marketCards = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return catalog.value
    .filter((c) => !c.installed)
    .filter((c) => !kw || [c.name, c.id, c.description, c.author].some(value => String(value || "").toLowerCase().includes(kw)));
});

/** 脚本插件卡片：未安装或可更新的条目；关键字由宿主按 query 查询 + 前端兜底过滤 */
const scriptEligible = computed(() => {
  const query = keyword.value.trim().toLowerCase();
  // npm / GitHub / 全部脚本源由宿主按关键词搜索（描述字段不一定含中文关键词），不再前端二次过滤丢结果。
  const trustServerResult = activeSource.value === "npm" || activeSource.value === "github" || activeSource.value === "all";
  return scriptCatalog.value
    .filter(entry => !entry.installed || entry.updateAvailable)
    .filter(entry => trustServerResult || !query || [entry.name, entry.label, entry.source, entry.summary?.description, entry.summary?.zh, entry.summary?.en, ...(entry.providers || [])].some(value => String(value || "").toLowerCase().includes(query)));
});

/** 发布者计数（跟随当前来源与搜索词）；为 0 的筛选项不显示。 */
const publisherCounts = computed(() => {
  const counts: Record<PublisherFilter, number> = { all: scriptEligible.value.length, official: 0, recommended: 0, "third-party": 0 };
  for (const entry of scriptEligible.value) counts[normalizePublisher(entry.publisher)] += 1;
  return counts;
});
const publisherOptions = computed(() => ([
  { id: "all" as PublisherFilter, label: "全部", count: publisherCounts.value.all },
  { id: "official" as PublisherFilter, label: "官方", count: publisherCounts.value.official },
  { id: "recommended" as PublisherFilter, label: "推荐", count: publisherCounts.value.recommended },
  { id: "third-party" as PublisherFilter, label: "第三方", count: publisherCounts.value["third-party"] },
]).filter(option => option.id === "all" || option.count > 0 || option.id === publisherFilter.value));

/** 市场网格：先按发布者筛选，再按「官方 → 推荐 → 第三方」排序（默认第一页优先看到 Magpie 官方包）。 */
const scriptMarketCards = computed(() => {
  return scriptEligible.value
    .filter(entry => publisherFilter.value === "all" || normalizePublisher(entry.publisher) === publisherFilter.value)
    .slice()
    .sort((a, b) => {
      const rank = PUBLISHER_RANK[normalizePublisher(a.publisher)] - PUBLISHER_RANK[normalizePublisher(b.publisher)];
      return rank || String(a.label || a.name).localeCompare(String(b.label || b.name));
    });
});

const visibleBuiltinCards = computed(() => marketCards.value.slice(0, visibleCount.value));
const visibleScriptCards = computed(() => scriptMarketCards.value.slice(0, visibleCount.value));
const currentTotal = computed(() => isScriptSource.value ? scriptMarketCards.value.length : marketCards.value.length);
const hasMore = computed(() => visibleCount.value < currentTotal.value);
const isLoadingCurrent = computed(() => isScriptSource.value ? scriptLoading.value : catalogLoading.value);

/** 空态文案：区分「发布者筛选后为空」与「当前来源 / 搜索词本来就没有结果」。 */
const scriptEmptyTitle = computed(() => {
  if (publisherFilter.value !== "all" && scriptEligible.value.length) return "当前发布者筛选下没有匹配项";
  if (keyword.value.trim()) return "没有匹配的脚本插件";
  return "当前来源暂无可安装的脚本插件";
});
const scriptEmptyDesc = computed(() => {
  if (publisherFilter.value !== "all" && scriptEligible.value.length) return "切回「全部」发布者，或更换来源与关键词再试。";
  if (keyword.value.trim()) return "换个关键词，或切换来源（Magpie 插件 / 社区目录 / 全部脚本源）再试。";
  return "可以切换其他来源，或在搜索框输入关键词搜索 npm / GitHub。";
});

/* ============ 数据加载 ============ */
/** 拉 AgentHub 内置插件目录；force 绕缓存重拉。失败回退上次缓存（后端已处理），仅记错误文案。 */
async function loadCatalog(force = false) {
  catalogLoading.value = true;
  try {
    const r = await api.pluginCatalog(force);
    catalog.value = Array.isArray(r.entries) ? r.entries : catalog.value;
    catalogError.value = r.ok ? r.lastError || "" : r.message || r.lastError || "AgentHub 内置插件目录暂不可用";
    if (r.ok) catalogLoaded.value = true;
  } catch (error) {
    catalogError.value = String((error as Error).message || error);
  } finally {
    catalogLoading.value = false;
    if (isScriptSource.value === false) void ensureMarketFilled();
  }
}

/** 刷新已装普通插件列表；旧请求晚于新请求返回时丢弃，避免覆盖更新状态。 */
async function refreshInstalled() {
  const generation = ++installedGeneration;
  try {
    const list = await api.pluginList();
    if (generation !== installedGeneration) return;
    if (!Array.isArray(list)) throw new Error("插件状态响应格式无效");
    items.value = list;
    installedError.value = "";
  } catch (error) {
    if (generation !== installedGeneration) return;
    // 网络或宿主暂不可达时保留最近一次可信列表，避免把失败误显示成「未安装」。
    installedError.value = String((error as Error).message || error || "读取插件状态失败");
  } finally {
    if (generation === installedGeneration) installedLoaded.value = true;
  }
}

async function refreshScriptPackages() {
  const generation = ++scriptPackagesGeneration;
  try {
    const result = await api.scriptPluginList();
    if (generation !== scriptPackagesGeneration) return;
    if (!result.ok) {
      const message = String(result.message || "读取脚本包列表失败");
      if (SCRIPT_HOST_MISSING_RE.test(message)) {
        // 新装用户尚未准备脚本宿主：清空列表并转成「准备宿主」提示，不计为错误。
        scriptPackages.value = [];
        scriptHostUnavailable.value = true;
        scriptPackagesError.value = "";
        return;
      }
      throw new Error(message);
    }
    scriptPackages.value = Array.isArray(result.packages) ? result.packages : [];
    scriptHostUnavailable.value = false;
    scriptPackagesError.value = "";
  } catch (error) {
    if (generation !== scriptPackagesGeneration) return;
    // 保留上次成功数据供用户识别，但不可在宿主不可达时继续发送状态变更。
    scriptHostUnavailable.value = false;
    scriptPackagesError.value = String((error as Error).message || error || "脚本包列表暂不可用");
  } finally {
    if (generation === scriptPackagesGeneration) scriptPackagesLoaded.value = true;
  }
}

/** 拉脚本插件目录：source 直接对应签名宿主的 magpie / all / community / npm / github。 */
async function loadScriptCatalog(force = false) {
  const source = activeSource.value;
  if (source === "builtin" || needsKeyword.value) return;
  const generation = ++scriptRequestGeneration;
  scriptLoading.value = true;
  scriptError.value = "";
  try {
    const result = await api.scriptPluginCatalog({ source, query: keyword.value.trim(), force });
    if (generation !== scriptRequestGeneration) return;
    if (!result.ok) throw new Error(result.message || "脚本插件目录暂不可用");
    scriptCatalog.value = Array.isArray(result.entries) ? result.entries : [];
    scriptCatalogLoaded.value = true;
  } catch (error) {
    if (generation === scriptRequestGeneration) scriptError.value = String((error as Error).message || error);
  } finally {
    if (generation === scriptRequestGeneration) {
      scriptLoading.value = false;
      if (activeTab.value === "market") void ensureMarketFilled();
    }
  }
}

/** 搜索防抖；切到 npm / GitHub 且无关键词时清空旧结果并展示输入引导。 */
function scheduleScriptSearch(delay = 350) {
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = undefined; }
  if (!isScriptSource.value) return;
  if (needsKeyword.value) {
    scriptRequestGeneration += 1;
    scriptCatalog.value = [];
    scriptCatalogLoaded.value = false;
    scriptError.value = "";
    scriptLoading.value = false;
    return;
  }
  searchTimer = window.setTimeout(() => { searchTimer = undefined; void loadScriptCatalog(); }, delay);
}
function clearKeyword() {
  keyword.value = "";
  void nextTick(() => searchInputRef.value?.focus());
}
function onSearchEnter() {
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = undefined; }
  if (isScriptSource.value && !needsKeyword.value) void loadScriptCatalog();
}
function refreshCurrentSource() {
  if (isLoadingCurrent.value) return;
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = undefined; }
  resetPaging();
  if (isScriptSource.value) {
    if (needsKeyword.value) return;
    void loadScriptCatalog(true);
  } else {
    void loadCatalog(true);
  }
}

/** 首次安装 Magpie 包前，自动安装、授权并启用随官方 feed 发布的签名脚本宿主。 */
async function ensureScriptHost() {
  let installed = await api.pluginList();
  let host = Array.isArray(installed) ? installed.find(item => item.id === SCRIPT_HOST_ID) : undefined;
  if (host && (host.invalid || host.installed === false)) {
    // 目录里存在同 id 的损坏残留：不再当成「未安装」去下载，给出可操作的修复提示。
    throw new Error(String(host.reason || "OpenCode 脚本宿主的已安装文件已损坏，请先在插件设置中卸载后重试"));
  }
  if (!host) {
    // 先吃目录缓存；只有缓存里确实没有可装条目时才强制刷新网络，避免每次安装都多等一轮目录请求。
    let catalog = await api.pluginCatalog(false);
    let entry = catalog.entries?.find(item => item.id === SCRIPT_HOST_ID);
    if (!catalog.ok || !entry || !entry.installable) {
      catalog = await api.pluginCatalog(true);
      entry = catalog.entries?.find(item => item.id === SCRIPT_HOST_ID);
    }
    if (!catalog.ok || !entry || !entry.installable) {
      throw new Error("AgentHub 内置插件目录尚未提供此平台可安装的 OpenCode 脚本宿主；请先更新 AgentHub 插件目录");
    }
    const applied = await api.pluginUpdateApply([SCRIPT_HOST_ID]);
    const installedResult = applied.results?.find(item => item.id === SCRIPT_HOST_ID && item.ok);
    const failure = applied.results?.find(item => item.id === SCRIPT_HOST_ID && !item.ok);
    if (!applied.ok || !installedResult) {
      throw new Error(applied.message || failure?.message || "安装 OpenCode 脚本宿主失败");
    }
    installed = await api.pluginList();
    host = Array.isArray(installed) ? installed.find(item => item.id === SCRIPT_HOST_ID) : undefined;
  }
  if (!host) throw new Error("脚本宿主已下载安装，但暂时无法读取其状态");
  if (!host.capabilities?.includes("ai.opencode-host@1")) throw new Error("找到的插件不是受信任的 OpenCode 脚本宿主");
  if (host.schema === 2 && !host.authorized) {
    const authorized = await api.pluginAuthorize(host.id, host.requiredPermissions || [], host.channels || []);
    if (!authorized.ok || authorized.authorized === false) throw new Error(authorized.message || "脚本宿主权限授权未完成");
    // authorize() 会先停止插件并把 enabled 落为 false：必须重读状态，否则后面的
    // 「已启用且运行中」判断会拿到授权前的旧快照而跳过重启。
    const refreshed = await api.pluginList();
    host = Array.isArray(refreshed) ? refreshed.find(item => item.id === SCRIPT_HOST_ID) : undefined;
    if (!host) throw new Error("脚本宿主授权后暂时无法读取状态");
  }
  // 授权会先停止 schema=2 宿主；即使 enabled 仍为 true，授权后也必须重新启动。
  // 同样覆盖已启用但启动失败的宿主，避免把“已启用”误当成“可用”。
  if (!host.enabled || !host.running) {
    const enabled = await api.pluginToggle(host.id, true);
    if (!enabled.ok) throw new Error(enabled.message || "启用 OpenCode 脚本宿主失败");
  }
  await app.refreshPlugins();
  installed = await api.pluginList();
  host = Array.isArray(installed) ? installed.find(item => item.id === SCRIPT_HOST_ID) : undefined;
  if (!host?.enabled || !host.running) throw new Error("OpenCode 脚本宿主没有成功运行；请到插件设置检查状态");
}

async function prepareScriptHost() {
  if (scriptHostPreparing.value || busy.value) return;
  scriptHostPreparing.value = true;
  busy.value = "script-prepare-host";
  try {
    await ensureScriptHost();
    scriptError.value = "";
    await Promise.all([loadScriptCatalog(true), refreshScriptPackages()]);
  } catch (error) {
    const message = String((error as Error).message || error || "准备 OpenCode 脚本宿主失败");
    scriptError.value = message;
    ElMessage.error(message);
  } finally {
    updateEvent.value = null;
    busy.value = "";
    scriptHostPreparing.value = false;
  }
}

/** 首屏/刷新历史；失败保留已有列表，重试时重新读取首屏。 */
async function loadHistory() {
  if (historyLoading.value) return;
  historyRetryMode.value = "refresh";
  historyLoading.value = true;
  historyError.value = "";
  let loadedOk = false;
  try {
    const result = await api.pluginMarketHistory(historyLimit, 0);
    if (!result.ok) throw new Error(result.message || "读取插件操作历史失败");
    const rows = Array.isArray(result.entries) ? result.entries : [];
    history.value = rows;
    historyCursor.value = rows.length;
    historyTotal.value = Number(result.total) || rows.length;
    historyLoaded.value = true;
    loadedOk = true;
    // 刷新后从顶部开始读，避免旧滚动位置停在新首屏的中部
    await nextTick();
    if (historyBodyRef.value) historyBodyRef.value.scrollTop = 0;
  } catch (error) {
    historyError.value = String((error as Error).message || error || "读取插件操作历史失败");
  } finally {
    historyLoading.value = false;
  }
  // 必须等 historyLoading 释放后再检查是否缺页，否则 ensureHistoryFilled 会因 loading 守卫直接返回
  if (loadedOk && activeTab.value === "history") void ensureHistoryFilled();
}
function refreshHistory() {
  return loadHistory();
}

function historyAction(op: string) {
  const names: Record<string, string> = {
    "plugin-install": "安装", "plugin-uninstall": "卸载", "plugin-toggle": "启停",
    "plugin-authorize": "授权", "plugin-update-apply": "更新",
    "plugin-script-install": "脚本包安装", "plugin-script-uninstall": "脚本包卸载",
    "plugin-script-update": "脚本包更新",
    "plugin-script-enable": "脚本包启用", "plugin-script-disable": "脚本包停用",
    "plugin-script-auth-login": "脚本渠道登录", "plugin-script-auth-start": "脚本渠道发起登录", "plugin-script-auth-usage": "脚本渠道额度查询",
    "plugin-script-auth-checkin": "脚本渠道签到", "plugin-script-auth-claim": "脚本渠道领取",
    "plugin-script-auth-claimStatus": "脚本渠道领取状态", "plugin-script-auth-cancel": "脚本渠道取消登录",
  };
  return names[op] || op;
}

async function historyMore() {
  if (historyLoading.value) return;
  if (historyCursor.value >= historyTotal.value) return;
  historyRetryMode.value = "more";
  historyLoading.value = true;
  historyError.value = "";
  try {
    const result = await api.pluginMarketHistory(historyLimit, historyCursor.value);
    if (!result.ok) throw new Error(result.message || "读取更多历史失败");
    const rows = Array.isArray(result.entries) ? result.entries : [];
    history.value = [...history.value, ...rows];
    // 若期间有日志被清理，空页即视为到尾，避免「加载更多」陷入死循环。
    historyCursor.value += rows.length;
    historyTotal.value = rows.length ? Number(result.total) || historyCursor.value : historyCursor.value;
  } catch (error) {
    historyError.value = String((error as Error).message || error || "读取更多历史失败");
  } finally {
    historyLoading.value = false;
  }
}

/** 加载更多出错时重试同一页，并保留现有记录。 */
function retryHistory() {
  if (historyRetryMode.value === "more") return historyMore();
  return loadHistory();
}

/* ============ 一键授权安装（AgentHub 内置插件） ============ */
/**
 * 点击即装：安装 → 授权 → 启用，全程无需用户逐个勾渠道。
 * 流程：
 *   1. api.pluginUpdateApply([id])         —— 从线上拉对应插件包装上
 *   2. 取 pluginList 里的 PluginInfo 读 requiredPermissions / channels，api.pluginAuthorize(...)
 *   3. api.pluginToggle(id, true)          —— 自动启用
 *   4. 刷新列表与目录、提示、app.refreshPlugins()
 * 目录条目 PluginCatalogEntry 不含权限字段，故授权参数一律从「装好后的 PluginInfo」里读。
 */
async function onInstallOne(id: string) {
  if (busy.value) return;
  busy.value = "apply-" + id;
  delete cardError.value[builtinKey(id)];
  let wasInstalled = false;
  let wasEnabled = false;
  let priorStateKnown = false;
  try {
    // 更新/修复要保留用户原来的启停选择；只有首次安装才按市场流程自动启用。
    try {
      const before = await api.pluginList();
      priorStateKnown = Array.isArray(before);
      const current = Array.isArray(before) ? before.find((p) => p.id === id) : undefined;
      wasInstalled = !!current?.installed;
      wasEnabled = !!current?.enabled;
    } catch {
      // 读取失败时继续让后端完成安装；后端仍会保留已有插件的状态。
    }
    const r = await api.pluginUpdateApply([id]);
    const rows = Array.isArray(r.results) ? r.results : [];
    const failed = rows.filter((row) => !row.ok);
    if (!r.ok) {
      const message = r.message || failed.map((row) => row.message || "失败").join("；") || "安装失败";
      cardError.value[builtinKey(id)] = message;
      ElMessage.error(message);
      await Promise.all([refreshInstalled(), loadCatalog()]);
      return;
    }
    const applied = rows.find((row) => row.id === id && row.ok);
    if (!applied) {
      const message = failed.length
        ? failed.map((row) => `${row.id}: ${row.message || "失败"}`).join("；")
        : "安装服务未返回该插件的成功结果，请刷新列表确认状态";
      cardError.value[builtinKey(id)] = message;
      ElMessage.warning(message);
      // 安装本身失败则不再往下走授权 / 启用
      await Promise.all([refreshInstalled(), loadCatalog()]);
      return;
    }

    // 装好后取本机信息：schema=2 才需显式授权；授权参数读插件实际申报
    let info: api.PluginInfo | undefined;
    try {
      const list = await api.pluginList();
      info = (Array.isArray(list) ? list : []).find((p) => p.id === id);
      items.value = Array.isArray(list) ? list : items.value;
    } catch {
      /* 列表没读回来不影响提示，后面 refresh 再补 */
    }
    if (info && info.schema === 2 && !info.authorized) {
      const a = await api.pluginAuthorize(id, info.requiredPermissions || [], info.channels || []);
      if (!a.ok) {
        const message = `已安装，但授权失败：${a.message || "请到插件设置页处理"}`;
        cardError.value[builtinKey(id)] = message;
        ElMessage.warning(message);
        await Promise.all([refreshInstalled(), loadCatalog()]);
        return;
      }
      if (a.authorized === false) {
        const message = "已安装，但授权不完整；请到插件设置页核对权限和渠道";
        cardError.value[builtinKey(id)] = message;
        ElMessage.warning(message);
        await Promise.all([refreshInstalled(), loadCatalog()]);
        return;
      }
    }
    if (!info) {
      ElMessage.warning("安装请求已完成，但暂时无法读取插件状态；已保留安装结果，请刷新列表确认");
      await Promise.all([refreshInstalled(), loadCatalog()]);
      return;
    }
    // 首次安装按市场约定自动启用；更新/修复保持原状态，避免把用户停用的插件悄悄打开。
    if (!priorStateKnown) {
      // 后端安装事务已按“新装自动启用、更新保留状态”处理；状态读取失败时不再发一条可能改变旧状态的 toggle。
      ElMessage.success("插件已处理，当前启停状态由宿主保留");
    } else if (!wasInstalled || wasEnabled) {
      if (info.enabled && info.running) {
        // 后端安装完成后已经自动启用并启动，无需再走一次 toggle/握手。
        ElMessage.success(wasInstalled ? "插件已更新并保持启用" : "已安装并启用");
      } else {
        const t = await api.pluginToggle(id, true);
        if (!t.ok) ElMessage.warning(`已安装，但启用失败：${t.message || "请检查插件状态"}`);
        else ElMessage.success(wasInstalled ? "插件已更新并保持启用" : "已安装并启用");
      }
    } else {
      ElMessage.success("插件已更新并保持停用");
    }
    pulseInstalled(builtinKey(id));
    await Promise.all([refreshInstalled(), loadCatalog()]);
    await app.refreshPlugins();
  } catch (error) {
    const message = String((error as Error).message || error);
    cardError.value[builtinKey(id)] = message;
    ElMessage.error(message);
  } finally {
    updateEvent.value = null;
    busy.value = "";
  }
}

/** 已安装普通插件的启停；脚本插件由脚本宿主单独管理。 */
async function onTogglePlugin(p: api.PluginInfo) {
  if (busy.value || p.invalid) return;
  busy.value = "toggle-" + p.id;
  try {
    const result = await api.pluginToggle(p.id, !p.enabled);
    if (!result.ok) throw new Error(result.message || "插件启停失败");
    ElMessage.success(p.enabled ? "插件已停用" : "插件已启用");
    await Promise.all([refreshInstalled(), loadCatalog()]);
    await app.refreshPlugins();
  } catch (error) {
    ElMessage.error(String((error as Error).message || error));
  } finally {
    busy.value = "";
  }
}

/* ============ 一键卸载（普通插件） ============ */
/** 卸载：轻确认 → pluginUninstall → 刷新 + 同步侧栏入口 */
async function onUninstall(p: api.PluginInfo) {
  if (busy.value) return;
  try {
    await ElMessageBox.confirm(`卸载「${p.name}」会停止其后台进程，插件数据保留。确定卸载？`, "卸载插件", {
      type: "warning",
      confirmButtonText: "确定卸载",
      cancelButtonText: "取消",
    });
  } catch {
    return;
  }
  busy.value = "remove-" + p.id;
  try {
    const r = await api.pluginUninstall(p.id);
    if (!r.ok) {
      ElMessage.error(r.message || "卸载失败");
      return;
    }
    ElMessage.success("已卸载");
    await Promise.all([refreshInstalled(), loadCatalog()]);
    await app.refreshPlugins();
  } catch (error) {
    ElMessage.error(String((error as Error).message || error));
  } finally {
    busy.value = "";
  }
}

/* ============ 脚本插件安装 / 卸载 / 启停 ============ */
async function onInstallScript(entry: api.ScriptPluginEntry) {
  if (busy.value) return;
  const updating = entry.installed === true;
  try {
    await ElMessageBox.confirm(
      `目录将此包标注为「${publisherLabel(entry.publisher)}」。该标注不是代码签名验证。${updating ? `将 ${entry.name} 从 ${entry.installedVersion || "当前版本"} 更新到 ${entry.version || "最新版本"}` : `安装 ${entry.name}`} 后，脚本将在当前用户权限下运行并可访问网络。如首次使用，会先安装并启用 AgentHub 官方脚本宿主。下载与依赖解包可能需要 10–60 秒，请保持窗口打开。只安装你信任的来源。继续？`,
      updating ? "更新脚本插件" : "安装脚本插件", { type: "warning", confirmButtonText: updating ? "确认更新" : "信任并安装", cancelButtonText: "取消" },
    );
  } catch { return; }
  const key = scriptKey(entry);
  delete cardError.value[key];
  busy.value = "script-install-" + entry.name;
  startScriptStage();
  try {
    await ensureScriptHost();
    updateEvent.value = null;
    advanceScriptStage(1);
    const result = await api.scriptPluginInstall({ name: entry.name, source: entry.source || "magpie:" + entry.name, selector: entry.selector || entry.version, providers: entry.providers || [] });
    advanceScriptStage(3);
    if (!result.ok) throw new Error(result.message || "脚本插件安装失败");
    if (result.hostRestartFailed) ElMessage.warning(result.warning || "脚本插件已安装，但宿主未能重启");
    else ElMessage.success(result.warning || (updating ? "脚本插件已更新，宿主已重新加载" : "脚本插件已安装，宿主已重新加载"));
    pulseInstalled(key);
    await Promise.all([refreshScriptPackages(), app.refreshPlugins()]);
    // 宿主重启后目录缓存为空，目录刷新放到后台，不阻塞安装按钮收尾。
    void loadScriptCatalog(false);
  } catch (error) {
    const message = String((error as Error).message || error);
    cardError.value[key] = message;
    ElMessage.error(message);
  } finally {
    stopScriptStage();
    busy.value = "";
  }
}

async function onUninstallScript(pkg: api.ScriptPluginEntry) {
  if (busy.value) return;
  try {
    await ElMessageBox.confirm(`卸载 ${pkg.name} 会从渠道列表移除它；包文件暂时保留以便回滚。继续？`, "卸载脚本插件", {
      type: "warning", confirmButtonText: "卸载", cancelButtonText: "取消",
    });
  } catch { return; }
  busy.value = "script-remove-" + pkg.name;
  try {
    const result = await api.scriptPluginUninstall({ id: pkg.id, name: pkg.name });
    if (!result.ok) throw new Error(result.message || "脚本插件卸载失败");
    if (result.hostRestartFailed) ElMessage.warning(result.warning || "脚本插件已卸载，但宿主未能重启");
    else ElMessage.success(result.warning || "脚本插件已卸载");
    await Promise.all([refreshScriptPackages(), app.refreshPlugins()]);
    void loadScriptCatalog(false);
  } catch (error) { ElMessage.error(String((error as Error).message || error)); }
  finally { busy.value = ""; }
}

async function onToggleScript(pkg: api.ScriptPluginEntry) {
  if (busy.value) return;
  const retrying = pkg.enabled !== false && pkg.runtimeStatus === "failed";
  const enabled = pkg.enabled === false || retrying;
  try {
    await ElMessageBox.confirm(
      retrying ? `重新加载 ${pkg.name} 会重启脚本宿主并再次启动该包的 worker。继续？`
        : enabled ? `启用 ${pkg.name} 后，宿主会重新加载它的渠道并允许脚本以当前用户权限运行。继续？` : `停用 ${pkg.name} 会从渠道列表移除它并停止对应 worker；包文件和凭据保留。继续？`,
      retrying ? "重试脚本插件" : enabled ? "启用脚本插件" : "停用脚本插件", { type: "warning", confirmButtonText: retrying ? "重试加载" : enabled ? "启用" : "停用", cancelButtonText: "取消" },
    );
  } catch { return; }
  busy.value = "script-toggle-" + pkg.name;
  try {
    const result = await api.scriptPluginSetEnabled({ id: pkg.id, name: pkg.name, enabled, retry: retrying });
    if (!result.ok) throw new Error(result.message || "脚本插件状态更新失败");
    if (result.hostRestartFailed) ElMessage.warning(result.warning || "宿主未能加载目标脚本状态，已尝试回滚");
    else ElMessage.success(retrying ? "脚本插件已重新加载" : enabled ? "脚本插件已启用" : "脚本插件已停用");
    await Promise.all([refreshScriptPackages(), app.refreshPlugins()]);
    void loadScriptCatalog(false);
  } catch (error) { ElMessage.error(String((error as Error).message || error)); }
  finally { busy.value = ""; }
}

/* ============ 脚本渠道登录与账户操作 ============ */
async function onScriptLogin(channel: string, packageName = "") {
  if (busy.value) return;
  const busyKey = "login-" + channel + (packageName ? "@" + packageName : "");
  busy.value = busyKey;
  let loginId = "";
  const target = packageName ? { name: packageName } : {};
  try {
    const methodsResponse = await api.scriptPluginAuth({ channel, action: "start", request: { start: false }, ...target });
    const methods = Array.isArray(methodsResponse.result?.methods) ? methodsResponse.result.methods as Array<{ id: string; type: string; label: string; prompt?: string; placeholder?: string; hasPrompts?: boolean }> : [];
    if (!methodsResponse.ok || !methods.length) throw new Error(String(methodsResponse.result?.message || methodsResponse.message || "该脚本渠道没有可用登录方式"));
    let method = methods[0];
    if (methods.length > 1) {
      const answer = await ElMessageBox.prompt(methods.map((item, index) => `${index + 1}. ${item.label || item.type}`).join("\n"), "选择登录方式", {
        confirmButtonText: "继续", cancelButtonText: "取消", inputPlaceholder: "输入方式序号", inputPattern: /^[1-9]\d*$/,
      });
      method = methods[Number(answer.value) - 1];
      if (!method) throw new Error("登录方式选择无效");
    }
    let inputs: Record<string, unknown> = {};
    if ((method.type === "api" || method.type === "api-key") && !method.hasPrompts) {
      const answer = await ElMessageBox.prompt(method.prompt || method.label || "请输入 API Key", "脚本渠道登录", {
        confirmButtonText: "保存凭据", cancelButtonText: "取消", inputType: "password", inputPlaceholder: method.placeholder || "API Key",
      });
      inputs = { key: answer.value };
    }
    // Magpie / OpenCode auth methods may declare conditional prompts (for
    // example Kiro's enterprise Start URL only appears for that login mode).
    // Ask one field at a time and refresh the worker's field list after each
    // answer so plugin-owned conditions control the form.
    for (let step = 0; step <= 32; step += 1) {
      const fieldsResponse = await api.scriptPluginAuth({ channel, action: "start", request: { start: false, describeFields: true, methodId: method.id, inputs }, ...target });
      if (!fieldsResponse.ok) throw new Error(String(fieldsResponse.message || "读取脚本登录表单失败"));
      const fields = Array.isArray(fieldsResponse.result?.fields) ? fieldsResponse.result.fields as Array<{ key: string; type: string; message: string; placeholder?: string; required?: boolean; options?: Array<{ value: string; label: string; hint?: string }> }> : [];
      const field = fields.find(item => item && typeof item.key === "string" && !Object.prototype.hasOwnProperty.call(inputs, item.key));
      if (!field) break;
      if (step === 32) throw new Error("脚本登录表单字段超过限制");
      if (field.type === "select" && Array.isArray(field.options) && field.options.length) {
        const choices = field.options.map((item, index) => `${index + 1}. ${item.label}${item.hint ? ` — ${item.hint}` : ""}`).join("\n");
        const answer = await ElMessageBox.prompt(`${field.message}\n\n${choices}`, "脚本渠道登录", {
          confirmButtonText: "继续", cancelButtonText: "取消", inputPlaceholder: "输入选项序号", inputPattern: /^[1-9]\d*$/,
        });
        const option = field.options[Number(answer.value) - 1];
        if (!option) throw new Error("登录选项无效");
        inputs[field.key] = option.value;
      } else {
        const answer = await ElMessageBox.prompt(field.message, "脚本渠道登录", {
          confirmButtonText: "继续", cancelButtonText: "取消", inputPlaceholder: field.placeholder || "请输入",
          inputPattern: field.required === false ? undefined : /\S/,
          inputErrorMessage: "此项不能为空",
          inputType: field.key === "key" || /key|token|secret/i.test(field.key) ? "password" : "text",
        });
        inputs[field.key] = answer.value;
      }
    }
    const started = await api.scriptPluginAuth({ channel, action: "start", request: { start: true, methodId: method.id, inputs }, ...target });
    const result = started.result || {};
    loginId = String(result.loginId || "");
    if (!started.ok) throw new Error(started.message || "启动登录失败");
    if (result.done !== true && loginId) {
      if (result.url) {
        const opened = await api.openPluginAuthUrl(String(result.url)).catch(() => null);
        if (!opened?.ok) ElMessage.warning(String(opened?.message || "无法自动打开授权页；可复制下方授权地址到浏览器"));
      }
      const info = [result.instructions, result.url].filter(Boolean).join("\n\n");
      if (info) await ElMessageBox.alert(info, "完成网页授权", { confirmButtonText: "我已完成授权", dangerouslyUseHTMLString: false });
      if (result.method === "auto") {
        // Kiro's OAuth listener may wait for ten minutes before returning a
        // credential. Keep a small transport/UI margin beyond that limit.
        const deadline = Date.now() + 11 * 60 * 1000;
        let complete = false;
        while (Date.now() < deadline) {
          const polled = await api.scriptPluginAuth({ channel, action: "poll", request: { loginId }, ...target });
          if (!polled.ok) throw new Error(polled.message || "授权状态读取失败");
          if (polled.result?.done === true) { complete = true; break; }
          if (polled.result?.expired) break;
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
        if (!complete) throw new Error("等待授权超时，请重新开始登录");
      } else {
        const answer = await ElMessageBox.prompt("请输入授权码（若插件未要求授权码可留空）", "完成网页授权", {
          confirmButtonText: "验证", cancelButtonText: "取消", inputPlaceholder: "授权码（可选）",
        });
        const polled = await api.scriptPluginAuth({ channel, action: "poll", request: { loginId, input: answer.value ? { code: answer.value } : {} }, ...target });
        if (!polled.ok || polled.result?.done !== true) throw new Error(String(polled.result?.message || polled.message || "授权尚未完成"));
      }
    } else if (result.done !== true && !loginId) throw new Error(String(result.message || "插件未完成登录，也没有可轮询的授权会话"));
    ElMessage.success("脚本渠道凭据已安全保存");
    // 授权后插件才能列出该渠道模型：后台刷新渠道目录，不阻塞登录成功提示与插件列表刷新。
    void api.localgwModelsRefreshChannels([channel]).catch(() => { /* 模型目录刷新失败由模型页下次进入时重试 */ });
    await app.refreshPlugins();
  } catch (error) {
    const message = String((error as Error).message || error);
    if (loginId) {
      const cancelled = await api.scriptPluginAuth({ channel, action: "cancel", request: { loginId }, ...target }).catch(() => null);
      if (cancelled?.ok && cancelled.result?.cancelled === false && /取消|cancel|close|超时|timeout/i.test(message)) {
        ElMessage.warning(String(cancelled.result.message || "插件没有提供取消授权接口，授权监听会按插件自身超时结束"));
      }
    }
    if (!/取消|cancel|close/i.test(message)) ElMessage.error(message);
  } finally { busy.value = ""; }
}

async function onScriptAccountAction(channel: string, action: "usage" | "checkin", packageName = "") {
  if (busy.value) return;
  busy.value = action + "-" + channel + (packageName ? "@" + packageName : "");
  try {
    const response = await api.scriptPluginAuth({ channel, action, ...(packageName ? { name: packageName } : {}) });
    if (!response.ok) throw new Error(response.message || "脚本渠道操作失败");
    const result = response.result || {};
    if (result.supported === false) {
      ElMessage.warning(String(result.message || "该脚本插件没有实现此功能"));
      return;
    }
    const content = JSON.stringify(result, null, 2);
    await ElMessageBox.alert(content, action === "usage" ? `渠道额度 · ${channel}` : `签到结果 · ${channel}`, {
      confirmButtonText: "关闭", customClass: "pm-script-result", dangerouslyUseHTMLString: false,
    });
  } catch (error) {
    const message = String((error as Error).message || error);
    if (!/取消|cancel/i.test(message)) ElMessage.error(message);
  } finally { busy.value = ""; }
}

async function onScriptClaimAction(channel: string, action: "claim" | "claimStatus", packageName = "") {
  if (busy.value) return;
  let payload: Record<string, unknown> = {};
  try {
    const answer = await ElMessageBox.prompt("输入插件要求的 JSON 参数；无需参数时保留 {}。", action === "claim" ? `确认领取 · ${channel}` : `查询领取状态 · ${channel}`, {
      confirmButtonText: action === "claim" ? "继续" : "查询", cancelButtonText: "取消", inputValue: "{}", inputType: "textarea",
    });
    const parsed = JSON.parse(answer.value || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("参数必须是 JSON 对象");
    payload = parsed as Record<string, unknown>;
    if (action === "claim") await ElMessageBox.confirm(`将向「${channel}」插件提交领取请求。仅在你确认账号及参数正确时继续。`, "确认执行领取", {
      type: "warning", confirmButtonText: "执行领取", cancelButtonText: "返回修改",
    });
  } catch (error) {
    const message = String((error as Error).message || error);
    if (message !== "cancel" && message !== "close" && !/取消|cancel/i.test(message)) ElMessage.error(message);
    return;
  }
  busy.value = action + "-" + channel + (packageName ? "@" + packageName : "");
  try {
    const response = await api.scriptPluginAuth({ channel, action, request: payload, ...(packageName ? { name: packageName } : {}) });
    if (!response.ok) throw new Error(response.message || "脚本渠道操作失败");
    const result = response.result || {};
    if (result.supported === false) {
      ElMessage.warning(String(result.message || "该脚本插件没有实现此功能"));
      return;
    }
    await ElMessageBox.alert(JSON.stringify(result, null, 2), action === "claim" ? `领取结果 · ${channel}` : `领取状态 · ${channel}`, {
      confirmButtonText: "关闭", customClass: "pm-script-result", dangerouslyUseHTMLString: false,
    });
  } catch (error) {
    const message = String((error as Error).message || error);
    if (!/取消|cancel/i.test(message)) ElMessage.error(message);
  } finally { busy.value = ""; }
}

/* ============ 打开插件视图（已装卡片，有 UI 才显示） ============ */
async function onOpen(p: api.PluginInfo) {
  if (busy.value) return;
  busy.value = "open-" + p.id;
  try {
    const e = await app.openPluginView(p.id);
    if (e && e.ok) {
      app.settingsOpen = false;
      return;
    }
    const w = await api.pluginOpen(p.id);
    if (!w || !w.ok) ElMessage.error((w && w.message) || (e && e.message) || "启动失败");
    else app.settingsOpen = false;
    await refreshInstalled();
    await app.refreshPlugins();
  } finally {
    busy.value = "";
  }
}

onMounted(() => {
  void refreshInstalled();
  void refreshScriptPackages();
  void loadCatalog();
  // 默认就是 Magpie 插件源：直接拉脚本目录，不再先等空的 AgentHub 内置插件目录。
  void loadScriptCatalog();
  document.addEventListener("pointerdown", onDocPointerDown, true);
  offUpdate = api.onUpdateEvent((payload: unknown) => {
    const ev = payload as { event?: string; status?: api.PluginUpdateStatus };
    if (ev?.event === "plugin-update" && ev.status) updateEvent.value = ev.status;
  });
  // 窗口 / 弹窗尺寸变化后可视高度变大：若当前页仍未填满一屏，自动续页
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      if (activeTab.value === "market") void ensureMarketFilled();
      else if (activeTab.value === "history") void ensureHistoryFilled();
    });
    if (marketBodyRef.value) resizeObserver.observe(marketBodyRef.value);
    if (historyBodyRef.value) resizeObserver.observe(historyBodyRef.value);
  }
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocPointerDown, true);
  offUpdate?.();
  resizeObserver?.disconnect();
  resizeObserver = undefined;
  if (stageTimer) clearInterval(stageTimer);
  if (pulseTimer) clearTimeout(pulseTimer);
  if (searchTimer) clearTimeout(searchTimer);
});

watch(activeSource, async () => {
  closeSourceMenu();
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = undefined; }
  scriptRequestGeneration += 1;
  scriptCatalogLoaded.value = false;
  resetPaging();
  publisherFilter.value = "all";
  if (isScriptSource.value) {
    if (needsKeyword.value) {
      scriptCatalog.value = [];
      scriptError.value = "";
      scriptLoading.value = false;
      await nextTick();
      searchInputRef.value?.focus();
      return;
    }
    scriptCatalog.value = [];
    scriptError.value = "";
    await loadScriptCatalog();
  } else if (!catalogLoaded.value && !catalogLoading.value) {
    await loadCatalog();
  }
  if (activeTab.value === "market") void ensureMarketFilled();
});

watch(keyword, () => {
  resetPaging();
  if (!isScriptSource.value) {
    void nextTick(ensureMarketFilled);
    return;
  }
  scheduleScriptSearch();
  // magpie / community 会走前端兜底过滤，列表高度立即变化，需要马上检查是否缺页；
  // npm / github / all 以服务端结果为准，等 loadScriptCatalog 收尾后再检查。
  if (activeSource.value !== "npm" && activeSource.value !== "github" && activeSource.value !== "all") {
    void nextTick(ensureMarketFilled);
  }
});

watch(publisherFilter, () => {
  resetPaging();
  void nextTick(ensureMarketFilled);
});
</script>

<template>
  <div class="plugin-market">
    <!-- 顶栏：左 tabs 切换，右搜索 + 来源选择 + 刷新（仅市场 tab 显示操作区） -->
    <div class="pm-header">
      <div class="pm-tabs" role="tablist" aria-label="插件市场导航">
        <button type="button" class="pm-tab" :class="{ active: activeTab === 'market' }" role="tab" aria-controls="pm-panel-market" :aria-selected="activeTab === 'market'" @click="switchTab('market')">市场</button>
        <button type="button" class="pm-tab" :class="{ active: activeTab === 'installed' }" role="tab" aria-controls="pm-panel-installed" :aria-selected="activeTab === 'installed'" @click="switchTab('installed')">
          已安装<span v-if="installedTotal" class="pm-tab-badge">{{ installedTotal }}</span>
        </button>
        <button type="button" class="pm-tab" :class="{ active: activeTab === 'history' }" role="tab" aria-controls="pm-panel-history" :aria-selected="activeTab === 'history'" @click="switchTab('history')">历史</button>
      </div>

      <div v-show="activeTab === 'market'" class="pm-toolbar">
        <div class="pm-search">
          <i class="ph ph-magnifying-glass" aria-hidden="true"></i>
          <input
            ref="searchInputRef"
            v-model="keyword"
            type="text"
            :placeholder="searchPlaceholder"
            aria-label="搜索插件"
            spellcheck="false"
            autocomplete="off"
            @keyup.enter="onSearchEnter"
          />
          <button v-if="keyword" type="button" class="pm-search-clear" aria-label="清空搜索" @click="clearKeyword">
            <i class="ph ph-x"></i>
          </button>
        </div>

        <div ref="sourcePickerRef" class="pm-picker" :class="{ open: sourceMenuOpen }">
          <button
            ref="sourceTriggerRef"
            type="button"
            class="pm-picker-trigger"
            aria-haspopup="listbox"
            :aria-expanded="sourceMenuOpen"
            aria-label="选择插件来源"
            @click="toggleSourceMenu"
            @keydown="onPickerKeydown"
            @keydown.down.prevent="openSourceMenu(true)"
            @keydown.esc="closeSourceMenu"
          >
            <i class="ph" :class="activeSourceMeta.icon" aria-hidden="true"></i>
            <span class="pm-picker-label">{{ activeSourceMeta.label }}</span>
            <span v-if="!needsKeyword && !isLoadingCurrent" class="pm-picker-count">{{ currentTotal }}</span>
            <i class="ph ph-caret-down pm-picker-caret" aria-hidden="true"></i>
          </button>

          <transition name="pm-pop">
            <div v-if="sourceMenuOpen" ref="sourceMenuRef" class="pm-picker-menu" role="listbox" aria-label="插件来源" @keydown="onPickerKeydown">
              <div class="pm-picker-group-title">脚本插件渠道</div>
              <button
                v-for="s in SCRIPT_SOURCES"
                :key="s.id"
                type="button"
                class="pm-picker-option"
                :class="{ active: activeSource === s.id }"
                role="option"
                :aria-selected="activeSource === s.id"
                @click="selectSource(s.id)"
              >
                <span class="pm-picker-opt-icon"><i class="ph" :class="s.icon"></i></span>
                <span class="pm-picker-opt-text">
                  <span class="pm-picker-opt-title">
                    {{ s.label }}
                    <span v-if="s.id === 'magpie'" class="pm-picker-tag">默认</span>
                  </span>
                  <span class="pm-picker-opt-desc">{{ s.desc }}</span>
                </span>
                <i v-if="activeSource === s.id" class="ph ph-check pm-picker-check"></i>
              </button>
              <div class="pm-picker-sep"></div>
              <div class="pm-picker-group-title">主程序插件</div>
              <button
                v-for="s in BUILTIN_SOURCES"
                :key="s.id"
                type="button"
                class="pm-picker-option"
                :class="{ active: activeSource === s.id }"
                role="option"
                :aria-selected="activeSource === s.id"
                @click="selectSource(s.id)"
              >
                <span class="pm-picker-opt-icon"><i class="ph" :class="s.icon"></i></span>
                <span class="pm-picker-opt-text">
                  <span class="pm-picker-opt-title">{{ s.label }}</span>
                  <span class="pm-picker-opt-desc">{{ s.desc }}</span>
                </span>
                <i v-if="activeSource === s.id" class="ph ph-check pm-picker-check"></i>
              </button>
            </div>
          </transition>
        </div>

        <button
          type="button"
          class="pm-icon-btn"
          :disabled="isLoadingCurrent || needsKeyword"
          :title="isScriptSource ? '刷新当前脚本来源' : '刷新 AgentHub 内置插件目录'"
          aria-label="刷新当前来源"
          @click="refreshCurrentSource"
        >
          <i class="ph ph-arrow-clockwise" :class="{ 'pm-spin': isLoadingCurrent }"></i>
        </button>
      </div>
    </div>

    <!-- 全局安装 / 下载进度横幅 -->
    <transition name="pm-fade">
      <div v-if="progressBanner" class="pm-progress" role="status" aria-live="polite">
        <div class="pm-progress-head">
          <i class="ph ph-cloud-arrow-down pm-spin"></i>
          <span class="pm-progress-title">{{ progressBanner.title }}</span>
          <span v-if="progressBanner.percent !== null" class="pm-progress-pct">{{ progressBanner.percent }}%</span>
        </div>
        <div class="pm-progress-track" :class="{ indet: progressBanner.percent === null }">
          <span class="pm-progress-fill" :style="progressBanner.percent !== null ? { width: progressBanner.percent + '%' } : undefined"></span>
        </div>
        <div class="pm-progress-detail">{{ progressBanner.detail }}</div>
      </div>
    </transition>

    <!-- ============ 市场 tab ============ -->
    <div v-show="activeTab === 'market'" id="pm-panel-market" class="pm-market-wrap" role="tabpanel" aria-label="插件市场">
      <div ref="marketBodyRef" class="pm-body pm-market-body" @scroll.passive="onMarketScroll">
        <!-- 使用指引：放进滚动区，滚轮落在指引上也能整页滚动；默认只占一行，可展开四步说明 -->
        <div class="pm-guide" :class="{ open: guideOpen }">
          <div class="pm-guide-head">
            <div class="pm-guide-title">
              <i class="ph ph-lightbulb" aria-hidden="true"></i>
              <span>使用指引</span>
              <span class="pm-guide-flow">选择来源 → 安装插件 → 登录渠道 → 拉取模型</span>
            </div>
            <button type="button" class="pm-guide-toggle" :aria-expanded="guideOpen" @click="toggleGuide">
              {{ guideOpen ? "收起" : "展开" }}
              <i class="ph ph-caret-down" :style="{ transform: guideOpen ? 'rotate(180deg)' : 'none' }"></i>
            </button>
          </div>
          <div v-show="guideOpen" class="pm-guide-steps">
            <div class="pm-guide-step">
              <span class="pm-guide-num">1</span>
              <div class="pm-guide-text">
                <b>选择来源</b>
                <p>默认展示 <strong>Magpie 插件</strong>，可按发布者筛选「官方 / 推荐 / 第三方」；也可切换社区目录、全部脚本源，或输入关键词搜索 npm / GitHub。</p>
              </div>
            </div>
            <div class="pm-guide-step">
              <span class="pm-guide-num">2</span>
              <div class="pm-guide-text">
                <b>信任并安装</b>
                <p>点击卡片上的「信任并安装」自动完成下载、校验、授权与启用；首次安装脚本插件会先准备 OpenCode 脚本宿主，进度显示在顶部横幅。</p>
              </div>
            </div>
            <div class="pm-guide-step">
              <span class="pm-guide-num">3</span>
              <div class="pm-guide-text">
                <b>登录渠道</b>
                <p>安装后切到「已安装」，在脚本插件卡片上点击「登录」保存凭据；部分包还支持查额度、签到、领取与重试加载。</p>
              </div>
            </div>
            <div class="pm-guide-step">
              <span class="pm-guide-num">4</span>
              <div class="pm-guide-text">
                <b>开始使用</b>
                <p>到本地网关「模型」页点击「拉取最新模型」，新登录渠道的模型即可用于路由与调用；操作记录可在「历史」中查看。</p>
              </div>
            </div>
          </div>
        </div>

        <!-- 脚本插件来源 -->
        <template v-if="isScriptSource">
          <!-- npm / GitHub 未输入关键词 -->
          <div v-if="needsKeyword" class="pm-empty pm-empty-rich">
            <i class="ph" :class="activeSourceMeta.icon" aria-hidden="true"></i>
            <div class="pm-empty-title">在搜索框输入关键词开始搜索 {{ activeSourceMeta.label }}</div>
            <div class="pm-empty-desc">{{ activeSourceMeta.desc }}。输入后自动搜索，按 Enter 可立即查询。</div>
          </div>

          <template v-else>
            <div v-if="scriptLoading && !scriptCatalog.length" class="pm-grid" aria-label="正在加载脚本插件目录">
              <div v-for="n in 8" :key="'pm-sk-' + n" class="pm-card pm-skeleton" aria-hidden="true">
                <div class="pm-sk-row">
                  <span class="pm-sk-block"></span>
                  <div class="pm-sk-lines">
                    <span class="pm-sk-line w60"></span>
                    <span class="pm-sk-line w40"></span>
                  </div>
                </div>
                <span class="pm-sk-line w90"></span>
                <span class="pm-sk-line w70"></span>
              </div>
            </div>

            <div v-if="scriptError" class="pm-alert warn" role="alert">
              <span class="pm-alert-main">
                <i class="ph ph-warning-circle" aria-hidden="true"></i>
                {{ scriptCatalog.length ? `刷新失败，仍显示上次结果：${scriptError}` : scriptError }}
              </span>
              <span class="pm-alert-actions">
                <button v-if="scriptHostMissing" type="button" class="btn btn-ghost pm-btn" :disabled="scriptHostPreparing || !!busy" @click="prepareScriptHost">
                  <i v-if="scriptHostPreparing" class="ph ph-spinner-gap pm-spin"></i>
                  {{ scriptHostPreparing ? "准备中…" : "安装并启用 OpenCode 脚本宿主" }}
                </button>
                <button type="button" class="btn btn-ghost pm-btn" :disabled="scriptLoading" @click="loadScriptCatalog(true)">重试</button>
              </span>
            </div>

            <div v-if="scriptLoading && scriptCatalog.length" class="pm-loading-line" role="status">
              <i class="ph ph-spinner-gap pm-spin" aria-hidden="true"></i>正在刷新 {{ activeSourceMeta.label }} 目录…
            </div>

            <!-- 发布者筛选：吸顶在滚动区顶部，长列表滚到下方仍可直接切换 -->
            <div v-if="scriptEligible.length" class="pm-filters" role="group" aria-label="按发布者筛选">
              <span class="pm-filters-label">发布者</span>
              <button
                v-for="option in publisherOptions"
                :key="'pf-' + option.id"
                type="button"
                class="pm-filter-chip"
                :class="{ active: publisherFilter === option.id }"
                :aria-pressed="publisherFilter === option.id"
                @click="publisherFilter = option.id"
              >
                {{ option.label }}<span class="pm-filter-count">{{ option.count }}</span>
              </button>
            </div>

            <div v-if="visibleScriptCards.length" class="pm-grid">
              <article
                v-for="entry in visibleScriptCards"
                :key="'s-' + entry.name + '|' + (entry.source || '')"
                class="pm-card"
                :class="{
                  'is-busy': isScriptInstalling(entry.name),
                  'is-pulse': installedPulse === scriptKey(entry),
                  'is-broken': entry.installable === false,
                }"
              >
                <div class="pm-card-head">
                  <div class="pm-icon">
                    <img v-if="scriptIconUrl(entry)" :src="scriptIconUrl(entry)" alt="" loading="lazy" @error="onScriptIconError(entry)" />
                    <i v-else class="ph ph-code-block" aria-hidden="true"></i>
                  </div>
                  <div class="pm-card-text">
                    <div class="pm-name-row">
                      <span class="pm-name" :title="entry.label || entry.name">{{ entry.label || entry.name }}</span>
                      <span class="pm-ver">v{{ entry.version || "latest" }}</span>
                    </div>
                    <div class="pm-sub">
                      <span class="pm-badge" :class="publisherClass(entry.publisher)">{{ publisherLabel(entry.publisher) }}</span>
                      <span class="pm-sub-src" :title="entry.source || ''">{{ sourceHost(entry.source) }}</span>
                      <span v-if="hasStat(entry.stars)" class="pm-stat" :title="`GitHub 星标 ${entry.stars}`">
                        <i class="ph ph-star" aria-hidden="true"></i>{{ formatStat(entry.stars) }}
                      </span>
                      <span v-if="hasStat(entry.installs)" class="pm-stat" :title="`安装量 ${entry.installs}`">
                        <i class="ph ph-download-simple" aria-hidden="true"></i>{{ formatStat(entry.installs) }}
                      </span>
                    </div>
                  </div>
                </div>

                <div v-if="scriptDescription(entry)" class="pm-description">{{ scriptDescription(entry) }}</div>

                <div v-if="providerPreview(entry).length" class="pm-chips" :title="(entry.providers || []).join('、')">
                  <span v-for="p in providerPreview(entry)" :key="'prov-' + p" class="pm-chip">{{ p }}</span>
                  <span v-if="providerRest(entry)" class="pm-chip more">+{{ providerRest(entry) }}</span>
                </div>

                <div v-if="entry.installable === false" class="pm-note warn">
                  <i class="ph ph-warning-circle" aria-hidden="true"></i>{{ entry.unavailableReason || "此条目暂不可安装" }}
                </div>
                <div v-if="entry.updateAvailable" class="pm-note ok">
                  <i class="ph ph-arrow-clockwise" aria-hidden="true"></i>已安装 v{{ entry.installedVersion }}，可更新到 v{{ entry.version }}
                </div>
                <div v-if="cardError[scriptKey(entry)]" class="pm-note danger" role="alert">
                  <i class="ph ph-warning-circle" aria-hidden="true"></i>{{ cardError[scriptKey(entry)] }}
                </div>

                <div v-if="isScriptInstalling(entry.name)" class="pm-inline-progress" role="progressbar" aria-label="正在安装">
                  <span class="pm-inline-fill"></span>
                </div>

                <div class="pm-card-foot">
                  <button
                    type="button"
                    class="btn btn-cta pm-btn"
                    :class="{ 'is-loading': isScriptInstalling(entry.name) }"
                    :disabled="!!busy || entry.installable === false"
                    @click="onInstallScript(entry)"
                  >
                    <i v-if="isScriptInstalling(entry.name)" class="ph ph-spinner-gap pm-spin"></i>
                    {{
                      entry.installable === false ? "暂不可安装"
                        : isScriptInstalling(entry.name) ? (entry.updateAvailable ? "更新中…" : "安装中…")
                        : (entry.updateAvailable ? "更新" : "信任并安装")
                    }}
                  </button>
                </div>
              </article>
            </div>

            <div v-if="!scriptLoading && !scriptError && !scriptMarketCards.length" class="pm-empty pm-empty-rich">
              <i class="ph ph-magnifying-glass" aria-hidden="true"></i>
              <div class="pm-empty-title">{{ scriptEmptyTitle }}</div>
              <div class="pm-empty-desc">{{ scriptEmptyDesc }}</div>
              <div v-if="publisherFilter !== 'all' || keyword.trim() || activeSource !== 'magpie'" class="pm-empty-actions">
                <button v-if="publisherFilter !== 'all'" type="button" class="btn btn-ghost pm-btn" @click="publisherFilter = 'all'">重置发布者筛选</button>
                <button v-if="keyword.trim()" type="button" class="btn btn-ghost pm-btn" @click="clearKeyword">清空搜索</button>
                <button v-if="activeSource !== 'magpie'" type="button" class="btn btn-ghost pm-btn" @click="selectSource('magpie')">切换到 Magpie 插件</button>
                <button v-else-if="!keyword.trim()" type="button" class="btn btn-ghost pm-btn" @click="refreshCurrentSource">重新刷新目录</button>
              </div>
            </div>

            <button v-if="hasMore" type="button" class="pm-more" :disabled="isLoadingCurrent" @click="loadMoreCards">
              加载更多 <span>已显示 {{ visibleScriptCards.length }} / {{ scriptMarketCards.length }}</span>
            </button>
            <div v-else-if="scriptMarketCards.length" class="pm-all-loaded">已显示全部 {{ scriptMarketCards.length }} 个脚本插件</div>
          </template>
        </template>

        <!-- AgentHub 内置插件来源 -->
        <template v-else>
          <div v-if="catalogLoading && !catalog.length" class="pm-grid" aria-label="正在加载内置插件目录">
            <div v-for="n in 2" :key="'pm-bsk-' + n" class="pm-card pm-skeleton" aria-hidden="true">
              <div class="pm-sk-row">
                <span class="pm-sk-block"></span>
                <div class="pm-sk-lines">
                  <span class="pm-sk-line w60"></span>
                  <span class="pm-sk-line w40"></span>
                </div>
              </div>
              <span class="pm-sk-line w90"></span>
            </div>
          </div>

          <div v-if="catalogError && !catalog.length" class="pm-alert warn" role="alert">
            <span class="pm-alert-main"><i class="ph ph-warning-circle" aria-hidden="true"></i>{{ catalogError }}</span>
            <button type="button" class="btn btn-ghost pm-btn" :disabled="catalogLoading" @click="loadCatalog(true)">重试</button>
          </div>
          <div v-else-if="catalogError && catalog.length" class="pm-alert warn" role="status">
            <span class="pm-alert-main"><i class="ph ph-warning-circle" aria-hidden="true"></i>目录暂不可达，正在显示上次缓存。{{ catalogError }}</span>
            <button type="button" class="btn btn-ghost pm-btn" :disabled="catalogLoading" @click="loadCatalog(true)">重试</button>
          </div>

          <div v-if="visibleBuiltinCards.length" class="pm-grid">
            <article
              v-for="c in visibleBuiltinCards"
              :key="'b-' + c.id"
              class="pm-card"
              :class="{
                'is-broken': !c.supported,
                'is-busy': isBuiltinInstalling(c.id),
                'is-pulse': installedPulse === builtinKey(c.id),
              }"
            >
              <div class="pm-card-head">
                <div class="pm-icon">
                  <img v-if="builtinIconUrl(c)" :src="builtinIconUrl(c)" alt="" loading="lazy" @error="onBuiltinIconError(c)" />
                  <i v-else class="ph ph-puzzle-piece" aria-hidden="true"></i>
                </div>
                <div class="pm-card-text">
                  <div class="pm-name-row">
                    <span class="pm-name" :title="c.name">{{ c.name }}</span>
                    <span class="pm-ver">v{{ c.version }}</span>
                  </div>
                  <div class="pm-sub">
                    <span class="pm-badge official">AgentHub 内置</span>
                    <span>{{ c.author || "AgentHub" }} · {{ c.category || "插件" }}</span>
                  </div>
                </div>
              </div>
              <div v-if="c.description" class="pm-description">{{ c.description }}</div>
              <div v-if="c.reason" class="pm-note warn">
                <i class="ph ph-warning-circle" aria-hidden="true"></i>{{ c.reason }}
              </div>
              <div v-if="cardError[builtinKey(c.id)]" class="pm-note danger" role="alert">
                <i class="ph ph-warning-circle" aria-hidden="true"></i>{{ cardError[builtinKey(c.id)] }}
              </div>
              <div v-if="isBuiltinInstalling(c.id)" class="pm-inline-progress" role="progressbar" aria-label="正在安装">
                <span class="pm-inline-fill"></span>
              </div>
              <div class="pm-card-foot">
                <button
                  type="button"
                  class="btn btn-cta pm-btn"
                  :class="{ 'is-loading': isBuiltinInstalling(c.id) }"
                  :disabled="!c.installable || !!busy"
                  @click="onInstallOne(c.id)"
                >
                  <i v-if="isBuiltinInstalling(c.id)" class="ph ph-spinner-gap pm-spin"></i>
                  {{ isBuiltinInstalling(c.id) ? "安装中…" : (c.installable ? "安装" : "不可安装") }}
                </button>
              </div>
            </article>
          </div>

          <div v-if="!catalogLoading && !catalogError && !marketCards.length" class="pm-empty pm-empty-rich">
            <i class="ph ph-puzzle-piece" aria-hidden="true"></i>
            <div class="pm-empty-title">{{ keyword.trim() ? "未找到匹配的内置插件" : "AgentHub 内置插件均已安装" }}</div>
            <div class="pm-empty-desc">这里只包含随主程序发布的签名插件（模型增强执行器、OpenCode 脚本宿主）。要浏览渠道与脚本插件，请切换到「Magpie 插件」「社区目录」或「全部脚本源」。</div>
            <div class="pm-empty-actions">
              <button type="button" class="btn btn-ghost pm-btn" @click="selectSource('magpie')">切换到 Magpie 插件</button>
            </div>
          </div>

          <button v-if="hasMore" type="button" class="pm-more" :disabled="catalogLoading" @click="loadMoreCards">
            加载更多 <span>已显示 {{ visibleBuiltinCards.length }} / {{ marketCards.length }}</span>
          </button>
          <div v-else-if="marketCards.length" class="pm-all-loaded">已显示全部 {{ marketCards.length }} 个内置插件</div>
        </template>
      </div>
    </div>

    <!-- ============ 已安装 tab ============ -->
    <div v-show="activeTab === 'installed'" id="pm-panel-installed" class="pm-body pm-installed-body" role="tabpanel" aria-label="已安装插件">
      <div v-if="installedError" class="pm-alert warn" role="alert">
        <span class="pm-alert-main"><i class="ph ph-warning-circle" aria-hidden="true"></i>插件状态暂不可用：{{ installedError }}</span>
        <button type="button" class="btn btn-ghost pm-btn" :disabled="!!busy" @click="refreshInstalled">重试</button>
      </div>
      <div v-if="scriptPackagesError" class="pm-alert warn" role="alert">
        <span class="pm-alert-main"><i class="ph ph-warning-circle" aria-hidden="true"></i>脚本包状态暂不可用：{{ scriptPackagesError }}</span>
        <button type="button" class="btn btn-ghost pm-btn" :disabled="!!busy" @click="refreshScriptPackages">重试</button>
      </div>
      <div v-if="scriptHostUnavailable" class="pm-host-hint" role="status">
        <span><i class="ph ph-info" aria-hidden="true"></i> 安装、授权并启用 OpenCode 脚本宿主后，可在此管理 Magpie / OpenCode 脚本包；首次安装脚本插件时也会自动准备宿主。</span>
        <button type="button" class="btn btn-ghost pm-btn" :disabled="scriptHostPreparing || !!busy" @click="prepareScriptHost">
          <i v-if="scriptHostPreparing" class="ph ph-spinner-gap pm-spin"></i>
          {{ scriptHostPreparing ? "准备中…" : "安装并启用宿主" }}
        </button>
      </div>

      <!-- 脚本插件：渠道操作按渠道分行，避免多个渠道的按钮混成一整面墙 -->
      <template v-if="scriptPackages.length">
          <div class="pm-section-head">
            <div class="pm-section-title">
              <span class="pm-section-ico"><i class="ph ph-code-block" aria-hidden="true"></i></span>
              脚本插件<span class="pm-section-count">{{ scriptPackages.length }}</span>
            </div>
            <div class="pm-section-desc">安装完成即自动加载：先登录渠道完成凭据配置，再到本地网关「模型」页点击「拉取最新模型」。</div>
          </div>

          <div class="pm-grid pm-script-installed">
            <article
              v-for="pkg in scriptPackages"
              :key="'sp-' + pkg.id"
              class="pm-card pm-script-card"
              :class="{
                'is-off': pkg.enabled === false,
                'is-busy': busy === 'script-remove-' + pkg.name || busy === 'script-toggle-' + pkg.name,
              }"
            >
              <div class="pm-card-head">
                <div class="pm-icon"><i class="ph ph-code-block" aria-hidden="true"></i></div>
                <div class="pm-card-text">
                  <div class="pm-name-row">
                    <span class="pm-name" :title="pkg.label || pkg.name">{{ pkg.label || pkg.name }}</span>
                    <span class="pm-ver">v{{ pkg.version }}</span>
                  </div>
                  <div class="pm-sub">
                    <span class="pm-dot" :class="{ running: pkg.runtimeLoaded, warn: pkg.runtimeStatus === 'failed' || pkg.runtimeStatus === 'capacity' }"></span>
                    <span>{{ scriptRuntimeLabel(pkg) }}</span>
                    <span v-if="pkg.source" class="pm-sub-src" :title="pkg.source">· {{ sourceHost(pkg.source) }}</span>
                  </div>
                </div>
              </div>

              <div v-if="scriptPackageWarn(pkg)" class="pm-note warn">
                <i class="ph ph-warning-circle" aria-hidden="true"></i>{{ scriptPackageWarn(pkg) }}
              </div>

              <div v-if="(pkg.providers || []).length" class="pm-channel-list">
                <div v-for="channel in pkg.providers || []" :key="'ch-' + channel" class="pm-channel-row">
                  <div class="pm-channel-name" :title="channel">
                    <i class="ph ph-plugs-connected" aria-hidden="true"></i><span>{{ channel }}</span>
                  </div>
                  <div class="pm-channel-actions">
                    <button
                      type="button"
                      class="btn btn-ghost pm-btn pm-btn-xs"
                      :title="`登录渠道 ${channel}`"
                      :aria-label="`登录渠道 ${channel}`"
                      :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false"
                      @click="onScriptLogin(channel, pkg.name)"
                    >
                      <i v-if="busy === 'login-' + channel + '@' + pkg.name" class="ph ph-spinner-gap pm-spin"></i>
                      {{ busy === 'login-' + channel + '@' + pkg.name ? "登录中…" : "登录" }}
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost pm-btn pm-btn-xs"
                      :title="`查询 ${channel} 额度`"
                      :aria-label="`查询 ${channel} 额度`"
                      :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false"
                      @click="onScriptAccountAction(channel, 'usage', pkg.name)"
                    >
                      <i v-if="busy === 'usage-' + channel + '@' + pkg.name" class="ph ph-spinner-gap pm-spin"></i>
                      {{ busy === 'usage-' + channel + '@' + pkg.name ? "查询中…" : "额度" }}
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost pm-btn pm-btn-xs"
                      :title="`签到 ${channel}`"
                      :aria-label="`签到 ${channel}`"
                      :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false"
                      @click="onScriptAccountAction(channel, 'checkin', pkg.name)"
                    >
                      <i v-if="busy === 'checkin-' + channel + '@' + pkg.name" class="ph ph-spinner-gap pm-spin"></i>
                      {{ busy === 'checkin-' + channel + '@' + pkg.name ? "签到中…" : "签到" }}
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost pm-btn pm-btn-xs"
                      :title="`领取 ${channel}`"
                      :aria-label="`领取 ${channel}`"
                      :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false"
                      @click="onScriptClaimAction(channel, 'claim', pkg.name)"
                    >
                      <i v-if="busy === 'claim-' + channel + '@' + pkg.name" class="ph ph-spinner-gap pm-spin"></i>
                      {{ busy === 'claim-' + channel + '@' + pkg.name ? "领取中…" : "领取" }}
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost pm-btn pm-btn-xs"
                      :title="`查询 ${channel} 领取状态`"
                      :aria-label="`查询 ${channel} 领取状态`"
                      :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false"
                      @click="onScriptClaimAction(channel, 'claimStatus', pkg.name)"
                    >
                      <i v-if="busy === 'claimStatus-' + channel + '@' + pkg.name" class="ph ph-spinner-gap pm-spin"></i>
                      {{ busy === 'claimStatus-' + channel + '@' + pkg.name ? "查询中…" : "状态" }}
                    </button>
                  </div>
                </div>
              </div>

              <div class="pm-card-foot">
                <button
                  type="button"
                  class="btn btn-ghost pm-btn"
                  :disabled="!!busy || !!scriptPackagesError"
                  :aria-label="`${pkg.enabled === false ? '启用' : pkg.runtimeStatus === 'failed' ? '重试加载' : '停用'} ${pkg.name}`"
                  @click="onToggleScript(pkg)"
                >
                  <i v-if="busy === 'script-toggle-' + pkg.name" class="ph ph-spinner-gap pm-spin"></i>
                  {{ busy === 'script-toggle-' + pkg.name ? (pkg.enabled === false ? "启用中…" : pkg.runtimeStatus === 'failed' ? "重试中…" : "停用中…") : (pkg.enabled === false ? "启用" : pkg.runtimeStatus === 'failed' ? "重试加载" : "停用") }}
                </button>
                <button type="button" class="btn btn-ghost pm-btn danger" :disabled="!!busy || !!scriptPackagesError" @click="onUninstallScript(pkg)">
                  <i v-if="busy === 'script-remove-' + pkg.name" class="ph ph-spinner-gap pm-spin"></i>
                  {{ busy === 'script-remove-' + pkg.name ? "卸载中…" : "卸载" }}
                </button>
              </div>
            </article>
          </div>
        </template>
        <div v-else-if="!scriptPackagesLoaded" class="pm-reading" role="status">
          <i class="ph ph-spinner-gap pm-spin" aria-hidden="true"></i>正在读取脚本插件…
        </div>

        <!-- AgentHub 内置插件 -->
        <template v-if="installedCards.length">
          <div class="pm-section-head" :class="{ 'pm-section-gap': scriptPackages.length }">
            <div class="pm-section-title">
              <span class="pm-section-ico"><i class="ph ph-puzzle-piece" aria-hidden="true"></i></span>
              AgentHub 内置插件<span class="pm-section-count">{{ installedCards.length }}</span>
            </div>
            <div class="pm-section-desc">随主程序发布的签名插件；更新、修复、启停与卸载都在这里操作。</div>
          </div>

          <div class="pm-grid">
            <article
              v-for="p in installedCards"
              :key="'i-' + p.id"
              class="pm-card"
              :class="{ 'is-off': !p.enabled }"
            >
              <div class="pm-card-head">
                <div class="pm-icon"><i class="ph ph-puzzle-piece" aria-hidden="true"></i></div>
                <div class="pm-card-text">
                  <div class="pm-name-row">
                    <span class="pm-name" :title="p.name">{{ p.name }}</span>
                    <span class="pm-ver">v{{ p.version }}</span>
                  </div>
                  <div class="pm-sub">
                    <span class="pm-dot" :class="{ running: p.running, warn: p.invalid || !p.compatible }"></span>
                    <span>{{ p.running ? "运行中" : p.enabled ? "已启用" : "已停用" }}</span>
                    <span class="pm-badge official">AgentHub 内置</span>
                  </div>
                </div>
              </div>
              <div v-if="p.invalid && p.reason" class="pm-note danger">
                <i class="ph ph-warning-circle" aria-hidden="true"></i>{{ p.reason }}
              </div>
              <div class="pm-card-foot">
                <button v-if="p.ui && !p.invalid" type="button" class="btn btn-ghost pm-btn" :disabled="!!installedError || busy === 'open-' + p.id" @click="onOpen(p)">
                  {{ busy === 'open-' + p.id ? "打开中…" : "打开" }}
                </button>
                <button v-if="!p.invalid" type="button" class="btn btn-ghost pm-btn" :disabled="!!installedError || !!busy" @click="onTogglePlugin(p)">
                  {{ busy === 'toggle-' + p.id ? (p.enabled ? "停用中…" : "启用中…") : (p.enabled ? "停用" : "启用") }}
                </button>
                <button
                  v-if="!p.invalid && (catalogById.get(p.id)?.updatable || catalogById.get(p.id)?.repairable)"
                  type="button"
                  class="btn btn-ghost pm-btn"
                  :disabled="!!installedError || !!busy"
                  @click="onInstallOne(p.id)"
                >
                  <i v-if="busy === 'apply-' + p.id" class="ph ph-spinner-gap pm-spin"></i>
                  {{ busy === 'apply-' + p.id ? "更新中…" : (catalogById.get(p.id)?.repairable ? "修复" : "更新") }}
                </button>
                <button type="button" class="btn btn-ghost pm-btn danger" :disabled="!!installedError || busy === 'remove-' + p.id" @click="onUninstall(p)">
                  {{ busy === 'remove-' + p.id ? "卸载中…" : "卸载" }}
                </button>
              </div>
            </article>
          </div>
        </template>
        <div v-else-if="!installedLoaded" class="pm-reading" role="status">
          <i class="ph ph-spinner-gap pm-spin" aria-hidden="true"></i>正在读取内置插件…
        </div>

        <div v-if="installedLoaded && scriptPackagesLoaded && !installedCards.length && !scriptPackages.length && !scriptPackagesError && !installedError && !scriptHostUnavailable" class="pm-empty pm-empty-rich">
          <i class="ph ph-puzzle-piece" aria-hidden="true"></i>
          <div class="pm-empty-title">尚未安装任何插件</div>
          <div class="pm-empty-desc">切到「市场」选择 Magpie 插件或社区来源，点击「信任并安装」即可开始。</div>
          <div class="pm-empty-actions">
            <button type="button" class="btn btn-ghost pm-btn" @click="switchTab('market')">去市场看看</button>
          </div>
        </div>
    </div>

    <!-- ============ 历史 tab ============ -->
    <div v-show="activeTab === 'history'" id="pm-panel-history" ref="historyBodyRef" class="pm-body pm-history-body" role="tabpanel" aria-label="插件操作历史" @scroll.passive="onHistoryScroll">
      <div class="pm-history-tools">
        <span class="pm-history-count">{{ historyLoading && !historyLoaded ? "正在读取操作记录…" : `共 ${historyTotal} 条操作` }}</span>
        <button type="button" class="btn btn-ghost pm-btn" :disabled="historyLoading" @click="refreshHistory">
          <i class="ph ph-arrow-clockwise" :class="{ 'pm-spin': historyLoading }"></i>
          {{ historyLoading ? "刷新中…" : "刷新" }}
        </button>
      </div>

      <div v-if="historyError" class="pm-alert danger" role="alert">
        <span class="pm-alert-main"><i class="ph ph-warning-circle" aria-hidden="true"></i>{{ historyError }}</span>
        <button type="button" class="btn btn-ghost pm-btn" :disabled="historyLoading" @click="retryHistory">重试</button>
      </div>

      <div v-if="historyLoading && !history.length" class="pm-empty pm-empty-rich">
        <i class="ph ph-spinner-gap pm-spin" aria-hidden="true"></i>
        <div class="pm-empty-title">正在读取历史…</div>
      </div>
      <div v-else-if="!history.length && !historyError && historyLoaded" class="pm-empty pm-empty-rich">
        <i class="ph ph-clock-counter-clockwise" aria-hidden="true"></i>
        <div class="pm-empty-title">暂无操作历史记录</div>
        <div class="pm-empty-desc">安装、更新、启停、卸载与脚本渠道登录等操作会记录在这里；浏览目录不会写入历史。</div>
      </div>
      <div v-else-if="history.length" class="pm-history-wrap">
        <div class="pm-history-list">
          <div v-for="(entry, index) in history" :key="`${entry.ts}-${entry.op}-${index}`" class="pm-history-row">
            <span class="pm-dot" :class="{ warn: entry.level === 'error' || entry.level === 'warn', running: entry.level === 'info' }"></span>
            <div class="pm-history-main">
              <div class="pm-history-title">
                <span class="pm-history-action">{{ historyAction(entry.op) }}</span>
                <span class="pm-history-msg">{{ entry.message || "插件操作" }}</span>
              </div>
              <div class="pm-history-meta">
                <span v-if="entry.target" class="pm-history-target">{{ entry.target }}</span>
                <span>{{ formatDateTime(entry.ts, true) }} · {{ timeAgo(entry.ts) }}</span>
              </div>
            </div>
          </div>
        </div>
        <button v-if="historyCursor < historyTotal" type="button" class="btn btn-ghost pm-history-more" :disabled="historyLoading" @click="historyMore">
          <i v-if="historyLoading" class="ph ph-spinner-gap pm-spin"></i>
          {{ historyLoading ? "加载中…" : `加载更多（已显示 ${historyCursor} / ${historyTotal}）` }}
        </button>
        <div v-else class="pm-all-loaded">已显示全部 {{ historyTotal }} 条操作</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 容器：只负责纵向分配；高度由外层弹窗（.ps-market-dialog）的全局样式撑满，不依赖 height:100% 链 */
.plugin-market {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 12px 20px 16px;
  color: var(--text);
  overflow: hidden;
}

/* 动画 */
.pm-spin { animation: pm-spin 0.9s linear infinite; }
@keyframes pm-spin { to { transform: rotate(360deg); } }
@keyframes pm-indet {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(320%); }
}
@keyframes pm-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

/* ---- 顶栏：tabs 在左，搜索 + 来源选择在右 ---- */
.pm-header {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  flex-wrap: wrap;
  padding: 0 0 10px;
}
.pm-tabs {
  display: inline-flex;
  align-items: center;
  gap: 0;
}
.pm-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 2px;
  margin-right: 18px;
  border: none;
  border-radius: 0;
  background: transparent;
  color: var(--text-2);
  font-size: 13px;
  font-weight: 600;
  font-family: var(--font-ui);
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.15s;
}
.pm-tab:last-child { margin-right: 0; }
.pm-tab::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  border-radius: var(--r-pill);
  background: transparent;
  transition: background 0.15s;
}
.pm-tab:hover { color: var(--text); }
.pm-tab.active { color: var(--accent-strong); }
.pm-tab.active::after { background: var(--accent-strong); }
.pm-tab:focus-visible { outline: 2px solid var(--accent-line); outline-offset: 2px; }
.pm-tab-badge {
  min-width: 17px;
  height: 17px;
  padding: 0 5px;
  display: inline-grid;
  place-items: center;
  border-radius: var(--r-pill);
  background: var(--accent-dim);
  color: var(--accent-strong);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
}

/* ---- 工具区：搜索框 + 来源选择器 + 刷新 ---- */
.pm-toolbar {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.pm-search,
.pm-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: var(--ctl-h, 30px);
  border: 1px solid var(--line);
  border-radius: var(--r-ctl);
  background: var(--bg-soft);
  color: var(--text-3);
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.pm-search {
  gap: 7px;
  padding: 0 8px 0 10px;
}
.pm-search:focus-within,
.pm-icon-btn:hover:not(:disabled) {
  border-color: var(--accent-line);
  color: var(--text);
}
.pm-search:focus-within { background: color-mix(in srgb, var(--text) 4%, transparent); }
.pm-search > .ph { font-size: 14px; flex-shrink: 0; }
.pm-search input {
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  font-family: var(--font-ui);
  width: 192px;
  min-width: 0;
}
.pm-search input::placeholder { color: var(--text-3); }
.pm-search-clear {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: var(--accent-dim);
  color: var(--text-2);
  cursor: pointer;
  font-size: 11px;
  flex-shrink: 0;
}
.pm-search-clear:hover { color: var(--text); }
.pm-icon-btn {
  width: var(--ctl-h, 30px);
  padding: 0;
  cursor: pointer;
  font-size: 14px;
}
.pm-icon-btn:disabled { opacity: 0.45; cursor: default; }

/* ---- 自定义下拉选择器 ---- */
.pm-picker { position: relative; display: inline-flex; }
.pm-picker-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: var(--ctl-h, 30px);
  padding: 0 9px 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-ctl);
  background: var(--bg-soft);
  color: var(--text);
  font-size: 12.5px;
  font-family: var(--font-ui);
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 0.15s, background 0.15s;
}
.pm-picker-trigger:hover,
.pm-picker.open .pm-picker-trigger {
  border-color: var(--accent-line);
}
.pm-picker-trigger > .ph:first-child {
  font-size: 14px;
  color: var(--accent-strong);
  flex-shrink: 0;
}
.pm-picker-count {
  padding: 1px 6px;
  border-radius: var(--r-pill);
  background: var(--accent-dim);
  color: var(--accent-strong);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.pm-picker-caret {
  font-size: 12px;
  color: var(--text-3);
  transition: transform 0.18s ease;
  flex-shrink: 0;
}
.pm-picker.open .pm-picker-caret { transform: rotate(180deg); }

.pm-picker-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  width: 340px;
  max-width: min(340px, calc(100vw - 56px));
  max-height: min(360px, 48vh);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px;
  border: 1px solid var(--line-strong);
  border-radius: var(--r-md);
  background: var(--panel);
  box-shadow: var(--glass-shadow);
}
.pm-picker-group-title {
  padding: 6px 8px 4px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.4px;
  color: var(--text-3);
}
.pm-picker-option {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  width: 100%;
  padding: 8px;
  border: none;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text);
  text-align: left;
  font-family: var(--font-ui);
  cursor: pointer;
  transition: background 0.12s;
}
.pm-picker-option:hover { background: color-mix(in srgb, var(--text) 6%, transparent); }
.pm-picker-option.active { background: var(--accent-dim); }
.pm-picker-option:focus-visible { outline: 2px solid var(--accent-line); outline-offset: -2px; }
.pm-picker-opt-icon {
  width: 26px;
  height: 26px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: var(--r-sm);
  background: color-mix(in srgb, var(--text) 7%, transparent);
  color: var(--text-2);
  font-size: 15px;
}
.pm-picker-option.active .pm-picker-opt-icon { background: var(--accent-dim); color: var(--accent-strong); }
.pm-picker-opt-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.pm-picker-opt-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.pm-picker-tag {
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--accent-dim);
  color: var(--accent-strong);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 16px;
}
.pm-picker-opt-desc {
  font-size: 11px;
  line-height: 1.45;
  color: var(--text-3);
}
.pm-picker-check {
  margin-left: auto;
  margin-top: 4px;
  color: var(--accent-strong);
  font-size: 14px;
  flex: none;
}
.pm-picker-sep {
  height: 1px;
  margin: 6px 4px;
  background: var(--line);
}
.pm-pop-enter-active,
.pm-pop-leave-active { transition: opacity 0.14s ease, transform 0.14s ease; }
.pm-pop-enter-from,
.pm-pop-leave-to { opacity: 0; transform: translateY(-4px) scale(0.98); }
.pm-fade-enter-active,
.pm-fade-leave-active { transition: opacity 0.18s ease; }
.pm-fade-enter-from,
.pm-fade-leave-to { opacity: 0; }

/* ---- 全局安装进度横幅 ---- */
.pm-progress {
  flex: none;
  margin-bottom: 10px;
  padding: 9px 12px 10px;
  border: 1px solid var(--accent-line);
  border-radius: var(--r-md);
  background: var(--accent-dim);
}
.pm-progress-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.pm-progress-head > .ph { color: var(--accent-strong); font-size: 14px; flex: none; }
.pm-progress-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
  font-size: 12.5px;
  font-weight: 600;
}
.pm-progress-pct {
  color: var(--accent-strong);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  flex: none;
}
.pm-progress-track {
  position: relative;
  height: 5px;
  margin-top: 7px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--text) 9%, transparent);
  overflow: hidden;
}
.pm-progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--accent), var(--accent-strong));
  transition: width 0.2s linear;
}
.pm-progress-track.indet .pm-progress-fill {
  width: 38%;
  animation: pm-indet 1.25s ease-in-out infinite;
}
.pm-progress-detail {
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-2);
  overflow-wrap: anywhere;
}

/* ---- 市场包装：使用指引 + 卡片正文都在同一滚动区内 ---- */
.pm-market-wrap {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.pm-guide {
  margin-bottom: 12px;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--bg-soft);
  transition: border-color 0.15s ease;
}
.pm-guide.open {
  padding-bottom: 10px;
  border-color: var(--line-strong);
}
.pm-guide-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 24px;
}
.pm-guide-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}
.pm-guide-title .ph { color: var(--accent-strong); font-size: 14px; flex: none; }
.pm-guide-flow {
  min-width: 0;
  margin-left: 4px;
  padding-left: 9px;
  border-left: 1px solid var(--line);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 450;
  color: var(--text-3);
}
.pm-guide-toggle {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border: none;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-3);
  font-size: 11px;
  font-family: var(--font-ui);
  cursor: pointer;
  transition: color 0.15s, background 0.15s;
}
.pm-guide-toggle:hover { color: var(--text); background: color-mix(in srgb, var(--text) 6%, transparent); }
.pm-guide-toggle:focus-visible { outline: 2px solid var(--accent-line); outline-offset: 1px; }
.pm-guide-steps {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 9px 18px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
.pm-guide-step {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
.pm-guide-num {
  width: 18px;
  height: 18px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--accent-dim);
  color: var(--accent-strong);
  font-size: 10px;
  font-weight: 700;
  margin-top: 1px;
}
.pm-guide-text { min-width: 0; }
.pm-guide-text b {
  display: block;
  color: var(--text);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.5;
}
.pm-guide-text p {
  margin: 1px 0 0;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.55;
}
.pm-guide-text strong { color: var(--text-2); font-weight: 600; }

/* ---- 正文：可滚动区域（滚动条样式由 global.css 统一提供） ---- */
.pm-body {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  padding: 0 10px 18px 2px;
}

/* ---- 卡片网格：响应式多列 ---- */
.pm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(258px, 1fr));
  gap: 12px;
}
.pm-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 13px 14px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--bg-soft);
  transition: border-color 0.18s ease, box-shadow 0.18s ease, transform 0.18s ease;
}
.pm-card:hover {
  border-color: var(--line-strong);
  box-shadow: 0 6px 18px -10px color-mix(in srgb, var(--text) 40%, transparent);
  transform: translateY(-1px);
}
.pm-card.is-off { opacity: 0.78; }
.pm-card.is-broken { border-color: color-mix(in srgb, var(--danger) 36%, transparent); }
.pm-card.is-busy {
  border-color: var(--accent-line);
  box-shadow: 0 0 0 1px var(--accent-dim);
}
.pm-card.is-pulse {
  border-color: var(--accent-strong);
  animation: pm-pulse 0.9s ease;
}
@keyframes pm-pulse {
  0% { box-shadow: 0 0 0 0 var(--accent-line); }
  60% { box-shadow: 0 0 0 6px var(--accent-dim); }
  100% { box-shadow: 0 0 0 0 transparent; }
}

.pm-card-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.pm-icon {
  width: 34px;
  height: 34px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--r-sm);
  border: 1px solid var(--line);
  background: color-mix(in srgb, var(--text) 5%, transparent);
  color: var(--text-2);
  font-size: 17px;
  overflow: hidden;
}
.pm-icon img { width: 100%; height: 100%; object-fit: cover; }
.pm-icon > .ph { line-height: 1; }
.pm-card-text { flex: 1; min-width: 0; }
.pm-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.pm-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}
.pm-ver {
  font-size: 10.5px;
  color: var(--text-3);
  background: color-mix(in srgb, var(--text) 7%, transparent);
  padding: 1px 6px;
  border-radius: var(--r-pill);
  font-variant-numeric: tabular-nums;
}
.pm-sub {
  margin-top: 4px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 6px;
  font-size: 11px;
  color: var(--text-3);
  min-width: 0;
}
.pm-sub-src {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.pm-stat {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--text-3);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  flex: none;
}
.pm-stat .ph { font-size: 11px; }
.pm-badge {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 6px;
  border-radius: var(--r-pill);
  border: 1px solid var(--line);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
  flex: none;
}
.pm-badge.official {
  border-color: var(--accent-line);
  background: var(--accent-dim);
  color: var(--accent-strong);
}
.pm-badge.recommended {
  border-color: color-mix(in srgb, var(--info) 45%, transparent);
  background: var(--info-dim);
  color: var(--info);
}
.pm-badge.third {
  color: var(--text-3);
}
.pm-description {
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.pm-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.pm-chip {
  max-width: 100%;
  padding: 1px 6px;
  border-radius: var(--r-pill);
  border: 1px solid var(--line);
  background: color-mix(in srgb, var(--text) 4%, transparent);
  color: var(--text-2);
  font-size: 10.5px;
  line-height: 16px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pm-chip.more { color: var(--text-3); }

.pm-note {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  padding: 6px 8px;
  border-radius: var(--r-sm);
  font-size: 11px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.pm-note > .ph { margin-top: 2px; flex: none; }
.pm-note.warn { background: var(--warn-dim); color: var(--warn); }
.pm-note.ok { background: var(--accent-dim); color: var(--accent-strong); }
.pm-note.danger { background: var(--danger-dim); color: var(--danger); }

/* 卡片内不确定进度条 */
.pm-inline-progress {
  position: relative;
  height: 3px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--text) 8%, transparent);
  overflow: hidden;
}
.pm-inline-fill {
  display: block;
  width: 38%;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--accent), var(--accent-strong));
  animation: pm-indet 1.25s ease-in-out infinite;
}

.pm-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 10px;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--warn) 55%, transparent);
  border-radius: var(--r-ctl);
  background: color-mix(in srgb, var(--warn) 6%, transparent);
  color: var(--text-2);
  font-size: 12px;
}
.pm-alert.danger {
  border-color: color-mix(in srgb, var(--danger) 55%, transparent);
  background: var(--danger-dim);
  color: var(--text);
}
.pm-alert-main {
  display: inline-flex;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}
.pm-alert-main > .ph { color: var(--warn); margin-top: 2px; flex: none; }
.pm-alert.danger .pm-alert-main > .ph { color: var(--danger); }
.pm-alert-actions { display: inline-flex; gap: 8px; flex-wrap: wrap; }

.pm-loading-line {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  color: var(--text-3);
  font-size: 11.5px;
}

/* 发布者筛选 chips：吸顶在滚动区顶部，列表滚到下方仍可直接切换 */
.pm-filters {
  position: sticky;
  top: 0;
  z-index: 6;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0 -10px 10px -2px;
  padding: 8px 10px 8px 2px;
  border-bottom: 1px solid var(--line);
  background: color-mix(in srgb, var(--panel) 90%, transparent);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
}
.pm-filters-label {
  margin-right: 2px;
  color: var(--text-3);
  font-size: 11px;
}
.pm-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--r-pill);
  background: var(--bg-soft);
  color: var(--text-2);
  font-size: 11px;
  font-family: var(--font-ui);
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.pm-filter-chip:hover { border-color: var(--line-strong); color: var(--text); }
.pm-filter-chip.active {
  border-color: var(--accent-line);
  background: var(--accent-dim);
  color: var(--accent-strong);
}
.pm-filter-count {
  color: var(--text-3);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.pm-filter-chip.active .pm-filter-count { color: var(--accent-strong); }
.pm-guide-toggle .ph { transition: transform 0.18s ease; }

.pm-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-3);
  flex-shrink: 0;
}
.pm-dot.running {
  background: var(--accent);
  box-shadow: 0 0 7px var(--accent-dim);
}
.pm-dot.warn { background: var(--warn); }

.pm-card-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.pm-btn {
  height: 26px;
  padding: 0 11px;
  font-size: 11.5px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.pm-btn.danger { color: var(--danger); }
.pm-btn.danger:hover:not(:disabled) {
  background: var(--danger-dim);
  border-color: var(--danger);
}
.pm-btn:disabled { opacity: 0.55; cursor: default; }
.pm-btn.is-loading { opacity: 0.9; }

/* 骨架屏 */
.pm-skeleton {
  gap: 10px;
  pointer-events: none;
}
.pm-sk-row { display: flex; align-items: center; gap: 10px; }
.pm-sk-block {
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: var(--r-sm);
  background: linear-gradient(90deg, color-mix(in srgb, var(--text) 5%, transparent), color-mix(in srgb, var(--text) 11%, transparent), color-mix(in srgb, var(--text) 5%, transparent));
  background-size: 200% 100%;
  animation: pm-shimmer 1.4s linear infinite;
}
.pm-sk-lines { flex: 1; display: flex; flex-direction: column; gap: 6px; }
.pm-sk-line {
  display: block;
  height: 9px;
  border-radius: var(--r-pill);
  background: linear-gradient(90deg, color-mix(in srgb, var(--text) 5%, transparent), color-mix(in srgb, var(--text) 11%, transparent), color-mix(in srgb, var(--text) 5%, transparent));
  background-size: 200% 100%;
  animation: pm-shimmer 1.4s linear infinite;
}
.pm-sk-line.w40 { width: 40%; }
.pm-sk-line.w60 { width: 60%; }
.pm-sk-line.w70 { width: 70%; }
.pm-sk-line.w90 { width: 90%; }

/* 加载更多 / 已加载完 */
.pm-more {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 14px auto 0;
  height: var(--ctl-h, 30px);
  padding: 0 16px;
  border: 1px solid var(--line);
  border-radius: var(--r-pill);
  background: var(--bg-soft);
  color: var(--text-2);
  font-size: 12px;
  font-family: var(--font-ui);
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.pm-more span { color: var(--text-3); font-size: 11px; font-variant-numeric: tabular-nums; }
.pm-more:hover:not(:disabled) { border-color: var(--accent-line); color: var(--text); }
.pm-more:disabled { opacity: 0.55; cursor: default; }
.pm-all-loaded {
  margin-top: 13px;
  text-align: center;
  color: var(--text-3);
  font-size: 11px;
}

/* 空态与读取态 */
.pm-empty {
  padding: 34px 0;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-3);
}
.pm-empty-rich {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 40px 16px;
  border: 1px dashed var(--line-strong);
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--text) 2%, transparent);
}
.pm-empty-rich > .ph { font-size: 26px; color: var(--text-3); opacity: 0.7; }
.pm-empty-title { font-size: 13px; font-weight: 600; color: var(--text-2); }
.pm-empty-desc {
  max-width: 520px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-3);
}
.pm-empty-actions {
  display: inline-flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
}
.pm-reading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 40px 0;
  color: var(--text-3);
  font-size: 12px;
}

/* 已安装 tab：分区标题 */
.pm-section-head {
  margin: 0 0 10px;
  padding: 0 2px;
}
.pm-section-gap { margin-top: 20px; }
.pm-section-title {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--text);
  font-size: 12.5px;
  font-weight: 600;
}
.pm-section-ico {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: var(--r-sm);
  background: var(--accent-dim);
  color: var(--accent-strong);
  font-size: 13px;
}
.pm-section-count {
  padding: 1px 6px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--text) 7%, transparent);
  color: var(--text-2);
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.pm-section-desc {
  margin-top: 3px;
  padding-left: 29px;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.5;
}

/* 已安装 tab 提示 */
.pm-host-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 10px;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r-ctl);
  background: var(--bg-soft);
  color: var(--text-2);
  font-size: 12px;
}
.pm-host-hint > span { display: inline-flex; align-items: flex-start; gap: 6px; flex: 1; min-width: 200px; line-height: 1.5; }
.pm-host-hint .ph { color: var(--info); flex: none; margin-top: 1px; }

/* 脚本插件卡：每个渠道单独一行，操作收拢在行内 */
.pm-script-card { gap: 9px; }
.pm-channel-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 1px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
.pm-channel-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 8px;
  padding: 5px 7px;
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  background: color-mix(in srgb, var(--text) 3%, transparent);
}
.pm-channel-name {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 72px;
  min-width: 0;
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 550;
}
.pm-channel-name .ph { color: var(--accent-strong); font-size: 12px; flex: none; }
.pm-channel-name span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pm-channel-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 4px;
  flex: 1 1 auto;
}
.pm-btn-xs {
  height: 22px;
  padding: 0 7px;
  font-size: 10.5px;
  line-height: 1;
}
.pm-btn-xs .ph { font-size: 10px; }

/* 历史 tab */
.pm-history-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 2px 10px;
}
.pm-history-tools .pm-btn { height: 24px; font-size: 11px; }
.pm-history-count,
.pm-history-meta { color: var(--text-3); font-size: 11px; font-variant-numeric: tabular-nums; }
.pm-history-wrap {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.pm-history-list {
  display: flex;
  flex-direction: column;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--bg-soft);
}
.pm-history-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 0;
  border-bottom: 1px solid var(--line);
}
.pm-history-row:last-child { border-bottom: none; }
.pm-history-row > .pm-dot { margin-top: 5px; }
.pm-history-main { min-width: 0; flex: 1; }
.pm-history-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 8px;
  color: var(--text);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.pm-history-action {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 6px;
  border: 1px solid var(--accent-line);
  border-radius: var(--r-pill);
  background: var(--accent-dim);
  color: var(--accent-strong);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
}
.pm-history-msg { min-width: 0; overflow-wrap: anywhere; }
.pm-history-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-top: 4px;
}
.pm-history-target {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pm-history-more {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 12px auto 0;
}

@media (max-width: 720px) {
  .plugin-market { padding: 10px 12px 12px; }
  .pm-search input { width: 128px; }
  .pm-grid { grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); }
  .pm-picker-menu { width: 300px; }
  .pm-guide-flow { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .pm-spin,
  .pm-card.is-pulse,
  .pm-sk-block,
  .pm-sk-line,
  .pm-inline-fill,
  .pm-progress-track.indet .pm-progress-fill { animation: none; }
  .pm-card,
  .pm-search,
  .pm-icon-btn,
  .pm-picker-trigger,
  .pm-tab { transition: none; }
}
</style>
