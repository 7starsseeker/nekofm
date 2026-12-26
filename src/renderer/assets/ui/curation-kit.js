/* ==========================================================================
   curation-kit.js — 「已收录曲目 / 歌单 / 直播闲时播放」新面共用的小工具
   --------------------------------------------------------------------------
   只给 /console 的新面模块用（window.__nekofmFaces 的 collection / playlists）：
     · call()   统一走 /api/command，把 HTTP 层错误与 {ok:false,msg} 收敛成 {ok:false,msg}
     · toast()  新面没有常驻日志视图，错误/成功要在页面里看得见（同时仍写主进程日志）
     · confirm() 复用 control.js 的页内确认框（避免 Electron 原生 confirm 吞键盘）
     · 时长/日期/来源/封面的纯函数，以及文本转义（新面所有动态文本都必须经过它或 textContent）
   业务状态一律留在各 face 模块里，这里不放任何状态。
   ========================================================================== */
(function () {
  'use strict';

  const SOURCES = {
    netease: { key: 'netease', label: '网易云', short: '云', tone: '#e0567a' },
    kugou: { key: 'kugou', label: '酷狗', short: '酷', tone: '#4e8dd6' },
    bilibili: { key: 'bilibili', label: 'B站', short: 'B', tone: '#e06aa2' },
    local: { key: 'local', label: '本地', short: '本', tone: '#46b889' },
  };
  const SOURCE_ORDER = ['netease', 'kugou', 'bilibili', 'local'];

  function sourceKey(it) {
    let s = (it && (it.source || (it.song && it.song.source))) || '';
    // 后端 listLocal / localSearch 目前返回的本地曲对象可能不带 source 字段（含被 savedAdd 存下的快照）。
    // 这类对象带本地文件路径：按本地曲归类，徽标/来源色/详情里的本地标签分区才认得出来。等后端补上 source 后此回退自然失效。
    if (!s && it && typeof it === 'object') {
      const file = it.file || (it.song && it.song.file);
      if (file) s = 'local';
    }
    s = String(s).toLowerCase();
    if (s === 'bili' || s === 'b站') s = 'bilibili';
    if (s === '163' || s === 'wy' || s === 'cloudmusic') s = 'netease';
    if (s === 'local' || s === 'file') s = 'local';
    return SOURCES[s] ? s : s;
  }
  function sourceInfo(it) {
    const k = sourceKey(it);
    if (SOURCES[k]) return SOURCES[k];
    return { key: k || 'other', label: k || '未知来源', short: '♪', tone: '#7c8ea3' };
  }

  async function call(body) {
    let timer = 0;
    try {
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (ctl) timer = setTimeout(() => { try { ctl.abort(); } catch { /* */ } }, 30000);
      const r = await fetch('/api/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctl ? ctl.signal : undefined,
      });
      const j = await r.json().catch(() => ({ ok: false, error: 'bad json' }));
      if (!j || !j.ok) {
        return { ok: false, msg: (j && (j.error || (j.result && j.result.msg))) || '服务异常' };
      }
      const res = j.result;
      return (res && typeof res === 'object') ? res : { ok: true };
    } catch (e) {
      const msg = (e && e.name === 'AbortError') ? '请求超时，请稍后重试' : ('无法连接控制台服务：' + ((e && e.message) || e));
      return { ok: false, msg };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function toast(ok, text) {
    const msg = String(text == null ? '' : text);
    // v2 外壳统一出提示：__nekofmToast 已负责在页面里显示（并写日志），这里不再重复造一份。
    if (typeof window.__nekofmShowToast === 'function') {
      try { if (window.__nekofmToast) window.__nekofmToast(ok, msg); else window.__nekofmShowToast(ok, msg); return; } catch { /* 落到自带兜底 */ }
    }
    try { if (window.__nekofmToast) window.__nekofmToast(ok, msg); } catch { /* 主日志失败不影响页内提示 */ }
    let box = document.getElementById('nkToasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'nkToasts';
      box.className = 'nk-toasts';
      box.setAttribute('aria-live', 'polite');
      box.setAttribute('aria-atomic', 'false');
      document.body.appendChild(box);
    }
    const d = document.createElement('div');
    d.className = 'nk-toast ' + (ok ? 'ok' : 'err');
    d.setAttribute('role', ok ? 'status' : 'alert');
    d.textContent = msg;
    box.appendChild(d);
    while (box.childElementCount > 4) box.firstElementChild.remove();
    const life = ok ? 3600 : 5200;
    setTimeout(() => {
      d.classList.add('out');
      setTimeout(() => { try { d.remove(); } catch { /* */ } }, 260);
    }, life);
  }

  function confirm(message) {
    if (typeof window.__nekofmConfirm === 'function') return window.__nekofmConfirm(message);
    return Promise.resolve(window.confirm(message));
  }

  function fmtDur(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return '--:--';
    const s = Math.floor(n);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
    return m + ':' + String(r).padStart(2, '0');
  }
  function fmtLong(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    if (h > 0) return h + ' 小时 ' + m + ' 分钟';
    if (m > 0) return m + ' 分钟';
    return n + ' 秒';
  }
  function fmtDate(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    const d = new Date(n);
    if (isNaN(d.getTime())) return '';
    const p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  /** 只放行 http(s) 与站内绝对路径（/stream/cover 之类）；其余一律当作没有封面。 */
  function safeCover(url) {
    const u = String(url == null ? '' : url).trim();
    if (!u) return '';
    if (/^https?:\/\//i.test(u)) return u;
    if (/^\/(?!\/)/.test(u)) return u;
    return '';
  }
  function firstChar(name) {
    const a = Array.from(String(name == null ? '' : name).trim());
    return a.length ? a[0].toUpperCase() : '♪';
  }
  function songTitle(song) {
    return String((song && (song.name || song.title)) || '').trim() || '未知曲目';
  }
  function artistsOf(song) {
    if (!song) return '';
    const arr = Array.isArray(song.artists) ? song.artists : [];
    const txt = song.artistText || (arr.length ? arr.map((a) => (typeof a === 'string' ? a : (a && a.name) || '')).filter(Boolean).join(' / ') : '') || song.author || '';
    return String(txt).trim() || '未知歌手';
  }
  function albumOf(song) {
    if (!song) return '';
    const a = song.album || song.albumName || '';
    if (a && typeof a === 'object') return String(a.name || a.title || '').trim();
    return String(a || '').trim();
  }
  function debounce(fn, ms) {
    let t = 0;
    const wrapped = function (...args) {
      clearTimeout(t);
      t = setTimeout(() => { t = 0; fn.apply(this, args); }, ms);
    };
    wrapped.cancel = () => { clearTimeout(t); t = 0; };
    return wrapped;
  }
  function themeColor(theme) {
    const t = String(theme == null ? '' : theme).trim();
    if (/^#[0-9a-f]{3,8}$/i.test(t)) return t;
    const named = { cyan: '#3fb8cf', teal: '#2f9e8f', mint: '#46b889', green: '#2f7a5c', amber: '#e0a548', gold: '#c9963f', coral: '#e06c6c', red: '#c0504d', violet: '#9d7fe8', purple: '#8266d4', pink: '#e37fb4', blue: '#5286e8', slate: '#7c8ea3', terracotta: '#b5512f', pine: '#2f6b55', ink: '#3a3f4b' };
    if (named[t.toLowerCase()]) return named[t.toLowerCase()];
    return '#3fb8cf';
  }
  /** 每条已收录项在任何过滤/排序之前先打上原始 1 起索引（对应后端 savedPlaylist 下标）。 */
  function withRawIndex(items) {
    return (items || []).map((it, i) => ({ it, idx: i + 1 }));
  }

  window.NkCuration = {
    SOURCES, SOURCE_ORDER, sourceKey, sourceInfo, call, toast, confirm,
    fmtDur, fmtLong, fmtDate, esc, safeCover, firstChar, songTitle, artistsOf, albumOf,
    debounce, themeColor, withRawIndex,
  };
})();
