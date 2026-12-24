<!--
  ============================================================
   作者：沐晖
   日期：2026-12-03
   版权声明：本代码归沐晖所有。
     · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
     · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
     此注释为版权与授权声明，禁止删除。
  ============================================================
-->
<!-- 容器形态 · 外置插件页。
     与桌面版 ConfigPluginsSection 的分工：那一块在 Web 形态整段 v-if="!webMode" 不渲染，
     本页就是它的容器对位物。差别不是样式，是形态语义：
       · 容器只跑 schema v2 的 provider 型插件（gateway/src/index.cjs 入口只 resumeEnabled({schema:2})），
         所以这里没有「打开界面 / 内嵌面板」，也绝不出现 plugin_* RPC（容器命令表里没有，调它必 404）；
       · 装完不自动启用、不自动绑渠道（安全默认，逃生门 AGENTHUB_PLUGIN_TRUST_ON_INSTALL=1），
         所以「授权范围」与「渠道绑定」在本页是一等动作，而不是像桌面那样在后台顺手做完；
       · 下载源可能被 compose 环境变量固定：界面如实置灰，而不是"点了说保存成功、其实不生效"。
     全部读写走 src/api/gateway.ts 的 /api/plugins* REST。 -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { ElMessageBox } from "element-plus";
import { toast as ElMessage } from "../../utils/toast";
import {
  pluginAuthorize,
  pluginFeedGet,
  pluginFeedPut,
  pluginInstallZip,
  pluginToggle,
  pluginUninstall,
  pluginUpdateApply,
  pluginUpdateCheck,
  pluginUpdateStatus,
  pluginsList,
  type GatewayPlugin,
} from "../../api/gateway";
import {
  localgwBindExecutionSource,
  localgwProvidersList,
  localgwUnbindExecutionSource,
  onUpdateEvent,
  type LocalgwExecutionService,
  type PluginUpdateStatus,
} from "../../api/ipc";
import { commandMode, denyReason, realtimeOf } from "../../api/caps";
import { channelName, fmtAgo, fmtDate, fmtTime } from "../proxy/format";

/** env 固定与 409 共用同一条口径：一个事实只写一遍，两处显示不会分叉 */
const FEED_LOCKED_TEXT = "下载源由 compose 环境变量固定，改它会被拒绝";
const FEED_ENV_NAME = "AGENTHUB_PLUGIN_FEED";
const TRUST_ENV_NAME = "AGENTHUB_PLUGIN_TRUST_ON_INSTALL";

const errText = (e: unknown) => String((e as Error)?.message || e);

/** 后端把整包插件数据摊平返回，而 pluginsList() 只把 plugins 数组交出来：
 *  feed / 更新器状态 / trustOnInstall 这三件事必须各走自己的端点，不能指望列表里带。
 *  顺带一个字段名的坑：REST 回的是 feedSource，而 PluginFeedInfo 声明的键名是 source
 *  （gateway/src/index.cjs 的 feedInfo()）——两个名字都读，按实际下发的判，不按文案猜。 */
type FeedState = { url: string; source: string; locked: boolean };

const items = ref<GatewayPlugin[]>([]);
const listLoading = ref(false);
const listError = ref("");

const status = ref<PluginUpdateStatus | null>(null);
const updateError = ref("");

const feed = ref<FeedState>({ url: "", source: "", locked: false });
const feedDraft = ref("");
const feedSaving = ref(false);
const feedError = ref("");

const services = ref<LocalgwExecutionService[]>([]);
const servicesLoading = ref(false);

const busy = ref("");
const fileInput = ref<HTMLInputElement | null>(null);
const manualOpen = ref(false);

/** 更新流在容器里是否真接得通（capabilities.realtime.pluginUpdate）；不通就别摆假实时 */
const liveUpdate = realtimeOf("pluginUpdate");

// ===== 门控：渠道绑定写的是 localgw_providers_exec（bind / unbind 两个 op）=====
const bindDenied = computed(() => commandMode("localgw_providers_exec") === "deny");
const bindDenyReason = computed(() => denyReason("localgw_providers_exec") || "容器形态不允许写渠道绑定");

// ===== 各区独立加载：任一失败只糊自己那块，页面照常可操作 =====
async function loadList() {
  listLoading.value = true;
  try {
    items.value = await pluginsList();
    listError.value = "";
  } catch (e) {
    listError.value = errText(e);
  } finally {
    listLoading.value = false;
  }
}

async function loadStatus() {
  try {
    const r = await pluginUpdateStatus();
    status.value = r.status || null;
    updateError.value = r.ok ? "" : r.message || "更新器状态不可用";
  } catch (e) {
    // 更新器没加载起来时后端回 503，原文就是原因；不吞、也不假装 idle
    status.value = null;
    updateError.value = errText(e);
  }
}

async function loadFeed() {
  try {
    const r = await pluginFeedGet();
    const raw = (r as { feedSource?: unknown }).feedSource;
    const source = typeof raw === "string" && raw ? raw : String(r.source || "");
    feed.value = { url: String(r.feedUrl || ""), source, locked: source === "env" || r.lockedByEnv === true };
    feedDraft.value = feed.value.url;
    feedError.value = "";
  } catch (e) {
    feedError.value = errText(e);
  }
}

async function loadServices() {
  servicesLoading.value = true;
  try {
    const r = await localgwProvidersList();
    services.value = r.services || [];
  } catch (e) {
    services.value = [];
    bindError.value = errText(e);
  } finally {
    servicesLoading.value = false;
  }
}

async function refreshAll() {
  await Promise.all([loadList(), loadStatus(), loadFeed()]);
}

/** 任何一次改动之后都重新拉列表：界面显示的永远是后端此刻的事实 */
async function afterChange() {
  await Promise.all([loadList(), loadStatus()]);
  if (bindOpen.value) await loadServices();
}

const refreshing = computed(() => listLoading.value || busy.value === "refresh");

async function onRefresh() {
  if (refreshing.value) return;
  busy.value = "refresh";
  try {
    await refreshAll();
    if (bindOpen.value) await loadServices();
    ElMessage.success(listError.value ? "已刷新（插件列表这次没读到，原因见区块内提示）" : "已刷新");
  } finally {
    busy.value = "";
  }
}

// ===== 头部状态行 =====
const lastCheckText = computed(() => {
  const ts = status.value?.lastCheckAt || 0;
  if (!ts) return "从未检查";
  return `${fmtDate(ts)} ${fmtTime(ts)}（${fmtAgo(ts)}）`;
});
const lastErrorText = computed(() => status.value?.lastError || "");
const updaterStateText = computed(() => {
  const s = status.value?.state;
  if (updateError.value) return "更新器不可用";
  if (s === "checking") return "检查中";
  if (s === "downloading") return "下载中";
  if (s === "installing") return "安装中";
  if (s === "error") return "上次检查失败";
  if (s === "ready") return "有待装项";
  return "空闲";
});

// ===== 更新链 =====
const availableEntries = computed(() => status.value?.available || []);
const applyingAll = computed(() => busy.value === "apply-all");

async function onCheckUpdate() {
  if (busy.value) return;
  busy.value = "check";
  try {
    const r = await pluginUpdateCheck();
    if (r.status) status.value = r.status;
    else await loadStatus();
    const n = r.status?.available?.length || 0;
    if (r.ok === false) ElMessage.error(r.message || "检查更新失败");
    else if (n) ElMessage.success(`发现 ${n} 个可安装 / 可更新的 provider 插件`);
    else ElMessage.info("没有可安装或可更新的条目");
  } catch (e) {
    // 检查失败时后端把原始原因回在 message 里（502），原文显示，不改写成"检查失败"
    updateError.value = errText(e);
    ElMessage.error(updateError.value);
    await loadStatus();
  } finally {
    busy.value = "";
    await loadList();
  }
}

async function onApplyUpdate(ids?: string[]) {
  if (busy.value) return;
  busy.value = ids && ids.length ? `apply:${ids[0]}` : "apply-all";
  try {
    const r = await pluginUpdateApply(ids);
    const rows = r.results || [];
    const bad = rows.filter((x) => !x.ok);
    const good = rows.filter((x) => x.ok);
    if (!rows.length) {
      ElMessage[r.ok === false ? "error" : "info"](r.message || (r.ok ? "没有匹配到可安装条目" : "安装失败"));
    } else if (bad.length) {
      ElMessage.warning(`成功 ${good.length} 个；失败：${bad.map((x) => `${x.id}：${x.message || "未知原因"}`).join("；")}`);
    } else {
      ElMessage.success(`已安装 / 更新 ${good.length} 个插件（容器里新装项仍需授权与启用）`);
    }
  } catch (e) {
    ElMessage.error(errText(e));
  } finally {
    busy.value = "";
    await afterChange();
  }
}

function actionLabel(action: string): string {
  if (action === "install") return "安装";
  if (action === "repair") return "修复授权";
  return "更新";
}

// ===== 上传安装 =====
function pickZip() {
  fileInput.value?.click();
}

async function onPickFile(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files && input.files[0];
  // 先清 value：否则连续选同一个包不会触发 change
  input.value = "";
  if (!file) return;
  if (!/\.zip$/i.test(file.name)) {
    ElMessage.error("只能上传 .zip 插件包");
    return;
  }
  busy.value = "install";
  try {
    const buf = await file.arrayBuffer();
    const r = await pluginInstallZip(buf);
    if (r.ok === false) {
      // 平台 / libc 与镜像不符是最常见的失败原因：后端 message 原文照抄，绝不吞
      ElMessage.error(r.message || "安装失败（后端未给出原因）");
      return;
    }
    if (r.warning) ElMessage.warning(r.warning);
    else if (r.updated) ElMessage.success(`已更新到 v${r.version || "?"}`);
    else ElMessage.success(`已安装 v${r.version || "?"}`);
    await loadList();
    if (r.requiresAuthorization) {
      ElMessage.warning("已安装，尚未启用与授权");
      const fresh = items.value.find((x) => x.id === r.id);
      if (fresh) openAuthorize(fresh);
      else openAuthorize(authorizeTargetOf({ id: String(r.id || file.name), name: String(r.name || r.id || file.name), version: String(r.version || "") }));
    }
  } catch (e) {
    ElMessage.error(errText(e));
  } finally {
    busy.value = "";
    await afterChange();
  }
}

// ===== 启停 =====
async function onToggle(p: GatewayPlugin, enabled: boolean) {
  if (busy.value || !p.installed || p.invalid || !p.compatible) return;
  // v2 未授权就启用只会让子进程空跑或起不来：容器不做桌面那套「启用前顺手全量授权」，
  // 范围必须人勾（这正是 S1 收敛的目的），所以这里直接把授权面板摊开给他勾。
  if (enabled && p.schema === 2 && !p.authorized) {
    ElMessage.warning("尚未授权：先在「授权范围」里勾选要交给它的渠道，再启用");
    openAuthorize(p);
    return;
  }
  busy.value = `toggle:${p.id}`;
  try {
    const r = await pluginToggle(p.id, enabled);
    if (r.ok === false) ElMessage.error(r.message || (enabled ? "启用失败" : "停用失败"));
    else ElMessage.success(`${enabled ? "已启用" : "已停用"} ${p.name || p.id}`);
  } catch (e) {
    ElMessage.error(errText(e));
  } finally {
    busy.value = "";
    await afterChange();
  }
}

// ===== 卸载 =====
async function onUninstall(p: GatewayPlugin) {
  if (busy.value) return;
  try {
    await ElMessageBox.confirm(
      `卸载「${p.name || p.id}」会停掉它的进程并移除插件目录。已绑到它的渠道不会自动解绑：` +
        `卸载后这些渠道没有可用执行来源（请求直接 503），需要回本页「渠道绑定」里把它们解绑交回宿主。确定卸载？`,
      "卸载外置插件",
      { type: "warning", confirmButtonText: "确定卸载", cancelButtonText: "取消" },
    );
  } catch {
    return;
  }
  busy.value = `uninstall:${p.id}`;
  try {
    const r = await pluginUninstall(p.id);
    if (r.ok === false) ElMessage.error(r.message || "卸载失败");
    else ElMessage.success(`已卸载 ${p.name || p.id}`);
  } catch (e) {
    ElMessage.error(errText(e));
  } finally {
    busy.value = "";
    await afterChange();
  }
}

// ===== feed =====
const FEED_SOURCE_NAMES: Record<string, string> = {
  env: `${FEED_ENV_NAME}（compose 环境变量）`,
  config: "容器配置（本页保存）",
  default: "内置默认源",
  unavailable: "更新器未加载，生效源无法判定",
};
const feedSourceLabel = computed(() => FEED_SOURCE_NAMES[feed.value.source] || feed.value.source || "未知");
const feedDirty = computed(() => feedDraft.value.trim() !== feed.value.url);
/** 空地址是后端的合法语义「回到内置默认源」，与"什么都没改"区分开 */
const feedResetHint = computed(() => !feedDraft.value.trim() && !!feed.value.url);

async function onSaveFeed() {
  if (feedSaving.value || feed.value.locked) return;
  feedSaving.value = true;
  try {
    const r = await pluginFeedPut(feedDraft.value.trim());
    const raw = (r as { feedSource?: unknown }).feedSource;
    const source = typeof raw === "string" && raw ? raw : String(r.source || "");
    feed.value = { url: String(r.feedUrl || ""), source, locked: source === "env" || r.lockedByEnv === true };
    feedDraft.value = feed.value.url;
    feedError.value = "";
    ElMessage.success(r.ok === false ? "后端未接受本次修改" : feed.value.url ? "下载源已保存并生效" : "已清空，回到内置默认源");
    await loadStatus();
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === "feed-locked-by-env") {
      // 409 不是坏了，是编排层把源锁死了：给同一句口径，不报"保存失败"
      feedError.value = `${FEED_LOCKED_TEXT}（请改 compose / .env 里的 ${FEED_ENV_NAME} 后重建容器）`;
      ElMessage.warning(FEED_LOCKED_TEXT);
      feed.value = { ...feed.value, locked: true };
      await loadFeed();
    } else {
      feedError.value = errText(e);
      ElMessage.error(feedError.value);
    }
  } finally {
    feedSaving.value = false;
  }
}

// ===== 授权面板 =====
type PermissionOption = { value: string; label: string; grantable: boolean };
type AuthorizeTarget = { id: string; name: string; version: string; permissions: PermissionOption[]; channels: string[] };

/** requiredPermissions 与 capabilities 一起摆出来，但只有权限项能写：
 *  后端 authorize 会逐个比对签名清单，能力声明（ai.provider@1）不在权限集里，
 *  混着提交会被整条拒成「授权超出插件已签声明」，所以把它显式禁用而不是让用户去撞。 */
function authorizeTargetOf(p: { id: string; name: string; version: string; requiredPermissions?: string[]; capabilities?: string[]; channels?: string[] }): AuthorizeTarget {
  const required = [...new Set(p.requiredPermissions || [])];
  const permissions: PermissionOption[] = required.map((value) => ({ value, label: value, grantable: true }));
  for (const cap of [...new Set(p.capabilities || [])]) {
    if (required.includes(cap)) continue;
    permissions.push({ value: cap, label: `${cap}（能力声明 · 宿主固定授予，不参与勾选）`, grantable: false });
  }
  return { id: p.id, name: p.name || p.id, version: p.version, permissions, channels: [...new Set(p.channels || [])] };
}

const authOpen = ref(false);
const authTarget = ref<AuthorizeTarget | null>(null);
const authPerms = ref<string[]>([]);
const authChannels = ref<string[]>([]);
const authBusy = ref(false);
const authError = ref("");
const authPending = ref<string[]>([]);

function openAuthorize(input: GatewayPlugin | AuthorizeTarget) {
  const target = "permissions" in input && Array.isArray((input as AuthorizeTarget).permissions)
    ? (input as AuthorizeTarget)
    : authorizeTargetOf(input as GatewayPlugin);
  authTarget.value = target;
  // 权限默认勾必选项：后端判「已授权」要求 required 全中，留空只会得到一个起不来的插件；
  // 渠道默认一个都不勾 —— 把哪些渠道交给第三方进程执行，是这里唯一必须人点头的事。
  authPerms.value = target.permissions.filter((o) => o.grantable).map((o) => o.value);
  authChannels.value = [];
  authPending.value = "schema" in input ? [...((input as GatewayPlugin).pendingChannels || [])] : [];
  authError.value = "";
  authOpen.value = true;
}

const authAllChannels = computed(() => authTarget.value?.channels || []);
function selectAllChannels() {
  authChannels.value = [...authAllChannels.value];
}
function clearChannels() {
  authChannels.value = [];
}
/** 把「授权滞后」的渠道一键并回本次提交，省得在三十几个渠道里手动找 */
function addPendingChannels() {
  const set = new Set([...authChannels.value, ...authPending.value]);
  authChannels.value = [...set];
}
function channelOptionLabel(id: string): string {
  const cn = channelName(id);
  return cn && cn !== id ? `${cn} · ${id}` : id;
}

async function submitAuthorize() {
  const target = authTarget.value;
  if (!target || authBusy.value) return;
  authBusy.value = true;
  authError.value = "";
  try {
    const r = await pluginAuthorize(target.id, authPerms.value, authChannels.value);
    if (r.ok === false) {
      authError.value = r.message || "授权失败";
      ElMessage.error(authError.value);
      return;
    }
    if (r.authorized === false) {
      authError.value = "已写入，但后端仍判为未授权：权限要覆盖清单的必选项，渠道至少得勾一条";
      ElMessage.warning(authError.value);
    } else {
      ElMessage.success(`已授权（${authPerms.value.length} 权限 / ${authChannels.value.length} 渠道）：改动会重启该插件进程，还需点「启用」`);
      authOpen.value = false;
    }
  } catch (e) {
    authError.value = errText(e);
    ElMessage.error(authError.value);
  } finally {
    authBusy.value = false;
    await afterChange();
  }
}

// ===== 渠道绑定 =====
const bindOpen = ref(false);
const bindPlugin = ref<GatewayPlugin | null>(null);
const bindBusy = ref("");
const bindError = ref("");

async function openBind(p: GatewayPlugin) {
  bindPlugin.value = p;
  bindError.value = "";
  bindOpen.value = true;
  await loadServices();
}

const bindRows = computed(() => {
  const id = bindPlugin.value?.id;
  if (!id) return [];
  return services.value.filter((s) => s.ref?.kind === "extension" && s.ref.pluginId === id);
});
/** 插件签了名、但执行来源表里还没有的渠道：要等插件跑起来才注册得出来 */
const bindMissing = computed(() => {
  const listed = new Set(bindRows.value.map((s) => s.channel));
  const declared = new Set([...(bindPlugin.value?.channels || []), ...(bindPlugin.value?.pendingChannels || [])]);
  return [...declared].filter((c) => !listed.has(c));
});
const bindReadyCount = computed(() => bindRows.value.filter((s) => s.ready && !s.bound && s.ref).length);

function rowState(s: LocalgwExecutionService): string {
  if (s.bound) return "已固定给本插件";
  if (s.auto) return "自动选中";
  if (s.selected) return "正在执行本渠道";
  return "未绑定";
}
function rowBlock(s: LocalgwExecutionService): string {
  if (s.ready) return "";
  if (s.hint === "unauthorized") return "该渠道不在插件的授权范围内：回「授权范围」勾上它（或重新安装此插件补齐）";
  if (s.code === "FORWARD_PLUGIN_UNAVAILABLE") return "插件已不可用：该来源现在起不来了，建议先解绑交回宿主";
  return "不可用：插件未就绪，或该渠道已配置自定义提供商";
}

async function onBindToggle(s: LocalgwExecutionService, enabled: boolean) {
  if (bindDenied.value || bindBusy.value) return;
  const ref = s.ref;
  if (!ref) {
    bindError.value = "该渠道没有可绑定的执行来源";
    return;
  }
  if (enabled && !s.ready) {
    bindError.value = rowBlock(s) || "该渠道当前不可绑定";
    return;
  }
  bindBusy.value = s.channel;
  try {
    const r = enabled ? await localgwBindExecutionSource(s.channel, ref) : await localgwUnbindExecutionSource(s.channel);
    if (r.ok === false) ElMessage.error(r.message || (enabled ? "绑定失败" : "解绑失败"));
    else ElMessage.success(`${enabled ? "已把" : "已解绑"}「${channelName(s.channel)} · ${s.channel}」${enabled ? "的执行交给该插件" : "的插件执行来源（该渠道回落到自定义提供商）"}`);
  } catch (e) {
    ElMessage.error(errText(e));
  } finally {
    bindBusy.value = "";
    await loadServices();
    await loadList();
  }
}

async function onBindAllReady() {
  const targets = bindRows.value.filter((s) => s.ready && !s.bound && s.ref);
  if (bindDenied.value || bindBusy.value || !targets.length) return;
  const name = bindPlugin.value?.name || bindPlugin.value?.id || "该插件";
  try {
    await ElMessageBox.confirm(
      `把这 ${targets.length} 个渠道的模型调用固定交给「${name}」执行？绑定后宿主内没有进程内兜底：` +
        `插件停用或崩溃，这些渠道的请求会直接 503。`,
      "绑定全部可用渠道",
      { type: "warning", confirmButtonText: "全部绑定", cancelButtonText: "取消" },
    );
  } catch {
    return;
  }
  bindBusy.value = "bind-all";
  const failed: string[] = [];
  let done = 0;
  try {
    for (const s of targets) {
      if (!s.ref) continue;
      try {
        const r = await localgwBindExecutionSource(s.channel, s.ref);
        if (r.ok === false) failed.push(`${s.channel}：${r.message || "失败"}`);
        else done++;
      } catch (e) {
        failed.push(`${s.channel}：${errText(e)}`);
      }
    }
    if (done) ElMessage.success(`已绑定 ${done} 个渠道`);
    if (failed.length) ElMessage.warning(failed.slice(0, 5).join("；"));
  } finally {
    bindBusy.value = "";
    await loadServices();
    await loadList();
  }
}

// ===== 列表行的展示口径 =====
type StatusPoint = { cls: string; label: string };
function statusOf(p: GatewayPlugin): StatusPoint {
  if (p.invalid) return { cls: "bad", label: "无效" };
  if (!p.compatible) return { cls: "bad", label: "平台或校验不通过" };
  if (p.running) return { cls: "ok", label: "运行中" };
  if (p.enabled) return { cls: "warn", label: "已启用未运行" };
  return { cls: "dim", label: "已禁用" };
}
function pendingCount(p: GatewayPlugin): number {
  return (p.pendingChannels || []).length;
}
/** host.api 范围：v2 清单不带版本区间，如实给「未声明」而不是编一个 */
function hostRange(p: GatewayPlugin): string {
  const lo = String(p.minAppVersion || "").trim();
  const hi = String(p.maxAppVersion || "").trim();
  if (!lo && !hi) return "未声明";
  return `${lo || "—"} ~ ${hi || "—"}`;
}
function schemaBadge(p: GatewayPlugin): { cls: string; label: string } {
  if (p.schema === 2) return { cls: "tag-info", label: "v2 provider" };
  if (p.schema === 1) return { cls: "tag-err", label: "v1 界面型（容器不加载）" };
  return { cls: "tag-dim", label: "schema 未知" };
}
function authorizeText(p: GatewayPlugin): string {
  const perms = (p.requiredPermissions || []).length;
  const chans = (p.channels || []).length;
  return `已授权 ${perms} 权限 / ${chans} 渠道`;
}

// ===== 已装插件：搜索 / 状态筛选 / 概览统计 =====
type ListFilter = "all" | "running" | "disabled" | "attention";
const listQuery = ref("");
const listFilter = ref<ListFilter>("all");
function isAttention(p: GatewayPlugin): boolean {
  if (p.invalid || !p.compatible || p.lastError) return true;
  if (!p.installed) return false;
  if (p.schema === 2 && !p.authorized) return true;
  if (p.enabled && !p.running) return true;
  return pendingCount(p) > 0;
}
const installedCount = computed(() => items.value.filter((p) => p.installed && !p.invalid).length);
const runningCount = computed(() => items.value.filter((p) => p.installed && !p.invalid && p.running).length);
const disabledCount = computed(() => items.value.filter((p) => p.installed && !p.invalid && !p.enabled).length);
const attentionCount = computed(() => items.value.filter(isAttention).length);
const listFilterOptions = computed(() => ([
  { id: "all" as ListFilter, label: "全部", count: items.value.length },
  { id: "running" as ListFilter, label: "运行中", count: runningCount.value },
  { id: "disabled" as ListFilter, label: "已停用", count: disabledCount.value },
  { id: "attention" as ListFilter, label: "需处理", count: attentionCount.value },
]).filter((option) => option.id === "all" || option.count > 0 || listFilter.value === option.id));
const filteredItems = computed(() => {
  const q = listQuery.value.trim().toLowerCase();
  return items.value.filter((p) => {
    if (q && ![p.id, p.name, p.publisherId].some((value) => String(value || "").toLowerCase().includes(q))) return false;
    if (listFilter.value === "running") return p.installed && !p.invalid && p.running;
    if (listFilter.value === "disabled") return p.installed && !p.invalid && !p.enabled;
    if (listFilter.value === "attention") return isAttention(p);
    return true;
  });
});
const listFiltered = computed(() => !!listQuery.value.trim() || listFilter.value !== "all");
function resetListFilter() {
  listQuery.value = "";
  listFilter.value = "all";
}

let offEvent: (() => void) | undefined;
onMounted(() => {
  void refreshAll();
  if (liveUpdate) {
    offEvent = onUpdateEvent((payload: unknown) => {
      const ev = payload as { event?: string; status?: PluginUpdateStatus };
      if (ev?.event !== "plugin-update" || !ev.status) return;
      const before = status.value?.lastInstalled?.at;
      status.value = ev.status;
      // 后台自动更新真装完了才重拉列表，否则一次进度广播就打一轮网络
      if (ev.status.lastInstalled && ev.status.lastInstalled.at !== before) void loadList();
    });
  }
});
onBeforeUnmount(() => {
  offEvent?.();
});
</script>

<template>
  <section class="page">
    <div class="page-head">
      <div class="ph-main">
        <div class="page-title">外置插件</div>
        <div class="page-sub">
          容器版只支持 provider 型（schema v2）插件：它只决定「哪个渠道的模型调用交给谁执行」，
          登录、凭据、续期、余额、签到仍在号池管家。
        </div>
        <div class="ph-status">
          <span>上次检查 {{ lastCheckText }}</span>
          <template v-if="lastErrorText">
            <span class="sep">·</span>
            <span class="st-err" :title="lastErrorText">最近失败：{{ lastErrorText }}</span>
          </template>
          <template v-else>
            <span class="sep">·</span>
            <span>{{ updaterStateText }}</span>
            <span class="sep">·</span>
            <span>{{ liveUpdate ? "更新流实时" : "更新流非实时（手动刷新）" }}</span>
          </template>
        </div>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm" :disabled="!!busy" @click="onCheckUpdate">
          <i class="ph ph-magnifying-glass" />{{ busy === "check" ? "检查中…" : "检查更新" }}
        </button>
        <button class="btn btn-sm btn-ghost" :disabled="!!busy" @click="pickZip">
          <i class="ph ph-upload-simple" />{{ busy === "install" ? "上传中…" : "上传安装 .zip" }}
        </button>
        <button class="btn btn-sm btn-ghost" :disabled="refreshing" @click="onRefresh">
          <i class="ph ph-arrow-clockwise" />{{ listLoading ? "刷新中…" : "刷新" }}
        </button>
        <input ref="fileInput" type="file" accept=".zip" class="hidden-file" @change="onPickFile" />
      </div>
    </div>

    <div class="page-body">
      <!-- ⓪ 概览统计：容器形态只保留 provider 插件，一眼看清已装 / 运行 / 需处理 / 可安装 -->
      <div class="pv-stats" role="group" aria-label="插件概览">
        <div class="pv-stat">
          <span class="pv-stat-label">已安装</span>
          <b class="pv-stat-num">{{ installedCount }}</b>
          <small class="pv-stat-note">plugins/ 下的有效插件</small>
        </div>
        <div class="pv-stat">
          <span class="pv-stat-label">运行中</span>
          <b class="pv-stat-num ok">{{ runningCount }}</b>
          <small class="pv-stat-note">已启用且进程就绪</small>
        </div>
        <div class="pv-stat" :class="{ 'is-warn': attentionCount > 0 }">
          <span class="pv-stat-label">需处理</span>
          <b class="pv-stat-num" :class="{ warn: attentionCount > 0 }">{{ attentionCount }}</b>
          <small class="pv-stat-note">未授权、未运行或报错</small>
        </div>
        <div class="pv-stat">
          <span class="pv-stat-label">可安装 / 可更新</span>
          <b class="pv-stat-num">{{ availableEntries.length }}</b>
          <small class="pv-stat-note">来自下载源的条目</small>
        </div>
      </div>

      <!-- ① 下载源 -->
      <div class="card">
        <div class="card-title">
          插件下载源
          <span class="right">生效来源：{{ feedSourceLabel }}</span>
        </div>
        <div class="feed-row">
          <input
            v-model="feedDraft"
            class="input mono feed-input"
            type="text"
            spellcheck="false"
            :disabled="feed.locked || feedSaving"
            placeholder="https://…/plugin-index-linux-x64-glibc.json"
          />
          <button
            class="btn btn-sm"
            :disabled="feed.locked || feedSaving || !feedDirty"
            @click="onSaveFeed"
          >
            {{ feedSaving ? "保存中…" : "保存" }}
          </button>
        </div>
        <div v-if="feed.locked" class="feed-note st-warn">
          {{ FEED_LOCKED_TEXT }}——请改 compose / .env 里的 <code>{{ FEED_ENV_NAME }}</code> 后重建容器。
        </div>
        <div v-else-if="feedResetHint" class="feed-note st-warn">
          地址已清空：保存即回到内置默认源（官方发布地址），不是「保持现状」。
        </div>
        <div v-else-if="!feedError" class="feed-note">
          容器只认 <code>https://</code> 源；linux 镜像要把地址指到带平台标签的那份索引，装错平台会被当场拒收。
        </div>
        <div v-if="feedError" class="feed-note st-err">{{ feedError }}</div>
      </div>

      <!-- ② 可安装 / 可更新 -->
      <div class="card">
        <div class="card-title">
          可安装与更新
          <span class="right">
            {{ updaterStateText }}
            <template v-if="availableEntries.length"> · {{ availableEntries.length }} 项</template>
            <template v-if="!feed.locked && feed.url"> · {{ feed.url }}</template>
          </span>
        </div>
        <div v-if="updateError" class="feed-note st-err">{{ updateError }}</div>
        <div v-if="!availableEntries.length" class="pv-empty">
          {{ status?.lastError ? "上次检查失败，没有可显示的条目（原文见页头状态行）。" : "没有可安装或可更新的条目。" }}
        </div>
        <template v-else>
          <div class="table-scroll">
            <table class="table table-bare">
              <thead>
                <tr>
                  <th>插件 id</th>
                  <th>名称</th>
                  <th>目标版本</th>
                  <th>当前版本</th>
                  <th>要求</th>
                  <th>动作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="e in availableEntries" :key="e.id">
                  <td class="mono">{{ e.id }}</td>
                  <td>{{ e.name || e.id }}</td>
                  <td class="mono">v{{ e.version }}</td>
                  <td class="mono">{{ e.currentVersion ? `v${e.currentVersion}` : "未安装" }}</td>
                  <td>
                    <el-tooltip
                      v-if="e.required"
                      :content="e.minimumVersion ? `当前版本低于清单要求的最低版本 ${e.minimumVersion}，不升就用不了` : '低于清单要求的最低版本，必须升级'"
                      placement="top"
                    >
                      <span class="tag tag-err">必须升级</span>
                    </el-tooltip>
                    <span v-else class="tag tag-dim">可延后</span>
                  </td>
                  <td class="col-act">
                    <button class="btn btn-sm" :disabled="!!busy" @click="onApplyUpdate([e.id])">
                      {{ busy === `apply:${e.id}` ? "进行中…" : actionLabel(e.action) }}
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="bulk-bar">
            <span class="bulk-note">安装只落盘与扫描：容器里不会自动启用、也不会自动接管渠道。</span>
            <button class="btn btn-sm btn-cta" :disabled="!!busy" @click="onApplyUpdate()">
              <i class="ph ph-cloud-arrow-down" />{{ applyingAll ? "安装中…" : `全部安装（${availableEntries.length}）` }}
            </button>
          </div>
        </template>
      </div>

      <!-- ③ 已装插件 -->
      <div class="card">
        <div class="card-title">
          已安装插件
          <span class="right">{{ listFiltered ? `${filteredItems.length} / ${items.length} 个目录` : `${items.length} 个目录` }}</span>
        </div>
        <div v-if="listError" class="feed-note st-err">插件列表读取失败：{{ listError }}</div>
        <div v-if="items.length" class="pv-toolbar">
          <div class="pv-search">
            <i class="ph ph-magnifying-glass" aria-hidden="true" />
            <input v-model="listQuery" type="text" spellcheck="false" placeholder="搜索名称、插件 id 或发布者" aria-label="搜索已安装插件" />
            <button v-if="listQuery" type="button" class="pv-search-clear" aria-label="清空搜索" @click="listQuery = ''">✕</button>
          </div>
          <div class="pv-filter-group" role="group" aria-label="按状态筛选">
            <button
              v-for="option in listFilterOptions"
              :key="'plf-' + option.id"
              type="button"
              class="pv-filter-chip"
              :class="{ active: listFilter === option.id }"
              :aria-pressed="listFilter === option.id"
              @click="listFilter = option.id"
            >
              {{ option.label }}<span class="pv-filter-count">{{ option.count }}</span>
            </button>
          </div>
        </div>
        <div v-if="!items.length && !listError" class="pv-empty">
          {{ listLoading ? "正在读取数据卷的插件目录…" : "plugins/ 下没有可识别的插件目录：用上方「上传安装 .zip」，或看下方「手工安装」。" }}
        </div>
        <div v-else-if="!filteredItems.length" class="pv-empty">
          当前搜索或筛选下没有匹配的插件。
          <button type="button" class="pv-mini-link" @click="resetListFilter">清空搜索与筛选</button>
        </div>
        <div v-else class="pv-list">
          <div
            v-for="p in filteredItems"
            :key="p.id"
            class="pv-item"
            :class="{ 'is-off': !p.enabled, 'is-bad': p.invalid || !p.compatible }"
          >
            <div class="pv-body">
              <div class="pv-line1">
                <span class="pv-dot" :class="statusOf(p).cls" />
                <b class="pv-name">{{ p.name || p.id }}</b>
                <span class="pv-ver mono">v{{ p.version || "—" }}</span>
                <span class="tag" :class="schemaBadge(p).cls">{{ schemaBadge(p).label }}</span>
                <span class="pv-state">{{ statusOf(p).label }}</span>
              </div>
              <div class="pv-line2 mono">
                <span>{{ p.id }}</span>
                <template v-if="p.publisherId">
                  <span class="sep">·</span>
                  <span>发布者 {{ p.publisherId }}</span>
                </template>
                <span class="sep">·</span>
                <span>host.api {{ hostRange(p) }}</span>
              </div>
              <div v-if="p.installed && !p.invalid" class="pv-line3">
                <span :class="p.authorized ? 'st-ok' : 'st-warn'">
                  {{ p.authorized ? authorizeText(p) : (p.schema === 2 ? "需授权" : "无授权面") }}
                </span>
                <template v-if="pendingCount(p)">
                  <span class="sep">·</span>
                  <span class="st-warn">授权滞后：{{ pendingCount(p) }} 个渠道待补</span>
                </template>
              </div>
              <div v-if="p.invalid" class="pv-raw st-err">无效原因：{{ p.reason }}</div>
              <div v-else-if="!p.compatible" class="pv-raw st-err">不兼容原因：{{ p.compatReason }}</div>
              <div v-if="p.lastError" class="pv-raw st-err">最近错误：{{ p.lastError }}</div>
            </div>
            <div class="pv-acts">
              <button
                class="btn btn-sm"
                :disabled="!!busy || p.invalid || !p.compatible || !p.installed"
                :title="p.compatible && !p.invalid ? '' : p.invalid ? p.reason : p.compatReason"
                @click="onToggle(p, !p.enabled)"
              >
                {{ busy === `toggle:${p.id}` ? "处理中…" : p.enabled ? "停用" : "启用" }}
              </button>
              <button
                class="btn btn-sm btn-ghost"
                :disabled="!!busy || p.schema !== 2 || p.invalid"
                :title="p.schema === 2 ? '' : '只有 schema v2 的 provider 插件有权限与渠道授权面'"
                @click="openAuthorize(p)"
              >
                <i class="ph ph-shield-check" />授权范围
              </button>
              <button
                class="btn btn-sm btn-ghost"
                :disabled="!!busy || p.invalid || bindDenied"
                :title="bindDenied ? bindDenyReason : ''"
                @click="openBind(p)"
              >
                <i class="ph ph-plugs-connected" />渠道绑定
              </button>
              <button class="btn btn-sm btn-ghost pv-del" :disabled="!!busy" @click="onUninstall(p)">卸载</button>
            </div>
          </div>
        </div>
      </div>

      <!-- ④ 手工安装 -->
      <div class="card">
        <button type="button" class="pv-fold" @click="manualOpen = !manualOpen">
          <i class="ph" :class="manualOpen ? 'ph-caret-down' : 'ph-caret-right'" />
          手工安装（不经过上传口：直接往数据卷放目录）
          <span class="pv-fold-hint">{{ manualOpen ? "收起" : "展开" }}</span>
        </button>
        <div v-if="manualOpen" class="pv-fold-body">
          <ol class="pv-steps">
            <li>解压到 <code>&lt;数据卷&gt;/plugins/&lt;manifest.id&gt;/</code> —— 目录名必须等于插件 <code>id</code>，扫描只认目录不认 zip。</li>
            <li>重启容器使扫描收录。</li>
            <li>回本页点「启用」（新插件默认是关闭状态）。</li>
          </ol>
          <div class="feed-note">
            容器内路径是 <code>/data/plugins/&lt;id&gt;/</code>，对应宿主的数据卷（compose 默认 <code>../gateway-data</code>）；
            若另设了 <code>AGENTHUB_PLUGIN_DIR</code>，以该变量指向的目录为准。目录名与 <code>id</code> 不一致时，
            列表会把这一项标成「无效」并给出原因，而不是静默跳过。
          </div>
        </div>
      </div>
    </div>

    <!-- 授权面板 -->
    <el-dialog v-model="authOpen" class="pv-dialog" width="600px" align-center append-to-body>
      <template #header>
        <div class="pvd-head">
          <div class="pvd-title">授权范围 · {{ authTarget?.name }}</div>
          <div class="pvd-sub">
            容器里装完不会自动启用、也不会自动绑渠道：新包一落地就被停用并收回自动授予的权限与渠道，
            要人逐条勾完再启用。这是安全默认（逃生门是 compose 环境变量 <code>{{ TRUST_ENV_NAME }}=1</code>）。
          </div>
        </div>
      </template>
      <div class="pvd-body">
        <div class="pvd-field">
          <div class="pvd-label">权限（{{ authTarget?.id }} v{{ authTarget?.version || "—" }} 已签声明）</div>
          <el-select
            v-model="authPerms"
            multiple
            collapse-tags
            collapse-tags-tooltip
            class="f-el-select"
            popper-class="glass-popper"
            style="width: 100%"
            placeholder="选择要授予的权限"
          >
            <el-option
              v-for="o in authTarget?.permissions || []"
              :key="o.value"
              :value="o.value"
              :label="o.label"
              :disabled="!o.grantable"
            />
          </el-select>
          <div class="pvd-note">必选权限已按清单默认勾上（不勾后端判未授权）；标「能力声明」的项由宿主固定授予，勾选无效。</div>
        </div>
        <div class="pvd-field">
          <div class="pvd-label">
            渠道（决定哪些渠道的模型调用交给这个第三方进程）
            <span class="pvd-tools">
              <button class="pv-mini-link" @click="selectAllChannels">全选（{{ authAllChannels.length }}）</button>
              <button class="pv-mini-link" @click="clearChannels">清空</button>
            </span>
          </div>
          <el-select
            v-model="authChannels"
            multiple
            filterable
            collapse-tags
            collapse-tags-tooltip
            class="f-el-select"
            popper-class="glass-popper"
            style="width: 100%"
            placeholder="默认一个都不选：要交给它执行的渠道请显式勾上"
          >
            <el-option v-for="c in authAllChannels" :key="c" :value="c" :label="channelOptionLabel(c)" />
          </el-select>
          <div v-if="authPending.length" class="pvd-note st-warn">
            授权滞后：签名清单新增了 {{ authPending.length }} 个渠道而授权快照还没覆盖
            <button class="pv-mini-link" @click="addPendingChannels">把这些渠道并回本次授权</button>
          </div>
        </div>
        <div v-if="authError" class="pvd-err">{{ authError }}</div>
      </div>
      <template #footer>
        <div class="pvd-foot">
          <span class="pvd-count mono">权限 {{ authPerms.length }} / 渠道 {{ authChannels.length }}</span>
          <button class="btn btn-sm" @click="authOpen = false">取消</button>
          <button class="btn btn-sm btn-cta" :disabled="authBusy" @click="submitAuthorize">
            {{ authBusy ? "保存中…" : "保存授权" }}
          </button>
        </div>
      </template>
    </el-dialog>

    <!-- 渠道绑定面板 -->
    <el-dialog v-model="bindOpen" class="pv-dialog" width="560px" align-center append-to-body>
      <template #header>
        <div class="pvd-head">
          <div class="pvd-title">渠道绑定 · {{ bindPlugin?.name || bindPlugin?.id }}</div>
          <div class="pvd-sub">
            开关写的是网关的执行来源绑定：<b>已固定</b>=该渠道的模型调用交给本插件进程；关掉则回落到自定义提供商
            （没有可用的自定义提供商时该渠道不可用）。
          </div>
        </div>
      </template>
      <div class="pvd-body">
        <div v-if="bindDenied" class="pv-deny">
          <div class="pv-deny-title">渠道绑定在当前形态不可用</div>
          <div class="pv-deny-reason">{{ bindDenyReason }}</div>
        </div>
        <div v-else-if="bindError" class="pvd-err">{{ bindError }}</div>
        <div v-else-if="servicesLoading && !bindRows.length" class="pv-empty">正在读取执行来源表…</div>
        <div v-else-if="!bindRows.length" class="pv-empty">
          {{
            bindPlugin?.running
              ? "这个插件当前没有可接管的执行渠道：通常是清单未声明渠道，或渠道已被自定义提供商占用。"
              : "插件未运行：执行来源要等子进程注册出来才会出现在这张表里，请先「启用」。"
          }}
        </div>
        <div v-else class="pvd-list">
          <div v-for="s in bindRows" :key="s.channel" class="pvd-row">
            <div class="pvd-info">
              <div class="pvd-name">{{ channelName(s.channel) }} <span class="pvd-id mono">{{ s.channel }}</span></div>
              <div class="pvd-meta mono">
                <span :class="s.bound || s.selected ? 'st-ok' : 'st-dim'">{{ rowState(s) }}</span>
                <span class="sep">·</span>
                <span :class="s.ready ? 'st-ok' : 'st-warn'">{{ s.ready ? "就绪" : "未就绪" }}</span>
                <span class="sep">·</span>
                <span>目录 {{ s.catalogMode === "public" ? "免账号" : "逐账号" }}</span>
              </div>
              <div v-if="!s.ready && rowBlock(s)" class="pvd-block">{{ rowBlock(s) }}</div>
            </div>
            <div
              class="switch"
              :class="{ on: !!s.bound, dim: !s.bound && !s.ready }"
              role="switch"
              :aria-checked="!!s.bound"
              :title="s.bound ? '取消绑定，交回宿主' : s.ready ? '把该渠道的执行固定给本插件' : rowBlock(s)"
              @click="onBindToggle(s, !s.bound)"
            ></div>
          </div>
        </div>
        <div v-if="!bindDenied && bindReadyCount" class="pv-bulk">
          <button class="btn btn-sm btn-cta" :disabled="!!bindBusy" @click="onBindAllReady">
            {{ bindBusy === "bind-all" ? "绑定中…" : `一键绑定全部可用渠道（${bindReadyCount}）` }}
          </button>
        </div>
        <div v-if="!bindDenied && bindMissing.length" class="pvd-note">
          另有 {{ bindMissing.length }} 个渠道在签名清单里但还没进执行来源表：{{ bindMissing.join("、") }}
        </div>
      </div>
      <template #footer>
        <div class="pvd-foot">
          <span class="pvd-count mono">{{ bindRows.length }} 条来源</span>
          <button class="btn btn-sm btn-ghost" :disabled="!!bindBusy || bindDenied" @click="loadServices()">重新读取</button>
          <button class="btn btn-sm" @click="bindOpen = false">关闭</button>
        </div>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
/* 页头三行（标题 / 定位说明 / 状态行）：状态行是这页最重要的一行事实，不放正文里 */
.ph-main {
  min-width: 0;
}
.ph-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-dim, var(--text-3));
}
.ph-status .sep,
.pv-line2 .sep,
.pvd-meta .sep,
.pvd-note .sep {
  opacity: 0.5;
}
.st-ok {
  color: var(--accent-strong);
}
.st-warn {
  color: var(--warn);
}
.st-err,
.pv-raw.st-err,
.pvd-err {
  color: var(--danger);
}
.st-dim {
  color: var(--text-dim, var(--text-3));
}
.hidden-file {
  display: none;
}

/* 概览统计条 */
.pv-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
}
.pv-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r-sm);
  background: var(--bg-soft, rgba(255, 255, 255, 0.03));
}
.pv-stat.is-warn { border-color: color-mix(in srgb, var(--warn) 45%, var(--line)); }
.pv-stat-label { font-size: 11px; color: var(--text-dim, var(--text-3)); }
.pv-stat-num {
  font-size: 21px;
  font-weight: 700;
  line-height: 1.2;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.pv-stat-num.ok { color: var(--accent-strong); }
.pv-stat-num.warn { color: var(--warn); }
.pv-stat-note { font-size: 10.5px; color: var(--text-dim, var(--text-3)); }

/* 已安装插件工具栏：搜索 + 状态筛选 */
.pv-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin-bottom: 10px;
}
.pv-search {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 220px;
  min-width: 180px;
  height: 30px;
  padding: 0 8px 0 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-ctl, 8px);
  background: var(--bg-soft, rgba(255, 255, 255, 0.03));
  color: var(--text-dim, var(--text-3));
  transition: border-color 0.15s;
}
.pv-search:focus-within { border-color: var(--accent-line, var(--accent)); }
.pv-search .ph { font-size: 13px; flex: none; }
.pv-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  font-family: var(--font-ui);
}
.pv-search input::placeholder { color: var(--text-3); }
.pv-search-clear {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--accent-dim);
  color: var(--text-2);
  font-size: 10px;
  cursor: pointer;
  flex: none;
}
.pv-filter-group { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 5px; }
.pv-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--r-pill, 999px);
  background: var(--bg-soft, rgba(255, 255, 255, 0.03));
  color: var(--text-2);
  font-size: 11.5px;
  font-family: var(--font-ui);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.pv-filter-chip:hover { border-color: var(--line-strong); color: var(--text); }
.pv-filter-chip.active {
  border-color: var(--accent-line, var(--accent));
  background: var(--accent-dim);
  color: var(--accent-strong);
}
.pv-filter-count { font-size: 10px; color: var(--text-dim, var(--text-3)); font-variant-numeric: tabular-nums; }
.pv-filter-chip.active .pv-filter-count { color: var(--accent-strong); }
.pv-empty .pv-mini-link { margin-left: 6px; }

/* feed 区 */
.feed-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.feed-input {
  flex: 1;
  min-width: 0;
}
.feed-input:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.feed-note {
  margin-top: 8px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-dim, var(--text-3));
  overflow-wrap: anywhere;
}
.feed-note code,
.pvd-sub code,
.pv-steps code {
  font-family: var(--font-code);
  font-size: 11px;
  padding: 0 4px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.06);
  color: var(--text);
}

/* 可安装表 */
.col-act {
  text-align: center;
  white-space: nowrap;
}
.bulk-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--line);
}
.bulk-note {
  font-size: 11px;
  color: var(--text-dim, var(--text-3));
}

/* 插件列表：一行一张卡，信息按「状态 → 身份 → 授权 → 异常原文」纵向排 */
.pv-empty {
  padding: 18px 0;
  text-align: center;
  font-size: 12px;
  color: var(--text-dim, var(--text-3));
}
.pv-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pv-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 13px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line);
  background: var(--bg-soft, rgba(255, 255, 255, 0.03));
  transition: border-color 0.2s ease, background 0.2s ease;
}
.pv-item:hover {
  border-color: var(--line-strong);
  background: rgba(255, 255, 255, 0.05);
}
:root[data-theme="light"] .pv-item:hover {
  background: rgba(15, 23, 42, 0.03);
}
.pv-item.is-off {
  opacity: 0.78;
}
.pv-item.is-bad {
  border-color: rgba(242, 109, 109, 0.32);
}
.pv-body {
  min-width: 0;
  flex: 1;
}
.pv-line1 {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
.pv-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}
.pv-ver {
  font-size: 10.5px;
  color: var(--text-dim, var(--text-3));
}
.pv-state {
  font-size: 11px;
  color: var(--text-dim, var(--text-3));
}
.pv-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--text-dim, #85919f);
}
.pv-dot.ok {
  background: var(--accent);
  box-shadow: 0 0 7px var(--accent-dim);
}
.pv-dot.warn {
  background: var(--warn);
}
.pv-dot.bad {
  background: var(--danger);
}
.pv-dot.dim {
  background: var(--text-3);
}
.pv-line2,
.pv-line3 {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-dim, var(--text-3));
  overflow-wrap: anywhere;
}
.pv-line3 {
  font-family: var(--font-ui);
}
.pv-raw {
  margin-top: 6px;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 11px;
  line-height: 1.5;
  background: var(--danger-dim);
  border: 1px solid rgba(242, 109, 109, 0.24);
  overflow-wrap: anywhere;
}
.pv-acts {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.pv-del {
  color: var(--danger);
}

/* 折叠面板 */
.pv-fold {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 0;
  border: none;
  background: none;
  cursor: pointer;
  text-align: left;
  font-family: var(--font-ui);
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}
.pv-fold-hint {
  margin-left: auto;
  font-size: 11px;
  font-weight: 400;
  color: var(--text-dim, var(--text-3));
}
.pv-fold-body {
  margin-top: 10px;
}
.pv-steps {
  margin: 0;
  padding-left: 20px;
  font-size: 12px;
  line-height: 1.9;
  color: var(--text-dim, var(--text-2));
}
.pv-steps li + li {
  margin-top: 2px;
}

/* 弹窗 */
.pvd-title {
  font-size: 14px;
  font-weight: 700;
  color: var(--text);
}
.pvd-sub {
  margin-top: 4px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-dim, var(--text-3));
  overflow-wrap: anywhere;
}
.pvd-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.pvd-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pvd-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
}
.pvd-tools {
  margin-left: auto;
  display: inline-flex;
  gap: 8px;
}
.pv-mini-link {
  border: none;
  background: none;
  padding: 0;
  cursor: pointer;
  font-family: var(--font-ui);
  font-size: 11px;
  color: var(--accent-strong);
}
.pv-mini-link:hover {
  text-decoration: underline;
}
.pvd-note {
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-dim, var(--text-3));
  overflow-wrap: anywhere;
}
.pvd-err {
  padding: 7px 10px;
  border-radius: 6px;
  font-size: 11.5px;
  line-height: 1.5;
  background: var(--danger-dim);
  border: 1px solid rgba(242, 109, 109, 0.26);
  overflow-wrap: anywhere;
}
.pvd-list {
  max-height: 46vh;
  overflow: auto;
}
.pvd-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 2px;
  border-top: 1px solid var(--line);
}
.pvd-row:first-child {
  border-top: none;
}
.pvd-info {
  min-width: 0;
}
.pvd-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.pvd-id {
  font-size: 10.5px;
  font-weight: 400;
  color: var(--text-dim, var(--text-3));
}
.pvd-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 3px;
  font-size: 11px;
  color: var(--text-dim, var(--text-3));
}
.pvd-block {
  margin-top: 4px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--warn);
  overflow-wrap: anywhere;
}
.pv-deny {
  padding: 12px 14px;
  border-radius: var(--r-sm);
  border: 1px solid var(--line-strong);
  background: var(--bg-soft, rgba(255, 255, 255, 0.03));
}
.pv-deny-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.pv-deny-reason {
  margin-top: 5px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-dim, var(--text-3));
}
.pv-bulk {
  display: flex;
  justify-content: flex-end;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.pvd-foot {
  display: flex;
  align-items: center;
  gap: 8px;
}
.pvd-count {
  margin-right: auto;
  font-size: 11px;
  color: var(--text-dim, var(--text-3));
}
</style>
