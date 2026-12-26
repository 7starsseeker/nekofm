'use strict';

/**
 * 缓存 / 本地库诊断（Wave2）测试：纯 Node，无 Electron / 网络 / ffmpeg。
 * 覆盖：只读诊断各分类、quick/deep 完整性、索引/边车/歌词/残留、封面孤儿判定、
 * 配置引用缺失、重复路径/内容、清理预览零副作用、错令牌拒绝、按令牌只删派生残渣、
 * 以及 Engine + commands 接线。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const diag = require('../src/main/library-diagnostics');
const {
  diagnoseCache, diagnoseCovers, diagnoseLocal, diagnoseLibrary, scanCleanup, cleanupResidue, CLEANUP_CATEGORIES,
} = diag;
const { coverCacheBase } = require('../src/main/sources/local');

// 永远落在系统临时目录：即使运行器没传 TEMP/TMP，也不能把相对 undefined 路径写进仓库。
const tmpBase = process.env.TEMP || process.env.TMP
  || (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Local', 'Temp') : os.tmpdir());
fs.mkdirSync(tmpBase, { recursive: true });
const root = fs.mkdtempSync(path.join(tmpBase, 'nekofm-diag-'));
after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ } });

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const PAD = Buffer.alloc(0x20, 0x41);
function mediaBuf(tag, size) {
  const head = Buffer.from(tag, 'latin1');
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), 0x20)]);
}
function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
}
function snapshotTree(dir) {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const full = path.join(d, n);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = `${st.size}|${st.mtimeMs}|${sha256(fs.readFileSync(full))}`;
    }
  };
  walk(dir);
  return out;
}

// ============================================================ 夹具：缓存目录
const cacheDir = path.join(root, 'cache');
const coverDir = path.join(root, 'covers');
const musicDir = path.join(root, 'music');

const goodBuf = mediaBuf('ID3', 5000);
const keepBuf = mediaBuf('ID3', 6000);
const badHashBuf = mediaBuf('ID3', 5000);
const noShaBuf = mediaBuf('fLaC', 5000);
const sizeMisBuf = mediaBuf('ID3', 5000);
const tinyBuf = Buffer.from('ID3 tiny', 'latin1');
const htmlBuf = Buffer.from('<!DOCTYPE html><html>' + 'x'.repeat(5000), 'utf8');
const orphanBuf = mediaBuf('ID3', 4500);
const partKeep = Buffer.from('partial-keep-data');
const partActive = Buffer.from('still-downloading');
const lostMeta = JSON.stringify({ key: 'lostbin', size: 777 });

put(path.join(cacheDir, 'good.bin'), goodBuf);
put(path.join(cacheDir, 'good.json'), JSON.stringify({ key: 'good', size: goodBuf.length, sha256: sha256(goodBuf), url: 'https://example.invalid/good', at: 1 }));
put(path.join(cacheDir, 'keep.bin'), keepBuf);
put(path.join(cacheDir, 'keep.json'), JSON.stringify({ key: 'keep', size: keepBuf.length, sha256: sha256(keepBuf) }));
put(path.join(cacheDir, 'badhash.bin'), badHashBuf);
put(path.join(cacheDir, 'badhash.json'), JSON.stringify({ key: 'badhash', size: badHashBuf.length, sha256: 'a'.repeat(64) }));
put(path.join(cacheDir, 'nosha.bin'), noShaBuf);
put(path.join(cacheDir, 'nosha.json'), JSON.stringify({ key: 'nosha', size: noShaBuf.length }));
put(path.join(cacheDir, 'sizemis.bin'), sizeMisBuf);
put(path.join(cacheDir, 'sizemis.json'), JSON.stringify({ key: 'sizemis', size: 4000 }));
put(path.join(cacheDir, 'tiny.bin'), tinyBuf);
put(path.join(cacheDir, 'tiny.json'), JSON.stringify({ key: 'tiny', size: tinyBuf.length }));
put(path.join(cacheDir, 'html.bin'), htmlBuf);
put(path.join(cacheDir, 'html.json'), JSON.stringify({ key: 'html', size: htmlBuf.length }));
put(path.join(cacheDir, 'orphan.bin'), orphanBuf);
put(path.join(cacheDir, 'lostbin.json'), lostMeta);
put(path.join(cacheDir, 'corrupt.json'), '{ not valid json');
put(path.join(cacheDir, 'keep.part'), partKeep);
put(path.join(cacheDir, 'active.part'), partActive);
put(path.join(cacheDir, 'index.json'), JSON.stringify({
  v: 1, filesHash: 'stale-hash', savedAt: 'x',
  items: [
    { key: 'good', size: goodBuf.length, sha256: sha256(goodBuf) },
    { key: 'ghost', size: 1234 },
  ],
}));
put(path.join(cacheDir, 'lyrics', 'ok.json'), JSON.stringify({ timeline: { lines: [{ time: 0, text: 'x' }] } }));
put(path.join(cacheDir, 'lyrics', 'bad.json'), 'not json at all');
put(path.join(cacheDir, 'lyrics', 'empty.json'), JSON.stringify({ timeline: { lines: [] } }));

// ============================================================ 夹具：封面 / 本地曲目
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP_SIG = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'latin1'), Buffer.alloc(8)]);
const audioABytes = mediaBuf('ID3', 2048);
const audioBBytes = mediaBuf('fLaC', 2304);
const audioA = path.join(musicDir, 'a.mp3');
const audioACopy = path.join(musicDir, 'copy.mp3');
const audioB = path.join(musicDir, 'b.flac');
const audioGone = path.join(musicDir, 'gone.mp3');
put(audioA, audioABytes);
put(audioACopy, audioABytes);
put(audioB, audioBBytes);

const expectedCover = coverCacheBase(audioA, fs.statSync(audioA)) + '.png';
const corruptCoverName = 'cover-deadbeef.png';
const orphanCoverName = 'cover-cafebabe.webp';
const validCoverBytes = Buffer.concat([PNG_SIG, Buffer.alloc(120, 0x11)]);
put(path.join(coverDir, expectedCover), validCoverBytes);
put(path.join(coverDir, corruptCoverName), 'this is not an image');
put(path.join(coverDir, orphanCoverName), WEBP_SIG);
put(path.join(coverDir, 'README.txt'), 'not a cover cache file');

const tracks = [
  { file: audioA, name: 'A' }, { file: audioA, name: 'A duplicate entry' },
  { file: audioACopy, name: 'copy' }, { file: audioB, name: 'B' }, { file: audioGone, name: 'gone' },
];
const issues = [
  { kind: 'unreadable_dir', path: 'Z:\\no-such-dir', msg: 'EACCES' },
  { kind: 'probe_failed', file: path.join(root, 'bad.mp3'), msg: 'Invalid data found' },
  { kind: 'ffprobe_missing', file: path.join(root, 'x.flac'), msg: '找不到 ffprobe（请检查是否安装/在 PATH 中）' },
  { kind: 'scan_skipped', path: 'Z:\\deep', msg: '目录层数超过上限' },
  { kind: 'metadata_index_unreadable', path: path.join(root, 'index', 'local-library.json'), msg: 'EACCES' },
];
const references = [
  { file: audioA, owner: { type: 'savedPlaylist', label: '已收录' } },
  { file: audioA, owner: { type: 'userPlaylist', id: 'p1', name: '歌单甲', label: '歌单' } },
  { file: audioA, owner: { type: 'current', label: '当前播放' } },
  { file: audioGone, owner: { type: 'userPlaylist', id: 'p1', name: '歌单甲', label: '歌单' } },
  { file: audioGone, owner: { type: 'userPlaylist', id: 'p2', name: '歌单乙', label: '歌单' } },
  { file: audioB, owner: { type: 'favorite', label: '收藏' } },
];

// ============================================================ 只读诊断
test('diagnoseCache：只读盘点缓存、索引、边车、歌词，quick 不读全量哈希', () => {
  const before = snapshotTree(cacheDir);
  const r = diagnoseCache(cacheDir, { activeKeys: ['active'] });
  assert.deepEqual(snapshotTree(cacheDir), before, '诊断不得改动任何缓存文件');
  assert.equal(r.exists, true);
  assert.equal(r.index.present, true);
  assert.equal(r.index.valid, true);
  assert.equal(r.index.stale, true);
  assert.equal(r.index.itemCount, 2);
  assert.equal(r.index.hasSha256, 1);
  assert.deepEqual(r.integrity, { mode: 'quick', checked: 8, registered: 3, verified: 0, unknown: 5, mismatched: 0 });
  const g = r.groups;
  assert.equal(g.partialPart.count, 2);
  assert.equal(g.partialPart.items.find((x) => x.name === 'active.part').active, true);
  assert.equal(g.partialPart.items.find((x) => x.name === 'keep.part').active, false);
  assert.equal(g.corruptSidecar.count, 1);
  assert.equal(g.orphanSidecar.count, 1);
  assert.equal(g.orphanSidecar.items[0].name, 'lostbin.json');
  assert.equal(g.missingBin.count, 1);
  assert.equal(g.missingBin.items[0].key, 'ghost');
  assert.equal(g.missingBin.items[0].declaredSize, 1234);
  assert.equal(g.sizeMismatch.count, 1);
  assert.equal(g.sizeMismatch.items[0].expected, 4000);
  assert.equal(g.sizeMismatch.items[0].actual, 5000);
  assert.equal(g.suspectContent.count, 2);
  assert.deepEqual(g.suspectContent.items.map((x) => x.key).sort(), ['html', 'tiny']);
  assert.equal(g.orphanBin.count, 1);
  assert.equal(g.orphanBin.items[0].key, 'orphan');
  assert.equal(g.hashMismatch.count, 0);
  assert.equal(g.corruptLyric.count, 2);
  assert.equal(g.indexCorrupt.count, 0);
  assert.equal(g.indexStale.count, 1);
  assert.equal(r.totals.audioFiles, 8);
  assert.equal(r.totals.sidecars, 8);
  assert.equal(r.totals.lyricFiles, 3);
  // 候选：只包含可删的派生文件；激活中的 active.part 和全部好文件不在内
  const cats = {};
  for (const c of r.candidates) cats[c.category] = (cats[c.category] || 0) + 1;
  assert.deepEqual(cats, { partialPart: 1, corruptSidecar: 1, orphanSidecar: 1, orphanBin: 1, corruptLyric: 2 });
  assert.equal(r.candidates.some((c) => c.name === 'active.part'), false);
  assert.equal(r.candidates.some((c) => c.path === audioA), false);
});

test('diagnoseCache deep：只对已登记 sha256 的条目校验，不符归 hashMismatch，不猜未登记条目', () => {
  const r = diagnoseCache(cacheDir, { deep: true, activeKeys: ['active'] });
  assert.equal(r.integrity.mode, 'deep');
  assert.deepEqual(r.integrity, { mode: 'deep', checked: 8, registered: 3, verified: 2, unknown: 5, mismatched: 1 });
  assert.equal(r.groups.hashMismatch.count, 1);
  const bad = r.groups.hashMismatch.items[0];
  assert.equal(bad.key, 'badhash');
  assert.equal(bad.expected, 'a'.repeat(64));
  assert.equal(bad.actual, sha256(badHashBuf));
});

test('diagnoseCache：无目录/空目录安全返回；损坏 index.json 归 indexCorrupt 且可作为清理候选', () => {
  const none = diagnoseCache(path.join(root, 'nope'));
  assert.equal(none.exists, false);
  assert.equal(none.integrity.checked, 0);
  assert.deepEqual(none.candidates, []);
  const cdir = path.join(root, 'cache-corrupt');
  put(path.join(cdir, 'index.json'), '{ broken');
  const r = diagnoseCache(cdir);
  assert.equal(r.index.present, true);
  assert.equal(r.index.valid, false);
  assert.equal(r.groups.indexCorrupt.count, 1);
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].category, 'corruptIndex');
  // 清理它：先预览拿到令牌，再确认执行
  const pv = cleanupResidue({ cacheDir: cdir });
  assert.equal(pv.dryRun, true);
  assert.equal(pv.count, 1);
  assert.equal(fs.existsSync(path.join(cdir, 'index.json')), true, '预览不得删除');
  const done = cleanupResidue({ cacheDir: cdir, dryRun: false, confirmToken: pv.confirmToken });
  assert.equal(done.ok, true);
  assert.equal(done.removed, 1);
  assert.equal(fs.existsSync(path.join(cdir, 'index.json')), false);
  assert.equal(done.failed.length, 0);
});

test('diagnoseLocal：扫描问题归类、引用缺失保留全部来源、重复路径/内容、封面损坏与孤儿', () => {
  const before = snapshotTree(musicDir);
  const r = diagnoseLocal({ tracks, issues, references, coverDir, deep: true });
  assert.deepEqual(snapshotTree(musicDir), before, '本地库诊断不得改动用户音频');
  const g = r.groups;
  assert.equal(r.scanned, true);
  assert.equal(r.trackCount, 5);
  assert.equal(r.issueCount, 5);
  assert.deepEqual(r.issueCounts, { unreadable_dir: 1, probe_failed: 1, ffprobe_missing: 1, scan_skipped: 1, metadata_index_unreadable: 1 });
  assert.equal(g.unreadableDir.count, 1);
  assert.equal(g.scanSkipped.count, 1);
  assert.equal(g.metadataIndexUnreadable.count, 1);
  assert.equal(g.probeFailed.count, 2);
  assert.equal(g.probeFailed.items.filter((x) => x.missingTool === 'ffprobe').length, 1);
  assert.equal(g.unreadableDir.items[0].msg, 'EACCES');
  assert.equal(g.missingFile.count, 1);
  const miss = g.missingFile.items[0];
  assert.equal(miss.path, audioGone);
  assert.deepEqual(miss.owners.map((o) => `${o.type}:${o.id || ''}`), ['userPlaylist:p1', 'userPlaylist:p2']);
  assert.equal(g.staleTrack.count, 1);
  assert.equal(g.staleTrack.items[0].path, audioGone);
  assert.equal(g.duplicatePath.count, 1);
  assert.equal(g.duplicatePath.items[0].copies, 2);
  assert.equal(g.duplicateContent.count, 1);
  assert.equal(g.duplicateContent.items[0].copies, 2, '重复路径不应被算成重复内容');
  assert.equal(g.duplicateContent.items[0].size, audioABytes.length);
  assert.equal(g.duplicateContent.bytes, audioABytes.length);
  assert.equal(g.corruptCover.count, 1);
  assert.equal(g.corruptCover.items[0].name, corruptCoverName);
  assert.equal(g.orphanCover.count, 1);
  assert.equal(g.orphanCover.items[0].name, orphanCoverName, '仍然存在的曲目对应封面不是孤儿');
  // quick 不读全量内容、不报重复内容
  const quick = diagnoseLocal({ tracks, issues, references, coverDir });
  assert.equal(quick.groups.duplicateContent.count, 0);
  assert.equal(quick.groups.hashMismatch, undefined);
});

test('diagnoseLocal：未完成扫描（scanned=false）时不把封面判成孤儿，但仍报损坏封面；diagnoseCovers 原始接口一致', () => {
  const r = diagnoseLocal({ tracks: [], issues: [], references: [], coverDir, scanned: false });
  assert.equal(r.scanned, false);
  assert.equal(r.groups.orphanCover.count, 0);
  assert.equal(r.groups.corruptCover.count, 1);
  const c = diagnoseCovers(coverDir, []);
  assert.equal(c.exists, true);
  assert.equal(c.orphanScan, false);
  assert.equal(c.groups.orphanCover.count, 0);
  assert.equal(c.groups.corruptCover.count, 1);
  const c2 = diagnoseCovers(coverDir, tracks, { scanned: true });
  assert.equal(c2.expected, 3, '仅统计仍存在的曲目文件');
  assert.equal(c2.groups.orphanCover.count, 1);
});

test('diagnoseLibrary：汇总 both scopes、隐藏内部 candidates、全程只读', () => {
  const beforeCache = snapshotTree(cacheDir);
  const beforeMusic = snapshotTree(musicDir);
  const beforeCovers = snapshotTree(coverDir);
  const r = diagnoseLibrary({
    cacheDir, coverDir, tracks, issues, references, activeKeys: ['active'], deep: false,
  });
  assert.equal(r.ok, true);
  assert.equal(r.readOnly, true);
  assert.equal(r.deep, false);
  assert.equal(r.cache.candidates, undefined);
  assert.equal(r.cache.candidateCount, 6);
  assert.equal(r.local.scanned, true);
  assert.equal(r.summary.groups.every((x) => x.count > 0), true);
  const names = new Set(r.summary.groups.map((x) => `${x.scope}:${x.name}`));
  for (const k of ['cache:hashMismatch', 'local:duplicateContent']) {
    assert.equal(names.has(k), false, `quick 汇总不应包含 ${k}`);
  }
  for (const k of ['cache:partialPart', 'cache:orphanSidecar', 'cache:missingBin', 'cache:indexStale', 'local:missingFile', 'local:orphanCover', 'local:probeFailed']) {
    assert.equal(names.has(k), true, `汇总缺少 ${k}`);
  }
  assert.equal(r.summary.groups.find((x) => x.name === 'partialPart' && x.scope === 'cache').count, 2);
  assert.equal(r.summary.groups.find((x) => x.name === 'probeFailed').count, 2);
  assert.equal(r.summary.count, 22);
  assert.deepEqual(snapshotTree(cacheDir), beforeCache);
  assert.deepEqual(snapshotTree(musicDir), beforeMusic);
  assert.deepEqual(snapshotTree(coverDir), beforeCovers);
});

// ============================================================ 清理预览 / 确认执行
test('cleanupResidue：默认预览零删除并返回令牌；错令牌/缺令牌/非法分类拒绝且不删；正确令牌只删派生残渣', () => {
  const opts = { cacheDir, coverDir, tracks, activeKeys: ['active'], scanned: true };
  const beforeCache = snapshotTree(cacheDir);
  const beforeMusic = snapshotTree(musicDir);
  const beforeCovers = snapshotTree(coverDir);

  // 1) 预览（省略 dryRun = 预览；显式 true 也一样）
  const preview = cleanupResidue(opts);
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.count, 8);
  assert.match(preview.confirmToken, /^[0-9a-f]{64}$/);
  assert.deepEqual(snapshotTree(cacheDir), beforeCache, '预览不得改动缓存');
  assert.deepEqual(snapshotTree(coverDir), beforeCovers, '预览不得改动封面');
  assert.deepEqual(snapshotTree(musicDir), beforeMusic);
  assert.equal(preview.candidates.some((c) => c.name === 'active.part'), false);
  assert.equal(preview.candidates.some((c) => c.path === audioA || c.path === path.join(coverDir, expectedCover)), false);
  const cats = {};
  for (const c of preview.candidates) cats[c.category] = (cats[c.category] || 0) + 1;
  assert.deepEqual(cats, { partialPart: 1, corruptSidecar: 1, orphanSidecar: 1, orphanBin: 1, corruptLyric: 2, corruptCover: 1, orphanCover: 1 });

  // 2) 按分类预览（只影响候选，不删除）
  const onlyLyrics = cleanupResidue({ ...opts, categories: ['corruptLyric'] });
  assert.equal(onlyLyrics.count, 2);
  assert.equal(onlyLyrics.candidates.every((c) => c.category === 'corruptLyric'), true);
  assert.notEqual(onlyLyrics.confirmToken, preview.confirmToken);

  // 3) 缺令牌 / 错令牌 / 非法分类 / 非法类别类型：都拒绝，文件一个不少
  for (const bad of [
    { ...opts, dryRun: false },
    { ...opts, dryRun: false, confirmToken: 'deadbeef' },
    { ...opts, dryRun: false, confirmToken: onlyLyrics.confirmToken },
    { ...opts, dryRun: false, confirmToken: preview.confirmToken, categories: ['everything'] },
    { ...opts, dryRun: false, confirmToken: preview.confirmToken, categories: 'orphanBin' },
  ]) {
    const r = cleanupResidue(bad);
    assert.equal(r.ok, false);
    assert.equal(r.removed || 0, 0);
    assert.deepEqual(snapshotTree(cacheDir), beforeCache, `拒绝路径不得删除缓存：${JSON.stringify(bad.categories || bad.confirmToken)}`);
    assert.deepEqual(snapshotTree(coverDir), beforeCovers);
  }

  // 4) 令牌与当下候选不匹配：先预览，随后目录里多出一个残渣 → 旧令牌失效
  put(path.join(cacheDir, 'late.part'), 'late residue');
  const stale = cleanupResidue({ ...opts, dryRun: false, confirmToken: preview.confirmToken });
  assert.equal(stale.ok, false);
  assert.equal(stale.removed, 0);
  assert.equal(fs.existsSync(path.join(cacheDir, 'late.part')), true);
  fs.unlinkSync(path.join(cacheDir, 'late.part')); // 我们自己刚建的文件

  // 5) 正确令牌：只删候选；源音频、仍在使用的 part、正常缓存文件、索引、非封面文件保留
  const done = cleanupResidue({ ...opts, dryRun: false, confirmToken: preview.confirmToken });
  assert.equal(done.ok, true, JSON.stringify(done.failed));
  assert.equal(done.dryRun, false);
  assert.equal(done.count, 8);
  assert.equal(done.removed, 8);
  assert.deepEqual(done.failed, []);
  assert.ok(done.bytes > 0);
  for (const rel of ['active.part', 'good.bin', 'good.json', 'keep.bin', 'keep.json', 'index.json', 'nosha.bin']) {
    assert.equal(fs.existsSync(path.join(cacheDir, rel)), true, `${rel} 清理后应保留`);
  }
  for (const rel of ['keep.part', 'lostbin.json']) {
    assert.equal(fs.existsSync(path.join(cacheDir, rel)), false, `${rel} 应作为残渣被清理`);
  }
  assert.equal(fs.existsSync(path.join(cacheDir, 'lyrics', 'ok.json')), true);
  assert.equal(fs.existsSync(path.join(cacheDir, 'lyrics', 'bad.json')), false);
  assert.equal(fs.existsSync(path.join(cacheDir, 'lyrics', 'empty.json')), false);
  assert.equal(fs.existsSync(path.join(cacheDir, 'orphan.bin')), false);
  assert.equal(fs.existsSync(path.join(cacheDir, 'corrupt.json')), false);
  for (const n of [corruptCoverName, orphanCoverName]) assert.equal(fs.existsSync(path.join(coverDir, n)), false);
  assert.equal(fs.existsSync(path.join(coverDir, expectedCover)), true, '当前曲目仍在用的封面不能删');
  assert.equal(fs.existsSync(path.join(coverDir, 'README.txt')), true, '非 cover-* 文件绝不能碰');
  // 用户音频与所有曲目文件完全没被碰
  assert.deepEqual(snapshotTree(musicDir), beforeMusic);

  // 6) 已无候选时预览 count=0；执行也不是错误
  const again = cleanupResidue(opts);
  assert.equal(again.ok, true);
  assert.equal(again.count, 0);
  const done2 = cleanupResidue({ ...opts, dryRun: false, confirmToken: again.confirmToken });
  assert.equal(done2.ok, true);
  assert.equal(done2.removed, 0);
});

test('scanCleanup：CLEANUP_CATEGORIES 固定 8 类，未知目录/不存在文件不出候选', () => {
  assert.deepEqual([...CLEANUP_CATEGORIES], ['partialPart', 'corruptSidecar', 'orphanSidecar', 'orphanBin', 'corruptLyric', 'corruptIndex', 'corruptCover', 'orphanCover']);
  const r = scanCleanup({ cacheDir: path.join(root, 'nope'), coverDir: path.join(root, 'nope2'), tracks: [] });
  assert.equal(r.ok, true);
  assert.equal(r.candidates.length, 0);
  assert.match(r.confirmToken, /^[0-9a-f]{64}$/);
});

// ============================================================ Engine + commands 接线
test('MediaCache：落盘记录 sha256；bin 被外部删除后 get 清理幽灵索引与边车；resync 重新对齐磁盘', async () => {
  const { MediaCache } = require('../src/main/cache');
  const dir = path.join(root, 'cache-resilience');
  const cache = new MediaCache({ dir, log: () => {}, maxBytes: 1024 * 1024 * 1024 });
  const buf = mediaBuf('ID3', 8192);
  const oldFetch = global.fetch;
  global.fetch = async () => new Response(buf, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  try {
    const putRes = await cache.put('resilient', 'https://example.invalid/a', { name: '韧性', artist: '测试', source: 'local' });
    assert.equal(putRes.ok, true, JSON.stringify(putRes));
    assert.equal(putRes.size, buf.length);
    const sidecar = JSON.parse(fs.readFileSync(path.join(dir, 'resilient.json'), 'utf8'));
    const central = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
    assert.equal(sidecar.sha256, sha256(buf));
    assert.equal(central.items.find((m) => m.key === 'resilient').sha256, sha256(buf));
    assert.equal(cache.get('resilient').size, buf.length);

    // 外部清理了音频本体：get 不能继续返回坏路径，且不能把幽灵条目留在索引/边车里
    fs.unlinkSync(path.join(dir, 'resilient.bin'));
    assert.equal(cache.get('resilient'), null);
    assert.equal(cache.index.has('resilient'), false);
    assert.equal(fs.existsSync(path.join(dir, 'resilient.json')), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')).items.some((m) => m.key === 'resilient'), false);

    // 模拟外部工具补回一份有效音频+边车：用户确认清理残渣后 resync 要重新看见它
    put(path.join(dir, 'restored.bin'), buf);
    put(path.join(dir, 'restored.json'), JSON.stringify({ key: 'restored', size: buf.length, at: 1, sha256: sha256(buf) }));
    const re = cache.resync();
    assert.equal(re.ok, true);
    assert.equal(re.count, 1);
    assert.equal(cache.get('restored').size, buf.length);
  } finally {
    global.fetch = oldFetch;
  }
});

test('Engine.diagnoseLibrary / cleanupLibraryResidue + commands 路由：先诊断、预览、错令牌拒绝、确认后清理并重建索引', async () => {
  process.env.NEKOFM_DATA = path.join(tmpBase, 'nekofm-data-diag-test');
  fs.rmSync(process.env.NEKOFM_DATA, { recursive: true, force: true });
  const { Engine } = require('../src/main/engine');
  const { createCommandHandler } = require('../src/main/commands');
  const { DEFAULT_CONFIG, deepMerge } = require('../src/core/config');

  const ecRoot = path.join(root, 'engine');
  const ecCache = path.join(ecRoot, 'cache');
  const ecCovers = path.join(ecRoot, 'covers');
  const ecAudio = path.join(ecRoot, 'music', 'still-here.mp3');
  put(ecAudio, audioABytes);
  put(path.join(ecCache, 'orphan.bin'), orphanBuf);
  put(path.join(ecCache, 'keep.part'), partKeep);
  put(path.join(ecCache, 'lyrics', 'bad.json'), 'not json');

  const cfg = deepMerge(JSON.parse(JSON.stringify(DEFAULT_CONFIG)), {});
  const engine = new Engine({ config: cfg, log: () => {} });
  engine.cache.dir = ecCache;
  engine.cache._active = new Set();
  engine.local.coverDir = ecCovers;
  engine.local.tracks = [{ file: ecAudio, name: 'still-here' }];
  engine.local.issues = [{ kind: 'probe_failed', file: path.join(ecRoot, 'music', 'bad.mp3'), msg: 'Invalid data found' }];
  engine.local.scanned = true;
  const notes = [];
  engine.notify = (level, msg) => notes.push({ level, msg: String(msg) });
  const handler = createCommandHandler({ engine, saveConfig: () => {}, hooks: {} });

  const report = await handler({ action: 'diagnoseLibrary', deep: true });
  assert.equal(report.ok, true);
  assert.equal(report.readOnly, true);
  assert.equal(report.deep, true);
  assert.equal(typeof report.cache.enabled, 'boolean');
  assert.equal(report.cache.groups.orphanBin.count, 1);
  assert.equal(report.cache.groups.partialPart.count, 1);
  assert.equal(report.cache.groups.corruptLyric.count, 1);
  assert.equal(report.local.groups.probeFailed.count, 1);
  assert.equal(fs.existsSync(path.join(ecCache, 'orphan.bin')), true, 'diagnoseLibrary 只读');

  const preview = await handler({ action: 'cleanupLibraryResidue', categories: ['orphanBin', 'corruptLyric'] });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.count, 2);
  assert.equal(fs.existsSync(path.join(ecCache, 'orphan.bin')), true);
  // 不传 dryRun:false 时即使带令牌也只是预览，不删
  const previewWithToken = await handler({ action: 'cleanupLibraryResidue', categories: ['orphanBin', 'corruptLyric'], confirmToken: preview.confirmToken });
  assert.equal(previewWithToken.dryRun, true);
  assert.equal(previewWithToken.removed, undefined);
  assert.equal(fs.existsSync(path.join(ecCache, 'orphan.bin')), true);

  const denied = await handler({ action: 'cleanupLibraryResidue', dryRun: false, confirmToken: 'wrong', categories: ['orphanBin', 'corruptLyric'] });
  assert.equal(denied.ok, false);
  assert.equal(fs.existsSync(path.join(ecCache, 'orphan.bin')), true);
  const wrongScope = await handler({ action: 'cleanupLibraryResidue', dryRun: false, categories: ['partialPart'], confirmToken: preview.confirmToken });
  assert.equal(wrongScope.ok, false, '带的是其他分类集合的令牌，必须拒绝');
  assert.equal(fs.existsSync(path.join(ecCache, 'orphan.bin')), true);

  const done = await handler({ action: 'cleanupLibraryResidue', dryRun: false, categories: ['orphanBin', 'corruptLyric'], confirmToken: preview.confirmToken });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.resyncError, undefined);
  assert.equal(done.removed, 2);
  assert.equal(fs.existsSync(path.join(ecCache, 'orphan.bin')), false);
  assert.equal(fs.existsSync(path.join(ecCache, 'lyrics', 'bad.json')), false);
  assert.equal(fs.existsSync(path.join(ecCache, 'keep.part')), true, '未选中的残渣分类保留');
  assert.equal(fs.existsSync(ecAudio), true, '用户音频保留');
  assert.equal(fs.existsSync(path.join(ecCache, 'index.json')), true, '清完之后重建缓存索引');
  assert.ok(notes.some((n) => /缓存\/本地库清理/.test(n.msg)));
});
