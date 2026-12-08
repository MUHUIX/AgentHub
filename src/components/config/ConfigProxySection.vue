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
<!-- 号池管家 · 配置页（右上「配置」按钮切换的模块页）：额度监控 / 冷却与限流 / 安全与数据
     本页只保留号池管家自身的安全与数据选项；设置统一读写框架整体配置
     （config.json 的 proxy 段），保存即热生效 -->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import * as api from "../../api/ipc";
import { useAppStore } from "../../stores/app";
import type { ProxyCoolPolicy, ProxyCooldownTunables } from "../../types";
import ProxyUpstreamDialog from "../ProxyUpstreamDialog.vue";
import QMark from "../QMark.vue";

const app = useAppStore();
// 上游启闭弹窗（渠道级开关：关闭的渠道在号池管家全部页面动态隐藏，重新打开立即恢复）
const upOpen = ref(false);
const vault = ref<{ encrypted: boolean; driver: string; dataDir: string } | null>(null);
const saving = ref(false);
const msg = ref("");
const msgErr = ref(false);

/** 打开框架设置弹窗并落到「同步时间」页（周期类配置统一在那里改） */
function gotoTiming() {
  app.settingsTab = "timing";
  app.settingsOpen = true;
}

/** 当前周期状态摘要（引导行里给用户看现状）：自动签到按渠道开，这里汇总已开启的渠道数 */
const autoCheckinChannels = computed(() =>
  Object.values(app.config.proxy.checkinAutoRules || {}).filter((r) => r && r.enabled).length
);
const proxyTimingSummary = computed(() =>
  [
    `额度每 ${app.config.proxy.creditsRefreshMin} 分钟刷新`,
    autoCheckinChannels.value ? `自动签到 ${autoCheckinChannels.value} 个渠道` : "自动签到关",
  ].join(" · "),
);

async function refresh() {
  try {
    vault.value = await api.proxyVaultStatus();
  } catch {
    /* 浏览器预览走 mock */
  }
  await refreshCool();
}

// 每次激活都重拉保险库状态
const active = computed(() => app.activeModule === "proxy" && app.activePage === "config");
watch(active, (v) => { if (v) refresh(); }, { immediate: true });

/** 保存：整体配置落盘，全部字段热生效（不再有监听服务需要重启） */
async function save() {
  if (saving.value) return;
  saving.value = true;
  msg.value = "";
  try {
    // 判数用 Number.isFinite 而不是 ||：合法的 0（= 关闭预警）会被 || 当 falsy 跳回默认值
    const esd = Number(app.config.proxy.expiringSoonDays);
    app.config.proxy.expiringSoonDays = Math.min(3650, Math.max(0, Math.round(Number.isFinite(esd) ? esd : 1)));
    // 保留期只认 1~3650：非正值（0 / 负数 / 空串 / 垃圾）一律兜底默认 90，与后端两处同一口径
    // （setUsageRetention 忽略非法值保留现值、cleanupUsage 兜底 90）。刻意不把 0 钳成 1——
    // 那等于静默把保留期改成一天，下次启动 GC 会把一天前的流水整批删掉。
    // 空串得先掐掉再 Number：Number("") === 0 会被当成合法输入。
    const urd = Number(String(app.config.proxy.usageRetentionDays ?? "").trim() || NaN);
    app.config.proxy.usageRetentionDays = Number.isFinite(urd) && Math.round(urd) >= 1 ? Math.min(3650, Math.round(urd)) : 90;
    clampCool();
    const r = await app.save();
    if (r && r.ok === false) {
      msg.value = r.message || "保存失败";
      msgErr.value = true;
      return;
    }
    msg.value = "已保存";
    msgErr.value = false;
  } finally {
    saving.value = false;
    await refresh();
  }
}

function openDataDir() {
  api.proxyOpenDataDir().catch(() => {});
}

// ===== 冷却与限流策略 =====
// 分成两组是因为它们回答的是两个互不相干的问题：coolPolicy 决定「记在谁头上」，
// cooldownTunables 决定「要等多久」。混在一排滑杆里，用户就会以为"把时间调短"
// 也能缓解"整池被一个模型的限额拖死"——那是完全不同的两件事。

/** 与后端 config.cjs 的 proxy 段默认值逐字对齐；改那边必须同时改这里（提示语也在那边）。 */
const COOL_DEFAULTS: { policy: ProxyCoolPolicy; tunables: ProxyCooldownTunables } = {
  policy: { rateScopesWholeAccount: false, channelShareEnabled: true, channelRateThreshold: 2, poolWideRetryEnabled: false },
  tunables: { softBaseMs: 60000, softCapMs: 7200000, breakerThreshold: 3, breakerBaseMs: 1800000, breakerCapMs: 21600000 },
};

/** 补齐形状：升级前的 config.json 里没有这两段，v-model 绑到 undefined 的子键上会静默不生效
 *  （看着能点、点了不落盘），所以先按默认值补一次。 */
function ensureCoolShape() {
  const p = app.config.proxy as { coolPolicy?: ProxyCoolPolicy; cooldownTunables?: ProxyCooldownTunables };
  if (!p.coolPolicy) p.coolPolicy = { ...COOL_DEFAULTS.policy };
  else Object.assign(p.coolPolicy, { ...COOL_DEFAULTS.policy, ...p.coolPolicy });
  if (!p.cooldownTunables) p.cooldownTunables = { ...COOL_DEFAULTS.tunables };
  else Object.assign(p.cooldownTunables, { ...COOL_DEFAULTS.tunables, ...p.cooldownTunables });
}
// 必须在 setup 阶段就补一次，不能只放 onMounted：onMounted 在首帧渲染**之后**才跑，
// 而模板里 v-model 读的第一个表达式就是 coolPolicy.xxx —— 老配置下首帧会直接读到 undefined 抛错。
ensureCoolShape();
onMounted(ensureCoolShape);
// 配置是异步加载的：store 把整份 config 换掉之后，这两段可能又变成后端旧快照里的缺省，
// 这里跟着再补一次，保证页面上显示的永远是"补全后的形状"而不是"加载竞态中的半截对象"。
watch(() => app.config.proxy.coolPolicy, (v) => { if (!v) ensureCoolShape(); });
watch(() => app.config.proxy.cooldownTunables, (v) => { if (!v) ensureCoolShape(); });

const cool = computed(() => app.config.proxy.coolPolicy);

/** 毫秒 ↔ 界面单位的换算字段。配置里始终存毫秒（与后端同源），界面按秒/分钟读数。
 *  setter 里就钳到区间内：留到后端钳的话，输入框会先显示用户填的脏值、
 *  下次进来又变回别的数，看起来像"设置没保存住"。 */
function msField(key: keyof ProxyCooldownTunables, unitMs: number, lo: number, hi: number) {
  return computed<number>({
    get: () => {
      ensureCoolShape();
      const raw = Number(app.config.proxy.cooldownTunables[key]);
      const n = Number.isFinite(raw) ? raw : COOL_DEFAULTS.tunables[key];
      return Math.max(lo, Math.min(hi, Math.round(n / unitMs) || lo));
    },
    set: (v) => {
      ensureCoolShape();
      const n = Number(v);
      const clamped = Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : lo;
      app.config.proxy.cooldownTunables[key] = clamped * unitMs;
    },
  });
}
// 时长档位一律以毫秒存配置、以秒/分钟读数（封顶类字段用分钟，避免"1440 秒"这种读不动的数）
const S = 1000, M = 60000;
const softBaseSec = msField("softBaseMs", S, 1, 3600);
const softCapMin = msField("softCapMs", M, 1, 1440);
const breakerThreshold = msField("breakerThreshold", 1, 1, 20);
const breakerBaseMin = msField("breakerBaseMs", M, 1, 120);
const breakerCapMin = msField("breakerCapMs", M, 5, 1440);

/** 连撞门槛单独处理：它是"个数"而不是时长，且关掉共享冷却时该行应显式为禁用态 */
const rateThreshold = computed<number>({
  get: () => {
    ensureCoolShape();
    const n = Number(app.config.proxy.coolPolicy.channelRateThreshold);
    return Number.isFinite(n) ? Math.max(1, Math.min(10, Math.round(n))) : COOL_DEFAULTS.policy.channelRateThreshold;
  },
  set: (v) => {
    ensureCoolShape();
    const n = Number(v);
    app.config.proxy.coolPolicy.channelRateThreshold = Number.isFinite(n) ? Math.max(1, Math.min(10, Math.round(n))) : 2;
  },
});

/** 保存前的统一钳制：与后端两处 setter 的区间逐条对齐。
 *  后端对越界值是「忽略并保留现值」，那样落盘的结果与用户在输入框里填的不一样；
 *  这里先收敛，界面显示的数就等于生效的数。 */
function clampCool() {
  ensureCoolShape();
  const p = app.config.proxy.coolPolicy;
  p.rateScopesWholeAccount = p.rateScopesWholeAccount === true;
  p.channelShareEnabled = p.channelShareEnabled !== false;
  p.poolWideRetryEnabled = p.poolWideRetryEnabled === true;
  const th = Number(p.channelRateThreshold);
  p.channelRateThreshold = Number.isFinite(th) ? Math.max(1, Math.min(10, Math.round(th))) : 2;
  const t = app.config.proxy.cooldownTunables;
  const bounds: [keyof ProxyCooldownTunables, number, number][] = [
    ["softBaseMs", 1 * S, 3600 * S],
    ["softCapMs", 1 * M, 1440 * M],
    ["breakerThreshold", 1, 20],
    ["breakerBaseMs", 1 * M, 120 * M],
    ["breakerCapMs", 5 * M, 1440 * M],
  ];
  for (const [key, lo, hi] of bounds) {
    const raw = Number(t[key]);
    t[key] = Number.isFinite(raw) ? Math.min(hi, Math.max(lo, Math.round(raw))) : COOL_DEFAULTS.tunables[key];
  }
}

function resetCool() {
  app.config.proxy.coolPolicy = { ...COOL_DEFAULTS.policy };
  app.config.proxy.cooldownTunables = { ...COOL_DEFAULTS.tunables };
}

/** 后端**实际生效**的作用域档位。浏览器预览拿不到就保持 null，不参与比对。 */
const effective = ref<{ rateScopesWholeAccount: boolean; channelShareEnabled: boolean; channelRateThreshold: number } | null>(null);
async function refreshCool() {
  try {
    const r = await api.proxyCoolPolicy();
    effective.value = r && r.ok && r.pool && r.classify
      ? { rateScopesWholeAccount: r.classify.rateScopesWholeAccount, channelShareEnabled: r.pool.channelShareEnabled, channelRateThreshold: r.pool.channelRateThreshold }
      : null;
  } catch {
    effective.value = null; // 预览环境或旧版主进程：不显示生效值，也不报错
  }
}
/** 编辑值与生效值不一致 = 这份配置还没落盘（或后端拒了）。说出来，别让用户对着"看起来已生效"的开关猜。 */
const coolDrift = computed(() => {
  const e = effective.value;
  if (!e) return "";
  const p = app.config.proxy.coolPolicy;
  const diffs: string[] = [];
  if (e.rateScopesWholeAccount !== (p.rateScopesWholeAccount === true)) diffs.push("限流连坐整号");
  if (e.channelShareEnabled !== (p.channelShareEnabled !== false)) diffs.push("渠道共享冷却");
  if (e.channelRateThreshold !== rateThreshold.value) diffs.push("升级门槛");
  return diffs.length ? `后端现值与此处不同（${diffs.join("、")}），需点右上「保存」` : "";
});
</script>

<template>
  <div class="cfg-sec">
    <div class="cfg-sec-head">
      <div>
        <div class="cfg-sec-title">配置 · 号池管家</div>
      </div>
      <div class="cfg-sec-actions">
        <span v-if="msg" class="tag" :class="msgErr ? 'tag-err' : 'tag-ok'">{{ msg }}</span>
        <button class="btn btn-ghost" @click="upOpen = true"><i class="ph ph-plugs-connected"></i>上游启闭</button>
        <button class="btn btn-cta" :disabled="saving" @click="save">{{ saving ? "保存中…" : "保存" }}</button>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">额度监控</div>
        <!-- 周期类配置统一在「设置 · 同步时间」管理，这里只读状态并引导 -->
        <div class="set-row">
          <div class="set-info">
            <div class="set-name">自动刷新与定时签到</div>
            <div class="set-desc">{{ proxyTimingSummary }}</div>
          </div>
          <button class="btn btn-ghost" @click="gotoTiming">去修改 →</button>
        </div>
        <div class="set-row">
          <div class="set-info">
            <div class="set-name">「即将到期」预警阈值 <QMark text="号池到期徽标与逐包明细共用这一个值；填 0 关闭预警。" /></div>
          </div>
          <input v-model.number="app.config.proxy.expiringSoonDays" class="input mono" style="width: 90px" type="number" min="0" max="3650" />
          <span style="font-size: 11px; color: var(--text-3)">天</span>
        </div>
        <div class="set-row">
          <div class="set-info">
            <div class="set-name">余额历史保留 <QMark text="启动时按它清理超期的余额历史（默认 90 天；填 0 或非法值按 90 保存）。" /></div>
          </div>
          <input v-model.number="app.config.proxy.usageRetentionDays" class="input mono" style="width: 90px" type="number" min="1" max="3650" />
          <span style="font-size: 11px; color: var(--text-3)">天</span>
        </div>
      </div>
      <div class="card">
        <div class="card-title">安全与数据</div>
        <div class="set-row">
          <div class="set-info">
            <div class="set-name">凭证保险库</div>
            <div class="set-desc">渠道 token 经 DPAPI 加密落盘，日志零明文</div>
          </div>
          <span class="tag" :class="vault?.encrypted ? 'tag-ok' : 'tag-warn'">
            {{ vault?.encrypted ? "DPAPI 加密正常" : "加密不可用（降级明文，建议修复系统密钥）" }}
          </span>
        </div>
        <div class="set-row">
          <div class="set-info">
            <div class="set-name">数据目录</div>
            <div class="set-desc">{{ vault?.dataDir || "（浏览器预览）" }} · 存储驱动 {{ vault?.driver || "-" }}</div>
          </div>
          <button class="btn btn-sm" @click="openDataDir">打开目录</button>
        </div>
      </div>
    </div>

    <!-- ===== 冷却与限流策略 ===== -->
    <div class="card" style="margin-top: 12px">
      <div class="card-title cool-head">
        <span>冷却与限流策略</span>
        <QMark
          :width="360"
          text="上游把「量到顶了」告诉你时，并不总说清楚这是账号的墙、这个号在这个模型上的墙，还是整条渠道在这个模型上的墙。这里前三项决定被罚的是哪一层，后五项决定要罚多久，两组互不影响。默认值是按「宁可多试一次，也不要误关一整天」定的——改之前先读每一项的说明，那里写了调错方向的后果。"
        />
        <span class="grow"></span>
        <span v-if="coolDrift" class="tag tag-warn">{{ coolDrift }}</span>
        <button class="btn btn-sm" @click="resetCool">恢复默认</button>
      </div>

      <div class="cool-group">记在谁头上（作用域）</div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            限流连坐整个账号
            <QMark
              :width="360"
              text="上游对模型日额经常回一句没有主语的「您的使用量已超出限制，将在 X 重置」，从这一条报错判断不出墙是记在这个账号身上、还是只记在这个模型上。关掉（默认）= 只冻结「这个账号 + 这个模型」，该号跑别的模型一切照旧；打开 = 一次限流就把整个账号打入冷却，该号所有模型一起停。默认关的理由是代价不对称：关着最坏只是多试一次、再落一条正确的冷却；开着会让一个模型到顶就连坐整号，并且故障转移换到下一个号时，会在同一堵墙上再撞一次、再连坐一次，最后整池号同时躺平。只有在你确认这家上游的限流恒按账号维度计时时才开。"
            />
          </div>
          <div class="set-desc">默认关：只冻结「该账号 + 该模型」，该号其余模型继续可用</div>
        </div>
        <el-switch v-model="cool.rateScopesWholeAccount" size="small" />
      </div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            渠道共享冷却
            <QMark
              :width="360"
              text="同一条渠道的同一个模型上，先后有若干个**不同的**账号都撞上同类限流时，判定这堵墙属于整条渠道而不是某个号：改记「渠道 × 模型」，其余没撞过的号不再被派去白撞，这一家的这个模型直接改走其他渠道，到点自动恢复。撞过的那个号保留它自己那条「账号 × 模型」冷却，因为上游确实记了它的名。关掉后退回「每个号各自记账」：永远不会出现整条渠道一起被挡，但会重新出现整池号在同一条墙上逐个白撞、各背一次冷却。"
            />
          </div>
          <div class="set-desc">默认开：多号在同模型连撞后，把墙记到渠道上而不是逐号连坐</div>
        </div>
        <el-switch v-model="cool.channelShareEnabled" size="small" />
      </div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            升级门槛（不同账号数）
            <QMark
              :width="360"
              text="上一条判定要看到几个**不同的**账号，在同一条渠道的同一个模型上撞墙，才认定这是渠道级的墙。默认 2。取 1 最省白撞，但一个恰好把日额用尽的号就会把整家这个模型一起封掉；取更大是拿「多白撞几次」换「更不容易误判」。范围 1~10，仅在「渠道共享冷却」打开时生效。"
            />
          </div>
          <div class="set-desc">累积到几个不同账号撞同一模型的墙才升级为渠道级（1~10）</div>
        </div>
        <input v-model.number="rateThreshold" class="input mono" style="width: 90px" type="number" min="1" max="10" :disabled="cool.channelShareEnabled === false" />
        <span style="font-size: 11px; color: var(--text-3)">个</span>
      </div>

      <div class="cool-group">全池都用不了时（兜底）</div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            违约强试
            <QMark
              :width="360"
              text="所有渠道的号都在冷却中时，要不要仍然发一次请求去试那个最早恢复的号。关掉（默认）= 直接回 429，正文与 Retry-After 头带上「最早恢复时刻」，由客户端照着等，一次上游请求都不花。打开 = 能拿到上游真实那句错误与它明说的恢复时间，代价是这次撞墙几乎必然发生，而撞击会把上游的限流窗口再续一次——整池因此更难自愈。只在排障期临时开：那时你需要的是上游原文，不是倒计时。"
            />
          </div>
          <div class="set-desc">默认关：回 429 + 最早恢复时刻，不花掉一次上游请求</div>
        </div>
        <el-switch v-model="cool.poolWideRetryEnabled" size="small" />
      </div>

      <div class="cool-group">要等多久（时长档位）</div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            软限流基数
            <QMark
              :width="360"
              text="上游只说「太频繁」但没给恢复时刻时，第一次让「这个号 + 这个模型」等多久；之后按连撞次数翻倍，直到下面的封顶。范围 1~3600 秒，默认 60 秒。调小会让同一个号更快被重新选中、更快再撞一次。"
            />
          </div>
          <div class="set-desc">无明示重置时间的限流，首次退避多久（按连撞翻倍）</div>
        </div>
        <input v-model.number="softBaseSec" class="input mono" style="width: 90px" type="number" min="1" max="3600" />
        <span style="font-size: 11px; color: var(--text-3)">秒</span>
      </div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            软限流封顶
            <QMark
              :width="360"
              text="上面那个翻倍退避的上限，范围 1~1440 分钟，默认 120 分钟。任何一次成功都会把连撞计数清掉、退避回到基数。"
            />
          </div>
          <div class="set-desc">翻倍退避的最大等待</div>
        </div>
        <input v-model.number="softCapMin" class="input mono" style="width: 90px" type="number" min="1" max="1440" />
        <span style="font-size: 11px; color: var(--text-3)">分钟</span>
      </div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            熔断阈值（次）
            <QMark
              :width="360"
              text="连续失败几次才认定这个账号真的坏了、开熔断把它整段踢出候选，而不是单次抖动就罚。范围 1~20，默认 3。注意这一个值同时管两件事：5xx/网络连续失败开熔断，以及连续凭证失效判该号需重登。调小对上游故障更敏感，偶发抖动就会把整池逐个踢掉；调大则坏号被反复选中、反复白打。"
            />
          </div>
          <div class="set-desc">连续几次失败才升级为熔断（不惩罚单次抖动）</div>
        </div>
        <input v-model.number="breakerThreshold" class="input mono" style="width: 90px" type="number" min="1" max="20" />
        <span style="font-size: 11px; color: var(--text-3)">次</span>
      </div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            熔断基础时长
            <QMark
              :width="360"
              text="熔断刚打开时把这个号关多久，之后每多失败一轮翻倍，直到下面的封顶。范围 1~120 分钟，默认 30 分钟。"
            />
          </div>
          <div class="set-desc">熔断首次开窗时长（按轮次翻倍）</div>
        </div>
        <input v-model.number="breakerBaseMin" class="input mono" style="width: 90px" type="number" min="1" max="120" />
        <span style="font-size: 11px; color: var(--text-3)">分钟</span>
      </div>

      <div class="set-row">
        <div class="set-info">
          <div class="set-name">
            熔断封顶
            <QMark
              :width="360"
              text="熔断翻倍的上限，范围 5~1440 分钟，默认 360 分钟（6 小时）。任何一次成功都会清掉失败计数。渠道被彻底耗尽时，界面会直接告诉你它几点恢复，而不是让你对着一个不知道多长的倒计时猜。"
            />
          </div>
          <div class="set-desc">熔断最长时长</div>
        </div>
        <input v-model.number="breakerCapMin" class="input mono" style="width: 90px" type="number" min="5" max="1440" />
        <span style="font-size: 11px; color: var(--text-3)">分钟</span>
      </div>
    </div>

    <!-- 上游启闭弹窗（渠道级开关）：关闭的渠道在号池管家全部页面动态隐藏，重新打开立即恢复 -->
    <ProxyUpstreamDialog :open="upOpen" @close="upOpen = false" />
  </div>
</template>

<style scoped>
/* 卡片头：标题 + 总说明问号 + 右对齐的生效值告警与恢复默认 */
.cool-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.cool-head .grow {
  flex: 1 1 auto;
}
/* 组分隔：一行小标题把"记在谁头上 / 全池空了怎么办 / 等多久"三段视觉上切开。
   三段不能混排——用户会以为把时长调短也能解决"整池被一个模型拖死"，那是两回事。 */
.cool-group {
  margin: 14px 0 2px;
  padding-top: 10px;
  border-top: 1px dashed var(--border, rgba(128, 128, 128, 0.22));
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-3);
}
.cool-group:first-of-type {
  margin-top: 6px;
  border-top: 0;
  padding-top: 0;
}
</style>
