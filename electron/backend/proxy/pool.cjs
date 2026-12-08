/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-22
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · 号池服务：账号状态机 + 池内调度 + 错误分类冷却
// 状态机五态：online / cooling / exhausted / relogin / disabled；调度只挑 online
"use strict";
const store = require("./store.cjs");
// ===== 派生复活事件 =====
// cooling/exhausted 到期回 online 时，前端号池卡片靠「credits 事件 → 刷新」自然感知；
// 但「冷却结束」本身不是一次 credits 变更（账号可能本来就没积分）——故在派生复活处补发一个
// 「账号状态变化」事件（复用 events.cjs 的既有通道），让「解冷却/到点复活」后第一次渲染能
// 立刻反映，而不是等下一次 credits 刷新才顺带看见（审查整改 F15）。
const events = require("./events.cjs");
// 冷却原因等出向文案按码点截断：这些串会拼上上游原文（可能含 emoji / 生僻字），
// 从代理对中间切断会把孤立半字符写进库，显示与匹配都会坏掉。
const { truncateText } = require("../text-truncate.cjs");

/** 「即将到期」窗口（天）：设置页可调，index.cjs 出号池视图前按 settings().expiringSoonDays 灌入。
 *  放本模块的模块级变量（仿 store.usageRetentionDays），避免让热路由模块依赖 config。
 *  默认 1 = 与本改动前 poolSummary 里那个硬编码 86400000 完全等价，不改变任何人的现有观感。
 *  账号级聚合（poolSummary.expiringSoon）与逐包（decoratePackageStates）共用这一个值。 */
let expiringSoonDays = 1;
function setExpiringSoonDays(n) {
  // 只认「数字」和「非空数字串」。不能写成 Number(n) 一把梭：Number(null) 和 Number("")
  // 都是合法的 0，会被下面这段当成「用户主动把预警调到 0=关闭」，于是缺字段 / 清空输入框
  // 会静默关掉预警，而且界面上一点痕迹都没有。
  const v = typeof n === "number" ? n
    : (typeof n === "string" && n.trim() !== "" ? Number(n) : NaN);
  if (Number.isFinite(v) && v >= 0 && v <= 3650) expiringSoonDays = v;
}
function expiringSoonMs() { return expiringSoonDays * 86400000; }

/**
 * 由积分包集派生账号级额度（包集是单一事实源时调用；无包则返回 null，调用方保留既有聚合值）。
 *  - 任一包 remaining = -1（上游「不限」哨兵）→ credits = -1（无限额度）
 *    ⚠ total = -1 **不**算不限——它表示「上游不给这一包的总额」，与「额度无限」是两回事。
 *    两者混为一谈时，producer 只要按「不知道总额」的口径写 total:-1，该号余额就会被
 *    派生成无限并绕开 cost-first 路由，所以这里只认 remaining。
 *  - 剩余 = Σ未过期包剩余；最近到期 = min(剩余>0 且未过期 的包到期)
 */
function deriveAccountCredits(packages, now) {
  if (!Array.isArray(packages) || !packages.length) return null;
  now = now || Date.now();
  const valid = packages.filter((p) => !(Number(p.expiresAt) > 0 && Number(p.expiresAt) <= now));
  const unlimited = valid.some((p) => Number(p.remaining) === -1);
  const credits = unlimited ? -1 : valid.reduce((s, p) => s + Math.max(0, Number(p.remaining) || 0), 0);
  const withRemain = valid.filter((p) => ((Number(p.remaining) || 0) > 0 || Number(p.remaining) === -1) && Number(p.expiresAt) > 0);
  const expiresAt = withRemain.length ? Math.min(...withRemain.map((p) => Number(p.expiresAt))) : 0;
  // 全部过期的判定（审查整改 F19）：packages 里所有带到期时间的包都已过期、且没有任何
  // 「长期有效（expiresAt=0）或仍有余量」的包时，credits 是 0 但 expiresAt 也回 0 会被
  // pickAccount 的「余额已到期（expiresAt <= now）」判据放过——「全过期」与「长期有效」必须区分。
  // allExpired=true 由调用方（credits.cjs）按 exhausted 处理；无限账号不受影响。
  const hasPerpetual = packages.some((p) => !(Number(p.expiresAt) > 0));
  const allExpired = !unlimited && !hasPerpetual && valid.length === 0 && packages.some((p) => Number(p.expiresAt) > 0);
  return { credits, expiresAt, allExpired };
}

/**
 * 逐包时间态：给包集附 expired/expiringSoon。
 * 两个量故意不落库——把"今天"写进库就被刷新时刻冻结了，隔天再看全是旧的；每次出视图重算。
 * expiresAt = 0 是「长期有效」（normalizeExpiryMs 把远未来脏值归 0），既不算已过期也不算即将到期。
 */
function decoratePackageStates(packages, now) {
  const t = now || Date.now();
  const soonMs = expiringSoonMs();
  return (packages || []).map((p) => ({
    ...p,
    expired: p.expiresAt > 0 && p.expiresAt <= t,
    expiringSoon: p.expiresAt > t && p.expiresAt - t < soonMs,
  }));
}

/** 冷却时刻的天花板。
 *  `coolAccountMs` / `coolAccountModel` 接收的是**外部上报值**（渠道给的 retryAfter 换算来的
 *  绝对时刻），一次字段异常或一处换算 bug 就能把它写成几乎永久的未来：状态判定靠
 *  `cool_until <= now` 才复活，而这类状态是持久化的、跨重启存活，用户唯一出路是手点
 *  「解除冷却」——但那个按钮的语义是"我确认这号还能用"，用户无从判断眼前这个其实是异常值。
 *  内部各层退避（次日 04:00 锚点、2h 风控、60s 限流、模型级指数退避的 cap）都是自算值、
 *  自带上限，不经过这里，因此本天花板只约束"别人给我们的数"。 */
const COOL_CEILING_MS = 8 * 24 * 3600 * 1000;   // 8 天

/** 把外部上报的冷却到期时刻夹进可信区间。
 *  下限：不得早于 now+1s（否则等于当场解除，冷却失去意义）；
 *  上限：不得晚于 now+天花板。
 *  NaN / Infinity / 负数 / 非数字都有确定的归一结果，不抛错——冷却本身不该因为一个脏值炸掉请求。 */
function clampCoolUntil(untilMs, now = Date.now()) {
  const floor = now + 1000;
  const raw = Number(untilMs);
  // 数值型无穷：语义是"上游认为这个号极长时间别再用"，按上限收敛（既给缓冲也不永久钉死）
  if (raw === Infinity) return now + COOL_CEILING_MS;
  // 真正的脏值（NaN / undefined / null / 非数字串）：落最短冷却，
  // 与加天花板之前的行为逐字一致——不因一个读不懂的值改变冷却长度
  if (!Number.isFinite(raw)) return floor;
  return Math.min(Math.max(raw, floor), now + COOL_CEILING_MS);
}

/** 冷却是否已到期（读取侧判定，**只影响判定、绝不回写数据库**）。
 *  超出天花板的历史值按"已到期"处理：要么当初写入的就是异常远值，要么这号已经等了远超
 *  任何合理期限——两种情况下"继续等下去"这个承诺本身都已不可信，放它回来比继续钉死更负责。
 *  不在这里回写是刻意的：解除冷却必须走 setAvailable 唯一入口（见文件内 F3 约束），
 *  自动改写等于替用户做了他没确认的决定。 */
function coolExpired(coolUntil, now) {
  if (!coolUntil) return false;
  if (coolUntil - now > COOL_CEILING_MS) return true;
  return coolUntil <= now;
}

/** 同一目标已有冷却时，新冷却该写多长——**只延不缩**。
 *
 *  为什么必须有这条：冷却到期那一刻对象会被立刻重新选中。若这一次写进去的时长比正在生效的
 *  那条更短，等于把一次「上游说等到明早」的长墙缩成「一分钟后再撞一次」：
 *  解封 → 白撞 → 落一条更短的冷却 → 再解封……每一轮都真打一次上游，并把上游的计数窗口续期。
 *  整池轮转的渠道上，这个循环会把每个号都反复点名，界面上表现为"倒计时永远回不去零"。
 *
 *  唯一的例外是 opts.upstream = true —— 这条时长是**上游明说**的恢复时刻。上游真值优先于
 *  我们自己退避猜出来的值，遵守它才是对的；拿猜测值去覆盖真值同样不对，所以猜值一律走 max。 */
function mergeCoolUntil(existingUntil, freshUntil, now, opts) {
  const fresh = Number(freshUntil) || 0;
  if (opts && opts.upstream) return fresh;
  const prev = Number(existingUntil) || 0;
  return prev > now && prev > fresh ? prev : fresh;
}

/** 派生有效状态：cooling 到期自动回 online；exhausted 到次日 04:00 后给复活机会。
 *  只返回派生状态，不落库——落库时机由调用方 poolAccounts 统一收，避免双写 */
function effectiveStatus(acc, now) {
  now = now || Date.now();
  if (acc.status === "cooling" && coolExpired(acc.cool_until, now)) return "online";
  if (acc.status === "exhausted" && acc.cool_until && acc.cool_until <= now) return "online";
  return acc.status;
}

const memLastUsed = new Map(); // accId → 内存最近选号时间戳，消除选号高频同步写放大

/** 渠道号池视图（账号明细 + 派生状态 + 内存最新 lastUsed）。
 *  派生复活（cooling/exhausted 到期回 online）统一在这里落库，调度与视图读同一口径；
 *  必须保持「状态确实变化才写」，否则每轮 pickAccount 都对全池写一遍，SQLite 锁竞争放大 */
function poolAccounts(channel, readOnly = false) {
  const packages = store.listAllCreditPackages(channel);
  return store.listAccounts(channel).map((a) => {
    const eff = effectiveStatus(a);
    const before = a.status;
    if (before !== eff && !readOnly) {
      // cooling 到期的复活清冷却字段；exhausted 到期只回 online，保留 coolUntil（次日 04:00 锚点）
      store.updateAccount(a.id, before === "cooling" ? { status: "online", coolUntil: 0, coolReason: "" } : { status: "online" });
      // 复活事件（审查整改 F15）：号池页收到 credits 才刷新，但「复活」不是 credits 变更；
      // 发一个轻量事件让前端能立刻感知状态变化（事件不阻塞、失败静默）。
      try { events.emit({ type: "status" }); } catch { /* 事件失败不影响派生复活本身 */ }
    }
    const latestUsed = Math.max(a.lastUsed || 0, memLastUsed.get(a.id) || 0);
    const derived = deriveAccountCredits(packages.get(a.id));
    return { ...a, ...(derived ? { credits: derived.credits, creditsKnown: true, expiresAt: derived.allExpired ? Date.now() - 1 : derived.expiresAt } : {}), status: eff, lastUsed: latestUsed };
  });
}

/** 渠道是否声明「余额 0 不是硬门禁」（Cline：上游允许余额记负——实测欠费 -0.02 仍可用，
 *  真实门禁是每日额度的 429（带重置时间）与订阅 403，都已由错误分类按账号处置）。
 *  对这类渠道，「余额 0 → exhausted」会把免费池账号锁死：store 入库层把两位小数舍入后的
 *  0 与 < -1 的负值都归 0，复活条件 credits > 0 在余额恒 0 时永不满足。
 *  惰性 require：管理适配器装配重，避免顶层 require 改变加载顺序 */
function zeroBalanceUsable(channel) {
  try {
    const ad = require("./management-adapters.cjs").get(channel);
    return !!(ad && ad.zeroBalanceUsable);
  } catch { return false; }
}

function accountPlan(channel, strategy, excludeIds, maxInFlight, model) {
  const agent = store.listAgents().find((a) => a.id === channel);
  return require("./account-plan.cjs").plan(poolAccounts(channel, true), {
    strategy: strategy || agent?.poolStrategy || "optimal",
    costTier: agent?.costTier || "", excludeIds, maxInFlight, model,
    isModelCooled, inFlightCount, zeroBalanceUsable: zeroBalanceUsable(channel),
    // 渠道×模型共享冷却是**整条渠道一个判定**，不进逐账号回调：池子里 10 个号问的是同一件事
    channelModelCooled: model ? isChannelModelCooled(channel, model) : false,
  });
}

/** 强制重派（`opts.forcePreferred`）允许被「哪个原因」挡住的指定账号重新上岗。
 *  白名单制，逐条说清为什么可以：
 *   · 「本轮已尝试」——上层在同账号原地重发（retry-policy 的 transient resend），
 *     这正是「先在这个号上再看一眼」的定义，不绕开它就退化成「换号重试」，
 *     与日志里写的「同账号重发」不符（口径必须一致，否则排障时两边对不上）；
 *   · 「该账号模型冷却中」——模型×账号负缓存的时长是**猜的档位**（30s/60s/6h），
 *     上层显式要求再试一次时放行；
 *   · 「账号非在线状态」且状态恰为 `cooling`——只有这一种 status 是「等一会儿就好」，
 *     这正是同账号原地重发与 5xx 短冷却（10s）的载体。
 *  **绝不放行**：缺少凭据 / 余额耗尽 / 余额已过期 / disabled / relogin / exhausted /
 *  该渠道此模型共享冷却 ——
 *  前五条是「等了也没用」或「需要人介入」，强试只会白打一次上游并续期风控窗口；
 *  最后一条更不该强试：那堵墙整条渠道共享，换号、违约重发都改变不了它，
 *  唯一正确的处置是等，或干脆换渠道。 */
function forcable(row) {
  if (!row || row.eligible) return false;
  // 判据走结构化码。若拿到的是不带 code 的旧行形态，再由中文文案反查一次码——
  // 目的是让同一判据在两种数据形态下结论一致，而不是悄悄退化成 default→false 少放号。
  const codes = require("./account-plan.cjs").BLOCK_CODES;
  const code = row.code || codes[row.reason] || "other";
  switch (code) {
    case "tried_this_round":
    case "model_cooled":
      return true;
    case "status":
      return row.account && row.account.status === "cooling";
    default:
      return false;
  }
}

/** 取值：`preferredId` 是「本轮已由上层定好的账号」（跨渠道积分优先选号的结果）。
 *  只在它**当下仍然 eligible** 时采用；不可用就回落到原排序的首个可用账号——
 *  选号与执行之间有一个毫秒级窗口（账号刚被别的请求冷却 / 并发打满），
 *  上层不需要为此再写第二套兜底：这里回落的就是既有行为。
 *  `opts.forcePreferred`（v1.96 后补）：上层**明确声明这是对同一个号的刻意重试**
 *  （retry-policy 判定的同账号原地重发）时用 —— 此前 preferred 只在 eligible 时才被采纳，
 *  而这条链路的 preferred 恰恰就是「刚被判冷却」的那个号，于是强试永远落到
 *  `rows.find(eligible)`=undefined，最终回 `no_account`：**原地重发是条死路径**
 *  （本参数就是为了把它接通）。
 *  全池冷却时的违约强试已另行下线：那类重试见一次撞一次、并把上游窗口续一次，
 *  正确出口是 429 带最早恢复时刻，见 localgw/server.cjs 循环出口那段。
 *  放行范围见 `forcable`（白名单制，非冷却/缺凭据类不参与）。
 *  `opts.allowSqueeze`（对应设置 routing.allowSqueeze，默认关）：「全忙时按余量挤占」——
 *  没有任何可用号时，从「仅因并发已满被挡」的账号里挑超额最小的强塞一个，
 *  宁可多占一格也不直接 503。
 *  只挤并发档：冷却/耗尽/无凭据是「等了也没用」的状态，不参与挤占。 */
function pickAccountResult(channel, strategy, excludeIds, maxInFlight, model, preferredId, opts) {
  const squeeze = opts && opts.allowSqueeze === true;
  const forcePreferred = opts && opts.forcePreferred === true;
  const rows = accountPlan(channel, strategy, excludeIds, maxInFlight, model);
  for (const r of rows) {
    // 走结构化码而不是中文字面量比较（理由见 account-plan.cjs 的 BLOCK_CODES）
    if (r.code === "no_balance" || r.code === "balance_expired") {
      store.updateAccount(r.account.id, { status: "exhausted", coolUntil: nextDay4AM(), coolReason: `${r.reason}，已自动切换` });
    }
  }
  const preferred = preferredId
    ? rows.find((r) => r.eligible && String(r.account.id) === String(preferredId))
    : null;
  // 强制重派只在「正常 preferred 不成立」时才查，健康池零额外开销
  const forced = !preferred && forcePreferred && preferredId
    ? rows.find((r) => String(r.account.id) === String(preferredId) && forcable(r))
    : null;
  let row = preferred || forced || rows.find((r) => r.eligible);
  if (!row && squeeze) {
    let best = null;
    for (const r of rows) {
      if (r.code !== "concurrency") continue;
      const over = (Number(r.inFlight) || 0) - (Number(r.limit) || 0);
      if (!best || over < best.over) best = { row: r, over };
    }
    row = best && best.row;
  }
  // blockedCode：拿不到号时"为什么拿不到"。必须区分"这家此刻满了、等一下就有"
  // 与"这家真没号了"——前者的正确处置是等待或让位，后者的正确处置才是整条排除本轮不再选它。
  // 改造前两者都表现为 accountId 为空，于是繁忙但健康的高吞吐渠道会在负载峰值时被整条摘掉，
  // 流量反而挤给冷闲渠道（越忙的渠道越先被排除，是一种反向的负载分配）。
  if (!row) return { account: null, blockedCode: require("./account-plan.cjs").soleBlockCode(rows) || "no_account_at_all" };
  const picked = row.account;
  const now = Date.now();
  memLastUsed.set(picked.id, now);
  picked.lastUsed = now;
  return { account: picked, blockedCode: "" };
}

/**
 * 带阻塞原因的选号。返回 `{account, blockedCode}`：
 *   · account 非空 → 正常派号，blockedCode 为 ""；
 *   · account 为空 → blockedCode 说明为什么：`concurrency`（都忙）/ `tried_this_round` /
 *     `model_cooled` / `no_credential` / `no_balance` / `balance_expired` / `status` /
 *     `no_account_at_all`（这渠道根本没号）/ `mixed`（原因不一致，不可聚合表述）。
 */
function pickAccountWithReason(channel, strategy, excludeIds, maxInFlight, model, preferredId, opts) {
  return pickAccountResult(channel, strategy, excludeIds, maxInFlight, model, preferredId, opts);
}

/** 兼容既有调用方的原签名：只返回账号对象，拿不到就是 null。
 *  需要知道"为什么拿不到"的调用方请改用 pickAccountWithReason——不要在这里塞属性，
 *  那会让 `if (!account)` 这类既有判空写法的行为变得难以推理。 */
function pickAccount(channel, strategy, excludeIds, maxInFlight, model, preferredId, opts) {
  return pickAccountResult(channel, strategy, excludeIds, maxInFlight, model, preferredId, opts).account;
}

/** 次日 04:00（402 积分耗尽的长冷却点，对齐 HardCredit） */
function nextDay4AM() {
  const d = new Date();
  d.setHours(4, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ===== 模型级负缓存（账号×模型，内存态 + 落库持久化）=====
// 实测：6004 = 模型级限流（换模型即豁免）、11102 = 该账号不支持此模型。
// 这两类错误罚"账号×模型"组合而不是整个账号——账号对其他模型仍可用。
// 6004 对齐墙钟可达数小时、11102 封顶 24h，纯内存态重启即丢 → 每次重启都白撞一次
// 上游 429 才能重建负缓存（2026-09-21 实测），故写穿 model_cooldowns 表
const modelCool = new Map(); // `${accId}∥${modelId小写}` → untilMs

function modelCoolKey(accId, model) {
  return `${accId}∥${model}`.toLowerCase();
}

/** 惰性从库恢复未过期的模型级冷却（首次访问时一次）；库不可用时纯内存降级 */
let modelCoolHydrated = false;
function ensureModelCoolHydrated() {
  if (modelCoolHydrated) return;
  modelCoolHydrated = true;
  try {
    for (const row of store.listModelCooldowns()) {
      // 与 modelCoolKey 同口径：整个 key（含 accId）小写，避免非 UUID 账号 id 大小写错位
      modelCool.set(`${row.accId}∥${row.model}`.toLowerCase(), { until: row.until, reason: row.reason || "" });
    }
  } catch { /* 库不可用：降级为纯内存 */ }
}

/** 模型级冷却/负缓存：untilMs 之后自动豁免；定期清扫防内存膨胀。
 *  opts.backoff = 指数退避：命中次数递增，base→cap 封顶
 *  opts.upstream = 该时刻是上游明说的恢复时间，允许覆盖我们自己算的退避值（否则「只延不缩」）
 *  opts.escalate = 这条错误属于限流族，参与「同渠道同模型多号连撞 → 升级渠道级」的计数
 *  返回 `{ escalated, until }`：调用方据此写文案，并知道这堵墙是不是已经不归这个号了。 */
function coolAccountModel(accId, model, untilMs, reason, opts) {
  ensureModelCoolHydrated();
  if (modelCool.size > 20000) {
    const sweep = Date.now();
    for (const [k, v] of modelCool) if (v.until <= sweep) modelCool.delete(k);
  }
  const key = modelCoolKey(accId, model);
  const lowerModel = String(model).toLowerCase();
  const now = Date.now();
  const cur = modelCool.get(key);
  let hits = 0;
  let until;
  if (opts && opts.backoff) {
    hits = cur && cur.until > now ? (cur.hits || 0) + 1 : 0;
    const base = Number(opts.baseMs) > 0 ? Number(opts.baseMs) : untilMs;
    const cap = Number(opts.capMs) > 0 ? Number(opts.capMs) : base * 4;
    until = now + Math.min(base * Math.pow(2, hits), cap);
  } else {
    // 非退避分支接收的同样是外部/上层算出的绝对时刻，统一过天花板再与已生效的那条取长；
    // 上面的 backoff 分支是自算增量（base·2^n 且已被 cap 封顶），不经此处，保持原样。
    until = mergeCoolUntil(cur ? cur.until : 0, clampCoolUntil(untilMs, now), now, opts);
  }
  modelCool.set(key, { until, reason: reason || "", hits });
  // 内存与库写同一个值：写入侧夹过天花板的值必须原样落库，否则重启回灌的是没夹过的脏值，
  // 判定期望与库里读数会分叉（读取侧虽有兜底，但不该让脏数据长期存活）。
  try { store.upsertModelCooldown(accId, lowerModel, until, reason); } catch { /* 落库失败退化为纯内存 */ }
  // 连撞升级。只有「限流族」参与：像「该号不支持这个模型」这类结论换一个号可能就成了，
  // 多号同错也证不出"这条渠道的这堵墙与号无关"，计数只会误伤整池。
  if (opts && opts.escalate) {
    const live = store.getAccount(accId);
    const channel = live ? live.channel : "";
    if (channel && noteChannelRateHit(accId, channel, model, until, reason, opts)) {
      const shared = channelCool.get(channelCoolKey(channel, model));
      return { escalated: true, until: shared && shared.until > until ? shared.until : until };
    }
  }
  return { escalated: false, until };
}

/** 该账号此模型是否在负缓存中 */
function isModelCooled(accId, model) {
  ensureModelCoolHydrated();
  const hit = modelCool.get(modelCoolKey(accId, model));
  if (!hit) return false;
  // 用 coolExpired 而不是裸比时间：本次修复前写入库里的异常远值必须也能被判到期，
  // 否则写入侧的天花板管不到存量数据，号×模型会一直冷却到天荒地老。
  // 判到期后走既有的清内存 + 清库分支，顺带把这批脏数据回收掉。
  if (coolExpired(hit.until, Date.now())) {
    modelCool.delete(modelCoolKey(accId, model));
    store.deleteModelCooldowns(accId, String(model).toLowerCase());
    return false;
  }
  return true;
}

// ===== 渠道×模型冷却（整条渠道共享的一堵墙，键里没有账号）=====
// 与上一节的分工必须分清，二者罚的不是同一件事：
//   · model_cooldowns 罚「这个号 + 这个模型」—— 上游按号记的限额，换号有意义；
//   · 本节记「这条渠道的这个模型对谁都不行」—— 上游按渠道记的额度墙，**换号没有意义**。
//
// 判据不靠猜文案。同一个 (渠道, 模型) 上先后有 channelRateThreshold 个**不同的号**撞上同一类
// 限流，就已经证明换号换不掉这堵墙。继续按账号记的代价是确定的：整池号在同一条墙上逐个撞死，
// 每个号各背一次冷却、各白打一次上游，而界面上看上去像"全池同时故障"。
// 升级到渠道级后一次记全，撞过的那个号保留它自己的账号×模型冷却（那个号确实被记了名），
// 其余没撞过的号完全不沾。
//
// 为什么这层必须持久化（与 model_cooldowns 同一理由）：渠道级墙通常以「日」为单位重置，
// 纯内存态一重启就丢，重启后第一个请求就会把这堵墙重新撞一遍并把一个号拖进冷却。
const channelCool = new Map(); // `${channel}∥${model小写}` → { until, reason }
const channelRateHits = new Map(); // `${channel}∥${model小写}` → Set(accId)：仅用于上面的升级判据

function channelCoolKey(channel, model) {
  return `${channel}∥${model}`.toLowerCase();
}

/** 惰性从库恢复未过期的渠道级冷却（首次访问时一次）；库不可用时纯内存降级 */
let channelCoolHydrated = false;
function ensureChannelCoolHydrated() {
  if (channelCoolHydrated) return;
  channelCoolHydrated = true;
  try {
    for (const row of store.listChannelModelCooldowns()) {
      channelCool.set(channelCoolKey(row.channel, row.model), { until: row.until, reason: row.reason || "" });
    }
  } catch { /* 库不可用：降级为纯内存 */ }
}

/** 这条渠道的这个模型此刻是否整体受限 */
function isChannelModelCooled(channel, model) {
  if (!channel || !model) return false;
  ensureChannelCoolHydrated();
  const key = channelCoolKey(channel, model);
  const hit = channelCool.get(key);
  if (!hit) return false;
  // 与账号级/模型级同一判据：存量异常远值按已到期处理并顺手回收，否则这条渠道永不放行
  if (coolExpired(hit.until, Date.now())) {
    channelCool.delete(key);
    try { store.deleteChannelModelCooldowns(channel, String(model).toLowerCase()); } catch { /* 清库失败不影响判定 */ }
    return false;
  }
  return true;
}

/** 这条渠道这个模型的共享冷却到期时刻（未受限回 0）。
 *  与 isChannelModelCooled 分开是为了让「报最早恢复时刻」这类调用方拿到的是**时刻**而不是布尔——
 *  只回真/假的话，调用方就只能在"等"与"立刻再撞一次"之间二选一。 */
function channelCoolUntil(channel, model, now = Date.now()) {
  if (!channel || !model) return 0;
  ensureChannelCoolHydrated();
  const hit = channelCool.get(channelCoolKey(channel, model));
  if (!hit || coolExpired(hit.until, now)) return 0;
  return hit.until;
}

/** 记一条渠道×模型共享冷却。时长与账号级一样过天花板，并与已生效的那条「只延不缩」。
 *  返回写入后的到期时刻（0 = 没写成），调用方拿它去覆盖自己刚给单个号记的那条。 */
function coolChannelModel(channel, model, untilMs, reason, opts) {
  if (!channel || !model) return 0;
  ensureChannelCoolHydrated();
  if (channelCool.size > 2000) {
    const sweep = Date.now();
    for (const [k, v] of channelCool) if (v.until <= sweep) channelCool.delete(k);
  }
  const key = channelCoolKey(channel, model);
  const now = Date.now();
  const prev = channelCool.get(key);
  const until = mergeCoolUntil(prev ? prev.until : 0, clampCoolUntil(untilMs, now), now, opts);
  const msg = truncateText(typeof reason === "string" ? reason : "", 400);
  channelCool.set(key, { until, reason: msg });
  channelRateHits.delete(key); // 已经升级到渠道级，连击计数就没用了，留着只会让下一次重复记账
  try { store.upsertChannelModelCooldown(channel, String(model).toLowerCase(), until, msg); } catch { /* 落库失败退化为纯内存 */ }
  // 渠道级冷却改变的是"整条渠道对这个模型的可用性"，不是某个账号的积分——前端只会因
  // credits 事件刷新号池卡片，不补发状态事件就要等下一次额度刷新才看得见（与派生复活同一动机）
  try { events.emit({ type: "status" }); } catch { /* 事件失败不影响记账本身 */ }
  return until;
}

/** 撞墙计次：同一个 (渠道, 模型) 上出现第 channelRateThreshold 个**不同**的号时升级为渠道级冷却。
 *  由 coolAccountModel 在 opts.escalate 为真时调用（也就是这条错误属于限流族，而不是"该号不支持此模型"）。
 *  返回 true = 本次已升级为渠道级，调用方据此把刚给单个号记的那条对齐到同一个恢复时刻。 */
function noteChannelRateHit(accId, channel, model, untilMs, reason, opts) {
  if (!channel || !model) return false;
  // 关掉共享冷却 = 完全退回"各号各账"：不计数、不升级，其余号照常在同一条墙上白撞。
  // 判据只在这一处生效，其余渠道级代码（判定/展示/解除）保持原样，关掉后它们自然为空。
  if (!channelShareEnabled) return false;
  ensureChannelCoolHydrated();
  const key = channelCoolKey(channel, model);
  if (isChannelModelCooled(channel, model)) return true; // 已经在渠道级里了，不必再数
  let hits = channelRateHits.get(key);
  if (!hits) { hits = new Set(); channelRateHits.set(key, hits); }
  hits.add(String(accId));
  if (hits.size < channelRateThreshold) return false;
  const until = coolChannelModel(channel, model, untilMs, reason, opts);
  // 升级后把"未到期"的整池判定立刻生效，其余号在本次请求的下一轮选号时就会被挡在渠道外
  if (until) channelRateHits.delete(key);
  return true;
}

/** 渠道级共享冷却列表（号池页展示 + 手动解除入口判断） */
function channelModelCool(channel) {
  ensureChannelCoolHydrated();
  const now = Date.now();
  const out = [];
  for (const [k, v] of channelCool) {
    if (coolExpired(v.until, now)) continue;
    const at = k.indexOf("∥");
    if (at < 0) continue;
    const chan = k.slice(0, at);
    if (channel && chan !== String(channel).toLowerCase()) continue;
    out.push({ channel: chan, model: k.slice(at + 1), until: v.until, reason: v.reason || "" });
  }
  return out.sort((a, b) => a.until - b.until);
}

/** 手动解除渠道×模型共享冷却（号池页那个「解冷却」只对账号，渠道级需要单独出口）。
 *  与账号级同一纪律：这是唯一写入口，不在读取侧自动改写。 */
function releaseChannelCool(channel, model) {
  if (!channel) return { ok: false, message: "缺少渠道" };
  ensureChannelCoolHydrated();
  const lower = model ? String(model).toLowerCase() : "";
  const prefix = `${String(channel).toLowerCase()}∥`;
  let released = 0;
  for (const k of [...channelCool.keys()]) {
    if (!k.startsWith(prefix)) continue;
    if (lower && k.slice(prefix.length) !== lower) continue;
    channelCool.delete(k);
    channelRateHits.delete(k);
    released++;
  }
  if (!released) return { ok: false, message: "该渠道当前没有共享冷却" };
  try { store.deleteChannelModelCooldowns(channel, lower || null); } catch { /* 内存已清，库残留行会随下次过期清理回收 */ }
  return { ok: true, releasedModels: released };
}

/** 错误分类冷却：402→exhausted 至次日 04:00；429→60s；5xx→10min；401→relogin */
function coolAccount(id, kind, detail) {
  const now = Date.now();
  // 冷却原因归一：只认非空字符串。调用方（localgw/forwarder.cjs）写的是 `cls.detail || {}`，
  // 而 classifyUpstream 的结果里**没有** detail 字段 ⇒ 实际传进来的恒是空对象；
  // 原样透传给 store.updateAccount 会 String({}) 成 "[object Object]"，直接显示在号池详情与
  // 操作日志的冷却原因里。归一后非法形态回落各分支的默认文案。
  const why = typeof detail === "string" && detail.trim() ? detail : "";
  // 本函数各分支的时长都是**固定档位**（60s / 10min / 2h / 次日 04:00），不是上游给的恢复时刻，
  // 所以一律走「只延不缩」：一条 60s 的限流绝不能把正在生效的 13 小时长墙截断成 60 秒。
  const keep = (fresh) => {
    const live = store.getAccount(id);
    return live && live.status === "cooling" ? mergeCoolUntil(live.cool_until, fresh, now) : fresh;
  };
  switch (kind) {
    case "credit": // 402 积分耗尽
      store.updateAccount(id, { status: "exhausted", coolUntil: keep(nextDay4AM()), coolReason: why || "积分耗尽" });
      break;
    case "rate": // 429 限流
      store.updateAccount(id, { status: "cooling", coolUntil: keep(now + 60000), coolReason: why || "上游限流" });
      break;
    case "server": // 5xx / 网络异常
      store.updateAccount(id, { status: "cooling", coolUntil: keep(now + 600000), coolReason: why || "上游异常" });
      break;
    case "relogin": // 401 刷新失败
      store.updateAccount(id, { status: "relogin", coolUntil: 0, coolReason: why || "凭证失效，需重新登录" });
      break;
    case "account_blocked": // 11140 账号级风控拦截（WB）：拦截时长上游不给，按小时级冷却
      // 档位不能取默认的 60s——风控状态不会自己好，1 分钟后被重新选中又是一次白撞；
      // 也不能学 relogin 直接判死：实测该状态与账号本身无关（目录/计费端点照常 200），
      // 换会话后可能就恢复了。2h 是「别把整池拖下水」与「别误判成永久失效」的折中
      store.updateAccount(id, { status: "cooling", coolUntil: keep(now + 2 * 3600000), coolReason: why || "账号被上游风控拦截" });
      break;
    default:
      store.updateAccount(id, { status: "cooling", coolUntil: keep(now + 60000), coolReason: why });
  }
}

/** 按绝对时刻冷却（429 对齐上游重置墙钟 / Retry-After / 指数退避等场景需要精确 until）。
 *  opts.soft = true 时给 detail 追加「(软限流 #N，退避 Xs)」说明（审查整改 O18：
 *  否则 oplog/详情里只能看到 429 文案，看不出是哪次退避、第几次连续）。
 *  opts.upstream = true 表示这个时刻是上游明说的恢复时间，允许覆盖我们自己猜的退避值；
 *  不传时按「只延不缩」合并（见 mergeCoolUntil 的取舍说明）。 */
function coolAccountMs(id, untilMs, detail, opts) {
  // 与 coolAccount 同一道归一：非字符串 detail（如调用方写 `x || {}`）不得变成 "[object Object]"
  let msg = typeof detail === "string" ? detail : "";
  if (opts && opts.soft && opts.streak) {
    const ms = Math.max(0, (Number(untilMs) || 0) - Date.now());
    msg = truncateText(`${msg}${msg ? " " : ""}(软限流 #${opts.streak}，退避 ${Math.round(ms / 1000)}s)`, 400);
  }
  // 外部上报的绝对时刻必须过天花板（判据与理由见 COOL_CEILING_MS 处注释）
  const now = Date.now();
  const raw = Number(untilMs);
  if (Number.isFinite(raw) && raw - now > COOL_CEILING_MS) {
    // 被夹取过要在原因里如实说明：静默改小会让人以为上游真只要求等到上限时刻，
    // 从而掩盖了一处真实存在的数据异常（上游字段或渠道换算的 bug）。
    msg = `${msg}${msg ? " " : ""}(上游恢复时间超出上限，已夹到 ${Math.round(COOL_CEILING_MS / 86400000)} 天)`;
  }
  const clamped = clampCoolUntil(untilMs, now);
  const live = store.getAccount(id);
  const until = live && live.status === "cooling" ? mergeCoolUntil(live.cool_until, clamped, now, opts) : clamped;
  if (until > clamped) msg = `${msg}${msg ? " " : ""}(与更早的一条冷却取长，不缩短已生效的等待)`;
  // 合并结果再过一次天花板：库里存量的脏值（早于夹取上线时写入的）不该借"取长"把脏值带回来
  store.updateAccount(id, { status: "cooling", coolUntil: clampCoolUntil(until, now), coolReason: truncateText(msg, 400) });
}

// ===== 并发租约 / 防惊群 / 软限流指数 / 会话判定计数（内存态） =====

const inFlight = new Map(); // accId → 在途请求数
const softStreaks = new Map(); // accId → 连续 429（无明示重置时间）次数
const sessionDeadFails = new Map(); // accId → 连续凭证失效次数（3 次才判废）
const serverFails = new Map(); // accId → 连续 5xx/网络失败次数（熔断器：3 次起 30m 指数封顶 6h）

function acquireAccount(id) { inFlight.set(id, (inFlight.get(id) || 0) + 1); }
function releaseAccount(id) {
  const n = (inFlight.get(id) || 1) - 1;
  if (n <= 0) inFlight.delete(id);
  else inFlight.set(id, n);
}
function inFlightCount(id) {
  return inFlight.get(id) || 0;
}

/** 429 无明示重置时间时的有界指数退避：60s 基数翻倍封顶 2h（CooldownSoftRate 语义）。
 *  档位可调（审查整改 O17）：setCooldownTunables({softBaseMs, softCapMs}) 由 index.cjs 从设置灌入。 */
let softBaseMs = 60000;
let softCapMs = 2 * 3600000;
let breakerThreshold = 3;
let breakerBaseMs = 30 * 60000;
let breakerCapMs = 6 * 3600000;
/** 连撞升级门槛：同渠道同模型上累积到几个**不同**的号撞限流才认定这是渠道级共享墙。
 *  取 2 是因为再高就必然多白撞一轮，取 1 则会把"单个号自己的限额"误判成整条渠道的墙——
 *  后者会让一个恰好到顶的号把其余好号一起关在门外，代价比多撞一次大得多。 */
let channelRateThreshold = 2;
/** 渠道×模型共享冷却总开关。关掉即退回"每个号各自记账"的旧口径：
 *  判定更保守（绝不因别人的墙受牵连），代价是多号在同一条墙上白撞。 */
let channelShareEnabled = true;

/** 熔断/软退避档位注入（纯 setter，不写配置；非法值忽略）。只管"等多久"。 */
function setCooldownTunables(t) {
  if (!t || typeof t !== "object") return;
  const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  const sb = num(t.softBaseMs, 1000, 3600000); if (sb) softBaseMs = sb;
  const sc = num(t.softCapMs, 60000, 86400000); if (sc) softCapMs = sc;
  const bt = num(t.breakerThreshold, 1, 20); if (bt) breakerThreshold = Math.round(bt);
  const bb = num(t.breakerBaseMs, 60000, 7200000); if (bb) breakerBaseMs = bb;
  const bc = num(t.breakerCapMs, 300000, 86400000); if (bc) breakerCapMs = bc;
}

/** 冷却作用域策略注入（配置页可改，保存即热生效）。与上面分开是因为语义不同：
 *  那边改"等多久"，这边改"记在谁头上"。
 *  只认显式布尔与区间内数字，缺字段保持现值——半截的配置对象不该把策略悄悄重置回默认。 */
function setCoolPolicy(p) {
  if (!p || typeof p !== "object") return;
  if (typeof p.channelShareEnabled === "boolean") channelShareEnabled = p.channelShareEnabled;
  const n = Number(p.channelRateThreshold);
  if (Number.isFinite(n) && n >= 1 && n <= 10) channelRateThreshold = Math.round(n);
}

/** 当前生效的作用域策略（只读快照：配置页回显与自测钉判据用） */
function coolPolicyView() {
  return { channelShareEnabled, channelRateThreshold };
}

function softBackoffMs(id) {
  const n = softStreaks.get(id) || 0;
  softStreaks.set(id, n + 1);
  return Math.min(softBaseMs * Math.pow(2, Math.min(n, 7)), softCapMs);
}

/** 凭证失效计数：返回是否已达判废阈值（连续 N 次，默认 3） */
function noteSessionDead(id) {
  const n = (sessionDeadFails.get(id) || 0) + 1;
  sessionDeadFails.set(id, n);
  return n >= breakerThreshold;
}

/** 5xx/网络熔断（breaker：连续 N 次起 base 指数封顶 cap，默认 3 次/30m/6h）。
 *  返回冷却截止时刻；未达触发阈值返回 0（调用方走基础冷却） */
function noteServerError(id) {
  const n = (serverFails.get(id) || 0) + 1;
  serverFails.set(id, n);
  if (n < breakerThreshold) return 0;
  return Date.now() + Math.min(breakerBaseMs * Math.pow(2, Math.min(n - breakerThreshold, 3)), breakerCapMs);
}

/** 成功收尾：清软限流 streak / 凭证失效计数 / 熔断计数 / 该账号该模型的负缓存（NoteSuccess 语义）。
 *  渠道×模型共享冷却也在这里一并证伪：既然这个号刚刚把这条渠道的这个模型跑通了，
 *  「整条渠道该模型都对谁都不行」这条判定就已经不成立，留着它只会把其余好号白白关在外面。
 *  （代价是最坏情况再撞一次、重新落一条正确的共享冷却——比留一条已经错了的记录好。）
 *  刻意放在 probe 之外由调用方决定：探活/测速的成功不能拿来解除真实故障的冷却。 */
function noteSuccess(id, model) {
  if (id == null) return;
  softStreaks.delete(id);
  sessionDeadFails.delete(id);
  serverFails.delete(id);
  if (model) {
    modelCool.delete(modelCoolKey(id, model));
    store.deleteModelCooldowns(id, String(model).toLowerCase());
    // 渠道级表通常只有几条甚至为空，先挡掉空表再查库，健康路径零额外开销
    if (channelCool.size) {
      const live = store.getAccount(id);
      if (live && live.channel && isChannelModelCooled(live.channel, model)) {
        releaseChannelCool(live.channel, model);
        try { events.emit({ type: "status" }); } catch { /* 事件失败不影响收尾 */ }
      }
    }
  }
}

/** 状态机唯一写入口（审查整改 F3）：所有「把账号从冷却/耗尽/重登录拉回 online」的动作
 *  必须走这里，不允许任何调用方直接 store.updateAccount({status:"online", coolUntil:0, coolReason:""})。
 *  两条铁律：
 *   ① 模型级负缓存（6004/11102 只罚账号×模型、不落账号状态）必须与账号级一并豁免——
 *      只解账号级的话调度照样跳过，等于没解（releaseCool 已实现）；
 *   ② 写操作只此一处，保证「派生复活（cooling/exhausted 到期回 online）在 poolAccounts 统一收」
 *      与「手动解冷却」两条路径的清理口径不会分叉。
 *  返回值同 releaseCool；无冷却可解时返回 { ok:false, message:"该账号不在冷却中" }
 *
 *  patch（可选）：显式声明本次要落的状态字段。**「启用被停用的账号」必须走它**——
 *  releaseCool 只收 cooling/exhausted/relogin 三态，disabled 不在其中；只传 id 时它返回
 *  ok:false 且一个字节都不写库，按钮就成了静默空操作（点「启用」→ 刷新后仍是停用）。
 *  传 patch 时：先做 releaseCool 的清理（模型级负缓存 + 冷却三态归位），再补写 patch——
 *  仍然只有这一个写入口，不会绕过模型级负缓存清理。 */
function updateStatus(id, patch) {
  const r = releaseCool(id);
  const hasPatch = patch && typeof patch === "object" && Object.keys(patch).length > 0;
  if (!hasPatch) return r;
  // 账号不存在时不写库：updateAccount 对不存在的行静默返回 false，报 ok:true 会骗调用方
  if (!store.getAccount(id)) return { ok: false, message: "账号不存在" };
  store.updateAccount(id, patch);
  return { ok: true, releasedModels: r.releasedModels || 0 };
}

/** 解除冷却/恢复可用（审查整改 F3：状态机唯一写入口，供「解冷却」按钮 / 账号启用 / 人机校验通过等
 *  一切「拉回 online」的动作调用）。三类非 online 状态一起收：
 *   - cooling：冷却到期被手动提前解除；
 *   - exhausted：402/余额不足被标耗尽（次日 04:00 才自动复活）；
 *   - relogin：凭证失效待重登（人工已重新导入凭据或 OAuth 重登成功后）。
 *  统一动作：清模型级负缓存（内存 + 落库）→ 账号级归 online 并清冷却字段。
 *  只 cooling 时旧行为保留；exhausted / relogin 以前没有手动出口，一并补上。
 *  返回值：{ ok, releasedModels?, message? } */
function releaseCool(id) {
  ensureModelCoolHydrated();
  const acc = store.getAccount(id);
  if (!acc) return { ok: false, message: "账号不存在" };
  // key 存的是 toLowerCase 后的 `${accId}∥${model}`，前缀匹配同样 lower
  const prefix = `${String(id).toLowerCase()}∥`;
  let releasedModels = 0;
  for (const k of modelCool.keys()) {
    if (k.startsWith(prefix)) {
      modelCool.delete(k);
      releasedModels++;
    }
  }
  store.deleteModelCooldowns(id, null); // 库里的模型级负缓存一并清（重启后不复活）
  if (acc.status === "cooling" || acc.status === "exhausted" || acc.status === "relogin") {
    store.updateAccount(id, { status: "online", coolUntil: 0, coolReason: "" });
    return { ok: true, releasedModels };
  }
  // 账号级已 online 但存在模型级负缓存（6004/11102 只罚"账号×模型"，不落账号状态）：
  // 同样允许解除，否则墙钟冷却期间用户没有手动出口（持久化后负缓存跨重启存活）
  if (releasedModels > 0) return { ok: true, releasedModels };
  return { ok: false, message: "该账号不在冷却中" };
}

/** 该账号当前生效的模型级负缓存列表（号池页展示 + 解冷却入口判断）：
    6004/11102 只罚"账号×模型"不落账号状态，前端靠它才能看见并手动解除 */
function accountModelCool(id) {
  ensureModelCoolHydrated();
  const prefix = `${String(id).toLowerCase()}∥`;
  const now = Date.now();
  const out = [];
  for (const [k, v] of modelCool) {
    if (!k.startsWith(prefix)) continue;
    // 与 isModelCooled 同一判据：超出上限的存量脏值不再显示为"冷却中"，
    // 否则号池详情会一直挂着一个永不结束的模型冷却，与选号侧的实际行为不一致
    if (coolExpired(v.until, now)) continue;
    out.push({ model: k.slice(prefix.length), until: v.until, reason: v.reason || "" });
  }
  return out;
}

/** 号池聚合视图（号池卡片顶部：总余额/账号数/可用/最早到期/今日消耗，单一数据源实时推导） */
function poolSummary(channel) {
  const accs = poolAccounts(channel);
  const now = Date.now();
  const online = accs.filter((a) => a.status === "online" && a.hasToken);
  const expires = accs.map((a) => a.expiresAt).filter((t) => t > 0);
  return {
    channel,
    // -1 = 无限额度哨兵：不进总量（不是负数也不是真余额）
    totalCredits: online.reduce((s, a) => s + (a.credits > 0 ? a.credits : 0), 0),
    // 全状态余额合计（含 cooling / exhausted / relogin / disabled）。
    // 为什么必须另开一个数而不改 totalCredits：totalCredits 是 cost-first 路由的打分入参，
    // 语义就是"现在能用的量"；把它改成全量会让冷却中的号重新参与排序、把流量推回刚撞过墙的号。
    // 但界面上只给它，就会出现"总余额 0 积分"与逐行「该号还有 877 分」同屏矛盾 —— 用户据此
    // 判定"号被跑光了"，而真相只是"当日频率墙"。两个数都出，各自标注口径，矛盾自然消失。
    pooledCredits: accs.reduce((s, a) => s + (a.credits > 0 ? a.credits : 0), 0),
    // 池内存在 -1 无限账号：cost-first 路由排序把它按超大余额参与（现状 totalCredits 不含 -1，
    // 全无限账号的渠道打分恒为 1 会垫底，付费反而排在免费后面）
    unlimited: online.some((a) => a.credits === -1),
    accountCount: accs.length,
    onlineCount: online.length,
    earliestExpire: expires.length ? Math.min(...expires) : 0,
    expiringSoon: accs.some((a) => a.expiresAt > 0 && a.expiresAt - now < expiringSoonMs()),
    todayReq: accs.reduce((s, a) => s + a.todayReq, 0),
    todayTokens: accs.reduce((s, a) => s + a.todayTokens, 0),
    lastCreditsAt: accs.reduce((m, a) => Math.max(m, a.creditsAt || 0), 0),
  };
}

module.exports = {
  effectiveStatus, deriveAccountCredits, decoratePackageStates, setExpiringSoonDays, expiringSoonMs, poolAccounts, accountPlan, pickAccount, pickAccountWithReason, pickAccountResult, forcable, coolAccount, coolAccountMs,
  coolAccountModel, isModelCooled, accountModelCool, poolSummary, nextDay4AM,
  // 渠道×模型共享冷却（整条渠道一个判定）：记账、判定、列表与手动出口
  coolChannelModel, isChannelModelCooled, channelCoolUntil, channelModelCool, releaseChannelCool,
  // 冷却天花板的三个判据对外可见：自测要直接钉住它们，且视图层若需展示"已夹取"也无需另算一份
  COOL_CEILING_MS, clampCoolUntil, coolExpired, mergeCoolUntil,
  acquireAccount, releaseAccount, inFlightCount, softBackoffMs, noteSessionDead, noteServerError, noteSuccess,
  releaseCool, updateStatus, zeroBalanceUsable, setCooldownTunables, setCoolPolicy, coolPolicyView,
};
