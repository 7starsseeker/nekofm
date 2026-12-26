/**
 * 下载任务持久账本（仅记录缓存下载的状态，不保存可恢复进度/分片索引）。
 *
 *  - 位置：<cacheDir>/ledger/downloads.json（不放在 cacheDir 顶层，避免被当成条目边车）。
 *  - 状态：pending（本进程正在下载）/ ok / failed / interrupted（上次进程退出时还没结束）。
 *    pending 在下次 load 时改为 interrupted，明确“不会自动续传”，不假装可恢复。
 *  - 写失败只记日志，绝不影响缓存下载本身；读取诊断走纯只读函数，不创建目录、不修复文件。
 *  - 清理下载历史必须 dryRun 显式 false + confirmToken；active pending 永不在候选中。
 *    清理只移除账本记录，不删除 .bin / .part（.part 仍走 cleanupLibraryResidue 的既有边界）。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LEDGER_VERSION = 1;
const LEDGER_REL = path.join('ledger', 'downloads.json');
const STATUSES = ['pending', 'ok', 'failed', 'interrupted'];
const CLEANUP_STATUSES = ['ok', 'failed', 'interrupted'];
const MAX_TASKS = 2000;
const ERROR_CAP = 500;

function nowMs() { return Date.now(); }

function ledgerPathFor(dir) {
  return dir ? path.join(dir, LEDGER_REL) : '';
}

function safeKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 300
    && key !== '.' && key !== '..' && path.basename(key) === key
    && !/[\\/\u0000]/.test(key);
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!safeKey(raw.key)) return null;
  if (!STATUSES.includes(raw.status)) return null;
  const rec = {
    key: raw.key,
    status: raw.status,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 300) : '',
    artist: typeof raw.artist === 'string' ? raw.artist.slice(0, 300) : '',
    source: typeof raw.source === 'string' ? raw.source.slice(0, 40) : '',
    attempts: Number.isFinite(Number(raw.attempts)) && Number(raw.attempts) >= 1 ? Math.floor(Number(raw.attempts)) : 1,
    bytes: Number.isFinite(Number(raw.bytes)) && Number(raw.bytes) >= 0 ? Math.floor(Number(raw.bytes)) : 0,
    error: typeof raw.error === 'string' ? raw.error.slice(0, ERROR_CAP) : '',
    startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : 0,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
    finishedAt: Number.isFinite(Number(raw.finishedAt)) ? Number(raw.finishedAt) : 0,
  };
  return rec;
}

/**
 * 纯只读读取账本文件（不会创建目录/文件、不会把 pending 改写）。
 * @returns {{ok:boolean, missing?:boolean, corrupt?:boolean, error?:string, bytes?:number, version?:number, tasks?:object[], ignored?:number}}
 */
function readLedgerFile(file) {
  if (!file) return { ok: true, missing: true, tasks: [], ignored: 0 };
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, missing: true, tasks: [], ignored: 0 };
    return { ok: false, corrupt: true, error: e.code || e.message, tasks: [], ignored: 0 };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { ok: false, corrupt: true, error: '账本路径不是常规文件（拒绝符号链接）', bytes: st.size || 0, tasks: [], ignored: 0 };
  const bytes = st.size || 0;
  if (bytes > 8 * 1024 * 1024) return { ok: false, corrupt: true, error: '账本文件异常过大', bytes, tasks: [], ignored: 0 };
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return { ok: false, corrupt: true, error: e.code || e.message, bytes, tasks: [], ignored: 0 }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.tasks)) {
    return { ok: false, corrupt: true, error: '账本格式无效（缺少 tasks 数组）', bytes, tasks: [], ignored: 0 };
  }
  const tasks = [];
  const seen = new Set();
  let ignored = 0;
  for (const t of raw.tasks) {
    const rec = normalizeRecord(t);
    if (!rec) { ignored++; continue; }
    if (seen.has(rec.key)) { // 同 key 重复：保留后出现的那条
      ignored++;
      const i = tasks.findIndex((x) => x.key === rec.key);
      if (i >= 0) tasks[i] = rec;
      continue;
    }
    seen.add(rec.key);
    tasks.push(rec);
  }
  return { ok: true, missing: false, corrupt: false, bytes, version: Number(raw.v) || 0, tasks, ignored };
}

/**
 * 纯只读诊断视图。pending 只有在本进程 activeKeys 里才算 pending；其余按 interrupted 展示
 * （不写回账本）。ok / failed / interrupted 原样归类。
 */
function diagnoseDownloads(cacheDir, { activeKeys = [], cap = 100, file = '' } = {}) {
  const lp = file || ledgerPathFor(cacheDir);
  const raw = readLedgerFile(lp);
  const active = new Set([...activeKeys].map(String));
  const mk = () => ({ count: 0, bytes: 0, items: [] });
  const groups = { pending: mk(), failed: mk(), interrupted: mk(), ledgerCorrupt: mk() };
  const counts = { total: 0, pending: 0, ok: 0, failed: 0, interrupted: 0 };
  const rawCounts = { pending: 0, ok: 0, failed: 0, interrupted: 0 };
  const ledger = {
    path: lp || '', present: raw.ok ? !raw.missing : true, valid: !!raw.ok, readOnly: true,
    version: raw.ok ? (raw.version || 0) : 0, bytes: Number(raw.bytes) || 0,
    ignored: raw.ok ? (raw.ignored || 0) : 0, error: raw.ok ? '' : (raw.error || '读取失败'),
    missing: !!raw.missing,
  };
  if (!raw.ok) {
    groups.ledgerCorrupt.count = 1;
    groups.ledgerCorrupt.bytes = Number(raw.bytes) || 0;
    groups.ledgerCorrupt.items.push({ path: lp, status: 'corrupt', error: ledger.error, bytes: Number(raw.bytes) || 0 });
    return { ledger, counts, rawCounts, groups };
  }
  const addTask = (g, item, bytes) => {
    g.count++;
    g.bytes += bytes || 0;
    if (g.items.length < cap) g.items.push(item);
  };
  for (const rec of raw.tasks || []) {
    counts.total++;
    rawCounts[rec.status] = (rawCounts[rec.status] || 0) + 1;
    const part = path.join(cacheDir || path.dirname(path.dirname(lp)), rec.key + '.part');
    let partBytes = 0;
    let partPresent = false;
    try {
      const st = fs.lstatSync(part);
      if (st.isFile() && !st.isSymbolicLink()) { partPresent = true; partBytes = st.size || 0; }
    } catch { /* 没有残片 */ }
    let status = rec.status;
    const isActive = status === 'pending' && active.has(rec.key);
    if (status === 'pending' && !isActive) status = 'interrupted';
    counts[status] = (counts[status] || 0) + 1;
    const bytes = (status === 'pending' && partPresent) ? Math.max(rec.bytes || 0, partBytes) : (rec.bytes || 0);
    const item = {
      key: rec.key, status, recordedStatus: rec.status, active: isActive,
      name: rec.name, artist: rec.artist, source: rec.source,
      attempts: rec.attempts, bytes, error: rec.error,
      startedAt: rec.startedAt, updatedAt: rec.updatedAt, finishedAt: rec.finishedAt,
      partPresent, partBytes,
    };
    const target = status === 'ok' ? null : groups[status];
    if (target) addTask(target, item, bytes);
  }
  return { ledger, counts, rawCounts, groups };
}

function cloneRec(rec) { return rec ? { ...rec } : rec; }

class DownloadLedger {
  constructor({ dir = '', log = () => {}, maxTasks = MAX_TASKS, now = nowMs } = {}) {
    this.dir = dir || '';
    this.file = ledgerPathFor(this.dir);
    this.log = typeof log === 'function' ? log : () => {};
    this.maxTasks = Math.max(10, Number(maxTasks) || MAX_TASKS);
    this._now = typeof now === 'function' ? now : nowMs;
    this.tasks = new Map();
    this._loaded = false;
    this._corrupt = false;
    this._corruptError = '';
    this._ignored = 0;
    this._lastRecovered = 0;
  }

  /** 只读快照（不加载/不恢复）；用于测试和诊断兼容 */
  snapshot(options = {}) { return diagnoseDownloads(this.dir, { ...options, file: this.file }); }

  load() {
    if (this._loaded) return this;
    this._loaded = true;
    if (!this.file) return this;
    const raw = readLedgerFile(this.file);
    if (!raw.ok) {
      this._corrupt = true;
      this._corruptError = raw.error || '账本损坏';
      this.tasks.clear();
      this.log('[download-ledger] 账本损坏，暂不覆盖原文件:', this._corruptError);
      return this;
    }
    this.tasks.clear();
    this._ignored = raw.ignored || 0;
    for (const rec of raw.tasks || []) this.tasks.set(rec.key, rec);
    // 重启恢复：任何遗留 pending 都不可能在本进程继续下载 → interrupted，不虚报可恢复。
    const ts = this._now();
    let recovered = 0;
    for (const rec of this.tasks.values()) {
      if (rec.status !== 'pending') continue;
      rec.status = 'interrupted';
      rec.error = rec.error || '上次进程退出时下载尚未完成（不会自动续传）';
      rec.finishedAt = rec.finishedAt || ts;
      rec.updatedAt = ts;
      recovered++;
    }
    this._lastRecovered = recovered;
    if (recovered) this._save();
    return this;
  }

  _trim() {
    if (this.tasks.size <= this.maxTasks) return;
    const terminal = [...this.tasks.values()].filter((t) => t.status !== 'pending')
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    let over = this.tasks.size - this.maxTasks;
    for (const t of terminal) {
      if (over <= 0) break;
      if (this.tasks.delete(t.key)) over--;
    }
  }

  _save() {
    if (!this.file) return false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // 损坏的旧账本在第一次真正写入前留一份备份，不让新记录悄悄覆盖证据。
      if (this._corrupt) {
        try {
          if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.corrupt.bak');
        } catch { /* 备份失败仍继续写新账本 */ }
        this._corrupt = false;
        this._corruptError = '';
      }
      this._trim();
      const body = JSON.stringify({
        v: LEDGER_VERSION, savedAt: this._now(),
        tasks: [...this.tasks.values()].map(cloneRec),
      });
      const tmp = this.file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, this.file);
      return true;
    } catch (e) {
      this.log('[download-ledger] 写入失败（不影响下载）:', e.code || e.message);
      return false;
    }
  }

  /** 开始一次真实下载尝试：pending 立刻落盘，进程若崩溃下次启动会看到它。 */
  start(key, meta = {}) {
    try {
      this.load();
      if (!this.file || !safeKey(key)) return null;
      const ts = this._now();
      const prev = this.tasks.get(key);
      const rec = {
        key, status: 'pending',
        name: String(meta.name || (prev && prev.name) || '').slice(0, 300),
        artist: String(meta.artist || (prev && prev.artist) || '').slice(0, 300),
        source: String(meta.source || (prev && prev.source) || '').slice(0, 40),
        attempts: (prev && prev.attempts ? prev.attempts : 0) + 1,
        bytes: 0, error: '', startedAt: ts, updatedAt: ts, finishedAt: 0,
      };
      this.tasks.delete(key);
      this.tasks.set(key, rec);
      this._save();
      return cloneRec(rec);
    } catch (e) {
      this.log('[download-ledger] start 失败（不影响下载）:', e.code || e.message);
      return null;
    }
  }

  _finish(key, status, patch = {}) {
    try {
      this.load();
      if (!this.file || !safeKey(key)) return null;
      let rec = this.tasks.get(key);
      if (!rec) {
        const ts = this._now();
        rec = { key, status: 'pending', name: '', artist: '', source: '', attempts: 1, bytes: 0, error: '', startedAt: ts, updatedAt: ts, finishedAt: 0 };
        this.tasks.set(key, rec);
      }
      const ts = this._now();
      rec.status = status;
      rec.updatedAt = ts;
      rec.finishedAt = ts;
      if (patch.bytes != null && Number.isFinite(Number(patch.bytes))) rec.bytes = Math.max(0, Math.floor(Number(patch.bytes)));
      rec.error = status === 'ok' ? '' : String(patch.error || '').slice(0, ERROR_CAP);
      this._save();
      return cloneRec(rec);
    } catch (e) {
      this.log('[download-ledger] 记账失败（不影响下载）:', e.code || e.message);
      return null;
    }
  }

  succeed(key, patch = {}) { return this._finish(key, 'ok', { ...patch, error: '' }); }
  fail(key, error, patch = {}) { return this._finish(key, 'failed', { ...patch, error: error || '未知错误' }); }

  /** 只读列表（从内存账本拷贝）；可按 status 过滤，默认倒序 updatedAt。 */
  list({ status = '', limit = 200, offset = 0 } = {}) {
    this.load();
    const want = typeof status === 'string' ? status : '';
    const all = [...this.tasks.values()].map(cloneRec).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const filtered = want ? all.filter((t) => t.status === want) : all;
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const lim = Number(limit) > 0 ? Math.floor(Number(limit)) : filtered.length;
    return {
      ok: true, readOnly: true, file: this.file, total: filtered.length,
      counts: { total: all.length, pending: all.filter((t) => t.status === 'pending').length, ok: all.filter((t) => t.status === 'ok').length, failed: all.filter((t) => t.status === 'failed').length, interrupted: all.filter((t) => t.status === 'interrupted').length },
      tasks: filtered.slice(off, off + lim),
    };
  }

  /** 用磁盘内容刷新内存（清理后调用）；不重复做启动恢复语义之外的改写。 */
  reload() {
    const raw = readLedgerFile(this.file);
    if (!raw.ok) return false;
    this.tasks.clear();
    for (const rec of raw.tasks || []) this.tasks.set(rec.key, rec);
    // 这是对「本进程已知磁盘状态」的重读，不是一次新的进程启动：
    // 不能让紧随其后的 list()/load() 把仍在 active 的 pending 误恢复成 interrupted。
    this._loaded = true;
    this._corrupt = false;
    this._corruptError = '';
    this._ignored = raw.ignored || 0;
    return true;
  }
}

function effectiveStatus(rec, activeSet) {
  if (rec.status === 'pending') return activeSet.has(rec.key) ? 'pending' : 'interrupted';
  return rec.status;
}

function cleanupToken(cands) {
  const rows = cands.map((c) => `${c.key}|${c.recordedStatus}|${c.status}|${c.updatedAt}|${c.attempts}`).sort();
  return crypto.createHash('sha256').update(rows.join('\n')).digest('hex');
}

/**
 * 预览/清理下载任务历史。只移除账本记录，不删任何 .bin/.part 文件。
 * options: { dir?, file?, ledger?, activeKeys?, statuses?=['failed','interrupted'], keys?, dryRun?, confirmToken? }
 */
function cleanupDownloadTasks({
  dir = '', file = '', ledger = null, activeKeys = [], statuses = ['failed', 'interrupted'], keys = null,
  dryRun = true, confirmToken = '',
} = {}) {
  const lp = file || (ledger && ledger.file) || ledgerPathFor(dir);
  const active = new Set([...activeKeys].map(String));
  if (!Array.isArray(statuses) || !statuses.length) return { ok: false, msg: `statuses 必须是非空数组，可选：${CLEANUP_STATUSES.join(' / ')}`, count: 0, removed: 0 };
  if (!statuses.every((s) => CLEANUP_STATUSES.includes(s))) return { ok: false, msg: `只能清理已结束的任务状态：${CLEANUP_STATUSES.join(' / ')}（active pending 永不清除）`, count: 0, removed: 0 };
  let keyFilter = null;
  if (keys !== undefined && keys !== null) {
    if (!Array.isArray(keys)) return { ok: false, msg: 'keys 必须是字符串数组', count: 0, removed: 0 };
    keyFilter = new Set(keys.map(String));
  }
  const raw = readLedgerFile(lp);
  if (!raw.ok) return { ok: false, code: 'LEDGER_CORRUPT', msg: '下载账本损坏或不可读，拒绝清理（不会删除账本文件）：' + (raw.error || ''), count: 0, removed: 0 };
  const wantStatuses = new Set(statuses);
  const all = [];
  for (const rec of raw.tasks || []) {
    const eff = effectiveStatus(rec, active);
    const cand = { ...rec, status: eff, recordedStatus: rec.status, active: rec.status === 'pending' && active.has(rec.key) };
    all.push(cand);
  }
  const eligible = all.filter((c) => wantStatuses.has(c.status) && (!keyFilter || keyFilter.has(c.key)));
  const token = cleanupToken(eligible);
  const byStatus = {};
  for (const c of eligible) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
  const count = eligible.length;
  if (dryRun !== false) {
    return {
      ok: true, dryRun: true, readOnly: true, file: lp, count, byStatus, confirmToken: token,
      candidates: eligible.map((c) => ({ key: c.key, status: c.status, recordedStatus: c.recordedStatus, attempts: c.attempts, bytes: c.bytes, error: c.error, updatedAt: c.updatedAt })),
      msg: count ? `预览：确认后将移除 ${count} 条已结束的下载任务记录（不删除任何音频/残片文件）` : '没有可清理的下载任务记录',
    };
  }
  if (typeof confirmToken !== 'string' || !confirmToken) {
    return { ok: false, dryRun: false, msg: '缺少 confirmToken：请先 dryRun 预览并确认；未修改下载账本', count, removed: 0 };
  }
  if (confirmToken !== token) {
    return { ok: false, dryRun: false, msg: '确认令牌与当前下载账本不一致（任务可能已变化）：请重新预览确认；未修改下载账本', count, removed: 0 };
  }
  // 再检查 active pending：eligible 已排除 pending，不会误删正在下载的任务。
  const removeKeys = new Set(eligible.map((c) => c.key));
  const remaining = all.filter((c) => !removeKeys.has(c.key)).map((c) => {
    const copy = { ...c };
    delete copy.recordedStatus; delete copy.active;
    return normalizeRecord(copy);
  }).filter(Boolean);
  const tmp = lp + '.' + process.pid + '.tmp';
  try {
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ v: LEDGER_VERSION, savedAt: nowMs(), tasks: remaining }), 'utf8');
    fs.renameSync(tmp, lp);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    return { ok: false, dryRun: false, msg: '写入下载账本失败：' + (e.code || e.message), count, removed: 0 };
  }
  if (ledger && typeof ledger.reload === 'function') { try { ledger.reload(); } catch { /* 忽略 */ } }
  return {
    ok: true, dryRun: false, file: lp, count, removed: count, remaining: remaining.length,
    removedList: eligible.map((c) => ({ key: c.key, status: c.status, attempts: c.attempts, bytes: c.bytes })),
    byStatus, msg: `已移除 ${count} 条已结束的下载任务记录（未删除任何音频/残片文件）`,
  };
}

module.exports = {
  LEDGER_VERSION, LEDGER_REL, STATUSES, CLEANUP_STATUSES, MAX_TASKS,
  ledgerPathFor, safeKey, readLedgerFile, diagnoseDownloads, DownloadLedger, cleanupDownloadTasks,
};
