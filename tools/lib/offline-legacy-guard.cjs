"use strict";
/**
 * 已下线链路测试脚本的显式跳过守卫。
 *
 * 用途：本仓有若干针对旧转发链路（proxy/server.cjs）写的自测脚本，被测模块已随链路一起下线，
 * 但脚本本身仍有参考价值（里面是对真实边界条件的断言，重写一遍成本不低）。
 *
 * 它们此前的状态是「require 一个不存在的文件」：
 *   · 手动跑 → 抛 MODULE_NOT_FOUND 长堆栈，看起来像环境问题，容易被当成"我环境不对"而忽略；
 *   · 不在闸内 → 于是没有任何地方显示"这批回归其实没在跑"。
 * 两种情况下问题都等同于从未被发现。
 *
 * 本守卫把状态改成显式 SKIP：读得出原因，也提醒它需要迁移而不是放着。
 * 判据迁移到 localgw 数据面之后，应当**同时删掉这一行 require**，让脚本回到真实断言。
 */
const target = "../electron/backend/proxy/server.cjs";
try {
  require.resolve(target);
} catch {
  console.log("SKIP  本脚本依赖已下线的 proxy/server.cjs；判据迁移到 localgw 后请删除本守卫");
  process.exit(0);
}
module.exports = {};
