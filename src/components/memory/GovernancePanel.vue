<!--
  AgentHub · 记忆中枢（Memory Hub）
  Copyright (c) 2026 沐晖 (MUHUIX)
  https://github.com/MUHUIX/AgentHub
  本文件为开源项目 AgentHub 的组成部分，作者保留署名权；依据开源协议使用时禁止删除本声明。
-->
<!-- 存量治理：只读体检 + 手动执行 + 回滚。所有动作只写本机侧表，不删记忆文件。 -->
<script setup lang="ts">
import { onMounted, ref } from "vue";
import { toast as ElMessage } from "../../utils/toast";
import * as api from "../../api/ipc";

const scan = ref<api.MemoryGovernanceScan | null>(null);
const plan = ref<{ id: string; stages: api.MemoryGovernanceStage[]; defaultStages: string[]; expiresAt: number } | null>(null);
const selected = ref<string[]>([]);
const lastRun = ref<{ runId: string; createdAt: string; counts: Record<string, number> } | null>(null);
const busy = ref("");
const confirmApply = ref(false);

const pct = (n: number) => `${Math.round((Number(n) || 0) * 100)}%`;
const fmt = (n: number) => new Intl.NumberFormat("zh-CN").format(Number(n) || 0);

async function refresh() {
  busy.value = "status";
  try {
    const st = await api.memoryGovernanceStatus();
    lastRun.value = st?.lastRun || null;
  } catch { /* 首次没有记录 */ }
  finally { if (busy.value === "status") busy.value = ""; }
}

async function doScan() {
  busy.value = "scan";
  confirmApply.value = false;
  try {
    scan.value = await api.memoryGovernanceScan();
    plan.value = await api.memoryGovernancePlan();
    selected.value = [...(plan.value?.defaultStages || [])];
    ElMessage.success("体检完成：只生成了计划，没有改任何记忆");
  } catch (e) {
    ElMessage.error((e as Error).message || "体检失败");
  } finally { busy.value = ""; }
}

function toggle(id: string) {
  selected.value = selected.value.includes(id)
    ? selected.value.filter((x) => x !== id)
    : [...selected.value, id];
}

async function doApply() {
  if (!plan.value) return;
  if (!confirmApply.value) { confirmApply.value = true; return; }
  busy.value = "apply";
  try {
    const r = await api.memoryGovernanceApply(plan.value.id, selected.value);
    if (!r.ok) { ElMessage.error(r.message || "执行失败"); return; }
    lastRun.value = { runId: r.runId || "", createdAt: new Date().toISOString(), counts: r.counts || {} };
    confirmApply.value = false;
    ElMessage.success(`已执行：${Object.entries(r.counts || {}).map(([k, v]) => `${k} ${v}`).join(" · ")}`);
    scan.value = await api.memoryGovernanceScan();
  } catch (e) {
    ElMessage.error((e as Error).message || "执行失败");
  } finally { busy.value = ""; }
}

async function doRollback() {
  if (!lastRun.value?.runId) return;
  busy.value = "rollback";
  try {
    const r = await api.memoryGovernanceRollback(lastRun.value.runId);
    if (r.ok) ElMessage.success(`已回滚 ${r.restored || 0} 条侧表状态`);
    else ElMessage.error(r.message || "回滚失败");
  } catch (e) {
    ElMessage.error((e as Error).message || "回滚失败");
  } finally { busy.value = ""; }
}

onMounted(refresh);
</script>

<template>
  <div class="mem-card gov-card">
    <div class="mem-card-title">
      存量治理
      <span class="mem-hint">只读体检；执行只写本机侧表，文件还在、随时可回滚</span>
      <button class="btn btn-ghost" :disabled="busy === 'scan'" @click="doScan">
        {{ busy === "scan" ? "体检中…" : "体检 + 生成计划" }}
      </button>
    </div>

    <p class="mem-sub" style="margin: 4px 0 10px">
      老用户升级后先跑这里。自动任务只会在每周体检，不会改历史数据；下面按钮必须你手动点两次才会执行。
    </p>

    <div v-if="scan" class="mem-grid mem-grid-2" style="margin-bottom: 10px">
      <div class="mem-kpi">
        <span class="k-label">活跃记忆</span>
        <span class="k-value">{{ fmt(scan.active.total) }}</span>
        <span class="k-foot">L1 {{ fmt(scan.active.l1) }} · L2 {{ fmt(scan.active.l2) }} · L2/L1 {{ pct(scan.ratio) }}</span>
      </div>
      <div class="mem-kpi">
        <span class="k-label">待处理 / 噪声</span>
        <span class="k-value">{{ fmt(scan.pending.total) }}<span class="k-unit"> / {{ fmt(scan.noise.count) }}</span></span>
        <span class="k-foot">L2 完全重复 {{ fmt(scan.exact.rows) }} · 近重复 {{ fmt(scan.near.rows) }}</span>
      </div>
      <div class="mem-kpi">
        <span class="k-label">可冷存短日志</span>
        <span class="k-value">{{ fmt(scan.cold.count) }}</span>
        <span class="k-foot">90 天前、&lt;300 字节、重要度 ≤3</span>
      </div>
      <div class="mem-kpi">
        <span class="k-label">L2 封顶</span>
        <span class="k-value">{{ fmt(scan.cap.wouldArchive) }}</span>
        <span class="k-foot">{{ scan.cap.projectsOver }} 个项目超 {{ scan.cap.maxPer }} 条 · 画像索引 {{ scan.profile.count }}</span>
      </div>
    </div>

    <div v-if="plan" class="gov-plan">
      <div class="gov-plan-head">
        <strong>计划 {{ plan.id }}</strong>
        <span class="mem-hint">有效期至 {{ new Date(plan.expiresAt).toLocaleString() }}</span>
      </div>
      <label v-for="s in plan.stages" :key="s.id" class="gov-stage">
        <input type="checkbox" :checked="selected.includes(s.id)" @change="toggle(s.id)" />
        <span class="gov-stage-name">{{ s.title }}</span>
        <span class="gov-stage-count">{{ fmt(s.count) }}</span>
        <span class="mem-hint">{{ s.note }}</span>
      </label>
      <div class="gov-actions">
        <button class="btn" :class="confirmApply ? 'btn-cta' : 'btn-ghost'" :disabled="busy === 'apply' || !selected.length" @click="doApply">
          {{ busy === "apply" ? "执行中…" : confirmApply ? "再点一次确认执行" : "执行选中的治理" }}
        </button>
        <span v-if="confirmApply" class="mem-hint">只会写本机侧表；不删除任何记忆文件</span>
      </div>
    </div>

    <div v-if="lastRun" class="gov-last">
      最近执行：{{ lastRun.runId || "—" }} · {{ Object.entries(lastRun.counts || {}).map(([k, v]) => `${k} ${v}`).join(" · ") || "无计数" }}
      <button class="btn btn-ghost" :disabled="busy === 'rollback'" @click="doRollback">
        {{ busy === "rollback" ? "回滚中…" : "回滚这次" }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.gov-card { margin-top: 14px; }
.gov-plan { border-top: 1px dashed var(--line, #333); padding-top: 10px; }
.gov-plan-head { display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.gov-stage { display: grid; grid-template-columns: 22px minmax(160px, 1fr) 72px minmax(180px, 2fr); align-items: center; gap: 8px; padding: 6px 0; font-size: 13px; }
.gov-stage-count { text-align: right; font-variant-numeric: tabular-nums; }
.gov-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 10px; }
.gov-last { margin-top: 10px; padding-top: 10px; border-top: 1px dashed var(--line, #333); display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 13px; }
.k-unit { font-size: 14px; opacity: .7; }
@media (max-width: 720px) {
  .gov-stage { grid-template-columns: 22px 1fr 60px; }
  .gov-stage .mem-hint { grid-column: 2 / -1; }
}
</style>
