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
<!-- 容器（Docker）形态登录后的第一屏：一屏回答「这台对外服务现在健康吗」。

     数据源全部是容器管理面（/api/status + /api/readyz）与两端共用 RPC
     （localgw_stats_overview / _detail、proxy_poolsync_status、proxy_oplog_list、localgw_keys_list），
     本页**不产生任何示例数据**：取不到的字段一律显示 "-"，整块取不到就在卡内显示原因。

     三处口径必须钉住，改代码的人很容易顺手算错：
       · localgw_stats_overview.kpis.successRate 是 0~100 的百分数，展示前不要再 ×100；
         而 localgw_status.errRate 是 0~1 的比例，两处并存时各自的换算不能互抄。
       · /api/readyz 返回 false 不是故障：空池（没有任何在线账号）是合法状态，
         文案只能是「号池为空 · 去同步」，写成"异常/故障"就是在误导运维。
       · 渠道行的在线数 / 总数 / 今日用量来自 /api/status 里 pool.poolSummary() 的展开字段
         （accountCount / onlineCount / todayReq / todayTokens）。这些字段在 GatewayStatus
         的类型上是索引签名（unknown），所以逐字段做数值归一，缺字段回落 0 而不是崩。 -->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { commandMode, denyReason } from "../../api/caps";
import {
  downloadBackup,
  getStatus,
  getReady,
  exportStatsCsv,
  pluginsList,
  type GatewayPlugin,
  type GatewayStatus,
} from "../../api/gateway";
import {
  localgwKeysList,
  localgwStatsDetail,
  localgwStatsOverview,
  localgwStatus,
  onUpdateEvent,
  proxyOpLogList,
  proxyPoolsyncRun,
  proxyPoolsyncStatus,
  type LocalgwStatsBucket,
  type LocalgwStatsOverview,
  type LocalgwStatus,
  type ProxyOpLogRow,
  type ProxyPoolSyncStatus,
} from "../../api/ipc";
import { useAppStore } from "../../stores/app";
import { channelName, fmtAgo, fmtDate, fmtInt, fmtK, fmtMs, fmtTime } from "../proxy/format";

const app = useAppStore();

// ===== 取值归一：/api/status 的 localgw 与 channels 是 unknown 形状，逐字段兜底 =====
const num = (v: unknown): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return 0;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : String(v));
const bool = (v: unknown): boolean => v === true || v === "true";
const errText = (e: unknown, fallback: string): string => {
  const m = e instanceof Error ? e.message : String(e || "");
  return m || fallback;
};

// ===== 页面数据（每卡独立状态：一块坏了不拖整页）=====
const status = ref<GatewayStatus | null>(null);
const statusErr = ref("");
const statusLoading = ref(true);
const ready = ref<boolean | null>(null);

const lgw = ref<LocalgwStatus | null>(null);
const ov = ref<LocalgwStatsOverview | null>(null);
const gwErr = ref("");

const keyRows = ref<ReturnType<typeof Array.prototype.slice> | never[] | null>(null);
const keyCount = ref<number | null>(null);

const sync = ref<ProxyPoolSyncStatus | null>(null);
const syncErr = ref("");
const syncing = ref(false);
const syncRun = ref<{ added: number; updated: number; skipped: number; removed: number; pulled: number; summary: string } | null>(null);

const plugins = ref<GatewayPlugin[] | null>(null);
const pluginErr = ref("");

const anomCodes = ref<{ code: string; count: number }[]>([]);
const anomPool = ref<ProxyOpLogRow[]>([]);
const anomErr = ref("");
const gwWindowErr = ref("");

const exporting = ref(false);
const backingUp = ref(false);
const actionErr = ref("");

/** 数据推进到的时刻（每次重载刷新，卡片右上角显示"更新于"） */
const updatedAt = ref(0);
/** 异常归因的时间锚：近 2h 的窗口起点，跟着重载时刻走而不是挂载时刻 */
const nowTs = ref(Date.now());
const TWO_HOURS = 7200000;

// ===== 顶部状态条 =====
const encLabel = computed(() => {
  const e = str(status.value?.encryption).toLowerCase();
  if (!e) return "未知";
  if (e === "plaintext" || e === "none" || e === "off") return "未加密（明文）";
  return `已加密（${str(status.value?.encryption).toUpperCase()}）`;
});
const readyState = computed<"ok" | "empty" | "unknown">(() => (ready.value === true ? "ok" : ready.value === false ? "empty" : "unknown"));
const gwRunning = computed(() => (lgw.value ? lgw.value.running : bool(status.value?.localgw?.running)));
const gwPort = computed(() => (lgw.value?.port ? lgw.value.port : num(status.value?.localgw?.port)));
const gwBind = computed(() => str(lgw.value?.bind || status.value?.localgw?.bind));
const gwValidKeys = computed(() => (lgw.value ? lgw.value.validKeys : num(status.value?.localgw?.validKeys)));

// ===== 号池卡 =====
type PoolRow = { id: string; display: string; online: number; total: number; todayReq: number; todayTokens: number };
const poolRows = computed<PoolRow[]>(() =>
  (status.value?.channels || []).map((c) => {
    const raw = c as unknown as Record<string, unknown>;
    return {
      id: str(c.id),
      display: str(c.display) || channelName(str(c.id)),
      online: num(c.onlineCount ?? raw.accountCount ? (c.onlineCount ?? raw.onlineCount) : raw.onlineCount),
      total: num(raw.accountCount),
      todayReq: num(raw.todayReq),
      todayTokens: num(raw.todayTokens),
    };
  }),
);
const poolTotal = computed(() => {
  const rows = poolRows.value;
  return {
    online: rows.reduce((s, r) => s + r.online, 0),
    total: rows.reduce((s, r) => s + r.total, 0),
    req: rows.reduce((s, r) => s + r.todayReq, 0),
    tokens: rows.reduce((s, r) => s + r.todayTokens, 0),
  };
});
/** 号池里一个账号都没有（不只是"都不在线"）——空池首启引导的判定条件 */
const poolHasNoAccount = computed(() => poolTotal.value.total === 0);
const showGuide = computed(() => readyState.value === "empty" && poolHasNoAccount.value);

// ===== 网关今日 =====
const k = computed(() => ov.value?.kpis ?? null);
const successRateText = computed(() => {
  const req = num(k.value?.req);
  if (!req) return "—";
  return `${num(k.value?.successRate).toFixed(1)}%`;
});
const activeKeysText = computed(() => {
  const v = k.value?.activeKeys;
  return v === undefined || v === null ? "-" : fmtInt(num(v));
});

// ===== 趋势卡（近 24h 双序列：请求 / token）=====
const trend = computed<LocalgwStatsBucket[]>(() => ov.value?.trend ?? []);
const CW = 720;
const CH = 170;
const PT = 14;
const PB = 24;
const PL = 46;
const PR = 46;

/** 轴上限取整到 1/2/5×10^n：不取整会出现"上限 137"这种没法读的刻度 */
function niceCeil(v: number): number {
  if (v <= 5) return 5;
  const mag = Math.pow(10, Math.floor(Math.log10(v)));
  const norm = v / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return step * mag;
}
function axisLabel(v: number): string {
  if (v === 0) return "0";
  if (v >= 1000) return fmtK(v);
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);
}
function hourLabel(key: string | number): string {
  const d = new Date(Number(key) || 0);
  if (Number.isNaN(d.getTime())) return "-";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:00`;
}

const chart = computed(() => {
  const t = trend.value;
  const n = t.length;
  const reqs = t.map((b) => num(b.req));
  const toks = t.map((b) => num(b.tokens));
  const innerW = CW - PL - PR;
  const innerH = CH - PT - PB;
  const maxReq = niceCeil(Math.max(...reqs, 1));
  const maxTok = niceCeil(Math.max(...toks, 1));
  const xAt = (i: number) => (n <= 1 ? PL + innerW / 2 : PL + (i / (n - 1)) * innerW);
  const yReq = (v: number) => PT + (1 - v / maxReq) * innerH;
  const yTok = (v: number) => PT + (1 - v / maxTok) * innerH;
  const lineOf = (vals: number[], yf: (v: number) => number) => vals.map((v, i) => `${xAt(i).toFixed(1)},${yf(v).toFixed(1)}`).join(" ");
  const reqLine = lineOf(reqs, yReq);
  const tokLine = lineOf(toks, yTok);
  // 面积只在桶数 >1 时构得成：单桶拼出 "L L" 是非法路径段，浏览器会报解析错
  const reqArea = n > 1 ? `M ${reqLine.split(" ").join(" L ")} L ${xAt(n - 1).toFixed(1)},${(CH - PB).toFixed(1)} L ${xAt(0).toFixed(1)},${(CH - PB).toFixed(1)} Z` : "";
  const bandW = n ? innerW / n : innerW;
  const bands = t.map((b, i) => ({
    x: (PL + i * bandW).toFixed(1),
    w: bandW.toFixed(1),
    title: `${hourLabel(b.key)} · 请求 ${fmtInt(num(b.req))} · Token ${fmtInt(num(b.tokens))} · 失败 ${fmtInt(num(b.err))}`,
  }));
  const ticks = [0, 0.5, 1].map((f) => ({
    y: (PT + (1 - f) * innerH).toFixed(1),
    left: axisLabel(maxReq * f),
    right: axisLabel(maxTok * f),
  }));
  const xLabels = (() => {
    if (!n) return [];
    const idx = n <= 3 ? t.map((_, i) => i) : [0, Math.floor((n - 1) / 2), n - 1];
    return idx.map((i) => ({ x: xAt(i).toFixed(1), label: hourLabel(t[i].key) }));
  })();
  const sumReq = reqs.reduce((s, v) => s + v, 0);
  const sumTok = toks.reduce((s, v) => s + v, 0);
  const sumErr = reqs.reduce((s, _, i) => s + num(t[i].err), 0);
  const single = n ? { x: xAt(0).toFixed(1), yReq: yReq(reqs[0]).toFixed(1), yTok: yTok(toks[0]).toFixed(1) } : { x: String(PL), yReq: String(PT), yTok: String(PT) };
  return { n, reqLine, tokLine, reqArea, bands, ticks, xLabels, sumReq, sumTok, sumErr, single };
});

// ===== 同步卡 =====
const syncSummary = computed(() => {
  const s = syncRun.value ? syncRun.value.summary : str(sync.value?.lastSummary);
  return s || "-";
});
const syncConfigured = computed(() => (sync.value ? sync.value.configured : bool(status.value?.today?.webdavConfigured)));

// ===== 插件卡 =====
const pluginStat = computed(() => {
  const list = plugins.value || [];
  const installed = list.filter((p) => p.installed);
  return {
    installed: installed.length,
    running: installed.filter((p) => p.running).length,
    needAuth: installed.filter((p) => p.authorized === false).length,
    invalid: installed.filter((p) => p.invalid),
  };
});

// ===== 逐块加载（任一失败只影响该卡）=====
async function loadStatus() {
  try {
    status.value = await getStatus();
    statusErr.value = "";
  } catch (e) {
    statusErr.value = errText(e, "服务状态加载失败");
  } finally {
    statusLoading.value = false;
  }
  try {
    ready.value = await getReady();
  } catch (e) {
    // 401 之类才是真的读不到；空池的 503 已在 getReady 内归一为 false
    ready.value = null;
    statusErr.value = errText(e, "就绪探针读取失败");
  }
}

async function loadGateway() {
  const errs: string[] = [];
  try {
    const [ovr, st] = await Promise.all([localgwStatsOverview({ range: "today" }), localgwStatus().catch(() => null)]);
    ov.value = ovr;
    if (st) lgw.value = st;
  } catch (e) {
    errs.push(errText(e, "今日用量加载失败"));
  }
  try {
    const keys = await localgwKeysList();
    keyCount.value = Array.isArray(keys) ? keys.length : null;
    keyRows.value = null;
  } catch (e) {
    errs.push(`API Key 列表读取失败：${errText(e, "未知原因")}`);
  }
  gwErr.value = errs.join("；");
}

async function loadSync() {
  try {
    sync.value = await proxyPoolsyncStatus();
    syncErr.value = "";
  } catch (e) {
    syncErr.value = errText(e, "号池同步状态加载失败");
  }
}

async function loadPlugins() {
  try {
    plugins.value = await pluginsList();
    pluginErr.value = "";
  } catch (e) {
    pluginErr.value = errText(e, "插件列表加载失败");
  }
}

/** 异常卡：今日 error 明细按错误码归并后只看近 2h，另取号池侧近 2h 的 error 日志 */
async function loadAnomaly() {
  nowTs.value = Date.now();
  const from = nowTs.value - TWO_HOURS;
  try {
    const [detail, oplog] = await Promise.all([
      localgwStatsDetail({ range: "today", from, to: nowTs.value, status: "error", limit: 500, offset: 0 }),
      proxyOpLogList({ from, to: nowTs.value, level: "error", limit: 12, offset: 0 }).catch(() => null),
    ]);
    const map = new Map<string, number>();
    for (const r of detail.rows || []) {
      const code = str(r.errCode).trim() || (r.status === "cancelled" ? "cancelled" : "（无错误码）");
      map.set(code, (map.get(code) || 0) + 1);
    }
    anomCodes.value = [...map.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count).slice(0, 6);
    anomPool.value = oplog?.rows || [];
    gwWindowErr.value = "";
  } catch (e) {
    anomCodes.value = [];
    anomPool.value = [];
    gwWindowErr.value = errText(e, "近 2h 异常数据加载失败");
  }
}

async function reload() {
  await Promise.all([loadStatus(), loadGateway(), loadSync(), loadPlugins(), loadAnomaly()]);
  updatedAt.value = Date.now();
}

// ===== 号池同步（写命令：容器按能力清单置灰，桌面 commandMode 回 undefined 视为可用）=====
const syncDisabled = computed(() => commandMode("proxy_poolsync_run") === "deny");
const syncDisabledReason = computed(() => denyReason("proxy_poolsync_run") || "");

async function runPoolSync() {
  if (syncing.value || syncDisabled.value) return;
  syncing.value = true;
  syncErr.value = "";
  try {
    const r = await proxyPoolsyncRun("");
    if (r && r.ok === false) {
      syncErr.value = str(r.message) || "同步未执行";
    } else {
      syncRun.value = {
        added: num(r?.added),
        updated: num(r?.updated),
        skipped: num(r?.skipped),
        removed: num(r?.removed),
        pulled: num(r?.pulled),
        summary: str(r?.summary),
      };
    }
  } catch (e) {
    syncErr.value = errText(e, "号池同步调用失败");
  } finally {
    syncing.value = false;
    await Promise.all([loadSync(), loadStatus(), loadAnomaly()]);
  }
}

// ===== 动作条 =====
function gotoPage(module: string, page: string) {
  app.activeModule = module as typeof app.activeModule;
  app.setPage(page);
}

async function doExportCsv() {
  if (exporting.value) return;
  exporting.value = true;
  actionErr.value = "";
  try {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    await exportStatsCsv({ from: d.getTime(), to: Date.now(), limit: 50000 });
  } catch (e) {
    actionErr.value = errText(e, "导出用量 CSV 失败");
  } finally {
    exporting.value = false;
  }
}

async function doBackup() {
  if (backingUp.value) return;
  backingUp.value = true;
  actionErr.value = "";
  try {
    await downloadBackup();
  } catch (e) {
    actionErr.value = errText(e, "备份下载失败");
  } finally {
    backingUp.value = false;
  }
}

// ===== 事件驱动刷新：容器里 proxy/localgw 的事件流是通的（/api/status.realtime）=====
let offEvent: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
function scheduleReload() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = undefined;
    reload();
  }, 1500);
}

onMounted(() => {
  reload();
  offEvent = onUpdateEvent((e) => {
    const p = e as { event?: string; type?: string };
    if (p.event !== "proxy" && p.event !== "localgw") return;
    scheduleReload();
  });
});
onUnmounted(() => {
  if (offEvent) offEvent();
  if (timer) clearTimeout(timer);
});
</script>

<template>
  <section class="page">
    <div class="page-body">
      <!-- 顶部状态条：先回答"这是哪台、什么版本、就绪没有" -->
      <div class="card status-bar">
        <div class="sb-left">
          <span class="sb-title">容器服务总览</span>
          <span class="pill">
            <i class="dot" :class="readyState === 'ok' ? 'dot-ok' : readyState === 'empty' ? 'dot-dim' : 'dot-warn'"></i>
            <template v-if="readyState === 'ok'">网关就绪</template>
            <template v-else-if="readyState === 'empty'">号池为空 · 去同步</template>
            <template v-else>就绪状态未知</template>
          </span>
          <span class="pill">
            <i class="dot" :class="gwRunning ? 'dot-ok' : 'dot-err'"></i>
            本地网关 {{ gwRunning ? "运行中" : "未运行" }}
            <em v-if="gwPort">· {{ gwBind || "0.0.0.0" }}:{{ gwPort }}</em>
          </span>
        </div>
        <div class="sb-right">
          <span class="sb-meta">版本 <b class="mono">{{ str(status?.version) || "-" }}</b></span>
          <span class="sb-meta">平台 <b class="mono">{{ str(status?.platform) || "-" }}</b></span>
          <span class="sb-meta">加密 <b class="mono">{{ encLabel }}</b></span>
          <span class="sb-meta" :title="str(status?.dataDir)">数据目录 <b class="mono">{{ str(status?.dataDir) || "-" }}</b></span>
          <button class="btn btn-sm" @click="reload">刷新</button>
        </div>
      </div>
      <div v-if="statusErr" class="card err-card"><div class="set-desc err-text">{{ statusErr }}</div></div>

      <!-- 空池首启引导：空池是合法状态，不是故障，所以给三步而不是报错 -->
      <div v-if="showGuide" class="card guide-card">
        <div class="card-title">
          号池为空 · 首次启动引导
          <span class="right">空池是合法状态：网关只是暂时没有可用上游账号，服务本身没有故障</span>
        </div>
        <div class="guide-grid">
          <div class="guide-step">
            <div class="gs-no mono">1</div>
            <div class="gs-body">
              <div class="gs-title">配置 WebDAV / S3</div>
              <div class="gs-desc">号池同步要一个共享存储作为多设备的中转。桌面版登录后在「设置 · WebDAV」配好，容器里同样这一份配置生效。</div>
              <button class="btn btn-sm" @click="app.openSettings('webdav')">去配置共享存储</button>
            </div>
          </div>
          <div class="guide-step">
            <div class="gs-no mono">2</div>
            <div class="gs-body">
              <div class="gs-title">立即同步号池</div>
              <div class="gs-desc">把桌面版推上来的账号包拉到本机；同步完成后就绪灯才会转绿。</div>
              <button class="btn btn-sm btn-primary" :disabled="syncDisabled || syncing" :title="syncDisabledReason" @click="runPoolSync">
                {{ syncing ? "同步中…" : "立即同步号池" }}
              </button>
            </div>
          </div>
          <div class="guide-step">
            <div class="gs-no mono">3</div>
            <div class="gs-body">
              <div class="gs-title">生成 API Key</div>
              <div class="gs-desc">给下游客户端发一把网关密钥，它们才能带着 Key 调用；有效 Key 数决定"有没有人接得进来"。</div>
              <button class="btn btn-sm" @click="gotoPage('localgw', 'keys')">去生成 API Key</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 首屏骨架：只等 /api/status 这一发，卡片数据各自失败各自说 -->
      <div v-if="statusLoading && !status" class="card skeleton-card">
        <div class="sk-line w-30"></div>
        <div class="sk-line w-70"></div>
        <div class="sk-line w-50"></div>
        <div class="sk-foot">正在读取容器管理面 /api/status …</div>
      </div>

      <template v-else>
        <div class="ov-grid">
          <!-- 号池卡 -->
          <div class="card">
            <div class="card-title">
              号池
              <span class="right">在线 {{ poolTotal.online }} / {{ poolTotal.total }}</span>
            </div>
            <div v-if="statusErr && !poolRows.length" class="card-err">{{ statusErr }}</div>
            <div v-else-if="!poolRows.length" class="card-empty">当前没有启用中的渠道 —— 在桌面版开启渠道后同步号池</div>
            <div v-else class="pool-list">
              <div v-for="r in poolRows" :key="r.id" class="pool-row">
                <span class="pr-name" :title="r.id">{{ r.display }}</span>
                <span class="pr-num mono" :class="r.online > 0 ? 'text-ok' : 'text-dim'">{{ r.online }}/{{ r.total }}</span>
                <span class="pr-num mono">{{ fmtInt(r.todayReq) }} 次</span>
                <span class="pr-num mono">{{ fmtK(r.todayTokens) }} tok</span>
              </div>
              <div class="pool-foot mono">今日合计 {{ fmtInt(poolTotal.req) }} 次 · {{ fmtK(poolTotal.tokens) }} tokens</div>
            </div>
            <div class="card-act">
              <button
                class="btn btn-sm btn-primary"
                :disabled="syncDisabled || syncing"
                :title="syncDisabledReason || '调用 proxy_poolsync_run 拉取共享存储的号池包'"
                @click="runPoolSync"
              >
                {{ syncing ? "同步中…" : "立即同步号池" }}
              </button>
              <span v-if="syncDisabled" class="act-warn">{{ syncDisabledReason || "容器形态不可用" }}</span>
            </div>
          </div>

          <!-- 网关卡 -->
          <div class="card">
            <div class="card-title">
              本地网关
              <span class="right mono">{{ gwValidKeys ? `有效 Key ${fmtInt(gwValidKeys)}` : "无有效 Key" }}</span>
            </div>
            <div v-if="gwErr" class="card-err">{{ gwErr }}</div>
            <div class="kpi-rows">
              <div class="kr"><span>监听</span><b class="mono">{{ gwPort ? `${gwBind || "0.0.0.0"}:${gwPort}` : "-" }}</b></div>
              <div class="kr"><span>运行状态</span><b class="mono" :class="gwRunning ? 'text-ok' : 'text-err'">{{ gwRunning ? "运行中" : "未运行" }}</b></div>
              <div class="kr"><span>今日请求</span><b class="mono">{{ k ? fmtInt(num(k.req)) : "-" }}</b></div>
              <div class="kr"><span>今日 Token</span><b class="mono">{{ k ? `${fmtK(num(k.tokens))}（入 ${fmtK(num(k.promptTokens))} / 出 ${fmtK(num(k.completionTokens))}）` : "-" }}</b></div>
              <div class="kr"><span>成功率</span><b class="mono" :class="num(k?.successRate) < 99 ? 'text-err' : 'text-ok'">{{ successRateText }}</b></div>
              <div class="kr"><span>P95 耗时</span><b class="mono">{{ k ? fmtMs(num(k.p95Ms)) : "-" }}</b></div>
              <div class="kr"><span>活跃 Key（今日）</span><b class="mono">{{ activeKeysText }}</b></div>
              <div class="kr"><span>已配置 Key</span><b class="mono">{{ keyCount === null ? "-" : fmtInt(keyCount) }}</b></div>
            </div>
          </div>

          <!-- 趋势卡：手写内联 SVG，不引图表库 -->
          <div class="card">
            <div class="card-title">
              今日请求与 Token
              <span class="right mono">累计 {{ fmtInt(chart.sumReq) }} 次 · {{ fmtK(chart.sumTok) }} tok · 失败 {{ fmtInt(chart.sumErr) }}</span>
            </div>
            <div v-if="gwErr" class="card-err">{{ gwErr }}</div>
            <div v-else-if="!trend.length" class="card-empty">暂无趋势数据</div>
            <template v-else>
              <div class="legend">
                <span class="lg-item"><i class="lg-dot req"></i>请求（左轴）</span>
                <span class="lg-item"><i class="lg-dot tok"></i>Token（右轴）</span>
              </div>
              <div class="trend-wrap">
                <svg class="trend-svg" :viewBox="`0 0 ${CW} ${CH}`" role="img" aria-label="今日请求与 Token 趋势">
                  <g class="trend-grid">
                    <line v-for="(t, i) in chart.ticks" :key="`g${i}`" :x1="PL" :x2="CW - PR" :y1="t.y" :y2="t.y" />
                  </g>
                  <path v-if="chart.reqArea" class="trend-area" :d="chart.reqArea" />
                  <polyline v-if="chart.n > 1" class="trend-line line-req" :points="chart.reqLine" />
                  <circle v-else class="trend-dot dot-req" :cx="chart.single.x" :cy="chart.single.yReq" r="3.5" />
                  <polyline v-if="chart.n > 1" class="trend-line line-tok" :points="chart.tokLine" />
                  <circle v-else class="trend-dot dot-tok" :cx="chart.single.x" :cy="chart.single.yTok" r="3.5" />
                  <g class="trend-bands">
                    <rect v-for="(b, i) in chart.bands" :key="`b${i}`" :x="b.x" :y="PT" :width="b.w" :height="CH - PT - PB">
                      <title>{{ b.title }}</title>
                    </rect>
                  </g>
                  <g class="trend-axis">
                    <text v-for="(t, i) in chart.ticks" :key="`yl${i}`" :x="PL - 8" :y="t.y" text-anchor="end" dominant-baseline="middle">{{ t.left }}</text>
                    <text v-for="(t, i) in chart.ticks" :key="`yr${i}`" :x="CW - PR + 8" :y="t.y" text-anchor="start" dominant-baseline="middle">{{ t.right }}</text>
                    <text v-for="(l, i) in chart.xLabels" :key="`x${i}`" :x="l.x" :y="CH - 8" text-anchor="middle">{{ l.label }}</text>
                  </g>
                </svg>
              </div>
            </template>
          </div>

          <!-- 异常卡 -->
          <div class="card">
            <div class="card-title">
              近 2h 异常归因
              <span class="right mono">{{ fmtTime(nowTs) }}</span>
            </div>
            <div v-if="gwWindowErr" class="card-err">{{ gwWindowErr }}</div>
            <div v-else-if="!anomCodes.length && !anomPool.length" class="card-empty">暂无异常数据</div>
            <template v-else>
              <div v-if="anomCodes.length" class="anom-list">
                <div v-for="a in anomCodes" :key="a.code" class="anom-row">
                  <span class="mono anom-code" :title="a.code">{{ a.code }}</span>
                  <span class="mono anom-cnt">{{ fmtInt(a.count) }} 次</span>
                </div>
              </div>
              <div v-else class="card-empty">近 2h 网关侧没有失败请求</div>
              <div v-if="anomPool.length" class="anom-pool">
                <div class="anom-sub">号池侧操作日志</div>
                <div v-for="r in anomPool" :key="r.id" class="anom-log" :title="r.detail || r.message">
                  <span class="mono anom-ts">{{ fmtTime(r.ts) }}</span>
                  <span class="anom-op">{{ r.op || "-" }}</span>
                  <span class="anom-msg">{{ r.message }}</span>
                </div>
              </div>
            </template>
          </div>

          <!-- 同步卡 -->
          <div class="card">
            <div class="card-title">
              号池同步
              <span class="right">
                <span class="tag" :class="syncConfigured ? 'tag-ok' : 'tag-warn'">{{ syncConfigured ? "已配置共享存储" : "未配置共享存储" }}</span>
              </span>
            </div>
            <div v-if="syncErr" class="card-err">{{ syncErr }}</div>
            <div class="kpi-rows">
              <div class="kr"><span>上次同步</span><b class="mono">{{ sync && num(sync.lastSyncAt) ? `${fmtDate(num(sync.lastSyncAt))} ${fmtTime(num(sync.lastSyncAt))}` : "从未" }}</b></div>
              <div class="kr"><span>距今</span><b class="mono">{{ sync && num(sync.lastSyncAt) ? fmtAgo(num(sync.lastSyncAt)) : "-" }}</b></div>
              <div class="kr"><span>阶段</span><b class="mono">{{ sync ? str(sync.stageLabel) || "-" : "-" }}{{ syncing ? "（进行中）" : "" }}</b></div>
              <div class="kr"><span>设备</span><b class="mono">{{ sync ? str(sync.deviceName) || "-" : "-" }}</b></div>
              <div class="kr">
                <span>新增 / 刷新 / 跳过</span>
                <b v-if="syncRun" class="mono">{{ fmtInt(syncRun.added) }} / {{ fmtInt(syncRun.updated) }} / {{ fmtInt(syncRun.skipped) }}</b>
                <b v-else class="mono">-</b>
              </div>
            </div>
            <div class="sync-summary" :title="syncSummary">{{ syncSummary }}</div>
            <div v-if="str(sync?.lastError)" class="card-err">上次失败：{{ str(sync?.lastError) }}</div>
            <div v-if="!syncConfigured" class="act-warn">未配置 WebDAV / S3：多设备之间无法共享号池，请先去配置共享存储。</div>
          </div>

          <!-- 插件卡 -->
          <div class="card">
            <div class="card-title">
              插件
              <span class="right mono">已装 {{ pluginStat.installed }} · 运行 {{ pluginStat.running }} · 需授权 {{ pluginStat.needAuth }}</span>
            </div>
            <div v-if="pluginErr" class="card-err">{{ pluginErr }}</div>
            <div v-else-if="!plugins || !plugins.length" class="card-empty">未安装任何插件</div>
            <template v-else>
              <div class="pl-list">
                <div v-for="p in plugins" :key="p.id" class="pl-row">
                  <span class="pl-name" :title="p.id">{{ p.name || p.id }}</span>
                  <span class="mono pl-ver">{{ str(p.version) || "-" }}</span>
                  <span class="tag" :class="p.running ? 'tag-ok' : p.invalid ? 'tag-err' : 'tag-dim'">
                    {{ p.running ? "运行中" : p.invalid ? "已失效" : p.authorized === false ? "需授权" : "已停用" }}
                  </span>
                </div>
              </div>
              <div v-for="p in pluginStat.invalid" :key="`r-${p.id}`" class="pl-reason" :title="str(p.reason) || str(p.compatReason) || str(p.lastError)">
                失效原因（原文）：{{ str(p.reason) || str(p.compatReason) || str(p.lastError) || "接口未给出" }}
              </div>
            </template>
          </div>
        </div>

        <!-- 动作条：容器形态能做的三件事，全部走管理面 REST / store 切页 -->
        <div class="card action-bar">
          <button class="btn btn-sm" :disabled="exporting" @click="doExportCsv">{{ exporting ? "导出中…" : "导出用量 CSV" }}</button>
          <button class="btn btn-sm" :disabled="backingUp" @click="doBackup">{{ backingUp ? "打包中…" : "下载备份" }}</button>
          <span class="act-note">备份不含 config.json 与插件授权状态</span>
          <span class="act-spacer"></span>
          <button class="btn btn-sm btn-primary" @click="gotoPage('localgw', 'access')">打开接入文档</button>
        </div>
        <div v-if="actionErr" class="card err-card"><div class="set-desc err-text">{{ actionErr }}</div></div>
      </template>

      <div v-if="updatedAt && !statusLoading" class="foot-meta">
        数据更新于 {{ fmtTime(updatedAt) }} · 全部数字取自容器管理面与 RPC 实时结果
        <template v-if="status?.authRequired === false"> · 本实例未启用管理令牌</template>
      </div>
    </div>
  </section>
</template>

<style scoped>
/* ===== 顶部状态条 ===== */
.status-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.sb-left,
.sb-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.sb-title {
  font-size: 13.5px;
  font-weight: 700;
  letter-spacing: -0.2px;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-2);
}
.pill em {
  font-style: normal;
  color: var(--text-3);
  font-family: var(--font-mono);
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
}
.dot-ok {
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent-line);
}
.dot-dim {
  background: var(--text-3);
}
.dot-warn {
  background: var(--warn);
}
.dot-err {
  background: var(--danger);
}
.sb-meta {
  font-size: 11.5px;
  color: var(--text-3);
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-meta b {
  color: var(--text-2);
  font-weight: 600;
}

/* ===== 卡片网格：宽屏多列、窄屏自动换行 ===== */
.ov-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: var(--gap-block);
}

/* ===== 卡内通用元素 ===== */
.card-err {
  font-size: 11.5px;
  color: var(--danger);
  margin-bottom: 8px;
  overflow-wrap: anywhere;
}
.card-empty {
  font-size: 12px;
  color: var(--text-3);
  padding: 14px 0;
  text-align: center;
}
.text-ok {
  color: var(--accent-strong);
}
.text-err {
  color: var(--danger);
}
.text-dim {
  color: var(--text-3);
}

/* 号池行 */
.pool-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.pool-row {
  display: grid;
  grid-template-columns: 1fr 76px 62px 66px;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
}
.pr-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pr-num {
  text-align: right;
  color: var(--text-2);
}
.pool-foot {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--line);
  font-size: 11px;
  color: var(--text-3);
}
.card-act {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
  flex-wrap: wrap;
}
.act-warn {
  font-size: 11px;
  color: var(--warn);
}

/* 网关 / 同步的键值行 */
.kpi-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.kr {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 11.5px;
}
.kr span {
  color: var(--text-3);
  flex: none;
}
.kr b {
  font-weight: 600;
  text-align: right;
  overflow-wrap: anywhere;
}

/* 趋势图 */
.legend {
  display: flex;
  gap: 14px;
  font-size: 11px;
  color: var(--text-3);
  margin-bottom: 4px;
}
.lg-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.lg-dot {
  width: 10px;
  height: 2px;
  border-radius: 2px;
  display: inline-block;
}
.lg-dot.req {
  background: var(--accent);
}
.lg-dot.tok {
  background: var(--info);
}
.trend-wrap {
  width: 100%;
}
.trend-svg {
  display: block;
  width: 100%;
  height: auto;
}
.trend-grid line {
  stroke: var(--line);
  stroke-width: 1;
}
.trend-area {
  fill: var(--accent-dim);
  stroke: none;
}
.trend-line {
  fill: none;
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.line-req {
  stroke: var(--accent);
}
.line-tok {
  stroke: var(--info);
  stroke-dasharray: 4 3;
}
.dot-req {
  fill: var(--accent);
}
.dot-tok {
  fill: var(--info);
}
.trend-bands rect {
  fill: transparent;
}
.trend-axis text {
  fill: var(--text-3);
  font-size: 11px;
  font-family: var(--font-mono);
}

/* 异常卡 */
.anom-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.anom-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 11.5px;
}
.anom-code {
  color: var(--danger);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.anom-cnt {
  color: var(--text-3);
  flex: none;
}
.anom-pool {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.anom-sub {
  font-size: 11px;
  color: var(--text-3);
  font-weight: 600;
}
.anom-log {
  display: grid;
  grid-template-columns: 62px 86px 1fr;
  gap: 8px;
  font-size: 11px;
  color: var(--text-2);
}
.anom-ts {
  color: var(--text-3);
}
.anom-op {
  color: var(--warn);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.anom-msg {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 同步摘要 */
.sync-summary {
  margin-top: 8px;
  font-size: 11px;
  color: var(--text-3);
  font-family: var(--font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 插件行 */
.pl-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.pl-row {
  display: grid;
  grid-template-columns: 1fr 74px auto;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
}
.pl-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pl-ver {
  text-align: right;
  color: var(--text-3);
}
.pl-reason {
  margin-top: 8px;
  font-size: 11px;
  color: var(--danger);
  overflow-wrap: anywhere;
}

/* 动作条 */
.action-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.act-note {
  font-size: 11px;
  color: var(--text-3);
}
.act-spacer {
  flex: 1;
}

/* 空池引导 */
.guide-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--gap-block);
}
.guide-step {
  display: flex;
  gap: 10px;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: var(--r-md);
  background: var(--bg-soft);
}
.gs-no {
  width: 22px;
  height: 22px;
  flex: none;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
  color: var(--accent-strong);
  background: var(--accent-dim);
}
.gs-body {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
}
.gs-title {
  font-size: 12.5px;
  font-weight: 600;
}
.gs-desc {
  font-size: 11.5px;
  color: var(--text-3);
  line-height: 1.5;
}

/* 骨架 */
.skeleton-card {
  padding: 18px 16px;
}
.sk-line {
  height: 12px;
  border-radius: 6px;
  background: linear-gradient(90deg, var(--bg-soft), var(--line-strong), var(--bg-soft));
  background-size: 200% 100%;
  animation: sk-slide 1.4s ease-in-out infinite;
  margin-bottom: 12px;
}
.w-30 {
  width: 30%;
}
.w-50 {
  width: 50%;
}
.w-70 {
  width: 70%;
}
.sk-foot {
  font-size: 11.5px;
  color: var(--text-3);
}
@keyframes sk-slide {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}

/* 页脚口径说明 */
.foot-meta {
  font-size: 11px;
  color: var(--text-3);
  text-align: right;
}
</style>
