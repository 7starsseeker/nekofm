'use strict';

/**
 * 跨来源歌单同步（网易云 → 用户歌单）Diff 预览 / 确认增量同步测试。
 * 全部纯 Node：网络拉取由 fetchRemote / engine.netease 注入，不联网、不依赖 Electron。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NEKOFM_DATA = path.join(os.tmpdir(), 'nekofm-data-playlist-sync-test');
fs.rmSync(process.env.NEKOFM_DATA, { recursive: true, force: true });

const { test } = require('node:test');
const assert = require('node:assert/strict');
const sync = require('../src/main/playlist-sync');
const userPlaylists = require('../src/main/user-playlists');
const { dedupeKey } = require('../src/core/queue');
const { Engine } = require('../src/main/engine');
const { createCommandHandler } = require('../src/main/commands');
const { DEFAULT_CONFIG, deepMerge } = require('../src/core/config');

const clone = (v) => JSON.parse(JSON.stringify(v));

function netSong(id, over = {}) {
  return {
    source: 'netease', id: String(id),
    name: `网${id}`, title: `网${id}`,
    artists: [`歌手${id}`], artistText: `歌手${id}`,
    album: `专辑${id}`, duration: 180 + (Number.isFinite(Number(id)) ? Number(id) : 0),
    ...over,
  };
}

function remote(id, songs, over = {}) {
  const tracks = songs.map((s) => clone(s));
  return {
    ok: true, id: String(id), name: `源歌单${id}`, cover: 'http://example.invalid/cover.jpg',
    trackCount: tracks.length, fetched: tracks.length, truncated: false, tracks,
    ...over,
  };
}

function freshConfig() {
  return {
    userPlaylists: [],
    savedPlaylist: [{ song: netSong('saved1'), uid: 'u1', uname: '观众', requestedAt: 1 }],
    playlistSync: { version: 1, links: {} },
    playlists: { imported: [{ id: 'legacy-import', name: '旧导入结构', songs: [] }] },
    idle: { enabled: true, scope: 'all_collected', playlistIds: [], avoidRecent: 3, shuffle: false },
  };
}

async function fetchReturning(r) {
  return typeof r === 'function' ? r() : clone(r);
}

// ------------------------------------------------------------ 分析 / 纯计划
test('analyzeRemote：拉取失败/缺曲目/缺 ID 明确失败；重复源曲目去重，缺 ID 条目单列 invalidRemote 且不完整', () => {
  assert.equal(sync.analyzeRemote({ ok: false, msg: 'boom' }, '1').code, 'FETCH_FAILED');
  assert.equal(sync.analyzeRemote({ ok: true, id: '1' }, '1').code, 'FETCH_FAILED');
  assert.equal(sync.analyzeRemote({ ok: true, tracks: [] }, '').code, 'FETCH_FAILED');

  const a = sync.analyzeRemote({
    ok: true, id: '9', name: 'x', trackCount: 4, fetched: 4, truncated: false,
    tracks: [netSong('1'), netSong('1', { name: '重复副本' }), { source: 'netease', name: '没有 id' }, netSong('2')],
  }, '9');
  assert.equal(a.ok, true);
  assert.equal(a.unique.length, 2);
  assert.equal(a.unique[0].song.name, '网1', '重复键保留首次出现');
  assert.equal(a.duplicateRemote, 1);
  assert.equal(a.invalidRemote.length, 1);
  assert.equal(a.invalidRemote[0].index, 2);
  assert.equal(a.fetchComplete, true);
  assert.equal(a.complete, false, '有无法稳定识别的源条目 → 不是完整快照');

  const truncated = sync.analyzeRemote(remote('9', [netSong('1')], { trackCount: 5, truncated: true }), '9');
  assert.equal(truncated.fetchComplete, false);
  const noTotal = sync.analyzeRemote({ ok: true, id: '9', tracks: [netSong('1')] }, '9');
  assert.equal(noTotal.fetchComplete, false, '没有总数不能猜完整');
  assert.equal(noTotal.complete, false);
  const defaultSource = sync.analyzeRemote({ ok: true, id: '9', trackCount: 1, fetched: 1, tracks: [{ id: '5', name: '漏 source' }] }, '9');
  assert.equal(defaultSource.unique[0].song.source, 'netease');
});

test('planSync：首次预览只读、不创建歌单/映射/基线；同名（去空白忽略大小写）复用已有目标；默认新建名规范化', () => {
  const cfg = freshConfig();
  const before = clone(cfg);
  const r = remote('100', [netSong('1'), netSong('2'), netSong('2'), netSong('3')], { name: '  私藏\n歌单  ' });
  const plan = sync.planSync({ config: cfg, remote: r, requestedId: '100' });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.deepEqual(cfg, before, '预览路径绝不写 config');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.complete, true);
  assert.equal(plan.target.mode, 'create');
  assert.equal(plan.target.name, '私藏 歌单', '控制字符转空格、压缩空白、trim');
  assert.deepEqual(plan.counts, { fetched: 4, uniqueRemote: 3, invalidRemote: 0, duplicateRemote: 1, existing: 0, added: 3, removed: 0, unmatched: 0 });
  assert.equal(plan.diff.added.length, 3);
  assert.equal(plan.baseline.existed, false);
  assert.equal(plan.baseline.willAdvance, true);
  assert.equal(typeof plan.confirmToken, 'string');
  assert.ok(plan.confirmToken.length > 20);
  assert.equal(plan.diff.added[0].song.name, '网1');
  assert.equal(plan.diff.added[0].previouslySynced, false);
  // 再次预览同输入：token 稳定；不因调用 now 不同而变
  const plan2 = sync.planSync({ config: cfg, remote: r, requestedId: '100', now: () => 1 });
  assert.equal(plan2.confirmToken, plan.confirmToken);
  // 返回的是克隆，修改预览结果不会碰输入 remote/config
  plan.diff.added[0].song.name = '被改了';
  assert.equal(r.tracks[0].name, '网1');
  assert.deepEqual(cfg, before);
});

test('planSync：已有目标按去重键算已存在/新增/未匹配；同名唯一目标复用、同名多个拒绝；显式目标与名称校验', () => {
  const cfg = freshConfig();
  const manual = netSong('manual', { name: '手动收藏' });
  const p = userPlaylists.createPlaylist(cfg, { name: '私藏歌单', songs: [netSong('1'), manual] }).playlist;
  const before = clone(cfg);
  const r = remote('100', [netSong('1', { name: '源站同 key 不同标题' }), netSong('2')], { name: ' 私藏歌单 ' });
  const plan = sync.planSync({ config: cfg, remote: r, requestedId: '100' });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.target.mode, 'existing');
  assert.equal(plan.target.id, p.id);
  assert.equal(plan.target.reason, 'same_name');
  assert.equal(plan.counts.existing, 1);
  assert.equal(plan.counts.added, 1);
  assert.equal(plan.counts.unmatched, 1);
  assert.equal(plan.counts.removed, 0, '没有基线/映射时本地独有曲目只算未匹配，永不算源站移除');
  assert.equal(plan.diff.existing[0].key, dedupeKey(netSong('1')));
  assert.equal(plan.diff.existing[0].entryId, p.songs[0].entryId);
  assert.equal(plan.diff.unmatched[0].song.name, '手动收藏');
  assert.equal(plan.diff.added[0].key, dedupeKey(netSong('2')));
  assert.equal(plan.diff.removed.length, 0);
  assert.deepEqual(cfg, before);

  // 另一链接记录已绑定 p 时，targetName 不参与；没有绑定时同名解析。
  assert.equal(sync.planSync({ config: cfg, remote: r, requestedId: '100', targetId: 'nope' }).code, 'TARGET_MISSING');
  assert.equal(sync.planSync({ config: cfg, remote: r, requestedId: '100', targetId: p.id }).target.reason, 'explicit');
  assert.equal(sync.planSync({ config: cfg, remote: r, requestedId: '100', targetName: '' }).code, 'INVALID_TARGET_NAME');
  assert.equal(sync.planSync({ config: cfg, remote: r, requestedId: '100', targetName: 'x'.repeat(61) }).code, 'INVALID_TARGET_NAME');
  assert.equal(sync.planSync({ config: cfg, remote: r, requestedId: '100', targetName: 'a\nb' }).code, 'INVALID_TARGET_NAME');
  // 用显式名字新建另一个
  const other = sync.planSync({ config: cfg, remote: r, requestedId: '100', targetName: '  新目标  ' });
  assert.equal(other.target.mode, 'create');
  assert.equal(other.target.name, '新目标');

  // 两个同名歌单（旧配置可能手工改出）→ 不猜
  const dupCfg = freshConfig();
  dupCfg.userPlaylists.push(
    { id: 'a', name: '同名', description: '', theme: '', createdAt: 1, updatedAt: 1, songs: [] },
    { id: 'b', name: ' 同名 ', description: '', theme: '', createdAt: 1, updatedAt: 1, songs: [] },
  );
  assert.equal(sync.planSync({ config: dupCfg, remote: r, requestedId: '100', targetName: '同名' }).code, 'AMBIGUOUS_TARGET_NAME');

  // 已绑定目标被删：无显式 targetId 时明确报错，不偷偷换同名歌单
  const cfg2 = freshConfig();
  const p2 = userPlaylists.createPlaylist(cfg2, { name: '绑定目标' }).playlist;
  cfg2.playlistSync.links['netease:200'] = { source: 'netease', sourceId: '200', sourceName: 'x', targetPlaylistId: p2.id, baseline: null, mapping: {}, createdAt: 1, updatedAt: 1, lastAppliedAt: 1 };
  cfg2.userPlaylists = []; // 模拟绑定目标已被用户删除（映射仍指向旧 id）
  const miss = sync.planSync({ config: cfg2, remote: remote('200', [netSong('1')]), requestedId: '200' });
  assert.equal(miss.code, 'TARGET_MISSING');
  assert.match(miss.msg, /指定新的 targetId/);
});

// ------------------------------------------------------------ 完整预览 / 确认
test('previewSync：拉取失败或抛异常 → FETCH_FAILED，不写 config；成功预览不建映射/基线', async () => {
  const cfg = freshConfig();
  const before = clone(cfg);
  assert.equal((await sync.previewSync({ config: cfg, fetchRemote: 'x', params: {} })).code, 'NO_FETCH');
  assert.equal((await sync.previewSync({ config: cfg, fetchRemote: async () => ({ ok: false, msg: '源站 500' }), params: {} })).code, 'FETCH_FAILED');
  assert.equal((await sync.previewSync({ config: cfg, fetchRemote: async () => { throw new Error('timeout'); }, params: {} })).code, 'FETCH_FAILED');
  let seen = null;
  const ok = await sync.previewSync({
    config: cfg, params: { input: 'https://music.163.com/playlist?id=100', targetName: '我的同步' },
    fetchRemote: async (q) => { seen = q; return remote('100', [netSong('1'), netSong('2')]); },
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(seen.input, 'https://music.163.com/playlist?id=100');
  assert.equal(ok.target.mode, 'create');
  assert.equal(ok.target.name, '我的同步');
  assert.equal(ok.counts.added, 2);
  assert.deepEqual(cfg, before, 'preview 不创建目标、不写 playlistSync');
});

test('applySync：缺令牌/坏令牌/拉取失败/计划变化/目标被删都拒绝且不改配置；成功后一次落完整映射与基线', async () => {
  const cfg = freshConfig();
  const before = clone(cfg);
  const r = remote('100', [netSong('1'), netSong('2'), netSong('3')]);
  let fetchCount = 0;
  const sameFetch = async () => { fetchCount++; return clone(r); };

  let out = await sync.applySync({ config: cfg, fetchRemote: sameFetch, params: {} });
  assert.equal(out.code, 'CONFIRM_REQUIRED');
  out = await sync.applySync({ config: cfg, fetchRemote: sameFetch, params: { confirmToken: 'not-a-token' } });
  assert.equal(out.code, 'INVALID_TOKEN');
  assert.equal(fetchCount, 0, '令牌检查先于任何网络/写入');
  assert.deepEqual(cfg, before);

  const preview = await sync.previewSync({ config: cfg, fetchRemote: sameFetch, params: { targetName: '同步目标' } });
  assert.equal(preview.ok, true);
  const token = preview.confirmToken;
  assert.equal(fetchCount, 1);

  // 拉取失败发生在写入前
  out = await sync.applySync({ config: cfg, fetchRemote: async () => ({ ok: false, msg: '网络断了' }), params: { confirmToken: token } });
  assert.equal(out.code, 'FETCH_FAILED');
  assert.deepEqual(cfg, before);

  // 预览后源站变化：计划/令牌不同 → 不创建目标、不写链接/基线
  out = await sync.applySync({ config: cfg, fetchRemote: async () => remote('100', [netSong('1'), netSong('2')]), params: { targetName: '同步目标', confirmToken: token } });
  assert.equal(out.code, 'PLAN_CHANGED');
  assert.deepEqual(cfg, before);

  // 源歌单 ID 变化
  out = await sync.applySync({ config: cfg, fetchRemote: async () => remote('101', [netSong('1'), netSong('2'), netSong('3')]), params: { targetName: '同步目标', confirmToken: token } });
  assert.equal(out.code, 'PLAN_CHANGED');
  assert.deepEqual(cfg, before);

  // 预览后有人先建了同名歌单：解析结果 create→existing，令牌不匹配，不增量写入
  const raced = clone(cfg);
  const racedTarget = userPlaylists.createPlaylist(raced, { name: '同步目标' }).playlist;
  const racedBefore = clone(raced);
  out = await sync.applySync({ config: raced, fetchRemote: sameFetch, params: { targetName: '同步目标', confirmToken: token } });
  assert.equal(out.code, 'PLAN_CHANGED');
  assert.deepEqual(raced, racedBefore);
  assert.equal(userPlaylists.getPlaylist(raced, { id: racedTarget.id }).playlist.songs.length, 0);

  // 真正的确认应用
  const ok = await sync.applySync({ config: cfg, fetchRemote: sameFetch, params: { targetName: '同步目标', confirmToken: token }, now: () => 1700000000000 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.added, 3);
  assert.equal(ok.duplicates, 0);
  assert.equal(ok.removed.length, 0);
  assert.equal(ok.target.mode, 'create');
  assert.equal(ok.complete, true);
  assert.equal(ok.baselineAdvanced, true);
  assert.equal(ok.baseline.ids, 3);
  assert.equal(ok.baseline.capturedAt, 1700000000000);
  assert.equal(cfg.userPlaylists.length, 1);
  const target = cfg.userPlaylists[0];
  assert.equal(target.name, '同步目标');
  assert.deepEqual(target.songs.map((e) => e.song.id), ['1', '2', '3']);
  assert.deepEqual(target.songs.map((e) => e.song.name), ['网1', '网2', '网3'], '保存完整独立快照');
  assert.deepEqual(cfg.savedPlaylist, before.savedPlaylist, '不碰已收录');
  assert.deepEqual(cfg.idle, before.idle, '不碰闲时配置');
  assert.deepEqual(cfg.playlists, before.playlists, '不碰旧网易云导入结构 config.playlists');
  const link = cfg.playlistSync.links['netease:100'];
  assert.equal(link.targetPlaylistId, target.id);
  assert.equal(link.source, 'netease');
  assert.equal(link.sourceId, '100');
  assert.equal(link.sourceName, '源歌单100');
  assert.equal(link.lastAppliedAt, 1700000000000);
  assert.equal(link.createdAt, 1700000000000);
  assert.deepEqual(link.baseline.ids, ['1', '2', '3'].map((id) => dedupeKey(netSong(id))));
  assert.equal(link.baseline.capturedAt, 1700000000000);
  assert.deepEqual(Object.keys(link.mapping).sort(), link.baseline.ids.slice().sort());
  for (const e of target.songs) {
    const m = link.mapping[dedupeKey(e.song)];
    assert.equal(m.entryId, e.entryId);
    assert.equal(m.addedAt, 1700000000000);
    assert.equal(m.name, e.song.name);
    assert.equal(m.artist, e.song.artistText);
  }

  // 落盘再读回：映射仍按 targetId 命中，不依赖 id 引用快照
  const round = JSON.parse(JSON.stringify(cfg));
  const againPlan = sync.planSync({ config: round, remote: r, requestedId: '100' });
  assert.equal(againPlan.target.mode, 'existing');
  assert.equal(againPlan.target.id, target.id);
  assert.equal(againPlan.target.reason, 'link');
  assert.equal(againPlan.counts.added, 0);
  assert.equal(againPlan.counts.existing, 3);

  // 旧令牌是一次性的：应用后目标已从“待创建”变成“已存在”，拿旧令牌重放被拒绝且不重复添加
  const replay = await sync.applySync({ config: cfg, fetchRemote: sameFetch, params: { targetName: '同步目标', confirmToken: token }, now: () => 1700000009999 });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'PLAN_CHANGED');
  assert.equal(cfg.userPlaylists[0].songs.length, 3);
  // 重新预览确认：幂等，不重复添加，基线键不变
  const pvAgain = await sync.previewSync({ config: cfg, fetchRemote: sameFetch, params: { sourceId: '100' } });
  assert.equal(pvAgain.ok, true, JSON.stringify(pvAgain));
  assert.equal(pvAgain.target.mode, 'existing');
  assert.equal(pvAgain.counts.existing, 3);
  const again = await sync.applySync({ config: cfg, fetchRemote: sameFetch, params: { sourceId: '100', confirmToken: pvAgain.confirmToken }, now: () => 1700000009999 });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.added, 0);
  assert.equal(again.existing, 3);
  assert.equal(cfg.userPlaylists[0].songs.length, 3);
  assert.equal(cfg.playlistSync.links['netease:100'].baseline.capturedAt, 1700000009999, '无新增也完整同步时基线可推进到本次确认时间');
  assert.equal(cfg.playlistSync.links['netease:100'].baseline.ids.length, 3);

  // 目标在预览后被删除（预览时明确 targetId）
  const cfgDel = clone(cfg);
  const pv2 = await sync.previewSync({ config: cfgDel, fetchRemote: sameFetch, params: { sourceId: '100' } });
  assert.equal(pv2.ok, true, JSON.stringify(pv2));
  cfgDel.userPlaylists = [];
  const delBefore = clone(cfgDel);
  out = await sync.applySync({ config: cfgDel, fetchRemote: sameFetch, params: { sourceId: '100', confirmToken: pv2.confirmToken } });
  assert.equal(out.code, 'TARGET_MISSING');
  assert.deepEqual(cfgDel, delBefore);
});

test('applySync：已有目标只增量添加，不覆盖本地同 key 条目与手动条目；本地手工改动使旧令牌失效', async () => {
  const cfg = freshConfig();
  const manual = netSong('manual', { name: '本地独有', artists: ['本地歌手'] });
  const existingLocal = netSong('1', { name: '本地改过标题的快照' });
  const target = userPlaylists.createPlaylist(cfg, { name: '同步目标', songs: [existingLocal, manual] }).playlist;
  const entryIdsBefore = target.songs.map((e) => e.entryId);
  const r = remote('100', [netSong('1'), netSong('2'), netSong('3')], { name: '同步目标' });
  let current = clone(r);
  const pv = await sync.previewSync({ config: cfg, fetchRemote: async () => clone(current), params: { sourceId: '100' } });
  assert.equal(pv.ok, true, JSON.stringify(pv));
  assert.equal(pv.target.mode, 'existing');
  assert.equal(pv.counts.existing, 1);
  assert.equal(pv.counts.added, 2);
  assert.equal(pv.counts.unmatched, 1);
  assert.equal(pv.diff.removed.length, 0);

  // 预览后本地手工把“网2”加进目标：当前本地与预览不同 → 令牌失效，不重复写
  const preAdd = userPlaylists.addToPlaylist(cfg, { id: target.id, songs: [netSong('2')] });
  assert.equal(preAdd.ok, true);
  const snapshot = clone(cfg);
  let out = await sync.applySync({ config: cfg, fetchRemote: async () => clone(current), params: { sourceId: '100', confirmToken: pv.confirmToken } });
  assert.equal(out.code, 'PLAN_CHANGED');
  assert.deepEqual(cfg, snapshot);

  // 重新预览确认：只新增“网3”
  const pv2 = await sync.previewSync({ config: cfg, fetchRemote: async () => clone(current), params: { sourceId: '100' } });
  assert.equal(pv2.counts.existing, 2);
  assert.equal(pv2.counts.added, 1);
  out = await sync.applySync({ config: cfg, fetchRemote: async () => clone(current), params: { sourceId: '100', confirmToken: pv2.confirmToken } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.added, 1);
  const after = cfg.userPlaylists[0];
  assert.equal(after.songs.length, 4);
  assert.equal(after.songs[0].entryId, entryIdsBefore[0], '原有条目身份保留');
  assert.equal(after.songs[0].song.name, '本地改过标题的快照', '已存在条目不覆盖本地快照');
  assert.equal(after.songs[1].entryId, entryIdsBefore[1]);
  assert.equal(after.songs[1].song.name, '本地独有');
  assert.equal(after.songs[2].song.id, '2');
  assert.equal(after.songs[3].song.id, '3');
  const link = cfg.playlistSync.links['netease:100'];
  assert.equal(link.mapping[dedupeKey(netSong('2'))].entryId, after.songs[2].entryId, '映射指向本地实际 entryId');
  assert.equal(link.mapping[dedupeKey(netSong('manual'))], undefined, '本地独有曲目不进映射');
  assert.equal(out.unmatched.length, 1);
  assert.equal(out.unmatched[0].song.name, '本地独有');
});

test('源站已移除只报告不自动删本地；完整确认后才推进基线；截断/缺 ID 不报 removed、不推进基线', async () => {
  const cfg = freshConfig();
  const r1 = remote('100', [netSong('1'), netSong('2'), netSong('3')]);
  let current = clone(r1);
  const fetch = async () => clone(current);
  const pv1 = await sync.previewSync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetName: '保留测试' } });
  let out = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetName: '保留测试', confirmToken: pv1.confirmToken }, now: () => 1000 });
  assert.equal(out.ok, true, JSON.stringify(out));
  const targetId = out.target.id;
  const firstBaseline = clone(cfg.playlistSync.links['netease:100'].baseline);
  assert.equal(firstBaseline.capturedAt, 1000);
  assert.equal(cfg.userPlaylists[0].songs.length, 3);
  const removedEntry = cfg.userPlaylists[0].songs.find((e) => e.song.id === '2');

  // 源站少了 2：完整拉取
  current = remote('100', [netSong('1'), netSong('3')]);
  const beforePv = clone(cfg);
  const pv2 = await sync.previewSync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100' } });
  assert.equal(pv2.ok, true, JSON.stringify(pv2));
  assert.equal(pv2.complete, true);
  assert.equal(pv2.counts.existing, 2);
  assert.equal(pv2.counts.added, 0);
  assert.equal(pv2.counts.removed, 1);
  assert.equal(pv2.counts.unmatched, 0);
  assert.equal(pv2.diff.removed[0].key, dedupeKey(netSong('2')));
  assert.equal(pv2.diff.removed[0].entryId, removedEntry.entryId);
  assert.equal(pv2.diff.removed[0].stillInTarget, true);
  assert.equal(pv2.diff.removed[0].name, '网2');
  assert.equal(pv2.diff.removed[0].artist, '歌手2');
  assert.deepEqual(cfg, beforePv, '预览不删本地、不推进基线');

  // 截断：只拿到 1、3 但总数仍是 3 → 不算 removed、不推进基线
  current = remote('100', [netSong('1'), netSong('3')], { trackCount: 3 });
  const pvTrunc = await sync.previewSync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100' } });
  assert.equal(pvTrunc.ok, true, JSON.stringify(pvTrunc));
  assert.equal(pvTrunc.fetchComplete, false);
  assert.equal(pvTrunc.complete, false);
  assert.equal(pvTrunc.counts.removed, 0);
  assert.equal(pvTrunc.baseline.willAdvance, false);
  assert.ok(pvTrunc.warnings.some((w) => /不计算源站已移除/.test(w)));
  out = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', confirmToken: pvTrunc.confirmToken }, now: () => 2000 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.baselineAdvanced, false);
  assert.equal(out.complete, false);
  assert.equal(out.removed.length, 0);
  assert.deepEqual(cfg.playlistSync.links['netease:100'].baseline, firstBaseline, '截断同步后基线保持原样');
  assert.equal(cfg.userPlaylists[0].songs.length, 3, '截断时也不删本地');
  assert.equal(cfg.userPlaylists[0].songs.some((e) => e.entryId === removedEntry.entryId), true);

  // 含失效条目（缺来源 ID）：complete=false、同样不报 removed、不推进基线；其余有效条目仍可增量
  current = remote('100', [netSong('1'), { source: 'netease', name: '坏条目' }, netSong('3'), netSong('4')], { trackCount: 4, fetched: 4 });
  // 注意：remote() 默认 trackCount 会覆盖成 4，已显式给出
  const pvBad = await sync.previewSync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100' } });
  assert.equal(pvBad.ok, true, JSON.stringify(pvBad));
  assert.equal(pvBad.complete, false);
  assert.equal(pvBad.fetchComplete, true);
  assert.equal(pvBad.counts.invalidRemote, 1);
  assert.equal(pvBad.diff.invalidRemote[0].index, 1);
  assert.equal(pvBad.counts.removed, 0, '坏条目存在时不计算 removed');
  assert.equal(pvBad.counts.added, 1);
  assert.equal(pvBad.baseline.willAdvance, false);
  assert.ok(pvBad.warnings.some((w) => /invalidRemote/.test(w)));
  out = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', confirmToken: pvBad.confirmToken }, now: () => 3000 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.added, 1, '有效的新增仍可确认加入');
  assert.equal(out.baselineAdvanced, false);
  assert.equal(out.removed.length, 0);
  assert.deepEqual(cfg.playlistSync.links['netease:100'].baseline, firstBaseline, '缺 ID 同步不推进基线');
  assert.deepEqual(cfg.userPlaylists[0].songs.map((e) => e.song.id), ['1', '2', '3', '4']);

  // 再次完整拉取 1、3、4：基线仍是第一次的 1、2、3 → “2”仍被报告 source removed（不自动删）
  current = remote('100', [netSong('1'), netSong('3'), netSong('4')]);
  const pv3 = await sync.previewSync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100' } });
  assert.equal(pv3.ok, true, JSON.stringify(pv3));
  assert.equal(pv3.complete, true);
  assert.deepEqual(pv3.diff.removed.map((x) => x.key), [dedupeKey(netSong('2'))]);
  assert.equal(pv3.counts.added, 0, '之前截断/坏条目时新增的 4 已在本地，不重复添加');
  assert.equal(pv3.counts.existing, 3);
  assert.equal(pv3.counts.unmatched, 0);
  out = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', confirmToken: pv3.confirmToken }, now: () => 4000 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.added, 0);
  assert.equal(out.removed.length, 1);
  assert.equal(out.removed[0].stillInTarget, true);
  assert.equal(out.baselineAdvanced, true);
  assert.equal(cfg.userPlaylists[0].songs.some((e) => e.entryId === removedEntry.entryId), true, '确认同步也不删用户本地曲目');
  assert.equal(cfg.userPlaylists[0].songs.length, 4);
  const link = cfg.playlistSync.links['netease:100'];
  assert.deepEqual(link.baseline.ids, ['1', '3', '4'].map((id) => dedupeKey(netSong(id))));
  assert.equal(link.mapping[dedupeKey(netSong('2'))], undefined, '已从源站消失的键不再留在本次映射');
  // 本地的 2 现在变成“本地独有”，下次完整预览列 unmatched 而不是重复报 removed
  const pv4 = await sync.previewSync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100' } });
  assert.equal(pv4.counts.removed, 0);
  assert.equal(pv4.counts.unmatched, 1);
  assert.equal(pv4.diff.unmatched[0].song.id, '2');
});

test('重新绑定目标：显式 targetId 换歌单才重置基线/映射，源目标保持不动', async () => {
  const cfg = freshConfig();
  const r = remote('100', [netSong('1'), netSong('2')]);
  let current = clone(r);
  const fetch = async () => clone(current);
  const pv = await sync.previewSync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetName: '目标A' } });
  let out = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetName: '目标A', confirmToken: pv.confirmToken }, now: () => 100 });
  assert.equal(out.ok, true, JSON.stringify(out));
  const idA = cfg.userPlaylists[0].id;
  const beforeA = clone(cfg.userPlaylists[0]);
  const pB = userPlaylists.createPlaylist(cfg, { name: '目标B', songs: [netSong('2', { name: 'B 自己的快照' }), netSong('manualB')] }).playlist;
  const linkBefore = clone(cfg.playlistSync.links['netease:100']);
  const beforeCfg = clone(cfg);
  const pvB = await sync.previewSync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetId: pB.id } });
  assert.equal(pvB.ok, true, JSON.stringify(pvB));
  assert.equal(pvB.target.mode, 'existing');
  assert.equal(pvB.target.id, pB.id);
  assert.equal(pvB.link.relink, true);
  assert.equal(pvB.baseline.existed, false, '换目标不沿用旧目标基线');
  assert.equal(pvB.counts.added, 1);
  assert.equal(pvB.counts.existing, 1);
  assert.equal(pvB.counts.removed, 0, '旧目标历史不算新目标 removed');
  assert.equal(pvB.counts.unmatched, 1);
  assert.ok(pvB.warnings.some((w) => /改绑/.test(w)));
  assert.deepEqual(cfg, beforeCfg, '预览不改绑');

  // 令牌只发给旧目标？直接改 params.targetId 成 A：计划是 A，与 token 的 B 不一致
  out = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetId: idA, confirmToken: pvB.confirmToken } });
  assert.equal(out.code, 'PLAN_CHANGED');
  assert.deepEqual(cfg, beforeCfg);

  out = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetId: pB.id, confirmToken: pvB.confirmToken }, now: () => 200 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.added, 1);
  assert.equal(out.existing, 1);
  assert.equal(out.unmatched.length, 1);
  const link = cfg.playlistSync.links['netease:100'];
  assert.equal(link.targetPlaylistId, pB.id);
  assert.equal(link.createdAt, 200);
  assert.deepEqual(link.baseline.ids, ['1', '2'].map((id) => dedupeKey(netSong(id))));
  const B = cfg.userPlaylists.find((p) => p.id === pB.id);
  assert.deepEqual(B.songs.map((e) => e.song.id), ['2', 'manualB', '1']);
  assert.equal(B.songs[0].song.name, 'B 自己的快照', 'B 原有同 key 条目不覆盖');
  assert.equal(link.mapping[dedupeKey(netSong('2'))].entryId, B.songs[0].entryId);
  assert.deepEqual(cfg.userPlaylists.find((p) => p.id === idA), beforeA, '旧目标 A 内容完全未改');
  assert.equal(cfg.playlistSync.links['netease:100'].targetPlaylistId !== linkBefore.targetPlaylistId, true);
});

test('创建目标失败或写入失败时回滚半成品：不留下空目标、不写映射/基线', async () => {
  const cfg = freshConfig();
  const r = remote('100', [netSong('1')]);
  const pv = await sync.previewSync({ config: cfg, fetchRemote: async () => clone(r), params: { sourceId: '100', targetName: '干净目标' } });
  assert.equal(pv.target.mode, 'create');
  const before = clone(cfg);
  // 拉取失败发生在创建之前
  const out = await sync.applySync({ config: cfg, fetchRemote: async () => ({ ok: false, msg: '临时失败' }), params: { sourceId: '100', targetName: '干净目标', confirmToken: pv.confirmToken } });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'FETCH_FAILED');
  assert.deepEqual(cfg, before);
  assert.equal(cfg.userPlaylists.length, 0);
  assert.deepEqual(cfg.playlistSync.links, {});
  const fetch = async () => clone(r);

  // createPlaylist 失败：明确 TARGET_CREATE_FAILED，不改任何数据
  const realCreate = userPlaylists.createPlaylist;
  const realAdd = userPlaylists.addToPlaylist;
  try {
    userPlaylists.createPlaylist = () => ({ ok: false, msg: '模拟创建失败' });
    const outCreate = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetName: '干净目标', confirmToken: pv.confirmToken } });
    assert.equal(outCreate.ok, false);
    assert.equal(outCreate.code, 'TARGET_CREATE_FAILED');
    assert.match(outCreate.msg, /模拟创建失败/);
    assert.deepEqual(cfg, before);
    assert.deepEqual(cfg.playlistSync.links, {});

    // create 成功但后续 addToPlaylist 失败：回滚刚创建的空歌单，不写映射
    userPlaylists.createPlaylist = realCreate;
    userPlaylists.addToPlaylist = () => ({ ok: false, msg: '模拟写入失败' });
    const outAdd = await sync.applySync({ config: cfg, fetchRemote: fetch, params: { sourceId: '100', targetName: '干净目标', confirmToken: pv.confirmToken } });
    assert.equal(outAdd.ok, false);
    assert.equal(outAdd.code, 'APPLY_FAILED');
    assert.match(outAdd.msg, /模拟写入失败/);
    assert.deepEqual(cfg, before, '半成品目标已回滚，映射/基线与空闲配置均未改');
    assert.equal(cfg.userPlaylists.length, 0);
    assert.deepEqual(cfg.playlistSync.links, {});
  } finally {
    userPlaylists.createPlaylist = realCreate;
    userPlaylists.addToPlaylist = realAdd;
  }
});

test('fetchNeteaseRemote 适配器：解析/拉取失败返回 ok:false；成功透传 requestedId 与规范化 id', async () => {
  const calls = [];
  const net = {
    resolvePlaylistId: async (x) => { calls.push(x); return { ok: true, id: '42' }; },
    playlist: async (id, opts) => { calls.push([id, opts]); return { ok: true, id: 42, name: '远端', trackCount: 1, fetched: 1, truncated: false, tracks: [netSong('1')] }; },
  };
  const ok = await sync.fetchNeteaseRemote(net, { input: 'https://music.163.com/playlist?id=42' });
  assert.equal(ok.ok, true);
  assert.equal(ok.id, '42');
  assert.equal(ok.requestedId, '42');
  assert.equal(calls[0], 'https://music.163.com/playlist?id=42');
  assert.deepEqual(calls[1], ['42', { limit: 0 }]);
  const bad = await sync.fetchNeteaseRemote({ resolvePlaylistId: async () => ({ ok: false, msg: 'bad url' }) }, { sourceId: 'x' });
  assert.equal(bad.ok, false);
  assert.equal(bad.msg, 'bad url');
  const plErr = await sync.fetchNeteaseRemote({ resolvePlaylistId: async () => ({ ok: true, id: '1' }), playlist: async () => ({ ok: false, code: 'NETWORK', msg: '挂了' }) }, { sourceId: '1' });
  assert.deepEqual({ ok: plErr.ok, code: plErr.code, msg: plErr.msg }, { ok: false, code: 'NETWORK', msg: '挂了' });
  const thrown = await sync.fetchNeteaseRemote({ resolvePlaylistId: async () => { throw new Error('resolver down'); } }, { sourceId: '1' });
  assert.equal(thrown.ok, false);
  assert.match(thrown.msg, /resolver down/);
});

// ------------------------------------------------------------ Engine / commands 接线
function makeEngine() {
  const cfg = deepMerge(clone(DEFAULT_CONFIG), {
    playlists: { imported: [{ id: 'legacy-import', name: '旧导入结构', songs: [] }] },
  });
  const engine = new Engine({ config: cfg, log: () => {} });
  engine._loaded = [];
  engine.load = async (song) => { engine._loaded.push(song); engine.track = song; engine.playback = { ...engine.playback, status: 'playing', position: 0 }; };
  engine._notes = [];
  engine.notify = (level, msg) => engine._notes.push({ level, msg: String(msg) });
  return engine;
}

test('命令层：playlistSyncPreview 只读不落盘，apply 成功后 saveConfig 一次并失效歌单派生状态；不碰旧导入/idle/已收录', async () => {
  const engine = makeEngine();
  const now = clone(engine.config);
  const saves = [];
  const handler = createCommandHandler({
    engine, saveConfig: (c) => saves.push(clone(c)), hooks: {}, onConfigChange: () => {},
  });
  const r = remote('321', [netSong('1'), netSong('2')], { name: '命令同步' });
  let idCalls = [];
  engine.netease = {
    resolvePlaylistId: async (input) => { idCalls.push(input); return { ok: true, id: '321' }; },
    playlist: async (id, opts) => { idCalls.push([id, opts]); return clone(r); },
  };
  const revBefore = engine._userPlaylistsRev || 0;

  const pv = await handler({ action: 'playlistSyncPreview', input: 'https://music.163.com/playlist?id=321' });
  assert.equal(pv.ok, true, JSON.stringify(pv));
  assert.equal(pv.readOnly, true);
  assert.equal(pv.target.mode, 'create');
  assert.equal(pv.target.name, '命令同步');
  assert.equal(pv.counts.added, 2);
  assert.equal(saves.length, 0, '预览不 saveConfig');
  assert.deepEqual(engine.config, now, '预览不改任何 config');
  assert.deepEqual(idCalls[0], 'https://music.163.com/playlist?id=321');
  assert.deepEqual(idCalls[1], ['321', { limit: 0 }]);

  const bad = await handler({ action: 'playlistSyncApply', input: 'https://music.163.com/playlist?id=321', confirmToken: 'bad' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_TOKEN');
  assert.equal(saves.length, 0);
  assert.deepEqual(engine.config, now);

  const applied = await handler({ action: 'playlistSyncApply', input: 'https://music.163.com/playlist?id=321', confirmToken: pv.confirmToken });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.added, 2);
  assert.equal(saves.length, 1, '成功应用一次只 saveConfig 一次');
  assert.ok((engine._userPlaylistsRev || 0) > revBefore, '应用后歌单派生状态失效');
  assert.equal(engine.config.userPlaylists.length, 1);
  assert.equal(engine.config.userPlaylists[0].name, '命令同步');
  assert.equal(engine.config.playlistSync.links['netease:321'].targetPlaylistId, engine.config.userPlaylists[0].id);
  assert.equal(engine.config.playlistSync.links['netease:321'].baseline.ids.length, 2);
  assert.deepEqual(saves[0], engine.config, 'saveConfig 收到的是含映射/基线的当前配置');
  assert.deepEqual(saves[0].idle, now.idle, '未修改 idle');
  assert.deepEqual(saves[0].savedPlaylist, now.savedPlaylist, '未修改已收录');
  assert.deepEqual(saves[0].playlists, now.playlists, '未混用/覆盖旧网易云导入结构');

  // 再次预览：走已持久映射，全部已存在
  const pv2 = await handler({ action: 'playlistSyncPreview', sourceId: '321' });
  assert.equal(pv2.ok, true);
  assert.equal(pv2.target.id, engine.config.userPlaylists[0].id);
  assert.equal(pv2.counts.existing, 2);
  assert.equal(pv2.counts.added, 0);
  assert.equal(saves.length, 1, '第二次预览仍不落盘');

  // 拉取失败：不落盘不改配置
  const errBefore = clone(engine.config);
  engine.netease.playlist = async () => ({ ok: false, code: 'HTTP', msg: '503' });
  const failed = await handler({ action: 'playlistSyncApply', sourceId: '321', confirmToken: pv2.confirmToken });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'FETCH_FAILED');
  assert.equal(saves.length, 1);
  assert.deepEqual(engine.config, errBefore);
});
