/* ==========================================================================
   audio-fx.js — 声音处理的**纯函数**（WebAudio 均衡 / 淡入淡出 / 静态响度）
   --------------------------------------------------------------------------
   为什么单独一份：这些规则必须能在 node:test 里直接验证（不依赖 DOM / 音频硬件），
   同时被两个窗口共用：
     · 播放核心窗 player.js —— 只负责把这里算出的数字写进 GainNode / BiquadFilter；
     · 控制台 audio-fx-ui.js —— 只负责把表单规整成同一份配置并展示读数与状态。
   UMD：浏览器挂 window.NekoAudioFx，Node 里 module.exports。

   信号链（player.js 里实现）：
     source ─┬→ analyser（AGC 测量点，保持"测增益前"）
             └→ agcGain → EQ×5 → loudGain → fadeGain → volGain → muteGain → destination
   本文件只描述每个节点的目标值，不接触 AudioContext。

   不伪造原则：响度归一化只消费曲目对象里**真实存在的** ReplayGain / LUFS 标签；
   在线曲、无标签、标签非法一律 gain=0 dB，并在 reason 里说明原因。
   ========================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NekoAudioFx = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ------------------------------------------------------------ 均衡器定义 */
  /** 5 段：低频搁架 / 三段峰值 / 高频搁架。Q 只对 peaking 生效（shelf 忽略 Q）。 */
  var BANDS = [
    { key: 'low', label: '低频', freq: 80, type: 'lowshelf' },
    { key: 'lowmid', label: '中低', freq: 250, type: 'peaking', q: 1.0 },
    { key: 'mid', label: '中频', freq: 1000, type: 'peaking', q: 1.0 },
    { key: 'highmid', label: '中高', freq: 4000, type: 'peaking', q: 1.0 },
    { key: 'high', label: '高频', freq: 12000, type: 'highshelf' },
  ];

  /** 每段增益硬限制（dB）：超出即钳制，不写进 AudioParam。 */
  var GAIN_MIN_DB = -12;
  var GAIN_MAX_DB = 12;

  /** 预设增益（dB），顺序与 BANDS 一致：低 / 中低 / 中 / 中高 / 高。 */
  var PRESETS = [
    { id: 'flat', label: '原声（平直）', gains: [0, 0, 0, 0, 0] },
    { id: 'pop', label: '流行', gains: [2.5, 1, -1, 1.5, 2.5] },
    { id: 'rock', label: '摇滚', gains: [4, 1.5, -1.5, 2, 3] },
    { id: 'jazz', label: '爵士', gains: [2.5, 1, 0, 1.5, 2.5] },
    { id: 'classical', label: '古典', gains: [1.5, 0, 0, 1, 2] },
    { id: 'bass', label: '低音增强', gains: [6, 3, 0, -0.5, -1] },
    { id: 'vocal', label: '人声', gains: [-2.5, 0, 3, 3, 1] },
    { id: 'electronic', label: '电子', gains: [4, 1, -1, 2, 3] },
    { id: 'custom', label: '自定义', gains: null },
  ];

  /* ------------------------------------------------------------ 淡入淡出 */
  var FADE_MAX_MS = 3000;
  var FADE_DEFAULT_IN_MS = 250;
  var FADE_DEFAULT_OUT_MS = 180;

  /* ------------------------------------------------------------ 响度归一化 */
  /** 静态增益允许范围：过大的提升可能削波，过大的衰减等于把歌压没。 */
  var LOUD_MIN_DB = -15;
  var LOUD_MAX_DB = 6;
  /** LUFS 目标参考电平（只用于带 integrated LUFS 标签的曲目换算增益）。 */
  var LOUD_TARGET_LUFS = -16;

  /** 说明给用户听的无缝现状——不夸大：单 audio + 单 AudioContext，无法样本级 gapless。 */
  var GAPLESS_NOTE = '衔接方式：单 audio 链 + 常驻音频图，收到切歌指令后同一个任务里立即换源起播（快速交接），切歌不等淡出。不是样本级无缝：下一首的预解析/双缓冲需主进程下发下一首地址后才能实现。';

  function clampNumber(v, lo, hi, fallback) {
    var n = typeof v === 'number' ? v : Number(v);
    if (!isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  }

  function normalizeGains(arr) {
    var out = [];
    for (var i = 0; i < BANDS.length; i++) {
      var v = Array.isArray(arr) ? arr[i] : undefined;
      var n = clampNumber(v, GAIN_MIN_DB, GAIN_MAX_DB, 0);
      // 0.5 dB 步进，避免浮点尾巴
      out.push(Math.round(n * 2) / 2);
    }
    return out;
  }

  function presetById(id) {
    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].id === id) return PRESETS[i];
    return null;
  }

  /** 把任意输入规整成合法均衡状态：{enabled, preset, gains[5]}。 */
  function normalizeEq(input) {
    var src = (input && typeof input === 'object') ? input : {};
    var p = presetById(src.preset);
    var preset = p ? p.id : 'flat';
    // 未知/缺省预设回退 flat 时必须用 flat 自己的定义，否则 p 为 null 会在这里直接抛异常
    // （normalizeAudioFx({}) 在每首歌起播与状态同步时都会调用 → 整个播放链会挂）。
    var chosen = p || presetById('flat');
    var gains;
    if (preset === 'custom') gains = normalizeGains(src.gains);
    else gains = normalizeGains(chosen.gains);
    return { enabled: !!src.enabled, preset: preset, gains: gains };
  }

  /** 淡入淡出：毫秒，0 表示该方向不做淡化；enabled=false 时两向都立即切换。 */
  function normalizeFade(input) {
    var src = (input && typeof input === 'object') ? input : {};
    var inMs = Math.round(clampNumber(src.inMs, 0, FADE_MAX_MS, FADE_DEFAULT_IN_MS));
    var outMs = Math.round(clampNumber(src.outMs, 0, FADE_MAX_MS, FADE_DEFAULT_OUT_MS));
    return { enabled: src.enabled !== false, inMs: inMs, outMs: outMs };
  }

  /** 静态响度归一化开关。默认开启：没有标签的曲目本来就得到 0 dB，不会有副作用。 */
  function normalizeLoudness(input) {
    var src = (input && typeof input === 'object') ? input : {};
    return { enabled: src.enabled !== false };
  }

  /** 整份 audioFx 配置（持久化在 config.player.audioFx）。 */
  function normalizeAudioFx(input) {
    var src = (input && typeof input === 'object') ? input : {};
    return {
      eq: normalizeEq(src.eq),
      fade: normalizeFade(src.fade),
      loudness: normalizeLoudness(src.loudness),
    };
  }

  /**
   * 交给 player.js 写节点的参数表：BiquadFilter 的 type / frequency / Q 由 BANDS 决定，
   * gainDb 由当前 EQ 状态决定。EQ **关闭**时每段增益一律 0 dB（直通，不改接线）。
   */
  function eqParams(eqState) {
    var eq = normalizeEq(eqState);
    var out = [];
    for (var i = 0; i < BANDS.length; i++) {
      var b = BANDS[i];
      out.push({
        key: b.key,
        type: b.type,
        frequency: b.freq,
        q: b.q || null,
        gainDb: eq.enabled ? eq.gains[i] : 0,
      });
    }
    return out;
  }

  /* ------------------------------------------------------------ 响度标签解析 */
  /** "-7.25 dB" / "+3,2 dB" / -4.5 → 数字（dB）；解析不了返回 null（不猜）。 */
  function parseDb(v) {
    if (v == null) return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    var s = String(v).trim();
    if (!s) return null;
    var m = /^([+-]?\d+(?:[.,]\d+)?)\s*(?:db)?$/i.exec(s);
    if (!m) return null;
    var n = parseFloat(m[1].replace(',', '.'));
    return isFinite(n) ? n : null;
  }

  var SOURCE_LABELS = { netease: '网易云', kugou: '酷狗', bilibili: 'B站', local: '本地', qq: 'QQ音乐' };
  var SOURCE_NAMES = { 'replaygain-track': 'ReplayGain（曲目）', 'replaygain-album': 'ReplayGain（专辑）', lufs: 'LUFS 响度标签' };

  function firstDb(track, keys) {
    for (var i = 0; i < keys.length; i++) {
      var v = track[keys[i]];
      if (v == null) continue;
      var n = parseDb(v);
      if (n !== null) return n;
    }
    return null;
  }

  function round2(n) { return Math.round(n * 100) / 100; }
  function fmtDb(n) { return (n >= 0 ? '+' : '') + Number(n).toFixed(1) + ' dB'; }

  /**
   * 本地曲静态响度：从曲目对象读取真实标签并换算增益（不发起任何测量、不猜测）。
   * 返回 { applied, gainDb, linearGain, source, reason, rawDb, limited, peak, name }：
   *   reason ∈ ok | disabled | no-track | online | no-tags
   *   applied=true 时 gainDb 已经是钳制 + 峰值保护后的值；否则 gainDb=0。
   */
  function loudnessForTrack(track, loudnessCfg) {
    var cfg = normalizeLoudness(loudnessCfg);
    var base = { applied: false, gainDb: 0, linearGain: 1, source: 'none', reason: '', rawDb: null, limited: false, peak: null, name: '' };
    if (track && typeof track === 'object') base.name = String(track.name || track.title || '');
    if (!cfg.enabled) { base.reason = 'disabled'; return base; }
    if (!track || typeof track !== 'object') { base.reason = 'no-track'; return base; }
    var src = track.source ? String(track.source) : (track.file ? 'local' : '');
    if (src !== 'local') { base.reason = 'online'; base.source = src || 'unknown'; return base; }
    base.source = 'local';
    var rg = (track.replayGain && typeof track.replayGain === 'object') ? track.replayGain : {};
    var trackDb = firstDb(track, ['replayGainTrackDb', 'replayGainTrackGainDb', 'rgTrackGainDb', 'replaygain_track_gain']);
    if (trackDb === null && rg.trackDb != null) trackDb = parseDb(rg.trackDb);
    if (trackDb === null && rg.trackGain != null) trackDb = parseDb(rg.trackGain);
    var albumDb = firstDb(track, ['replayGainAlbumDb', 'replayGainAlbumGainDb', 'rgAlbumGainDb', 'replaygain_album_gain']);
    if (albumDb === null && rg.albumDb != null) albumDb = parseDb(rg.albumDb);
    if (albumDb === null && rg.albumGain != null) albumDb = parseDb(rg.albumGain);
    var lufs = firstDb(track, ['loudnessLufs', 'integratedLufs', 'lufs']);
    if (lufs === null && rg.lufs != null) lufs = parseDb(rg.lufs);
    var raw = null, kind = '';
    if (trackDb !== null) { raw = trackDb; kind = 'replaygain-track'; }
    else if (albumDb !== null) { raw = albumDb; kind = 'replaygain-album'; }
    else if (lufs !== null && lufs <= 0 && lufs >= -60) { raw = LOUD_TARGET_LUFS - lufs; kind = 'lufs'; }
    if (raw === null || !isFinite(raw)) { base.reason = 'no-tags'; return base; }
    base.rawDb = round2(raw);
    var gain = Math.min(LOUD_MAX_DB, Math.max(LOUD_MIN_DB, raw));
    var limited = gain !== raw;
    // 峰值保护：若标签里有线性峰值，提升量不得超过 -20log10(peak)，避免把已满幅的曲子推爆。
    var peak = firstDb(track, ['replayGainPeak', 'rgPeak', 'replaygain_track_peak']);
    if (peak === null && rg.peak != null) peak = parseDb(rg.peak);
    if (peak !== null && peak > 0) {
      base.peak = peak;
      var ceiling = -20 * Math.log10(peak);
      if (gain > ceiling) { gain = ceiling; limited = true; }
    }
    gain = round2(gain);
    if (gain === 0) gain = 0; // 去掉 -0（峰值保护 ceiling 为 -0 时会带出来）
    base.applied = true;
    base.reason = 'ok';
    base.source = kind;
    base.gainDb = gain;
    base.linearGain = Math.pow(10, gain / 20);
    base.limited = limited;
    return base;
  }

  /** 把 loudnessForTrack 的结果变成控制台上的一句人话状态。 */
  function describeLoudness(info, track) {
    var r = info || { reason: 'no-track' };
    var name = '《' + String((r.name || (track && (track.name || track.title)) || '未知曲目')) + '》';
    if (r.reason === 'disabled') return '响度归一化已关闭：不做任何增益调整';
    if (r.reason === 'no-track') return '当前没有播放中的曲目';
    if (r.reason === 'online') {
      var lbl = SOURCE_LABELS[r.source] ? SOURCE_LABELS[r.source] + '在线曲' : '在线曲';
      return '当前：' + lbl + ' · 不适用静态响度归一化，保持原音量';
    }
    if (r.reason === 'ok') {
      return '当前：本地曲' + name + ' · ' + (SOURCE_NAMES[r.source] || r.source) + ' ' + fmtDb(r.gainDb) + ' 已应用'
        + (r.limited ? '（原始 ' + fmtDb(r.rawDb) + '，已按范围/峰值保护收窄）' : '');
    }
    if (r.reason === 'no-tags') return '当前：本地曲' + name + ' · 未找到 ReplayGain / 响度标签，保持原音量 0 dB（不猜测、不伪造）';
    return '当前：暂无响度读数';
  }

  /* ------------------------------------------------------------ 淡入淡出策略 */
  /**
   * 播放/暂停/恢复/停止时该怎样动 fadeGain：
   *   play   （新源）→ 立刻把 fadeGain 置 0（旧曲瞬间静音被换掉），'playing' 时 0→1 淡入。
   *   play   （同源/startPaused）→ 直接置 1，不做淡入。
   *   resume → 从当前增益 0→1 淡入（暂停时已淡出到 0）。
   *   pause  → 从当前增益 1→0 线性淡出，结束后才 audio.pause()。
   *   stop   → 立即暂停并复位增益，不等待。
   * 切歌/抢占**永不等淡出**：淡入淡出只是增益包络，不阻塞换源与 audio.play()。
   * 返回 { ramp, gainStart?, rampTo?, ms, pauseAfter, immediate }。
   */
  function fadePolicy(kind, opts) {
    var o = opts || {};
    var fade = normalizeFade(o.fade);
    var on = o.enabled !== false && fade.enabled;
    if (kind === 'play') {
      if (!on || fade.inMs <= 0 || !o.isNewSource || o.startPaused) {
        return { ramp: false, gainStart: 1, rampTo: 1, ms: 0, pauseAfter: false, immediate: true };
      }
      return { ramp: true, gainStart: 0, rampTo: 1, ms: fade.inMs, pauseAfter: false, immediate: false };
    }
    if (kind === 'resume') {
      if (!on || fade.inMs <= 0) return { ramp: false, rampTo: 1, ms: 0, pauseAfter: false, immediate: true };
      return { ramp: true, rampTo: 1, ms: fade.inMs, pauseAfter: false, immediate: false };
    }
    if (kind === 'pause') {
      if (!on || fade.outMs <= 0) return { ramp: false, rampTo: 0, ms: 0, pauseAfter: true, immediate: true };
      return { ramp: true, rampTo: 0, ms: fade.outMs, pauseAfter: true, immediate: false };
    }
    // stop（或未知）：立刻复位，不等待
    return { ramp: false, gainStart: 1, rampTo: 1, ms: 0, pauseAfter: true, immediate: true };
  }

  /** 线性增益包络：elapsed/duration 进度 0→1（duration<=0 视为已完成）。 */
  function fadeGainAt(elapsedMs, durationMs) {
    var d = Number(durationMs);
    if (!(d > 0)) return 1;
    var e = Number(elapsedMs);
    if (!isFinite(e)) return 1;
    return Math.min(1, Math.max(0, e / d));
  }

  /**
   * 淡入淡出代际 token：play / pause / resume / stop 都 bump()；
   * 延迟动作（淡出结束后的 pause、'playing' 事件里的淡入）先捕获 token，
   * 执行前 isCurrent(token) 为假就放弃 —— 旧 fade 绝不能暂停/改写新曲的增益。
   */
  function createTokenGuard() {
    var cur = 0;
    return {
      bump: function () { cur += 1; return cur; },
      current: function () { return cur; },
      isCurrent: function (t) { return t === cur; },
    };
  }

  return {
    BANDS: BANDS,
    PRESETS: PRESETS,
    GAIN_MIN_DB: GAIN_MIN_DB,
    GAIN_MAX_DB: GAIN_MAX_DB,
    FADE_MAX_MS: FADE_MAX_MS,
    FADE_DEFAULT_IN_MS: FADE_DEFAULT_IN_MS,
    FADE_DEFAULT_OUT_MS: FADE_DEFAULT_OUT_MS,
    LOUD_MIN_DB: LOUD_MIN_DB,
    LOUD_MAX_DB: LOUD_MAX_DB,
    LOUD_TARGET_LUFS: LOUD_TARGET_LUFS,
    GAPLESS_NOTE: GAPLESS_NOTE,
    normalizeEq: normalizeEq,
    normalizeFade: normalizeFade,
    normalizeLoudness: normalizeLoudness,
    normalizeAudioFx: normalizeAudioFx,
    eqParams: eqParams,
    parseDb: parseDb,
    loudnessForTrack: loudnessForTrack,
    describeLoudness: describeLoudness,
    fadePolicy: fadePolicy,
    fadeGainAt: fadeGainAt,
    createTokenGuard: createTokenGuard,
  };
});
