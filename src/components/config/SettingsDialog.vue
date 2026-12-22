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
<!-- 全局设置弹窗：左下角设置按钮打开。通用 / WebDAV 同步 / 同步时间 / 数据与备份 / 模型与网关 / 反馈与需求 / 检查更新，
     左列模块按钮点击切换；弹窗尺寸固定为主窗口的 3/4、随窗口等比缩放，
     右侧内容填满并内滚（弹窗不随内容长高）；
     各模块自己的配置不在弹窗里，在对应板块右上「配置」按钮切换的配置页中 -->
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useEventListener } from "@vueuse/core";
import { useAppStore } from "../../stores/app";
import { SETTINGS_TABS, type SettingsTab } from "../../types";
import { isWebTransport } from "../../api/caps";
import ConfigGeneralSection from "./ConfigGeneralSection.vue";
import ConfigPetSection from "./ConfigPetSection.vue";
import ConfigWebdavSection from "./ConfigWebdavSection.vue";
import ConfigTimingSection from "./ConfigTimingSection.vue";
import ConfigDataSection from "./ConfigDataSection.vue";
import ConfigModelsSection from "./ConfigModelsSection.vue";
import ConfigPluginsSection from "./ConfigPluginsSection.vue";
import ConfigFeedbackSection from "./ConfigFeedbackSection.vue";
import ConfigUpdateSection from "./ConfigUpdateSection.vue";

const app = useAppStore();

// ── 配置加载失败的可见化（task-9 1️⃣ 第 4 处，闭环 app.ts 的 configLoadError）──────────
// 只在**容器形态**渲染：桌面今天没有这个横幅，加上去就是改桌面既有 UI（红线）。
// 代价如实写在这里：桌面若哪天后端读配置失败，仍然只有默认值、没有提示 —— 那是
// "不改桌面"换来的，不是遗漏。要放开需要用户明确批准。
// 文案**直出后端原文**，不二次加工成"加载失败"：容器里 load_config 在 DENY 表里，
// 后端给的正是"配置由 /api/config 统一管理，请用管理 API"这类可指导行动的句子。
const configError = computed(() => (isWebTransport() && app.configLoadError ? String(app.configLoadError) : ""));


/** 模块懒挂载：首次切到才挂载（配置拉取 / 状态探测不白跑），之后 v-show 保活 */
const visited = ref<Record<string, boolean>>({});
watch(
  () => (app.settingsOpen ? app.settingsTab : ""),
  (t) => {
    if (t) visited.value[t] = true;
  },
  { immediate: true }
);

// 设置关闭时刷新插件状态：安装/卸载发生在弹窗内，关闭后侧栏入口要立刻跟着变
watch(
  () => app.settingsOpen,
  (open) => { if (!open) app.refreshPlugins(); }
);

/** 设置导航：内置页签固定，「外置插件」常驻在「模型与网关」与「反馈与需求」之间（仅桌面端）。
 *  不能按「已安装插件数」显隐——没装插件时页签若消失，「导入插件」就没了入口，第一个插件永远装不上。 */
const webMode = isWebTransport();
/** 这两个页签在容器形态**整块不渲染**（不是置灰）——理由与"灰 + 原因"不同：
 *   · 「数据与备份」整页都在问本机数据目录（getDataDirInfo / openDataDir / restoreBackup…），
 *     这些命令注册在 electron/backend/ipc.cjs，容器的 collectCommands() 只收四模块，
 *     所以它们在容器里既不在命令表也不在 DENY 表 —— 打开就是清一色 404，比 403 更难看；
 *     容器侧的备份是 `GET /api/backup`，入口已在「服务总览」的动作条上。
 *   · 「检查更新」是主程序自更新（下载 nsis 包 + 装完重启），服务器形态升级走
 *     `docker compose pull && up -d`，把这两个能力并排放着会让人以为容器能自更新。
 *  这两条的替代路径都写进 deploy/backup-restore.md 与 deploy/upgrade.md，不靠界面记。 */
const WEB_HIDDEN_TABS: SettingsTab[] = ["data", "update"];
const tabs = computed(() => {
  const list = SETTINGS_TABS.filter((t) => !(webMode && WEB_HIDDEN_TABS.includes(t.key))).slice();
  if (webMode) return list;
  const at = list.findIndex((t) => t.key === "feedback");
  list.splice(at < 0 ? list.length : at, 0, {
    key: "plugins" as const,
    name: "外置插件",
    icon: "ph-puzzle-piece",
    desc: "导入 · 启停 · 更新 · 卸载",
  });
  return list;
});

// 页签兜底：用户上次可能停在已隐藏的页（桌宠组件 2026-11-09 起暂时隐藏）。
// 不做这层，打开设置会落在一个既没有左列按钮、也没有内容分支的空白页 —— 看起来像设置坏了。
watch(
  [() => app.settingsOpen, tabs],
  ([open, list]) => {
    if (!open) return;
    if (!list.some((t) => t.key === app.settingsTab)) app.settingsTab = "general";
  },
  { immediate: true }
);

/** 弹窗尺寸固定为「主窗口的 3/4」，并随窗口缩放等比变化。
 *  为什么不再按页签切宽度：旧逻辑给 models / plugins / pet 三页单独放宽到 1040 / 940，
 *  其余 780 —— 切页签时弹窗会跳一下尺寸，且这套固定值在主窗口本来就只有 ~900px 宽时
 *  直接顶到 max-width 兜底，宽度差被抹平，"按页放宽"实际并不成立。
 *  现在统一走 75vw / 75vh：宽、高都跟窗口成固定比例，切页签尺寸不动，拖窗口即等比缩放。
 *  小窗口（<800px）强制贴边（100vw - 24px），但绝不回退到 min(固定px, ...) 混合口径。 */
const winW = ref(window.innerWidth);
const winH = ref(window.innerHeight);
const onWinResize = () => {
  winW.value = window.innerWidth;
  winH.value = window.innerHeight;
};
// VueUse 托管监听，组件卸载自动解绑（本组件在 App.vue 常驻挂载，不会反复装卸）
useEventListener(window, "resize", onWinResize, { passive: true });

/** 3/4 主窗口；窄窗口（<800px）走贴边 */
const dialogWidth = computed(() => {
  if (winW.value < 800) return `${Math.max(winW.value - 24, 0)}px`;
  return `${Math.round(winW.value * 0.75)}px`;
});
/** 高度同理取窗口 3/4，矮窗口（<560px）贴边 */
const dialogHeight = computed(() => {
  if (winH.value < 560) return `${Math.max(winH.value - 24, 0)}px`;
  return `${Math.round(winH.value * 0.75)}px`;
});
/** 内部版式：sd-layout 撑满 body 的 100% 高（见样式层），弹窗整体走纵向 flex：
 *  header 固定不参与伸缩，剩余高度整份给 body，超高由右列 sd-scroll 自己滚。 */
</script>

<template>
  <el-dialog
    v-model="app.settingsOpen"
    class="settings-dialog sd-dialog"
    :width="dialogWidth"
    :style="{ height: dialogHeight }"
    align-center
    append-to-body
  >
      <template #header>
        <div>
          <div class="sd-title">设置</div>
        </div>
      </template>
    <div class="sd-layout">
      <div class="sd-nav">
        <button
          v-for="t in tabs"
          :key="t.key"
          class="sd-nav-btn"
          :class="{ active: app.settingsTab === t.key }"
          @click="app.settingsTab = t.key"
        >
          <i class="ph" :class="t.icon"></i>
          <span class="sd-nav-txt">
            <b>{{ t.name }}</b>
            <small v-if="t.desc">{{ t.desc }}</small>
          </span>
        </button>
      </div>
      <div class="sd-scroll">
        <!-- 容器形态：配置没加载成功时必须说清楚，否则界面渲染的是默认值、
             用户改完刷新就丢却不知原因（app.ts 的 configLoadError 到此闭环）。
             v-if 绑的是 configError，桌面恒为空串 → 该节点压根不渲染。 -->
        <div
          v-if="configError"
          role="alert"
          style="margin:0 0 12px;padding:10px 12px;border-radius:10px;border:1px solid rgba(230,162,60,.45);background:rgba(230,162,60,.10);color:var(--el-color-warning,#e6a23c);font-size:12.5px;line-height:1.6"
        >
          <b>配置未加载，当前显示的是默认值</b>
          <div style="margin-top:4px;opacity:.9">{{ configError }}</div>
        </div>
        <div v-if="visited.general" v-show="app.settingsTab === 'general'" class="sd-pane"><ConfigGeneralSection /></div>
        <!-- 桌宠组件：独立悬浮窗模块（electron/pet/）的控制台，懒挂载同上 -->
        <div v-if="visited.pet" v-show="app.settingsTab === 'pet'" class="sd-pane"><ConfigPetSection /></div>
        <div v-if="visited.webdav" v-show="app.settingsTab === 'webdav'" class="sd-pane"><ConfigWebdavSection /></div>
        <div v-if="visited.timing" v-show="app.settingsTab === 'timing'" class="sd-pane"><ConfigTimingSection /></div>
        <div v-if="visited.data" v-show="app.settingsTab === 'data'" class="sd-pane"><ConfigDataSection /></div>
        <div v-if="visited.models" v-show="app.settingsTab === 'models'" class="sd-pane"><ConfigModelsSection /></div>
        <!-- 外置插件：独立页签常驻（桌面端），未安装时页内是空态导入引导 -->
        <div v-if="visited.plugins" v-show="app.settingsTab === 'plugins'" class="sd-pane">
          <ConfigPluginsSection />
        </div>
        <div v-if="visited.feedback" v-show="app.settingsTab === 'feedback'" class="sd-pane"><ConfigFeedbackSection /></div>
        <!-- 检查更新：软件更新独立页签（原在通用内整体搬入），更新通知 / 托盘跳转也落到这里 -->
        <div v-if="visited.update" v-show="app.settingsTab === 'update'" class="sd-pane"><ConfigUpdateSection /></div>
      </div>
    </div>
  </el-dialog>
</template>

<style scoped>
.sd-title {
  font-size: 15px;
  font-weight: 700;
}
.sd-sub {
  font-size: 11px;
  color: var(--text-3);
  margin-top: 2px;
}
/* 弹窗本体（.settings-dialog / .sd-dialog）的尺寸、max-height 与 flex 高度链写在文件末尾的非 scoped <style>：
   el-dialog 开启 append-to-body 后会被 Teleport 到 body，scoped 的 data-v-* 不会落到 .el-dialog 节点上。 */
/* 版式容器：填满 body 通过 flex 分配到的全部高度；min-height:0 让右列 .sd-scroll 可以独立滚动 */
.sd-layout {
  flex: 1 1 0;
  min-height: 0;
  display: grid;
  grid-template-columns: 176px minmax(0, 1fr);
  /* 单行高度锁定为容器高度：不用 auto 行，否则右列内容会把行撑高、导致 .sd-scroll 拿不到固定高度而不滚动 */
  grid-template-rows: minmax(0, 1fr);
  gap: 14px;
  overflow: hidden;
}
.sd-nav {
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
  padding: 2px;
  border-right: 1px solid var(--line);
}
.sd-nav-btn {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--r-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2);
  text-align: left;
  cursor: pointer;
  font-family: var(--font-ui);
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.sd-nav-btn:hover {
  background: rgba(255, 255, 255, 0.05);
  color: var(--text);
}
:root[data-theme="light"] .sd-nav-btn:hover {
  background: rgba(15, 23, 42, 0.045);
}
.sd-nav-btn.active {
  background: var(--accent-dim);
  border-color: var(--accent-line);
  color: var(--accent-strong);
}
.sd-nav-btn > .ph {
  font-size: 16px;
  flex-shrink: 0;
}
.sd-nav-txt {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.sd-nav-txt b {
  font-size: 12.5px;
  font-weight: 600;
}
.sd-nav-txt small {
  font-size: 10px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sd-nav-btn.active .sd-nav-txt small {
  color: var(--accent-strong);
  opacity: 0.75;
}
/* 右列内容：撑满 sd-layout 的整行高，超出滚动（min-height:0 是 grid 子项可滚的关键，
   否则内容会把行高撑开、弹窗就跟着长高，等于回到旧 bug） */
.sd-scroll {
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 2px 6px 2px 2px;
}
/* 页签外层 div：允许收缩（min-width/height:0 让内部宽表格不撑破右列），
   不设 height:100% —— 内容不足一屏时若强撑满会在弹窗底部留一大块空白；
   纵向滚动统一交给父级 .sd-scroll，内容组件（flex 列）按自身高度铺开即可 */
.sd-pane {
  flex: none;
  min-width: 0;
  min-height: 0;
}
</style>

<style>
/* 全局样式：用唯一类名限定作用范围。
   el-dialog 的 append-to-body 让 .el-dialog 节点位于 body 下而非组件根内，父组件 scoped 的 data-v-* 不会落在它上面，
   因此 max-height / flex 高度链 / 窄窗口兜底必须写在这里，否则 body 不参与伸缩（此前 dialog 高 675px 而 body 高达 1180px）。 */
.el-dialog.settings-dialog {
  max-width: calc(100vw - 48px);
}
/* 本弹窗：尺寸固定为主窗口的 3/4（宽高各 :style 绑定，见 script 的 dialogWidth / dialogHeight），
   窗口 resize 即等比缩放；min/max 只做"贴窗口边界"的兜底，不是 min(固定px,…) 的混合口径 */
.el-dialog.sd-dialog {
  min-width: 680px;
  min-height: 420px;
  max-height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
/* 头部固定高，弹性盒里不参与伸缩 */
.el-dialog.sd-dialog .el-dialog__header {
  flex: none;
  margin-right: 0;
}
/* body 不再写死 min(640px,…)：弹窗高度已由外层定死，剩余空间整份交给 body，
   body 内部再分配（左列导航 / 右列内容），超高由右列自己滚 */
.el-dialog.sd-dialog .el-dialog__body {
  flex: 1 1 0;
  min-height: 0;
  padding: 14px 16px 16px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
/* 窄窗口兜底：680px 最小宽会顶出小窗口（比如半屏），此时让位给"贴边"，
   与 script 里 <800px 强制贴边的口径一致 */
@media (max-width: 760px) {
  .el-dialog.sd-dialog {
    min-width: 0;
  }
}
/* 矮窗口兜底：420px 最小高同理 */
@media (max-height: 480px) {
  .el-dialog.sd-dialog {
    min-height: 0;
  }
}
</style>
