# 架构说明

> 读完这份能建立起"改动该落在哪个文件"的地图。踩坑原因写在
> [README 第 2 节](../README.md#2-为什么是这样设计的踩过的坑)，这里只讲结构。

## 一句话

一个跑在本机的 Node 服务 + 一个隐藏的 Electron 窗口当播放器 + 若干网页界面。
**没有云端、没有数据库、没有运行时第三方依赖**（只用 Node 内置模块 + Electron）。

```
        B站弹幕                                   浏览器（直播姬 / 控制台）
           │                                                │
           ▼                                                │  HTTP / SSE
  ┌─────────────────┐                                       │
  │  弹幕通道（三选一）│                                      │
  │  openlive 官方   │                                       │
  │  browser 浏览器  │──► 指令解析 ──► 点歌队列               │
  │  直连（降级）    │                    │                  │
  └─────────────────┘                    ▼                  │
                                  音源解析（网易云 / 酷狗 / 本地 / B站）
                                         │                  │
                        ┌────────────────┴────────┐         │
                        ▼                         ▼         │
              隐藏窗口的 <audio>            歌词时间轴        │
              （唯一出声的地方）                  │          │
                        │                        └──► SSE ──┘
                        ▼
                 setSinkId 输出设备（音频路由由使用者自己接）
```

---

## 目录与职责

```
src/
  shared/                ★ 主进程与渲染层共用（同一份实现，两边行为天然一致）
    lyric-sync.js        歌词定位（findLine / 插值）
    auto-gain.js         动态音量的决策数学（只算"这次增益定多少"，不出声）
    volume-dial.js       竖刻度音量控件（控制台底栏与播放核心窗共用）

  core/                  ★ 纯 Node，不依赖 Electron —— 可单测、可 headless
    config.js            DEFAULT_CONFIG + dataRoot()/configPath()（决定数据放哪）
    queue.js             点歌队列（去重窗口 / 每人上限 / 冷却 / 权限 / force 回填）
    blacklist.js         黑名单（song / keyword / artist / bvid 四种粒度）
    commands.js          弹幕文本 → 指令对象（纯函数，词表来自 config.commands）
    demo.js              演练模式素材（假曲目 + 假歌词时间轴）
    text-file.js         编码探测读取（歌词/名单文件可能是 GBK）
    overlay-window.js    叠加层窗口几何（拉边改大小的纯函数，有单测）
    lyrics/lrc.js        LRC / 增强型 LRC / 网易云 yrc → 统一 timeline
    netease/
      client.js          网易云客户端（**限流熔断与退避在这里**）
      weapi.js           weapi / eapi 加密（登录与取流用 eapi）
    bilibili/
      wbi.js             WBI 签名（签名后免登录拿弹幕 token）
      danmaku.js         Node 直连弹幕通道（最后的降级，B站风控基本会拒）
      mini-ws.js         极简 WebSocket 客户端（直连通道用，不引依赖）
      open-live.js       官方直播开放平台长连（有凭证时最稳）
      browser-channel.js 系统 Edge/Chrome + CDP 弹幕通道
      browser.js         B站登录窗（只为取 cookie，不拿它发 API）
      api.js             B站 HTTP 接口（视频信息 / 字幕 / 搜索 / 播放地址）

  main/                  ★ Electron 主进程
    index.js             窗口 / 托盘 / 菜单 / 权限 / userData 落点 / 冒烟自检
    engine.js            ★ 播放引擎 —— 最大文件，核心逻辑都在这
    cache.js             MediaCache：音频 + 歌词 + 封面缓存 + 集中索引
    commands.js          /api/command 的指令分发（HTTP → Engine）
    logbus.js            运行日志总线（五级 + 分类 + 环形缓冲 + 落盘）
    server.js            本地 HTTP + SSE 服务、/stream/* 代理
    port-guard.js        绑定失败自救：清理残留进程 / 系统保留段诊断
    user-playlists.js    用户歌单纯逻辑（排序 / 去重 / 复制合并 / M3U）
    playlist-sync.js     网易云歌单增量对比与令牌应用
    download-ledger.js   缓存下载任务账本（四态）
    library-diagnostics.js 缓存 / 本地库只读诊断与残渣清理候选
    selftest.js          测试中心（检查项数量见下方「测试分层」）
    sources/
      local.js           本地曲库（递归扫描 / ffprobe 元数据 / 旁车歌词 / 白名单）
      netease-browser.js 借 Electron 登录态会话取直链（"浏览器急兑"）

  renderer/              ★ 全是普通网页，不依赖打包器
    control.html         控制台：/console 唯一页面与卡片 DOM（旧版面已移除）
    overlay.html         直播姬用的透明歌词叠加层
    player.html          隐藏窗口里的 <audio> 本体
    logs.html            运行日志 / 状态窗口（独立窗口，不进主控制台）
    assets/*.js|css      对应界面的脚本与样式（control.js 是控制台主逻辑）
    assets/ui/           控制台「面」模块：shell.js（统一外壳）+ face-*.js（各功能面）
                         + audio-fx*.js（声音处理界面）+ curation*.{js,css}（已收录 / 歌单）
                         + lit.js（lit-html 加载器）
    assets/vendor/       vendored lit-html 3.3.3（BSD-3，同源加载 —— CSP 禁 CDN）
```

规模：`src/` 约 29.8k 行 JS（不含 vendor 约 51 个文件），最大单文件 `src/main/engine.js`（约 5.3k 行），
其次 `src/renderer/assets/control.js`（约 2.1k 行）；这些数字只用于量级参考。

---

## 控制台：统一暗色外壳（旧版面已移除）

控制台只有一个入口：`/console`（`src/renderer/control.html`）。旧版单列分页、`/` 旧界面、
「旧版界面」入口、`NEKOFM_CONTROL_PAGE` 分叉及其 v1 DOM/CSS/JS 已全部删除；访问 `/` 会
302 到 `/console` 并保留查询串，Electron 控制窗口恒定加载 `/console`。

- **外壳**：`assets/ui/shell.js` 建左侧导航与主舞台，并按 `FACES` 把卡片分到
  七个面：直播台 / 已收录曲目 / 曲库管理 / 歌单 / 叠加层 / 审核诊断 / 设置（设置钉底部）。
  **`#v2rail` 队列右栏已退役**（清空并 `hidden`），`#v2wrap` 恒为「导航 + 主列」两列
  `156px minmax(0,1fr)`，`≤1180px` 导航收窄为 `72px`；队列卡由 `shell.js` 的「当前播放列表 / 队列」
  前缀分支追加到直播台主列，卡片内 `ul.q` 仍独立滚动。直播台用 grid 排布：第一行左侧是
  `.v2-hero` 页头（面包屑 / 标题 / 副标题），右侧是 `#liveCard` 直播状态卡（占原页头右侧空白）；
  其下「当前播放列表」「点歌 / 检索」两张整行卡片按此顺序纵向排布，不再左右并排。其余原生面
  为全宽单列流，标题、主操作、卡片栅格由 `shell.css` 按 `:has()` 归位；已收录与歌单使用各自的整页面板。
  `collection` 与 `playlists` 是 `mount:true` 的整页新面，分别挂到 `#v2mount-collection`
  与 `#v2mount-playlists`，不占用旧卡片前缀表；其他卡片仍按 h2 前缀归一。面记住在
  `localStorage.nekofm.face`，失效值回落到直播台。
- **外观**：控制台固定暗色，不再提供明暗切换；启动时清掉旧 `nekofm.theme` 偏好键，避免残留误导排查。
  外壳与内容共用深色底、卡片和控件体系；已收录与歌单的 `curation.css` 只保留暗色调色板。
  歌单的 `theme` 字段仍是单张歌单的主题色选择，与旧界面明暗主题无关。
- **已收录曲目**：`assets/ui/face-collection.js` + `curation.css` + `curation-kit.js`。
  数据来自 `listSaved`（`config.savedPlaylist`），保留原始 1 起下标供 `playSaved({from})`
  与移出使用；统计、搜索、来源/缓存筛选、排序、网格/列表视图都只在渲染层做视图变换，不改配置。
  右键「保存到已收录曲目」是唯一保存动作；详情抽屉内的单曲/批量动作复用原有命令。
  已收录页另有「批量选择」模式：`S.selection.ids` 按原始下标保存选择，跨搜索、筛选、排序与网格/列表切换保留；
  点选与全选只切换卡片/行的选中类与计数，不重建结果区或重新加载封面。加入歌单复用现有 `openPicker`（`songs` 为选中的歌曲快照），
  已有歌单与新建歌单两条路径最终都走 `addToPlaylist` 去重；完成或退出后清空选择。详情抽屉采用不透明深色渐变面板与半透明遮罩，不使用实时背景模糊。
  已收录页为固定头部 + 独立滚动结果区：标题、统计、筛选工具条、结果计数与批量操作条是 `.nkc-page` 的不可收缩子项，
  只有 `.nkc-results`（曲目网格 / 列表与页脚来源、危险操作）设置 `min-height:0` 并内部滚动，`#v2mount-collection` 不外滚；
  `max-width:860px` 或 `max-height:620px` 时恢复外层滚动，避免固定区挤掉曲目可视高度。
- **历史封面纠正**：网易云收藏里的朴素 `p1..4.music.126.net/<数字>/<数字>.jpg` 地址已失效，且哈希反推会命中无关占位图。
  `engine.repairLegacyNeteaseCovers()` 启动时按歌曲 ID 向网易云查询真实封面并缓存到内存映射，`coverUrlFor` 优先返回该地址；
  不把上游地址持久化写回配置，离线或查询失败时显示占位图，不显示修复前的错图。
- **歌单**：`assets/ui/face-playlists.js` 管多歌单总览、详情、创建/重命名/描述/主题色、从已收录
  添加（去重）、批量移除/移动/复制、拖拽与键盘手动排序、自动排序立即保存、复制/合并、M3U
  导入导出，以及「直播闲时播放」设置。内部仍用保存接口名 saved/savedPlaylist，用户可见措辞统一为
  「收录 / 已收录 / 已收录曲目」。

### 已收录与歌单的数据边界

- `config.savedPlaylist` 是**已收录曲目**；`config.userPlaylists` 是独立的**用户歌单**：
  `{ id, name, description, theme, createdAt, updatedAt, songs: [{ entryId, addedAt, song }] }`。
  歌单条目保存完整 `song` 深拷贝，从已收录移除不会级联删除，删除歌单也不影响已收录或其他歌单。
  同一歌单按 `dedupeKeyOf(song)` 去重保留首次，跨歌单允许重复；写操作由主进程校验后落盘。
- 逻辑在纯 Node 模块 `src/main/user-playlists.js`，engine 暴露 list/create/update/delete、
  add/remove/reorder/sort/copy/merge/move、M3U 导入导出与 playPlaylist/queuePlaylist；命令层经
  `src/main/commands.js` 接线，写成功才 `saveConfig`。孤儿缓存清理的保留集合包含已收录、收藏、
  当前播放**和用户歌单快照**，不能把只存在于歌单里的在线曲缓存误删。
- M3U 导入第一版只还原**本机绝对路径音频**；远端曲条目导出为 `#NEKOFM` 注释以便说明来源，
  再导入时跳过远端条目并在返回的 `skipped` 中如实报告，不伪造在线曲。导入只解析文本并写歌单快照，
  不读取目标音频文件、不联网抓取、不执行内容。**导入边界**：前端 `face-playlists.js` 在 `await f.text()`
  之前按 `IMPORT_MAX_BYTES = 2 * 1024 * 1024` 预检 `file.size`；`user-playlists.js` 用
  `Buffer.byteLength(content,'utf8') > MAX_M3U_BYTES` 复验字节数（防中文 / emoji 绕过字符上限），
  最多 `MAX_M3U_ENTRIES = 5000` 条；`parseExtinf` 把歌名 / 歌手截到 `MAX_M3U_TITLE = 200` /
  `MAX_M3U_ARTIST = 120` 码点，`#PLAYLIST` 名截到 `MAX_NAME = 60` 码点，规范化后路径超过
  `MAX_M3U_PATH = 1024` 字符的条目直接跳过（不截断路径）；路径仍必须通过 Windows 绝对路径 /
  `file://` 校验并按 `pathKey` 去重。M3U 跨来源不回写；
  0.9.0 的增量同步只支持网易云源歌单 → 用户歌单的同源增量（见下），不做跨来源 Diff 或后台定时同步。

### `/api/command` 请求边界

- `src/main/server.js` 的 `MAX_COMMAND_BYTES = 8 * 1024 * 1024`。`_readBody` 用 Buffer 分块累计原始字节，
  `Content-Length` 已超限时 `req.resume()` 排空并立即返回 413；分块累计超限时清空缓冲、置 `tooLarge`、
  继续丢弃后续块并返回 413，不再把超限内容留在内存里。未超限时整块 `Buffer.concat(...).toString('utf8')`
  再 `JSON.parse`，多字节 UTF-8 跨块不会被截坏；空体 `{}`、坏 JSON 400、非对象 / 数组 400，
  `error` / `aborted` 也立即结束，Promise 不悬挂。
- `_command` 依次校验：`Host` 必须匹配回环名（`127.0.0.1` / `127.0.0.2` / `localhost` / `[::1]` 可带端口），
  否则 403（防 DNS rebinding）；存在 `Origin` 时必须是 `http:` 且 `URL.host` 与 `Host` 相同，否则 403；
  `Content-Type` 去掉参数后必须是 `application/json`，否则 415（阻断跨站表单 / `text/plain` 简单请求）。
  Node CLI / 自检等不带 `Origin` 的本机调用照常。`_json` 的 `Access-Control-Allow-Origin: *` 未改，
  但跨站带自定义 JSON 头的请求仍需预检，而上述校验会把跨站 `Origin` 拒在 403。

### 待播放列表、播放模式与直播 / 非直播点歌（0.9.2）

- **配置与闲时池**：`config.idle` 仍为 `{ enabled, scope: 'all_collected' | 'playlists', playlistIds: [], avoidRecent, shuffle }`；旧 `{ source, playlistId }` 读入时迁移为 `all_collected`。「全部已收录曲目」= `savedPlaylist`，「指定歌单」= 按 `playlistIds` 顺序做并集并按 `dedupeKey` 首次去重。进入直播只把 `idle.enabled` 置真，不覆盖目标；目标为空按空池处理并警告，不回退到全部已收录。歌单增删改 / 排序后序列签名失效，下一首起按最新歌单生效；删除歌单会清理配置引用（仅指定歌单范围）。
- **播放模式的统一语义**：`engine.next()` 先把 `queue.next(idleMode)` 作为点歌队列的唯一出口——`order` 取队首、`shuffle` 从剩余队列随机抽一项不放回、`repeat-one` 在当前曲为队列 / 闲时 / 手动曲且非 `force` 时原地重载当前曲并直接返回（队列不动，`force` 才真换曲）、`repeat-all` 保持队列清空后由历史回填。手动歌单（`_nextManualTrack`）与直播闲时（`_nextLiveIdleTrack`）：顺序 / 列表循环按来源原顺序，随机每次下一首实时从可播池抽取并用 `recentPlayed` 避开 `avoidRecent` 首（候选不足才逐级放宽），单曲循环停当前。直播闲时展示固定为来源顺序全量范围，`_idleDrawn` 只作上一首回退栈，不泄露内部随机顺序。
- **待播放数据流**：`_pendingSnapshot(limit)` 按三种来源产出 `state.pending`：`kind:'queue'`（`playingFromQueue` 或队列非空，复用 `_queueSnapshot`，可带 `resume` 提示回哪首）、`kind:'manual'`（非直播播已收录 / 歌单：`_manualPool` 经黑名单过滤后的**完整静态播放范围**，当前曲 `playing` 标出，`staticRange:true`，已播保留）、`kind:'idle'`（闲时池 `_idlePoolTracksNow` 的来源原顺序全量，当前曲标出，`staticRange:true`，已播保留）。10Hz 状态只带前 8 条与 `rev`；`face-live.js` 见 `rev` 变化调 `listPending` 拉完整列表，避免长列表被 8 条快照截短、滚动位置被浏览器夹回顶部。`listPending` / `playPending({key})` / `removePending({key})` 已在 `commands.js` 接线；移出只记会话内隐藏集合，不改源配置，直播 idle 由池重建找回。
- **直播中手动播放入队**：`_enqueueManualLive({kind,id,from,fromGiven})` 把已收录单曲（只一首）/ 已收录全部 / 整张歌单（`from` 起回绕补全）加入点歌队列；`_manualPlaybackGuard` 恒放行仅为兼容旧调用方。入队复用队列的播放中 / 待播去重与黑名单闸门，全部跳过返回失败原因；正在播 `playingFromQueue` 时只排队不打断；否则 `_preemptForOrder` 先 `_suspendLocalPlayback()` 记下非直播现场再切到点歌队列，空闲则直接起播。直播中 Q 队列播完只允许接回 `sus.kind==='idle'` 的挂起现场（原闲时曲与秒数），点歌前的手动歌单 / 已收录现场丢弃并转入闲时歌单。
- **非直播点歌现场恢复**：`_preemptForOrder` 在 `!streaming` 时调用 `_suspendLocalPlayback()`，保存来源 `src`、实际行走序列 / 游标、被打断曲目与 `position`；`next()` 在队列无待播项时消费一次 `_suspended`，`_resumeSuspended()` 优先回原顺序里的同一首带 `resumeAt` 重新 `load`；来源列表或模式改变则按新列表定位到下一首可播曲继续，失效则走原流程。主动另播其它本地来源会清除旧现场。非直播 idle / 手动随机有 `_pendingSavedEntry` 入口逻辑处理跨来源接管。
- **记账、状态与封面修复**：队列曲在真正被切走前由 `_rememberHistory(wasIdle)` 记入「已播放」；闲时 / 手动歌单曲只进 `recentPlayed`，`_pendingSavedEntry` 首曲与原地重播不重复记。`state.pending` 额外含 `repeatOne`；播放器 load / state 增加 `resumeAt` 与 `vacant`（无在播、无待播、无挂起现场时禁用上一首 / 下一首，播放 / 暂停从已收录等概率随机起播，直播中转为点歌入队）。封面侧 `coverUrlFor` 解旧 `/stream/img?url=` 嵌套再按当前 `serverBase` 重建，网易云旧坏封面映射落盘只补缺项；`control.js` 仅在封面地址变化时赋 `src` 并在 load / error 清状态。

### 手动配词与多语言译文（0.9.3）

- **输入协议**：`engine.lyricBind` 接受 `files: [{ name, text }]`（旧 `text` / `filename` / `tlyric` / `transFilename` 仍兼容，`commands.js` 转发 `files`）。`control.js` 的文件选择设置 `multiple`，读入全部选中文件（`decodeLrcBytes` 解码后）一次提交。
- **主歌词 / 译文拆分**：`isTransName` 取去路径、去最后扩展名后的文件名，匹配 `/[._\-\s]trans(?:lation)?$/i` 判为译文（对应本地旁车 `<base>.trans.lrc`）；其余为主歌词。单选时任何文件都按主歌词处理，保持旧行为；多选时仅接受「一份主歌词 + 最多一份译文」，否则返回明确错误。
- **解析与校验**：主歌词与译文都先经 `coerceLyricText` 归一（LRC / SRT / 区间导出文本）再交给 `buildTimeline({ lrc, tlyric })`，译文按时间戳（±0.35 秒容差）并入 `timeline.lines[].trans`。只选译文、多份主歌词或多份译文、主/译文为空、译文无带时间轴行、译文与主歌词零匹配都会在写入前失败。写入前先校验、后落盘：本地 `local.saveLyrics(..., { enabled: true, overwrite: true })` 写 `<base>.lrc` 与 `<base>.trans.lrc`（旧文件备份逻辑不变），在线 `cache.putLyrics(k, timeline, { name, source: 'manual' })`；返回值与成功提示带 `transLines`，正在播的曲目立即换用新时间轴并解除该曲自动匹配禁令。

### 声音处理链（VoiceFox 借鉴）

- `assets/ui/audio-fx.js` 是纯规则：5 段均衡器（lowshelf 80Hz / peaking 250Hz、1kHz、4kHz / highshelf 12kHz，增益 ±12dB 步进 0.5dB）、淡入淡出（0–3000ms，默认淡入 250 / 淡出 180）与静态响度归一化（只读曲目真实 ReplayGain/LUFS 标签，目标参考 −16 LUFS，增益限制 −15…+6dB 并做峰值保护；无标签保持 0dB）。`normalizeAudioFx` 把任意输入收敛成合法配置；`TokenGuard` 让旧淡出令牌失效后不能再改新曲增益。
- `player.js` 在播放核心窗把 Web Audio 链接成 `source → analyser` 与 `agcGain → EQ×5 → loudGain → fadeGain → volGain → muteGain → destination`；EQ 在 AGC 之后，响度与淡入淡出都是独立 GainNode，不写音量/静音/动态音量读数。新曲/抢占立即换源再淡入，淡出只用于暂停。配置存 `config.player.audioFx`，控制台「设置 → 声音处理」与底栏音量旁的常驻「EQ」快捷面板（`audio-fx-ui.js` 动态创建 `#eqQuickPanel`，两个入口共用同一份 `S.cfg/update/doSave`）经 `setConfig` 防抖写入，播放核心约 2 秒轮询并幂等热应用，不打断播放。**预热 / 下一首 URL 预解析 / 双缓冲未实现**；当前是单 audio 链的快速换源+淡入，不是样本级无缝，也不是跨曲听感强制统一；听感需真人手动验收。

### 控制台提示与缓存开关

- `shell.js` 的 `__nekofmShowToast(ok, text)` 是 v2 唯一可见提示出口：`body#nkToasts`（`aria-live="polite"`，最多 4 条，成功约 3.6 秒、失败约 5.2 秒），位置在底栏上方（`bottom:190px`）不遮播放控件。`curation-kit.js` 的新页 toast 与 `face-library.js` 经 `__nekofmToast` 汇入；`control.js` 的 `log` 除写旧隐藏 `#log` 外也送可见提示，所以旧按钮不会只写日志像没反应。
- `control.js` 的 `clientLog` 只写主进程日志，不经 `engine.notify` 回灌 `state.notices`；一次动作只由统一可见出口提示一次。`cache.setEnabled(on)` 同步使 `stats()` 摘要缓存失效；曲库管理开关防重入，保存请求期间禁用，按返回的真实配置回写 checkbox，失败回滚并提示。

### 队列渲染与第三方注音扩展共存（0.9.1）

- `assets/ui/face-live.js` 的 `paintQueueLit()` 仍用 lit-html 增量 patch 列表结构（行、按钮、选中态），但 `.nm` / `.by` 文本单元格在模板里留空：`render()` 之后按 `texts` 顺序整格写入 `textContent`，并用 `el.__queueText` 记住上次写入的期望值，只在期望值变化时重写。
- 原因：日语注音类扩展（如 AdGuard 用户脚本「片假名终结者」）会把带片假名的文本节点替换成 `<ruby>…<rt></rt></ruby>` 等兄弟节点；lit-html 的文本绑定只更新它最初创建的单一文本节点，被拆出的旧内容会留在新标题之后，在交替「下一首 / 上一首」时累积。整格重写不依赖节点身份；比较依据是期望值而不是 DOM 的 `textContent`，因为扩展改写后歌名文本本身仍等于期望值，若每帧重写会抹掉它生成的注音。`.idx` 序号与静态标记不受影响，非 lit 的渲染路径每次重建列表，不需要改。

### 增量同步与下载账本（VoiceFox 借鉴）

- `src/main/playlist-sync.js`：`playlistSyncPreview` 只读拉取网易云源歌单并与目标用户歌单对比，返回 added/existing/removed/unmatched/invalidRemote、映射与 `confirmToken`，不建目标不落盘不推基线。`playlistSyncApply` 必须持令牌并重新拉取重算，源或目标变化返回 `PLAN_CHANGED`；只追加新增完整快照并去重，不覆盖本地条目、远端移除不删本地。截断或缺 ID 视为不完整，不报告 removed、不推进基线。链接与基线在 `config.playlistSync.links`；首次同名目标复用、显式换目标重新绑定；写入失败回滚。仅支持网易云歌单，不做后台定时同步或跨进程锁。
- `src/main/download-ledger.js` + `cache.js`：下载任务历史在缓存目录 `ledger/downloads.json`（不写 config），四态 `pending/ok/failed/interrupted`，最多 2000 条；启动将遗留 pending 标为 interrupted。`listDownloads` 只读，`cleanupDownloadTasks` 预览拿令牌后只清账本记录（不碰音频/残渣，pending 不可清，ok 须显式），与 `cleanupLibraryResidue` 令牌不通用。`diagnoseLibrary` 汇总账本分组，损坏报 `LEDGER_CORRUPT`。

---

## 几条贯穿全局的设计口径

### 播放本体是"隐藏窗口里的 `<audio>`"

不是 Node 侧的音频库。原因很实际：`<audio>` 支持 `setSinkId()`，
能把音乐单独送到虚拟声卡（VoiceMeeter / VB-Cable）的某个通道 ——
**这是实现"游戏声与音乐声分开"的唯一正规途径**
（虚拟声卡是什么、为什么直播场景需要它：见 [README 第 3 节](../README.md#音频为什么这里要用-voicemeeter)）。

推论：**关闭这个窗口不等于停止播放**，关闭 = 隐藏（销毁会导致音频消失）。

**这个 `<audio>` 外面套了一层 Web Audio 图**（2026-10-13 加动态音量时引入，0.9.0 加入声音处理节点）：
`createMediaElementSource` 之后分成两路 —— 一路接 `AnalyserNode` 量电平（量的是**加增益之前**
的源电平，否则增益一动、测量跟着动，成自我循环），另一路依次经
**动态音量 `agcGain` → 五段 EQ（`BiquadFilter` × 5） → 静态响度 `loudGain` → 淡入淡出 `fadeGain`
→ 用户音量 `volGain` → 静音 `muteGain`** 到输出（各节点规则见「声音处理链」）。三条由此而来的约束：

- **`element.volume` 恒定钉在 1，用户音量由图里的增益节点施加**：`element.volume` 作用在
  **音频图之前**（实测：`element.volume=0.1` 时分析器量到的电平比 1.0 时低 20 dB），
  拿它当音量条就等于把"音量拉低"伪装成"音源太轻"，动态音量会一路补到上限。
  把音量放到分析器**之后**，动态音量就只管把音源拉到目标，二者互不打架。
- **输出设备改由 `AudioContext.setSinkId()` 决定**：一旦建图，`audio.setSinkId()` 不再生效
  （`player.js` 里是"有图走 ctx、没图退回 element"的写法）。默认设备要传**空串**，
  传 `'default'` 会抛 `NotFoundError`。
- **跨源音频必须带 `crossorigin="anonymous"`**：不加这个属性，Chromium 会让 `MediaElementSource`
  输出全零（控制台报 `outputs zeroes due to CORS access restrictions`）—— 即"图建起来了、界面一切正常，
  但没有声音"。网易云 CDN 带 `Access-Control-Allow-Origin: *`，所以这条能成立。
- **AGC 的决策与 Web Audio 无关**：`src/shared/auto-gain.js` 只算"这次增益定多少"，
  播放核心负责喂测量值、把结果设给 GainNode。这样数学部分能在 Node 里直接对拍（`tools/agc.check.js`）。
  界面上那个竖刻度音量控件是另一个共享模块 `src/shared/volume-dial.js`
  （控制台底部播放器栏与「播放核心」窗口共用同一份实现与同一套行为）。

### 时基只有一个：`<audio>.currentTime`

歌词同步不依赖 Windows SMTC 之类的系统媒体会话 —— 很多播放器只在播放/暂停时
推送时间轴，长播必然漂移。链路是：播放器 10Hz 上报 → SSE 广播 → 叠加层用
`requestAnimationFrame` 插值补间。

不过播放核心（`src/renderer/assets/player.js`）会向系统媒体会话发布元数据并
注册动作处理器，供 Smooth 等读取 Windows SMTC 的任务栏工具显示与控制：

- 收到 `state` 广播时，把 `nowPlaying` 的 `name` / `artistText` / `album` /
  `cover` 写入 `navigator.mediaSession.metadata`（按内容去重，10Hz 广播不会
  反复重建）。封面沿用引擎的 `coverUrlFor`：网易云为远端直链，B站与本地为
  同源代理地址。
- 启动时注册 `previoustrack` / `nexttrack`：分别向 `/api/command` 发送
  `prev` / `skip`，复用引擎既有切歌链路（与界面按钮完全相同）。不注册这两个
  处理器时 Chromium 不会把切歌按钮开放给 SMTC。
- 注册 `seekto` / `seekbackward` / `seekforward`：直接写
  `<audio>.currentTime`（按 `duration` 夹取，直播流 `Infinity` 只做下限保护），
  随后 5Hz 进度上报会把新位置同步回引擎。
- `play` / `pause` 仍交给 Chromium 按 `<audio>` 元素默认处理（元素事件本来就会
  上报引擎），不重复接管。系统媒体会话没有应用音量接口，音量仍走应用内 /
  系统混音器。

歌词与进度链路不受影响。

`src/shared/lyric-sync.js` 被主进程与渲染层**共用**，就是为了保证两边算出的
"当前该显示哪一行/哪个字"完全一致。

### 状态推送用 SSE，且**歌词要重复发**

叠加层（直播姬浏览器源）可能在任何时刻加载或刷新，所以 SSE **建连时必须补发
当前歌词**。只在"歌词变化时"推送的话，晚接入的叠加层会一直空白。

### 数据目录跟着程序走

`config.js` 的 `dataRoot()`：打包版 = exe 同目录 `data/`，开发版 = 源码根 `data/`，
`NEKOFM_DATA` 环境变量优先级最高。

Electron 默认写 `%APPDATA%`，本项目在启动时用 `app.setPath('userData', ...)`
改到 `data/electron/` —— 否则"整个文件夹丢在别的盘"就不成立。

> **测试与自检必须设 `NEKOFM_DATA` 指向临时目录。** 这是硬规矩：
> 曾经因为自检直接跑在真实数据目录上，把使用者的缓存清空了。

### 缓存子系统只有一份

音频、歌词、封面共用同一个 `MediaCache`（同一目录、同一份统计、同一个「清空」）。
启动**不逐条扫盘** —— 目录里有一份集中索引 `index.json`，启动只读它；
边车 `.json` 仍是真相源，索引与磁盘对不上时自动回落逐条扫描并重建。

命中缓存的曲目 = **零网络请求**。

**落盘的准入判据是"字节"，不是"声明"**：上游 CDN 会把完整的 MP4 标成 `application/json`
（实测见 README「踩过的坑」32），所以 `put()` 只把 `content-type` 当参考 ——
先按魔数嗅探第一个数据块，认得出媒体格式就一定收下；声明是媒体、正文却像 JSON/HTML 的才拒。
另外两条闸门：**`content-range` 不是全长就拒**（半截文件会伪装成完整缓存，播到一半断），
以及**小于 4KB 视为错误页**。写入一律先落 `.part` 再 `renameSync` 原子替换，
所以任何时刻盘上的 `.bin` 都是完整文件。

### 歌词"配错了"是一等状态

`resolveLyrics()` 的**第一步**（在预载缓存**之前**）就查 `config.lyrics.banned`：
命中直接返回 `null`，原平台歌词 / B站字幕 / 按歌名匹配**一个来源都不查** ——
"禁止自动匹配"必须是**真的一个都不查**，否则错词会从缓存或字幕那条路绕回来。
键取"曲目身份"（`netease-<id>` / `bilibili-<bvid>-<cid>` / `local:<路径小写>`），
本地曲按**路径**而不是歌名记名：同名两个文件按歌名会混成一条，且那种条目在
`resolveLyrics` 里对真正的本地曲根本匹配不上，只会静默失效。

### 服务端安全口径

`/stream/local` 与 `/stream/cover` 共用一份**白名单**
（`LocalLibrary.streamAllowList()`）：曲库目录 + 使用者显式打开的文件 +
它们那几张侧车封面 + 封面缓存目录。

白名单是**按路径逐条放行**的，所以有两条容易踩的口径：

- 放行 `歌.mp3` **不等于**放行同目录的 `folder.jpg`（封面会被自己的服务端 403）。
- 放行只存在**内存**里，而「已保存播放列表」是落盘的 —— 重启后直接播列表里的
  本地歌会 403。所以本地曲目**取流前会把自己的文件重新登记**回去
  （`LocalLibrary.admitFile()`，见 `Engine.resolveStream`）。

不加白名单的话，`/stream/local?path=` 就是一个**任意文件读取**漏洞 ——
直播机上的任何本地网页都能探文件。改动这一带时先看
`test/e2e.test.js` 里的安全断言。

### 端口：以"真的绑上了哪个"为准

`server.start()` **只绑定一次**，失败就交出真实错误码（`EADDRINUSE` / `EACCES` 等），
不再静默尝试 +1 漂移端口；实际监听地址始终以绑定结果为准。
`config.server.port` 是首选端口"意图"，另一次临时接管得到的新端口**不写回配置**。

**0.8.2 起的绑定失败自救链**（`port-guard.js` + `index.js`）：占用者是自己的残留 `NekoFM.exe`
时结束它后重试；落在 winnat 动态保留段时尝试重启 winnat 释放（可能弹一次 UAC）；
管理员静态排除段不动系统，直接给原因。救不回来时不留下无窗口进程，而是弹窗说明原因并给出
本次实际可用的叠加层 / 信息卡片地址；用户选「用新端口继续」才临时换端口，选「退出」就干净退出。
换端口后直播姬里的两个浏览器源地址要同步修改；启动期任何异常都写 `data/logs.txt`、弹错误框并退出。

### 运行日志总线（`src/main/logbus.js`）

打包成 exe 后**没有控制台**，`console.log` 写进虚无 ——「卡住了 / 点了没反应」
这类反馈会完全无从查起。所以：

- 在 `console` 这一层**收口**（接管 info/warn/error）：原行为不变，只多一份副本。
  全项目几百处 `console.log` 逐个换成 logger 既容易漏、diff 也没法 review；
- **五级**：`info` / `ok`（做成了）/ `reject`（没做成，且是预期内的拒绝）/ `warn` / `error`。
  "没执行"与"出错了"必须分开 —— 把「你没权限点这首」染成红色，等于教人忽略红色；
- **分类**从行首 `[engine]` / `[netease]` 这类前缀里抽（`splitCategory`），
  日志窗口按分类给固定色，未知分类用哈希取色（同一个分类颜色恒稳定）；
- `console` 里的**运行时噪音**（`(node:1234) [DEP0180] DeprecationWarning…`）降成
  `info` + `category: 'node'`，多行警告用 ` ⏎ ` 拍平成一行 —— 否则一条弃用警告
  能在"只看问题"里堆出二十行红字；
- 白名单之外的等级名一律降 `info` 并只 warn 一次（防止第三方库把 `debug`/`trace` 塞进来）；
- **stdout/stderr 的 `'error'` 事件直接吞掉**：管道断开（EPIPE）时 Node 默认把
  `write after end` 抛成未捕获异常，能**带走整个主进程** —— 日志总线自己不能成为
  让程序崩掉的原因；
- 环形缓冲（默认 800 行）+ 落盘 `data/logs.txt`（超 2MB 滚动一代 `.1`）；
- 经 SSE 推给 `/logs` 页面（**只有 `?logs=1` 的连接收**，不给控制台/叠加层加流量），
  窗口按 `seq` 续传，断线重连不会重刷整屏；
- 页面顶部同时显示运行状态（播放/队列/弹幕房间与主播/网易云登录与限流/缓存），
  是打包版唯一的"现场"。`--smoke` 里有一项会**真的把它打开并查 DOM**。

引擎内部还有一条**结构化通道** `Engine.logEvent(level, text)`（由 `index.js` 注入，
落成 `logBus.push(level, '[engine] ' + text)`）：业务层想标"这是拒绝、不是故障"时，
不必再靠 `console.warn` 的字符串形状去猜。

### 叠加层会自己跟上新版本

直播姬的浏览器源**挂着旧页面不会自己重载**，升级程序后它还在跑旧 JS
（"新版明明修好了、直播姬里还是老样子"）。所以 SSE 建连时带上静态资源的版本戳
（`AppServer._computeAssetRev()` = 渲染层文件的最新 mtime），页面记下首次收到的值，
**重连时发现变了就在"当前没有在播曲目"的间隙自行重载**（不打断正在唱的画面）。

### 叠加层预览窗：镜头里的东西与"壳"分两层

三个预览窗（整体 / 只要歌词 / 只要信息卡片）加载的是**和直播姬浏览器源同一个页面**，
只是多带一个 `?preview=1` —— 这样"预览里看到的"与"推流出去的"天然一致。

页面里因此分成两层（改叠加层布局时别搞混）：

- **画布层 `.overlay-canvas`**：所有会被直播姬看到的元素（歌词 / 信息卡 / 占位 / 角标）。
  预览模式下整块下移一条工具条的高度，**绝对定位的信息卡才不会被工具条压住** ——
  高度由页面实测工具条高度写进 CSS 变量，不写死像素。正式源里它 `inset: 0`，
  与没有这一层时逐像素一致。
- **壳**：工具条、唤出感应带、拉边把手。全部挂在 `body.preview-mode` 门控下，
  直播姬那边不带该参数，所以正式画面里永远不会出现，也不会多出挡点击的热区。

歌词排版是"三条自适应，顺序不能反"：**删非当前行（`autoFit`）→ 还装不下就按安全区缩字号 /
折行（`fitLyrics`）→ 最后把当前行对齐到舞台中心（`applyLinesTransform`）**。三者都会改整体高度，
先算后一个等于白算。`fitLyrics()` 先量每行自然宽度和整块高度：默认单行，按宽 / 高迭代缩字号；
缩到 `minFontSize` 仍超宽才给 `.lines` 加内联 `pre-wrap` 折行，再按高度缩；极端情况以 8px 兜底。
字号是三层系数相乘：配置字号 × 源尺寸缩放（可选）× 长句自适应，折进同一个 CSS 变量，
正文 / 译文 / 描边一起变。四边安全区由 `--inset-top/right/bottom/left` 控制
（默认 12 / 48 / 16 / 48，0 = 顶格），`.overlay-canvas` 的 padding 直接使用它们。
「透明度」只挂在歌词层（`.stage`）上 —— 信息卡片有自己那组的不透明度，两者互不影响。

四件"壳"上的能力，都是**主进程管窗口属性、页面管交互细节**：

| 能力 | 实现要点 |
|---|---|
| 置顶（默认开） | `setAlwaysOnTop(true,'screen-saver')`；关掉后连"失焦重新置顶"也一并停 |
| 自动隐藏标题栏 | 页面监听 `focus`/`blur`（**只认失焦**，鼠标移开不算）；顶边留 14px 感应带唤回 |
| **点击穿越** | 主进程 `setIgnoreMouseEvents(true, { forward: true })`；**forward 不能省** —— 透传后页面收不到普通鼠标事件，只能靠转发来的移动事件知道"光标回到顶边了"。页面按光标 y 上报 `overlayPointerRegion`，主进程据此决定要不要忽略；穿越时悬停不唤出工具条（只认点击）、四边把手让开、托盘菜单留一键取消兜底 |
| 拉边改大小 | 系统缩放热区只有 4px 且叠加层全透明，等于按不到 → 自己铺 8px/14px 把手。**几何算在主进程**（`screen.getCursorScreenPoint()`，与 `getBounds()` 同为 DIP），纯函数在 `src/core/overlay-window.js`（有单测）；渲染层只报 start/move/end + 一条边 |

---

## 三条弹幕通道的优先级

`engine.connectDanmaku` 按下面的顺序选，前一条不可用就顺延：

| 顺序 | 实现 | 前置条件 |
|---|---|---|
| 1 | `open-live.js` 官方开放平台 | **自己申请的开发者凭证 + 消息类型开通** |
| 2 | `browser-channel.js` 系统 Edge/Chrome + CDP | 本机装有 Edge 或 Chrome |
| 3 | `danmaku.js` Node 直连 | 无（但 B站风控基本会拒） |

**为什么需要第 2 条**：B站的弹幕 WebSocket 认的是"客户端实现本身"——
Electron（UA / UA-CH 全套伪装、多个 Chromium 版本都试过）与 Node 直连一律被拒：
握手拿到 `101` 之后立刻 `1006`。所以只能拉起真实的系统浏览器，用 CDP 在里面跑
弹幕客户端，把收到的原始包回主进程解包。**签名算法仍在 Node 侧**，
只有"发请求"这一步发生在浏览器里。

官方通道（第 1 条）还有三件必须知道的事：

- **`ws.binaryType` 必须显式设成 `'arraybuffer'`。** Electron 升到 43（Node 22）后，
  底层 WebSocket 换成了全局实现，二进制帧的 `event.data` 默认是 **`Blob`** ——
  直接丢进解包器只会得到字符串 `"[object Blob]"`：**每一帧都解出 0 个包、而且不报错**，
  表现就是"连上了、一条弹幕都没有"。代码里另有一条 `raw instanceof Blob →
  arrayBuffer()` 的兜底，并把 `binaryType` 写死，不依赖运行时默认值。
- **开播状态要自己轮询，不能只信连接时那一次。** 官方通道建连时如果还没开播，
  之后主播开播不会自动补推——所以 `_startRoomWatch(roomId)` 在连上 1.5 秒后补查一次、
  之后每 30 秒 `_pollRoomLive`，用 `_applyLiveStatus(next, source, roomId)` 统一落地
  （**只在变化时**发 change + 提示；查询失败保留原状态，不误判成未开播；
  断开或换房间后旧轮询用 token 作废）。
- **诊断计数是给"收不到弹幕"用的**：`stats.opCounts` / `cmdCounts` / `unknownCmds`
  把"收到了哪些 op、哪些 CMD"摊开；25 秒没有任何帧会提示"消息类型（DM）未开通"，
  每 60 秒打一行长连统计。没有这些，长连"活着但没数据"和"根本没连上"分不出来。

详见 [CONFIGURATION.md](CONFIGURATION.md#4-b站bilibili) —— 那里写了两种模式的
能力边界和开放平台凭证的申请步骤。

---

## 测试分层

| 层 | 入口 | 是否联网 | 说明 |
|---|---|---|---|
| 单元 | `npm test` | 否 | 静态版面（shell-faces）/ 用户歌单 / 待播放列表与播放模式 / 非直播点歌现场恢复 / 本地元数据 / 库诊断 / 歌单增量同步 / 下载账本 / 歌词解析 / 队列 / 黑名单 / 本地 / 播放器状态机 / 封面状态 / 开播轮询（room-watch）；`renderer-audio-fx.test.js` 为单独脚本，当前不在 `npm test` 链中 |
| 端到端 | `npm run test:e2e` | 否（有联网预检） | 点歌 → 取流 → 歌词 → SSE → 代理 → 演练 → 安全 |
| 测试中心 | `npm run test:center` | 否 | 与界面里「测试中心」同一份清单，**共 91 项**（离线 71 / 联网 20） |
| 联网 | `npm run test:live`、`npm run test:center:net` | 是 | 打真实接口，需要网络与（部分项）登录态 |
| 冒烟 | `npm run smoke` | 否 | 启动 Electron → 查 DOM（含日志窗口）→ 自动退出 |

另有一条**纯静态**的版面回归网 `test/shell-faces.test.js`（不是额外命令，是 `npm test` 的第一步，0.9.0 为 19 项）：解析 `control.html` 的卡片与 `shell.js` 的 `FACES`，断言每张卡都有
h2、都归到某个面、标题不陈旧、不跨面重复、卡片总数守恒 —— 加一张卡忘记登记面，
它当场就红（否则那张卡会静默消失在「审核诊断」里）。

**限流不算失败**：网易云会按 IP 限流（`code:405 操作频繁`）。遇到限流时测试中心
把该项标为「跳过」并写明原因，联网测试整体 SKIP 并退出码 0 ——
**自检工具谎报军情比不报更糟**，这是设计原则。
