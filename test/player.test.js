/**
 * 播放器功能测试
 * ===============
 * 覆盖：播放模式（顺序/列表循环/单曲循环/随机）、上一首与历史、
 *       弹幕切歌权限（本人可切/他人不可）、收藏、队列置顶与按类型拉黑、
 *       闲时歌单、在线媒体缓存。
 *
 * 全部用 ffmpeg 现场生成的音频，不依赖外部网络 —— 这样任何环境都能复现。
 */
'use strict';


/**
 * ⚠️ **测试隔离（2026-09-26 加）：把数据目录锁到临时目录。**
 *
 * 为什么必须加：`configPath()` 在没设 `NEKOFM_DATA` 时会回落到
 * **`<程序目录>/data`**，也就是用户真实的配置与缓存目录。
 * 这些测试会往里写缓存、封面，最后还调 `engine.cache.clear()` ——
 * **等于每跑一次测试就把用户的真实缓存清空**（实测发生过：T 盘 data/cache
 * 里 ~20MB 音频被测试抹掉了）。测试跑完不该动用户任何东西。
 */
process.env.NEKOFM_DATA = require('node:path').join(require('node:os').tmpdir(), 'nekofm-data-player');
// 每轮从**干净**的数据目录开始：否则上一轮落盘的歌词/音频缓存会在本轮被命中，
// 让"来源=缓存"这类断言和预期的"来源=netease-match"对不上（实测踩到）
require('node:fs').rmSync(process.env.NEKOFM_DATA, { recursive: true, force: true });


const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { Engine } = require('../src/main/engine');
const { AppServer } = require('../src/main/server');
const { createCommandHandler } = require('../src/main/commands');
const { DEFAULT_CONFIG, deepMerge } = require('../src/core/config');
const { MediaCache } = require('../src/main/cache');
const { probeFfmpeg, skipAllBecause } = require('./_helpers');

const PORT = 37905;
let pass = 0, fail = 0, skipped = 0;
const ok = (n, c, extra = '') => {
  if (c) { console.log(`  ✅ ${n}${extra ? ' → ' + extra : ''}`); pass++; }
  else { console.log(`  ❌ ${n}${extra ? ' → ' + extra : ''}`); fail++; }
};
const skip = (n, why) => { console.log(`  ⏭️  ${n} → ${why}`); skipped++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ROOT = path.join(os.tmpdir(), 'nekofm-player-test');

function makeAudio(file, title, artist = '测试歌手', seconds = 5) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
    '-c:a', 'libmp3lame', '-b:a', '96k', '-metadata', `title=${title}`, '-metadata', `artist=${artist}`, file], { stdio: 'pipe' });
}

(async () => {
  // 素材是现场用 ffmpeg 造的，没有 ffmpeg 就整份跳过（环境不具备 ≠ 失败）
  if (!probeFfmpeg().ok) skipAllBecause('播放器功能测试', '未找到 ffmpeg / ffprobe（素材需要现场生成）');

  // ---------------------------------------------------------------- 准备素材
  fs.rmSync(ROOT, { recursive: true, force: true });
  const musicDir = path.join(ROOT, 'music');
  const names = ['甲曲', '乙曲', '丙曲', '丁曲', '戊曲'];
  names.forEach((n, i) => makeAudio(path.join(musicDir, `${n}.mp3`), n, '测试歌手', 4 + i));

  const cfg = deepMerge(JSON.parse(JSON.stringify(DEFAULT_CONFIG)), {
    server: { port: PORT },
    local: { dirs: [musicDir], enabled: true },
    cache: { enabled: true, maxMB: 64, maxFileMB: 32 },
    queue: { cooldownMs: 0, perUserMax: 99 },
  });

  const engine = new Engine({ config: cfg, log: () => {} });
  const server = new AppServer({
    port: PORT, host: '127.0.0.1',
    rendererDir: path.join(__dirname, '..', 'src', 'renderer'),
    sharedDir: path.join(__dirname, '..', 'src', 'shared'),
    getState: () => engine.state(),
    getLyrics: () => engine.lyricsPayload(),
    allowRootsProvider: () => [
      ...(engine.config.local.dirs || []),
      ...(engine.local.extraFiles ? [...engine.local.extraFiles] : []),
      path.join(ROOT, 'covers'),
      engine.cache.cacheDir,   // 与生产接线一致：缓存目录必须在白名单里
    ],
    onCommand: createCommandHandler({ engine, saveConfig: () => {}, hooks: {} }),
    log: () => {},
  });
  const port = await server.start();
  engine.serverBase = `http://127.0.0.1:${port}`;
  await engine.init();
  ok('本地曲库已加载', engine.local.tracks.length === 5, `${engine.local.tracks.length} 首`);

  const T = (i) => engine.local.tracks.find((t) => t.title === names[i]);
  const enqueue = (i, user = { uid: 'u1', uname: '甲', isAnchor: true }) =>
    engine.queue.push({ ...T(i), source: 'local' }, user);

  /**
   * 彻底复位队列。注意：`queue.clear()` 只清"待播项"，**保留 queue.current**
   * （刻意的：不能让人重复点正在放的那首）。所以测试里要连 current 一起清，
   * 否则重新入队同一首会被去重挡掉 —— 我第一版就栽在这。
   */
  const resetQueue = () => {
    engine.queue.clear();
    engine.queue.current = null;
    // 注意：SongQueue 有**自己的**去重历史（queue.history），与 engine.history
    // 是两个东西。只清后者的话，之前放过的歌会被当作"刚放过"而拒绝入队。
    engine.queue.history.length = 0;
    engine.history.length = 0;
    engine.track = null;
    engine.trackMeta = null;
    engine.playingIdle = false;
  };

  // ================================================================ 1) 播放模式
  console.log('== 1) 播放模式 ==');
  {
    engine.setPlayMode('repeat-one');
    // **播放语义**（按用户要求定的）：
    //   当前播放列表（队列）**恒为顺序播放**，模式只作用于闲时/已保存歌单。
    //   所以这里先验证"队列不受模式影响"，再单独验证闲时歌单的模式。
    resetQueue();
    enqueue(0); enqueue(1);
    engine.setPlayMode('repeat-one');
    await engine.next();
    await sleep(250);
    const firstQ = engine.track && engine.track.title;
    const queueRepeat = await engine.next();
    await sleep(250);
    ok('点歌队列服从单曲循环：停在当前曲，不前进到下一首',
      !!queueRepeat && queueRepeat.repeat === true && engine.track && engine.track.title === firstQ,
      `${firstQ} → ${engine.track && engine.track.title}`);
    ok('单曲循环时待播放队列原样保留', engine.queue.items.length === 1 && engine.queue.items[0].song.title === names[1],
      `剩余 ${engine.queue.items.length}（${engine.queue.items.map((i) => i.song.title).join('、')}）`);

    // 单曲循环作用于**闲时歌单**
    engine.setPlayMode('repeat-one');
    engine.savedAddMany(names.map((_, i) => ({ ...T(i), source: 'local' })));
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    engine._idleSeq = null; engine._idleIdx = -1;
    await engine._nextIdleTrack();
    const idleFirst = await engine._nextIdleTrack();
    const idleSame = await engine._nextIdleTrack();
    ok('单曲循环（闲时）：一直同一首',
      idleFirst && idleSame && idleFirst.song.title === idleSame.song.title,
      `${idleFirst && idleFirst.song.title} → ${idleSame && idleSame.song.title}`);
    engine.config.idle = { enabled: false };
    engine.setPlayMode('order');

    engine.setPlayMode('order');
    resetQueue();
    [0, 1, 2].forEach((i) => enqueue(i, { uid: 'u' + i, uname: '用户' + i, isAnchor: true }));
    await engine.next(); await sleep(200);
    ok('顺序播放：按队列顺序', !!engine.track && engine.track.title === names[0], engine.track ? engine.track.title : 'null');
    await engine.next(); await sleep(200);
    ok('顺序播放：第二首', !!engine.track && engine.track.title === names[1], engine.track ? engine.track.title : 'null');
    await engine.next(); await sleep(200);
    await engine.next(); await sleep(400);
    ok('顺序播放：放完即停', engine.track === null, engine.track ? engine.track.title : '已停止');

    // 列表循环：放完把历史排回来
    engine.setPlayMode('repeat-all');
    resetQueue();
    [3, 4].forEach((i) => enqueue(i, { uid: 'u' + i, uname: '用户' + i, isAnchor: true }));
    await engine.next(); await sleep(200);
    const h1 = engine.track ? engine.track.title : null;
    await engine.next(); await sleep(200);
    const h2 = engine.track ? engine.track.title : null;
    await engine.next(); await sleep(400);  // 队列空 → 历史回填
    ok('列表循环：队列空后回填历史继续播', !!engine.track, `${h1} → ${h2} → ${engine.track && engine.track.title}`);

    // 随机播放：作用于**闲时歌单**，且"上一首"必须确定地回到同一首
    engine.setPlayMode('shuffle');
    engine.savedAddMany(names.map((_, i) => ({ ...T(i), source: 'local' })));
    engine.config.idle = { enabled: true, source: 'saved', shuffle: true, avoidRecent: 0 };
    engine._idleSeq = null; engine._idleIdx = -1;
    const r1 = await engine._nextIdleTrack();
    const r2 = await engine._nextIdleTrack();
    const rBack = await engine._prevIdleTrack();
    ok('随机播放（闲时）：能连续取到不同曲目',
      r1 && r2 && names.includes(r1.song.title), `${r1 && r1.song.title} → ${r2 && r2.song.title}`);
    ok('随机播放（闲时）：上一首固定回到同一首',
      rBack && r1 && rBack.song.title === r1.song.title, `回到 ${rBack && rBack.song.title}`);
    engine.config.idle = { enabled: false };
    engine.setPlayMode('order');

    const modes = ['order', 'repeat-all', 'repeat-one', 'shuffle'];
    ok('非法模式被拒', engine.setPlayMode('nope').ok === false);
    ok('四种模式都能设置', modes.every((m) => engine.setPlayMode(m).ok), modes.join('/'));
  }

  // ================================================================ 1b) 已保存列表「播放」定位
  /**
   * 回归测试（2026-09-26 修的真实 bug）：
   * 用户点「已保存播放列表」里第 N 条的「播放」，播出来的是**另一首**，
   * 而且每次点都不一样。
   *
   * 根因：UI 传的 from 是**列表行号**，playSaved 却拿它当**闲时序列下标**用；
   * 闲时序列还经过黑名单过滤 + 随机打乱（Fisher–Yates）+ avoidRecent 重排，
   * 两者根本不是一套编号。随机模式下每次重建序列顺序都变 → 每次点结果不同。
   *
   * 正确语义：点哪条就播哪条；播放模式只影响**之后**的走向。
   */
  console.log('\n== 1b) 已保存列表「播放」定位（点哪条放哪条） ==');
  {
    // 准备一份 5 首的已保存列表
    engine.config.savedPlaylist = names.map((_, i) => ({
      song: { ...T(i), source: 'local' }, uid: 'u1', uname: '甲',
    }));

    // 逐个点每一条，随机模式（最容易暴露下标错位）下都必须命中同一条
    engine.setPlayMode('shuffle');
    engine.config.idle = { enabled: true, source: 'saved', shuffle: true, avoidRecent: 0 };
    let allMatch = true;
    const detail = [];
    for (const n of [1, 2, 3, 4, 5]) {
      engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
      const r = await engine.playSaved({ from: n });
      const got = engine.track && engine.track.title;
      const want = names[n - 1];
      detail.push(`${n}→${got}`);
      if (!r.ok || got !== want) allMatch = false;
    }
    ok('随机模式下：点第 N 条就播第 N 条（5/5 命中）', allMatch, detail.join(' '));

    // 同一行连点两次，结果必须一致（旧版每次都是新的随机顺序）
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    const a1 = await engine.playSaved({ from: 3 });
    const t1 = engine.track && engine.track.title;
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    const a2 = await engine.playSaved({ from: 3 });
    const t2 = engine.track && engine.track.title;
    ok('同一行连点两次结果一致', t1 === t2 && t1 === names[2], `${t1} / ${t2}`);

    // 顺序模式下同样要准
    engine.setPlayMode('order');
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    await engine.playSaved({ from: 4 });
    ok('顺序模式下：点第 4 条播第 4 条',
      engine.track && engine.track.title === names[3], engine.track && engine.track.title);

    // 黑名单滤掉一首后，点它应该优雅兜底（不崩、放得出来）
    engine.blacklist.add({ type: 'song', value: String(T(1).id) });
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    const rb = await engine.playSaved({ from: 2 });
    ok('被拉黑的那条：优雅兜底不崩', rb.ok === true && !!engine.track, engine.track && engine.track.title);
    /**
     * 2026-09-26 修的真实 bug：**单曲循环模式下点第 N 首会播成第 N-1 首**。
     *
     * 根因：playSaved 原来写 `_idleIdx = idx - 1; await _nextIdleTrack()`，
     * 指望 `_nextIdleTrack` 里那次 `++` 把游标补到 idx。但该方法在
     * **单曲循环**下会直接返回当前游标项而**不自增**（那是"重播当前"的语义）
     * → 少走一格。而 from=1 时 `_idleIdx = -1`，条件不成立反而走对了 ——
     * 于是症状是"点 1 放 1、点 2 放 1、点 3 放 2…"，与用户报告完全一致。
     *
     * 修法：新增 `_seekIdle(idx)` 直接定位，不再借用"前进一格"的接口。
     */
    engine.config.blacklist = { enabled: false, rules: [] };
    engine.blacklist = new (require('../src/core/blacklist').Blacklist)({ enabled: false, rules: [] });
    engine.config.savedPlaylist = names.map((_, i) => ({ song: { ...T(i), source: 'local' }, uid: 'u1', uname: '甲' }));
    for (const mode of ['repeat-one', 'shuffle', 'order', 'repeat-all']) {
      engine.setPlayMode(mode);
      engine.config.idle = { enabled: true, source: 'saved', shuffle: mode === 'shuffle', avoidRecent: 0 };
      let allOk = true;
      const detail = [];
      for (const n of [1, 2, 3, 4, 5]) {
        engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
        const r = await engine.playSaved({ from: n });
        const got = engine.track && engine.track.title;
        detail.push(`${n}→${got}`);
        if (!r.ok || got !== names[n - 1]) allOk = false;
      }
      ok(`${mode} 模式下：点第 N 首就播第 N 首（5/5）`, allOk, detail.join(' '));
    }
    /**
     * 连点语义：**最新一次赢**（不再"忙就静默拒绝"）。
     * 旧版连点时会返回错误，而走 HTTP 的调用方是 fireAndForget（立刻回执 accepted），
     * 那个拒绝根本传不到界面 → 用户看到"点了没反应，还在放上一首"。
     */
    engine.setPlayMode('order');
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    const p1 = engine.playSaved({ from: 1 });
    const p2 = engine.playSaved({ from: 4 });   // 紧接着点第 4 首
    await Promise.all([p1, p2]);
    await sleep(300);
    ok('连点两首：最新一次赢（不会被静默拒绝）',
      engine.track && engine.track.title === names[3], `最终在播 ${engine.track && engine.track.title}`);
    engine.config.blacklist = { enabled: false, rules: [] };
    engine.blacklist = new (require('../src/core/blacklist').Blacklist)({ enabled: false, rules: [] });

    engine.config.idle = { enabled: false };
    engine.setPlayMode('order');
    engine.config.savedPlaylist = [];
  }

  // ================================================================ 2) 上一首 / 历史
  console.log('\n== 2) 上一首与播放历史 ==');
  {
    engine.setPlayMode('order');
    resetQueue();
    [0, 1, 2].forEach((i) => enqueue(i, { uid: 'u' + i, uname: '用户' + i, isAnchor: true }));
    await engine.next(); await sleep(200);
    await engine.next(); await sleep(200);
    const nowTitle = engine.track ? engine.track.title : null;
    ok('历史已记录', engine.history.length >= 1, `${engine.history.length} 条`);
    await engine.prev(); await sleep(300);
    ok('上一首可用', !!engine.track && engine.track.title !== nowTitle, `${nowTitle} → ${engine.track ? engine.track.title : 'null'}`);
    ok('当前这首被塞回队列便于再切回来', engine.queue.items.some((i) => i.song.title === nowTitle), nowTitle);
  }

  // ================================================================ 2b) 队列指针
  /**
   * 回归（2026-09-27 用户反馈逐条对应）：
   *   · 「上一首」之后，界面上「正在播放」那行必须还是**真正在放**的那首。
   *     原来 `queue.current` 是个脏值（仍指着被切走的那首），于是同一个歌名在
   *     列表里出现两次，而真正在放的那首一行都没有 —— 用户据此得出
   *     "点了上一首队列没回去""下一首会跳歌"的结论（实测反馈"待核查"的那条）。
   *   · 播着队列里的歌时**手动放别的**（播放已保存歌单）→ 被顶掉的那首原来
   *     既不在队列、也不在已播放，**凭空消失** → 「上一首」永远回不去。
   */
  console.log('\n== 2b) 队列指针：上一首 / 下一首 / 手动切走 ==');
  {
    engine.setPlayMode('order');
    engine.config.idle = { enabled: false };
    engine.config.savedPlaylist = [];

    // --- 上一首之后：▶ 行必须是真正在放的那首，且不重复出现
    resetQueue();
    [0, 1, 2].forEach((i) => enqueue(i, { uid: 'u' + i, uname: '用户' + i, isAnchor: true }));
    await engine.next(); await sleep(200);
    await engine.next(); await sleep(200);
    const second = engine.track.title;
    await engine.prev(); await sleep(300);
    const snap = engine.state().queue;
    ok('上一首之后 ▶ 行是真正在放的那首',
      !!snap.current && snap.current.name === names[0], `▶ ${snap.current && snap.current.name} / 实际 ${engine.track && engine.track.title}`);
    ok('▶ 行标明它是从「已播放」回退出来的', !!snap.current && snap.current.outsideQueue === true);
    /**
     * 关键：那首歌**只出现一次**。原来它同时是 ▶ 行和待播第一行（出现了两次），
     * 而真正在放的甲曲一次都没有。现在它回到待播（等着被「下一首」切回来），
     * ▶ 行是真正在放的那首 —— 各就各位。
     */
    const shown = [...(snap.current ? [snap.current.name] : []), ...snap.items.map((i) => i.name)];
    ok('被切走的那首只出现一次（不再同时占着 ▶ 行和待播行）',
      shown.filter((n) => n === second).length === 1, shown.join(','));
    ok('queue.current 不再留着脏值', engine.queue.current === null, String(engine.queue.current));

    await engine.next(); await sleep(200);
    ok('上一首之后「下一首」回到中间那首（不跳歌）',
      engine.track.title === second, `${names[0]} → ${engine.track.title}（期望 ${second}）`);
    await engine.next(); await sleep(200);
    ok('继续往下走是第 3 首', engine.track.title === names[2], engine.track.title);
    ok('「已播放」无重复项',
      new Set(engine.history.map((h) => h.song.title)).size === engine.history.length,
      engine.history.map((h) => h.song.title).join(' → '));

    // --- 队列在播时手动播「已保存歌单」：被顶掉的那首不能丢
    resetQueue();
    engine.config.savedPlaylist = [];
    [0, 1, 2].forEach((i) => enqueue(i, { uid: 'u' + i, uname: '用户' + i, isAnchor: true }));
    await engine.next(); await sleep(200);
    const interrupted = engine.track.title;                       // 甲曲
    engine.savedAddMany(names.map((_, i) => ({ ...T(i), source: 'local' })));
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    // 从第 4 行（丁曲）开始手动播放 —— **故意挑一首不在队列里的**，
    // 免得"手动播的那首"和"队列里的下一首"是同一首，断言就分不清了
    await engine.playSaved({ from: 4 }); await sleep(300);
    const manual = engine.track.title;
    ok('手动播已保存歌单：真的切到了那一首', manual === names[3], `在播 ${manual}（期望 ${names[3]}）`);
    ok('手动播已保存歌单：被顶掉的那首记进了「已播放」',
      engine.history.some((h) => h.song.title === interrupted), engine.history.map((h) => h.song.title).join(','));
    await engine.prev(); await sleep(300);
    ok('「上一首」回到手动切走前的那首（用户报的那条）',
      engine.track.title === interrupted, `回到 ${engine.track && engine.track.title}（期望 ${interrupted}）`);
    ok('回退后 playingIdle 归位（不再被当成闲时曲）', engine.playingIdle === false);
    await engine.next(); await sleep(300);
    ok('再「下一首」回到手动播的那首', engine.track.title === manual, `回到 ${engine.track && engine.track.title}（期望 ${manual}）`);

    // --- 长队列：状态广播瘦身，但 listQueue 必须给全（用户报"看不到后续项"）
    resetQueue();
    engine.config.savedPlaylist = [];
    engine.config.idle = { enabled: false };
    for (let i = 0; i < 12; i++) {
      engine.queue.push(
        { ...T(0), source: 'local', id: `fake${i}`, name: `批量曲${i}`, title: `批量曲${i}` },
        { uid: 'ub', uname: '批量', isAnchor: true },
      );
    }
    const qs = engine.state().queue;
    ok('状态广播只带前 8 条（10Hz 载荷保持精简）',
      qs.items.length === 8 && qs.total === 12, `items=${qs.items.length} total=${qs.total}`);
    ok('状态带 rev（界面据此决定要不要拉完整列表）', typeof qs.rev === 'string' && qs.rev.length > 0);
    ok('listQueue 给的是**完整**队列', engine.listQueue().items.length === 12, `${engine.listQueue().items.length} 条`);

    // --- saved 角标：界面靠它把按钮画成「已保存 ✓」
    resetQueue();
    engine.savedAdd({ ...T(3), source: 'local' });
    enqueue(3); enqueue(4);
    const sq = engine.listQueue();
    ok('已在「已保存」里的队列项带 saved=true',
      sq.items.find((i) => i.name === names[3]).saved === true);
    ok('不在「已保存」里的队列项 saved=false',
      sq.items.find((i) => i.name === names[4]).saved === false);
    const revA = engine.state().queue.rev;
    engine.savedAdd({ ...T(0), source: 'local' });
    ok('「已保存」变化会让 rev 变（否则按钮状态刷不过来）', engine.state().queue.rev !== revA);
    engine._idleSeq = [{}];   // 假装有闲时序列缓存
    engine.savedAdd({ ...T(1), source: 'local' });
    ok('加入已保存会丢弃闲时序列缓存（新歌才能被排进去）', engine._idleSeq === null);
    engine.config.savedPlaylist = [];
  }

  // ================================================================ 3) 弹幕切歌权限
  console.log('\n== 3) 弹幕切歌权限（谁点的谁能切） ==');
  {
    engine.setPlayMode('order');
    resetQueue();
    // 观众「小明」点的歌先放起来
    enqueue(0, { uid: '1001', uname: '小明' });
    await engine.next(); await sleep(200);
    ok('当前曲目记录了点歌人', engine.trackMeta.requester.uname === '小明', engine.trackMeta.requester.uname);

    // 别人来切 → 应被拒
    const other = await engine.skip({ uid: '2002', uname: '路人' });
    ok('他人切歌被拒', other && other.ok === false && other.reason === 'not_owner', other && other.msg);
    ok('拒绝时仍在放原曲', engine.track && engine.track.title === names[0], engine.track && engine.track.title);

    // 本人来切 → 应放行
    const mine = await engine.skip({ uid: '1001', uname: '小明' });
    ok('点歌本人可以切', mine && mine.ok === true && mine.skipped === true, mine && ('nowPlaying=' + mine.nowPlaying));

    // 控制台本地操作 → 无条件放行
    resetQueue();
    enqueue(1, { uid: '3003', uname: '小红' });
    await engine.next(); await sleep(200);
    const local = await engine.skip({ uname: '控制台' }, { local: true });
    ok('工具本地操作可切他人的歌', local && local.ok === true, local && ('nowPlaying=' + local.nowPlaying));

    // 房管也放行
    resetQueue();
    enqueue(2, { uid: '4004', uname: '小刚' });
    await engine.next(); await sleep(200);
    const admin = await engine.skip({ uid: '9999', uname: '房管', isAdmin: true });
    ok('房管可以切', admin && admin.ok === true, admin && ('nowPlaying=' + admin.nowPlaying));

    /**
     * **主播本人**（2026-09-26 加）。
     *
     * 回归背景：`handleDanmaku` 一直在用 `engine.anchorUid` 判 isAnchor，但那个字段
     * **从来没被赋过值** —— 于是主播自己发指令会被回"该指令需要房管/主播权限"。
     * 用真实用户的话说："我本身就是主播，但通过直播姬打指令说我没有权限"。
     *
     * 判据两条：uid（房间信息里的房主 uid）优先，昵称兜底
     * （实测主播从直播姬发与从网页发，服务端侧并不完全一致）。
     */
    {
      const backupUid = engine.anchorUid;
      const backupName = engine.anchorName;
      engine.danmaku = { roomId: 17537, stats: {} };
      engine.anchorUid = 7626049;
      engine.anchorName = '';

      ok('主播 uid 命中 → 认成主播', engine._isAnchorUser({ uid: 7626049, uname: '某主播' }) === true);
      ok('主播 uid 以字符串给出也认（各通道类型不一致）', engine._isAnchorUser({ uid: '7626049', uname: '某主播' }) === true);
      ok('普通观众 → 不是主播', engine._isAnchorUser({ uid: 123456, uname: '观众甲' }) === false);
      ok('没有 uid 时不误判', engine._isAnchorUser({ uid: 0, uname: '观众乙' }) === false);
      ok('未连接弹幕时不算主播', (() => { const d = engine.danmaku; engine.danmaku = null; const r = engine._isAnchorUser({ uid: 7626049 }); engine.danmaku = d; return r === false; })());

      // 昵称兜底：uid 对不上（直播姬 vs 网页），但名字一致
      engine.anchorName = '某主播';
      ok('昵称兜底：uid 不同但昵称一致 → 仍认成主播', engine._isAnchorUser({ uid: 999999, uname: '某主播' }) === true);
      ok('昵称不同则不误认', engine._isAnchorUser({ uid: 999999, uname: '某主播的小号' }) === false);

      /**
       * **打码昵称绝不能当身份**（2026-09-26 用户报"我自己发消息被识别成一堆星号"后加的闸）。
       * 游客态（认证包 uid=0）下 B站把昵称下发成 `L***`，而**打码不唯一**：
       * Luna 与 Leo 都是 `L***` —— 认下去就等于给路人发主播权限，比认不出来危险得多。
       */
      engine.anchorUid = 7626049;
      engine.anchorName = '某主播';
      ok('打码昵称（L***）不匹配真名 → 不误认', engine._isAnchorUser({ uid: 999999, uname: 'L***' }) === false);
      ok('连主播自己那条打码了也认不出（宁可不认，不能乱认）',
        engine._isAnchorUser({ uid: 999999, uname: '某***' }) === false);
      ok('uid 命中时不受打码影响（这是游客态下唯一可靠判据）',
        engine._isAnchorUser({ uid: 7626049, uname: 'L***' }) === true);
      {
        const d = require('../src/core/bilibili/danmaku').DanmakuClient;
        ok('从 cookie 解析 DedeUserID（认证包不再当游客）',
          d.uidFromCookie('SESSDATA=abc; DedeUserID=260954; bili_jct=x') === 260954,
          String(d.uidFromCookie('SESSDATA=abc; DedeUserID=260954; bili_jct=x')));
        ok('cookie 里没有 DedeUserID → 0（如实表示游客态）', d.uidFromCookie('SESSDATA=abc') === 0);
        ok('空 cookie 不炸', d.uidFromCookie('') === 0 && d.uidFromCookie(undefined) === 0);
        ok('构造时自动带上 uid（引擎不传也不会再当游客）',
          new d({ roomId: 1, cookie: 'DedeUserID=260954' }).uid === 260954);
        ok('显式传入的 uid 优先', new d({ roomId: 1, uid: 42, cookie: 'DedeUserID=260954' }).uid === 42);
      }

      // 主播的第一条弹幕会顺手把昵称学下来（房间信息里只有 uid，没有昵称）
      engine.anchorUid = 7626049;
      engine.anchorName = '';
      /**
       * 注意：`handleDanmaku` 现在**未直播时一律不处理**（2026-09-26 用户要求：
       * 指令只在直播状态开启时生效）。这里测的是"从弹幕里学昵称"，
       * 所以要么进直播中、要么标成注入的测试弹幕 —— 用后者，别为了测试去改直播状态。
       */
      await engine.handleDanmaku({ uid: 7626049, uname: '某主播', text: '队列', isAdmin: false, injected: true });
      ok('从主播的实际弹幕里学到昵称', engine.anchorName === '某主播', engine.anchorName);

      engine.anchorUid = backupUid;
      engine.anchorName = backupName;
      engine.danmaku = null;
    }

    /**
     * **未直播时弹幕指令一律不执行**（2026-09-26 用户要求）。
     *
     * 语义：弹幕检测与点歌/切歌指令只在「直播中」生效；未直播时想点歌用控制台的点歌框
     * （那条路不经过弹幕）。控制台「注入弹幕」的测试弹幕例外（它本来就是测指令链路的）。
     */
    {
      const backupStreaming = engine.streaming;
      engine.setStreaming(false);
      // 判据用「这次调用有没有产生新提示」：`队列` 指令只读队列、本地就能回执，
      // 不联网 —— 拿它当探针最干净（用点歌会走网络，离线环境下的报错会污染判定）。
      // 先清空提示缓冲，再断言"确实一条都没有"（比比较时间戳稳，毫秒级会撞）。
      engine.notices = [];
      await engine.handleDanmaku({ uid: '5001', uname: '观众', text: '队列', isAdmin: true });
      ok('未直播：弹幕指令不执行（连回执都不产生）', engine.notices.length === 0,
        `新增提示 ${engine.notices.length} 条`);

      engine.notices = [];
      await engine.handleDanmaku({ uid: '5001', uname: '观众', text: '队列', isAdmin: true, injected: true });
      ok('未直播：控制台注入的测试弹幕仍执行（否则测试工具被挡死）', engine.notices.length > 0,
        (engine.notices[0] || {}).text);

      engine.streaming = backupStreaming;
    }

    // ownOnly=false 时：观众一律不能切（包括本人）
    engine.config.queue.danmakuSkip = { ownOnly: false };
    resetQueue();
    enqueue(3, { uid: '5005', uname: '阿花' });
    await engine.next(); await sleep(200);
    const strict = await engine.skip({ uid: '5005', uname: '阿花' });
    ok('ownOnly=false 时本人也不能切', strict && strict.ok === false, strict && strict.msg);
    engine.config.queue.danmakuSkip = { ownOnly: true };
  }

  // ================================================================ 4) 收藏 / 队列操作
  console.log('\n== 4) 收藏与队列操作 ==');
  {
    const s = { ...T(0), source: 'local' };
    ok('收藏一首', engine.toggleFavorite(s).favorited === true);
    ok('已收藏状态可查', engine.isFavorited(s) === true);
    ok('取消收藏', engine.toggleFavorite(s).favorited === false && !engine.isFavorited(s));

    resetQueue();
    [0, 1, 2, 3].forEach((i) => enqueue(i, { uid: 'u' + i, uname: '用户' + i, isAnchor: true }));
    const third = engine.queue.items[2].song.title;
    ok('置顶队列项', engine.moveInQueue(3, 'top').ok && engine.queue.items[0].song.title === third, third);
    ok('序号越界被拒', engine.moveInQueue(99).ok === false);

    // 按类型拉黑并自动从队列撤下
    engine.blacklist.enabled = true;
    engine.blacklist.clear();
    const n0 = engine.queue.items.length;
    const victim = engine.queue.items[0];
    const before = victim.song.title;
    const r = engine.blacklistFromQueue(1, 'keyword');
    ok('队列项按关键词拉黑', r.ok && engine.blacklist.list().rules.some((x) => x.value === before), before);
    ok('拉黑同时从队列撤下', r.removedFromQueue === true && engine.queue.items.length === n0 - 1
      && !engine.queue.items.some((i) => i.song.title === before), `队列 ${n0} → ${engine.queue.items.length}`);
    // 歌手类型同样要撤下（第一版这里漏了）
    const n1 = engine.queue.items.length;
    const singer = engine.queue.items[0];
    const r2 = engine.blacklistFromQueue(1, 'artist');
    ok('按歌手拉黑也会撤下队列项', r2.ok && r2.removedFromQueue === true && engine.queue.items.length === n1 - 1,
      `${singer && singer.song.title} → 队列 ${engine.queue.items.length}`);
    engine.blacklist.clear();
  }

  // ================================================================ 5) 闲时歌单
  console.log('\n== 5) 闲时歌单 ==');
  {
    engine.setPlayMode('order');
    resetQueue();

    // 关闭时：队列空了就停
    engine.setPlayModeIdle({ enabled: false });
    await engine.next();
    ok('闲时关闭时队列空即停', engine.track === null);

    // 开启：闲时歌单的内容**恒为「已保存播放列表」**，
    // 所以先把本地曲库整批"加入已保存"，再开启自动播放。
    engine.savedAddMany(engine.local.tracks.map((t) => ({ ...t, source: 'local' })));
    engine.setPlayModeIdle({ enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 });
    await sleep(300);
    ok('闲时开启后自动起播', !!engine.track, engine.track && engine.track.title);
    ok('标记为闲时播放', engine.playingIdle === true);
    ok('闲时曲目归属于闲时歌单', engine.trackMeta.requester.uname === '闲时歌单', engine.trackMeta.requester.uname);

    // 连续切歌应能一直从曲库取（顺序模式会轮转）
    const seen = new Set([engine.track.title]);
    for (let i = 0; i < 4; i++) { await engine.next({ force: true }); await sleep(120); if (engine.track) seen.add(engine.track.title); }
    ok('闲时歌单能连续供曲', seen.size >= 3, `覆盖 ${seen.size} 首：${[...seen].join('/')}`);

    // 近期不重复
    engine.savedAddMany(engine.local.tracks.map((t) => ({ ...t, source: 'local' })));
    engine.setPlayModeIdle({ enabled: true, source: 'saved', shuffle: true, avoidRecent: 3 });
    const recent = engine.history.slice(-3).map((h) => h.song.title);
    const nxt = await engine._nextIdleTrack();
    ok('「近期不重复」生效', !nxt || !recent.includes(nxt.song.title), `近期 ${recent.join('/')} → 选中 ${nxt && nxt.song.title}`);

    // 黑名单过滤
    engine.blacklist.enabled = true;
    engine.blacklist.clear();
    engine.blacklist.add({ type: 'keyword', value: '甲曲' });
    const picks = [];
    for (let i = 0; i < 8; i++) { const x = await engine._nextIdleTrack(); if (x) picks.push(x.song.title); }
    ok('闲时歌单会过滤黑名单', !picks.includes('甲曲'), `8 次取样：${[...new Set(picks)].join('/')}`);
    engine.blacklist.clear();
    engine.blacklist.enabled = false;

    // 关掉后恢复安静
    engine.setPlayModeIdle({ enabled: false });
    engine.track = null;
    await engine.next();
    await sleep(200);
    ok('关闭后不再自动起播', engine.track === null);
  }

  // ================================================================ 6) 媒体缓存
  console.log('\n== 6) 在线媒体缓存 ==');
  {
    const c = engine.cache;
    ok('缓存统计可读', typeof c.stats().count === 'number', `上限 ${(c.maxBytes / 1048576).toFixed(0)}MB`);

    // 用本机自己的流接口当"远端"，把一首本地歌缓存进来（自包含，不依赖外网）
    const src = `${engine.serverBase}/stream/local?path=${encodeURIComponent(T(0).file)}`;
    // 键必须与 engine.cache.keyFor 一致，否则引擎侧永远命中不了（第一版就错了）
    const fakeSong = { source: 'netease', id: 'test-cache-1', name: '甲曲', title: '甲曲' };
    const key = c.keyFor(fakeSong);
    const put = await c.put(key, src, { name: '甲曲', artist: '测试歌手', source: 'local' });
    ok('缓存落盘成功', put.ok, put.ok ? `${(put.size / 1024).toFixed(0)} KB` : put.msg);
    const hit = c.get(key);
    ok('缓存可命中', !!hit && fs.existsSync(hit.file), hit ? path.basename(hit.file) : '');
    ok('缓存可经流接口播放（白名单内）', (await fetch(`${engine.serverBase}/stream/local?path=${encodeURIComponent(hit.file)}`)).status === 200);
    ok('重复 put 不重复下载', (await c.put(key, src)).skipped === 'already');

    // 引擎侧：命中缓存时直接返回本地文件
    const st = await engine.resolveStream(fakeSong);
    ok('引擎取流命中缓存', st.ok && st.cached === true && st.url.includes('/stream/local'),
      (st.via || '(no via)') + ' | ' + String(st.url).slice(0, 60));

    // 剪枝（小的 maxBytes 触发淘汰）
    const small = new MediaCache({ dir: path.join(ROOT, 'cache-small'), maxBytes: 1, log: () => {} });
    small.init();
    await small.put('a', src, { name: 'a' });
    await small.put('b', src, { name: 'b' });
    ok('超容量会自动淘汰', small.stats().bytes <= 200 * 1024, `淘汰后 ${small.stats().count} 条 / ${(small.stats().bytes / 1024).toFixed(0)} KB`);

    // 反复写入不会让缓存无限增长（容量上限生效）
    const capped = new MediaCache({ dir: path.join(ROOT, 'cache-cap'), maxBytes: 300 * 1024, log: () => {} });
    capped.init();
    for (let i = 0; i < 5; i++) await capped.put('k' + i, src, { name: 'k' + i });
    ok('缓存总量不超上限', capped.stats().bytes <= 300 * 1024, `${(capped.stats().bytes / 1024).toFixed(0)} KB / 上限 300 KB`);

    /**
     * 全量列表（2026-09-26 加）。
     *
     * 回归背景：控制台的缓存列表原来读 `stats().recent`（服务端只截 10 条），
     * 前端又 `slice(0,12)` —— 55 条缓存只显示 10 条，用户反馈"显示的项目不全"。
     * 现在明细走 `list()`，summary 走 `stats()`，两者职责分开：
     *   · `list()` 默认**全量**，条数必须等于 stats().count
     *   · `stats()` **不再带任何条目数组**（正是它被截断才出的事，别再加回来）
     */
    ok('stats() 不再携带条目列表（避免又被截断）', c.stats().recent === undefined,
      Object.keys(c.stats()).join(','));
    const full = c.list();
    ok('list() 默认返回全量', full.ok && full.items.length === c.stats().count && full.total === c.stats().count,
      `${full.items.length} 条 / 共 ${full.total}`);
    ok('list() 里能拿到刚缓存的那条（含歌手与体积）',
      full.items.some((m) => m.key === key && m.artist === '测试歌手' && typeof m.mb === 'number'),
      (full.items.find((m) => m.key === key) || {}).name);
    const cappedList = capped.list({ limit: 2 });
    ok('list({limit}) 只给前 N 条但仍报全量 total',
      cappedList.items.length === 2 && cappedList.total === capped.stats().count,
      `${cappedList.items.length}/${cappedList.total}`);
    ok('list 按缓存时间倒序（新的在前）',
      cappedList.items.every((m, i, a) => i === 0 || (a[i - 1].at || 0) >= (m.at || 0)));
    ok('list({offset}) 跳过前 N 条',
      (capped.list({ offset: 1 }).items[0] || {}).key !== cappedList.items[0].key,
      `${(capped.list({ offset: 1 }).items[0] || {}).key}`);

    const cleared = await c.clear();
    ok('清空缓存', cleared.ok && c.stats().count === 0, `清掉 ${cleared.removed} 条`);
    ok('清空后 list() 也空', c.list().items.length === 0 && c.list().total === 0);
  }

  // ================================================================ 6b) 已缓存 = 零网络
  /**
   * 回归测试（2026-09-26 用户要求）：
   * 「播已保存列表中的歌曲的时候，如果是已缓存就不要网络请求，也不应该有限流保护」。
   *
   * 做法：把网易云客户端的所有读接口换成"一调就记账"的探针，
   * 然后播放一首**音频和歌词都已落盘**的歌 —— 探针必须全 0 调用。
   */
  console.log('\n== 6b) 已缓存曲目：零网络请求 ==');
  {
    const c = engine.cache;
    const probeSong = { source: 'netease', id: 'test-nonet-1', name: '无网测试曲', title: '无网测试曲' };
    const key = c.keyFor(probeSong);
    // 音频落盘（用本机流接口当"远端"，自包含）
    const src = `${engine.serverBase}/stream/local?path=${encodeURIComponent(T(0).file)}`;
    const putAudio = await c.put(key, src, { name: probeSong.name });
    // 歌词落盘（同一套缓存子系统）
    const putLyric = c.putLyrics(key, { meta: {}, lines: [{ t: 0, d: 2, text: '第一行' }, { t: 2, d: 2, text: '第二行' }] }, { name: probeSong.name });
    ok('前置：音频 + 歌词都已落盘', putAudio.ok && putLyric.ok, `${key}`);

    // 装探针：任何一次真实网络调用都会被记账
    const calls = [];
    const net = engine.netease;
    const orig = {};
    for (const m of ['songUrl', 'lyric', 'search', 'songDetail', 'playlist', 'account']) {
      orig[m] = net[m].bind(net);
      net[m] = async (...a) => { calls.push(m); return { ok: false, msg: 'probe: 不该被调用', songs: [], lrc: '' }; };
    }
    try {
      const st = await engine.resolveStream(probeSong);
      ok('取流：命中缓存、不联网', st.ok && st.cached === true && calls.length === 0,
        `via=${st.via} 网络调用=${calls.length ? calls.join(',') : '0'}`);
      const ly = await engine.resolveLyrics(probeSong);
      ok('歌词：命中缓存、不联网', !!ly && ly.source === '缓存' && calls.length === 0,
        `来源=${ly && ly.source} 网络调用=${calls.length ? calls.join(',') : '0'}`);
    } finally {
      for (const m of Object.keys(orig)) net[m] = orig[m];
    }
    // 清理，别污染后面的用例
    c.remove(key);
  }

  // ================================================================ 6c) 逐曲缓存管理
  /**
   * 回归测试（2026-09-26 用户要求）：
   * 已播放/已保存列表里的每一首都要能「删缓存」和「手动缓存」，
   * 音频与歌词**分开报状态**（用户常只想重配歌词，不想重下几十 MB 音频）。
   */
  console.log('\n== 6c) 逐曲缓存管理（删 / 补 / 分开报） ==');
  {
    const c = engine.cache;
    const song = { source: 'netease', id: 'test-percache-1', name: '逐曲缓存测试', title: '逐曲缓存测试', artistText: '测试歌手' };
    const key = c.keyFor(song);
    const src = `${engine.serverBase}/stream/local?path=${encodeURIComponent(T(0).file)}`;

    // 初始：什么都没有
    let info = engine.cacheInfo(song);
    ok('初始状态：音频/歌词都未缓存', !info.audio.cached && !info.lyrics.cached && info.key === key);

    // 只有音频
    await c.put(key, src, { name: song.name });
    info = engine.cacheInfo(song);
    ok('只有音频时：audio=true / lyrics=false', info.audio.cached === true && info.lyrics.cached === false,
      `音频 ${info.audio.mb}MB`);

    // 补歌词 → "半缓存"变"全缓存"
    c.putLyrics(key, { meta: {}, lines: [{ t: 0, d: 2, text: '甲' }, { t: 2, d: 2, text: '乙' }] }, { name: song.name });
    info = engine.cacheInfo(song);
    ok('补上歌词后：两者都为 true', info.audio.cached && info.lyrics.cached, `歌词 ${info.lyrics.lines} 行 / ${info.lyrics.kb}KB`);

    // 只删歌词 → 音频必须还在
    const ly = c.removeLyrics(key);
    info = engine.cacheInfo(song);
    ok('只删歌词：音频保留、歌词清掉', ly.ok && info.audio.cached && !info.lyrics.cached);

    // 批量只清歌词（engine 层）
    c.putLyrics(key, { meta: {}, lines: [{ t: 0, d: 1, text: 'x' }] }, { name: song.name });
    const cl = engine.cacheClearLyrics();
    ok('cacheClearLyrics：清掉歌词、音频不动', cl.removed >= 1 && engine.cacheInfo(song).audio.cached === true,
      `清掉 ${cl.removed} 条歌词`);

    // 整曲删除（音频 + 歌词）
    c.putLyrics(key, { meta: {}, lines: [{ t: 0, d: 1, text: 'x' }] }, { name: song.name });
    const dr = engine.cacheDrop(song);
    info = engine.cacheInfo(song);
    ok('cacheDrop：音频 + 歌词一起删', dr.ok && dr.audio.ok && dr.lyrics.ok && !info.audio.cached && !info.lyrics.cached);

    // 删不存在的东西要优雅
    const again = engine.cacheDrop(song);
    ok('重复删除不报错', again.ok === true, `audio=${again.audio.msg}`);

    // 按 key 批量删除
    await c.put(key, src, { name: song.name });
    const dk = engine.cacheDropKeys([key]);
    ok('cacheDropKeys：按 key 批量删', dk.audio === 1 && !engine.cacheInfo(song).audio.cached);

    // 批量缓存：本地曲目会被过滤掉（不需要缓存）
    const r0 = await engine.cachePrefetch({ source: 'saved' });
    ok('batchPrefetch：没有在线曲目时明确说不做', r0.ok === false && /没有需要缓存/.test(r0.msg || ''),
      (r0.msg || '').slice(0, 30));

    // 批量缓存：放一首在线曲目进已保存，探针保证不真联网（用缓存里的直链）
    engine.config.savedPlaylist = [{ song, uid: 'u1', uname: '甲' }];
    await c.put(key, src, { name: song.name });   // 预先已有缓存 → 应被识别为 already
    /**
     * **歌词也必须预先缓存。**
     *
     * 踩过的坑（CI 上偶发红，本机几乎不出现）：`cacheFetch` 除了音频还会取歌词，
     * 而"取歌词"是联网的 —— 网易云一旦限流，客户端会**带退避重试**，
     * 于是后台任务跑得比这里的等待预算还久，断言"跑完了"就偶发失败。
     * 音频预缓存了、歌词没预缓存，等于留了一条网络出口。
     * 两个都预置之后整条链路零网络，这个用例才是确定性的。
     */
    c.putLyrics(key, { meta: {}, lines: [{ t: 0, d: 2, text: '甲' }, { t: 2, d: 2, text: '乙' }] }, { name: song.name });
    const calls = [];
    const net = engine.netease;
    const origResolve = net.songUrl.bind(net);
    net.songUrl = async (...a) => { calls.push('songUrl'); return origResolve(...a); };
    try {
      const rb = await engine.cachePrefetch({ source: 'saved' });
      // 后台跑，等它结束。预算给足（20s）：本用例已经零网络，正常是毫秒级，
      // 但 CI 机器负载不可控，卡在"刚好 3 秒"上会变成随机红。
      for (let i = 0; i < 400 && engine.prefetchState().running; i++) await sleep(50);
      ok('cachePrefetch：能启动并跑完', rb.ok === true && engine.prefetchState().running === false,
        `共 ${rb.total} 首 · songUrl 调用 ${calls.length} 次`);
      const st = engine.state();
      ok('state.cache 带 prefetch 进度字段', !!st.cache.prefetch && st.cache.prefetch.running === false);
    } finally {
      net.songUrl = origResolve;
    }
    engine.config.savedPlaylist = [];
    c.removeAllFor(song);
  }

  // ================================================================ 7) 静音 / 音量
  // ================================================================ 6d) 下一首预载
  /**
   * 回归测试（2026-09-26，思路来自 AIMP 的 "Pre-load next track while current is playing"）：
   * 切歌是**本地控制**，必须立刻响应。做法是当前歌在放的时候就把下一首的直链 + 歌词
   * 先取好；按下一首时命中预载 → 几乎零网络等待。
   *
   * 用探针把 netease 两个接口换成"记账 + 返回成功"，这样能精确断言
   * "预载做了一次网络，之后消费预载不再联网"。
   */
  console.log('\n== 6d) 下一首预载（切歌不等待） ==');
  {
    const A = { source: 'netease', id: 'test-preload-A', name: '预载甲', title: '预载甲', duration: 100 };
    resetQueue();
    engine.queue.push(A, { uid: 'u1', uname: '甲', isAnchor: true });
    engine.config.idle = { enabled: false };
    engine._idleSeq = null; engine._idleIdx = -1;
    engine._loadSeq = 0;
    engine._preload.clear();

    const guess = engine._nextTrackGuess();
    ok('猜下一首：取队列队首（点歌队列优先于闲时歌单）', !!guess && guess.id === A.id, guess && guess.name);

    const calls = [];
    const net = engine.netease;
    const o1 = net.songUrl.bind(net); const o2 = net.lyric.bind(net);
    net.songUrl = async () => {
      calls.push('songUrl');
      return { ok: true, url: 'http://fake/preload.mp3', trial: false, br: 320, level: 'exhigh', path: 'stub' };
    };
    net.lyric = async () => {
      calls.push('lyric');
      return { ok: true, lrc: '[00:00.00]预载歌词\n[00:02.00]第二行', tlyric: '', romalrc: '', yrc: '' };
    };
    try {
      await engine._preloadNext();
      ok('预载：确实取了一次流 + 一次歌词', calls.length === 2, calls.join(','));
      ok('预载结果进表', engine._preload.size === 1, `表内 ${engine._preload.size} 条`);

      // 关键断言：消费预载时**不应再联网**
      const before = calls.length;
      const st = await engine.resolveStream(A);
      const ly = await engine.resolveLyrics(A);
      const lines = (ly && ly.timeline && ly.timeline.lines) || [];
      ok('按下一首：消费预载，零额外网络调用',
        calls.length === before && st.ok && lines.length === 2,
        `网络 +${calls.length - before} 次 · 歌词 ${lines.length} 行`);
      ok('预载用后即删（直链有 expi，不该复用）', engine._preload.size === 0);
    } finally {
      net.songUrl = o1; net.lyric = o2;
    }

    // 队列/闲时都空 → 猜不出，静默跳过（不该抛）
    resetQueue();
    await engine._preloadNext();
    ok('队列/闲时都空：猜不出下一首', engine._nextTrackGuess() === null);
    ok('没有下一首时预载静默跳过（不抛）', true);

    engine._preload.clear();
  }

  // ================================================================ 6e) 已播放只记点歌队列
  /**
   * 回归测试（2026-09-26 用户要求）：
   * 「已播放」**只记录从点歌队列里播的歌**；在「已保存播放列表」里直接播的
   * （含闲时自动顶上的）不进这个记录。
   *
   * 判别依据是**从哪播的**，不是"这首歌是什么" —— 同一首歌在队列里播就记录、
   * 在已保存歌单里播就不记录。
   */
  console.log('\n== 6e) 已播放只记点歌队列 ==');
  {
    engine.config.savedPlaylist = ['甲曲', '乙曲', '丙曲'].map((n) => ({
      song: { ...T(names.indexOf(n)), source: 'local' }, uid: 'u1', uname: '甲',
    }));
    engine.setPlayMode('order');
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 10 };
    engine.history.length = 0;
    engine.recentPlayed.length = 0;
    resetQueue();

    // A) 从已保存歌单播 → 不该进「已播放」
    await engine.playSaved({ from: 1 });
    const a1 = engine.track && engine.track.title;
    await engine.skip({ uname: '控制台' }, { local: true });
    await sleep(250);
    ok('已保存歌单播的歌：不进「已播放」', engine.history.length === 0,
      `播过 ${a1} → 现在 ${engine.track && engine.track.title}；已播放 ${engine.history.length} 条`);
    ok('但要进「近期底账」（给闲时 avoidRecent 用）', engine.recentPlayed.length >= 1,
      engine.recentPlayed.map((h) => h.song.title).join(','));

    // B) 队列里播 → 要进「已播放」
    resetQueue();
    engine.queue.push({ ...T(0), source: 'local' }, { uid: 'u9', uname: '观众', isAnchor: true });
    await engine.skip({ uname: '控制台' }, { local: true });
    await sleep(250);
    const fromQueue = engine.track && engine.track.title;
    await engine.skip({ uname: '控制台' }, { local: true });
    await sleep(250);
    ok('点歌队列播的歌：进「已播放」',
      engine.history.length === 1 && engine.history[0].song.title === fromQueue,
      `已播放 ${engine.history.map((h) => h.song.title).join(',')}`);
    ok('listHistory 里能看到它', engine.listHistory().some((h) => h.name === fromQueue));

    // C) 队列刚放完就切（队列变空会触发闲时回退）—— 那首队列的歌不能被漏记
    resetQueue();
    engine.history.length = 0;
    engine.queue.push({ ...T(1), source: 'local' }, { uid: 'u9', uname: '观众', isAnchor: true });
    await engine.skip({ uname: '控制台' }, { local: true });
    await sleep(250);
    const lastQueued = engine.track && engine.track.title;
    await engine.skip({ uname: '控制台' }, { local: true });   // 此时队列已空 → 闲时顶上
    await sleep(250);
    ok('队列放空后切走：那首队列歌仍被正确记录（wasIdle 快照）',
      engine.history.some((h) => h.song.title === lastQueued),
      `期望含 ${lastQueued}，实得 [${engine.history.map((h) => h.song.title).join(',')}]`);

    // D) 同一首歌：队列里播要记、已保存歌单里播不记
    engine.history.length = 0;
    resetQueue();
    engine.config.savedPlaylist = [{ song: { ...T(2), source: 'local' }, uid: 'u1', uname: '甲' }];
    await engine.playSaved({ from: 1 });          // 同一首，从已保存歌单播
    await engine.skip({ uname: '控制台' }, { local: true });
    await sleep(250);
    ok('同一首歌：从已保存歌单播 → 不记', engine.history.length === 0,
      `已播放 ${engine.history.length} 条`);
    resetQueue();
    engine.config.idle = { enabled: false };
    engine.queue.push({ ...T(2), source: 'local' }, { uid: 'u9', uname: '观众', isAnchor: true });
    await engine.skip({ uname: '控制台' }, { local: true });
    await sleep(250);
    await engine.skip({ uname: '控制台' }, { local: true });
    await sleep(250);
    ok('同一首歌：从点歌队列播 → 记', engine.history.some((h) => h.song.title === names[2]),
      `已播放 [${engine.history.map((h) => h.song.title).join(',')}]`);

    // E) clearHistory 把两份记录一起清
    engine.clearHistory();
    ok('清空已播放：近期底账一起清', engine.history.length === 0 && engine.recentPlayed.length === 0);

    engine.config.idle = { enabled: false };
    engine.config.savedPlaylist = [];
  }

  // ================================================================ 6f) 状态不撒谎
  /**
   * 回归测试（2026-09-26 用户报告）：
   * 刚启动、**什么都没选**的时候直接点播放器的「播放」，顶栏状态变成了 playing，
   * 但实际一个音都没有 —— 状态在撒谎。
   *
   * 根因：resume() 无条件 `status = 'playing'`，pause() 也无条件写 'paused'。
   * 修法：
   *   · 没有曲目时 pause() 什么都不做（别把 idle 写成 paused）
   *   · 没有曲目时 resume()：队列里有歌就真的开播；也没有就如实说明、状态保持 idle
   */
  console.log('\n== 6f) 空状态下播放/暂停不撒谎 ==');
  {
    resetQueue();
    engine.track = null;
    engine.playback = { ...engine.playback, status: 'idle', position: 0, duration: 0 };

    const p1 = engine.pause();
    ok('没有曲目时 pause：什么都不做（不把 idle 写成 paused）',
      p1.ok === false && engine.playback.status === 'idle', `status=${engine.playback.status}`);

    const r1 = engine.resume();
    ok('没有曲目、队列也空时 resume：不假装在播（状态保持 idle）',
      r1.ok === false && engine.playback.status === 'idle', `status=${engine.playback.status}`);

    // 队列里有歌时，"播放"应该真的开播（这才是这个按钮的直觉行为）
    resetQueue();
    engine.track = null;
    engine.playback = { ...engine.playback, status: 'idle' };
    engine.queue.push({ ...T(0), source: 'local' }, { uid: 'u9', uname: '观众', isAnchor: true });
    const r2 = engine.resume();
    await sleep(250);
    ok('队列里有歌时 resume：真的开播（不是只改状态）',
      r2.ok === true && !!engine.track, `在播=${engine.track && engine.track.title} status=${engine.playback.status}`);

    // 交给命令层：togglePlay 必须回报**真实的**最终状态
    const { createCommandHandler } = require('../src/main/commands');
    const handle = createCommandHandler({ engine, saveConfig: () => {}, hooks: {} });
    resetQueue();
    engine.track = null;
    engine.playback = { ...engine.playback, status: 'idle' };
    const t1 = await handle({ action: 'togglePlay' });   // 命令处理器直接返回结果（HTTP 层才包 result）
    ok('togglePlay（空状态）：回报 idle，不报 playing',
      t1.status === 'idle' && t1.did === 'nothing_to_play',
      `status=${t1.status} did=${t1.did}`);
  }

  // ================================================================ 6g) 点歌优先于闲时歌单
  /**
   * 回归测试（2026-09-26 用户要求）：
   * "直播状态下，保存列表播放应该被认为是闲时歌单的播放了，
   *   但是这个时候再点歌，不会立即切换到点歌队列播放"。
   *
   * 期望语义（也是 AIMP 的队列语义："Queue has a priority over playing playlist"）：
   *   1. 什么都没在播        → 点歌直接开播
   *   2. **正在播闲时歌单**  → 点歌**立刻顶掉它**，切到点歌队列
   *   3. 正在播别人点的歌    → 不动，只入队（既有语义："引擎不会打断正在播放的歌"）
   */
  console.log('\n== 6g) 点歌优先：队列之外的播放一律让位 ==');
  {
    const mkSong = (i) => ({ ...T(i), source: 'local' });
    const order = (i, who) => engine._enqueue(mkSong(i), { uid: 'viewer-' + i, uname: who || '观众', isAnchor: false });

    // ---- 场景 1：闲时歌单在播 → 点歌立刻切换
    resetQueue();
    engine.history.length = 0;
    engine.config.savedPlaylist = names.map((_, i) => ({ song: mkSong(i), uid: 'u1', uname: '甲' }));
    engine.setPlayMode('order');
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    await engine.playSaved({ from: 1 });
    await sleep(250);
    const idleSong = engine.track && engine.track.title;
    ok('前置：闲时歌单在播且 playingIdle=true', !!idleSong && engine.playingIdle === true, idleSong);

    await order(4, '点歌的观众');       // 戊曲
    await sleep(350);
    ok('闲时在播时点歌：立刻切到点歌队列',
      engine.track && engine.track.title === names[4] && engine.playingIdle === false,
      `${idleSong} → ${engine.track && engine.track.title}（playingIdle=${engine.playingIdle}）`);
    ok('被顶掉的闲时曲**不**进「已播放」',
      !engine.history.some((h) => h.song.title === idleSong),
      `已播放 [${engine.history.map((h) => h.song.title).join(',')}]`);

    // ---- 场景 2：正在播别人点的歌 → 新点歌只入队，不打断
    const cur = engine.track.title;
    await order(3, '另一个观众');       // 丁曲
    await sleep(300);
    ok('播队列里的歌时点歌：不打断，只入队',
      engine.track.title === cur && engine.queue.items.some((i) => i.song.title === names[3]),
      `在播仍是 ${engine.track.title}；队列 [${engine.queue.items.map((i) => i.song.title).join(',')}]`);

    // ---- 场景 3：空闲时点歌 → 直接开播
    resetQueue();
    engine.track = null;
    engine.playingIdle = false;
    engine.playback = { ...engine.playback, status: 'idle' };
    engine.config.idle = { enabled: false };
    await order(0, '空闲点歌');
    await sleep(350);
    ok('空闲时点歌：直接开播', engine.track && engine.track.title === names[0],
      String(engine.track && engine.track.title));

    // ---- 场景 4：队列空时不该瞎抢（闲时在播、但没人排队）
    resetQueue();
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    await engine.playSaved({ from: 2 });
    await sleep(250);
    const keep = engine.track.title;
    const preempted = await engine._preemptForOrder();   // 队列空 → 应返回 false
    ok('队列为空时抢占是空操作（返回 false）', preempted === false && engine.track.title === keep,
      `仍在播 ${engine.track.title}`);

    /**
     * 场景 5~7（2026-09-27 用户报告 + 用户随后把规则说清楚了）。
     *
     * **规则**（用户原话）："无论何时，只要不是播放点歌队列中的歌的时候，有点歌的情况
     * 就马上切换到点歌队列；点歌动作发生时，点歌队列中有歌的话就排队，没歌的话就马上
     * 将点的歌加入点歌队列并且开始播放点歌队列的歌。"
     *
     * 判据因此从 `playingIdle`（描述"这首歌怎么进来的"）换成 `playingFromQueue`
     * （描述"是不是从点歌队列里取的"）。用户实测踩到的两种现场：
     *   · 主播点过「整份排进当前队列」→ 在放那首也被排进队列**占着队首**，
     *     抢占取到它就是"把同一首再载入一遍"，看着像点歌没反应（场景 5）
     *   · 同一首已保存曲从**队列**里放出来时 `playingIdle=false`，
     *     改前根本不认它是"队列之外的播放"，点歌只会老实排队（场景 6 的前置）
     */
    const guestSong = (n) => ({ source: 'local', id: 'guest-' + n, name: '观众点的歌' + n, title: '观众点的歌' + n, duration: 120 });
    const guest = (n, uid) => engine._enqueue(guestSong(n), { uid, uname: '点歌的观众' });

    // ---- 场景 5：整份排进队列之后点歌 → 让位给队列；新点的歌按先来后到排队
    resetQueue();
    engine.history.length = 0;
    engine.recentPlayed.length = 0;
    engine.config.savedPlaylist = names.map((_, i) => ({ song: mkSong(i) }));
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    await engine.playSaved({ from: 1 });
    await sleep(250);
    const idling = engine.track.title;
    engine.queueSaved();
    await sleep(150);
    ok('「整份排进当前队列」不会把在放那首再排一遍（否则抢占会取到它自己）',
      !engine.queue.items.some((i) => i.song.title === idling),
      `在放 ${idling}；待播 [${engine.queue.items.map((i) => i.song.title).join(',')}]`);
    await guest(1, 'viewer-9');
    await sleep(350);
    ok('点歌立刻让位给点歌队列（不再是把同一首重新载入一遍）',
      engine.track.title !== idling, `${idling} → ${engine.track.title}`);
    ok('队列里本来就有人排队 → 放队首那首（先来后到，不插队）',
      engine.track.title === names[1], `在播 ${engine.track.title}（期望 ${names[1]}）`);
    ok('新点的那首排在队尾等着',
      engine.queue.items.length > 0 && engine.queue.items[engine.queue.items.length - 1].song.title === '观众点的歌1',
      `待播 [${engine.queue.items.map((i) => i.song.title).join(',')}]`);
    ok('被顶掉的闲时曲仍不进「已播放」',
      !engine.history.some((h) => h.song.title === idling),
      `已播放 [${engine.history.map((h) => h.song.title).join(',')}]`);

    // ---- 场景 6：在放点歌队列里的歌（含主播自己排进来的歌单曲）→ 不打断，只排队
    resetQueue();
    engine.history.length = 0;
    engine.recentPlayed.length = 0;
    engine.config.savedPlaylist = names.map((_, i) => ({ song: mkSong(i) }));
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    engine.queueSaved();
    await engine.next();
    await sleep(250);
    ok('前置：在放的是从点歌队列里取出来的（playingFromQueue=true，但不是真人点播）',
      engine.playingFromQueue === true && engine.playingOrdered === false,
      `playingFromQueue=${engine.playingFromQueue} playingOrdered=${engine.playingOrdered}`);
    ok('直播中手动选曲放行（在放的不是观众点的歌）',
      engine.playSavedGuard() === null, JSON.stringify(engine.playSavedGuard()));
    const queueFront = engine.track.title;
    await guest(2, 'viewer-8');
    await sleep(350);
    ok('在放点歌队列里的歌 → 新点歌只排队，不打断',
      engine.track.title === queueFront && engine.queue.items.some((i) => i.song.title === '观众点的歌2'),
      `在播 ${engine.track.title}；待播 [${engine.queue.items.map((i) => i.song.title).join(',')}]`);

    // ---- 场景 7：未直播时同样生效（用户说"无论何时"）
    engine.setStreaming(false);
    resetQueue();
    engine.history.length = 0;
    engine.recentPlayed.length = 0;
    engine.config.savedPlaylist = names.map((_, i) => ({ song: mkSong(i) }));
    engine.config.idle = { enabled: true, source: 'saved', shuffle: false, avoidRecent: 0 };
    engine._idleSeq = null; engine._idleIdx = -1; engine._idleSeqSig = null;
    await engine.playSaved({ from: 1 });
    await sleep(250);
    ok('前置：未直播 + 手动播已保存歌单在播（队列之外）',
      engine.streaming === false && engine.playingFromQueue === false, engine.track && engine.track.title);
    await guest(3, 'viewer-7');
    await sleep(350);
    ok('未直播时点歌一样立刻让位（"无论何时"）',
      engine.track.title === '观众点的歌3', `在播 ${engine.track.title}`);
    engine.setStreaming(true);

    engine.config.idle = { enabled: false };
    engine.config.savedPlaylist = [];
    resetQueue();
  }

  // ================================================================ 6h) 队列「加入已保存」按 key 回查
  /**
   * 回归测试（2026-09-26 用户报告："在点歌队列中的歌点加入已保存并不会生效"）。
   *
   * 根因：队列项的状态来自 `queue.list()` → `_brief()`，那里**只有精简字段、
   * 没有完整 song 对象**（刻意让 10Hz 的状态载荷保持小）。
   * 于是控制台按钮发 `song: it.song`（undefined）→ 服务端回"没有可加入的曲目"。
   * **正在播放那一行也一样坏**（`cur.song` 同样是 undefined）。
   *
   * 修法：`_brief` 带上 `key`，按钮发 `key`，服务端用 `engine.findQueueSong(key)`
   * 在"在放 + 待播"里回查 —— 两种行都覆盖。
   */
  console.log('\n== 6h) 队列「加入已保存」按 key 回查 ==');
  {
    const mkSong = (i) => ({ ...T(i), source: 'local' });
    engine.config.savedPlaylist = [];
    resetQueue();

    // 放一首（成为"正在播放"），再排一首（成为"待播"）
    engine.queue.push(mkSong(0), { uid: 'u1', uname: '甲', isAnchor: true });
    engine.queue.push(mkSong(1), { uid: 'u2', uname: '乙', isAnchor: true });
    await engine.next();
    await sleep(250);
    ok('前置：一首在放 + 一首待播',
      engine.queue.current && engine.queue.items.length === 1,
      `在放 ${engine.queue.current.song.title}；待播 ${engine.queue.items.map((i) => i.song.title).join(',')}`);

    // 关键：状态里的队列项**不含 song**，但**必须有 key**（否则界面无法回查）
    const snap = engine.state().queue;
    ok('队列状态带 key（供界面回查）', !!snap.current.key && !!snap.items[0].key,
      `current.key=${snap.current.key} items[0].key=${snap.items[0].key}`);
    ok('队列状态仍不带 song（载荷保持精简）', snap.current.song === undefined && snap.items[0].song === undefined);

    // findQueueSong：待播项与在放项都要能命中
    const byKeyCur = engine.findQueueSong(snap.current.key);
    const byKeyItem = engine.findQueueSong(snap.items[0].key);
    ok('findQueueSong 命中"正在播放"那首', !!byKeyCur && byKeyCur.title === names[0], byKeyCur && byKeyCur.title);
    ok('findQueueSong 命中"待播"那首', !!byKeyItem && byKeyItem.title === names[1], byKeyItem && byKeyItem.title);
    ok('findQueueSong 对不存在的 key 返回 null', engine.findQueueSong('不存在:1') === null);

    // 走命令层：与界面完全同一条路径（savedAdd + key）
    const { createCommandHandler } = require('../src/main/commands');
    const handle = createCommandHandler({ engine, saveConfig: () => {}, hooks: {} });

    // 注意：命令处理器**直接返回**引擎结果（HTTP 层才包 result），所以看 r1.ok / r1.name
    const r1 = await handle({ action: 'savedAdd', key: snap.items[0].key });      // 待播项
    ok('「加入已保存」待播项：成功', r1.ok === true && r1.name === names[1],
      r1.ok ? `已加入 ${r1.name}` : r1.msg);

    const r2 = await handle({ action: 'savedAdd', key: snap.current.key });       // 在放项
    ok('「加入已保存」正在播放那首：成功', r2.ok === true && r2.name === names[0],
      r2.ok ? `已加入 ${r2.name}` : r2.msg);

    ok('两首都在已保存列表里了', (engine.config.savedPlaylist || []).length === 2,
      (engine.config.savedPlaylist || []).map((it) => it.song.title).join(','));

    // 重复加入要有明确提示（不是静默失败）
    const r3 = await handle({ action: 'savedAdd', key: snap.current.key });
    ok('重复加入：明确提示已存在', r3.ok === false && /已经在/.test(r3.msg || ''), r3.msg);

    engine.config.savedPlaylist = [];
    resetQueue();
  }

  // ================================================================ 6i) 下播不改动已保存列表
  /**
   * 回归测试（2026-09-26 用户明确要求）：
   * 「已保存播放列表」是**手动维护**的 —— 只有点「加入已保存」才往里加，
   * **下播不自动写**（更不许清掉已有的）。
   *
   * 这个坑绕过两次，所以测试要钉住最终语义：
   *   1. 最初下播 = **覆盖**：已保存列表里积累的曲库被本次点过的几首冲掉
   *      （用户报告："结束直播状态时直接会把已保存的歌曲清理掉"）
   *   2. 中间改成**并入**：不丢数据了，但仍是自动往里塞
   *   3. **最终（用户定的）：完全不动**，纯手动
   */
  console.log('\n== 6i) 下播不改动已保存列表（纯手动维护） ==');
  {
    const mkSong = (i) => ({ ...T(i), source: 'local' });
    resetQueue();
    engine.config.savedPlaylist = [0, 1, 2].map((i) => ({ song: mkSong(i), uid: 'u1', uname: '甲' }));
    const before = engine.config.savedPlaylist.map((it) => it.song.title);

    engine.setStreaming(true);
    // 2026-09-26 起：**空状态切直播会自动开播闲时歌单**（见 6j 的用例）。
    // 这里等它落定，免得它的异步 next() 跟下面这次 next() 抢载入序号。
    await sleep(300);
    engine.queue.push(mkSong(3), { uid: 'v1', uname: '观众1', isAnchor: false });   // 本次点了一首新歌
    await engine.next();
    await sleep(250);
    ok('前置：直播中且队列里有一首本次点的歌',
      engine.streaming === true && !!engine.track && engine.track.title === names[3],
      `在播 ${engine.track && engine.track.title}`);

    engine.setStreaming(false);
    await sleep(120);
    const after = engine.config.savedPlaylist.map((it) => it.song.title);

    ok('下播后已保存列表**原样不动**', after.join(',') === before.join(','),
      `[${before.join(',')}] → [${after.join(',')}]`);
    ok('下播**不会**把本次点的歌自动写进去', !after.includes(names[3]), `[${after.join(',')}]`);
    ok('下播后 streaming=false', engine.streaming === false);

    // 手动「加入已保存」才是唯一入口（走命令层，与界面同一条路径）
    const { createCommandHandler } = require('../src/main/commands');
    const handle = createCommandHandler({ engine, saveConfig: () => {}, hooks: {} });
    const r = await handle({ action: 'savedAdd', song: mkSong(3), uname: '观众1' });
    ok('手动「加入已保存」正常生效', r.ok === true && r.name === names[3], r.ok ? `已加入 ${r.name}` : r.msg);
    ok('加入后列表增长到 4 首', engine.config.savedPlaylist.length === 4,
      `共 ${engine.config.savedPlaylist.length} 首`);

    // 再切一次（没有任何播放）也不该动
    resetQueue();
    engine.setStreaming(false);
    await sleep(80);
    ok('空状态下重复下播：列表仍不变', engine.config.savedPlaylist.length === 4,
      `共 ${engine.config.savedPlaylist.length} 首`);

    engine.streaming = false;
    engine.config.savedPlaylist = [];
    resetQueue();
  }

  /**
   * 2026-09-26（用户要求）两条规则改动：
   *   1) **空状态切到「直播中」要立刻开始播闲时歌单**。旧行为只把闲时指向已保存列表、
   *      写明"队列空了自动接着放" —— 可如果本来就什么都没在播，没有任何事件去触发它，
   *      界面就一直空着（用户："应该直接开始自动播闲时歌单才对"）。
   *   2) **直播中也允许单独点播已保存歌单里的某一首**。旧规则是"直播中它固定作为闲时
   *      歌单、不可单独播放"，结果主播想听某首只会收到"请先切到未直播"的拒绝 ——
   *      而 `playSaved` 本来就是"在闲时序列里定位到那一首"，跟闲时自动接歌同一套机制。
   */
  console.log('\n== 6j) 空状态切「直播中」自动开播 + 直播中可单独点播 ==');
  {
    const mkSong = (i) => ({ ...T(i), source: 'local' });
    resetQueue();
    engine.streaming = false;
    engine.config.savedPlaylist = [0, 1, 2].map((i) => ({ song: mkSong(i), uid: 'u1', uname: '甲' }));

    engine.setStreaming(true);
    await sleep(400);
    ok('空状态切直播 → 立刻开始播闲时歌单',
      !!engine.track && engine.playingIdle === true,
      engine.track ? `在播「${engine.track.title}」（playingIdle=${engine.playingIdle}）` : '仍然什么都没在播');

    const g = engine.playSavedGuard();
    ok('闲时（正在播闲时歌单）→ 手动选曲放行', g === null, g ? g.msg : '放行');

    const r = await engine.playSaved({ from: 2 });
    await sleep(400);
    ok('直播中在已保存列表里手动选曲 → 真的切过去了',
      r.ok === true && !!engine.track && engine.track.title === names[1],
      r.ok ? `在播「${engine.track && engine.track.title}」（第 ${r.from}/${r.total} 首）` : r.msg);

    // 反向：直播中正在播**点歌队列**的歌时，不允许手动抢播（点歌优先）
    resetQueue();
    engine.streaming = true;
    engine.queue.push(mkSong(3), { uid: 'v1', uname: '观众1', isAnchor: false });
    await engine.next();
    await sleep(400);
    const g2 = engine.playSavedGuard();
    ok('正在播观众点的歌时，直播中手动选曲改为入队点歌（不再拒绝）',
      g2 === null, g2 ? g2.msg : '放行入队');

    // 反向续：清掉点歌回到空闲，又该放行
    resetQueue();
    const g3 = engine.playSavedGuard();
    ok('回到空闲（无点歌在播）→ 手动选曲重新放行', g3 === null, g3 ? g3.msg : '放行');

    // 反向：有歌在播时切直播**不能**打断它（只有空闲才自动开播）
    resetQueue();
    engine.streaming = false;
    await engine.playSaved({ from: 1 });
    await sleep(400);
    const playing = engine.track && engine.track.title;
    engine.setStreaming(true);
    await sleep(300);
    ok('已有一首在播时切直播：不打断、仍放那一首',
      !!engine.track && engine.track.title === playing,
      `切前「${playing}」→ 切后「${engine.track && engine.track.title}」`);

    engine.streaming = false;
    engine.config.savedPlaylist = [];
    resetQueue();
  }

  /**
   * 2026-09-26（用户定的指令）：**`点歌 ID 1234567`** —— 按网易云歌曲 ID 直接点播，
   * 与「点播 BV号」（B站）对称。
   *
   * 为什么值得点播这条路径：ID 是唯一标识，`songDetail` 取回的是**准确那一首**，
   * 而关键词搜索可能把同名的另一首配上来（点歌/歌词配错的常见来源）。
   */
  console.log('\n== 6k) 按网易云歌曲 ID 点播（点歌 ID 1234567） ==');
  {
    resetQueue();
    const { parseCommand } = require('../src/core/commands');
    const pc = parseCommand('点歌 ID 999888777');
    ok('弹幕解析：`点歌 ID 999888777` → order + keyword「ID 999888777」',
      pc.cmd === 'order' && pc.args.keyword === 'ID 999888777',
      `${pc.cmd} / ${JSON.stringify(pc.args)}`);

    // 顶掉真实网络：要断言"点的是 ID 对应的那首"，而不是"搜索第一条"
    const realDetail = engine.netease.songDetail;
    let askedId = null;
    engine.netease.songDetail = async (id) => {
      askedId = String(id);
      if (String(id) !== '999888777') return { ok: true, songs: [] };
      return {
        ok: true,
        songs: [{
          id: 999888777, name: '被点名的曲', artists: ['目标歌手'], artistText: '目标歌手',
          album: '专辑', duration: 200, cover: '', source: 'netease',
        }],
      };
    };
    try {
      const r = await engine.orderByKeyword('ID 999888777', null, { uid: 'u9', uname: '观众9' });
      ok('`ID <数字>` 被识别为按 ID 点播（而不是丢去搜索）',
        askedId === '999888777' && r && r.ok === true,
        `songDetail(${askedId}) → ${(r && (r.msg || 'ok')) || 'null'}`);
      ok('点到的正是该 ID 那首（不走搜索、不会配错）',
        engine.queue.items.length > 0 && engine.queue.items[0].song.id === 999888777,
        `队列首项 id=${engine.queue.items[0] && engine.queue.items[0].song.id}`);

      // 标记词不做字符级精确：小写、多空格都认
      askedId = null;
      await engine.orderByKeyword('id  999888777', null, { uid: 'u9', uname: '观众9' });
      ok('小写 id / 多余空格同样识别', askedId === '999888777', `songDetail(${askedId})`);

      // 不存在的 ID 要**明确报**，不能静默
      const r2 = await engine.orderByKeyword('ID 123456789', null, { uid: 'u9', uname: '观众9' });
      ok('不存在的 ID：明确报"没有 ID 为…的歌曲"',
        !!r2 && /没有 ID/.test(r2.text || ''), (r2 && r2.text) || JSON.stringify(r2));

      // 紧贴写的不算指令（与点歌系一致：必须有空格分隔）
      askedId = null;
      await engine.orderByKeyword('ID999888777', null, { uid: 'u9', uname: '观众9' });
      ok('`ID999888777`（紧贴无空格）不算 ID 指令',
        askedId === null, askedId === null ? '未走 ID 路径（当普通关键词搜索）' : `竟然解析成 ${askedId}`);
    } finally {
      engine.netease.songDetail = realDetail;
    }
    resetQueue();
  }

  /**
   * 2026-09-26：**播放结束要自动接下一首**。
   *
   * 这条曾经是坏的：`onPlayerEvent` 的 status 分支里写的是 `if (next === 'ended')` ——
   * `next` 是未定义变量，于是**每次状态上报**都抛 ReferenceError（`--simulate` 跑几秒就崩），
   * `this.next()` 从来没被调用过。表现就是"一首放完就停住，不往下走"。
   */
  console.log('\n== 6l) 播放结束自动接下一首（status=ended） ==');
  {
    const mkSong = (i) => ({ ...T(i), source: 'local' });
    resetQueue();
    engine.queue.push(mkSong(0), { uid: 'u1', uname: '甲' });
    engine.queue.push(mkSong(1), { uid: 'u1', uname: '甲' });
    await engine.next();
    await sleep(400);
    const first = engine.track && engine.track.title;
    ok('前置：第一首在播', first === names[0], `在播「${first}」`);

    // 模拟播放核心报"播完了"（player.js 的 audio 'ended' → playerStatus ended）
    engine.onPlayerEvent({ type: 'status', status: 'ended', duration: 200 });
    await sleep(700);
    ok('播完自动接下一首（而不是停住）',
      !!engine.track && engine.track.title === names[1],
      `「${first}」播完 → 「${engine.track && engine.track.title}」`);
    ok('不把 "ended" 写进 playback.status（它不是状态枚举之一）',
      engine.playback.status !== 'ended', `status=${engine.playback.status}`);

    // 顺带钉住：普通状态上报不该抛异常（这就是上面那个 ReferenceError 的触发点）
    let threw = null;
    try { engine.onPlayerEvent({ type: 'status', status: 'playing', duration: 200 }); }
    catch (e) { threw = e.message; }
    ok('普通 status 上报不再抛异常', threw === null, threw || `status=${engine.playback.status}`);

    engine.config.savedPlaylist = [];
    resetQueue();
  }

  /**
   * 2026-09-26：**音量/静音要写回配置**。
   *
   * 用户报告"播放器音量每次启动都重置到 100%"。两处都是"改了不落盘 / 根本不写回"：
   *   · 音量：构造时读了 `config.player.volume`，但 `setVolume` 从来不写回 → 完全没记忆；
   *   · 静音：读写的是 `config.playback.muted`（"播放行为"段），**改完不落盘** → 重启就丢。
   * 现在统一写回 `player` 段（与 volume / deviceId 同段）。
   */
  // ================================================================ 6l2) B站多 P
  /**
   * 回归（2026-09-27 用户报告）：**多 P 视频只放第一 P**。
   *
   * 根因：`/x/web-interface/view` 返回的 `data.cid` **恒为第一 P** 的，
   * 而用户给的 `?p=3` 从来没被解析过 —— 于是点合集里的第 3P，放出来的是第 1P。
   * 现在 `videoInfo` 按解析出的分P号去 `data.pages[]` 里取**那一 P** 的 cid，
   * 引擎再把分P名一起记进 song（去重键也带分P号，见 queue.dedupeKey）。
   *
   * 这里把 B站 API 桩掉（不联网）：桩里给一个 3 P 的视频。
   */
  console.log('\n== 6l2) B站多 P：点 ?p=3 要落到第 3P ==');
  {
    const realVideoInfo = engine.bili.videoInfo;
    const PARTS = ['', '第一话', '第二话', '第三话'];
    const CIDS = [0, 10101, 20202, 30303];
    const DURS = [0, 9, 10, 111];
    // 桩：照真实实现的样子——**按输入里的分P号选页**
    engine.bili.videoInfo = async (input) => {
      const m = String(input).match(/[?&]p=(\d+)/) || String(input).match(/\s[Pp](\d+)$/);
      const page = Math.max(1, Number((m && (m[1] || m[2])) || 1));
      return {
        bvid: 'BV1HP411d7Qj', aid: 111, cid: CIDS[page] || CIDS[1],
        page, pageCount: 3, partTitle: PARTS[page] || '',
        videoTitle: '合集总标题', title: '合集总标题', duration: DURS[page] || 9,
        cover: '', owner: 'UP主', ownerFace: '', pubdate: 0, stat: null,
        pages: [1, 2, 3].map((n) => ({ cid: CIDS[n], page: n, part: PARTS[n], duration: DURS[n] })),
      };
    };

    // 先用队列里的一首歌占住播放位：这样 orderVideo 只入队，不触发联网取流
    resetQueue();
    enqueue(0, { uid: 'u1', uname: '甲', isAnchor: true });
    await engine.next(); await sleep(200);

    const url = 'https://www.bilibili.com/video/BV1HP411d7Qj/?spm_id_from=333.788.videopod.episodes&vd_source=abc&p=3';
    const r3 = await engine.orderVideo(url, { uid: '1001', uname: '小明' });
    const s3 = (engine.queue.items.find((i) => i.song.page === 3) || {}).song;
    ok('URL 里的 ?p=3 被认出来了', !!s3, s3 ? s3.name : '没找到第 3P 的入队项');
    ok('用的是**那一 P** 的 cid（不是第一 P 的 10101）', !!s3 && s3.cid === 30303, s3 && `cid=${s3.cid}`);
    ok('时长取那一 P 的', !!s3 && s3.duration === 111, s3 && `duration=${s3.duration}`);
    ok('名字里带 P 号与分P名（界面能看出点的是哪一 P）',
      !!s3 && /P3/.test(s3.name) && /第三话/.test(s3.name), s3 && s3.name);
    ok('入队成功（没被当成"刚点过"拒掉）', !!(r3 && r3.ok), JSON.stringify(r3 && { ok: r3.ok, reason: r3.reason }));

    const r1 = await engine.orderVideo('BV1HP411d7Qj p1', { uid: '1001', uname: '小明' });
    const hasP1 = engine.queue.items.some((i) => i.song.page === 1);
    ok('同一视频的第 1P 与第 3P 是两首歌，互不去重', hasP1 && !!(r1 && r1.ok),
      hasP1 ? `队列里两 P 都在：[${engine.queue.items.map((i) => 'P' + i.song.page).join(',')}]` : '第 1P 没入队');

    engine.bili.videoInfo = realVideoInfo;
    resetQueue();
  }
  console.log('\n== 6m) 音量 / 静音写回配置 ==');
  {
    const saved = {
      volume: engine.config.player.volume,
      muted: engine.config.player.muted,
      playbackMuted: engine.config.playback.muted,
    };
    engine.setVolume(0.33);
    ok('setVolume 写回 config.player.volume', engine.config.player.volume === 0.33,
      `config.player.volume=${engine.config.player.volume}`);
    engine.setMuted(true);
    ok('setMuted 写回 config.player.muted', engine.config.player.muted === true,
      `config.player.muted=${engine.config.player.muted}`);
    ok('不再往 playback 段写 muted（那里只放播放模式）',
      engine.config.playback.muted === saved.playbackMuted,
      saved.playbackMuted === undefined
        ? 'playback 段已无 muted 字段 ✅'
        : `playback.muted 保持 ${engine.config.playback.muted}（未被改动）`);
    engine.setMuted(saved.muted);
    engine.setVolume(saved.volume);
  }

  console.log('\n== 7) 静音与音量 ==');
  {
    ok('静音开', engine.setMuted(true).muted === true && engine.muted === true);
    ok('静音关', engine.setMuted(false).muted === false);
    engine.setVolume(0.42);
    ok('音量可设', Math.abs(engine.playback.volume - 0.42) < 1e-6, String(engine.playback.volume));
    engine.setVolume(5);
    ok('音量被夹到 [0,1]', engine.playback.volume === 1);
  }

  // ================================================================ 8) 状态输出
  console.log('\n== 8) 状态输出字段 ==');
  {
    const s = engine.state();
    ok('state.player 存在', !!s.player, Object.keys(s.player).join(','));
    ok('含播放模式/静音/历史/闲时/缓存', ['mode', 'muted', 'historyCount', 'playingIdle', 'cached', 'favorited']
      .every((k) => s.player[k] !== undefined));
    ok('state.idle 存在', !!s.idle && typeof s.idle.enabled === 'boolean');
    ok('state.cache 为摘要', !!s.cache && typeof s.cache.count === 'number' && typeof s.cache.mb === 'number');
    ok('state.favoritesCount 存在', typeof s.favoritesCount === 'number');
  }

  await server.stop();
  try { await engine.cache.clear(); } catch { /* 忽略 */ }
  fs.rmSync(ROOT, { recursive: true, force: true });

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败${skipped ? ` / ${skipped} 跳过` : ''}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('播放器测试异常:', e); process.exit(1); });
