/**
 * 本地库 / 网络媒体缓存的**只读诊断**与**经确认的派生残渣清理**。
 *
 * 设计边界（很重要）：
 *   · diagnose* 只读磁盘与传入的内存快照，不 mkdir、不写索引、不启外部进程、不删任何东西；
 *   · 不调用 MediaCache.init()/scanAll()，因为它们会在“修复”的名义下悄悄删边车；
 *   · 清理候选只来自缓存目录/封面缓存目录里的派生文件，绝不把用户音频或配置里的路径列为候选；
 *   · 执行清理必须显式 dryRun:false 且带上与**当下重新计算**的候选集匹配的 confirmToken；
 *   · “源站/本地元数据里登记的 sha256”只用于校验，从未登记哈希的条目计入 unknown，绝不猜。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sniffMedia } = require('./cache');
const { coverCacheBase, sniffImage, COVER_EXTS } = require('./sources/local');
const { diagnoseDownloads } = require('./download-ledger');

const ITEM_CAP = 100; // 每组最多回传多少条明细；count/bytes 始终是完整统计
const CLEANUP_CATEGORIES = ['partialPart', 'corruptSidecar', 'orphanSidecar', 'orphanBin', 'corruptLyric', 'corruptIndex', 'corruptCover', 'orphanCover'];
const CACHE_GROUP_NAMES = ['partialPart', 'corruptSidecar', 'orphanSidecar', 'missingBin', 'sizeMismatch', 'suspectContent', 'orphanBin', 'hashMismatch', 'corruptLyric', 'indexCorrupt', 'indexStale'];
const LOCAL_GROUP_NAMES = ['unreadableDir', 'probeFailed', 'scanSkipped', 'metadataIndexUnreadable', 'missingFile', 'staleTrack', 'duplicatePath', 'duplicateContent', 'corruptCover', 'orphanCover'];

function newGroups(names) {
  const out = {};
  for (const n of names) out[n] = { count: 0, bytes: 0, items: [] };
  return out;
}

function addItem(groups, name, item, bytes = 0) {
  const g = groups[name];
  if (!g) return;
  g.count++;
  g.bytes += bytes || 0;
  if (g.items.length < ITEM_CAP) g.items.push(item);
}

function statSafe(file) {
  try { return fs.lstatSync(file); } catch { return null; }
}

function statFile(file) {
  try { const st = fs.statSync(file); return st.isFile() ? st : null; } catch { return null; }
}

function readHead(file, n = 64) {
  const out = Buffer.alloc(n);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const got = fs.readSync(fd, out, 0, n, 0);
    return out.subarray(0, got);
  } catch { return null; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 忽略 */ } } }
}

function hashFile(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}

/** 与 cache.js 的 hashFiles 同算法：目录里条目边车名单的 md5（诊断索引是否过期） */
function sidecarsHash(names) {
  return crypto.createHash('md5').update([...names].sort().join('\n')).digest('hex');
}

function looksLikeMarkup(buf) {
  if (!buf || !buf.length) return false;
  const head = buf.toString('utf8', 0, Math.min(buf.length, 160));
  return /^\s*(<!doctype|<html|<head|<body|\{|\[)/i.test(head);
}

// ============================================================ 缓存诊断（只读）
function diagnoseCache(cacheDir, { deep = false, activeKeys = [] } = {}) {
  const groups = newGroups(CACHE_GROUP_NAMES);
  const out = {
    dir: cacheDir || '',
    lyricsDir: cacheDir ? path.join(cacheDir, 'lyrics') : '',
    exists: false,
    index: { present: false, valid: false, stale: false, itemCount: 0, hasSha256: 0 },
    integrity: { mode: deep ? 'deep' : 'quick', checked: 0, registered: 0, verified: 0, unknown: 0, mismatched: 0 },
    groups,
    candidates: [],
    totals: { audioFiles: 0, sidecars: 0, lyricFiles: 0, bytes: 0 },
    // 下载任务账本的只读诊断视图（独立子目录 ledger/downloads.json，不参与旧的残渣候选/令牌）。
    downloads: diagnoseDownloads(cacheDir, { activeKeys, cap: ITEM_CAP }),
  };
  if (!cacheDir) return out;
  const dirSt = statSafe(cacheDir);
  if (!dirSt || !dirSt.isDirectory()) return out;
  out.exists = true;
  let names = [];
  try { names = fs.readdirSync(cacheDir); } catch (e) {
    // 能 stat 不能列目录：当作一个诊断项，不抛
    addItem(groups, 'corruptIndex', { path: cacheDir, name: '', reason: `无法读取缓存目录：${e.code || e.message}` }, 0);
    return out;
  }
  const active = new Set([...activeKeys].map(String));
  let totalBytes = 0;
  const regular = (name) => {
    const full = path.join(cacheDir, name);
    const st = statSafe(full);
    return st && st.isFile() ? { full, st } : null;
  };

  // ---- 集中索引 index.json（只是缓存，坏了本身不丢数据；但仍要报告）
  const indexPath = path.join(cacheDir, 'index.json');
  let indexItems = new Map();
  if (names.includes('index.json')) {
    out.index.present = true;
    const f = regular('index.json');
    if (!f) {
      addItem(groups, 'indexCorrupt', { path: indexPath, name: 'index.json', reason: '不是常规文件' }, 0);
    } else {
      totalBytes += f.st.size;
      let j = null;
      let err = '';
      try { j = JSON.parse(fs.readFileSync(indexPath, 'utf8')); } catch (e) { err = 'JSON 解析失败'; }
      if (!j || j.v !== 1 || !Array.isArray(j.items)) {
        addItem(groups, 'indexCorrupt', { path: indexPath, name: 'index.json', bytes: f.st.size, reason: err || '结构不符（需要 v:1 且 items 为数组）' }, f.st.size);
        out.candidates.push({ category: 'corruptIndex', path: indexPath, name: 'index.json', bytes: f.st.size, mtimeMs: f.st.mtimeMs });
      } else {
        let hasSha = 0;
        for (const m of j.items) {
          if (!m || typeof m.key !== 'string' || !m.key) continue;
          indexItems.set(m.key, m);
          if (/^[0-9a-f]{64}$/i.test(String(m.sha256 || ''))) hasSha++;
        }
        out.index.valid = true;
        out.index.itemCount = indexItems.size;
        out.index.hasSha256 = hasSha;
      }
    }
  }

  // ---- 边车 <key>.json
  const sidecars = new Map(); // key -> {meta, path, st}
  const sidecarNames = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'index.json') continue;
    const f = regular(name);
    if (!f) continue;
    sidecarNames.push(name);
    const key = name.slice(0, -5);
    let meta = null;
    let reason = '';
    try { meta = JSON.parse(fs.readFileSync(f.full, 'utf8')); } catch { reason = 'JSON 解析失败'; }
    if (!reason) {
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) reason = '不是对象';
      else if (meta.key !== key) reason = `key 与文件名不一致（${String(meta.key)}）`;
      else if (meta.size != null && (!Number.isFinite(Number(meta.size)) || Number(meta.size) < 0)) reason = 'size 非法';
    }
    totalBytes += f.st.size;
    if (reason) {
      addItem(groups, 'corruptSidecar', { path: f.full, name, bytes: f.st.size, reason }, f.st.size);
      out.candidates.push({ category: 'corruptSidecar', path: f.full, name, bytes: f.st.size, mtimeMs: f.st.mtimeMs });
    } else {
      out.totals.sidecars++;
      sidecars.set(key, { meta, path: f.full, st: f.st });
    }
  }

  // ---- index.json 是否与磁盘上的边车集合相符（只报告，不改写）
  if (out.index.valid) {
    let staleReason = '';
    const actual = sidecarsHash(sidecarNames);
    const indexFileName = 'index.json';
    // index.filesHash 由 cache.js 用当时的边车名单算出，不包含 index.json 自己
    if (names.includes(indexFileName)) {
      const f = regular(indexFileName);
      let j = null;
      try { j = f ? JSON.parse(fs.readFileSync(indexPath, 'utf8')) : null; } catch { j = null; }
      if (j && j.filesHash !== actual) staleReason = 'filesHash 与当前边车名单不一致';
      const indexKeys = [...indexItems.keys()].sort().join('\n');
      const sideKeys = [...sidecars.keys()].sort().join('\n');
      if (!staleReason && indexKeys !== sideKeys) staleReason = '索引条目键集合与边车不一致';
    }
    if (staleReason) {
      out.index.stale = true;
      const f = regular('index.json');
      addItem(groups, 'indexStale', { path: indexPath, name: 'index.json', bytes: f ? f.st.size : 0, reason: staleReason }, 0);
    }
  }

  // ---- 实际音频 bin / 未完成 .part
  const bins = new Map(); // key -> {path, name, st}
  for (const name of names) {
    if (name.endsWith('.part')) {
      const key = name.slice(0, -5);
      const f = regular(name);
      if (!f) continue;
      totalBytes += f.st.size;
      const isActive = active.has(key);
      addItem(groups, 'partialPart', { path: f.full, name, key, bytes: f.st.size, active: isActive }, f.st.size);
      if (!isActive) out.candidates.push({ category: 'partialPart', path: f.full, name, bytes: f.st.size, mtimeMs: f.st.mtimeMs });
      continue;
    }
    if (!name.endsWith('.bin')) continue;
    const f = regular(name);
    if (!f) continue;
    totalBytes += f.st.size;
    bins.set(name.slice(0, -4), { path: f.full, name, st: f.st });
  }

  const integrity = out.integrity;
  for (const [key, bin] of bins) {
    out.totals.audioFiles++;
    integrity.checked++;
    const sc = sidecars.get(key);
    const im = indexItems.get(key);
    const meta = sc ? sc.meta : im;
    if (!meta) {
      addItem(groups, 'orphanBin', { path: bin.path, name: bin.name, key, bytes: bin.st.size }, bin.st.size);
      out.candidates.push({ category: 'orphanBin', path: bin.path, name: bin.name, bytes: bin.st.size, mtimeMs: bin.st.mtimeMs });
      integrity.unknown++;
      continue;
    }
    if (meta.size != null && Number(meta.size) !== bin.st.size) {
      addItem(groups, 'sizeMismatch', { path: bin.path, name: bin.name, key, bytes: bin.st.size, expected: Number(meta.size), actual: bin.st.size }, bin.st.size);
    }
    if (bin.st.size < 4096) {
      addItem(groups, 'suspectContent', { path: bin.path, name: bin.name, key, bytes: bin.st.size, reason: '小于 4096 字节的最小缓存大小' }, bin.st.size);
    } else {
      const head = readHead(bin.path, 64);
      const sniffed = head ? sniffMedia(head) : '';
      if (!sniffed && (!head || looksLikeMarkup(head))) {
        addItem(groups, 'suspectContent', { path: bin.path, name: bin.name, key, bytes: bin.st.size, reason: '开头像文本/错误页，而非可识别媒体' }, bin.st.size);
      }
    }
    const regHash = /^[0-9a-f]{64}$/i.test(String(meta.sha256 || '')) ? String(meta.sha256).toLowerCase() : '';
    if (regHash) {
      integrity.registered++;
      if (deep) {
        let actualHash = '';
        let ok = false;
        try { actualHash = hashFile(bin.path); ok = actualHash === regHash; } catch { ok = false; }
        if (ok) integrity.verified++;
        else {
          integrity.mismatched++;
          addItem(groups, 'hashMismatch', { path: bin.path, name: bin.name, key, bytes: bin.st.size, expected: regHash, actual: actualHash || '(读取失败)' }, bin.st.size);
        }
      }
    } else integrity.unknown++;
  }

  // ---- 登记了但磁盘上没有 bin 的条目：
  //      · 有边车的算 orphanSidecar（边车失去音频，清理时删边车）；
  //      · 只有集中索引登记的（连边车都没有）算 missingBin（幽灵条目，无文件可删，交给 resync 重建索引）。
  const allKeys = new Set([...sidecars.keys(), ...indexItems.keys()]);
  for (const key of allKeys) {
    if (bins.has(key)) continue;
    const sc = sidecars.get(key);
    const im = indexItems.get(key);
    if (sc) {
      const bytes = sc.st.size;
      addItem(groups, 'orphanSidecar', {
        path: sc.path, name: path.basename(sc.path), key, bytes,
        binPath: path.join(cacheDir, key + '.bin'), declaredSize: Number(sc.meta.size) || 0,
        reason: '音频 bin 缺失，只剩边车元数据',
      }, bytes);
      out.candidates.push({ category: 'orphanSidecar', path: sc.path, name: path.basename(sc.path), bytes, mtimeMs: sc.st.mtimeMs });
      continue;
    }
    addItem(groups, 'missingBin', {
      path: path.join(cacheDir, key + '.bin'), name: key + '.bin', key,
      bytes: 0, declaredSize: Number(im.size) || 0, source: 'index',
    }, 0);
  }

  // ---- 歌词缓存
  const lyDir = path.join(cacheDir, 'lyrics');
  const lySt = statSafe(lyDir);
  if (lySt && lySt.isDirectory()) {
    let lyNames = [];
    try { lyNames = fs.readdirSync(lyDir); } catch { lyNames = []; }
    for (const name of lyNames) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(lyDir, name);
      const st = statFile(full);
      if (!st) continue;
      totalBytes += st.size;
      out.totals.lyricFiles++;
      let reason = '';
      try {
        const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (!raw || typeof raw !== 'object') reason = '不是对象';
        else if (!raw.timeline || !Array.isArray(raw.timeline.lines)) reason = '缺少 timeline.lines 数组';
        else if (!raw.timeline.lines.length) reason = 'timeline.lines 为空';
      } catch { reason = 'JSON 解析失败'; }
      if (reason) {
        addItem(groups, 'corruptLyric', { path: full, name, bytes: st.size, reason }, st.size);
        out.candidates.push({ category: 'corruptLyric', path: full, name, bytes: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }
  out.totals.bytes = totalBytes;
  return out;
}

// ============================================================ 封面缓存诊断
function diagnoseCovers(coverDir, tracks, { scanned = false, candidates = null } = {}) {
  const groups = newGroups(['corruptCover', 'orphanCover']);
  const out = { dir: coverDir || '', exists: false, expected: 0, orphanScan: !!scanned, groups };
  if (!coverDir) return out;
  const dirSt = statSafe(coverDir);
  if (!dirSt || !dirSt.isDirectory()) return out;
  out.exists = true;
  const expectedNames = new Set();
  if (scanned) {
    const seenBases = new Set();
    for (const t of tracks || []) {
      if (!t || !t.file) continue;
      const st = statFile(t.file);
      if (!st) continue;
      const base = coverCacheBase(t.file, st);
      if (!base || seenBases.has(base)) continue;
      seenBases.add(base);
      out.expected++;
      for (const ext of COVER_EXTS) expectedNames.add(base + ext);
    }
  }
  let names = [];
  try { names = fs.readdirSync(coverDir); } catch { names = []; }
  for (const name of names) {
    const low = name.toLowerCase();
    if (!low.startsWith('cover-')) continue;
    if (!COVER_EXTS.includes(path.extname(low))) continue;
    const full = path.join(coverDir, name);
    const st = statFile(full);
    if (!st) continue;
    const head = readHead(full, 16);
    const kind = sniffImage(head);
    let reason = '';
    if (!kind) reason = '文件头不是可识别的图片（jpg/png/gif/webp/bmp）';
    else if (kind.ext !== path.extname(low)) reason = `扩展名与实际图片类型不符（实际 ${kind.ext}）`;
    if (reason) {
      addItem(groups, 'corruptCover', { path: full, name, bytes: st.size, reason }, st.size);
      if (candidates) candidates.push({ category: 'corruptCover', path: full, name, bytes: st.size, mtimeMs: st.mtimeMs });
      continue;
    }
    if (scanned && !expectedNames.has(name)) {
      addItem(groups, 'orphanCover', { path: full, name, bytes: st.size }, st.size);
      if (candidates) candidates.push({ category: 'orphanCover', path: full, name, bytes: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

// ============================================================ 本地库诊断（只读）
function diagnoseLocal({
  tracks = [], issues = [], references = [], coverDir = '', deep = false, scanned = undefined,
} = {}) {
  const groups = newGroups(LOCAL_GROUP_NAMES);
  const isScanned = scanned === undefined ? (tracks.length > 0 || issues.length > 0) : !!scanned;
  const out = {
    scanned: isScanned,
    trackCount: tracks.length,
    issueCount: issues.length,
    issueCounts: {},
    groups,
    // 保留原始 issues 供界面展开（上限 1000 已在 LocalLibrary 端限制）
    issues: issues.slice(0, 500),
  };
  // 扫描/探测问题归类
  const kindMap = {
    unreadable_dir: 'unreadableDir', probe_failed: 'probeFailed', ffprobe_missing: 'probeFailed',
    scan_skipped: 'scanSkipped', metadata_index_unreadable: 'metadataIndexUnreadable',
  };
  for (const it of issues) {
    const kind = it && it.kind ? it.kind : 'unknown';
    out.issueCounts[kind] = (out.issueCounts[kind] || 0) + 1;
    const g = kindMap[kind];
    if (!g) continue;
    addItem(groups, g, {
      kind, path: it.path || it.file || '', msg: it.msg || '',
      ...(kind === 'ffprobe_missing' || (kind === 'probe_failed' && /ffprobe/i.test(it.msg || '')) ? { missingTool: 'ffprobe' } : {}),
    }, 0);
  }

  // 曲库条目与磁盘现状
  const seenPaths = new Map();
  const hashGroups = new Map();
  for (const t of tracks) {
    if (!t || !t.file) continue;
    const key = process.platform === 'win32' ? path.resolve(t.file).toLowerCase() : path.resolve(t.file);
    const firstSeen = !seenPaths.has(key);
    if (firstSeen) seenPaths.set(key, []);
    seenPaths.get(key).push(t);
    const st = statFile(t.file);
    if (!st) {
      if (firstSeen) addItem(groups, 'staleTrack', { path: t.file, name: t.name || t.title || path.basename(t.file), bytes: 0 }, 0);
      continue;
    }
    // 同一路径的重复条目单独归 duplicatePath；内容聚合只按去重后的唯一文件算，
    // 否则同一条目出现两次会被误报成“两个文件内容重复”。
    if (deep && firstSeen) {
      try {
        const digest = hashFile(t.file);
        if (!hashGroups.has(digest)) hashGroups.set(digest, { digest, paths: [], size: st.size });
        hashGroups.get(digest).paths.push(t.file);
      } catch { /* 读不了的由 scan issues 报 */ }
    }
  }
  for (const [, list] of seenPaths) {
    if (list.length > 1) {
      addItem(groups, 'duplicatePath', { path: list[0].file, name: list[0].name || path.basename(list[0].file), copies: list.length }, 0);
    }
  }
  if (deep) {
    for (const g of hashGroups.values()) {
      if (g.paths.length < 2) continue;
      const extra = g.size * (g.paths.length - 1);
      addItem(groups, 'duplicateContent', { hash: g.digest, paths: g.paths, copies: g.paths.length, size: g.size, bytes: extra }, extra);
    }
  }

  // 配置引用（已收录/收藏/用户歌单/当前播放）指向的本地文件是否还在
  const refByPath = new Map();
  for (const ref of references || []) {
    if (!ref || !ref.file) continue;
    const key = process.platform === 'win32' ? path.resolve(ref.file).toLowerCase() : path.resolve(ref.file);
    if (!refByPath.has(key)) refByPath.set(key, { path: ref.file, owners: [] });
    if (ref.owner) refByPath.get(key).owners.push(ref.owner);
  }
  for (const [, entry] of refByPath) {
    const exists = statFile(entry.path);
    if (!exists) addItem(groups, 'missingFile', { path: entry.path, name: path.basename(entry.path), bytes: 0, owners: entry.owners }, 0);
  }

  const covers = diagnoseCovers(coverDir, tracks, { scanned: isScanned });
  if (covers.exists) {
    out.coverDir = coverDir;
    groups.corruptCover = covers.groups.corruptCover;
    groups.orphanCover = covers.groups.orphanCover;
  }
  return out;
}

// ============================================================ 统一诊断入口
function diagnoseLibrary({
  cacheDir = '', coverDir = '', tracks = [], issues = [], references = [], activeKeys = [],
  deep = false, scanned = undefined,
} = {}) {
  const cache = diagnoseCache(cacheDir, { deep: !!deep, activeKeys });
  const local = diagnoseLocal({ tracks, issues, references, coverDir, deep: !!deep, scanned });
  const nonzero = [];
  let count = 0;
  let bytes = 0;
  for (const [scope, groups] of [['cache', cache.groups], ['local', local.groups], ['downloads', (cache.downloads && cache.downloads.groups) || {}]]) {
    for (const [name, g] of Object.entries(groups)) {
      if (!g.count) continue;
      nonzero.push({ scope, name, count: g.count, bytes: g.bytes });
      count += g.count;
      bytes += g.bytes;
    }
  }
  return {
    ok: true,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    deep: !!deep,
    cache: { ...cache, candidates: undefined, candidateCount: cache.candidates.length },
    local,
    summary: { groups: nonzero, count, bytes },
  };
}

// ============================================================ 经确认的清理（只删派生残渣）
function isCategoryListValid(categories) {
  if (categories === undefined || categories === null) return true;
  if (!Array.isArray(categories)) return false;
  return categories.every((c) => CLEANUP_CATEGORIES.includes(c));
}

function computeToken(cands) {
  const h = crypto.createHash('sha256');
  const rows = cands.map((c) => `${c.category}|${c.path}|${c.bytes}|${c.mtimeMs || 0}`).sort();
  h.update(rows.join('\n'));
  return { confirmToken: h.digest('hex'), rows };
}

/**
 * 生成当前残留候选（只读）；清理预览与执行都以这份重新扫描的结果为准。
 * 返回 { ok, candidates, ... } 其中 candidates 仅含允许清理的派生文件。
 */
function scanCleanup({
  cacheDir = '', coverDir = '', tracks = [], activeKeys = [], scanned = undefined, categories = undefined,
} = {}) {
  if (!isCategoryListValid(categories)) {
    return { ok: false, msg: `未知的清理分类：${CLEANUP_CATEGORIES.join(' / ')}` };
  }
  const cands = [];
  const cache = diagnoseCache(cacheDir, { deep: false, activeKeys });
  for (const c of cache.candidates) cands.push(c);
  const isScanned = scanned === undefined ? (tracks.length > 0) : !!scanned;
  const covers = diagnoseCovers(coverDir, tracks, { scanned: isScanned, candidates: cands });
  void covers;
  const want = categories ? new Set(categories) : null;
  const filtered = cands.filter((c) => !want || want.has(c.category));
  // 双保险：只收四类已知派生路径，且都是常规文件而非符号链接
  const safe = [];
  for (const c of filtered) {
    if (!CLEANUP_CATEGORIES.includes(c.category)) continue;
    const resolved = path.resolve(c.path);
    const parent = path.dirname(resolved);
    const okParent = (cacheDir && (parent === path.resolve(cacheDir) || parent === path.resolve(cacheDir, 'lyrics')))
      || (coverDir && parent === path.resolve(coverDir));
    if (!okParent) continue;
    const st = lstatSafeFile(resolved);
    if (!st) continue;
    safe.push({ category: c.category, path: resolved, name: c.name || path.basename(resolved), bytes: st.size, mtimeMs: st.mtimeMs });
  }
  const byCategory = {};
  for (const c of safe) {
    if (!byCategory[c.category]) byCategory[c.category] = { count: 0, bytes: 0 };
    byCategory[c.category].count++;
    byCategory[c.category].bytes += c.bytes;
  }
  const { confirmToken } = computeToken(safe);
  return { ok: true, candidates: safe, byCategory, confirmToken };
}

function lstatSafeFile(file) {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && !st.isSymbolicLink() ? st : null;
  } catch { return null; }
}

function cleanupResidue(options = {}) {
  const { confirmToken = '', categories = undefined } = options;
  const dryRun = options.dryRun !== false; // 只有显式 false 才执行，省略/其他值一律预览
  const scan = scanCleanup({ ...options, categories });
  if (!scan.ok) return scan;
  const { candidates, byCategory, confirmToken: freshToken } = scan;
  const count = candidates.length;
  const bytes = candidates.reduce((n, c) => n + (c.bytes || 0), 0);
  if (dryRun) {
    return {
      ok: true, dryRun: true, count, bytes,
      candidates: candidates.map((c) => ({ category: c.category, name: c.name, path: c.path, bytes: c.bytes })),
      byCategory, confirmToken: freshToken,
      msg: count ? `预览：确认后将清理 ${count} 个派生残渣文件（${bytes} 字节）` : '没有可清理的派生残渣',
    };
  }
  if (typeof confirmToken !== 'string' || !confirmToken) {
    return { ok: false, dryRun: false, msg: '缺少 confirmToken：请先 dryRun 预览并确认；未删除任何文件', count: 0, removed: 0 };
  }
  if (confirmToken !== freshToken) {
    return { ok: false, dryRun: false, msg: '确认令牌与当前残留不一致（文件可能已变化）：请重新预览确认；未删除任何文件', count, removed: 0 };
  }
  const removedList = [];
  const failed = [];
  let removed = 0;
  let freed = 0;
  for (const c of candidates) {
    // 最后一个文件可能刚被别的进程删除：按实际结果记数，不虚报
    try {
      const st = lstatSafeFile(c.path);
      if (!st) { failed.push({ path: c.path, name: c.name, category: c.category, msg: '文件已不存在或不是常规文件' }); continue; }
      fs.unlinkSync(c.path);
      removed++;
      freed += st.size;
      if (removedList.length < ITEM_CAP) removedList.push({ category: c.category, name: c.name, path: c.path, bytes: st.size });
    } catch (e) {
      failed.push({ path: c.path, name: c.name, category: c.category, msg: e.code || e.message });
    }
  }
  return {
    ok: failed.length === 0, dryRun: false, count, removed, bytes: freed, removedList, failed, byCategory,
    msg: failed.length ? `已清理 ${removed} 个，${failed.length} 个失败（可能正被占用）` : `已清理 ${removed} 个派生残渣文件`,
  };
}

module.exports = {
  CLEANUP_CATEGORIES, CACHE_GROUP_NAMES, LOCAL_GROUP_NAMES,
  diagnoseCache, diagnoseCovers, diagnoseLocal, diagnoseLibrary, scanCleanup, cleanupResidue,
};
