<!--
  外置插件「说明」页：可直接安装的插件格式、入口契约、协议边界与故障排查。
  内容与当前实现保持一致：Magpie/OpenCode 脚本宿主（ai.opencode-host@1）与
  AgentHub 原生插件（schema 2、Ed25519 签名）两套接入方式，以及明确不可直接安装的格式。
-->
<script setup lang="ts">
import { ref } from "vue";

const emit = defineEmits<{ (e: "go-tab", tab: "manage" | "market" | "installed" | "history" | "guide"): void }>();
type GuideSectionId = "start" | "matrix" | "script" | "package" | "entry" | "hooks" | "example" | "schema2" | "unsupported" | "troubleshoot";
const sections: Array<{ id: GuideSectionId; label: string; icon: string }> = [
  { id: "start", label: "快速结论", icon: "ph-compass" },
  { id: "matrix", label: "支持矩阵", icon: "ph-table" },
  { id: "script", label: "脚本插件定位", icon: "ph-puzzle-piece" },
  { id: "package", label: "package.json 与打包", icon: "ph-package" },
  { id: "entry", label: "入口与导出形态", icon: "ph-sign-in" },
  { id: "hooks", label: "钩子契约", icon: "ph-plugs-connected" },
  { id: "example", label: "最小可用示例", icon: "ph-code" },
  { id: "schema2", label: "AgentHub 原生插件", icon: "ph-seal-check" },
  { id: "unsupported", label: "不可直接安装", icon: "ph-prohibit" },
  { id: "troubleshoot", label: "排错手册", icon: "ph-wrench" },
];
const activeSection = ref<GuideSectionId>("start");
function jump(id: GuideSectionId) {
  activeSection.value = id;
  const el = document.getElementById("pdg-" + id);
  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
}

const SAMPLE_PACKAGE_JSON = `{
  "name": "@your-scope/opencode-demo-provider",
  "version": "1.0.0",
  "type": "module",
  "exports": {
    ".": "./server.mjs"
  },
  "engines": { "node": ">=22.6 <24" }
}`;

const SAMPLE_TREE = `opencode-demo-provider/
├─ package.json
├─ server.mjs            ← 入口（导出一个 v1 函数）
└─ node_modules/         ← 仅本地安装且声明了 dependencies 时需要
   └─ ...`;

const SAMPLE_V1 = `// server.mjs —— Magpie / OpenCode v1 单入口形态（自制插件推荐）
export default async function plugin(input, options) {
  return {
    // 登录方式：API Key 由 AgentHub 的登录表单收集并加密保存
    auth: {
      provider: "demo",
      methods: [
        { type: "api", label: "API Key", placeholder: "粘贴你的 API Key", prompt: "请输入 API Key" },
      ],
      // 每次请求前按渠道凭据构造上游加载器；provider 参数含宿主解析出的 baseURL 等
      loader: async (getAuth, provider) => {
        const auth = await getAuth();
        return {
          baseURL: "https://api.example.com/v1",
          apiKey: auth?.key || "",
          headers: { "X-Client": "AgentHub" },
        };
      },
      // 账号管理钩子（可选）：额度 / 签到 / 领取
      usage: async (getAuth) => ({
        windows: [{ name: "5h", used: 10, total: 100, resetAt: Date.now() + 3600000 }],
        plan: "demo",
      }),
    },
    // 静态声明模型目录（也可用 provider.models 异步返回动态目录）
    provider: {
      id: "demo",
      models: {
        "demo-chat": {
          id: "demo-chat",
          apiId: "demo-chat",
          name: "Demo Chat",
          context: 128000,
          output: 8192,
          toolCall: true,
          reasoning: false,
        },
      },
    },
    // 可选：为请求动态附加头（output.headers 会被校验后合并）
    "chat.headers": async (input, output) => {
      output.headers["X-Demo-Model"] = input?.model?.id || "";
    },
  };
}`;

const SAMPLE_V2 = `// server.mjs —— OpenCode 2.x 形态（由 Plugin.define 产出的对象也符合该结构）
export default {
  id: "demo",
  async setup(ctx) {
    // 当前 AgentHub 脚本运行时实现了 provider / auth / storage / 基础事件等常用能力，
    // 但并未实现完整 OpenCode 2.x 宿主 API；自制插件优先使用 v1 单函数形态。
    return () => { /* 可选清理函数 */ };
  },
}`;

const SAMPLE_AUTH_OAUTH = `// OAuth 登录方式的 authorize 返回值（HTTPS 登录地址 + 回调）
methods: [
  {
    type: "oauth",
    label: "浏览器登录",
    authorize: async (inputs) => ({
      url: "https://example.com/oauth/authorize?...",
      mode: "auto",              // auto：监听本机回调；code：由用户粘贴回调 code
      instructions: "在浏览器完成授权后返回 AgentHub",
      callback: async (codeOrNothing) => {
        // 返回 { type: "oauth", access, refresh, expires, ... } 或 { type: "api", key }
        return { type: "api", key: "从回调换取的 token" };
      },
      cancel: async () => { /* 可选：取消监听 */ },
    }),
  },
]`;

const SAMPLE_MANIFEST = `{
  "schema": 2,
  "id": "com.example.demo-provider",
  "name": "Demo Provider",
  "publisher": "example",
  "version": "1.0.0",
  "host": { "api": ">=1.0.0 <2.0.0" },
  "transport": { "kind": "stdio-jsonrpc", "version": 1 },
  "runtime": {
    "kind": "node",
    "entry": "src/main.cjs",
    "node": ">=22.6 <24",
    "platforms": [{ "os": "win32", "arch": "x64" }, { "os": "linux", "arch": "x64", "libc": "glibc" }]
  },
  "capabilities": ["ai.provider@1"],
  "permissions": { "required": ["network.outbound"], "optional": ["storage.private"] },
  "contributes": {
    "providers": [{ "id": "demo", "channels": ["demo"], "catalogMode": "account" }]
  },
  "dataSchema": 1,
  "files": {
    "src/main.cjs": "（64 位十六进制 SHA-256，必须覆盖入口文件）",
    "src/sdk/provider.cjs": "（其余随包文件均需列出，最多 4096 个）"
  },
  "signature": {
    "algorithm": "ed25519",
    "keyId": "受信任的签名 keyId",
    "value": "（对去掉 signature 后的规范化 JSON 做 Ed25519 签名的 base64）"
  }
}`;

const SAMPLE_SCHEMA2_ENTRY = `// 原生插件入口：打包一份 SDK 后调用 runStdio；不要 import 正在运行的 AgentHub 源码
const { runStdio } = require("./sdk/provider.cjs");

runStdio({
  providers: [{
    id: "demo",
    channels: ["demo"],
    async *invoke(params, ctx) {
      // 以 delta / usage / finish / error 事件流回传模型输出
      yield { type: "finish", reason: "stop", invocationId: ctx.invocationId, generation: ctx.generation, seq: 1 };
    },
    async listModels() {
      return [{ id: "demo-chat", name: "Demo Chat", contextLength: 128000, maxOutputTokens: 8192 }];
    },
  }],
});`;

const LIMIT_TABLE = [
  { item: "同时启用的脚本包", value: "最多 16 个", note: "达到上限需先停用或卸载一个；登记文件最多保留 64 个包" },
  { item: "单个远程包 tarball", value: "32 MiB", note: "npm / Magpie / GitHub 下载的 .tgz 上限" },
  { item: "远程依赖总量", value: "下载 128 MiB / 解包 256 MiB / 条目 32768", note: "含主包与依赖；依赖最多 128 个、层级最多 12 层" },
  { item: "本地自制包", value: "文件夹 / .zip / .tgz；文件 4096 个、解包 128 MiB、压缩包 32 MiB", note: "本地安装不执行 npm 生命周期脚本，不跟随符号链接" },
  { item: "模型目录", value: "每包最多 256 个模型", note: "模型 id 必须为 1–160 字符的非空字符串" },
  { item: "脚本登录表单", value: "单次最多 32 步", note: "支持条件字段与 select 选项" },
];

function go(tab: "market" | "installed" | "guide") {
  emit("go-tab", tab);
}
</script>

<template>
  <div class="pdg">
    <div class="pdg-hero">
      <div class="pdg-hero-main">
        <div class="pdg-kicker"><i class="ph ph-book-open-text"></i> 外置插件开发与安装手册</div>
        <h2>哪些插件可以直接安装？用什么格式与协议写？</h2>
        <p>
          AgentHub 当前只接受两类可运行插件：<b>Magpie / OpenCode 脚本插件</b>（免签名，支持市场安装、自定义来源安装与本地自制安装）与
          <b>AgentHub 原生插件（schema 2）</b>（必须带 Ed25519 签名并由宿主信任根授权，只支持官方签名包）。本页说明两套格式的完整契约、
          接入边界与常见报错处理。
        </p>
        <div class="pdg-hero-actions">
          <button type="button" class="btn btn-primary pdg-btn" @click="go('market')">
            <i class="ph ph-storefront"></i>前往插件市场
          </button>
          <button type="button" class="btn btn-ghost pdg-btn" @click="go('market')">
            <i class="ph ph-magic-wand"></i>市场顶部「自定义安装」可安装自制插件
          </button>
          <button type="button" class="btn btn-ghost pdg-btn" @click="go('installed')">
            <i class="ph ph-puzzle-piece"></i>查看已安装
          </button>
        </div>
      </div>
      <div class="pdg-hero-badges">
        <span class="pdg-badge ok"><i class="ph ph-check-circle"></i>脚本插件：免签名，可自制</span>
        <span class="pdg-badge info"><i class="ph ph-shield-check"></i>原生插件：需官方信任签名</span>
        <span class="pdg-badge warn"><i class="ph ph-prohibit"></i>WASM / QuickJS / 采集器：不直接支持</span>
      </div>
    </div>

    <div class="pdg-layout">
      <aside class="pdg-toc" aria-label="说明目录">
        <button
          v-for="s in sections"
          :key="s.id"
          type="button"
          class="pdg-toc-item"
          :class="{ active: activeSection === s.id }"
          @click="jump(s.id)"
        >
          <i class="ph" :class="s.icon"></i><span>{{ s.label }}</span>
        </button>
      </aside>

      <div class="pdg-content">
        <!-- 快速结论 -->
        <section id="pdg-start" class="pdg-card pdg-intro">
          <h3><i class="ph ph-compass"></i>快速结论</h3>
          <div class="pdg-callout ok">
            <b>想自己写一个插件并直接在 AgentHub 使用：</b>
            请写成 <b>Magpie / OpenCode 脚本插件</b>：一个包含 <code>package.json</code> 与入口文件的文件夹（或 <code>.zip</code> / <code>.tgz</code>），入口导出
            <code>async (input, options) =&gt; hooks</code> 函数，返回 <code>auth</code> / <code>provider</code> 等钩子。不需要签名，放到「插件市场 → 自定义安装 → 本地自制插件」即可安装并加载。
          </div>
          <div class="pdg-callout info">
            <b>已有 Magpie 社区 / npm / GitHub 上的 OpenCode 脚本包：</b>
            可在插件市场直接搜索安装，或在「自定义安装 → 远程来源」输入 <code>magpie:包名</code>、npm 包名、<code>github:owner/repo#分支</code> 安装；包名、版本/分支、渠道 ID 都可以手动指定。
          </div>
          <div class="pdg-callout warn">
            <b>不要直接套用 Agent2API 的 WASM Provider / QuickJS 任务 / 只读采集器：</b>
            它们使用不同的运行时、ABI 与权限模型，不是 AgentHub 可以加载的格式；同样，自制的 schema 2 原生插件没有官方信任签名，无法通过「手动导入插件包」安装。
          </div>
        </section>

        <!-- 支持矩阵 -->
        <section id="pdg-matrix" class="pdg-card">
          <h3><i class="ph ph-table"></i>可直接安装的格式与协议对照</h3>
          <div class="pdg-table-wrap">
            <table class="pdg-table">
              <thead>
                <tr>
                  <th>格式 / 运行时</th>
                  <th>安装入口</th>
                  <th>签名与信任</th>
                  <th>运行方式</th>
                  <th>结论</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><b>Magpie / OpenCode 脚本包</b><br /><small>Node 22.6+，TS/JS（不转译 JSX/TSX）</small></td>
                  <td>插件市场、自定义安装（远程 / 本地自制）</td>
                  <td>不需要 AgentHub 签名；安装前由用户确认信任来源</td>
                  <td>签名宿主 <code>com.agenthub.opencode-host</code> 为每个包启动独立 Node worker，经 stdio-RPC 转发请求</td>
                  <td><span class="pdg-tag ok">支持，自制插件首选</span></td>
                </tr>
                <tr>
                  <td><b>AgentHub 原生插件 schema 2</b><br /><small>Node 或原生二进制，stdio-jsonrpc v1</small></td>
                  <td>插件管理 → 手动导入插件包（仅 <code>.zip</code>）</td>
                  <td>Ed25519 签名；<code>keyId</code> 必须存在于信任库且授权了该 <code>pluginId</code></td>
                  <td>主程序按 manifest 启动独立进程；能力仅 <code>ai.provider@1</code> / <code>ai.opencode-host@1</code></td>
                  <td><span class="pdg-tag info">仅官方签名包可装</span></td>
                </tr>
                <tr>
                  <td><b>Agent2API WASM Provider</b><br /><small>WASM ABI</small></td>
                  <td>无</td>
                  <td>Agent2API 自有清单与运行时</td>
                  <td>Bun / WASM 宿主</td>
                  <td><span class="pdg-tag no">不可直接安装</span></td>
                </tr>
                <tr>
                  <td><b>Agent2API QuickJS 任务 / 只读采集器</b><br /><small>QuickJS / 采集脚本</small></td>
                  <td>无</td>
                  <td>Agent2API 自有运行时</td>
                  <td>Bun / QuickJS 沙箱或独立采集进程</td>
                  <td><span class="pdg-tag no">不可直接安装</span></td>
                </tr>
                <tr>
                  <td><b>OpenCode 完整宿主扩展</b><br /><small>tools / session / permission / command / TUI 等高级域</small></td>
                  <td>—</td>
                  <td>OpenCode 宿主 API</td>
                  <td>AgentHub 脚本运行时只实现 provider / auth / config / models / chat.headers 与账号管理钩子；未实现的高级域不会生效</td>
                  <td><span class="pdg-tag no">仅 provider 子集可用</span></td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- 脚本插件定位 -->
        <section id="pdg-script" class="pdg-card">
          <h3><i class="ph ph-puzzle-piece"></i>Magpie / OpenCode 脚本插件的运行模型</h3>
          <div class="pdg-grid-2">
            <div>
              <h4>安装后的加载流程</h4>
              <ol class="pdg-ol">
                <li>市场或自定义安装把包解包到宿主数据目录的 <code>script-packages/&lt;包名&gt;-&lt;版本&gt;-&lt;sha12&gt;</code>。</li>
                <li>登记写入宿主数据目录的 <code>opencode-packages.json</code>，字段含 <code>id</code>、<code>name</code>、<code>version</code>、<code>destDir</code>、<code>sha256</code>、<code>providers</code>（渠道 ID）、<code>source</code>、<code>enabled</code>、<code>installedAt</code>。</li>
                <li>宿主为每个启用的包启动独立 Node 子进程 <code>plugin-worker.cjs</code>，通过有界 stdio JSON-RPC 完成初始化、列模型、推理转发、取消与管理调用。</li>
                <li>宿主把每个包注册成 AgentHub 的动态 provider，渠道 ID 来自 <code>providers</code>；之后可在「已安装」中登录渠道、查额度、启停、卸载或重试加载。</li>
              </ol>
            </div>
            <div>
              <h4>运行时与环境边界</h4>
              <ul class="pdg-ul">
                <li>Node 版本：宿主与 worker 使用 Node <code>&gt;=22.6 &lt;24</code>；入口支持 <code>.mjs/.cjs/.js/.ts/.mts/.cts</code>，TypeScript 走 Node 内置类型剥离，<b>不支持 JSX/TSX</b>。</li>
                <li>worker 只继承位置类环境变量（<code>HOME</code>、<code>PATH</code>、<code>TEMP</code>、Windows 的 <code>USERPROFILE/APPDATA/LOCALAPPDATA</code> 等），不转发令牌类环境变量；凭据应通过 <code>auth</code> 钩子保存到加密凭据存储，不要依赖环境变量注入。</li>
                <li>脚本以当前用户权限运行，可访问网络；没有操作系统级沙箱。请只安装你信任的来源。</li>
                <li>每个包有独立加密凭据与存储空间；卸载脚本包只移除登记，包目录与凭据暂时保留以支持回滚；重新启用需加载成功。</li>
              </ul>
            </div>
          </div>
          <h4>安装来源与选择器</h4>
          <div class="pdg-table-wrap">
            <table class="pdg-table compact">
              <thead><tr><th>来源类型</th><th>发送给宿主的 source</th><th>name 规则</th><th>selector / 版本</th></tr></thead>
              <tbody>
                <tr><td>Magpie</td><td><code>magpie:@scope/包名</code></td><td>去掉 <code>magpie:</code> 的完整包名，必须与 source 一致</td><td>留空为 <code>latest</code>；可填版本号或 tag</td></tr>
                <tr><td>npm</td><td>裸 npm 包名（如 <code>opencode-foo</code> 或 <code>@scope/foo</code>），<b>没有</b> <code>npm:</code> 前缀</td><td>必须等于 npm 包名</td><td>留空为 <code>latest</code>；可填版本号或 dist-tag</td></tr>
                <tr><td>GitHub</td><td><code>github:owner/repo</code> 或 <code>github:owner/repo#ref</code></td><td>默认取仓库名；最终登记使用包内 <code>package.json</code> 的 <code>name</code></td><td><code>selector</code> 优先于 <code>#ref</code>，都未填时默认 <code>main</code></td></tr>
                <tr><td>本地自制</td><td>本机路径（文件夹 / <code>.zip</code> / <code>.tgz</code> / <code>.tar.gz</code>）</td><td>使用包内 <code>package.json</code> 的 <code>name</code></td><td>不需要 selector；更新时按包名覆盖并保留启用状态</td></tr>
              </tbody>
            </table>
          </div>
          <h4>数量与体积限制</h4>
          <div class="pdg-table-wrap">
            <table class="pdg-table compact">
              <thead><tr><th>项目</th><th>限制</th><th>说明</th></tr></thead>
              <tbody>
                <tr v-for="row in LIMIT_TABLE" :key="row.item"><td>{{ row.item }}</td><td>{{ row.value }}</td><td>{{ row.note }}</td></tr>
              </tbody>
            </table>
          </div>
        </section>

        <!-- package.json 与打包 -->
        <section id="pdg-package" class="pdg-card">
          <h3><i class="ph ph-package"></i>包结构、package.json 与打包规则</h3>
          <div class="pdg-grid-2">
            <div>
              <h4>目录结构</h4>
              <pre class="pdg-code"><code>{{ SAMPLE_TREE }}</code></pre>
              <h4>package.json 必填与可选字段</h4>
              <ul class="pdg-ul">
                <li><code>name</code>：合法包名，最长 180 字符；支持 <code>@scope/name</code>；每段只含小写字母、数字、<code>-_.</code>，不能以点或连字符开头、不能以点结尾，不能是 Windows 保留名（CON/PRN/NUL 等）。</li>
                <li><code>version</code>：最长 80 字符，仅字母、数字与 <code>.-_+</code>；建议使用语义化版本（如 <code>1.0.0</code>）。更新依赖版本号或文件指纹变化，宿主会拒绝同版本同内容重复安装。</li>
                <li><code>main</code> / <code>exports</code>：决定入口解析（见下一节），至少要让入口文件命中其中一种。</li>
                <li><code>type</code>：建议 <code>"module"</code> 配合 <code>.mjs</code> 或 ESM 语法；CommonJS 使用 <code>.cjs</code> / <code>require</code>。</li>
                <li><code>dependencies</code> / <code>optionalDependencies</code> / <code>peerDependencies</code>：远程安装由宿主自动安装普通 npm 依赖并校验完整性，<b>不执行生命周期脚本</b>；<code>@opencode/*</code>、<code>@earendil-works/pi-*</code>、<code>@mariozechner/pi-*</code> 视为宿主 peer 依赖而跳过。<code>optionalDependencies</code> 缺失不报错，<code>peerDependenciesMeta.*.optional</code> 同理。</li>
                <li><code>engines.node</code>：建议声明 <code>&gt;=22.6 &lt;24</code>，不是强制校验字段但可提示使用者。</li>
              </ul>
            </div>
            <div>
              <h4>示例 package.json</h4>
              <pre class="pdg-code"><code>{{ SAMPLE_PACKAGE_JSON }}</code></pre>
              <h4>两种安装方式对依赖的不同要求</h4>
              <div class="pdg-callout info">
                <b>远程来源（npm / Magpie / GitHub）：</b>宿主按 <code>dependencies</code> 自动下载安装 npm 依赖，不需要你打包 <code>node_modules</code>（打包了也会保留；但体积会更大）。
              </div>
              <div class="pdg-callout warn">
                <b>本地自制：</b>本地安装<b>不会联网安装依赖</b>。如果 <code>package.json</code> 声明了普通依赖，你必须把完整 <code>node_modules</code> 放进文件夹 / 压缩包，或把依赖内联进入口文件后再打包；否则会明确报「缺少运行依赖」并取消安装。
              </div>
              <h4>本地包打包检查清单</h4>
              <ul class="pdg-check">
                <li>根目录（或压缩包内唯一顶层目录）包含 <code>package.json</code>。</li>
                <li>入口文件存在且命中 <code>exports["./server"]</code> → <code>exports["."]</code> → <code>main</code> → <code>server.*</code>/<code>index.*</code>。</li>
                <li>没有符号链接、没有 <code>..</code> 或绝对路径穿越，不含 <code>.git</code>（会被自动跳过）。</li>
                <li>文件数 ≤ 4096，解包总大小 ≤ 128 MiB；压缩包本身 ≤ 32 MiB。</li>
                <li>压缩包支持 <code>.zip</code>、<code>.tgz</code>、<code>.tar.gz</code>；<code>npm pack</code> 产物是 <code>.tgz</code>（根目录名为 <code>package/</code>）。</li>
              </ul>
            </div>
          </div>
        </section>

        <!-- 入口与导出形态 -->
        <section id="pdg-entry" class="pdg-card">
          <h3><i class="ph ph-sign-in"></i>入口解析顺序与导出形态</h3>
          <h4>入口文件解析优先级（从高到低）</h4>
          <ol class="pdg-ol">
            <li><code>exports["./server"]</code>（支持字符串、条件对象、数组；条件键按 <code>import</code> → <code>node</code> → <code>default</code> → <code>require</code> → <code>bun</code> 优先，其他键最多 64 个）。</li>
            <li><code>exports["."]</code>；若没有子路径映射，则把 <code>exports</code> 本身当作根导出。</li>
            <li><code>main</code> 字段。</li>
            <li>兜底文件名依次为：<code>server.ts</code>、<code>server.mts</code>、<code>server.cts</code>、<code>server.js</code>、<code>server.mjs</code>、<code>server.cjs</code>、<code>index.ts</code>、<code>index.mts</code>、<code>index.cts</code>、<code>index.js</code>、<code>index.mjs</code>、<code>index.cjs</code>。</li>
          </ol>
          <p class="pdg-note">所有入口候选必须是指向包根目录内部的真实文件，扩展名仅限 <code>.mjs/.cjs/.js/.ts/.mts/.cts</code>。符号链接、包外路径、目录都会跳过。解析时如果存在 <code>main</code> 且它不同于首选入口，会保留为旧版入口：当 v2 入口缺少可用 <code>auth.loader</code> 或需要补充旧版账号管理钩子时，运行时会尝试加载它。</p>

          <h4>形态一：v1 单函数 / 服务入口（推荐用于自制插件）</h4>
          <p>模块的默认导出可以是函数，也可以是 <code>{ id, server: async (input, options) =&gt; hooks }</code> 结构的对象；<code>server</code> 或命名导出函数同样会被收集。运行时逐个调用这些函数（传入 <code>input</code> 与 <code>options</code>），把返回对象中的钩子注册为该包的 provider 配置：</p>
          <pre class="pdg-code"><code>{{ SAMPLE_V1 }}</code></pre>

          <h4>形态二：v2 OpenCode 2.x 定义（兼容官方生态包）</h4>
          <p>若模块导出了带字符串 <code>id</code> 与函数 <code>setup</code> 的对象（典型来源是 <code>Plugin.define({ id, setup })</code>），运行时会走 v2 路径，执行 <code>setup(ctx)</code> 并通过注册的 provider / auth / integration 生成 v1 兼容的 loader、模型目录和登录方式。运行时只覆盖 provider、auth、config、models、chat.headers 与基础 storage / event 能力，不实现完整 OpenCode 2.x 宿主域（如 session、tool、permission、command、TUI）。</p>
          <pre class="pdg-code"><code>{{ SAMPLE_V2 }}</code></pre>
          <div class="pdg-callout info">如果一个包同时有 v2 的 <code>exports["."]</code> 和 v1 的 <code>main</code>，运行时优先 v2，并在 v2 缺少可用 loader 或需要补充 <code>usage/checkin/claim/claimStatus</code> 等管理钩子时回退/合并旧版入口。自制插件不必模仿双入口，使用单一 v1 入口最稳定。</div>
        </section>

        <!-- 钩子契约 -->
        <section id="pdg-hooks" class="pdg-card">
          <h3><i class="ph ph-plugs-connected"></i>钩子契约（v1 函数返回对象）</h3>
          <div class="pdg-table-wrap">
            <table class="pdg-table">
              <thead><tr><th>钩子</th><th>调用形态</th><th>返回值 / 约束</th><th>AgentHub 中的用途</th></tr></thead>
              <tbody>
                <tr>
                  <td><code>config</code></td>
                  <td><code>async (cfg) =&gt; void | object</code></td>
                  <td>可修改或返回 <code>cfg</code>；约定 <code>cfg.provider[providerId] = { name, npm, api, options, models }</code></td>
                  <td>注册 provider 默认配置、基础 URL、默认模型与 headers</td>
                </tr>
                <tr>
                  <td><code>auth</code></td>
                  <td>对象 <code>{ provider?, id?, methods[], loader, usage?, checkin?, claim?, claimStatus? }</code></td>
                  <td>每个 provider 绑定一份 auth；<code>provider</code> 为渠道 ID 时按渠道匹配 <code>config.provider[该 ID]</code>；只有一个 provider 时自动兜底</td>
                  <td>登录方式、凭据加载、额度与签到</td>
                </tr>
                <tr>
                  <td><code>auth.methods[]</code> · API Key</td>
                  <td><code>{ type: "api", label, placeholder, prompt, prompts?, form? }</code></td>
                  <td>宿主固定收集 <code>key</code>（如未声明同名 prompt 会自动补一个必填输入）；可附带条件字段 <code>prompts[].when = { key, op: "eq" | "neq", value }</code> 或 <code>form[]</code></td>
                  <td>已安装卡片「登录」→ 逐字段填写并保存为 <code>{ type:"api", key }</code></td>
                </tr>
                <tr>
                  <td><code>auth.methods[]</code> · OAuth</td>
                  <td><code>{ type: "oauth", label, authorize(inputs) }</code></td>
                  <td>返回 <code>{ url, callback, cancel?, mode?: "auto" | "code", instructions? }</code>；<code>url</code> 必须是 <code>https:</code>；<code>callback</code> 是函数或 Promise（<code>auto</code> 模式可阻塞等待浏览器回跳）</td>
                  <td>登录弹窗展示授权地址并轮询回调结果，成功后保存凭据</td>
                </tr>
                <tr>
                  <td><code>auth.loader</code></td>
                  <td><code>async (getAuth, providerInfo) =&gt; { baseURL, apiKey?, headers?, fetch? }</code></td>
                  <td><code>getAuth()</code> 返回当前渠道凭据；<code>providerInfo</code> 含 <code>id/name/api/baseURL/npm/options/models</code>；<code>fetch</code> 若提供则为请求级自定义 fetch（可改写请求或返回 Response）</td>
                  <td>每次模型调用前解析上游地址、鉴权头与自定义请求封装</td>
                </tr>
                <tr>
                  <td><code>provider</code></td>
                  <td><code>{ id, models }</code>；<code>models</code> 可为对象映射或异步函数</td>
                  <td>函数形态调用为 <code>models({ id, models, baseURL }, { auth })</code>；返回对象映射或数组；模型字段见下</td>
                  <td>模型目录（「拉取最新模型」/模型选择），最多 256 个</td>
                </tr>
                <tr>
                  <td><code>chat.headers</code></td>
                  <td><code>async (input, output) =&gt; void</code></td>
                  <td><code>input.model</code> 带 <code>id/providerID</code>；向 <code>output.headers</code> 写入字符串键值（键名合法、值 ≤ 8192 字符、无控制字符）</td>
                  <td>为每次请求动态附加请求头</td>
                </tr>
                <tr>
                  <td><code>auth.usage</code></td>
                  <td><code>async (getAuth) =&gt; { windows?, plan?, balance?, ... }</code></td>
                  <td><code>windows[]</code> 随 AgentHub 展示；支持 <code>plan/balance/error/signIn/until/renew</code> 等文本或数字字段；返回 <code>{ supported: false }</code> 表示不支持</td>
                  <td>「额度」按钮 / 号池额度展示</td>
                </tr>
                <tr>
                  <td><code>auth.checkin</code></td>
                  <td><code>async (getAuth) =&gt; result</code></td>
                  <td>任意可 JSON 序列化结果；由插件决定业务语义</td>
                  <td>「签到」按钮</td>
                </tr>
                <tr>
                  <td><code>auth.claim</code> / <code>auth.claimStatus</code></td>
                  <td><code>async (payload, getAuth) =&gt; result</code></td>
                  <td>由插件解释 <code>payload</code>（宿主透传操作参数）</td>
                  <td>领取 / 领取状态等账号动作</td>
                </tr>
              </tbody>
            </table>
          </div>
          <h4>OAuth 登录方式示例</h4>
          <pre class="pdg-code"><code>{{ SAMPLE_AUTH_OAUTH }}</code></pre>
          <h4>模型字段（provider.models 返回的每一项）</h4>
          <div class="pdg-grid-2">
            <ul class="pdg-ul">
              <li><code>id</code>：必填，模型主键（1–160 字符，无控制字符）；数组元素缺少合法 id 会被过滤。</li>
              <li><code>apiId</code>：发给上游的实际模型名；缺省等于 <code>id</code>。</li>
              <li><code>name</code>：展示名。</li>
              <li><code>context</code> / <code>contextLength</code>、<code>output</code> / <code>maxOutputTokens</code>：上下文与输出上限（正整数，截断到 1e8）。</li>
              <li><code>toolCall</code>、<code>reasoning</code>：映射为 <code>capabilities.tools / capabilities.reasoning</code> 并保留原布尔字段。</li>
            </ul>
            <ul class="pdg-ul">
              <li><code>free</code>、<code>rate</code>、<code>status</code>：可选展示/路由提示。</li>
              <li><code>npm</code>、<code>providerApi</code> / <code>baseURL</code>、<code>protocol</code>、<code>responses</code>：覆盖 SDK 协议或请求基址；<code>npm</code> 支持 <code>@ai-sdk/anthropic</code>、<code>@ai-sdk/openai</code>、<code>@ai-sdk/google</code>、<code>@ai-sdk/openai-compatible</code> 及 <code>aisdk:</code>/<code>npm:</code> 前缀写法。</li>
              <li><code>variants</code>：数组或对象，最多保留 64 项；<code>headers</code>：模型级请求头（最多 64 项、值 ≤ 8192 字符）。</li>
              <li><code>toolCall</code>/<code>reasoning</code> 未显式给出时能力位为 false；建议对标真实能力填写。</li>
            </ul>
          </div>
          <div class="pdg-callout warn">
            <b>当前未开放的扩展点：</b>脚本包的 <code>options</code> / <code>providerOptions</code> / <code>settings_schema</code> 没有对应的可视化编辑与保存通道，worker 初始化时固定传入 <code>options: {}</code>；升级时也不会恢复自定义 options。需要用户输入的配置请设计成 <code>auth.methods</code> 的 API 表单字段或 <code>prompts</code>，随凭据保存；不要依赖未实现的 settings schema 界面。
          </div>
          <div class="pdg-callout info">
            <b>多渠道说明：</b>宿主把登记项的 <code>providers</code> 数组作为 worker 支持的渠道集合（JSON 传给 worker）；<code>provider.id</code> 或 <code>auth.provider</code> 决定渠道匹配。普通单渠道包留空由系统按包名自动推导（去 scope，去 <code>opencode-</code>/<code>magpie-</code> 前缀与 <code>-auth</code> 后缀，转小写，非字母数字转 <code>-</code>，去掉开头非字母字符，截 64 位；不合法则回落 <code>opencode-plugin</code>）。需要自定义时在「自定义安装」中填写，格式为小写字母开头的 <code>[a-z0-9_-]</code>，最多 64 字符，可逗号分隔多个。渠道 ID 一旦被本地服务绑定/模型引用，改动前请先停用或卸载。
          </div>
        </section>

        <!-- 最小示例 -->
        <section id="pdg-example" class="pdg-card">
          <h3><i class="ph ph-code"></i>从零做一个可安装的自制插件（最短路径）</h3>
          <ol class="pdg-ol">
            <li>新建文件夹 <code>my-provider/</code>，写入上面的 <code>package.json</code> 与 <code>server.mjs</code>（把示例中的 <code>@your-scope/opencode-demo-provider</code> 换成你自己的唯一包名，入口里的 provider/channel 改成自己的值）。</li>
            <li>如果依赖第三方 npm 包：把依赖内联进入口，或把完整 <code>node_modules</code> 放进 <code>my-provider/</code>。</li>
            <li>打包：直接选文件夹，或压缩为 <code>.zip</code>；也可以打成根目录只有一个顶层目录（推荐 <code>package/</code>）的 <code>.tgz</code>。</li>
            <li>打开「插件市场」→ 工具栏「自定义安装」→ 切到「本地自制插件」→ 选择文件夹或压缩包。</li>
            <li>如入口里的 provider id 与包名推导结果不同，在「渠道 / Provider ID」里填写入口使用的 provider id（留空则自动推导）。</li>
            <li>安装后切到「已安装」：看到状态「运行中」即加载成功；点击「登录」完成凭据授权，再到本地网关「模型」页拉取模型即可使用。</li>
          </ol>
          <div class="pdg-callout info">
            <b>更新与回滚：</b>本地包按 <code>package.json</code> 的 <code>name</code> 识别同一插件；新版本/新内容会替换登记并保留原来的启用状态。若内容哈希与已安装版本完全相同会拒绝重复安装；安装失败（校验、加载失败、宿主重启失败）会自动恢复原登记并重启旧宿主。成功后旧版本目录会被清理。
          </div>
        </section>

        <!-- schema2 -->
        <section id="pdg-schema2" class="pdg-card">
          <h3><i class="ph ph-seal-check"></i>AgentHub 原生插件（schema 2）格式与协议</h3>
          <p>AgentHub 随主程序发布的签名插件（如「模型增强执行器」<code>com.agenthub.forwarding-suite</code> 与「OpenCode 脚本宿主」<code>com.agenthub.opencode-host</code>）走 schema 2 原生插件体系。它使用独立进程与 <code>stdio-jsonrpc</code> v1，权限与能力显式声明，但<b>信任不能由插件自己声明</b>：manifest 必须带 Ed25519 签名，且 <code>signature.keyId</code> 必须存在于 AgentHub 信任库、<code>publisher</code> 匹配、未吊销、有效期覆盖当前时间，且该 key 的 <code>pluginIds</code> 列表明确包含 <code>manifest.id</code>。</p>
          <div class="pdg-callout ok">
            <b>可安装入口：</b>「插件管理」→「手动导入插件包」选择已签名 <code>.zip</code>；或由官方插件目录下载/更新。导入过程会重新校验签名、所有文件 SHA-256、平台/Node/ABI 与宿主 API 版本，不通过即拒绝。
          </div>
          <div class="pdg-callout warn">
            <b>自制 schema 2 插件目前无法直接安装：</b>AgentHub 当前只加载官方信任根（及其授权 pluginIds），不提供导入第三方公钥或自助添加 pluginIds 的界面。即使你按 manifest 规范签名，使用未受信任的 keyId 也会被拒绝（「Untrusted plugin publisher」或「Signing key is not authorized for this plugin ID」）。自制插件请使用脚本插件格式，不需要签名。
          </div>
          <div class="pdg-grid-2">
            <div>
              <h4>manifest.json 字段白名单与约束</h4>
              <ul class="pdg-ul">
                <li>顶层字段只能是：<code>schema</code>(必须 2)、<code>id</code>、<code>name</code>、<code>publisher</code>、<code>version</code>、<code>host</code>、<code>transport</code>、<code>runtime</code>、<code>capabilities</code>、<code>permissions</code>、<code>contributes</code>、<code>dataSchema</code>、<code>files</code>、<code>signature</code>；不允许额外字段。</li>
                <li><code>id</code> / <code>publisher</code>：最长 128，匹配 <code>^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$</code>；<code>name</code>：非空 ≤128；<code>version</code>：严格语义化版本（semver）。</li>
                <li><code>host.api</code>：合法 semver 范围，必须与当前宿主 API（<code>&gt;=1.0.0 &lt;2.0.0</code>）匹配。</li>
                <li><code>transport</code>：<code>{ "kind": "stdio-jsonrpc", "version": 1 }</code>。</li>
                <li><code>runtime</code>：<code>kind</code> 为 <code>node</code> 或 <code>native</code>；<code>entry</code> 为包内安全路径；node 需 <code>node</code> 范围（如 <code>&gt;=22.6 &lt;24</code>）；native 不得写 <code>node</code>，可声明 <code>abi</code>；<code>platforms[]</code> 至少一项，每项 <code>os</code> ∈ win32/linux/darwin、<code>arch</code> ∈ x64/arm64、Linux 必须声明 <code>libc</code>（glibc/musl），可带 <code>abi</code>。</li>
                <li><code>capabilities</code>：当前仅支持单能力 <code>ai.provider@1</code> 或 <code>ai.opencode-host@1</code>；后者允许 <code>contributes.providers</code> 为空（渠道由脚本宿主运行时动态注册）。</li>
                <li><code>permissions.required</code> / <code>optional</code>：只允许 <code>pool.forward-scoped</code>、<code>network.outbound</code>、<code>storage.private</code>、<code>request.headers.read</code>、<code>script.spawn</code>；同一权限不能同时在 required 与 optional 中。</li>
                <li><code>contributes.providers[]</code>：<code>id</code>、<code>channels[]</code>、可选 <code>catalogMode</code>(public/account)、<code>modelRefresh</code>(布尔)、<code>requestHeaders</code>（需声明 <code>request.headers.read</code> 且头名称必须 <code>x-...</code>、不含 auth/token/key/secret/cookie 等敏感词，≤16 项）。</li>
                <li><code>dataSchema</code>：≥1 的安全整数；<code>files</code>：对象，最多 4096 文件，路径安全（NFC、无 <code>\ :</code> 与控制字符、无 Windows 保留名/尾点/尾空格），每个值为 64 位小写 SHA-256；入口文件必须在 <code>files</code> 中；禁止与 <code>manifest.json</code> 同名及大小写冲突。</li>
                <li><code>signature</code>：<code>{ algorithm: "ed25519", keyId, value }</code>，<code>value</code> 是 64 字节签名的规范 base64（86 字符 + <code>==</code>，要求规范编码）。签名负载为固定域前缀 <code>AgentHub plugin package\0schema2\0sorted-json-v1\0</code> + 去掉 <code>signature</code> 的规范化 JSON（键排序、无多余空白、数组保持顺序）。</li>
              </ul>
            </div>
            <div>
              <h4>manifest 示例（签名与哈希需由打包流程生成）</h4>
              <pre class="pdg-code"><code>{{ SAMPLE_MANIFEST }}</code></pre>
            </div>
          </div>
          <h4>stdio-jsonrpc v1 传输与 SDK</h4>
          <ul class="pdg-ul">
            <li>插件进程通过 <code>stdio</code> 与宿主通信：宿主启动 <code>runtime.entry</code>，协商协议版本 <code>1</code>、generation 与流窗口；之后可调用 <code>initialize</code>、<code>listModels</code>、<code>invoke</code>、<code>cancel</code>、<code>status</code>、<code>shutdown</code> 等方法，插件通过 <code>provider.event</code> 通知回传 <code>delta / usage / checkpoint / finish / error</code> 事件。</li>
            <li>官方 SDK 入口是 <code>sdk/runtime/provider.cjs</code> 的 <code>runStdio({ providers })</code>；打包时必须把 SDK 文件一并放入插件包，<b>不要</b>在插件里 <code>require</code> 正在运行的 AgentHub 源码路径。</li>
            <li>provider 对象最小要求：<code>{ id, channels, invoke }</code>；<code>listModels</code> 可选，返回模型数组（每个必须有合法 <code>id</code>，最多 4096）。<code>invoke</code> 以异步生成器产出事件；错误经 <code>forwardError</code> 或标准错误分类返回。</li>
            <li>帧大小上限 16 MiB、窗口 512 KiB、并发 32；插件事件与错误字段受严格 schema 校验（事件类型之外的对象键、非法错误分类都会被拒绝）。</li>
            <li>原生插件运行在主程序管理的独立进程中，权限需与 manifest 声明一致；主程序只对受信任签名包开放加载。修改包内任何文件都会导致哈希与签名校验失败。</li>
          </ul>
          <h4>入口最小结构</h4>
          <pre class="pdg-code"><code>{{ SAMPLE_SCHEMA2_ENTRY }}</code></pre>
        </section>

        <!-- 不可直接安装 -->
        <section id="pdg-unsupported" class="pdg-card">
          <h3><i class="ph ph-prohibit"></i>明确不可直接安装的格式与迁移建议</h3>
          <div class="pdg-grid-2">
            <div class="pdg-callout warn">
              <b>Agent2API WASM Provider：</b>Agent2API 的 <code>agent</code> / <code>web</code> 插件以 WASM ABI 或自有清单描述，依赖 Agent2API 的 Bun 宿主与导入机制；AgentHub 的插件加载器只识别 schema 2 签名包与 Magpie/OpenCode 脚本包，不会把 <code>.wasm</code> 当作可运行插件。<br />
              <b>迁移：</b>把上游请求逻辑改写为脚本插件的 <code>auth.loader</code> + <code>provider.models</code>，即可在 AgentHub 使用。
            </div>
            <div class="pdg-callout warn">
              <b>Agent2API QuickJS 任务 / scheduled_task：</b>依赖 QuickJS 运行时与任务调度宿主 API，不是 Node 模块；放入 AgentHub 不会被识别为脚本入口，也不能获得宿主提供的 <code>auth/provider</code> 上下文。<br />
              <b>迁移：</b>若只是定时/辅助逻辑，请写成脚本包内部逻辑（注意 worker 生命周期）或等待对应能力；不要直接把 QuickJS 任务包改后缀为 <code>.zip</code> 导入。
            </div>
            <div class="pdg-callout warn">
              <b>Agent2API 只读采集器（local_collector）：</b>是独立采集运行时与数据模型，和 AgentHub 的 provider 调用链、凭据存储与权限声明不同；AgentHub 没有采集器注册表。即使包内附带 <code>package.json</code>，只要没有导出 <code>auth.loader</code> 可用的插件入口，也会在加载时失败。<br />
              <b>迁移：</b>把采集到的账号/额度转成脚本插件的 <code>auth</code> 钩子（API 登录或 OAuth），或只保留其数据获取代码作为插件内部辅助模块。
            </div>
            <div class="pdg-callout info">
              <b>OpenCode 完整宿主插件（工具/命令/Agent 扩展）：</b>脚本运行时只把包当作 provider 插件加载：入口必须能返回可用的 <code>auth.loader</code> 或 v2 provider 注册，否则会报「插件入口未导出任何 OpenCode 插件函数」或「插件无 auth.loader」。仅声明 <code>tool()</code>、<code>session</code>、<code>permission</code>、TUI 等钩子的包无法在 AgentHub 内产生效果。
            </div>
          </div>
        </section>

        <!-- 排错手册 -->
        <section id="pdg-troubleshoot" class="pdg-card">
          <h3><i class="ph ph-wrench"></i>常见问题与报错对照</h3>
          <div class="pdg-table-wrap">
            <table class="pdg-table compact">
              <thead><tr><th>现象 / 报错关键词</th><th>原因</th><th>处理方式</th></tr></thead>
              <tbody>
                <tr>
                  <td>「未找到 package.json」/「package.json 解析失败」/「name 无效」/「version 无效」</td>
                  <td>本地目录选错层级、压缩包没有唯一顶层根目录、name/version 含非法字符</td>
                  <td>保证包根（或压缩包内唯一目录）直接包含 package.json；包名小写且符合规则；版本只含字母数字与 <code>.-_+</code></td>
                </tr>
                <tr>
                  <td>「未找到可运行的 OpenCode 插件入口」</td>
                  <td><code>exports</code>/<code>main</code>/默认文件名均未命中，或入口扩展名不在支持列表（如 <code>.tsx/.jsx</code>）</td>
                  <td>添加 <code>exports["."]</code> 指向 <code>server.mjs</code>（或 <code>index.js</code> 等）；不要使用 JSX/TSX</td>
                </tr>
                <tr>
                  <td>「插件声明了未随包自带的运行依赖…缺少：xxx」</td>
                  <td>本地安装不会联网装依赖，package.json 声明了普通依赖但包内没有 node_modules</td>
                  <td>把完整 node_modules 放入本地包、把依赖内联进入口，或改用 npm / GitHub 远程来源安装（宿主自动装依赖）</td>
                </tr>
                <tr>
                  <td>「插件入口未导出任何 OpenCode 插件函数」/「插件无 auth.loader」/「插件入口初始化失败」</td>
                  <td>入口没有默认导出函数或 <code>{ id, server }</code>；返回对象里没有 <code>auth.loader</code>；入口运行抛错或依赖缺失；v2 <code>setup</code> 未注册 provider/auth</td>
                  <td>对照最小示例检查导出结构与 <code>auth.loader</code>；先用 node 直接 import 入口验证语法；v2 包优先补 v1 <code>main</code> 入口</td>
                </tr>
                <tr>
                  <td>「插件不允许包含符号链接」/「路径不安全」/「超过 4096」/「128 MiB」</td>
                  <td>本地包含 symlink、绝对路径、<code>..</code>、保留文件名、文件数或体积超限</td>
                  <td>移除链接与无关大文件（如 <code>.git</code>、缓存）；拆分依赖或改用远程来源</td>
                </tr>
                <tr>
                  <td>「同时启用的脚本包已达 16 个上限」/「脚本包数量已达 64 个上限」</td>
                  <td>启用数超过 worker 并发上限，或登记总数达到上限</td>
                  <td>在「已安装」中停用/卸载不需要的脚本包后重试</td>
                </tr>
                <tr>
                  <td>「脚本宿主…未安装 / 未启用 / 未授权」</td>
                  <td>官方脚本宿主插件 <code>com.agenthub.opencode-host</code> 尚未准备好</td>
                  <td>在「插件管理」或官方目录安装并启用脚本宿主；安装插件时系统也会自动准备宿主</td>
                </tr>
                <tr>
                  <td>「已安装包来自另一来源；请先卸载，再从新来源安装」/「该包的当前版本已安装」</td>
                  <td>同包名已从其它渠道安装，或内容/版本未变化</td>
                  <td>到「已安装」卸载旧来源后重新安装；GitHub 分支更新提示「已是最新版本」属正常</td>
                </tr>
                <tr>
                  <td>「本地自制插件安装失败…已恢复安装前的脚本包登记与宿主状态」</td>
                  <td>包校验、登记写入或宿主重启/加载验证失败，系统已自动回滚</td>
                  <td>按前面的错误原因修复包后重试；如提示「宿主恢复未完成」，重启 AgentHub 并检查「已安装」状态</td>
                </tr>
                <tr>
                  <td>「脚本包已登记但宿主未能加载它」</td>
                  <td>入口/依赖在宿主 worker 启动或握手阶段失败（例如 worker 初始化返回渠道不匹配、入口运行时抛错）</td>
                  <td>查看「已安装」中该包的错误信息；用「重试加载」再次触发；核对入口 provider/channel 与填写的渠道 ID 是否一致</td>
                </tr>
                <tr>
                  <td>「Untrusted plugin publisher」/「Signing key is not authorized for this plugin ID」/「Plugin signature verification failed」</td>
                  <td>schema 2 插件不是受官方信任的签名包，或文件被修改、pluginId 未授权</td>
                  <td>只能安装官方签名包；自制功能请改写为脚本插件。不要手动修改签名包文件</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="pdg-footer">
            <span><i class="ph ph-info"></i>本页描述与当前 AgentHub 磁盘代码及签名脚本宿主 0.1.1 对齐；如果宿主版本更新，以实际安装页报错与宿主契约为准。</span>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pdg {
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--text);
  padding-bottom: 8px;
}
.pdg-hero {
  border: 1px solid var(--line);
  border-radius: var(--r-lg, 16px);
  padding: 20px 22px;
  background:
    radial-gradient(1200px 220px at 10% -20%, color-mix(in srgb, var(--accent) 16%, transparent), transparent 70%),
    var(--card, rgba(255, 255, 255, 0.03));
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.pdg-kicker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--accent-strong, var(--accent));
  font-size: 12px;
  letter-spacing: 0.04em;
  font-weight: 600;
}
.pdg-hero h2 {
  margin: 6px 0 6px;
  font-size: 22px;
  line-height: 1.35;
}
.pdg-hero p {
  margin: 0;
  color: var(--muted, var(--text-2));
  font-size: 13px;
  line-height: 1.75;
  max-width: 1080px;
}
.pdg-hero-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.pdg-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
}
.pdg-hero-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.pdg-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  border: 1px solid var(--line);
  background: color-mix(in srgb, var(--panel, transparent) 80%, transparent);
}
.pdg-badge.ok { color: var(--ok, #39c57d); border-color: color-mix(in srgb, var(--ok, #39c57d) 35%, transparent); }
.pdg-badge.info { color: var(--accent, #6aa8ff); border-color: color-mix(in srgb, var(--accent, #6aa8ff) 35%, transparent); }
.pdg-badge.warn { color: var(--warn, #f0ad4e); border-color: color-mix(in srgb, var(--warn, #f0ad4e) 35%, transparent); }
.pdg-layout {
  display: grid;
  grid-template-columns: 172px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}
.pdg-toc {
  position: sticky;
  top: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: var(--r-md, 12px);
  background: var(--card, rgba(255, 255, 255, 0.03));
}
.pdg-toc-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted, var(--text-2));
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.pdg-toc-item:hover { background: color-mix(in srgb, var(--accent) 10%, transparent); color: var(--text); }
.pdg-toc-item.active { background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent-strong, var(--accent)); font-weight: 600; }
.pdg-toc-item .ph { font-size: 14px; flex: none; }
.pdg-content {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}
.pdg-card {
  border: 1px solid var(--line);
  border-radius: var(--r-md, 12px);
  background: var(--card, rgba(255, 255, 255, 0.03));
  padding: 16px 18px;
  scroll-margin-top: 12px;
}
.pdg-card h3 {
  margin: 0 0 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15.5px;
  color: var(--text);
}
.pdg-card h3 .ph { color: var(--accent-strong, var(--accent)); font-size: 17px; }
.pdg-card h4 {
  margin: 14px 0 8px;
  font-size: 13px;
  color: var(--text);
}
.pdg-intro { display: flex; flex-direction: column; gap: 8px; }
.pdg-callout {
  border-radius: 9px;
  border: 1px solid var(--line);
  padding: 10px 12px;
  font-size: 12.5px;
  line-height: 1.75;
  margin: 8px 0;
  overflow-wrap: anywhere;
}
.pdg-callout.ok { border-color: color-mix(in srgb, var(--ok, #39c57d) 32%, var(--line)); background: color-mix(in srgb, var(--ok, #39c57d) 7%, transparent); }
.pdg-callout.info { border-color: color-mix(in srgb, var(--accent, #6aa8ff) 32%, var(--line)); background: color-mix(in srgb, var(--accent, #6aa8ff) 7%, transparent); }
.pdg-callout.warn { border-color: color-mix(in srgb, var(--warn, #f0ad4e) 35%, var(--line)); background: color-mix(in srgb, var(--warn, #f0ad4e) 7%, transparent); }
.pdg-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
.pdg-grid-2 > * { min-width: 0; }
.pdg-ul, .pdg-ol {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12.5px;
  line-height: 1.75;
  color: var(--muted, var(--text-2));
}
.pdg-ul li::marker { color: var(--accent); }
.pdg-ol li::marker { color: var(--accent); font-weight: 600; }
.pdg-ul code, .pdg-ol code, .pdg-note code, .pdg-callout code, .pdg-table code, .pdg-check code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  padding: 1px 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  color: var(--text);
  overflow-wrap: anywhere;
}
.pdg-check {
  margin: 0;
  padding-left: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--muted, var(--text-2));
}
.pdg-check li { position: relative; padding-left: 17px; }
.pdg-check li::before {
  content: "";
  position: absolute;
  left: 2px;
  top: 8px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ok, #39c57d);
}
.pdg-code {
  margin: 8px 0 10px;
  padding: 11px 12px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: color-mix(in srgb, #0b1020 24%, var(--card, transparent));
  overflow-x: auto;
  max-height: 420px;
  overflow-y: auto;
}
.pdg-code code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--text);
  white-space: pre;
}
.pdg-note {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.75;
  color: var(--muted, var(--text-2));
}
.pdg-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: 9px;
}
.pdg-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  line-height: 1.65;
}
.pdg-table th {
  text-align: left;
  padding: 8px 10px;
  color: var(--text);
  font-weight: 600;
  background: color-mix(in srgb, var(--accent) 7%, transparent);
  border-bottom: 1px solid var(--line);
  white-space: nowrap;
}
.pdg-table td {
  padding: 8px 10px;
  vertical-align: top;
  border-bottom: 1px solid color-mix(in srgb, var(--line) 65%, transparent);
  color: var(--muted, var(--text-2));
}
.pdg-table tr:last-child td { border-bottom: 0; }
.pdg-table b { color: var(--text); font-weight: 600; }
.pdg-table small { color: var(--muted, var(--text-2)); font-size: 11px; }
.pdg-table.compact th, .pdg-table.compact td { padding: 7px 9px; }
.pdg-tag {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  white-space: nowrap;
  border: 1px solid var(--line);
}
.pdg-tag.ok { color: var(--ok, #39c57d); border-color: color-mix(in srgb, var(--ok, #39c57d) 35%, transparent); }
.pdg-tag.info { color: var(--accent, #6aa8ff); border-color: color-mix(in srgb, var(--accent, #6aa8ff) 35%, transparent); }
.pdg-tag.no { color: var(--muted, var(--text-2)); }
.pdg-footer {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed var(--line);
  font-size: 12px;
  color: var(--muted, var(--text-2));
  display: flex;
  align-items: center;
  gap: 6px;
}
@media (max-width: 1050px) {
  .pdg-layout { grid-template-columns: 1fr; }
  .pdg-toc { position: static; flex-direction: row; overflow-x: auto; }
  .pdg-toc-item { width: auto; white-space: nowrap; }
  .pdg-grid-2 { grid-template-columns: 1fr; }
}
</style>
