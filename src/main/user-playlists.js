'use strict';

/**
 * 用户歌单（config.userPlaylists）—— 纯函数/纯数据模块，不依赖 Electron 或网络。
 *
 * 模型：每个歌单是独立对象 `{id, name, description, theme, createdAt, updatedAt,
 * songs: [{entryId, addedAt, song}]}`；song 是完整快照（深拷贝），不与
 * savedPlaylist / 旧 config.playlists（网易云导入结构）共享引用。
 *
 * 所有写函数失败时返回 `{ok:false, msg}` 且不修改 config；成功时只就地修改
 * `config.userPlaylists`（由调用方 saveConfig 落盘）。
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { dedupeKey: dedupeKeyOf } = require('../core/queue');

const MAX_NAME = 60;
const MAX_DESC = 300;
const MAX_THEME = 32;
const MAX_M3U_BYTES = 2 * 1024 * 1024;
const MAX_M3U_ENTRIES = 5000;
/** 导入时单个字段的字符上限：防止一条超长 EXTINF / 超长路径把歌单和配置撑爆 */
const MAX_M3U_TITLE = 200;
const MAX_M3U_ARTIST = 120;
const MAX_M3U_PATH = 1024;
const SORT_FIELDS = ['title', 'artist', 'album', 'duration', 'addedAt', 'source'];
const COLLATOR_OPTS = { numeric: true, sensitivity: 'base' };

let _entryCounter = 0;

function fail(msg) { return { ok: false, msg }; }
function now() { return Date.now(); }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function cpLength(s) { return Array.from(s).length; }
function truncateCp(s, max) { const a = Array.from(s); return a.length <= max ? s : a.slice(0, max).join(''); }
function hasControlChars(s) { return /[\u0000-\u001f\u007f]/.test(s); }
function randomToken() { return crypto.randomBytes(4).toString('hex'); }

/** 确保 config.userPlaylists 是数组；返回该数组（不复制） */
function ensureList(config) {
  if (!Array.isArray(config.userPlaylists)) config.userPlaylists = [];
  return config.userPlaylists;
}

/** 对外视图：深拷贝 + 派生 count；不修改存储对象 */
function playlistView(pl) {
  if (!pl) return null;
  const out = clone(pl);
  out.songs = Array.isArray(out.songs) ? out.songs : [];
  out.count = out.songs.length;
  return out;
}

function getRaw(config, id) {
  const list = ensureList(config);
  if (typeof id !== 'string' || !id) return null;
  return list.find((p) => p && p.id === id) || null;
}

function nameTaken(config, name, exceptId = null) {
  const key = String(name).trim().toLowerCase();
  return ensureList(config).some((p) => p && p.id !== exceptId && typeof p.name === 'string' && p.name.trim().toLowerCase() === key);
}

function validateName(config, rawName, exceptId = null) {
  if (typeof rawName !== 'string') return fail('歌单名称不能为空');
  const name = rawName.trim();
  const len = cpLength(name);
  if (len < 1 || len > MAX_NAME) return fail(`歌单名称长度需为 1–${MAX_NAME} 个字符`);
  if (hasControlChars(name)) return fail('歌单名称不能包含控制字符（换行/制表符等）');
  if (nameTaken(config, name, exceptId)) return fail(`已有同名歌单「${name}」`);
  return { ok: true, name };
}

function validateDescription(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return fail('歌单描述必须是文本');
  const value = raw.trim();
  if (cpLength(value) > MAX_DESC) return fail(`歌单描述最多 ${MAX_DESC} 个字符`);
  return { ok: true, value };
}

function validateTheme(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return fail('歌单主题必须是文本');
  const value = raw.trim();
  if (cpLength(value) > MAX_THEME) return fail(`歌单主题最多 ${MAX_THEME} 个字符`);
  if (hasControlChars(value)) return fail('歌单主题不能包含控制字符');
  return { ok: true, value };
}

function newPlaylistId(config) {
  const used = new Set(ensureList(config).map((p) => p && p.id));
  let id;
  do { id = `pl_${Date.now().toString(36)}_${randomToken()}`; } while (used.has(id));
  return id;
}

function newEntryId(used) {
  let id;
  do {
    _entryCounter += 1;
    id = `e_${Date.now().toString(36)}_${_entryCounter.toString(36)}_${randomToken()}`;
  } while (used && used.has(id));
  if (used) used.add(id);
  return id;
}

/** 生成不冲突的默认名：base、base 2、base 3…；总长 ≤ 60 字符 */
function uniqueDefaultName(config, base) {
  let candidate = truncateCp(base, MAX_NAME) || '未命名歌单';
  if (!nameTaken(config, candidate)) return candidate;
  for (let n = 2; n < 100000; n++) {
    const suffix = ` ${n}`;
    const head = truncateCp(base, MAX_NAME - cpLength(suffix)) || '未命名歌单';
    candidate = head + suffix;
    if (!nameTaken(config, candidate)) return candidate;
  }
  return `${truncateCp(base, 40)} ${randomToken()}`;
}

function snapshotSong(song) {
  if (!song || typeof song !== 'object' || Array.isArray(song)) return null;
  try {
    const copy = clone(song);
    if (!copy || typeof copy !== 'object' || Array.isArray(copy)) return null;
    return copy;
  } catch (_) {
    return null;
  }
}

/** 按 dedupeKey 取首个，返回新条目（保留首次出现的快照与顺序） */
function collectEntries(songs, existing, startAt = now()) {
  const used = new Set(existing.map((e) => e.entryId));
  const keys = new Set(existing.map((e) => dedupeKeyOf(e.song)));
  const added = [];
  let duplicates = 0;
  let invalid = 0;
  for (const raw of songs) {
    const song = snapshotSong(raw);
    if (!song) { invalid += 1; duplicates += 1; continue; }
    let key;
    try { key = dedupeKeyOf(song); } catch (_) { invalid += 1; duplicates += 1; continue; }
    if (keys.has(key)) { duplicates += 1; continue; }
    keys.add(key);
    const t = startAt + added.length;
    added.push({ entryId: newEntryId(used), addedAt: t, song });
  }
  return { added, duplicates, invalid };
}

function touch(pl) {
  const t = now();
  pl.updatedAt = t > (pl.updatedAt || 0) ? t : (pl.updatedAt || 0) + 1;
}

// ------------------------------------------------------------------ CRUD

function listPlaylists(config) {
  const list = ensureList(config);
  return { ok: true, playlists: list.filter(Boolean).map(playlistView) };
}

function getPlaylist(config, { id } = {}) {
  const pl = getRaw(config, id);
  if (!pl) return fail('歌单不存在');
  return { ok: true, playlist: playlistView(pl) };
}

function createPlaylist(config, { name, description, theme, songs } = {}) {
  const list = ensureList(config);
  const n = validateName(config, name);
  if (!n.ok) return n;
  const d = validateDescription(description);
  if (!d.ok) return d;
  const th = validateTheme(theme);
  if (!th.ok) return th;
  if (songs !== undefined && songs !== null && !Array.isArray(songs)) return fail('songs 必须是歌曲数组');

  const { added, duplicates } = collectEntries(Array.isArray(songs) ? songs : [], []);
  const t = now();
  // 防御：用已存在 id 集合生成，避免在生成期间被并发修改撞 id
  let id = newPlaylistId(config);
  while (list.some((p) => p && p.id === id)) id = newPlaylistId(config);
  const pl = {
    id, name: n.name, description: d.value, theme: th.value,
    createdAt: t, updatedAt: t, songs: added,
  };
  list.push(pl);
  return { ok: true, playlist: playlistView(pl), added: added.length, duplicates };
}

function updatePlaylist(config, { id, name, description, theme } = {}) {
  const pl = getRaw(config, id);
  if (!pl) return fail('歌单不存在');
  let newName = pl.name;
  let newDesc = pl.description || '';
  let newTheme = pl.theme || '';
  if (name !== undefined) {
    const n = validateName(config, name, pl.id);
    if (!n.ok) return n;
    newName = n.name;
  }
  if (description !== undefined) {
    const d = validateDescription(description);
    if (!d.ok) return d;
    newDesc = d.value;
  }
  if (theme !== undefined) {
    const th = validateTheme(theme);
    if (!th.ok) return th;
    newTheme = th.value;
  }
  pl.name = newName;
  pl.description = newDesc;
  pl.theme = newTheme;
  touch(pl);
  return { ok: true, playlist: playlistView(pl) };
}

function deletePlaylist(config, { id } = {}) {
  const list = ensureList(config);
  const idx = list.findIndex((p) => p && p.id === id);
  if (idx < 0) return fail('歌单不存在');
  list.splice(idx, 1);
  return { ok: true, id };
}

function addToPlaylist(config, { id, songs } = {}) {
  const pl = getRaw(config, id);
  if (!pl) return fail('歌单不存在');
  if (!Array.isArray(songs)) return fail('songs 必须是歌曲数组');
  if (!Array.isArray(pl.songs)) pl.songs = [];
  const { added, duplicates } = collectEntries(songs, pl.songs);
  if (added.length) {
    pl.songs.push(...added);
    touch(pl);
  }
  return { ok: true, playlist: playlistView(pl), added: added.length, duplicates };
}

/**
 * 删除条目契约：`entryIds` 为批量数组；也接受单个 `entryId`（string）。
 * 未知 entryId 忽略；removed 为实际删除数量，removedEntryIds 为实际被删的条目 id。
 * 不接受 indexes（前端应传 entryId；条目重排/增删后索引不稳定）。
 */
function removeFromPlaylist(config, { id, entryIds, entryId } = {}) {
  const pl = getRaw(config, id);
  if (!pl) return fail('歌单不存在');
  let ids;
  if (entryIds !== undefined) {
    if (!Array.isArray(entryIds)) return fail('entryIds 必须是数组');
    ids = entryIds;
  } else if (entryId !== undefined) {
    ids = [entryId];
  } else {
    return fail('缺少 entryIds（或 entryId）');
  }
  const wanted = new Set(ids.filter((x) => typeof x === 'string' && x));
  if (!Array.isArray(pl.songs)) pl.songs = [];
  const removedEntryIds = [];
  pl.songs = pl.songs.filter((e) => {
    if (e && wanted.has(e.entryId)) { removedEntryIds.push(e.entryId); return false; }
    return true;
  });
  if (removedEntryIds.length) touch(pl);
  return { ok: true, id: pl.id, removed: removedEntryIds.length, removedEntryIds, playlist: playlistView(pl) };
}

function reorderPlaylist(config, { id, order } = {}) {
  const pl = getRaw(config, id);
  if (!pl) return fail('歌单不存在');
  if (!Array.isArray(order)) return fail('order 必须是 entryId 数组');
  if (!Array.isArray(pl.songs)) pl.songs = [];
  if (order.length !== pl.songs.length) return fail('order 必须恰好包含歌单的全部条目（严格排列）');
  const byId = new Map(pl.songs.map((e) => [e.entryId, e]));
  const seen = new Set();
  const next = [];
  for (const eid of order) {
    if (typeof eid !== 'string' || !byId.has(eid) || seen.has(eid)) {
      return fail('order 必须恰好包含歌单的全部条目（严格排列，不能重复或包含未知条目）');
    }
    seen.add(eid);
    next.push(byId.get(eid));
  }
  pl.songs = next;
  touch(pl);
  return { ok: true, playlist: playlistView(pl) };
}

function artistTextOf(song) {
  if (!song) return '';
  if (song.artistText) return String(song.artistText);
  if (Array.isArray(song.artists)) {
    return song.artists.map((a) => (typeof a === 'string' ? a : (a && (a.name || a.title)) || '')).filter(Boolean).join(' / ');
  }
  return song.artist ? String(song.artist) : '';
}

/**
 * 排序：稳定 + 自然中文。dir 缺省 asc；非法 by/dir 拒绝且不改动。
 * 返回 sorted = 条目数（playlist 中即持久化后的新顺序）。
 */
function sortPlaylist(config, { id, by, dir = 'asc' } = {}) {
  const pl = getRaw(config, id);
  if (!pl) return fail('歌单不存在');
  if (!SORT_FIELDS.includes(by)) return fail(`排序字段必须是 ${SORT_FIELDS.join(' / ')}`);
  if (dir !== 'asc' && dir !== 'desc') return fail('排序方向必须是 asc / desc');
  if (!Array.isArray(pl.songs)) pl.songs = [];
  const sign = dir === 'desc' ? -1 : 1;
  const valueOf = (song, entry) => {
    switch (by) {
      case 'title': return String((song && (song.title || song.name)) || '');
      case 'artist': return artistTextOf(song);
      case 'album': return String((song && song.album) || '');
      case 'duration': { const d = Number(song && song.duration); return Number.isFinite(d) ? d : 0; }
      case 'addedAt': { const d = Number(entry && entry.addedAt); return Number.isFinite(d) ? d : 0; }
      case 'source': return String((song && song.source) || '');
      default: return '';
    }
  };
  const numeric = by === 'duration' || by === 'addedAt';
  const decorated = pl.songs.map((entry, index) => ({ entry, index, value: valueOf(entry.song, entry) }));
  decorated.sort((a, b) => {
    let c;
    if (numeric) {
      c = a.value === b.value ? 0 : (a.value < b.value ? -1 : 1);
    } else {
      c = String(a.value).localeCompare(String(b.value), 'zh-CN', COLLATOR_OPTS);
    }
    if (c !== 0) return c * sign;
    return a.index - b.index; // 稳定：并列保持原相对顺序（与方向无关）
  });
  pl.songs = decorated.map((d) => d.entry);
  touch(pl);
  return { ok: true, playlist: playlistView(pl), sorted: pl.songs.length };
}

function copyPlaylist(config, { id, name } = {}) {
  const src = getRaw(config, id);
  if (!src) return fail('歌单不存在');
  let newName;
  if (name !== undefined) {
    const n = validateName(config, name);
    if (!n.ok) return n;
    newName = n.name;
  } else {
    newName = uniqueDefaultName(config, `${src.name} 副本`);
  }
  const list = ensureList(config);
  const used = new Set();
  const entries = (Array.isArray(src.songs) ? src.songs : []).map((e) => {
    const copy = clone(e);
    if (!copy || typeof copy !== 'object') return null;
    copy.entryId = newEntryId(used);
    if (!copy.song || typeof copy.song !== 'object') return null;
    return copy;
  }).filter(Boolean);
  let newId = newPlaylistId(config);
  while (list.some((p) => p && p.id === newId)) newId = newPlaylistId(config);
  const t = now();
  const pl = {
    id: newId, name: newName,
    description: src.description || '', theme: src.theme || '',
    createdAt: t, updatedAt: t, songs: entries,
  };
  list.push(pl);
  return { ok: true, playlist: playlistView(pl) };
}

function mergePlaylists(config, { ids, name, deleteSources = false } = {}) {
  if (!Array.isArray(ids)) return fail('ids 必须是歌单 id 数组');
  const uniqueIds = [];
  for (const raw of ids) {
    if (typeof raw !== 'string' || !raw) return fail('ids 必须是歌单 id 数组');
    if (!uniqueIds.includes(raw)) uniqueIds.push(raw);
  }
  if (uniqueIds.length < 2) return fail('合并至少需要 2 个不同的歌单');
  const sources = [];
  for (const id of uniqueIds) {
    const pl = getRaw(config, id);
    if (!pl) return fail(`歌单不存在：${id}`);
    sources.push(pl);
  }
  let newName;
  if (name !== undefined) {
    const n = validateName(config, name);
    if (!n.ok) return n;
    newName = n.name;
  } else {
    newName = uniqueDefaultName(config, '合并歌单');
  }
  const merged = [];
  const keys = new Set();
  const used = new Set();
  const t = now();
  for (const pl of sources) {
    for (const e of (Array.isArray(pl.songs) ? pl.songs : [])) {
      if (!e || !e.song || typeof e.song !== 'object') continue;
      let key;
      try { key = dedupeKeyOf(e.song); } catch (_) { continue; }
      if (keys.has(key)) continue;
      keys.add(key);
      const song = snapshotSong(e.song);
      if (!song) continue;
      merged.push({ entryId: newEntryId(used), addedAt: t + merged.length, song });
    }
  }
  const list = ensureList(config);
  let newId = newPlaylistId(config);
  while (list.some((p) => p && p.id === newId)) newId = newPlaylistId(config);
  const pl = {
    id: newId, name: newName, description: '', theme: '',
    createdAt: t, updatedAt: t, songs: merged,
  };
  list.push(pl);
  const deletedIds = [];
  if (deleteSources === true) {
    for (const src of sources) {
      const idx = list.findIndex((p) => p && p.id === src.id);
      if (idx >= 0) { list.splice(idx, 1); deletedIds.push(src.id); }
    }
  }
  return { ok: true, playlist: playlistView(pl), deletedIds };
}

/**
 * 移动条目：按 entryIds 去的顺序原子处理。
 * - 未知/重复/空数组 → 整体拒绝不改；
 * - 目标已有同 dedupeKey（含本次先前移入的）→ 计 duplicates，不加入目标；
 * - 请求的条目最终都从源歌单移除（"移入目标去重后从源移除"）。
 * 返回 from/to 为更新后的完整歌单视图；moved 实际加入目标数，duplicates 被目标去重数。
 */
function movePlaylistEntries(config, { fromId, toId, entryIds } = {}) {
  const from = getRaw(config, fromId);
  const to = getRaw(config, toId);
  if (!from || !to) return fail('源歌单或目标歌单不存在');
  if (fromId === toId) return fail('源歌单和目标歌单不能相同');
  if (!Array.isArray(entryIds) || entryIds.length === 0) return fail('entryIds 必须是非空数组');
  if (!Array.isArray(from.songs)) from.songs = [];
  if (!Array.isArray(to.songs)) to.songs = [];
  const byId = new Map(from.songs.map((e) => [e && e.entryId, e]));
  const picked = [];
  const seen = new Set();
  for (const eid of entryIds) {
    if (typeof eid !== 'string' || !byId.has(eid)) return fail('entryIds 包含源歌单中不存在的条目');
    if (seen.has(eid)) continue;
    seen.add(eid);
    picked.push(byId.get(eid));
  }
  if (!picked.length) return fail('entryIds 必须是非空数组');

  // 先在副本上计算，全部成功后才写回（原子）
  const fromNext = from.songs.filter((e) => !seen.has(e && e.entryId));
  const toKeys = new Set();
  for (const e of to.songs) { if (e && e.song) { try { toKeys.add(dedupeKeyOf(e.song)); } catch (_) { /* ignore */ } } }
  const used = new Set(to.songs.map((e) => e && e.entryId));
  const targetAdded = [];
  const t = now();
  let duplicates = 0;
  for (const e of picked) {
    if (!e || !e.song || typeof e.song !== 'object') { duplicates += 1; continue; }
    let key;
    try { key = dedupeKeyOf(e.song); } catch (_) { duplicates += 1; continue; }
    if (toKeys.has(key)) { duplicates += 1; continue; }
    const song = snapshotSong(e.song);
    if (!song) { duplicates += 1; continue; }
    toKeys.add(key);
    targetAdded.push({ entryId: newEntryId(used), addedAt: t + targetAdded.length, song });
  }
  from.songs = fromNext;
  to.songs.push(...targetAdded);
  touch(from);
  if (targetAdded.length) touch(to);
  return {
    ok: true,
    from: playlistView(from), to: playlistView(to),
    moved: targetAdded.length, duplicates,
  };
}

// ------------------------------------------------------------------ M3U

function cleanInline(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeFilename(name) {
  let base = cleanInline(name).replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!base) base = '歌单';
  base = truncateCp(base, 80);
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base += '_';
  return `${base}.m3u`;
}

function localFileOf(song) {
  if (!song || typeof song !== 'object') return '';
  if (song.source !== 'local') return '';
  const f = song.file || song.path || song.id;
  return typeof f === 'string' && f ? f : '';
}

function exportPlaylistM3u(config, { id } = {}) {
  const pl = getRaw(config, id);
  if (!pl) return fail('歌单不存在');
  const name = cleanInline(pl.name);
  const lines = ['#EXTM3U', `#PLAYLIST:${name}`];
  for (const e of (Array.isArray(pl.songs) ? pl.songs : [])) {
    const song = e && e.song;
    if (!song || typeof song !== 'object') continue;
    const title = cleanInline(song.title || song.name || '');
    const artist = cleanInline(artistTextOf(song));
    const display = artist && title ? `${artist} - ${title}` : (title || artist || '未知曲目');
    const d = Number(song.duration);
    const dur = Number.isFinite(d) && d >= 0 ? Math.round(d) : -1;
    lines.push(`#EXTINF:${dur},${display}`);
    const file = localFileOf(song);
    if (file) {
      // 本地路径原样输出（仅去掉不可能出现在文件名里的换行，防注入）
      lines.push(String(file).replace(/[\r\n]+/g, ''));
    } else {
      // 远程音源没有离线可播直链：只写入扩展注释保留 source/id/name，不伪造 URL
      const source = cleanInline(song.source || 'unknown');
      const sid = cleanInline(song.id || song.bvid || e.key || '');
      lines.push(`#NEKOFM:source=${encodeURIComponent(source)};id=${encodeURIComponent(sid)};name=${encodeURIComponent(cleanInline(song.name || title))}`);
    }
  }
  return { ok: true, filename: safeFilename(pl.name), content: lines.join('\n') + '\n' };
}

/** Windows 本地路径识别与规范化；不是可识别的本地路径返回 '' */
function normalizeWindowsPath(raw, { fromFileUrl = false } = {}) {
  if (typeof raw !== 'string' || !raw) return '';
  let s = raw.trim();
  try {
    if (fromFileUrl) {
      const m = /^file:\/\/([^/]*)(\/.*)$/i.exec(s);
      if (!m) return '';
      const authority = m[1];
      let p;
      try { p = decodeURIComponent(m[2]); } catch (_) { return ''; }
      if (!authority || /^localhost$/i.test(authority)) {
        const drive = /^\/([A-Za-z]:[\\/].*)$/.exec(p);
        if (!drive) return '';
        s = drive[1].replace(/\//g, '\\');
      } else if (/^[A-Za-z]:$/.test(authority)) {
        s = `${authority}${p.replace(/\//g, '\\')}`;
      } else {
        s = `\\\\${authority}${p.replace(/\//g, '\\')}`;
      }
      return path.win32.normalize(s);
    }
    if (/^[A-Za-z]:[\\/]/.test(s)) return path.win32.normalize(s);
    if (s.startsWith('\\\\')) return path.win32.normalize(s);
    if (s.startsWith('//')) return path.win32.normalize(s.replace(/\//g, '\\'));
  } catch (_) { return ''; }
  return '';
}
function pathKey(p) { return path.win32.normalize(p).toLowerCase(); }

function parseExtinf(display) {
  const d = cleanInline(display);
  if (!d) return { artist: '', title: '' };
  const idx = d.indexOf(' - ');
  if (idx > 0) {
    const artist = truncateCp(d.slice(0, idx).trim(), MAX_M3U_ARTIST);
    const title = truncateCp(d.slice(idx + 3).trim(), MAX_M3U_TITLE);
    if (title) return { artist, title };
  }
  return { artist: '', title: truncateCp(d, MAX_M3U_TITLE) };
}

/** 收集已有本地歌曲的完整元数据快照（savedPlaylist + 所有用户歌单） */
function localMetadataIndex(config) {
  const map = new Map();
  const consider = (song) => {
    const file = localFileOf(song);
    if (!file) return;
    const k = pathKey(file);
    if (!map.has(k)) { const c = snapshotSong(song); if (c) map.set(k, c); }
  };
  for (const it of (config.savedPlaylist || [])) if (it && it.song) consider(it.song);
  for (const pl of (Array.isArray(config.userPlaylists) ? config.userPlaylists : [])) {
    if (!pl || !Array.isArray(pl.songs)) continue;
    for (const e of pl.songs) if (e && e.song) consider(e.song);
  }
  return map;
}

function importPlaylistM3u(config, { content, name } = {}) {
  if (typeof content !== 'string') return fail('M3U 内容必须是文本');
  // 按 UTF-8 字节数算，不是 JS 的 UTF-16 码元数：中文一个字符占 3 字节，按 length 判会放进来三倍体积。
  if (Buffer.byteLength(content, 'utf8') > MAX_M3U_BYTES) return fail(`M3U 内容过大（上限 ${Math.round(MAX_M3U_BYTES / 1024 / 1024)}MB）`);
  const list = ensureList(config);
  let explicitName = null;
  if (name !== undefined && name !== null) {
    const n = validateName(config, name);
    if (!n.ok) return n;
    explicitName = n.name;
  }

  const text = content.replace(/^\ufeff/, '');
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length > MAX_M3U_ENTRIES * 4 + 50) return fail(`M3U 条目过多（上限 ${MAX_M3U_ENTRIES} 条）`);
  const index = localMetadataIndex(config);
  const seenPaths = new Set();
  const songs = [];
  let pending = null;
  let playlistName = '';
  let skipped = 0;
  let entriesSeen = 0;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (/^#EXTINF:/i.test(line)) {
        const rest = line.slice('#EXTINF:'.length);
        const comma = rest.indexOf(',');
        const head = comma >= 0 ? rest.slice(0, comma) : rest;
        const display = comma >= 0 ? rest.slice(comma + 1) : '';
        const dm = /^\s*(-?\d+(?:\.\d+)?)/.exec(head);
        const duration = dm ? Number(dm[1]) : -1;
        pending = { duration: Number.isFinite(duration) ? duration : -1, display };
      } else if (/^#PLAYLIST:/i.test(line)) {
        if (!playlistName) playlistName = truncateCp(cleanInline(line.slice('#PLAYLIST:'.length)), MAX_NAME);
      } else if (/^#NEKOFM:/i.test(line)) {
        // 本应用导出的远程条目（无本地直链）—— 导入时明确跳过
        skipped += 1;
        entriesSeen += 1;
        pending = null;
      }
      continue;
    }
    entriesSeen += 1;
    if (entriesSeen > MAX_M3U_ENTRIES) return fail(`M3U 条目过多（上限 ${MAX_M3U_ENTRIES} 条）`);
    const ext = pending ? parseExtinf(pending.display) : { artist: '', title: '' };
    const extDur = pending && Number.isFinite(pending.duration) && pending.duration >= 0 ? pending.duration : 0;
    pending = null;

    let file = '';
    if (/^file:\/\//i.test(line)) {
      file = normalizeWindowsPath(line, { fromFileUrl: true });
      if (!file) { skipped += 1; continue; }
    } else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(line) || /^(https?|ftp|rtsp|mms|rtmp|rtmps):/i.test(line)) {
      // 远程 URL 不支持离线导入
      skipped += 1;
      continue;
    } else {
      file = normalizeWindowsPath(line);
      if (!file) { skipped += 1; continue; }
    }
    // 路径超长直接跳过（不截断：截出来的路径指向别的文件，比跳过更危险）
    if (file.length > MAX_M3U_PATH) { skipped += 1; continue; }
    const key = pathKey(file);
    if (seenPaths.has(key)) { skipped += 1; continue; }
    seenPaths.add(key);

    const existing = index.get(key);
    let song;
    if (existing) {
      song = clone(existing);
      song.source = 'local';
      song.id = file;
      song.file = file;
      if (!song.name && !song.title) song.name = song.title = ext.title || truncateCp(path.win32.basename(file, path.win32.extname(file)), MAX_M3U_TITLE);
      if (!song.title && song.name) song.title = song.name;
      if (!song.name && song.title) song.name = song.title;
      if (!song.artistText && ext.artist) {
        song.artistText = ext.artist;
        if (!Array.isArray(song.artists) || !song.artists.length) song.artists = [ext.artist];
      }
    } else {
      const base = path.win32.basename(file, path.win32.extname(file)) || file;
      const title = ext.title || truncateCp(base, MAX_M3U_TITLE);
      song = {
        source: 'local', id: file, file,
        name: title, title,
        artists: ext.artist ? [ext.artist] : [],
        artistText: ext.artist || '',
        album: '',
        duration: extDur,
      };
    }
    songs.push(song);
  }

  let finalName;
  if (explicitName !== null) {
    finalName = explicitName;
  } else {
    const base = playlistName || '导入歌单';
    finalName = uniqueDefaultName(config, base);
  }
  const created = createPlaylist(config, { name: finalName, description: '', theme: '', songs });
  if (!created.ok) return created;
  return { ok: true, playlist: created.playlist, count: created.added, skipped: skipped + created.duplicates };
}

module.exports = {
  MAX_NAME, MAX_DESC, MAX_THEME, MAX_M3U_BYTES, MAX_M3U_ENTRIES, SORT_FIELDS,
  ensureList, playlistView, nameTaken, uniqueDefaultName, validateName,
  listPlaylists, getPlaylist, createPlaylist, updatePlaylist, deletePlaylist,
  addToPlaylist, removeFromPlaylist, reorderPlaylist, sortPlaylist,
  copyPlaylist, mergePlaylists, movePlaylistEntries,
  exportPlaylistM3u, importPlaylistM3u,
};
