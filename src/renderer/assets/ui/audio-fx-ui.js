/* ==========================================================================
   audio-fx-ui.js — 控制台「设置 → 声音处理」卡片
   --------------------------------------------------------------------------
   只做三件事：
     1) 读写 config.player.audioFx（getConfig / setConfig patch）——不新增主进程命令；
     2) 把表单规整成 audio-fx.js 的同一份数据结构（归一化、钳制都在那边，有 node:test）；
     3) 用 control.js 10Hz 状态里的当前曲目，展示"响度归一化这一首实际会不会调整"。
   真正的音频节点在播放核心窗 player.js；本页不发声。
   配置即改即存（350ms 去抖），保存失败在卡片内红字 + toast，不静默吞错。
   ========================================================================== */
(function () {
  'use strict';
  const AFX = window.NekoAudioFx;
  const root = document.getElementById('afxRoot');
  if (!AFX || !root) return;
  const body = document.getElementById('afxBody');
  const saveStateEl = document.getElementById('afxSaveState');
  const errEl = document.getElementById('afxErr');
  const quickBtn = document.getElementById('btnEqQuick');

  const S = {
    cfg: AFX.normalizeAudioFx(null),
    savedSig: '',
    loaded: false,
    saving: false,
    queued: false,
    timer: null,
    lastState: null,
    lastStatusSig: '',
  };

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function $(id) { return document.getElementById(id); }
  function notify(ok, text) {
    if (typeof window.__nekofmToast === 'function') { try { window.__nekofmToast(ok, String(text)); } catch { /* 忽略 */ } }
  }
  function fmtDb(v) { v = Number(v) || 0; return (v >= 0 ? '+' : '') + v.toFixed(1) + ' dB'; }
  function fmtFreq(f) { return f >= 1000 ? (f / 1000) + ' kHz' : f + ' Hz'; }
  function sigOf(c) { return JSON.stringify(c); }

  // ------------------------------------------------------------------ 构建 DOM
  function build() {
    body.textContent = '';
    const grid = h('div', 'afx-grid');

    /* ---- 均衡器 ---- */
    const eqSec = h('section', 'afx-sec afx-eq');
    eqSec.setAttribute('aria-labelledby', 'afxEqH');
    const eqHead = h('div', 'afx-sec-head');
    const eqTitle = h('h3', 'afx-sec-title', '均衡器 EQ'); eqTitle.id = 'afxEqH';
    eqHead.appendChild(eqTitle);
    const eqSw = h('label', 'afx-switch');
    const eqCb = document.createElement('input'); eqCb.type = 'checkbox'; eqCb.id = 'afxEqEnabled';
    eqSw.appendChild(eqCb); eqSw.appendChild(h('span', null, '启用均衡器'));
    eqHead.appendChild(eqSw);
    eqSec.appendChild(eqHead);

    const eqRow = h('div', 'afx-row');
    const eqLbl = h('label', 'afx-lbl', '预设'); eqLbl.htmlFor = 'afxEqPreset';
    eqRow.appendChild(eqLbl);
    const sel = document.createElement('select'); sel.id = 'afxEqPreset'; sel.className = 'afx-select';
    AFX.PRESETS.forEach((p) => {
      const o = document.createElement('option'); o.value = p.id; o.textContent = p.label; sel.appendChild(o);
    });
    eqRow.appendChild(sel);
    const eqReset = h('button', 'afx-mini-btn', '恢复平直'); eqReset.type = 'button'; eqReset.id = 'afxEqReset';
    eqRow.appendChild(eqReset);
    eqSec.appendChild(eqRow);

    const bands = h('div', 'afx-bands'); bands.id = 'afxBands';
    AFX.BANDS.forEach((b, i) => {
      const row = h('label', 'afx-band');
      const left = h('span', 'afx-band-l');
      left.appendChild(h('b', null, b.label));
      left.appendChild(h('small', null, fmtFreq(b.freq)));
      row.appendChild(left);
      const r = document.createElement('input');
      r.type = 'range'; r.id = 'afxBand' + i; r.min = String(AFX.GAIN_MIN_DB); r.max = String(AFX.GAIN_MAX_DB); r.step = '0.5'; r.value = '0';
      r.setAttribute('aria-label', b.label + ' ' + fmtFreq(b.freq) + ' 增益（分贝）');
      r.dataset.band = String(i);
      row.appendChild(r);
      const out = document.createElement('output'); out.id = 'afxBandVal' + i; out.htmlFor = 'afxBand' + i; out.className = 'afx-band-val'; out.textContent = fmtDb(0);
      row.appendChild(out);
      bands.appendChild(row);
    });
    eqSec.appendChild(bands);
    eqSec.appendChild(h('div', 'afx-hint', '5 段：低频/高频搁架 + 3 段峰值；每段限制在 ' + AFX.GAIN_MIN_DB + ' ~ +' + AFX.GAIN_MAX_DB + ' dB，超过会被钳制。选预设后滑杆展示预设曲线；拖动任一滑杆即切换为「自定义」。关闭时各段增益写 0 dB 直通，不影响动态音量（EQ 位于 AGC 之后）。'));
    grid.appendChild(eqSec);

    /* ---- 淡入淡出 ---- */
    const fadeSec = h('section', 'afx-sec afx-fade');
    const fHead = h('div', 'afx-sec-head');
    const fTitle = h('h3', 'afx-sec-title', '淡入淡出'); fTitle.id = 'afxFadeH';
    fHead.appendChild(fTitle);
    const fSw = h('label', 'afx-switch');
    const fCb = document.createElement('input'); fCb.type = 'checkbox'; fCb.id = 'afxFadeEnabled';
    fSw.appendChild(fCb); fSw.appendChild(h('span', null, '启用淡入淡出'));
    fHead.appendChild(fSw);
    fadeSec.appendChild(fHead);
    const fRow = h('div', 'afx-row afx-fade-row');
    function fadeField(id, labelText, titleText) {
      const lab = h('label', 'afx-field');
      lab.htmlFor = id; lab.title = titleText || '';
      lab.appendChild(h('span', 'afx-field-l', labelText));
      const wrap = h('span', 'afx-input-wrap');
      const inp = document.createElement('input'); inp.type = 'number'; inp.id = id; inp.className = 'afx-num'; inp.min = '0'; inp.max = String(AFX.FADE_MAX_MS); inp.step = '10'; inp.inputMode = 'numeric';
      wrap.appendChild(inp); wrap.appendChild(h('span', 'afx-unit', 'ms'));
      lab.appendChild(wrap);
      return lab;
    }
    fRow.appendChild(fadeField('afxFadeIn', '淡入', '新曲开始出声时 0→1 的时长；0 表示不淡入'));
    fRow.appendChild(fadeField('afxFadeOut', '淡出', '暂停时 1→0 的时长；淡出结束才真正暂停'));
    fadeSec.appendChild(fRow);
    fadeSec.appendChild(h('div', 'afx-hint', '淡入/淡出只作用于独立的 fadeGain：不改变音量、静音与动态音量读数。淡出只用于「暂停」；切歌 / 抢占 / 点歌插队永远立即换源再淡入，不等淡出。范围 0 ~ ' + AFX.FADE_MAX_MS + ' ms，0 表示该方向不做淡化。'));
    grid.appendChild(fadeSec);

    /* ---- 本地曲静态响度 ---- */
    const loudSec = h('section', 'afx-sec afx-loud');
    const lHead = h('div', 'afx-sec-head');
    const lTitle = h('h3', 'afx-sec-title', '本地曲静态响度'); lTitle.id = 'afxLoudH';
    lHead.appendChild(lTitle);
    const lSw = h('label', 'afx-switch');
    const lCb = document.createElement('input'); lCb.type = 'checkbox'; lCb.id = 'afxLoudnessEnabled';
    lSw.appendChild(lCb); lSw.appendChild(h('span', null, '启用响度归一化'));
    lHead.appendChild(lSw);
    loudSec.appendChild(lHead);
    const live = h('div', 'afx-live'); live.id = 'afxLoudnessStatus'; live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
    loudSec.appendChild(live);
    loudSec.appendChild(h('div', 'afx-hint', '只消费本地曲目对象里真实存在的 ReplayGain / LUFS 标签（优先曲目 ReplayGain，其次专辑 ReplayGain，再次 LUFS 换算；有峰值标签时做削波保护）。在线曲、没有标签或标签非法时保持 0 dB，并在上面写明原因——不猜测、不伪造。'));
    grid.appendChild(loudSec);
    body.appendChild(grid);

    /* ---- 无缝/预热：如实说明 ---- */
    const gap = h('div', 'afx-gapless');
    gap.appendChild(h('b', null, '衔接 / 预热现状'));
    const gt = h('span', null, AFX.GAPLESS_NOTE); gt.id = 'afxGaplessNote';
    gap.appendChild(gt);
    body.appendChild(gap);
  }

  // ------------------------------------------------------------------ 底栏 EQ 快捷面板
  // 与设置页共用 S.cfg / update()/doSave()：两处入口永远指向同一份 player.audioFx。
  let quickPanel = null;
  function positionQuick() {
    if (!quickPanel || quickPanel.hidden || !quickBtn) return;
    const r = quickBtn.getBoundingClientRect();
    const w = quickPanel.offsetWidth || 360;
    const left = Math.min(window.innerWidth - w - 12, Math.max(12, r.right - w));
    const bottom = window.innerHeight - r.top + 10;
    quickPanel.style.left = left + 'px';
    quickPanel.style.bottom = bottom + 'px';
    quickPanel.style.maxHeight = Math.max(240, window.innerHeight - bottom - 12) + 'px';
  }
  function openQuick() {
    if (!quickPanel) return;
    quickPanel.hidden = false;
    quickBtn.classList.add('open');
    quickBtn.setAttribute('aria-expanded', 'true');
    positionQuick();
  }
  function closeQuick(restoreFocus) {
    if (!quickPanel || quickPanel.hidden) return;
    quickPanel.hidden = true;
    quickBtn.classList.remove('open');
    quickBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) { try { quickBtn.focus(); } catch { /* 忽略 */ } }
  }
  function buildQuick() {
    if (!quickBtn || !quickBtn.parentNode || quickPanel) return;
    quickPanel = h('div', 'eqq-panel');
    quickPanel.id = 'eqQuickPanel';
    quickPanel.hidden = true;
    quickPanel.setAttribute('role', 'dialog');
    quickPanel.setAttribute('aria-label', '均衡器 EQ 快捷设置');

    const head = h('div', 'eqq-head');
    const brand = h('div', 'eqq-brand');
    brand.appendChild(h('b', null, '均衡器 EQ'));
    brand.appendChild(h('span', 'eqq-sub', '5 段图形均衡 · 播放核心实时生效'));
    head.appendChild(brand);
    const sw = h('label', 'afx-switch eqq-switch');
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.id = 'eqqEnabled';
    cb.setAttribute('aria-label', '启用均衡器');
    sw.appendChild(cb); sw.appendChild(h('span', null, '启用'));
    head.appendChild(sw);
    quickPanel.appendChild(head);

    const presets = h('div', 'eqq-presets');
    const sel = document.createElement('select'); sel.id = 'eqqPreset'; sel.className = 'afx-select eqq-select';
    sel.setAttribute('aria-label', '均衡器预设');
    AFX.PRESETS.forEach((p) => {
      const o = document.createElement('option'); o.value = p.id; o.textContent = p.label; sel.appendChild(o);
    });
    presets.appendChild(sel);
    const reset = h('button', 'afx-mini-btn eqq-reset', '恢复平直'); reset.type = 'button'; reset.id = 'eqqReset';
    presets.appendChild(reset);
    quickPanel.appendChild(presets);

    const bands = h('div', 'eqq-bands');
    AFX.BANDS.forEach((b, i) => {
      const row = h('label', 'eqq-band');
      const left = h('span', 'eqq-band-l');
      left.appendChild(h('b', null, b.label));
      left.appendChild(h('small', null, fmtFreq(b.freq)));
      row.appendChild(left);
      const r = document.createElement('input');
      r.type = 'range'; r.id = 'eqqBand' + i; r.min = String(AFX.GAIN_MIN_DB); r.max = String(AFX.GAIN_MAX_DB); r.step = '0.5'; r.value = '0';
      r.setAttribute('aria-label', b.label + ' ' + fmtFreq(b.freq) + ' 增益（分贝）');
      row.appendChild(r);
      const out = document.createElement('output'); out.id = 'eqqBandVal' + i; out.htmlFor = 'eqqBand' + i; out.className = 'eqq-band-val'; out.textContent = fmtDb(0);
      row.appendChild(out);
      bands.appendChild(row);
    });
    quickPanel.appendChild(bands);

    const hint = h('div', 'eqq-hint', '拖动任一滑杆会从当前曲线切换为「自定义」。关闭时各段为 0 dB 直通。');
    quickPanel.appendChild(hint);
    const saveRow = h('div', 'eqq-savebar');
    const save = h('span', 'eqq-save'); save.id = 'eqqSave'; save.setAttribute('role', 'status'); save.setAttribute('aria-live', 'polite');
    saveRow.appendChild(save);
    const err = h('span', 'eqq-err'); err.id = 'eqqErr'; err.setAttribute('role', 'alert'); err.hidden = true;
    saveRow.appendChild(err);
    quickPanel.appendChild(saveRow);

    const foot = h('div', 'eqq-foot');
    const full = h('button', 'eqq-more', '完整声音设置（淡入淡出 / 响度）→'); full.type = 'button'; full.id = 'eqqOpenFull';
    foot.appendChild(full);
    quickPanel.appendChild(foot);
    document.body.appendChild(quickPanel);

    cb.addEventListener('change', (e) => update((c) => { c.eq.enabled = !!e.target.checked; }, true));
    sel.addEventListener('change', (e) => update((c) => {
      c.eq.preset = e.target.value;
      if (c.eq.preset !== 'custom') { const p = AFX.PRESETS.find((x) => x.id === c.eq.preset); if (p && p.gains) c.eq.gains = p.gains.slice(); }
    }, true));
    AFX.BANDS.forEach((b, i) => {
      const r = $('eqqBand' + i);
      if (!r) return;
      r.addEventListener('input', () => {
        const v = Number(r.value);
        update((c) => {
          c.eq.gains = c.eq.gains.slice();
          c.eq.gains[i] = Number.isFinite(v) ? v : 0;
          c.eq.preset = 'custom';
        }, false);
      });
    });
    reset.addEventListener('click', () => update((c) => { c.eq.preset = 'flat'; c.eq.gains = [0, 0, 0, 0, 0]; }, true));
    full.addEventListener('click', () => {
      closeQuick(false);
      try {
        if (typeof window.__nekofmShowFace === 'function') window.__nekofmShowFace('settings');
        setTimeout(() => { try { root.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* 忽略 */ } }, 80);
      } catch { /* 原地保留面板已展示的内容 */ }
    });
    quickBtn.addEventListener('click', () => { if (quickPanel.hidden) openQuick(); else closeQuick(false); });
    document.addEventListener('pointerdown', (e) => {
      if (!quickPanel || quickPanel.hidden) return;
      if (quickPanel.contains(e.target) || quickBtn.contains(e.target)) return;
      closeQuick(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && quickPanel && !quickPanel.hidden) { e.preventDefault(); closeQuick(true); }
    });
    window.addEventListener('resize', positionQuick);
  }

  function syncQuick() {
    if (!quickPanel || !quickBtn) return;
    const c = S.cfg;
    const on = c.eq.enabled;
    const preset = AFX.PRESETS.find((x) => x.id === c.eq.preset);
    const badge = $('eqQuickBadge');
    if (badge) badge.textContent = on ? '开' : '关';
    quickBtn.classList.toggle('eqq-on', on);
    quickBtn.title = '均衡器：' + (on ? (preset ? preset.label : c.eq.preset) + ' · 已启用' : '关闭（直通）') + '。点击快捷调节，播放核心约 2 秒内应用。';
    const cb = $('eqqEnabled'), sel = $('eqqPreset');
    if (!cb || !sel) return;
    cb.checked = on;
    sel.value = c.eq.preset;
    sel.disabled = !on;
    for (let i = 0; i < AFX.BANDS.length; i++) {
      const r = $('eqqBand' + i), o = $('eqqBandVal' + i);
      if (!r) continue;
      r.value = String(c.eq.gains[i]);
      r.disabled = !on;
      if (o) o.textContent = fmtDb(c.eq.gains[i]);
    }
    const reset = $('eqqReset');
    if (reset) reset.disabled = !on || (c.eq.preset === 'flat' && c.eq.gains.every((g) => g === 0));
  }

  // ------------------------------------------------------------------ 渲染表单
  function syncControls() {
    const c = S.cfg;
    const en = $('afxEqEnabled'), sel = $('afxEqPreset');
    if (!en || !sel) return;
    en.checked = c.eq.enabled;
    sel.value = c.eq.preset;
    for (let i = 0; i < AFX.BANDS.length; i++) {
      const r = $('afxBand' + i), o = $('afxBandVal' + i);
      if (!r) continue;
      r.value = String(c.eq.gains[i]);
      r.disabled = !c.eq.enabled || c.eq.preset !== 'custom';
      if (o) o.textContent = fmtDb(c.eq.gains[i]);
    }
    sel.disabled = !c.eq.enabled;
    const reset = $('afxEqReset');
    if (reset) reset.disabled = !c.eq.enabled || (c.eq.preset === 'flat' && c.eq.gains.every((g) => g === 0));

    const fEn = $('afxFadeEnabled'), fIn = $('afxFadeIn'), fOut = $('afxFadeOut');
    if (fEn) fEn.checked = c.fade.enabled;
    if (fIn) { fIn.value = String(c.fade.inMs); fIn.disabled = !c.fade.enabled; }
    if (fOut) { fOut.value = String(c.fade.outMs); fOut.disabled = !c.fade.enabled; }

    const lEn = $('afxLoudnessEnabled');
    if (lEn) lEn.checked = c.loudness.enabled;
    syncQuick();
    renderLoudnessStatus();
  }

  function renderLoudnessStatus() {
    const el = $('afxLoudnessStatus');
    if (!el) return;
    const st = S.lastState || {};
    const track = (st.track && typeof st.track === 'object') ? st.track : null;
    const info = AFX.loudnessForTrack(track, S.cfg.loudness);
    const playing = !!(st.playback && (st.playback.status === 'playing' || st.playback.status === 'loading' || st.playback.status === 'paused'));
    let text;
    if (!track || !playing) {
      text = '当前没有播放中的曲目 · 仅本地曲且带响度标签时调整；在线曲保持原样';
      el.dataset.state = 'idle';
    } else {
      // 状态里的曲目对象若没带源（罕见），用 file 推断是本地曲
      text = AFX.describeLoudness(info, track);
      el.dataset.state = info.reason === 'ok' ? 'ok' : (info.reason === 'no-tags' ? 'warn' : (info.reason === 'online' ? 'na' : 'off'));
    }
    if (S.lastStatusSig !== text) { S.lastStatusSig = text; el.textContent = text; }
  }

  // ------------------------------------------------------------------ 保存
  function setErr(text) {
    const qe = $('eqqErr');
    if (qe) {
      if (text) { qe.hidden = false; qe.textContent = text; } else { qe.hidden = true; qe.textContent = ''; }
    }
    if (!errEl) return;
    if (text) { errEl.hidden = false; errEl.textContent = text; } else { errEl.hidden = true; errEl.textContent = ''; }
  }
  function setSaveState(text) {
    if (saveStateEl) saveStateEl.textContent = text || '';
    const qs = $('eqqSave');
    if (qs) {
      // 快捷面板窄，去掉设置页长文案里的冗余词，保留时间与生效说明。
      qs.textContent = text
        ? String(text).replace('已保存到配置（player.audioFx）· ', '已保存 · ').replace(' · 播放核心约 2 秒内应用', ' · 约 2 秒内生效')
        : '';
    }
  }

  async function doSave() {
    if (S.saving) { S.queued = true; return; }
    const sig = sigOf(S.cfg);
    if (sig === S.savedSig) { setSaveState('已保存 · 与配置一致'); return; }
    S.saving = true;
    setSaveState('正在保存…');
    try {
      const r = await fetch('/api/command', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'setConfig', patch: { player: { audioFx: S.cfg } } }),
      });
      const j = await r.json().catch(() => ({ ok: false, error: '响应不是合法 JSON' }));
      const inner = j && j.result;
      if (j && j.ok && !(inner && inner.ok === false)) {
        S.savedSig = sig;
        setErr('');
        const t = new Date();
        const hh = String(t.getHours()).padStart(2, '0'), mm = String(t.getMinutes()).padStart(2, '0'), ss = String(t.getSeconds()).padStart(2, '0');
        setSaveState('已保存到配置（player.audioFx）· ' + hh + ':' + mm + ':' + ss + ' · 播放核心约 2 秒内应用');
        S.saving = false;
        if (S.queued) { S.queued = false; scheduleSave(60); }
      } else {
        const msg = (inner && inner.msg) || (j && (j.error || j.msg)) || '未知错误';
        setSaveState('');
        setErr('保存失败：' + msg + '（设置尚未写入配置，可修改后重试）');
        notify(false, '声音处理设置保存失败：' + msg);
        S.saving = false;
        S.queued = false;
      }
    } catch (e) {
      setSaveState('');
      setErr('保存失败：' + (e && e.message ? e.message : '网络错误'));
      notify(false, '声音处理设置保存失败：' + (e && e.message ? e.message : '网络错误'));
      S.saving = false;
      S.queued = false;
    }
  }
  function scheduleSave(ms) {
    if (S.timer) clearTimeout(S.timer);
    S.timer = setTimeout(() => { S.timer = null; doSave(); }, ms == null ? 350 : ms);
  }
  /** 改配置的统一入口：先归一化（与播放核心同一份规则），再回写表单、去抖保存。 */
  function update(mutator, immediate) {
    const draft = JSON.parse(JSON.stringify(S.cfg));
    mutator(draft);
    S.cfg = AFX.normalizeAudioFx(draft);
    syncControls();
    if (immediate) { if (S.timer) { clearTimeout(S.timer); S.timer = null; } doSave(); }
    else scheduleSave();
  }

  // ------------------------------------------------------------------ 事件
  function bind() {
    $('afxEqEnabled').addEventListener('change', (e) => update((c) => { c.eq.enabled = !!e.target.checked; }, true));
    $('afxEqPreset').addEventListener('change', (e) => update((c) => {
      c.eq.preset = e.target.value;
      if (c.eq.preset !== 'custom') { const p = AFX.PRESETS.find((x) => x.id === c.eq.preset); if (p && p.gains) c.eq.gains = p.gains.slice(); }
    }, true));
    AFX.BANDS.forEach((b, i) => {
      const r = $('afxBand' + i);
      if (!r) return;
      r.addEventListener('input', () => {
        const v = Number(r.value);
        update((c) => {
          // 拖动任一滑杆 → 以当前显示的曲线为起点切到「自定义」
          c.eq.gains = c.eq.gains.slice();
          c.eq.gains[i] = Number.isFinite(v) ? v : 0;
          c.eq.preset = 'custom';
        }, false);
      });
    });
    $('afxEqReset').addEventListener('click', () => update((c) => { c.eq.preset = 'flat'; c.eq.gains = [0, 0, 0, 0, 0]; }, true));

    $('afxFadeEnabled').addEventListener('change', (e) => update((c) => { c.fade.enabled = !!e.target.checked; }, true));
    ['afxFadeIn', 'afxFadeOut'].forEach((id) => {
      const inp = $(id);
      inp.addEventListener('change', () => {
        const v = inp.value === '' ? NaN : Number(inp.value);
        update((c) => { if (id === 'afxFadeIn') c.fade.inMs = v; else c.fade.outMs = v; }, false);
      });
      inp.addEventListener('input', () => {
        // 输入过程中只预览合法性，不保存半截数字；失焦/回车(change)时归一化并保存
        const v = inp.value === '' ? NaN : Number(inp.value);
        if (Number.isFinite(v) && v >= 0 && v <= AFX.FADE_MAX_MS) {
          if (id === 'afxFadeIn') S.cfg.fade.inMs = Math.round(v); else S.cfg.fade.outMs = Math.round(v);
          setSaveState('有未保存的更改…');
        }
      });
    });
    $('afxLoudnessEnabled').addEventListener('change', (e) => update((c) => { c.loudness.enabled = !!e.target.checked; }, true));
  }

  // ------------------------------------------------------------------ 启动
  function showLoadError(msg) {
    body.textContent = '';
    const box = h('div', 'afx-loaderr');
    box.appendChild(h('span', null, '读取声音处理设置失败：' + msg));
    const retry = h('button', 'afx-mini-btn', '重试'); retry.type = 'button';
    retry.addEventListener('click', load);
    box.appendChild(retry);
    body.appendChild(box);
  }

  async function load() {
    body.textContent = '';
    const loading = h('div', 'afx-loading', '正在读取声音处理设置…');
    body.appendChild(loading);
    try {
      const r = await fetch('/api/command', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'getConfig' }) });
      const j = await r.json();
      if (!(j && j.ok && j.result && j.result.config)) throw new Error((j && (j.error || j.msg)) || 'getConfig 无结果');
      const fx = ((j.result.config.player || {}).audioFx) || null;
      S.cfg = AFX.normalizeAudioFx(fx);
      S.savedSig = sigOf(S.cfg);
      S.loaded = true;
      build();
      bind();
      syncControls();
      setErr('');
      setSaveState(fx ? '已从配置加载' : '尚未保存过声音处理设置 · 当前显示默认值');
    } catch (e) {
      showLoadError(e && e.message ? e.message : '网络错误');
    }
  }

  // control.js 的 renderState 每个状态帧都会调用（若存在）；这里只在文字变化时写 DOM。
  window.__nekofmOnPlayerState = function (s) {
    S.lastState = s || null;
    if (!S.loaded) return;
    renderLoudnessStatus();
  };
  // 调试/验证用只读视图（不参与业务）
  window.__nekofmAudioFxUi = {
    getConfig: () => JSON.parse(JSON.stringify(S.cfg)),
    getSavedSig: () => S.savedSig,
    isSaving: () => S.saving,
  };

  buildQuick();
  load();
})();
