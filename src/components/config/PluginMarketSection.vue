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
  · 市场：搜索框 + 源选择器 + 卡片网格，一键授权安装（点击即装，自动授权 + 启用）。
  · 已安装：卡片列表，支持启停、卸载与脚本渠道账户操作。
  · 历史：从本机脱敏操作日志读取，支持分页与失败重试。
  仅内容区，填满父容器（弹窗 3/4 缩放由外层处理）；颜色一律走 global.css 的 :root token。
  挂载点由另一 agent 决定（SettingsDialog 加 tab 或侧栏入口）。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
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
  if (tab === "installed") { refreshInstalled(); refreshScriptPackages(); }
  if (tab === "history") loadHistory();
}

/* ============ 数据：目录（市场） / 已装列表 ============ */
/** 官方插件全量目录（未装项也在内，用于市场网格） */
const catalog = ref<api.PluginCatalogEntry[]>([]);
const catalogLoading = ref(false);
const catalogError = ref("");
/** 已安装插件（走 pluginList，已装 tab 的数据源） */
const items = ref<api.PluginInfo[]>([]);
const installedError = ref("");
/** 正在执行操作的插件 id（busy 锁：一次只允许一个安装 / 卸载动作） */
const busy = ref("");
const history = ref<api.PluginMarketHistoryEntry[]>([]);
const historyLoading = ref(false);
const historyError = ref("");
/** 下次读取的真实游标；失败时保持不动，重试不会跳页或回到第一页。 */
const historyCursor = ref(0);
const historyTotal = ref(0);
const historyLimit = 50;
const historyRetryMode = ref<"refresh" | "more">("refresh");
const scriptCatalog = ref<api.ScriptPluginEntry[]>([]);
const scriptPackages = ref<api.ScriptPluginEntry[]>([]);
const scriptPackagesError = ref("");
const scriptLoading = ref(false);
const scriptError = ref("");
const scriptHostPreparing = ref(false);
/** 宿主未安装/未启用不是错误：已安装 tab 显示准备提示，而不是红色失败条。 */
const scriptHostUnavailable = ref(false);
const SCRIPT_HOST_MISSING_RE = /脚本宿主.*(未安装|尚未安装|不可用|未启用|未授权|尚未提供)|请先(?:启用|授权).*脚本宿主|script host/i;
const scriptHostMissing = computed(() => SCRIPT_HOST_MISSING_RE.test(scriptError.value));
const SCRIPT_HOST_ID = "com.agenthub.opencode-host";
let scriptRequestGeneration = 0;
const updateEvent = ref<api.PluginUpdateStatus | null>(null);
let offUpdate: (() => void) | undefined;

function formatProgressBytes(bytes: number) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`;
  if (value >= 1024) return `${Math.round(value / 1024)}KB`;
  return `${value}B`;
}

/** 当前操作对应的下载/安装进度；后台自动更新的进度不混进用户正在等待的按钮。 */
const installProgress = computed(() => {
  const status = updateEvent.value;
  const current = status?.current;
  if (!status || !current) return "";
  const expectedId = busy.value.startsWith("apply-")
    ? busy.value.slice("apply-".length)
    : busy.value.startsWith("script-") ? SCRIPT_HOST_ID : "";
  if (!expectedId || current.id !== expectedId) return "";
  if (status.state === "downloading") {
    const received = Number(current.receivedBytes) || 0;
    const total = Number(current.totalBytes) || 0;
    if (total > 0) {
      const percent = Math.min(100, Math.round((received / total) * 100));
      return `正在下载 ${current.id} ${percent}%（${formatProgressBytes(received)} / ${formatProgressBytes(total)}）`;
    }
    if (received > 0) return `正在下载 ${current.id}（已接收 ${formatProgressBytes(received)}）`;
    return `正在连接更新源下载 ${current.id}…`;
  }
  if (status.state === "installing") return `下载完成，正在校验并安装 ${current.id}…`;
  return "";
});

/** 聚合索引按来源筛选；缺失 source 的旧条目归入官方源以保持兼容。 */
const sources = [
  { id: "all", label: "官方目录全部" },
  { id: "official", label: "官方" },
  { id: "community", label: "社区" },
  { id: "magpie", label: "Magpie" },
  { id: "npm", label: "npm 搜索" },
  { id: "github", label: "GitHub" },
  { id: "script-all", label: "全部脚本源" },
];
const activeSource = ref("all");
const isScriptSource = computed(() => ["magpie", "npm", "github", "script-all"].includes(activeSource.value));

/** 搜索关键字：按名称、ID、描述和作者过滤。 */
const keyword = ref("");

/** 目录按 id 建索引，供已装卡片反查是否「可更新 / 待修复」 */
const catalogById = computed(() => new Map(catalog.value.map((c) => [c.id, c])));

/** 市场网格数据：目录里未安装、且当前源支持的条目，叠加关键字过滤 */
const marketCards = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return catalog.value
    .filter((c) => !c.installed)
    .filter((c) => activeSource.value === "all" || (c.source || "official") === activeSource.value)
    .filter((c) => !kw || [c.name, c.id, c.description, c.author].some(value => String(value || "").toLowerCase().includes(kw)));
});

function safeIconUrl(value?: string) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" ? url.toString() : "";
  } catch { return ""; }
}

/** 已装网格保留损坏或不兼容项，仍可通过卸载入口恢复。 */
const installedCards = computed(() => items.value.filter((p) => p.installed || p.invalid));

/* ============ 数据加载 ============ */
/** 拉官方目录；force 绕缓存重拉。失败回退上次缓存（后端已处理），仅记错误文案。 */
async function loadCatalog(force = false) {
  catalogLoading.value = true;
  try {
    const r = await api.pluginCatalog(force);
    catalog.value = Array.isArray(r.entries) ? r.entries : catalog.value;
    catalogError.value = r.ok ? r.lastError || "" : r.message || r.lastError || "官方目录暂不可用";
  } catch (error) {
    catalogError.value = String((error as Error).message || error);
  } finally {
    catalogLoading.value = false;
  }
}

/** 刷新已装列表 */
async function refreshInstalled() {
  try {
    const list = await api.pluginList();
    if (!Array.isArray(list)) throw new Error("插件状态响应格式无效");
    items.value = list;
    installedError.value = "";
  } catch (error) {
    // 网络或宿主暂不可达时保留最近一次可信列表，避免把失败误显示成「未安装」。
    installedError.value = String((error as Error).message || error || "读取插件状态失败");
  }
}

async function refreshScriptPackages() {
  try {
    const result = await api.scriptPluginList();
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
    // 保留上次成功数据供用户识别，但不可在宿主不可达时继续发送状态变更。
    scriptHostUnavailable.value = false;
    scriptPackagesError.value = String((error as Error).message || error || "脚本包列表暂不可用");
  }
}

async function loadScriptCatalog(force = false) {
  if (!isScriptSource.value) return;
  const generation = ++scriptRequestGeneration;
  scriptLoading.value = true;
  scriptError.value = "";
  try {
    const source = activeSource.value === "script-all" ? "all" : activeSource.value;
    const result = await api.scriptPluginCatalog({ source, query: keyword.value.trim(), force });
    if (!result.ok) throw new Error(result.message || "脚本插件目录暂不可用");
    if (generation === scriptRequestGeneration) scriptCatalog.value = Array.isArray(result.entries) ? result.entries : [];
  } catch (error) { if (generation === scriptRequestGeneration) scriptError.value = String((error as Error).message || error); }
  finally { if (generation === scriptRequestGeneration) scriptLoading.value = false; }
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
      throw new Error("官方插件目录尚未提供此平台可安装的 OpenCode 脚本宿主；请先更新 AgentHub 插件目录");
    }
    const applied = await api.pluginUpdateApply([SCRIPT_HOST_ID]);
    const installedResult = applied.results?.find(item => item.id === SCRIPT_HOST_ID && item.ok);
    const failure = applied.results?.find(item => item.id === SCRIPT_HOST_ID && !item.ok);
    if (!applied.ok || !installedResult) {
      throw new Error(applied.message || failure?.message || "安装官方 OpenCode 脚本宿主失败");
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
  if (scriptHostPreparing.value) return;
  scriptHostPreparing.value = true;
  try {
    await ensureScriptHost();
    scriptError.value = "";
    await Promise.all([loadScriptCatalog(true), refreshScriptPackages()]);
  } catch (error) {
    const message = String((error as Error).message || error || "准备 OpenCode 脚本宿主失败");
    scriptError.value = message;
    ElMessage.error(message);
  } finally { scriptHostPreparing.value = false; }
}

const scriptMarketCards = computed(() => {
  const query = keyword.value.trim().toLowerCase();
  return scriptCatalog.value.filter(entry => !entry.installed || entry.updateAvailable)
    .filter(entry => !query || [entry.name, entry.label, entry.source, entry.summary?.description, entry.summary?.zh, entry.summary?.en, ...(entry.providers || [])].some(value => String(value || "").toLowerCase().includes(query)));
});

/** 首屏/刷新历史；失败保留已有列表，重试时重新读取首屏。 */
async function loadHistory() {
  if (historyLoading.value) return;
  historyRetryMode.value = "refresh";
  historyLoading.value = true;
  historyError.value = "";
  try {
    const result = await api.pluginMarketHistory(historyLimit, 0);
    if (!result.ok) throw new Error(result.message || "读取插件操作历史失败");
    const rows = Array.isArray(result.entries) ? result.entries : [];
    history.value = rows;
    historyCursor.value = rows.length;
    historyTotal.value = Number(result.total) || 0;
  } catch (error) {
    historyError.value = String((error as Error).message || error || "读取插件操作历史失败");
  } finally {
    historyLoading.value = false;
  }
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

/* ============ 一键授权安装 ============ */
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
      ElMessage.error(r.message || failed.map((row) => row.message || "失败").join("；") || "安装失败");
      await Promise.all([refreshInstalled(), loadCatalog()]);
      return;
    }
    const applied = rows.find((row) => row.id === id && row.ok);
    if (!applied) {
      ElMessage.warning(failed.length
        ? failed.map((row) => `${row.id}: ${row.message || "失败"}`).join("；")
        : "安装服务未返回该插件的成功结果，请刷新列表确认状态");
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
        ElMessage.warning(`已安装，但授权失败：${a.message || "请到插件设置页处理"}`);
        await Promise.all([refreshInstalled(), loadCatalog()]);
        return;
      }
      if (a.authorized === false) {
        ElMessage.warning("已安装，但授权不完整；请到插件设置页核对权限和渠道");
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
    await Promise.all([refreshInstalled(), loadCatalog()]);
    await app.refreshPlugins();
  } catch (error) {
    ElMessage.error(String((error as Error).message || error));
  } finally {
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

/* ============ 一键卸载 ============ */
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
  busy.value = p.id;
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

async function onInstallScript(entry: api.ScriptPluginEntry) {
  if (busy.value) return;
  const updating = entry.installed === true;
  try {
    await ElMessageBox.confirm(
      `目录将此包标注为「${entry.publisher || "第三方"}」。该标注不是代码签名验证。${updating ? `将 ${entry.name} 从 ${entry.installedVersion || "当前版本"} 更新到 ${entry.version || "最新版本"}` : `安装 ${entry.name}`} 后，脚本将在当前用户权限下运行并可访问网络。如首次使用，会先安装并启用 AgentHub 官方签名脚本宿主。只安装你信任的来源。继续？`,
      updating ? "更新脚本插件" : "安装脚本插件", { type: "warning", confirmButtonText: updating ? "确认更新" : "信任并安装", cancelButtonText: "取消" },
    );
  } catch { return; }
  busy.value = "script-" + entry.name;
  try {
    await ensureScriptHost();
    const result = await api.scriptPluginInstall({ name: entry.name, source: entry.source || "magpie:" + entry.name, selector: entry.selector || entry.version, providers: entry.providers || [] });
    if (!result.ok) throw new Error(result.message || "脚本插件安装失败");
    if (result.hostRestartFailed) ElMessage.warning(result.warning || "脚本插件已安装，但宿主未能重启");
    else ElMessage.success(result.warning || (updating ? "脚本插件已更新，宿主已重新加载" : "脚本插件已安装，宿主已重新加载"));
    await Promise.all([refreshScriptPackages(), app.refreshPlugins()]);
    // 宿主重启后目录缓存为空，目录刷新放到后台，不阻塞安装按钮收尾。
    void loadScriptCatalog(false);
  } catch (error) { ElMessage.error(String((error as Error).message || error)); }
  finally { busy.value = ""; }
}

async function onUninstallScript(pkg: api.ScriptPluginEntry) {
  if (busy.value) return;
  try {
    await ElMessageBox.confirm(`卸载 ${pkg.name} 会从渠道列表移除它；包文件暂时保留以便回滚。继续？`, "卸载脚本插件", {
      type: "warning", confirmButtonText: "卸载", cancelButtonText: "取消",
    });
  } catch { return; }
  busy.value = "script-" + pkg.name;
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
  busy.value = "script-" + pkg.name;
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

async function onScriptLogin(channel: string, packageName = "") {
  if (busy.value) return;
  busy.value = "login-" + channel;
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
  busy.value = action + "-" + channel;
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
  busy.value = action + "-" + channel;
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
  refreshInstalled();
  refreshScriptPackages();
  loadCatalog();
  offUpdate = api.onUpdateEvent((payload: unknown) => {
    const ev = payload as { event?: string; status?: api.PluginUpdateStatus };
    if (ev?.event === "plugin-update" && ev.status) updateEvent.value = ev.status;
  });
});
onBeforeUnmount(() => { offUpdate?.(); });

watch([activeSource, keyword], (_value, _oldValue, onCleanup) => {
  if (!isScriptSource.value) return;
  const timer = setTimeout(() => loadScriptCatalog(), 350);
  onCleanup(() => clearTimeout(timer));
});
</script>

<template>
  <div class="plugin-market">
    <!-- 顶栏：左 tabs 切换，右搜索 + 源选择（仅市场 tab 显示操作区） -->
    <div class="pm-header">
      <div class="pm-tabs">
        <button class="pm-tab" :class="{ active: activeTab === 'market' }" @click="switchTab('market')">市场</button>
        <button class="pm-tab" :class="{ active: activeTab === 'installed' }" @click="switchTab('installed')">已安装</button>
        <button class="pm-tab" :class="{ active: activeTab === 'history' }" @click="switchTab('history')">历史</button>
      </div>

      <div v-show="activeTab === 'market'" class="pm-toolbar">
        <div class="pm-search">
          <i class="ph ph-magnifying-glass"></i>
          <input v-model="keyword" type="text" placeholder="搜索插件" />
        </div>
        <div class="pm-select">
          <i class="ph ph-globe-hemisphere-west"></i>
          <select v-model="activeSource">
            <option v-for="s in sources" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </div>
      </div>
    </div>

    <div v-if="installProgress" class="pm-install-progress" role="status">
      <i class="ph ph-spinner-gap is-spinning"></i>
      <span>{{ installProgress }}</span>
    </div>

    <!-- ============ 市场 tab ============ -->
    <div v-show="activeTab === 'market'" class="pm-body">
      <template v-if="!isScriptSource">
      <div v-if="catalogLoading && !marketCards.length" class="pm-empty">正在加载目录…</div>
      <div v-else-if="catalogError && !catalog.length" class="pm-catalog-error" role="alert">
        <span>{{ catalogError }}</span>
        <button class="btn btn-ghost pm-btn" :disabled="catalogLoading" @click="loadCatalog(true)">重试</button>
      </div>
      <div v-if="catalogError && catalog.length" class="pm-catalog-error" role="status">
        目录暂不可达，正在显示上次缓存。{{ catalogError }}
        <button class="btn btn-ghost pm-btn" :disabled="catalogLoading" @click="loadCatalog(true)">重试</button>
      </div>
      <div v-if="marketCards.length" class="pm-grid">
        <div v-for="c in marketCards" :key="'m-' + c.id" class="pm-card" :class="{ 'is-broken': !c.supported }">
          <div class="pm-card-head">
            <div class="pm-icon">
              <img v-if="safeIconUrl(c.icon)" :src="safeIconUrl(c.icon)" alt="" loading="lazy" @error="($event.target as HTMLImageElement).remove()" />
              <i v-else class="ph ph-puzzle-piece"></i>
            </div>
            <div class="pm-card-text">
              <div class="pm-name-row">
                <span class="pm-name">{{ c.name }}</span>
                <span class="pm-ver">v{{ c.version }}</span>
              </div>
              <div class="pm-sub">{{ c.author || (c.source === 'community' ? "社区" : "官方") }} · {{ c.category || "插件" }}</div>
            </div>
          </div>
          <div v-if="c.description" class="pm-description">{{ c.description }}</div>
          <div class="pm-card-foot">
            <button
              class="btn btn-cta pm-btn"
              :disabled="!c.installable || !!busy"
              @click="onInstallOne(c.id)"
            >
              {{ busy === 'apply-' + c.id ? "安装中…" : "安装" }}
            </button>
          </div>
        </div>
      </div>
      <div v-if="!catalogLoading && !catalogError && !marketCards.length" class="pm-empty">未找到匹配的插件</div>
      </template>
      <template v-else>
        <div v-if="scriptLoading && !scriptMarketCards.length" class="pm-empty">正在读取脚本插件目录…</div>
        <div v-if="scriptError" class="pm-catalog-error" role="alert">
          <span>{{ scriptError }}</span>
          <button v-if="scriptHostMissing" class="btn btn-ghost pm-btn" :disabled="scriptHostPreparing || !!busy" @click="prepareScriptHost">{{ scriptHostPreparing ? "准备中…" : "安装并启用官方脚本宿主" }}</button>
          <button class="btn btn-ghost pm-btn" :disabled="scriptLoading" @click="loadScriptCatalog(true)">重试</button>
        </div>
        <div v-if="scriptMarketCards.length" class="pm-grid">
          <div v-for="entry in scriptMarketCards" :key="'s-' + entry.name" class="pm-card">
            <div class="pm-card-head">
              <div class="pm-icon"><i class="ph ph-code-block"></i></div>
              <div class="pm-card-text">
                <div class="pm-name-row"><span class="pm-name">{{ entry.label || entry.name }}</span><span class="pm-ver">v{{ entry.version || "latest" }}</span></div>
                <div class="pm-sub">目录标注：{{ entry.publisher || "第三方" }} · {{ entry.source }}</div>
              </div>
            </div>
            <div v-if="entry.installable === false" class="pm-description">{{ entry.unavailableReason || "此条目暂不可安装" }}</div>
            <div v-if="entry.updateAvailable" class="pm-description">已安装 v{{ entry.installedVersion }}，可更新</div>
            <div v-if="entry.summary?.description || entry.summary?.zh || entry.summary?.en" class="pm-description">
              {{ entry.summary.description || entry.summary.zh || entry.summary.en }}
            </div>
            <div v-if="entry.providers?.length" class="pm-description">渠道：{{ entry.providers.join("、") }}</div>
            <div class="pm-card-foot">
              <button class="btn btn-cta pm-btn" :disabled="!!busy || entry.installable === false" @click="onInstallScript(entry)">{{ entry.installable === false ? "暂不可安装" : busy === 'script-' + entry.name ? (entry.updateAvailable ? "更新中…" : "安装中…") : (entry.updateAvailable ? "更新" : "信任并安装") }}</button>
            </div>
          </div>
        </div>
        <div v-if="!scriptLoading && !scriptError && !scriptMarketCards.length" class="pm-empty">{{ keyword.trim() ? "没有匹配的脚本插件" : "输入名称搜索 npm 或 GitHub 插件" }}</div>
      </template>
    </div>

    <!-- ============ 已安装 tab ============ -->
    <div v-show="activeTab === 'installed'" class="pm-body">
      <div v-if="installedError" class="pm-catalog-error" role="alert">
        <span>插件状态暂不可用：{{ installedError }}</span>
        <button class="btn btn-ghost pm-btn" :disabled="!!busy" @click="refreshInstalled">重试</button>
      </div>
      <div v-if="scriptHostUnavailable" class="pm-host-hint" role="status">
        <span>安装、授权并启用 OpenCode 脚本宿主后，可在此管理 Magpie / OpenCode 脚本包；首次安装脚本插件时也会自动准备宿主。</span>
        <button class="btn btn-ghost pm-btn" :disabled="scriptHostPreparing || !!busy" @click="prepareScriptHost">{{ scriptHostPreparing ? "准备中…" : "安装并启用宿主" }}</button>
      </div>
      <div v-if="scriptPackagesError" class="pm-catalog-error" role="alert">
        <span>脚本包状态暂不可用：{{ scriptPackagesError }}</span>
        <button class="btn btn-ghost pm-btn" :disabled="!!busy" @click="refreshScriptPackages">重试</button>
      </div>
      <div v-if="installedCards.length" class="pm-grid">
        <div
          v-for="p in installedCards"
          :key="'i-' + p.id"
          class="pm-card"
          :class="{ 'is-off': !p.enabled }"
        >
          <div class="pm-card-head">
            <div class="pm-icon"><i class="ph ph-puzzle-piece"></i></div>
            <div class="pm-card-text">
              <div class="pm-name-row">
                <span class="pm-name">{{ p.name }}</span>
                <span class="pm-ver">v{{ p.version }}</span>
              </div>
              <div class="pm-sub">
                <span class="pm-dot" :class="{ running: p.running, warn: p.invalid || !p.compatible }"></span>
                {{ p.running ? "运行中" : p.enabled ? "已启用" : "已停用" }}
              </div>
            </div>
          </div>
          <div class="pm-card-foot">
            <button v-if="p.ui" class="btn btn-ghost pm-btn" :disabled="!!installedError || busy === 'open-' + p.id" @click="onOpen(p)">打开</button>
            <button v-if="!p.invalid" class="btn btn-ghost pm-btn" :disabled="!!installedError || !!busy" @click="onTogglePlugin(p)">
              {{ busy === 'toggle-' + p.id ? (p.enabled ? "停用中…" : "启用中…") : (p.enabled ? "停用" : "启用") }}
            </button>
            <button
              v-if="!p.invalid && (catalogById.get(p.id)?.updatable || catalogById.get(p.id)?.repairable)"
              class="btn btn-ghost pm-btn"
              :disabled="!!installedError || !!busy"
              @click="onInstallOne(p.id)"
            >
              {{ busy === 'apply-' + p.id ? "更新中…" : (catalogById.get(p.id)?.repairable ? "修复" : "更新") }}
            </button>
            <button class="btn btn-ghost pm-btn danger" :disabled="!!installedError || busy === p.id" @click="onUninstall(p)">
              {{ busy === p.id ? "卸载中…" : "卸载" }}
            </button>
          </div>
        </div>
      </div>
      <div v-else-if="!scriptPackages.length && !scriptPackagesError && !installedError" class="pm-empty">尚未安装任何插件</div>
      <div v-if="scriptPackages.length" class="pm-grid pm-script-installed">
        <div v-for="pkg in scriptPackages" :key="'sp-' + pkg.id" class="pm-card" :class="{ 'is-off': pkg.enabled === false }">
          <div class="pm-card-head"><div class="pm-icon"><i class="ph ph-code-block"></i></div><div class="pm-card-text">
            <div class="pm-name-row"><span class="pm-name">{{ pkg.name }}</span><span class="pm-ver">v{{ pkg.version }}</span></div>
            <div class="pm-sub">
              <span class="pm-dot" :class="{ running: pkg.runtimeLoaded, warn: pkg.runtimeStatus === 'failed' || pkg.runtimeStatus === 'capacity' }"></span>
              {{ (pkg.providers || []).join("、") || "渠道加载中" }} · {{ pkg.runtimeStatus === "disabled" ? "已停用" : pkg.runtimeStatus === "capacity" ? "超过宿主并发包数上限" : pkg.runtimeStatus === "failed" ? "加载失败" : pkg.runtimeLoaded ? "运行中" : "等待宿主加载" }}
            </div>
          </div></div>
          <div class="pm-card-foot">
            <button class="btn btn-ghost pm-btn" :disabled="!!busy || !!scriptPackagesError" :aria-label="`${pkg.enabled === false ? '启用' : pkg.runtimeStatus === 'failed' ? '重试加载' : '停用'} ${pkg.name}`" @click="onToggleScript(pkg)">
              {{ busy === 'script-' + pkg.name ? (pkg.enabled === false ? "启用中…" : pkg.runtimeStatus === 'failed' ? "重试中…" : "停用中…") : (pkg.enabled === false ? "启用" : pkg.runtimeStatus === 'failed' ? "重试加载" : "停用") }}
            </button>
            <button v-for="channel in pkg.providers || []" :key="'login-' + channel" class="btn btn-ghost pm-btn" :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false" @click="onScriptLogin(channel, pkg.name)">{{ busy === 'login-' + channel ? "登录中…" : `登录 ${channel}` }}</button>
            <button v-for="channel in pkg.providers || []" :key="'usage-' + channel" class="btn btn-ghost pm-btn" :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false" @click="onScriptAccountAction(channel, 'usage', pkg.name)">{{ busy === 'usage-' + channel ? "查询中…" : `额度 ${channel}` }}</button>
            <button v-for="channel in pkg.providers || []" :key="'checkin-' + channel" class="btn btn-ghost pm-btn" :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false" @click="onScriptAccountAction(channel, 'checkin', pkg.name)">{{ busy === 'checkin-' + channel ? "签到中…" : `签到 ${channel}` }}</button>
            <button v-for="channel in pkg.providers || []" :key="'claim-' + channel" class="btn btn-ghost pm-btn" :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false" @click="onScriptClaimAction(channel, 'claim', pkg.name)">{{ busy === 'claim-' + channel ? "领取中…" : `领取 ${channel}` }}</button>
            <button v-for="channel in pkg.providers || []" :key="'claim-status-' + channel" class="btn btn-ghost pm-btn" :disabled="!!busy || !!scriptPackagesError || pkg.enabled === false || pkg.runtimeLoaded === false" @click="onScriptClaimAction(channel, 'claimStatus', pkg.name)">{{ busy === 'claimStatus-' + channel ? "查询中…" : `领取状态 ${channel}` }}</button>
            <button class="btn btn-ghost pm-btn danger" :disabled="!!busy || !!scriptPackagesError" @click="onUninstallScript(pkg)">{{ busy === 'script-' + pkg.name ? "卸载中…" : "卸载" }}</button>
          </div>
        </div>
      </div>
    </div>

    <!-- ============ 历史 tab ============ -->
    <div v-show="activeTab === 'history'" class="pm-body">
      <div class="pm-history-tools">
        <span class="pm-history-count">共 {{ historyTotal }} 条操作</span>
        <button class="btn btn-ghost pm-btn" :disabled="historyLoading" @click="loadHistory">
          {{ historyLoading ? "刷新中…" : "刷新" }}
        </button>
      </div>
      <div v-if="historyError" class="pm-history-error" role="alert">
        <span>{{ historyError }}</span>
        <button class="btn btn-ghost pm-btn" :disabled="historyLoading" @click="retryHistory">重试</button>
      </div>
      <div v-if="historyLoading && !history.length" class="pm-empty">正在读取历史…</div>
      <div v-else-if="!history.length && !historyError" class="pm-empty">暂无安装历史记录</div>
      <div v-else-if="history.length" class="pm-history-list">
        <div v-for="(entry, index) in history" :key="`${entry.ts}-${entry.op}-${index}`" class="pm-history-row">
          <span class="pm-dot" :class="{ warn: entry.level === 'error' || entry.level === 'warn', running: entry.level === 'info' }"></span>
          <div class="pm-history-main">
            <div class="pm-history-title"><span class="pm-history-action">{{ historyAction(entry.op) }}</span><span>{{ entry.message || "插件操作" }}</span></div>
            <div class="pm-history-meta">
              <span v-if="entry.target">{{ entry.target }}</span>
              <span>{{ formatDateTime(entry.ts, true) }} · {{ timeAgo(entry.ts) }}</span>
            </div>
          </div>
        </div>
        <button v-if="historyCursor < historyTotal" class="btn btn-ghost pm-history-more" :disabled="historyLoading" @click="historyMore">
          {{ historyLoading ? "加载中…" : "加载更多" }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 容器：填满父容器高度，正文区可滚动 */
.plugin-market {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  color: var(--text);
}

/* ---- 顶栏：tabs 在左，搜索 + 源选择在右；上下留白足 ---- */
.pm-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 4px 2px 14px;
}
.pm-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.pm-tab {
  position: relative;
  height: var(--ctl-h, 34px);
  padding: 0 4px;
  margin-right: 12px;
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 13px;
  font-weight: 550;
  font-family: var(--font-ui);
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.15s;
}
.pm-tab::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: -6px;
  height: 2px;
  border-radius: var(--r-pill);
  background: transparent;
  transition: background 0.15s;
}
.pm-tab:hover {
  color: var(--text);
}
.pm-tab.active {
  color: var(--accent-strong);
}
.pm-tab.active::after {
  background: var(--accent-strong);
}
.pm-tab:focus-visible {
  outline: 2px solid var(--accent-line);
  outline-offset: 2px;
}

/* ---- 工具区：搜索框 + 源选择器 ---- */
.pm-toolbar {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.pm-search,
.pm-select {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: var(--ctl-h, 34px);
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-ctl);
  background: var(--bg-soft);
  color: var(--text-3);
  transition: border-color 0.15s;
}
.pm-search:focus-within,
.pm-select:focus-within {
  border-color: var(--accent-line);
}
.pm-search .ph,
.pm-select .ph {
  font-size: 14px;
  flex-shrink: 0;
}
.pm-search input {
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  font-family: var(--font-ui);
  width: 130px;
}
.pm-search input::placeholder {
  color: var(--text-3);
}
.pm-select select {
  border: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  font-family: var(--font-ui);
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
  padding-right: 2px;
}
.pm-select select option {
  background: var(--bg, #0a0c0f);
  color: var(--text);
}

/* ---- 正文：可滚动区域 ---- */
.pm-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 2px;
}

/* ---- 卡片网格：CSS Grid，响应式 2–3 列，留白足 ---- */
.pm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}
.pm-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 15px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--bg-soft);
  transition: border-color 0.18s ease, box-shadow 0.18s ease, transform 0.18s ease;
}
.pm-card:hover {
  border-color: var(--line-strong);
  box-shadow: 0 6px 18px -10px rgba(0, 0, 0, 0.5);
  transform: translateY(-1px);
}
.pm-card.is-off {
  opacity: 0.78;
}
.pm-card.is-broken {
  border-color: rgba(242, 109, 109, 0.32);
}

.pm-card-head {
  display: flex;
  align-items: flex-start;
  gap: 11px;
}
.pm-icon {
  width: 34px;
  height: 34px;
  flex-shrink: 0;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.05);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-2);
  font-size: 18px;
}
.pm-icon img {
  width: 100%;
  height: 100%;
  border-radius: inherit;
  object-fit: cover;
}
.pm-card-text {
  flex: 1;
  min-width: 0;
}
.pm-name-row {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.pm-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
}
.pm-ver {
  font-size: 10.5px;
  color: var(--text-3);
  background: rgba(255, 255, 255, 0.06);
  padding: 1px 6px;
  border-radius: var(--r-pill);
}
.pm-sub {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--text-3);
  display: flex;
  align-items: center;
  gap: 6px;
}
.pm-description {
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.pm-catalog-error {
  grid-column: 1 / -1;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--warn);
  border-radius: var(--r-ctl);
  color: var(--text-2);
  font-size: 12px;
}
.pm-install-progress {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  margin-bottom: 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-ctl);
  color: var(--text-2);
  font-size: 12px;
}
.pm-host-hint {
  grid-column: 1 / -1;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r-ctl);
  color: var(--text-2);
  font-size: 12px;
}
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
.pm-dot.warn {
  background: var(--warn);
}

.pm-card-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: auto;
  padding-top: 11px;
  border-top: 1px solid var(--line);
}
.pm-btn {
  height: 26px;
  padding: 0 12px;
  font-size: 11.5px;
}
.pm-btn.danger {
  color: var(--danger);
}
.pm-btn.danger:hover:not(:disabled) {
  background: var(--danger-dim);
  border-color: var(--danger);
}

/* ---- 空态 ---- */
.pm-empty {
  padding: 40px 0;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-3);
}
.pm-history-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 2px 10px;
}
.pm-history-count,
.pm-history-meta {
  color: var(--text-3);
  font-size: 11px;
}
.pm-history-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  margin-bottom: 10px;
  border: 1px solid var(--danger);
  border-radius: var(--r-ctl);
  color: var(--danger);
  font-size: 12px;
}
.pm-history-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.pm-history-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 10px;
  border-bottom: 1px solid var(--line);
}
.pm-history-row > .pm-dot { margin-top: 5px; }
.pm-history-main { min-width: 0; flex: 1; }
.pm-history-title {
  display: flex;
  gap: 8px;
  color: var(--text);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.pm-history-action { flex: none; color: var(--accent-strong); }
.pm-history-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
}
.pm-history-more { display: block; margin: 12px auto 0; }
</style>
