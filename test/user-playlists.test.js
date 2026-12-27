'use strict';

/**
 * 用户歌单 / 直播闲时新模型 / 手动播放解耦 后端测试（不依赖 Electron / 网络 / ffmpeg）。
 *
 * 覆盖：多歌单 CRUD、名称与字段校验、去重与快照独立、重排/排序/复制/合并/移动、
 * M3U 往返与注入防御、idle 迁移与校验、各 scope 的闲时池/序列、变化即时生效、
 * 进入直播不覆盖用户选择、手动 playSaved/playPlaylist 不污染 idle、命令层落盘、
 * 旧界面 `/` 302 到 `/console`。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

process.env.NEKOFM_DATA = path.join(os.tmpdir(), 'nekofm-data-user-playlists-test');
fs.rmSync(process.env.NEKOFM_DATA, { recursive: true, force: true });

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../src/main/engine');
const { createCommandHandler } = require('../src/main/commands');
const { AppServer } = require('../src/main/server');
const { DEFAULT_CONFIG, deepMerge } = require('../src/core/config');

// ---------------------------------------------------------------- helpers
function makeEngine(overrides = {}) {
  const base = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  const cfg = deepMerge(base, overrides);
  const engine = new Engine({ config: cfg, log: () => {} });
  engine._loaded = [];
  engine.load = async (song, meta = {}) => {
    engine._loaded.push({ song, meta });
    engine.track = song;
    engine.trackMeta = meta;
    engine.playback = { ...engine.playback, status: 'playing', position: 0 };
  };
  engine._notes = [];
  engine.notify = (level, msg) => { engine._notes.push({ level, msg: String(msg) }); };
  return engine;
}

function makeCommands(engine) {
  const saves = [];
  const handler = createCommandHandler({
    engine,
    saveConfig: (cfg) => saves.push(JSON.parse(JSON.stringify(cfg))),
    hooks: {},
  });
  return { handler, saves };
}

function localSong(fileName, over = {}) {
  const file = `C:\\Music\\${fileName}.mp3`;
  return {
    source: 'local', id: file, file,
    name: fileName, title: fileName, artists: ['测试歌手'], artistText: '测试歌手',
    album: '', duration: 100, ...over,
  };
}

function netSong(id, over = {}) {
  return {
    source: 'netease', id: String(id),
    name: `网${id}`, title: `网${id}`, artists: ['网易歌手'], artistText: '网易歌手',
    album: '网专辑', duration: 200, ...over,
  };
}

function songNames(list) {
  return (list && list.songs ? list.songs : list).map((e) => (e && e.song ? e.song.name : e.name));
}

function keys(list) {
  return list.map((s) => `${s.source}:${s.id}`);
}

// ---------------------------------------------------------------- CRUD / 校验 / 落盘
test('CRUD：创建/读取/更新/删除、派生 count、校验失败不写入、成功后命令层 saveConfig', async () => {
  const engine = makeEngine();
  const { handler, saves } = makeCommands(engine);
  const a = localSong('甲');
  const b = localSong('乙');

  const bad = [
    { action: 'createPlaylist', name: '   ' },
    { action: 'createPlaylist', name: 'x'.repeat(61) },
    { action: 'createPlaylist', name: '坏\n名字' },
    { action: 'createPlaylist', name: '描述超长', description: 'x'.repeat(301) },
    { action: 'createPlaylist', name: '主题超长', theme: 'x'.repeat(33) },
    { action: 'createPlaylist', name: '主题控制符', theme: 'a\u0001b' },
  ];
  for (const cmd of bad) {
    const r = await handler(cmd);
    assert.equal(r.ok, false, JSON.stringify(cmd));
    assert.equal(typeof r.msg, 'string');
    assert.ok(r.msg.length > 0);
  }
  assert.equal(engine.config.userPlaylists.length, 0);
  assert.equal(saves.length, 0, '失败命令不应 saveConfig');

  let r = await handler({ action: 'createPlaylist', name: '  通勤  ', description: ' 描述 ', theme: ' ink ', songs: [a, b, a] });
  assert.equal(r.ok, true);
  assert.equal(r.playlist.name, '通勤');
  assert.equal(r.playlist.description, '描述');
  assert.equal(r.playlist.theme, 'ink');
  assert.equal(r.playlist.count, 2);
  assert.equal(r.playlist.songs.length, 2);
  assert.equal(r.added, 2);
  assert.equal(r.duplicates, 1);
  assert.equal(typeof r.playlist.id, 'string');
  assert.ok(r.playlist.id.length > 0);
  assert.equal(typeof r.playlist.createdAt, 'number');
  assert.equal(typeof r.playlist.updatedAt, 'number');
  const entry = r.playlist.songs[0];
  assert.equal(typeof entry.entryId, 'string');
  assert.equal(typeof entry.addedAt, 'number');
  assert.deepEqual(entry.song, a);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].userPlaylists, engine.config.userPlaylists, 'saveConfig 收到的应是落盘后的配置');
  const id = r.playlist.id;

  // 名称大小写/trim 不区分重名
  await handler({ action: 'createPlaylist', name: 'Mix' });
  assert.equal((await handler({ action: 'createPlaylist', name: ' mix ' })).ok, false);
  assert.equal((await handler({ action: 'createPlaylist', name: 'MIX' })).ok, false);
  assert.equal((await handler({ action: 'createPlaylist', name: 'Mix' })).ok, false);
  // 60 字符允许
  assert.equal((await handler({ action: 'createPlaylist', name: '名'.repeat(60) })).ok, true);
  assert.equal((await handler({ action: 'createPlaylist', name: '名'.repeat(61) })).ok, false);

  const list = await handler({ action: 'listPlaylists' });
  assert.equal(list.ok, true);
  assert.equal(list.playlists.length, 3);
  const listed = list.playlists.find((p) => p.id === id);
  assert.equal(listed.count, 2);
  assert.deepEqual(songNames(listed), ['甲', '乙']);
  // list 返回的是视图：改它不影响存储
  listed.name = '被改了';
  listed.songs.length = 0;
  assert.equal((await handler({ action: 'getPlaylist', id })).playlist.name, '通勤');
  assert.equal((await handler({ action: 'getPlaylist', id })).playlist.count, 2);
  assert.equal((await handler({ action: 'getPlaylist', id: 'nope' })).ok, false);

  const before = JSON.parse(JSON.stringify(engine.config.userPlaylists.find((p) => p.id === id)));
  const savesBefore = saves.length;
  for (const badUpdate of [
    { action: 'updatePlaylist', id, name: 'mix' },
    { action: 'updatePlaylist', id, name: '' },
    { action: 'updatePlaylist', id, description: 'd'.repeat(301) },
    { action: 'updatePlaylist', id, theme: 't'.repeat(33) },
    { action: 'updatePlaylist', id: 'missing', name: '新名' },
  ]) {
    const br = await handler(badUpdate);
    assert.equal(br.ok, false);
  }
  assert.deepEqual(engine.config.userPlaylists.find((p) => p.id === id), before);
  assert.equal(saves.length, savesBefore);

  r = await handler({ action: 'updatePlaylist', id, name: ' 夜跑 ', description: '', theme: '' });
  assert.equal(r.ok, true);
  assert.equal(r.playlist.name, '夜跑');
  assert.equal(r.playlist.description, '');
  assert.equal(r.playlist.theme, '');
  assert.ok(r.playlist.updatedAt >= before.updatedAt);
  assert.equal(engine.config.userPlaylists.find((p) => p.id === id).name, '夜跑');
  assert.equal(saves.length, savesBefore + 1);

  // 只传部分字段：其余保持不变
  r = await handler({ action: 'updatePlaylist', id, description: '新的描述' });
  assert.equal(r.ok, true);
  assert.equal(r.playlist.name, '夜跑');
  assert.equal(r.playlist.description, '新的描述');
  assert.equal(r.playlist.theme, '');

  r = await handler({ action: 'deletePlaylist', id });
  assert.deepEqual(r, { ok: true, id });
  assert.equal((await handler({ action: 'getPlaylist', id })).ok, false);
  assert.equal((await handler({ action: 'listPlaylists' })).playlists.some((p) => p.id === id), false);
  assert.equal((await handler({ action: 'deletePlaylist', id })).ok, false);
});

// ---------------------------------------------------------------- 快照独立性
test('快照独立：深拷贝、跨歌单可重复、删除/修改歌单或已收录互不级联、不碰旧 config.playlists', async () => {
  const engine = makeEngine();
  const saved = localSong('已收录甲', { album: '已收录专辑' });
  engine.config.savedPlaylist = [{ song: saved, uid: 'u1', uname: '观众', requestedAt: 123 }];
  engine.config.playlists = { imported: [{ id: 'old-1', name: '网易云旧歌单', songIds: [1, 2, 3] }] };
  const legacyBefore = JSON.parse(JSON.stringify(engine.config.playlists));
  const savedBefore = JSON.parse(JSON.stringify(engine.config.savedPlaylist));

  const a = localSong('甲', { album: '原专辑' });
  const p1 = engine.createPlaylist({ name: '歌单一', songs: [a] });
  assert.equal(p1.ok, true);
  // 改外部原对象 → 不影响快照
  a.name = '外部改了';
  a.title = '外部改了';
  a.album = '外部改了';
  // 创建结果保留原始快照；读取视图另行派生可播放封面（无封面时为空字符串）
  assert.deepEqual(p1.playlist.songs[0].song, localSong('甲', { album: '原专辑' }));
  assert.deepEqual(engine.config.userPlaylists[0].songs[0].song, localSong('甲', { album: '原专辑' }));
  // 改返回值视图 → 不影响内部存储
  p1.playlist.songs[0].song.name = '视图改了';
  assert.equal(engine.config.userPlaylists[0].songs[0].song.name, '甲');
  assert.equal(engine.getPlaylist(p1.playlist.id).playlist.songs[0].song.album, '原专辑');

  // 跨歌单同一首允许重复，新增的是独立快照
  const p2 = engine.createPlaylist({ name: '歌单二', songs: [localSong('甲'), localSong('甲')] });
  assert.equal(p2.ok, true);
  assert.equal(p2.added, 1);
  assert.equal(p2.duplicates, 1);
  assert.notEqual(p1.playlist.id, p2.playlist.id);
  assert.notEqual(p1.playlist.songs[0].entryId, p2.playlist.songs[0].entryId);
  // 改歌单二快照 → 歌单一不受影响
  engine.config.userPlaylists.find((p) => p.id === p2.playlist.id).songs[0].song.name = '只改二';
  assert.equal(engine.getPlaylist(p1.playlist.id).playlist.songs[0].song.name, '甲');

  // 已收录里加同一首：歌单不动；从已收录删除：歌单仍在
  const add = engine.savedAdd(localSong('已收录甲', { album: '已收录专辑' }));
  assert.equal(add.ok, false, '已存在同 dedupeKey 时 savedAdd 拒绝');
  engine.savedAdd(localSong('另一首已收录'));
  assert.equal(engine.config.savedPlaylist.length, 2);
  const removedSaved = engine.savedRemoveAt(1);
  assert.equal(removedSaved.ok, true);
  assert.equal(engine.getPlaylist(p1.playlist.id).playlist.count, 1);
  assert.deepEqual(engine.getPlaylist(p1.playlist.id).playlist.songs[0].song, { ...localSong('甲', { album: '原专辑' }), cover: '' });

  // 重命名/删除歌单不影响已收录、其他歌单、也不改旧 playlists
  engine.savedAdd(localSong('已收录甲', { album: '已收录专辑' }));
  const savedSnap = JSON.parse(JSON.stringify(engine.config.savedPlaylist));
  engine.updatePlaylist({ id: p1.playlist.id, name: '改名了' });
  engine.removeFromPlaylist(p2.playlist.id, { entryIds: [p2.playlist.songs[0].entryId] });
  engine.deletePlaylist(p1.playlist.id);
  assert.deepEqual(engine.config.savedPlaylist, savedSnap);
  assert.deepEqual(engine.config.playlists, legacyBefore);
  assert.equal(engine.getPlaylist(p2.playlist.id).playlist.name, '歌单二');
  assert.equal(engine.getPlaylist(p2.playlist.id).playlist.count, 0);
  assert.ok(JSON.stringify(savedSnap).includes('已收录专辑') || savedSnap.some((x) => x.song.name === '另一首已收录'));
  assert.ok(savedBefore[0].song.album === '已收录专辑');
});

// ---------------------------------------------------------------- 增删 / 重排 / 排序
test('add/remove：按 dedupeKey 去重保留首次出现；entryIds 批量与 entryId 单删', () => {
  const engine = makeEngine();
  const a = localSong('甲');
  const p = engine.createPlaylist({ name: '操作单', songs: [a] });
  const id = p.playlist.id;
  const b1 = localSong('乙', { name: '乙-首次', title: '乙-首次' });
  const b2 = localSong('乙', { name: '乙-第二次', title: '乙-第二次' });
  const c = netSong('c');

  let r = engine.addToPlaylist(id, [b1, localSong('甲'), b2, c, netSong('c')]);
  assert.equal(r.ok, true);
  assert.equal(r.added, 2);
  assert.equal(r.duplicates, 3);
  assert.deepEqual(songNames(r.playlist), ['甲', '乙-首次', '网c']);
  assert.equal(r.playlist.songs[1].song.name, '乙-首次', '重复时保留首次出现的快照');
  assert.equal(engine.addToPlaylist('missing', [a]).ok, false);
  assert.equal(engine.addToPlaylist(id, 'not-array').ok, false);
  assert.equal(engine.addToPlaylist(id, [null, 42]).ok, true, '无效条目按重复/无效计数，不崩');

  const entryId = (name) => engine.getPlaylist(id).playlist.songs.find((e) => e.song.name === name).entryId;
  r = engine.removeFromPlaylist(id, { entryIds: [entryId('乙-首次'), 'unknown-entry'] });
  assert.equal(r.ok, true);
  assert.equal(r.removed, 1);
  assert.equal(r.id, id);
  assert.deepEqual(songNames(engine.getPlaylist(id).playlist), ['甲', '网c']);
  r = engine.removeFromPlaylist(id, entryId('网c'));
  assert.equal(r.ok, true);
  assert.equal(r.removed, 1);
  assert.deepEqual(songNames(engine.getPlaylist(id).playlist), ['甲']);
  assert.equal(engine.removeFromPlaylist(id, {}).ok, false);
  assert.equal(engine.removeFromPlaylist(id, { entryIds: 'x' }).ok, false);
  assert.equal(engine.getPlaylist(id).playlist.count, 1);
});

test('reorder：必须是当前条目集合的严格排列，非法整体拒绝且不改任何字段', () => {
  const engine = makeEngine();
  const p = engine.createPlaylist({ name: '重排', songs: [localSong('甲'), localSong('乙'), localSong('丙')] });
  const id = p.playlist.id;
  const ids = p.playlist.songs.map((e) => e.entryId);
  const before = JSON.parse(JSON.stringify(engine.config.userPlaylists[0]));

  for (const order of [
    undefined, 'x', [], [ids[0], ids[1]], [ids[0], ids[1], ids[2], 'extra'],
    [ids[0], ids[1], ids[1]], [ids[0], ids[1], 'unknown'], [ids[0], ids[1], 3],
  ]) {
    const r = engine.reorderPlaylist(id, order);
    assert.equal(r.ok, false, JSON.stringify(order));
    assert.deepEqual(engine.config.userPlaylists[0], before);
  }
  assert.equal(engine.reorderPlaylist('missing', ids).ok, false);

  const r = engine.reorderPlaylist(id, [ids[2], ids[0], ids[1]]);
  assert.equal(r.ok, true);
  assert.deepEqual(songNames(r.playlist), ['丙', '甲', '乙']);
  assert.deepEqual(r.playlist.songs.map((e) => e.entryId), [ids[2], ids[0], ids[1]]);
  // 返回顺序即真实持久化顺序
  assert.deepEqual(songNames(engine.config.userPlaylists.find((x) => x.id === id)), ['丙', '甲', '乙']);
});

test('sortPlaylist：中文/数字自然排序、稳定并列、真实写回顺序、addedAt 用 entry.addedAt', () => {
  const engine = makeEngine();
  const titles = ['Song 10', 'song 2', 'Song 1', 'song 2'];
  const songs = titles.map((t, i) => localSong(`t${i}`, { name: t, title: t, duration: [30, 5, 20, 5][i], artistText: i === 1 ? '乙' : '甲', album: i % 2 ? '专辑B' : '专辑A' }));
  const p = engine.createPlaylist({ name: '排序', songs });
  const id = p.playlist.id;
  const originalIds = p.playlist.songs.map((e) => e.entryId);

  let r = engine.sortPlaylist(id, 'title', 'asc');
  assert.equal(r.ok, true);
  assert.equal(r.sorted, 4);
  assert.deepEqual(songNames(r.playlist), ['Song 1', 'song 2', 'song 2', 'Song 10']);
  // 并列的两首 song 2（原下标 1、3）保持原相对顺序
  assert.deepEqual([r.playlist.songs[1].entryId, r.playlist.songs[2].entryId], [originalIds[1], originalIds[3]]);
  assert.deepEqual(songNames(engine.config.userPlaylists[0]), songNames(r.playlist), '返回顺序 = 持久化顺序');

  // desc：非并列反向；并列仍保持原相对顺序（song 2 两次：原下标1 在 原下标3 前）
  r = engine.sortPlaylist(id, 'title', 'desc');
  assert.equal(r.ok, true);
  assert.deepEqual(songNames(r.playlist), ['Song 10', 'song 2', 'song 2', 'Song 1']);
  assert.deepEqual([r.playlist.songs[1].entryId, r.playlist.songs[2].entryId], [originalIds[1], originalIds[3]]);

  // duration 数值排序（不是字符串：5 < 20 < 30）
  r = engine.sortPlaylist(id, 'duration', 'asc');
  assert.deepEqual(r.playlist.songs.map((e) => e.song.duration), [5, 5, 20, 30]);
  r = engine.sortPlaylist(id, 'duration', 'desc');
  assert.deepEqual(r.playlist.songs.map((e) => e.song.duration), [30, 20, 5, 5]);
  assert.deepEqual([r.playlist.songs[2].entryId, r.playlist.songs[3].entryId], [originalIds[1], originalIds[3]]);

  // addedAt：创建顺序的 entry.addedAt 递增
  r = engine.sortPlaylist(id, 'addedAt', 'desc');
  assert.deepEqual(r.playlist.songs.map((e) => e.entryId), [...originalIds].reverse());
  assert.deepEqual(songNames(r.playlist), [...titles].reverse());
  r = engine.sortPlaylist(id, 'addedAt', 'asc');
  assert.deepEqual(r.playlist.songs.map((e) => e.entryId), originalIds);

  // artist / album / source 字段合法，结果写回
  for (const by of ['artist', 'album', 'source']) {
    const rr = engine.sortPlaylist(id, by, 'asc');
    assert.equal(rr.ok, true, by);
    assert.deepEqual(rr.playlist.songs.map((e) => e.entryId), engine.config.userPlaylists[0].songs.map((e) => e.entryId));
  }

  // 非法 by / dir 拒绝且不改顺序
  const snapshot = JSON.parse(JSON.stringify(engine.config.userPlaylists[0]));
  for (const [by, dir] of [['nope', 'asc'], ['title', 'sideways'], ['title', ''], [undefined, 'asc']]) {
    const rr = engine.sortPlaylist(id, by, dir);
    assert.equal(rr.ok, false);
    assert.ok(rr.msg);
    assert.deepEqual(engine.config.userPlaylists[0], snapshot);
  }
});

// ---------------------------------------------------------------- copy / merge / move
test('copyPlaylist：默认「原名 副本」自动去重、深拷贝独立、重名/非法拒绝', () => {
  const engine = makeEngine();
  const src = engine.createPlaylist({ name: '源', description: '描述', theme: 'ink', songs: [localSong('甲'), netSong('n1')] });
  const srcId = src.playlist.id;
  const r1 = engine.copyPlaylist(srcId);
  assert.equal(r1.ok, true);
  assert.equal(r1.playlist.name, '源 副本');
  assert.notEqual(r1.playlist.id, srcId);
  assert.equal(r1.playlist.description, '描述');
  assert.equal(r1.playlist.theme, 'ink');
  assert.equal(r1.playlist.count, 2);
  assert.deepEqual(songNames(r1.playlist), ['甲', '网n1']);
  assert.notEqual(r1.playlist.songs[0].entryId, src.playlist.songs[0].entryId);
  // 修改副本不影响源（快照独立）
  engine.config.userPlaylists.find((p) => p.id === r1.playlist.id).songs[0].song.name = '副本内改了';
  assert.equal(engine.getPlaylist(srcId).playlist.songs[0].song.name, '甲');

  const r2 = engine.copyPlaylist(srcId);
  assert.equal(r2.ok, true);
  assert.equal(r2.playlist.name, '源 副本 2');
  const r3 = engine.copyPlaylist(srcId, '  自定义名  ');
  assert.equal(r3.ok, true);
  assert.equal(r3.playlist.name, '自定义名');
  assert.equal(engine.copyPlaylist(srcId, '自定义名').ok, false);
  assert.equal(engine.copyPlaylist(srcId, '   ').ok, false);
  assert.equal(engine.copyPlaylist('missing').ok, false);
});

test('mergePlaylists：至少 2 个、按 ids 顺序并集去重、默认不删源、deleteSources=true 才删源', () => {
  const engine = makeEngine();
  const p1 = engine.createPlaylist({ name: '甲单', songs: [localSong('a'), localSong('b')] }).playlist;
  const p2 = engine.createPlaylist({ name: '乙单', songs: [localSong('b'), localSong('c')] }).playlist;
  const p3 = engine.createPlaylist({ name: '丙单', songs: [localSong('d')] }).playlist;

  assert.equal(engine.mergePlaylists([p1.id]).ok, false);
  assert.equal(engine.mergePlaylists([p1.id, p1.id]).ok, false, '去重后不足 2 个应拒绝');
  assert.equal(engine.mergePlaylists([p1.id, 'missing']).ok, false);
  assert.equal(engine.mergePlaylists('not-array').ok, false);
  assert.equal(engine.config.userPlaylists.length, 3);

  let r = engine.mergePlaylists([p2.id, p1.id]);
  assert.equal(r.ok, true);
  assert.equal(r.playlist.name, '合并歌单');
  // 顺序按 ids：先乙单 (b,c)，再甲单 (a,b→dup)
  assert.deepEqual(songNames(r.playlist), ['b', 'c', 'a']);
  assert.equal(r.playlist.count, 3);
  for (const p of [p1, p2, p3]) assert.equal(engine.getPlaylist(p.id).ok, true, '默认不删源');
  // 合并后再合并默认名递增
  const r2 = engine.mergePlaylists([p1.id, p3.id], '  D 组合 ');
  assert.equal(r2.ok, true);
  assert.equal(r2.playlist.name, 'D 组合');
  assert.deepEqual(songNames(r2.playlist), ['a', 'b', 'd']);
  const r3 = engine.mergePlaylists([p1.id, p3.id]);
  assert.equal(r3.playlist.name, '合并歌单 2');

  const totalBefore = engine.config.userPlaylists.length;
  r = engine.mergePlaylists([p1.id, p3.id], '删源合并', true);
  assert.equal(r.ok, true);
  assert.deepEqual([...(r.deletedIds || [])].sort(), [p1.id, p3.id].sort());
  assert.equal((r.deletedIds || []).length, 2);
  assert.equal(engine.getPlaylist(p1.id).ok, false);
  assert.equal(engine.getPlaylist(p3.id).ok, false);
  assert.equal(engine.getPlaylist(p2.id).ok, true);
  assert.equal(engine.getPlaylist(r.playlist.id).ok, true);
  assert.equal(engine.config.userPlaylists.length, totalBefore - 1);
  assert.deepEqual(songNames(engine.getPlaylist(r.playlist.id).playlist), ['a', 'b', 'd']);
});

test('movePlaylistEntries：非法请求整次拒绝不改；目标去重后从源移除；返回 from/to/moved/duplicates', () => {
  const engine = makeEngine();
  const from = engine.createPlaylist({ name: '源单', songs: [localSong('a'), localSong('b'), localSong('c')] }).playlist;
  const to = engine.createPlaylist({ name: '目标单', songs: [localSong('b'), localSong('x')] }).playlist;
  const [ea, eb, ec] = from.songs.map((e) => e.entryId);
  const before = JSON.parse(JSON.stringify(engine.config.userPlaylists));

  for (const args of [
    ['missing', to.id, [ea]], [from.id, 'missing', [ea]], [from.id, from.id, [ea]],
    [from.id, to.id, []], [from.id, to.id, 'x'], [from.id, to.id, [ea, 'unknown']],
    [from.id, to.id, undefined],
  ]) {
    const r = engine.movePlaylistEntries(...args);
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.deepEqual(engine.config.userPlaylists, before, '失败不得有任何部分修改');
  }

  const r = engine.movePlaylistEntries(from.id, to.id, [ea, eb, ec, ea]);
  assert.equal(r.ok, true);
  assert.equal(r.moved, 2, 'a、c 移入；b 目标已有算是重复');
  assert.equal(r.duplicates, 1);
  assert.deepEqual(songNames(r.from), []);
  assert.equal(r.from.id, from.id);
  assert.equal(r.to.id, to.id);
  assert.deepEqual(songNames(r.to), ['b', 'x', 'a', 'c'], '目标原有顺序在前，移入按请求顺序追加');
  assert.deepEqual(songNames(engine.config.userPlaylists.find((p) => p.id === from.id)), []);
  assert.deepEqual(songNames(engine.config.userPlaylists.find((p) => p.id === to.id)), ['b', 'x', 'a', 'c']);
  // 移到目标的条目拿到新 entryId、addedAt 与源条目不同
  const movedA = r.to.songs.find((e) => e.song.name === 'a');
  assert.notEqual(movedA.entryId, ea);
  assert.equal(movedA.song.source, 'local');
});

// ---------------------------------------------------------------- M3U
test('exportPlaylistM3u：标准头/EXTINF、本地路径原样、远程不伪造 URL、防换行注入', () => {
  const engine = makeEngine();
  const localFile = 'C:\\Music\\周杰伦 - 七里香.mp3';
  const local = { source: 'local', id: localFile, file: localFile, title: '七里香', name: '七里香', artistText: '周杰伦', duration: 299 };
  const remote = netSong('12345', { name: '坏标题\n#EXTINF:0,注入', title: '坏标题\n#EXTINF:0,注入', artistText: '甲\r\n乙' });
  const bili = { source: 'bilibili', id: 'BV1xx', bvid: 'BV1xx', name: '视频曲', title: '视频曲', artistText: 'UP', duration: 12 };
  const p = engine.createPlaylist({ name: '导出/歌单', songs: [local, remote, bili] }).playlist;
  const r = engine.exportPlaylistM3u(p.id);
  assert.equal(r.ok, true);
  assert.ok(r.filename.endsWith('.m3u'));
  assert.ok(!/[\\/:*?"<>|]/.test(r.filename), '文件名非法字符应清理');
  assert.ok(r.content.startsWith('#EXTM3U\n'));
  const lines = r.content.trimEnd().split('\n');
  assert.ok(lines.includes('#EXTINF:299,周杰伦 - 七里香'));
  assert.ok(lines.includes(localFile), '本地路径原样一行');
  assert.equal(lines.filter((l) => l.includes('#EXTINF:0,注入')).length, 1, '标题里的换行不能造出第二条 EXTINF');
  assert.ok(lines.some((l) => /^#NEKOFM:/.test(l) && l.includes('source=netease') && l.includes('id=12345')));
  assert.ok(lines.some((l) => /^#NEKOFM:/.test(l) && l.includes('source=bilibili') && l.includes('id=BV1xx')));
  for (const l of lines) assert.ok(!/^https?:\/\//i.test(l), '远程条目不得写成可播 URL');
  assert.ok(!/^#EXTINF:.*注入$/m.test(r.content) || lines.filter((l) => l.startsWith('#EXTINF:')).length === 3);
  assert.equal(engine.exportPlaylistM3u('missing').ok, false);
});

test('importPlaylistM3u：识别 Windows 绝对路径/UNC/file://、解析 EXTINF、复用已有元数据、远程 skipped、上限', () => {
  const engine = makeEngine();
  const richFile = 'D:\\Music\\富元数据.mp3';
  const rich = { source: 'local', id: richFile, file: richFile, name: '富元数据', title: '富元数据', artistText: '原歌手', artists: ['原歌手'], album: '原专辑', duration: 321, cover: 'cover.jpg' };
  engine.config.savedPlaylist = [{ song: rich, uid: 'u', uname: '观众', requestedAt: 1 }];
  const content = [
    '#EXTM3U',
    '#PLAYLIST:我的导入',
    '#EXTINF:321,忽略歌手 - 富元数据',
    'file:///D:/Music/%E5%AF%8C%E5%85%83%E6%95%B0%E6%8D%AE.mp3',
    '#EXTINF:180,周杰伦 - 七里香',
    'C:\\Music\\周杰伦 - 七里香.mp3',
    '#EXTINF:-1,未知艺人',
    '\\\\server\\share\\a.mp3',
    '#EXTINF:0,无歌手标题',
    'file:///E:/x/%E6%B5%8B%E8%AF%95.mp3',
    '#EXTINF:0,远程一',
    'https://example.com/nope.mp3',
    '#EXTINF:0,远程二',
    'ftp://example.com/a.mp3',
    '#EXTINF:0,重复路径',
    'c:\\music\\周杰伦 - 七里香.mp3',
    '#EXTINF:0,相对路径不支持',
    'music/relative.mp3',
  ].join('\r\n');
  let r = engine.importPlaylistM3u(content);
  assert.equal(r.ok, true);
  assert.equal(r.playlist.name, '我的导入');
  assert.equal(r.count, 4);
  assert.equal(r.playlist.count, 4);
  assert.equal(r.skipped, 4, 'https、ftp、相对路径、重复路径各一跳过');
  assert.equal(r.playlist.description, '');
  assert.equal(r.playlist.theme, '');
  const [richSong, jay, unc, plain] = r.playlist.songs.map((e) => e.song);
  assert.equal(richSong.source, 'local');
  assert.equal(richSong.file, richFile);
  assert.equal(richSong.id, richFile);
  assert.equal(richSong.album, '原专辑', '复用已收录完整元数据');
  assert.equal(richSong.artistText, '原歌手', '已有 artistText 不被 EXTINF 覆盖');
  assert.equal(richSong.duration, 321);
  assert.equal(richSong.cover, 'cover.jpg');
  // 其它已有 userPlaylists 的完整元数据也可复用
  engine.createPlaylist({ name: '已有', songs: [{ source: 'local', id: 'F:\\已有.mp3', file: 'F:\\已有.mp3', name: '已有名', title: '已有名', artistText: '已有歌手', album: '已有专辑', duration: 99 }] });
  r = engine.importPlaylistM3u('#EXTM3U\n#EXTINF:99,X - Y\nF:\\已有.mp3\n', '复用歌单');
  assert.equal(r.ok, true);
  assert.equal(r.playlist.name, '复用歌单');
  assert.equal(r.playlist.songs[0].song.album, '已有专辑');
  assert.equal(r.playlist.songs[0].song.artistText, '已有歌手');
  assert.equal(jay.file, 'C:\\Music\\周杰伦 - 七里香.mp3');
  assert.equal(jay.title, '七里香');
  assert.equal(jay.name, '七里香');
  assert.equal(jay.artistText, '周杰伦');
  assert.deepEqual(jay.artists, ['周杰伦']);
  assert.equal(jay.duration, 180);
  assert.equal(unc.file, '\\\\server\\share\\a.mp3');
  assert.equal(unc.title, '未知艺人');
  assert.equal(unc.artistText, '');
  assert.equal(plain.file, 'E:\\x\\测试.mp3');
  assert.equal(plain.title, '无歌手标题');
  assert.equal(plain.name, '无歌手标题');
  // 重名：不传 name 用 #PLAYLIST 默认名，已被占用则自动去重
  r = engine.importPlaylistM3u('#EXTM3U\n#PLAYLIST:我的导入\nC:\\Music\\新歌.mp3');
  assert.equal(r.ok, true);
  assert.equal(r.playlist.name, '我的导入 2');
  assert.equal(r.playlist.songs[0].song.title, '新歌', '无 EXTINF 时用 basename 去扩展名');
  assert.equal(r.skipped, 0);
  // 显式非法名称/非字符串
  assert.equal(engine.importPlaylistM3u(content, '我的导入').ok, false);
  assert.equal(engine.importPlaylistM3u(null).ok, false);
  // 导出 → 导入往返：远程只剩注释，导入时 skipped，本地保留
  const exp = engine.exportPlaylistM3u(engine.config.userPlaylists.find((p) => p.name === '我的导入').id);
  const rt = engine.importPlaylistM3u(exp.content, '往返导入');
  assert.equal(rt.ok, true);
  assert.equal(rt.count, 4);
  assert.equal(rt.skipped, 0);
  // 上限
  assert.equal(engine.importPlaylistM3u('x'.repeat(2 * 1024 * 1024 + 1), '过大').ok, false);
  const tooMany = ['#EXTM3U'];
  for (let i = 0; i < 5001; i++) tooMany.push(`C:\\Music\\m${i}.mp3`);
  const over = engine.importPlaylistM3u(tooMany.join('\n'), '过多');
  assert.equal(over.ok, false);
  assert.ok(over.msg.includes('过多'));
});

// ---------------------------------------------------------------- idle 迁移与校验
test('idle 迁移：旧 {source:saved}、更旧 local/favorites/netease 都等价 all_collected；旧 netease playlistId 不报错', async () => {
  const saved = localSong('已收录');
  for (const legacy of [
    { enabled: true, source: 'saved', playlistId: '', shuffle: false, avoidRecent: 3 },
    { enabled: false, source: 'local', shuffle: true },
    { enabled: false, source: 'favorites' },
    { enabled: true, source: 'netease', playlistId: 'old-imported-playlist' },
    { enabled: false },
  ]) {
    const engine = makeEngine({ idle: legacy, savedPlaylist: [{ song: saved, uid: 'u', uname: 'n', requestedAt: 1 }] });
    const idle = engine.config.idle;
    assert.equal(idle.scope, 'all_collected', JSON.stringify(legacy));
    assert.deepEqual(idle.playlistIds, []);
    assert.equal('source' in idle, false);
    assert.equal('playlistId' in idle, false);
    assert.deepEqual(keys(await engine._idlePoolTracks()), ['local:C:\\Music\\已收录.mp3']);
    if (legacy.source === 'netease') {
      const seq = await engine._idleSequence();
      assert.deepEqual(keys(seq), ['local:C:\\Music\\已收录.mp3'], '旧 netease playlistId 无对应用户歌单时迁移 all_collected，不回退报错');
    }
  }
});

test('setPlayModeIdle：scope/playlistIds/avoidRecent 校验拒绝不写入；合法 patch 规范化、清全部闲时缓存、warn 空目标', async () => {
  const engine = makeEngine();
  const a = localSong('甲');
  const p1 = engine.createPlaylist({ name: '歌单一', songs: [a] }).playlist;
  const p2 = engine.createPlaylist({ name: '歌单二', songs: [netSong('2')] }).playlist;
  engine.track = localSong('在放'); // 防止自动 next 触发播放干扰断言
  const before = JSON.parse(JSON.stringify(engine.config.idle));

  for (const patch of [
    { scope: 'netease' }, { scope: '' }, { scope: 1 }, { scope: 'playlists', playlistIds: 'x' },
    { scope: 'playlists', playlistIds: ['missing'] }, { scope: 'playlists', playlistIds: [p1.id, 'bad'] },
    { scope: 'playlists', playlistIds: [p1.id, null] }, { scope: 'playlists', playlistIds: [p1.id, 123] },
    { avoidRecent: -1 }, { avoidRecent: 'abc' },
  ]) {
    const r = engine.setPlayModeIdle(patch);
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.ok(r.msg && r.msg.length, '必须有明确 msg');
    assert.deepEqual(engine.config.idle, before, '失败不得写入任何部分字段');
  }
  assert.equal(engine._notes.length, 0, '失败不 notify');
  assert.equal('source' in engine.config.idle, false);

  // 制造旧缓存来验证全部清掉
  engine._idleSeq = [a]; engine._idleIdx = 0; engine._idleSeqSig = engine._idleSig(); engine._idlePoolCache = { x: 1 };
  let r = engine.setPlayModeIdle({ scope: 'playlists', playlistIds: [p1.id, `  ${p2.id}  `, p1.id], enabled: true, shuffle: false, avoidRecent: 4 });
  assert.equal(r.ok, true);
  assert.equal(r.idle.scope, 'playlists');
  assert.deepEqual(r.idle.playlistIds, [p1.id, p2.id]);
  assert.equal(r.idle.enabled, true);
  assert.equal(r.idle.avoidRecent, 4);
  assert.equal(r.idle.shuffle, false);
  assert.equal(engine.playMode, 'order');
  assert.equal(engine.config.playback.mode, 'order');
  assert.equal('source' in r.idle, false);
  assert.equal('playlistId' in r.idle, false);
  assert.equal(engine._idleSeq, null);
  assert.equal(engine._idleIdx, -1);
  assert.equal(engine._idleSeqSig, null);
  assert.equal(engine._idlePoolCache, null);
  assert.ok(engine._notes.some((n) => n.level === 'info' && n.msg.includes('歌单一') && n.msg.includes('歌单二')), 'notify 应列出实际目标歌单名');

  // shuffle true 同步随机模式
  r = engine.setPlayModeIdle({ shuffle: true });
  assert.equal(r.ok, true);
  assert.equal(engine.playMode, 'shuffle');
  assert.equal(engine.config.playback.mode, 'shuffle');
  assert.equal(r.idle.scope, 'playlists');
  assert.deepEqual(r.idle.playlistIds, [p1.id, p2.id], '未传 playlistIds 时保留');

  // 允许临时空目标：合法写入，不 fallback，enabled 保持并 warn
  engine._notes.length = 0;
  r = engine.setPlayModeIdle({ scope: 'playlists', playlistIds: [], enabled: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.idle.playlistIds, []);
  assert.equal(r.idle.scope, 'playlists');
  assert.equal(r.idle.enabled, true);
  assert.ok(engine._notes.some((n) => n.level === 'warn' && n.msg.includes('闲时目标为空')), '空目标应 warn');
  assert.deepEqual(await engine._idlePoolTracks(), []);
  assert.equal(await engine._nextIdleTrack(), null);
});

test('deletePlaylist：清理 idle.playlistIds 中该引用；变空且 enabled 时保持开启并 warn，不回退 all_collected', async () => {
  const engine = makeEngine();
  const p1 = engine.createPlaylist({ name: '一', songs: [localSong('a')] }).playlist;
  const p2 = engine.createPlaylist({ name: '二', songs: [localSong('b')] }).playlist;
  const p3 = engine.createPlaylist({ name: '三', songs: [localSong('c')] }).playlist;
  engine.track = localSong('占位');
  let r = engine.setPlayModeIdle({ scope: 'playlists', playlistIds: [p1.id, p3.id, p2.id], enabled: true });
  assert.equal(r.ok, true);
  engine._notes.length = 0;

  r = engine.deletePlaylist(p3.id);
  assert.equal(r.ok, true);
  assert.equal(r.id, p3.id);
  assert.deepEqual(engine.config.idle.playlistIds, [p1.id, p2.id]);
  assert.equal(engine.config.idle.enabled, true);
  assert.equal(engine.config.idle.scope, 'playlists');
  assert.ok(!engine._notes.some((n) => n.level === 'warn'), '仍有目标时不应 warn 空');
  assert.deepEqual(keys(await engine._idlePoolTracks()), ['local:C:\\Music\\a.mp3', 'local:C:\\Music\\b.mp3']);

  engine.deletePlaylist(p1.id);
  engine.deletePlaylist(p2.id);
  assert.deepEqual(engine.config.idle.playlistIds, []);
  assert.equal(engine.config.idle.scope, 'playlists', '不得清回/回退 all_collected');
  assert.equal(engine.config.idle.enabled, true, 'enabled 保持');
  assert.ok(engine._notes.some((n) => n.level === 'warn' && n.msg.includes('闲时目标为空')));
  assert.deepEqual(await engine._idlePoolTracks(), []);
  assert.equal(await engine._nextIdleTrack(), null);
});

// ---------------------------------------------------------------- idle 池/序列/变化生效
test('闲时池与序列：all_collected 用已收录；playlists 按 playlistIds 顺序并集去重、禁歌过滤；不存在歌单跳过', async () => {
  const a = localSong('a'); const b = localSong('b'); const c = localSong('c'); const d = localSong('d');
  const s1 = localSong('s1'); const s2 = localSong('s2');
  const engine = makeEngine({
    savedPlaylist: [{ song: s1, uid: 'u', uname: 'n', requestedAt: 1 }, { song: s2, uid: 'u', uname: 'n', requestedAt: 2 }],
  });
  const p1 = engine.createPlaylist({ name: '一', songs: [a, b] }).playlist;
  const p2 = engine.createPlaylist({ name: '二', songs: [b, c, d] }).playlist;
  const p3 = engine.createPlaylist({ name: '三', songs: [d, localSong('e')] }).playlist;
  engine.track = localSong('占位');
  engine.setPlayModeIdle({ enabled: true, scope: 'all_collected', shuffle: false, avoidRecent: 0 });
  assert.deepEqual(keys(await engine._idlePoolTracks()), ['local:C:\\Music\\s1.mp3', 'local:C:\\Music\\s2.mp3']);
  assert.deepEqual(keys(await engine._idleSequence()), ['local:C:\\Music\\s1.mp3', 'local:C:\\Music\\s2.mp3']);

  // setPlayModeIdle 会拒绝不存在的 ghost-id；这里先走合法路径，再模拟历史/外部写入未知 id，运行时容错应跳过不存在歌单
  engine.setPlayModeIdle({ scope: 'playlists', playlistIds: [p2.id, p1.id, p3.id] });
  engine.config.idle.playlistIds = [p2.id, p1.id, 'ghost-id', p3.id];
  engine._invalidateIdleSeq();
  assert.deepEqual(keys(await engine._idlePoolTracks()), [
    'local:C:\\Music\\b.mp3', 'local:C:\\Music\\c.mp3', 'local:C:\\Music\\d.mp3',
    'local:C:\\Music\\a.mp3', 'local:C:\\Music\\e.mp3',
  ], '按 playlistIds 顺序，b/d 重复只保留首次出现');
  // 实际经 setPlayModeIdle 的合法路径同样按 ids 顺序
  engine.setPlayModeIdle({ scope: 'playlists', playlistIds: [p2.id, p1.id, p3.id] });
  assert.deepEqual(keys(await engine._idlePoolTracks()), [
    'local:C:\\Music\\b.mp3', 'local:C:\\Music\\c.mp3', 'local:C:\\Music\\d.mp3',
    'local:C:\\Music\\a.mp3', 'local:C:\\Music\\e.mp3',
  ]);
  assert.deepEqual(keys(await engine._idleSequence()), keys(await engine._idlePoolTracks()));

  // 黑名单过滤（池和序列都不含禁歌）
  const bl = engine.blacklist.add({ type: 'keyword', value: 'c', note: '测试禁歌' });
  assert.equal(bl.ok, true, JSON.stringify(bl));
  assert.equal(keys(await engine._idlePoolTracks()).some((k) => k.endsWith('c.mp3')), false);
  assert.equal(keys(await engine._idleSequence()).some((k) => k.endsWith('c.mp3')), false);
  assert.equal((await engine._idleSequence()).length, 4);

  // 全部目标为空/全部被禁 → []，绝不 fallback 到已收录（已收录里仍有 s1/s2）
  engine.setPlayModeIdle({ playlistIds: [] });
  assert.deepEqual(await engine._idlePoolTracks(), []);
  assert.deepEqual(await engine._idleSequence(), []);

  // 随机模式 + avoidRecent 仍生效
  engine.setPlayModeIdle({ playlistIds: [p1.id, p2.id], shuffle: true, avoidRecent: 2 });
  assert.equal(engine.playMode, 'shuffle');
  engine.recentPlayed = [{ song: a, meta: {}, at: 1 }, { song: c, meta: {}, at: 2 }];
  const seq = await engine._idleSequence();
  // 黑名单仍在（c 被禁），池为 a,b,d 三首；近期放过的 a 被挪到末尾，禁歌 c 不会因 avoidRecent 回到序列
  assert.equal(seq.length, 3);
  assert.equal(keys(seq).slice(-1)[0], 'local:C:\\Music\\a.mp3', '近期放过的 a 被挪到序列末尾');
  assert.deepEqual(keys(seq.slice(0, 2)).sort(), ['local:C:\\Music\\b.mp3', 'local:C:\\Music\\d.mp3']);
  assert.equal(keys(seq).some((k) => k.endsWith('c.mp3')), false);
});

test('闲时变化即时生效：增删/重排/重命名后下一首按最新池；写操作清 _idleSeq/_idleIdx/_idleSeqSig/池缓存；当前快照可继续放', async () => {
  const a = localSong('a'); const b = localSong('b'); const c = localSong('c');
  const engine = makeEngine();
  const p = engine.createPlaylist({ name: '动态', songs: [a, b] }).playlist;
  engine.setPlayModeIdle({ enabled: true, scope: 'playlists', playlistIds: [p.id], shuffle: false, avoidRecent: 0 });
  engine.track = localSong('占位');

  let item = await engine._nextIdleTrack();
  assert.equal(item.song.name, 'a');
  assert.equal(item.uid, 'idle');
  assert.equal(item.uname, '闲时歌单');
  assert.equal(item.fromIdle, true);
  assert.equal(item.key, 'local:C:\\Music\\a.mp3');
  // 已经播着快照 a
  await engine.load(item.song, { requester: { uid: 'idle', uname: '闲时歌单' } });
  engine.playingIdle = true;
  const sigBefore = engine._idleSeqSig;

  // 增：addToPlaylist 后旧序列立即失效，下一首按最新池（现有顺序 a,b,c；游标从头 → a）
  let r = engine.addToPlaylist(p.id, [c]);
  assert.equal(r.ok, true);
  assert.equal(engine._idleSeq, null);
  assert.equal(engine._idleIdx, -1);
  assert.equal(engine._idleSeqSig, null);
  assert.equal(engine._idlePoolCache, null);
  assert.notEqual(sigBefore, null);
  assert.deepEqual(keys(engine._idleSequence ? await engine._idleSequence() : []), ['local:C:\\Music\\a.mp3', 'local:C:\\Music\\b.mp3', 'local:C:\\Music\\c.mp3']);
  // 当前 track 仍是快照 a，不受影响
  assert.equal(engine.track.name, 'a');

  // 序列缓存失效后游标从头：重建最新池 [a,b,c]，下一首是 a
  item = await engine._nextIdleTrack();
  assert.equal(item.song.name, 'a');
  engine.track = item.song;
  const ids = engine.getPlaylist(p.id).playlist.songs.map((e) => e.entryId);
  assert.equal(engine.reorderPlaylist(p.id, [ids[2], ids[1], ids[0]]).ok, true);
  assert.equal(engine._idleSeq, null);
  item = await engine._nextIdleTrack();
  assert.equal(item.song.name, 'c', '重排立即生效，不再走旧序列');
  engine.track = item.song;

  // 删：移除 c,b → 下一首只剩 a
  const after = engine.getPlaylist(p.id).playlist.songs;
  const toRemove = after.filter((e) => e.song.name !== 'a').map((e) => e.entryId);
  assert.equal(engine.removeFromPlaylist(p.id, { entryIds: toRemove }).ok, true);
  engine.track = item.song; // 当前放的是已被移出歌单的快照 c，仍可继续放
  item = await engine._nextIdleTrack();
  assert.equal(item.song.name, 'a');
  assert.equal(engine.track.name, 'c', '当前快照未被强行切走');

  // 重命名：不报错、序列仍可用，且新名字出现在目标文案/手动 uname 中
  r = engine.updatePlaylist({ id: p.id, name: '新名字' });
  assert.equal(r.ok, true);
  assert.equal(engine._idleSeq, null);
  assert.equal(engine._idleSeqSig, null);
  assert.equal(engine._idleTargetLabel(), '歌单 「新名字」');
  engine.track = localSong('占位2');
  engine._idleSeq = [a]; engine._idleIdx = 0; engine._idleSeqSig = engine._idleSig(); engine._idlePoolCache = {};
  r = engine.setPlayModeIdle({ avoidRecent: 1 });
  assert.equal(r.ok, true);
  assert.equal(engine._idleSeq, null);
  assert.equal(engine._idleIdx, -1);
  assert.equal(engine._idleSeqSig, null);
  assert.equal(engine._idlePoolCache, null);

  // 跨作用域切换 / playlistIds 变化也立即反映到序列
  engine.config.savedPlaylist = [{ song: localSong('s'), uid: 'u', uname: 'n', requestedAt: 1 }];
  engine.setPlayModeIdle({ scope: 'all_collected', playlistIds: [p.id] });
  assert.equal((await engine._idleSequence()).map((s) => s.name).join(','), 's');
  engine.setPlayModeIdle({ scope: 'playlists' });
  assert.deepEqual((await engine._idleSequence()).map((s) => s.name), ['a']);

  // 直接改配置（绕过 engine 方法）：_nextIdleTrack 通过签名对比发现变化并重建
  engine.config.idle.avoidRecent = 0;
  engine.playMode = 'order';
  engine._idleSeq = [a]; engine._idleIdx = 0;
  engine._idleSeqSig = 'stale-signature';
  item = await engine._nextIdleTrack();
  assert.equal(item.song.name, 'a');
  assert.equal(engine._idleSeqSig, engine._idleSig());
});

// ---------------------------------------------------------------- setStreaming
test('setStreaming(true)：自动 enabled 但绝不覆盖用户 scope/playlistIds；旧对象无 scope 默认 all_collected；通知列实际目标并自动开播', async () => {
  const s = localSong('已收录');
  const engine = makeEngine({
    savedPlaylist: [{ song: s, uid: 'u', uname: 'n', requestedAt: 1 }],
    idle: { enabled: false, source: 'netease', playlistId: 'old', shuffle: false, avoidRecent: 0 },
    bilibili: { autoConnect: false },
  });
  const p1 = engine.createPlaylist({ name: '直播歌单甲', songs: [localSong('a1'), localSong('a2')] }).playlist;
  const p2 = engine.createPlaylist({ name: '直播歌单乙', songs: [localSong('b1')] }).playlist;
  engine.setPlayModeIdle({ enabled: false, scope: 'playlists', playlistIds: [p2.id, p1.id], shuffle: false, avoidRecent: 0 });
  engine._notes.length = 0;

  let r = engine.setStreaming(true);
  assert.equal(r.ok, true);
  assert.equal(r.streaming, true);
  assert.equal(engine.config.idle.enabled, true);
  assert.equal(engine.config.idle.scope, 'playlists');
  assert.deepEqual(engine.config.idle.playlistIds, [p2.id, p1.id], '顺序与选择原样保留');
  assert.equal('source' in engine.config.idle, false);
  assert.equal('playlistId' in engine.config.idle, false);
  assert.ok(engine._notes.some((n) => n.msg.includes('直播歌单乙') && n.msg.includes('直播歌单甲')), '通知应列实际目标');
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(engine._loaded.length, 1, '空闲进直播应自动开播');
  assert.equal(engine._loaded[0].song.name, 'b1', '第一首来自第一个目标歌单');
  assert.equal(engine.config.idle.scope, 'playlists');
  assert.deepEqual(engine.config.idle.playlistIds, [p2.id, p1.id]);

  // 再切一次不覆盖；下播不改 idle
  engine.setStreaming(false);
  assert.equal(engine.config.idle.enabled, true);
  assert.equal(engine.config.idle.scope, 'playlists');
  engine.setStreaming(true);
  assert.equal(engine.config.idle.scope, 'playlists');
  assert.deepEqual(engine.config.idle.playlistIds, [p2.id, p1.id]);

  // 旧对象无 scope：默认 all_collected，并从已收录自动开播
  const engine2 = makeEngine({
    savedPlaylist: [{ song: s, uid: 'u', uname: 'n', requestedAt: 1 }],
    idle: { enabled: false, source: 'saved', playlistId: '' },
    bilibili: { autoConnect: false },
  });
  r = engine2.setStreaming(true);
  assert.equal(r.ok, true);
  assert.equal(engine2.config.idle.scope, 'all_collected');
  assert.deepEqual(engine2.config.idle.playlistIds, []);
  assert.equal(engine2.config.idle.enabled, true);
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(engine2._loaded[0].song.name, '已收录');

  // 空目标进直播：warn、enabled 保持、不回退 all_collected、不自动播放已收录
  const engine3 = makeEngine({
    savedPlaylist: [{ song: s, uid: 'u', uname: 'n', requestedAt: 1 }],
    idle: { enabled: false, scope: 'playlists', playlistIds: [], playlistIdsOld: [] },
    bilibili: { autoConnect: false },
  });
  engine3.setPlayModeIdle({ enabled: false, scope: 'playlists', playlistIds: [] });
  engine3._notes.length = 0;
  engine3.setStreaming(true);
  assert.equal(engine3.config.idle.scope, 'playlists');
  assert.deepEqual(engine3.config.idle.playlistIds, []);
  assert.equal(engine3.config.idle.enabled, true);
  assert.ok(engine3._notes.some((n) => n.level === 'warn' && n.msg.includes('闲时目标为空')));
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(engine3._loaded.length, 0, '空目标不得回退去播已收录');
});

// ---------------------------------------------------------------- 手动播放解耦
test('playSaved / playPlaylist：不改 config.idle、不复制进已收录；手动序列 next/prev/playMode 正常；最新一次赢；弃用旧 idle 写入', async () => {
  const s1 = localSong('s1'); const s2 = localSong('s2'); const s3 = localSong('s3');
  const a = localSong('a'); const b = localSong('b'); const c = localSong('c');
  const engine = makeEngine({
    savedPlaylist: [{ song: s1, uid: 'u', uname: 'n', requestedAt: 1 }, { song: s2, uid: 'u', uname: 'n', requestedAt: 2 }, { song: s3, uid: 'u', uname: 'n', requestedAt: 3 }],
    bilibili: { autoConnect: false },
  });
  const p = engine.createPlaylist({ name: '手动歌单', songs: [a, b, c] }).playlist;
  engine.track = null;
  engine.setPlayModeIdle({ enabled: false, scope: 'playlists', playlistIds: [], shuffle: false, avoidRecent: 0 });
  engine.playMode = 'order';
  const idleBefore = JSON.stringify(engine.config.idle);
  const savedBefore = JSON.stringify(engine.config.savedPlaylist);
  engine._idleSeq = ['sentinel']; engine._idleIdx = 7; engine._idleSeqSig = 'idle-sig-sentinel';

  // --- playSaved
  let r = await engine.playSaved({ from: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.playing, 's2');
  assert.equal(r.from, 2);
  assert.equal(engine.track.name, 's2');
  assert.equal(engine.playingIdle, true);
  assert.equal(engine.playingFromQueue, false);
  assert.equal(engine.playingOrdered, false);
  assert.equal(engine.trackMeta.requester.uname, '已收录曲目');
  assert.equal(JSON.stringify(engine.config.idle), idleBefore, 'playSaved 绝不写 config.idle');
  assert.equal(JSON.stringify(engine.config.savedPlaylist), savedBefore, 'playSaved 不改已收录内容');
  assert.deepEqual(engine._idleSeq, ['sentinel'], '手动序列与 _idleSeq 完全分离');
  assert.equal(engine._idleIdx, 7);
  assert.equal(engine._idleSeqSig, 'idle-sig-sentinel');

  // 下一首沿手动序列 s3，而不是 idle（idle 此时 disabled）
  let n = await engine.next();
  assert.equal(n.song.name, 's3');
  assert.equal(engine.playingIdle, true);
  assert.equal(engine.config.idle.enabled, false);
  // prev 回手动序列上一首 s2
  let prev = await engine.prev();
  assert.equal(prev.name, 's2');
  assert.equal(engine.playingIdle, true);
  // repeat-one 在手动序列上生效
  engine.setPlayMode('repeat-one');
  n = await engine.next();
  assert.equal(n.repeat, true);
  assert.equal(engine.track.name, 's2');
  engine.setPlayMode('order');
  n = await engine.next({ force: true });
  assert.equal(n.song.name, 's3', '切换播放模式保留当前歌曲，下一首从其后继续');
  assert.equal(JSON.stringify(engine.config.idle), idleBefore);
  assert.equal(JSON.stringify(engine.config.savedPlaylist), savedBefore);

  // --- playPlaylist
  engine.config.idle = { ...engine.config.idle, enabled: true, scope: 'playlists', playlistIds: [p.id] };
  const idleBefore2 = JSON.stringify(engine.config.idle);
  r = await engine.playPlaylist({ id: p.id, from: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.id, p.id);
  assert.equal(r.playing, 'b');
  assert.equal(r.from, 2);
  assert.equal(engine.track.name, 'b');
  assert.equal(engine.trackMeta.requester.uname, '歌单《手动歌单》');
  assert.equal(JSON.stringify(engine.config.idle), idleBefore2, 'playPlaylist 绝不改 idle');
  assert.equal(JSON.stringify(engine.config.savedPlaylist), savedBefore, '不把歌单复制进已收录');
  assert.equal(engine.config.userPlaylists.length, 1);
  n = await engine.next();
  assert.equal(n.song.name, 'c');
  assert.equal(engine.playingIdle, true);
  // prev 手动序列回退 b
  prev = await engine.prev();
  assert.equal(prev.name, 'b');
  assert.equal(JSON.stringify(engine.config.idle), idleBefore2);

  // 随机模式：setPlayMode('shuffle') 后仍沿手动来源继续（按重建序列），不落回 idle 的其它目标
  engine.setPlayMode('shuffle');
  n = await engine.next();
  assert.ok(['a', 'b', 'c'].includes(n.song.name), '仍从手动歌单池取曲');
  assert.equal(engine.playingIdle, true);
  assert.equal(JSON.stringify(engine.config.idle), idleBefore2);
  // 同一首不重复计数且已收录不变
  assert.equal(engine.config.savedPlaylist.length, 3);

  // playPlaylist 序号 from 越界夹取；空歌单拒绝；不存在拒绝
  const empty = engine.createPlaylist({ name: '空歌单' }).playlist;
  assert.equal((await engine.playPlaylist({ id: empty.id })).ok, false);
  assert.equal((await engine.playPlaylist({ id: 'missing' })).ok, false);
  r = await engine.playPlaylist({ id: p.id, from: 999 });
  assert.equal(r.ok, true);
  assert.equal(r.playing, 'c');
  r = await engine.playPlaylist({ id: p.id, from: -5 });
  assert.equal(r.playing, 'a');

  // 最新一次赢：连续两次 playPlaylist，last load 胜出；每次 load 调用都带自增的 seq（由真正 load 处理 abort，这里 stub）
  await Promise.all([engine.playPlaylist({ id: p.id, from: 1 }), engine.playPlaylist({ id: p.id, from: 3 })]);
  assert.equal(engine.track.name, 'c', '最后一次点击胜出');

  // 观众点歌在播时（streaming + track + playingOrdered）手动 playSaved / playPlaylist 改为加入点歌队列，不打断当前曲
  engine.streaming = true;
  engine.track = localSong('点歌');
  engine.playingOrdered = true;
  const savedCountBefore = engine.config.savedPlaylist.length;
  const guard1 = await engine.playPlaylist({ id: p.id });
  const guard2 = await engine.playSaved();
  assert.equal(guard1.ok, true);
  assert.equal(guard1.queued, 3);
  assert.equal(guard2.ok, true);
  assert.equal(guard2.queued, 3);
  assert.equal(engine.track.name, '点歌');
  assert.equal(engine.config.savedPlaylist.length, savedCountBefore);

  // 直播中再次手动播同一歌单：已在待播队列里的曲目不重复加入，也不打断当前曲
  engine.playingOrdered = false;
  r = await engine.playPlaylist({ id: p.id, from: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'duplicate');
  assert.equal(engine.track.name, '点歌');
});

test('queuePlaylist：整歌单 force 入队、去重正在播、clearFirst 只清待播队列、空/不存在拒绝、不改 idle/已收录', () => {
  const engine = makeEngine();
  const s = localSong('已收录');
  engine.config.savedPlaylist = [{ song: s, uid: 'u', uname: 'n', requestedAt: 1 }];
  const a = localSong('a'); const b = localSong('b'); const c = localSong('c');
  const p = engine.createPlaylist({ name: '排队歌单', songs: [a, b, c] }).playlist;
  const empty = engine.createPlaylist({ name: '空的' }).playlist;
  const idleBefore = JSON.stringify(engine.config.idle);
  const savedBefore = JSON.stringify(engine.config.savedPlaylist);
  engine.queue.push(localSong('观众点歌'), { uid: 'u1', uname: '观众', isAnchor: false });
  assert.equal(engine.queue.items.length, 1);

  assert.equal(engine.queuePlaylist({ id: 'missing' }).ok, false);
  assert.equal(engine.queuePlaylist({ id: empty.id }).ok, false);
  assert.equal(engine.queue.items.length, 1, '失败不改队列');

  // 正在播 b：排 a,b,c 时 b 不重复排；force 绕过队列的普通去重/上限
  engine.queue.current = { key: 'local:C:\\Music\\b.mp3', song: b };
  engine.track = b;
  let r = engine.queuePlaylist({ id: p.id });
  assert.equal(r.ok, true);
  assert.equal(r.id, p.id);
  assert.equal(r.total, 3);
  assert.equal(r.queued, 2);
  assert.equal(r.skippedPlaying, 1);
  assert.deepEqual(engine.queue.items.map((i) => i.song.name), ['观众点歌', 'a', 'c']);
  assert.equal(engine.queue.items[1].uid, `playlist:${p.id}`);
  assert.equal(engine.queue.items[1].uname, '歌单《排队歌单》');
  assert.equal(JSON.stringify(engine.config.idle), idleBefore);
  assert.equal(JSON.stringify(engine.config.savedPlaylist), savedBefore);

  // 同一歌单再排一次：已有/正在播的重复项按 queueSaved 同语义 force 入队，只跳过正在播那首
  r = engine.queuePlaylist({ id: p.id });
  assert.equal(r.ok, true);
  assert.equal(r.skippedPlaying, 1);
  assert.equal(engine.queue.items.filter((i) => i.song.name === 'a').length, 2);
  // clearFirst 清空待播队列（包括观众点歌），再排整单；正在播 b 不排
  r = engine.queuePlaylist({ id: p.id, clearFirst: true });
  assert.equal(r.ok, true);
  assert.deepEqual(engine.queue.items.map((i) => i.song.name), ['a', 'c']);
  assert.equal(r.queued, 2);
  assert.equal(JSON.stringify(engine.config.idle), idleBefore);
  // 空歌单 clearFirst 不应清队列（先校验后清）
  assert.equal(engine.queuePlaylist({ id: empty.id, clearFirst: true }).ok, false);
  assert.deepEqual(engine.queue.items.map((i) => i.song.name), ['a', 'c']);
});

test('命令层：playPlaylist 立刻回执带 from/total/id、wait:true 返回真实结果；queuePlaylist 透传；歌单写命令成功后 saveConfig', async () => {
  const engine = makeEngine({ bilibili: { autoConnect: false } });
  const { handler, saves } = makeCommands(engine);
  // savedPlaylist 为空，playPlaylist 仍应可用（不复用 playSaved 的空已收录检查）
  const p = engine.createPlaylist({ name: '指令歌单', songs: [localSong('a'), localSong('b')] }).playlist;
  saves.length = 0;
  let r = await handler({ action: 'playPlaylist', id: p.id, from: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.accepted, true);
  assert.equal(r.from, 2);
  assert.equal(r.total, 2);
  assert.equal(r.id, p.id);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(engine.track.name, 'b');

  r = await handler({ action: 'playPlaylist', id: p.id, from: 1, wait: true });
  assert.equal(r.ok, true);
  assert.equal(r.playing, 'a');
  assert.equal(r.from, 1);
  assert.equal(r.total, 2);
  assert.equal(r.id, p.id);

  const empty = engine.createPlaylist({ name: '空指令' }).playlist;
  assert.equal((await handler({ action: 'playPlaylist', id: empty.id })).ok, false);
  assert.equal((await handler({ action: 'playPlaylist', id: 'missing' })).ok, false);
  // 观众点歌中：直播中的手动播放歌单改为整单加入点歌队列
  engine.streaming = true;
  engine.playingOrdered = true;
  r = await handler({ action: 'playPlaylist', id: p.id });
  assert.equal(r.ok, true);
  assert.ok(r.msg.includes('已加入点歌列表'));
  engine.streaming = false;
  engine.playingOrdered = false;

  r = await handler({ action: 'queuePlaylist', id: p.id, clearFirst: true });
  assert.equal(r.ok, true);
  // 当前正在播 a：去重正在播，只排 b
  assert.equal(r.queued, 1);
  assert.equal(r.skippedPlaying, 1);
  assert.deepEqual(engine.queue.items.map((i) => i.song.name), ['b']);

  // 歌单写命令成功后落盘；失败不落盘
  saves.length = 0;
  const cr = await handler({ action: 'createPlaylist', name: '落盘单', songs: [localSong('x')] });
  assert.equal(cr.ok, true);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].userPlaylists.some((x) => x.name === '落盘单'), true);
  const id = cr.playlist.id;
  assert.equal((await handler({ action: 'addToPlaylist', id, songs: [localSong('y')] })).ok, true);
  assert.equal(saves.length, 2);
  assert.equal((await handler({ action: 'updatePlaylist', id, name: '落盘单2' })).ok, true);
  assert.equal(saves.length, 3);
  assert.equal((await handler({ action: 'reorderPlaylist', id, order: engine.getPlaylist(id).playlist.songs.map((e) => e.entryId).reverse() })).ok, true);
  assert.equal(saves.length, 4);
  assert.equal((await handler({ action: 'sortPlaylist', id, by: 'title', dir: 'desc' })).ok, true);
  assert.equal(saves.length, 5);
  assert.equal((await handler({ action: 'copyPlaylist', id })).ok, true);
  assert.equal(saves.length, 6);
  assert.equal((await handler({ action: 'removeFromPlaylist', id, entryId: engine.getPlaylist(id).playlist.songs[0].entryId })).ok, true);
  assert.equal(saves.length, 7);
  assert.equal((await handler({ action: 'importPlaylistM3u', content: '#EXTM3U\nC:\\Music\\m.mp3' })).ok, true);
  assert.equal(saves.length, 8);
  assert.equal((await handler({ action: 'exportPlaylistM3u', id })).ok, true);
  assert.equal(saves.length, 8, '导出不修改配置不落盘');
  const beforeFail = saves.length;
  assert.equal((await handler({ action: 'updatePlaylist', id, name: '' })).ok, false);
  assert.equal((await handler({ action: 'setIdle', patch: { scope: 'bad' } })).ok, false);
  assert.equal(saves.length, beforeFail, '失败命令不落盘');
  // setIdle 合法落盘
  const ir = await handler({ action: 'setIdle', patch: { scope: 'all_collected' } });
  assert.equal(ir.ok, true);
  assert.equal(saves.length, beforeFail + 1);
  // move / merge / delete 命令接线
  const pA = engine.createPlaylist({ name: '命令A', songs: [localSong('A')] }).playlist;
  const pB = engine.createPlaylist({ name: '命令B', songs: [localSong('B')] }).playlist;
  assert.equal((await handler({ action: 'movePlaylistEntries', fromId: pA.id, toId: pB.id, entryIds: [pA.songs[0].entryId] })).ok, true);
  // pA.songs 是创建时视图快照，entryId 即持久化的（未变）
  assert.equal((await handler({ action: 'mergePlaylists', ids: [pA.id, pB.id] })).ok, true);
  assert.equal((await handler({ action: 'deletePlaylist', id: pA.id })).ok, true);
});

// ---------------------------------------------------------------- 孤儿缓存与用户歌单快照
test('cacheDropOrphans：只存在于用户歌单里的在线曲缓存不会被当成孤儿', () => {
  const engine = makeEngine({
    savedPlaylist: [{ song: netSong(1), uid: 'saved', uname: '收录' }],
    favorites: [],
    userPlaylists: [{
      id: 'pl_keep', name: '保留测试', songs: [{ entryId: 'e_1', song: netSong(7) }],
    }],
  });
  const removed = [];
  engine.cache = {
    keys: () => ['k1', 'k7', 'k8'],
    lyricKeys: () => [],
    keyFor: (s) => (s && s.source === 'netease' ? `k${s.id}` : null),
    lyricKeyFor: () => null,
    sizeOf: () => ({ audio: 1024, lyric: 0 }),
    remove: (k) => { removed.push(k); return { ok: true, size: 1024 }; },
    removeLyrics: () => ({ ok: false }),
  };
  const dry = engine.cacheDropOrphans({ dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.count, 1);
  assert.deepEqual(dry.preview, ['k8']);
  assert.deepEqual(removed, [], 'dryRun 不删除任何缓存');
  const real = engine.cacheDropOrphans();
  assert.equal(real.ok, true);
  assert.deepEqual(removed, ['k8'], '只删除既不在已收录/收藏也不在用户歌单的 k8');
});

// ---------------------------------------------------------------- 旧界面下线路由
test('server：`/`（有无 query）302 到 `/console` 并保留 query；/console 返回页面；index.js 不再有 NEKOFM_CONTROL_PAGE 分叉', async () => {
  const engine = makeEngine();
  const server = new AppServer({
    port: 0, host: '127.0.0.1',
    rendererDir: path.join(__dirname, '..', 'src', 'renderer'),
    sharedDir: path.join(__dirname, '..', 'src', 'shared'),
    getState: () => engine.state(),
    onCommand: createCommandHandler({ engine, saveConfig: () => {}, hooks: {} }),
    log: () => {},
  });
  const port = await server.start();
  const request = (p) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
  try {
    for (const [p, expected] of [['/', '/console'], ['/?x=1&y=%E4%B8%AD', '/console?x=1&y=%E4%B8%AD'], ['/?tab=playlists', '/console?tab=playlists']]) {
      const r = await request(p);
      assert.equal(r.status, 302, p);
      assert.equal(r.headers.location, expected, p);
      assert.equal(r.body.includes('<html'), false, '302 不应直接吐出旧页面');
    }
    const page = await request('/console');
    assert.equal(page.status, 200);
    assert.ok(page.body.includes('<html'));
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.js'), 'utf8');
    assert.ok(!src.includes("NEKOFM_CONTROL_PAGE === '/'"), '旧 NEKOFM_CONTROL_PAGE 分叉应已清理');
    const m = /winControl\.loadURL\(([^)]*)\)/.exec(src);
    assert.ok(m, '控制窗口应仍加载 URL');
    assert.ok(m[1].includes("'/console'") || m[1].includes('"/console"'), '控制窗口始终加载 /console');
  } finally {
    await server.stop();
  }
});
