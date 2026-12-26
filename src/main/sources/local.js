/**
 * 本地音乐源
 * ===========
 * 只依赖系统 ffmpeg/ffprobe（用户机器已装 FFmpeg 9.0.2）。
 *   - scan()    递归扫描目录，读时长/标题/艺术家
 *   - lyrics()  歌词优先级：同名 .lrc 文件 → 内嵌 USLT/LYRICS 标签
 *               （.lrc 是别人写的，编码按 BOM/UTF-8/GB18030 自动识别，见 core/text-file.js）
 *
 * 扫描结果带缓存（按 mtime），避免每次启动全盘重扫。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const { readTextFile } = require('../../core/text-file');

const AUDIO_EXT = new Set(['.mp3', '.flac', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.wma', '.ape', '.mp4']);
const LRC_EXT = new Set(['.lrc']);
const META_INDEX_VERSION = 1;
const COVER_EXTS = ['.jpg', '.png', '.webp', '.gif', '.bmp'];

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      resolve({ ok: !err, out: stdout || '', err: err ? String(err.message) : '' });
    });
  });
}

/** 二进制输出版（抽内嵌封面用；普通 run 把 stdout 当 utf8 会毁掉图片字节） */
function runBuffer(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer', windowsHide: true }, (err, stdout) => {
      resolve({ ok: !err, out: stdout || Buffer.alloc(0), err: err ? String(err.message) : '' });
    });
  });
}

/** 标签值规范化：去 NUL、去首尾空白；数组值用 ` / ` 连接（ffprobe 少数多值标签） */
function cleanTagValue(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(cleanTagValue).filter(Boolean).join(' / ');
  return String(v).replace(/\u0000/g, '').trim();
}

/** 在 tags 对象里按候选键（大小写不敏感）取第一个非空标签 */
function pickTag(tags, keys) {
  if (!tags || typeof tags !== 'object') return '';
  const lower = new Map();
  for (const [k, v] of Object.entries(tags)) {
    const kk = String(k).toLowerCase();
    const val = cleanTagValue(v);
    if (val && !lower.has(kk)) lower.set(kk, val);
  }
  for (const k of keys) {
    const v = lower.get(k);
    if (v) return v;
  }
  return '';
}

function toNumber(v) {
  const n = Number.parseFloat(String(v == null ? '' : v).replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 解析 ffprobe JSON（纯函数，不碰磁盘/进程，便于 node:test 直接喂样例）。
 * 保留旧版 track 的全部字段；新增字段只在有标签/流信息时填真值，缺失就诚实地给空/0。
 * `metaSource` / `missingFields` 说明哪些字段来自内嵌标签、哪些用了回退、哪些缺失。
 */
function parseProbeResult(json, file) {
  if (!json || typeof json !== 'object') return null;
  const fmt = json.format || json.format_format || {};
  let tags = fmt.tags || fmt.format_tags || {};
  const streams = Array.isArray(json.streams) ? json.streams : [];
  const audio = streams.find((s) => s && s.codec_type === 'audio') || {};
  // 有些容器把标签放在音频流上（format 没有）—— format 优先，流标签兜底
  if (!tags || !Object.keys(tags).length) tags = audio.tags || audio.stream_tags || tags || {};
  const streamTags = audio.tags || audio.stream_tags || {};
  const pick = (keys) => pickTag(tags, keys) || pickTag(streamTags, keys);

  const titleTag = pick(['title']);
  const artistTag = pick(['artist']);
  const albumTag = pick(['album']);
  const base = path.basename(file, path.extname(file));
  const title = titleTag || base;
  const hasEmbeddedCover = streams.some((s) => s && s.codec_type === 'video'
    && s.disposition && (Number(s.disposition.attached_pic) === 1 || s.disposition.attached_pic === true));
  const fields = {
    albumArtist: pick(['album_artist', 'albumartist', 'album artist']),
    genre: pick(['genre']),
    year: pick(['year', 'date', 'original_year', 'originaldate']),
    track: pick(['track', 'tracknumber', 'track_number']),
    disc: pick(['disc', 'discnumber', 'disc_number']),
    composer: pick(['composer']),
    comment: pick(['comment', 'description']),
  };
  const missingFields = [];
  if (!titleTag) missingFields.push('title');
  if (!artistTag) missingFields.push('artist');
  if (!albumTag) missingFields.push('album');
  for (const k of Object.keys(fields)) if (!fields[k]) missingFields.push(k);
  return {
    source: 'local',
    id: file,
    file,
    name: title,
    title,
    artists: artistTag ? [artistTag] : [],
    artistText: artistTag || '未知艺术家',
    album: albumTag || '',
    duration: toNumber(fmt.duration) || toNumber(audio.duration) || 0,
    ...fields,
    bitrate: Math.round(toNumber(fmt.bit_rate) || toNumber(audio.bit_rate) || 0),
    sampleRate: Math.round(toNumber(audio.sample_rate) || 0),
    channels: Math.round(toNumber(audio.channels) || 0),
    codec: cleanTagValue(audio.codec_name) || cleanTagValue(fmt.format_name),
    hasEmbeddedCover,
    metaSource: {
      title: titleTag ? 'tags' : 'filename',
      artist: artistTag ? 'tags' : 'fallback',
      album: albumTag ? 'tags' : 'missing',
    },
    missingFields,
  };
}

/** ffprobe 参数：format + 音频流 + 两处 tags（不再只读 format 的 3 个标签） */
function probeArgs(file) {
  return [
    '-v', 'error', '-show_entries',
    'format=duration,format_name,bit_rate:format_tags:stream=index,codec_type,codec_name,sample_rate,channels,channel_layout,bit_rate,duration:stream_tags:stream_disposition=attached_pic',
    '-of', 'json', file,
  ];
}

/** 按真实字节魔数识别图片；返回 {ext, mime} 或 null（不信任扩展名） */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: '.png', mime: 'image/png' };
  if (buf.length >= 6) {
    const sig = buf.toString('latin1', 0, 6);
    if (sig === 'GIF87a' || sig === 'GIF89a') return { ext: '.gif', mime: 'image/gif' };
  }
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return { ext: '.webp', mime: 'image/webp' };
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return { ext: '.bmp', mime: 'image/bmp' };
  return null;
}

/** 封面缓存基名：路径哈希 + 文件戳（size + mtimeMs），替换同名文件后不会命中旧图 */
function coverCacheBase(file, st) {
  if (!file || !st) return '';
  const pathHash = crypto.createHash('sha1').update(String(file)).digest('hex').slice(0, 16);
  const contentSig = crypto.createHash('sha1').update(`${file}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 12);
  return `cover-${pathHash}-${contentSig}`;
}

class LocalLibrary {
  /**
   * @param {{dirs?:string[], ffprobe?:string, ffmpeg?:string, cacheFile?:string, log?:Function}} opts
   */
  constructor(opts = {}) {
    this.dirs = (opts.dirs || []).filter(Boolean);
    this.ffprobe = opts.ffprobe || 'ffprobe';
    this.ffmpeg = opts.ffmpeg || 'ffmpeg';
    this.cacheFile = opts.cacheFile || null;
    this.coverDir = opts.coverDir || null; // 内嵌封面抽取后的缓存目录
    this.log = opts.log || (() => {});
    this.tracks = [];
    this.index = new Map(); // 小写文件名/标题 → track
    /** 是否至少完成过一次扫描（用于区分“曲库为空”与“还没扫描”，避免误判封面为孤儿） */
    this.scanned = false;
    this._coverCache = new Map(); // 音频绝对路径 → 封面绝对路径
    this._coverCacheMeta = new Map(); // 音频绝对路径 → 文件戳（size:mtimeMs），用于失效
    /** 扫描/探测问题（只读诊断读取；不再静默吞掉失败） */
    this.issues = [];
    /** ffprobe 元数据索引（派生数据，落盘在 data/index/local-library.json，不在 config.json） */
    this._metaLoaded = false;
    this._metaDirty = false;
    this._metaIndex = { version: META_INDEX_VERSION, entries: {} };
    /**
     * 用户用「打开文件」显式加进来的散装文件（不在任何曲库目录里）。
     * 单独记着有两个用处：
     *   1) 重新扫描目录时不能把它们冲掉
     *   2) 流媒体接口的**白名单**要放行它们（否则自己打开的文件反而播不了）
     */
    this.extraFiles = new Set();
    /**
     * 散装文件那几张**侧车封面**（`歌名.jpg` / `folder.jpg`）。
     *
     * 白名单是按**路径**逐条放行的，放行了 `歌.mp3` 并不等于放行同目录的
     * `folder.jpg` —— 结果就是散装文件的封面请求被自己的服务端 403 挡掉，
     * 控制台那一列全是"拒绝越界的封面请求"，歌也没有图（实测踩到）。
     * 这里只登记**我们自己认定过的**那几张（coverFileFor 查出来的），不是整个目录。
     */
    this.extraCovers = new Set();
  }

  /**
   * 把某个文件重新登记进流媒体白名单（幂等）。
   *
   * 为什么需要：`extraFiles` 只在**内存**里 —— 「打开文件」放行的散装文件一重启
   * 就忘了；而「已保存播放列表」是**落盘**的。于是重开程序后从列表里点那首本地歌，
   * 文件已不在白名单里，`/stream/local` 直接 403，播放核心只报一句没头没脑的
   * "The element has no supported sources."（2026-09-27 用户报障）。
   * 取流前把曲目自己的文件登记回来，这条路才闭合。
   *
   * 只认「存在 + 是文件 + 音频后缀」：白名单本意是挡住"随便一个路径都读"，
   * 而这里登记的是**引擎自己正在播的曲目**（路径来自曲目对象，是用户自己挑过的
   * 文件），不是外部请求塞进来的路径。
   *
   * @returns {boolean} 是否可读（false = 文件没了 / 不是音频，调用方应据此报错）
   */
  admitFile(file) {
    if (!file) return false;
    try {
      if (!AUDIO_EXT.has(path.extname(file).toLowerCase())) return false;
      if (!fs.statSync(file).isFile()) return false;
    } catch { return false; } // 不存在 / 无权限
    this.extraFiles.add(file);
    return true;
  }

  // ---------------------------------------------------------------- 扫描
  async scan({ force = false } = {}) {
    if (!force && this.tracks.length) return this.tracks;
    this.issues = [];
    const files = [];
    const seen = new Set();
    for (const dir of this.dirs) this._walk(dir, files, 0, seen);
    this.log(`[local] 发现 ${files.length} 个音频文件`);

    const out = [];
    for (const file of files) {
      const r = await this._probeWithIssue(file, { force });
      if (r) out.push(r.song);
    }
    out.sort((a, b) => a.title.localeCompare(b.title, 'zh'));

    // 保留用户用「打开文件」加进来的散装文件（它们不在任何扫描目录里，
    // 重扫时如果直接覆盖 tracks 就会被冲掉）。
    for (const p of this.extraFiles) {
      if (out.some((t) => t.file === p)) continue;
      if (!fs.existsSync(p)) { this.extraFiles.delete(p); continue; }
      const r = await this._probeWithIssue(p, { force });
      if (r) { r.song.openedAdhoc = true; out.push(r.song); }
    }
    out.sort((a, b) => a.title.localeCompare(b.title, 'zh'));

    this.tracks = out;
    this._reindex();
    this._saveMetaIndex();
    this.scanned = true;
    return out;
  }

  _addIssue(kind, data = {}) {
    if (this.issues.length >= 1000) return;
    this.issues.push({ kind, at: new Date().toISOString(), ...data });
  }

  _walk(dir, acc, depth = 0, seen = null) {
    if (depth > 8) {
      this._addIssue('scan_skipped', { path: dir, msg: '目录层级超过 8 层，已跳过' });
      return;
    }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
      this._addIssue('unreadable_dir', { path: dir, msg: e.code || e.message });
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) this._walk(full, acc, depth + 1, seen);
      else if (AUDIO_EXT.has(path.extname(e.name).toLowerCase())) {
        // 重叠目录根（D:\Music 与 D:\Music\Sub）会让同一个文件被走两次：按规范化路径去重
        if (seen) {
          const k = this._metaKey(full);
          if (seen.has(k)) continue;
          seen.add(k);
        }
        acc.push(full);
      }
    }
  }

  _metaKey(file) {
    const abs = path.resolve(file);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  }

  _loadMetaIndex() {
    if (this._metaLoaded) return;
    this._metaLoaded = true;
    if (!this.cacheFile) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (j && j.version === META_INDEX_VERSION && j.entries && typeof j.entries === 'object') {
        this._metaIndex = { version: META_INDEX_VERSION, entries: j.entries };
      }
    } catch (e) {
      // 索引不存在是首次扫描的正常情况；存在但坏了就记一笔并重建，不阻止扫描
      if (e && e.code !== 'ENOENT') this._addIssue('metadata_index_unreadable', { path: this.cacheFile, msg: e.code || e.message });
    }
  }

  _saveMetaIndex() {
    if (!this.cacheFile || !this._metaDirty) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: META_INDEX_VERSION, savedAt: new Date().toISOString(), entries: this._metaIndex.entries }));
      fs.renameSync(tmp, this.cacheFile);
      this._metaDirty = false;
    } catch (e) {
      this.log(`[local] 写元数据索引失败（不影响本次扫描）：${e.message}`);
    }
  }

  async probe(file, opts = {}) {
    const r = await this._probeWithIssue(file, opts);
    this._saveMetaIndex();
    return r ? r.song : null;
  }

  /**
   * 探测一首歌：mtime+size 与索引一致 → 直接复用（不启 ffprobe）；force/变更 → 重探。
   * 失败不再静默：写进 this.issues，scan 后 tracks 里没有它但诊断能报出原因。
   */
  async _probeWithIssue(file, { force = false } = {}) {
    this._loadMetaIndex();
    let st;
    try {
      st = fs.statSync(file);
      if (!st.isFile()) {
        this._addIssue('probe_failed', { file, msg: '不是常规文件' });
        return null;
      }
    } catch (e) {
      this._addIssue('probe_failed', { file, msg: `无法读取文件信息：${e.code || e.message}` });
      return null;
    }
    const key = this._metaKey(file);
    const rec = this._metaIndex.entries[key];
    if (!force && rec && rec.song && rec.size === st.size && rec.mtimeMs === st.mtimeMs) {
      return { song: { ...rec.song, file, id: file }, fromCache: true };
    }
    const r = await run(this.ffprobe, probeArgs(file), 20000);
    if (!r.ok) {
      const missing = /ENOENT|not recognized|不是内部或外部命令|找不到/i.test(r.err || '');
      this._addIssue(missing ? 'ffprobe_missing' : 'probe_failed', {
        file, msg: missing ? '找不到 ffprobe（请检查是否安装/在 PATH 中）' : (r.err || 'ffprobe 失败').slice(0, 300),
      });
      if (rec) { delete this._metaIndex.entries[key]; this._metaDirty = true; }
      return null;
    }
    let j;
    try { j = JSON.parse(r.out); } catch {
      this._addIssue('probe_failed', { file, msg: 'ffprobe 输出不是合法 JSON' });
      if (rec) { delete this._metaIndex.entries[key]; this._metaDirty = true; }
      return null;
    }
    const song = parseProbeResult(j, file);
    if (!song) {
      this._addIssue('probe_failed', { file, msg: 'ffprobe 没有返回可解析的 format' });
      if (rec) { delete this._metaIndex.entries[key]; this._metaDirty = true; }
      return null;
    }
    this._metaIndex.entries[key] = { mtimeMs: st.mtimeMs, size: st.size, probedAt: new Date().toISOString(), song: JSON.parse(JSON.stringify(song)) };
    this._metaDirty = true;
    return { song, fromCache: false };
  }


  /** 关键词搜索（文件名/标题/艺术家，忽略大小写与空格） */
  search(keyword, limit = 20) {
    const k = String(keyword || '').toLowerCase().replace(/\s+/g, '');
    if (!k) return [];
    return this.tracks
      .filter((t) => (t.title + t.artistText + path.basename(t.file)).toLowerCase().replace(/\s+/g, '').includes(k))
      .slice(0, limit);
  }

  // ---------------------------------------------------------------- 歌词
  /**
   * 找同名旁车歌词文件（大小写不敏感地找一遍）。
   *
   * 命名约定**只写在这一处**：读（`lyrics`）与删（`dropSidecarLyrics`）必须认
   * 同一批文件，各写一遍迟早走样。
   *   · <base>.lrc          标准歌词（兼容其它播放器）—— **首选**
   *   · <base>.karaoke.lrc  旧版逐字文件：逐字显示已下线，但**仍读它**，
   *     兼容以前落过盘的歌（它的正文与标准版一致，只是多了行内时间戳）
   *   · <base>.trans.lrc    翻译
   * @returns {{lrcPath:string|null, karaokePath:string|null, transPath:string|null}}
   */
  _sidecarPaths(file) {
    const dir = path.dirname(file);
    const base = path.basename(file, path.extname(file));
    const out = { lrcPath: null, karaokePath: null, transPath: null };
    try {
      for (const e of fs.readdirSync(dir)) {
        const ext = path.extname(e).toLowerCase();
        if (!LRC_EXT.has(ext)) continue;
        const stem = path.basename(e, path.extname(e)).toLowerCase();
        if (stem === base.toLowerCase()) out.lrcPath = path.join(dir, e);
        else if (stem === (base + '.karaoke').toLowerCase()) out.karaokePath = path.join(dir, e);
        else if (stem === (base + '.trans').toLowerCase()) out.transPath = path.join(dir, e);
      }
    } catch { /* 目录不可读 */ }
    return out;
  }

  /**
   * 取本地歌词。返回 {lrc, tlyric, source}。
   * 顺序：同名 .lrc → .trans.lrc 翻译 → 内嵌标签
   *
   * **读 .lrc 必须走 readTextFile（不要直接 readFileSync(..., 'utf8')）**：
   * 这些文件不是我们写的，很多是 GBK/GB2312 或 UTF-16LE 的老文件，
   * 按 UTF-8 硬读会得到满屏乱码（见 core/text-file.js 里的实测数据）。
   */
  async lyrics(file) {
    const { lrcPath, karaokePath, transPath } = this._sidecarPaths(file);

    if (lrcPath || karaokePath) {
      // 现在逐字不渲染了，所以**标准版优先**（内容一样，还省一次内联时间戳解析）；
      // 只有旧的逐字文件存在、标准版缺失时才用它兜底
      const main = lrcPath || karaokePath;
      const lrc = readTextFile(main);
      const tlyric = transPath ? readTextFile(transPath) : '';
      return { ok: true, lrc, tlyric, romalrc: '', yrc: '', source: 'sidecar' };
    }

    // 2) 内嵌标签兜底（下面继续）
    return this._lyricsEmbedded(file);
  }

  /**
   * 把匹配到的歌词写到歌曲文件旁边（旁车文件）。
   *
   * 这是最可靠的一条歌词来源：不联网、不受限流影响，歌搬到哪歌词跟哪。
   * 写**两个**文件（都**只在不存在时**创建，绝不覆盖用户自己放的歌词）：
   *   <base>.lrc        标准 LRC —— 给任何播放器都能用
   *   <base>.trans.lrc  翻译     —— 有翻译时才写
   *
   * 2026-09-26：**不再写 `<base>.karaoke.lrc`**（增强型/逐字版）——
   * 逐字染色显示已下线，那份文件再没人读；少写一个文件＝少一份目录噪音，
   * 也少一次磁盘写入。老的 .karaoke.lrc 仍然**照常读取**（向后兼容），
   * 所以以前落过盘的歌不受影响。
   *
   * 2026-11-13：加 `overwrite`（只有「手动配词」会传）。
   * 默认仍然是"绝不覆盖"——那是**自动匹配**该有的保守；而用户明确挑了一个
   * `.lrc` 说"用这份"时，跳过就等于什么都没发生。覆盖前把原文件留一份
   * `<name>.lrc.bak`（已存在就不再覆盖备份，免得把更早的版本冲掉）。
   *
   * @param {{enabled?:boolean, overwrite?:boolean}} [opts]
   * @returns {{ok:boolean, written?:string[], skipped?:string[], msg?:string}}
   */
  saveLyrics(file, timeline, { enabled = true, overwrite = false } = {}) {
    if (!enabled) return { ok: true, written: [], skipped: [], msg: 'disabled' };
    if (!file || !timeline || !(timeline.lines || []).length) return { ok: false, msg: '没有可保存的歌词' };
    const dir = path.dirname(file);
    const base = path.basename(file, path.extname(file));
    const { timelineToLrc, timelineToTransLrc } = require('../../core/lyrics/lrc');

    const targets = [];
    const text = timelineToLrc(timeline, { enhanced: false });
    if (text) targets.push([path.join(dir, `${base}.lrc`), text, '标准歌词']);
    const trans = timelineToTransLrc(timeline);
    if (trans) targets.push([path.join(dir, `${base}.trans.lrc`), trans, '翻译']);

    const written = [];
    const skipped = [];
    for (const [p, content, what] of targets) {
      try {
        if (fs.existsSync(p)) {
          if (!overwrite) { skipped.push(p); continue; }  // 默认绝不覆盖已有歌词
          // 手动覆盖：先留一份 .bak。**已经存在就不动它** —— 那是上一次覆盖前的原件，
          // 覆盖掉等于把"用户原本那份"永久丢了。
          const bak = p + '.bak';
          if (!fs.existsSync(bak)) { fs.copyFileSync(p, bak); this.log(`[local] 原歌词已备份：${path.basename(bak)}`); }
        }
        fs.writeFileSync(p, content, 'utf8');
        written.push(p);
        this.log(`[local] 已写入${what}：${path.basename(p)}`);
      } catch (e) {
        // 常见于只读目录 / 需要管理员权限的目录（比如某些盘符根下）
        return { ok: false, written, skipped, msg: `${path.dirname(p)} 不可写：${e.message}` };
      }
    }
    return { ok: true, written, skipped };
  }

  /**
   * 删掉这首歌的**旁车歌词文件**（`<base>.lrc` / `<base>.trans.lrc`）。
   *
   * 只在用户明确说"这份歌词是错的，删掉"时调用（`engine.lyricAutoBan`）
   * —— 也就是控制台歌词条上的「歌词配错 ✕」。
   *
   * ⚠️ **这里删的可能是用户自己放的歌词**：`saveLyrics` 从不覆盖已有文件，
   * 所以磁盘上无法区分"我们匹配写入的"和"用户从别处拷来的"。
   * "本地曲一并删掉"是用户在 2026-10-16 明确选的取舍。
   * 旧版 `<base>.karaoke.lrc` **不删**（超出用户确认的范围），
   * 它会被只读不删地留在原地 —— 但拉黑之后 `lyrics()` 根本不会被调用。
   *
   * @returns {{ok:boolean, removed:string[], errors:Array<{path:string,msg:string}>, kept:string[], msg?:string}}
   */
  dropSidecarLyrics(file) {
    const out = { ok: true, removed: [], errors: [], kept: [] };
    if (!file) { out.ok = false; out.msg = '没有文件路径'; return out; }
    const { lrcPath, transPath, karaokePath } = this._sidecarPaths(file);
    if (karaokePath) out.kept.push(karaokePath);
    for (const p of [lrcPath, transPath]) {
      if (!p) continue;
      try {
        fs.unlinkSync(p);
        out.removed.push(p);
        this.log(`[local] 已删除旁车歌词：${path.basename(p)}`);
      } catch (e) {
        out.ok = false;
        out.errors.push({ path: p, msg: e.message });
      }
    }
    return out;
  }

  /** 内嵌标签（ffmpeg 的 ffmetadata 会把 lyrics/unsyncedlyrics 打出来） */
  async _lyricsEmbedded(file) {
    const r = await run(this.ffmpeg, ['-v', 'error', '-i', file, '-f', 'ffmetadata', '-']);
    if (r.ok && r.out) {
      const grab = (keys) => {
        for (const line of r.out.split('\n')) {
          const eq = line.indexOf('=');
          if (eq < 0) continue;
          const k = line.slice(0, eq).trim().toLowerCase();
          if (keys.includes(k)) return line.slice(eq + 1).replace(/\\n/g, '\n').replace(/\\([=;#\\])/g, '$1');
        }
        return '';
      };
      const lrc = grab(['lyrics', 'unsyncedlyrics', 'unsynced lyrics', 'syncedlyrics']);
      if (lrc) return { ok: true, lrc, tlyric: '', romalrc: '', yrc: '', source: 'embedded' };
    }

    return { ok: false, lrc: '', tlyric: '', romalrc: '', yrc: '', source: 'none' };
  }

  // ---------------------------------------------------------------- 临时打开单个文件
  /**
   * 把用户用「打开文件」选中的散装音频加进曲库（不影响目录配置）。
   * @param {string[]} paths 绝对路径
   * @returns {Promise<{added:object[], skipped:string[]}>}
   */
  async addFiles(paths = []) {
    const added = [];
    const skipped = [];
    for (const p of paths) {
      if (!p || !fs.existsSync(p)) { skipped.push(p); continue; }
      if (!AUDIO_EXT.has(path.extname(p).toLowerCase())) { skipped.push(p); continue; }
      const already = this.tracks.find((t) => t.file === p);
      if (already) { this.extraFiles.add(p); added.push(already); continue; }
      const t = await this.probe(p);
      if (!t) { skipped.push(p); continue; }
      t.openedAdhoc = true; // 标记来源，便于 UI 区分
      this.tracks.push(t);
      this.tracks.sort((a, b) => a.title.localeCompare(b.title, 'zh'));
      this._reindex();
      this.extraFiles.add(p);
      added.push(t);
    }
    this._saveMetaIndex();
    if (added.length) this.log(`[local] 已加入 ${added.length} 个本地文件`);
    return { added, skipped };
  }

  /** 重建索引（新增/删除后调用） */
  _reindex() {
    this.index = new Map();
    for (const t of this.tracks) {
      this.index.set(t.file.toLowerCase(), t);
      this.index.set(t.title.toLowerCase(), t);
      this.index.set(path.basename(t.file, path.extname(t.file)).toLowerCase(), t);
    }
  }

  /** 流媒体白名单：曲库目录 + 用户显式打开的文件 + 侧车封面 + 封面缓存目录 */
  streamAllowList() {
    return [...this.dirs, ...this.extraFiles, ...this.extraCovers, this.coverDir].filter(Boolean);
  }

  // ---------------------------------------------------------------- 封面
  /**
   * 找本地曲目的封面。顺序：
   *   1) 同名图片（`歌名.jpg` / `歌名.png`）—— 最直观
   *   2) 同目录的 `cover.*` / `folder.*` / `front.*` —— 专辑目录惯例
   *   3) 音频文件内嵌封面（ID3 APIC / FLAC PICTURE）—— 用 ffmpeg 抽出来缓存
   *
   * 抽出来的封面写到 `coverDir` 并缓存，避免每次播放都重新解一遍。
   * 同步返回（只在内存里查表），实际抽取由 prepareCover() 异步完成。
   */
  coverFileFor(file) {
    if (!file) return null;
    const st = this._coverStamp(file);
    if (!st) return null;
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (this._coverCache.has(file)) {
      const hit = this._coverCache.get(file);
      if (this._coverCacheMeta.get(file) === stamp && hit && fs.existsSync(hit)) return hit;
      // 源文件被替换 / 侧车被删：旧命中作废，重新解析
      this._coverCache.delete(file);
      this._coverCacheMeta.delete(file);
    }
    const found = this._findSidecarCover(file);
    if (found) {
      this._coverCache.set(file, found);
      this._coverCacheMeta.set(file, stamp);
      // 侧车封面也要进白名单（见 extraCovers 的注释：封面接口与音频接口同一份白名单）
      this.extraCovers.add(found);
      return found;
    }
    const embedded = this._cachedEmbeddedCover(file, st);
    if (embedded) {
      this._coverCache.set(file, embedded);
      this._coverCacheMeta.set(file, stamp);
      return embedded;
    }
    return null;
  }

  _coverStamp(file) {
    try {
      const st = fs.statSync(file);
      return st.isFile() ? st : null;
    } catch { return null; }
  }

  _cachedEmbeddedCover(file, st) {
    if (!this.coverDir || !st) return null;
    const base = coverCacheBase(file, st);
    for (const ext of COVER_EXTS) {
      const cand = path.join(this.coverDir, base + ext);
      try { if (fs.statSync(cand).isFile() && fs.statSync(cand).size > 0) return cand; } catch { /* 下一扩展名 */ }
    }
    return null;
  }

  _findSidecarCover(file) {
    const dir = path.dirname(file);
    const base = path.basename(file, path.extname(file));
    const exts = ['.jpg', '.jpeg', '.png', '.webp'];
    // 1) 同名图片
    for (const e of exts) {
      for (const cand of [path.join(dir, base + e), path.join(dir, base + e.toUpperCase())]) {
        if (fs.existsSync(cand)) return cand;
      }
    }
    // 2) 目录惯例
    for (const n of ['cover', 'folder', 'front', 'album', 'AlbumArt']) {
      for (const e of exts) {
        const cand = path.join(dir, n + e);
        if (fs.existsSync(cand)) return cand;
      }
    }
    return null;
  }

  /**
   * 异步准备封面：侧车图片直接用；否则尝试从音频里抽内嵌封面并缓存。
   * @returns {Promise<string|null>} 可直接给 <img src> 用的本地绝对路径
   */
  async prepareCover(file) {
    const cachedHit = this.coverFileFor(file);
    if (cachedHit) return cachedHit;
    const st = this._coverStamp(file);
    if (!st || !this.coverDir) return null;
    try {
      fs.mkdirSync(this.coverDir, { recursive: true });
    } catch { return null; }

    // 输出到 stdout 再按魔数嗅探，不把嵌入的任意字节当成 .jpg 落地；只取首帧。
    const r = await runBuffer(this.ffmpeg, [
      '-v', 'error', '-i', file, '-an', '-map', '0:v:0', '-frames:v', '1',
      '-c:v', 'copy', '-f', 'image2pipe', 'pipe:1',
    ], 20000);
    const kind = r.ok ? sniffImage(r.out) : null;
    // 只信魔数：纯色小封面（如单色 PNG）压缩后可能只有几百字节，不能按体积武断丢弃。
    if (!kind || !r.out || r.out.length < 8) return null;
    const now = this._coverStamp(file);
    // 抽取期间源文件被替换：丢弃这次结果，下一次调用按新指纹重新抽
    if (!now || now.size !== st.size || now.mtimeMs !== st.mtimeMs) return null;
    const stamp = `${st.size}:${st.mtimeMs}`;
    const cached = path.join(this.coverDir, `${coverCacheBase(file, st)}${kind.ext}`);
    const tmp = `${cached}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, r.out);
      fs.renameSync(tmp, cached);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      return null;
    }
    this._coverCache.set(file, cached);
    this._coverCacheMeta.set(file, stamp);
    this.log('[local] 已抽取内嵌封面:', path.basename(cached));
    return cached;
  }

  /** 兼容旧调用：返回当前源文件指纹对应的内嵌封面缓存路径（不保证已存在）。 */
  _embeddedCoverPath(file) {
    const st = this._coverStamp(file);
    if (!st || !this.coverDir) return '';
    return path.join(this.coverDir, `${coverCacheBase(file, st)}.jpg`);
  }
}

module.exports = { LocalLibrary, AUDIO_EXT, COVER_EXTS, parseProbeResult, probeArgs, sniffImage, coverCacheBase };
