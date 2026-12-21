"use strict";
// Explicit execution sources. No provider protocols, account management or
// process ownership: the existing plugin manager and original pool are injected.
const config = require("../config.cjs");
const lgwConfig = require("./config.cjs");
const store = require("../proxy/store.cjs");
const presets = require("../proxy/provider-presets.cjs");
const { authority } = require("../extensions/authority-watch.cjs");
const { randomUUID } = require("node:crypto");

/** 自定义提供商可执行的协议档：与 provider-presets.cjs 同源（单一真源），
 *  否则新协议档会被模型目录判成 unavailable，/v1/models 与路由都看不到它。 */
const CUSTOM_KINDS = new Set(presets.KINDS);

function unavailable() {
  return Object.assign(new Error("执行插件未启用、未就绪或未打开该渠道"), {
    code: "FORWARD_PLUGIN_UNAVAILABLE", status: 503, scope: "service", replay: "safe"
  });
}
function validateRef(ref, channel) {
  const identifier = value => typeof value === "string" && value.length > 0 && value.length <= 160 && !/[\x00-\x1f]/.test(value);
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) throw unavailable();
  const fields = ref.kind === "custom" ? ["kind", "providerId"]
    : ref.kind === "extension" ? ["kind", "pluginId", "publisherId", "providerId", "channel"] : [];
  if (!fields.length || Object.keys(ref).some(key => !fields.includes(key))
    || fields.some(key => !identifier(ref[key]))
    || (ref.kind === "custom" ? ref.providerId !== channel : ref.channel !== channel)) throw unavailable();
  return Object.freeze(Object.fromEntries(fields.map(key => [key, ref[key]])));
}

function createExecutionServices({ providers = store, settings = lgwConfig, configuration = config } = {}) {
  let runtime;
  function configure(value) {
    if (!value || typeof value.host?.providerSessions !== "function" || typeof value.poolService?.capture !== "function"
      || typeof value.executor?.execute !== "function") throw new TypeError("Execution services require the existing manager, scoped pool and executor");
    if (runtime && runtime !== value) throw new Error("Execution services already configured");
    runtime = value;
  }
  /** 显式绑定表；形状坏掉时整表视为不可用，绝不退化成隐式来源 */
  function pinTable() {
    const pins = settings.get()?.models?.serviceBindings;
    if (pins === undefined) return {};
    if (!pins || typeof pins !== "object" || Array.isArray(pins)) throw unavailable();
    return pins;
  }
  const refKey = ref => JSON.stringify([ref.kind, ref.providerId, ref.pluginId, ref.publisherId, ref.channel]);
  const sameRef = (a, b) => !!a && !!b && refKey(a) === refKey(b);
  const isOpencodeHost = live => live?.manifest?.capabilities?.includes("ai.opencode-host@1") === true;
  /** OpenCode 宿主的渠道由握手动态注册；普通 provider 仍只信签名清单声明。 */
  function declarationsOf(live) {
    if (!isOpencodeHost(live)) return live?.manifest?.contributes?.providers || [];
    return (live.session?.providers || []).map(provider => ({
      id: provider.id, channels: provider.channels, catalogMode: "public", modelRefresh: true,
    }));
  }
  function extensionRef(live, declaration, channel) {
    return { kind: "extension", pluginId: live.id, publisherId: live.identity.publisherId, providerId: declaration.id, channel };
  }
  /** 用量事件按 mode 合并：delta 累加、snapshot 覆盖，避免后到的 snapshot 覆盖先前累计值。 */
  function mergeUsage(current, incoming, mode) {
    const merged = { ...(current || {}) };
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return merged;
    for (const key of Object.keys(incoming).slice(0, 64)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) continue;
      const value = incoming[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
      const previous = Number.isFinite(merged[key]) ? merged[key] : 0;
      Object.defineProperty(merged, key, {
        value: mode === "delta" ? previous + value : value,
        enumerable: true, configurable: true, writable: true,
      });
    }
    return merged;
  }
  /** OpenCode 插件自持凭据，不创建 AgentHub 号池 grant；仍经同一 ProviderSession 的事件校验、背压和取消链。 */
  function createOpencodeExecutor(live, ref, authorize) {
    return Object.freeze({ async execute({ model, input, onEvent = () => {}, signal, deadlineAt, attemptLedger }) {
      let committed = false;
      let usage = {};
      let finish = "stop";
      const events = [];
      const startedAt = Date.now();
      let firstByteMs = 0;
      const assertCurrent = () => {
        if (authorize?.() !== true) throw unavailable();
        const current = runtime?.host.providerSessions().find(item => item.id === live.id
          && item.session === live.session && item.identity.publisherId === live.identity.publisherId);
        if (!current || !isOpencodeHost(current) || !current.channels?.includes(ref.channel)
          || !current.session.providers.some(provider => provider.id === ref.providerId && provider.channels.includes(ref.channel))) throw unavailable();
      };
      try {
        assertCurrent();
        const invocationId = randomUUID();
        let firstContentMs = 0;
        try { firstContentMs = require("../network/http.cjs").firstByteBudgetMs(JSON.stringify(input ?? "")); } catch { /* 保留宿主默认首内容时限 */ }
        const result = await live.session.invoke({ invocationId, providerId: ref.providerId, channel: ref.channel,
          model, input, grantId: randomUUID(), deadlineAt, signal, attemptBudget: false,
          ...(firstContentMs > 0 ? { firstContentMs } : {}),
          onReplayBarrier: () => attemptLedger?.preventReplay?.(),
          async onEvent(event, consumeSignal) {
            assertCurrent();
            if (event.type === "usage") usage = mergeUsage(usage, event.usage, event.mode === "delta" ? "delta" : "snapshot");
            else if (event.type === "finish") finish = event.reason || "stop";
            else if (event.type === "delta") {
              if (require("../proxy/util.cjs").hasConsumableDelta(event.delta || {})) {
                committed = true;
                if (!firstByteMs) firstByteMs = Date.now() - startedAt;
              }
              await onEvent(event, consumeSignal);
            }
            assertCurrent();
          } });
        assertCurrent();
        if (Object.keys(usage).length) {
          const event = { type: "usage", mode: "snapshot", usage };
          events.push(event);
          await onEvent(event, signal);
        }
        const terminal = { type: "finish", reason: finish };
        events.push(terminal);
        await onEvent(terminal, signal);
        return { ok: true, accountId: "", committed, replay: committed ? "unsafe" : "safe", events,
          ms: Date.now() - startedAt, firstByteMs };
      } catch (error) {
        const cancelled = signal?.aborted;
        const replay = committed ? "unsafe" : error?.replay || "unknown";
        if (Object.keys(usage).length) events.push({ type: "usage", mode: "snapshot", usage });
        return { ok: false, accountId: "", committed, replay, status: cancelled ? 499 : Number(error?.status) || 502,
          errCode: cancelled ? "cancelled" : String(error?.code || "PLUGIN_EXECUTION_FAILED"),
          category: error?.category || "upstream", failureScope: error?.scope || "invocation",
          switchable: !cancelled && !committed && replay === "safe" && error?.retryable !== false,
          error: cancelled ? "模型调用已取消或超时" : String(error?.message || "OpenCode 插件调用失败").slice(0, 200), events,
          ms: Date.now() - startedAt, firstByteMs };
      }
    } });
  }
  /** 当前可执行的插件来源（按引用稳定排序）。
   *
   *  已安装、已授权、已启用且运行中的插件声明了某个渠道，就默认由它执行该渠道 ——
   *  不再要求用户为 33 个渠道逐个点「使用此插件」。显式 serviceBindings 仍然优先，是多个插件争同一
   *  渠道时唯一的选择手段；这里仅在「没有显式绑定、也没有自定义提供商」时接管。 */
  function extensionCandidates(channel) {
    const out = [];
    for (const live of runtime?.host.providerSessions() || []) {
      const declared = live.session?.providers;
      for (const declaration of declarationsOf(live)) {
        if (!declaration.channels.includes(channel)) continue;
        // 签名清单说明「可以服务哪些渠道」，握手结果说明「这次真的注册了哪些」。
        // 两者都有时必须同时命中，避免自动选中一个实际没实现的声明。
        if (Array.isArray(declared) && !declared.some(item => item.id === declaration.id
          && Array.isArray(item.channels) && item.channels.includes(channel))) continue;
        out.push({ ref: extensionRef(live, declaration, channel), modelRefresh: declaration.modelRefresh !== false,
          catalogMode: declaration.catalogMode || "account",
          // 只有签名清单声明 ai.opencode-host@1 的脚本宿主渠道才由执行来源自持凭据、
          // 不依赖号池账号；普通插件的 catalogMode:"public" 只表示模型目录公开可读。
          scriptHost: isOpencodeHost(live) });
      }
    }
    // 同一渠道同时被号池型插件与 OpenCode/Magpie 脚本宿主声明时：
    //  · 号池里有可用账号 → 号池型插件优先（保留既有号池行为，脚本包不会抢占已有账号的渠道）；
    //  · 号池里没有可用账号 → 脚本宿主优先（账号型插件在本机没有可服务账号，脚本包是唯一能用的来源）。
    // 仅当同一渠道存在多个声明（号池型插件 + 脚本宿主）时才需要查账号决定排序；
    // 单一候选渠道不付账号查询成本。
    if (out.length > 1) {
      const accounts = hasPoolAccounts(channel);
      const rank = item => (item.scriptHost === true) === accounts ? 1 : 0;
      out.sort((a, b) => rank(a) - rank(b) || refKey(a.ref).localeCompare(refKey(b.ref)));
    }
    return out;
  }
  function hasPoolAccounts(channel) {
    try {
      return store.listAccounts(channel).some(a => a && a.channel === channel && (a.status === "online" || a.status === "cooling"));
    } catch { return true; }
  }
  /** 一个渠道当前生效的执行来源：显式绑定 > 自定义提供商 > 自动插件来源。
   *  多个插件声明同一渠道时优先选「当前真的能 capture」的那个；都不可用则
   *  仍返回排序第一个，让模型目录诊断如实显示该来源不可用（而不是假装没有）。
   *  账号型显式绑定在该渠道没有任何可用号池账号时，让位给可执行的 public
   *  脚本宿主候选——否则一个无法服务该渠道的历史绑定会把新装的脚本包堵死。 */
  function selectionFor(channel) {
    const pins = pinTable();
    if (Object.hasOwn(pins, channel)) {
      const pinned = validateSafely(pins[channel], channel);
      // 只有「插件（extension）绑定」才可能在号池无账号时失去服务能力；
      // 自定义提供商不依赖号池账号，显式绑定必须保留。
      if (pinned && pinned.kind === "extension" && !hasPoolAccounts(channel)) {
        const candidates = extensionCandidates(channel);
        const pinnedCandidate = candidates.find(item => sameRef(pinned, item.ref));
        // 显式固定的本身就是可执行的脚本宿主：保持显式绑定优先。
        if (pinnedCandidate?.scriptHost === true) {
          try { capture(pinned, channel, () => true); return { mode: "explicit", ref: pinned }; } catch { /* 固定来源不可用，改试其它脚本宿主 */ }
        }
        // 否则按排序逐个尝试脚本宿主（号池型插件无账号时让位），不能只试第一个就放弃。
        for (const candidate of candidates) {
          if (candidate.scriptHost !== true || sameRef(candidate.ref, pinned)) continue;
          try { capture(candidate.ref, channel, () => true); return { mode: "auto", ref: candidate.ref }; } catch { /* 试下一个 */ }
        }
      }
      return { mode: "explicit", ref: pinned };
    }
    if (providers.getProvider(channel)) return { mode: "custom" };
    const candidates = extensionCandidates(channel);
    if (!candidates.length) return { mode: "none" };
    if (candidates.length > 1) {
      for (const candidate of candidates) {
        try { capture(candidate.ref, channel, () => true); return { mode: "auto", ref: candidate.ref }; } catch { /* 试下一个 */ }
      }
    }
    return { mode: "auto", ref: candidates[0].ref };
  }
  function refFor(channel) {
    const selection = selectionFor(channel);
    // A broken or removed explicit source must never become an implicit default.
    if (selection.mode === "explicit") {
      if (!selection.ref) throw unavailable();
      return selection.ref;
    }
    if (selection.mode === "custom") return validateRef({ kind: "custom", providerId: channel }, channel);
    return selection.ref || null;
  }
  function capture(ref, channel, authorize) {
    const pin = validateRef(ref, channel);
    if (typeof authorize !== "function" || authorize() !== true) throw unavailable();
    if (pin.kind === "custom") {
      const provider = providers.getProvider(pin.providerId);
      if (!provider?.enabled || !CUSTOM_KINDS.has(provider.kind)) throw unavailable();
      return { ref: pin, provider, assertCurrent() {
        const current = providers.getProvider(pin.providerId);
        if (authorize() !== true || !current?.enabled || !CUSTOM_KINDS.has(current.kind)
          || JSON.stringify(current) !== JSON.stringify(provider)) throw unavailable();
      } };
    }
    if (!runtime || providers.getProvider(channel)) throw unavailable();
    if (isOpencodeHost(runtime.host.providerSessions().find(item => item.id === pin.pluginId))) {
      const live = runtime.host.providerSessions().find(item => item.id === pin.pluginId && item.identity.publisherId === pin.publisherId
        && item.channels?.includes(channel) && item.session?.providers?.some(provider => provider.id === pin.providerId && provider.channels.includes(channel)));
      if (!live || typeof authorize !== "function" || authorize() !== true) throw unavailable();
      const declaration = declarationsOf(live).find(item => item.id === pin.providerId && item.channels.includes(channel));
      if (!declaration) throw unavailable();
      const session = live.session;
      return { ref: pin, session, identity: live.identity, version: live.manifest.version,
        catalogMode: "public", scriptHost: true, executor: createOpencodeExecutor(live, pin, authorize),
        assertCurrent() {
          const current = runtime.host.providerSessions().find(item => item.id === pin.pluginId && item.session === session
            && item.identity.publisherId === pin.publisherId && item.channels?.includes(channel));
          if (!current || authorize() !== true) throw unavailable();
        } };
    }
    const captured = runtime.poolService.capture(pin, authorize);
    const live = runtime.host.providerSessions().find(item => item.session === captured.session);
    const declaration = declarationsOf(live).find(item => item.id === pin.providerId && item.channels.includes(channel));
    if (!declaration) throw unavailable();
    return { ...captured, ref: pin, executor: runtime.executor, catalogMode: declaration.catalogMode || "account", version: live.manifest.version };
  }
  function check(channel, authorize, explicitRef) {
    return capture(explicitRef === undefined ? refFor(channel) : explicitRef, channel, authorize);
  }
  function setBinding(channel, ref) {
    if (typeof channel !== "string" || !channel.trim() || channel !== channel.trim()) throw unavailable();
    const value = validateRef(ref, channel);
    if (value.kind === "extension" && providers.getProvider(channel)) throw unavailable();
    const current = configuration.loadConfig();
    if (!current || typeof current !== "object") throw new Error("配置读取失败，未写入执行来源");
    const local = current.localgw || {}, models = local.models || {};
    current.localgw = settings.normalize(settings.mergeDeep(settings.LOCALGW_DEFAULTS, {
      ...local, models: { ...models, serviceBindings: { ...(models.serviceBindings || {}), [channel]: value } }
    }));
    configuration.saveConfig(current);
    authority.recheck({ channel });
    return { ok: true, ref: value };
  }
  /** 取消显式绑定：回落到自定义提供商；没有自定义提供商时由可用插件自动接管，
   *  两者都没有则该渠道不可用。
   *  绑定表在配置层是加性合并，删键必须在原始配置上动手术（同 models.removeRule）。 */
  function clearBinding(channel) {
    if (typeof channel !== "string" || !channel.trim() || channel !== channel.trim()) throw unavailable();
    const current = configuration.loadConfig();
    if (!current || typeof current !== "object") throw new Error("配置读取失败，未写入执行来源");
    const local = current.localgw || {}, models = local.models || {};
    const bindings = { ...(models.serviceBindings || {}) };
    if (!Object.hasOwn(bindings, channel)) return { ok: true }; // 幂等：本来就没绑
    delete bindings[channel];
    current.localgw = settings.normalize(settings.mergeDeep(settings.LOCALGW_DEFAULTS, {
      ...local, models: { ...models, serviceBindings: bindings }
    }));
    configuration.saveConfig(current);
    authority.recheck({ channel });
    return { ok: true };
  }
  /** 新装插件自动固定：把签名清单声明的全部渠道显式绑定到该插件，等价于用户在插件
   *  「设置」里点一次「全部固定」。安装即用，不再需要用户手动打开设置逐个开。
   *
   *  三道避让（任何一条命中都不写绑定）：
   *   · 来源当前不可用（未授权 / 进程未就绪）：显式绑定是 fail-closed，写进去会让该渠道
   *     的模型目录与转发都变成「来源不可用」，比留给自动选择更糟；
   *   · 已绑定到其它来源的渠道：多插件场景仍以用户/先到的绑定为准，不抢；
   *   · 自定义提供商占用的渠道：由「自定义提供商」页维护（capture 会直接拒绝）。
   *  一次读改写落盘，避免逐渠道反复读写 config。 */
  function bindDeclaredChannels(manifest) {
    const pluginId = typeof manifest?.id === "string" ? manifest.id : "";
    const publisherId = typeof manifest?.publisher === "string" ? manifest.publisher : "";
    if (!pluginId || !publisherId) return { bound: 0, skipped: [] };
    const refs = [];
    for (const declaration of Array.isArray(manifest?.contributes?.providers) ? manifest.contributes.providers : []) {
      const providerId = typeof declaration?.id === "string" ? declaration.id : "";
      for (const channel of Array.isArray(declaration?.channels) ? declaration.channels : []) {
        try { refs.push(validateRef({ kind: "extension", pluginId, publisherId, providerId, channel }, channel)); }
        catch { /* 非法声明在授权 / 启动阶段已被拒绝 */ }
      }
    }
    const skipped = [];
    const ready = refs.filter((ref) => {
      try { capture(ref, ref.channel, () => true); return true; }
      catch (error) { skipped.push({ channel: ref.channel, reason: error?.code || "FORWARD_PLUGIN_UNAVAILABLE" }); return false; }
    });
    if (!ready.length) return { bound: 0, skipped };
    const current = configuration.loadConfig();
    if (!current || typeof current !== "object") return { bound: 0, skipped, error: "CONFIG_UNAVAILABLE" };
    const local = current.localgw || {}, models = local.models || {};
    // 坏形状（被手改成数组/字符串）不往外扩散：从空表重建，合法的旧绑定由 pinTable 判定。
    const table = models.serviceBindings && typeof models.serviceBindings === "object" && !Array.isArray(models.serviceBindings)
      ? { ...models.serviceBindings } : {};
    const channels = [];
    for (const ref of ready) {
      const existing = table[ref.channel];
      if (existing) {
        if (refKey(existing) !== refKey(ref)) skipped.push({ channel: ref.channel, reason: "BOUND_OTHER" });
        continue;
      }
      table[ref.channel] = ref;
      channels.push(ref.channel);
    }
    if (!channels.length) return { bound: 0, skipped };
    current.localgw = settings.normalize(settings.mergeDeep(settings.LOCALGW_DEFAULTS, {
      ...local, models: { ...models, serviceBindings: table }
    }));
    try { configuration.saveConfig(current); }
    catch (error) { return { bound: 0, skipped, error: String((error && error.message) || error) }; }
    authority.recheck();
    return { bound: channels.length, channels, skipped };
  }
  function list() {
    let pins;
    try { pins = pinTable(); } catch { pins = null; }
    const selections = new Map();
    function selectionOf(channel) {
      if (!selections.has(channel)) {
        let value;
        try { value = selectionFor(channel); } catch { value = { mode: "error" }; }
        selections.set(channel, value);
      }
      return selections.get(channel);
    }
    function isBound(channel, ref) {
      if (!pins || !Object.hasOwn(pins, channel)) return false;
      return sameRef(validateSafely(pins[channel], channel), ref);
    }
    function isSelected(selection, ref) {
      return (selection.mode === "explicit" || selection.mode === "auto") && sameRef(selection.ref, ref);
    }
    const result = providers.listProviders().map(provider => ({
      channel: provider.id, ref: { kind: "custom", providerId: provider.id }, ready: !!provider.enabled,
      selected: selectionOf(provider.id).mode === "custom"
    }));
    for (const live of runtime?.host.providerSessions() || []) {
      for (const declaration of declarationsOf(live)) for (const channel of declaration.channels) {
        const ref = extensionRef(live, declaration, channel);
        let ready = false;
        try { capture(ref, channel, () => true); ready = true; } catch { /* Show unavailable candidates without touching accounts. */ }
        const bound = isBound(channel, ref);
        const active = isSelected(selectionOf(channel), ref);
        // live.channels 是「已授权 ∩ 已声明」：清单声明了但授权没有，如实标
        // unauthorized（升级补声明的旧授权场景），与插件真没运行区分开。
        result.push({ channel, ref, ready, bound, selected: active, auto: active && !bound,
          modelRefresh: declaration.modelRefresh !== false, catalogMode: declaration.catalogMode || "account",
          ...(isOpencodeHost(live) ? { scriptHost: true } : {}),
          ...(live.channels?.includes(channel) ? null : { hint: "unauthorized" }) });
      }
    }
    // Retain historical pins after uninstall/crash, including malformed pins.
    for (const [channel, ref] of Object.entries(pins || {})) {
      if (!result.some(item => item.channel === channel && sameRef(item.ref, validateSafely(ref, channel)))) {
        const selection = selectionOf(channel);
        result.push({ channel, ref: validateSafely(ref, channel), ready: false, bound: true,
          selected: selection.mode === "explicit" && sameRef(selection.ref, ref), code: "FORWARD_PLUGIN_UNAVAILABLE" });
      }
    }
    return result;
  }
  function validateSafely(ref, channel) { try { return validateRef(ref, channel); } catch { return null; } }
  return Object.freeze({ configure, refFor, capture, check, setBinding, clearBinding, bindDeclaredChannels, list });
}
const services = createExecutionServices();
module.exports = { ...services, createExecutionServices, validateRef, unavailable };
