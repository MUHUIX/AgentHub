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
<script setup lang="ts">
// 容器「用量中心 · 用量与成本」：把网关这本账彻底摊开看。
//
// 为什么不复用桌面「用量统计」板块：那块的数据源是扫本机 20 来个 AI 客户端的本地目录，
// 容器里没有对应物（搬过来永远是空页）。而容器有一样桌面没有的更值钱的东西：
// **每一次经过网关的调用**（谁用哪个 Key、调了哪个模型、多少 token、成没成功、快不快），
// 这些已经在 /data/proxy/stats.db 的 localgw_logs 里逐条落库，管理接口也早已放行。
//
// 与 localgw「用量统计」页的分工：本页在它的数据之上多了三件事 ——
//   ① 按 API Key 排行（服务视角的第一个问题永远是"谁在用"）；
//   ② 成本估算（单价表在 /data/pricing.json，默认关闭，未定价模型不计费并单列）；
//   ③ CSV 导出（走 HTTP 下载，不是桌面那条被 DENY 的"写本机目录"）。
// 所以左栏在容器里把 localgw/stats 隐藏（capabilities.hiddenPages），同一份数据只留一个入口。
import { computed, onMounted, ref, watch } from "vue";
import {
  exportStatsCsv,
  insightsUsage,
  type InsightsUsage,
} from "../../api/gateway";
import { localgwStatsDetail, type LocalgwLogRow } from "../../api/ipc";
import { commandMode } from "../../api/caps";
import { channelName, fmtAgo, fmtInt, fmtK, fmtMs, fmtTime } from "../proxy/format";

type RangeKey = "today" | "7d" | "30d" | "custom";
const PAGE_SIZE = 20;

const range = ref<RangeKey>("today");
const customFrom = ref("");
const customTo = ref("");
const busy = ref(false);
const err = ref("");
const exportErr = ref("");
const exporting = ref(false);
const data = ref<InsightsUsage | null>(null);
const rows = ref<LocalgwLogRow[]>([]);
const total = ref(0);
const page = ref(1);
const detailErr = ref("");
const f = ref({ channel: "", model: "", status: "", keyPrefix: "" });

/** custom 时把两个 date-time-local 值转成毫秒；任一非法就整体回落 today，绝不拿 NaN 去查库 */
function customWindow(): { from?: number; to?: number } {
  if (range.value !== "custom") return {};
  const a = Date.parse(customFrom.value);
  const b = Date.parse(customTo.value);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return {};
  return { from: a, to: b };
}

function queryShape() {
  const w = customWindow();
  return range.value === "custom" && w.from ? { range: "custom", from: w.from, to: w.to } : { range: range.value };
}

async function load() {
  busy.value = true;
  err.value = "";
  try {
    data.value = await insightsUsage(queryShape());
  } catch (e) {
    err.value = String((e as Error).message || e);
    data.value = null;
  } finally {
    busy.value = false;
  }
  await loadDetail();
}

async function loadDetail() {
  detailErr.value = "";
  try {
    const r = await localgwStatsDetail({ ...queryShape(), limit: PAGE_SIZE, offset: (page.value - 1) * PAGE_SIZE, ...trim(f.value) } as never);
    rows.value = r.rows || [];
    total.value = Number(r.total) || 0;
  } catch (e) {
    // 明细挂了不影响上面的聚合：两处独立捕获，不让一个区块的失败拖垮整页
    detailErr.value = String((e as Error).message || e);
    rows.value = [];
    total.value = 0;
  }
}

function trim(o: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) if (v) out[k] = v;
  return out;
}

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));
function goPage(p: number) {
  page.value = Math.min(totalPages.value, Math.max(1, p));
  void loadDetail();
}
function resetFilters() {
  f.value = { channel: "", model: "", status: "", keyPrefix: "" };
  page.value = 1;
  void loadDetail();
}
watch([range], () => { page.value = 1; });

async function doExport() {
  exporting.value = true;
  exportErr.value = "";
  try {
    await exportStatsCsv({ ...queryShape(), ...trim(f.value) });
  } catch (e) {
    exportErr.value = String((e as Error).message || e);
  } finally {
    exporting.value = false;
  }
}

// ---------- 派生显示值 ----------
const t = computed(() => data.value?.totals);
const pricingOn = computed(() => !!data.value?.pricing?.enabled);
const money = (n: number) => {
  const cur = data.value?.pricing?.currency === "CNY" ? "¥" : "$";
  if (!Number.isFinite(n)) return `${cur}0.00`;
  return `${cur}${n < 1 ? n.toFixed(4) : n.toFixed(2)}`;
};

const kpis = computed(() => {
  const k = t.value;
  const req = k?.req || 0;
  const coveredPct = req ? Math.round(((k?.costCoveredReq || 0) / req) * 100) : 0;
  return [
    { label: "请求", value: fmtInt(req), sub: `失败 ${fmtInt(totalErr.value)} 次 · 成功率 ${errRate.value}%`, raw: req },
    { label: "总 tokens", value: fmtK(k?.tokens || 0), sub: `输入 ${fmtK(k?.promptTokens || 0)} · 输出 ${fmtK(k?.completionTokens || 0)}` },
    { label: "估算成本", value: pricingOn.value ? money(k?.cost || 0) : "未启用计价", sub: pricingOn.value ? `已定价覆盖 ${coveredPct}% 请求` : "在「单价表」里开启后才计算", acc: pricingOn.value },
    { label: "活跃 Key", value: fmtInt(data.value?.byKey?.length || 0), sub: "本区间出现过的 API Key" },
    { label: "模型数", value: fmtInt(data.value?.byModel?.length || 0), sub: `${fmtInt(k?.costUncoveredReq || 0)} 次请求命中未定价模型` },
    { label: "不计费部分", value: fmtK(k?.costUncoveredTokens || 0), sub: `tokens · ${fmtInt(k?.costUncoveredReq || 0)} 次`, warn: (k?.costUncoveredReq || 0) > 0 && pricingOn.value },
  ];
});

const maxKeyReq = computed(() => Math.max(1, ...(data.value?.byKey || []).map((b) => b.req)));
/** 失败合计从渠道维度求和（byChannel 是本区间的全量分组，不受分页影响；
 *  用明细当前页去数失败会随翻页变数字，那是假口径） */
const totalErr = computed(() => (data.value?.byChannel || []).reduce((s, b) => s + (b.err || 0), 0));
const errRate = computed(() => {
  const req = t.value?.req || 0;
  return req ? Math.round(((req - totalErr.value) / req) * 1000) / 10 : 100;
});
const maxModelCost = computed(() => Math.max(1, ...(data.value?.byModel || []).map((b) => b.cost)));
const trendMax = computed(() => Math.max(1, ...(data.value?.trend || []).map((p) => p.req)));
/** 手写折线：不引图表库（本仓库的用量页都是内联 SVG，多引一个 echarts 到 Web 产物里不值） */
const trendPath = computed(() => {
  const tr = data.value?.trend || [];
  if (tr.length < 2) return "";
  const w = 100;
  return tr
    .map((p, i) => `${i ? "L" : "M"}${((i / (tr.length - 1)) * w).toFixed(2)} ${(100 - (p.req / trendMax.value) * 92).toFixed(2)}`)
    .join(" ");
});
const trendTokensPath = computed(() => {
  const tr = data.value?.trend || [];
  if (tr.length < 2) return "";
  const mx = Math.max(1, ...tr.map((p) => p.tokens));
  const w = 100;
  return tr
    .map((p, i) => `${i ? "L" : "M"}${((i / (tr.length - 1)) * w).toFixed(2)} ${(100 - (p.tokens / mx) * 92).toFixed(2)}`)
    .join(" ");
});
const canWrite = computed(() => commandMode("proxy_poolsync_run") !== "deny");
const rangeLabel = computed(() => {
  if (!data.value) return "";
  return `${fmtTime(data.value.from)} → ${fmtTime(data.value.to)}`;
});

onMounted(load);
</script>

<template>
  <div class="page insights-usage">
    <div class="hd">
      <div class="hd-l">
        <div class="hd-title">用量与成本</div>
        <div class="hd-sub">
          数据源是本地网关的请求流水（<code>localgw_logs</code>），每一次转发一条，含密钥前缀、渠道、模型、输入输出 token 与耗时。
          <b v-if="rangeLabel"> · 当前区间 {{ rangeLabel }}</b>
        </div>
      </div>
      <div class="hd-r">
        <div class="chips">
          <button v-for="r in (['today', '7d', '30d', 'custom'] as RangeKey[])" :key="r" class="chip" :class="{ active: range === r }" @click="range = r">
            {{ r === "today" ? "今日" : r === "7d" ? "近 7 天" : r === "30d" ? "近 30 天" : "自定义" }}
          </button>
        </div>
        <div v-if="range === 'custom'" class="custom">
          <input v-model="customFrom" type="datetime-local" class="ipt" />
          <span class="muted">→</span>
          <input v-model="customTo" type="datetime-local" class="ipt" />
          <button class="btn btn-sm" :disabled="busy" @click="load">应用</button>
        </div>
        <button class="btn btn-sm" :disabled="busy" @click="load">{{ busy ? "读取中…" : "刷新" }}</button>
        <button class="btn btn-sm" :disabled="exporting" @click="doExport">{{ exporting ? "导出中…" : "导出 CSV" }}</button>
      </div>
    </div>

    <div v-if="err" class="flash flash-err">{{ err }}</div>
    <div v-if="exportErr" class="flash flash-err">导出失败：{{ exportErr }}</div>

    <div v-if="!busy && !data && !err" class="card empty-card">没有取到数据。请确认已登录，且这个网关版本支持 <code>/api/insights/usage</code>。</div>

    <!-- KPI：始终先回答"跑了多少、多少钱、谁在用" -->
    <div class="kpis">
      <div v-for="k in kpis" :key="k.label" class="kpi" :class="{ 'kpi-warn': k.warn, 'kpi-acc': k.acc }">
        <span class="kpi-label">{{ k.label }}</span>
        <b class="kpi-value">{{ k.value }}</b>
        <span class="kpi-sub">{{ k.sub }}</span>
      </div>
    </div>

    <!-- 趋势：请求数与 token 双序列（同一坐标系，两条线不同色） -->
    <div class="card">
      <div class="card-title">
        趋势
        <span class="right muted">
          <i class="lg lg-a"></i>请求 {{ fmtInt(t?.req || 0) }}
          <i class="lg lg-b"></i>tokens {{ fmtK(t?.tokens || 0) }}
          <template v-if="pricingOn"><i class="lg lg-c"></i>成本 {{ money(t?.cost || 0) }}</template>
        </span>
      </div>
      <div v-if="(data?.trend || []).length < 2" class="empty-cell">当前区间桶数不足，画不出趋势（换 7 天 / 30 天试试）</div>
      <svg v-else class="trend" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="请求与 token 趋势折线">
        <line x1="0" y1="100" x2="100" y2="100" class="axis" />
        <path :d="trendTokensPath" class="ln ln-b" />
        <path :d="trendPath" class="ln ln-a" />
      </svg>
    </div>

    <!-- 按 API Key：服务视角的第一维度 -->
    <div class="card">
      <div class="card-title">
        按 API Key 排行
        <span class="right muted">回答"谁在用"；Key 只存前缀，明文不落库</span>
      </div>
      <div class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>密钥前缀</th><th class="num">请求</th><th class="num">占比</th>
              <th class="num">输入 tok</th><th class="num">输出 tok</th><th class="num">失败</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in data?.byKey || []" :key="b.apiKeyPrefix">
              <td class="mono">{{ b.apiKeyPrefix || "—" }}</td>
              <td class="num">{{ fmtInt(b.req) }}</td>
              <td class="num"><span class="bar"><i :style="{ width: (b.req / maxKeyReq) * 100 + '%' }"></i></span>{{ Math.round((b.req / (t?.req || 1)) * 100) }}%</td>
              <td class="num">{{ fmtK(b.promptTokens) }}</td>
              <td class="num">{{ fmtK(b.completionTokens) }}</td>
              <td class="num" :class="{ bad: b.err > 0 }">{{ fmtInt(b.err) }}</td>
            </tr>
            <tr v-if="!(data?.byKey || []).length"><td colspan="6" class="empty-cell">本区间还没有请求流水</td></tr>
          </tbody>
        </table>
      </div>
      <div v-if="!canWrite" class="foot muted">提示：当前令牌只读，「立即同步」等写操作在「服务总览」页会被明确拒绝。</div>
    </div>

    <!-- 按模型：成本命中情况如实标出 -->
    <div class="card">
      <div class="card-title">
        按模型
        <span class="right muted">「未定价」= 不在单价表里，按规则<b>不计费并单列</b>，不会被静默当成免费</span>
      </div>
      <div class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>模型</th><th class="num">请求</th><th class="num">输入</th><th class="num">输出</th>
              <th class="num">失败</th><th class="num">估算成本</th><th>单价</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in data?.byModel || []" :key="b.model">
              <td class="mono">{{ b.model }}</td>
              <td class="num">{{ fmtInt(b.req) }}</td>
              <td class="num">{{ fmtK(b.promptTokens) }}</td>
              <td class="num">{{ fmtK(b.completionTokens) }}</td>
              <td class="num" :class="{ bad: b.err > 0 }">{{ fmtInt(b.err) }}</td>
              <td class="num">{{ pricingOn ? (b.priced ? money(b.cost) : "—") : "—" }}</td>
              <td><span class="tag" :class="b.priced ? 'tag-ok' : 'tag-warn'">{{ b.priced ? "已定价" : "未定价" }}</span></td>
            </tr>
            <tr v-if="!(data?.byModel || []).length"><td colspan="7" class="empty-cell">本区间没有模型维度的数据</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 按渠道 -->
    <div class="card">
      <div class="card-title">按渠道</div>
      <div class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr><th>渠道</th><th class="num">请求</th><th class="num">tokens</th><th class="num">失败</th><th class="num">成功率</th></tr>
          </thead>
          <tbody>
            <tr v-for="b in data?.byChannel || []" :key="b.channel">
              <td>{{ channelName(b.channel) || b.channel || "—" }}</td>
              <td class="num">{{ fmtInt(b.req) }}</td>
              <td class="num">{{ fmtK(b.tokens) }}</td>
              <td class="num" :class="{ bad: b.err > 0 }">{{ fmtInt(b.err) }}</td>
              <td class="num">{{ b.req ? Math.round(((b.req - b.err) / b.req) * 1000) / 10 : 0 }}%</td>
            </tr>
            <tr v-if="!(data?.byChannel || []).length"><td colspan="5" class="empty-cell">本区间没有渠道维度的数据</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 未定价清单：不计费的量必须看得见 -->
    <div v-if="pricingOn && (t?.uncovered || []).length" class="card">
      <div class="card-title">
        未定价（不计费）清单
        <span class="right muted">共 {{ fmtInt(t?.costUncoveredReq || 0) }} 次请求 · {{ fmtK(t?.costUncoveredTokens || 0) }} tokens 没有进入成本合计</span>
      </div>
      <div class="uncov">
        <span v-for="u in t?.uncovered || []" :key="u.model" class="chip-dim mono" :title="`请求 ${u.req} · tokens ${u.tokens}`">
          {{ u.model }} <i>{{ fmtK(u.tokens) }}</i>
        </span>
      </div>
      <div class="foot muted">把这些模型补进「单价表」后，下一次聚合就会计入。成本永远是现算的，不回填历史流水。</div>
    </div>

    <!-- 明细 -->
    <div class="card">
      <div class="card-title">
        请求明细
        <span class="right muted">共 {{ fmtInt(total) }} 条 · 第 {{ page }} / {{ totalPages }} 页</span>
      </div>
      <div class="filters">
        <input v-model="f.keyPrefix" class="ipt" placeholder="密钥前缀" @keyup.enter="page = 1; loadDetail()" />
        <input v-model="f.channel" class="ipt" placeholder="渠道 id（精确）" @keyup.enter="page = 1; loadDetail()" />
        <input v-model="f.model" class="ipt" placeholder="模型名（精确）" @keyup.enter="page = 1; loadDetail()" />
        <select v-model="f.status" class="ipt">
          <option value="">全部状态</option>
          <option value="success">成功</option>
          <option value="error">失败</option>
          <option value="cancelled">取消</option>
        </select>
        <button class="btn btn-sm" @click="page = 1; loadDetail()">筛选</button>
        <button class="btn btn-sm btn-dim" @click="resetFilters">重置</button>
      </div>
      <div v-if="detailErr" class="flash flash-err">明细读取失败：{{ detailErr }}</div>
      <div class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr><th>时间</th><th>密钥</th><th>渠道</th><th>模型</th><th>状态</th><th class="num">输入</th><th class="num">输出</th><th class="num">耗时</th><th>错误</th></tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.id">
              <td class="nowrap">{{ fmtTime(r.ts) }}<div class="sub">{{ fmtAgo(r.ts) }}</div></td>
              <td class="mono">{{ r.apiKeyPrefix || "—" }}</td>
              <td>{{ channelName(r.channel) || r.channel }}</td>
              <td class="mono ellip" :title="r.model">{{ r.model || "—" }}</td>
              <td><span class="tag" :class="r.status === 'success' ? 'tag-ok' : 'tag-warn'">{{ r.status }}</span></td>
              <td class="num">{{ fmtInt(r.promptTokens) }}</td>
              <td class="num">{{ fmtInt(r.completionTokens) }}</td>
              <td class="num">{{ fmtMs(r.ms) }}</td>
              <td class="ellip" :title="r.errCode">{{ r.errCode || "" }}</td>
            </tr>
            <tr v-if="!rows.length && !detailErr"><td colspan="9" class="empty-cell">当前筛选条件下没有记录（改一下筛选或点「重置」）</td></tr>
          </tbody>
        </table>
      </div>
      <div class="pager">
        <button class="btn btn-sm" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">{{ page }} / {{ totalPages }}</span>
        <button class="btn btn-sm" :disabled="page >= totalPages" @click="goPage(page + 1)">下一页</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.insights-usage { display: flex; flex-direction: column; gap: 12px; padding-bottom: 18px; }
.hd { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
.hd-l { min-width: 260px; flex: 1 1 auto; }
.hd-title { font-size: 16px; font-weight: 650; color: var(--text, #e8ecf5); }
.hd-sub { font-size: 11.5px; line-height: 1.6; color: var(--text-dim, #94a3b8); margin-top: 4px; max-width: 860px; }
.hd-sub code { font-size: 11px; padding: 0 3px; border-radius: 4px; background: rgba(255, 255, 255, 0.06); }
.hd-r { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.custom { display: flex; align-items: center; gap: 6px; }
.chips { display: flex; gap: 6px; flex-wrap: wrap; }
.chip { height: 26px; padding: 0 10px; border-radius: 999px; font-size: 11.5px; border: 1px solid var(--line, rgba(255, 255, 255, 0.12)); background: rgba(255, 255, 255, 0.03); color: var(--text-dim, #94a3b8); cursor: pointer; font-family: inherit; }
.chip.active { color: var(--text, #e8ecf5); border-color: var(--accent, #6366f1); background: rgba(99, 102, 241, 0.14); }
.card { border: 1px solid var(--line, rgba(255, 255, 255, 0.08)); border-radius: 12px; background: rgba(255, 255, 255, 0.025); padding: 12px; }
.card-title { font-size: 13px; font-weight: 600; color: var(--text, #e8ecf5); margin-bottom: 10px; display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; align-items: baseline; }
.right { font-weight: 400; }
.muted { font-size: 11.5px; color: var(--text-dim, #94a3b8); }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(158px, 1fr)); gap: 10px; }
.kpi { border: 1px solid var(--line, rgba(255, 255, 255, 0.08)); border-radius: 12px; background: rgba(255, 255, 255, 0.025); padding: 10px 12px; display: flex; flex-direction: column; gap: 3px; }
.kpi-label { font-size: 11.5px; color: var(--text-dim, #94a3b8); }
.kpi-value { font-size: 20px; font-weight: 650; line-height: 1.2; color: var(--text, #e8ecf5); }
.kpi-sub { font-size: 10.5px; color: var(--text-3, #7c8698); line-height: 1.45; }
.kpi-acc .kpi-value { color: var(--accent, #a5b4fc); }
.kpi-warn { border-color: rgba(245, 158, 11, 0.34); }
.kpi-warn .kpi-value { color: #fbbf24; }
.trend { width: 100%; height: 120px; display: block; }
.axis { stroke: rgba(255, 255, 255, 0.12); stroke-width: 0.4; vector-effect: non-scaling-stroke; }
.ln { fill: none; stroke-width: 1.6; vector-effect: non-scaling-stroke; }
.ln-a { stroke: #818cf8; }
.ln-b { stroke: #34d399; opacity: 0.85; }
.lg { display: inline-block; width: 10px; height: 2px; margin: 0 4px 1px 8px; vertical-align: middle; }
.lg-a { background: #818cf8; }
.lg-b { background: #34d399; }
.lg-c { background: #fbbf24; }
.tbl-wrap { overflow-x: auto; }
.tbl { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.tbl th { text-align: left; font-weight: 500; font-size: 11.5px; color: var(--text-dim, #94a3b8); padding: 6px 8px; border-bottom: 1px solid var(--line, rgba(255, 255, 255, 0.08)); white-space: nowrap; }
.tbl td { padding: 6px 8px; border-bottom: 1px solid rgba(255, 255, 255, 0.045); color: var(--text, #e8ecf5); vertical-align: top; }
.tbl .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.tbl .bad { color: #f87171; }
.mono { font-family: var(--font-mono, ui-monospace, monospace); font-size: 11.5px; }
.nowrap { white-space: nowrap; }
.sub { font-size: 10px; color: var(--text-3, #7c8698); }
.ellip { max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bar { display: inline-block; width: 46px; height: 5px; border-radius: 3px; background: rgba(255, 255, 255, 0.08); margin-right: 6px; vertical-align: middle; overflow: hidden; }
.bar i { display: block; height: 100%; background: var(--accent, #6366f1); }
.tag { display: inline-block; padding: 1px 6px; border-radius: 6px; font-size: 10.5px; border: 1px solid transparent; }
.tag-ok { color: #6ee7b7; background: rgba(16, 185, 129, 0.12); border-color: rgba(16, 185, 129, 0.26); }
.tag-warn { color: #fbbf24; background: rgba(245, 158, 11, 0.12); border-color: rgba(245, 158, 11, 0.28); }
.uncov { display: flex; flex-wrap: wrap; gap: 6px; }
.chip-dim { font-size: 11px; padding: 3px 8px; border-radius: 7px; border: 1px solid rgba(245, 158, 11, 0.24); background: rgba(245, 158, 11, 0.07); color: #fcd34d; }
.chip-dim i { font-style: normal; opacity: 0.72; margin-left: 4px; }
.filters { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.ipt { height: 28px; padding: 0 9px; border-radius: 8px; border: 1px solid var(--line, rgba(255, 255, 255, 0.12)); background: rgba(0, 0, 0, 0.22); color: var(--text, #e8ecf5); font-size: 12px; font-family: inherit; outline: none; min-width: 120px; }
:root[data-theme="light"] .ipt { background: rgba(15, 23, 42, 0.04); border-color: rgba(15, 23, 42, 0.12); }
.pager { display: flex; align-items: center; gap: 10px; justify-content: flex-end; margin-top: 10px; }
.foot { margin-top: 8px; line-height: 1.6; }
.flash { font-size: 12px; padding: 8px 10px; border-radius: 9px; line-height: 1.5; }
.flash-err { color: #fca5a5; background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.3); }
.empty-card, .empty-cell { font-size: 12px; color: var(--text-dim, #94a3b8); text-align: center; padding: 18px 8px; }
.btn { height: 28px; padding: 0 11px; border-radius: 8px; border: 1px solid var(--line, rgba(255, 255, 255, 0.14)); background: rgba(255, 255, 255, 0.04); color: var(--text, #e8ecf5); font-size: 12px; font-family: inherit; cursor: pointer; }
.btn:hover:not(:disabled) { border-color: var(--accent, #6366f1); }
.btn:disabled { opacity: 0.5; cursor: default; }
.btn-sm { height: 26px; font-size: 11.5px; }
.btn-dim { opacity: 0.78; }
</style>
