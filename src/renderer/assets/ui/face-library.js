/**
 * 面模块：曲库面（已播放 / 本地音乐 / 歌单导入 / 在线缓存 / 点歌与缓存设置）
 *
 * 契约：
 *   1. 只往 window.__nekofmFaces 挂 library(ctx)，不碰别的模块与宿主内部变量；
 *   2. ctx 提供 { toast, confirm }，缺哪个用 window.__nekofm* 或自带兜底；
 *   3. 旧版 v1 行内控件分支已整体移除：列表行内零控件，所有动作走右键菜单
 *      （window.__nekofmCtxMenu.openCtx），渲染统一走 lit（window.__nekofmLit）。
 *
 * 已收录曲目列表、整份播放/排队/清空/来源加入、直播闲时歌单，都不再属于本模块：
 *   已收录曲目 → face-collection.js（独立面，window.__nekofmSyncSaved 由它挂）
 *   歌单 / 直播闲时播放 → face-playlists.js
 * 本模块只挂：__nekofmRefreshLists / __nekofmSyncHistory
 */
(function () {
  'use strict';
  window.__nekofmFaces = window.__nekofmFaces || {};

  window.__nekofmFaces.library = function init(ctx) {
    ctx = ctx || {};
    const $id = (i) => document.getElementById(i);
    const call = (body) => fetch('/api/command', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then((r) => r.json()).catch(() => ({}));
    const toast = (ok, text) => {
      if (typeof ctx.toast === 'function') return ctx.toast(ok, text);
      if (typeof window.__nekofmToast === 'function') return window.__nekofmToast(ok, text);
      console.warn('[library]', ok ? 'info' : 'error', text);
    };
    const confirmDialog = (message) => {
      if (typeof ctx.confirm === 'function') return ctx.confirm(message);
      if (typeof window.__nekofmConfirm === 'function') return window.__nekofmConfirm(message);
      return Promise.resolve(window.confirm(message));
    };
    const openCtx = (...a) => window.__nekofmCtxMenu.openCtx(...a);

    const fmt = (s) => {
      s = Math.max(0, Math.floor(s || 0));
      return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    };

    /** 造一个按钮只作为「动作载体」交给右键菜单（不进 DOM）。 */
    function actBtn(text, title, fn) {
      const b = document.createElement('button');
      b.textContent = text;
      b.title = title || '';
      b.onclick = fn;
      return b;
    }

    /**
     * 一条曲目的全部动作（已播放 / 已收录 / 队列共用同一份定义）。
     * kind: 'queue' | 'history' | 'saved'
     */
    function buildActs(it, kind, onChanged) {
      const acts = [];

      if (kind === 'saved') {
        acts.push({ btn: actBtn('从这首开始播放', '从这一首开始播放「已收录曲目」', async () => {
          const r = await call({ action: 'playSaved', from: it.__index });
          const d = r.result || {};
          if (!d.ok) toast(false, d.msg || '播放失败');
        }) });
      }

      /* 缓存：未缓存 →「缓存」；部分缓存 →「补缓存」；全缓存 →「已缓存 ✓」点一下删缓存。 */
      const cache = it.cache;
      const isLocal = it.source === 'local' || (it.song && it.song.source === 'local');
      if (cache && !isLocal) {
        const hasAudio = cache.audio && cache.audio.cached;
        const hasLyric = cache.lyrics && cache.lyrics.cached;
        const full = hasAudio && hasLyric;
        const tip = full
          ? `已缓存：音频 ${cache.audio.mb}MB + 歌词 ${cache.lyrics.lines} 行 —— 点一下删除`
          : `点一下立刻缓存（音频${hasAudio ? '已有' : '待下'}${hasLyric ? ' / 歌词已有' : ' / 歌词待匹配'}）`;
        const label = full ? '已缓存 ✓' : (hasAudio || hasLyric ? '补缓存' : '缓存');
        const b = actBtn(label, tip, async () => {
          const done = () => { b.textContent = label; b.disabled = false; onChanged && onChanged(); };
          if (full) {
            if (!await confirmDialog(`删除《${it.name || ''}》的缓存？\n\n音频 ${cache.audio.mb}MB 会被删掉，下次播放要重新联网取。`)) return;
            try {
              const r = await call({ action: 'cacheSongDrop', song: it.song });
              const d = (r && r.result) || {};
              if (d.ok) toast(true, `已删除缓存（音频 ${d.audio && d.audio.ok ? '✓' : '未删'}，歌词 ${d.lyrics && d.lyrics.ok ? '✓' : '未删'}）`);
              else toast(false, (d.audio && d.audio.msg) || '删除失败');
            } finally { done(); }
          } else {
            b.textContent = '缓存中…';
            b.disabled = true;
            try {
              const r = await call({ action: 'cacheSongFetch', song: it.song });
              const d = (r && r.result) || {};
              if (r && r.ok === false) {
                toast(false, `缓存失败：${r.error || '服务端没有返回原因'}`);
              } else {
                const side = (o, l) => {
                  if (!o) return `${l}：?`;
                  if (o.na) return `${l}：不需要`;
                  if (o.ok && o.skipped === 'already') return `${l}：已有`;
                  if (o.ok) return `${l}：已缓存${o.size ? ` ${(o.size / 1048576).toFixed(1)}MB` : ''}`;
                  return `${l}：${o.msg || o.skipped || '失败'}`;
                };
                const missing = (o) => !o || !(o.ok || o.na);
                const aTxt = side(d.audio, '音频');
                const lTxt = side(d.lyrics, '歌词');
                const bad = missing(d.audio) || missing(d.lyrics);
                toast(!bad, bad ? `${aTxt}；${lTxt}（下次点「补缓存」会再检测一次）` : `${aTxt}；${lTxt}`);
              }
            } finally { done(); }
          }
        });
        acts.push({ btn: b });
      }

      // 手动配词（本地曲写旁车 .lrc；在线曲写缓存）
      if (window.__nekofmPickLyricFile) {
        acts.push({ btn: actBtn('配词', '可同时选主歌词 .lrc 和译文 .trans.lrc，手动配给这一首（不用自己找缓存文件改名）', () => {
          window.__nekofmPickLyricFile({ song: it.song, name: it.name || '' });
        }) });
      }

      const sel = document.createElement('select');
      for (const [v, t] of [['song', '歌曲'], ['keyword', '关键词'], ['artist', '歌手'], ['bvid', 'BV号']]) {
        const o = document.createElement('option');
        o.value = v; o.textContent = t;
        sel.appendChild(o);
      }
      sel.value = (it.source === 'bilibili') ? 'bvid' : 'song';

      const mkKeep = window.__nekofmMkKeepButton || ((o) => {
        const b = actBtn(o.saved ? '已收录 ✓' : '保存到已收录曲目', o.title, o.onAdd);
        if (o.saved) b.disabled = true;
        return b;
      });
      acts.push({ btn: mkKeep({
        saved: !!it.saved,
        title: '保存到「已收录曲目」，开播时作为闲时播放的来源',
        onAdd: async () => {
          const r = await call({ action: 'savedAdd', song: it.song, uname: it.uname });
          if (r.result && r.result.ok && onChanged) onChanged();
          return r;
        },
      }) });

      const blacklistBy = (type, label) => ({
        label: `拉黑（${label}）`,
        title: type === 'song' ? '这首歌以后不再能点' : (type === 'artist' ? '这个歌手的所有歌都不再能点' : (type === 'keyword' ? '歌名包含这个词的都不再能点' : '这个 BV 号不再能点')),
        run: async () => {
          const r = await call({ action: 'blacklistSong', song: it.song, type });
          if (r.result && r.result.ok) onChanged && onChanged();
          else toast(false, (r.result && r.result.msg) || '拉黑失败');
        },
      });
      acts.push('-');
      acts.push(blacklistBy('song', '歌曲'));
      acts.push(blacklistBy('keyword', '关键词'));
      acts.push(blacklistBy('artist', '歌手'));
      acts.push(blacklistBy('bvid', 'BV号'));

      const doRemove = async () => {
        const act = kind === 'queue' ? 'remove' : (kind === 'history' ? 'historyRemove' : 'savedRemove');
        await call({ action: act, index: it.__index });
        onChanged && onChanged();
      };
      acts.push('-');
      acts.push({
        label: kind === 'queue' ? '从播放列表移除' : (kind === 'history' ? '从已播放移除' : '移出已收录曲目'),
        danger: true,
        run: doRemove,
      });
      return { acts, sel, doRemove };
    }

    /** 缓存角标数据：缺哪一半必须说清。 */
    function cacheBadgeOf(it) {
      const c = it.cache;
      if (!c) return null;
      if (it.source === 'local' || (it.song && it.song.source === 'local')) return null;
      const a = c.audio && c.audio.cached;
      const l = c.lyrics && c.lyrics.cached;
      if (a && l) return { cls: 'ok', text: '已缓存', title: `音频 ${c.audio.mb}MB + 歌词 ${c.lyrics.lines} 行，已能离线播放` };
      if (a || l) {
        return {
          cls: 'half',
          text: `半缓存（${a ? '无歌词' : '无音频'}）`,
          title: a
            ? `音频已缓存 ${c.audio.mb}MB，歌词没匹配到 —— 下次点「补缓存」会再检测一次`
            : '歌词已缓存，音频还没下 —— 下次点「补缓存」会再试一次',
        };
      }
      return { cls: 'none', text: '未缓存', title: '还没有缓存，播放时要联网取' };
    }

    /** 已播放列表：lit 渲染（行内只有「再来一次」，其余全在右键菜单）。 */
    function paintHistoryLit(ul, items, emptyText) {
      const { html, render, nothing } = window.__nekofmLit;
      if (!ul.__litOwned) { ul.textContent = ''; ul.__litOwned = true; }
      render(html`${items.length === 0
        ? html`<li><span class="tip">${emptyText}</span></li>`
        : items.map((it) => {
            const badge = cacheBadgeOf(it);
            const durSec = it.duration || (it.song && it.song.duration) || 0;
            return html`<li>
              <span class="idx">${it.__index}</span>
              <span class="nm" title=${it.name || ''}>${it.name || '—'}</span>
              ${badge
                ? html`<span class="cache-badge ${badge.cls}" title=${badge.title}>${badge.text}</span>`
                : html`<span class="cache-badge"></span>`}
              <span class="by">${it.artistText || ''}</span>
              <span class="by by-user">${it.uname || ''}</span>
              <span class="dur">${durSec ? fmt(durSec) : ''}</span>
              <button @click=${async () => {
                // 显式动作：直接点**这一首**（force 越过"刚放过"的去重），而不是拿歌名重新搜一遍
                const r = await call({ action: 'order', song: it.song, force: true });
                const d = (r && r.result) || {};
                if (!d.ok) toast(false, d.msg || '无法播放这首');
                refreshHistory();
              }}>再来一次</button>
            </li>`;
          })}`, ul);

      // 行数据挂在 ul 上而不是闭包里：重复 init 时闭包与监听器不会分属两代
      ul.__rows = items;
      const lis = ul.children;
      for (let i = 0; i < items.length; i++) {
        const li = lis[i];
        const it = items[i];
        if (!li || !it.song) continue;
        li.dataset.i = String(i);
        if (!li.__ctxBound) {
          li.__ctxBound = true;
          li.addEventListener('contextmenu', (e) => {
            const host = e.currentTarget.parentElement;
            const idx = Number(e.currentTarget.dataset.i);
            const rowIt = host && host.__rows ? host.__rows[idx] : null;
            if (!rowIt) return;
            e.preventDefault();
            e.stopPropagation();
            const acts = buildActs(rowIt, 'history', refreshHistory).acts;
            const menu = [];
            for (const a of acts) {
              if (a === '-') { menu.push('-'); continue; }
              menu.push(a.btn
                ? { label: a.btn.textContent, title: a.btn.title, disabled: a.btn.disabled, run: () => a.btn.click() }
                : a);
            }
            openCtx(e.clientX, e.clientY, `${rowIt.name || ''}${rowIt.artistText ? ` — ${rowIt.artistText}` : ''}`, menu);
          });
        }
      }
    }

    /** lit 尚未加载时的最简等价回退（DOM API 建节点，无行内编辑控件）。 */
    function paintHistoryPlain(ul, items, emptyText) {
      ul.textContent = '';
      ul.__rows = items;
      if (!items.length) {
        const li = document.createElement('li');
        const sp = document.createElement('span');
        sp.className = 'tip'; sp.textContent = emptyText;
        li.appendChild(sp); ul.appendChild(li);
        return;
      }
      items.forEach((it, i) => {
        const li = document.createElement('li');
        li.dataset.i = String(i);
        const mk = (cls, text) => { const s = document.createElement('span'); s.className = cls; s.textContent = text == null ? '' : String(text); li.appendChild(s); return s; };
        mk('idx', it.__index);
        mk('nm', it.name || '—').title = it.name || '';
        const badge = cacheBadgeOf(it);
        mk('cache-badge' + (badge ? ' ' + badge.cls : ''), badge ? badge.text : '');
        mk('by', it.artistText || '');
        mk('by by-user', it.uname || '');
        const durSec = it.duration || (it.song && it.song.duration) || 0;
        mk('dur', durSec ? fmt(durSec) : '');
        const again = document.createElement('button');
        again.textContent = '再来一次';
        again.addEventListener('click', async () => {
          const r = await call({ action: 'order', song: it.song, force: true });
          const d = (r && r.result) || {};
          if (!d.ok) toast(false, d.msg || '无法播放这首');
          refreshHistory();
        });
        li.appendChild(again);
        if (it.song) {
          li.addEventListener('contextmenu', (e) => {
            e.preventDefault(); e.stopPropagation();
            const acts = buildActs(it, 'history', refreshHistory).acts;
            const menu = [];
            for (const a of acts) {
              if (a === '-') { menu.push('-'); continue; }
              menu.push(a.btn
                ? { label: a.btn.textContent, title: a.btn.title, disabled: a.btn.disabled, run: () => a.btn.click() }
                : a);
            }
            openCtx(e.clientX, e.clientY, `${it.name || ''}${it.artistText ? ` — ${it.artistText}` : ''}`, menu);
          });
        }
        ul.appendChild(li);
      });
    }

    async function refreshHistory() {
      const ul = $id('histList');
      if (!ul) return;
      const r = await call({ action: 'listHistory', limit: 200 });
      const res = r.result || {};
      if (r.ok === false || (res && res.ok === false)) {
        const cnt = $id('histCount');
        if (cnt) cnt.textContent = '加载失败';
        ul.textContent = '';
        const li = document.createElement('li');
        const tip = document.createElement('span');
        tip.className = 'tip';
        tip.textContent = '读取已播放记录失败，请稍后重试。';
        li.appendChild(tip); ul.appendChild(li);
        return;
      }
      const items = res.items || [];
      items.forEach((it, i) => { it.__index = i + 1; });
      const cnt = $id('histCount');
      if (cnt) cnt.textContent = items.length ? `共 ${items.length} 首` : '';
      const emptyText = '还没有播完的曲目。';
      if (window.__nekofmLit && typeof window.__nekofmLit.render === 'function' && typeof window.__nekofmLit.html === 'function') {
        paintHistoryLit(ul, items, emptyText);
      } else {
        paintHistoryPlain(ul, items, emptyText);
      }
    }

    if ($id('btnClearHist')) $id('btnClearHist').onclick = async () => {
      const r = await call({ action: 'clearHistory' });
      const d = r.result || {};
      if (r.ok === false || d.ok === false) toast(false, '清空已播放记录失败：' + (d.msg || r.error || '未知原因'));
      else toast(true, d.removed ? `已清空 ${d.removed} 首已播放记录` : '已播放记录本来就是空的');
      refreshHistory();
    };

    // ------------------------------------------------------------------ 点歌设置
    async function loadQueueCfg() {
      if (!$id('cfgPerUser')) return;
      const cfg = await (await fetch('/api/command', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'getConfig' }),
      })).json().catch(() => null);
      const q = cfg && cfg.result && cfg.result.config && cfg.result.config.queue;
      if (!q) return;
      $id('cfgPerUser').value = q.perUserMax;
      $id('cfgCooldown').value = Math.round((q.cooldownMs || 0) / 1000);
      $id('cfgMaxSize').value = q.maxSize;
      $id('cfgAllowDup').checked = !!q.allowDuplicate;
      $id('cfgOwnSkip').checked = !(q.danmakuSkip && q.danmakuSkip.ownOnly === false);
    }
    if ($id('btnSaveQueueCfg')) $id('btnSaveQueueCfg').onclick = async () => {
      const r = await call({
        action: 'setConfig',
        patch: {
          queue: {
            perUserMax: Number($id('cfgPerUser').value) || 2,
            cooldownMs: (Number($id('cfgCooldown').value) || 0) * 1000,
            maxSize: Number($id('cfgMaxSize').value) || 50,
            allowDuplicate: $id('cfgAllowDup').checked,
            danmakuSkip: { ownOnly: $id('cfgOwnSkip').checked },
          },
        },
      });
      if (r.ok === false) {
        toast(false, '保存点歌设置失败：' + (r.error || '未知原因'));
        return;
      }
      toast(true, '点歌设置已保存并立即生效');
      $id('btnSaveQueueCfg').textContent = '已保存 ✓';
      setTimeout(() => { $id('btnSaveQueueCfg').textContent = '保存点歌设置'; }, 1500);
    };

    // ------------------------------------------------------------------ 缓存目录
    async function loadCacheDir() {
      if (!$id('cacheDir')) return;
      const r = await call({ action: 'cacheDirInfo' });
      const d = r.result || {};
      $id('cacheDir').value = d.configured || '';
      if ($id('cacheDirNow')) $id('cacheDirNow').textContent = `当前目录：${d.dir || '—'}`;
    }
    if ($id('btnSaveCacheDir')) $id('btnSaveCacheDir').onclick = async () => {
      const r = await call({ action: 'setCacheDir', dir: $id('cacheDir').value.trim() });
      const d = r.result || {};
      const ok = r.ok !== false && d.ok !== false;
      toast(ok, ok ? `缓存目录已切到：${d.dir}` : (d.msg || r.error || '切换失败'));
      loadCacheDir();
    };
    if ($id('btnPickCacheDir')) $id('btnPickCacheDir').onclick = async () => {
      // 借"打开文件夹"的原生对话框，只是拿路径，不改曲库
      const r = await call({ action: 'localOpenFolder' });
      const d = r.result || {};
      if (r.ok === false || d.ok === false) {
        toast(false, '选择缓存目录失败：' + (((d.results && d.results[0] && d.results[0].msg) || d.msg || r.error || '未知原因')));
        return;
      }
      if (d.canceled) return;
      const dir = d.results && d.results[0] && d.results[0].dir;
      if (dir) {
        $id('cacheDir').value = dir.replace(/[\\/]+$/, '') + '\\cache';
        toast(true, '已选取目录，点「保存」后生效');
      }
    };

    // ------------------------------------------------------------------ 启动
    window.__nekofmRefreshLists = () => {
      refreshHistory();
      if (typeof window.__nekofmSyncSaved === 'function') window.__nekofmSyncSaved();
    };
    loadQueueCfg();
    loadCacheDir();
    // 队列首屏就要完整列表（状态广播里只带前 8 条，见 renderState 的说明）
    if (window.__nekofmRefreshQueue) window.__nekofmRefreshQueue();
    refreshHistory();
    window.__nekofmSyncHistory = refreshHistory;

    // lit 是 type=module（defer），到达比本模块晚：到位后把「已播放」用 lit 重画一次
    window.addEventListener('nekofm:lit-ready', () => {
      try { refreshHistory(); } catch (e) { console.error('[library] lit ready 重画失败', e); }
    }, { once: true });

    return { refreshHistory: refreshHistory };
  };
})();
