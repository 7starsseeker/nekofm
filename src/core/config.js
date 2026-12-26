/**
 * 配置默认值
 * ===========
 * 全部可在 <程序目录>/data/config.json 覆盖；改完重启生效（部分支持热改，见 Engine）。
 */
'use strict';

const path = require('node:path');

const DEFAULT_CONFIG = {
  server: { port: 37821, host: '127.0.0.1' },

  // 网易云
  netease: {
    cookie: '',            // 扫码登录后自动写入，也可手工粘贴
    level: 'exhigh',       // standard / higher / exhigh / lossless / hires
    encodeType: 'aac',     // aac / mp3（aac 体积小、兼容好）
    defaultSource: 'netease',
  },

  // 酷狗（2026-11-12 新增通道）
  kugou: {
    /**
     * 单次请求超时（毫秒）。
     *
     * 为什么没有音质档位：免登录拿到的就是 128k mp3 全曲，VIP 曲酷狗直接不给 `url`
     * （`pay_type=3`），不存在"换个档位就能播"的余地。
     */
    timeout: 8000,
    /**
     * 登录态（`token=…; userid=…`，扫码写入）。
     *
     * **免费曲不需要它** —— 这条通道的基线就是免登录可播。登录只为会员曲：
     * 有会员的账号登进来，取流时才带得上凭证（`token`/`userid`）。
     * [未实测] 会员曲登录后能否放全曲：需要酷狗会员账号才能验。
     *
     * 为什么是 `token`/`userid` 而不是酷狗网页那串长 cookie：扫码接口
     * `/v2/get_userinfo_qrcode` 成功时只回这两个值，没有 set-cookie。
     */
    cookie: '',
    /**
     * 扫码成功时记下的账号身份，只用来在界面上写清"登的是谁"。
     * 酷狗刷不出昵称时留空，界面只显示 UID（不编造名字）。
     */
    nickname: '',
    userId: '',
  },

  // 搜索
  search: {
    /**
     * 没点名音源时，是否**两个曲库都搜**（2026-11-12 起默认开）。
     *
     * 开着：弹幕「点歌 晴天」会同时问网易云和酷狗，挑最匹配的那条；两边都有
     *       「同一首」时走**有权益的那个源**。判据是"真确认有会员"而不是"登录了"：
     *       网易云看 `vipType`，酷狗拿一首确定付费的样本曲试取流；一边有一边没有
     *       就走有的那边，两边都有走网易云（音质更高），都判不出来才退回按登录态
     *       （登录的优先，都没登走酷狗 —— 免登录的酷狗给全曲，未登录的网易云对
     *       会员曲只给 45 秒试听）。
     * 关掉：退回旧行为 —— 只搜 `netease.defaultSource`，酷狗必须显式点
     *       （`点歌 酷狗 X`），好处是每次点歌只发一个搜索请求。
     */
    crossSource: true,
  },

  // B站
  bilibili: {
    /**
     * B站登录态（整条 cookie 串）。
     *
     * **视频的 CC/AI 字幕必须要它**：`/x/player/v2` 未登录时恒返回
     * `need_login_subtitle: true` + 空列表（与视频有没有字幕无关，2026-09-26 实测），
     * 而没有字幕，视频音频的歌词就只能靠"标题匹配网易云"，冷门曲基本匹配不到。
     * 顺带用于拿完整昵称、让弹幕连接与检索更稳。
     * 获取：控制台「弹幕点歌」卡片里点「登录 B站」（弹窗扫码），或粘贴 SESSDATA。
     */
    cookie: '',
    roomId: '',            // 直播间号（短号也行）—— **只对浏览器/直连通道有效**，见 danmakuMode
    /**
     * 弹幕通道，二选一（控制台「弹幕点歌」卡片里切）：
     *   `openlive` —— **官方直播开放平台**。最稳：不依赖浏览器、不受网页端风控影响。
     *                 代价是**房间由「主播身份码」绑定**，只能收自己那个房间，
     *                 上面 `roomId` 填什么都不生效。
     *   `browser`  —— **系统 Edge/Chrome 通道**。可以连**任意**直播间（`roomId` 生效），
     *                 也是没有开放平台凭据时的兜底；依赖机器上装了 Edge 或 Chrome。
     *
     * 选 `openlive` 但凭据不全时会自动回落到 `browser` 并在界面提示，不会连不上。
     */
    danmakuMode: 'openlive',
    autoConnect: true,
    replyInDanmaku: false, // 是否用弹幕回执（需要登录态才能发弹幕，默认关）

    /**
     * B站官方「直播开放平台」弹幕通道（`open-live.bilibili.com`）。
     *
     * 填好这四项且 enabled=true，弹幕就**优先走官方接口** —— 比浏览器通道更稳、
     * 不依赖机器上装 Edge/Chrome，也不受网页端风控影响；留空则回落到浏览器通道。
     *
     * 四项都在开放平台后台办（`open-live.bilibili.com`）：
     *   1. 个人开发者认证通过 → `accessKeyId` / `accessKeySecret`
     *   2. 创建项目并**通过审核**（3-5 个工作日）→ `appId`（项目 ID）
     *   3. 在项目里生成**主播身份码** → `roomOwnerAuthCode`（绑定自己的直播间）
     *   4. ⚠️ **弹幕(DM)等消息类型要单独向 B站运营申请开通**，
     *      否则长连里根本不会推弹幕（表现是连上了但一条都收不到）
     */
    openLive: {
      enabled: false,
      accessKeyId: '',
      accessKeySecret: '',
      appId: '',
      roomOwnerAuthCode: '',
    },
  },

  // 本地曲库
  local: {
    /**
     * 匹配到歌词后，自动在歌曲文件旁边存一份（.lrc；有翻译时另写 .trans.lrc）。
 * 旧版 .karaoke.lrc（含逐字时间戳）**仍然读取**但不再写出 —— 逐字染色已下线。
     * 好处：下次播放完全不用联网，也不受网易云限流影响；歌搬走歌词跟着走。
     * 只在文件不存在时写入，绝不覆盖你自己放的歌词。设 false 可关闭。
     */
    autoSaveLyrics: true,
    dirs: [],              // 例如 ["D:/Music", "E:/Songs"]
    enabled: true,
  },

  // 点歌队列
  queue: {
    maxSize: 50,
    perUserMax: 2,
    cooldownMs: 60000,
    dedupeWindowMs: 1800000,
    /**
     * 是否允许**重复点同一首歌**。
     * false（默认）：同一首在 dedupeWindowMs 内只能点一次（防刷屏）
     * true：可以重复点（"这首我想再听一遍"的场合）
     */
    allowDuplicate: false,
    privilegedUids: [],    // 额外授权 UID
    /**
     * 弹幕切歌权限：
     *   ownOnly=true（默认）—— 观众只能切**自己点的那首**，别人的歌要主播在控制台切
     *   ownOnly=false        —— 房管/主播照旧，普通观众一律不能切
     */
    danmakuSkip: { ownOnly: true },
  },

  // 点歌指令词表（可按直播间习惯改）
  commands: {
    order: ['点歌', '点播', '来一首', '点一首'],
    skip: ['切歌', '跳过', '下一首', 'next'],
    remove: ['撤歌', '删除', '撤销'],
    mine: ['我的', '我的歌', '查询'],
    queue: ['队列', '歌单', '列表', 'queue'],
    lyricToggle: ['歌词'],
    volume: ['音量'],
  },

  // 黑名单 / 审核规则（按歌曲 ID / 标题关键词 / 歌手 / BV 号拦截）
  blacklist: {
    // 默认开启：没规则时开启也等于没有影响；但用户一旦加了规则，
    // 期望的就是"立刻生效"，而不是还要再去点一次开关。
    enabled: true,
    rules: [],   // [{id, type:'song'|'keyword'|'artist'|'bvid', value, note, addedAt}]
  },

  /**
   * 歌词：**「这首歌别自动匹配歌词了」名单**（2026-10-16）。
   *
   * 背景：B站视频 / 本地曲目没有自带歌词时，会拿歌名去网易云匹配
   * （`engine._matchNetease`）。标题相似就命中，于是会配错 —— 用户实测过
   * "配上了别的版本，前半段对得上、后半段文本完全不是这首歌"。
   * 这种情况**比没有歌词更糟**：画面上挂着一段不属于它的词。
   *
   * 所以控制台歌词条上放了「歌词配错 ✕」：点一下把这份歌词删掉
   * （磁盘缓存；本地曲连同名 `.lrc` / `.trans.lrc`），并把这首歌记进来 ——
   * 之后播放它**一个自动来源都不查**（原平台歌词 / B站字幕 / 按歌名匹配），
   * 直接显示"无歌词"。在「在线缓存」卡片里可以随时恢复。
   *
   * `banned: [{key, name, source, addedAt}]`
   *   key 与缓存键同源：`netease-<id>` / `bilibili-<bvid>-<cid>`；
   *   本地曲用 `local:<文件绝对路径（小写）>` —— 比歌名精确，同名文件是两首歌。
   */
  lyrics: {
    banned: [],
  },

  // 已导入的网易云歌单（持久化记录，便于一键重新入队）
  playlists: {
    imported: [], // [{id, name, cover, trackCount, importedAt, lastQueuedAt}]
  },

  /**
   * 网易云歌单 → 用户歌单的增量同步映射/基线（独立于旧的 playlists.imported）。
   * links["netease:<sourceId>"] = {
   *   source, sourceId, sourceName, targetPlaylistId,
   *   baseline: { ids:[dedupeKey...], items:{[key]:{name, artist}}, capturedAt } | null,
   *   mapping: { [key]: { entryId, addedAt, name, artist } },
   *   createdAt, updatedAt, lastAppliedAt
   * }
   * baseline 只在完整同步（未截断、无无法识别条目）时推进；mapping 指向本地条目。
   */
  playlistSync: {
    version: 1,
    links: {},
  },

  // 我的收藏（可当闲时歌单的音源）
  favorites: [], // [{song, addedAt}]

  /**
   * 已保存播放列表：**下播时**自动把"当前播放列表"整份存下来，
   * **开播时**它作为闲时歌单（当前队列空了就接着放）。这样一轮直播点过的歌
   * 天然留到下一场，不用手工整理。
   */
  savedPlaylist: [], // [{song, uid, uname, requestedAt}]

  // 播放行为
  playback: {
    /**
     * order      | 顺序播放：放完队列就停
     * repeat-all | 列表循环：队列空了把历史重新排一遍
     * repeat-one | 单曲循环：一直放当前这首
     * shuffle    | 随机播放：从队列里随机抽
     *
     * 注：本段历史上还放过 `volume` / `muted`（早期把"播放行为"和"播放器输出"混在一段）。
     * 那两个字段已统一到 `player` 段（那里才有 volume / deviceId），这里只留播放模式。
     * 老配置里残留的 playback.volume/muted 无人读取，可放心忽略。
     */
    mode: 'order',
  },

  /**
   * 直播闲时：没有点歌任务时自动播它，避免冷场。
   * all_collected = 全部已收录曲目；playlists = playlistIds 选中的用户歌单并集。
   * 旧版 { source, playlistId } 读入时迁移为 all_collected。
   */
  idle: {
    enabled: false,
    scope: 'all_collected',
    playlistIds: [],
    shuffle: true,
    /** 最近 N 首不重复（防止随机到刚放过的） */
    avoidRecent: 10,
  },

  /**
   * 在线媒体本地缓存：在线放过的歌落盘，下次直接读本地。
   * 首次播放仍走远端直链（不阻塞出声），后台下载。
   */
  cache: {
    enabled: true,
    maxMB: 2048,
    maxFileMB: 120,
    /**
     * 缓存根目录（歌曲音频、封面、歌词都在它下面）。
     * 留空 = `<程序目录>/data/cache` —— 跟着程序走，**绝不默认写系统盘**。
     * 想放到大盘上就填绝对路径，例如 "D:/NekoFM/cache"。
     */
    dir: '',
  },

  // 歌词叠加层
  overlay: {
    /**
     * 主题只剩两个（2026-09-26 用户定）：
     *   scroll = 单行滚动（纯原文 + 当前行高亮）
     *   dual   = 双语（双行 + 中文翻译）
     * 原来的 `karaoke`（逐字卡拉OK）与 `desktop`（桌面歌词风）已移除 —— 逐字染色
     * 功能本身已下线，当前行只用「高亮色 + 加粗 + 投影」区分。
     * 这里不做枚举校验：老配置里的历史值落到未知主题时，渲染层按 `data-theme`
     * 找不到对应样式即退化成基础样式，不会报错。
     */
    theme: 'scroll',
    fontSize: 42,
    /**
     * **单个字能缩到多小**（px）。长句优先保持一行，缩到这个字号还放不下就自动换行。
     *
     * 为什么要下限（2026-11-05 用户反馈）：只靠缩字号虽然能避免折行，
     * 但一句特别长时会把字缩到 8px 上下，直播画面里根本看不清 ——
     * 那不如保持可读字号、多占一行。
     *
     * 取 `min(这个值, fontSize)`：用户把字号本身设得比它还小时，不反过来强制放大。
     * 极端情况下换行后高度仍然超出，会继续往下缩（最后手段，正常歌词碰不到）。
     */
    minFontSize: 18,
    /**
     * **控制台底部歌词条自己的字号**（px）。与上面给直播画面用的 `fontSize` **完全独立**：
     * 两个显示位置各有各的用途，改一个不应该把另一个一起带跑（2026-11-05 用户反馈）。
     *
     * 默认 23 = 旧版 `round(42 * 0.55)`，保证升级后底部歌词条的观感不变。
     * 有效范围 10~24：歌词条高度固定 74/94px，再大就会把上一行/下一行挤出去。
     */
    stripFontSize: 23,
    /**
     * **控制台底部歌词条自己的外观**（2026-11-05 用户要求拆成独立一套）。
     *
     * 这些键只影响控制台里那块歌词条，和上面给直播画面用的 `fontFamily` /
     * `color` / `activeColor` / `strokeColor` / `strokeWidth` / `opacity`
     * **互不影响**：用户可能在控制台用大字、深色，在直播画面用另一套。
     *
     * 缺省值与 overlay 的默认值一致，所以老配置升级后观感不变；
     * 老配置没有这些键时，渲染层会先回退到对应的 overlay 键。
     */
    stripFontFamily: '"Microsoft YaHei UI", "Noto Sans SC", system-ui, sans-serif',
    stripColor: '#ffe9a8',
    stripActiveColor: '#ffd54a',
    stripStrokeColor: '#000000',
    stripStrokeWidth: 2.5,
    stripOpacity: 1,
    /**
     * **字号是否随浏览器源尺寸缩放**（默认 off，2026-09-26 按用户要求定）。
     *
     * off（默认）：**字号就是上面的 `fontSize`（固定 px）** ——
     *   适合"把浏览器源的框设成组件尺寸"的用法（用户的做法）：
     *   框 1280×90 + 字号 42 → 字幕正好填满，所见即所得，不用来回试。
     * on：按视口等比缩放（1080p 基准），给"源铺满整个画面"的用法
     *   （那种情况下希望不同分辨率下相对大小一致）。
     *
     * 历史：中间一度用过 `fitHeight`（字号 = 视口高÷行数，让字幕填满框）——
     * 那个方向是**反的**：框还大时字号会被算成几百像素（用户反馈"变成雷霆大字只显示几个"）。
     * 正确的关系是"**字号固定、框按组件尺寸设**"，所以撤掉了。
     */
    scaleFont: false,
    fontFamily: '"Microsoft YaHei UI", "Noto Sans SC", system-ui, sans-serif',
    color: '#ffe9a8',
    activeColor: '#ffd54a',
    strokeColor: '#000000',
    /**
     * 描边宽度：单位是"**字号 42px 时的等效像素**"。
     * 渲染时会按当前字号等比缩放，并夹在 `字号 × 9%` 以内 ——
     * 中文笔画密，描边太粗会把笔画之间的缝填死、整行糊成一团
     * （2026-09-26 实测：32px 字号配 6px 描边 = 18.8%，肉眼就是一团黑）。
     */
    strokeWidth: 2.5,
    opacity: 1,
    /**
     * 歌词底板不透明度（0 = 关闭）。
     * 垫一条半透明深色带 —— 对付文字融进背景（比如浅青高亮落在青蓝色画面上）
     * 最稳的办法；描边太粗中文会糊、换色只是换一种背景翻车。0.35~0.55 最常用。
     */
    backdrop: 0.75,
    /** 底板颜色。深色字配浅底（#ffffff），浅色字配深底（#000000） */
    backdropColor: '#000000',
    align: 'center',
    showTranslation: true,
    showRoma: false,
    // 每行还可能带翻译，上下各留 1 行就够；再多会在小窗口里溢出被裁
    // （用户反馈过"英文只显示下半边、后面还堆了一堆预告行"）
    linesBefore: 1,
    linesAfter: 1,
    offsetMs: 0,           // 全局歌词偏移微调
    showTrackCard: true,
    hideAfterIdleMs: 0,    // 0=不自动隐藏
    width: 1280,           // 叠加层页面逻辑尺寸（直播姬浏览器源用同尺寸最省心）
    height: 200,

    /**
     * 歌词**安全区**（px）：从画布四边往内缩，歌词只在这块区域里排。
     *
     * 为什么需要（2026-11-05 用户反馈）：直播姬的浏览器源往往只截取画面中的
     * 一块来当歌词条，而原来的左右内缩是**写死在 CSS 里的 48px**。一句长歌词
     * 放不下时会先折成两三行，整体高度于是冲出截取范围 —— 直播画面里就缺字。
     * 现在四边可调，0 = 顶格；长句保持单行，放不下就自动缩小字号（见 singleLine）。
     *
     * 默认值刻意等于旧 CSS 的 `padding: 12px 48px 16px`（上/右/下/左），
     * 所以老配置升级后画面**逐像素不变**。
     */
    insetTop: 12,
    insetRight: 48,
    insetBottom: 16,
    insetLeft: 48,
    /**
     * 长句**优先不换行**（默认开）。
     *
     * 开：先保持一行；宽度超过安全区时由 overlay.js 的 fitLyrics() 缩小字号，
     *     缩到 `minFontSize` 还放不下才自动换行（不会为了一行把字压到看不清）。
     * 关：恢复原来的 `pre-wrap`，长句一开始就在安全区内折行，再按高度缩字号。
     */
    singleLine: true,

    /**
     * 播放器信息栏（独立于歌词的展示模块）
     * 相当于"音乐播放器的信息展示栏"：封面 + 歌名 + 歌手 + 点歌者 + 进度条 + 下一首。
     */
    infoBar: {
      enabled: true,
      position: 'top-left',   // top-left | top-right | bottom-left | bottom-right | top-center | bottom-center
      theme: 'card',          // card（带底卡） | minimal（无底卡，仅文字）
      scale: 1,
      /**
       * 卡片宽度（px，固定值）。**不是最大宽度** —— 这里是"固定尺寸"，不是"跟着内容伸缩"。
       *
       * 2026-09-28 用户报障："不同歌播放时信息卡宽度不一样"。原因：`.info-bar` 是绝对定位
       * 的收缩盒，只有 `max-width`，于是宽度跟着内容（歌名长短、有没有点歌人/B站数据）跳。
       * 固定住宽度后，长歌名走跑马灯、其余行走省略号（本来就这么写的）。
       * 高度同理固定（见 overlay.css 里 `--ib-w` 与「下一首」占位那两处）。
       */
      width: 360,
      opacity: 1,
      showCover: true,
      showRequester: true,    // 显示"点歌：xxx"
      showSource: true,       // 显示 网易云 / 本地 / B站视频 角标
      showProgress: true,     // 进度条
      showTime: true,         // 当前时间 / 总时长
      showUpNext: true,       // 下一首预览
      showBiliStats: true,    // B站视频额外显示 UP主/播放量/弹幕数
      hideWhenIdle: true,     // 没在播时不显示
      accentColor: '#7ee7ff',
      coverSize: 64,
    },
  },

  player: {
    /**
     * 音量（0~1）与静音**会记忆**：改后写回这里，下次启动按这个恢复。
     * 历史上静音放在 `playback.muted`（"播放行为"段）且**改完不落盘**、
     * 音量则是只读不写 —— 所以两者都记不住（2026-09-26 修，统一到本段）。
     */
    volume: 1,
    muted: false,
    deviceId: '',          // setSinkId 的输出设备（VoiceMeeter 里选）
    deviceLabel: '',       // 设备名；deviceId 失效时按名字找回（见 engine.setDevice）
    prerollMs: 350,        // 歌词提前量，配合人耳延迟
    /**
     * 动态音量（2026-10-13）。
     *
     * 打开后由**播放核心窗**实时测输出电平（dBFS RMS），离 `targetDb` 超过死区
     * 才自动调增益 —— 死区/增益上限/快攻慢放的时间常数在 `src/shared/auto-gain.js`，
     * 那是唯一一份实现（控制台与播放核心窗用同一个文件）。
     *
     * 目标值的选取：流媒体平台普遍把节目归一化到 **-14 LUFS**（YouTube/Spotify），
     * 播客 -16 ~ -19，广播 -23。这里测的是 **RMS 而非 LUFS**（不做 K 加权/门限），
     * 对流行乐 RMS 通常比 LUFS 低 3~6 dB，所以 -16 dBFS 大致对应 -14 LUFS 的
     * 听感档位。要更响/更轻就改它（界面上的输入框，范围 -40 ~ 0）。
     */
    autoGain: { enabled: false, targetDb: -16 },
    /** 声音处理：EQ 默认关闭即直通；淡入淡出/响度默认开启，由播放核心和设置页共用归一规则。 */
    audioFx: {
      eq: { enabled: false, preset: 'flat', gains: [0, 0, 0, 0, 0] },
      fade: { enabled: true, inMs: 250, outMs: 180 },
      loudness: { enabled: true },
    },
  },
};

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 数据目录解析
 * ============
 * 默认**放在程序自己所在的目录下**（`<程序目录>/data`），而不是用户主目录。
 * 原因：这套东西是要整个丢在 T 盘跑的，配置、缓存、登录会话都应该跟着程序走，
 * 不能偷偷往 C 盘用户目录里写。
 *
 * 覆盖方式：环境变量 `NEKOFM_DATA`（指向任意目录）。
 */
const APP_ROOT = path.resolve(__dirname, '..', '..');

/**
 * 数据根目录（配置 / 缓存 / 封面 / 登录态 partition 全在它下面）。
 *
 * 定位是**绿色版**：数据就放在程序自己旁边，整个文件夹拷走就换机器可用。
 *   - 打包后 → **exe 同目录下的 `data/`**（所以别装到 Program Files 这类
 *     需要管理员权限的地方，那里写不进去）。
 *   - 开发时 → 源码根目录下的 `data/`。
 *   - `NEKOFM_DATA` 环境变量优先级最高：测试与自检**必须**走这条，
 *     否则会动到用户的真实缓存（见 PROGRESS 里"测试不许动用户数据"那节）。
 *
 * ⚠️ 这也是**不用 portable 单文件包**的原因：那种包运行时会把程序解压到临时目录，
 * `app.getPath('exe')` 指向的是临时目录 —— "exe 同目录"就失去意义了。
 */
function dataRoot() {
  if (process.env.NEKOFM_DATA) return process.env.NEKOFM_DATA;
  try {
    const { app } = require('electron');
    if (app && app.isPackaged) {
      return path.join(path.dirname(app.getPath('exe')), 'data');
    }
  } catch { /* headless（纯 Node）下没有 electron */ }
  return path.join(APP_ROOT, 'data');
}

function configPath() {
  const dir = dataRoot();
  return { dir, file: path.join(dir, 'config.json'), appRoot: APP_ROOT };
}

module.exports = { DEFAULT_CONFIG, deepMerge, configPath, APP_ROOT };
