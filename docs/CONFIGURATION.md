# 配置说明

## 配置文件在哪

```
<程序目录>/data/config.json
```

- 首次启动自动生成（内容 = `src/core/config.js` 里的 `DEFAULT_CONFIG`）
- 开发版就是仓库根下的 `data/config.json`
- 打包版是 **exe 同目录**的 `data/config.json`（绿色版，整个文件夹拷走即可换机）
- 想放别处：设环境变量 `NEKOFM_DATA=<目录>`（**测试与自检必须走这条**，否则会动到真实数据）

仓库里带了一份 [config.example.json](../config.example.json)，是从 `DEFAULT_CONFIG`
**自动生成**的（`npm run config:example`），可直接照抄。它已清空所有属于使用者自己的字段。

大多数项改完**重启生效**；叠加层与信息栏样式支持热改。

---

## 六段关键配置

### 1. 网易云（`netease`）

| 字段 | 说明 |
|---|---|
| `cookie` | 登录态。**不要手填** —— 控制台「网易云 → 登录」弹窗扫码后自动写入 |
| `level` | `standard` / `higher` / `exhigh` / `lossless` / `hires` |
| `encodeType` | `aac` / `mp3` |

**为什么必须登录**：未登录时网易云对 `fee=1`（会员曲）只返回 45 秒试听片段
（`freeTrialInfo: {start:0, end:45}`，实测 ffprobe 量得 45.024s）。本项目用
**eapi 原生扫码登录**拿自己的会员权益，不伪造浏览器、不绕过版权。

---

### 2. 酷狗（`kugou`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `timeout` | `8000` | 单次请求超时（毫秒） |
| `cookie` | `''` | 登录态（`token=…; userid=…`），扫码写入。**免费曲不需要它** |

**基线是免登录的免费曲**，登录只解决会员曲：

- 免登录取到的是 **128k mp3 全曲**（实测 `bitRate=128`、`accept-ranges: bytes`）；
- VIP 曲酷狗**直接不给 `url`**（`pay_type=3 / privilege=10 / error=需要付费`），
  界面会明确报「酷狗：需要付费」，**不会**给你一段试听片段冒充成功；
- 直链在 `sharefs.kugou.com`，带时间戳会过期 —— 播放时现取，落盘后就长期可用。

**酷狗登录（控制台右侧「酷狗登录（可选）」卡）**：扫码后把 `token`/`userid` 写进
`kugou.cookie`，取流时带上去。它**不影响免费曲**（未登录路径与实测通过时逐字节相同），
只为让「自己有酷狗会员」的账号有机会放会员曲。

> [未实测] 登录后会员曲能否真的放全曲：需要酷狗会员账号才能验。失败时文案会区分
> 「未登录」与「这个账号没有该曲的权益」，据此可以判断是没登录还是没买会员。
> 酷狗也没有免密的会员状态查询接口，所以界面只显示登没登录，不冒充「会员有效」。

> **曲库差异要自己心里有数**：酷狗没有部分热门歌手（如周杰伦）的版权。
> 搜「晴天」排在前面的会是翻唱 / Live / 改编版，歌手名在界面上照常显示，
> 看到不是原唱就换一首点。

---

### 3. 点歌用哪个曲库（`search`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `crossSource` | `true` | 没点名音源时，是否两个曲库都搜 |

**默认行为（`crossSource: true`）**：弹幕「点歌 晴天」、控制台下拉选「自动」时，
网易云和酷狗**并行搜**，然后按同一套规则挑一条：

1. 只有一边搜到 → 就用那一边；
2. 两边都有**同一首**（标题相同、忽略 `(Live)`/`(DJ版)` 这类版本标注）→ 走
   **有权益的源**，判据是"真确认有会员"而不是"登录了"：
   - 网易云看账号的 `vipType`；酷狗没有免密会员查询，只能拿一首确定要付费的
     样本曲试取流（拿得到地址 = 有会员）；
   - 一边有、一边没有 → 走有的那一边；两边都有 → 网易云（音质更高）；
   - 两边都判不出来（网络抖动 / 未登录）→ 退回按登录态：登录的优先，
     都没登走酷狗（未登录的网易云对会员曲只给 45 秒，那不算"有权益"）。
   探测结果缓存 10 分钟，登录/登出时立刻失效重判；
3. 两边是**不同的歌** → 关键词相似度高的上；打平时仍归到有权益的源。

**点名音源时不跨源**：`点歌 酷狗 晴天` 或下拉选「酷狗」，就只搜酷狗 ——
用户明确说了用谁，偷偷换源等于骗人。

**关掉它**（`"crossSource": false`）会退回旧行为：只搜 `netease.defaultSource`，
酷狗必须显式点名。代价是每次点歌少发一个搜索请求，适合网慢的环境。

> 跨源搜的两条结果**可能是同一首歌的不同版本**（原唱 vs 翻唱/改编）。
> 第 2 条规则只按"标题是不是同一个"判断，所以「晴天」在没登录网易云时
> 会优先给酷狗的翻唱（全曲）而不是网易云的 45 秒试听 —— 这个取舍是故意的：
> 直播里放 45 秒就停比放个翻唱更难看。界面上每条结果的来源标签
> `[网易云] [酷狗]` 会写清楚这次用的是哪个。

---

### 4. B站（`bilibili`）

#### 弹幕通道：二选一（`danmakuMode`）

这是本项目**最需要按自己环境选**的一项。两条通道的能力边界完全不同：

| 通道 | `danmakuMode` | 需要什么 | 能连哪个房间 |
|---|---|---|---|
| **官方直播开放平台** | `openlive` | **自己申请一整套开发者凭证**（见下） | **只能是自己**（由「主播身份码」绑定） |
| **系统浏览器通道** | `browser` | 本机装有 **Edge 或 Chrome** | 任意直播间（`roomId` 生效） |

> ⚠️ **`openlive` 模式必须自己申请凭证才能用。** 开放平台不是"填个开关就能连"的
> 公共接口 —— 它面向开发者，需要个人开发者认证 + 项目审核 + 主播身份码。
> 凭证没配全时程序**会自动回落到 `browser` 通道**并在界面提示，不会连不上，
> 但**不会**凭空获得开放平台能力。

> ⚠️ **`browser` 模式依赖本机浏览器。** 它靠拉起系统 **Edge**（没有则 **Chrome**）
> 开一个屏幕外窗口走 CDP 收弹幕 —— B站的弹幕 WebSocket 只认真实浏览器，
> Electron 与 Node 直连一律被拒（握手 101 后立刻 `1006`）。
> **机器上没装 Edge/Chrome 就用不了这条通道**（Windows 自带 Edge，通常不用管；
> Linux / macOS 需要自行安装 Chromium 系浏览器）。
> 这条通道也是**没有开放平台凭证时的兜底**，可以连别人的直播间。

#### `openLive`：开放平台凭证（**必须自行申请**）

四项都要在 [open-live.bilibili.com](https://open-live.bilibili.com) 后台办：

| 字段 | 怎么来 |
|---|---|
| `accessKeyId` / `accessKeySecret` | **个人开发者认证通过**后获得 |
| `appId` | 创建项目并**通过审核**（约 3~5 个工作日）后拿到项目 ID |
| `roomOwnerAuthCode` | 在项目里生成**主播身份码**（绑定你自己的直播间） |

填好这四项并把 `openLive.enabled` 设为 `true`，弹幕就优先走官方通道 ——
不依赖本机浏览器、不受网页端风控影响。

> ⚠️ **弹幕（DM）等消息类型要单独向 B站运营申请开通。**
> 这是最容易踩的坑：凭证齐了、长连也建立成功，但**一条弹幕都收不到**，
> 原因就是消息类型没开通。申请入口在开放平台后台（或联系对接的运营）。

> `appId` 在官方是 **int64**。本项目**原样按字符串保存**，只在能安全表示时才转数字 ——
> JS 的 Number 只有 53 位精度，直接 `Number()` 大 ID 会悄悄变值并报 `5002`。

#### 其它字段

| 字段 | 说明 |
|---|---|
| `roomId` | 直播间号（短号也行）。**只对 `browser` 通道有效**，`openlive` 下填什么都不生效 |
| `autoConnect` | **切到「直播中」时**自动连弹幕（不是在程序启动时 —— 弹幕只在直播状态开启时才接收；未直播时点歌用控制台的点歌框） |
| `replyInDanmaku` | 是否用弹幕回执（需登录态才能发弹幕，默认关） |
| `cookie` | B站登录态（整条 cookie 串）。**视频的 CC/AI 字幕必须要它** |

**为什么字幕要登录**：`/x/player/v2` 未登录时恒返回 `need_login_subtitle: true` +
空字幕列表（与视频本身有没有字幕无关），拿不到字幕就只能靠"标题匹配网易云"，
冷门曲基本匹配不到。控制台「弹幕点歌」卡片里点「登录 B站」扫码，或直接粘贴 SESSDATA。

---

### 5. 本地曲库（`local`）

| 字段 | 说明 |
|---|---|
| `dirs` | 曲库目录数组，例如 `["D:/Music", "E:/Songs"]`。也可用控制台「打开音乐文件夹…」写入 |
| `enabled` | 是否启用本地音乐 |
| `autoSaveLyrics` | 匹配到歌词后自动在歌曲文件旁写 `.lrc`（有翻译时另写 `.trans.lrc`）。旧版 `.karaoke.lrc` **仍然读取**但不再写出（逐字染色已下线）。**只在文件不存在时写入，绝不覆盖你自己放的歌词** |

---

### 6. 缓存与音源（`cache`）

| 字段 | 说明 |
|---|---|
| `enabled` | 在线放过的歌是否落盘 |
| `maxMB` | 缓存总量上限（LRU 淘汰），默认 2048 |
| `maxFileMB` | 单文件上限，默认 120 |
| `dir` | 缓存根目录。**留空 = `<程序目录>/data/cache`**，绝不默认写系统盘 |

规则：首次播放仍走远端直链（不为缓存多等一秒）；**45 秒试听片段绝不缓存**
（否则以后一直只能放那半首）。

---

## 其余段

| 段 | 作用 |
|---|---|
| `server` | 本地服务端口/地址，默认 `127.0.0.1:37821`。这里是首选端口，**被占用不会静默 +1**：0.8.2 起先释放自己的残留进程 / 处理系统保留段，救不回来时弹窗给出本次实际端口，由你选「用新端口继续」或退出；临时换的端口**不写回本文件**，换端口后要同步改直播姬里的两个浏览器源地址 |
| `queue` | 队列上限、每人上限、冷却、去重窗口、`danmakuSkip.ownOnly`（观众能否切自己的歌） |
| `commands` | 弹幕指令词表，按直播间习惯改（如把「点歌」改成「来一首」） |
| `blacklist` | 黑名单规则，四种粒度：`song` / `keyword` / `artist` / `bvid` |
| `playlists` | 已导入的网易云歌单记录 |
| `favorites` | 我的收藏（独立列表；不再是闲时音源选项） |
| `lyrics` | `banned`：被你判为「歌词配错」、**禁止再自动匹配**的曲目（见下） |
| `savedPlaylist` | **已收录曲目**的内部保存字段（保留旧字段名兼容）；歌曲完全相同的重复项只留首次。`idle.scope=all_collected` 时全部作为闲时曲池 |
| `userPlaylists` | 用户歌单数组，与已收录独立。每项 `{ id, name, description, theme, createdAt, updatedAt, songs: [{ entryId, addedAt, song }] }`；`song` 是完整快照，从 `savedPlaylist` 移除不级联，删除歌单不影响已收录或其他歌单。同名（忽略大小写与首尾空白）会被拒绝；同一歌单按 `dedupeKey` 去重保留首次，跨歌单可重复 |
| `playback` | 只有播放模式（`order` / `repeat-all` / `repeat-one` / `shuffle`） |
| `idle` | 直播闲时：`{ enabled, scope: 'all_collected' \| 'playlists', playlistIds, avoidRecent, shuffle }`。旧 `{ source, playlistId }` 读入时迁移为 `all_collected`；`playlistIds` 与 `scope` 无关地保留用户选择，已删除的歌单 id 自动清理。进入直播只打开 `enabled`，不覆盖目标；非直播手动点播不改这里。直播中手动播单曲 / 已收录 / 歌单按点歌入队，不写回本配置；队列播完回闲时池并按当前 `playback.mode` 继续，随机抽取遵守 `avoidRecent` |
| `overlay` | 叠加层样式：主题、字体/对齐、字号/最小字号、四边安全区、长句优先单行、颜色、描边、底板、行数、翻译/罗马音开关、信息栏；底部歌词条的独立外观见 `strip*` 键 |
| `player` | 输出设备（`deviceId` / `deviceLabel`，供 `setSinkId`）、音量 `volume` / 静音 `muted`、歌词提前量 `prerollMs`、动态音量 `autoGain`（`enabled` / `targetDb`）、声音处理 `audioFx`（`{ eq:{enabled,preset,gains[5]}, fade:{enabled,inMs,outMs}, loudness:{enabled} }`；预设 id：`flat / pop / rock / jazz / classical / bass / vocal / electronic / custom`；缺省按原声 / 淡入 250ms、淡出 180ms / 响度开处理，但只有曲目带真实标签才产生非零增益） |
| `demo` | 演练模式素材开关 |

**声音处理（`player.audioFx`）**：`{ eq:{enabled:false,preset:'flat',gains:[0,0,0,0,0]}, fade:{enabled:true,inMs:250,outMs:180}, loudness:{enabled:true} }`。EQ 预设 `flat / pop / rock / jazz / classical / bass / vocal / electronic / custom`，增益每段 −12…+12dB 步进 0.5；淡入淡出 0…3000ms；响度是静态增益（−15…+6dB，参考 −16 LUFS），只对带真实响度标签的本地曲生效，无标签/在线曲保持 0dB。控制台可从「设置 → 声音处理」或底栏音量旁常驻「EQ」快捷面板修改同一字段（`getConfig` / `setConfig`，约 700ms 防抖写入）；快捷面板支持开关、预设、拖动五段（自动切 `custom`）与恢复平直，完整设置入口保留淡入淡出/响度。播放核心约 2 秒内热读应用，不新增主进程命令。**预热/下一首预解析/双缓冲未实现**，不承诺样本级无缝。

**网易云歌单增量同步（`playlistSync`，仅命令接口，控制台暂无入口）**：`{ version:1, links:{ "netease:<sourceId>": { source, sourceId, sourceName, targetPlaylistId, baseline:{ids,items,capturedAt}|null, mapping:{[dedupeKey]:{entryId,addedAt,name,artist}}, createdAt, updatedAt, lastAppliedAt } } }`。`playlistSyncPreview` 只读、不写此字段；`playlistSyncApply` 成功后写入目标映射/基线与 `lastAppliedAt`。只追加新增完整快照，远端移除不删本地；拉取不完整时不报 removed、不推进基线。

**下载任务账本（仅命令接口，控制台暂无入口）**：位于缓存目录 `ledger/downloads.json`（**不写 config**），记录 `pending / ok / failed / interrupted` 四态，最多 2000 条；重启时遗留 `pending` 归为 `interrupted`，不宣称可续传。`listDownloads` 只读；`cleanupDownloadTasks` 默认只预览，需当前候选 `confirmToken` 才移除账本记录（默认只清 failed/interrupted，ok 须显式指定，pending 永不清），不会删磁盘上的音频或缓存残渣。`diagnoseLibrary` 的缓存段附带账本分组；账本损坏报 `LEDGER_CORRUPT`，不伪造空历史。

**本地元数据索引与诊断（诊断/清理仅命令接口，控制台暂无入口）**：`data/index/local-library.json` 是派生缓存，不属于配置；按规范化路径与 `size:mtimeMs` 复用，删除后会自动重建。`local.issues` 只读地暴露 ffprobe 缺失 / 探测失败 / 目录不可读等扫描问题。缓存与本地库诊断分别经命令 `diagnoseLibrary`（可选 `deep: true`，同步全量哈希，大曲库会阻塞主进程，默认 quick）与 `cleanupLibraryResidue`；清理默认 dry-run，只返回候选与 `confirmToken`，真正删除要同时传 `dryRun:false` 和与当前候选集一致的令牌。允许清理的只有 8 类派生残渣：`partialPart / corruptSidecar / orphanSidecar / orphanBin / corruptLyric / corruptIndex / corruptCover / orphanCover`；未知分类、缺失引用、孤儿音频与哈希不符条目不在自动清理白名单。

**`overlay` 里和歌词排版相关的键**：

| 字段 | 默认 | 说明 |
|---|---|---|
| `fontSize` | `42` | 直播叠加层的基准字号（px） |
| `minFontSize` | `18` | 长句缩字号的可读下限；有效值是 `min(minFontSize, fontSize)` |
| `insetLeft` / `insetRight` / `insetTop` / `insetBottom` | `48 / 48 / 12 / 16` | 安全区：从画布四边往内缩的像素，0 = 顶格；默认值与旧版固定内缩一致 |
| `singleLine` | `true` | 长句优先不换行；缩到 `minFontSize` 仍放不下才折行。关掉则一开始就折行 |
| `stripFontSize` | `23` | **控制台底部歌词条**自己的字号，与 `fontSize` 独立 |
| `stripFontFamily` / `stripColor` / `stripActiveColor` / `stripStrokeColor` / `stripStrokeWidth` / `stripOpacity` | 同叠加层默认值 | 底部歌词条自己的字体、正文色、当前句色、描边色/宽、透明度；与叠加层互不影响（对齐仍共用 `align`） |

> 历史上 `playback` 段放过 `volume` / `muted`，现已统一到 `player` 段；
> 老配置里残留的这两个字段无人读取，可放心忽略。

**`player.autoGain` 的两个字段**：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 动态音量开关（界面上是音量控件悬停面板里的那个开关） |
| `targetDb` | `-16` | 目标电平，单位 **dBFS**，范围 `-40 ~ 0`。调低 = 整体更安静 |

> 目标值在界面上可改（控制台底部播放器栏与「播放核心」窗口都能改），改完立刻写回这里。
> 动态音量**只在偏差超过 ±3 dB 时才动**，增益上限 ±12 dB、输出峰值不越过 −1 dBFS；
> 这些边界是刻意的默认值，暂时不做成配置项（改错了会把音量推到削波边缘）。

**`lyrics.banned`（「歌词配错」的名单）**：

| 字段 | 说明 |
|---|---|
| `key` | 曲目身份：网易云 `netease-<id>`、酷狗 `kugou-<FileHash>`、B站 `bilibili-<bvid>-<cid>`、本地曲 `local:<文件完整路径的小写>` |
| `name` / `source` / `addedAt` | 只给界面显示用（名字 / 来源 / 加入时间） |

> 由控制台歌词条上的「歌词配错 ✕」写入（「在线缓存」卡片里可逐条「恢复」或「全部恢复」）。
> 在名单里的曲目 `resolveLyrics` **一个自动来源都不查**（原平台歌词 / B站字幕 / 按歌名匹配），
> 直接显示"无歌词"；本地曲目的同名 `.lrc` / `.trans.lrc` 会一并删掉。**音频缓存不受影响。**
> 本地曲按**文件路径**记名（同名不同版本互不牵连），所以同一个文件改名或移走就是另一首歌了。

---

## 配置里**不要**提交到版本库的东西

`data/config.json` 里有你的网易云 cookie、B站 cookie、开放平台 `accessKeySecret`，
`data/electron/` 下有 Chromium 的 Cookies 库。仓库的 `.gitignore` 已把整个 `data/`
排除在外 —— 如果你 fork 后改动了目录结构，**务必自己再确认一遍**。
