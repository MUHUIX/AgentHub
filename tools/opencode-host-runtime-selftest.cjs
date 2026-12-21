"use strict";
// OpenCode 托底自测：动态渠道走握手注册与专用执行分支，不误用 AgentHub 号池。
const assert = require("node:assert/strict");
const { createExecutionServices } = require("../electron/backend/localgw/services.cjs");
const { ProviderSession } = require("../electron/backend/extensions/provider-session.cjs");
const protocol = require("../electron/backend/extensions/provider-protocol.cjs");

const channels = ["minimax"];
const events = [
  { type: "delta", delta: { content: "ok" } },
  { type: "usage", usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }, mode: "snapshot" },
  { type: "finish", reason: "stop" },
];
let poolCaptureCalls = 0;
const session = {
  providers: [{ id: "opencode-minimax", channels }],
  async invoke(params) {
    assert.ok(params.grantId, "协议层仍要求调用标识，但不创建号池授权");
    for (const event of events) await params.onEvent(event, params.signal);
    return { ok: true };
  },
};
const live = {
  id: "com.agenthub.opencode-host",
  identity: { publisherId: "agenthub" },
  manifest: { id: "com.agenthub.opencode-host", publisher: "agenthub", version: "0.1.0", capabilities: ["ai.opencode-host@1"], contributes: { providers: [] } },
  session,
  channels,
};
const services = createExecutionServices({
  providers: { getProvider: () => null, listProviders: () => [] },
  settings: { get: () => ({ models: { serviceBindings: {} } }), normalize: value => value, mergeDeep: (_base, value) => value },
  configuration: { loadConfig: () => ({}), saveConfig() {} },
});
services.configure({
  host: { providerSessions: () => [live] },
  poolService: { capture() { poolCaptureCalls++; throw new Error("OpenCode 不应进入号池"); } },
  executor: { execute() { throw new Error("普通扩展执行器不应被调用"); } },
});

async function main() {
  const handshakeResult = { protocol: protocol.PROTOCOL, features: [], capabilities: ["ai.provider@1", "ai.opencode-host@1"],
    providers: [{ id: "opencode-minimax", channels }] };
  const controlCalls = [];
  const peer = { closed: false, handleNotification: () => () => {}, once() {}, async call(method, params) {
    if (method === "initialize") return handshakeResult;
    controlCalls.push({ method, params });
    return { ok: true, packages: [] };
  } };
  const scriptSession = new ProviderSession({ peer, identity: { pluginId: live.id, publisherId: "agenthub", generation: 1 }, declarations: [], allowDynamicProviders: true });
  await scriptSession.initialize();
  assert.deepEqual(scriptSession.providers[0].channels, ["minimax"]);
  const controlResult = await scriptSession.manageScriptHost({ method: "list", payload: {} });
  assert.equal(controlResult.ok, true);
  assert.equal(controlCalls[0].method, "script.host.manage");
  assert.equal(controlCalls[0].params.generation, 1);
  await assert.rejects(scriptSession.manageScriptHost({ method: "invoke", payload: {} }), /Unknown script host operation/);
  const untrustedPeer = { ...peer };
  const ordinarySession = new ProviderSession({ peer: untrustedPeer, identity: { pluginId: "ordinary-provider", publisherId: "agenthub", generation: 2 }, declarations: [] });
  await assert.rejects(ordinarySession.initialize(), /Unexpected script-host capability/);

  const ref = services.refFor("minimax");
  assert.equal(ref.providerId, "opencode-minimax");
  assert.ok(services.list().some(item => item.channel === "minimax" && item.ready && item.selected));
  const seen = [];
  const captured = services.capture(ref, "minimax", () => true);
  const result = await captured.executor.execute({ model: "MiniMax-M2", input: { messages: [] }, onEvent: async event => seen.push(event) });
  assert.equal(result.ok, true);
  assert.equal(result.accountId, "");
  assert.equal(poolCaptureCalls, 0);
  assert.deepEqual(seen.map(event => event.type), ["delta", "usage", "finish"]);
  assert.equal(result.events.find(event => event.type === "usage").usage.total_tokens, 3);
  console.log("opencode-host-runtime-selftest.cjs: 11 assertions passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
