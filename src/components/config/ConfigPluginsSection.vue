<!--
  ============================================================
   作者：沐晖
   日期：2026-10-24
   版权声明：本代码归沐晖所有。
     · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
     · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
     此注释为版权与授权声明，禁止删除。
  ============================================================
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElMessageBox } from "element-plus";
import { toast as ElMessage } from "../../utils/toast";
import { useAppStore } from "../../stores/app";
import { isWebTransport } from "../../api/caps";
import { timeAgo } from "../../composables/useFormat";
import * as api from "../../api/ipc";
import PluginMarketSection from "./PluginMarketSection.vue";
import PluginDevGuide from "./PluginDevGuide.vue";

const app = useAppStore();
const webMode = isWebTransport();
const items = ref<api.PluginInfo[]>([]);
const busy = ref("");
const executionSources = ref<api.LocalgwExecutionService[]>([]);
const sourceError = ref("");
const updateStatus = ref<api.PluginUpdateStatus | null>(null);
const sourceDialog = ref<{ open: boolean; plugin: api.PluginInfo | null }>({ open: false, plugin: null });
const sourceBusy = ref("");
/** 嵌入的市场组件：用于「已安装」页头的刷新按钮与总览页直达「修改配置」 */
const marketRef = ref<{
  refreshInstalledView?: () => void;
  openScriptConfigByName?: (name: string) => Promise<void>;
} | null>(null);
/** 「插件总览」的脚本插件摘要：只读列表用于统计与入口，完整管理仍集中在「已安装」页。
 *  宿主未安装/未就绪不算错误，仅在摘要区显示准备提示。 */
const scriptPackages = ref<api.ScriptPluginEntry[]>([]);
const scriptSummaryLoading = ref(false);
const scriptSummaryError = ref("");
/** 第七板块顶部主 tab：与 MODULES.plugins 的五个页面一一对应，由顶栏 PageTabs 切换 */
type PluginTopTab = "manage" | "market" | "installed" | "history" | "guide";
const props = defineProps<{ page?: string }>();
const activeTopTab = computed<PluginTopTab>(() => {
  const page = props.page || app.activePage;
  return page === "market" || page === "installed" || page === "history" || page === "guide" ? page : "manage";
});

/** 每个页面的页头标题与副标题：让「看状态 → 找插件 → 管插件 → 查记录 → 读说明」的页面分类在页内也可见 */
const PAGE_HEADS: Record<PluginTopTab, { title: string; sub: string }> = {
  manage: {
    title: "插件总览",
    sub: "查看内置插件与 Magpie 脚本插件的运行状态与官方插件更新策略；发现与安装去「插件市场」，更新 / 重装修复、配置、渠道与授权在「已安装」页。",
  },
  market: {
    title: "插件市场",
    sub: "从 Magpie 插件、社区目录、npm、GitHub 或 AgentHub 内置插件目录中发现并安装插件；已安装插件可查看详情或按原来源更新。",
  },
  installed: {
    title: "已安装插件",
    sub: "集中管理已安装的脚本插件与内置插件：修改配置、插件参数（options）与渠道声明，单渠道启停、登录凭据、检查更新、重装 / 修复、启停与卸载。",
  },
  history: {
    title: "操作历史",
    sub: "查看安装、更新、重装 / 修复、启停、单渠道启停、配置修改、授权与脚本渠道登录等操作的脱敏记录。",
  },
  guide: {
    title: "使用说明",
    sub: "插件格式与协议、可安装来源、数量限制、修改已安装插件与常见报错处理。",
  },
};
const pageHead = computed(() => PAGE_HEADS[activeTopTab.value]);
function goPage(page: "list" | "market" | "installed" | "history" | "guide") {
  app.setPage(page);
}
/** 页头刷新：总览刷新全部摘要；已安装页刷新脚本包、内置插件与脚本目录 */
async function refreshCurrentPage() {
  if (activeTopTab.value === "installed") {
    marketRef.value?.refreshInstalledView?.();
    await refresh();
    return;
  }
  await refreshAll();
}
/** 总览页脚本行的「修改配置」：切到已安装页并直接打开该脚本包的修改配置弹窗 */
function modifyScript(pkg: api.ScriptPluginEntry) {
  const name = pkg.name;
  goPage("installed");
  let attempts = 0;
  const tryOpen = () => {
    if (marketRef.value?.openScriptConfigByName) {
      void marketRef.value.openScriptConfigByName(name);
      return;
    }
    if (attempts++ < 25) window.setTimeout(tryOpen, 120);
  };
  window.setTimeout(tryOpen, 0);
}

/** 市场组件首次进入才挂载，之后 v-show 保活（保留搜索词、分页与滚动位置） */
const marketMounted = ref(false);
const marketTab = computed<"market" | "installed" | "history">(() =>
  activeTopTab.value === "installed" || activeTopTab.value === "history" ? activeTopTab.value : "market");
function switchTopTab(tab: PluginTopTab) {
  app.setPage(tab === "manage" ? "list" : tab);
}
function onMarketTabUpdate(tab: "market" | "installed" | "history") {
  app.setPage(tab);
}
watch(activeTopTab, (tab) => {
  if (tab === "market" || tab === "installed" || tab === "history") marketMounted.value = true;
  // 脚本插件的安装/启停发生在市场与已安装页：切回总览时补一次统计，不依赖父组件事件
  if (tab === "manage") void loadScriptSummary();
}, { immediate: true });

/** 官方插件全量目录（未安装项也含，用于灰显 + 逐条「安装」） */
const catalog = ref<api.PluginCatalogEntry[]>([]);
const catalogLoading = ref(false);
const catalogError = ref("");
/** 目录里、但本机未安装的官方插件 → 总览页的「官方插件 · 未安装」推荐区 */
const availableCards = computed(() => catalog.value.filter((c) => !c.installed));

/** 自动维护开关 */
const pluginAuto = computed(() => app.config.plugins || { autoUpdate: true, autoDownload: true, feedUrl: "" });

async function onToggleAuto(field: "autoUpdate" | "autoDownload") {
  if (!app.config.plugins) app.config.plugins = { autoUpdate: true, autoDownload: true, feedUrl: "" };
  app.config.plugins[field] = !app.config.plugins[field];
  const r = await app.save();
  if (r && r.ok === false) ElMessage.error(r.message || "保存失败");
}

async function loadUpdateStatus() {
  try {
    const r = await api.pluginUpdateStatus();
    if (r.ok) updateStatus.value = r.status || null;
  } catch {
    /* 忽略未就绪错误 */
  }
}

function formatProgressBytes(bytes: number) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}MB`;
  if (value >= 1024) return `${Math.round(value / 1024)}KB`;
  return `${value}B`;
}

const applyProgressText = computed(() => {
  const status = updateStatus.value;
  const current = status?.current;
  if (!status || !current) return "";
  if (status.state === "downloading") {
    const received = Number(current.receivedBytes) || 0;
    const total = Number(current.totalBytes) || 0;
    if (total > 0) return `正在下载 ${current.id} ${Math.min(100, Math.round((received / total) * 100))}%（${formatProgressBytes(received)} / ${formatProgressBytes(total)}）`;
    if (received > 0) return `正在下载 ${current.id}（已接收 ${formatProgressBytes(received)}）`;
    return `正在连接更新源下载 ${current.id}…`;
  }
  if (status.state === "installing") return `下载完成，正在校验并安装 ${current.id}…`;
  return "";
});

async function onCheckUpdate() {
  if (busy.value) return;
  busy.value = "check-update";
  try {
    const r = await api.pluginUpdateCheck();
    if (!r.ok) {
      ElMessage.error(r.message || "检查更新失败");
      return;
    }
    updateStatus.value = r.status || null;
    await loadCatalog();   // 检查已刷新清单缓存，目录随之更新（不再二次打网络）
    const count = r.status?.available?.length || 0;
    if (count) ElMessage.success(`发现 ${count} 个官方插件可安装或更新`);
    else ElMessage.info("所有官方插件已是最新版本");
  } catch (error) {
    ElMessage.error(String((error as Error).message || error));
  } finally {
    busy.value = "";
  }
}

async function onApplyUpdate() {
  if (busy.value) return;
  busy.value = "apply-update";
  try {
    const r = await api.pluginUpdateApply();
    const rows = Array.isArray(r.results) ? r.results : [];
    const failed = rows.filter((row) => !row.ok);
    if (!r.ok) {
      ElMessage.error(r.message || failed.map((row) => `${row.id}: ${row.message || "失败"}`).join("；") || "更新失败");
      await refresh();
      await app.refreshPlugins();
      await loadUpdateStatus();
      await loadCatalog();
      return;
    }
    const done = rows.filter((row) => row.ok);
    if (done.length) ElMessage.success(`已安装 / 更新 ${done.length} 个插件`);
    if (failed.length) ElMessage.warning(failed.map((row) => `${row.id}: ${row.message}`).join("；"));
    await refresh();
    await app.refreshPlugins();
    await loadUpdateStatus();
    await loadCatalog();
  } catch (error) {
    ElMessage.error(String((error as Error).message || error));
  } finally {
    busy.value = "";
  }
}

/** 拉取官方插件全量目录；force 绕缓存重拉。失败时回退到上次缓存（后端已处理），仅记错误。 */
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

/** 逐条在线安装 / 更新：点击即从线上拉对应插件包，不弹文件框、不受自动下载开关限制。 */
async function onInstallOne(id: string) {
  if (busy.value) return;
  busy.value = "apply-" + id;
  try {
    const r = await api.pluginUpdateApply([id]);
    const rows = Array.isArray(r.results) ? r.results : [];
    const failed = rows.filter((row) => !row.ok);
    if (!r.ok) {
      ElMessage.error(r.message || failed.map((row) => row.message || "失败").join("；") || "安装失败");
      await refresh();
      await app.refreshPlugins();
      await loadUpdateStatus();
      await loadCatalog();
      return;
    }
    const done = rows.filter((row) => row.ok);
    if (done.length) ElMessage.success(`已安装 / 更新 ${done.length} 个插件`);
    if (failed.length) ElMessage.warning(failed.map((row) => `${row.id}: ${row.message || "失败"}`).join("；"));
    await refresh();
    await app.refreshPlugins();
    await loadUpdateStatus();
    await loadCatalog();
  } catch (error) {
    ElMessage.error(String((error as Error).message || error));
  } finally {
    busy.value = "";
  }
}

/** 已安装的内置插件里，可更新 / 待修复的数量（更新中心的补充统计，不含官方未安装项） */
const updatableBuiltinCount = computed(() => catalog.value.filter((c) => c.installed && (c.updatable || c.repairable)).length);

const managed = computed(() => items.value.filter((p) => p.bridgeKinds && p.bridgeKinds.length));

/** 脚本插件摘要（只读）：只用于总览统计与入口，完整管理在「已安装」页；失败不弹窗。 */
async function loadScriptSummary() {
  scriptSummaryLoading.value = true;
  try {
    const result = await api.scriptPluginList();
    if (!result.ok) {
      scriptSummaryError.value = String(result.message || "读取脚本插件失败");
      return;
    }
    scriptPackages.value = Array.isArray(result.packages) ? result.packages : [];
    scriptSummaryError.value = "";
  } catch (error) {
    scriptSummaryError.value = String((error as Error).message || error);
  } finally {
    scriptSummaryLoading.value = false;
  }
}

/** 总览统计：内置插件与脚本插件一起算，异常项单独计数；可更新只统计内置插件（脚本更新在已安装页）。 */
const installedBuiltinCount = computed(() => items.value.filter((p) => p.installed || p.invalid).length);
const builtinRunningCount = computed(() => items.value.filter((p) => p.running && !p.invalid && p.compatible).length);
const scriptRunningCount = computed(() => scriptPackages.value.filter((p) => p.runtimeLoaded && p.enabled !== false).length);
const installedOverviewCount = computed(() => installedBuiltinCount.value + scriptPackages.value.length);
const runningOverviewCount = computed(() => builtinRunningCount.value + scriptRunningCount.value);
const problemOverviewCount = computed(() =>
  items.value.filter((p) => p.invalid || !p.compatible || (p.enabled && !!p.lastError)).length
  + scriptPackages.value.filter((p) => p.enabled !== false && (p.runtimeStatus === "failed" || p.runtimeStatus === "capacity")).length);

async function refresh() {
  try {
    const list = await api.pluginList();
    items.value = Array.isArray(list) ? list : [];
  } catch {
    items.value = [];
  }
  try {
    const result = await api.localgwProvidersList();
    if (!result.ok) throw new Error(result.message || "读取执行来源失败");
    executionSources.value = result.services || [];
    sourceError.value = "";
  } catch (error) {
    sourceError.value = String((error as Error).message || error);
  }
  // 同步侧栏「外置插件」卡片与概况：桌面形态本页是独立板块，App 启动时拉的快照可能早于宿主就绪
  void app.refreshPlugins();
}

// 侧栏/概况会在插件宿主启动期间自动补拉（app.refreshPlugins）；本页卡片同源跟随，
// 避免页面恢复在首屏时卡片停在「已启用 · 等待启动」
watch(() => app.plugins, (list) => {
  if (Array.isArray(list) && list.length) items.value = list;
});

async function onInstall() {
  if (busy.value) return;
  busy.value = "install";
  try {
    const r = await api.pluginInstall();
    if (!r || r.canceled) return;
    if (!r.ok) {
      ElMessage.error(r.message || "安装失败");
      return;
    }
    const done = r.updated ? `已更新到 v${r.version}` : `已安装 v${r.version}`;
    const extras: string[] = [];
    if (r.autoEnabled) extras.push("已自动启用");
    if (r.autoBound?.bound) extras.push(`已固定 ${r.autoBound.bound} 个渠道`);
    ElMessage.success(extras.length ? `${done}，${extras.join("，")}` : done);
    if (r.warning) ElMessage.warning(r.warning);
    await refresh();
    await app.refreshPlugins();
    await loadCatalog();   // 本地包可能正装着目录里的官方插件，灰显态随之收敛
    if (!r.autoEnabled) await autoEnable(r.id);
  } finally {
    busy.value = "";
  }
}

/** 顶栏「刷新」：已安装列表 + 可更新态 + 官方目录一起重拉 */
async function refreshAll() {
  await Promise.all([refresh(), loadUpdateStatus(), loadCatalog(true)]);
}

async function autoEnable(id?: string) {
  const p = id ? items.value.find((x) => x.id === id) : undefined;
  if (!p || p.invalid || !p.compatible || p.enabled) return;
  if (p.schema === 2 && !p.authorized) {
    const a = await api.pluginAuthorize(p.id, p.requiredPermissions || [], p.channels || []);
    if (!a.ok) {
      ElMessage.warning(a.message || "自动授权失败");
      return;
    }
  }
  const t = await api.pluginToggle(p.id, true);
  if (!t.ok) {
    ElMessage.warning(t.message || "自动启用失败");
    return;
  }
  await refresh();
  await app.refreshPlugins();
}

async function onSetEnabled(p: api.PluginInfo, enabled: boolean) {
  if (busy.value || !p.compatible) return;
  busy.value = p.id;
  try {
    if (enabled && p.schema === 2 && !p.authorized) {
      const a = await api.pluginAuthorize(p.id, p.requiredPermissions || [], p.channels || []);
      if (!a.ok) {
        ElMessage.error(a.message || "授权失败");
        return;
      }
    }
    const r = await api.pluginToggle(p.id, enabled);
    if (!r.ok) ElMessage.error(r.message || "操作失败");
    await refresh();
    await app.refreshPlugins();
  } finally {
    busy.value = "";
  }
}

const dialogSources = computed(() => {
  const id = sourceDialog.value.plugin?.id;
  if (!id) return [];
  return executionSources.value.filter((s) => s.ref?.kind === "extension" && s.ref.pluginId === id);
});

const dialogIdleChannels = computed(() => {
  const p = sourceDialog.value.plugin;
  if (!p) return [];
  const listed = new Set(dialogSources.value.map((s) => s.channel));
  return (p.channels || []).filter((channel) => !listed.has(channel));
});

async function openSourceDialog(p: api.PluginInfo) {
  sourceDialog.value = { open: true, plugin: p };
  await refresh();
}

const dialogBindable = computed(() => dialogSources.value.filter((s) => s.ready && !s.bound));
const bindAllBusy = ref(false);

async function onBindAllSources() {
  const targets = dialogBindable.value.filter((s) => s.ref);
  if (!targets.length || bindAllBusy.value) return;
  try {
    await ElMessageBox.confirm(
      `把 ${targets.length} 个渠道固定到「${sourceDialog.value.plugin?.name || "此插件"}」？固定后其它插件不会自动接管这些渠道。`,
      "固定全部执行来源",
      { type: "warning", confirmButtonText: "全部固定", cancelButtonText: "取消" },
    );
  } catch {
    return;
  }
  bindAllBusy.value = true;
  let done = 0;
  const failed: string[] = [];
  try {
    for (const source of targets) {
      if (!source.ref) continue;
      try {
        const r = await api.localgwBindExecutionSource(source.channel, source.ref);
        if (r.ok) done++;
        else failed.push(`${source.channel}: ${r.message || "固定失败"}`);
      } catch (error) {
        failed.push(`${source.channel}: ${String((error as Error).message || error)}`);
      }
    }
    if (done) ElMessage.success(`已固定 ${done} 个渠道`);
    if (failed.length) ElMessage.warning(failed.slice(0, 5).join("；"));
    await refresh();
  } finally {
    bindAllBusy.value = false;
  }
}

async function onToggleSource(source: api.LocalgwExecutionService, enabled: boolean) {
  if (sourceBusy.value || !source.ref) return;
  if (enabled && !source.ready) {
    ElMessage.warning(source.hint === "unauthorized"
      ? "执行来源不可用：该渠道不在插件授权范围内，重新安装此插件即可自动补齐授权"
      : "执行来源不可用：插件未就绪，或该渠道已配置自定义提供商");
    return;
  }
  sourceBusy.value = source.channel;
  try {
    const r = enabled
      ? await api.localgwBindExecutionSource(source.channel, source.ref)
      : await api.localgwUnbindExecutionSource(source.channel);
    if (!r.ok) ElMessage.error(r.message || "操作失败");
    await refresh();
  } finally {
    sourceBusy.value = "";
  }
}

async function onOpen(p: api.PluginInfo) {
  busy.value = p.id;
  try {
    const e = await app.openPluginView(p.id);
    if (e && e.ok) {
      app.settingsOpen = false;
      return;
    }
    const w = await api.pluginOpen(p.id);
    if (!w || !w.ok) ElMessage.error((w && w.message) || (e && e.message) || "启动失败");
    else app.settingsOpen = false;
    await refresh();
    await app.refreshPlugins();
  } finally {
    busy.value = "";
  }
}

async function onUninstall(p: api.PluginInfo) {
  try {
    await ElMessageBox.confirm(`卸载「${p.name}」将立即停止其后台进程，插件专属数据将妥善保留。确定卸载？`, "卸载外置插件", {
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
    ElMessage.success("已成功卸载插件");
    await refresh();
    await app.refreshPlugins();
  } finally {
    busy.value = "";
  }
}

async function onSync(p: api.PluginInfo) {
  busy.value = "sync-" + p.id;
  try {
    const r = await api.pluginSyncNow(p.id);
    if (!r.ok) {
      ElMessage.error(r.message || "同步失败");
      return;
    }
    ElMessage.success(`已同步 ${r.imported || 0} 个账号${r.removed ? `，移除 ${r.removed} 个` : ""}`);
    await refresh();
  } finally {
    busy.value = "";
  }
}

function syncText(p: api.PluginInfo): string {
  const s = p.poolSync;
  if (!s || !s.lastAt) return p.running ? "尚未同步" : "插件未运行";
  if (s.lastError) return "上次同步失败：" + s.lastError;
  return `${timeAgo(s.lastAt)}同步 ${s.imported} 个账号` + (s.removed ? `，移除 ${s.removed} 个` : "");
}

let offUpdate: (() => void) | undefined;
onMounted(() => {
  refresh();
  loadUpdateStatus();
  loadCatalog();
  offUpdate = api.onUpdateEvent((payload: unknown) => {
    const ev = payload as { event?: string; status?: api.PluginUpdateStatus };
    if (ev?.event !== "plugin-update" || !ev.status) return;
    const previous = updateStatus.value?.lastInstalled?.at;
    updateStatus.value = ev.status;
    if (ev.status.lastInstalled && ev.status.lastInstalled.at !== previous) {
      refresh();
      app.refreshPlugins();
      loadCatalog();   // 后台自动装/更新落地后，目录的灰显与「更新」态同步
    }
  });
});
onBeforeUnmount(() => {
  offUpdate?.();
});
</script>

<template>
  <div v-if="!webMode" class="cfg-sec memory-scope plugins-sec">
    <!-- 顶栏：标题与副标题随当前页面变化（看状态 → 找插件 → 管插件 → 查记录 → 读说明）；
         「使用说明」页由 PluginDevGuide 自带 hero 标题，不重复渲染 -->
    <div v-if="activeTopTab !== 'guide'" class="cfg-sec-head">
      <div>
        <div class="cfg-sec-title">{{ pageHead.title }}</div>
        <div class="cfg-sec-sub">{{ pageHead.sub }}</div>
      </div>
      <div v-if="activeTopTab === 'manage'" class="cfg-sec-actions">
        <button class="btn btn-ghost" :disabled="!!busy" @click="switchTopTab('market')">
          <i class="ph ph-storefront" style="margin-right: 4px"></i>浏览市场
        </button>
        <el-tooltip content="从本地 zip 包手动安装；在线安装请到「插件市场」或下方官方目录点「安装」" placement="top">
          <span style="display: inline-flex">
            <button class="btn btn-ghost" :disabled="busy === 'install'" @click="onInstall">
              <i class="ph ph-folder-open" style="margin-right: 4px"></i>
              {{ busy === "install" ? "导入中…" : "手动导入插件包" }}
            </button>
          </span>
        </el-tooltip>
        <button class="btn btn-ghost" :disabled="!!busy" @click="refreshAll">
          <i class="ph ph-arrow-clockwise" style="margin-right: 4px"></i>刷新
        </button>
      </div>
      <div v-else-if="activeTopTab === 'installed'" class="cfg-sec-actions">
        <button class="btn btn-ghost" :disabled="!!busy" @click="switchTopTab('market')">
          <i class="ph ph-storefront" style="margin-right: 4px"></i>浏览市场
        </button>
        <button class="btn btn-ghost" :disabled="busy === 'install'" @click="onInstall">
          <i class="ph ph-folder-open" style="margin-right: 4px"></i>
          {{ busy === "install" ? "导入中…" : "手动导入插件包" }}
        </button>
        <button class="btn btn-ghost" :disabled="!!busy" @click="refreshCurrentPage">
          <i class="ph ph-arrow-clockwise" style="margin-right: 4px"></i>刷新
        </button>
      </div>
    </div>

    <div v-show="activeTopTab === 'manage'" id="plugins-pane-manage" class="plugins-pane plugins-manage-pane" role="tabpanel" aria-label="插件总览">

    <!-- 更新中心：状态行（检查中 / 更新中 / 可更新 / 失败 / 就绪）+ 自动维护开关 -->
    <div
      class="ov-update-card"
      :class="{
        'is-available': !!(updateStatus?.available?.length) && busy !== 'check-update' && busy !== 'apply-update',
        'is-error': !!updateStatus?.lastError && !updateStatus?.available?.length,
      }"
    >
      <div class="ov-update-glow" aria-hidden="true"></div>

      <!-- ① 检查中 -->
      <div v-if="busy === 'check-update'" class="ov-update-row">
        <span class="ov-update-ico is-spin"><i class="ph ph-spinner-gap"></i></span>
        <div class="ov-update-text">
          <div class="ov-update-title">正在检索云端插件源…</div>
          <div class="ov-update-sub">核对官方插件目录与版本清单</div>
        </div>
        <button class="btn btn-sm btn-ghost" disabled>检查中…</button>
      </div>

      <!-- ② 更新中 -->
      <div v-else-if="busy === 'apply-update'" class="ov-update-row">
        <span class="ov-update-ico is-spin"><i class="ph ph-arrows-clockwise"></i></span>
        <div class="ov-update-text">
          <div class="ov-update-title">正在下载并安装插件更新…</div>
          <div class="ov-update-sub">{{ applyProgressText || "部署完成后将自动重启受影响插件的后台进程" }}</div>
        </div>
        <div class="ov-progress"><span></span></div>
      </div>

      <!-- ③ 发现新版本 -->
      <div v-else-if="updateStatus?.available?.length" class="ov-update-row">
        <span class="ov-update-ico ok"><i class="ph ph-sparkle"></i></span>
        <div class="ov-update-text">
          <div class="ov-update-title">
            发现 {{ updateStatus.available.length }} 个插件可更新
            <span class="ov-update-badge">{{ updateStatus.available.length }}</span>
          </div>
          <div class="ov-update-chips">
            <span v-for="item in updateStatus.available" :key="item.id" class="ov-update-chip">
              <i class="ph ph-arrow-up-right"></i>
              <b>{{ item.name || item.id }}</b>
              <small>v{{ item.version }}</small>
              <span v-if="item.required" class="ov-chip-tag req">必要</span>
              <span v-else-if="item.action === 'repair'" class="ov-chip-tag rep">修复</span>
            </span>
          </div>
        </div>
        <button class="btn btn-sm btn-cta" :disabled="!!busy" @click="onApplyUpdate">
          <i class="ph ph-rocket-launch" style="margin-right: 4px"></i>一键全部更新
        </button>
      </div>

      <!-- ④ 检查失败 -->
      <div v-else-if="updateStatus?.lastError" class="ov-update-row">
        <span class="ov-update-ico err"><i class="ph ph-warning-circle"></i></span>
        <div class="ov-update-text">
          <div class="ov-update-title">检查更新失败</div>
          <div class="ov-update-sub">{{ updateStatus.lastError }}</div>
        </div>
        <button class="btn btn-sm btn-ghost" :disabled="!!busy" @click="onCheckUpdate">
          <i class="ph ph-arrow-counter-clockwise" style="margin-right: 4px"></i>重新检查
        </button>
      </div>

      <!-- ⑤ 已是最新 / 尚未检查 -->
      <div v-else class="ov-update-row">
        <span class="ov-update-ico ok"><i class="ph ph-shield-check"></i></span>
        <div class="ov-update-text">
          <div class="ov-update-title">
            {{ updateStatus?.lastCheckAt ? "所有外置插件均为最新版本" : "尚未检查插件更新" }}
          </div>
          <div class="ov-update-sub">
            <template v-if="updateStatus?.lastCheckAt">上次成功检查：{{ timeAgo(updateStatus.lastCheckAt) }}</template>
            <template v-else>点右侧「检查更新」核对官方插件目录与版本</template>
          </div>
        </div>
        <button class="btn btn-sm btn-ghost" :disabled="!!busy" @click="onCheckUpdate">
          <i class="ph ph-magnifying-glass" style="margin-right: 4px"></i>检查更新
        </button>
      </div>

      <!-- 下部自动维护开关 -->
      <div class="ov-update-foot">
        <span class="ov-update-foot-label">自动维护</span>
        <label class="ov-switch-item">
          <div
            class="switch"
            :class="{ on: pluginAuto.autoUpdate }"
            role="switch"
            :aria-checked="pluginAuto.autoUpdate"
            @click="onToggleAuto('autoUpdate')"
          ></div>
          <span>有新版时自动更新</span>
        </label>
        <label class="ov-switch-item">
          <div
            class="switch"
            :class="{ on: pluginAuto.autoDownload }"
            role="switch"
            :aria-checked="pluginAuto.autoDownload"
            @click="onToggleAuto('autoDownload')"
          ></div>
          <span>自动安装官方推荐插件</span>
        </label>
      </div>
    </div>

    <!-- 运行概览统计 -->
    <div class="ov-stats" role="group" aria-label="插件运行概览">
      <div class="ov-stat">
        <span class="ov-stat-label">已安装</span>
        <span class="ov-stat-num">{{ installedOverviewCount }}</span>
        <span class="ov-stat-note">内置 {{ installedBuiltinCount }} · 脚本 {{ scriptPackages.length }}</span>
      </div>
      <div class="ov-stat">
        <span class="ov-stat-label">运行中</span>
        <span class="ov-stat-num ok">{{ runningOverviewCount }}</span>
        <span class="ov-stat-note">内置 {{ builtinRunningCount }} · 脚本 {{ scriptRunningCount }}</span>
      </div>
      <div class="ov-stat">
        <span class="ov-stat-label">可更新</span>
        <span class="ov-stat-num" :class="{ warn: updatableBuiltinCount > 0 }">{{ updatableBuiltinCount }}</span>
        <span class="ov-stat-note">内置插件可更新 / 待修复</span>
      </div>
      <div class="ov-stat" :class="{ 'is-err': problemOverviewCount > 0 }">
        <span class="ov-stat-label">需处理</span>
        <span class="ov-stat-num" :class="{ err: problemOverviewCount > 0 }">{{ problemOverviewCount }}</span>
        <span class="ov-stat-note">异常、不兼容或最近报错</span>
      </div>
    </div>

    <!-- 已安装运行状态：紧凑列表；完整管理（配置 / 渠道登录 / 卸载）集中在「已安装」页 -->
    <div class="ov-section">
      <div class="ov-section-head">
        <div class="ov-section-title">
          <i class="ph ph-cpu"></i>已安装运行状态
          <span class="ov-section-count">{{ installedOverviewCount }}</span>
        </div>
        <button class="ov-link" @click="goPage('installed')">前往已安装管理 <i class="ph ph-arrow-right"></i></button>
      </div>
      <div v-if="!installedOverviewCount && !scriptSummaryLoading" class="ov-empty">
        <span>还没有已安装的插件。</span>
        <button class="ov-link" @click="goPage('market')">去插件市场挑选 <i class="ph ph-arrow-right"></i></button>
      </div>
      <div v-else class="ov-run-list">
        <div
          v-for="p in items"
          :key="'ov-b-' + p.id"
          class="ov-run-row"
          :class="{ 'is-off': !p.enabled, 'is-bad': p.invalid || !p.compatible }"
        >
          <span class="ov-dot" :class="p.invalid || !p.compatible ? 'bad' : p.running ? 'ok' : p.enabled ? 'warn' : 'dim'"></span>
          <div class="ov-run-main">
            <div class="ov-run-name">
              <b>{{ p.name }}</b>
              <span class="ov-run-ver">v{{ p.version }}</span>
              <span class="ov-tag builtin">内置</span>
            </div>
            <div class="ov-run-sub">
              {{ p.invalid ? (p.reason || "插件清单异常") : !p.compatible ? (p.compatReason || "当前环境不兼容") : p.running ? "运行中" : p.enabled ? "已启用 · 等待启动" : "已停用" }}
              <template v-if="p.channels?.length"> · {{ p.channels.length }} 个渠道</template>
              <template v-if="p.lastError"> · {{ p.lastError }}</template>
            </div>
          </div>
          <div class="ov-run-acts">
            <button v-if="p.ui && !p.invalid" class="btn btn-sm btn-ghost" :disabled="busy === p.id" @click="onOpen(p)">
              {{ busy === p.id ? "打开中…" : "打开" }}
            </button>
            <button
              class="btn btn-sm"
              :disabled="!!busy || !p.compatible"
              :title="p.compatible ? '' : p.compatReason"
              @click="onSetEnabled(p, !p.enabled)"
            >
              {{ busy === p.id ? "处理中…" : p.enabled ? "停用" : "启用" }}
            </button>
            <button class="btn btn-sm btn-ghost" :disabled="!!busy || !p.compatible" @click="openSourceDialog(p)">执行来源</button>
          </div>
        </div>

        <div
          v-for="pkg in scriptPackages"
          :key="'ov-s-' + pkg.id"
          class="ov-run-row"
          :class="{ 'is-off': pkg.enabled === false || pkg.runtimeStatus === 'channels-disabled', 'is-bad': pkg.runtimeStatus === 'failed' || pkg.runtimeStatus === 'capacity' }"
        >
          <span
            class="ov-dot"
            :class="pkg.enabled === false || pkg.runtimeStatus === 'channels-disabled' ? 'dim' : pkg.runtimeLoaded ? 'ok' : pkg.runtimeStatus === 'failed' || pkg.runtimeStatus === 'capacity' ? 'bad' : 'warn'"
          ></span>
          <div class="ov-run-main">
            <div class="ov-run-name">
              <b>{{ pkg.label || pkg.name }}</b>
              <span class="ov-run-ver">v{{ pkg.version || "?" }}</span>
              <span class="ov-tag script">Magpie 脚本包</span>
            </div>
            <div class="ov-run-sub">
              {{ pkg.enabled === false ? "已停用" : pkg.runtimeStatus === "channels-disabled" ? "渠道已全部停用（启用至少一个渠道后加载）" : pkg.runtimeLoaded ? "运行中" : pkg.runtimeStatus === "capacity" ? "超过并发包数上限" : pkg.runtimeStatus === "failed" ? "加载失败" : "等待宿主加载" }}
              <template v-if="pkg.enabled !== false && (pkg.providers || []).length"> · 渠道 {{ (pkg.enabledChannels || pkg.providers || []).length }} / {{ (pkg.providers || []).length }} 开启</template>
              <template v-if="pkg.selector"> · 选择器 {{ pkg.selector }}</template>
              <template v-if="pkg.installedAt"> · 安装于 {{ timeAgo(pkg.installedAt) }}</template>
            </div>
          </div>
          <div class="ov-run-acts">
            <button
              class="btn btn-sm btn-ghost"
              :title="`打开「已安装」页并修改 ${pkg.label || pkg.name} 的配置`"
              @click="modifyScript(pkg)"
            >
              <i class="ph ph-sliders" style="margin-right: 4px"></i>修改配置
            </button>
          </div>
        </div>

        <div v-if="scriptSummaryLoading && !scriptPackages.length" class="ov-empty">正在读取脚本插件…</div>
        <div v-else-if="scriptSummaryError && !scriptPackages.length" class="ov-empty">
          <span>脚本插件暂不可用：{{ scriptSummaryError }}</span>
        </div>
      </div>
    </div>

    <!-- 官方插件 · 未安装（点「安装」直接从线上拉包，无需手动选文件） -->
    <div v-if="availableCards.length" class="ov-section">
      <div class="ov-section-head">
        <div class="ov-section-title">
          <i class="ph ph-puzzle-piece"></i>官方插件 · 未安装
          <span class="ov-section-count">{{ availableCards.length }}</span>
        </div>
        <span v-if="catalogLoading" class="ov-section-meta">正在加载目录…</span>
        <span v-else-if="catalogError" class="ov-section-meta is-err">{{ catalogError }}</span>
      </div>
      <div class="plugin-card-grid">
        <div v-for="c in availableCards" :key="'av-' + c.id" class="plugin-tile-card is-available" :class="{ 'is-broken': !c.supported }">
          <div class="ptc-header">
            <div class="ptc-icon-wrap">
              <i class="ph ph-puzzle-piece ptc-icon"></i>
            </div>
            <div class="ptc-header-text">
              <div class="ptc-name-row">
                <span class="ptc-name">{{ c.name }}</span>
                <span class="ptc-version">v{{ c.version }}</span>
                <span class="ptc-not-installed">未安装</span>
              </div>
              <div class="ptc-meta-row">
                <span class="ptc-sub-info">{{ c.supported ? (c.description || "可从官方目录在线安装") : c.reason || "当前环境不支持" }}</span>
              </div>
            </div>
          </div>
          <div class="ptc-footer">
            <div class="ptc-footer-left"></div>
            <div class="ptc-footer-right">
              <button
                class="btn btn-cta mini"
                :disabled="!c.installable || !!busy"
                @click="onInstallOne(c.id)"
              >
                <i class="ph ph-cloud-arrow-down" style="margin-right: 3px"></i>
                {{ busy === "apply-" + c.id ? "安装中…" : "安装" }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 号池托管来源卡片 -->
    <div v-if="managed.length" class="mem-card pool-managed-card">
      <div class="card-header-compact">
        <div class="card-title-text">
          <i class="ph ph-users-three" style="color: var(--accent); margin-right: 6px"></i>
          号池托管同步
        </div>
        <span class="card-hint-text">由「号池管家」集中分发账号，插件侧只读同步</span>
      </div>
      <div class="pool-sync-list">
        <div v-for="p in managed" :key="'m-' + p.id" class="pool-sync-item">
          <div class="psi-left">
            <span class="psi-dot" :class="{ ok: !p.poolSync?.lastError && p.running, bad: !!p.poolSync?.lastError }"></span>
            <div class="psi-info">
              <b>{{ p.name }}</b>
              <small>{{ syncText(p) }}</small>
            </div>
          </div>
          <button class="btn btn-ghost sm" :disabled="busy === 'sync-' + p.id || !p.running" @click="onSync(p)">
            {{ busy === "sync-" + p.id ? "同步中…" : "立即同步" }}
          </button>
        </div>
      </div>
    </div>

    </div><!-- /插件总览 pane -->

    <!-- 插件市场：嵌入第七板块，市场 / 已安装 / 操作历史由顶栏 PageTabs 与组件内子 tab 联动 -->
    <div
      v-if="marketMounted"
      v-show="activeTopTab === 'market' || activeTopTab === 'installed' || activeTopTab === 'history'"
      id="plugins-pane-market"
      class="plugins-pane plugins-market-pane"
      role="tabpanel"
    >
      <PluginMarketSection ref="marketRef" embedded :tab="marketTab" @update:tab="onMarketTabUpdate" />
    </div>

    <!-- 说明：可直接安装的插件格式、协议、钩子契约与故障排查 -->
    <div
      v-if="activeTopTab === 'guide'"
      id="plugins-pane-guide"
      class="plugins-pane plugins-guide-pane"
      role="tabpanel"
      aria-label="插件说明"
    >
      <PluginDevGuide @go-tab="switchTopTab" />
    </div>

    <!-- 插件设置：执行来源弹窗 -->
    <el-dialog v-model="sourceDialog.open" class="ps-source-dialog" width="min(560px, 94vw)" align-center append-to-body>
      <template #header>
        <div class="psd-head">
          <div class="psd-title">{{ sourceDialog.plugin?.name || "插件" }} · 执行来源分配</div>
          <div class="psd-sub">
            指定将哪些模型渠道交给此插件提供服务。新装插件会自动固定其声明的渠道。
          </div>
        </div>
      </template>
      <div v-if="dialogSources.length" class="psd-list">
        <div v-for="source in dialogSources" :key="source.channel" class="psd-row">
          <div class="psd-info">
            <div class="psd-name">{{ source.channel }}</div>
            <div class="psd-meta">
              <span :class="source.bound || source.auto ? 'ok' : 'off'">
                {{ source.bound ? "已固定给本插件" : source.auto ? "自动选用" : "未绑定" }}
              </span>
              <template v-if="!source.ready">
                <span class="ps-sep">·</span>
                <span class="ps-bad">{{ source.hint === "unauthorized" ? "渠道未授权" : "渠道离线或被占用" }}</span>
              </template>
            </div>
          </div>
          <div
            class="switch"
            :class="{ on: !!source.bound, dim: !source.bound && !source.ready }"
            role="switch"
            :aria-checked="!!source.bound"
            :title="source.bound ? '取消绑定' : '绑定为此插件的专用来源'"
            @click="onToggleSource(source, !source.bound)"
          ></div>
        </div>
      </div>
      <div v-else class="psd-empty">
        {{ sourceError || "插件尚未运行或未声明执行来源，请先开启插件后再来配置。" }}
      </div>
      <div v-if="dialogBindable.length" class="psd-bulk">
        <button class="btn btn-cta mini" :disabled="bindAllBusy" @click="onBindAllSources">
          {{ bindAllBusy ? "固定中…" : `一键全部绑定 (${dialogBindable.length})` }}
        </button>
      </div>
      <div v-if="dialogIdleChannels.length" class="psd-note">
        另有 {{ dialogIdleChannels.length }} 个渠道需待插件启动后加载：{{ dialogIdleChannels.join("、") }}
      </div>
    </el-dialog>
  </div>
</template>

<style scoped>
.plugins-sec {
  padding-bottom: 0;
  flex: 1 1 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
}
.plugins-pane {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.plugins-manage-pane {
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: 2px;
  padding-bottom: 12px;
}
.plugins-manage-pane > * + * {
  margin-top: 12px;
}
.plugins-market-pane {
  overflow: hidden;
}
.plugins-guide-pane {
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: 2px;
  padding-bottom: 12px;
}

.is-spinning {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  100% { transform: rotate(360deg); }
}

/* ========================================================
   插件总览 · 更新中心 / 运行概览统计 / 运行状态列表
   颜色全部走主题 token，深色与浅色主题共用同一套结构。
   ======================================================== */
.ov-update-card {
  position: relative;
  overflow: hidden;
  padding: 14px 16px 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 5%, var(--bg-soft)) 0%, var(--bg-soft) 100%);
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}
.ov-update-card.is-available {
  border-color: var(--accent-line);
  box-shadow: 0 10px 28px -22px color-mix(in srgb, var(--accent) 55%, transparent);
}
.ov-update-card.is-error {
  border-color: color-mix(in srgb, var(--danger) 45%, var(--line));
}
.ov-update-glow {
  position: absolute;
  top: -70px;
  right: -40px;
  width: 240px;
  height: 170px;
  border-radius: 50%;
  background: radial-gradient(circle, color-mix(in srgb, var(--accent) 14%, transparent) 0%, transparent 70%);
  filter: blur(18px);
  pointer-events: none;
}
.ov-update-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 40px;
}
.ov-update-ico {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  display: inline-grid;
  place-items: center;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: color-mix(in srgb, var(--text) 5%, transparent);
  color: var(--text-2);
  font-size: 18px;
}
.ov-update-ico.ok { border-color: var(--accent-line); background: var(--accent-dim); color: var(--accent-strong); }
.ov-update-ico.err { border-color: color-mix(in srgb, var(--danger) 40%, transparent); background: var(--danger-dim, color-mix(in srgb, var(--danger) 12%, transparent)); color: var(--danger); }
.ov-update-ico.is-spin .ph { animation: spin 1s linear infinite; }
.ov-update-text {
  flex: 1;
  min-width: 0;
}
.ov-update-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  color: var(--text);
  font-size: 13px;
  font-weight: 650;
  line-height: 1.45;
}
.ov-update-sub {
  margin-top: 2px;
  color: var(--text-3);
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.ov-update-badge {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--r-pill);
  background: var(--accent-strong);
  color: var(--bg);
  font-size: 10.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.ov-update-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 6px;
}
.ov-update-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border: 1px solid var(--accent-line);
  border-radius: var(--r-sm);
  background: var(--accent-dim);
  color: var(--text);
  font-size: 11px;
}
.ov-update-chip .ph { color: var(--accent-strong); }
.ov-update-chip small { color: var(--accent-strong); font-weight: 600; }
.ov-update-chip b { font-weight: 600; }
.ov-chip-tag {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9px;
  font-weight: 700;
  line-height: 14px;
}
.ov-chip-tag.req { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
.ov-chip-tag.rep { background: var(--info-dim); color: var(--info); }
.ov-progress {
  position: relative;
  width: 120px;
  height: 4px;
  flex: none;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--text) 8%, transparent);
  overflow: hidden;
}
.ov-progress > span {
  display: block;
  width: 42%;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--accent), var(--accent-strong));
  animation: ov-progress-move 1.2s ease-in-out infinite alternate;
}
@keyframes ov-progress-move {
  from { transform: translateX(0); }
  to { transform: translateX(150%); }
}
.ov-update-foot {
  position: relative;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 18px;
  margin-top: 12px;
  padding-top: 9px;
  border-top: 1px solid var(--line);
}
.ov-update-foot-label {
  color: var(--text-3);
  font-size: 11px;
}
.ov-switch-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--text-2);
  font-size: 11.5px;
  cursor: pointer;
  user-select: none;
}

/* 运行概览统计条 */
.ov-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
}
.ov-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 11px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--bg-soft);
}
.ov-stat.is-err { border-color: color-mix(in srgb, var(--danger) 40%, var(--line)); }
.ov-stat-label { color: var(--text-3); font-size: 11px; }
.ov-stat-num {
  color: var(--text);
  font-size: 22px;
  font-weight: 700;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.ov-stat-num.ok { color: var(--accent-strong); }
.ov-stat-num.warn { color: var(--warn); }
.ov-stat-num.err { color: var(--danger); }
.ov-stat-note {
  color: var(--text-3);
  font-size: 10.5px;
  line-height: 1.45;
}

/* 分区标题（运行状态 / 官方未安装） */
.ov-section { display: flex; flex-direction: column; }
.ov-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  margin-bottom: 8px;
  padding: 0 2px;
}
.ov-section-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--text);
  font-size: 12.5px;
  font-weight: 650;
}
.ov-section-title > .ph { color: var(--accent-strong); font-size: 15px; }
.ov-section-count {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--r-pill);
  background: var(--accent-dim);
  color: var(--accent-strong);
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.ov-section-meta { color: var(--text-3); font-size: 11px; }
.ov-section-meta.is-err { color: var(--danger); }
.ov-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent-strong);
  font-size: 11.5px;
  font-family: var(--font-ui);
  cursor: pointer;
  transition: color 0.15s;
}
.ov-link:hover { color: var(--accent); text-decoration: underline; }
.ov-link .ph { font-size: 11px; }
.ov-empty {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 16px 14px;
  border: 1px dashed var(--line-strong);
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--text) 2%, transparent);
  color: var(--text-3);
  font-size: 12px;
}
.ov-run-list {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--bg-soft);
}
.ov-run-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-top: 1px solid var(--line);
  transition: background 0.15s;
}
.ov-run-row:first-child { border-top: none; }
.ov-run-row:hover { background: color-mix(in srgb, var(--text) 3%, transparent); }
.ov-run-row.is-off .ov-run-name b { color: var(--text-2); }
.ov-run-row.is-bad { background: color-mix(in srgb, var(--danger) 5%, transparent); }
.ov-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--text-3);
}
.ov-dot.ok { background: var(--accent); box-shadow: 0 0 6px var(--accent-dim); }
.ov-dot.warn { background: var(--warn); }
.ov-dot.bad { background: var(--danger); }
.ov-dot.dim { opacity: 0.55; }
.ov-run-main { flex: 1; min-width: 0; }
.ov-run-name {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.ov-run-name b {
  color: var(--text);
  font-size: 12.5px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.ov-run-ver {
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: color-mix(in srgb, var(--text) 6%, transparent);
  color: var(--text-3);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.ov-tag {
  padding: 0 5px;
  border: 1px solid var(--line);
  border-radius: var(--r-pill);
  font-size: 10px;
  line-height: 16px;
  white-space: nowrap;
}
.ov-tag.builtin { border-color: var(--accent-line); background: var(--accent-dim); color: var(--accent-strong); }
.ov-tag.script { border-color: color-mix(in srgb, var(--info) 40%, transparent); background: var(--info-dim); color: var(--info); }
.ov-run-sub {
  margin-top: 2px;
  color: var(--text-3);
  font-size: 11px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.ov-run-acts {
  display: flex;
  align-items: center;
  flex: none;
  gap: 5px;
}
@media (max-width: 720px) {
  .ov-run-row { flex-wrap: wrap; }
  .ov-run-acts { width: 100%; justify-content: flex-end; }
  .ov-progress { width: 80px; }
}

/* 原星空更新卡与 .sf-* / .btn-starfield 样式已由上方 .ov-* 主题 token 样式取代，
   浅色主题下不再出现深底浅字的不可读问题。 */

/* ========================================================
   官方插件卡片（总览页「官方插件 · 未安装」推荐区）
   ======================================================== */
.plugin-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 10px;
}
.plugin-tile-card {
  padding: 12px 14px;
  background: var(--bg-soft);
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  transition: border-color 0.18s ease, background 0.18s ease, opacity 0.18s ease;
}
.plugin-tile-card:hover {
  border-color: var(--line-strong);
  background: color-mix(in srgb, var(--text) 3%, var(--bg-soft));
}
.plugin-tile-card.is-disabled {
  opacity: 0.72;
}
.plugin-tile-card.is-broken {
  border-color: color-mix(in srgb, var(--danger) 36%, transparent);
}
/* 目录里未安装的官方插件：弱化展示，但保留可点的「安装」主按钮（按钮内部不跟随降透明）*/
.plugin-tile-card.is-available {
  opacity: 0.86;
}
.plugin-tile-card.is-available:hover {
  opacity: 1;
}
.plugin-tile-card.is-available .ptc-footer-right {
  opacity: 1;
}
.ptc-not-installed {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-3);
  background: color-mix(in srgb, var(--text) 6%, transparent);
  border: 1px solid var(--line);
  padding: 1px 6px;
  border-radius: var(--r-pill);
}
.subhead-meta.ps-bad {
  color: var(--danger);
}

.ptc-header {
  display: flex;
  align-items: center;
  gap: 10px;
}
.ptc-icon-wrap {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--text) 5%, transparent);
  border: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-2);
  flex-shrink: 0;
}
.ptc-icon {
  font-size: 18px;
}
.ptc-header-text {
  flex: 1;
  min-width: 0;
}
.ptc-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ptc-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}
.ptc-version {
  font-size: 10px;
  color: var(--text-3);
  background: color-mix(in srgb, var(--text) 6%, transparent);
  padding: 1px 5px;
  border-radius: 4px;
}
.ptc-update-available {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--accent-strong);
  background: var(--accent-dim);
  border: 1px solid var(--accent-line);
  padding: 1px 6px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.ptc-meta-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-3);
  margin-top: 3px;
}
.ptc-pulse-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.ptc-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-3);
}
.ptc-dot.running {
  background: var(--accent);
  box-shadow: 0 0 6px var(--accent-dim);
}
.ptc-dot.warn {
  background: var(--warn);
}
.ptc-sep {
  opacity: 0.5;
}

.ptc-switch-wrap {
  flex-shrink: 0;
}
.ptc-alert-banner {
  margin-top: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--danger) 28%, transparent);
  color: var(--danger);
  font-size: 11px;
  display: flex;
  align-items: center;
}

.ptc-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
.ptc-footer-left, .ptc-footer-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.btn.mini {
  padding: 3px 8px;
  font-size: 11px;
  height: 24px;
}
.btn.mini.danger {
  color: var(--danger);
}
.btn.mini.danger:hover {
  background: color-mix(in srgb, var(--danger) 12%, transparent);
  border-color: color-mix(in srgb, var(--danger) 35%, transparent);
}

/* ========================================================
   号池托管卡片
   ======================================================== */
.pool-managed-card {
  margin-top: 14px;
}
.card-header-compact {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.card-title-text {
  font-size: 13px;
  font-weight: 700;
  color: var(--text);
  display: inline-flex;
  align-items: center;
}
.card-hint-text {
  font-size: 11px;
  color: var(--text-3);
}

.pool-sync-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pool-sync-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 4px;
  border-top: 1px solid var(--line);
}
.pool-sync-item:first-child {
  border-top: none;
}
.psi-left {
  display: flex;
  align-items: center;
  gap: 8px;
}
.psi-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-3);
}
.psi-dot.ok {
  background: var(--accent);
}
.psi-dot.bad {
  background: var(--danger);
}
.psi-info {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.psi-info b {
  font-size: 12px;
  color: var(--text);
}
.psi-info small {
  font-size: 10.5px;
  color: var(--text-3);
}

/* ========================================================
   执行来源弹窗
   ======================================================== */
.psd-title {
  font-size: 14px;
  font-weight: 700;
}
.psd-sub {
  font-size: 11px;
  color: var(--text-3);
  margin-top: 3px;
  line-height: 1.5;
}
.psd-list {
  max-height: 44vh;
  overflow: auto;
}
.psd-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 2px;
  border-top: 1px solid var(--line);
}
.psd-row:first-child {
  border-top: none;
}
.psd-name {
  font-size: 12.5px;
  font-weight: 600;
}
.psd-meta {
  font-size: 11px;
  color: var(--text-3);
  margin-top: 2px;
  display: flex;
  gap: 5px;
}
.psd-meta .ok {
  color: var(--accent-strong);
}
.psd-meta .off {
  color: var(--text-3);
}
.psd-empty {
  padding: 12px 2px;
  font-size: 12px;
  color: var(--text-3);
}
.psd-bulk {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-ctl);
  font-size: 11px;
  color: var(--text-3);
}
.psd-note {
  margin-top: 8px;
  font-size: 10.5px;
  color: var(--text-3);
}
</style>

<style>
/* 外置插件页：页壳不滚动，由内部「插件总览 / 插件市场 / 已安装 / 操作历史 / 使用说明」各自滚动，
   顶部 tab 与标题始终固定。 */
.page.cfg-body.plugins-page {
  overflow: hidden;
}
</style>
