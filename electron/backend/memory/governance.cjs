/**
 * AgentHub · 记忆中枢（Memory Hub）
 * Copyright (c) 2026 沐晖 (MUHUIX)
 * https://github.com/MUHUIX/AgentHub
 * 本文件为开源项目 AgentHub 的组成部分，作者保留署名权；依据开源协议使用时禁止删除本声明。
 */

// 记忆治理：只做「体检 + 可回滚的软归档」，不直接删文件。
//
// 治理状态写在本机侧表 mem_repair_state（不参与同步），所以：
//   · 老用户升级后，历史文件一条都不会被改；
//   · 冷存/归档只是「本机不展示、不参与检索/蒸馏」，文件仍在；
//   · 回滚 = 清掉侧表字段，完全可逆。
//
// 只有用户手动点「执行修复」才会 apply；自动任务默认只 scan。
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DAY = 86400000;

function clampInt(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(Math.round(n), min), max);
}

function normTitle(s) {
  return String(s == null ? "" : s)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，。！？；：、,.!?;:'"“”‘’（）()\[\]【】<>《》_\-—…·]/g, "")
    .trim();
}

function bigrams(s) {
  const t = String(s == null ? "" : s).toLowerCase().replace(/\s+/g, "");
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function pickCanonical(items) {
  return [...items].sort((a, b) => {
    if ((b.pinned || 0) !== (a.pinned || 0)) return (b.pinned || 0) - (a.pinned || 0);
    if ((b.starred || 0) !== (a.starred || 0)) return (b.starred || 0) - (a.starred || 0);
    if ((b.importance || 0) !== (a.importance || 0)) return (b.importance || 0) - (a.importance || 0);
    if ((b.size || 0) !== (a.size || 0)) return (b.size || 0) - (a.size || 0);
    return (a.created || 0) - (b.created || 0);
  })[0];
}

function protectedRow(r) {
  return !!(r && (r.pinned || r.starred || (r.importance || 0) >= 5 || String(r.type || "") === "glossary"));
}

class MemoryGovernance {
  constructor({ service, getConfig, emit } = {}) {
    this.service = service;
    this.getConfig = getConfig || (() => (service ? service.flat() : {}));
    this.emit = emit || (() => {});
    this.rootDir = service ? service.root : "";
  }

  get db() {
    return this.service && this.service.index ? this.service.index.db : null;
  }

  get writable() {
    return !!(this.service && this.service.index && !this.service.index.readOnly);
  }

  _cfg(key, def) {
    const flat = this.getConfig() || {};
    const v = flat[key];
    return v === undefined || v === null || v === "" ? def : v;
  }

  _num(key, def, min, max) {
    return clampInt(this._cfg(key, def), def, min, max);
  }

  _dir() {
    return path.join(this.rootDir, "reports", "governance");
  }

  _ensureDir() {
    fs.mkdirSync(this._dir(), { recursive: true });
  }

  _writeJson(rel, obj) {
    const p = path.join(this.rootDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, p);
  }

  _readJson(rel) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.rootDir, rel), "utf8"));
    } catch {
      return null;
    }
  }

  _runId() {
    return `gov_${new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}_${crypto.randomBytes(3).toString("hex")}`;
  }

  _activeWhere(alias = "m", includeCold = false, includeArchived = false) {
    const a = alias || "m";
    const parts = [`(${a}.valid_to IS NULL OR ${a}.valid_to > ${Date.now()})`];
    if (!includeCold) {
      parts.push(`NOT EXISTS (SELECT 1 FROM mem_repair_state s WHERE s.mem_id=${a}.id AND s.path=${a}.path AND s.cold_at IS NOT NULL)`);
    }
    if (!includeArchived) {
      parts.push(`NOT EXISTS (SELECT 1 FROM mem_repair_state s2 WHERE s2.mem_id=${a}.id AND s2.path=${a}.path AND s2.archived_at IS NOT NULL)`);
    }
    return parts.join(" AND ");
  }

  _count(sql, ...params) {
    try {
      const row = this.db.prepare(sql).get(...params);
      return row ? Number(row.c || 0) : 0;
    } catch {
      return 0;
    }
  }

  _layerCounts() {
    const rows = this.db.prepare("SELECT layer, COUNT(*) AS c FROM mem GROUP BY layer").all();
    const out = { l1: 0, l2: 0, meta: 0, other: 0, total: 0 };
    for (const r of rows) {
      const k = String(r.layer || "other");
      out[k] = Number(r.c || 0);
      out.total += Number(r.c || 0);
    }
    return out;
  }

  _activeLayerCounts() {
    const now = Date.now();
    const base = `FROM mem m WHERE (m.valid_to IS NULL OR m.valid_to > ?)
      AND NOT EXISTS (SELECT 1 FROM mem_repair_state s WHERE s.mem_id=m.id AND s.path=m.path AND (s.cold_at IS NOT NULL OR s.archived_at IS NOT NULL))`;
    const l1 = this._count(`SELECT COUNT(*) AS c ${base} AND m.layer='l1'`, now);
    const l2 = this._count(`SELECT COUNT(*) AS c ${base} AND m.layer='l2'`, now);
    return { l1, l2, total: l1 + l2 };
  }

  _pendingCounts() {
    const rows = this.db.prepare(`
      SELECT layer, COUNT(*) AS c FROM mem
      WHERE dedup_status='pending' AND (valid_to IS NULL OR valid_to > ?)
      GROUP BY layer
    `).all(Date.now());
    const out = { l1: 0, l2: 0, total: 0 };
    for (const r of rows) {
      out[String(r.layer || "other")] = Number(r.c || 0);
      out.total += Number(r.c || 0);
    }
    return out;
  }

  _noiseCandidates(limit = 0) {
    const where = [
      "m.layer='l1'",
      "COALESCE(m.pinned,0)=0",
      "COALESCE(m.starred,0)=0",
      "COALESCE(m.importance,3)<5",
      "m.path NOT LIKE 'profile/%'",
      "(m.valid_to IS NULL OR m.valid_to > ?)",
      `NOT EXISTS (SELECT 1 FROM mem_repair_state s WHERE s.mem_id=m.id AND s.path=m.path AND (s.cold_at IS NOT NULL OR s.archived_at IS NOT NULL))`,
      `(m.title LIKE '%TodoWrite%' OR m.title LIKE '%Implementation Plan%'
        OR m.title LIKE '<!--%' OR m.title LIKE '<%' OR m.title LIKE '%file_path%'
        OR m.summary LIKE '%TodoWrite%' OR m.summary LIKE '%Implementation Plan%')`,
    ];
    const params = [Date.now()];
    const sql = `SELECT m.id,m.path,m.title,m.summary,m.type,m.layer,m.project,m.size,m.importance,m.pinned,m.starred,m.created
      FROM mem m WHERE ${where.join(" AND ")} ORDER BY m.created DESC${limit ? " LIMIT ?" : ""}`;
    if (limit) params.push(limit);
    return this.db.prepare(sql).all(...params);
  }

  _l2Rows() {
    return this.db.prepare(`
      SELECT m.id,m.path,m.title,m.summary,m.project,m.type,m.importance,m.pinned,m.starred,m.created,m.size
      FROM mem m
      WHERE m.layer='l2' AND (m.valid_to IS NULL OR m.valid_to > ?)
        AND m.path NOT LIKE 'profile/%'
      ORDER BY m.created DESC
    `).all(Date.now());
  }

  _exactGroups() {
    const rows = this._l2Rows().filter((r) => !protectedRow(r) && String(r.type || "") !== "glossary");
    const groups = new Map();
    for (const r of rows) {
      const key = `${r.project || ""}\u0000${r.type || ""}\u0000${normTitle(r.title)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    const out = [];
    for (const items of groups.values()) {
      if (items.length < 2) continue;
      const canonical = pickCanonical(items);
      out.push({
        project: canonical.project || null,
        type: canonical.type || "note",
        title: canonical.title,
        count: items.length,
        canonical: canonical.id,
        ids: items.map((x) => x.id),
        paths: items.map((x) => x.path),
        items,
      });
    }
    out.sort((a, b) => b.count - a.count);
    return out;
  }

  _nearClusters() {
    const rows = this._l2Rows().filter((r) => !protectedRow(r) && String(r.type || "") !== "glossary");
    // 先按项目/类型分桶，避免 1 万多条两两比较把体检拖成几分钟
    const buckets = new Map();
    for (const r of rows) {
      const k = `${r.project || ""}\u0000${r.type || ""}`;
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(r);
    }
    const threshold = Number(this._cfg("governance.nearThreshold", 0.8)) || 0.8;
    const cap = this._num("governance.scanNearCap", 1500, 10, 5000);
    const out = [];
    for (const items0 of buckets.values()) {
      const items = items0.slice(0, cap);
      if (items.length < 2) continue;
      const sets = items.map((r) => bigrams(r.title));
      const parent = items.map((_, i) => i);
      const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
      const union = (a, b) => { const x = find(a), y = find(b); if (x !== y) parent[y] = x; };
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          if (jaccard(sets[i], sets[j]) >= threshold) union(i, j);
        }
      }
      const clusters = new Map();
      for (let i = 0; i < items.length; i++) {
        const root = find(i);
        if (!clusters.has(root)) clusters.set(root, []);
        clusters.get(root).push(items[i]);
      }
      for (const c of clusters.values()) {
        if (c.length < 2) continue;
        const canonical = pickCanonical(c);
        out.push({
          project: canonical.project || null,
          type: canonical.type || "note",
          title: canonical.title,
          count: c.length,
          canonical: canonical.id,
          ids: c.map((x) => x.id),
          paths: c.map((x) => x.path),
          items: c,
        });
      }
    }
    out.sort((a, b) => b.count - a.count);
    return out;
  }

  _evidenceStats() {
    let rows;
    try {
      rows = this.db.prepare(`
        SELECT m.id, f.t_body AS body FROM mem m JOIN mem_fts f ON f.rowid=m.rowid
        WHERE m.layer='l2' AND (m.valid_to IS NULL OR m.valid_to > ?)
      `).all(Date.now());
    } catch {
      return { withEvidence: 0, sets: 0, maxReuse: 0, suspicious: 0 };
    }
    const counts = new Map();
    let withEvidence = 0;
    for (const r of rows) {
      const text = String(r.body || "").replace(/\s+/g, "");
      if (!text.includes("证据")) continue;
      withEvidence++;
      const ms = text.match(/mem_[a-z0-9_]+/gi) || [];
      const uniq = [...new Set(ms.map((x) => x.toLowerCase()))].sort();
      const key = uniq.length ? uniq.join(",") : "(无 id)";
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const values = [...counts.values()];
    return {
      withEvidence,
      sets: counts.size,
      maxReuse: values.length ? Math.max(...values) : 0,
      suspicious: values.filter((n) => n >= 20).length,
      suspiciousRows: values.filter((n) => n >= 20).reduce((s, n) => s + n, 0),
    };
  }

  _evidenceSuspects() {
    let rows;
    try {
      rows = this.db.prepare(`
        SELECT m.id,m.path,m.title,m.importance,m.pinned,m.starred,m.type,f.t_body AS body
        FROM mem m JOIN mem_fts f ON f.rowid=m.rowid
        WHERE m.layer='l2' AND (m.valid_to IS NULL OR m.valid_to > ?)
      `).all(Date.now());
    } catch {
      return [];
    }
    const bySet = new Map();
    for (const r of rows) {
      const text = String(r.body || "").replace(/\s+/g, "");
      if (!text.includes("证据")) continue;
      const ids = (text.match(/mem_[a-z0-9_]+/gi) || []).map((x) => x.toLowerCase());
      const key = ids.length ? [...new Set(ids)].sort().join(",") : "(无 id)";
      if (!bySet.has(key)) bySet.set(key, []);
      bySet.get(key).push(r);
    }
    const out = [];
    for (const items of bySet.values()) {
      if (items.length < 20) continue;
      for (const r of items) if (!protectedRow(r)) out.push(r);
    }
    return out;
  }

  _glossaryGroups() {    return this.db.prepare(`
      SELECT id, COUNT(*) AS c, GROUP_CONCAT(path) AS paths
      FROM mem WHERE path LIKE '%glossary%' GROUP BY id HAVING c > 1 ORDER BY c DESC
    `).all().map((r) => ({ id: r.id, count: Number(r.c || 0), paths: String(r.paths || "").split(",").filter(Boolean) }));
  }

  _profileRows() {
    return this.db.prepare("SELECT id,path,title FROM mem WHERE path LIKE 'profile/%' ORDER BY path").all();
  }

  _coldCandidates(limit = 0) {
    const maxBytes = this._num("l1.cold.coldMaxBytes", 300, 80, 5000);
    const minAge = this._num("l1.cold.coldMinAgeDays", 90, 7, 3650);
    const maxImp = this._num("l1.cold.coldMaxImportance", 3, 1, 5);
    const before = Date.now() - minAge * DAY;
    const where = [
      "m.layer='l1'",
      "m.type='daily'",
      "m.size < ?",
      "m.created < ?",
      "COALESCE(m.importance,3) <= ?",
      "COALESCE(m.pinned,0)=0",
      "COALESCE(m.starred,0)=0",
      "m.path NOT LIKE 'profile/%'",
      "(m.valid_to IS NULL OR m.valid_to > ?)",
      `NOT EXISTS (SELECT 1 FROM mem_repair_state s WHERE s.mem_id=m.id AND s.path=m.path AND (s.cold_at IS NOT NULL OR s.archived_at IS NOT NULL))`,
    ];
    const params = [maxBytes, before, maxImp, Date.now()];
    const sql = `SELECT m.id,m.path,m.title,m.size,m.importance,m.created FROM mem m
      WHERE ${where.join(" AND ")} ORDER BY m.created ASC${limit ? " LIMIT ?" : ""}`;
    if (limit) params.push(limit);
    return this.db.prepare(sql).all(...params);
  }

  _capInfo() {
    const maxPer = this._num("governance.maxL2PerProject", 120, 20, 5000);
    const rows = this.db.prepare(`
      SELECT m.id,m.path,m.title,m.project,m.type,m.importance,m.pinned,m.starred,m.created,m.size
      FROM mem m WHERE m.layer='l2' AND (m.valid_to IS NULL OR m.valid_to > ?)
        AND m.path NOT LIKE 'profile/%'
        AND NOT EXISTS (SELECT 1 FROM mem_repair_state s WHERE s.mem_id=m.id AND s.path=m.path AND (s.cold_at IS NOT NULL OR s.archived_at IS NOT NULL))
      ORDER BY m.project, m.created DESC
    `).all(Date.now());
    const byProject = new Map();
    for (const r of rows) {
      const k = r.project || "(general)";
      if (!byProject.has(k)) byProject.set(k, []);
      byProject.get(k).push(r);
    }
    let projectsOver = 0;
    let wouldArchive = 0;
    const samples = [];
    for (const [project, items] of byProject) {
      const eligible = items.filter((r) => !protectedRow(r));
      if (eligible.length <= maxPer) continue;
      projectsOver++;
      const sorted = [...eligible].sort((a, b) => {
        const as = (a.pinned ? 1e9 : 0) + (a.importance || 0) * 1e7 + (a.size || 0);
        const bs = (b.pinned ? 1e9 : 0) + (b.importance || 0) * 1e7 + (b.size || 0);
        return bs - as || (a.created || 0) - (b.created || 0);
      });
      const keep = new Set(sorted.slice(0, maxPer).map((r) => r.id));
      const cut = sorted.filter((r) => !keep.has(r.id));
      wouldArchive += cut.length;
      if (samples.length < 8) samples.push({ project, total: items.length, eligible: eligible.length, archive: cut.length });
    }
    return { maxPer, projectsOver, wouldArchive, samples };
  }

  _repairStateCounts() {
    try {
      const r = this.service.index.repairCounts() || {};
      return {
        rows: Number(r.total || 0),
        cold: Number(r.cold || 0),
        archived: Number(r.archived || 0),
        distilled: Number(r.distilled || 0),
        weak: Number(r.weak || 0),
      };
    } catch {
      return { rows: 0, cold: 0, archived: 0, distilled: 0, weak: 0 };
    }
  }

  scan(opts = {}) {
    if (!this.db) throw new Error("记忆索引未打开");
    const started = Date.now();
    const layers = this._layerCounts();
    const active = this._activeLayerCounts();
    const pending = this._pendingCounts();
    const noise = this._noiseCandidates(0);
    const exact = this._exactGroups();
    const near = this._nearClusters();
    const cold = this._coldCandidates(0);
    const cap = this._capInfo();
    const profile = this._profileRows();
    const glossary = this._glossaryGroups();
    const evidence = this._evidenceStats();
    const repair = this._repairStateCounts();

    const report = {
      version: 1,
      generatedAt: new Date().toISOString(),
      ms: Date.now() - started,
      layers,
      active,
      ratio: active.l1 ? Number((active.l2 / active.l1).toFixed(4)) : 0,
      pending,
      noise: { count: noise.length, sample: noise.slice(0, 10).map((r) => ({ id: r.id, title: r.title, path: r.path })) },
      exact: {
        groups: exact.length,
        rows: exact.reduce((s, g) => s + g.count, 0),
        sample: exact.slice(0, 10).map((g) => ({ title: g.title, project: g.project, count: g.count, canonical: g.canonical })),
      },
      near: {
        clusters: near.length,
        rows: near.reduce((s, g) => s + g.count, 0),
        threshold: Number(this._cfg("governance.nearThreshold", 0.8)) || 0.8,
        sample: near.slice(0, 10).map((g) => ({ title: g.title, project: g.project, count: g.count, canonical: g.canonical })),
      },
      cold: { count: cold.length, sample: cold.slice(0, 10).map((r) => ({ id: r.id, title: r.title, size: r.size, created: r.created })) },
      cap: { ...cap, rows: undefined },
      profile: { count: profile.length, sample: profile.slice(0, 10) },
      glossary: { groups: glossary.length, rows: glossary.reduce((s, g) => s + g.count, 0), sample: glossary.slice(0, 10) },
      evidence,
      repair,
      diskHint: "索引体积与 reports/profile 历史体积请用 memory_stats 查看；治理不删文件。",
    };
    if (opts.persist !== false) {
      this._ensureDir();
      this._writeJson("reports/governance/last-scan.json", report);
    }
    this.emit({ type: "governance", phase: "scan", report });
    return report;
  }

  plan(scanReport) {
    const scan = scanReport || this.scan({ persist: false });
    const stages = [
      { id: "noise", title: "归档提示词/工具回显噪声", count: scan.noise.count, default: true, note: "侧表标记，不删文件" },
      { id: "profile", title: "把画像文件移出记忆索引", count: scan.profile.count, default: true, note: "画像仍是派生视图，文件不动" },
      { id: "glossary", title: "修复 glossary 重复 ID", count: scan.glossary.rows, default: true, note: "按路径重写 frontmatter id，有备份" },
      { id: "exact", title: "归档 L2 完全重复", count: Math.max(0, scan.exact.rows - scan.exact.groups), default: true, note: "每组留 1 条，其余侧表归档" },
      { id: "near", title: "归档 L2 标题近重复", count: Math.max(0, scan.near.rows - scan.near.clusters), default: true, note: "字面相似，不调模型" },
      { id: "evidence", title: "归档证据被大量复用的 L2", count: scan.evidence.suspiciousRows || 0, default: false, note: "旧蒸馏证据复用，侧表归档可恢复" },
      { id: "cold", title: "冷存 90 天前短日志", count: scan.cold.count, default: true, note: "只冷存不删除，可随时恢复" },
      { id: "cap", title: `L2 每项目封顶 ${scan.cap.maxPer} 条`, count: scan.cap.wouldArchive, default: true, note: "超出部分侧表归档" },
      { id: "pending", title: "清理历史 pending 欠账", count: scan.pending.total, default: true, note: "只改标记，不合并内容" },
    ].filter((s) => s.count > 0);
    const id = this._runId();
    const plan = {
      version: 1,
      id,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + this._num("governance.planTtlHours", 24, 1, 168) * 3600000,
      scan: {
        layers: scan.layers,
        active: scan.active,
        ratio: scan.ratio,
        pending: scan.pending,
        noise: scan.noise.count,
        exact: scan.exact,
        near: scan.near,
        cold: scan.cold.count,
        cap: scan.cap,
        profile: scan.profile.count,
        glossary: scan.glossary,
        evidence: scan.evidence,
      },
      stages,
      defaultStages: stages.filter((s) => s.default).map((s) => s.id),
    };
    this._ensureDir();
    this._writeJson(`reports/governance/plan-${id}.json`, plan);
    this._writeJson("reports/governance/last-plan.json", plan);
    this.service.index.setMeta("mem_gov_last_plan", JSON.stringify({ id, createdAt: plan.createdAt, expiresAt: plan.expiresAt }));
    this.emit({ type: "governance", phase: "plan", plan });
    return plan;
  }

  _readPlan(planId) {
    const id = String(planId || "").trim();
    if (!/^gov_[a-z0-9_]+$/i.test(id)) throw new Error("无效的治理计划 id");
    const plan = this._readJson(`reports/governance/plan-${id}.json`);
    if (!plan) throw new Error("治理计划不存在或已被清理");
    if (Number(plan.expiresAt || 0) < Date.now()) throw new Error("治理计划已过期，请重新体检生成");
    return plan;
  }

  _stateAction(kind, keys, rows, extra = {}) {
    return { kind, keys, rows: rows.map((r) => [r.id, r.path]), ...extra };
  }

  _applyState(rows, patch, keys, reason) {
    if (!rows.length) return null;
    for (const r of rows) {
      this.service.index.repairSet(r.id, r.path, { ...patch, updated_at: Date.now() });
    }
    return this._stateAction("state", keys, rows, { reason });
  }

  async apply(planId, stageIds, opts = {}) {
    if (!this.writable) return { ok: false, message: "索引库只读，不能执行治理" };
    const plan = this._readPlan(planId);
    const allowed = new Set(plan.stages.map((s) => s.id));
    const selected = (Array.isArray(stageIds) && stageIds.length ? stageIds : plan.defaultStages)
      .filter((id) => allowed.has(id));
    if (!selected.length) return { ok: false, message: "没有选择任何治理阶段" };

    const runId = this._runId();
    const now = Date.now();
    const actions = [];
    const counts = {};
    const errors = [];

    // 每次 apply 都重新算，不信任磁盘上的旧计划，避免用户改完记忆后按旧名单误伤
    const exact = (selected.includes("exact") || selected.includes("near")) ? this._exactGroups() : [];
    const near = selected.includes("near") ? this._nearClusters() : [];

    const db = this.db;
    const tx = () => {
      for (const stage of selected) {
        try {
          if (stage === "noise") {
            const rows = this._noiseCandidates(0);
            const a = this._applyState(rows, { quality: "noise", cold_at: now, quality_reason: "tool-echo" }, ["quality", "cold_at", "quality_reason"], "noise");
            if (a) actions.push(a);
            counts.noise = rows.length;
          } else if (stage === "profile") {
            const rows = this._profileRows();
            const seen = new Set();
            for (const r of rows) {
              if (!r.path || seen.has(r.path)) continue;
              seen.add(r.path);
              this.service.index.removeByPath(r.path);
            }
            actions.push({ kind: "profile", paths: [...seen] });
            counts.profile = seen.size;
          } else if (stage === "glossary") {
            // 27 个 glossary.md 共用 id: glossary-entries，getById 只能命中最新一条；
            // 按路径给每个文件生成唯一 id，并保留旧文件内容用于回滚。
            let n = 0;
            for (const g of this._glossaryGroups()) {
              const rows = db.prepare("SELECT id,path FROM mem WHERE id = ?").all(g.id);
              for (const row of rows) {
                const rel = row && row.path;
                if (!rel || !/glossary[^/]*\.md$/i.test(rel)) continue;
                const text = this.service.store.read(rel);
                if (text == null) continue;
                const nextId = `glossary-${crypto.createHash("sha1").update(rel).digest("hex").slice(0, 10)}`;
                if (new RegExp(`^id:\\s*${nextId}\\s*$`, "m").test(text)) continue;
                let after;
                if (text.startsWith("---\n")) {
                  const end = text.indexOf("\n---", 4);
                  if (end < 0) continue;
                  const head = text.slice(4, end);
                  const rest = text.slice(end);
                  const nextHead = /^id:\s*.*$/m.test(head)
                    ? head.replace(/^id:\s*.*$/m, `id: ${nextId}`)
                    : `id: ${nextId}\n${head}`;
                  after = `---\n${nextHead}${rest}`;
                } else {
                  after = `---\nid: ${nextId}\ntype: knowledge\nlayer: l2\ntitle: 术语表\n---\n\n${text}`;
                }
                this.service.store.writeAtomic(rel, after, { backup: true });
                this.service.reindexFile(rel, null, { skipTx: true });
                actions.push({ kind: "file", path: rel, before: text });
                n++;
              }
            }
            counts.glossary = n;
          } else if (stage === "exact") {
            let n = 0;
            for (const g of exact) {
              const keep = g.canonical;
              for (const it of g.items) {
                if (it.id === keep) continue;
                const cur = this.service.index.repairGet(it.id, it.path);
                if (cur && cur.archived_at) continue;
                this.service.index.repairSet(it.id, it.path, { archived_at: now, archive_reason: "exact-dup", merged_into: keep, updated_at: now });
                n++;
              }
              actions.push(this._stateAction("state", ["archived_at", "archive_reason", "merged_into"], g.items.filter((x) => x.id !== keep), { reason: "exact-dup", keep }));
            }
            counts.exact = n;
          } else if (stage === "near") {
            let n = 0;
            for (const g of near) {
              const keep = g.canonical;
              for (const it of g.items) {
                if (it.id === keep) continue;
                const cur = this.service.index.repairGet(it.id, it.path);
                if (cur && cur.archived_at) continue;
                this.service.index.repairSet(it.id, it.path, { archived_at: now, archive_reason: "near-dup", merged_into: keep, updated_at: now });
                n++;
              }
              actions.push(this._stateAction("state", ["archived_at", "archive_reason", "merged_into"], g.items.filter((x) => x.id !== keep), { reason: "near-dup", keep }));
            }
            counts.near = n;
          } else if (stage === "evidence") {
            const rows = this._evidenceSuspects();
            const a = this._applyState(rows, { archived_at: now, archive_reason: "evidence-reused" }, ["archived_at", "archive_reason"], "evidence-reused");
            if (a) actions.push(a);
            counts.evidence = rows.length;
          } else if (stage === "cold") {
            const rows = this._coldCandidates(0);
            const a = this._applyState(rows, { cold_at: now, quality_reason: "cold-short-daily" }, ["cold_at", "quality_reason"], "cold");
            if (a) actions.push(a);
            counts.cold = rows.length;
          } else if (stage === "cap") {
            const maxPer = this._num("governance.maxL2PerProject", 120, 20, 5000);
            const rows = db.prepare(`
              SELECT m.id,m.path,m.title,m.project,m.type,m.importance,m.pinned,m.starred,m.created,m.size
              FROM mem m WHERE m.layer='l2' AND (m.valid_to IS NULL OR m.valid_to > ?)
                AND m.path NOT LIKE 'profile/%'
                AND NOT EXISTS (SELECT 1 FROM mem_repair_state s WHERE s.mem_id=m.id AND s.path=m.path AND (s.cold_at IS NOT NULL OR s.archived_at IS NOT NULL))
              ORDER BY m.project, m.created DESC
            `).all(now);
            const by = new Map();
            for (const r of rows) {
              const k = r.project || "(general)";
              if (!by.has(k)) by.set(k, []);
              by.get(k).push(r);
            }
            let n = 0;
            for (const [project, items] of by) {
              const eligible = items.filter((r) => !protectedRow(r));
              if (eligible.length <= maxPer) continue;
              const sorted = [...eligible].sort((a, b) => {
                const as = (a.pinned ? 1e9 : 0) + (a.importance || 0) * 1e7 + (a.size || 0);
                const bs = (b.pinned ? 1e9 : 0) + (b.importance || 0) * 1e7 + (b.size || 0);
                return bs - as || (a.created || 0) - (b.created || 0);
              });
              const keep = new Set(sorted.slice(0, maxPer).map((r) => r.id));
              const cut = sorted.filter((r) => !keep.has(r.id));
              for (const r of cut) {
                this.service.index.repairSet(r.id, r.path, { archived_at: now, archive_reason: "l2-cap", updated_at: now });
              }
              if (cut.length) actions.push(this._stateAction("state", ["archived_at", "archive_reason"], cut, { reason: "l2-cap", project, keep: maxPer }));
              n += cut.length;
            }
            counts.cap = n;
          } else if (stage === "pending") {
            const r = db.prepare("UPDATE mem SET dedup_status='done' WHERE dedup_status='pending' AND (valid_to IS NULL OR valid_to > ?)").run(now);
            counts.pending = Number(r.changes || 0);
            actions.push({ kind: "pending", count: counts.pending });
          }
        } catch (e) {
          errors.push(`${stage}: ${e.message || e}`);
        }
      }
    };

    db.exec("BEGIN IMMEDIATE");
    try {
      tx();
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      return { ok: false, message: `治理事务失败，已回滚：${e.message || e}` };
    }

    const journal = {
      version: 1,
      runId,
      planId: plan.id,
      createdAt: new Date().toISOString(),
      stages: selected,
      counts,
      errors,
      actions,
    };
    this._ensureDir();
    this._writeJson(`reports/governance/run-${runId}.json`, journal);
    this._writeJson("reports/governance/last-run.json", { runId, planId: plan.id, createdAt: journal.createdAt, stages: selected, counts, errors });
    this.service.index.setMeta("mem_gov_last_run", JSON.stringify({ runId, planId: plan.id, createdAt: journal.createdAt, counts }));
    this.emit({ type: "governance", phase: "apply", runId, counts });
    return { ok: true, runId, counts, errors, fresh: this.quickCounts() };
  }

  _readRun(runId) {
    const id = String(runId || "").trim();
    if (!/^gov_[a-z0-9_]+$/i.test(id)) throw new Error("无效的治理记录 id");
    const run = this._readJson(`reports/governance/run-${id}.json`);
    if (!run) throw new Error("治理记录不存在");
    return run;
  }

  rollback(runId) {
    if (!this.writable) return { ok: false, message: "索引库只读，不能回滚" };
    const run = this._readRun(runId);
    let restored = 0;
    const skipped = [];
    for (const a of run.actions || []) {
      if (a.kind === "state" && Array.isArray(a.rows)) {
        for (const [id, rel] of a.rows) {
          this.service.index.repairClear(id, rel, a.keys || []);
          restored++;
        }
      } else if (a.kind === "profile") {
        skipped.push("画像索引行不回填（画像本就是派生视图，重新打开画像页会重新生成）");
      } else if (a.kind === "file" && a.path && typeof a.before === "string") {
        // glossary frontmatter id 回滚：把原文件写回，再重建该文件索引
        this.service.store.writeAtomic(a.path, a.before, { backup: true });
        this.service.reindexFile(a.path);
        restored++;
      } else if (a.kind === "pending") {
        skipped.push("pending 标记不回滚（没有合并内容，只改了处理标记）");
      }
    }
    this._writeJson(`reports/governance/rollback-${run.runId}.json`, {
      runId: run.runId, at: new Date().toISOString(), restored, skipped,
    });
    this.emit({ type: "governance", phase: "rollback", runId: run.runId, restored });
    return { ok: true, runId: run.runId, restored, skipped };
  }

  quickCounts() {
    const layers = this._layerCounts();
    const active = this._activeLayerCounts();
    const repair = this._repairStateCounts();
    return { layers, active, ratio: active.l1 ? Number((active.l2 / active.l1).toFixed(4)) : 0, repair };
  }

  status() {
    const lastScan = this._readJson("reports/governance/last-scan.json");
    const lastPlan = this._readJson("reports/governance/last-plan.json");
    const lastRun = this._readJson("reports/governance/last-run.json");
    return {
      ok: true,
      writable: this.writable,
      quick: this.quickCounts(),
      lastScan: lastScan ? { generatedAt: lastScan.generatedAt, ratio: lastScan.ratio, noise: lastScan.noise && lastScan.noise.count, exact: lastScan.exact && lastScan.exact.rows, near: lastScan.near && lastScan.near.rows, cold: lastScan.cold && lastScan.cold.count, cap: lastScan.cap, profile: lastScan.profile && lastScan.profile.count } : null,
      lastPlan: lastPlan ? { id: lastPlan.id, createdAt: lastPlan.createdAt, expiresAt: lastPlan.expiresAt, stages: lastPlan.stages } : null,
      lastRun: lastRun || null,
    };
  }
}

module.exports = { MemoryGovernance };
