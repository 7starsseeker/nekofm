'use strict';

/**
 * 本地音乐元数据整理（Wave1）测试：纯解析/指纹函数不依赖外部工具；
 * 真实 ffprobe/ffmpeg 集成生成临时音频，验证标签补全、索引缓存失效、内嵌封面抽取与失效。
 * 不依赖 Electron / 网络。机器上没有 ffmpeg/ffprobe 时集成用例跳过（纯用例始终运行）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  LocalLibrary, parseProbeResult, probeArgs, sniffImage, coverCacheBase,
} = require('../src/main/sources/local');

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((bin) => {
  const r = spawnSync(bin, ['-version'], { windowsHide: true });
  return !r.error && r.status === 0;
});

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ---------------------------------------------------------------- 纯函数
test('parseProbeResult：保留旧字段并读取扩展标签、流参数与封面标记', () => {
  const json = {
    format: {
      duration: '215.432', bit_rate: '320000', format_name: 'mp3',
      tags: {
        title: '夜曲', artist: '周杰伦', album: '十一月的萧邦', date: '2005-11-01',
        genre: 'Pop', album_artist: '周杰伦', track: '1/12', disc: '1',
        composer: '林迈可', comment: '注\u0000', lyrics: 'ignored',
      },
    },
    streams: [
      { codec_type: 'audio', codec_name: 'mp3', sample_rate: '44100', channels: '2', bit_rate: '320000', duration: '215.4' },
      { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
    ],
  };
  const s = parseProbeResult(json, 'D:\\Music\\fallback.mp3');
  assert.equal(s.source, 'local');
  assert.equal(s.id, 'D:\\Music\\fallback.mp3');
  assert.equal(s.file, 'D:\\Music\\fallback.mp3');
  assert.equal(s.name, '夜曲');
  assert.equal(s.title, '夜曲');
  assert.deepEqual(s.artists, ['周杰伦']);
  assert.equal(s.artistText, '周杰伦');
  assert.equal(s.album, '十一月的萧邦');
  assert.equal(s.duration, 215.432);
  assert.equal(s.albumArtist, '周杰伦');
  assert.equal(s.genre, 'Pop');
  assert.equal(s.year, '2005-11-01');
  assert.equal(s.track, '1/12');
  assert.equal(s.disc, '1');
  assert.equal(s.composer, '林迈可');
  assert.equal(s.comment, '注');
  assert.equal(s.bitrate, 320000);
  assert.equal(s.sampleRate, 44100);
  assert.equal(s.channels, 2);
  assert.equal(s.codec, 'mp3');
  assert.equal(s.hasEmbeddedCover, true);
  assert.deepEqual(s.metaSource, { title: 'tags', artist: 'tags', album: 'tags' });
  assert.deepEqual(s.missingFields, []);
});

test('parseProbeResult：缺失字段诚实标注；format 无标签时用音频流标签兜底；标题回退文件名', () => {
  const s = parseProbeResult({
    format: { duration: '3.5', format_name: 'flac', tags: {} },
    streams: [
      { codec_type: 'audio', codec_name: 'flac', sample_rate: '48000', channels: '2', tags: { ARTIST: '流标签艺术家', Album: 'Stream Album', TRACKNUMBER: '2' } },
    ],
  }, '/lib/未命名.flac');
  assert.equal(s.title, '未命名');
  assert.equal(s.name, '未命名');
  assert.deepEqual(s.artists, ['流标签艺术家']);
  assert.equal(s.artistText, '流标签艺术家');
  assert.equal(s.album, 'Stream Album');
  assert.equal(s.track, '2');
  assert.equal(s.duration, 3.5);
  assert.equal(s.bitrate, 0);
  assert.equal(s.sampleRate, 48000);
  assert.equal(s.channels, 2);
  assert.equal(s.codec, 'flac');
  assert.equal(s.hasEmbeddedCover, false);
  assert.equal(s.albumArtist, '');
  assert.equal(s.genre, '');
  assert.equal(s.year, '');
  assert.equal(s.disc, '');
  assert.equal(s.composer, '');
  assert.equal(s.comment, '');
  assert.deepEqual(s.missingFields, ['title', 'albumArtist', 'genre', 'year', 'disc', 'composer', 'comment']);
  assert.deepEqual(s.metaSource, { title: 'filename', artist: 'tags', album: 'tags' });
  assert.equal(parseProbeResult(null, 'x'), null);
  assert.equal(parseProbeResult({}, 'x.y').title, 'x');
});

test('probeArgs 同时请求 format/stream 标签与 attached_pic 标记', () => {
  const args = probeArgs('D:\\m\\a b.mp3');
  assert.equal(args[args.length - 1], 'D:\\m\\a b.mp3');
  const entries = args[args.indexOf('-show_entries') + 1];
  for (const part of ['format_tags', 'stream_tags', 'stream_disposition=attached_pic', 'codec_type', 'sample_rate', 'channels']) {
    assert.ok(entries.includes(part), `show_entries 缺少 ${part}`);
  }
  assert.deepEqual(args.slice(args.indexOf('-of'), args.indexOf('-of') + 2), ['-of', 'json']);
});

test('sniffImage 按魔数识别且拒绝文本；coverCacheBase 随路径/大小/mtime 改变', () => {
  assert.deepEqual(sniffImage(PNG_SIG), { ext: '.png', mime: 'image/png' });
  assert.deepEqual(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), { ext: '.jpg', mime: 'image/jpeg' });
  assert.equal(sniffImage(Buffer.from('GIF89a......', 'latin1')).ext, '.gif');
  assert.equal(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')).ext, '.webp');
  assert.equal(sniffImage(Buffer.from('BM......', 'latin1')).ext, '.bmp');
  assert.equal(sniffImage(Buffer.from('<html>not an image</html>')), null);
  assert.equal(sniffImage('not a buffer'), null);
  const a = coverCacheBase('D:\\m\\a.mp3', { size: 10, mtimeMs: 111 });
  assert.match(a, /^cover-[0-9a-f]{16}-[0-9a-f]{12}$/);
  assert.equal(a, coverCacheBase('D:\\m\\a.mp3', { size: 10, mtimeMs: 111 }));
  assert.notEqual(a, coverCacheBase('D:\\m\\b.mp3', { size: 10, mtimeMs: 111 }));
  assert.notEqual(a, coverCacheBase('D:\\m\\a.mp3', { size: 11, mtimeMs: 111 }));
  assert.notEqual(a, coverCacheBase('D:\\m\\a.mp3', { size: 10, mtimeMs: 112 }));
});

// ---------------------------------------------------------------- ffmpeg 集成
// 永远落在系统临时目录：即使运行器没传 TEMP/TMP，也不能把相对 undefined 路径写进仓库。
const tmpBase = process.env.TEMP || process.env.TMP
  || (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Local', 'Temp') : os.tmpdir());
fs.mkdirSync(tmpBase, { recursive: true });
const tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'nekofm-meta-'));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 忽略 */ } });

function runFf(bin, args) {
  const r = spawnSync(bin, args, { windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.error, undefined, `${bin} 启动失败: ${r.error && r.error.message}`);
  assert.equal(r.status, 0, `${bin} 失败(${r.status}): ${String(r.stderr || '').slice(0, 500)}`);
  return r;
}

let movieSeq = 0;
function makeMovie(outDir, { title, artist, album = '测试专辑', coverColor = 'red', coverPng, dur = 1.2 } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `movie-${++movieSeq}-${Date.now()}.mp3`);
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${dur}`,
    '-i', coverPng, '-map', '0:a', '-map', '1:v', '-ac', '2',
    '-c:a', 'libmp3lame', '-b:a', '128k', '-c:v', 'png', '-id3v2_version', '3',
    '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)',
    '-metadata', `title=${title}`, '-metadata', `artist=${artist}`, '-metadata', `album=${album}`,
    '-metadata', 'date=2024-05-06', '-metadata', 'genre=测试流派', '-metadata', 'track=3/9',
    '-metadata', 'disc=1/2', '-metadata', 'album_artist=专辑艺术家', '-metadata', 'composer=作曲人',
    '-metadata', 'comment=备注', '-disposition:v', 'attached_pic', out];
  runFf('ffmpeg', args);
  return out;
}

test('本地库：扫描提取扩展标签、元数据索引复用/失效、损坏与缺 ffprobe 记入 issues', { skip: !hasFfmpeg && '需要本机 ffmpeg/ffprobe' }, async () => {
  const root = path.join(tmpRoot, 'scan');
  const libDir = path.join(root, 'lib');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(libDir, { recursive: true });
  const art = path.join(root, 'art.png');
  fs.mkdirSync(root, { recursive: true });
  runFf('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=96x64', '-frames:v', '1', art]);
  const mp3 = makeMovie(libDir, { title: '夜色 TEST', artist: '测试歌手', coverPng: art });
  const originalBytes = fs.readFileSync(mp3);
  const originalMtime = fs.statSync(mp3).mtimeMs;

  const opts = { dirs: [libDir], cacheFile: path.join(dataDir, 'local-library.json'), coverDir: path.join(root, 'covers'), log: () => {} };
  const local = new LocalLibrary(opts);
  await local.scan();
  assert.equal(local.scanned, true);
  assert.equal(local.tracks.length, 1);
  assert.deepEqual(local.issues, []);
  const s = local.tracks[0];
  assert.equal(s.source, 'local');
  assert.equal(s.file, mp3);
  assert.equal(s.title, '夜色 TEST');
  assert.equal(s.artistText, '测试歌手');
  assert.equal(s.album, '测试专辑');
  assert.equal(s.year, '2024-05-06');
  assert.equal(s.genre, '测试流派');
  assert.equal(s.track, '3/9');
  assert.equal(s.disc, '1/2');
  assert.equal(s.albumArtist, '专辑艺术家');
  assert.equal(s.composer, '作曲人');
  assert.equal(s.comment, '备注');
  assert.ok(s.duration > 1 && s.duration < 2);
  assert.equal(s.codec, 'mp3');
  assert.equal(s.sampleRate, 44100);
  assert.equal(s.channels, 2);
  assert.ok(s.bitrate >= 64000);
  assert.equal(s.hasEmbeddedCover, true);
  assert.deepEqual(s.missingFields, []);
  // 只读取源文件：扫描不改动音频字节/mtime
  assert.ok(fs.readFileSync(mp3).equals(originalBytes));
  assert.equal(fs.statSync(mp3).mtimeMs, originalMtime);
  const idx = JSON.parse(fs.readFileSync(opts.cacheFile, 'utf8'));
  assert.equal(idx.version, 1);
  assert.equal(Object.keys(idx.entries).length, 1);

  // 新实例：加载落盘索引，同 size+mtime 直接复用（fromCache=true，不启动 ffprobe）
  const local2 = new LocalLibrary(opts);
  const hit = await local2._probeWithIssue(mp3);
  assert.equal(hit.fromCache, true);
  assert.equal(hit.song.title, '夜色 TEST');
  assert.equal(hit.song.albumArtist, '专辑艺术家');
  assert.deepEqual(hit.song, s);

  // 文件被同名替换（size 改大 + mtime 变化）→ 缓存失效重探，得到新标签
  const replacement = makeMovie(path.join(root, 'replacement'), { title: '换过的标题', artist: '新歌手', coverColor: 'blue', coverPng: art, dur: 2.4 });
  const repBuf = fs.readFileSync(replacement);
  fs.writeFileSync(mp3, repBuf);
  const bumped = new Date(Date.now() + 5000);
  fs.utimesSync(mp3, bumped, bumped);
  const fresh = await local2._probeWithIssue(mp3);
  assert.equal(fresh.fromCache, false);
  assert.equal(fresh.song.title, '换过的标题');
  assert.equal(fresh.song.artistText, '新歌手');
  await local2.scan();
  assert.equal(local2.tracks.length, 1);
  assert.equal(local2.tracks[0].title, '换过的标题');

  // 损坏音频：不静默消失，记 probe_failed 并保留说明
  const broken = path.join(libDir, 'broken.mp3');
  fs.writeFileSync(broken, Buffer.from('this is definitely not an mp3 file'));
  await local2.scan({ force: true });
  assert.equal(local2.tracks.length, 1);
  assert.equal(local2.tracks[0].title, '换过的标题');
  const pf = local2.issues.find((x) => x.kind === 'probe_failed' && x.file === broken);
  assert.ok(pf, '损坏文件应产生 probe_failed issue');
  assert.ok(typeof pf.msg === 'string' && pf.msg.length > 0);

  // 缺 ffprobe：结构化 issue，不抛异常
  const localNoTool = new LocalLibrary({ ...opts, cacheFile: path.join(root, 'data2', 'idx.json'), ffprobe: 'nekofm-no-such-ffprobe-xyz' });
  await localNoTool.scan();
  assert.equal(localNoTool.tracks.length, 0);
  const missingIssue = localNoTool.issues.find((x) => x.kind === 'ffprobe_missing');
  assert.ok(missingIssue, '缺 ffprobe 应产生 ffprobe_missing issue');
  assert.match(missingIssue.msg, /ffprobe/);
});

test('内嵌封面：从音频抽出并按魔数落地，源文件不修改，替换后旧缓存失效', { skip: !hasFfmpeg && '需要本机 ffmpeg/ffprobe' }, async () => {
  const root = path.join(tmpRoot, 'cover');
  const libDir = path.join(root, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  const red = path.join(root, 'red.png');
  const blue = path.join(root, 'blue.png');
  runFf('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=160x120', '-frames:v', '1', red]);
  runFf('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x120', '-frames:v', '1', blue]);
  const mp3 = makeMovie(libDir, { title: '封面测试', artist: '歌手', coverPng: red });
  const beforeBytes = fs.readFileSync(mp3);
  const beforeMtime = fs.statSync(mp3).mtimeMs;
  const local = new LocalLibrary({ dirs: [libDir], coverDir: path.join(root, 'covers'), cacheFile: path.join(root, 'idx.json'), log: () => {} });
  await local.scan();
  assert.equal(local.tracks[0].hasEmbeddedCover, true);
  assert.equal(local.coverFileFor(mp3), null, '抽封面之前还没有可用的内嵌缓存');

  const cover1 = await local.prepareCover(mp3);
  assert.ok(cover1 && fs.existsSync(cover1));
  assert.equal(path.extname(cover1), '.png');
  assert.ok(path.dirname(cover1) === path.join(root, 'covers'));
  assert.ok(path.basename(cover1).startsWith(coverCacheBase(mp3, fs.statSync(mp3))));
  const bytes1 = fs.readFileSync(cover1);
  assert.deepEqual(sniffImage(bytes1), { ext: '.png', mime: 'image/png' });
  assert.ok(bytes1.length > 8);
  assert.equal(local.coverFileFor(mp3), cover1);
  // 再调用直接命中缓存，不重复抽
  assert.equal(await local.prepareCover(mp3), cover1);
  // 源音频完全没被改动
  assert.ok(fs.readFileSync(mp3).equals(beforeBytes));
  assert.equal(fs.statSync(mp3).mtimeMs, beforeMtime);
  // 兼容旧调用：新基名 + .jpg（这里的 .jpg 仅是按旧命名的占位，不保证存在）
  assert.match(local._embeddedCoverPath(mp3), /cover-[0-9a-f]+-[0-9a-f]+\.jpg$/);

  // 用不同内容/不同封面替换同名文件（mtime 变化）→ 旧命中作废，重新抽出另一张图到新基名
  const other = makeMovie(path.join(root, 'other'), { title: '第二版', artist: '歌手', coverPng: blue });
  const otherBytes = fs.readFileSync(other);
  fs.writeFileSync(mp3, otherBytes);
  const bump = new Date(Date.now() + 5000);
  fs.utimesSync(mp3, bump, bump);
  assert.equal(local.coverFileFor(mp3), null, '替换后旧指纹的封面不能再命中');
  const cover2 = await local.prepareCover(mp3);
  assert.ok(cover2 && fs.existsSync(cover2));
  assert.notEqual(cover2, cover1, '新内容应落到新基名而不是覆盖/复用旧图');
  const bytes2 = fs.readFileSync(cover2);
  assert.deepEqual(sniffImage(bytes2), { ext: '.png', mime: 'image/png' });
  assert.ok(!bytes2.equals(bytes1), '抽出的应是替换后的蓝色封面');
  assert.equal(local.coverFileFor(mp3), cover2);
});
