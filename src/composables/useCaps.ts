/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-03
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 能力门控的界面层薄封装（Docker 方案 P1.3）：把 capabilities 下发的 features / commands /
// realtime 变成控件可直接绑定的 { disabled, reason }。
//
// 为什么必须存在：后端早就下发了 features.serviceControl=false、fileDialog=false 与
// realtime.memory=false，但 src/ 全仓没有任何一处消费（唯一的下发处是
// gateway/src/index.cjs 的 capabilities，唯一的"消费"是类型声明）。结果就是：
//   · 网关总览的「启动/停止服务」按钮在容器里照样亮着，点了才 403；
//   · 记忆/提示词面板挂着看起来实时的进度条，而这两条广播链路在容器里根本接不通。
// 一个没人读的下发字段，和没下发等价 —— 本文件就是把它读掉的那一层。
//
// 铁律：桌面形态 caps 为 null，所有函数都回落成"能力齐全、不禁用"，桌面界面逐字不变。
import { computed } from "vue";
import { commandMode, denyReason, feature, isWebTransport, moduleEnabled, realtimeOf, type CommandMode, type RealtimeCaps } from "../api/caps";

export interface ActionGate {
  /** 控件是否禁用（桌面恒 false） */
  disabled: boolean;
  /** 禁用原因（未禁用为空串），可直接喂给 el-tooltip / title */
  reason: string;
  /** 是否应该整个不渲染（比"灰着"更适合"这形态压根没这东西"的场合，如窗口三键） */
  hidden: boolean;
}

/** 命令模式：桌面返回 undefined（调用方按"允许"处理） */
export function modeOfCommand(cmd: string): CommandMode | undefined {
  return commandMode(cmd);
}

/**
 * 按钮级门控。只在服务端把该命令标为 deny 时才禁用/隐藏。
 * write 档不禁用：只读令牌点写操作会得到后端的明确 403 文案，那是"权限不够"而不是
 * "这形态不能做"，两者不能混成一个灰按钮（旧总纲 §4.1 的判定）。
 */
export function gate(cmd: string): ActionGate {
  const mode = commandMode(cmd);
  const denied = mode === "deny";
  return { disabled: denied, reason: denied ? denyReason(cmd) || "" : "", hidden: denied };
}

/** 响应式版本：能力清单在应用挂载前探测完成，之后不再变，用 computed 只是让模板写法统一 */
export function useActionGate(cmd: string) {
  return computed<ActionGate>(() => gate(cmd));
}

/** 形态判定：浏览器里由网关托管（有 caps）才为真；桌面恒 false */
export function useWebMode(): boolean {
  return isWebTransport();
}

/** 板块是否可用（桌面恒 true） */
export function useModuleEnabled(key: string): boolean {
  return moduleEnabled(key);
}

/** 能力位为 false 时应当隐藏控件（如 serviceControl=false → 窗口三键、启停大按钮） */
export function useFeatureHidden(name: string): boolean {
  return feature(name) === false;
}

/** 文件选择类入口是否要换成"粘贴/上传"形态 */
export function useNoFileDialog(): boolean {
  return feature("fileDialog") === false;
}

/** 某板块的事件流是否接得通；不通则界面标「非实时（轮询）」 */
export function useRealtime(section: keyof RealtimeCaps): boolean {
  return realtimeOf(section);
}
