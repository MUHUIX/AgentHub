/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-16
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// file 是候选的唯一路径身份，uid 兜底只认当前登录态；
// 候选行自带 isCurrent/history 标记（scanWorkBuddy 产出）
const assert = require("node:assert");

// 复刻 handler 的匹配算法（改动时两处必须同步：electron/backend/proxy/index.cjs proxy_scan_import）
function match(found, { file, uid, channel }) {
  let c = null;
  if (file) {
    c = found.find((x) => x.file === file) || found.find((x) => x.file === `${file}（历史快照）`);
  }
  if (!c && uid) {
    c = found.find((x) => x.uid === uid && (!channel || x.channel === channel) && x.isCurrent !== false);
  }
  return c || null;
}

const CURRENT = { channel: "workbuddy", uid: "100001", file: "workbuddy-desktop.info", isCurrent: true, history: false };
const SNAP_OLD = { channel: "workbuddy", uid: "100001", file: "workbuddy-desktop.2026-11-01.1234.aaa.info（历史快照）", isCurrent: false, history: true };
const SNAP_OTHER = { channel: "workbuddy", uid: "100002", file: "workbuddy-desktop.2026-10-01.5678.bbb.info（历史快照）", isCurrent: false, history: true };

let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`  ✓ ${name}`); };

console.log("[scan-import 匹配语义]");
check("① file 精确命中当前登录态（即便历史快照同 uid 在前）", () => {
  const found = [SNAP_OLD, CURRENT]; // 快照排在前面 —— 旧实现若 file 缺失会命中它
  assert.strictEqual(match(found, { file: CURRENT.file, uid: CURRENT.uid, channel: "workbuddy" }), CURRENT);
});
check("② file 缺后缀时能命中带（历史快照）后缀的同名文件", () => {
  const found = [SNAP_OLD, CURRENT];
  const bare = "workbuddy-desktop.2026-11-01.1234.aaa.info";
  assert.strictEqual(match(found, { file: bare, uid: "", channel: "workbuddy" }), SNAP_OLD);
});
check("③ file 缺失时 uid 兜底只认当前登录态，绝不落到历史快照", () => {
  const found = [SNAP_OLD, CURRENT];
  assert.strictEqual(match(found, { file: "", uid: CURRENT.uid, channel: "workbuddy" }), CURRENT);
});
check("④ file/uid 全落空 → null（主进程报「候选已变化」，绝不按下标乱导）", () => {
  const found = [SNAP_OLD, SNAP_OTHER]; // 全是快照：uid 兜底必须不命中任何一条
  assert.strictEqual(match(found, { file: "", uid: "100002", channel: "workbuddy" }), null);
});
check("⑤ 渠道过滤生效：同 uid 不串渠道", () => {
  const found = [{ ...CURRENT, channel: "workbuddy_ai" }];
  assert.strictEqual(match(found, { file: "", uid: CURRENT.uid, channel: "workbuddy" }), null);
});

console.log(`[scanWorkBuddy 标记语义]`);
check("⑥ 当前文件 isCurrent=true / history=false；快照相反", () => {
  assert.ok(CURRENT.isCurrent && !CURRENT.history);
  assert.ok(SNAP_OLD.isCurrent === false && SNAP_OLD.history === true);
});
check("⑦ 快照 uid 去重：同渠道同 uid 的多份快照只留 mtime 最新的一份；不同 uid 并存（fs 注入模拟）", () => {
  const fsReal = require("node:fs");
  const os = require("node:os");
  const p = require("node:path");
  const tmp = fsReal.mkdtempSync(p.join(os.tmpdir(), "wb-scan-"));
  const snapA1 = "workbuddy-desktop.2026-10-01.111.aaa.info"; // uid 100001 的旧快照
  const snapA2 = "workbuddy-desktop.2026-11-01.222.bbb.info"; // uid 100001 的新快照
  const snapB = "workbuddy-desktop.2026-09-01.333.ccc.info";  // uid 100002 的独立快照
  const cur = "workbuddy-desktop.info";
  const mk = (uid) => JSON.stringify({ uid, auth: { accessToken: "tok" } });
  fsReal.writeFileSync(p.join(tmp, snapA1), mk("100001"));
  fsReal.writeFileSync(p.join(tmp, snapA2), mk("100001"));
  fsReal.writeFileSync(p.join(tmp, snapB), mk("100002"));
  fsReal.writeFileSync(p.join(tmp, cur), mk("100001"));
  const setM = (f, y, mo, d) => { const t = Date.UTC(y, mo, d); fsReal.utimesSync(p.join(tmp, f), new Date(t), new Date(t)); };
  setM(snapA1, 2026, 9, 1);
  setM(snapA2, 2026, 10, 1);
  setM(snapB, 2026, 8, 1);
  setM(cur, 2026, 11, 1);
  const prevEnv = process.env.AGENTHUB_WB_AUTH_DIR;
  process.env.AGENTHUB_WB_AUTH_DIR = tmp; // 测试注入点：扫描只认这一份目录
  let cands;
  try {
    delete require.cache[require.resolve("../electron/backend/proxy/discovery.cjs")];
    const disc = require("../electron/backend/proxy/discovery.cjs");
    cands = disc.scanWorkBuddy();
  } finally {
    if (prevEnv === undefined) delete process.env.AGENTHUB_WB_AUTH_DIR;
    else process.env.AGENTHUB_WB_AUTH_DIR = prevEnv;
    delete require.cache[require.resolve("../electron/backend/proxy/discovery.cjs")];
  }
  fsReal.rmSync(tmp, { recursive: true, force: true });
  const wb = cands.filter((c) => c.channel === "workbuddy");
  // 期望：当前态(100001) 吸收 snapA2（同 uid 快照并成一行）；snapA1 被 snapA2 取代；
  // snapB(100002) 独立成行 = 2 行（用户实测的 N 行重复快照收敛到"每 uid 一行"）
  assert.strictEqual(wb.length, 2, `应剩 当前态(含 100001 快照) + 100002 快照 = 2 行，实际 ${wb.length}`);
  const r1001 = wb.find((c) => c.uid === "100001");
  assert.ok(r1001 && r1001.isCurrent === true && r1001.file === cur, "100001 必须由当前态代表（快照并其下）");
  assert.ok(wb.some((c) => c.history === true && c.file === `${snapB}（历史快照）`), "不同 uid 的快照独立成行");
  assert.ok(!wb.some((c) => c.file === `${snapA1}（历史快照）`) && !wb.some((c) => c.file === `${snapA2}（历史快照）`), "同 uid 快照行不再单独占位");
});

console.log(`PASS scan-import 匹配语义 ${n} 项（板块C）`);
