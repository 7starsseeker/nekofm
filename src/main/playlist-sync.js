/**
 * 网易云歌单 → 用户歌单：只读 Diff 预览 + 确认后的增量同步。
 *
 * 安全不变量：
 *   · previewSync / planSync 不写 config、不写文件、不推进基线；
 *   · applySync 必须带 preview 返回的 confirmToken；应用前按当前配置重新拉取、重新算计划，
 *     计划变了就拒绝，确认后只调用 userPlaylists 的增量添加（从不删除/覆盖本地条目）；
 *   · 源站不再出现、但上次完整拉取/映射见过的曲目只报告为 removed，不删本地；
 *   · 拉取失败 → 不产生计划；截断/条目缺来源 id → complete:false，不报 removed、不推进基线。
 *
 * 持久结构（engine.config.playlistSync）：
 *   { version: 1, links: { "netease:<sourceId>": {
 *       source, sourceId, sourceName, targetPlaylistId,
 *       baseline: { ids:[dedupeKey...], items:{key:{name,artist}}, capturedAt } | null,
 *       mapping: { [key]: { entryId, addedAt, name, artist } },
 *       createdAt, updatedAt, lastAppliedAt,
 *   } } }
 * baseline 只在完整同步时更新；mapping 指向本地真实仍存在的 entryId，随重排/手动增删对账。
 * 完整同步确认后，本次源站已不存在的键会从 baseline 与 mapping 一起移除：
 * 本地保留的副本下次按「未匹配（本地独有）」展示，不会无限重复报 removed。
 * 不完整同步（截断/坏条目）不推进 baseline，也不裁剪 mapping。
 */
'use strict';

const crypto = require('node:crypto');
const userPlaylists = require('./user-playlists');
const { dedupeKey: dedupeKeyOf } = require('../core/queue');

const SYNC_VERSION = 1;
const SOURCE = 'netease';

function fail(code, msg, extra = {}) {
  return { ok: false, code, msg, ...extra };
}

function clone(v) {
  if (v === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(v)); } catch (_) { return null; }
}

function cpLength(s) { return Array.from(String(s)).length; }
function truncateCp(s, max) { const a = Array.from(String(s)); return a.length <= max ? String(s) : a.slice(0, max).join(''); }
function normName(s) { return String(s == null ? '' : s).trim().toLowerCase(); }

function plainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function readLinks(config) {
  const ps = config && plainObject(config.playlistSync) ? config.playlistSync : null;
  return ps && plainObject(ps.links) ? ps.links : {};
}

function readUserLists(config) {
  return config && Array.isArray(config.userPlaylists) ? config.userPlaylists.filter((p) => plainObject(p)) : [];
}

function ensureSyncStore(config) {
  if (!plainObject(config.playlistSync)) config.playlistSync = { version: SYNC_VERSION, links: {} };
  const ps = config.playlistSync;
  if (!Number.isInteger(ps.version)) ps.version = SYNC_VERSION;
  if (!plainObject(ps.links)) ps.links = {};
  return ps;
}

function sourceKeyOf(sourceId) { return `${SOURCE}:${String(sourceId)}`; }

function summaryOf(song) {
  const s = plainObject(song) ? song : {};
  let artist = '';
  if (typeof s.artist === 'string') artist = s.artist;
  else if (Array.isArray(s.artists)) artist = s.artists.map((a) => (a && typeof a === 'object' ? a.name : a)).filter(Boolean).join(' / ');
  else if (s.artist && typeof s.artist === 'object' && s.artist.name) artist = String(s.artist.name);
  return { name: String(s.name || s.title || ''), artist };
}

function cleanRemoteName(name, sourceId) {
  const s = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const cut = truncateCp(s, userPlaylists.MAX_NAME);
  return cut || truncateCp(`网易云歌单 ${sourceId}`, userPlaylists.MAX_NAME);
}

/** 拉取适配器：网络/解析全注入，纯测试不联网。resolvePlaylistId/playlist 沿用既有客户端。 */
async function fetchNeteaseRemote(netease, query = {}) {
  const rawInput = query.input != null && String(query.input).trim() ? query.input : query.sourceId;
  let parsed;
  try { parsed = await netease.resolvePlaylistId(rawInput); }
  catch (e) { return { ok: false, msg: '歌单链接解析失败：' + ((e && e.message) || e) }; }
  if (!parsed || !parsed.ok) return { ok: false, msg: (parsed && parsed.msg) || '无法识别歌单 ID/链接' };
  let pl;
  try { pl = await netease.playlist(parsed.id, { limit: 0 }); }
  catch (e) { return { ok: false, msg: '歌单拉取失败：' + ((e && e.message) || e) }; }
  if (!pl || !pl.ok) return { ok: false, code: pl && pl.code, msg: (pl && pl.msg) || '歌单拉取失败' };
  return { ...pl, id: String(pl.id || parsed.id), requestedId: String(parsed.id) };
}

function analyzeRemote(remote, requestedId) {
  if (!remote || remote.ok !== true) {
    return fail('FETCH_FAILED', (remote && remote.msg) || '歌单拉取失败');
  }
  if (!Array.isArray(remote.tracks)) return fail('FETCH_FAILED', '歌单返回格式异常：缺少曲目列表');
  const tracks = remote.tracks;
  const sourceId = String(remote.id || requestedId || '').trim();
  if (!sourceId) return fail('FETCH_FAILED', '歌单返回格式异常：缺少歌单 ID');
  const totalNum = Number(remote.trackCount);
  const total = Number.isFinite(totalNum) && totalNum >= 0 ? totalNum : null;
  const fetchedNum = Number(remote.fetched);
  const fetched = Number.isFinite(fetchedNum) ? fetchedNum : tracks.length;
  const fetchComplete = !remote.truncated && total !== null && tracks.length >= total && fetched === tracks.length;
  const invalidRemote = [];
  const unique = [];
  const seen = new Set();
  let duplicateRemote = 0;
  for (let i = 0; i < tracks.length; i++) {
    const raw = tracks[i];
    if (!plainObject(raw)) { invalidRemote.push({ index: i, name: '', reason: '条目不是歌曲对象' }); continue; }
    const song = clone(raw);
    if (!plainObject(song)) { invalidRemote.push({ index: i, name: '', reason: '歌曲快照无法序列化' }); continue; }
    if (song.source == null || song.source === '') song.source = SOURCE;
    const hasId = (song.id !== undefined && song.id !== null && String(song.id).trim() !== '');
    if (!hasId) {
      invalidRemote.push({ index: i, name: String(song.name || song.title || ''), reason: '缺少来源歌曲 ID，无法稳定匹配' });
      continue;
    }
    let key = '';
    try { key = dedupeKeyOf(song); } catch (_) { key = ''; }
    if (!key || /^title:/.test(key)) {
      invalidRemote.push({ index: i, name: String(song.name || song.title || ''), reason: '无法生成稳定去重键' });
      continue;
    }
    if (seen.has(key)) { duplicateRemote++; continue; }
    seen.add(key);
    unique.push({ key, song, index: i });
  }
  const complete = fetchComplete && invalidRemote.length === 0;
  return {
    ok: true, source: SOURCE, sourceId, requestedId: requestedId == null ? sourceId : String(requestedId),
    name: String(remote.name || ''), cover: String(remote.cover || ''),
    tracksCount: tracks.length, fetched, declaredTotal: total, truncated: !!remote.truncated,
    fetchComplete, complete, unique, invalidRemote, duplicateRemote,
    keys: unique.map((x) => x.key),
  };
}

function resolveTarget(config, { targetId, targetName, sourceId, remoteName, link }) {
  const list = readUserLists(config);
  const explicit = targetId !== undefined && targetId !== null && String(targetId).trim() !== '';
  if (explicit) {
    const id = String(targetId).trim();
    const raw = list.find((p) => p.id === id);
    if (!raw) return fail('TARGET_MISSING', '目标歌单不存在（可能已被删除）；请重新选择目标，未修改任何数据');
    return {
      ok: true, mode: 'existing', id: raw.id, name: raw.name, raw, reason: 'explicit',
      relinkFrom: link && link.targetPlaylistId && link.targetPlaylistId !== raw.id ? link.targetPlaylistId : '',
    };
  }
  if (link && link.targetPlaylistId) {
    const raw = list.find((p) => p.id === link.targetPlaylistId);
    if (!raw) return fail('TARGET_MISSING', '已映射的同步目标歌单不存在（可能已被删除）；请指定新的 targetId（或先删除该歌单的同步映射），未修改任何数据');
    return { ok: true, mode: 'existing', id: raw.id, name: raw.name, raw, reason: 'link', relinkFrom: '' };
  }
  let desired;
  const nameProvided = targetName !== undefined && targetName !== null;
  if (nameProvided) {
    const rawName = String(targetName).trim();
    if (/[\u0000-\u001f\u007f]/.test(rawName)) return fail('INVALID_TARGET_NAME', '歌单名称不能包含换行/控制字符');
    const len = cpLength(rawName);
    if (len < 1 || len > userPlaylists.MAX_NAME) return fail('INVALID_TARGET_NAME', `歌单名称长度需为 1–${userPlaylists.MAX_NAME} 个字符`);
    desired = rawName;
  } else {
    desired = cleanRemoteName(remoteName, sourceId);
  }
  const matches = list.filter((p) => typeof p.name === 'string' && normName(p.name) === normName(desired));
  if (matches.length > 1) return fail('AMBIGUOUS_TARGET_NAME', '存在多个同名用户歌单，无法自动决定同步目标；请显式传 targetId，未修改任何数据');
  if (matches.length === 1) {
    const raw = matches[0];
    return { ok: true, mode: 'existing', id: raw.id, name: raw.name, raw, reason: 'same_name', relinkFrom: '' };
  }
  return { ok: true, mode: 'create', id: null, name: desired, raw: null, reason: 'new', relinkFrom: '' };
}

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function hashPlan(fingerprint) {
  return crypto.createHash('sha256').update(stableStringify(fingerprint)).digest('hex');
}

function encodeToken(hash, plan) {
  return Buffer.from(JSON.stringify({ v: 1, h: hash, m: plan.target.mode, t: plan.target.mode === 'existing' ? plan.target.id : '', s: plan.sourceId }), 'utf8').toString('base64url');
}

function decodeToken(token) {
  if (typeof token !== 'string' || !token) return null;
  try {
    const o = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (!plainObject(o) || o.v !== 1 || !/^[0-9a-f]{64}$/.test(String(o.h || ''))) return null;
    if (o.m !== 'existing' && o.m !== 'create') return null;
    if (o.m === 'existing' && (typeof o.t !== 'string' || !o.t)) return null;
    return o;
  } catch (_) { return null; }
}

/** 纯计划：给定 config 与已经拉回来的 remote 对象，计算 Diff 与 confirmToken；不写 config。 */
function planFromRemote({ config, remote, requestedId, targetId, targetName, now = Date.now } = {}) {
  const analysis = analyzeRemote(remote, requestedId);
  if (!analysis.ok) return analysis;
  const links = readLinks(config);
  const linkKey = sourceKeyOf(analysis.sourceId);
  const prevLink = plainObject(links[linkKey]) ? links[linkKey] : null;
  const explicitId = targetId !== undefined && targetId !== null && String(targetId).trim() !== '';
  const target = resolveTarget(config, { targetId, targetName, sourceId: analysis.sourceId, remoteName: analysis.name, link: prevLink });
  if (!target.ok) return target;
  const relink = !!(target.relinkFrom);
  // 显式指向另一个歌单 = 重新绑定：旧目标的基线/映射不沿用。同一目标仍沿用。
  const effectiveLink = prevLink && !relink ? prevLink : null;
  const targetRaw = target.raw;
  const entries = targetRaw && Array.isArray(targetRaw.songs) ? targetRaw.songs.filter((e) => e && typeof e.entryId === 'string' && plainObject(e.song)) : [];
  const targetByKey = new Map();
  for (const e of entries) {
    let k = '';
    try { k = dedupeKeyOf(e.song); } catch (_) { k = ''; }
    if (k && !targetByKey.has(k)) targetByKey.set(k, e);
  }
  const remoteKeySet = new Set(analysis.keys);
  const baseline = effectiveLink && plainObject(effectiveLink.baseline) && Array.isArray(effectiveLink.baseline.ids) ? effectiveLink.baseline : null;
  const baselineIds = baseline ? baseline.ids.filter((x) => typeof x === 'string') : [];
  const mapping = effectiveLink && plainObject(effectiveLink.mapping) ? effectiveLink.mapping : {};
  const knownKeys = new Set([...baselineIds, ...Object.keys(mapping)]);

  const existing = [];
  const added = [];
  for (const item of analysis.unique) {
    const te = targetByKey.get(item.key);
    if (te) {
      existing.push({ key: item.key, entryId: te.entryId, ...summaryOf(item.song), mapped: !!mapping[item.key] });
    } else {
      added.push({ key: item.key, song: item.song, previouslySynced: Object.prototype.hasOwnProperty.call(mapping, item.key) });
    }
  }
  // 本地独有：目标里存在、但既不在当前源站也不在同步基线/映射里 —— 视为未匹配，绝不删/绝不算源站移除。
  const unmatched = [];
  for (const e of entries) {
    let k = '';
    try { k = dedupeKeyOf(e.song); } catch (_) { k = ''; }
    if (k && !remoteKeySet.has(k) && !knownKeys.has(k)) unmatched.push({ entryId: e.entryId, key: k, song: clone(e.song) });
  }
  const removed = [];
  if (analysis.complete) {
    for (const k of knownKeys) {
      if (remoteKeySet.has(k)) continue;
      const te = targetByKey.get(k);
      const base = baseline && plainObject(baseline.items) && plainObject(baseline.items[k]) ? baseline.items[k] : null;
      const sum = te ? summaryOf(te.song) : (base ? { name: String(base.name || ''), artist: String(base.artist || '') } : summaryOf(null));
      removed.push({
        key: k, entryId: te ? te.entryId : (mapping[k] && mapping[k].entryId) || null,
        stillInTarget: !!te, ...sum, ...(te ? { song: clone(te.song) } : {}),
      });
    }
  }
  const summaryTarget = { mode: target.mode, id: target.id, name: target.mode === 'existing' ? targetRaw.name : target.name, reason: target.reason, relinkFrom: target.relinkFrom || '' };
  const targetIdForToken = target.mode === 'existing' ? target.id : '';
  // 确认令牌只覆盖「会影响应用结果」的内容：目标 ID/新建名称、可新增项、完整源键集合/基线。
  const fingerprint = {
    v: SYNC_VERSION, sourceId: analysis.sourceId,
    targetMode: target.mode, targetId: targetIdForToken,
    targetName: target.mode === 'create' ? target.name : '',
    complete: analysis.complete,
    added: added.map((x) => ({ key: x.key, song: x.song })),
    remoteKeys: analysis.complete ? analysis.keys : [],
    fetchComplete: analysis.fetchComplete,
    uniqueKeys: analysis.keys,
  };
  const hash = hashPlan(fingerprint);
  const counts = {
    fetched: analysis.tracksCount, uniqueRemote: analysis.unique.length,
    invalidRemote: analysis.invalidRemote.length, duplicateRemote: analysis.duplicateRemote,
    existing: existing.length, added: added.length, removed: removed.length, unmatched: unmatched.length,
  };
  const warnings = [];
  if (!analysis.fetchComplete) warnings.push('源站拉取不完整（可能被截断或缺少总数）：不计算源站已移除，也不推进同步基线');
  if (analysis.invalidRemote.length) warnings.push(`有 ${analysis.invalidRemote.length} 首源曲目无法稳定识别，已列入 invalidRemote：不计算源站已移除，也不推进同步基线`);
  if (relink) warnings.push(`确认后将把该源歌单的同步映射从旧目标 ${target.relinkFrom} 改绑到当前目标；旧歌单内容本身不会被修改`);
  const plan = {
    ok: true, readOnly: true,
    source: SOURCE, sourceId: analysis.sourceId, sourceName: analysis.name, sourceCover: analysis.cover,
    fetched: analysis.fetched, fetchedCount: analysis.tracksCount, trackCount: analysis.declaredTotal,
    truncated: analysis.truncated, fetchComplete: analysis.fetchComplete, complete: analysis.complete,
    target: summaryTarget,
    diff: { added, existing, removed, unmatched, invalidRemote: analysis.invalidRemote },
    counts,
    baseline: {
      existed: !!baseline, capturedAt: baseline ? baseline.capturedAt || null : null,
      ids: baselineIds.length, willAdvance: analysis.complete,
    },
    link: { key: linkKey, existed: !!effectiveLink, targetPlaylistId: target.mode === 'existing' ? target.id : '', relink },
    warnings,
    confirmToken: encodeToken(hash, { target: { mode: target.mode, id: target.id }, sourceId: analysis.sourceId }),
  };
  return {
    ok: true, plan, hash, analysis, target, relink, effectiveLink: effectiveLink || null,
    prevLinkExists: !!prevLink, linkKey, baseline, mapping, targetByKey,
  };
}

/** 纯预览（remote 已给出）：只返回公开计划对象，不暴露内部可变引用。 */
function planSync({ config, remote, requestedId, targetId, targetName, now } = {}) {
  const r = planFromRemote({ config, remote, requestedId, targetId, targetName, now });
  return r.ok ? clone(r.plan) : r;
}

/** 完整预览：调用注入的 fetchRemote({input, sourceId})；任何路径都不写 config。 */
async function previewSync({ config, fetchRemote, params = {}, now = Date.now } = {}) {
  if (typeof fetchRemote !== 'function') return fail('NO_FETCH', '缺少歌单拉取器');
  const input = params.input != null ? params.input : (params.url != null ? params.url : '');
  const sourceId = params.sourceId != null ? params.sourceId : '';
  let remote;
  try { remote = await fetchRemote({ input, sourceId }); }
  catch (e) { return fail('FETCH_FAILED', '歌单拉取失败：' + ((e && e.message) || e)); }
  if (!remote || remote.ok !== true) return fail('FETCH_FAILED', (remote && remote.msg) || '歌单拉取失败');
  const requestedId = String(remote.requestedId || (remote.ok && remote.id) || sourceId || '');
  const r = planFromRemote({ config, remote, requestedId, targetId: params.targetId, targetName: params.targetName, now });
  return r.ok ? clone(r.plan) : r;
}

/** 确认应用：重新拉取 → 重算计划 → 核对 confirmToken → 增量写入 config（仅成功时）。 */
async function applySync({ config, fetchRemote, params = {}, now = Date.now } = {}) {
  const token = decodeToken(params.confirmToken);
  if (!params.confirmToken) return fail('CONFIRM_REQUIRED', '缺少 confirmToken：请先预览确认，未修改任何数据');
  if (!token) return fail('INVALID_TOKEN', 'confirmToken 无效：请重新预览确认，未修改任何数据');
  if (typeof fetchRemote !== 'function') return fail('NO_FETCH', '缺少歌单拉取器');
  const input = params.input != null ? params.input : (params.url != null ? params.url : '');
  const sourceId = params.sourceId != null ? params.sourceId : '';
  let remote;
  try { remote = await fetchRemote({ input, sourceId }); }
  catch (e) { return fail('FETCH_FAILED', '歌单拉取失败：' + ((e && e.message) || e)); }
  if (!remote || remote.ok !== true) return fail('FETCH_FAILED', (remote && remote.msg) || '歌单拉取失败（预览确认未应用，未修改任何数据）');
  // 注意：token 里的 sourceId 是上次预览的规范化 ID；本次 remote 若返回了同一 ID，requestedId 用 token.s 兜底。
  const requestedId = String(token.s || remote.requestedId || remote.id || sourceId || '');
  const built = planFromRemote({ config, remote, requestedId, targetId: params.targetId, targetName: params.targetName, now });
  if (!built.ok) return built;
  const { plan, analysis } = built;
  // 先判断“目标在预览后被删除”：旧目标 ID 已不存在时给出明确边界错误。
  if (token.m === 'existing' && token.t) {
    const still = readUserLists(config).some((p) => p.id === token.t);
    if (!still) return fail('TARGET_MISSING', '目标歌单在预览确认后已被删除；未修改任何数据，请重新预览选择目标');
  }
  if (token.s && token.s !== plan.sourceId) return fail('PLAN_CHANGED', '预览来自另一个源歌单或源歌单 ID 已变化：请重新预览确认，未修改任何数据');
  if (token.m !== plan.target.mode || token.t !== (plan.target.mode === 'existing' ? plan.target.id : '')) {
    return fail('PLAN_CHANGED', '目标歌单在预览后发生变化：请重新预览确认，未修改任何数据');
  }
  if (token.h !== built.hash) {
    return fail('PLAN_CHANGED', '源站或本地歌单在预览后已变化（新增/移除/手工改动）：请重新预览确认，未修改任何数据');
  }

  const ts = typeof now === 'function' ? now() : now;
  const cfg = config;
  let targetId = plan.target.id;
  let createdId = null;
  if (plan.target.mode === 'create') {
    const cr = userPlaylists.createPlaylist(cfg, { name: plan.target.name });
    if (!cr.ok) return fail('TARGET_CREATE_FAILED', '创建同步目标歌单失败：' + cr.msg + '；未修改任何数据');
    createdId = cr.playlist.id;
    targetId = createdId;
  }
  const songsToAdd = plan.diff.added.map((x) => x.song);
  let addedResult = { added: 0, duplicates: 0 };
  if (songsToAdd.length) {
    const ar = userPlaylists.addToPlaylist(cfg, { id: targetId, songs: songsToAdd });
    if (!ar.ok) {
      if (createdId) { try { userPlaylists.deletePlaylist(cfg, { id: createdId }); } catch (_) { /* 回滚尽力而为 */ } }
      return fail('APPLY_FAILED', '写入歌单失败：' + ar.msg + '；未修改任何数据');
    }
    addedResult = ar;
  }
  const viewRes = userPlaylists.getPlaylist(cfg, { id: targetId });
  if (!viewRes.ok) return fail('TARGET_MISSING', '目标歌单在写入时不存在；未修改同步状态');
  const playlist = viewRes.playlist;
  const targetByKeyAfter = new Map();
  const entryById = new Map();
  for (const e of playlist.songs || []) { entryById.set(e.entryId, e); }
  for (const e of playlist.songs || []) {
    let k = '';
    try { k = dedupeKeyOf(e.song); } catch (_) { k = ''; }
    if (k && !targetByKeyAfter.has(k)) targetByKeyAfter.set(k, e);
  }
  const prevMapping = built.mapping;
  const currentRemoteKeys = new Set(analysis.keys);
  const nextMapping = {};
  for (const [k, v] of Object.entries(prevMapping)) {
    // 完整确认后映射只保留当前源站仍存在的键；源站已移除的本地副本降为 unmatched。
    // 不完整拉取无法判断源站是否移除，保留仍指向真实条目的旧映射。
    if (analysis.complete && !currentRemoteKeys.has(k)) continue;
    if (v && typeof v.entryId === 'string' && entryById.has(v.entryId)) nextMapping[k] = { ...v };
  }
  for (const item of analysis.unique) {
    const te = targetByKeyAfter.get(item.key);
    if (!te) continue;
    const prev = nextMapping[item.key];
    const sum = summaryOf(item.song);
    nextMapping[item.key] = {
      entryId: te.entryId,
      addedAt: prev && prev.entryId === te.entryId && Number.isFinite(prev.addedAt) ? prev.addedAt : ts,
      name: sum.name, artist: sum.artist,
    };
  }
  let nextBaseline = built.baseline;
  if (analysis.complete) {
    const items = {};
    for (const item of analysis.unique) items[item.key] = summaryOf(item.song);
    nextBaseline = { ids: [...analysis.keys], items, capturedAt: ts };
  }
  const store = ensureSyncStore(cfg);
  const prevLink = built.effectiveLink;
  const prevTargetLink = built.relink ? null : (prevLink || null);
  store.links[built.linkKey] = {
    source: SOURCE, sourceId: analysis.sourceId, sourceName: analysis.name, targetPlaylistId: targetId,
    baseline: nextBaseline || null, mapping: nextMapping,
    createdAt: prevTargetLink && prevTargetLink.createdAt ? prevTargetLink.createdAt : ts,
    updatedAt: ts, lastAppliedAt: ts,
  };
  const warnings = [...plan.warnings];
  if (plan.target.mode === 'create') warnings.unshift('已新建目标歌单《' + plan.target.name + '》');
  return {
    ok: true, added: addedResult.added, duplicates: addedResult.duplicates || 0,
    existing: plan.counts.existing, removed: plan.diff.removed, unmatched: plan.diff.unmatched,
    invalidRemote: plan.diff.invalidRemote, counts: { ...plan.counts, added: addedResult.added },
    complete: analysis.complete, fetchComplete: analysis.fetchComplete,
    baselineAdvanced: analysis.complete,
    baseline: nextBaseline ? { capturedAt: nextBaseline.capturedAt, ids: nextBaseline.ids.length } : null,
    target: { ...plan.target, id: targetId }, playlist,
    link: {
      key: built.linkKey, sourceId: analysis.sourceId, targetPlaylistId: targetId,
      mappingCount: Object.keys(nextMapping).length, createdAt: store.links[built.linkKey].createdAt,
      updatedAt: ts, lastAppliedAt: ts, relinkedFrom: built.relink ? plan.target.relinkFrom : '',
    },
    warnings,
    msg: `同步完成：新增 ${addedResult.added} 首，已存在 ${plan.counts.existing} 首`
      + (analysis.complete ? `，源站已移除 ${plan.diff.removed.length} 首（仅报告，未删本地）` : '；源站拉取不完整，未计算源站移除、未推进基线'),
  };
}

function ensureConfig(config) {
  if (!plainObject(config)) throw new Error('config 必须是对象');
  ensureSyncStore(config);
  return config.playlistSync;
}

module.exports = {
  SYNC_VERSION, SOURCE,
  fetchNeteaseRemote, previewSync, applySync, planSync, planFromRemote,
  analyzeRemote, resolveTarget, ensureSyncStore, ensureConfig, sourceKeyOf,
};
