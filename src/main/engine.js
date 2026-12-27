/**
 * Engine —— 一切的中枢
 * ======================
 * 把「弹幕 → 指令 → 搜索 → 队列 → 音源解析 → 播放器 → 歌词时间轴 → SSE 叠加层」
 * 串成一条可观测的流水线。本身不做 IO 细节，网络都在各 client 里，播放交给播放器窗口。
 *
 * 关键设计：**播放进度由播放器窗口回调，Engine 只做中转与广播**，
 * 这样歌词同步的时基就是 `<audio>.currentTime`（精确），
 * 而不是 Windows SMTC（实测很多播放器只在播放/暂停时推时间轴，会漂移）。
 */
'use strict';

const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { configPath } = require('../core/config');
const { NeteaseClient, repairNeteaseCover } = require('../core/netease/client');
const { KugouClient } = require('../core/kugou/client');
const { BiliApi } = require('../core/bilibili/api');
const { biliFetch, WbiSigner } = require('../core/bilibili/wbi');
const { DanmakuClient } = require('../core/bilibili/danmaku');
const { OpenLiveClient } = require('../core/bilibili/open-live');
const { SongQueue, dedupeKey: dedupeKeyOf } = require('../core/queue');
const userPlaylists = require('./user-playlists');
const playlistSync = require('./playlist-sync');
const { Blacklist } = require('../core/blacklist');
const { parseCommand, PRIVILEGED } = require('../core/commands');
const { buildTimeline } = require('../core/lyrics/lrc');
const { LocalLibrary } = require('./sources/local');
const { MediaCache } = require('./cache');
const libraryDiagnostics = require('./library-diagnostics');
const { BILI_UA } = require('./server');
const { DEMO_REQUESTER } = require('../core/demo');

/** 数据目录（配置/缓存/封面都在这，跟着程序走） */
const dataDir = () => (process.env.NEKOFM_DATA || configPath().dir);

/**
 * 把"看着像歌词、格式却不是 LRC"的输入掰成 `[mm:ss.xxx]` 行。
 *
 * 为什么需要（2026-11-13 用户实测）：拿导出的 `.txt` 去配词，行首是
 * `[00:01,550 - 00:03,267] 正文 ｜ 译文` —— 逗号小数 + 时间区间，不是 LRC 的
 * `[mm:ss.xx]`。`parseLrc` 一行都认不出，"选了文件却什么都没发生"。
 * 换成 SRT（`00:00:01,550 --> 00:00:03,267`）同理。
 *
 * 认得三种输入：
 *   1. SRT 块：时间行 + 若干文本行（第一行原文，其余并成译文）
 *   2. `[起 - 止]` 区间行：逗号或点做小数都行，`｜` / `|` 之后算译文
 *   3. 已经是 LRC → 原样返回（一个字都不动，免得把自动匹配那条路带歪）
 *
 * @param {string} raw 原始文件内容
 * @returns {{lrc: string, tlyric: string}}
 */
function coerceLyricText(raw) {
  const src = String(raw == null ? '' : raw).replace(/^\uFEFF/, '');
  /** 秒 → `[mm:ss.xxx]` */
  const stamp = (n) => {
    const mm = Math.floor(n / 60);
    const ss = n - mm * 60;
    return `[${String(mm).padStart(2, '0')}:${ss.toFixed(3).padStart(6, '0')}]`;
  };

  // 1) SRT
  if (/^\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/m.test(src)) {
    const main = [];
    const trans = [];
    for (const block of src.split(/\r?\n\s*\r?\n/)) {
      const ls = block.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      if (!ls.length) continue;
      const head = /^\d+$/.test(ls[0]) ? 1 : 0;          // 序号行有没有都行
      const tm = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->/.exec(ls[head] || '');
      if (!tm) continue;
      const body = ls.slice(head + 1);
      if (!body.length) continue;
      const t = stamp((Number(tm[1]) * 3600) + (Number(tm[2]) * 60) + Number(tm[3]) + Number(`0.${tm[4]}`));
      main.push(t + body[0]);
      if (body.length > 1) trans.push(t + body.slice(1).join(' '));
    }
    if (main.length) return { lrc: main.join('\n'), tlyric: trans.join('\n') };
  }

  // 2) `[起 - 止]` 区间行
  if (/^\s*\[\d{1,2}:\d{2}[,.]\d{1,3}\s*[-–~]\s*\d{1,2}:\d{2}[,.]\d{1,3}\]/m.test(src)) {
    const main = [];
    const trans = [];
    for (const line of src.split(/\r?\n/)) {
      const m = /^\s*\[(\d{1,2}):(\d{2})[,.](\d{1,3})[^\]]*\]\s*(.*)$/.exec(line);
      if (!m) continue;
      const body = m[4].split(/\s*[｜|]\s*/);
      if (!body[0] || !body[0].trim()) continue;
      const t = stamp((Number(m[1]) * 60) + Number(m[2]) + Number(`0.${m[3]}`));
      main.push(t + body[0].trim());
      if (body.length > 1) trans.push(t + body.slice(1).join(' ').trim());
    }
    if (main.length) return { lrc: main.join('\n'), tlyric: trans.join('\n') };
  }

  return { lrc: src, tlyric: '' };
}

/**
 * 解析缓存根目录。
 * 配置里留空 → `<程序目录>/data/cache`（**绝不默认写系统盘**）。
 * 填了绝对路径 → 用用户的（比如放到大盘上：D:/NekoFM/cache）。
 * 环境变量 NEKOFM_CACHE 优先级最高，方便临时切盘排查。
 */
function resolveCacheDir(config) {
  const fromEnv = process.env.NEKOFM_CACHE;
  const fromCfg = config && config.cache && config.cache.dir;
  const dir = (fromEnv || fromCfg || '').trim();
  return dir ? path.resolve(dir) : path.join(dataDir(), 'cache');
}

/**
 * 标题相似度（二元组 Dice 系数），用来卡住"网易云模糊搜索配错歌词"。
 * 实测：本地文件叫「示例曲目2」时，网易云也能返回一首不相干的歌 + 55 行歌词 ——
 * **配错歌词比没有歌词更糟**，所以要按标题相似度设一道闸。
 */
function titleSimilarity(a, b) {
  const clean = (s) => String(s || '')
    .toLowerCase()
    .replace(/[\s\-_()[\]{}【】（）,.，。!！?？'"“”‘’·:：;；|/\\]+/g, '');
  const x = clean(a);
  const y = clean(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  // 包含关系要**直接接受**：歌名被完整包含在另一方里是很强的证据。
  // 典型场景：B站视频标题「陈奕迅x《双城之战》主题曲《孤勇者》」里含「孤勇者」，
  // 按长度占比打折会被误杀（踩过），所以包含关系给到 ≥0.75。
  // 但要挡住"单字歌名被任意长标题命中"：短边至少 2 个字才算数。
  if (x.includes(y) || y.includes(x)) {
    const short = Math.min(x.length, y.length);
    const long = Math.max(x.length, y.length);
    if (short >= 2) return Math.max(TITLE_MATCH_MIN + 0.15, 0.7 + 0.3 * (short / long));
  }
  if (x.length < 2 || y.length < 2) return 0;
  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  };
  const gx = grams(x);
  const gy = grams(y);
  let hit = 0;
  for (const [g, n] of gx) if (gy.has(g)) hit += Math.min(n, gy.get(g));
  return (2 * hit) / (x.length - 1 + y.length - 1);
}

/** 标题相似度低于此值时，认为"匹配错了"，宁可不给歌词 */
const TITLE_MATCH_MIN = 0.6;

/**
 * 判「酷狗这个账号有没有会员权益」用的样本曲：薛之谦《演员》。
 *
 * 为什么会存在这么个常量：酷狗没有免密的会员查询接口，唯一可靠的信号是
 * "拿一首确定要付费的歌去取流，看它给不给地址"。这首歌在 2026-11-12 实测
 * `pay_type=3 / privilege=10 / error=需要付费`（免费账号取不到地址），
 * 而翻唱、Live 版都是免费曲，不会误判成"能放"。
 *
 * 风险与取舍：这条曲目若某天下架/转免费，探测会从 yes 掉到 unknown，
 * 那时跨源挑歌退回"按登录态"的老规则 —— 不会把没会员的账号当成有会员。
 */
const KUGOU_VIP_SAMPLE = 'D174CBA0884A80F5F8BCE2E513E34AC7';

/**
 * 标题的"朴素键"：去掉版本标注（括号内容、feat. 之后）与所有标点空白。
 *
 * 只用于回答一个问题：**两个源里的这两条，是不是"同一首歌"**。
 * 与 `titleSimilarity` 的分工不一样 —— 那个打分要在"不相似"里筛掉配错的，
 * 所以括号里的「Live」也算文本；这个要的是"《孤勇者》和《孤勇者 (DJ Bo版)》
 * 是同一首的两种版本"，所以版本标注必须丢掉。
 *
 * 实测（2026-11-12，双源点歌）：酷狗对「孤勇者」的前几条是
 * 「孤勇者 (DJ Bo版)」「孤勇者 (网友改编)」，标题键去掉括号后都等于「孤勇者」，
 * 于是被判成"两边都有" —— 这正是我们要的：**同一首歌的不同版本**，
 * 该由"哪个源能放全曲"来决定，而不是让 DJ 版在相似度上输给原唱。
 */
function titleKey(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[（(【\[].{0,40}?[）)】\]]/g, '')
    .replace(/\s+(feat|ft)\.?\s+.*$/i, '')
    .replace(/[\s\-_()[\]{}【】（）,.，。!！?？'"“”‘’·:：;；|/\\]+/g, '');
}

/**
 * 把一段文字压成「小写 + 标点当空格」的朴素串，供**按词比对**用。
 *
 * 和 `titleKey` 的区别：那个去掉一切分隔符（判"是不是同一首歌"），
 * 这个保留空格（判"关键词里的每一段能不能在歌名+歌手里找到"）。
 * `HOYO-MiX` → `hoyo mix`，于是关键词里的 `hoyo` 才命中得了。
 */
function plainText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\-_()[\]{}【】（）,.，。!！?？'"“”‘’·:：;；|/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 关键词按词打分，**区分命中位置**（`_scoreSong` 的分段命中内核）。
 *
 * 三档权重：
 *   1.2 —— 落在**歌手**里。「这首歌是谁唱的」比「歌名里出现过这个词」强：
 *          搜「无中生有 HOYO」时，原曲的 HOYO-MiX 在歌手位，是硬证据。
 *   1.0 —— 落在**歌名主体**里（括号外的部分）。
 *   0.6 —— 只落在**括号里**。括号里通常是 `(cover：HOYO-Mix)`、`(Live)`、
 *          `(伴奏)` 这类版本/署名标注，是"翻唱自谁"而不是"谁唱的"，
 *          和歌手同权会让搬运版骑到原曲头上（用户截图里就是这样）。
 *
 * 返回 `0.5..1.0`；关键词不足两段（「晴天」这种纯歌名）返回 `null`，
 * 交给调用方原有的整串判断，避免把单字/单词关键词的打分也搅进去。
 */
function tokenScore(kw, name, artist) {
  const toks = plainText(kw).split(' ').filter((x) => x.length >= 2);
  if (toks.length < 2) return null;
  const titleAll = plainText(name);
  const titleCore = plainText(String(name || '').replace(/[（(【\[].{0,40}?[）)】\]]/g, ' '));
  const a = plainText(artist);
  let sum = 0;
  for (const t of toks) {
    if (a.includes(t)) sum += 1.2;
    else if (titleCore.includes(t)) sum += 1.0;
    else if (titleAll.includes(t)) sum += 0.6;
  }
  return 0.5 + 0.5 * (sum / (1.2 * toks.length));
}

/**
 * 「没有人声的同一首」类版本标注，`_scoreSong` 里给它们轻微降权。
 *
 * 只收**明确表示"不是原唱人声版"**的词：伴奏 / 伴唱 / 纯音乐 / instrumental /
 * karaoke / off vocal。`(Live)`、`(remix)`、`(cover：…)` 不在这里 —— 那些
 * 有的用户就是要，而 cover 已经由 `tokenScore` 的括号权重管着了，
 * 再叠一层会变成"谁翻唱谁判死刑"，越权替用户做决定。
 */
const VERSION_MARK = /伴奏|伴唱|纯音乐|instrumental|karaoke|off\s?vocal/i;

/** 音源显示名（信息栏的角标用） */
const SOURCE_LABEL = {
  netease: '网易云',
  kugou: '酷狗',
  local: '本地',
  bilibili: 'B站视频',
};

/**
 * **系统身份**：队列项的 `uid` 落在这里，说明它**不是真人点播**的
 * （闲时歌单、已保存歌单、历史回退、本地打开、整单导入）。
 *
 * 用来回答"现在放的是**观众点的歌**吗"（→ 直播中能不能自由选曲），
 * 见 `playingOrdered`。**抢占**的判据不是它，而是 `playingFromQueue`
 * ——那段规则见 `_preemptForOrder()` 的注释。
 */
const SYSTEM_UID = new Set(['idle', 'saved', 'history', 'playlist', 'local', '']);

/** 这个 uid 是不是"真人点播"来的（不是歌单/回填塞进来的） */
const isOrderedUid = (uid) => !SYSTEM_UID.has(String(uid != null ? uid : ''));
/** 这条队列项是不是"真人点播"来的 */
const isOrderedItem = (item) => isOrderedUid(item && item.uid);

class Engine extends EventEmitter {
  /**
   * @param {{config:object, log?:Function, logEvent?:Function, browser?:object, biliBrowser?:object, biliChannel?:object}} opts
   */
  constructor({ config, log = () => {}, logEvent = null, browser = null, biliBrowser = null, biliChannel = null }) {
    super();
    this.config = config;
    this.log = log;
    /**
     * 结构化事件通道：`logEvent(level, text)` 直接把**级别**交给日志总线。
     * 没有它的时候 notify 只能 `this.log('[warn] …')` —— 级别被拼进正文，
     * 日志窗口拿到的全是没有级别的灰字，出问题时只能一行行读（这正是用户说的"辨识度不够"）。
     * 不传（headless / 测试）就回落到旧行为，行为不变。
     */
    this.logEvent = logEvent;
    this.browser = browser || null; // 网易云「浏览器急兑」通道（Electron 注入；headless 为 null）
    // B站登录态通道：只用来把账号登进去换 cookie（字幕接口需要登录态）
    this.biliBrowser = biliBrowser || null;
    /** 弹幕通道（外部浏览器 + CDP）。为什么不用 Electron 自己的窗口见 browser-channel.js */
    this.biliChannel = biliChannel || null;
    /** 当前若走官方开放平台通道，这里指向那个 client（否则 null）；界面靠它禁用房间号输入 */
    this.openLive = null;
    /** 连接序号：只认最后一次 connectDanmaku（防止启动时的自动连接覆盖用户的手动切换） */
    this._connSeq = 0;

    this.netease = new NeteaseClient({ cookie: config.netease.cookie, log, browser });
    /**
     * 旧浏览器通道曾把网易云封面写成 `p1.music.126.net/<纯数字>/<同一串数字>.jpg`。
     * 那串数字是错误取到的占位图 ID，不能靠哈希反推；只能按歌曲 ID 走详情接口校正。
     * 校正结果落盘到 data/index/cover-fixes.json（键为歌曲 ID），所有已收录 / 歌单视图共用；
     * 启动时先读缓存，只有缓存里没有的 ID 才请求详情接口。
     */
    this._coverFixFile = path.join(dataDir(), 'index', 'cover-fixes.json');
    this._coverFixes = this._loadCoverFixes();
    /**
     * 酷狗通道（2026-11-12 加）。
     * 只做"免费曲可播"这一层：**没有登录态**，所以 VIP 曲会在取流时明确报
     * 「需要付费（pay_type=3）」而不是放一段试听 —— 实测酷狗对 VIP 曲
     * 直接不给 `url`，不存在"看起来成功其实是片段"的陷阱。
     */
    this.kugou = new KugouClient({
      timeout: (config.kugou && config.kugou.timeout) || 8000,
      cookie: (config.kugou && config.kugou.cookie) || '',
      log,
    });
    /** 各源会员权益的探测结果（`_vipOf` 填，登录/登出时清空） */
    this._vipCache = null;
    this.bili = new BiliApi({ cookie: config.bilibili.cookie, logger: log });
    this.local = new LocalLibrary({
      dirs: config.local.dirs,
      log,
      // 内嵌封面抽取后的缓存目录，跟着数据目录走（不写系统盘）
      coverDir: path.join(dataDir(), 'covers'),
      // ffprobe 元数据派生索引（mtime+size 失效）；不是配置，不进 config.json
      cacheFile: path.join(dataDir(), 'index', 'local-library.json'),
    });

    this.queue = new SongQueue({
      ...config.queue,
      privileged: new Set((config.queue.privilegedUids || []).map(String)),
      log,
    });

    // 黑名单 / 审核规则：配置里来的，改动后由上层持久化
    this.blacklist = new Blacklist({
      enabled: !!(config.blacklist && config.blacklist.enabled),
      rules: (config.blacklist && config.blacklist.rules) || [],
      log,
    });

    this.danmaku = null;
    /**
     * 主播身份（房间房主）—— 判定"主播特权"用。
     * uid 来自房间信息（三个通道都会给：room_init / 开放平台 anchor.uid），
     * 昵称由主播的第一条弹幕补上（房间信息里没有昵称），用于 uid 对不上时的兜底。
     * 详见 `_isAnchorUser`。
     */
    this.anchorUid = 0;
    this.anchorName = '';

    // 在线媒体缓存：在线放过的歌落盘，下次直接读本地
    this.cache = new MediaCache({
      // 缓存根目录：配置留空就用 `<程序目录>/data/cache`（跟程序走，不写系统盘）。
      // 用户也可以改成大盘上的绝对路径，音频/封面/歌词都在这个目录下面。
      dir: resolveCacheDir(config),
      enabled: !!(config.cache && config.cache.enabled !== false),
      maxBytes: ((config.cache && config.cache.maxMB) || 2048) * 1024 * 1024,
      maxFileBytes: ((config.cache && config.cache.maxFileMB) || 120) * 1024 * 1024,
      log,
    });
    this.cache.init();

    // 播放行为
    this.playMode = (config.playback && config.playback.mode) || 'order';
    /**
     * 静音状态：统一放 `player` 段（与 volume / deviceId 同段）。
     *
     * 历史上它读写的是 `playback.muted` —— 那是"**播放行为**"段（放播放模式 mode 的），
     * 而且**改完从不落盘**，重启就丢。音量那边更彻底：构造时读了 `player.volume`，
     * 但 `setVolume` 从来不写回配置，等于完全没记忆
     * （用户报告"播放器音量每次启动都重置到 100%"）。
     * 现在两处都写回 `player.*`，落盘交给命令层（音量高频 → 防抖，2026-09-26 修）。
     */
    this.muted = !!this.config.player.muted;
    /** 播放历史（供「上一首」与「列表循环」用），最多 100 条 */
    /**
     * **用户可见的「已播放」——只记录"从点歌队列里播过的歌"**（2026-09-26 按用户要求改）。
     *
     * 为什么：在「已保存播放列表」里直接播的歌属于"自己放给自己听"，
     * 不该混进点歌记录 —— 否则「已播放」变成一锅粥，也没法回答
     * "这场直播别人点了哪些歌"。
     *
     * 判别依据是**从哪播的**，不是"这首歌是什么"：
     * 同一首歌在队列里播就记录，在已保存歌单里播就不记录。
     */
    this.history = [];
    /**
     * **全部播过的曲目**（队列 + 闲时/已保存歌单都算）。
     *
     * 与 `history` 分开是必须的：`history` 只给用户看（已播放列表），
     * 而闲时歌单的「近期不重复」(`avoidRecent`) 需要看到**所有**刚放过的歌 ——
     * 否则刚在已保存歌单里放过的那首，下一轮马上又会被抽到。
     */
    this.recentPlayed = [];
    /** 闲时歌单的内存游标（顺序播放时用） */
    this._idlePool = null;
    this._idleCursor = 0;
    /** 当前是否在播闲时歌单（UI 上要能看出来） */
    this.playingIdle = false;
    /**
     * **现在放的这首是不是从点歌队列里取出来播的**（2026-09-27 加）。
     *
     * 这条规则的一切判据都靠它 —— "有人点歌时要不要立刻让位给点歌队列"：
     * 不是在放队列里的歌就让位（闲时歌单 / 已保存歌单 / 手动打开的本地文件…）。
     * `playingIdle` 描述不了这件事：主播把整份歌单排进队列再放出来时它是 false，
     * 于是"歌单在放、点歌却不切"（用户实测报过）。
     */
    this.playingFromQueue = false;
    /**
     * 而且那条队列项**是真人点播的**（观众 / 控制台点的）。
     * 只在"直播中能不能自由选曲"里用：正在播观众点的歌时拦住手动选曲
     * （点歌优先），播别的（含主播自己排进队列的歌单曲）就放行。
     */
    this.playingOrdered = false;
    /**
     * 用户在**解析直链期间**按了暂停的意图（2026-09-26 加）。
     * loading 时 audio 还指着上一首的源，直接 pause 只能停到旧的；load() 完成
     * 时会看这个标志改发 startPaused，否则用户的暂停会被自动播放吞掉。
     */
    this._pausePending = false;
    /** playSaved 调用序号（连点时"最新一次赢"，只用于诊断） */
    this._playSavedSeq = 0;
    /** 批量缓存（cachePrefetch）的运行状态与进度 */
    this._prefetching = false;
    this._prefetchDone = 0;
    this._prefetchTotal = 0;
    /**
     * **下一首预载**（2026-09-26 加，思路来自 AIMP）。
     *
     * AIMP 有个开关叫 "Pre-load next track while current is playing"
     * （Preferences > Sound output）；Android Media3 也有官方的 PreloadManager。
     * 这是播放器的通行做法：**当前歌在放的时候，就把下一首的直链和歌词先取好**。
     * 好处是按「下一首 / 切歌」时几乎不需要联网 —— 真正做到"本地控制立刻响应"。
     *
     * 键是 dedupeKey，值 `{stream, lyrics, at}`；命中即用，用完删除（直链会过期）。
     */
    this._preload = new Map();
    this._preloading = false;
    /** 直播状态：下播时把当前列表存成「已保存播放列表」，开播时它当闲时歌单 */
    this.streaming = false;
    /** 弹幕房间的开播状态（0=未开播 1=直播中 2=轮播）；null=还没连/不知道 */
    this.roomLiveStatus = null;
    // 闲时配置迁移：旧版 {source:'saved'|'local'|'favorites'|'netease', playlistId}
    // → 新模型 {enabled, scope:'all_collected'|'playlists', playlistIds, avoidRecent, shuffle}。
    // 旧 source/playlistId 一律迁移为 all_collected（旧的 netease playlistId 不回退错误）。
    this.config.idle = this._migrateIdleConfig(this.config.idle);
    // 用户歌单存储（与 savedPlaylist / 旧 config.playlists 完全独立）
    userPlaylists.ensureList(this.config);
    /**
     * 老配置里的歌词主题迁移（2026-09-26）。
     *
     * 「逐字卡拉OK」和「桌面歌词风」两个主题已下线（用户定：只留单行滚动 / 双语）。
     * 但存盘里可能还是旧值 —— 不纠正的话 `data-theme` 会挂着一个**没有任何
     * CSS 规则**的值（看着像样式坏了），而且下拉框也选不中、保存时会写成空值。
     * 映射到最接近的一项：karaoke→scroll（纯原文 + 当前行高亮）、
     * desktop→dual（它本来就是带翻译的）。
     */
    const THEME_MIGRATE = { karaoke: 'scroll', desktop: 'dual' };
    const THEMES = ['scroll', 'dual'];
    /**
     * 各主题的显示预设（与 control.js 的 THEME_PRESETS、下拉框标签保持一致）。
     * 迁移时套用它，否则会出现"主题叫单行滚动、却还挂着翻译行"这种自相矛盾的状态。
     */
    const THEME_PRESET = {
      scroll: { showTranslation: false },
      dual: { showTranslation: true },
    };
    if (this.config.overlay) {
      const t = this.config.overlay.theme;
      const to = THEME_MIGRATE[t] || t;
      const target = THEMES.includes(to) ? to : 'scroll';
      if (target !== t) {
        // **只在真的发生了迁移时**才套预设 —— 主题本来合法就不要动用户的开关
        this.config.overlay.theme = target;
        const p = THEME_PRESET[target];
        if (p) this.config.overlay.showTranslation = p.showTranslation;
        // 逐字染色已下线（2026-09-26）→ 顺手把这个字段从老配置里删干净
        delete this.config.overlay.showKaraoke;
        // showRoma 是用户自己的偏好，迁移时不动
        this.log(`[engine] 歌词主题「${t}」已下线 → 迁移为「${target}」并套用它的显示预设`);
      } else {
        this.config.overlay.theme = target;
      }
    }
    /** 闲时歌单的播放序列与游标 —— 有了它，"上一首"才能确定地回到同一首 */
    this._idleSeq = null;
    this._idleIdx = -1;
    this._idleSeqSig = null;
    /**
     * 直播中闲时歌单实际播放过的歌曲栈（最后一项是当前曲）：
     *   · 随机模式：每次现抽，从最近 avoidRecent 首里排除已播曲目（X 首内不重复）
     *   · 顺序模式：从当前曲在歌单里的位置往后走，末尾回到开头
     *   · 单曲循环：停在当前曲
     * 待播卡片展示的仍是歌单原顺序的完整范围，不把这份内部栈当展示列表。
     * 上一首按栈回退，随机/顺序下都能确定地回到刚才那首。
     */
    this._idleDrawn = [];
    /** 直播闲时当前曲被移出列表后，下一首应从它原来的后一位接上 */
    this._idleAfterRemovalKey = null;
    /** 刚从直播闲时切到非直播后，不再让旧闲时池继续顶替已收录手动播放 */
    this._suppressIdle = false;
    this._idlePoolCache = null;
    /**
     * 手动播放（playSaved / playPlaylist）自己的序列状态，与闲时序列彻底解耦：
     * 手动播放绝不写 config.idle，也不复用 _idleSeq，所以不影响闲时配置/序列。
     */
    this._playSeq = null;
    this._playIdx = -1;
    this._playSeqSig = null;
    /** 待播列表里右键移出曲目时，先记住移出前的手动游标，供下一首锚定到原位置的后一首 */
    this._manualRemovedCursor = null;
    this._manualSource = null;
    /**
     * 本次手动播放会话里从「当前待播放列表」临时移出的曲目（dedupeKey）。
     * 只影响本会话的待播/选曲，不改写 savedPlaylist 或用户歌单。
     */
    this._manualHidden = new Set();
    /** 本次闲时歌单会话里从待播放列表临时移出的曲目（dedupeKey）。 */
    this._idleHidden = new Set();
    /**
     * 直播闲时切非直播且当前曲不在已收录范围时：
     * 先让当前这首播完，下一次进入手动序列时从已收录曲目里随机抽一首作为入口。
     */
    this._pendingSavedEntry = false;
    /**
     * 被「点歌」抢占的本地播放现场（歌单 / 已收录 / 闲时序列），直播与未直播都记。
     * 点歌队列播完后由 next() 消费：
     *   · 未直播：回到点歌前的列表与位置（同一首、同一进度）
     *   · 直播中：只把「闲时歌单」的现场接回去；点歌前若是手动歌单/已收录，
     *     仍按原逻辑转到闲时歌单（不回到手动列表）
     * 见 _suspendLocalPlayback / _resumeSuspended。
     */
    this._suspended = null;
    this._userPlaylistsRev = 0;

    // 播放状态（由播放器窗口回填）
    this.playback = {
      status: 'idle',    // idle | loading | playing | paused | error
      position: 0,       // 秒
      duration: 0,
      rate: 1,
      volume: config.player.volume,
      deviceId: config.player.deviceId,
      error: '',
    };

    this.track = null;          // 当前曲目（统一结构）
    this.streamUrl = '';        // 给播放器的本地流地址
    this._loadSeq = 0;          // 载入序号：用于丢弃过期（晚到）的载入结果
    /**
     * 动态音量（2026-10-13）：开关 + 目标响度 + **最近一次实测读数**。
     *
     * 这里的 `db/gainDb` 是**播放核心窗报上来的**，主进程自己不测任何东西
     * —— `<audio>` 与 Web Audio 图都在渲染进程，只有那儿看得见电平。
     * 决策（死区/增益上限/时间常数）也只有一份实现：`src/shared/auto-gain.js`，
     * 两处界面加载的是同一个文件（`/shared/` 路由）。
     */
    const agcCfg = (config.player && config.player.autoGain) || {};
    this.autoGain = {
      enabled: !!agcCfg.enabled,
      targetDb: Number.isFinite(agcCfg.targetDb) ? agcCfg.targetDb : -16,
      db: null,      // 当前电平（dBFS RMS），null = 还没有读数
      gainDb: null,  // 动态增益（dB），null = 没在动
      live: false,   // 当前是否有节目信号（静音/无声时 false）
      capped: false, // 增益是否已顶到 ±12dB / 峰值天花板（够不到目标）
    };
    this.lyricSource = '';      // netease | sidecar | embedded | subtitle | none
    this.lyricTimeline = { meta: {}, lines: [] };
    this.lyricRev = 0;
    this.notices = [];          // 最近提示（错误/回执），供 UI 与叠加层显示
    this.stats = { ordered: 0, skipped: 0, played: 0, danmaku: 0, rejected: 0, blocked: 0 };
  }

  // ================================================================ 初始化
  async init() {
    await this.repairLegacyNeteaseCovers();
    if (this.config.local.enabled && this.config.local.dirs.length) {
      try {
        const n = (await this.local.scan()).length;
        this.log(`[engine] 本地曲库 ${n} 首`);
      } catch (e) { this.log('[engine] 本地扫描失败', e.message); }
    }
    /**
     * **启动时不再自动连弹幕**（2026-09-26 用户要求：只有「直播中」才检测弹幕）。
     *
     * 直播状态是内存态、启动默认「未直播」，所以"自动连接"这件事挪到了
     * `setStreaming(true)` 里（那时才代表主播真的开播了）。
     * `bilibili.autoConnect` 的语义随之变成"切到直播中时自动连"。
     * 未直播时想点歌 → 用控制台的点歌框（那条路不经过弹幕）。
     */
    return this;
  }

  /**
   * 校正历史网易云封面的错误地址。详情接口通常百毫秒级返回；
   * 启动最多等待 2 秒，慢网/离线时先显示封面占位，结果回来后再补上并通知界面刷新。
   * 已校正过的歌曲 ID 从本地缓存直接读取，不再重复请求详情接口。
   */
  _loadCoverFixes() {
    const fixes = new Map();
    let raw;
    try {
      raw = fs.readFileSync(this._coverFixFile, 'utf8');
    } catch (e) {
      if (e && e.code !== 'ENOENT') this.log('[engine] 读取旧网易云封面缓存失败：' + ((e && e.message) || e));
      return fixes;
    }
    try {
      const data = JSON.parse(raw);
      const obj = data && data.version === 1 && data.fixes && typeof data.fixes === 'object' ? data.fixes : {};
      for (const [id, cover] of Object.entries(obj)) {
        if (/^\d+$/.test(id) && typeof cover === 'string' && /^https?:\/\//i.test(cover)) fixes.set(id, cover);
      }
    } catch (e) {
      this.log('[engine] 旧网易云封面缓存损坏，将重新校正：' + ((e && e.message) || e));
    }
    return fixes;
  }

  _saveCoverFixes() {
    try {
      fs.mkdirSync(path.dirname(this._coverFixFile), { recursive: true });
      const tmp = `${this._coverFixFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, fixes: Object.fromEntries(this._coverFixes) }), 'utf8');
      fs.renameSync(tmp, this._coverFixFile);
      return true;
    } catch (e) {
      this.log('[engine] 写入旧网易云封面缓存失败（不影响本次校正）：' + ((e && e.message) || e));
      return false;
    }
  }

  async repairLegacyNeteaseCovers() {
    const isLegacy = (track) => !!track && !!track.cover
      && /^https?:\/\/p[1-4]\.music\.126\.net\/(\d+)\/\1\.jpg(?:\?|$)/i.test(track.cover);
    const ids = new Set();
    const collect = (list) => {
      for (const item of list || []) {
        const track = item && (item.song || item);
        if (isLegacy(track) && track.id != null) ids.add(String(track.id));
      }
    };
    collect(this.config.savedPlaylist);
    for (const pl of this.config.userPlaylists || []) collect(pl.songs);
    if (!ids.size) return 0;
    // 已有缓存的旧曲目直接由 coverUrlFor 命中，不再占用详情接口和启动等待时间
    const missing = [...ids].filter((id) => !this._coverFixes.has(id));
    if (!missing.length) return 0;
    const pending = this.netease.songDetail(missing).then((r) => {
      if (!r || !r.ok) {
        this.log('[engine] 旧网易云封面校正失败：' + ((r && r.msg) || '详情接口不可用'));
        return 0;
      }
      let fixed = 0;
      for (const song of r.songs || []) {
        if (song && song.id != null && /^https?:\/\//.test(song.cover || '')) {
          this._coverFixes.set(String(song.id), song.cover);
          fixed++;
        }
      }
      if (fixed) {
        this._saveCoverFixes();
        this.log(`[engine] 已按歌曲 ID 校正 ${fixed} 首旧网易云封面地址`);
        this.emit('change');
      }
      return fixed;
    }).catch((e) => {
      this.log('[engine] 旧网易云封面校正失败：' + ((e && e.message) || e));
      return 0;
    });
    return Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve(0), 2000))]);
  }

  // ================================================================ 弹幕
  /**
   * 给浏览器通道生成 `getDanmuInfo` 的 WBI 签名 URL。
   *
   * 签名算在 Node 侧（`wbi.js`），但**请求本身必须发生在 Chromium 里** ——
   * 同一个 URL 两边都试过：Node 请求回来 token 长度 260、认证必被踢；
   * 浏览器里请求回来 token 长度 272、认证回 `{"code":0}`。
   */
  async danmakuSignUrl(roomId) {
    const signer = new WbiSigner({ log: this.log });
    return signer.signUrl('https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo',
      { id: roomId, type: 0, web_location: '444.8' });
  }

  async connectDanmaku(roomId) {
    /**
     * **未直播时明确说清"连上也没用"**。
     *
     * 连接本身照做（调试/自检需要真连一次看链路），但 `handleDanmaku` 有闸门：
     * 未直播时任何点歌/切歌指令都不会执行。不提示的话用户会看到
     * "明明连上了、发弹幕却没反应"，比直接连不上还难查。
     */
    if (!this.streaming) {
      this.notify('warn', '现在是「未直播」状态：弹幕可以连上（便于调试），但点歌/切歌指令不会被执行；'
        + '要让弹幕点歌生效，请点「开始直播」（或在控制台的点歌框直接点歌）');
    }
    /**
     * 连接序号：**只认最后一次调用**。
     *
     * 启动时的自动连接（`init()` 里那个 fire-and-forget）中途会 await 好几次
     * （room_init、起浏览器、注入…），用户完全可能在这期间手动切通道/换房间 ——
     * 没有这层保护，先发起的那个会**后完成并覆盖**用户的意图，
     * 表现就是"我切了通道/房间，它又自己变回去了"。
     */
    const seq = ++this._connSeq;
    const stale = () => seq !== this._connSeq;

    if (this.danmaku) this.danmaku.close();
    if (this._danmakuBridge) { try { this._danmakuBridge.stop(); } catch { /* 忽略 */ } this._danmakuBridge = null; }
    this.openLive = null;   // 换通道时清掉，下面按实际选中的通道重新标记

    /**
     * 通道由用户在配置里**明确选定**（控制台「弹幕点歌」卡片里切），不再隐式挑：
     *   - `openlive`：官方直播开放平台。最稳，但**房间由主播身份码绑定**，
     *                 `config.bilibili.roomId` 不生效。
     *   - `browser` ：系统 Edge/Chrome 通道。可以连**任意**直播间，`roomId` 生效。
     * 选了 openlive 但凭据不齐 → 自动回落 browser 并提示，避免"连不上又不知道为什么"。
     */
    const mode = this.config.bilibili.danmakuMode === 'browser' ? 'browser' : 'openlive';
    const ol = this.config.bilibili.openLive || {};
    const openLiveCfg = {
      accessKeyId: ol.accessKeyId, accessKeySecret: ol.accessKeySecret,
      appId: ol.appId, roomOwnerAuthCode: ol.roomOwnerAuthCode,
    };
    const olProbe = new OpenLiveClient({ ...openLiveCfg, logger: this.log });
    let useOpenLive = mode === 'openlive' && olProbe.ready;
    if (mode === 'openlive' && !olProbe.ready) {
      this.notify('warn', '选了「官方开放平台」通道但凭据不全，本次先用浏览器通道；'
        + '把 access_key / app_id / 身份码 填齐即可切过去');
    }

    if (useOpenLive) {
      const client = olProbe;
      this.danmaku = client;          // 接口与 DanmakuClient 对齐（roomId / stats / close）
      this.openLive = client;         // 标记当前走的是官方通道（界面据此禁用房间号输入）
      client.on('room', (info) => {
        /**
         * 用**真实**开播状态，别拿"项目开启成功"当"在播" —— open-live 会顺手
         * 查一次 room_init 带过来（`liveStatus` 为 null 表示没查到，那就保持未知）。
         */
        this.roomLiveStatus = info.liveStatus == null ? null : info.liveStatus;
        this._startRoomWatch(info.roomId);
        /**
         * 记下主播身份（2026-10-25 补，用户报"日志里主播 uid=0 昵称=\"\"" 时发现）。
         *
         * 官方通道走的这条分支以前**从不写入** `anchorUid` / `anchorName`，
         * 于是 `_isAnchorUser()` 永远返回 false —— 主播自己发的指令会被当普通观众，
         * 队列里"只有本人/主播能切"也就永远不放行。
         *
         * 注意：官方通道的弹幕只给 `open_id`（不是 B站 uid），「uid 相等」这条判据
         * 在这条通道上永远不成立，**真正能用的是昵称兜底**（所以必须把 uname 接进来）。
         */
        if (info.uid) this.anchorUid = info.uid;
        if (info.anchorName) this.anchorName = info.anchorName;
        if (info.liveStatus != null && info.liveStatus !== 1) {
          const what = info.liveStatus === 2 ? '正在轮播' : '未开播';
          /**
           * **实测结论（2026-10-25 用户验证）**：开放平台长连在未开播时不投递弹幕 ——
           * 而同一时刻在网页版直播间里**能**看到别人发的弹幕（那是网页端走的另一条通道）。
           * 所以这不是我们这侧收得慢，是官方通道的开播闸门。
           * 给出可执行的出路：切「浏览器通道」（用户实测未开播也能点歌成功）。
           */
          this.notify('warn', `房间 ${info.roomId} ${what}：开放平台长连已建立。`
            + `官方通道**不保证在未开播时投递弹幕** —— 收到就会计数，收不到属于正常情况。`
            + `现在就想点歌的话，到「设置 · 弹幕点歌」把通道切到「浏览器通道」—— 那条未开播也能收`);
        }
        this.emit('change');
      });
      client.on('open', () => this.notify('ok', `弹幕已连接（开放平台 · 房间 ${client.roomId}）`));
      /**
       * 长连自己推的开播/下播（`LIVE_OPEN_PLATFORM_LIVE_START/END`）。
       * 以前这两条被 `_dispatch` 丢掉，只能等 30 秒一次的轮询 —— 现在有推送就立刻用。
       * 来源标记 `push`：既然收到了推送，说明会话本来就是活的，不需要重开项目。
       */
      client.on('liveStart', () => this._applyLiveStatus(1, 'push', client.roomId));
      client.on('liveEnd', () => this._applyLiveStatus(0, 'push', client.roomId));
      client.on('close', () => this.notify('warn', '开放平台长连断开，正在重连…'));
      client.on('error', () => {});
      client.on('danmaku', (d) => {
        this.stats.danmaku++;
        this.handleDanmaku(d).catch((e) => this.log('[engine] 处理弹幕失败', e.message));
      });
      this.emit('change');
      const ok = await client.connect();
      if (stale()) {
        // 已被更新的调用取代：收掉这次起的连接，并清掉半个状态（别让界面显示一个不存在的连接）
        try { client.close(); } catch { /* 忽略 */ }
        if (this.danmaku === client) { this.danmaku = null; this.emit('change'); }
        return false;
      }
      return ok;
    }

    const useBrowser = !!(this.biliChannel && this.biliChannel.available);
    const dc = new DanmakuClient({ roomId, cookie: this.config.bilibili.cookie, logger: this.log, external: useBrowser });
    this.danmaku = dc;

    /**
     * 房间信息最先到（`room_init` 就带了 live_status）。
     *
     * 开播状态只用来**提示**，不是收不收弹幕的闸门（闸门是 this.streaming，见
     * handleDanmaku 开头）。曾经这里写着"未开播 B站不推送任何弹幕"，依据是
     * 2026-09-26 的"未开播 12 秒 0 条 / 直播中 46 条"——**那条推断已被推翻**：
     * 2026-10-25 证实未开播时官方通道照样能收到弹幕并点歌，当时"收不到"的真因是
     * 二进制帧被当成 Blob 丢了（commit 28ed336）。所以现在的说法是"B站不保证推送"，
     * 不再断言"一定没有"。
     */
    dc.on('room', (info) => {
      this.roomLiveStatus = info.liveStatus;
      this._startRoomWatch(info.roomId);
      /**
       * 记下**主播的 uid**（room_init 的 uid 就是房主）—— 判定"主播特权"要用它。
       *
       * 2026-09-26 修：这里以前没接，而 `handleDanmaku` 里早就在用 `this.anchorUid`
       * 判断 `isAnchor`，那个字段**永远是 undefined** —— 于是主播本人发指令会被回
       * "该指令需要房管/主播权限"（用户实测："我本身就是主播，但通过直播姬打指令说没有权限"）。
       * 昵称随后由主播的第一条弹幕补上（见 handleDanmaku），用于 uid 对不上的兜底。
       */
      if (info.uid) this.anchorUid = info.uid;
      // 主播昵称来自公开接口（见 danmaku.js 的 _fetchAnchorName）——
      // 不靠"从弹幕里学"，因为游客态下昵称会被打码
      if (info.anchorName) this.anchorName = info.anchorName;
      if (info.uid || info.anchorName) {
        this.log(`[engine] 主播身份：${this.anchorName || '(昵称未知)'} · uid ${this.anchorUid || 0}`
          + `｜本端 B站登录 uid ${(dc && dc.uid) || 0}`
          + `${(dc && dc.uid) ? '' : '（未登录/无 DedeUserID → 昵称可能被打码）'}`);
      }
      if (info.liveStatus !== 1) {
        const what = info.liveStatus === 2 ? '正在轮播' : '未开播';
        this.notify('warn', `房间 ${info.roomId} ${what}：浏览器通道已连上。`
          + `这条通道不依赖开播状态（实测未开播也能点歌）；`
          + `注意它靠的是一个真实浏览器会话，比官方通道脆一些，掉线会自动重连`);
      }
      this.emit('change');
    });
    dc.on('open', () => this.notify('ok', `弹幕已连接（房间 ${dc.roomId}）`));
    dc.on('close', () => this.notify('warn', '弹幕连接断开，正在重连…'));
    dc.on('error', () => {});
    dc.on('danmaku', (d) => {
      this.stats.danmaku++;
      this.handleDanmaku(d).catch((e) => this.log('[engine] 处理弹幕失败', e.message));
    });
    this.emit('change');
    if (!useBrowser) return dc.connect();

    /**
     * 浏览器通道：`room_init` 没有客户端识别（Node 直连照样能用），顺带还能把
     * `live_status` 拿回来喂给上面那个"未开播"提示。真正敏感的只有
     * `getDanmuInfo` 与 WebSocket，两件事都在浏览器页面里做。
     */
    const info = await dc.resolveRoom();
    if (stale()) return false;              // 期间又有人发起连接 → 本次作废

    const bridge = await this.biliChannel.start({
      roomId: info.roomId,
      signUrl: await this.danmakuSignUrl(info.roomId),
      urlProvider: (rid) => this.danmakuSignUrl(rid),
      /**
       * 把登录 cookie 交给浏览器通道，由它注入进页面。
       *
       * 为什么必须给：那个 Edge profile 是独立的、**没有 B站登录态** ——
       * 不带 cookie 时弹幕 WebSocket 落地就是"游客会话"，B站下发的昵称全部打码
       * （`飞***`）、每条弹幕的 uid 也是 0，于是主播/房管身份判据全失效
       * （2026-09-26 用户实测：主播自己发言被回"该指令需要房管/主播权限"）。
       */
      cookie: this.config.bilibili.cookie || '',
      onFrame: (buf) => dc.feed(buf),
      onState: (s) => {
        if (s.state === 'open') this.notify('ok', `弹幕已连接（房间 ${info.roomId}）`);
        else if (s.state === 'error' || s.state === 'need-url') this.log('[engine] 弹幕通道异常:', s.err || s.state);
      },
    });
    // 起浏览器/注入要好几秒，这期间可能已经切走了 —— 那这条就白建了，收掉。
    // **同时把 `this.danmaku` 清掉**：留着它会让界面显示一个并不存在的连接
    // （`room.via` 会变成 `direct`、房间号也是错的），排查时非常误导。
    if (stale()) {
      try { bridge.stop(); } catch { /* 忽略 */ }
      if (this.danmaku === dc) { try { dc.close(); } catch { /* 忽略 */ } this.danmaku = null; this.emit('change'); }
      return false;
    }
    this._danmakuBridge = bridge;
    return true;
  }

  disconnectDanmaku() {
    /**
     * **也要递增连接序号**：用户点「断开」时，很可能上一次「连接」还在
     * 进行中（起浏览器要好几秒）。不递增的话那条流程结束后会判定自己
     * "没过期"，又把连接建回来 —— 用户会看到"点了断开，它自己又连上了"。
     */
    this._connSeq++;
    this._stopRoomWatch();
    if (this._danmakuBridge) { try { this._danmakuBridge.stop(); } catch { /* 忽略 */ } this._danmakuBridge = null; }
    if (this.danmaku) {
      this.danmaku.close();
      this.danmaku = null;
      this.roomLiveStatus = null;
      // 主播身份跟着连接走：断开就清掉，免得换房间后还用上一个房间的主播 uid
      this.anchorUid = 0;
      this.anchorName = '';
      this._danmakuSeen = 0;   // 下次连接重新采样"弹幕身份"，便于排查
      this.emit('change');
    }
  }

  /**
   * 统一入口：设置直播间开播状态（轮询与长连推送两条来源共用）。
   *
   * **只在真的变化时**才动界面 + 发提示，避免 30 秒一次地噪。
   * `source`：`'poll'` 轮询发现 / `'push'` 长连推送 / `'connect'` 连接时拿到。
   */
  _applyLiveStatus(next, source, roomId) {
    if (next == null) return;
    if (next === this.roomLiveStatus) return;
    const prev = this.roomLiveStatus;
    const where = roomId || (this.danmaku && this.danmaku.roomId) || '';
    const srcTxt = source === 'push' ? '长连推送' : (source === 'connect' ? '连接时查询' : '轮询发现');
    this.roomLiveStatus = next;
    this.log(`[engine] 直播间状态 ${prev == null ? '未知' : prev} → ${next}`
      + `（房间 ${where}，${srcTxt}）`);
    this.emit('change');
    if (next === 1) {
      this.notify('ok', `直播间已开播（房间 ${where}）—— 现在开始收弹幕`);
      /**
       * **开播后重开一次官方项目**（2026-10-25）。
       *
       * 现象：项目是在「未开播」时 start 的，之后开播了却一条弹幕都收不到
       * （连上了、心跳也在，但服务器不推业务消息）。官方项目是按开播状态投递的，
       * 在开播状态下重新 start 一次，DM 会话才会按"直播中"建立。
       * 只在轮询发现（说明项目是未开播时起的）时才重开；长连推送说明会话本来就是活的。
       */
      if (source === 'poll' && this.openLive && !this.openLive.closedByUser) {
        this.openLive.restartForLive().catch((e) => this.log('[engine] 开播后重开官方项目失败:', e.message));
      }
    } else if (prev === 1) {
      this.notify('warn', `直播间已下播（房间 ${where}）—— 官方通道会停止投递弹幕，`
        + `想继续点歌请切浏览器通道`);
    }
  }

  /**
   * **开播状态轮询**（2026-10-25 修）。
   *
   * 起因：用户开播后连接官方开放平台通道，控制台里「直播间状态」**一直显示未开播**，
   * 但弹幕点歌其实是好的。原因就是 `liveStatus` 只在**连接那一刻**查过一次
   * （`open-live.js:167` 的 `_fetchLiveStatus` / `danmaku.js:98` 的 room_init），
   * 之后再也不刷新 —— 先连后开播，界面就永远停在"未开播"。
   *
   * 这里连上弹幕后每 30 秒查一次，只在**变化时**更新界面并发一条提示：
   *   - 变 1 → "现在开始收弹幕"
   *   - 由 1 变其它 → "官方通道会停止投递弹幕"
   * 断开连接时调用 `_stopRoomWatch()` 收掉。
   */
  _startRoomWatch(roomId) {
    this._stopRoomWatch();
    if (!roomId) return;
    const token = Symbol('roomwatch');
    this._roomWatchToken = token;
    const tick = () => this._pollRoomLive(roomId, token);
    this._roomWatchTimer = setInterval(tick, 30000);
    if (this._roomWatchTimer.unref) this._roomWatchTimer.unref();
    // 连上后先补查一次，别让用户等满 30 秒才看到真实状态
    const warm = setTimeout(tick, 1500);
    if (warm.unref) warm.unref();
  }

  /**
   * 查一次开播状态并按需更新（拆出来是为了能被单测直接调用，
   * 不用等 30 秒定时器）。`token` 用于判断这次查询是否已经过期。
   */
  async _pollRoomLive(roomId, token) {
    if (token !== undefined && this._roomWatchToken !== token) return;
    let r = null;
    try { r = await this.bili.roomInfo(roomId); } catch { r = null; }
    if (token !== undefined && this._roomWatchToken !== token) return;
    if (!r || !r.ok || r.liveStatus == null) return;
    /**
     * 顺手把主播身份学下来（2026-10-25）。官方通道的 `anchor_info.uname` 偶尔为空，
     * 而 `get_info` 一定会带 `uname` / `uid` —— 身份判据靠昵称兜底，昵称空着就等于
     * 永远认不出主播（主播自己发的指令会被回"需要房主/主播权限"）。
     * 只在**还没学到**时写，避免覆盖从长连学到的更权威的值。
     */
    if (!this.anchorName && r.uname) {
      this.anchorName = r.uname;
      this.log(`[engine] 主播昵称（来自房间信息）：${r.uname}`);
    }
    if (!this.anchorUid && r.uid) this.anchorUid = r.uid;
    // 变化判定与提示统一收在 _applyLiveStatus 里（轮询 / 长连推送共用一套）
    this._applyLiveStatus(r.liveStatus, 'poll', roomId);
  }

  _stopRoomWatch() {
    this._roomWatchToken = null;
    if (this._roomWatchTimer) { clearInterval(this._roomWatchTimer); this._roomWatchTimer = null; }
  }

  /**
   * 设置 B站登录态（cookie）并**立即生效**。
   *
   * 为什么要单独一个入口：`BiliApi` 的 cookie 是**构造时注入的普通字段**
   * （构造函数里 `new BiliApi({ cookie })`）。控制台登录后只改
   * `config.bilibili.cookie` 是不影响那个已建好的实例的 —— 字幕照样是空的，
   * 表现成"登录了却没反应"。这里两处一起改。
   *
   * 顺带核验一次账号（拿到昵称，界面才能确认"真的登进去了"而不是只存了一串字符）。
   * 注意：核验**失败不下结论** —— nav 接口自己也有风控，不能因为一次请求失败
   * 就把用户刚登录的 cookie 判死。
   */
  async biliSetCookie(cookie) {
    const c = String(cookie || '').trim();
    this.bili.cookie = c;
    this.config.bilibili.cookie = c;

    let loggedIn = /SESSDATA=/.test(c);
    let nick = '';
    if (loggedIn) {
      try {
        const nav = await biliFetch('https://api.bilibili.com/x/web-interface/nav', { headers: { Cookie: c } });
        if (nav.ok && nav.data) {
          nick = nav.data.uname || '';
          if (nav.data.isLogin === false) loggedIn = false; // 明确的"不认这个 cookie"
        }
      } catch { /* 核验失败保持在先的判定 */ }
    }
    this.emit('change');
    return { ok: true, loggedIn, nick };
  }

  /**
   * 这条弹幕是不是**主播本人**发的。
   *
   * 判据按可靠度排序（2026-09-26 加，起因：主播自己发指令被回"需要房管/主播权限"）：
   *   1. **uid 相等** —— 房间信息里的房主 uid，最权威，也是唯一在"游客态"下仍然可用的判据；
   *   2. **昵称相等** —— 兜底（直播姬发的与网页发的在服务端侧并不完全一致，
   *      uid 万一对不上时昵称还能认出本人）。昵称取自公开的 `get_anchor_in_room`。
   *
   * ⚠️ **带星号的昵称一律不认**：游客态下 B站把昵称打码成 `L***`，而打码**不唯一**
   * （Luna / Leo 都是 `L***`）—— 拿它当身份判据会把别的观众误认成主播，
   * 那比"认不出来"危险得多（2026-09-26 用户反馈打码昵称后立刻补的这道闸）。
   */
  _isAnchorUser(d) {
    if (!this.danmaku || !d) return false;
    const anchorUid = this.anchorUid;
    if (anchorUid && d.uid && String(d.uid) === String(anchorUid)) return true;
    const name = this.anchorName;
    const uname = d.uname;
    if (!name || !uname) return false;
    if (String(name).includes('*') || String(uname).includes('*')) return false;
    return String(uname) === String(name);
  }

  /** 弹幕 → 指令 → 动作。所有拒绝原因都会变成一条 notice（可显示在叠加层角标） */
  async handleDanmaku(d) {
    /**
     * **未直播 → 不处理任何弹幕指令**（2026-09-26 用户要求："检测弹幕然后执行
     * 点歌/切歌指令等仅限在直播状态开启时"）。
     *
     * 这是**第二道闸**：切到未直播时 `setStreaming` 已经断开了连接，
     * 但断开是异步的、且可能还有在途消息 —— 光靠"关连接"挡不住它们。
     * 控制台点歌走的是另一条路，不经过这里，所以不受影响。
     *
     * 例外：控制台「注入弹幕」的测试弹幕（`injected: true`）——
     * 它本来就是用来验证指令链路的，不该被直播状态挡住。
     */
    if (!this.streaming && !d.injected) {
      /**
       * **不静默丢弃**（2026-10-25 用户实测反馈：「未开播时发弹幕，不知道收到没有」）。
       *
       * 以前这里直接 return —— 弹幕收到了、什么都不发生、日志里一个字都没有，
       * 用户只能怀疑"是不是根本没连上/根本没收到"。
       *
       * **只记日志，不产生 notice**：`test/player.test.js` 里有一条断言
       * 「未直播：弹幕指令不执行（连回执都不产生）」—— 回执（notice）会显示到叠加层上
       * 给观众看，那属于"检查标准"，要改得单独批准。日志只进「运行日志」窗口，
       * 正好是主播排障时看的地方，也不会吵到观众。
       */
      this.log(`[engine] 未直播，已忽略弹幕：${String(d && d.text || '').slice(0, 80)}`);
      return;
    }
    const isAnchor = this._isAnchorUser(d);
    /**
     * 前几条弹幕把"是谁发的"写进日志。
     *
     * 用户报过一个只能靠日志定位的问题："我自己发的消息被识别成一堆星号"——
     * 那是认证包里 uid=0 导致服务端按游客下发昵称。这条日志让**运行日志窗口里一眼可见**
     * （uid 是 0 还是真实数字、昵称有没有带星号），不用再猜。
     * 只记前 3 条：弹幕量大，逐条记会把日志刷爆。
     */
    if (this._danmakuSeen == null) this._danmakuSeen = 0;
    if (this._danmakuSeen < 3) {
      this._danmakuSeen++;
      /**
       * `本端 B站登录` 这一项要按通道说：官方通道**不给 B站 uid**（弹幕里是 open_id），
       * 这里以前一律读 `this.danmaku.uid`，官方通道下它不存在 ⇒ 永远显示 0，
       * 看起来像"没登录"，实际是这一行写错了对象。
       */
      const localIdTxt = (this.openLive && this.danmaku === this.openLive)
        ? 'open_id 通道（官方平台不下发 B站 uid）'
        : String((this.danmaku && this.danmaku.uid) || 0);
      this.log(`[engine] 弹幕身份样本 ${this._danmakuSeen}/3：uid=${d.uid} uname=${JSON.stringify(d.uname)}`
        + ` admin=${!!d.isAdmin} 认成主播=${isAnchor ? '是' : '否'}`
        + ` | 本端 B站登录 uid=${localIdTxt}`
        + ` 主播 uid=${this.anchorUid || 0} 昵称=${JSON.stringify(this.anchorName || '')}`);
    }
    /**
     * 顺手把主播昵称学下来（兜底）——但**带星号的不学**：
     * 游客态下昵称是被打码的（`L***`），学下来只会覆盖掉从公开接口取到的真名。
     */
    if (isAnchor && d.uname && !String(d.uname).includes('*') && this.anchorName !== d.uname) this.anchorName = d.uname;
    const user = {
      uid: d.uid, uname: d.uname,
      isAdmin: d.isAdmin, isAnchor,
    };
    const c = parseCommand(d.text, { words: this.config.commands });

    if (c.cmd === 'order') return this.orderByKeyword(c.args.keyword, c.args.source, user);
    if (c.cmd === 'order_video') return this.orderVideo(c.args.target, user);

    /**
     * 2026-09-26：弹幕"切歌"按用户要求严格处理。
     * 必须是 c.raw === '切歌'（字符级精确，已由 parseCommand 保证）
     * **且**发送者是当前歌曲的请求者本人 / 房管 / Up主。否则：
     *   - 普通观众单独发"切歌"：之前会触发 skip() → 引擎报"只有点歌本人或主播能切这首"刷屏
     *   - 现在**静默丢弃**，当作聊天忽略，不计入 rejected、不出通知
     * 其他 skip 别名（跳过 / 下一首 / next）保留旧的"仅房管可用 + 拒绝时通知"。
     */
    if (c.cmd === 'skip' && c.raw === '切歌') {
      const isManager = this.queue.canManage(user);
      const owner = this.trackMeta && this.trackMeta.requester;
      const isOwner = owner && owner.uid != null && String(owner.uid) === String(user.uid);
      if (!isManager && !isOwner) return null;  // 静默丢弃
      return this.skip(user);
    }
    if (PRIVILEGED.has(c.cmd) && !this.queue.canManage(user)) {
      this.stats.rejected++;
      return this.notify('reject', `${user.uname}：该指令需要房管/主播权限`);
    }
    if (c.cmd === 'skip') return this.skip(user);
    if (c.cmd === 'remove') {
      const r = this.queue.remove(c.args.index, user);
      return this.notify(r.ok ? 'info' : 'warn', `${user.uname}：${r.ok ? `已撤下第 ${c.args.index || ''} 首` : r.msg}`);
    }
    if (c.cmd === 'mine') {
      const pos = this.queue.positionOf(user);
      const msg = pos.playing ? '你点的歌正在播放~' : pos.position ? `你点的歌排在第 ${pos.position} 位` : '你还没有点歌哦~';
      return this.notify('info', `${user.uname}：${msg}`);
    }
    if (c.cmd === 'queue') {
      const l = this.queue.list(5);
      const names = l.items.map((i) => `${i.position}.${i.name}`).join(' / ') || '（空）';
      return this.notify('info', `队列 ${l.total} 首：${names}`);
    }
    if (c.cmd === 'volume') {
      this.setVolume((c.args.value ?? 80) / 100);
      return this.notify('info', `${user.uname}：音量已设为 ${c.args.value}`);
    }
    if (c.cmd === 'lyric_toggle') {
      const on = c.args.on !== null ? c.args.on : !this.config.overlay._shown;
      this.config.overlay._shown = on;
      this.emit('change');
      return this.notify('info', `歌词已${on ? '显示' : '隐藏'}`);
    }
  }

  // ================================================================ 点歌
  /**
   * 从候选里挑"够确信"的那一首。
   *
   * 为什么需要：直接把搜索**第一条**拿来点，模糊关键词会配上完全无关的歌 ——
   * 实测「不存在的歌名xyz」被配成了《When I Find Love / XYZ》。
   * 宁可回一句"没找到确切匹配，这几首接近"，也不要放错歌。
   */
  _pickBestMatch(keyword, songs) {
    const kw = String(keyword || '').trim().toLowerCase();
    const scored = (songs || []).map((s) => ({ s, sim: this._scoreSong(kw, s) }))
      .sort((a, b) => b.sim - a.sim);
    const best = scored[0];
    return {
      best: best && best.s,
      confidence: best ? best.sim : 0,
      candidates: scored.slice(0, 8).map((x) => x.s),
    };
  }

  /**
   * 单条曲目对关键词的相似度（`_pickBestMatch` 的打分内核）。
   *
   * 抽出来是为了让"跨源挑歌"能用**同一把尺子**去量两个源的候选 ——
   * 两个源各有一套自己的相关度排序，直接比"谁排第一"没有意义。
   */
  _scoreSong(kw, s) {
    const name = String(s.name || s.title || '');
    const artist = String(s.artistText || (s.artists || []).join(' '));
    const t = name.toLowerCase();
    let sim = titleSimilarity(kw, t);
    // 关键词是标题的一部分（"孤勇" ⊂ "孤勇者"）也算合理匹配
    if (t && (t.includes(kw) || kw.includes(t))) sim = Math.max(sim, 0.75);
    // 歌手名命中再加一点（"周杰伦 稻香" 这类写法）
    const a = artist.toLowerCase();
    if (a && a.includes(kw)) sim = Math.max(sim, 0.6);
    /**
     * 「歌名 + 歌手」**分段**命中 —— 2026-11-12 的两轮实盘：
     *
     * 第一轮：搜「无中生有 HOYO」，酷狗有《无中生有 Ex Nihilo》/ HOYO-MiX（网易云没有）。
     * 原先两处都只拿**整串**关键词去比：标题被「Ex Nihilo」拉低到 0.33，
     * 歌手那处要 `artist.includes(整串关键词)` 才给分 —— 正确答案 0.33，
     * 输给一堆同名歌（0.85），在合并列表里被挤到第 11 名外干脆不显示。
     * ⇒ 改成按词拆开逐个找。
     *
     * 第二轮（用户截图）：拆是拆了，但**不区分这段词落在歌名还是歌手**，
     * 于是「无中生有ExNihilo（cover：HOYO-Mix）」这种**把原唱写在括号里**的
     * 搬运版拿满分，反而排在原曲前面 —— 用户看到的是「网易云总是优先」。
     * ⇒ 分三档权重，见 `tokenScore`：歌手 1.2 > 歌名 1.0 > 括号署名 0.6。
     * 括号里的是"翻唱自谁"，不是"谁唱的"，不该和歌手同权。
     */
    const tok = tokenScore(kw, name, artist);
    if (tok != null) sim = Math.max(sim, tok);
    /**
     * 版本标注降权（-0.03，轻微）。
     *
     * 实盘：搜「无中生有 HOYO」时，酷狗《无中生有 Ex Nihilo》与它的
     * 《(伴奏)》同分（词元全中），排序只剩下游的返回顺序说了算。
     * 伴奏是"没有人声的同一首"，绝大多数点歌的人要的是原曲，
     * 所以给它一点劣势 —— 但只降 0.03，不敢多降：
     * 万一某个冷门歌真的只有伴奏版，优势仍然够它从同名曲里浮上来。
     *
     * 关键词自己带了这几个词（「点歌 晴天 伴奏」）时跳过 —— 用户就是在找它。
     */
    if (VERSION_MARK.test(name) && !VERSION_MARK.test(kw)) sim = Math.max(0, sim - 0.03);
    return sim;
  }

  async orderByKeyword(keyword, source, user, { interactive = false } = {}) {
    if (!keyword || !keyword.trim()) {
      this.stats.rejected++;
      return this.notify('reject', `${user.uname}：点歌要带上歌名哦~`);
    }
    // 预检：关键词直接命中黑名单就不必浪费一次网络搜索。
    // 返回值必须和 _enqueue 的拦截结果**保持同构**（{ok,reason,msg,rule}），
    // 否则调用方得分辨"这次拦截是哪个阶段发生的"，很容易写错。
    const pre = this.blacklist.checkKeyword(keyword);
    if (pre.blocked) {
      this.stats.rejected++;
      this.stats.blocked++;
      this.notify('reject', `${user.uname}：这首不能点（${pre.why}）`);
      return { ok: false, reason: 'blacklisted', msg: `已在黑名单：${pre.why}`, rule: pre.rule };
    }
    /**
     * 用哪个曲库（2026-11-12 定的规则，用户原话：「两边都搜索，然后看最匹配的，
     * 两边都有的话走有VIP的（目前是网易云有VIP）」）：
     *
     *   - **没点名源**（弹幕「点歌 晴天」、控制台下拉选「自动」）→ `auto`：
     *     网易云与酷狗**并行搜**，用同一把尺子挑最匹配的那条；两边都能搜到
     *     "同一首"就走**有会员权益的那个源**（登录了网易云 = 网易云；
     *     没登录就用酷狗 —— 未登录的网易云对会员曲只给 45 秒，那不算"有权益"）。
     *   - **点名了源**（`点歌 酷狗 X` / 下拉选酷狗）→ 只搜那一家，**绝不偷偷换源**：
     *     用户明确说了用谁，换源就是骗他。
     *
     * `search.crossSource: false` 可退回旧行为（只搜 `netease.defaultSource`），
     * 留给"网慢、不想每次点歌都多打一个搜索"的人。
     */
    const cross = !(this.config.search && this.config.search.crossSource === false);
    const src = source || (cross ? 'auto' : this.config.netease.defaultSource);
    try {
      /**
       * **按网易云歌曲 ID 直接点播** —— 指令是 `点歌 ID 1234567`（2026-09-26 用户定的）。
       *
       * 为什么放在音源分支之前：ID 是唯一标识，一旦给了 ID 就没什么可"搜"的 ——
       * 直接取歌曲详情入队，既快又**不会配错歌**（搜关键词会把同名的另一首配上来，
       * 实测过「示例曲目2」被模糊匹配成完全不相关的歌）。
       *
       * 大小写不敏感（`ID`/`id`/`Id` 都认）：它只是"后面跟的是 ID 而不是歌名"的标记词，
       * 不是需要字符级精确的业务字面量（那种是"切歌"）。分隔符要求**有空格**
       * （跟点歌系指令一致，`点歌ID123` 紧贴着写不触发）。
       *
       * 弹幕与控制台**共用这一条路径**：控制台点歌框里直接填 `ID 1234567` 同样生效。
       */
      const asId = String(keyword).trim().match(/^id\s+(\d+)$/i);
      if (asId) return await this.orderSongById(asId[1], user);
      if (src === 'auto') return await this._orderAuto(keyword, user);
      if (src === 'local') {
        const hits = this.local.search(keyword, 5);
        if (!hits.length) { this.stats.rejected++; return this.notify('reject', `${user.uname}：本地曲库没找到「${keyword}」`); }
        return this._enqueue(hits[0], user);
      }
      if (src === 'bilibili') {
        const r = await this.bili.searchVideo(keyword, { pageSize: 5 });
        if (!r.ok || !r.results.length) { this.stats.rejected++; return this.notify('reject', `${user.uname}：B站没搜到「${keyword}」`); }
        const v = r.results[0];
        /**
         * **搜索点歌也要带 cid**（2026-09-26 修）：`searchVideo` 的结果里没有 cid，
         * 原来就这么入队了 —— 而缓存键与取流都按 `bvid + cid` 认视频，于是同一个
         * 视频"点播 BV 号"和"点歌 b站 关键词"各存一份缓存、互相不命中。
         * 这里补一次（`videoInfo` 内部有缓存，且 resolveStream 本来也要查），
         * 让曲目**从入队起就是完整的**；取不到就交给 resolveStream 再兜底一次。
         */
        let cid = null;
        try { cid = (await this.bili.videoInfo(v.bvid)).cid; } catch { /* 忽略 */ }
        return this._enqueue({
          source: 'bilibili', bvid: v.bvid, id: v.bvid, name: v.title,
          artists: [v.author], artistText: v.author, title: v.title, duration: parseDuration(v.duration), cover: v.cover,
          ...(cid ? { cid } : {}),
        }, user);
      }
      if (src === 'kugou') {
        const r = await this.kugou.search(keyword, { limit: 8 });
        if (!r.ok || !r.songs.length) {
          this.stats.rejected++;
          const why = r.msg || `酷狗没搜到「${keyword}」`;
          this.notify('reject', `${user.uname}：${why}`);
          return { ok: false, reason: r.ok ? 'notfound' : 'limit', msg: why, candidates: [] };
        }
        return this._enqueueBestMatch(keyword, r.songs, user);
      }
      const r = await this.netease.search(keyword, { limit: 8 });
      if (!r.ok || !r.songs.length) {
        this.stats.rejected++;
        const why = r.msg || `没搜到「${keyword}」`;
        this.notify('reject', `${user.uname}：${why}`);
        return { ok: false, reason: r.ok ? 'notfound' : 'limit', msg: why, candidates: [] };
      }
      return this._enqueueBestMatch(keyword, r.songs, user);
    } catch (e) {
      this.log('[engine] 搜索失败', e.message);
      return this.notify('error', `搜索失败：${e.message}`);
    }
  }

  /**
   * 跨源点歌（`auto`）：网易云与酷狗**并行搜**，再挑一条。
   *
   * 为什么并行、为什么不是"先搜 A，失败再搜 B"：
   *   · 并行时总延迟 ≈ 慢的那个（实测每个源 200~500ms），比"串行 + 失败重试"
   *     （最坏 2 倍 + 一次空等）好得多；
   *   · "先搜 A 再搜 B"只在 A **没结果**时救场，而真实痛点是"A 搜到了但不能播 /
   *     不是原唱"—— 那种失败在搜索阶段根本看不到（网易云会员曲照样返回结果，
   *     酷狗对没版权的歌返回一堆翻唱）。所以**必须两边都搜**才知道"有没有别的选择"。
   *
   * 挑的规则见 `_pickAcrossSources`：**同一首 → 走有权益的源；不同首 → 谁更匹配谁上**。
   */
  async _orderAuto(keyword, user) {
    const [n, k] = await Promise.all([
      this.netease.search(keyword, { limit: 8 })
        .catch((e) => ({ ok: false, msg: e.message, songs: [] })),
      (this.kugou
        ? this.kugou.search(keyword, { limit: 8 })
        : Promise.resolve({ ok: false, msg: '酷狗通道未启用', songs: [] }))
        .catch((e) => ({ ok: false, msg: e.message, songs: [] })),
    ]);
    const nSongs = (n.ok && n.songs) || [];
    const kSongs = (k.ok && k.songs) || [];

    if (!nSongs.length && !kSongs.length) {
      this.stats.rejected++;
      const errs = [];
      if (!n.ok) errs.push(`网易云：${n.msg}`);
      if (!k.ok) errs.push(`酷狗：${k.msg}`);
      const why = errs.length ? errs.join('；') : `两个曲库都没搜到「${keyword}」`;
      this.notify('reject', `${user.uname}：${why}`);
      return { ok: false, reason: (n.ok || k.ok) ? 'notfound' : 'limit', msg: why, candidates: [] };
    }

    const vips = await this._vipStates();
    const pick = this._pickAcrossSources(keyword, nSongs, kSongs, vips);
    const lowConf = pick.confidence < 0.45;
    if (lowConf) {
      this.log(`[engine] 点歌「${keyword}」相似度低(${pick.confidence.toFixed(2)})，改用搜索首选：${pick.best.name}`);
    }
    const out = this._enqueue(pick.best, user);
    if (out && out.ok) {
      /**
       * 把"为什么是这首"带回去：界面/日志能看出这次走了哪个源、两边是不是同一首。
       * 不写这一条的话，用户看到"点《晴天》播了周杰伦"只会以为撞对了，
       * 下次换成翻唱时完全没有线索。
       */
      out.source = pick.best.source;
      out.auto = {
        from: pick.from,
        same: pick.same,
        vip: pick.vip,
        vips: pick.vips,
        logins: pick.logins,
        netease: Number(pick.neteaseConf.toFixed(2)),
        kugou: Number(pick.kugouConf.toFixed(2)),
      };
      if (lowConf) {
        out.lowConfidence = true;
        out.candidates = pick.candidates.filter((s) => s !== pick.best).slice(0, 7);
      }
      this.log(
        `[engine] 点歌「${keyword}」→ ${pick.from}《${pick.best.name}》`
        + `（${pick.same ? '两边都有同一首，走有权益的源' : '按相似度取高'}：`
        + `网易云 ${pick.neteaseConf.toFixed(2)} / 酷狗 ${pick.kugouConf.toFixed(2)}）`,
      );
    }
    return out;
  }

  /**
   * 两个源的候选里挑一条。
   *
   * 规则（用户 2026-11-12 定的）：
   *   1. 只有一边有 → 就用那一边；
   *   2. 两边都有**同一首**（标题键相等，忽略版本标注）→ 走**有权益的源**：
   *      优先真正确认有会员的那一边（`_vipOf`：网易云看 `vipType`；酷狗用样本
   *      VIP 曲试取流），两边都有会员走网易云（音质更高），都判不出来才退回
   *      按登录态：登录的优先，都没登走酷狗（免登录给全曲，未登录的网易云对
   *      会员曲只给 45 秒试听）；
   *   3. 两边是**不同的歌** → 谁的关键词相似度高谁上；分数打平（差距 <0.02）
   *      时仍然归到有权益的源 —— 打平说明两个都"看起来对"，那就选能放全曲的。
   *
   * 为什么"同一首"用标题键而不是标题相似度：相似度是给"像不像"打分的，
   * 这里要回答的是"是不是同一首歌的两种版本"，括号里的 `(DJ版)`/`(Live)`
   * 必须忽略，否则同一首会被判成两首、然后按相似度把 DJ 版排到前面。
   */
  _pickAcrossSources(keyword, nSongs, kSongs, vipStates) {
    const kw = String(keyword || '').trim().toLowerCase();
    const pn = this._pickBestMatch(keyword, nSongs);
    const pk = this._pickBestMatch(keyword, kSongs);
    /**
     * 「有权益的源」= **真正确认有会员**的那一边，不是"登录了的那一边"：
     *   · 一边 yes、一边 no/unknown → 走 yes（这才是用户要的"哪边有 VIP 走哪边"）；
     *   · 两边都 yes → 网易云（320k/aac，音质比酷狗的 128k 高）；
     *   · 都问不出结论（`unknown`）→ 退回按登录态判断：登录的优先，都没登走酷狗
     *     （免登录就给全曲；未登录的网易云对会员曲只给 45 秒）。
     *
     * 为什么 `unknown` 不当作 `no`：酷狗那边只有"样本曲取流"一个判据，
     * 网络抖一下就会拿不到答案；把它当成"没会员"，会让有会员的用户被踢去只能试听的源。
     */
    const nLogin = !!(this.netease && this.netease.isLoggedIn);
    const kLogin = !!(this.kugou && this.kugou.isLoggedIn);
    const rank = { yes: 2, unknown: 1, no: 0 };
    const nVip = (vipStates && vipStates.netease) || 'unknown';
    const kVip = (vipStates && vipStates.kugou) || 'unknown';
    const vip = rank[nVip] === rank[kVip]
      ? (nLogin ? 'netease' : 'kugou')
      : (rank[nVip] > rank[kVip] ? 'netease' : 'kugou');
    const same = !!(pn.best && pk.best && titleKey(pn.best.name) === titleKey(pk.best.name));

    let best = null;
    let from = '';
    if (pn.best && pk.best) {
      if (same || Math.abs(pn.confidence - pk.confidence) < 0.02) {
        from = vip;
        best = vip === 'netease' ? pn.best : pk.best;
      } else if (pn.confidence > pk.confidence) {
        from = 'netease'; best = pn.best;
      } else {
        from = 'kugou'; best = pk.best;
      }
    } else if (pn.best) {
      from = 'netease'; best = pn.best;
    } else if (pk.best) {
      from = 'kugou'; best = pk.best;
    }

    const merged = [...nSongs, ...kSongs]
      .map((s) => ({ s, sim: this._scoreSong(kw, s) }))
      .sort((a, b) => b.sim - a.sim)
      .map((x) => x.s);

    return {
      best,
      from,
      same,
      vip,
      vips: { netease: nVip, kugou: kVip },
      logins: { netease: nLogin, kugou: kLogin },
      confidence: best ? this._scoreSong(kw, best) : 0,
      neteaseConf: pn.confidence,
      kugouConf: pk.confidence,
      candidates: merged,
    };
  }

  /**
   * 跨源搜索（控制台「只搜索 · 自动」用）：两边都搜，按关键词相似度合并排序。
   *
   * 与 `_orderAuto` 的区别只在"要不要入队"：这里把两个源的结果**一起列出来**
   * 让用户自己挑 —— 界面上每条都带着自己的 `source`，点哪条就用哪条播。
   */
  async searchAll(keyword, { limit = 10 } = {}) {
    const kw = String(keyword || '').trim();
    if (!kw) return { ok: true, songs: [], total: 0, sources: {} };
    const n = Math.max(3, limit);
    const [a, b] = await Promise.all([
      this.netease.search(kw, { limit: n }).catch((e) => ({ ok: false, msg: e.message, songs: [] })),
      (this.kugou ? this.kugou.search(kw, { limit: n }) : Promise.resolve({ ok: false, msg: '酷狗通道未启用', songs: [] }))
        .catch((e) => ({ ok: false, msg: e.message, songs: [] })),
    ]);
    const lk = kw.toLowerCase();
    const nList = (a.ok && a.songs) || [];
    const kList = (b.ok && b.songs) || [];
    const scored = (arr) => arr.map((s) => ({ s, sim: this._scoreSong(lk, s) }))
      .sort((x, y) => y.sim - x.sim);
    /**
     * 两家的**名额**：结果全按分数排时，同名曲会把另一个源整段挤掉 ——
     * 实测搜「无中生有 HOYO」，网易云那 8 条同名歌（0.85）把酷狗的正确答案
     * 挤到第 11 名外，列表里一条酷狗都没有，用户以为"自动只搜网易云"。
     * 既然规则是"两边都搜"，就保证每个有结果的源至少占 ceil(limit / 源数) 个名额，
     * 剩下的再按分数补；合并后仍按分数排，只是不再允许一家通吃。
     */
    const groups = [scored(nList), scored(kList)].filter((g) => g.length);
    const per = groups.length ? Math.max(1, Math.ceil(limit / groups.length)) : limit;
    const songs = groups
      .flatMap((g) => g.slice(0, per))
      .concat(groups.flatMap((g) => g.slice(per)))
      .sort((x, y) => y.sim - x.sim)
      .slice(0, limit)
      .map((x) => x.s);
    return {
      ok: !!(a.ok || b.ok),
      songs,
      total: songs.length,
      msg: [a.ok ? '' : `网易云：${a.msg}`, b.ok ? '' : `酷狗：${b.msg}`].filter(Boolean).join('；'),
      sources: {
        netease: { ok: !!a.ok, count: ((a.songs) || []).length },
        kugou: { ok: !!b.ok, count: ((b.songs) || []).length },
      },
    };
  }

  /**
   * 从搜索结果里挑一首入队。**网易云与酷狗共用这一条**（2026-11-12 抽出来）。
   *
   * 为什么不各写一份：两个源的曲库不同，但"该怎么挑"必须是同一个口径 ——
   * 同一句关键词在网易云挑的是原唱、在酷狗挑了 Live 版，用户只会觉得酷狗不准，
   * 而不是"两个源用两套匹配规则"。
   *
   * 取哪一首：**低置信度时信任搜索引擎自己的相关度排序**。
   *
   * 我这套相似度是二元组 Dice，遇到「假面骑士build」这种中日英混写、
   * 或者「孤勇」这种半截标题就算不出来（置信度很低）。而两个平台的搜索
   * 用的都是一套成熟的相关度模型，它的第 1 条通常就是对的。
   * 所以：我确信时用我的判断（能纠正"标题像但歌手不对"），
   * 我不确信时就用它的第 1 条 —— 而不是把选择甩回给用户。
   * 用户要的是"自动匹配一个最合适的然后开始播放"。
   */
  _enqueueBestMatch(keyword, songs, user) {
    const m = this._pickBestMatch(keyword, songs);
    const lowConf = m.confidence < 0.45;
    const picked = lowConf ? songs[0] : m.best;
    if (lowConf) {
      this.log(`[engine] 点歌「${keyword}」相似度低(${m.confidence.toFixed(2)})，改用搜索首选：${picked.name}`);
    }
    const out = this._enqueue(picked, user);
    // 匹配度不高时把候选一并带回去：界面能提示"不是这首？下面还有"，
    // 但**不阻塞播放** —— 先放上才是重点。
    if (out && out.ok && lowConf) {
      out.lowConfidence = true;
      out.candidates = m.candidates.filter((s) => s !== picked).slice(0, 7);
    }
    return out;
  }

  /** 直接点一首**已经拿到的**歌（搜索结果/候选按钮用，不再重新搜索，避免配错） */
  async orderSong(song, user, opts = {}) {
    if (!song || (!song.id && !song.bvid && !song.file)) {
      return { ok: false, reason: 'notfound', msg: '这首缺少可用的标识' };
    }
    return this._enqueue(song, user, opts);
  }

  async orderVideo(target, user) {
    const t = String(target || '').trim();
    if (!t) { this.stats.rejected++; return this.notify('reject', `${user.uname}：请附上 BV 号或视频链接`); }
    try {
      const info = await this.bili.videoInfo(t);
      /**
       * **多 P 视频要落到用户点的那一 P**（2026-09-27 修）。
       *
       * `videoInfo` 已经把 `cid` 换成那一 P 的了（分P号从 `?p=3` / `BV… p3` 里解析），
       * 这里再把**标题**拼清楚：信息栏要能看出点的是哪一 P，
       * 而且歌词匹配用分P名比用视频总标题准得多（见 resolveLyrics 里的 partTitle）。
       */
      const multi = info.pageCount > 1;
      const name = multi
        ? `${info.videoTitle} · P${info.page}${info.partTitle ? ' ' + info.partTitle : ''}`
        : info.videoTitle;
      return this._enqueue({
        source: 'bilibili', bvid: info.bvid, id: info.bvid,
        name, title: name,
        // 分P：去重键（queue.dedupeKey）与缓存键（cid）都靠它区分"同一视频的不同 P"
        page: info.page, pageCount: info.pageCount, partTitle: info.partTitle,
        videoTitle: info.videoTitle,
        artists: [info.owner], artistText: info.owner,
        duration: info.duration, cover: info.cover, cid: info.cid,
        // 信息栏要用的投稿信息（播放量/弹幕数/投稿时间）
        stats: info.stat, pubdate: info.pubdate, ownerFace: info.ownerFace,
      }, user);
    } catch (e) {
      this.stats.rejected++;
      return this.notify('error', `${user.uname}：视频解析失败（${e.message}）`);
    }
  }

  /**
   * 查 B站视频信息用的**带分P的键**：`BV1xx p3`。
   * `videoInfo` 会从末尾的 `pN` 认出分P号（见 api.pageRankOf）——
   * 少了它，补 cid / 找字幕都会落到**第一 P** 上。
   */
  _biliLookupKey(song) {
    if (!song) return '';
    return Number(song.page) > 1 ? `${song.bvid} p${Number(song.page)}` : String(song.bvid || '');
  }

  /**
   * **按网易云歌曲 ID 直接点播**（`点歌 ID 1234567`）—— 与 `orderVideo`（按 BV 号）对称。
   *
   * 给的是精确标识就不再搜索：`songDetail` 按 ID 取回**准确的那一首**，
   * 而关键词搜索可能把同名的另一首配上来（这是歌词/点歌配错的常见来源）。
   *
   * 入队后照常过黑名单（`_enqueue` 里）、照常进「已播放」记录、
   * 照常能被「加入已保存」—— 走的是与关键词点歌完全相同的那条路。
   *
   * @param {string|number} id 网易云歌曲 ID
   * @param {{uid?:any, uname?:string}} user 点歌人
   */
  async orderSongById(id, user) {
    const sid = String(id == null ? '' : id).trim();
    if (!/^\d+$/.test(sid)) {
      this.stats.rejected++;
      return this.notify('reject', `${user.uname}：歌曲 ID 应该是数字`);
    }
    try {
      const r = await this.netease.songDetail(sid);
      if (!r.ok) {
        this.stats.rejected++;
        return this.notify('error', `${user.uname}：按 ID 点歌失败（${r.msg || '接口错误'}）`);
      }
      const song = (r.songs || [])[0];
      if (!song) {
        this.stats.rejected++;
        return this.notify('reject', `${user.uname}：网易云没有 ID 为 ${sid} 的歌曲（可能已下架）`);
      }
      this.log(`[engine] 按 ID 点歌：${song.name} / ${song.artistText}（id=${song.id}）`);
      return this._enqueue(song, user);
    } catch (e) {
      this.stats.rejected++;
      return this.notify('error', `${user.uname}：按 ID 点歌失败（${e.message}）`);
    }
  }

  /**
   * @param {{force?:boolean}} opts force=true 表示**用户的显式动作**
   *   （控制台「再来一次」、候选按钮），要越过"刚放过就不给点"的去重规则。
   *   否则会出现"我点的是自己刚听完的那首，它却说已经有了"（实测被反馈）。
   */
  _enqueue(song, user, { force = false } = {}) {
    // 中央闸门：不管从弹幕、控制台还是歌单进来的曲目，都要过一遍黑名单。
    // 放在这里而不是各入口分别判断，是为了避免以后新增入口时漏掉。
    const verdict = this.blacklist.check(song);
    if (verdict.blocked) {
      this.stats.rejected++;
      this.stats.blocked++;
      this.notify('reject', `${user.uname || '系统'}：《${song.name || song.title}》不能播（${verdict.why}）`);
      return { ok: false, reason: 'blacklisted', msg: `已在黑名单：${verdict.why}`, rule: verdict.rule };
    }

    const r = this.queue.push(song, user, force ? { force: true } : undefined);
    this.stats.ordered++;
    if (!r.ok) {
      this.stats.rejected++;
      this.notify('reject', `${user.uname}：${r.msg}`);
      return r;
    }
    this.notify('ok', `${user.uname} 点了《${song.name || song.title}》，排在第 ${r.position} 位`);
    this.emit('change');
    /**
     * 入队后要不要**马上切到点歌队列**？规则（2026-09-27 按用户要求定稿）：
     *
     *   · **只要现在放的不是「点歌队列里的歌」** → 立刻切到点歌队列
     *     （闲时歌单 / 已保存歌单 / 手动打开的本地文件 / 任何队列之外的播放）
     *   · 正在放点歌队列里的歌 → 不动，新点歌老实排队
     *     （既有语义："引擎不会打断正在播放的歌"；本人/房管仍可用切歌指令）
     *
     * 判据是 `playingFromQueue`（这首歌**是不是从队列里取出来播的**），
     * 不是"歌单内容"也不是 `playingIdle` —— 后两者都只能描述"怎么进来的",
     * 于是"主播把整份歌单排进队列后再放出来"这种情形会被漏掉（用户实测报过）。
     *
     * 队列本身**照旧先来后到**：新点的歌 `push` 到队尾，抢占只是"开始放队列"
     * （= 播队首那首）—— 这样点了歌的人在队列前面有人时按顺序等，没人时立刻听到。
     * 这也和界面上的说明一致："点歌与打开本地文件一视同仁排队，按顺序播放"。
     */
    if (!this.track && this.playback.status === 'idle') this.next().catch(() => {});
    else if (!this.playingFromQueue) this._preemptForOrder().catch(() => {});
    return r;
  }

  /**
   * 把「正在放的那首」从待播里摘掉（如果有）。
   *
   * 它已经在放了，**不该再排一次** —— 留着会变成"下一首还是它"。
   * 什么时候会留下：主播点「整份排进当前队列」时，在放的那首也在列表里，
   * 于是被一起排进了队列（实测：`待播=[正在放的甲, 乙, 丙…]`）。
   * 后果不止"多放一遍"：有人点歌时抢占 → `queue.next()` 取到 items[0] = 正在放的它
   * → **把同一首重新载入一遍**，界面上看就是"点歌没反应、还是那首在放"。
   *
   * @returns {number} 摘掉了几条
   */
  _dropPlayingFromQueue() {
    if (!this.track) return 0;
    const key = dedupeKeyOf(this.track);
    let n = 0;
    for (let i = this.queue.items.length - 1; i >= 0; i--) {
      if (this.queue.items[i].key === key) { this.queue.items.splice(i, 1); n++; }
    }
    if (n) this.queue.emit('change', this.queue.list());
    return n;
  }

  /**
   * **点歌优先**：现在放的不是「点歌队列里的歌」时，新点歌立刻让位给队列。
   *
   * 判据是 `playingFromQueue`：正在放点歌队列里的歌（观众点的、或主播自己排进
   * 队列的）就不动 —— 新点歌照旧排队（"引擎不会打断正在播放的歌"）。
   * 除此之外一律让位：闲时歌单、已保存歌单、手动打开的本地文件……
   *
   * 抢占 = **开始放队列**（播队首）：
   *   · 队列本来空 → 队首就是刚点的这首 → 点歌的人立刻听到
   *   · 队列里已经有人排队 → 新点的排在队尾，先放队首那首（先来后到）
   *
   * 切走的这首走和手动切歌一样的记账路径：`_rememberHistory` 会因为
   * `playingIdle === true` 而**不把它记进「已播放」**（已保存歌单播的不算点播记录），
   * 只进 `recentPlayed` 给「近期不重复」用。
   *
   * @returns {Promise<boolean>} 是否真的抢占了
   */
  async _preemptForOrder(note = '') {
    if (!this.track || this.playingFromQueue) return false;

    // 先摘掉"正在放的那首"的重复项（整份排进队列会造出来），
    // 否则下一步取到的就是它自己 —— 那等于把同一首重新载入一遍，看着像"没切"
    const dropped = this._dropPlayingFromQueue();
    if (dropped) {
      this.log(`[engine] 抢占前摘掉待播里重复的《${this.track.name || this.track.title}》${dropped} 条`);
    }
    if (!this.queue.items.length) return false;   // 队列里没有别人等着 → 不用折腾

    // 先把点歌前的本地播放现场记下来（直播 / 未直播都记）：
    //   · 未直播：点歌队列全部播完后原样接回（歌单 / 已收录曲目 / 闲时序列）
    //   · 直播中：点歌队列播完后只接回「闲时歌单」的现场（同一首、同一进度）；
    //     点歌前若在放手动歌单/已收录，仍按原逻辑转到闲时歌单，见 next()
    this._suspendLocalPlayback();

    if (process.env.NEKOFM_TRACE === '1') {
      this.log(`[engine] 抢占：${this.track.name || this.track.title} → `
        + `${(this.queue.items[0] || {}).song && this.queue.items[0].song.name}`);
    }
    this.notify('info', note || '有人点歌了，切到点歌队列');
    this.stats.skipped++;                          // 与手动切歌一致地记一次
    await this.next({ force: true });
    return true;
  }

  /**
   * 记录「被点歌抢占前」的本地播放现场（直播 / 未直播都会调用）。
   *
   * 记三样东西：来源（歌单 / 已收录 / 闲时）、序列与游标（播到第几首）、
   * 以及歌曲内的播放秒数（点歌结束后回到同一首的同一进度）。
   * 现场只保存一份：连续点歌时后续点歌都在放队列，不会再次走到 _preemptForOrder。
   * 直播中记下的手动歌单现场不会被接回（next() 会丢弃并走闲时歌单），只有闲时现场会被恢复。
   */
  _suspendLocalPlayback() {
    if (!this.track || !this.playingIdle) return;
    const position = Math.max(0, Number(this.playback && this.playback.position) || 0);
    if (this._manualSource && Array.isArray(this._playSeq) && this._playSeq.length && this._playIdx >= 0) {
      const cur = this._playSeq[this._playIdx];
      if (!cur) return;
      const src = { ...this._manualSource };
      this._suspended = {
        kind: 'manual',
        src,
        seq: this._playSeq.slice(),
        idx: this._playIdx,
        songKey: dedupeKeyOf(cur),
        sig: this._playSeqSig || this._manualSig(src),
        position,
        pendingSavedEntry: !!this._pendingSavedEntry,
      };
      this.log(`[engine] 点歌前现场已记录：${this._manualLabel(src)} 第 ${this._playIdx + 1}/${this._playSeq.length} 首 @${Math.round(position)}s`);
      return;
    }
    // 直播闲时：歌曲列表按原顺序展示，实际播放由模式决定；现场保存当前曲与已抽到的队列历史，
    // 点歌结束后原曲原进度接回，随机窗口/顺序位置/上一首都还能按原样继续。
    if (!this._manualSource && this.streaming && this.track) {
      const cur = this.track;
      const drawn = Array.isArray(this._idleDrawn) ? this._idleDrawn.slice() : [];
      if (!drawn.length || dedupeKeyOf(drawn[drawn.length - 1]) !== dedupeKeyOf(cur)) drawn.push(cur);
      this._suspended = {
        kind: 'idle',
        live: true,
        song: cur,
        drawn,
        songKey: dedupeKeyOf(cur),
        sig: this._idleSig(),
        position,
      };
      this.log(`[engine] 点歌前现场已记录：闲时歌单《${cur.name || cur.title || '未知'}》 @${Math.round(position)}s`);
      return;
    }
    if (!this._manualSource && Array.isArray(this._idleSeq) && this._idleSeq.length && this._idleIdx >= 0) {
      const cur = this._idleSeq[this._idleIdx];
      if (!cur) return;
      this._suspended = {
        kind: 'idle',
        idx: this._idleIdx,
        songKey: dedupeKeyOf(cur),
        sig: this._idleSeqSig || this._idleSig(),
        position,
      };
      this.log(`[engine] 点歌前现场已记录：闲时歌单 第 ${this._idleIdx + 1}/${this._idleSeq.length} 首 @${Math.round(position)}s`);
    }
  }

  /**
   * 把 _suspended 的现场恢复成"下一首"（点歌队列已空时由 next() 调用；
   * 直播中只会传入 kind='idle' 的闲时现场）。
   * 返回带 resumeAt 的待播项；来源已不可用 / 目标曲已被删时返回 null（由调用方按原流程继续）。
   */
  async _resumeSuspended(sus) {
    if (!sus) return null;
    if (sus.kind === 'manual') {
      const src = sus.src;
      if (!src) return null;
      if (sus.pendingSavedEntry) {
        const cur = Array.isArray(sus.seq) ? sus.seq[Number(sus.idx) || 0] : null;
        if (!cur) return null;
        this._manualSource = { ...src };
        this._playSeq = [cur];
        this._playIdx = 0;
        this._playSeqSig = this._manualSig(src);
        this._pendingSavedEntry = true;
        const item = this._manualItem(cur, this._manualSource);
        item.resumeAt = sus.position || 0;
        return item;
      }
      const poolNow = this._manualPool(src);
      if (!poolNow.length) return null;
      const sigNow = this._manualSig(src);
      const playable = poolNow.filter((s) => s && !this.blacklist.check(s).blocked);
      if (!playable.length) return null;
      let seq;
      let idx;
      if (this.playMode === 'shuffle') {
        const song = sus.songKey ? playable.find((s) => dedupeKeyOf(s) === sus.songKey) : null;
        if (!song) return null;
        seq = [song];
        idx = 0;
      } else {
        const same = sigNow === sus.sig && Array.isArray(sus.seq) && sus.seq.length;
        seq = same ? sus.seq.slice() : playable.slice();
        seq = seq.filter((s) => s && !this.blacklist.check(s).blocked);
        if (!seq.length) return null;
        idx = -1;
        const oldIdx = Number(sus.idx);
        if (same && Number.isInteger(oldIdx) && seq[oldIdx] && sus.songKey && dedupeKeyOf(seq[oldIdx]) === sus.songKey) {
          idx = oldIdx;
        } else if (sus.songKey) {
          idx = seq.findIndex((s) => dedupeKeyOf(s) === sus.songKey);
        }
        if (idx < 0) idx = Math.max(0, Math.min(Number(sus.idx) || 0, seq.length - 1));
      }
      this._manualSource = { ...src };
      this._playSeq = seq;
      this._playSeqSig = sigNow;
      this._playIdx = idx;
      const item = this._manualItem(seq[idx], this._manualSource);
      item.resumeAt = sus.position || 0;
      return item;
    }
    if (sus.kind === 'idle') {
      if (!this._idleConfig().enabled) return null;
      const sigNow = this._idleSig();
      if (sus.live) {
        if (!sus.song || this.blacklist.check(sus.song).blocked) return null;
        const drawn = Array.isArray(sus.drawn) && sus.drawn.length ? sus.drawn.slice() : [sus.song];
        if (dedupeKeyOf(drawn[drawn.length - 1]) !== dedupeKeyOf(sus.song)) drawn.push(sus.song);
        this._idleDrawn = drawn.slice(-500);
        this._idleSeq = null;
        this._idleIdx = -1;
        this._idleSeqSig = sigNow;
        const item = this._idleItem(sus.song);
        item.resumeAt = sus.position || 0;
        return item;
      }
      // 点歌期间改过播放模式/闲时配置/曲池，或 setPlayMode 清掉了序列 → 按当前设置重建序列，
      // 仍按去重键找回被打断的那首并继承进度（不能直接放弃，否则会从头放别的歌）。
      if (sigNow !== sus.sig || !Array.isArray(this._idleSeq) || !this._idleSeq.length) {
        this._idleSeq = await this._idleSequence();
        this._idleSeqSig = sigNow;
        this._idleIdx = -1;
      }
      if (!Array.isArray(this._idleSeq) || !this._idleSeq.length) return null;
      let idx = sus.songKey ? this._idleSeq.findIndex((s) => dedupeKeyOf(s) === sus.songKey) : -1;
      if (idx < 0) idx = Math.max(0, Math.min(Number(sus.idx) || 0, this._idleSeq.length - 1));
      this._idleIdx = idx;
      const item = this._idleItem(this._idleSeq[idx]);
      item.resumeAt = sus.position || 0;
      return item;
    }
    return null;
  }

  // ================================================================ 演练模式
  /**
   * 开启演示：用一套假曲目 + 假歌词驱动虚拟进度，**不联网、不出声**。
   * 目的：调叠加层样式 / 验证歌词与信息栏时，不必真的去放一首歌。
   * 所有渲染路径与真实播放完全一致（走同一条 state/lyrics 广播）。
   * @param {{seconds?:number, requester?:object}} opts
   */
  startDemo({ seconds = 45, requester = DEMO_REQUESTER } = {}) {
    if (this._demo) this.stopDemo();
    const { DEMO_LRC, DEMO_YRC, DEMO_TLYRIC, DEMO_SONG, DEMO_DURATION } = require('../core/demo');

    // 备份现场，结束后原样恢复
    this._demo = {
      prevTrack: this.track,
      prevMeta: this.trackMeta,
      prevTimeline: this.lyricTimeline,
      prevRev: this.lyricRev,
      prevSource: this.lyricSource,
      prevPlayback: { ...this.playback },
      timer: null,
      stopTimer: null,
    };

    this.track = DEMO_SONG;
    this.trackMeta = { requester, requestedAt: Date.now(), startedAt: Date.now() };
    this.lyricTimeline = buildTimeline({ lrc: DEMO_LRC, yrc: DEMO_YRC, tlyric: DEMO_TLYRIC });
    this.lyricSource = 'demo';
    this.lyricRev++;
    this.playback = { ...this.playback, status: 'playing', position: 0, duration: DEMO_DURATION, error: '' };

    const t0 = Date.now();
    this._demo.timer = setInterval(() => {
      if (!this._demo) return;
      // 循环播放演示素材，方便反复看效果
      this.playback.position = ((Date.now() - t0) / 1000) % DEMO_DURATION;
    }, 100);
    if (seconds > 0) {
      this._demo.stopTimer = setTimeout(() => this.stopDemo(), seconds * 1000);
    }
    this.notify('info', `演示模式已开启（${seconds} 秒后自动结束）—— 叠加层现在应显示歌词与信息栏`);
    this.emit('change');
    return { ok: true, seconds, duration: DEMO_DURATION, lines: this.lyricTimeline.lines.length };
  }

  stopDemo() {
    if (!this._demo) return { ok: false, msg: '当前没有在演示' };
    const d = this._demo;
    clearInterval(d.timer);
    clearTimeout(d.stopTimer);
    this._demo = null;
    this.track = d.prevTrack;
    this.trackMeta = d.prevMeta;
    this.lyricTimeline = d.prevTimeline;
    this.lyricSource = d.prevSource;
    this.lyricRev++;
    this.playback = d.prevPlayback;
    this.notify('info', '演示模式已结束');
    this.emit('change');
    return { ok: true };
  }

  get demoRunning() { return !!this._demo; }

  // ================================================================ 本地音乐
  /**
   * 打开（播放）若干本地音频文件。
   * 支持两种来源：用户在原生对话框里选的文件、或直接给的路径。
   * @param {string[]} paths
   * @param {{enqueue?:boolean, play?:boolean, user?:object}} [opts]
   */
  async openLocalFiles(paths = [], { enqueue = true, play = true, user = { uname: '本地打开' } } = {}) {
    const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    if (!list.length) return { ok: false, msg: '没有选择文件' };

    const { added, skipped } = await this.local.addFiles(list);
    if (!added.length) return { ok: false, msg: '选中的文件都不是可识别的音频格式', skipped };

    let queued = 0;
    let deduped = 0;
    if (enqueue) {
      for (const t of added) {
        // **force:true** —— 这是控制台里的显式操作，不是弹幕点歌。
        // 不加的话，一首几分钟前放过的歌会被队列的"近期去重"挡掉，
        // 用户点了「打开文件」却什么都不发生（我自己排查时踩到过）。
        // 防刷屏的限制该管弹幕，不该管主播自己的操作。
        const r = this.queue.push(
          { ...t, source: 'local' },
          { uid: 'local', uname: user.uname, isAnchor: true },
          { urgent: true, force: true },
        );
        if (r.ok) queued++;
        else deduped++;
      }
    }

    // 想放的那首**正好就是当前这首** → 从头重播（点「打开」的预期就是听到它）
    const isCurrent = this.track && added.some((t) => t.file === this.track.file);
    if (play && !queued && isCurrent) {
      await this.load(this.track, this.trackMeta || {});
      this.notify('info', `重新播放：${this.track.name || this.track.title}`);
      this.emit('change');
      return { ok: true, added: added.map((t) => ({ name: t.name, file: t.file })), queued: 0, restarted: true, skipped };
    }

    this.notify('info', `已打开 ${added.length} 个本地文件${queued ? `，入队 ${queued} 首` : ''}${!queued && deduped ? '（已在队列中）' : ''}${skipped.length ? `（${skipped.length} 个跳过）` : ''}`);

    // 空闲就直接播第一首（"打开"这个动作的默认预期就是马上放）
    if (play && queued && !this.track) await this.next();
    this.emit('change');
    return { ok: true, added: added.map((t) => ({ name: t.name, file: t.file, duration: t.duration })), queued, skipped };
  }

  /**
   * 打开一个文件夹加入曲库并扫描。
   * 会写进 config.local.dirs（持久化），下次启动自动加载。
   */
  async openLocalFolder(dir, { persist = true } = {}) {
    if (!dir || !fs.existsSync(dir)) return { ok: false, msg: '目录不存在：' + dir };
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return { ok: false, msg: '这不是一个目录：' + dir };

    const dirs = this.config.local.dirs || (this.config.local.dirs = []);
    if (!dirs.includes(dir)) dirs.push(dir);
    this.config.local.enabled = true;
    this.local.dirs = dirs;

    const tracks = await this.local.scan({ force: true });
    this.notify('info', `已加入曲库目录：${dir}（当前共 ${tracks.length} 首）`);
    this.emit('change');
    return { ok: true, dir, total: tracks.length, persist };
  }

  /** 移除一个曲库目录（已在队列/在放的歌不受影响） */
  removeLocalFolder(dir) {
    const dirs = this.config.local.dirs || [];
    const i = dirs.findIndex((d) => path.resolve(d) === path.resolve(dir));
    if (i < 0) return { ok: false, msg: '曲库里没有这个目录' };
    const [removed] = dirs.splice(i, 1);
    this.local.dirs = dirs;
    this.emit('change');
    return { ok: true, dir: removed };
  }

  /** 列出本地曲库（支持关键词过滤与分页），供控制台浏览 */
  listLocal(keyword = '', { limit = 200, offset = 0 } = {}) {
    const all = keyword ? this.local.search(keyword, 1000) : this.local.tracks;
    const page = all.slice(offset, offset + limit);
    return {
      ok: true,
      total: all.length,
      libraryTotal: this.local.tracks.length,
      dirs: this.config.local.dirs || [],
      adhoc: this.local.extraFiles ? this.local.extraFiles.size : 0,
      tracks: page.map((t) => ({
        name: t.name,
        title: t.title,
        source: 'local',
        artistText: t.artistText,
        duration: t.duration,
        file: t.file,
        adhoc: !!t.openedAdhoc,
        cover: this.coverUrlFor(t),
        // 本地元数据整理（Wave1）：列表与 localSearch 的完整曲目对象保持同一组字段
        artists: t.artists || [],
        album: t.album || '',
        albumArtist: t.albumArtist || '',
        genre: t.genre || '',
        year: t.year || '',
        track: t.track || '',
        disc: t.disc || '',
        composer: t.composer || '',
        comment: t.comment || '',
        bitrate: t.bitrate || 0,
        sampleRate: t.sampleRate || 0,
        channels: t.channels || 0,
        codec: t.codec || '',
        hasEmbeddedCover: !!t.hasEmbeddedCover,
        metaSource: t.metaSource || null,
        missingFields: t.missingFields || [],
      })),
    };
  }

  // ================================================================ 黑名单
  /** 把内存里的黑名单状态写回 config，供上层持久化 */
  syncBlacklistToConfig() {
    this.config.blacklist = this.blacklist.toJSON();
    return this.config.blacklist;
  }

  /**
   * 一键拉黑某个曲目。自动挑规则类型（视频→BV 号，正式曲→歌曲 ID，
   * 本地曲/无 ID→标题关键词），免得用户自己纠结该填哪种。
   */
  blockTrack(song, { asKeyword = false, note = '' } = {}) {
    if (!song) return { ok: false, msg: '没有可拉黑的曲目' };
    if (song.source === 'bilibili' && song.bvid) {
      return this.blacklist.add({ type: 'bvid', value: song.bvid, note: note || `${song.name || ''}（视频）` });
    }
    if (asKeyword) {
      return this.blacklist.add({ type: 'keyword', value: String(song.name || song.title || '').trim(), note: note || '拉黑同名歌曲' });
    }
    if (song.id != null && song.source !== 'local') {
      return this.blacklist.add({ type: 'song', value: String(song.id), note: note || `${song.name || ''} - ${song.artistText || ''}` });
    }
    return this.blacklist.add({ type: 'keyword', value: String(song.name || song.title || '').trim(), note: note || '本地曲目' });
  }

  // ================================================================ 歌单导入
  /**
   * 导入一个网易云歌单（支持 ID / 链接 / 分享短链）。
   * 流程：解析 ID → 取全量曲目 → **过黑名单** → 汇入「已保存播放列表」
   * → 记录到 config.playlists.imported。
   *
   * 默认**进「已保存播放列表」而不是点播队列**（2026-09-26 用户要求）：
   * 导入是"备货"，不是"现在就要播"；整单塞进队列会立刻盖掉观众点的歌。
   * 想直接排进当前队列仍可显式传 `autoQueue: true`。
   *
   * @param {{input:string, limit?:number, filterBlacklist?:boolean, toSaved?:boolean, autoQueue?:boolean}} opts
   */
  async importPlaylist({ input, limit = 0, filterBlacklist = true, toSaved = true, autoQueue = false } = {}) {
    const parsed = await this.netease.resolvePlaylistId(input);
    if (!parsed.ok) return { ok: false, msg: parsed.msg };

    const pl = await this.netease.playlist(parsed.id, { limit });
    if (!pl.ok) return { ok: false, msg: pl.msg || '歌单拉取失败' };

    const all = pl.tracks || [];
    const { kept, blocked } = filterBlacklist
      ? this.blacklist.filter(all)
      : { kept: all, blocked: [] };

    // 记录到已导入列表（按 id 去重，重复导入只更新时间与曲目数）
    const list = this.config.playlists.imported || (this.config.playlists.imported = []);
    const rec = {
      id: String(pl.id),
      name: pl.name,
      cover: pl.cover || '',
      trackCount: pl.trackCount || all.length,
      fetched: all.length,
      /** 网易云没给全时留个痕（多半是没登录），排查"怎么又只进来几首"时靠它 */
      truncated: !!pl.truncated,
      importedAt: Date.now(),
      lastQueuedAt: null,
      via: parsed.via,
    };
    const idx = list.findIndex((x) => x.id === rec.id);
    if (idx >= 0) list[idx] = { ...list[idx], ...rec };
    else list.push(rec);

    let savedAdded = 0;
    let savedDup = 0;
    if (toSaved && kept.length) {
      const r = this.savedAddMany(kept, { uname: `歌单《${pl.name}》` });
      savedAdded = r.added;
      savedDup = r.dup;
    }

    let queued = 0;
    if (autoQueue) queued = this.queueTracks(kept, `歌单《${pl.name}》`);

    /**
     * 通知里必须说清两件事，否则用户只能看到"怎么才进来几首"：
     *   · 被网易云截断（fetched < trackCount）—— 通常是没登录网易云
     *   · 有多少首被黑名单拦下
     */
    let msg = `已导入歌单《${pl.name}》共 ${all.length} 首`;
    if (pl.truncated) msg += `（歌单实际 ${pl.trackCount} 首，网易云只给了 ${all.length} 首 —— 多半是没登录网易云）`;
    if (blocked.length) msg += `，其中 ${blocked.length} 首被黑名单拦下`;
    if (toSaved) msg += `；已收录 ${savedAdded} 首${savedDup ? `（跳过重复 ${savedDup} 首）` : ''}`;
    if (autoQueue) msg += `；已入队 ${queued} 首`;
    this.notify(pl.truncated ? 'warn' : 'info', msg);

    this.emit('change');
    return {
      ok: true,
      playlist: { id: rec.id, name: rec.name, cover: rec.cover, trackCount: rec.trackCount, fetched: all.length },
      blockedCount: blocked.length,
      blockedPreview: blocked.slice(0, 5).map((b) => ({ name: b.song.name, why: b.why })),
      truncated: !!pl.truncated,
      savedAdded,
      savedDup,
      queued,
      tracks: kept,
    };
  }

  /** 把一批曲目塞进队列；返回成功条数 */
  queueTracks(tracks, by = '系统') {
    let n = 0;
    for (const t of tracks || []) {
      const r = this.queue.push(t, { uid: 'playlist', uname: by, isAnchor: true });
      if (r.ok) n++;
    }
    if (n && !this.track && this.playback.status === 'idle') this.next().catch(() => {});
    this.emit('change');
    return n;
  }

  /** 把已导入歌单重新整单入队 */
  async requeuePlaylist(id, { limit = 0, filterBlacklist = true } = {}) {
    const pl = await this.netease.playlist(id, { limit });
    if (!pl.ok) return { ok: false, msg: pl.msg || '歌单拉取失败' };
    const all = pl.tracks || [];
    const { kept, blocked } = filterBlacklist ? this.blacklist.filter(all) : { kept: all, blocked: [] };
    const queued = this.queueTracks(kept, `歌单《${pl.name}》`);
    const list = this.config.playlists.imported || [];
    const rec = list.find((x) => String(x.id) === String(id));
    if (rec) {
      rec.lastQueuedAt = Date.now();
      rec.fetched = all.length;
      rec.trackCount = pl.trackCount || rec.trackCount;
      rec.truncated = !!pl.truncated;
    }
    this.notify(pl.truncated ? 'warn' : 'info',
      `《${pl.name}》入队 ${queued}/${all.length} 首${pl.truncated ? `（歌单实际 ${pl.trackCount} 首 —— 网易云没给全，多半是没登录）` : ''}${blocked.length ? `（${blocked.length} 首被黑名单拦下）` : ''}`);
    return {
      ok: true, name: pl.name, queued, total: all.length,
      blockedCount: blocked.length, truncated: !!pl.truncated,
    };
  }

  removeImportedPlaylist(id) {
    const list = this.config.playlists.imported || [];
    const i = list.findIndex((x) => String(x.id) === String(id));
    if (i < 0) return { ok: false, msg: '没有这条导入记录' };
    const [removed] = list.splice(i, 1);
    this.emit('change');
    return { ok: true, playlist: removed };
  }

  // ================================================================ 播放流转
  /**
   * 下一首。行为由播放模式决定（点歌队列 / 本地歌单 / 闲时歌单一视同仁）：
   *   order      队列 FIFO，空了就停（除非闲时歌单接着顶上）
   *   repeat-all 队列空了把历史重新排一遍，循环往复
   *   repeat-one 一直重播当前这首（用户显式切歌时传 force=true 才会真的换）
   *   shuffle    从待播里随机抽一首；放完即移出（不再补抽）
   * 队列真的空了时会尝试**闲时歌单**顶上（如果开了）。
   */
  async next({ force = false } = {}) {
    // 切歌了 → 之前那轮"下一首预载"的计时器没意义了（结果会按 _loadSeq 丢掉）
    clearTimeout(this._preloadTimer);
    /**
     * 旧的「点歌前现场」只对仍然在播的现场有效：track 已被清空（停止/外部复位）
     * 后再 next，绝不该把很久以前记下的歌单接回来。
     */
    if (!this.track) this._suspended = null;
    /**
     * **快照"即将被切走的这首是不是闲时/已保存歌单"**（2026-09-26 修）。
     *
     * 必须在这里存下来：下面队列空的时候会走闲时回退，而那段代码会
     * **先把 `this.playingIdle` 改成 true**，之后才调 `_rememberHistory()`。
     * 不先快照的话，一首**队列里**播的歌会被误判成"闲时曲"而漏记进「已播放」
     * （实测复现：队列刚放完一首、再切一下，那首歌就丢了）。
     */
    const wasIdle = this.playingIdle;
    // ---------------------------------------------------------------
    // 播放语义（2026-12-27 按用户要求统一）：点歌队列同样服从播放模式 ——
    //   · 顺序：顺着待播列表一首首放；播完哪首就从待播移除、记进「已播放」
    //   · 随机：每一首从剩余待播里随机抽；放完即移出，不重复抽已放过的
    //   · 单曲循环：停在当前这首反复重播，待播列表原样不动；显式切歌(force)才换
    //   · 列表循环：队列清空后仍按原逻辑回填历史循环（若有点歌前现场/闲时歌单会先接回）
    // ---------------------------------------------------------------
    const idleMode = this.playMode;

    // 单曲循环：本地歌单（playingIdle）与点歌队列（playingFromQueue）都生效
    if (idleMode === 'repeat-one' && !this._pendingSavedEntry && (this.playingIdle || this.playingFromQueue) && this.track && !force) {
      this.stats.played++;
      await this.load(this.track, this.trackMeta || {});
      return { song: this.track, repeat: true };
    }

    // ---- 取队列下一首（顺序取队首；随机抽一首）
    let item = this.queue.next(idleMode);
    /** 这首歌是不是"从点歌队列里取出来播的"（闲时顶上 / 列表循环回填另算，见下） */
    let fromQueue = !!item;
    // 点歌队列有货 → 手动歌单序列让位（之后队列空了由闲时接管）
    if (item) this._clearManualSource();

    // ---- 队列空了：先看闲时歌单，再看列表循环，最后才是停
    if (!item) {
      /**
       * 点歌队列刚播完（队列里没有任何待播项了）→ 处理点歌前记下的现场：
       *   · 未直播：回到点歌前的本地列表（歌单 / 已收录 / 闲时序列）被打断的那首，继承进度
       *   · 直播中：只接回「闲时歌单」被打断的那首（同一首、同一进度），
       *     不回到手动歌单/已收录；点歌前若在放手动列表，丢弃现场交给下面的闲时歌单分支
       * 现场只消费一次；恢复失败（歌单被删/清空等）就按原流程继续。
       */
      if (this._suspended) {
        const sus = this._suspended;
        this._suspended = null;
        if (!this.streaming || sus.kind === 'idle') {
          const resumed = await this._resumeSuspended(sus);
          if (resumed) {
            item = resumed;
            this.playingIdle = true;
            const backLabel = sus.kind === 'manual' ? this._manualLabel(this._manualSource) : '闲时歌单';
            this.notify('info', `点歌队列已播完，回到${backLabel}继续播放《${resumed.song.name || resumed.song.title}》`);
          } else {
            this.log('[engine] 点歌前的本地列表现场已失效或不完整，按原流程继续');
          }
        } else {
          this.log('[engine] 点歌队列播完：直播中 → 转到闲时歌单（不回到点歌前的手动歌单/已收录列表）');
        }
      }
      // 手动播放（已保存/用户歌单）进行中 → 先沿手动序列走，不被闲时配置干扰
      if (!item && this._manualSource) {
        const manualItem = await this._nextManualTrack();
        if (manualItem) {
          item = manualItem;
          this.playingIdle = true;
        }
      }
      let idleItem = null;
      if (!item && !this._suppressIdle) idleItem = await this._nextIdleTrack();
      if (!item && idleItem) {
        item = idleItem;
        this.playingIdle = true;
        this._clearManualSource();
      } else if (!item && idleMode === 'repeat-all' && this.history.length) {
        // 列表循环：把历史倒回队列（保留点歌人信息），清空历史避免再次递归
        const back = this.history.splice(0, this.history.length).reverse();
        for (const h of back) {
          this.queue.push(
            h.song,
            { uid: (h.meta && h.meta.requester && h.meta.requester.uid) || 'history', uname: (h.meta && h.meta.requester && h.meta.requester.uname) || '历史', isAnchor: true },
            { force: true },   // 内部回填：绕过去重，"刚放过"在这里是正常的
          );
        }
        item = this.queue.next();
        fromQueue = !!item;
        if (item) this.notify('info', `列表循环：已把 ${back.length} 首重新排入队列`);
      }
    }

    if (!item) {
      this._stopPlaybackAsFinished(wasIdle);
      return null;
    }

    this._rememberHistory(wasIdle);
    this.stats.played++;
    /**
     * 记录"这一首是不是点歌队列之外的曲目"（闲时歌单 / 已保存歌单）。
     * 播放模式只对**队列之外**的播放生效；从队列里取歌时必须把它重置，
     * 否则放完闲时曲再放点歌队列的歌，还会被当成闲时曲去套单曲循环。
     */
    this.playingIdle = !!(item.fromIdle || (item.song && !item.uid));
    /**
     * 「点歌优先」的两条判据（见 `_enqueue` / `playSavedGuard`）：
     *   · `playingFromQueue` —— 是不是从点歌队列取出来播的
     *     → 不是在放队列里的歌，有人点歌就立刻让位
     *   · `playingOrdered`   —— 而且那一条确实是真人点播的
     *     → 直播中它决定"能不能自由选曲"（播观众点的歌时不给抢）
     */
    this.playingFromQueue = fromQueue;
    this.playingOrdered = fromQueue && isOrderedItem(item);
    // 恢复现场的那一项带 resumeAt（歌曲内秒数）→ 回到被打断时同一首的同一进度
    const resumeAt = Math.max(0, Number(item.resumeAt) || 0);
    await this.load(item.song, {
      requester: item.uid
        ? { uid: item.uid, uname: item.uname }
        : { uid: 'idle', uname: this.playingIdle ? '闲时歌单' : '' },
      requestedAt: item.requestedAt || Date.now(),
      ...(resumeAt > 0 ? { resumeAt } : {}),
    });
    return item;
  }

  /**
   * 把「列表里的曲目已经全部放完（或全被手动移出）」统一收尾成无播放任务：
   * 作废在途载入、记下刚播完/刚被中止的当前曲、清空曲目与来源标记，并通知播放器停播。
   */
  _stopPlaybackAsFinished(wasIdle = this.playingIdle) {
    // 关键：递增载入序号，作废仍在飞行中的 load()，避免它晚到后把状态写回来
    this._loadSeq++;
    if (process.env.NEKOFM_TRACE === '1') this.log(`[engine] 列表已空，作废在途载入 → seq=${this._loadSeq}`);
    this._rememberHistory(wasIdle);
    this.track = null;
    this.trackMeta = null;
    this.streamUrl = '';
    this.lyricTimeline = { meta: {}, lines: [] };
    this.lyricRev++;
    this.playingIdle = false;
    this.playingFromQueue = false;
    this.playingOrdered = false;
    this._clearManualSource();
    this._idleHidden = new Set();
    this._idleDrawn = [];
    this._idleAfterRemovalKey = null;
    this._suspended = null;
    this.playback = { ...this.playback, status: 'idle', position: 0, duration: 0, error: '' };
    this.emit('player', { action: 'stop' });
    this.emit('change');
  }

  /**
   * 记录"当前这首已经放过了"（在 next() 里于切换**之前**调用）。
   *
   * 2026-09-26 按用户要求拆成两份记录：
   *   · `recentPlayed` —— **所有**播过的歌（含已保存歌单/闲时），
   *     只服务于闲时歌单的「近期不重复」
   *   · `history`      —— **只记点歌队列里播的歌**，这才是用户看到的「已播放」
   *
   * 判别依据是 `this.playingIdle`：调用时它描述的还是**即将被切走的这首**
   * 是不是"队列之外"的播放（next() 是在这之后才重新赋值的）。
   */
  _rememberHistory(wasIdle = this.playingIdle) {
    if (!this.track) return;
    const rec = { song: this.track, meta: this.trackMeta, at: Date.now() };

    // 全部播放记录（给 avoidRecent 用）
    this.recentPlayed.push(rec);
    if (this.recentPlayed.length > 100) this.recentPlayed.splice(0, this.recentPlayed.length - 100);

    // 用户可见的「已播放」：只记点歌队列的歌（已保存歌单/闲时播的不算）
    if (wasIdle) return;
    this.history.push(rec);
    if (this.history.length > 100) this.history.splice(0, this.history.length - 100);
  }

  /**
   * **手动切到"队列之外"的曲目之前**，把正在放的点歌队列曲目记进「已播放」。
   *
   * 2026-09-27 修（用户报"播着队列里的歌时手动放别的，就再也回不到刚才那首了"）：
   * `next()` 会在切歌**之前**调 `_rememberHistory`，所以在队列里顺序播时「上一首」
   * 一直是好的。但 `playSaved()` 是**直接 load**（不走 next），于是被顶掉的那首
   * 既不在队列里（早被 `queue.next()` 取走了）、也不在历史里 —— 凭空消失，
   * 点「上一首」只会回"已经是第一首了"，点「下一首」直接到队列里的下一首。
   *
   * 记进 history 之后语义就齐了：`prev()` 从历史里把那首取回来，
   * 同时把当前这首塞回待播最前，"再切回去"照样成立。
   */
  _rememberBeforeManualSwitch() {
    if (!this.track) return;
    // 已保存/闲时歌单播的不进「已播放」（既有规则），所以没什么可记的
    if (this.playingIdle) return;
    this._rememberHistory(false);
    /**
     * 给这条记录**打标**：它是"被手动切歌顶掉"的。
     *
     * `prev()` 靠它决定回退方向：手动切走之后，「上一首」的预期是
     * "回到我刚才在听的那首"（用户明确要求），而不是闲时序列里的上一曲
     * （那是"放闲时歌单时上一首"的语义）。这条标记弹掉即失效，
     * 不会影响后来的自由选曲 —— 见 prev() 里的分支顺序。
     */
    const rec = this.history[this.history.length - 1];
    if (rec) rec.interrupted = true;
  }

  /** 上一首：从历史里回退（顺手把当前这首塞回队列最前，便于再切回来） */
  async prev() {
    // 空场（没有在播曲目、也没有任何待播任务）：没有可退的对象，什么都不做（界面按钮同步禁用）
    if (this._isVacant()) return null;
    /**
     * 分支顺序（2026-09-27 定）：
     *   1. **有"被手动切歌顶掉"的记录** → 一定走历史。手动切走之后，「上一首」
     *      的预期就是"回到我刚才在听的那首"（用户明确要求），而不是闲时序列的上一曲。
     *   2. 正在放闲时/已保存歌单 → 走**序列游标回退**，
     *      这样即使当前是随机播放，"上一首"也确定地回到同一首（用户明确要求）。
     *   3. 其余 → 历史。
     */
    const lastRec = this.history[this.history.length - 1];
    const preferHistory = !!(lastRec && lastRec.interrupted);
    if (!preferHistory && this.playingIdle && this._manualSource && this._playSeq && this._playIdx > 0) {
      // 手动序列（已保存/用户歌单）的上一首：在自己的 _playSeq 里回退，不碰闲时游标
      this._playIdx--;
      const song = this._playSeq[this._playIdx];
      const back = song ? this._manualItem(song, this._manualSource) : null;
      if (back) {
        this.stats.played++;
        this.playingFromQueue = false;
        this.playingOrdered = false;
        await this.load(back.song, { requester: { uid: 'idle', uname: back.uname }, requestedAt: Date.now() });
        this.emit('change');
        return back.song;
      }
    }
    // 直播闲时：按实际播放栈回退（随机抽过/顺序走过的那首），不碰展示用的歌单顺序
    if (!preferHistory && this.playingIdle && !this._manualSource && this.streaming && this.track
      && Array.isArray(this._idleDrawn) && this._idleDrawn.length) {
      const poolKeys = new Set(this._idlePoolTracksNow().map((s) => dedupeKeyOf(s)));
      const curKey = dedupeKeyOf(this.track);
      // 已被移出/拉黑的历史曲不得被“上一首”复活（当前曲本身允许留在栈顶，下面 pop 掉）
      const stack = this._idleDrawn.filter((s) => s && (dedupeKeyOf(s) === curKey || poolKeys.has(dedupeKeyOf(s))));
      this._idleDrawn = stack;
      if (stack.length && dedupeKeyOf(stack[stack.length - 1]) === curKey) stack.pop();
      const prevSong = stack.length ? stack[stack.length - 1] : null;
      if (prevSong) {
        const back = this._idleItem(prevSong);
        this.stats.played++;
        this.playingFromQueue = false;
        this.playingOrdered = false;
        await this.load(back.song, { requester: { uid: 'idle', uname: back.uname }, requestedAt: Date.now() });
        this.emit('change');
        return back.song;
      }
    }
    if (!preferHistory && this.playingIdle && !this._manualSource && this._idleSeq && this._idleIdx > 0) {
      const back = await this._prevIdleTrack();
      if (back) {
        this.stats.played++;
        // 回退到的还是**队列之外**的闲时序列曲目 —— 两条判据都要归位
        this.playingFromQueue = false;
        this.playingOrdered = false;
        await this.load(back.song, { requester: { uid: 'idle', uname: back.uname }, requestedAt: Date.now() });
        this.emit('change');
        return back.song;
      }
    }
    const last = this.history.pop();
    if (!last) { this.notify('reject', '已经是第一首了'); return null; }
    if (this.track) {
      /**
       * 把**即将被切走的这首**塞回待播最前，方便再点「下一首」切回来。
       *
       * 2026-09-27 修两处：
       *   · 用**歌曲自己的去重键**（原来是 `hist-<时间戳>`）。旧键连"这首歌在不在
       *     已保存列表里"都判不出来，界面上的「加入已保存」状态会错；
       *     `findQueueSong` 也回查不到它。
       *   · 走 `queue.rewindTo()` 把 `queue.current` 一起清空 —— 否则那首歌
       *     会同时出现在"正在播放"和待播第一行，界面上同一个名字出现两次
       *     （用户报"点了上一首，列表对不上"）。
       */
      this.queue.rewindTo({
        seq: 0, key: dedupeKeyOf(this.track), song: this.track,
        uid: (this.trackMeta && this.trackMeta.requester && this.trackMeta.requester.uid) || 'history',
        uname: (this.trackMeta && this.trackMeta.requester && this.trackMeta.requester.uname) || '历史',
        requestedAt: Date.now(), isAdmin: false,
      });
    }
    this.stats.played++;
    /**
     * 从历史里回退出来的**一定是点歌队列里的歌** —— `_rememberHistory` 只记队列里的
     * （闲时/已保存播的不进 history）。所以这几条判据必须一起归位：
     * 否则从"已保存歌单"回退到队列曲目之后，引擎仍以为在放闲时曲 ——
     * 界面上会错误地标着"闲时歌单"，有人点歌时还会被抢占当成闲时曲顶掉
     * （等于把刚退回来的这首跳过去了）。
     *
     * `playingOrdered` 取自那条历史记录的点歌人：观众点的 → 是点播曲
     * （直播中不许手动抢），主播自己排进队列的歌单曲 → 不是。
     */
    this.playingIdle = false;
    this.playingFromQueue = true;
    this.playingOrdered = isOrderedUid(last.meta && last.meta.requester && last.meta.requester.uid);
    this._clearManualSource();
    await this.load(last.song, last.meta || {});
    this.emit('change');
    return last.song;
  }

  // ================================================================ 播放模式
  setPlayMode(mode) {
    const allowed = ['order', 'repeat-all', 'repeat-one', 'shuffle'];
    if (!allowed.includes(mode)) return { ok: false, msg: '模式必须是 ' + allowed.join(' / ') };
    const modeChanged = this.playMode !== mode;
    this.playMode = mode;
    // 换了模式就重建闲时序列：随机↔顺序 必须重排，"上一首"才有确定的落点
    this._idleSeq = null;
    this._idleIdx = -1;
    this._idleSeqSig = null;
    this._idlePoolCache = null;
    // 直播闲时换模式：清空抽歌窗口/播放栈，但正在放的这首仍需作为起点（顺序的下一首从它往后找）
    this._idleDrawn = (this.streaming && this.track && this.playingIdle && !this._manualSource) ? [this.track] : [];
    this._idleAfterRemovalKey = null;
    // 手动序列同样按新播放模式重建（保留 _manualSource，下一首继续当前手动来源）
    this._playSeq = null;
    this._playIdx = -1;
    this._playSeqSig = null;
    this._manualRemovedCursor = null;
    if (this.config.playback) this.config.playback.mode = mode;
    const label = { order: '顺序播放', 'repeat-all': '列表循环', 'repeat-one': '单曲循环', shuffle: '随机播放' }[mode];
    this.notify('info', `播放模式：${label}`);
    this.emit('change');
    return { ok: true, mode, label };
  }

  setMuted(muted) {
    this.muted = !!muted;
    this.config.player.muted = this.muted;   // 写回配置才会被记住（段名是 player）
    this.emit('player', { action: 'mute', muted: this.muted });
    this.emit('change');
    return { ok: true, muted: this.muted };
  }

  // ================================================================ 闲时歌单
  /**
   * 取下一首闲时曲目。没有任务、队列空时由 next() 调用。
   * 返回队列项形状的对象（uid='idle'），这样下游一视同仁。
   */
  /**
   * 取闲时歌单的曲池。
   *
   * **恒为「已保存播放列表」** —— 用户定的模型：
   * 不管歌来自网易云歌单、本地曲库还是收藏，都先"加入已保存"，
   * 再由这一个列表统一充当闲时歌单（所以这里不再按 source 分支）。
   */
  _idlePoolTracksNow() {
    const cfg = this._idleConfig();
    let pool;
    if (this._idleScope() === 'playlists') {
      // 按 playlistIds 顺序收集各歌单快照，按 dedupeKey 首次出现去重；
      // 不存在的歌单直接跳过，全部为空就返回 []（绝不 fallback 到已收录）。
      const ids = Array.isArray(cfg.playlistIds) ? cfg.playlistIds : [];
      const seen = new Set();
      pool = [];
      for (const id of ids) {
        const pl = this._userPlaylistById(id);
        if (!pl || !Array.isArray(pl.songs)) continue;
        for (const e of pl.songs) {
          const song = e && e.song;
          if (!song) continue;
          let key;
          try { key = dedupeKeyOf(song); } catch (_) { continue; }
          if (seen.has(key)) continue;
          seen.add(key);
          pool.push(song);
        }
      }
      // 池本身也过滤黑名单（_buildSequence 仍会再挡一次，双保险；调用方拿池时不会看到禁歌）
      pool = pool.filter((s) => s && !this.blacklist.check(s).blocked);
    } else {
      pool = (this.config.savedPlaylist || []).map((it) => it && it.song)
        .filter((s) => s && !this.blacklist.check(s).blocked);
    }
    const hidden = this._idleHidden;
    if (!hidden || !hidden.size) return pool;
    return pool.filter((song) => {
      try { return !hidden.has(dedupeKeyOf(song)); } catch (_) { return true; }
    });
  }

  async _idlePoolTracks() {
    return this._idlePoolTracksNow();
  }

  /** 早期按音源分支的实现，保留备查/将来扩展；闲时歌单不再走这里 */
  async _idlePoolTracksBySource() {
    const cfg = this.config.idle || {};
    if (cfg.source === 'local') return this.local.tracks.map((t) => ({ ...t, source: 'local' }));
    if (cfg.source === 'favorites') return (this.config.favorites || []).map((f) => f.song);
    if (cfg.source === 'saved' || !cfg.source) return (this.config.savedPlaylist || []).map((it) => it.song);
    // netease：用已导入的歌单
    const pid = cfg.playlistId;
    if (!pid) return [];
    if (!this._idlePoolCache || this._idlePoolCache.id !== String(pid)) {
      const pl = await this.netease.playlist(pid, { limit: 200 });
      if (!pl.ok) { this.log('[engine] 闲时歌单拉取失败:', pl.msg); return []; }
      this._idlePoolCache = { id: String(pid), name: pl.name, tracks: pl.tracks, at: Date.now() };
    }
    return this._idlePoolCache.tracks;
  }

  /**
   * 构建闲时歌单的**播放序列**。
   *
   * 为什么不每步随机抽：那样「上一首」没有确定落点 ——
   * 用户明确要求"随机播放时切上一首也要固定回到同一首"。
   * 固定序列 + 游标之后，上一首/下一首就是游标加减，两个方向都可复现。
   */
  async _idleSequence() {
    const cfg = this._idleConfig();
    return this._buildSequence(await this._idlePoolTracks(), cfg.avoidRecent);
  }

  /**
   * 通用序列构建（闲时与手动播放共用）：黑名单过滤 → 随机模式 Fisher–Yates →
   * 「近期不重复」把最近放过的挪到末尾。始终返回新数组，不动传入的池。
   */
  _buildSequence(pool, avoidRecent) {
    let seq = (Array.isArray(pool) ? pool : []).filter((s) => s && !this.blacklist.check(s).blocked);
    if (!seq.length) return [];
    /**
     * 是否打乱**只看播放模式**（模式按钮）。单一来源就是 playMode。
     */
    if (this.playMode === 'shuffle') {
      for (let i = seq.length - 1; i > 0; i--) {  // Fisher–Yates，一次性定序
        const j = Math.floor(Math.random() * (i + 1));
        [seq[i], seq[j]] = [seq[j], seq[i]];
      }
    }
    /**
     * 「近期不重复」对**顺序和随机都生效**：把最近放过的挪到序列末尾。
     * 用 recentPlayed（含已保存歌单里刚放过的）。
     */
    if (avoidRecent) {
      const recent = new Set(
        this.recentPlayed.slice(-(avoidRecent || 10))
          .filter((h) => h && h.song)
          .map((h) => dedupeKeyOf(h.song)),
      );
      if (recent.size) {
        seq = seq.filter((s) => !recent.has(dedupeKeyOf(s))).concat(seq.filter((s) => recent.has(dedupeKeyOf(s))));
      }
    }
    return seq;
  }

  /** 闲时序列的有效性签名：黑名单/模式/配置/曲池内容任一变化都必须重建 */
  _idleSig() {
    const bl = this.blacklist.list();
    const cfg = this._idleConfig();
    const scope = this._idleScope();
    const parts = [bl.enabled, bl.rules.length, this.playMode, cfg.avoidRecent || 0, scope];
    if (scope === 'playlists') {
      const ids = Array.isArray(cfg.playlistIds) ? cfg.playlistIds : [];
      parts.push(this._userPlaylistsRev || 0, ids.join('\u0001'));
      for (const id of ids) {
        const pl = this._userPlaylistById(id);
        if (!pl) { parts.push(`missing:${id}`); continue; }
        const songs = Array.isArray(pl.songs) ? pl.songs : [];
        parts.push(`${pl.id}:${pl.updatedAt || ''}:${songs.length}:${this._shortHash(JSON.stringify(
          songs.map((e) => [e && e.entryId, e && e.addedAt, this._songFingerprint(e && e.song)]),
        ))}`);
      }
    } else {
      const saved = this.config.savedPlaylist || [];
      parts.push(this._savedRev || 0, saved.length, this._shortHash(JSON.stringify(
        saved.map((it) => [it && it.uid, it && it.uname, this._songFingerprint(it && it.song)]),
      )));
    }
    parts.push(`hidden:${Array.from(this._idleHidden || []).sort().join('\u0001')}`);
    return parts.join('|');
  }

  // ------------------------------------------------ 闲时新模型辅助
  /** 把任意旧/缺失的 idle 配置规整为新模型（不保留 source/playlistId 旧字段） */
  _migrateIdleConfig(raw) {
    const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const out = { ...src };
    const scope = (out.scope === 'playlists') ? 'playlists' : 'all_collected';
    out.scope = scope;
    out.enabled = !!out.enabled;
    // playlistIds 与 scope 无关地保留（去重为字符串）：用户切到 all_collected 再切回 playlists 时
    // 之前的选择不应被悄悄清掉；setStreaming(true) 也绝不覆盖它。
    const rawIds = Array.isArray(out.playlistIds) ? out.playlistIds : [];
    const kept = [];
    for (const x of rawIds) {
      const id = typeof x === 'string' ? x.trim() : '';
      if (id && !kept.includes(id)) kept.push(id);
    }
    out.playlistIds = kept;
    delete out.source;
    delete out.playlistId;
    if (out.avoidRecent === undefined || out.avoidRecent === null || !Number.isFinite(Number(out.avoidRecent))) out.avoidRecent = 10;
    if (out.shuffle === undefined) out.shuffle = this.playMode === 'shuffle';
    return out;
  }

  _idleConfig() {
    const cfg = this.config.idle;
    return (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) ? cfg : {};
  }

  /** 运行时容错：即使外部直接塞了没有 scope 的旧 idle 对象，也按 all_collected 处理 */
  _idleScope() {
    return this._idleConfig().scope === 'playlists' ? 'playlists' : 'all_collected';
  }

  _userPlaylistById(id) {
    const arr = Array.isArray(this.config.userPlaylists) ? this.config.userPlaylists : [];
    return arr.find((p) => p && p.id === id) || null;
  }

  _shortHash(value) {
    return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 16);
  }

  _songFingerprint(song) {
    if (!song || typeof song !== 'object') return '';
    let key = '';
    try { key = dedupeKeyOf(song); } catch (_) { key = ''; }
    return [key, song.source || '', song.title || song.name || '', song.duration, song.page].join('\u0001');
  }

  /** 当前闲时目标（按 playlistIds 顺序，跳过不存在的歌单） */
  _idleTargets() {
    const cfg = this._idleConfig();
    if (this._idleScope() !== 'playlists') return [{ kind: 'saved', name: '全部已收录' }];
    const ids = Array.isArray(cfg.playlistIds) ? cfg.playlistIds : [];
    const out = [];
    for (const id of ids) {
      const pl = this._userPlaylistById(id);
      if (pl) out.push({ kind: 'playlist', id, name: pl.name || '未命名歌单' });
    }
    return out;
  }

  /** notify 用的实际目标文案：全部已收录 / 歌单「A」、「B」 / 闲时目标为空… */
  _idleTargetLabel() {
    const cfg = this._idleConfig();
    if (this._idleScope() !== 'playlists') return '全部已收录';
    const ids = Array.isArray(cfg.playlistIds) ? cfg.playlistIds : [];
    if (!ids.length) return '闲时目标为空';
    const parts = [];
    let existing = 0;
    for (const id of ids) {
      const pl = this._userPlaylistById(id);
      if (pl) { existing += 1; parts.push(`「${pl.name || '未命名歌单'}」`); }
    }
    if (!existing) return '闲时目标为空';
    return `歌单 ${parts.join('、')}`;
  }

  // ------------------------------------------------ 手动播放（已保存/用户歌单）
  // 手动播放走自己的 _playSeq，与闲时 _idleSeq 完全分离：不写 config.idle，
  // 也不把歌单内容复制进 savedPlaylist。
  _manualLabel(src = this._manualSource) {
    if (!src) return '闲时歌单';
    if (src.kind === 'saved') return src.uname || '已收录曲目';
    // 名称实时取（歌单重命名后，后续曲目仍显示最新名字）
    const pl = this._userPlaylistById(src.id);
    return `歌单《${(pl && pl.name) || src.name || '未命名歌单'}》`;
  }

  _manualPool(src = this._manualSource) {
    if (!src) return [];
    let songs;
    if (src.kind === 'saved') {
      songs = (this.config.savedPlaylist || []).map((it) => it && it.song).filter(Boolean);
    } else {
      const pl = this._userPlaylistById(src.id);
      songs = (pl && Array.isArray(pl.songs)) ? pl.songs.map((e) => e && e.song).filter(Boolean) : [];
    }
    const hidden = this._manualHidden;
    if (!hidden || !hidden.size) return songs;
    return songs.filter((song) => {
      try { return !hidden.has(dedupeKeyOf(song)); } catch (_) { return true; }
    });
  }

  _manualSig(src = this._manualSource) {
    if (!src) return '';
    const cfg = this._idleConfig();
    const bl = this.blacklist.list();
    let content;
    if (src.kind === 'saved') {
      const saved = this.config.savedPlaylist || [];
      content = `saved:${this._savedRev || 0}:${saved.length}:${this._shortHash(JSON.stringify(
        saved.map((it) => [it && it.uid, it && it.uname, this._songFingerprint(it && it.song)]),
      ))}`;
    } else {
      const pl = this._userPlaylistById(src.id);
      content = pl
        ? `playlist:${pl.id}:${pl.updatedAt || ''}:${this._shortHash(JSON.stringify(
          (Array.isArray(pl.songs) ? pl.songs : []).map((e) => [e && e.entryId, e && e.addedAt, this._songFingerprint(e && e.song)]),
        ))}`
        : `playlist-missing:${src.id}`;
    }
    const hiddenSig = Array.from(this._manualHidden || []).sort().join('\u0001');
    return `${src.kind}|${src.id || ''}|${content}|${bl.enabled}|${bl.rules.length}|${this.playMode}|${cfg.avoidRecent || 0}|h:${this._shortHash(hiddenSig)}`;
  }

  _manualItem(song, src = this._manualSource) {
    const item = this._idleItem(song);
    item.uname = this._manualLabel(src);
    return item;
  }

  _clearManualSource() {
    this._manualSource = null;
    this._manualHidden = new Set();
    this._playSeq = null;
    this._playIdx = -1;
    this._playSeqSig = null;
    this._manualRemovedCursor = null;
    this._pendingSavedEntry = false;
  }

  /**
   * 手动序列的下一首（含单曲循环 / 一轮放完重开）；池空返回 null。
   */
  async _nextManualTrack() {
    const src = this._manualSource;
    if (!src) return null;
    const pool = this._manualPool(src);
    const sig = this._manualSig(src);
    const cfg = this._idleConfig();
    // 直播闲时切非直播时，当前这首不在已收录范围：它播完后先随机抽一首已收录曲目作为入口，
    // 之后恢复普通的非直播手动序列逻辑（仍然服从当前播放模式）。
    if (this._pendingSavedEntry) {
      this._pendingSavedEntry = false;
      const playable = pool.filter((s) => s && !this.blacklist.check(s).blocked);
      if (!playable.length) return null;
      const pick = playable[Math.floor(Math.random() * playable.length)];
      const pickKey = dedupeKeyOf(pick);
      const seq = this._buildSequence(pool, cfg.avoidRecent);
      let idx = seq.findIndex((s) => dedupeKeyOf(s) === pickKey);
      if (idx < 0) {
        // 极端情况下重建序列把所有可播项都过滤掉了
        const fallback = this._buildSequence(playable, cfg.avoidRecent);
        if (!fallback.length) return null;
        this._playSeq = fallback;
        this._playSeqSig = sig;
        this._playIdx = fallback.findIndex((s) => dedupeKeyOf(s) === pickKey);
        if (this._playIdx < 0) this._playIdx = 0;
        return this._manualItem(this._playSeq[this._playIdx], src);
      }
      this._playSeq = seq;
      this._playSeqSig = sig;
      this._playIdx = idx;
      return this._manualItem(seq[idx], src);
    }
    const cur = this.track || null;
    const curKey = cur ? dedupeKeyOf(cur) : null;
    const playable = pool.filter((s) => s && !this.blacklist.check(s).blocked);
    if (!playable.length) return null;
    const mode = this.playMode;

    // 随机模式：不预排固定序列，每次都从可播池里现抽；_playSeq 只记实际走过的顺序供「上一首」回退。
    if (mode === 'shuffle') {
      if (this._playSeqSig !== sig || !Array.isArray(this._playSeq) || !this._playSeq.length) {
        const curSong = curKey ? playable.find((s) => dedupeKeyOf(s) === curKey) : null;
        this._playSeq = curSong ? [curSong] : [];
        this._playIdx = this._playSeq.length - 1;
        this._playSeqSig = sig;
      }
      this._manualRemovedCursor = null;
      const avoid = Math.max(0, Number(cfg.avoidRecent) || 0);
      const recent = new Set();
      if (avoid > 0) {
        // 当前曲要算在“最近 N 首”里：先前记录取 N-1 首，再补上当前曲
        const prevCount = Math.max(0, avoid - 1);
        for (const h of (prevCount > 0 ? this.recentPlayed.slice(-prevCount) : [])) {
          if (h && h.song) {
            try { recent.add(dedupeKeyOf(h.song)); } catch (_) { /* 忽略坏条目 */ }
          }
        }
      }
      if (playable.length > 1 && curKey) recent.add(curKey);
      let cand = playable.filter((s) => !recent.has(dedupeKeyOf(s)));
      if (!cand.length) cand = playable.filter((s) => !curKey || dedupeKeyOf(s) !== curKey);
      if (!cand.length) cand = playable;
      const song = cand[Math.floor(Math.random() * cand.length)] || null;
      if (!song) return null;
      this._playSeq = this._playSeq.slice(0, Math.max(0, this._playIdx + 1));
      this._playSeq.push(song);
      this._playIdx = this._playSeq.length - 1;
      return this._manualItem(song, src);
    }

    // 顺序 / 列表循环 / 单曲循环：始终按源列表（与待播放列表展示一致）的顺序走，不让 avoidRecent 重排。
    if (this._playSeqSig !== sig || !Array.isArray(this._playSeq) || !this._playSeq.length) {
      // 列表变了（移出/拉黑/增删）或模式切到顺序类：当前曲还在新列表里就锚定到它，
      // 下一次 ++ 接它后面的那首；当前曲被移出则沿旧顺序找后面第一首仍存活的曲。
      const carry = this._manualRemovedCursor;
      this._manualRemovedCursor = null;
      const oldSeq = this._playSeq || (carry && carry.seq) || null;
      const oldIdx = this._playSeq ? this._playIdx : (carry ? carry.idx : this._playIdx);
      const oldCurKey = oldSeq && oldSeq[oldIdx] ? dedupeKeyOf(oldSeq[oldIdx]) : curKey;
      const nextSeq = playable.slice();
      let anchor = curKey ? nextSeq.findIndex((s) => dedupeKeyOf(s) === curKey) : -1;
      if (anchor < 0 && oldSeq && oldSeq.length && oldIdx >= 0) {
        for (let i = oldIdx + 1; i < oldSeq.length; i++) {
          const k = dedupeKeyOf(oldSeq[i]);
          // 旧游标那首如果还在旧序列里，说明要跳过的是它本身；否则说明被移出的就是它
          if (oldCurKey && k === oldCurKey) continue;
          const at = nextSeq.findIndex((s) => dedupeKeyOf(s) === k);
          if (at >= 0) { anchor = at - 1; break; }
        }
      }
      this._playSeq = nextSeq;
      this._playSeqSig = sig;
      this._playIdx = anchor;
    }
    if (mode === 'repeat-one' && this._playIdx >= 0
      && curKey && this._playSeq[this._playIdx] && dedupeKeyOf(this._playSeq[this._playIdx]) === curKey) {
      return this._manualItem(this._playSeq[this._playIdx], src);
    }
    this._playIdx++;
    if (this._playIdx >= this._playSeq.length) {
      this._playSeq = playable.slice();
      this._playSeqSig = sig;
      this._playIdx = 0;
      if (!this._playSeq.length) return null;
    }
    const song = this._playSeq[this._playIdx];
    return song ? this._manualItem(song, src) : null;
  }

  /**
   * 旧版「直播中点歌优先」的公共判定（playSaved / playPlaylist 共用）。
   * 2026-12-27 起直播中的手动播放改为**加入点歌队列**（等同点歌），不再抢占/被拒，
   * 因此这里恒放行；保留方法名是为了命令层与旧调用方的同步检查不报错。
   */
  _manualPlaybackGuard() {
    return null;
  }

  /**
   * 直播中「手动播放」= 点歌：把所选曲目加入待播放（点歌）队列，不在队列外的曲目上直接切歌。
   *   · 已收录曲目 + 明确指定某一行 → 只加入该首
   *   · 已收录曲目「播放全部」→ 全部按已收录顺序加入
   *   · 用户歌单 → 整张歌单全部按歌单顺序加入；若指定了起始行（行内 ▶），
   *     从该行起循环补全（如 [A,B,C,D] 从 C 起 → C,D,A,B），仍是歌单顺序、不漏歌
   * 已在待播 / 正在播的同曲不重复加入；黑名单逐首拦截（与 _enqueue 同一道闸门）。
   * 加完后：没在播 → 立刻从队首开始；在播但不是队列里的歌 → 走 _preemptForOrder
   * （记下本地现场；直播中队列播完只接回闲时歌单的现场，其余转闲时歌单）；
   * 正在放队列里的歌 → 只排队不打断。入队后的顺序/随机/单曲循环由 next() 统一处理。
   */
  async _enqueueManualLive({ kind, id = '', from = 1, fromGiven = false } = {}) {
    let pool;
    let title;
    let user;
    if (kind === 'saved') {
      pool = (this.config.savedPlaylist || []).map((it) => it && it.song).filter(Boolean);
      if (!pool.length) return { ok: false, msg: '取不到可播放的曲目（可能全被黑名单过滤了）' };
      title = '「已收录曲目」';
      user = { uid: 'manual', uname: '控制台', isAnchor: true };
    } else {
      const pl = this._userPlaylistById(id);
      if (!pl) return { ok: false, msg: '歌单不存在' };
      const name = pl.name || '未命名歌单';
      pool = this._manualPool({ kind: 'playlist', id: pl.id, name });
      if (!pool.length) return { ok: false, msg: `歌单「${name}」是空的，先添加歌曲再播放` };
      title = `歌单「${name}」`;
      user = { uid: 'manual', uname: `歌单《${name}》`, isAnchor: true };
    }
    const start = Math.max(0, Math.min((Number(from) || 1) - 1, pool.length - 1));
    let picks;
    if (kind === 'saved') picks = fromGiven ? [pool[start]] : pool.slice();
    else picks = fromGiven ? pool.slice(start).concat(pool.slice(0, start)) : pool.slice();

    const seen = new Set();
    if (this.track) seen.add(dedupeKeyOf(this.track));
    for (const it of this.queue.items) seen.add(it.key);
    let queued = 0; let dup = 0; let blocked = 0; let lastPos = 0;
    for (const song of picks) {
      const key = dedupeKeyOf(song);
      if (seen.has(key)) { dup++; continue; }
      const verdict = this.blacklist.check(song);
      if (verdict.blocked) {
        blocked++; this.stats.rejected++; this.stats.blocked++;
        this.notify('reject', `《${song.name || song.title}》不能播（${verdict.why}）`);
        continue;
      }
      const r = this.queue.push(song, user, { force: true });
      if (!r.ok) {
        blocked++; this.stats.rejected++;
        this.notify('warn', `《${song.name || song.title}》没能加入点歌列表（${r.msg}）`);
        continue;
      }
      seen.add(key); queued++; lastPos = r.position || lastPos; this.stats.ordered++;
    }
    const skipped = dup + blocked;
    if (!queued) {
      const msg = blocked && !dup
        ? `所选曲目都没有加入点歌列表（${blocked} 首不能播）`
        : '所选曲目已经在待播放列表里（或正在播放），没有重复加入';
      this.notify('warn', msg);
      return { ok: false, reason: blocked && !dup ? 'blacklisted' : 'duplicate', msg, ...(kind === 'playlist' ? { id } : {}) };
    }
    this.emit('change');
    if (kind === 'saved' && fromGiven && queued === 1) {
      this.notify('ok', `已把《${picks[0].name || picks[0].title}》加入点歌列表（第 ${lastPos} 位）`);
    } else {
      this.notify('ok', `已把${title}的 ${queued} 首曲目按顺序加入点歌列表${skipped ? `（跳过 ${skipped} 首已存在/不能播的）` : ''}`);
    }
    if (!this.track) await this.next({ force: true });
    else if (!this.playingFromQueue && !this.playingOrdered) await this._preemptForOrder('手动播放已加入点歌列表，切到点歌队列');
    this.emit('change');
    return { ok: true, queued, total: picks.length, skipped, ...(kind === 'playlist' ? { id } : {}) };
  }

  /**
   * 手动播放公共实现（最新一次赢）：from 是源歌单里的**行号**（1 起），
   * 先按行号取目标歌曲，再在按当前播放模式生成的序列里按 dedupeKey 定位。
   * 只读写手动序列状态，绝不触碰 config.idle / savedPlaylist。
   *
   * 2026-12-27 分状态：
   *   · 非直播：手动播放已收录/歌单 = 直接打断当前内容、立刻播所选那首；不记点歌前现场，
   *     之后队列播完了也不会"回到手动播放前"（沿用原有播放模式）。
   *   · 直播中：等同点歌，见 _enqueueManualLive。
   */
  async _playManual({ kind, id, from = 1, fromGiven = false }, options = {}) {
    this._playSavedSeq = (this._playSavedSeq || 0) + 1;
    this._pausePending = false;
    if (this.streaming) return this._enqueueManualLive({ kind, id, from, fromGiven });
    // 非直播：操作者主动改播别的本地来源 = 直接切过去；之前记下的"点歌完回到哪"作废
    this._suspended = null;
    this._pendingSavedEntry = false;
    this._idleDrawn = [];
    this._idleAfterRemovalKey = null;
    this._suppressIdle = false;
    this._manualRemovedCursor = null;
    if (!(options && options.keepHidden)) {
      this._manualHidden = new Set();
      this._idleHidden = new Set();
    }
    let src;
    if (kind === 'saved') {
      src = { kind: 'saved', id: '', uname: '已收录曲目', title: '「已收录曲目」' };
    } else {
      const pl = this._userPlaylistById(id);
      if (!pl) return { ok: false, msg: '歌单不存在' };
      src = { kind: 'playlist', id: pl.id, name: pl.name || '未命名歌单', uname: `歌单《${pl.name || '未命名歌单'}》`, title: `歌单「${pl.name || '未命名歌单'}」` };
    }
    const pool = this._manualPool(src);
    if (!pool.length) {
      return { ok: false, msg: kind === 'saved' ? '取不到可播放的曲目（可能全被黑名单过滤了）' : `歌单「${src.name}」是空的，先添加歌曲再播放` };
    }
    const playable = pool.filter((s) => s && !this.blacklist.check(s).blocked);
    if (!playable.length) return { ok: false, msg: '取不到可播放的曲目（可能全被黑名单过滤了）' };
    const wantIdx = Math.max(1, Math.min(Number(from) || 1, pool.length));
    const wantSong = pool[wantIdx - 1];
    const wantKey = wantSong ? dedupeKeyOf(wantSong) : null;
    let pickIdx = wantKey ? playable.findIndex((s) => dedupeKeyOf(s) === wantKey) : -1;
    if (pickIdx < 0) {
      // 目标行不可播（被拉黑/缺失）：从原行起按源顺序找下一首可播的（末尾回绕）
      for (let step = 0; step < pool.length; step++) {
        const cand = pool[((wantIdx - 1) + step) % pool.length];
        if (!cand) continue;
        const key = dedupeKeyOf(cand);
        const at = playable.findIndex((s) => dedupeKeyOf(s) === key);
        if (at >= 0) { pickIdx = at; break; }
      }
      if (pickIdx < 0) return { ok: false, msg: '取不到可播放的曲目（可能全被黑名单过滤了）' };
      this.log(`[engine] play${kind === 'saved' ? 'Saved' : 'Playlist'}：第 ${wantIdx} 条不可播，退到第 ${pickIdx + 1} 首可播曲目`);
    }
    this._manualSource = src;
    // 随机模式只记实际走过的一首（之后每次现抽）；顺序类模式按源列表完整顺序持有游标。
    this._playSeq = this.playMode === 'shuffle' ? [playable[pickIdx]] : playable.slice();
    this._playSeqSig = this._manualSig(src);
    this._playIdx = this.playMode === 'shuffle' ? 0 : pickIdx;
    const item = this._manualItem(playable[pickIdx], src);
    this._rememberBeforeManualSwitch();
    this.playingIdle = true;
    this.playingFromQueue = false;
    this.playingOrdered = false;
    this.stats.played++;
    await this.load(item.song, {
      requester: { uid: 'idle', uname: item.uname },
      requestedAt: Date.now(),
    });
    const name = item.song.name || item.song.title;
    const liveName = kind === 'saved' ? '' : (((this._userPlaylistById(src.id) || {}).name) || src.name || '未命名歌单');
    const title = kind === 'saved' ? '「已收录曲目」' : `歌单「${liveName}」`;
    this.notify('ok', `开始播放${title}（第 ${pickIdx + 1}/${playable.length} 首：${name}）`);
    this.emit('change');
    return { ok: true, total: playable.length, from: pickIdx + 1, playing: name, ...(kind === 'saved' ? {} : { id: src.id }) };
  }

  /** 游标 +1：下一首闲时曲目 */
  async _nextIdleTrack() {
    const cfg = this._idleConfig();
    if (!cfg.enabled) return null;
    if (this.streaming) return this._nextLiveIdleTrack(cfg);
    // 序列是按"当时的曲池 + 当时的黑名单 + 当时的 idle 配置"建的；
    // 歌单内容/顺序/增删、idle.scope/playlistIds/黑名单任一变化都必须重建，
    // 否则会出现"刚拉黑的歌还在放 / 改了歌单下一首还是旧池"。
    const sig = this._idleSig();
    if (this._idleSeqSig !== sig) { this._idleSeq = null; this._idleIdx = -1; }
    if (!this._idleSeq || !this._idleSeq.length) {
      this._idleSeq = await this._idleSequence();
      this._idleSeqSig = sig;
      this._idleIdx = -1;
      // 仅“待播列表会话内移出”时按保存的锚点重建游标：顺序/列表循环接当前曲后一位，
      // 单曲循环仍停在当前曲。普通歌单增删/重排保持既有行为（从新序列头开始）。
      if (this._idleAfterRemovalKey) {
        const at = this._idleSeq.findIndex((s) => s && dedupeKeyOf(s) === this._idleAfterRemovalKey);
        if (at >= 0) this._idleIdx = at - 1;
        this._idleAfterRemovalKey = null;
      }
    }
    if (!this._idleSeq.length) return null;

    // 单曲循环：一直同一首
    if (this.playMode === 'repeat-one' && this._idleIdx >= 0) {
      return this._idleItem(this._idleSeq[this._idleIdx]);
    }
    this._idleIdx++;
    if (this._idleIdx >= this._idleSeq.length) {
      // 一轮放完 → 重开一轮（顺序/随机都重新定序）
      this._idleSeq = await this._idleSequence();
      this._idleSeqSig = this._idleSig();
      this._idleIdx = 0;
    }
    const song = this._idleSeq[this._idleIdx];
    return song ? this._idleItem(song) : null;
  }

  /**
   * 直播中的闲时选曲：不预生成固定播放序列。
   *   · 随机：每次现抽；开启「近期不重复」时避开最近 N 首，候选不够才放宽到“只避开当前曲”
   *   · 顺序 / 列表循环：按歌单原顺序从当前曲的下一首走，末尾回到开头
   *   · 单曲循环：停在当前曲
   * 展示用的待播列表始终是歌单原顺序完整范围，_idleDrawn 只作为上一首的回退栈。
   */
  async _nextLiveIdleTrack(cfg) {
    const pool = await this._idlePoolTracks();
    if (!pool.length) return null;
    const cur = this.track || null;
    const curKey = cur ? dedupeKeyOf(cur) : null;
    const mode = this.playMode;

    // 当前这首是不是正在播放的闲时曲（队列歌/手动歌单即使同曲也不算）
    const curIsIdle = !!(cur && this.playingIdle && !this._manualSource && !this.playingFromQueue);

    // 单曲循环：当前就是闲时池里的曲目时原地重播（不在闲时池里的手动曲不能当闲时循环）
    if (mode === 'repeat-one' && cur && curKey && curIsIdle && pool.some((s) => dedupeKeyOf(s) === curKey)) {
      return this._idleItem(cur);
    }

    const poolKeys = new Set(pool.map((s) => dedupeKeyOf(s)));
    // 当前曲已不在池里（被移出/被拉黑）：别让它继续留在“上一首”栈里被复活
    if (curKey && !poolKeys.has(curKey)) {
      this._idleDrawn = this._idleDrawn.filter((s) => s && dedupeKeyOf(s) !== curKey);
    }
    // 记录当前曲为上一首的起点：只记池内曲目，且栈顶已经是它时不重复入栈
    if (curIsIdle && cur && curKey && poolKeys.has(curKey)) {
      const top = this._idleDrawn.length ? this._idleDrawn[this._idleDrawn.length - 1] : null;
      if (!top || dedupeKeyOf(top) !== curKey) this._idleDrawn.push(cur);
    }

    let song = null;
    if (mode === 'shuffle') {
      const avoid = Math.max(0, Number(cfg.avoidRecent) || 0);
      const recent = new Set();
      if (avoid > 0) {
        // 当前曲要算在“最近 N 首”里：先前记录取 N-1 首，再补上当前曲
        const prevCount = curIsIdle ? Math.max(0, avoid - 1) : avoid;
        for (const h of (prevCount > 0 ? this.recentPlayed.slice(-prevCount) : [])) {
          if (h && h.song) {
            try { recent.add(dedupeKeyOf(h.song)); } catch (_) { /* 忽略坏条目 */ }
          }
        }
      }
      // 池里不止一首时，至少别连续抽到同一首
      if (pool.length > 1 && curKey) recent.add(curKey);
      let cand = pool.filter((s) => !recent.has(dedupeKeyOf(s)));
      if (!cand.length) cand = pool.filter((s) => !curKey || dedupeKeyOf(s) !== curKey);
      if (!cand.length) cand = pool;
      song = cand[Math.floor(Math.random() * cand.length)] || null;
    } else {
      // 顺序 / 列表循环（以及被强制切下一首的单曲循环）：沿歌单原顺序往后走
      let idx = curKey ? pool.findIndex((s) => dedupeKeyOf(s) === curKey) : -1;
      if (idx >= 0) {
        song = pool[(idx + 1) % pool.length];
      } else if (this._idleAfterRemovalKey) {
        // 当前曲刚被移出列表：从它原来的下一首接上
        const at = pool.findIndex((s) => dedupeKeyOf(s) === this._idleAfterRemovalKey);
        song = at >= 0 ? pool[at] : pool[0];
      } else {
        song = pool[0];
      }
    }
    this._idleAfterRemovalKey = null;
    if (!song) return null;
    this._idleDrawn.push(song);
    return this._idleItem(song);
  }

  /**
   * 把闲时游标**定位**到序列第 idx 项（0 起）并返回它。
   *
   * 为什么需要它、而不复用 `_nextIdleTrack()` 的"+1"约定（2026-09-26 修）：
   * `_nextIdleTrack()` 在**单曲循环**下会**直接返回当前游标项而不自增**
   * （那是对的 —— 它的语义就是"重播当前这首"）。而 `playSaved` 里原本写的是
   *   `this._idleIdx = idx - 1; await this._nextIdleTrack();`
   * 指望那次 `++` 把游标补到 idx —— **单曲循环下这个 ++ 被跳过了**，
   * 于是少走一格 → "点第 N 首播成第 N-1 首"。
   * 实测复现（点 1→甲、点 2→甲、点 3→乙…），用户报告的就是这个。
   *
   * 教训：**定位就是定位，别借用"前进一格"的接口。**
   */
  _seekIdle(idx) {
    if (!this._idleSeq || !this._idleSeq.length) return null;
    const i = Math.max(0, Math.min(Number(idx) || 0, this._idleSeq.length - 1));
    this._idleIdx = i;
    return this._idleItem(this._idleSeq[i]);
  }

  /** 游标 -1：上一首闲时曲目（随机模式下也能确定回到同一首） */
  async _prevIdleTrack() {
    if (!this._idleSeq || !this._idleSeq.length) return null;
    if (this._idleIdx <= 0) return null;
    this._idleIdx--;
    const song = this._idleSeq[this._idleIdx];
    return song ? this._idleItem(song) : null;
  }

  /**
   * 包装成一条"点歌队列之外"的播放项。
   *
   * 这里标的是**角色**（闲时歌单 = 队列空了自动顶上）。
   * 手动点「播放已保存歌单」时由 playSaved 自己把归属写成"已保存歌单" ——
   * 内容来自同一份列表，但用户看到的身份应当能区分。
   */
  _idleItem(song) {
    return {
      seq: 0, key: dedupeKeyOf(song), song,
      uid: 'idle', uname: '闲时歌单',
      requestedAt: Date.now(), isAdmin: false, fromIdle: true,
    };
  }

  setPlayModeIdle(patch = {}) {
    const p = (patch && typeof patch === 'object' && !Array.isArray(patch)) ? patch : {};
    const cur = this._idleConfig();
    const next = { ...cur };

    // scope：只接受两个合法值；缺省不算非法（保持原值）
    let scopeTouched = false;
    if (p.scope !== undefined) {
      if (p.scope !== 'all_collected' && p.scope !== 'playlists') {
        return { ok: false, msg: `无效的闲时来源 scope：${String(p.scope)}（只能是 all_collected 或 playlists）` };
      }
      next.scope = p.scope;
      scopeTouched = true;
    } else {
      next.scope = cur.scope === 'playlists' ? 'playlists' : 'all_collected';
    }

    // playlistIds：过滤去重为字符串；只要出现无效 id 就整次拒绝，不写入
    if (p.playlistIds !== undefined) {
      if (!Array.isArray(p.playlistIds)) return { ok: false, msg: 'playlistIds 必须是歌单 id 数组' };
      const ids = [];
      const seen = new Set();
      for (const raw of p.playlistIds) {
        const id = typeof raw === 'string' ? raw.trim() : '';
        if (!id || !this._userPlaylistById(id)) {
          return { ok: false, msg: `闲时歌单目标不存在：${String(raw)}` };
        }
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
      next.playlistIds = ids;
    } else if (next.scope === 'all_collected') {
      next.playlistIds = Array.isArray(cur.playlistIds) ? cur.playlistIds.filter((x) => typeof x === 'string' && this._userPlaylistById(x)) : [];
    } else {
      next.playlistIds = Array.isArray(cur.playlistIds) ? cur.playlistIds.filter((x) => typeof x === 'string' && this._userPlaylistById(x)) : [];
    }

    // 切到 playlists 但没显式给 playlistIds：保留已有的有效选择（可能为空）
    if (scopeTouched && p.scope === 'playlists' && p.playlistIds === undefined) {
      next.playlistIds = Array.isArray(next.playlistIds) ? next.playlistIds : [];
    }

    if (p.enabled !== undefined) next.enabled = p.enabled === true || p.enabled === 1 || p.enabled === 'true';
    if (p.avoidRecent !== undefined) {
      const n = Number(p.avoidRecent);
      if (!Number.isFinite(n) || n < 0) return { ok: false, msg: 'avoidRecent 必须是非负数字' };
      next.avoidRecent = Math.floor(n);
    }
    if (p.shuffle !== undefined) next.shuffle = !!p.shuffle;
    // 不认识的键原样保留（向前兼容），但老的 source/playlistId 不再写回
    for (const k of Object.keys(p)) {
      if (!['enabled', 'scope', 'playlistIds', 'avoidRecent', 'shuffle', 'source', 'playlistId'].includes(k)) next[k] = p[k];
    }
    delete next.source;
    delete next.playlistId;
    this.config.idle = next;

    // 「随机顺序」与播放模式是同一件事：勾上=随机模式，取消=顺序模式。
    if (p.shuffle !== undefined) {
      this.playMode = p.shuffle ? 'shuffle' : 'order';
      if (this.config.playback) this.config.playback.mode = this.playMode;
    }
    // 配置/来源/顺序/目标变了 → 池缓存与整条闲时序列全部失效（含签名！）
    this._idlePoolCache = null;
    this._idleSeq = null;
    this._idleIdx = -1;
    this._idleSeqSig = null;
    this._idleAfterRemovalKey = null;
    this._idleHidden = new Set();
    if (this.config.idle.enabled) {
      this._suppressIdle = false;
      this._idleDrawn = (this.streaming && this.track && this.playingIdle && !this._manualSource) ? [this.track] : [];
    } else {
      this._idleDrawn = [];
    }

    const label = this._idleTargetLabel();
    if (this.config.idle.enabled) {
      if (label === '闲时目标为空') {
        this.notify('warn', '闲时目标为空：请选择至少一个存在的歌单，或在歌单里添加歌曲（不会回退到全部已收录）');
      } else {
        this.notify('info', `闲时歌单已开启（来源：${label}）`);
      }
    } else {
      this.notify('info', '闲时歌单已关闭');
    }
    // 现在没歌在放、队列也空 → 立刻顶上，不用等下一次切歌
    if (this.config.idle.enabled && !this.track && this.queue.items.length === 0) {
      this.next().catch(() => {});
    }
    this.emit('change');
    return { ok: true, idle: this.config.idle };
  }

  /**
   * 把 config.queue 里的点歌规则同步到运行中的队列。
   * 不加这个的话，用户在控制台改了"每人上限/允许重复点歌"要重启才生效 ——
   * 而这类设置恰恰是直播中随时要调的。
   */
  applyQueueConfig() {
    const q = this.config.queue || {};
    const Q = this.queue;
    if (q.maxSize != null) Q.maxSize = q.maxSize;
    if (q.perUserMax != null) Q.perUserMax = q.perUserMax;
    if (q.cooldownMs != null) Q.cooldownMs = q.cooldownMs;
    if (q.dedupeWindowMs != null) Q.dedupeWindowMs = q.dedupeWindowMs;
    Q.allowDuplicate = !!q.allowDuplicate;
    Q.privileged = new Set((q.privilegedUids || []).map(String));
    return { ok: true, config: { maxSize: Q.maxSize, perUserMax: Q.perUserMax, cooldownMs: Q.cooldownMs, allowDuplicate: Q.allowDuplicate } };
  }

  // ================================================================ 直播状态 / 已保存歌单
  /**
   * 直播状态切换：**直播中 / 未直播**。
   *
   * 语义（2026-09-26 按用户要求定稿）：
   *   · 切到**未直播** → **不动「已保存播放列表」**，只换状态（见下面的详细说明）
   *   · 切到**直播中** → 把「已保存播放列表」当作闲时歌单：当前队列空了就接着放
   *
   * **「已保存播放列表」是手动维护的**：只有点列表项旁边的「加入已保存」才往里加。
   * 下播不再自动写入（曾经自动覆盖、后来自动并入，用户最终明确说只要手动的）。
   */
  /**
   * 「直播中」时按配置自动连上弹幕。
   *
   * 用户要求（2026-09-26）：**弹幕检测与点歌/切歌指令只在直播状态开启时生效**。
   * 所以连接的时机从"启动时"挪到了"切到直播中"。
   *
   * · 已经连着（或正在连）就不动 —— 否则每次点「直播中」都白重连一次
   * · `autoConnect` 关掉时只提示、不连，留给用户手动点「连接」
   * · 没填房间号时说清缺什么（用 openlive 通道时房间由身份码绑定，不用填）
   */
  _ensureDanmakuForStreaming() {
    if (this.danmaku) return;
    const b = this.config.bilibili || {};
    if (!b.autoConnect) {
      this.notify('info', '直播中：弹幕自动连接已关闭，需要点「连接」才开始接收弹幕');
      return;
    }
    if (!b.roomId && (b.danmakuMode || 'browser') !== 'openlive') {
      this.notify('warn', '直播中：还没填直播间号，弹幕指令收不到（控制台点歌不受影响）');
      return;
    }
    this.connectDanmaku(b.roomId).catch((e) => this.notify('error', '弹幕连接失败：' + e.message));
  }

  setStreaming(on) {
    const want = !!on;
    const wasStreaming = this.streaming;
    const wasLiveIdle = wasStreaming && this.playingIdle && !this._manualSource && !!this.track && !this.playingFromQueue;
    if (want !== wasStreaming) {
      this._manualHidden = new Set();
      this._idleHidden = new Set();
    }
    // 注意：这里**不**提前返回。虽然"下播"已经不再写列表了，但状态切换本身
    // （streaming → false、闲时指向、通知）仍要照做，否则界面会与实际不一致。

    if (!want) {
      /**
       * 下播**不改动「已保存播放列表」**（2026-09-26 用户明确要求）。
       *
       * 演进过程（记下来免得绕回去）：
       *   1. 最初：`savedPlaylist = 本次队列+在放` —— **覆盖**。
       *      后果：已保存列表里积累的整份曲库被本次点过的几首冲掉
       *      （用户报告："结束直播状态时直接会把已保存的歌曲清理掉"）。
       *   2. 一度改成**并入**（保留旧的 + 追加本次没见过的）——
       *      不再丢数据了，但仍然是"自动"往里塞。
       *   3. **现在（用户定的）**：这个列表是**手动维护**的 ——
       *      只有点「加入已保存」才往里加，下播时不自动动它。
       *
       * 所以这里只做状态切换 + 如实汇报本次范围，**不写 savedPlaylist**。
       */
      const session = this.queue.items.length + (this.track ? 1 : 0);
      const total = (this.config.savedPlaylist || []).length;
      if (wasLiveIdle) {
        // 直播闲时 → 非直播：当前播放的闲时序列转为“已收录曲目”的手动播放继续。
        //   · 当前曲还在已收录里：保持当前这首，下一首按原来的模式从已收录范围接着走
        //   · 当前曲不在已收录里：先把这首顺着播完；下一次切歌时从已收录里随机抽一首作为入口
        const savedSrc = { kind: 'saved', id: '', uname: '已收录曲目', title: '「已收录曲目」' };
        const curKey = dedupeKeyOf(this.track);
        const inSaved = (this.config.savedPlaylist || []).some((it) => {
          const s = it && it.song;
          return s && !this.blacklist.check(s).blocked && dedupeKeyOf(s) === curKey;
        });
        this._manualSource = savedSrc;
        this._playSeq = null;
        this._playIdx = -1;
        this._playSeqSig = null;
        this._manualRemovedCursor = null;
        this._pendingSavedEntry = !inSaved;
        this._idleDrawn = [];
        this._idleAfterRemovalKey = null;
        this._suppressIdle = true;
      }
      this.streaming = false;
      /**
       * **停止检测弹幕**（用户要求：指令只在直播状态开启时生效）。
       * 断开连接 = 不再接收、不再解析、不再执行任何点歌/切歌指令；
       * 控制台的点歌框走的是另一条路，不受影响。
       */
      const hadDanmaku = !!(this.danmaku || this._danmakuBridge);
      if (hadDanmaku) this.disconnectDanmaku();
      this.notify('info', session
         ? `已切到「未直播」：本次播放列表 ${session} 首（已收录曲目保持 ${total} 首不变；`
          + `想留下某首请点它旁边的「保存到已收录曲目」）` + (hadDanmaku ? '；已停止接收弹幕（点歌请用控制台）' : '')
         : `已切到「未直播」：已收录曲目保持 ${total} 首不变` + (hadDanmaku ? '；已停止接收弹幕（点歌请用控制台）' : ''));
    } else {
      this.streaming = true;
      this._suppressIdle = false;
      this._idleAfterRemovalKey = null;
      // 非直播的手动本地来源（已收录/用户歌单）在进入直播后不再有效：
      // 直播中的“下一首”只能由点歌队列或闲时歌单接管，不能继续播旧的手动待播序列。
      const hadManualSource = !!this._manualSource;
      if (hadManualSource) this._clearManualSource();
      this._idleDrawn = (this.track && this.playingIdle && !this._manualSource && !this.playingFromQueue) ? [this.track] : [];
      const saved = this.config.savedPlaylist || [];
      // 进入直播中：只打开 enabled；用户选的 scope/playlistIds 一律保留（旧对象无 scope → all_collected）。
      // 不再写旧字段 source:'saved'/playlistId:''。
      this.config.idle = { ...this._migrateIdleConfig(this.config.idle), enabled: true };
      // 闲时池也要失效（上面的 _idleSeq 只清序列，不清来源池）
      this._idleSeq = null; this._idleIdx = -1; this._idleSeqSig = null; this._idlePoolCache = null;
      const scope = this._idleScope();
      const targets = this._idleTargets();
      let hasSongs = false;
      if (scope === 'playlists') {
        for (const t of targets) {
          const pl = this._userPlaylistById(t.id);
          if (pl && Array.isArray(pl.songs) && pl.songs.length) { hasSongs = true; break; }
        }
      } else {
        hasSongs = saved.length > 0;
      }
      const label = this._idleTargetLabel();
      if (hasSongs) {
        if (scope === 'playlists') {
          this.notify('info', `已切到「直播中」：闲时歌单来源 ${label}`);
        } else {
          this.notify('info', `已切到「直播中」：已保存的 ${saved.length} 首将作为闲时歌单`);
        }
        /**
         * **本来空着就立刻开播**（2026-09-26 用户要求）。
         *
         * 旧行为只把闲时指向已保存列表、写明"队列空了自动接着放" —— 但如果此刻
         * 什么都没在播，**没有任何事件去触发它**：界面一直空着，主播只能手动点一首，
         * 而直播中点了还会被 `playSavedGuard` 拒绝。用户的两条反馈正是这么来的
         * （"打开直播状态应该直接开始自动播闲时歌单才对"）。
         *
         * 条件卡在"真空闲"：有歌在播（或放着暂停）就不动它，别打断主播。
         */
        /**
         * 判据只看 `!this.track`（**别再看 `playback.status === 'idle'`**）。
         *
         * 为什么：status 会因为各种原因残留（清队列、换曲失败、测试里手工重置），
         * 而"当前有没有一首歌"这件事只有 `this.track` 说了算。用 status 判会让
         * "track 已空但 status 还写着 playing"的场合漏掉自动开播 —— 测试就抓到了这个
         * （清空曲目后 status 残留 playing → 切直播什么都不发生）。
         * 反过来 track 有值时不自动开播，正好也保护了"加载中/错误/暂停"这些正在处理
         * 某首歌的状态（load 一进来就设 track，所以载入中同样不会被抢）。
         */
        if (hadManualSource && this.track) {
          const idlePool = this._idlePoolTracksNow();
          const curKey = dedupeKeyOf(this.track);
          if (idlePool.some((s) => dedupeKeyOf(s) === curKey)) {
            // 当前曲本来就在闲时池里：把它当作闲时歌单当前曲继续，后续按模式从闲时池接续
            this.playingIdle = true;
            this._idleDrawn = [this.track];
          } else {
            // 手动播的歌不在闲时池里：立刻切到闲时歌单的第一首（按当前模式选曲）
            this.log('[engine] 切到直播中：丢弃非直播手动来源，改播闲时歌单');
            this.next({ force: true }).catch((e) => this.log('[engine] 切换直播闲时歌单失败:', e.message));
          }
        } else if (!this.track) {
          this.log('[engine] 切到直播中且当前空闲 → 立即开始播闲时歌单');
          this.next().catch((e) => this.log('[engine] 自动开播失败:', e.message));
        }
      } else if (label === '闲时目标为空') {
        if (hadManualSource && this.track) this._stopPlaybackAsFinished(true);
        this.notify('warn', '闲时目标为空：未开始自动播放（不会回退到全部已收录）');
      } else if (scope === 'playlists') {
        if (hadManualSource && this.track) this._stopPlaybackAsFinished(true);
        this.notify('warn', `闲时目标为空：${label} 里还没有歌曲，未开始自动播放`);
      } else {
        if (hadManualSource && this.track) this._stopPlaybackAsFinished(true);
        this.notify('info', '已切到「直播中」：暂无已保存的播放列表');
      }
      /**
       * **开始检测弹幕**（用户要求：指令只在直播状态开启时生效）。
       * 放在最后：先把闲时歌单/自动开播安排好，再连弹幕 ——
       * 弹幕一连上就可能来指令，那时闲时池应该已经就绪。
       */
      this._ensureDanmakuForStreaming();
    }
    this.emit('change');
    return { ok: true, streaming: this.streaming, saved: (this.config.savedPlaylist || []).length };
  }

  /**
   * 按**去重键**在"正在播放 + 待播队列"里回查那首歌。
   *
   * 为什么需要它（2026-09-26 修）：控制台的队列项来自 `queue.list()` →
   * `_brief()`，那里**只有精简字段、没有完整 song 对象**（刻意保持状态载荷小）。
   * 于是「加入已保存」按钮发 `song: it.song` 时拿到的是 `undefined`，
   * 服务端只能回"没有可加入的曲目"—— 点了永远不生效（用户报告）。
   * 现在按钮改发 `key`，由这里在服务端回查，**待播项和在放项都能命中**。
   */
  findQueueSong(key) {
    if (!key) return null;
    if (this.queue.current && this.queue.current.key === key) return this.queue.current.song;
    const hit = this.queue.items.find((i) => i.key === key);
    if (hit) return hit.song;
    /**
     * 再兜一层：**正在播放、但已不在待播列表里**的那首（`prev()` 的历史回退、
     * 或手动切到队列之外的曲目之后）。界面上的「正在播放」行发的就是它的 key，
     * 少了这一层，那一行的「加入已保存」会回"没有可加入的曲目"。
     */
    if (this.track && dedupeKeyOf(this.track) === key) return this.track;
    return null;
  }

  /**
   * 「已保存播放列表」的去重键集合。
   * 列表项与在放曲目都要判"在不在已保存里"，构成一次、复用多次（10Hz 广播）。
   */
  _savedKeys() {
    return new Set((this.config.savedPlaylist || []).map((it) => dedupeKeyOf(it.song)));
  }

  /**
   * 队列快照，供界面渲染「当前播放列表」。
   *
   * 比 `queue.list()` 多两件事：
   *   1. 每一项多一个 `saved` 布尔 —— 界面据此把按钮画成「加入已保存」还是「已保存 ✓」
   *      （用户要求"点了要有实时反馈"）。判据在服务端算，界面不用自己重写去重键规则。
   *   2. `current` 为空、但有歌在放时，**用当前曲目补一行**。
   *      `prev()` 之后 `queue.current` 是空的（那首已回退到待播里，见 rewindTo），
   *      不补的话界面上会看不到"正在播放"的那首。
   *
   * @param {number} limit 最多返回多少条待播项
   */
  _queueSnapshot(limit = 10) {
    const snap = this.queue.list(limit);
    const keys = this._savedKeys();
    for (const it of snap.items) it.saved = keys.has(it.key);

    /**
     * 「正在播放」那一行**永远以引擎的 `track` 为准**。
     *
     * `queue.current` 允许是个过期指针：上一首历史回退、手动播「已保存歌单」
     * 之后，它仍然指着被切走的那首（队列自己的 current 只有 `queue.next()`
     * 在动）。拿它当 ▶ 行就会出现"列表说在放 A、顶栏说在放 B"。
     *
     * `outsideKind` 只是给界面一句准确的话：
     *   · idle    —— 播的是队列之外的歌单（已保存/闲时）
     *   · history —— 从「已播放」回退出来的
     */
    const playingKey = this.track ? dedupeKeyOf(this.track) : null;
    if (playingKey && (!snap.current || snap.current.key !== playingKey)) {
      snap.current = {
        ...this._brief(this.track, {
          uname: (this.trackMeta && this.trackMeta.requester && this.trackMeta.requester.uname) || '',
        }),
        key: playingKey, seq: 0, saved: keys.has(playingKey),
        outsideQueue: true, outsideKind: this.playingIdle ? 'idle' : 'history',
      };
    } else if (snap.current) {
      snap.current.saved = keys.has(snap.current.key);
    }

    /**
     * 变更签名：界面拿它判断"要不要重新拉一份完整队列"。
     *   · 用它而不是条数 —— 置顶/回退这类**条数不变的重排**也必须被发现
     *   · 带上 `_savedRev` —— 「已保存列表」变了，每行的「加入已保存/已保存 ✓」
     *     要跟着刷新（用户要的实时反馈：点完立刻变成已保存态）
     */
    snap.rev = `${snap.current ? snap.current.key + (snap.current.outsideQueue ? '@h' : '@q') : '-'}`
      + `|${snap.items.map((i) => `${i.seq}.${i.key}`).join(',')}`
      + `|s${this._savedRev || 0}`;
    return snap;
  }

  /** 完整队列（界面按需拉，10Hz 的状态广播里只带前几条，省带宽） */
  listQueue() {
    return this._queueSnapshot(999);
  }

  /**
   * **当前待播放列表**（界面「当前待播放列表」卡片的数据源）。
   *
   * 与 `_queueSnapshot` 的区别：`queue` 永远只是点歌队列；这里回答
   * "现在这份播放列表接下来要放什么"：
   *   · kind='queue'  —— 正在放点歌队列 / 队列里有人等着 → 点歌队列（与原来一致）
   *   · kind='manual' —— 正在放已收录曲目或某个歌单 → 该来源的待播序列（当前轮次剩余）
   *   · kind='idle'   —— 正在放闲时歌单 → 本轮闲时序列的完整范围（当前曲用 playing 标出）
   *   · kind='none'   —— 什么都没在放且队列空
   * 10Hz 的状态里只带前几条 + rev；界面发现 rev 变了再调 listPending() 拉完整列表。
   *
   * @param {number} limit 最多返回多少条待播项
   */
  _pendingSnapshot(limit = 10) {
    const savedKeys = this._savedKeys();
    // ---- 点歌队列：正在放队列，或队列里已经有人排队（下一步必然先走队列）
    if (this.playingFromQueue || this.queue.items.length) {
      const snap = this._queueSnapshot(limit);
      let resume = null;
      // 未直播：任意现场都会接回；直播中只接回闲时现场（手动歌单/已收录播完是转去闲时歌单，
      // 不能提示"回到该歌单"）。与 next() 的恢复规则保持一致。
      let sus = this.track ? this._suspended : null;
      if (sus && this.streaming && sus.kind !== 'idle') sus = null;
      if (sus) {
        const song = sus.kind === 'manual'
          ? (sus.seq && sus.seq[sus.idx])
          : (this._idleSeq && this._idleSeq[sus.idx]);
        resume = {
          kind: sus.kind,
          label: sus.kind === 'manual' ? this._manualLabel(sus.src) : '闲时歌单',
          name: song ? (song.name || song.title || '') : '',
          position: Number(sus.position) || 0,
        };
      }
      return { ...snap, kind: 'queue', label: '点歌队列', title: '点歌队列', resume };
    }

    // ---- 手动播放的本地列表（歌单 / 已收录曲目）
    if (this.track && this.playingIdle && this._manualSource) {
      const src = this._manualSource;
      const label = this._manualLabel(src);
      const seq = Array.isArray(this._playSeq) ? this._playSeq : [];
      const idx = this._playIdx;
      const repeatOne = this.playMode === 'repeat-one';
      const curKey = dedupeKeyOf(this.track);
      const cur = {
        ...this._brief(this.track, {
          uname: '',
        }),
        key: curKey, seq: 0, saved: savedKeys.has(curKey),
        outsideQueue: false, position: 0,
      };
      /**
       * 非直播：显示的是**播放范围**本身（已收录全部曲目 / 歌单内曲目，按源顺序），
       * 与播放进度无关 —— 放完一首不会从列表里移出，序号也不动；当前曲用 playing 标出。
       * 直播：手动播放的曲目已进入点歌队列（kind='queue'），这里只作为在播时的兜底。
       */
      if (!this.streaming) {
        const full = this._manualPool(src).filter((song) => song && !this.blacklist.check(song).blocked);
        const shown = full.slice(0, limit).map((song, i) => {
          const key = dedupeKeyOf(song);
          return {
            position: i + 1,
            key,
            name: song.name || song.title || '未知',
            artists: song.artists || [],
            artistText: song.artistText || (song.artists || []).join(' / '),
            source: song.source,
            sourceLabel: SOURCE_LABEL[song.source] || song.source,
            duration: song.duration || 0,
            uname: '',
            saved: savedKeys.has(key),
            playing: key === curKey,
          };
        });
        const rev = `manual-range|${src.kind}|${src.id || ''}|${label}|${curKey}|`
          + `${this._manualSig(src)}|r${this._savedRev || 0}|${full.length}`;
        return {
          kind: 'manual', label, title: label, rev, staticRange: true,
          current: cur, items: shown, total: full.length, repeatOne, resume: null,
        };
      }
      // 单曲循环下后续曲目不会真的接着播 → 不列出误导性的"待播"
      const upcoming = (repeatOne || idx < 0) ? [] : seq.slice(idx + 1);
      // 只构造要发出去的前 limit 条；total 用长度算，避免长歌单在 10Hz 状态里反复全量建对象
      const shown = upcoming.slice(0, limit).map((song, i) => {
        const key = dedupeKeyOf(song);
        return {
          position: i + 1,
          key,
          name: song.name || song.title || '未知',
          artists: song.artists || [],
          artistText: song.artistText || (song.artists || []).join(' / '),
          source: song.source,
          sourceLabel: SOURCE_LABEL[song.source] || song.source,
          duration: song.duration || 0,
          uname: '',
          saved: savedKeys.has(key),
        };
      });
      // rev 用现成的序列签名（池/顺序/模式/黑名单/最近不重复变化都会变），不再每帧拼接全部曲目
      const rev = `manual|${src.kind}|${src.id || ''}|${label}|${idx}|${curKey}|`
        + `${this._playSeqSig || this._manualSig(src)}|r${this._savedRev || 0}|${this.playMode}|${seq.length}`;
      return {
        kind: 'manual', label, title: label, rev,
        current: cur, items: shown, total: upcoming.length, repeatOne, resume: null,
      };
    }

    // ---- 闲时歌单
    if (this.track && this.playingIdle) {
      // 展示歌单原顺序的完整范围（不暴露随机抽出的内部顺序）；
      // 实际下一首由播放模式决定（随机现抽 / 顺序往后 / 单曲循环停留）。
      // 非直播也走这里：_idleSeq 是内部播放序列（随机模式下已打乱），不能拿来当列表展示。
      const seq = this._idlePoolTracksNow();
      const repeatOne = this.playMode === 'repeat-one';
      const curKey = dedupeKeyOf(this.track);
      const cur = {
        ...this._brief(this.track, {
          uname: '',
        }),
        key: curKey, seq: 0, saved: savedKeys.has(curKey),
        outsideQueue: false, position: 0,
      };
      /**
       * 直播中的闲时歌单不是点歌队列：待播卡片展示歌单原顺序的完整范围，当前曲用 playing 标出，
       * 已播放的曲目保留在列表里（与未直播时手动播放歌单的静态范围一致）。
       * 实际选曲由 _nextLiveIdleTrack 按当前播放模式决定，不把闲时曲写进点歌历史。
       */
      const shown = seq.slice(0, limit).map((song, i) => {
        const key = dedupeKeyOf(song);
        return {
          position: i + 1,
          key,
          name: song.name || song.title || '未知',
          artists: song.artists || [],
          artistText: song.artistText || (song.artists || []).join(' / '),
          source: song.source,
          sourceLabel: SOURCE_LABEL[song.source] || song.source,
          duration: song.duration || 0,
          uname: '',
          saved: savedKeys.has(key),
          playing: key === curKey,
        };
      });
      const target = this._idleTargetLabel();
      const idleSig = this.streaming ? this._idleSig() : (this._idleSeqSig || this._idleSig());
      const rev = `idle-range|${target}|${curKey}|`
        + `${idleSig}|r${this._savedRev || 0}|${this.playMode}|${seq.length}`;
      return {
        kind: 'idle', label: '闲时歌单', title: `闲时歌单（${target}）`, rev, staticRange: true,
        current: cur, items: shown, total: seq.length, repeatOne, resume: null,
      };
    }

    return { kind: 'none', label: '', title: '', rev: 'none', current: null, items: [], total: 0, repeatOne: false, resume: null };
  }

  /** 完整「当前待播放列表」（界面按需拉取） */
  listPending() {
    return this._pendingSnapshot(999);
  }

  /**
   * 待播放列表里右键「立刻播放」：
   *   · 非直播的手动列表（已收录 / 用户歌单）：直接从该曲起播，后续仍按当前模式接着走
   *   · 直播闲时：立刻切到所选曲，并把这次跳转记进上一首回退栈
   */
  async playPending(input = {}) {
    const key = input && typeof input.key === 'string' ? input.key : '';
    if (!key) return { ok: false, msg: '缺少要播放的曲目' };
    const snap = this._pendingSnapshot(1);
    if (snap.kind === 'manual' && this._manualSource) {
      const src = this._manualSource;
      const rawPool = this._manualPool(src);
      const idx = rawPool.findIndex((s) => s && dedupeKeyOf(s) === key);
      if (idx < 0 || this.blacklist.check(rawPool[idx]).blocked) {
        return { ok: false, msg: '这首已经不在待播放列表里了' };
      }
      const args = src.kind === 'saved'
        ? { kind: 'saved', from: idx + 1, fromGiven: true }
        : { kind: 'playlist', id: src.id, from: idx + 1, fromGiven: true };
      // 「立刻播放」只是在这份待播列表里跳转，保留本会话已经移出的曲目
      return this._playManual(args, { keepHidden: true });
    }
    if (snap.kind === 'idle' && this.streaming) {
      const pool = this._idlePoolTracksNow();
      const song = pool.find((s) => dedupeKeyOf(s) === key);
      if (!song) return { ok: false, msg: '这首已经不在待播放列表里了' };
      const cur = this.track || null;
      const curKey = cur ? dedupeKeyOf(cur) : null;
      const curIsIdle = !!(cur && this.playingIdle && !this._manualSource && !this.playingFromQueue);
      if (curIsIdle && curKey && pool.some((s) => dedupeKeyOf(s) === curKey)) {
        const top = this._idleDrawn.length ? this._idleDrawn[this._idleDrawn.length - 1] : null;
        if (!top || dedupeKeyOf(top) !== curKey) this._idleDrawn.push(cur);
      } else if (curKey && !pool.some((s) => dedupeKeyOf(s) === curKey)) {
        this._idleDrawn = this._idleDrawn.filter((s) => s && dedupeKeyOf(s) !== curKey);
      }
      const top = this._idleDrawn.length ? this._idleDrawn[this._idleDrawn.length - 1] : null;
      if (!top || dedupeKeyOf(top) !== key) this._idleDrawn.push(song);
      this._idleAfterRemovalKey = null;
      this.playingIdle = true;
      this.playingFromQueue = false;
      this.playingOrdered = false;
      this._suppressIdle = false;
      this.stats.played++;
      await this.load(song, { requester: { uid: 'idle', uname: '闲时歌单' }, requestedAt: Date.now() });
      this.emit('change');
      return { ok: true, playing: song.name || song.title || '' };
    }
    return { ok: false, msg: '当前列表不支持立刻播放' };
  }

  /**
   * 待播放列表里右键「从列表中移出」：只从**本次播放会话**的待播放列表/选曲池里临时隐藏，
   * 不改写 savedPlaylist、用户歌单，也不触碰任何封面文件；离开本次会话/重新起播后恢复。
   * 当前曲被移出时仍让它播完，下一首从它原来的后一位接上。
   */
  removePending(input = {}) {
    const key = input && typeof input.key === 'string' ? input.key : '';
    if (!key) return { ok: false, msg: '缺少要移出的曲目' };
    const snap = this._pendingSnapshot(1);
    if (snap.kind === 'manual' && this._manualSource) {
      const src = this._manualSource;
      const song = this._manualPool(src).find((s) => s && dedupeKeyOf(s) === key);
      if (!song) return { ok: false, msg: '这首已经不在待播放列表里了' };
      const label = song.name || song.title || '';
      // 先保存旧序列游标：清掉 _playSeq 后，_nextManualTrack 按新池重建时据此锚定原位置的后一首
      const prevSeq = Array.isArray(this._playSeq) ? this._playSeq.slice() : null;
      const prevIdx = this._playIdx;
      this._manualHidden.add(key);
      // 让序列按隐藏后的可见池重建；不改 config，所以 _manualSig 已把隐藏集合算进去
      this._playSeq = null;
      this._playIdx = -1;
      this._playSeqSig = null;
      if (prevSeq && prevSeq.length && prevIdx >= 0) this._manualRemovedCursor = { seq: prevSeq, idx: prevIdx };
      const msg = `已从当前待播放列表移出《${label}》（不改动原歌单/已收录曲目）`;
      const remaining = this._manualPool(src).filter((s) => s && !this.blacklist.check(s).blocked).length;
      if (remaining === 0) {
        // 本次会话把可见曲目全部移出 = 按「曲目播完」收尾：
        //   · 直播中：交给 next() 按原逻辑转去闲时歌单（队列/点歌前闲时现场由 next 统一接管）
        //   · 非直播：直接停播、清空播放任务，不落回闲时歌单
        this.notify('info', msg);
        if (this.streaming) {
          this.emit('change');
          this.next({ force: true }).catch((e) => this.log('[engine] 列表移空后转闲时失败:', e && e.message));
        } else {
          this._stopPlaybackAsFinished(true);
        }
        return { ok: true, removed: label, msg, listEmptied: true, sessionOnly: true };
      }
      this.notify('info', msg);
      this.emit('change');
      return { ok: true, removed: label, msg, sessionOnly: true };
    }
    if (snap.kind === 'idle') {
      const poolBefore = this._idlePoolTracksNow();
      const song = poolBefore.find((s) => s && dedupeKeyOf(s) === key);
      if (!song) return { ok: false, msg: '这首已经不在待播放列表里了' };
      const label = song.name || song.title || '';
      const curKey = this.track ? dedupeKeyOf(this.track) : null;
      const removedCurrent = !!(curKey && curKey === key);
      // 预先算出原顺序里“当前曲后面第一首仍存活（且不是被移出这首）”的曲目：
      // 当前曲被移出时它是下一个入口；当前曲仍在时用于非直播重排后仍从当前曲的后一位接上。
      let nextKey = null;
      if (curKey && poolBefore.length > 1) {
        const ci = poolBefore.findIndex((s) => dedupeKeyOf(s) === curKey);
        if (ci >= 0) {
          for (let step = 1; step < poolBefore.length; step++) {
            const cand = poolBefore[(ci + step) % poolBefore.length];
            const k = dedupeKeyOf(cand);
            if (k !== key && k !== curKey) { nextKey = k; break; }
          }
        }
      }
      this._idleHidden.add(key);
      this._idleSeq = null;
      this._idleIdx = -1;
      this._idleSeqSig = null;
      const msg = `已从当前待播放列表移出《${label}》（不改动原歌单/已收录曲目）`;
      const remaining = this._idlePoolTracksNow().length;
      if (remaining === 0) {
        // 本次会话的闲时列表已无可播曲目：按列表播完收尾（直播/非直播都停为无播放任务）
        this.notify('info', msg);
        this._stopPlaybackAsFinished(true);
        return { ok: true, removed: label, removedCurrent, msg, listEmptied: true, sessionOnly: true };
      }
      // 顺序/列表循环：接当前曲后一位；单曲循环：仍停当前曲；当前曲被移出：接它原位置的后一首
      this._idleAfterRemovalKey = removedCurrent ? nextKey
        : (this.playMode === 'repeat-one' ? curKey : nextKey);
      if (!removedCurrent) this._idleDrawn = this._idleDrawn.filter((s) => !s || dedupeKeyOf(s) !== key);
      this.notify('info', msg);
      this.emit('change');
      return { ok: true, removed: label, removedCurrent, msg, sessionOnly: true };
    }
    return { ok: false, msg: '当前列表不支持移出' };
  }

  /**
   * 已保存播放列表（下播时自动存下来的那份）。
   * `saved` 恒为 true —— 界面三个列表共用一套"加入已保存"按钮渲染，
   * 靠它把这一列画成「已保存 ✓」，不用为这一列另写分支。
   */
  listSaved() {
    return (this.config.savedPlaylist || []).map((it) => {
      // 快照里存的是创建时的原始 song；返回给界面前统一走 coverUrlFor：
      // 旧网易云快照的封面地址可能是坏的、B 站要经本地代理、本地曲要查内嵌封面。
      // 只构造返回副本，不回写用户配置。
      const song = it.song ? { ...it.song, cover: this.coverUrlFor(it.song) } : it.song;
      return {
        name: it.song && (it.song.name || it.song.title),
        artistText: it.song && it.song.artistText,
        source: it.song && it.song.source,
        uname: it.uname,
        song,
        saved: true,
      };
    });
  }

  /** 把已保存列表整份排进当前队列（想接着上次的继续点就用它） */
  queueSaved({ clearFirst = false } = {}) {
    const saved = this.config.savedPlaylist || [];
    if (!saved.length) return { ok: false, msg: '还没有已保存的播放列表（下播时会自动保存）' };
    if (clearFirst) this.queue.clear();
    let n = 0;
    for (const it of saved) {
      const r = this.queue.push(it.song, { uid: it.uid || 'saved', uname: it.uname || '已保存', isAnchor: true }, { force: true });
      if (r.ok) n++;
    }
    /**
     * **正在放的那首不要排进来**（2026-09-27 修）。
     *
     * 它已经在放了 —— 再排一次就会变成"下一首还是它"，更要命的是有人点歌时
     * 抢占会取到 items[0] = 正在放的它，把同一首重新载入一遍，
     * 界面上看就是"点了歌没反应"（用户实测报的就是这个）。
     *
     * `clearFirst` 时 current 也被清了，所以这里只在"接着放"的语义下摘。
     */
    const dropped = this._dropPlayingFromQueue();
    this.notify('info', `已把 ${n - dropped} 首已保存曲目排入当前队列${dropped ? '（正在播放的那首不重复排）' : ''}`);
    this.emit('change');
    return { ok: true, queued: n - dropped, total: saved.length, skippedPlaying: dropped };
  }

  /**
   * **把「已保存播放列表」当成一张本地歌单直接播放。**
   *
   * 与"闲时歌单"的区别在于触发方式：闲时是"队列空了自动顶上"，
   * 这里是你主动按播放 —— 待机状态想放点东西时用。
   *
   * 因为它属于"点歌队列之外"的播放，所以播放模式（顺序/单曲/随机）
   * 与上一首/下一首全都生效，和闲时歌单走的是同一套序列与游标。
   *
   * @param {{from?:number}} opts from=从第几首开始（1 起）
   */
  /**
   * `playSaved` 的**同步前置检查**。
   *
   * 为什么单独抽出来（2026-09-26 修）：`playSaved` 走的是"立刻回执 +
   * 后台慢慢加载"（见 commands.js 的 fireAndForget 注释）。这样一来
   * **凡是在 await 之前就能判断的失败，都会被那个回执吞掉** ——
   * 用户点「播放已保存歌单」，按钮变一下、然后什么都不发生，也没有任何提示。
   * 抽成同步函数后，命令层可以在回执之前先问一次，把原因**如实**返回给界面。
   * 文案只留这一处，避免命令层抄一份、以后改一处忘一处。
   *
   * @returns {null|{ok:false, msg:string}} 通过检查返回 null
   */
  playSavedGuard() {
    if (!(this.config.savedPlaylist || []).length) {
       return { ok: false, msg: '「已收录曲目」是空的（在列表里点「保存到已收录曲目」往里加歌）' };
    }
    /**
     * 2026-12-27 起直播中手动播放 = 点歌（加入待播放队列），不再拒绝任何正在播的状态：
     * 观众点的歌不会被顶掉（新歌排到队尾），闲时歌单/已收录/歌单被入队曲目抢占时
     * 记下现场，队列播完回到闲时歌单同一首同一进度。这里只剩「列表为空」的同步检查。
     */
    return null;
  }

  /**
   * @param {{from?:number, fromGiven?:boolean}} opts
   *   fromGiven=true 表示用户点的是具体某一行（直播中只把这一首加入点歌列表）；
   *   省略/false 表示「播放全部」（直播中按顺序把全部已收录曲目加入点歌列表）。
   */
  async playSaved({ from = 1, fromGiven = false } = {}) {
    // 已收录作为临时播放来源：只走手动序列（_playSeq），绝不读写 config.idle / savedPlaylist。
    return this._playManual({ kind: 'saved', from, fromGiven });
  }

  /**
   * 手动从某个用户歌单播放（from 为该歌单内的 1 起行号）；不改 idle、不复制进已收录。
   * 直播中 fromGiven=true（行内 ▶ 从这首开始）→ 整张歌单入队、从该行起循环补全；
   * 否则整张歌单按原顺序入队。
   */
  async playPlaylist({ id, from = 1, fromGiven = false } = {}) {
    return this._playManual({ kind: 'playlist', id, from, fromGiven });
  }

  /**
   * 把某个用户歌单整份排进点歌队列（与 queueSaved 同语义：force、正在播的那首不重复排）。
   * clearFirst 只清待播队列，不管闲时配置。
   */
  queuePlaylist({ id, clearFirst = false } = {}) {
    const pl = this._userPlaylistById(id);
    if (!pl) return { ok: false, msg: '歌单不存在' };
    const songs = (Array.isArray(pl.songs) ? pl.songs : []).map((e) => e && e.song).filter(Boolean);
    if (!songs.length) return { ok: false, msg: `歌单「${pl.name || '未命名歌单'}」是空的，先添加歌曲再排队` };
    if (clearFirst) this.queue.clear();
    let n = 0;
    for (const song of songs) {
      const r = this.queue.push(song, { uid: `playlist:${pl.id}`, uname: `歌单《${pl.name || '未命名歌单'}》`, isAnchor: true }, { force: true });
      if (r.ok) n++;
    }
    const dropped = this._dropPlayingFromQueue();
    this.notify('info', `已把 ${n - dropped} 首歌单「${pl.name || '未命名歌单'}」曲目排入当前队列${dropped ? '（正在播放的那首不重复排）' : ''}`);
    this.emit('change');
    return { ok: true, id: pl.id, queued: n - dropped, total: songs.length, skippedPlaying: dropped };
  }

  // ------------------------------------------------ 列表项管理（各列表共用）
  /**
   * 丢弃闲时序列的缓存（曲池变了就必须重建）。
   *
   * 原来只有 `savedAddMany` 做了这件事，「加入已保存」这个**单首**入口没做 ——
   * 于是正在放闲时歌单时点「加入已保存」，新歌要等下一次重建才可能被排进去
   * （用户会以为"加了没用"）。增删都该走这里。
   */
  _invalidateIdleSeq() {
    this._idleSeq = null;
    this._idleIdx = -1;
    this._idleSeqSig = null;
    this._idlePoolCache = null;
  }

  /**
   * 「已保存播放列表」变了（增/删/清空）。
   *
   * 两件事：闲时序列作废（曲池变了）+ 递增 `_savedRev`。
   * 后者是给界面用的：队列快照的变更签名里带上它，界面才会去重拉一份列表，
   * 把每行的「加入已保存 / 已保存 ✓」状态刷新过来 —— 不带的话，刚加入的那首
   * 在队列里还显示"可以加入"（用户要的实时反馈就断了一半）。
   */
  _savedChanged() {
    this._savedRev = (this._savedRev || 0) + 1;
    this._invalidateIdleSeq();
    // 手动序列（若正在用手动来源）也要按新池重建；保留 _manualSource
    this._playSeq = null;
    this._playIdx = -1;
    this._playSeqSig = null;
  }

  /** 用户歌单发生写入变更：作废闲时序列/池，并递增歌单版本（手动序列签名随之变化） */
  _playlistsChanged() {
    this._userPlaylistsRev = (this._userPlaylistsRev || 0) + 1;
    this._invalidateIdleSeq();
    this._playSeq = null;
    this._playIdx = -1;
    this._playSeqSig = null;
  }

  // ------------------------------------------------ 用户歌单（多歌单管理，独立于已收录）
  _withPlayableCovers(view) {
    if (!view || !Array.isArray(view.songs)) return view;
    return {
      ...view,
      songs: view.songs.map((entry) => (entry && entry.song
        ? { ...entry, song: { ...entry.song, cover: this.coverUrlFor(entry.song) } }
        : entry)),
    };
  }
  listPlaylists() {
    const r = userPlaylists.listPlaylists(this.config);
    return r && r.ok ? { ...r, playlists: r.playlists.map((p) => this._withPlayableCovers(p)) } : r;
  }
  getPlaylist(id) {
    const r = userPlaylists.getPlaylist(this.config, { id });
    return r && r.ok ? { ...r, playlist: this._withPlayableCovers(r.playlist) } : r;
  }
  createPlaylist(input = {}) {
    const r = userPlaylists.createPlaylist(this.config, input);
    if (r.ok) this._playlistsChanged();
    return r;
  }
  updatePlaylist(input = {}) {
    const r = userPlaylists.updatePlaylist(this.config, input);
    if (r.ok) this._playlistsChanged();
    return r;
  }
  deletePlaylist(id) {
    const r = userPlaylists.deletePlaylist(this.config, { id });
    if (!r.ok) return r;
    const idle = this._idleConfig();
    if (this._idleScope() === 'playlists' && Array.isArray(idle.playlistIds) && idle.playlistIds.includes(id)) {
      idle.playlistIds = idle.playlistIds.filter((x) => x !== id);
    }
    if (this._manualSource && this._manualSource.kind === 'playlist' && this._manualSource.id === id) this._clearManualSource();
    this._playlistsChanged();
    if (idle.enabled && this._idleScope() === 'playlists' && (!Array.isArray(idle.playlistIds) || idle.playlistIds.length === 0)) {
      this._idlePoolCache = null;
      this._idleSeq = null;
      this._idleIdx = -1;
      this._idleSeqSig = null;
      this.notify('warn', '闲时目标为空：闲时歌单已开启但没有可用歌单，不会回退到全部已收录');
    }
    return r;
  }
  addToPlaylist(id, songs) {
    const r = userPlaylists.addToPlaylist(this.config, { id, songs });
    if (r.ok) this._playlistsChanged();
    return r;
  }
  removeFromPlaylist(id, input) {
    const req = Array.isArray(input)
      ? { id, entryIds: input }
      : (typeof input === 'string' ? { id, entryId: input } : { id, ...(input || {}) });
    const r = userPlaylists.removeFromPlaylist(this.config, req);
    if (r.ok) this._playlistsChanged();
    return r;
  }
  reorderPlaylist(id, order) {
    const r = userPlaylists.reorderPlaylist(this.config, { id, order });
    if (r.ok) this._playlistsChanged();
    return r;
  }
  sortPlaylist(id, by, dir) {
    const r = userPlaylists.sortPlaylist(this.config, { id, by, dir });
    if (r.ok) this._playlistsChanged();
    return r;
  }
  copyPlaylist(id, name) {
    const r = userPlaylists.copyPlaylist(this.config, { id, name });
    if (r.ok) this._playlistsChanged();
    return r;
  }
  mergePlaylists(ids, name, deleteSources) {
    const r = userPlaylists.mergePlaylists(this.config, { ids, name, deleteSources });
    if (!r.ok) return r;
    // 合并源被删除时，同步清理 idle.playlistIds 中指向已删歌单的引用
    const removed = new Set((r.deletedIds || []).map(String));
    if (removed.size) {
      const idle = this._idleConfig();
      if (Array.isArray(idle.playlistIds)) idle.playlistIds = idle.playlistIds.filter((x) => !removed.has(x));
      if (this._manualSource && this._manualSource.kind === 'playlist' && removed.has(this._manualSource.id)) this._clearManualSource();
    }
    this._playlistsChanged();
    if (removed.size && this._idleConfig().enabled && this._idleScope() === 'playlists' && !(this._idleConfig().playlistIds || []).length) {
      this.notify('warn', '闲时目标为空：闲时歌单已开启但没有可用歌单，不会回退到全部已收录');
    }
    return r;
  }
  movePlaylistEntries(fromId, toId, entryIds) {
    const r = userPlaylists.movePlaylistEntries(this.config, { fromId, toId, entryIds });
    if (r.ok) this._playlistsChanged();
    return r;
  }
  exportPlaylistM3u(id) { return userPlaylists.exportPlaylistM3u(this.config, { id }); }
  importPlaylistM3u(content, name) {
    const r = userPlaylists.importPlaylistM3u(this.config, { content, name });
    if (r.ok) this._playlistsChanged();
    return r;
  }

  // ------------------------------------------------ 网易云歌单 → 用户歌单：只读 Diff 预览 / 确认增量同步
  /** 预览：不写 config、不写文件、不推进基线；返回 confirmToken 供确认 */
  previewPlaylistSync(params = {}) {
    return playlistSync.previewSync({
      config: this.config,
      fetchRemote: (q) => playlistSync.fetchNeteaseRemote(this.netease, q),
      params: params || {},
    });
  }
  /** 确认同步：重新拉取并核对 confirmToken；只有成功写入才更新映射/基线，由命令层 saveConfig */
  async applyPlaylistSync(params = {}) {
    const r = await playlistSync.applySync({
      config: this.config,
      fetchRemote: (q) => playlistSync.fetchNeteaseRemote(this.netease, q),
      params: params || {},
    });
    if (r && r.ok) {
      this._playlistsChanged();
      this.emit('change');
    }
    return r;
  }

  /**
   * 把一首歌加入「已保存播放列表」（也就是闲时歌单的来源）。
   * 任何列表里的条目都能这么加 —— 已播放里听到好听的可以直接留到下一场。
   */
  savedAdd(song, meta = {}) {
    if (!song) return { ok: false, msg: '没有可加入的曲目' };
    const list = this.config.savedPlaylist || (this.config.savedPlaylist = []);
    const key = dedupeKeyOf(song);
    if (list.some((it) => dedupeKeyOf(it.song) === key)) {
       return { ok: false, msg: '这首已经在已收录曲目里了' };
    }
    list.push({ song, uid: meta.uid || '', uname: meta.uname || '', requestedAt: Date.now() });
    this._savedChanged();
    this.emit('change');
    return { ok: true, count: list.length, name: song.name || song.title };
  }

  /**
   * **批量加入「已保存播放列表」**。
   * 设计前提（用户定的）：不管来源是网易云歌单、本地曲库还是收藏，
   * 一律汇入这一个列表 —— 它才是"闲时歌单"的唯一内容来源。
   */
  savedAddMany(songs, meta = {}) {
    const list = this.config.savedPlaylist || (this.config.savedPlaylist = []);
    const have = new Set(list.map((it) => dedupeKeyOf(it.song)));
    let added = 0;
    let dup = 0;
    for (const song of songs || []) {
      if (!song) continue;
      const k = dedupeKeyOf(song);
      if (have.has(k)) { dup++; continue; }
      have.add(k);
      list.push({ song, uid: meta.uid || '', uname: meta.uname || '', requestedAt: Date.now() });
      added++;
    }
    this._savedChanged();
    this.emit('change');
    return { ok: true, added, dup, count: list.length };
  }

  /**
   * 从某个来源整批拉进「已保存播放列表」。
   * @param {'favorites'|'local'|'playlist'} source
   */
  async savedPullFrom(source, { playlistId = '' } = {}) {
    let songs = [];
    let label = '';
    if (source === 'favorites') {
      songs = (this.config.favorites || []).map((f) => f.song);
      label = '我的收藏';
    } else if (source === 'local') {
      songs = this.local.tracks.map((t) => ({ ...t, source: 'local' }));
      label = '本地曲库';
    } else if (source === 'playlist') {
      const pid = playlistId || (this.config.playlists && this.config.playlists.imported && this.config.playlists.imported[0] && this.config.playlists.imported[0].id);
      if (!pid) return { ok: false, msg: '还没有导入过歌单' };
      const pl = await this.netease.playlist(pid, { limit: 0 });
      if (!pl.ok) return { ok: false, msg: pl.msg || '歌单拉取失败' };
      songs = pl.tracks;
      label = pl.name || '已导入歌单';
      if (pl.truncated) {
        this.notify('warn', `《${pl.name}》只取到 ${pl.fetched}/${pl.trackCount} 首（多半是没登录网易云）`);
      }
    } else {
      return { ok: false, msg: '未知来源：' + source };
    }
    if (!songs.length) return { ok: false, msg: `${label}里没有曲目` };
    const r = this.savedAddMany(songs, { uname: label });
     this.notify('info', `已从「${label}」收录到已收录曲目：新增 ${r.added} 首${r.dup ? `，跳过重复 ${r.dup} 首` : ''}（共 ${r.count} 首）`);
    return { ...r, source, label };
  }

  /** 按序号从「已保存播放列表」移除 */
  savedRemoveAt(index) {
    const list = this.config.savedPlaylist || [];
    const i = Number(index) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= list.length) return { ok: false, msg: '序号不对' };
    const [removed] = list.splice(i, 1);
    this._savedChanged();   // 曲池变了 → 闲时序列重建 + 界面重拉队列（saved 角标要跟着变）
    this.emit('change');
    return { ok: true, removed: removed.song && (removed.song.name || removed.song.title) };
  }

  /** 按序号从「已播放列表」移除（只影响历史，不动队列） */
  historyRemoveAt(index) {
    const i = Number(index) - 1;
    const len = this.history.length;
    if (!Number.isInteger(i) || i < 0 || i >= len) return { ok: false, msg: '序号不对' };
    // 列表是倒序展示的（最近在前），所以要把展示序号换算回内部下标
    const real = len - 1 - i;
    const [removed] = this.history.splice(real, 1);
    this.emit('change');
    return { ok: true, removed: removed.song && (removed.song.name || removed.song.title) };
  }

  /**
   * 对任意一首歌拉黑（不必先入队）。
   * type: song(按平台 ID 或本地路径) | keyword(标题关键词) | artist(歌手) | bvid
   * 这三种粒度在"已播放/已保存"里同样需要 —— 听到不合适的直接连歌手一起拉黑。
   */
  blacklistSong(song, type = null) {
    if (!song) return { ok: false, msg: '没有可拉黑的曲目' };
    let r;
    if (type === 'keyword') {
      r = this.blacklist.add({ type: 'keyword', value: song.name || song.title, note: '来自列表操作' });
    } else if (type === 'artist') {
      const a = (song.artists || [])[0];
      if (!a) return { ok: false, msg: '这首没有歌手信息' };
      r = this.blacklist.add({ type: 'artist', value: a, note: '来自列表操作' });
    } else {
      r = this.blockTrack(song, { note: '来自列表操作' });
    }
    if (r.ok) this.syncBlacklistToConfig();
    this.emit('change');
    return r;
  }

  clearSaved() {
    const n = (this.config.savedPlaylist || []).length;
    this.config.savedPlaylist = [];
    this._savedChanged();
    this.emit('change');
    return { ok: true, removed: n };
  }

  /** 已播放列表（从当前播放列表里播完的，最近的在前） */
  listHistory(limit = 200) {
    const keys = this._savedKeys();
    return this.history.slice(-limit).reverse().map((h) => ({
      name: h.song && (h.song.name || h.song.title),
      artistText: h.song && h.song.artistText,
      source: h.song && h.song.source,
      uname: (h.meta && h.meta.requester && h.meta.requester.uname) || '',
      at: h.at,
      song: h.song,
      /** 已经在「已保存播放列表」里 → 界面把按钮画成「已保存 ✓」 */
      saved: !!h.song && keys.has(dedupeKeyOf(h.song)),
    }));
  }

  /** 清空已播放列表（不影响队列） */
  clearHistory() {
    const n = this.history.length;
    this.history = [];
    this.recentPlayed = [];   // 「已播放」清了，"近期不重复"的底账也该一起清
    this.emit('change');
    return { ok: true, removed: n };
  }

  /** 切换缓存目录（音频/封面/歌词都在它下面）；返回新目录与统计 */
  setCacheDir(dir) {
    const next = (dir || '').trim();
    this.config.cache = { ...(this.config.cache || {}), dir: next };
    const resolved = resolveCacheDir(this.config);
    if (path.resolve(resolved) === path.resolve(this.cache.dir || '')) {
      return { ok: true, dir: resolved, unchanged: true };
    }
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch (e) {
      return { ok: false, msg: `目录不可用（${e.message}）：${resolved}` };
    }
    // 换目录 = 换一个缓存实例；旧目录的文件保留不动（用户的东西不替他删）
    this.cache = new MediaCache({
      dir: resolved,
      enabled: this.config.cache.enabled !== false,
      maxBytes: (this.config.cache.maxMB || 2048) * 1024 * 1024,
      maxFileBytes: (this.config.cache.maxFileMB || 120) * 1024 * 1024,
      log: this.log,
    });
    this.cache.init();
    this.notify('info', `缓存目录已切换到：${resolved}（旧目录的文件保留未动）`);
    this.emit('change');
    return { ok: true, dir: resolved };
  }

  // ============================================================ 本地库 / 缓存诊断与清理
  /**
   * 收集配置里对本地文件的引用（只读快照）：已收录、收藏、用户歌单、当前播放。
   * 同一文件可能被多处引用；诊断只报告 owners，不修改任何快照。
   */
  _libraryReferences() {
    const refs = [];
    const add = (song, owner) => {
      if (song && song.source === 'local' && song.file) refs.push({ file: song.file, owner });
    };
    for (const it of this.config.savedPlaylist || []) {
      add(it && it.song, { type: 'savedPlaylist', label: '已收录' });
    }
    for (const it of this.config.favorites || []) {
      add(it && it.song, { type: 'favorite', label: '收藏' });
    }
    for (const pl of this.config.userPlaylists || []) {
      for (const e of (pl && pl.songs) || []) {
        add(e && e.song, { type: 'userPlaylist', id: pl.id, name: pl.name || '', label: '歌单' });
      }
    }
    if (this.track) add(this.track, { type: 'current', label: '当前播放' });
    return refs;
  }

  /**
   * 诊断本地曲库与缓存：只读，不写索引、不删文件、不自动修复。
   * @param {{deep?:boolean}} [opts] deep=true 时对缓存 bin / 本地文件计算 sha256 并找重复内容
   */
  diagnoseLibrary({ deep = false } = {}) {
    const cacheDir = (this.cache && this.cache.dir) || '';
    const coverDir = (this.local && this.local.coverDir) || '';
    const report = libraryDiagnostics.diagnoseLibrary({
      cacheDir,
      coverDir,
      tracks: (this.local && this.local.tracks) || [],
      issues: (this.local && this.local.issues) || [],
      references: this._libraryReferences(),
      activeKeys: this.cache && this.cache._active ? [...this.cache._active] : [],
      deep: !!deep,
      scanned: !!(this.local && this.local.scanned),
    });
    if (report && report.cache) report.cache.enabled = !!(this.cache && this.cache.enabled);
    return report;
  }

  /**
   * 清理缓存/封面里的派生残渣。默认只预览；必须先拿到 confirmToken，
   * 再显式传 dryRun:false + 同一 confirmToken 才会真正删除。
   * 不触碰用户音频；是否真的删、删了多少按实际结果回报。
   */
  cleanupLibraryResidue({ dryRun = true, categories, confirmToken } = {}) {
    const cacheDir = (this.cache && this.cache.dir) || '';
    const coverDir = (this.local && this.local.coverDir) || '';
    const tracks = (this.local && this.local.tracks) || [];
    const r = libraryDiagnostics.cleanupResidue({
      dryRun: dryRun !== false,
      categories,
      confirmToken,
      cacheDir,
      coverDir,
      tracks,
      activeKeys: this.cache && this.cache._active ? [...this.cache._active] : [],
      scanned: !!(this.local && this.local.scanned),
    });
    // 部分失败时 ok=false 但已删掉的条目必须先让缓存索引重新对齐，否则内存里还留着刚删掉的条目。
    if (r && r.dryRun === false && (r.ok || r.removed > 0)) {
      try {
        if (this.cache && typeof this.cache.resync === 'function') this.cache.resync();
      } catch (e) {
        this.log('[diagnostics] 清理后缓存索引重建失败:', e.message);
        r.resyncError = e.message;
      }
      this.emit('change');
      this.notify(r.failed && r.failed.length ? 'warn' : 'info', `缓存/本地库清理：${r.msg}`);
    }
    return r;
  }

  /**
   * 只读列出持久下载任务账本（pending/ok/failed/interrupted）。
   * 账本与缓存命中判断无关；读取不修正任何文件，也不把损坏伪装成空历史。
   */
  listDownloads({ status, limit, offset } = {}) {
    if (!this.cache || typeof this.cache.listDownloads !== 'function') {
      return { ok: false, msg: '下载任务账本不可用', tasks: [], total: 0 };
    }
    return this.cache.listDownloads({ status, limit, offset });
  }

  /**
   * 预览/确认清理下载任务历史。只移除账本记录，不删除 .bin/.part 文件。
   * 默认预览；必须显式 dryRun:false + 预览返回的 confirmToken 才执行。
   * 默认只清 failed/interrupted；要清 ok（已完成历史）须显式传 statuses:['ok',...]。
   * active pending 永不清除。与 cleanupLibraryResidue 的令牌互不通用。
   */
  cleanupDownloadTasks({ dryRun = true, statuses = undefined, keys = undefined, confirmToken = '' } = {}) {
    if (!this.cache || typeof this.cache.cleanupDownloadTasks !== 'function') {
      return { ok: false, msg: '下载任务账本不可用', count: 0, removed: 0 };
    }
    const r = this.cache.cleanupDownloadTasks({
      dryRun: dryRun !== false,
      statuses: statuses === undefined ? ['failed', 'interrupted'] : statuses,
      keys,
      confirmToken,
    });
    if (r && r.dryRun === false && r.removed > 0) {
      this.emit('change');
      this.notify('info', `下载任务账本清理：${r.msg}`);
    }
    return r;
  }

  /**
   * 切歌。权限规则（可按需配置）：
   *   · 主播 / 房管 → 随便切
   *   · **点歌本人 → 只能切自己点的那首**（默认开启 ownOnly）
   *   · 其他人 → 只能由用户在工具本地（控制台 / HTTP 本地调用）切
   * @param {{uid?:any, uname?:string, isAdmin?:boolean, isAnchor?:boolean}} user
   * @param {{local?:boolean, force?:boolean}} [opts] local=true 表示"本工具内部操作"，无条件放行
   */
  async skip(user = {}, { local = false, force = false } = {}) {
    // 切歌是"我要听下一首"的显式意图 → 清掉 loading 期间留下的暂停意图
    this._pausePending = false;
    // 空场时没有可切的歌：拒绝切歌，避免旧逻辑从闲时歌单起播（界面按钮同步禁用）
    if (this._isVacant()) return { ok: false, reason: 'vacant', msg: '还没有在播或待播的歌' };
    const ownOnly = !this.config.queue || !this.config.queue.danmakuSkip
      || this.config.queue.danmakuSkip.ownOnly !== false;

    if (!local) {
      const isManager = this.queue.canManage(user);
      if (!isManager) {
        const owner = this.trackMeta && this.trackMeta.requester;
        const isOwner = ownOnly && owner && owner.uid != null && String(owner.uid) === String(user.uid);
        if (!isOwner) {
          const who = owner && owner.uname ? `（这首是「${owner.uname}」点的）` : '';
          this.notify('reject', `${user.uname || '观众'}：只有点歌本人或主播能切这首${who}`);
          return { ok: false, reason: 'not_owner', msg: '只有点歌本人或主播能切' };
        }
        this.notify('info', `${user.uname}：切掉自己点的歌`);
      }
    }

    this.stats.skipped++;
    if (local) this.notify('info', `${user.uname || '控制台'}：切歌`);
    const nextItem = await this.next({ force: true });
    // 统一返回结构：调用方要看的是"切歌有没有被允许"，
    // 而不是"下一首存不存在"（队列正好空了时 next 返回 null，别有歧义）
    return { ok: true, skipped: true, next: nextItem, nowPlaying: this.track ? (this.track.name || this.track.title) : null };
  }

  // ================================================================ 收藏
  /** 收藏/取消收藏（收藏列表可当闲时歌单音源） */
  toggleFavorite(song) {
    if (!song) return { ok: false, msg: '没有可收藏的曲目' };
    const list = this.config.favorites || (this.config.favorites = []);
    const key = dedupeKeyOf(song);
    const i = list.findIndex((f) => dedupeKeyOf(f.song) === key);
    if (i >= 0) {
      const [removed] = list.splice(i, 1);
      this.notify('info', `已取消收藏《${removed.song.name || removed.song.title}》`);
      this.emit('change');
      return { ok: true, favorited: false };
    }
    list.push({ song, addedAt: Date.now() });
    this.notify('info', `已收藏《${song.name || song.title}》`);
    this.emit('change');
    return { ok: true, favorited: true };
  }

  isFavorited(song) {
    if (!song) return false;
    const key = dedupeKeyOf(song);
    return (this.config.favorites || []).some((f) => dedupeKeyOf(f.song) === key);
  }

  listFavorites() {
    return (this.config.favorites || []).slice().reverse().map((f) => ({
      name: f.song.name || f.song.title, artistText: f.song.artistText,
      source: f.song.source, cover: this.coverUrlFor(f.song), addedAt: f.addedAt, song: f.song,
    }));
  }

  // ================================================================ 队列操作
  /** 把队列里的某一项置顶/上移/下移（index 为 1-based 队列序号） */
  moveInQueue(index, where = 'top') {
    const items = this.queue.items;
    if (!Number.isInteger(index) || index < 1 || index > items.length) {
      return { ok: false, msg: '序号不对' };
    }
    const [it] = items.splice(index - 1, 1);
    if (where === 'top') items.unshift(it);
    else if (where === 'up') items.splice(Math.max(0, index - 2), 0, it);
    else if (where === 'down') items.splice(Math.min(items.length, index), 0, it);
    else if (where === 'bottom') items.push(it);
    else return { ok: false, msg: 'where 必须是 top/up/down/bottom' };
    this.queue.emit('change', this.queue.list());
    this.emit('change');
    return { ok: true, item: this.queue._brief(it) };
  }

  /**
   * 从队列某一项直接拉黑。
   * type: song(默认按平台ID) | keyword(标题关键词) | artist(歌手) | bvid
   */
  blacklistFromQueue(index, type = null) {
    const it = this.queue.items[index - 1];
    if (!it) return { ok: false, msg: '序号不对' };
    const song = it.song;
    let r;
    if (type === 'keyword') {
      r = this.blacklist.add({ type: 'keyword', value: song.name || song.title, note: `来自队列第 ${index} 项` });
    } else if (type === 'artist') {
      const a = (song.artists || [])[0];
      if (!a) return { ok: false, msg: '这首没有歌手信息' };
      r = this.blacklist.add({ type: 'artist', value: a, note: `来自队列第 ${index} 项` });
    } else {
      r = this.blockTrack(song, { note: `来自队列第 ${index} 项` });
    }
    if (!r.ok) return r;
    this.syncBlacklistToConfig();
    // 不论哪种类型，都顺手把这一项从队列里摘掉 ——
    // 拉黑的本意就是不想让它播（第一版只在默认分支做了，另外两种漏了）
    const removed = this.queue.remove(index, { isAdmin: true });
    this.emit('change');
    return { ...r, removedFromQueue: removed.ok };
  }

  /** 解析曲目为可播放流 + 取歌词，然后命令播放器窗口加载 */
  async load(song, meta = {}) {
    /**
     * **真正打断上一次仍在飞的载入**（2026-09-26）。
     *
     * 用户明确要求："播放的时候如果还在缓存没出来的话有后续新的输入就中断
     * 当前任务响应后续操作 —— 这个是本地控制，一定要实时响应。"
     *
     * 光靠 `_loadSeq` 只是"晚到的结果丢弃"，底层 HTTP 请求还在跑、还占着
     * 连接（浏览器对同一 host 只有 6 条并发）。必须**真的 abort** 掉，
     * 把连接立刻释放，新操作才排得进去。
     *
     * 链路：AbortController → netease/kugou 的 `currentSignal` → `_fetch` 的 fetch(signal)
     * → Node 层直接掐掉 TCP 请求。
     */
    if (this._loadAbort) { try { this._loadAbort.abort(); } catch { /* 忽略 */ } }
    this._loadAbort = new AbortController();
    if (this.netease) this.netease.currentSignal = this._loadAbort.signal;
    if (this.kugou) this.kugou.currentSignal = this._loadAbort.signal;

    // 载入序号：双保险（abort 不保证每个异步分支都立刻退出）
    const seq = ++this._loadSeq;
    /**
     * 从指定秒数开始播（恢复被点歌打断的本地曲目时由 next() 通过 meta.resumeAt 传入）。
     * 普通切歌不带这个字段 → 0，行为与原来完全一致。
     */
    const resumeAt = Math.max(0, Number(meta.resumeAt) || 0);
    if (process.env.NEKOFM_TRACE === '1') this.log(`[engine] load seq=${seq}`, song.name || song.title, 'meta=' + JSON.stringify(meta && meta.requester || null));
    const stale = () => seq !== this._loadSeq;

    this.track = song;
    // 谁点的、什么时候开始播 —— 信息栏要显示，重开时也算一次
    this.trackMeta = {
      requester: meta.requester || { uid: null, uname: '' },
      requestedAt: meta.requestedAt || Date.now(),
      startedAt: Date.now(),
    };
    this.playback = { ...this.playback, status: 'loading', position: resumeAt, duration: song.duration || 0, error: '' };
    this.streamUrl = '';
    this.lyricTimeline = { meta: {}, lines: [] };
    this.lyricRev++;
    this.emit('change');

    try {
      // 本地曲目：先把封面准备好（侧车图 → 内嵌抽取并缓存），否则信息栏没图
      if (song.source === 'local' && song.file && this.local.prepareCover) {
        this.local.prepareCover(song.file).catch(() => {});
      }

      /**
       * **取流与取歌词并行，但开播只等取流**（2026-09-26 改）。
       *
       * 原来写的是 `await Promise.all([取流, 取歌词])` —— 开播要等**两者都**回来。
       * 实测：直连取流 259ms / 取歌词 423ms（浏览器通道更慢）；
       * 也就是**白白多等一步**（用户问："老点歌机基本秒播，是不是有分段加载？"）。
       *
       * 现在：流一到就 emit play（立刻出声），歌词拿到再补时间轴 ——
       * 叠加层与底部歌词条都按 `lyricRev` 重推，晚到完全看不出来。
       */
      const streamPromise = this.resolveStream(song);
      const lyricPromise = this.resolveLyrics(song).catch((e) => {
        this.log('[engine] 歌词获取失败', e.message);
        return null;
      });
      const stream = await streamPromise;

      // 被更新的载入请求取代：这本身是正常的（用户切歌了）。
      // 但**绝不能静默** —— 原来只写日志，于是"引擎显示在播放、其实什么都没放"
      // 这种状态在界面上完全看不出来（我为此排查了很久）。
      // 现在带上序号，并在 trace 下给出提示，便于定位是谁触发了新的载入。
      if (stale()) {
        this.log(`[engine] 丢弃过期载入 seq=${seq}/${this._loadSeq}:`, song.name || song.title);
        if (process.env.NEKOFM_TRACE === '1') {
          this.notify('info', `载入被更新的请求取代：${song.name || song.title}（seq ${seq} → ${this._loadSeq}）`);
        }
        return;
      }

      if (!stream.ok) {
        // 被用户的新操作打断（code -4）→ 安静放弃，不报错也不跳歌
        if (stream.code === -4) {
          this.log(`[engine] 载入被新操作打断，放弃：${song.name || song.title}`);
          return;
        }
        this.playback = { ...this.playback, status: 'error', error: stream.msg };
        this.notify('error', `《${song.name || song.title}》：${stream.msg}`);
        this.emit('change');
        /**
         * 自动跳到下一首，避免卡死队列 —— 但**必须先确认自己没有过期**。
         *
         * 这个定时器原来是无条件的：只要 1.2 秒内用户自己又选了一首（或者上一次
         * 失败刚跳出下一首），它照样会把 `next()` 再执行一遍，把用户刚点的那首直接
         * 盖过去。用户明确要求过"本地控制一定要实时响应"，这种"点了没反应/点了被抢"
         * 正是最难受的一类。
         *
         * 加 `seq` 判断后：这段时间里只要发生过新的载入（`_loadSeq` 变了），这次的
         * 自动跳歌就作废 —— 新的那次载入自己成功与否，由它自己负责。
         * 顺带也止住了"连续失败 → 一堆定时器同时跳歌"的连锁。
         */
        setTimeout(() => {
          if (seq !== this._loadSeq) return;
          this.next().catch(() => { /* 跳歌失败交给下一次 */ });
        }, 1200);
        return;
      }
      if (stream.trial) {
        this.notify('warn', `《${song.name}》是会员曲，当前仅 45 秒试听 —— 请在控制台扫码登录网易云`);
      }

      this.streamUrl = stream.url;
      this.streamInfo = {
        level: stream.level, br: stream.br, via: stream.via, trial: stream.trial,
        quality: stream.quality, cached: !!stream.cached,
      };

      // 后台落盘缓存：**不阻塞播放**。首次仍走远端直链（立刻出声），
      // 下载在后台进行；下次播放这首歌就直接读本地文件。
      // 注意：试听片段（trial）绝不缓存，否则以后永远只能放那 45 秒。
      const ck = this.cache.keyFor(song);
      if (ck && !stream.cached && !stream.trial && stream.cacheSrc && this.config.cache && this.config.cache.enabled !== false) {
        this.cache.put(ck, stream.cacheSrc.url, {
          headers: stream.cacheSrc.headers,
          name: song.name || song.title, artist: song.artistText, source: song.source,
        }).then((res) => {
          if (res.ok && !res.skipped) this.log(`[engine] 《${song.name}》已缓存到本地`);
        }).catch(() => { /* 缓存失败不影响播放 */ });
      }
      /**
       * startPaused（2026-09-26 修）：用户可能在**解析直链期间**就按了暂停。
       * 旧行为：pause() 作用在**旧 audio** 上（那时新 src 还没设），等 load 完成
       * 再 emit play → audio.play() 把用户的暂停直接覆盖掉。表现出来就是
       * "点了暂停没反应，歌照样放"。
       * 现在把待播意图一起传下去，player.js 见到 startPaused 就只装源不播。
       */
      this.emit('player', {
        action: 'play',
        url: stream.url,
        track: song,
        volume: this.playback.volume,
        deviceId: this.playback.deviceId,
        startPaused: !!this._pausePending,
        // 0 = 从头播；>0 = 播放核心在 loadedmetadata 后定位到该秒数（见 player.js 的 play()）
        resumeAt,
        /**
         * **带上载入序号**（2026-09-26 加）：播放核心把它回填到每一次
         * playerStatus / playerPosition 上报里，engine 用它做**精确的过期判定** ——
         * 序号不是当前的，说明那份状态属于上一首，一律忽略。
         *
         * 为什么不用"状态字符串白名单"了：那套会误伤合法转移 ——
         * 音频**中途开始缓冲**时播放核心会报 `waiting`→loading，而白名单不允许
         * `playing → loading`，于是引擎一直显示 playing，实际没在响
         * （用户报告："歌词看见了但是一直卡着没播放，播放状态看着是 playing"）。
         */
        seq,
      });
      if (this._pausePending) this.playback = { ...this.playback, status: 'paused' };
      this.emit('change');

      /**
       * 歌词**晚到**：拿到再补时间轴。这中间界面显示"歌词 0 行"，
       * 通常几百毫秒后就填上（比"等歌词才出声"体验好得多）。
       * 被更新的载入取代（stale）就丢弃 —— 别把上一首的歌词贴到新歌上。
       */
      lyricPromise.then((lyrics) => {
        if (stale()) return;
        /**
         * 落地时**再查一次黑名单**（2026-10-16）：用户可能在"歌词正在取"
         * 这几百毫秒里点了「歌词配错 ✕」—— 那次请求已经在飞，
         * 直接贴上去会把刚被删掉的错词又挂回歌词条（而且 source 会被写成
         * 匹配来源，看起来像是"拉黑没生效"）。
         */
        if (lyrics && this.lyricBanFor(song)) return;
        if (lyrics) {
          this.lyricTimeline = lyrics.timeline;
          this.lyricSource = lyrics.source;
        } else {
          this.lyricSource = 'none';
          this.lyricTimeline = { meta: {}, lines: [] };
        }
        this.lyricRev++;
        this.emit('change');
      }).catch(() => { /* resolveLyrics 已 catch，这里兜底 */ });

      /**
       * 预载下一首（AIMP 的 "Pre-load next track while current is playing"）。
       * 延后 1.2s 再开始：先把当前这首的播放稳定下来，
       * 别让预载的请求跟"刚开始播"抢带宽和连接。
       * 用 setTimeout 而不是 await —— 预载绝不能拖慢当前这首的开播。
       */
      clearTimeout(this._preloadTimer);
      this._preloadTimer = setTimeout(() => {
        this._preloadNext().catch(() => { /* 预载失败无所谓 */ });
      }, 1200);
    } catch (e) {
      if (stale()) return;
      this.playback = { ...this.playback, status: 'error', error: String(e.message) };
      this.notify('error', `加载失败：${e.message}`);
      this.emit('change');
    }
  }

  /**
   * B站曲目补齐 cid（**幂等**；`BiliApi.videoInfo` 自带结果缓存与并发去重）。
   *
   * 为什么值得单拎出来：**缓存键就是 `bilibili-<bvid>-<cid>`**。任何"先算键、后取流"
   * 的地方都必须在算键**之前**补 cid，否则同一个视频会按两套键各存一份 ——
   * 实测踩过：`点播 BV 号` 与 `点歌 b站 关键词` 两条入口各存 17.3MB、互相不命中，
   * 界面上还显示"未缓存"（用户报告"缓存一直缓存不上"的真正来源）。
   *
   * 入口处（`orderVideo` / `orderByKeyword`）已经补过，这里是**兜底**：覆盖历史
   * 播放记录、已保存播放列表、收藏里那些早先存下来的无 cid 条目。
   */
  async _ensureBiliCid(song) {
    if (!song || song.source !== 'bilibili' || !song.bvid || song.cid) return song ? song.cid : null;
    try {
      // 带分P的键：多 P 视频要补的是**这一 P** 的 cid（否则落到第一 P）
      const info = await this.bili.videoInfo(this._biliLookupKey(song));
      if (info && info.cid) song.cid = info.cid;
    } catch (e) {
      this.log('[engine] 补 cid 失败，按无 cid 处理:', e.message);
    }
    return song.cid || null;
  }

  /**
   * 曲目 → 本地可播流地址。
   * 顺序：**缓存命中 → 远端直链**（缓存的歌直接读本地文件，不受直链过期影响）。
   * B站必须经代理注入 Referer；本地文件本来就直读。
   */
  async resolveStream(song) {
    // 预载命中：直接用（见 constructor 里的 _preload 说明）
    const pre = this._takePreload(song, 'stream');
    if (pre) {
      this.log(`[engine] 取流命中预载：${song.name || song.title}`);
      return pre;
    }

    if (song.source === 'local') {
      /**
       * 本地曲目：**取流前把文件重新登记进白名单**（幂等，见 LocalLibrary.admitFile）。
       *
       * 为什么必须：散装文件的放行只存在内存（`extraFiles`），而「已保存播放列表」
       * 是**落盘**的 —— 重开程序后从列表里点那首本地歌，文件已不在白名单里，
       * `/stream/local` 直接 403，播放核心那边只报一句没头没脑的
       * "The element has no supported sources."（2026-09-27 用户报障）。
       *
       * 预载命中的那条路（上面的 `_takePreload`）不用担心漏登记：预载本身也是走
       * 这个方法算出来的地址，登记在那时就已经做过了。
       *
       * 文件真没了时也在这里拦住 —— 宁可报「本地文件不可读（路径）」，
       * 也不要再把一个必然 403 的地址丢给播放核心（那样只有一句媒体错误，
       * 排查时完全看不出是哪一环断的）。
       *
       * 登记与校验**只对带 `file` 的曲目做**：「`source:'local'` 但没有 `file`」这种
       * 形状在生产里不存在（每条本地曲目都经 `LocalLibrary.probe` 探过，必带 file），
       * 只有自检/单测里那些纯记账用的假曲目长这样。它们的地址照旧原样拼，
       * 在这里判成"加载失败"没有任何好处 —— 反而会给用户点自检时留下一次
       * 延迟 1.2 秒的自动切歌（实测踩到：`repeatMode` 自检项会因此带副作用）。
       */
      if (song.file && !this.local.admitFile(song.file)) {
        return { ok: false, msg: `本地文件不可读（已移动或删除？）：${song.file}` };
      }
      return { ok: true, url: `${this.serverBase}/stream/local?path=${encodeURIComponent(song.file)}`, trial: false };
    }

    // B站曲目：**先把 cid 补进曲目对象，再算缓存键**（见 _ensureBiliCid）
    await this._ensureBiliCid(song);

    // ---- 缓存命中：读本地文件，最快也最稳
    const ck = this.cache.keyFor(song);
    if (ck) {
      // 键口径变更前存下的无 cid 条目在这里认领过来，免得白白重下几十 MB
      if (song.source === 'bilibili' && song.bvid && song.cid) {
        this.cache.adopt(`bilibili-${song.bvid}`, ck);
      }
      const hit = this.cache.get(ck);
      if (hit) {
        return {
          ok: true, trial: false, via: 'cache', cached: true,
          url: `${this.serverBase}/stream/local?path=${encodeURIComponent(hit.file)}`,
        };
      }
    }

    if (song.source === 'bilibili') {
      const info = song.cid ? { cid: song.cid } : await this.bili.videoInfo(this._biliLookupKey(song));
      const audio = await this.bili.bestAudio(song.bvid, info.cid);
      if (!audio || !audio.url) return { ok: false, msg: '该视频没有可用音频流' };
      return {
        ok: true,
        trial: false,
        url: `${this.serverBase}/stream/bili?url=${encodeURIComponent(audio.url)}`,
        quality: audio.label,
        // 真实远端地址 + 请求头，交给后台缓存用
        cacheSrc: { url: audio.url, headers: { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/' } },
      };
    }
    /**
     * 酷狗取流。**必须在这个分支里显式接住** —— 下面网易云那段是"其它一切"，
     * 把酷狗的 32 位 hash 当成网易云歌曲 id 去查，会静默播成另一首歌。
     *
     * 实测直链响应头 `206 · accept-ranges: bytes · access-control-allow-origin: *`，
     * 所以直接交给 `<audio crossorigin="anonymous">`，不需要再加一条本地代理路由
     * （那个只在 B站那种必须注入 Referer 的源上才有意义）。
     */
    if (song.source === 'kugou') {
      const r = await this.kugou.songUrl(song.id);
      if (!r.ok) return { ok: false, code: r.code, msg: r.msg || '酷狗取播放地址失败' };
      return {
        ok: true,
        trial: false,
        url: r.url,
        br: r.br,
        level: r.quality || undefined,
        // 直链里带时间戳、会过期，但落盘之后就不受影响了 —— 与网易云同一种处理
        cacheSrc: { url: r.url, headers: {} },
      };
    }
    /**
     * 网易云取流。**浏览器 → eapi → legacy → weapi 的优先级已经收进
     * `NeteaseClient.songUrl` 里**，engine 这边只负责翻译结果结构。
     */
    const r = await this.netease.songUrl(song.id, {
      level: this.config.netease.level,
      encodeType: this.config.netease.encodeType,
    });
    // code 要透传：-4 = 被用户的新操作打断，load() 见到就安静放弃（不报错、不跳歌）
    if (!r.ok) return { ok: false, code: r.code, msg: r.msg || '取播放地址失败' };

    /**
     * 免登录/非会员拿到的是 45 秒试听片段：**绝不能缓存**，
     * 否则以后即使登录了，也一直放那段 45 秒的残缺音频。
     *
     * cacheSrc 只在"有真实远端直链且非试听"时给 —— `load()` 拿它做后台落盘。
     * 之前只有直连分支给了 cacheSrc，浏览器通道取到的直链反而**不会被缓存**
     * （2026-09-26 补：统一在这里给，两条路都能落盘）。
     */
    if (r.trial) {
      this.notify('warn', `《${song.name}》只有 ${r.trialEnd || 45} 秒试听，请确认账号会员状态`);
      return { ok: true, url: r.url, trial: true, trialEnd: r.trialEnd, br: r.br, level: r.level, via: r.path === 'browser' ? 'browser' : undefined };
    }
    return {
      ok: true, url: r.url, trial: false, br: r.br, level: r.level,
      via: r.path === 'browser' ? 'browser' : undefined,
      cacheSrc: { url: r.url, headers: {} },
    };
  }
  /** 曲目 → 歌词时间轴（三级来源：原平台 → 同名匹配 → B站字幕） */
  async resolveLyrics(song) {
    /**
     * **被用户拉黑的曲目：一个来源都不查**（2026-10-16）。
     *
     * 放在最前面、`_takePreload` 之前 —— 预载表里可能正躺着那份配错的歌词，
     * 先取预载就等于白拉黑一次。
     *
     * 返回 null 跟"这首歌本来就没有歌词"走完全同一条路：界面会显示
     * `无歌词：<原因>`（见 `state().lyric.diag`），而不是静默地什么都不给。
     */
    const ban = this.lyricBanFor(song);
    if (ban) {
      this.lastLyricDiag = {
        song: song.name || song.title,
        reason: '这份歌词被你删掉了，且已禁止再次自动匹配（控制台「在线缓存」卡片里可恢复）',
      };
      return null;
    }

    // 预载命中：直接用（见 constructor 里的 _preload 说明）
    const pre = this._takePreload(song, 'lyrics');
    if (pre) return pre;

    if (song.source === 'netease') {
      /**
       * 2026-09-26 修：**网易云歌词也走磁盘缓存**。
       *
       * 旧版每次切歌都打 `netease.lyric(id)`，从不读缓存、不写缓存。
       * 后果：用户以为"歌词缓存过了切歌应该秒切"，实际每次都重新走网络
       * → 命中限流就 30s+（节流 + 超时 15s + 冷却熔断），这就是用户报告的
       * "切歌卡几十秒"的真正根因。
       *
       * 键直接复用音频缓存的 `netease-${id}`（keyFor 已经这么干），跟音频缓存
       * 一起进同一个目录、同一份索引、同一份统计、同一份「清空缓存」。
       */
      const ck = this.cache.lyricKeyFor(song);
      const cached = ck ? this.cache.getLyrics(ck) : null;
      if (cached) {
        this.lastLyricDiag = null;
        return { source: '缓存', timeline: cached.timeline };
      }
      const ly = await this.netease.lyric(song.id);
      /**
       * **判定标准是"解析出多少行"，不是"字符串非空"**（2026-09-26 修）。
       *
       * 网易云对没有人声的曲目（交响 / 器乐版）会返回**只有元信息的歌词** ——
       * 实测《Answers (From "Final Fantasy XIV")》(id 1445403856, Distant Worlds III)
       * 的 `lrc` 是 85 字节的 `{"t":-1,"c":[{"tx":"作曲: "},{"tx":"植松伸夫"}]}`，
       * 只有作曲/编曲两行，一行正文都没有。
       *
       * 旧写法 `if (ly.ok && ly.lrc)` 把它当成功：source 记成 netease、行数 0、
       * 缓存写不进去（`putLyrics` 拒写空时间轴，这是对的），而界面因为
       * source != 'none' **连诊断都不给** —— 用户能看到的只有"这首一直缓存不下来歌词"。
       */
      const timeline = ly.ok && ly.lrc ? buildTimeline(ly) : null;
      if (timeline && (timeline.lines || []).length) {
        if (ck) this.cache.putLyrics(ck, timeline, { name: song.name || song.title, source: 'netease' });
        return { source: 'netease', timeline };
      }
      this.lastLyricDiag = {
        song: song.name || song.title,
        reason: ly.ok
          ? '这首歌在网易云的歌词里只有曲目信息、没有正文（器乐/交响版常见）'
          : (ly.msg || '取歌词失败'),
      };
      /**
       * 兜底：**按歌名再搜一次**，看能不能命中另一个有正文歌词的版本
       * （同一首歌常有好几个专辑版本，其中只有一部分带词）。
       * 命中就缓存到**当前这首歌的键**下 —— 用户要的是"这首歌能看见歌词"。
       */
      const alt = await this._matchNetease(song, { cacheKey: ck });
      if (alt) return alt;
      return null;
    }

    if (song.source === 'local') {
      const ly = await this.local.lyrics(song.file);
      if (ly.ok) {
        const timeline = buildTimeline(ly);
        // 同样按"有没有真实行"判断 —— 侧车文件里只有元信息（作曲/编曲）不算拿到歌词
        if ((timeline.lines || []).length) return { source: ly.source, timeline };
      }
      /**
       * 旁车 lrc 没有 → 拿歌名去网易云匹配。
       * **先查磁盘缓存**再联网：网易云按 IP 限流，同一首重复匹配很容易打进
       * 「操作频繁」，然后用户就看到"本来有歌词的歌突然没歌词了"。
       */
      const lk = this.cache.lyricKeyFor(song);
      const cached = lk ? this.cache.getLyrics(lk) : null;
      if (cached) {
        this.lastLyricDiag = null;
        return { source: '缓存', timeline: cached.timeline };
      }
      const hit = await this._matchNetease(song, { cacheKey: lk });
      if (hit) return hit;
      return null;
    }

    if (song.source === 'bilibili') {
      /**
       * 2026-09-26 修：**B站视频的歌词也要读/写磁盘缓存**。
       *
       * 旧版只有网易云分支查缓存，B站每次都重新走"字幕 → 网易云同名匹配"两条网络 ——
       * 手动点过「缓存这首」也照样重新联网，体感就是"歌词缓存了却没用"（实测：B站曲目
       * 第二次播放仍然打两次网）。键直接用音频键 `bilibili-<bvid>-<cid>`，
       * 与音频缓存同目录、同统计、同一次「清空缓存」。
       */
      await this._ensureBiliCid(song); // 歌词键＝音频键，同样依赖 cid
      const lk = this.cache.lyricKeyFor(song);
      const cached = lk ? this.cache.getLyrics(lk) : null;
      if (cached) {
        this.lastLyricDiag = null;
        return { source: '缓存', timeline: cached.timeline };
      }

      // 1) 视频自带 CC / AI 字幕（最贴合"视频音频"的语义；需要登录态，见 api.subtitles）
      let subDiag = '';
      try {
        const info = song.cid ? { cid: song.cid } : await this.bili.videoInfo(this._biliLookupKey(song));
        const sub = await this.bili.subtitles(song.bvid, info.cid);
        if (sub.ok && sub.subtitles.length) {
          const s0 = sub.subtitles[0];
          if (s0.body && s0.body.length) {
            const timeline = { meta: {}, lines: BiliApi.subtitleToTimeline(s0) };
            if (lk) this.cache.putLyrics(lk, timeline, { name: song.name || song.title, source: 'subtitle' });
            return { source: 'subtitle', timeline };
          }
          subDiag = `视频有 ${sub.subtitles.length} 条字幕轨但内容为空`;
        } else {
          /**
           * 空列表要区分两种可能，否则用户只能干看着"0 行"：
           * 没登录（接口恒空）vs 视频本来就没字幕。**B站不告诉我们是哪种**
           * （need_login_subtitle 在"有登录态但该视频无字幕"时也可能是 true），
           * 所以文案把两种可能一起说清，并给出可操作的那一步。
           */
          const logged = !!(this.config.bilibili && this.config.bilibili.cookie);
          subDiag = logged
            ? '该视频没有可读的 CC/AI 字幕（或登录态已过期）'
            : 'B站字幕需要登录：控制台「弹幕点歌」卡片里登录 B站 后即可拿到 CC/AI 字幕';
        }
      } catch (e) {
        subDiag = '字幕获取失败：' + e.message;
        this.log('[engine] 字幕获取失败', e.message);
      }
      // 2) 用视频标题去网易云匹配歌曲
      const hit = await this._matchNetease(
        // 多 P 视频：用**分P名**匹配（分P名才是歌名，视频总标题往往是合集名）
        { name: song.partTitle || song.name || song.title, artists: song.artists || [] },
        { cacheKey: lk },
      );
      if (hit) return hit;
      // 两条路都没成 —— 把"字幕为什么没拿到"如实带出去（界面状态栏 tooltip 会显示）
      if (!this.lastLyricDiag) {
        this.lastLyricDiag = { song: song.name || song.title, reason: subDiag || '没有可用的歌词来源' };
      }
      return null;
    }

    /**
     * 酷狗歌词（2026-11-12 加）。
     *
     * 与网易云分支同构：**先读磁盘缓存**（歌词与音频同键，一起进「清空缓存」），
     * 再走平台自己的 LRC（krcs 候选 → base64 解码），最后才按歌名去网易云兜一次。
     * 判定标准同样是"解析出多少行"，不是"字符串非空" —— 酷狗对纯音乐也会给
     * 只有 `[ti:]`/`[ar:]` 元信息的 LRC，那种不算拿到歌词。
     */
    if (song.source === 'kugou') {
      const lk = this.cache.lyricKeyFor(song);
      const cached = lk ? this.cache.getLyrics(lk) : null;
      if (cached) {
        this.lastLyricDiag = null;
        return { source: '缓存', timeline: cached.timeline };
      }
      const ly = await this.kugou.lyric(song.id, { duration: song.duration });
      const timeline = ly.ok && ly.lrc ? buildTimeline(ly) : null;
      if (timeline && (timeline.lines || []).length) {
        /**
         * 成功**必须把上一次的诊断清掉**（2026-11-12 端到端实测抓到）：
         * 一首歌先失败一次（比如第一次载入时酷狗给了只有元信息的 LRC，
         * 兜底去网易云又撞上限流），`lastLyricDiag` 会留着那条"操作频繁"；
         * 紧接着的第二次载入成功了，而这里不清 —— 界面就变成
         * 「歌词 41 行」和「无歌词：操作频繁」同时成立。
         * 其它三个源的每条成功路径都是这么做的，这里漏了。
         */
        this.lastLyricDiag = null;
        if (lk) this.cache.putLyrics(lk, timeline, { name: song.name || song.title, source: 'kugou' });
        return { source: 'kugou', timeline };
      }
      this.lastLyricDiag = {
        song: song.name || song.title,
        reason: ly.ok ? '这首歌在酷狗的歌词里只有曲目信息、没有正文' : (ly.msg || '取歌词失败'),
      };
      const alt = await this._matchNetease(song, { cacheKey: lk });
      if (alt) return alt;
      return null;
    }
    return null;
  }

  /**
   * 按歌名去网易云匹配歌词（本地曲与 B站视频的公共兜底）。
   *
   * 带**磁盘缓存**：同一首歌重复播放时不再联网。
   * 这不只是为了快 —— 网易云按 IP 限流，反复搜同一批歌很容易把自己打进
   * 「操作频繁」，然后用户就看到"本来有歌词的歌突然没歌词了"（实际发生过）。
   */
  /**
   * @param {object} song 曲目（只需 name/title/artists，可选 source/file）
   * @param {{cacheKey?:string}} [opts] cacheKey：调用方指定的磁盘缓存键。
   *   B站曲目传它自己的**音频键** `bilibili-<bvid>-<cid>`，让歌词与音频同键 ——
   *   缓存查询、单条删除、清空缓存全都跟着音频一起走。不传则退回按歌名派生的 `match-<歌名>`。
   */
  async _matchNetease(song, { cacheKey } = {}) {
    const title = stripNoise(song.name || song.title || '');
    if (!title) {
      this.lastLyricDiag = { song: '', reason: '歌名为空，无法匹配' };
      return null;
    }
    const artist = (song.artists || [])[0] || '';

    /**
     * 多策略关键词：**先"歌名+歌手"，不行再只用歌名**。
     * 为什么必须这样：本地文件的标签经常不规整 ——
     * 实测一首曲目的 artist 标签填的其实是专辑名（"某游戏原声"），
     * 拼进去反而搜不到。
     * 缓存键统一用**歌名**，这样不同策略之间可以复用。
     */
    const candidates = [];
    if (artist && artist.toLowerCase() !== title.toLowerCase()) candidates.push(`${title} ${artist}`);
    // 2026-09-26 调整：**只跑 1 次搜索**，不再做"标题+歌手 → 标题"回退。
    // 旧逻辑（再 push(title)）看着贴心，但网络慢时 2 次搜索 × 15s 超时 = 30s+，
    // 用户感受就是"卡了一分多钟"。标题+歌手找不到时，单标题也多半找不到。
    // 真要恢复回退，做成显式开关（环境变量 / 配置项），不要硬编码。
    if (!candidates.length) candidates.push(title);

    // ---- 缓存命中（与在线音频同一个缓存子系统）：直接还原，不联网
    // 键：调用方给了就用它（B站视频＝音频键），否则用**歌名**派生（不是带歌手的
    // 长关键词）——换搜索策略时也能命中同一份。
    const ck = cacheKey || this.cache.lyricKeyFor({ source: 'local', name: title });
    const cached = ck ? this.cache.getLyrics(ck) : null;
    if (cached) {
      this.lastLyricDiag = null;
      return { source: '缓存', timeline: cached.timeline };
    }

    let kw = candidates[0];
    let r = null;
    let hit = null;
    for (const q of candidates) {
      kw = q;
      r = await this.netease.search(q, { limit: 1 });
      if (!r.ok) {
        // 限流就没必要再换关键词重试了，直接如实报告
        break;
      }
      if (!r.songs.length) continue;
      // 闸门：标题对不上就认定"搜错了"，宁可不给歌词，也不要配一段不相干的词。
      // （实测「示例曲目2」会被模糊搜索命中一首完全不相关的歌。）
      const sim = titleSimilarity(title, r.songs[0].name);
      if (sim >= TITLE_MATCH_MIN) {
        hit = r.songs[0];
        // 带 id：同一首歌常有好几个专辑版本，只有一部分带正文歌词
        // （实测《Answers》就有 1441990890/1440186679 有词、1445403856 只有曲目信息），
        // 排查"歌词是哪一版来的"必须能看见 id
        this.log(`[engine] 歌词匹配成功（关键词「${q}」→《${r.songs[0].name}》id=${r.songs[0].id} 相似度 ${sim.toFixed(2)}）`);
        break;
      }
      // 记下最后一次"搜到了但对不上"的情况，便于诊断
      hit = null;
      this.lastLyricDiag = {
        song: title, keyword: q, matched: r.songs[0].name, similarity: Number(sim.toFixed(2)),
        reason: `搜到的《${r.songs[0].name}》与原曲名对不上（相似度 ${sim.toFixed(2)}），已放弃以避免配错歌词`,
      };
    }

    if (!r || !r.ok) {
      // 别静默失败：用户需要知道"为什么这首歌没歌词"（限流/无结果/网络）
      this.lastLyricDiag = {
        song: title, keyword: kw,
        reason: (r && r.msg) || `搜索失败 code=${(r && r.code) || '?'}`,
        rateLimited: /操作频繁|请稍候|频繁/.test(String((r && r.msg) || '')),
      };
      this.log('[engine] 歌词匹配失败:', this.lastLyricDiag.reason);
      return null;
    }
    if (!hit) {
      if (!this.lastLyricDiag || !this.lastLyricDiag.matched) {
        this.lastLyricDiag = { song: title, keyword: kw, reason: '换了多种关键词都没有搜到匹配的歌曲' };
      }
      return null;
    }
    const sim = titleSimilarity(title, hit.name);
    const ly = await this.netease.lyric(hit.id);
    if (!ly.ok || !ly.lrc) {
      this.lastLyricDiag = { song: title, keyword: kw, matched: hit.name, reason: ly.ok ? '匹配到的歌曲没有歌词' : (ly.msg || '取歌词失败') };
      return null;
    }
    this.lastLyricDiag = null;
    const timeline = buildTimeline(ly);

    // 缓存键用**歌名**（不是带歌手的长关键词）：换策略时也能命中。
    // 存进媒体缓存（与在线音频同一套目录/统计/清理）。
    if (ck) this.cache.putLyrics(ck, timeline, { name: title, source: 'netease-match' });

    // 本地曲：额外把歌词**落到歌曲旁边**，下次完全不联网。
    // 这是最可靠的一条路 —— 旁车文件不受限流影响，也能跟着文件一起搬走。
    if (song.source === 'local' && song.file) {
      const saved = this.local.saveLyrics(song.file, timeline, {
        enabled: this.config.local && this.config.local.autoSaveLyrics !== false,
      });
      if (saved.ok && saved.written && saved.written.length) {
        this.notify('ok', `已把歌词保存到歌曲旁边：${saved.written.map((f) => path.basename(f)).join('、')}`);
        this.log('[engine] 已保存旁车歌词:', saved.written.join(', '));
      } else if (saved.ok === false && saved.msg) {
        this.log('[engine] 旁车歌词未能保存:', saved.msg);
      }
    }

    return { source: 'netease-match', timeline, matched: { id: hit.id, name: hit.name, similarity: Number(sim.toFixed(2)) } };
  }

  // ---------------------------------------------------------------- 歌词缓存（并入媒体缓存）
  /**
   * 歌词缓存**统一走 MediaCache**，与在线音频缓存同一个目录、同一份统计、
   * 同一个「清空缓存」动作 —— 用户管理缓存只需要看一个地方。
   * 详见 cache.js 里歌词缓存那一段的说明（为什么要缓存、避开限流）。
   */
  /**
   * 查网易云账号状态（昵称 / VIP / 到期）。
   * 为什么需要：界面只显示"未登录/已登录"太容易让人困惑 ——
   * 用户根本无法确认自己到底登没登进去（被问过）。
   * 这里直接向接口要 profile，连同 VIP 到期一起给出，状态就明确了。
   */
  async neteaseStatus() {
    const out = { loggedIn: this.netease.isLoggedIn, cookieLen: (this.config.netease.cookie || '').length };
    if (!out.loggedIn) return out;
    try {
      const acc = await this.netease.account();
      const p = acc && acc.profile;
      if (p) {
        out.nickname = p.nickname;
        out.uid = p.userId;
        out.vipType = p.vipType || 0;
        out.vip = !!(p.vipType && p.vipType > 0);
        out.vipExpire = p.vipRights && p.vipRights.associator
          ? (p.vipRights.associator.expiredAtText || '') : '';
      } else {
        out.msg = 'cookie 存在但账号信息取不到（可能已过期，建议重新扫码登录）';
      }
    } catch (e) {
      out.msg = '查询账号失败：' + e.message;
    }
    return out;
  }

  /**
   * 查酷狗登录状态。
   *
   * 为什么不像 `neteaseStatus()` 那样顺手要昵称/VIP：酷狗没有免密的账号信息端点
   * （登录接口只在扫码成功那一瞬间回 `nickname`），硬凑就得再走一遍带签名的
   * 用户资料接口 —— 未实测，不猜。这里只如实报告「cookie 在不在」和它意味着什么。
   */
  async kugouStatus() {
    const loggedIn = !!this.kugou.isLoggedIn;
    const vip = loggedIn ? await this._vipOf('kugou') : 'no';
    const cfg = this.config.kugou || {};
    // 老配置里没有这两个字段（扫码前就存过 cookie 的），从 cookie 里兜一个 UID 出来
    const uid = String(cfg.userId || (String(cfg.cookie || '').match(/userid=(\d+)/) || [])[1] || '');
    return {
      loggedIn,
      vip,
      nickname: String(cfg.nickname || ''),
      uid,
      cookieLen: String(cfg.cookie || '').length,
      msg: loggedIn
        ? '已登录。酷狗不提供免密查询会员状态；会员曲能否放全曲以实际取流为准。'
        : '未登录。免费曲照常播全曲；会员曲会明确报「需要付费」。',
    };
  }

  /**
   * 某个源「有没有会员权益」——`'yes'` / `'no'` / `'unknown'`。
   *
   * 为什么要单独判：跨源挑歌要在两边都有同一首时优先走**真有权益**的那一边，
   * 而「登录了」不等于「有会员」（用户实测就是这种情况：网易云有会员、
   * 酷狗账号能登但没会员）。只按登录态挑，会把一首能放全曲的歌送进只能试听的源。
   *
   * 判据：
   *   · 网易云 —— `account()` 直接给 `vipType`，能确定；
   *   · 酷狗 —— 没有免密的会员查询接口，只能拿一首**确定是 VIP 的样本曲**
   *     （`KUGOU_VIP_SAMPLE`）去取流：给了地址 = 这个账号能放 VIP 内容；
   *     明确回「需要付费」 = 没有；其它失败 = 不知道（不能当成"没有"）。
   *
   * 结果缓存 10 分钟：账号查询与取流都是网络请求，不能每点一首歌打一遍。
   */
  async _vipOf(source, maxAge = 600000) {
    const hit = this._vipCache && this._vipCache[source];
    if (hit && Date.now() - hit.at < maxAge) return hit.v;
    let v = 'unknown';
    if (source === 'netease') {
      if (!(this.netease && this.netease.isLoggedIn)) v = 'no';
      else {
        try {
          const st = await this.neteaseStatus();
          if (st.vip === true) v = 'yes';
          else if (st.vipType === 0) v = 'no';
        } catch (_) { v = 'unknown'; }
      }
    } else if (source === 'kugou') {
      if (!(this.kugou && this.kugou.isLoggedIn)) v = 'no';
      else {
        try {
          const r = await this.kugou.songUrl(KUGOU_VIP_SAMPLE);
          if (r.ok) v = 'yes';
          else if (r.code === 403 && /需要付费/.test(String(r.msg || ''))) v = 'no';
        } catch (_) { v = 'unknown'; }
      }
    }
    this._vipCache = this._vipCache || {};
    this._vipCache[source] = { at: Date.now(), v };
    return v;
  }

  /** 两家各自的权益状态（并行问，一边失败不拖累另一边） */
  async _vipStates() {
    const [netease, kugou] = await Promise.all([this._vipOf('netease'), this._vipOf('kugou')]);
    return { netease, kugou };
  }

  /** 登录 / 登出之后必须重判：权益跟着账号走，旧缓存不能留 */
  invalidateVip() { this._vipCache = null; }

  clearLyricCache() {
    const r = this.cache.clearLyrics();
    return r.removed || 0;
  }

  // ================================================ 「歌词配错了」：删掉 + 禁止再自动匹配（2026-10-16）
  /**
   * 拉黑身份 —— **与缓存键同源**（`netease-<id>` / `bilibili-<bvid>-<cid>`），
   * 但**本地曲用文件路径**而不是歌名。
   *
   * 为什么本地曲不用 `lyricKeyFor` 那个 `match-<歌名>`：那是"按歌名匹配"的缓存槽，
   * 同名文件共用它。播放列表里"同名不同版本"很常见（原版 / Live 版），
   * 拉黑一个不该把另一个也变成哑巴。
   *
   * 因此**算不出来就返回 null，不退化成按歌名记名** —— 那种条目在
   * `resolveLyrics` 里根本匹配不上真正的本地曲（它算出来的是 `local:<路径>`），
   * 只会骗用户一句"已禁止"然后什么都没发生。宁可如实报错。
   *
   * B站曲目不用担心 cid 还没解析：`resolveStream` 一律先 `_ensureBiliCid`
   * 再算键（见 resolveStream 里那行注释），而按钮只作用于**正在播的那首**，
   * 所以点的时候 cid 必然已经在曲目对象上了。这里**故意不做** bvid 前缀模糊匹配 ——
   * 同一个视频不同分 P 是 cid 不同的两首歌，模糊匹配会把无辜的那一 P 一起静音。
   */
  lyricBanKey(song) {
    if (!song) return null;
    if (song.source === 'local' && song.file) return 'local:' + String(song.file).toLowerCase();
    return this.cache.keyFor(song) || null;
  }

  /** 名单（浅拷贝，界面拿不到 config 内部对象的引用） */
  lyricBanList() {
    const l = (this.config.lyrics && this.config.lyrics.banned) || [];
    return l.map((e) => ({ key: e.key, name: e.name, source: e.source, addedAt: e.addedAt }));
  }

  /** 这一首是否在名单里（命中返回那条记录，否则 null） */
  lyricBanFor(song) {
    const key = this.lyricBanKey(song);
    if (!key) return null;
    const l = (this.config.lyrics && this.config.lyrics.banned) || [];
    return l.find((e) => e && e.key === key) || null;
  }

  /**
   * 名单写回 config，交给上层持久化（与 syncBlacklistToConfig 同款）。
   *
   * ⚠️ **整段换成一个新对象，绝不原地改 `config.lyrics.banned`。**
   * `deepMerge` 是**浅拷贝**（src/core/config.js 里 `const out = { ...base }`），
   * 老用户的 config.json 里还没有 `lyrics` 段时，`engine.config.lyrics` 与模块级的
   * `DEFAULT_CONFIG.lyrics` **是同一个对象** —— 往里 push / splice 就是改全局默认值，
   * 同一进程里下一个 Engine（测试、演练模式、工具脚本）会莫名继承上一个实例的禁令。
   * 换掉整个对象只动 `engine.config` 这一层（deepMerge 的产物是自己的），默认值不受影响。
   *
   * @param {Array=} next 新的完整名单；不给就是"取一份当前名单的副本"。
   */
  syncLyricBanToConfig(next) {
    const prev = this.config.lyrics && typeof this.config.lyrics === 'object' ? this.config.lyrics : {};
    const banned = Array.isArray(next) ? next : (Array.isArray(prev.banned) ? prev.banned.slice() : []);
    this.config.lyrics = { ...prev, banned };
    return this.config.lyrics;
  }

  /**
   * 「歌词配错 ✕」：删掉这首歌的歌词 + 禁止它再自动匹配。
   *
   * 三步，哪一步不干净都如实回报（界面写进右下角日志）：
   *   1) 删**歌词**磁盘缓存 —— **音频缓存一点不动**（用户只是不认这份词，
   *      音频几十 MB 没必要重下）
   *   2) 本地曲：同名旁车 `.lrc` / `.trans.lrc` 一并删掉（用户 2026-10-16 选的取舍；
   *      旧版 `.karaoke.lrc` 不删，见 LocalLibrary.dropSidecarLyrics）
   *   3) 记进 `config.lyrics.banned`；如果正在播的就是这首，**立刻**清空歌词显示
   *
   * @param {object} [song] 缺省 = 当前曲目
   */
  lyricAutoBan(song = null) {
    song = song || this.track;
    if (!song) return { ok: false, msg: '当前没有播放曲目' };
    const key = this.lyricBanKey(song);
    if (!key) return { ok: false, msg: '算不出这首歌的标识（缺 id / bvid / 文件路径）' };
    const name = song.name || song.title || '这首';
    const out = { ok: true, key, name, source: song.source, cacheRemoved: false, files: [], fileErrors: [], kept: [], duplicate: false, cleared: false };

    // 1) 歌词磁盘缓存（音频缓存不碰）
    const lk = this.cache.lyricKeyFor(song);
    if (lk) out.cacheRemoved = !!this.cache.removeLyrics(lk).ok;

    // 2) 本地旁车文件
    if (song.source === 'local' && song.file && this.local.dropSidecarLyrics) {
      const r = this.local.dropSidecarLyrics(song.file);
      out.files = r.removed;
      out.fileErrors = r.errors;
      out.kept = r.kept || [];
    }

    // 3) 记名单（幂等：重复点只更新名字）
    const list = this.syncLyricBanToConfig().banned.slice();
    const dupAt = list.findIndex((e) => e && e.key === key);
    if (dupAt >= 0) { out.duplicate = true; list[dupAt] = { ...list[dupAt], name }; }
    else list.push({ key, name, source: song.source, addedAt: Date.now() });
    this.syncLyricBanToConfig(list);

    // 正在播的就是这首 → 立刻清空（不然要等下一首才生效，看着像"没反应"）
    if (this.track && this.lyricBanKey(this.track) === key) {
      this.lyricTimeline = { meta: {}, lines: [] };
      this.lyricSource = 'none';
      this.lastLyricDiag = { song: name, reason: '这份歌词被你删掉了，且已禁止再次自动匹配（控制台「在线缓存」卡片里可恢复）' };
      this.lyricRev++;
      out.cleared = true;
    }
    this.notify('info', `已删除《${name}》的歌词并禁止自动匹配${out.files.length ? `（连带删掉 ${out.files.length} 个旁车文件）` : ''}`);
    this.emit('change');
    return out;
  }

  /**
   * 恢复某一首的自动匹配（「歌词配错」的反操作）。
   *
   * **会自动重取歌词**（只对"正在播的那一首"）：用户点「恢复」时的期待是
   * "词回来"，而不是"下次播放再说"。取词是网络动作，所以**不占着命令通道** ——
   * 立刻返回 ok，重新取词在后台跑（拿 `_loadSeq` + `this.track` 判断有没有过期）。
   */
  lyricAutoUnban(key) {
    const list = this.syncLyricBanToConfig().banned.slice();
    const i = list.findIndex((e) => e && e.key === key);
    if (i < 0) return { ok: false, msg: '名单里没有这一条（可能已经被恢复了）' };
    const [removed] = list.splice(i, 1);
    this.syncLyricBanToConfig(list);
    const cur = this.track && this.lyricBanKey(this.track) === key;
    if (cur) this._refetchLyricsForCurrent().catch(() => { /* 取不到就算了，界面会显示原因 */ });
    this.emit('change');
    return { ok: true, removed, refetch: !!cur };
  }

  /** 一键恢复全部（正在播的那首如果在其中，也会重取歌词） */
  lyricAutoBanClear() {
    const list = this.syncLyricBanToConfig().banned;
    const n = list.length;
    const curKey = this.track ? this.lyricBanKey(this.track) : null;
    const wasCur = !!curKey && list.some((e) => e && e.key === curKey);
    this.syncLyricBanToConfig([]);
    if (wasCur) this._refetchLyricsForCurrent().catch(() => { /* 同上 */ });
    this.emit('change');
    return { ok: true, removed: n, refetch: wasCur };
  }

  /**
   * 给**当前正在播的**那一首重新取一次歌词（恢复自动匹配后用）。
   * 与 `_play` 里那段"歌词晚到"同一套过期判定：序号或曲目对象变了就丢弃。
   */
  async _refetchLyricsForCurrent() {
    const song = this.track;
    if (!song) return null;
    const seq = this._loadSeq;
    let ly = null;
    try { ly = await this.resolveLyrics(song); } catch { ly = null; }
    if (seq !== this._loadSeq || this.track !== song) return null;   // 期间切歌了 → 丢掉
    if (ly && ly.timeline && (ly.timeline.lines || []).length) {
      this.lyricTimeline = ly.timeline;
      this.lyricSource = ly.source;
    } else {
      this.lyricSource = 'none';
      this.lyricTimeline = { meta: {}, lines: [] };
    }
    this.lyricRev++;
    this.emit('change');
    return ly;
  }

  /**
   * 「手动配词」（2026-11-13，用户要求）：把用户自己选的 `.lrc` 文本配给某一首。
   *
   * 用户原话：「如果要手动找到对应的缓存文件并且把歌词文件复制过去还要改名就很麻烦」
   * —— 所以这里只做一件事：**让"这一首现在用这份词"变成一次点击**。
   *
   * 为什么必须落到磁盘、不能只改内存里的 `lyricTimeline`：
   * 歌词的唯一真相一直在磁盘上，`resolveLyrics` 每次切歌都从那里读。
   *   · 在线曲（网易云 / B站 / 酷狗）：歌词缓存 `<cache>/lyrics/<key>.json`
   *     —— `resolveLyrics` 的第一步就是 `cache.getLyrics(key)`
   *   · 本地曲：音频同目录的旁车 `<base>.lrc` —— `local.lyrics()` 的首选来源
   * 只改内存的话，切走再切回来就没了，属于"看起来成功"。
   *
   * 键与曲目二选一：缓存列表的行里只有键（`cacheList` 返回的 `m.key`，与
   * `lyricKeyFor` 同源），曲库里的行里只有 song 对象。
   *
   * @param {{key?:string, song?:object, text?:string, filename?:string}} [o]
   * @returns {{ok:boolean, key?:string|null, lines?:number, applied?:boolean,
   *            unbanned?:boolean, where?:string, msg?:string}}
   */
  lyricBind({
    key = null, song = null, text = '', filename = '',
    tlyric = '', transFilename = '',
    files = [],
    name: givenName = '',
  } = {}) {
    /**
     * 收集用户选中的歌词文件（2026-12-28：手动配词支持同时选主歌词 + 译文）。
     *
     * 与本地自动匹配读取的旁车命名约定一致：
     *   <base>.lrc        主歌词
     *   <base>.trans.lrc  译文
     * 新协议走 `files: [{name, text}]`；旧的单文件 `text/filename`
     * （以及 `tlyric/transFilename`）继续兼容。
     */
    const picked = [];
    if (Array.isArray(files) && files.length) {
      for (const f of files) {
        if (!f) continue;
        picked.push({ name: String(f.name || ''), text: String(f.text == null ? '' : f.text) });
      }
    } else {
      if (String(text == null ? '' : text).trim()) picked.push({ name: String(filename || ''), text: String(text) });
      if (String(tlyric == null ? '' : tlyric).trim()) picked.push({ name: String(transFilename || 'translation.trans.lrc'), text: String(tlyric) });
    }
    if (!picked.length) return { ok: false, msg: '文件是空的' };

    // BOM 必须剥掉，否则第一行的时间标签匹配不上（`\uFEFF[00:12.34]`）
    const stripBom = (s) => String(s == null ? '' : s).replace(/^\uFEFF/, '');

    /**
     * 是否为译文文件：按本地旁车约定 `<base>.trans.lrc` 判断
     * （也接受 `.translation` / `_trans` / `-trans` 后缀；只在一次选了多个文件时启用，
     * 单选任何文件都按主歌词处理，保持旧行为）。
     */
    const isTransName = (fn) => {
      const base = String(fn || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
      return /[._\-\s]trans(?:lation)?$/i.test(base);
    };

    let mainFile = null;
    let transFile = null;
    if (picked.length === 1) {
      mainFile = picked[0];
    } else {
      const mains = picked.filter((f) => !isTransName(f.name));
      const trans = picked.filter((f) => isTransName(f.name));
      if (!mains.length) return { ok: false, msg: '只选中了译文文件（.trans.lrc），还需要选主歌词文件（.lrc）' };
      if (mains.length > 1) return { ok: false, msg: `一次只能配一份主歌词（选中了 ${mains.length} 个）；译文文件请以 .trans.lrc 结尾` };
      if (trans.length > 1) return { ok: false, msg: `一次只能配一份译文（选中了 ${trans.length} 个 .trans 文件）` };
      mainFile = mains[0];
      transFile = trans[0] || null;
    }

    const raw = stripBom(mainFile.text);
    if (!raw.trim()) return { ok: false, msg: transFile ? '主歌词文件是空的' : '文件是空的' };

    // 曲目名只用来做提示文案和落盘的 meta.name：界面已经知道行上的曲名，
    // 从已缓存列表配词时传进来，比用文件名（`BV1LD42137kt`）像样得多
    const name = (song && (song.name || song.title))
      || String(givenName || '').trim()
      || String(mainFile.name || '').replace(/\.[^.]+$/, '')
      || key || '这首';
    // 用户手上的歌词千奇百怪：SRT、`[起 - 止]` 区间、标准 LRC 都得吃下来，
    // 先归一成 LRC 再交给同一条解析链（auto 匹配那条路不受影响）
    const coerced = coerceLyricText(raw);
    // 译文文件：同样先归一成 LRC；显式选了译文文件就以它为准，否则沿用主文件自带的译文（双语 SRT）
    let explicitTrans = '';
    if (transFile) {
      const transRaw = stripBom(transFile.text);
      if (!transRaw.trim()) return { ok: false, msg: '译文文件是空的' };
      const tc = coerceLyricText(transRaw);
      const tLines = (buildTimeline({ lrc: tc.lrc }).lines || []).length;
      if (!tLines) {
        return {
          ok: false,
          msg: '译文文件没解析出带时间轴的歌词行 —— 支持 LRC（`[mm:ss.xx]` 行首标签）和 SRT（`00:00:01,550 --> ...`）',
        };
      }
      explicitTrans = tc.lrc;
    }
    const timeline = buildTimeline({
      lrc: coerced.lrc,
      tlyric: explicitTrans || coerced.tlyric || undefined,
    });
    const lines = (timeline && timeline.lines) || [];
    if (!lines.length) {
      /**
       * 纯文本歌词（没有 `[mm:ss.xx]`）**不能**当成功：写进缓存后
       * `getLyrics` 会因为它没有 timeline 而返回 null，界面只会显示"无歌词"，
       * 用户完全看不出是自己选错了文件。这里说清楚。
       */
      return {
        ok: false,
        msg: '没解析出带时间轴的歌词行 —— 支持 LRC（`[mm:ss.xx]` 行首标签）和 SRT（`00:00:01,550 --> ...`）；纯文本歌词配上去等于没配',
      };
    }
    const transLines = lines.filter((l) => String((l && l.trans) || '').trim()).length;
    if (transFile && transLines === 0) {
      return { ok: false, msg: '译文与主歌词的时间戳没有对上（容差 0.35s），一行都没匹配上，已取消写入' };
    }

    // ---- 1) 落盘
    const isLocal = !!(song && song.source === 'local' && song.file);
    let where = '';
    if (isLocal) {
      if (!this.local || typeof this.local.saveLyrics !== 'function') {
        return { ok: false, msg: '本地曲库没有启用，写不了旁车歌词' };
      }
      // overwrite：**这是用户显式点的"用这份"**，不覆盖就等于没生效；旧文件先备份
      const r = this.local.saveLyrics(song.file, timeline, { enabled: true, overwrite: true });
      if (!r.ok) return { ok: false, msg: r.msg || '写入旁车歌词失败（目录可能只读）' };
      where = (r.written && r.written[0]) || (r.skipped && r.skipped[0]) || '';
    } else {
      const k = key || this.cache.lyricKeyFor(song);
      if (!k) return { ok: false, msg: '算不出这一首的歌词缓存键（缺 id / cid / bvid）' };
      const put = this.cache.putLyrics(k, timeline, { name, source: 'manual' });
      if (!put.ok) return { ok: false, msg: put.msg || '写入歌词缓存失败' };
      key = k;
      where = put.file;
    }

    /**
     * ---- 2) 顺手解除"禁止自动匹配"。
     *
     * 手动词已经躺在磁盘上了，禁令继续留着只会让 `resolveLyrics` 在
     * **切歌时**直接返回 null（它的第一行就是查禁令），表现成"配了词却不显示"。
     * 禁令的语义是"不许自动匹配到错的那份"，用户手动指定显然不在此列。
     */
    const keys = new Set([key, song ? this.lyricBanKey(song) : null].filter(Boolean));
    let unbanned = false;
    const banList = this.syncLyricBanToConfig().banned.slice();
    const kept = banList.filter((e) => !(e && keys.has(e.key)));
    if (kept.length !== banList.length) {
      this.syncLyricBanToConfig(kept);
      unbanned = true;
    }

    // ---- 3) 正在播的就是这一首 → 立刻换上（不然要等下一首才看见，像没生效）
    const t = this.track;
    const cur = !!(t && (keys.has(this.cache.lyricKeyFor(t)) || keys.has(this.lyricBanKey(t))));
    if (cur) {
      this.lyricTimeline = timeline;
      this.lyricSource = 'manual';
      this.lastLyricDiag = null;
      this.lyricRev++;
    }

    this.notify('info',
      `《${name}》已配上手动词：${lines.length} 行${transLines ? `（含译文 ${transLines} 行）` : ''}`
      + (unbanned ? '（同时解除了它的自动匹配禁令）' : '')
      + (cur ? '，正在播的这首已经换上' : '，下次播到这首时生效'));
    this.emit('change');
    return { ok: true, key: key || null, lines: lines.length, transLines, applied: cur, unbanned, where };
  }

  // ================================================ 单曲缓存管理（2026-09-26）
  /**
   * 某一首的缓存现状。给列表行显示"已缓存 / 无缓存"用。
   * 音频与歌词**分开报** —— 用户常常只想重配歌词，不想重下几十 MB 音频。
   */
  cacheInfo(song) {
    return this.cache.infoFor(song);
  }

  /** 批量查缓存状态（列表渲染用，一次问完，避免每行一次往返） */
  cacheInfoMany(songs = []) {
    const out = {};
    for (const s of songs) {
      const key = (s && (s.source ? this.cache.keyFor(s) : null)) || null;
      const k = key || (s && (s.name || s.title)) || '';
      if (!k) continue;
      if (out[k]) continue;   // 同一首出现多次只算一次
      out[k] = this.cache.infoFor(s);
    }
    return out;
  }

  /**
   * 删除某一首的缓存（音频 + 歌词）。
   *
   * 正在播的那首在 Windows 上音频文件被 `<audio>` 占着删不掉 ——
   * 这时歌词照样删，音频的错误如实回报，界面能说清"停掉再删"。
   */
  cacheDrop(song) {
    if (!song) return { ok: false, msg: '没有曲目' };
    const r = this.cache.removeAllFor(song);
    const name = song.name || song.title || '这首';
    if (r.ok) {
      const parts = [];
      if (r.audio.ok) parts.push(`音频 ${r.audio.mb || 0}MB`);
      if (r.lyrics.ok) parts.push('歌词');
      this.notify('ok', parts.length ? `已删除《${name}》的缓存（${parts.join(' + ')}）` : `《${name}》本来就没有缓存`);
    } else {
      this.notify('error', `《${name}》：${r.audio.msg || '删除失败'}（歌词${
        r.lyrics.ok ? '已删除' : '未删除'}）`);
    }
    this.emit('change');
    return r;
  }

  /**
   * 手动缓存某一首（音频 + 歌词）。**这是用户主动点的，所以可以等它下载完**
   * （后台自动落盘那条路是不阻塞播放的，这里相反：要给出明确的完成反馈）。
   *
   * 已缓存的部分会跳过（`skipped: 'already'`），所以这个按钮天然就是
   * "补齐缺失的那一半"：比如音频在、歌词丢了 → 点一下只补歌词。
   */
  async cacheFetch(song) {
    if (!song) return { ok: false, msg: '没有曲目' };
    const name = song.name || song.title || '这首';
    const out = { ok: true, name, audio: null, lyrics: null };

    // ---- 音频
    // 先补 cid 再算键：缓存键依赖它，算在补之前会写到另一个键上（见 _ensureBiliCid）
    await this._ensureBiliCid(song);
    const ck = this.cache.keyFor(song);
    if (!ck) {
      // `na` = 这一半**不适用**（不是失败）：本地曲目天生不需要缓存音频，
      // 不该被报成"缺一半"，也不该进失败统计（见下面 side()/half() 的用法）
      out.audio = { ok: false, na: true, msg: '本地曲目不需要缓存' };
    } else if (this.cache.get(ck)) {
      out.audio = { ok: true, skipped: 'already', msg: '音频已有缓存' };
    } else {
      const st = await this.resolveStream(song);
      if (st.ok && st.cached) {
        out.audio = { ok: true, skipped: 'already', msg: '音频已有缓存' };
      } else if (st.ok && st.trial) {
        out.audio = { ok: false, msg: '试听片段不缓存（登录后重试）' };
      } else if (st.ok && st.cacheSrc) {
        out.audio = await this.cache.put(ck, st.cacheSrc.url, {
          headers: st.cacheSrc.headers,
          name: song.name || song.title, artist: song.artistText, source: song.source,
        });
      } else {
        out.audio = { ok: false, msg: st.msg || '取不到可缓存的音源' };
      }
    }

    // ---- 歌词
    const lk = this.cache.lyricKeyFor(song);
    if (this.lyricBanFor(song)) {
      /**
       * 被禁的曲目**不该被"手动缓存"悄悄绕过去** —— `resolveLyrics` 会直接返回
       * null，不拦的话用户只会看到一句莫名其妙的"没匹配到歌词"（2026-10-16）。
       */
      out.lyrics = { ok: false, msg: '这首歌已禁止自动匹配歌词（控制台「在线缓存」卡片里可恢复）' };
    } else if (!lk) {
      out.lyrics = { ok: false, msg: '无法确定歌词缓存键' };
    } else if (this.cache.getLyrics(lk)) {
      out.lyrics = { ok: true, skipped: 'already', msg: '歌词已有缓存' };
    } else {
      try {
        const ly = await this.resolveLyrics(song);
        if (ly && ly.timeline && (ly.timeline.lines || []).length) {
          out.lyrics = this.cache.putLyrics(lk, ly.timeline, { name: song.name || song.title, source: ly.source });
        } else {
          out.lyrics = { ok: false, msg: '没匹配到歌词' };
        }
      } catch (e) {
        out.lyrics = { ok: false, msg: e.message };
      }
    }

    /**
     * 两侧分开汇报 —— **没成的那一半必须说出来**。
     *
     * 用户反馈（2026-10-16）：「有些歌/B站视频匹配不到歌词，点补缓存之后状态就停在
     * 半截」。原来只有"两侧都失败"才吭声，而"音频成了、歌词没匹配到"这种最常见的
     * 半截只报一句「已缓存：音频」，用户从提示里看不出歌词到底怎么了。
     * `na`（本地曲目不需要缓存）不算失败，不该被当成"缺一半"。
     */
    const side = (o) => {
      if (!o) return '?';
      if (o.na) return '不需要';
      if (o.ok && o.skipped === 'already') return '已有';
      if (o.ok) return '已缓存';
      return o.msg || '失败';
    };
    const half = (o) => !o || !(o.ok || o.na); // 真缺（不适用不算缺）
    if (!half(out.audio) && !half(out.lyrics)) {
      const fresh = [];
      if (out.audio.ok && out.audio.skipped !== 'already') fresh.push('音频');
      if (out.lyrics.ok && out.lyrics.skipped !== 'already') fresh.push('歌词');
      this.notify('info', fresh.length
        ? `《${name}》已缓存：${fresh.join(' + ')}`
        : `《${name}》缓存已经是最新的`);
    } else if (!half(out.audio) || !half(out.lyrics)) {
      // 半截：说清哪一半没成，并告诉用户还能再试（下次点「补缓存」会重新检测）
      this.notify('warn', `《${name}》只缓存了一半 —— 音频：${side(out.audio)}；歌词：${side(out.lyrics)}。下次点「补缓存」会再检测一次`);
    } else {
      this.notify('error', `《${name}》缓存失败 —— 音频：${side(out.audio)}；歌词：${side(out.lyrics)}`);
    }
    this.emit('change');
    return out;
  }

  // ================================================ 批量缓存管理（2026-09-26）
  /** 只清歌词、保留音频。音频动辄几十 MB 要重下，歌词删了几乎零代价 —— 常用来重配歌词 */
  cacheClearLyrics() {
    const r = this.cache.clearLyrics();
    this.notify(r.removed ? 'info' : 'warn',
      r.removed ? `已清掉 ${r.removed} 首的歌词缓存（音频保留）` : '本来就没有歌词缓存');
    this.emit('change');
    return { ok: true, removed: r.removed || 0 };
  }

  /** 按缓存键批量删除（缓存列表里勾选删除用） */
  cacheDropKeys(keys = []) {
    let audio = 0; let lyrics = 0; const failed = [];
    for (const k of keys || []) {
      if (!k) continue;
      const a = this.cache.remove(k);
      if (a.ok) audio++;
      else failed.push(`${k}: ${a.msg}`);
      const l = this.cache.removeLyrics(k);
      if (l.ok) lyrics++;
    }
    this.notify(audio || lyrics ? 'info' : 'warn',
      audio || lyrics ? `已删除 ${audio} 条音频 + ${lyrics} 条歌词缓存` : '没有可删除的条目');
    this.emit('change');
    return { ok: true, audio, lyrics, failed };
  }

  /**
   * 清理「孤儿缓存」：**已经缓存了、但不在已保存播放列表 / 收藏里**的曲目。
   *
   * 为什么需要它：直播间点过的歌绝大多数是**一次性**的（弹幕随手点的、试听的）。
   * 缓存留着只是占地方 —— 2GB 上限很容易被这批曲目填满，然后 LRU 去淘汰真正常听的
   * 那批，**适得其反**：想留的被挤掉，不想留的一直占着。
   *
   * 保留集合 = `已保存播放列表` ∪ `收藏` ∪ **正在播放的那首**。
   * 为什么连收藏一起保：收藏与已保存一样是"用户显式说我要留着"的动作，只因为没进
   * 已保存列表就被清掉属于误删。这条语义写死在按钮提示里，不靠猜。
   *
   * @param {{dryRun?:boolean}} [opts] dryRun 只统计不删 —— 界面先给用户看数量再确认
   */
  cacheDropOrphans({ dryRun = false } = {}) {
    const keep = new Set();
    const add = (song) => {
      if (!song) return;
      const k = this.cache.keyFor(song);
      if (k) keep.add(k);
      const lk = this.cache.lyricKeyFor(song);
      if (lk) keep.add(lk);
    };
    for (const it of (this.config.savedPlaylist || [])) add(it && it.song);
    for (const it of (this.config.favorites || [])) add(it && it.song);
    // 用户歌单保存的是独立快照：只在歌单里、已不在已收录/收藏的在线曲，缓存同样不能当孤儿删。
    for (const pl of (this.config.userPlaylists || [])) {
      for (const it of ((pl && pl.songs) || [])) add(it && it.song);
    }
    add(this.track); // 正在播的这首别删（文件还占着，删了也会失败）

    // 音频键与歌词键**不完全重合**（本地曲/按歌名匹配的只有歌词键），两边都要看
    const all = new Set([...this.cache.keys(), ...this.cache.lyricKeys()]);
    const orphans = [...all].filter((k) => !keep.has(k));

    let bytes = 0;
    for (const k of orphans) {
      const s = this.cache.sizeOf(k);
      bytes += s.audio + s.lyric;
    }
    const mb = Number((bytes / 1048576).toFixed(2));

    if (dryRun) {
      return { ok: true, dryRun: true, count: orphans.length, mb, keepCount: keep.size, preview: orphans.slice(0, 20) };
    }

    let audio = 0; let lyrics = 0; let freed = 0; const failed = [];
    for (const k of orphans) {
      const a = this.cache.remove(k);
      if (a.ok) { audio++; freed += a.size || 0; }
      else if (/占用/.test(String(a.msg))) failed.push({ key: k, msg: a.msg });
      if (this.cache.removeLyrics(k).ok) lyrics++;
    }

    if (audio || lyrics) {
      this.notify('ok', `已清理 ${audio} 条音频 + ${lyrics} 条歌词缓存（约 ${Number((freed / 1048576).toFixed(1))} MB）`
        + (failed.length ? `；${failed.length} 条文件被占用已跳过（停掉播放再清）` : ''));
    } else {
      this.notify(failed.length ? 'warn' : 'info', failed.length
        ? `${failed.length} 条缓存文件正被占用，停掉播放再清`
        : '没有可清理的缓存：现有缓存里的曲目都还在已收录、收藏或歌单里');
    }
    this.log(`[engine] 孤儿缓存清理：候选 ${orphans.length} 条，删除音频 ${audio} + 歌词 ${lyrics}，跳过 ${failed.length}`);
    this.emit('change');
    return {
      ok: true, count: orphans.length, audio, lyrics,
      mb: Number((freed / 1048576).toFixed(2)), skipped: failed.length,
      failed: failed.slice(0, 5),
    };
  }

  /**
   * 批量缓存（"把整个已保存列表预先下下来，直播时完全不吃网"）。
   *
   * 设计取舍：
   *   · **后台串行跑**，一个完了下一个 —— 并发下载会把带宽和网易云都打满，
   *     而且用户很可能一边播着歌一边预缓存。
   *   · 用 notify 报进度（每首报会很吵 → 每 5 首 + 最后一首各报一次）。
   *   · `_prefetching` 防止重复点（连点不会起两轮）。
   *   · 全程**不阻塞播放**：它只是在给缓存子系统喂数据。
   *
   * @param {{source?:'saved'|'history', limit?:number}} opts
   */
  async cachePrefetch({ source = 'saved', limit = 200 } = {}) {
    if (this._prefetching) return { ok: false, msg: '已有一轮批量缓存在跑，等它结束', running: true };

    const songs = (source === 'history'
      ? this.listHistory(limit).map((it) => it.song)
      : (this.config.savedPlaylist || []).map((it) => it.song).slice(0, limit)
    ).filter((s) => s && (s.source === 'netease' || s.source === 'bilibili' || s.source === 'kugou'));

    if (!songs.length) {
      return {
        ok: false,
        msg: source === 'history'
          ? '还没有播放记录（本地曲目不需要缓存）'
           : '「已收录曲目」里没有需要缓存的在线曲目（本地曲目不需要缓存）',
      };
    }

    this._prefetching = true;
    this._prefetchTotal = songs.length;
    // 立即返回，让界面能提示"已开始"，实际下载在后台跑
    this.notify('info', `开始批量缓存 ${songs.length} 首（后台进行，不影响播放）`);

    (async () => {
      let audio = 0; let lyrics = 0; let fail = 0; let i = 0;
      try {
        for (const s of songs) {
          i++;
          try {
            const r = await this.cacheFetch(s);
            if (r.audio && r.audio.ok && r.audio.skipped !== 'already') audio++;
            if (r.lyrics && r.lyrics.ok && r.lyrics.skipped !== 'already') lyrics++;
            if ((r.audio && !r.audio.ok) && (r.lyrics && !r.lyrics.ok)) fail++;
          } catch { fail++; }
          this._prefetchDone = i;
          // 每 5 首报一次 + 收尾报一次（每首都报会把通知栏刷爆）
          if (i % 5 === 0 || i === songs.length) {
            this.notify('info', `批量缓存 ${i}/${songs.length}：新增音频 ${audio} · 歌词 ${lyrics}${fail ? ` · 失败 ${fail}` : ''}`);
          }
          this.emit('change');
        }
        this.notify('ok', `批量缓存完成：${songs.length} 首处理完毕（新增音频 ${audio} · 歌词 ${lyrics}${fail ? ` · 失败 ${fail}` : ''}）`);
      } finally {
        this._prefetching = false;
        this._prefetchDone = 0;
        this._prefetchTotal = 0;
        this.emit('change');
      }
    })().catch(() => { this._prefetching = false; });

    return { ok: true, started: true, total: songs.length };
  }

  // ================================================ 下一首预载（思路来自 AIMP）
  /**
   * 从预载表里取一项（取完即删 —— 直链有 expi，用过就不该再复用）。
   * @param {object} song
   * @param {'stream'|'lyrics'} field
   */
  _takePreload(song, field) {
    if (!this._preload || !this._preload.size) return null;
    const key = dedupeKeyOf(song);
    if (!key) return null;
    const rec = this._preload.get(key);
    if (!rec) return null;
    // 超过 5 分钟视为过期（网易云直链 expi 约 20 分钟，但播放场景没必要留那么久）
    if (Date.now() - rec.at > 5 * 60_000) { this._preload.delete(key); return null; }
    const v = rec[field];
    if (!v) return null;
    rec[field] = null;                 // 只消费一次
    if (!rec.stream && !rec.lyrics) this._preload.delete(key);
    return v;
  }

  /**
   * 预载"下一首"的直链 + 歌词（AIMP 的 "Pre-load next track while current is playing"）。
   *
   * 为什么值得做：切歌/下一首是**本地控制**，用户要求必须立刻响应。
   * 不预载的话每次都要联网取直链 + 匹配歌词，慢的时候几秒；
   * 预载之后这一段在**上一首还在播的时候**就已经做完了，切歌几乎零等待。
   *
   * 实现要点：
   *   · 用 `_loadSeq` 做失效判断 —— 播放内容变了就丢弃预载结果
   *   · 复用 `netease.currentSignal`：真·load() 一开就会 abort 掉预载的请求，
   *     不会出现"预载和新载入抢连接"（浏览器同 host 只有 6 条连接）
   *   · `_preloading` 防重入，且一轮只预载一首（不铺开）
   *   · **静默**：失败就失败，不通知用户（预载只是优化，不是功能）
   */
  async _preloadNext() {
    if (this._preloading) return;

    const song = this._nextTrackGuess();
    if (!song) return;
    const key = dedupeKeyOf(song);
    if (!key) return;
    const old = this._preload.get(key);
    if (old && Date.now() - old.at < 5 * 60_000) return;   // 已经有一份新鲜的

    this._preloading = true;
    const seqAtStart = this._loadSeq;
    try {
      const [stream, lyrics] = await Promise.all([
        this.resolveStream(song).catch(() => null),
        this.resolveLyrics(song).catch(() => null),
      ]);
      // 预载期间播放已经变了 → 结果没用，丢掉
      if (seqAtStart !== this._loadSeq) return;
      if (!stream || !stream.ok) return;
      this._preload.set(key, { stream, lyrics, at: Date.now() });
      if (this._preload.size > 5) this._preload.delete(this._preload.keys().next().value);
      this.log(`[engine] 已预载下一首：${song.name || song.title}`);
    } catch { /* 预载失败无所谓 */ } finally {
      this._preloading = false;
    }
  }

  /**
   * 猜"下一首是谁"：点歌队列优先于闲时歌单（和 AIMP 的 queue 语义一致：
   * "Queue is just playlist over playlists. It has a priority over playing playlist"）。
   */
  _nextTrackGuess() {
    const peek = this.queue.peek();
    if (peek && peek.song) return peek.song;
    // 队列空 → 手动序列（已保存/用户歌单）的下一首
    if (this._manualSource) {
      if (this._playSeq && this._playSeq.length && this._playIdx >= 0 && this._playIdx + 1 < this._playSeq.length) {
        return this._playSeq[this._playIdx + 1];
      }
      return null;
    }
    // 队列空 → 闲时序列的下一首
    if (this._idleSeq && this._idleSeq.length && this._idleIdx >= 0 && this._idleIdx + 1 < this._idleSeq.length) {
      return this._idleSeq[this._idleIdx + 1];
    }
    // 还没有序列（刚开始播）→ 按当前闲时目标的第一首兜底
    if (this._idleScope() === 'playlists') {
      for (const id of (this._idleConfig().playlistIds || [])) {
        const pl = this._userPlaylistById(id);
        const first = pl && Array.isArray(pl.songs) ? (pl.songs.find((e) => e && e.song) || {}).song : null;
        if (first) return first;
      }
      return null;
    }
    const saved = (this.config.savedPlaylist || []);
    if (saved.length) return saved[0].song;
    return null;
  }

  /** 批量缓存进度（界面用它显示"正在缓存 3/20"） */
  prefetchState() {
    return {
      running: !!this._prefetching,
      done: this._prefetchDone || 0,
      total: this._prefetchTotal || 0,
    };
  }

  // ================================================================ 播放器回调
  onPlayerEvent(ev) {
    if (!ev || !ev.type) return;
    /**
     * 动态音量读数（2026-10-13）：2Hz、与"哪一首"无关（它说的是**输出电平**），
     * 所以**不走下面的过期判定**，直接存。
     */
    if (ev.type === 'autoGain') {
      this.setAutoGainMeter(ev.db, ev.gainDb, ev.live, ev.capped);
      return;
    }
    /**
     * **过期判定**（2026-09-26 重做）：播放核心上报时带上它当前那一份载入序号；
     * 序号不等于 `_loadSeq` 就是上一首的残留状态，直接丢弃。
     *
     * 这比之前那套"看状态字符串"的判断精确得多：
     *   · 之前 position 靠「loading/idle 期间忽略」—— 切歌后一旦状态变了就漏防护
     *   · 之前 status 靠一个转移白名单 —— 却把**合法的 `playing → loading`（缓冲）**
     *     也挡掉了，于是缓冲中仍显示 playing、看起来"卡着但没停"
     * （老版播放核心页不带 seq，所以两种判据都保留作兜底。）
     */
    const stale = ev.seq != null && this._loadSeq != null && ev.seq !== this._loadSeq;

    if (ev.type === 'position') {
      if (stale) return;
      // 兜底：不带 seq 的老页面，仍按"loading/idle 期间忽略"处理
      if (ev.seq == null && (this.playback.status === 'loading' || this.playback.status === 'idle')) return;
      this.playback.position = ev.position || 0;
      if (ev.duration) this.playback.duration = ev.duration;
      return; // 高频，不触发 change，由广播循环统一推送
    }
    if (ev.type === 'status') {
      if (stale) return;
      if (!this.track) return;   // 没有曲目时任何状态都没意义（别把 idle 写成 paused）
      /**
       * 播放结束（player.js 的 audio `ended` 事件 → status='ended'）：
       * **不把这个字面量写进 `playback.status`**（状态枚举是 idle/loading/playing/paused/error），
       * 直接交给 `next()` 去接下一首 / 闲时歌单。所以这一判断必须在赋值**之前**。
       *
       * 这一行原先是 `if (next === 'ended')` —— `next` 是个**未定义的变量**，
       * 于是**每一次状态上报**走到这里都抛 `ReferenceError`（实测：`headless --simulate`
       * 跑几秒就崩）。后果有三层：
       *   1) `this.next()` **从来没被调用过** → 一首歌播完不会自动接下一首（核心功能坏掉）；
       *   2) 异常从 onPlayerEvent 抛出、被命令层的兜底吞掉 → 表面看只是"状态没变化"；
       *   3) `'ended'` 先被写进 `playback.status`，界面状态栏显示成播放器内部字面量。
       */
      if (ev.status === 'ended') { this.next().catch(() => {}); return; }
      this.playback.status = ev.status;
      if (ev.duration) this.playback.duration = ev.duration;
      if (ev.error) this.playback.error = ev.error;
      this.emit('change');
    }
  }

  /**
   * 改音量。**同时写回配置**，下次启动才记得住。
   *
   * 用户报告："播放器音量每次启动都重置到 100%"。原因是这条链只读了配置
   * （构造时 `volume: config.player.volume`）、却从来不写回 —— 等于没记忆。
   * 落盘由命令层做**防抖**（滑块拖动会连续触发，不能每次都写磁盘）。
   */
  setVolume(v) {
    this.playback.volume = Math.max(0, Math.min(1, v));
    this.config.player.volume = this.playback.volume;
    this.emit('player', { action: 'volume', volume: this.playback.volume });
    this.emit('change');
  }

  /**
   * 动态音量的开关与目标响度（2026-10-13）。
   *
   * 主进程**不做测量、不做决策**：分贝只有播放核心窗那个渲染进程测得到
   * （`<audio>` 和 Web Audio 图都在那儿），决策逻辑在 `src/shared/auto-gain.js`。
   * 这里只把开关与目标存下来、广播下去 —— 与音量一样**写回配置**（否则重启就丢），
   * 落盘交给命令层防抖（面板里的目标 dB 是数字框，改一次触发一次）。
   *
   * 目标范围与 `core/config.js` 的注释、面板输入框的 min/max 一致：-40 ~ 0 dBFS。
   */
  setAutoGain(enabled, targetDb) {
    const t = Number(targetDb);
    const target = Number.isFinite(t)
      ? Math.max(-40, Math.min(0, Math.round(t)))
      : this.autoGain.targetDb;
    this.autoGain.enabled = !!enabled;
    this.autoGain.targetDb = target;
    if (this.config.player) this.config.player.autoGain = { enabled: this.autoGain.enabled, targetDb: target };
    // 关掉时立刻清读数：那是关着的时候测的，留在界面上会让人以为还在动
    if (!this.autoGain.enabled) { this.autoGain.db = null; this.autoGain.gainDb = null; this.autoGain.live = false; this.autoGain.capped = false; }
    this.emit('player', { action: 'autoGain', enabled: this.autoGain.enabled, targetDb: target });
    this.emit('change');
    return { ok: true, enabled: this.autoGain.enabled, targetDb: target };
  }

  /**
   * 播放核心上报的实时电平（2Hz，见 player.js 的测量回路）。
   * **刻意不 `emit('change')`**：change 会触发落盘与全量广播，2Hz 写磁盘毫无意义；
   * 这几个读数只要出现在 10Hz 的 state 广播里就够（index.js 的广播循环会带上）。
   */
  setAutoGainMeter(db, gainDb, live, capped) {
    this.autoGain.db = Number.isFinite(db) ? db : null;
    this.autoGain.gainDb = Number.isFinite(gainDb) ? gainDb : null;
    this.autoGain.live = !!live;
    // 增益顶到 ±12dB 或峰值天花板 —— 界面据此显示"（已达上限）"
    this.autoGain.capped = !!capped;
  }

  /**
   * 切换输出设备（送去 VoiceMeeter 的通道）。
   * 同时记下 deviceId 与**设备名标签**：Chromium 的 deviceId 在权限变化或
   * 驱动变动后可能失效，而标签（"Voicemeeter AUX Input"）是稳定的 ——
   * 下次启动可以靠标签把设备找回来，否则就会出现
   * "选好的设备过一会儿自己变回系统默认"。
   */
  setDevice(deviceId, label = '') {
    // 调用方没给标签时，从播放核心上报的设备清单里查一个 ——
    // 标签是 deviceId 失效后找回设备的唯一依据，不能丢。
    if (deviceId && !label && Array.isArray(this.playerDevices)) {
      const hit = this.playerDevices.find((d) => d.id === deviceId);
      if (hit && hit.label) label = hit.label;
    }
    this.playback.deviceId = deviceId || '';
    this.playback.deviceLabel = label || '';
    if (this.config.player) {
      this.config.player.deviceId = deviceId || '';
      this.config.player.deviceLabel = label || '';
    }
    this.emit('player', { action: 'device', deviceId: deviceId || '', deviceLabel: label || '' });
    this.emit('change');
  }

  /**
   * 是否处于「空场」：没有正在播的歌，也没有任何待播任务（点歌队列 / 手动列表 / 点歌前现场）。
   * 用户 2026-12-27 定：只有这种状态（实际只会在刚启动时出现）禁用上一首 / 下一首，
   * 点「播放/暂停」则改为在已收录曲目里随机起播一首。
   */
  _isVacant() {
    return !this.track
      && !this.queue.items.length
      && !this._manualSource
      && !this._suspended;
  }

  /**
   * 从「已收录曲目」里等概率挑一首可播的歌（跳过黑名单），返回它在已收录列表里的行号（1 起）。
   * 行号直接喂给 _playManual({ kind:'saved', from, fromGiven:true })：
   *   · 未直播 → 以已收录完整列表为静态播放范围，从这首开始播；
   *   · 直播中 → 等同手动点这一首，只把这首加入点歌队列并开始播放。
   * 没有可播曲目返回 null。
   */
  _randomSavedPick() {
    const cands = [];
    (this.config.savedPlaylist || []).forEach((it, i) => {
      const song = it && it.song;
      if (song && !this.blacklist.check(song).blocked) cands.push(i + 1);
    });
    if (!cands.length) return null;
    return cands[Math.floor(Math.random() * cands.length)];
  }

  /**
   * 暂停 / 恢复。
   *
   * `_pausePending`（2026-09-26 加）：记录"用户在解析直链期间按了暂停"的意图。
   * loading 期间 audio 指的是**上一首**的源，直接 pause 只能停到旧的；
   * load() 完成时会看这个标志，改发 startPaused，避免把暂停吞掉。
   */
  /**
   * 暂停。**没有曲目时什么都不做**（2026-09-26 修）。
   *
   * 原来是无条件 `status = 'paused'`，于是刚启动、什么都没有的时候点暂停，
   * 状态会从 idle 变成 paused —— 状态在撒谎（没有任何东西被暂停）。
   */
  pause() {
    if (!this.track) return { ok: false, reason: 'nothing_playing' };
    this._pausePending = true;
    this.playback = { ...this.playback, status: 'paused' };
    this.emit('player', { action: 'pause' });
    this.emit('change');
    return { ok: true };
  }

  /**
   * 恢复播放。**没有曲目时不能假装在播**（2026-09-26 修，用户报告）。
   *
   * 踩过的坑：原来无条件 `status = 'playing'`，于是刚启动、什么都没选的时候
   * 点一下播放按钮，顶栏就显示「播放 playing」，但实际一个音都没有 ——
   * 状态在撒谎，用户只会以为程序坏了（用户原话："上方状态依然会变成 playing"）。
   *
   * 现在按"这个按钮到底该做什么"分三种情况：
   *   1. 有曲目（暂停中 / 加载中）→ 正常恢复
   *   2. 没有曲目但**队列里有歌** → 直接开播（这才是"播放"按钮的直觉行为）
   *   3. 没有曲目、也没有任何待播任务（空场，见 _isVacant）→ 在已收录曲目里随机起播一首
   *      （直播中经 _playManual 走点歌队列：只把随机选中的那首加入点歌队列）；
   *      已收录里没有可播曲目时才什么都不做，如实说明，状态保持 idle
   *
   * 注意只随机挑一首作为起点：未直播时后续仍按已收录列表与当前播放模式走，
   * 不会把已收录整张当成用户歌单塞进点歌队列。
   */
  resume() {
    this._pausePending = false;

    if (!this.track) {
      if (this.queue.items.length) {
        this.next().catch(() => { /* 失败会走 notify */ });
        return { ok: true, started: true };
      }
      if (this._isVacant()) {
        const from = this._randomSavedPick();
        if (from != null) {
          this._playManual({ kind: 'saved', from, fromGiven: true })
            .catch((e) => this.log('[engine] 播放/暂停随机起播失败：' + ((e && e.message) || e)));
          return { ok: true, started: true, random: true };
        }
        this.notify('info', '「已收录曲目」里还没有可播放的歌：先收藏或导入一些曲目，再点播放');
      } else {
        this.notify('info', '还没有在播的歌：先在「点歌」里点一首，或到「已收录曲目」页点「播放全部」开始');
      }
      this.emit('change');   // 让界面把状态重新拉一次（保持 idle，不做假）
      return { ok: false, reason: 'nothing_to_play' };
    }

    this.playback = { ...this.playback, status: 'playing' };
    this.emit('player', { action: 'resume' });
    this.emit('change');
    return { ok: true, started: true };
  }
  seek(sec) { this.emit('player', { action: 'seek', position: sec }); }

  // ================================================================ 状态输出
  notify(level, text) {
    const n = { level, text, at: Date.now() };
    this.notices.unshift(n);
    if (this.notices.length > 30) this.notices.length = 30;
    this.emit('notice', n);
    /**
     * 走结构化通道时**级别不再进正文**：日志窗口按 level 上色、按 category 分组，
     * 正文保持干净（`[engine]` 前缀由 logEvent 那边补，别在这里加第二层方括号）。
     */
    if (this.logEvent) {
      try { this.logEvent(level, text); } catch (e) { this.log('[engine] 事件写入日志失败', e.message); }
    } else {
      this.log(`[${level}] ${text}`);
    }
    return n;
  }

  /**
   * 信息栏用的"正在播放"视图。
   * 刻意在这里把各音源的差异抹平 —— 渲染层不该关心是网易云还是 B站。
   */
  nowPlaying() {
    if (!this.track) return null;
    const t = this.track;
    const meta = this.trackMeta || {};
    const isBili = t.source === 'bilibili';
    const isLocal = t.source === 'local';
    return {
      name: t.name || t.title || '未知曲目',
      artistText: t.artistText || (t.artists || []).join(' / ') || '',
      album: t.album || '',
      source: t.source,
      sourceLabel: SOURCE_LABEL[t.source] || t.source,
      cover: this.coverUrlFor(t),
      duration: this.playback.duration || t.duration || 0,
      position: this.playback.position || 0,
      status: this.playback.status,
      requester: meta.requester || null,
      requestedAt: meta.requestedAt || null,
      startedAt: meta.startedAt || null,
      // B站特有信息（封面/UP主/播放量等），本地与网易云留空
      bvid: isBili ? t.bvid : undefined,
      owner: isBili ? (t.artists || [])[0] : undefined,
      pageUrl: isBili ? `https://www.bilibili.com/video/${t.bvid}` : undefined,
      stats: isBili ? t.stats : undefined,
      pubdate: isBili ? t.pubdate : undefined,
      file: isLocal ? t.file : undefined,
      quality: this.streamInfo && this.streamInfo.level ? this.streamInfo.level : undefined,
      via: this.streamInfo && this.streamInfo.via ? this.streamInfo.via : undefined,
      queueRemaining: this.queue.length,
    };
  }

  /** 封面地址：网易云直接用远端图；B站经本地代理（客户端网络差异大）；本地走本地封面服务 */
  coverUrlFor(track) {
    if (!track) return '';
    let cover = track.cover || '';
    // 旧版曾把「本地 /stream/img 代理后的完整地址」直接写进歌单快照（如 B 站封面）。
    // 它里面的 URL 编码串仍含 hdslb.com，会被下面的 B 站分支再包一层并追加尺寸后缀，
    // 形成嵌套代理（/stream/img 502）。先解出代理前的远端地址，统一按当前 serverBase 重建。
    if (/^(?:https?:)?\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/stream\//i.test(cover) || /^\/stream\//i.test(cover)) {
      try {
        const u = new URL(cover, 'http://127.0.0.1');
        if (u.pathname === '/stream/img') {
          const inner = u.searchParams.get('url') || '';
          if (/^https?:\/\//i.test(inner)) cover = inner;
        }
      } catch { /* 无法解析的历史地址保持原样 */ }
    }
    // 历史错误地址指向的是无关的占位广告图，绝不能交给 repairNeteaseCover 哈希反推。
    if (/^https?:\/\/p[1-4]\.music\.126\.net\/(\d+)\/\1\.jpg(?:\?|$)/i.test(cover)) {
      return this._coverFixes.get(String(track.id)) || '';
    }
    // 顺手修掉历史数据里"朴素拼出来的"坏网易云封面 URL（见 repairNeteaseCover），
    // 这样用户 config 里存着的旧封面不用手改也能正常显示
    track = { ...track, cover: repairNeteaseCover(cover) };
    // 旧已收录快照可能没带 source，只留了本地文件路径；它仍然属于本地曲库。
    if ((track.source === 'local' || (!track.source && track.file)) && track.file) {
      const c = this.local.coverFileFor ? this.local.coverFileFor(track.file) : null;
      if (c) return `${this.serverBase}/stream/cover?path=${encodeURIComponent(c)}`;
      return '';
    }
    const c = track.cover || '';
    // B站封面（hdslb.com）经本地转发一次，避免客户端直连的不确定性。
    // 顺手要个缩略图：原图实测有 4500x2813 / 1.26MB，而信息栏只显示 64px，
    // 白白拖慢叠加层。B站图片支持 `@宽w_高h_裁剪c.格式` 后缀。
    if (c && /hdslb\.com/i.test(c)) {
      const sized = /@\d/.test(c) ? c : `${c}@240w_240h_1c.webp`;
      return `${this.serverBase}/stream/img?url=${encodeURIComponent(sized)}`;
    }
    return c;
  }

  _brief(song, item) {
    if (!song) return null;
    return {
      name: song.name || song.title || '未知',
      artistText: song.artistText || (song.artists || []).join(' / '),
      source: song.source,
      sourceLabel: SOURCE_LABEL[song.source] || song.source,
      cover: this.coverUrlFor(song),
      duration: song.duration || 0,
      uname: item ? item.uname : undefined,
    };
  }

  /** 高频状态（10Hz 广播用，必须小） */
  state() {
    /**
     * 「歌词配错」两处界面要用到的东西（2026-10-16）：
     *   · `lyric.banned` / `lyric.banKey` —— 歌词条上那颗按钮该显示"删/禁"还是"恢复"
     *   · `lyricBan` —— 「在线缓存」卡片里的被禁清单（用户自己攒的，通常几条）
     * 名单短，跟着 10Hz 一起发没有体积问题（黑名单本来也是这么发的）。
     */
    const banEntry = this.lyricBanFor(this.track);
    // ⚠️ `banKey` 必须是**当前曲目**的键，不能只在"已经被禁"时才给：
    // 歌词条上那颗按钮靠它决定能不能点（`btn.disabled = !key`）。曾经写成
    // `banEntry ? banEntry.key : ''`，结果**没被禁的曲目永远 disabled** ——
    // 按钮画出来了却点不动，整个功能从界面上根本够不着（2026-10-16 用浏览器实测发现）。
    const banKey = this.track ? (this.lyricBanKey(this.track) || '') : '';
    const banList = this.lyricBanList();
    return {
      type: 'state',
      serverTime: Date.now(),
      playback: { ...this.playback },
      track: this.track,
      nowPlaying: this.nowPlaying(),
      upNext: this.queue.peek() ? this._brief(this.queue.peek().song, this.queue.peek()) : null,
      streamUrl: this.streamUrl,
      lyric: {
        rev: this.lyricRev, source: this.lyricSource, count: this.lyricTimeline.lines.length,
        // 为什么没有歌词（限流 / 没搜到 / 名字对不上）—— 不暴露这个的话，
        // 用户只能看到"0 行"，完全无从判断（实测被质疑过）。
        //
        // 2026-09-26 补：**0 行也要给诊断**，不能只在 source === 'none' 时给。
        // 网易云对器乐/交响版会返回"只有曲目信息"的歌词，那种情况 source 是
        // netease、行数却是 0 —— 只按 'none' 判断会让用户彻底看不到原因，
        // 只能反馈"这首一直缓存不下来歌词"。
        diag: (this.lyricSource === 'none' || !this.lyricTimeline.lines.length) ? (this.lastLyricDiag || null) : null,
        /**
         * 这首歌是不是被用户判了"歌词配错、别再自动匹配了"（2026-10-16）。
         * 界面靠它决定歌词条那颗按钮是「歌词配错 ✕」还是「恢复自动匹配」。
         */
        banned: !!banEntry,
        /** 当前曲目的拉黑键（不论有没有被禁都给，见上面 banKey 那段注释） */
        banKey,
      },
      queue: this._queueSnapshot(8),
      /**
       * 当前待播放列表（界面卡片的数据源）：放点歌队列时就是队列；
       * 放歌单 / 已收录曲目 / 闲时歌单时是那份列表接下来的待播曲目。
       * 与 queue 一样只带前 8 条 + rev，完整列表按需调 listPending。
       */
      pending: this._pendingSnapshot(8),
      /**
       * `via` 告诉界面当前走的是哪条通道：
       *   - `openlive`：官方开放平台 —— **房间由身份码绑定决定，界面上的房间号无效**
       *   - `browser` ：系统浏览器通道（房间号生效）
       *   - `direct`  ：Node 直连（房间号生效，但基本会被风控拒）
       * 界面要用它决定「房间号」输入框该不该置灰，免得让人以为改了就能换房间。
       */
      room: this.danmaku ? {
        roomId: this.danmaku.roomId,
        liveStatus: this.roomLiveStatus,
        via: this.openLive ? 'openlive' : (this._danmakuBridge ? 'browser' : 'direct'),
        stats: this.danmaku.stats,
        /**
         * 认到的"主播是谁"—— 只读诊断用。
         * 用户反馈过"我本身就是主播，但打指令说我没权限"，有这两个字段就能当场看出
         * 是"没认出来"还是"认到了别人"，不用再去翻日志。
         */
        anchor: { uid: this.anchorUid || 0, name: this.anchorName || '' },
      } : null,
      netease: {
        loggedIn: this.netease.isLoggedIn,
        // 限流冷却剩余秒数 —— 让界面能说"在等冷却"，而不是让用户以为卡死了
        coolLeft: this.netease.coolLeft ? this.netease.coolLeft() : 0,
        searchCache: this.netease.searchCacheStats ? this.netease.searchCacheStats().size : 0,
      },
      /**
       * 酷狗登录态（2026-11-12 加）：界面的 pill 与「点歌走哪个源」的解释都靠它。
       * 只报"有没有登录"，不报会员 —— 酷狗没有免密的会员查询端点。
       */
      kugou: { loggedIn: !!(this.kugou && this.kugou.isLoggedIn) },
      playerDevices: this.playerDevices || [],
      blacklist: this.blacklist.list(),
      /** 被用户禁止自动匹配歌词的曲目（2026-10-16，见 config.lyrics.banned） */
      lyricBan: { total: banList.length, list: banList },
      /**
       * 已导入歌单**只发摘要**（2026-09-26 瘦身）。
       *
       * 原来直接发 `imported` 整个数组 —— 里面每首歌都是完整对象，
       * 一个 200 首的歌单就是 **25KB 的 JSON**，而 state 是 **10Hz** 广播的：
       * 25KB × 10/s = 250KB/s 的纯序列化开销（还不算 SSE 传输）。
       * 界面列表只需要 id/name/trackCount，完整的曲目在「整单入队」时才拉。
       */
      playlists: (this.config.playlists ? this.config.playlists.imported || [] : []).map((pl) => ({
        id: pl.id, name: pl.name, cover: pl.cover, trackCount: pl.trackCount,
      })),
      /** 播放器状态：模式/静音/历史/闲时/缓存/收藏 */
      player: {
        mode: this.playMode,
        /** 空场：没有在播曲目也没有任何待播任务（控制台据此禁用上一首/下一首，见 _isVacant） */
        vacant: this._isVacant(),
        muted: this.muted,
        volume: this.playback.volume,
        historyCount: this.history.length,
        playingIdle: this.playingIdle,
        cached: !!(this.streamInfo && this.streamInfo.cached),
        via: this.streamInfo ? this.streamInfo.via : undefined,
        favorited: this.track ? this.isFavorited(this.track) : false,
        deviceId: this.playback.deviceId || '',
        deviceLabel: this.playback.deviceLabel || '',
        /**
         * 动态音量（2026-10-13）：控制台的"当前 dBFS / 增益"读数就是从这里来的
         * —— 测量本身在播放核心窗做，控制台只是显示它报上来的数。
         */
        autoGain: {
          enabled: this.autoGain.enabled,
          targetDb: this.autoGain.targetDb,
          db: this.autoGain.db,
          gainDb: this.autoGain.gainDb,
          live: this.autoGain.live,
          capped: this.autoGain.capped,
        },
      },
      idle: this.config.idle || { enabled: false },
      /** 直播状态与列表页计数（界面分页用） */
      streaming: this.streaming,
      counts: {
        queue: this.queue.items.length,
        history: this.history.length,
        saved: (this.config.savedPlaylist || []).length,
        favorites: (this.config.favorites || []).length,
        blacklist: this.blacklist.list().rules.length,
      },
      cache: (() => {
        const s = this.cache.stats();
        return {
          enabled: s.enabled, count: s.count,
          mb: Number((s.bytes / 1048576).toFixed(1)),
          maxMB: Math.round(s.maxBytes / 1048576),
          lyricCount: s.lyricCount || 0,
          lyricMB: Number(((s.lyricBytes || 0) / 1048576).toFixed(1)),
          dir: s.dir,
          // 批量缓存进度（界面显示「正在批量缓存 3/20」）
          prefetch: this.prefetchState(),
        };
      })(),
      favoritesCount: (this.config.favorites || []).length,
      notices: this.notices.slice(0, 3),
      stats: this.stats,
    };
  }

  /** 大对象：歌词，仅在 revision 变化时推送 */
  lyricsPayload() {
    return { type: 'lyrics', rev: this.lyricRev, source: this.lyricSource, timeline: this.lyricTimeline };
  }

  get serverBase() { return this._serverBase || 'http://127.0.0.1:37821'; }
  set serverBase(v) { this._serverBase = v; }
}

/** B站时长字符串 "4:34" → 秒 */
function parseDuration(s) {
  if (typeof s === 'number') return s;
  const m = String(s || '').match(/(\d+):(\d+)(?::(\d+))?/);
  if (!m) return 0;
  return m[3] ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (+m[1]) * 60 + (+m[2]);
}

/** 去掉视频标题里的噪声，提高歌曲匹配命中率 */
function stripNoise(t) {
  return String(t || '')
    .replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, ' ')
    .replace(/(官方|MV|高清|4K|60FPS|1080P|完整版|字幕版|中文字幕|无损|音质|循环|纯音乐|cover|翻唱|live|现场)/gi, ' ')
    .replace(/[_\-|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { Engine, stripNoise, parseDuration, titleSimilarity, TITLE_MATCH_MIN };
