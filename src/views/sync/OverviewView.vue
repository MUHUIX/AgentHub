<!--
  ============================================================
   作者：沐晖
   日期：2026-10-22
   版权声明：本代码归沐晖所有。
     · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
     · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
     此注释为版权与授权声明，禁止删除。
  ============================================================
-->
<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch, computed } from "vue";
import { useSyncStore } from "../../stores/sync";
import { DOUBAO_SOURCES } from "../../stores/sync";
import { useAppStore } from "../../stores/app";
import { useUsageStore } from "../../stores/usage";
import { formatToken, formatCredits } from "../../composables/useFormat";
import TrendChart from "../../components/sync/TrendChart.vue";
import Heatmap from "../../components/sync/Heatmap.vue";
import UsageBreakdown from "../../components/sync/UsageBreakdown.vue";
import DayModal from "../../components/sync/DayModal.vue";
import ModelRankModal from "../../components/sync/ModelRankModal.vue";
import EmptyState from "../../components/sync/EmptyState.vue";

const app = useSyncStore();
const framework = useAppStore();
const usage = useUsageStore();

const range = ref(7); // 默认「近七天」
const pickedDay = ref<string | null>(null);

// 模型用量排行榜弹窗：6 个 KPI 卡共用（总计三卡预设「全部」、今日三卡预设「今日」）
const rankShow = ref(false);
const rankPreset = ref<"all" | "today">("all");
function openRank(preset: "all" | "today") {
  rankPreset.value = preset;
  rankShow.value = true;
}

// 数字滚动
const anim = ref<Record<string, number>>({});
function animate(target: Record<string, number>) {
  const keys = Object.keys(target);
  // 「界面动效」关闭（仅展示层）：数值直接到位，不跑 rAF 补间
  if (!framework.config.fx) {
    keys.forEach((k) => (anim.value[k] = target[k]));
    return;
  }
  const start: Record<string, number> = {};
  keys.forEach((k) => (start[k] = anim.value[k] || 0));
  const t0 = performance.now();
  const dur = 900;
  function step(now: number) {
    const p = Math.min((now - t0) / dur, 1);
    const e = 1 - Math.pow(1 - p, 3);
    keys.forEach((k) => (anim.value[k] = start[k] + (target[k] - start[k]) * e));
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

watch(
  () => usage.summary,
  (s) => {
    if (!s) return;
    animate({
      total: s.totalTokens,
      today: s.todayTokens,
      records: s.recordCount,
    });
    anim.value.hit = s.cacheHitRate == null ? 0 : s.cacheHitRate * 100;
  },
  { immediate: true }
);

const activeSourceName = computed(() => app.sourceName(app.activeSource));
// 「全部」时任一可见源启用即可看；单源时看该源启用态（统一在 store 判断）
const activeSourceEnabled = computed(() => app.activeSourceEnabled);

const selectedDev = computed(() => usage.selectedDevice);
const isFiltered = computed(() => usage.isFiltered);
const todayHitPct = computed(() => (usage.summary?.todayCacheHitRate ?? null));
const hasHitRate = computed(() => usage.summary != null && usage.summary.cacheHitRate != null);
const hasTodayHitRate = computed(() => usage.summary != null && usage.summary.todayCacheHitRate != null);
// 本范围是否有「缓存口径可得」的记录：false 表示来源本身取不到缓存拆分（如商汤小浣熊），
// 命中率显示「-」并用专门文案，不能笼统说成「无 token 明细」
const cacheStatsAvailable = computed(() => usage.summary?.cacheStatsAvailable !== false);
// 今日同理：全期可能可得（别的日子用过有缓存的源），但今天只有取不到缓存的来源
const todayCacheStatsAvailable = computed(() => usage.summary?.todayCacheStatsAvailable !== false);

const hasRecords = computed(() => (usage.summary?.recordCount ?? 0) > 0);
const hasTodayRecords = computed(() => (usage.summary?.todayRecordCount ?? 0) > 0);

// Qoder / Qoder CN 单渠道才显示额度点；“全部”会把 Qoder 与 Antigravity 的点混在一起，其他渠道无点
const showPoints = computed(() => app.activeSource === "qoder" || app.activeSource === "qoder-cn");
const totalPoints = computed(() => usage.summary?.credits ?? 0);
const todayPoints = computed(() => usage.summary?.todayCredits ?? 0);
const hasTotalPoints = computed(() => showPoints.value && totalPoints.value > 0);
const hasTodayPoints = computed(() => showPoints.value && todayPoints.value > 0);

// ===== 豆包家族（豆包 / 豆包工作）：监听状态（选中时替换两张缓存命中率卡）=====
const isDoubao = computed(() => DOUBAO_SOURCES.includes(app.activeSource));
const dw = computed(() => app.doubaoWatch);
// 每 5 秒心跳，让"X 秒前"活动计时走动（仅豆包页）
const nowTick = ref(Date.now());
let doubaoTimer: ReturnType<typeof setInterval> | null = null;
function relTime(ms: number | undefined): string {
  if (!ms) return "—";
  const s = Math.max(0, Math.round((nowTick.value - ms) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86400)} 天前`;
}
// 监听状态字：🟢活跃 / 🟢空闲(运行中) / 🟡未运行 / ⚪未安装 / 🔴异常
const doubaoStateWord = computed(() => {
  const w = dw.value;
  if (!w) return "检测中…";
  if (!w.installed) return w.reason === "error" ? "监听异常" : "未检测到";
  if (w.activeNow) return "监听中·活跃";
  if (w.procRunning) return "监听中·空闲";   // 豆包进程在跑，只是这一会儿没写新行
  if (w.hasSessions) return "已就绪·豆包未运行"; // 装过、有历史，但当前进程没开
  return "就绪·待会话";
});
const doubaoStateColor = computed(() => {
  const w = dw.value;
  if (!w) return "muted";
  if (!w.installed) return w.reason === "error" ? "bad" : "muted";
  if (w.activeNow || w.procRunning) return "good";
  if (w.hasSessions) return "warn";
  return "warn";
});
// 卡1（原总计缓存命中率位）：监听状态 + 会话/记录/活跃
const doubaoFoot = computed(() => {
  const w = dw.value;
  if (!w) return "正在读取豆包本地数据…";
  if (!w.installed) return w.reason === "error" ? (w.message || "数据结构变化，记录可能不全") : `未检测到${activeSourceName.value} · 装好后自动识别`;
  if (!w.hasSessions) return "已连接 · 尚无 Agent 会话，发起任务后自动记录";
  return `会话 ${w.sessionCount} 个 · 记录 ${w.recordCount} 条 · 活跃于 ${relTime(w.lastActivityMs)}`;
});
// 卡2（原今日缓存命中率位）：当前模型（推断）+ 点数不可得说明
const doubaoModelText = computed(() => {
  const w = dw.value;
  if (!w || !w.installed) return "—";
  if (!w.hasSessions) return "—";
  if (w.modelAuto || !w.modelKey) {
    if (w.lastModel && w.lastModel.modelId) return `${w.lastModel.modelId}（沿用上次）`;
    return "自动选路";
  }
  return w.modelKey;
});
const doubaoTodayFoot = computed(() => {
  const w = dw.value;
  if (!w || !w.installed) return "点数需连接账号 · 本渠道不读取";
  if (w.modelAuto || !w.modelKey) return "模型为本地推断 · 自动选路时不指定";
  return "模型为发送瞬间推断 · token 为估算";
});
watch(isDoubao, (on) => {
  if (on) {
    nowTick.value = Date.now();
    app.refreshDoubaoWatch(true);
    if (doubaoTimer) clearInterval(doubaoTimer);
    doubaoTimer = setInterval(() => { nowTick.value = Date.now(); app.refreshDoubaoWatch(); }, 5000);
  } else if (doubaoTimer) {
    clearInterval(doubaoTimer); doubaoTimer = null;
  }
}, { immediate: true });
// 两个豆包源之间切换时 isDoubao 不变，需按 activeSource 变化重拉对应源状态
watch(() => app.activeSource, (src) => { if (DOUBAO_SOURCES.includes(src)) app.refreshDoubaoWatch(true); });
onBeforeUnmount(() => { if (doubaoTimer) clearInterval(doubaoTimer); });


onMounted(() => {
  if (activeSourceEnabled.value) usage.loadOverview();
  app.refreshProgress();
});

watch(() => app.totalMode, () => {
  if (activeSourceEnabled.value) usage.loadOverview();
});
watch([() => app.activeSource, activeSourceEnabled], ([source, enabled], [previousSource]) => {
  if (source !== previousSource || !enabled) usage.resetOverview();
  if (enabled) usage.loadOverview();
});

// 同步结束（running 由 true 变 false）后自动刷新总览数据
let wasRunning = app.sync.running;
watch(() => app.sync.running, (now) => {
  if (wasRunning && !now && activeSourceEnabled.value) usage.loadOverview();
  wasRunning = now;
});

// 在计费规则页改价/导入后切回总览时刷新（费用字段随价格版本重算，视图常驻需手动触发）
watch(() => app.activePage, (p) => {
  if (p === "overview" && activeSourceEnabled.value) usage.loadOverview();
});

async function changeRange(days: number) {
  range.value = days;
  usage.trendDay = null; // 从单日模式切回多天范围（dayModel 随 props.day 联动清空）
  await usage.loadTrend(days);
}

// 单日模式：选某天按小时看该天，清空（null）回到近七天（范围 tab 高亮同步复位）
async function changeDay(date: string | null) {
  if (!date) range.value = 7;
  await usage.setTrendDay(date);
}

function showSettings() {
  framework.openModuleConfig();
}
</script>

<template>
  <div class="sync-page">
    <template v-if="activeSourceEnabled">
      <template v-if="usage.loading && !usage.summary">
        <div class="overview-top-section">
          <div class="top-kpis-grid">
            <div class="skeleton sk-kpi" v-for="i in 6" :key="i"></div>
          </div>
          <div class="skeleton sk-chart" style="height: 100%; min-height: 230px; margin-bottom: 0;"></div>
        </div>
        <div class="skeleton sk-chart"></div>
      </template>

      <template v-else>
      <!-- 设备筛选提示横幅（当点击选中单台设备时显示） -->
      <div v-if="usage.loadError" class="filter-banner anim error-banner">
        <span class="filter-dot error"></span>
        <div class="filter-text">数据加载失败：{{ usage.loadError }}</div>
        <button class="filter-reset-btn" @click="usage.loadOverview()">重试</button>
      </div>

      <!-- 设备筛选提示横幅（当点击选中单台设备时显示） -->
      <div v-if="isFiltered" class="filter-banner anim">
        <span class="filter-dot"></span>
        <div class="filter-text">
          当前正查看设备 <b>「{{ selectedDev?.deviceName || '指定电脑' }}」</b> 的独立用量
          <span v-if="selectedDev?.isLocal" class="tag">本机</span>
          <span v-else class="tag tag-remote">他机</span>
        </div>
        <button class="filter-reset-btn" @click="usage.selectDevice(null)">
          查看全部电脑汇总
        </button>
      </div>

      <!-- 顶部左右栅格：左上方6个指标小卡片，右上方全年用量热力图 -->
      <div class="overview-top-section">
        <div class="top-kpis-grid">
          <div class="kpi kpi-link" title="查看模型用量排行榜" @click="openRank('all')"><i class="k-line-glow"></i>
            <div class="k-label"><span class="kdot"></span>总计消耗Token</div>
            <div class="k-value mono">{{ formatToken(anim.total || 0) }}</div>
            <div class="k-foot-row">
              <div class="k-foot">{{ isFiltered ? ((selectedDev?.deviceName || '设备') + ' 累计消耗') : '全部设备累计' }}</div>
              <span v-if="hasTotalPoints" class="k-points" title="Qoder 额度点（Credits）">{{ formatCredits(totalPoints) }}点</span>
            </div>
          </div>
          <div class="kpi kpi-link" title="查看模型用量排行榜" @click="openRank('today')"><i class="k-line-glow"></i>
            <div class="k-label"><span class="kdot"></span>今日消耗Token</div>
            <div class="k-value mono">{{ formatToken(anim.today || 0) }}</div>
            <div class="k-foot-row">
              <div class="k-foot">{{ isFiltered ? '该设备今日消耗' : '今日 0 点起累计' }}</div>
              <span v-if="hasTodayPoints" class="k-points" title="Qoder 额度点（Credits）">{{ formatCredits(todayPoints) }}点</span>
            </div>
          </div>
          <!-- 豆包源：缓存命中率无意义（本地恒不可得），替换为「监听状态」两张卡 -->
          <template v-if="isDoubao">
            <div class="kpi"><i class="k-line-glow"></i>
              <div class="k-label"><span class="kdot" :class="'kdot-' + doubaoStateColor"></span>{{ activeSourceName }}监听状态</div>
              <div class="k-value" :class="'kstate-' + doubaoStateColor">{{ doubaoStateWord }}</div>
              <div class="k-foot">{{ doubaoFoot }}</div>
            </div>
            <div class="kpi"><i class="k-line-glow"></i>
              <div class="k-label"><span class="kdot"></span>当前模型（本地推断）</div>
              <div class="k-value mono" style="font-size:18px">{{ doubaoModelText }}</div>
              <div class="k-foot">{{ doubaoTodayFoot }}</div>
            </div>
          </template>
          <template v-else>
          <div class="kpi kpi-link" title="查看模型用量排行榜" @click="openRank('all')"><i class="k-line-glow"></i>
            <div class="k-label"><span class="kdot"></span>总计缓存命中率</div>
            <div class="k-value mono">
              <template v-if="hasHitRate">{{ (anim.hit || 0).toFixed(1) }}<span class="unit">%</span></template>
              <template v-else>-</template>
            </div>
            <div class="k-foot">
              <template v-if="hasHitRate">命中 {{ formatToken(usage.summary?.cacheReadTokens || 0) }} / 输入 {{ formatToken(usage.summary?.cacheInputTokens || 0) }}</template>
              <template v-else-if="hasRecords && !cacheStatsAvailable">该来源不提供缓存数据，不计算命中率</template>
              <template v-else>无 token 明细，不计算命中率</template>
            </div>
          </div>
          <div class="kpi kpi-link" title="查看模型用量排行榜" @click="openRank('today')"><i class="k-line-glow"></i>
            <div class="k-label"><span class="kdot"></span>今日缓存命中率</div>
            <div class="k-value mono">
              <template v-if="hasTodayHitRate">{{ ((todayHitPct || 0) * 100).toFixed(1) }}<span class="unit">%</span></template>
              <template v-else>-</template>
            </div>
            <div class="k-foot">
              <template v-if="hasTodayHitRate">今日命中 {{ formatToken(usage.summary?.todayCacheReadTokens || 0) }} / 输入 {{ formatToken(usage.summary?.todayCacheInputTokens || 0) }}</template>
              <template v-else-if="!hasTodayRecords">今日无调用</template>
              <template v-else-if="!todayCacheStatsAvailable">该来源不提供缓存数据，不计算命中率</template>
              <template v-else>今日无 token 明细</template>
            </div>
          </div>
          </template>
          <div class="kpi kpi-link" title="查看模型用量排行榜" @click="openRank('all')"><i class="k-line-glow"></i>
            <div class="k-label"><span class="kdot"></span>总计调用次数</div>
            <div class="k-value mono">{{ hasRecords ? (anim.records || 0).toLocaleString("en-US") : "-" }}</div>
            <div class="k-foot">{{ hasRecords ? (isFiltered ? '该机累计请求记录' : '全部设备累计请求记录') : '暂无请求记录' }}</div>
          </div>
          <div class="kpi kpi-link" title="查看模型用量排行榜" @click="openRank('today')"><i class="k-line-glow"></i>
            <div class="k-label"><span class="kdot"></span>今日调用次数</div>
            <div class="k-value mono">{{ hasTodayRecords ? (usage.summary?.todayRecordCount || 0).toLocaleString("en-US") : "-" }}</div>
            <div class="k-foot">{{ hasTodayRecords ? '今日 0 点起请求记录' : '今日暂无请求记录' }}</div>
          </div>
        </div>

        <div class="top-heatmap-wrapper">
          <Heatmap
            :data="usage.heatmap"
            :mode="usage.heatmapMode"
            :year="usage.heatmapYear"
            @pick="pickedDay = $event"
            @change-mode="usage.setHeatmapMode($event)"
            @change-year="usage.setHeatmapYear($event)"
          />
        </div>
      </div>

      <!-- 用量趋势折线图（day 非空时为单日按小时模式） -->
      <TrendChart :data="usage.trend" :range="range" :day="usage.trendDay" @change-range="changeRange" @change-day="changeDay" />

      <!-- 各电脑用量构成 -->
      <section class="device-breakdowns">
        <div class="section-kicker">各电脑用量构成</div>
        <div v-if="usage.deviceBreakdowns.length" class="device-breakdown-grid">
          <UsageBreakdown v-for="device in usage.deviceBreakdowns" :key="device.deviceId" :summary="device" :device-name="device.deviceName" :is-local="device.isLocal" />
        </div>
        <EmptyState v-else title="暂无设备用量" desc="完成一次同步后，这里会按电脑展示 token 构成。" />
      </section>

      <DayModal :show="!!pickedDay" :date="pickedDay || ''" :data="usage.heatmap" @close="pickedDay = null" />
      <ModelRankModal :show="rankShow" :preset="rankPreset" @close="rankShow = false" />
      </template>
    </template>

    <div v-else class="card">
      <EmptyState
        :title="activeSourceName + ' 未启用'"
        desc="请先在设置中启用该数据源，再执行同步读取本机用量。"
        action-text="前往设置接入"
        @action="showSettings"
      />
    </div>
  </div>
</template>

<style scoped>
/* 豆包监听状态色（复用项目既有 good/warn/bad/muted 语义） */
.kpi .k-value.kstate-good { color: var(--ag-good, #22a06b); font-size: 18px; }
.kpi .k-value.kstate-warn { color: var(--ag-warn, #d98324); font-size: 18px; }
.kpi .k-value.kstate-bad { color: var(--ag-bad, #d9534f); font-size: 18px; }
.kpi .k-value.kstate-muted { color: var(--ag-text-3, #9aa0a6); font-size: 18px; }
.kpi .kdot-good { background: var(--ag-good, #22a06b); box-shadow: 0 0 0 3px rgba(34,160,107,.15); }
.kpi .kdot-warn { background: var(--ag-warn, #d98324); box-shadow: 0 0 0 3px rgba(217,131,36,.15); }
.kpi .kdot-bad { background: var(--ag-bad, #d9534f); box-shadow: 0 0 0 3px rgba(217,83,79,.15); }
.kpi .kdot-muted { background: var(--ag-text-3, #9aa0a6); }
</style>
