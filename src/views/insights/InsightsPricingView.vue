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
// 容器「用量中心 · 单价表」：给 localgw_logs 的 token 数配一把乘算尺子。
//
// 三条不可让步的口径（与后端 gateway/src/pricing.cjs 同源，改一边必须改另一边）：
//  ① 这是**估算**，不是账单：单价是公开列表价的近似基线，可能过期或分档不同 → 页面常驻标注；
//  ② 默认关闭：没开启时用量页的成本显示「未启用计价」，而不是显示 0（0 会被读成"免费"）；
//  ③ 未定价的模型不计费并单列，绝不静默当 0 混进总额。
// 数据落 /data/pricing.json（与 stats.db 同卷同备份口径），只走容器管理面 REST，桌面形态不挂载本页。
import { onMounted, ref, computed } from "vue";
import { pricingGet, pricingPut, pricingReset, type PricingRates } from "../../api/gateway";
import { fmtInt, fmtK } from "../../views/proxy/format";

type Row = { model: string; inPrice: number | string; outPrice: number | string };

const busy = ref(false);
const msg = ref("");
const msgKind = ref<"ok" | "err" | "">("");
const enabled = ref(false);
const currency = ref("USD");
const source = ref<"data" | "baseline">("baseline");
const baselineCount = ref(0);
const rows = ref<Row[]>([]);
const updatedAt = ref(0);
const adding = ref({ model: "", inPrice: "" as number | string, outPrice: "" as number | string });

function flash(text: string, kind: "ok" | "err") {
  msg.value = text;
  msgKind.value = kind;
  setTimeout(() => { if (msg.value === text) msg.value = ""; }, 6000);
}

async function load() {
  busy.value = true;
  try {
    const r = await pricingGet();
    enabled.value = !!r.enabled;
    currency.value = r.currency || "USD";
    source.value = (r.source === "data" ? "data" : "baseline");
    baselineCount.value = r.baselineCount || 0;
    updatedAt.value = r.updatedAt || 0;
    rows.value = Object.entries(r.rates || {}).map(([model, v]) => ({ model, inPrice: v.in, outPrice: v.out }));
  } catch (e) {
    flash(String((e as Error).message || e), "err");
  } finally {
    busy.value = false;
  }
}

async function save() {
  const rates: PricingRates = {};
  for (const r of rows.value) {
    const model = String(r.model || "").trim();
    if (!model) continue;
    const i = Number(r.inPrice);
    const o = Number(r.outPrice);
    // 空/非法价目直接跳过：半填一行不该阻塞其余条目的保存（但会在下面如实报数）
    if (!Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) continue;
    rates[model] = { in: i, out: o };
  }
  busy.value = true;
  try {
    const r = await pricingPut({ enabled: enabled.value, currency: currency.value, rates });
    rows.value = Object.entries(r.rates || {}).map(([model, v]) => ({ model, inPrice: v.in, outPrice: v.out }));
    updatedAt.value = r.updatedAt || Date.now();
    source.value = "data";
    flash(`已保存 ${Object.keys(rates).length} 条单价（${currency.value} / 百万 token）`, "ok");
  } catch (e) {
    flash(String((e as Error).message || e), "err");
  } finally {
    busy.value = false;
  }
}

async function addRow() {
  const model = adding.value.model.trim();
  if (!model) return;
  if (rows.value.some((r) => r.model === model)) {
    flash(`「${model}」已在表里，直接改数字即可`, "err");
    return;
  }
  rows.value.unshift({ model, inPrice: adding.value.inPrice === "" ? 0 : Number(adding.value.inPrice), outPrice: adding.value.outPrice === "" ? 0 : Number(adding.value.outPrice) });
  adding.value = { model: "", inPrice: "", outPrice: "" };
}

function drop(i: number) {
  rows.value.splice(i, 1);
}

async function resetBaseline() {
  busy.value = true;
  try {
    const r = await pricingReset();
    rows.value = Object.entries(r.rates || {}).map(([model, v]) => ({ model, inPrice: v.in, outPrice: v.out }));
    enabled.value = !!r.enabled;
    source.value = "baseline";
    updatedAt.value = 0;
    flash("已恢复内置基线单价，计费同时关闭", "ok");
  } catch (e) {
    flash(String((e as Error).message || e), "err");
  } finally {
    busy.value = false;
  }
}

const pricedCount = computed(() => rows.value.length);
const hint = computed(() =>
  source.value === "baseline"
    ? `当前用的是内置基线（${baselineCount.value} 条常见模型）。它是公开列表价的近似值，可能过期或与实际分档不同 —— 要当真账用请先核对并保存你自己的单价。`
    : updatedAt.value
      ? `已在服务器上保存过（${new Date(updatedAt.value).toLocaleString()}）。`
      : "已保存自定义单价。"
);

onMounted(load);
</script>

<template>
  <div class="page insights-pricing">
    <div class="hd">
      <div>
        <div class="hd-title">单价表</div>
        <div class="hd-sub">给「用量与成本」里的 token 数配一把乘算尺子。单价单位：{{ currency }} / 百万 token。</div>
      </div>
      <div class="hd-actions">
        <button class="btn btn-sm" :disabled="busy" @click="load">重新读取</button>
        <button class="btn btn-sm" :disabled="busy" @click="resetBaseline">恢复内置基线</button>
        <button class="btn btn-sm btn-primary" :disabled="busy" @click="save">保存</button>
      </div>
    </div>

    <div class="card switch-card">
      <label class="sw">
        <input v-model="enabled" type="checkbox" />
        <span>启用成本估算</span>
      </label>
      <span class="muted">
        {{ enabled ? "开启后按本表单价 × 实际 token 逐行乘算；表里没有的模型不计费并单独列示。" : "未启用：用量页的成本一栏显示「未启用计价」，不会显示成 0（0 会被误读成免费）。" }}
      </span>
      <select v-model="currency" class="sel" aria-label="币种">
        <option value="USD">USD 美元</option>
        <option value="CNY">CNY 人民币</option>
      </select>
    </div>

    <div v-if="msg" class="flash" :class="msgKind === 'err' ? 'flash-err' : 'flash-ok'">{{ msg }}</div>

    <div class="card">
      <div class="card-title">
        添加单价
        <span class="right muted">已配置 {{ pricedCount }} 条 · {{ hint }}</span>
      </div>
      <div class="add-row">
        <input v-model="adding.model" class="ipt ipt-model" placeholder="模型名（与请求里的 model 一致，如 gpt-4o-mini）" @keyup.enter="addRow" />
        <input v-model="adding.inPrice" class="ipt ipt-num" type="number" min="0" step="0.01" placeholder="输入" />
        <input v-model="adding.outPrice" class="ipt ipt-num" type="number" min="0" step="0.01" placeholder="输出" />
        <button class="btn btn-sm" @click="addRow">加入</button>
      </div>
      <div class="add-tip muted">
        宽松命中：带日期后缀（<code>…-2025-05-14</code> / <code>@20250514</code>）与带供应商前缀（<code>openai/gpt-4o</code>）
        的模型名会先剥掉再比对，所以通常只需填基础名。
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        当前价目
        <span class="right muted">输入 = prompt tokens，输出 = completion tokens</span>
      </div>
      <div class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>模型</th>
              <th class="num">输入单价</th>
              <th class="num">输出单价</th>
              <th class="num">1M 输入开销</th>
              <th class="op"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, i) in rows" :key="r.model">
              <td class="mono">{{ r.model }}</td>
              <td class="num"><input v-model="r.inPrice" class="ipt ipt-num" type="number" min="0" step="0.01" /></td>
              <td class="num"><input v-model="r.outPrice" class="ipt ipt-num" type="number" min="0" step="0.01" /></td>
              <td class="num muted">{{ fmtK(Number(r.inPrice) || 0) }}</td>
              <td class="op"><button class="btn btn-sm btn-dim" @click="drop(i)">删除</button></td>
            </tr>
            <tr v-if="!rows.length">
              <td colspan="5" class="empty-cell">单价表为空。点上方「加入」填一条，或「恢复内置基线」拿常见模型的近似价。</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="foot muted">
        共 {{ fmtInt(rows.length) }} 条。单价改动只影响之后的聚合显示，不改写任何历史流水 ——
        <code>localgw_logs</code> 里没有金额列，成本永远是"现算"的。
      </div>
    </div>
  </div>
</template>

<style scoped>
.insights-pricing { display: flex; flex-direction: column; gap: 12px; }
.hd { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.hd-title { font-size: 16px; font-weight: 650; color: var(--text, #e8ecf5); }
.hd-sub { font-size: 12px; color: var(--text-dim, #94a3b8); margin-top: 3px; }
.hd-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.card { border: 1px solid var(--line, rgba(255, 255, 255, 0.08)); border-radius: 12px; background: rgba(255, 255, 255, 0.025); padding: 12px; }
.card-title { font-size: 13px; font-weight: 600; color: var(--text, #e8ecf5); margin-bottom: 10px; display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.right { font-weight: 400; }
.muted { font-size: 11.5px; color: var(--text-dim, #94a3b8); }
.switch-card { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.sw { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text, #e8ecf5); cursor: pointer; white-space: nowrap; }
.sel, .ipt { height: 30px; border-radius: 8px; border: 1px solid var(--line, rgba(255, 255, 255, 0.12)); background: rgba(0, 0, 0, 0.22); color: var(--text, #e8ecf5); font-size: 12.5px; font-family: inherit; padding: 0 9px; outline: none; }
:root[data-theme="light"] .sel, :root[data-theme="light"] .ipt { background: rgba(15, 23, 42, 0.04); border-color: rgba(15, 23, 42, 0.12); }
.add-row { display: flex; gap: 8px; flex-wrap: wrap; }
.ipt-model { flex: 1 1 260px; }
.ipt-num { width: 108px; }
.add-tip { margin-top: 8px; line-height: 1.6; }
.add-tip code { font-size: 11px; padding: 0 3px; border-radius: 4px; background: rgba(99, 102, 241, 0.14); }
.flash { font-size: 12px; padding: 8px 10px; border-radius: 9px; line-height: 1.5; }
.flash-ok { color: #6ee7b7; background: rgba(16, 185, 129, 0.1); border: 1px solid rgba(16, 185, 129, 0.28); }
.flash-err { color: #fca5a5; background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.3); }
.tbl-wrap { overflow-x: auto; }
.tbl { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.tbl th { text-align: left; font-weight: 500; font-size: 11.5px; color: var(--text-dim, #94a3b8); padding: 6px 8px; border-bottom: 1px solid var(--line, rgba(255, 255, 255, 0.08)); white-space: nowrap; }
.tbl td { padding: 5px 8px; border-bottom: 1px solid rgba(255, 255, 255, 0.045); color: var(--text, #e8ecf5); }
.tbl .num { text-align: right; }
.tbl .op { text-align: right; width: 72px; }
.mono { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; }
.empty-cell { text-align: center; color: var(--text-dim, #94a3b8); padding: 18px 8px; }
.foot { margin-top: 10px; line-height: 1.6; }
.foot code { font-size: 11px; padding: 0 3px; border-radius: 4px; background: rgba(255, 255, 255, 0.06); }
.btn { height: 28px; padding: 0 11px; border-radius: 8px; border: 1px solid var(--line, rgba(255, 255, 255, 0.14)); background: rgba(255, 255, 255, 0.04); color: var(--text, #e8ecf5); font-size: 12px; font-family: inherit; cursor: pointer; }
.btn:hover:not(:disabled) { border-color: var(--accent, #6366f1); }
.btn:disabled { opacity: 0.5; cursor: default; }
.btn-primary { background: linear-gradient(135deg, #6366f1, #8b5cf6); border-color: transparent; color: #fff; }
.btn-dim { opacity: 0.72; }
.btn-sm { height: 26px; font-size: 11.5px; }
</style>
