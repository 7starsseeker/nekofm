'use strict';
/**
 * 渲染层声音处理纯函数（src/renderer/assets/ui/audio-fx.js）的回归网。
 *
 * 跑法：node --test test/renderer-audio-fx.test.js
 *
 * 断言从需求推导，不读实现常量：
 *  - EQ：5 段、类型合理（搁架 + 峰值 + 搁架）、预设值落在 ±12 dB、自定义钳制与 0.5 dB 步进、
 *        关闭时每段 0 dB（直通）。
 *  - 淡入淡出：毫秒钳制 0..3000；play/resume/pause/stop 四种策略；切歌换源永不被延迟；
 *        曲线 0→1 线性；代际 token 让旧 fade 不能作用于新曲。
 *  - 响度：只对本地曲、只信真实标签（ReplayGain 优先轨 > 专辑 > LUFS 换算），
 *        在线曲 / 无标签 / 关闭一律 0 dB 并给出 reason，不猜测；范围 [-15, +6] dB，峰值保护。
 *  - 脚本接线顺序：player.html 先 audio-fx.js 再 player.js；control.html 先 audio-fx*.js 再 control.js。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const FX = require('../src/renderer/assets/ui/audio-fx.js');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('EQ：5 段，结构是低频搁架 / 三个峰值 / 高频搁架，频点从低到高', () => {
  assert.equal(FX.BANDS.length, 5);
  assert.deepEqual(FX.BANDS.map((b) => b.type), ['lowshelf', 'peaking', 'peaking', 'peaking', 'highshelf']);
  const freqs = FX.BANDS.map((b) => b.freq);
  for (let i = 1; i < freqs.length; i++) assert.ok(freqs[i] > freqs[i - 1], '频点要递增');
  for (const b of FX.BANDS) {
    if (b.type === 'peaking') assert.ok(b.q > 0, '峰值滤波要有正的 Q');
    assert.ok(b.freq >= 20 && b.freq <= 20000);
  }
});

test('EQ：每个内置预设都有 5 个落在 ±12 dB 内的增益；未知预设回退 flat', () => {
  const ids = FX.PRESETS.map((p) => p.id);
  for (const id of ['flat', 'pop', 'rock', 'jazz', 'classical', 'bass', 'vocal', 'electronic', 'custom']) assert.ok(ids.includes(id), '缺预设 ' + id);
  for (const p of FX.PRESETS) {
    if (p.id === 'custom') continue;
    assert.equal(p.gains.length, 5, p.id);
    for (const g of p.gains) assert.ok(g >= -12 && g <= 12, p.id + ' 增益越界 ' + g);
  }
  assert.deepEqual(FX.normalizeEq({ preset: 'no-such-preset', enabled: true, gains: [99, 99, 99, 99, 99] }).preset, 'flat');
  assert.deepEqual(FX.normalizeEq(null).gains, [0, 0, 0, 0, 0]);
  assert.equal(FX.normalizeEq(null).enabled, false);
});

test('EQ：预设按定义输出；自定义增益被钳制到 ±12 dB 并取 0.5 dB 步进，坏值当 0', () => {
  const pop = FX.normalizeEq({ enabled: true, preset: 'pop' });
  assert.deepEqual(pop.gains, [2.5, 1, -1, 1.5, 2.5]);
  const c = FX.normalizeEq({ enabled: true, preset: 'custom', gains: [50, -50, 2.34, 'x', null] });
  assert.deepEqual(c.gains, [12, -12, 2.5, 0, 0]);
  const short = FX.normalizeEq({ enabled: true, preset: 'custom', gains: [3] });
  assert.deepEqual(short.gains, [3, 0, 0, 0, 0], '缺的段按 0 dB，不沿用上一首');
});

test('EQ：eqParams 关闭时每段 0 dB 直通；开启时增益跟随预设；关闭不改变节点类型/频点', () => {
  const off = FX.eqParams({ enabled: false, preset: 'rock' });
  const on = FX.eqParams({ enabled: true, preset: 'rock' });
  assert.equal(off.length, 5);
  assert.ok(off.every((p) => p.gainDb === 0));
  assert.deepEqual(on.map((p) => p.gainDb), [4, 1.5, -1.5, 2, 3]);
  assert.deepEqual(on.map((p) => p.type), off.map((p) => p.type));
  assert.deepEqual(on.map((p) => p.frequency), off.map((p) => p.frequency));
  for (const p of on) assert.ok(p.gainDb >= -12 && p.gainDb <= 12);
});

test('淡入淡出：默认 250/180 ms、钳制到 0..3000、可整段关闭', () => {
  const d = FX.normalizeFade();
  assert.deepEqual(d, { enabled: true, inMs: 250, outMs: 180 });
  assert.deepEqual(FX.normalizeFade({ inMs: -50, outMs: 99999 }), { enabled: true, inMs: 0, outMs: 3000 });
  assert.deepEqual(FX.normalizeFade({ inMs: 'abc', outMs: NaN }), { enabled: true, inMs: 250, outMs: 180 });
  assert.equal(FX.normalizeFade({ enabled: false }).enabled, false);
  const whole = FX.normalizeAudioFx({});
  assert.equal(whole.eq.enabled, false, 'EQ 默认关');
  assert.equal(whole.fade.enabled, true);
  assert.equal(whole.loudness.enabled, true, '响度开关默认开（无标签时增益 0，无副作用）');
  assert.equal(FX.normalizeLoudness({ enabled: false }).enabled, false);
});

test('淡入淡出策略：新源播放 0→1 淡入；同源/启动即暂停不淡入；关闭或 0 ms 立即生效', () => {
  const fade = { enabled: true, inMs: 250, outMs: 180 };
  const play = FX.fadePolicy('play', { isNewSource: true, fade });
  assert.deepEqual(play, { ramp: true, gainStart: 0, rampTo: 1, ms: 250, pauseAfter: false, immediate: false });
  assert.equal(FX.fadePolicy('play', { isNewSource: false, fade }).ramp, false);
  assert.equal(FX.fadePolicy('play', { isNewSource: true, startPaused: true, fade }).ramp, false);
  assert.equal(FX.fadePolicy('play', { isNewSource: true, fade: { enabled: false, inMs: 250, outMs: 180 } }).immediate, true);
  assert.equal(FX.fadePolicy('play', { isNewSource: true, fade: { enabled: true, inMs: 0, outMs: 180 } }).ramp, false);
  assert.equal(FX.fadePolicy('play', { isNewSource: true, fade, enabled: false }).ramp, false, '总开关关闭');
  const resume = FX.fadePolicy('resume', { fade });
  assert.deepEqual(resume, { ramp: true, rampTo: 1, ms: 250, pauseAfter: false, immediate: false });
});

test('淡入淡出策略：暂停先淡出再暂停；0 ms / 关闭 / stop 立即暂停；任何策略都不阻塞切歌', () => {
  const fade = { enabled: true, inMs: 250, outMs: 180 };
  const pause = FX.fadePolicy('pause', { fade });
  assert.deepEqual(pause, { ramp: true, rampTo: 0, ms: 180, pauseAfter: true, immediate: false });
  assert.deepEqual(FX.fadePolicy('pause', { fade: { enabled: true, inMs: 0, outMs: 0 } }), { ramp: false, rampTo: 0, ms: 0, pauseAfter: true, immediate: true });
  assert.equal(FX.fadePolicy('pause', { fade, enabled: false }).immediate, true);
  const stop = FX.fadePolicy('stop', { fade });
  assert.equal(stop.immediate, true);
  assert.equal(stop.ramp, false);
  assert.equal(stop.pauseAfter, true);
  for (const kind of ['play', 'resume', 'pause', 'stop']) {
    const p = FX.fadePolicy(kind, { isNewSource: true, fade });
    for (const v of Object.values(p)) assert.notEqual(typeof v, 'string', '策略里不应带有需要等待的 Promise/字符串');
  }
});

test('淡入淡出曲线：线性 0→1，边界钳制，duration<=0 视为已完成，NaN 保护', () => {
  assert.equal(FX.fadeGainAt(0, 100), 0);
  assert.equal(FX.fadeGainAt(50, 100), 0.5);
  assert.equal(FX.fadeGainAt(100, 100), 1);
  assert.equal(FX.fadeGainAt(250, 100), 1);
  assert.equal(FX.fadeGainAt(-10, 100), 0);
  assert.equal(FX.fadeGainAt(10, 0), 1);
  assert.equal(FX.fadeGainAt(10, -5), 1);
  assert.equal(FX.fadeGainAt(NaN, 100), 1);
});

test('代际 token：每次 bump 让旧 token 失效；旧淡出回调不能暂停新曲', () => {
  const g = FX.createTokenGuard();
  const forPause = g.bump(); // 用户点暂停 → 预约 180ms 后 pause
  assert.equal(g.isCurrent(forPause), true);
  const forPlay = g.bump(); // 期间切了新曲 → 新代际
  assert.equal(g.isCurrent(forPause), false, '旧暂停回调必须放弃');
  assert.equal(g.isCurrent(forPlay), true);
  const guard2 = FX.createTokenGuard();
  const t1 = guard2.bump();
  const t2 = guard2.bump();
  assert.notEqual(t1, t2);
  assert.equal(guard2.current(), t2);
  assert.equal(guard2.isCurrent(t2 + 1), false);
});

test('响度：在线曲不适用，保持原音量并说明来源', () => {
  for (const source of ['netease', 'kugou', 'bilibili']) {
    const r = FX.loudnessForTrack({ name: 'x', source, replayGainTrackDb: -6 }, { enabled: true });
    assert.equal(r.applied, false);
    assert.equal(r.reason, 'online');
    assert.equal(r.gainDb, 0);
    assert.equal(r.linearGain, 1);
    assert.equal(r.source, source);
  }
  assert.equal(FX.loudnessForTrack({ name: 'x', replayGainTrackDb: -6 }, {}).reason, 'online', '没有 file 也没有 source 的曲目不当作本地曲');
});

test('响度：关闭 / 无曲目 / 本地无标签 都不施加增益且 reason 明确', () => {
  const off = FX.loudnessForTrack({ name: 'local', source: 'local', replayGainTrackDb: -6 }, { enabled: false });
  assert.equal(off.reason, 'disabled');
  assert.equal(off.applied, false);
  assert.equal(off.gainDb, 0);
  assert.equal(FX.loudnessForTrack(null, { enabled: true }).reason, 'no-track');
  const none = FX.loudnessForTrack({ name: '本地曲', source: 'local', file: 'a.flac' }, { enabled: true });
  assert.equal(none.reason, 'no-tags');
  assert.equal(none.applied, false);
  assert.equal(none.gainDb, 0);
  assert.equal(none.linearGain, 1);
  assert.equal(none.source, 'local');
});

test('响度：ReplayGain 轨 > 专辑 > LUFS（目标 -16）；换算线性增益正确', () => {
  const track = FX.loudnessForTrack({ name: 't', source: 'local', replayGainTrackGainDb: '-6.5 dB', replayGainAlbumGainDb: '-9 dB' }, { enabled: true });
  assert.equal(track.applied, true);
  assert.equal(track.reason, 'ok');
  assert.equal(track.source, 'replaygain-track');
  assert.equal(track.gainDb, -6.5);
  assert.ok(Math.abs(track.linearGain - Math.pow(10, -6.5 / 20)) < 1e-12);

  const album = FX.loudnessForTrack({ name: 't', source: 'local', replayGainAlbumGainDb: -9, loudnessLufs: -10 }, { enabled: true });
  assert.equal(album.source, 'replaygain-album');
  assert.equal(album.gainDb, -9);

  const lufs = FX.loudnessForTrack({ name: 't', source: 'local', loudnessLufs: -12 }, { enabled: true });
  assert.equal(lufs.source, 'lufs');
  assert.equal(lufs.gainDb, -4, '-16 - (-12) = -4 dB');
  // 也接受 replayGain.lufs 嵌套与逗号小数
  const nested = FX.loudnessForTrack({ name: 't', source: 'local', replayGain: { lufs: '-20' } }, { enabled: true });
  assert.equal(nested.gainDb, 4);
  // 超过 0 的 LUFS 不是合法响度读数 → 当作没有标签，不猜
  assert.equal(FX.loudnessForTrack({ name: 't', source: 'local', loudnessLufs: 5 }, { enabled: true }).reason, 'no-tags');
  assert.equal(FX.parseDb('+3,2 dB'), 3.2);
  assert.equal(FX.parseDb('loud'), null);
  assert.equal(FX.parseDb(Infinity), null);
});

test('响度：增益钳制在 [-15, +6] dB 并标记 limited；峰值保护按 -20log10(peak) 收窄', () => {
  const quiet = FX.loudnessForTrack({ name: 't', source: 'local', replayGainTrackDb: 18 }, { enabled: true });
  assert.equal(quiet.gainDb, 6);
  assert.equal(quiet.limited, true);
  assert.equal(quiet.rawDb, 18);
  const loud = FX.loudnessForTrack({ name: 't', source: 'local', replayGainTrackDb: -30 }, { enabled: true });
  assert.equal(loud.gainDb, -15);
  assert.equal(loud.limited, true);
  const peak = FX.loudnessForTrack({ name: 't', source: 'local', replayGainTrackDb: 6, replayGainPeak: 1.0 }, { enabled: true });
  assert.equal(peak.gainDb, 0, '峰值 1.0 时不允许任何提升');
  assert.equal(peak.limited, true);
  assert.equal(peak.peak, 1.0);
  const peakHalf = FX.loudnessForTrack({ name: 't', source: 'local', replayGainTrackDb: 6, replayGainPeak: 0.5 }, { enabled: true });
  assert.equal(peakHalf.gainDb, 6, '峰值 0.5 允许 +6 dB 提升，不越上限');
  assert.equal(peakHalf.limited, false);
  const normal = FX.loudnessForTrack({ name: 't', source: 'local', replayGainTrackDb: -3 }, { enabled: true });
  assert.equal(normal.limited, false);
});

test('响度状态文案：在线 / 无标签 / 关闭 / 已应用 都如实说明', () => {
  const online = FX.describeLoudness(FX.loudnessForTrack({ name: 'x', source: 'netease' }, {}), null);
  assert.match(online, /不适用/);
  assert.match(online, /保持原音量/);
  const none = FX.describeLoudness(FX.loudnessForTrack({ name: '本地曲', source: 'local' }, {}), null);
  assert.match(none, /未找到/);
  assert.match(none, /保持原音量/);
  const ok = FX.describeLoudness(FX.loudnessForTrack({ name: '本地曲', source: 'local', replayGainTrackDb: -4 }, {}), null);
  assert.match(ok, /已应用/);
  assert.match(ok, /-4\.0 dB/);
  assert.match(FX.describeLoudness({ reason: 'disabled' }, null), /已关闭/);
  assert.match(FX.describeLoudness({ reason: 'no-track' }, null), /没有播放中的曲目/);
});

test('衔接现状文案如实标注为预热/快速交接，不宣称样本级 gapless', () => {
  assert.match(FX.GAPLESS_NOTE, /不是样本级无缝/);
  assert.doesNotMatch(FX.GAPLESS_NOTE, /已实现样本级|真无缝已实现/);
});

test('接线顺序：player.html 先加载 audio-fx.js 再 player.js；control.html 先 audio-fx*.js 再 control.js；shell 把「声音处理」归到设置面', () => {
  const player = read('src/renderer/player.html');
  assert.ok(player.indexOf('/assets/ui/audio-fx.js') > -1, 'player.html 必须引入 audio-fx.js');
  assert.ok(player.indexOf('/assets/ui/audio-fx.js') < player.indexOf('/assets/player.js'), 'audio-fx.js 要在 player.js 之前');

  const control = read('src/renderer/control.html');
  const a = control.indexOf('/assets/ui/audio-fx.js');
  const ui = control.indexOf('/assets/ui/audio-fx-ui.js');
  const cj = control.lastIndexOf('/assets/control.js');
  assert.ok(a > -1 && ui > -1 && cj > -1, 'control.html 三个脚本都要在');
  assert.ok(a < ui && ui < cj, '顺序应为 audio-fx.js → audio-fx-ui.js → control.js');
  assert.match(control, /<h2>\s*声音处理\s*<\/h2>/);
  assert.match(control, /id="afxRoot"/);

  const shell = read('src/renderer/assets/ui/shell.js');
  const m = /key:\s*'settings'[\s\S]*?cards:\s*\[([^\]]*)\]/.exec(shell);
  assert.ok(m, 'shell.js 里找不到 settings 的 cards');
  assert.ok(m[1].includes("'声音处理'"), 'settings 面要登记 声音处理 卡，否则会掉进审核诊断');
});
