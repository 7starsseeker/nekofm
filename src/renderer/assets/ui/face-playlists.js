/* ==========================================================================
   face-playlists.js — 「歌单」独立面 + 「直播闲时播放」设置（/console 新外壳）
   --------------------------------------------------------------------------
   数据：listPlaylists（每项 { id,name,description,theme,createdAt,updatedAt,songs:[{entryId,addedAt,song}],count }）
        getIdle → { enabled, scope:'all_collected'|'playlists', playlistIds:[...], shuffle, avoidRecent }
   三个视图：overview（总览） / idle（直播闲时播放） / <playlist id>（歌单详情）
   不变量：
     · 写操作后统一 refreshAll；成功后广播 nekofm:playlists-changed；
     · 歌单内曲目用 entryId 定位（过滤/批量都用 entryId）；播放起始位置用整份 songs 的 1 起下标；
     · 拖拽排序只在无搜索筛选时启用；乐观更新 + 后端 reorderPlaylist 失败回滚；
     · 所有元数据/用户文本走 textContent 或 K.esc；封面 URL 经 K.safeCover 校验；
     · 闲时草稿与已保存快照分离：有未保存更改时不被外部刷新覆盖；保存只用合法目标并展示警告不回退。
   ========================================================================== */
(function () {
  'use strict';
  const K = window.NkCuration;
  const FACES = (window.__nekofmFaces = window.__nekofmFaces || {});

  const SWATCHES = ['#3fb8cf', '#46b889', '#e0a548', '#e06c6c', '#9d7fe8', '#e37fb4', '#5286e8', '#7c8ea3'];
  const THEME_FALLBACK = '#3fb8cf';
  // M3U 文件导入上限，与主进程 user-playlists.js 的 MAX_M3U_BYTES 保持一致；
  // 在 File.text() 把整份文件读进内存之前就拦掉，避免超大文件先占满渲染进程再在后端被拒。
  const IMPORT_MAX_BYTES = 2 * 1024 * 1024;
  const SORT_OPTS = [
    ['title', '标题'], ['artist', '歌手'], ['album', '专辑'], ['duration', '时长'], ['source', '来源'], ['added', '加入时间'],
  ];

  FACES.playlists = function (ctx) {
    const root = ctx.mount;
  // 统一走 K.toast：它既写主进程日志（window.__nekofmToast），也在页内弹 #nkToasts。
  // 不要直接用 control.js 的旧 ctx.toast —— 那个只写日志，页面里看不见任何提示。
  const toast = (ok, text) => K.toast(ok, text);
    const confirm = (msg) => (typeof ctx.confirm === 'function' ? ctx.confirm(msg) : K.confirm(msg));

    root.innerHTML = [
      '<div class="nkm-page nk-newpage" id="nkmPage">',
      '  <aside class="nkm-side" aria-label="歌单导航">',
      '    <div class="nkm-side-head"><div><div class="nkm-side-kicker">LIBRARY</div><h2 class="nkm-side-title">歌单</h2></div><button type="button" id="nkmNewBtn" class="nk-btn primary small">＋ 新建</button></div>',
      '    <nav class="nkm-sidenav" id="nkmSideNav" aria-label="歌单与闲时播放"></nav>',
      '    <div class="nkm-side-foot">',
      '      <button type="button" id="nkmIdleNav" class="nkm-idlenav" aria-pressed="false"></button>',
      '      <div class="nkm-side-tools">',
      '        <button type="button" id="nkmImportBtn" class="nk-btn small">导入 M3U</button>',
      '        <button type="button" id="nkmMergeBtn" class="nk-btn small">合并歌单…</button>',
      '        <button type="button" id="nkmRefreshBtn" class="nk-iconbtn" title="刷新歌单" aria-label="刷新歌单">↻</button>',
      '      </div>',
      '    </div>',
      '  </aside>',
      '  <section class="nkm-main" id="nkmMain" tabindex="-1"></section>',
      '  <div class="nkm-modal-layer" id="nkmModalLayer" hidden></div>',
      '</div>',
    ].join('\n');

    const $ = (id) => root.querySelector('#' + id);
    const els = { page: $('nkmPage'), side: root.querySelector('.nkm-side'), sideNav: $('nkmSideNav'), idleNav: $('nkmIdleNav'), main: $('nkmMain'), layer: $('nkmModalLayer'), newBtn: $('nkmNewBtn'), importBtn: $('nkmImportBtn'), mergeBtn: $('nkmMergeBtn'), refreshBtn: $('nkmRefreshBtn') };

    const S = {
      loaded: false, loading: false, error: '', seq: 0,
      playlists: [],
      view: 'overview', // overview | idle | <playlist id>
      query: '', batch: false, sel: new Set(),
      sortBy: 'title', sortDir: 'asc',
      dragging: null, reorderBusy: false, sortBusy: false, rowBusy: false,
      visibleEntries: [],
      modal: null, modalSeq: 0,
      idle: {
        loaded: false, loading: false, error: '', dirty: false, saving: false, saveError: '',
        enabled: false, scope: 'all_collected', playlistIds: new Set(), shuffle: true, avoidText: '10',
        savedCount: 0, savedKnown: false, saved: null,
      },
    };

    /* ================================================================ 纯工具 */
    function songOf(entry) { return (entry && (entry.song || entry)) || {}; }
    function entryIdOf(entry) { return entry && entry.entryId != null ? String(entry.entryId) : ''; }
    function plSongs(pl) { return (pl && Array.isArray(pl.songs)) ? pl.songs : []; }
    function plCount(pl) { return plSongs(pl).length; }
    function plDur(pl) { let t = 0; for (const e of plSongs(pl)) t += Number(songOf(e).duration) || 0; return t; }
    function findPl(id) { const s = String(id == null ? '' : id); return S.playlists.find((p) => String(p.id) === s) || null; }
    function currentPl() { return (S.view !== 'overview' && S.view !== 'idle') ? findPl(S.view) : null; }
    function normPl(p) {
      const songs = Array.isArray(p.songs) ? p.songs.slice() : [];
      return Object.assign({}, p, {
        id: p.id != null ? p.id : '', name: String(p.name == null ? '' : p.name),
        description: String(p.description == null ? '' : p.description), theme: p.theme || '',
        songs, count: songs.length,
        createdAt: Number(p.createdAt) || 0, updatedAt: Number(p.updatedAt || p.createdAt) || 0,
      });
    }
    function extractPlaylist(r) {
      if (!r || r.ok === false) return null;
      const p = r.playlist || r.item || r.created || (r.id && Array.isArray(r.songs) ? r : null);
      return p && typeof p === 'object' && p.id != null ? normPl(p) : null;
    }
    function createdIdOf(r) {
      if (!r) return '';
      const p = r.playlist || r.created || r.item || r;
      if (p && typeof p === 'object' && (p.id != null && p.id !== '')) return p.id;
      return (r.id != null && r.id !== '') ? r.id : '';
    }
    async function resolveCreatedId(r, name) {
      const d = createdIdOf(r);
      if (d !== '') return d;
      const lr = await K.call({ action: 'listPlaylists' });
      if (lr && lr.ok !== false && Array.isArray(lr.playlists)) {
        const same = lr.playlists.filter((p) => String(p.name) === name);
        same.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
        if (same[0]) return same[0].id;
      }
      return '';
    }
    function replaceLocal(updated) {
      const i = S.playlists.findIndex((p) => String(p.id) === String(updated.id));
      if (i >= 0) S.playlists[i] = updated; else S.playlists.push(updated);
    }
    function notifyChanged() { try { window.dispatchEvent(new CustomEvent('nekofm:playlists-changed')); } catch { /* */ } }
    function scrollMainTop() { const m = document.getElementById('v2main'); if (m) m.scrollTop = 0; }
    function focusLater(id) { setTimeout(() => { try { const el = els.main.querySelector('#' + id); if (el && el.focus) el.focus({ preventScroll: true }); } catch { /* */ } }, 20); }
    function rowElByEntry(id) {
      const rows = els.main.querySelector('#nkmRows'); if (!rows) return null;
      const s = String(id);
      for (const r of rows.querySelectorAll('.nkm-row')) if (r.dataset.entry === s) return r;
      return null;
    }
    function sourceBadge(it) {
      const info = K.sourceInfo(it);
      return '<span class="nkc-srcbadge nk-src-' + K.esc(info.key) + '" style="--tone:' + K.esc(info.tone) + '"><i></i>' + K.esc(info.label) + '</span>';
    }
    function hueOf(str) { let h = 0; const s = String(str || ''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360; }
    function coverInner(entry) {
      const s = songOf(entry); const src = K.safeCover(s.cover);
      const title = K.songTitle(s);
      return '<span class="nkc-cover nkm-thumbcover nk-src-' + K.esc(K.sourceKey(s)) + '" style="--h:' + hueOf(title) + ';--tone:' + K.esc(K.sourceInfo(s).tone) + '">'
        + '<b class="nkc-cover-fb" aria-hidden="true">' + K.esc(K.firstChar(title)) + '</b>'
        + (src ? '<img src="' + K.esc(src) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '') + '</span>';
    }
    function hayOfSong(s) {
      return [K.songTitle(s), K.artistsOf(s), K.albumOf(s), K.sourceInfo(s).label, K.songTitle(s)].join('\n').toLowerCase();
    }

    /* ================================================================ 数据刷新 */
    async function refreshAll(showLoading) {
      const seq = ++S.seq;
      S.loading = true;
      if (!S.loaded) renderSide(), renderMain();
      const r = await K.call({ action: 'listPlaylists' });
      if (seq !== S.seq) return r;
      S.loading = false;
      if (!r || r.ok === false) {
        const msg = (r && r.msg) || '未知错误';
        S.error = msg;
        if (!S.loaded) S.playlists = [];
        renderSide(); renderMain();
        if (S.loaded) toast(false, '刷新歌单失败：' + msg);
        return r;
      }
      S.error = '';
      S.loaded = true;
      S.playlists = (Array.isArray(r.playlists) ? r.playlists : []).map(normPl);
      if (S.view !== 'overview' && S.view !== 'idle' && !findPl(S.view)) S.view = 'overview';
      // 当前歌单的选择集去掉已经不存在的 entryId
      const cur = currentPl();
      if (cur) { const ids = new Set(plSongs(cur).map(entryIdOf)); for (const id of Array.from(S.sel)) if (!ids.has(id)) S.sel.delete(id); } else S.sel.clear();
      renderSide(); renderMain();
      return r;
    }

    /* ================================================================ 侧栏 */
    function idleSnapshotNow() {
      const I = S.idle;
      return { enabled: !!I.enabled, scope: I.scope === 'playlists' ? 'playlists' : 'all_collected', playlistIds: Array.from(I.playlistIds).map(String).sort(), shuffle: !!I.shuffle, avoidText: String(I.avoidText).trim() };
    }
    function idleDirty() {
      const I = S.idle; if (!I.saved) return false;
      const a = idleSnapshotNow(); const b = I.saved;
      return a.enabled !== b.enabled || a.scope !== b.scope || a.shuffle !== b.shuffle || a.avoidText !== b.avoidText || a.playlistIds.join('|') !== b.playlistIds.join('|');
    }
    function idleSummaryState() {
      // 侧栏/总览横幅展示「已保存」的状态，避免把未保存草稿误当成生效配置
      const I = S.idle;
      const src = (I.saved && I.dirty) ? I.saved : idleSnapshotNow();
      let valid = [], missing = [];
      if (src.scope === 'playlists') {
        for (const sid of src.playlistIds) { const p = findPl(sid); if (p) valid.push(p); else missing.push(sid); }
      }
      const validSongs = valid.reduce((n, p) => n + plCount(p), 0);
      let problem = '';
      if (src.enabled) {
        if (src.scope === 'all_collected') { if (I.savedKnown && I.savedCount === 0) problem = '已收录曲目为空，闲时没有可播曲目'; }
        else if (!valid.length) problem = missing.length ? '所选歌单已被删除，目标为空' : '还没有选择目标歌单';
        else if (validSongs === 0) problem = '所选歌单都是空的，闲时没有可播曲目';
      }
      return { enabled: !!src.enabled, scope: src.scope, valid, missing, missingCount: missing.length, validSongs, problem, shuffle: !!src.shuffle, avoidText: src.avoidText };
    }
    function idleStatusText() {
      const I = S.idle;
      if (!I.loaded) return I.error ? '闲时设置读取失败' : '正在读取闲时设置…';
      const st = idleSummaryState();
      if (!st.enabled) return '未开启 · 进入设置';
      if (st.problem) return '已开启 · ' + st.problem;
      if (st.scope === 'all_collected') return '已开启 · 全部已收录曲目';
      return '已开启 · 指定歌单 ' + st.valid.length + ' 个';
    }
    function renderSide() {
      const totalSongs = S.playlists.reduce((n, p) => n + plCount(p), 0);
      let html = '';
      html += '<button type="button" class="nkm-navall' + (S.view === 'overview' ? ' active' : '') + '" data-view="overview"' + (S.view === 'overview' ? ' aria-current="page"' : '') + '>'
        + '<span class="nkm-navall-ic" aria-hidden="true">▦</span><span class="nkm-navall-tx"><b>全部歌单</b><small>' + S.playlists.length + ' 个歌单 · ' + totalSongs + ' 首</small></span></button>';
      if (S.playlists.length) {
        html += '<div class="nkm-navlist" role="list">';
        for (const p of S.playlists) {
          const active = S.view !== 'overview' && S.view !== 'idle' && String(p.id) === String(S.view);
          const tone = K.themeColor(p.theme);
          html += '<button type="button" role="listitem" class="nkm-plitem' + (active ? ' active' : '') + '" data-view="' + K.esc(p.id) + '"' + (active ? ' aria-current="page"' : '') + ' style="--tone:' + K.esc(tone) + '" title="' + K.esc(p.name) + '">'
            + '<span class="nkm-plbar" aria-hidden="true"></span><span class="nkm-plitem-tx"><b class="nkm-plname">' + K.esc(p.name) + '</b><small class="nkm-plmeta">' + plCount(p) + ' 首 · ' + K.esc(K.fmtDur(plDur(p)) === '--:--' ? '0:00' : K.fmtLong(plDur(p))) + '</small></span>'
            + '</button>';
        }
        html += '</div>';
      } else if (S.loaded) {
        html += '<div class="nkm-sidenote">还没有歌单<br>点上方「＋ 新建」创建第一张</div>';
      }
      els.sideNav.innerHTML = html;
      const st = idleSummaryState();
      const cls = !S.idle.loaded ? '' : (!st.enabled ? 'off' : (st.problem ? 'warn' : 'on'));
      els.idleNav.className = 'nkm-idlenav ' + cls + (S.view === 'idle' ? ' active' : '');
      els.idleNav.setAttribute('aria-pressed', S.view === 'idle' ? 'true' : 'false');
      els.idleNav.innerHTML = '<span class="nkm-idlenav-dot" aria-hidden="true"></span><span class="nkm-idlenav-tx"><b>直播闲时播放</b><small>' + K.esc(idleStatusText()) + '</small></span><span class="nkm-idlenav-arrow" aria-hidden="true">›</span>';
    }

    /* ================================================================ 视图切换 */
    function selectView(view, opts) {
      const o = opts || {};
      const prev = S.view;
      S.view = view;
      if (view !== prev) { S.sel.clear(); S.batch = false; S.query = ''; S.reorderBusy = false; S.sortBusy = false; }
      if (view !== 'idle') { /* 保留闲时草稿（若有未保存更改不丢） */ }
      if (view === 'idle' && S.idle.loaded === false && !S.idle.loading) loadIdle(false);
      if (!o.keepScroll) scrollMainTop();
      renderSide();
      renderMain(o.focusId);
    }
    function renderMain(focusId) {
      if (!S.loaded) {
        if (S.loading || !S.error) els.main.innerHTML = '<div class="nkm-state nkm-state-loading"><div class="nkm-spinner" aria-hidden="true"></div><h3>正在读取歌单…</h3><p>稍等片刻，正在整理你的歌单与曲目。</p></div>';
        else els.main.innerHTML = '<div class="nkm-state nkm-state-error" role="alert"><div class="nkc-state-glyph">!</div><h3>没能读取歌单</h3><p>' + K.esc(S.error) + '</p><div class="nkc-state-actions"><button type="button" class="nk-btn primary" data-act="retry-playlists">重试</button></div></div>';
        return;
      }
      if (S.view === 'overview') renderOverview();
      else if (S.view === 'idle') renderIdle();
      else {
        const pl = currentPl();
        if (!pl) { S.view = 'overview'; renderSide(); renderOverview(); }
        else renderDetail(pl);
      }
      if (focusId) focusLater(focusId);
    }

    /* ================================================================ 总览 */
    function renderOverview() {
      const totalSongs = S.playlists.reduce((n, p) => n + plCount(p), 0);
      const totalDur = S.playlists.reduce((n, p) => n + plDur(p), 0);
      const st = idleSummaryState();
      const I = S.idle;
      let idleCls = 'nkm-idlebanner ', idleHead = '直播闲时播放', idleDesc = '';
      if (!I.loaded) { idleCls += ''; idleDesc = I.error ? '读取闲时设置失败：' + I.error : '正在读取闲时设置…'; }
      else if (!st.enabled) { idleCls += 'off'; idleHead = '直播闲时播放 · 未开启'; idleDesc = '进入直播后不会自动接播。可以设定为全部已收录曲目，或只挑几个歌单。'; }
      else if (st.problem) { idleCls += 'warn'; idleHead = '直播闲时播放 · 已开启（' + st.problem + '）'; idleDesc = '已开启但目标为空时不会自动回退，请到设置里补齐目标。'; }
      else {
        idleCls += 'on'; idleHead = '直播闲时播放 · 已开启';
        idleDesc = (st.scope === 'all_collected' ? '全部已收录曲目（' + (I.savedKnown ? I.savedCount + ' 首' : '数量读取中') + '）' : '指定歌单 ' + st.valid.map((p) => '《' + p.name + '》').join('、') + '（共 ' + st.validSongs + ' 首）')
          + ' · ' + (st.shuffle ? '随机顺序' : '顺序播放') + ' · 近期不重复 ' + (Number(st.avoidText) || 0) + ' 首';
      }
      let cardsHtml = '';
      if (!S.playlists.length) {
        cardsHtml = '<div class="nkm-empty"><div class="nkc-state-glyph">♫</div><h3>还没有歌单</h3><p>把已收录曲目按心情、场景或主题编成歌单。歌单可以播放、排进点歌队列，也能作为直播闲时播放的目标。</p>'
          + '<div class="nkc-state-actions"><button type="button" class="nk-btn primary" data-act="new-playlist">＋ 新建第一个歌单</button><button type="button" class="nk-btn" data-act="import-m3u">导入 M3U 歌单</button><button type="button" class="nk-btn" data-act="goto-collection">去已收录曲目挑歌</button></div>'
          + '<p class="nkm-empty-tip">提示：新建后进入歌单详情，点「从已收录添加」即可批量选歌。</p></div>';
      } else {
        cardsHtml = '<div class="nkm-cards">';
        for (const p of S.playlists) {
          const tone = K.themeColor(p.theme); const n = plCount(p); const dur = plDur(p);
          cardsHtml += '<article class="nkm-card" style="--tone:' + K.esc(tone) + '">'
            + '<div class="nkm-card-strip" aria-hidden="true"></div>'
            + '<button type="button" class="nkm-card-main" data-act="open-playlist" data-id="' + K.esc(p.id) + '" aria-label="打开歌单 ' + K.esc(p.name) + '">'
            + '<span class="nkm-card-kicker"><span class="nkm-dot" style="--tone:' + K.esc(tone) + '"></span>PLAYLIST</span>'
            + '<span class="nkm-card-name">' + K.esc(p.name) + '</span>'
            + '<span class="nkm-card-desc">' + K.esc(p.description || '还没有描述，点开编辑可以补上一句。') + '</span>'
            + '<span class="nkm-card-meta"><b>' + n + '</b> 首曲目 <i>·</i> ' + K.esc(dur ? K.fmtLong(dur) : '0 分钟') + ' <i>·</i> 更新于 ' + K.esc(K.fmtDate(p.updatedAt) || '—') + '</span>'
            + '</button>'
            + '<div class="nkm-card-actions">'
            + '<button type="button" class="nk-btn small primary" data-act="pl-play" data-id="' + K.esc(p.id) + '"' + (n ? '' : ' disabled title="空歌单暂无可播曲目"') + '>▶ 播放</button>'
            + '<button type="button" class="nk-btn small" data-act="pl-queue" data-id="' + K.esc(p.id) + '"' + (n ? '' : ' disabled title="空歌单暂无可排曲目"') + '>加入队列</button>'
            + '<button type="button" class="nk-btn small" data-act="pl-copy" data-id="' + K.esc(p.id) + '" title="复制整个歌单">复制</button>'
            + '<button type="button" class="nk-btn small" data-act="pl-export" data-id="' + K.esc(p.id) + '" title="导出为 M3U 文件">导出</button>'
            + '</div></article>';
        }
        cardsHtml += '</div>';
      }
      els.main.innerHTML = [
        '<div class="nkm-ov">',
        '  <header class="nkm-head">',
        '    <div class="nkm-head-main"><div class="nkc-crumb">资料库 <span>/</span> <b>歌单</b></div>',
        '      <div class="nkm-title-row"><h2 class="nkm-title">歌单</h2><span class="nkm-title-en">PLAYLISTS</span></div>',
        '      <p class="nkm-sub">为不同的时刻编一张歌单：从已收录曲目里挑歌、排序、导出或排进直播队列。歌单与已收录曲目互相独立，移除歌单不会动到已收录。</p></div>',
        '    <div class="nkm-head-actions"><button type="button" class="nk-btn primary" data-act="new-playlist">＋ 新建歌单</button><button type="button" class="nk-btn" data-act="merge-playlists"' + (S.playlists.length < 2 ? ' disabled title="至少需要两个歌单才能合并"' : '') + '>合并歌单…</button><button type="button" class="nk-btn" data-act="import-m3u">导入 M3U</button></div>',
        '  </header>',
        '  <section class="nkc-stats" aria-label="歌单统计">',
        '    <div class="nkc-stat"><div class="nkc-stat-v" id="nkmOvPls">' + S.playlists.length + '</div><div class="nkc-stat-k">歌单数量 <span>PLAYLISTS</span></div></div>',
        '    <div class="nkc-stat"><div class="nkc-stat-v" id="nkmOvSongs">' + totalSongs + '</div><div class="nkc-stat-k">总曲目 <span>含跨歌单重复</span></div></div>',
        '    <div class="nkc-stat"><div class="nkc-stat-v nkc-stat-dur" id="nkmOvDur">' + (totalDur ? K.esc(K.fmtLong(totalDur)) : '0 分钟') + '</div><div class="nkc-stat-k">总时长 <span>RUNTIME</span></div></div>',
        '  </section>',
        '  <section class="' + idleCls + '" id="nkmIdleBanner" aria-label="直播闲时播放状态">',
        '    <div class="nkm-idlebanner-ic" aria-hidden="true">◐</div>',
        '    <div class="nkm-idlebanner-tx"><b>' + K.esc(idleHead) + '</b><p>' + K.esc(idleDesc) + '</p></div>',
        '    <button type="button" class="nk-btn" data-act="goto-idle">' + (st.enabled ? '设置闲时播放' : '去设置') + ' →</button>',
        '  </section>',
        '  <div class="nkm-ovsec-head"><h3>全部歌单</h3><span class="nkm-muted">' + S.playlists.length + ' 个 · 点击卡片标题进入详情</span></div>',
        cardsHtml,
        '</div>',
      ].join('\n');
    }
    /** 外部閒时状态改变但当前在总览：只更新横幅（避免整页重绘打断滚动/焦点）。 */
    function updateOverviewIdleBanner() {
      if (S.view !== 'overview' || S.modal) return;
      renderOverview();
    }

    /* ================================================================ 歌单详情 */
    function sortOptsHtml(current) {
      return SORT_OPTS.map(([v, l]) => '<option value="' + v + '"' + (v === current ? ' selected' : '') + '>' + l + '</option>').join('');
    }
    function renderDetail(pl) {
      const tone = K.themeColor(pl.theme);
      const n = plCount(pl); const dur = plDur(pl);
      const updated = K.fmtDate(pl.updatedAt || pl.createdAt);
      const hasSearch = !!S.query.trim();
      els.main.innerHTML = [
        '<div class="nkm-detail" data-pl="' + K.esc(pl.id) + '">',
        '  <header class="nkm-dhead">',
        '    <div class="nkm-dhead-top">',
        '      <div class="nkm-dhead-main">',
        '        <div class="nkc-crumb"><button type="button" class="nkm-linkbtn" data-act="open-playlist" data-id="">歌单</button> <span>/</span> <b>' + K.esc(pl.name) + '</b></div>',
        '        <div class="nkm-title-row"><span class="nkm-themedot" style="--tone:' + K.esc(tone) + '" aria-hidden="true"></span><h2 class="nkm-title nkm-title-pl" id="nkmPlTitle">' + K.esc(pl.name) + '</h2></div>',
        '        <p class="nkm-desc' + (pl.description ? '' : ' empty') + '">' + K.esc(pl.description || '还没有描述。点「编辑描述与主题色」补充这张歌单的说明。') + '</p>',
        '        <div class="nkm-dmeta"><span class="nkm-pill"><b id="nkmPlCountTop">' + n + '</b> 首曲目</span><span class="nkm-pill">总时长 ' + K.esc(dur ? K.fmtLong(dur) : '0 分钟') + '</span><span class="nkm-pill">更新于 ' + K.esc(updated || '—') + '</span></div>',
        '        <div class="nkm-dactions">',
        '          <button type="button" class="nk-btn primary" id="nkmPlayPl" data-act="pl-play" data-id="' + K.esc(pl.id) + '"' + (n ? '' : ' disabled title="空歌单暂无可播曲目"') + '>▶ 播放全部</button>',
        '          <button type="button" class="nk-btn" id="nkmQueuePl" data-act="pl-queue" data-id="' + K.esc(pl.id) + '"' + (n ? '' : ' disabled title="空歌单暂无可排曲目"') + '>加入点歌队列</button>',
        '          <button type="button" class="nk-btn primary" id="nkmAddFromSaved" data-act="pl-add-saved" data-id="' + K.esc(pl.id) + '">＋ 从已收录添加</button>',
        '          <button type="button" class="nk-btn" id="nkmRenamePl" data-act="pl-rename" data-id="' + K.esc(pl.id) + '">重命名</button>',
        '          <button type="button" class="nk-btn" id="nkmEditPl" data-act="pl-edit" data-id="' + K.esc(pl.id) + '">编辑描述与主题色</button>',
        '          <button type="button" class="nk-btn" id="nkmCopyPl" data-act="pl-copy" data-id="' + K.esc(pl.id) + '">复制歌单</button>',
        '          <button type="button" class="nk-btn" id="nkmExportPl" data-act="pl-export" data-id="' + K.esc(pl.id) + '">导出 M3U</button>',
        '          <button type="button" class="nk-btn" id="nkmImportPl" data-act="import-m3u">导入 M3U</button>',
        '          <button type="button" class="nk-btn danger" id="nkmDeletePl" data-act="pl-delete" data-id="' + K.esc(pl.id) + '">删除歌单</button>',
        '        </div>',
        '      </div>',
        '    </div>',
        '  </header>',
        '  <div class="nkm-toolbar">',
        '    <div class="nkc-search' + (hasSearch ? ' has-q' : '') + '" id="nkmSearchWrap"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
        '      <input id="nkmSearchPl" type="search" autocomplete="off" spellcheck="false" placeholder="在歌单内搜索歌名 / 歌手 / 专辑 / 来源…" aria-label="在歌单内搜索" value="' + K.esc(S.query) + '">',
        '      <button type="button" id="nkmSearchPlClear" class="nkc-search-clear" title="清除搜索" aria-label="清除搜索"' + (hasSearch ? '' : ' hidden') + '>✕</button></div>',
        '    <label class="nkc-select"><span>自动排序</span><select id="nkmSortBy" aria-label="自动排序依据">' + sortOptsHtml(S.sortBy) + '</select></label>',
        '    <label class="nkc-select"><span>顺序</span><select id="nkmSortDir" aria-label="排序方向"><option value="asc"' + (S.sortDir === 'asc' ? ' selected' : '') + '>升序</option><option value="desc"' + (S.sortDir === 'desc' ? ' selected' : '') + '>降序</option></select></label>',
        '    <div class="nkm-batch">',
        '      <label class="nkm-check nkm-batch-toggle"><input type="checkbox" id="nkmBatchToggle"' + (S.batch ? ' checked' : '') + '><span>批量选择</span></label>',
        '      <div class="nkm-batch-tools' + (S.batch ? '' : ' is-off') + '" id="nkmBatchTools" aria-label="批量操作">',
        '        <span class="nkm-batch-count" id="nkmSelCount">已选 0 首</span>',
        '        <button type="button" class="nk-btn small" data-batch="all">全选当前</button>',
        '        <button type="button" class="nk-btn small" data-batch="invert">反选</button>',
        '        <button type="button" class="nk-btn small" data-batch="clear">清除</button>',
        '        <button type="button" class="nk-btn small danger" data-batch="remove">移除所选</button>',
        '        <button type="button" class="nk-btn small" data-batch="move">移动到…</button>',
        '        <button type="button" class="nk-btn small" data-batch="copy">复制到…</button>',
        '      </div>',
        '    </div>',
        '  </div>',
        '  <div class="nkc-resultbar"><span class="nkc-count" id="nkmPlCount" aria-live="polite"></span><span class="nkc-resulthint" id="nkmPlHint"></span></div>',
        '  <div class="nkm-rows" id="nkmRows" role="list" aria-label="' + K.esc(pl.name) + ' 的曲目"></div>',
        '</div>',
      ].join('\n');
      renderDetailRows(pl);
      updateBatchBar(pl);
    }
    function filteredEntries(pl) {
      const q = S.query.trim().toLowerCase();
      const toks = q ? q.split(/\s+/).filter(Boolean) : [];
      const out = [];
      plSongs(pl).forEach((entry, i) => {
        if (toks.length) {
          const hay = (entry._hay || (entry._hay = hayOfSong(songOf(entry))));
          if (!toks.every((t) => hay.indexOf(t) >= 0)) return;
        }
        out.push({ entry, id: entryIdOf(entry), pos: i + 1 });
      });
      return out;
    }
    function renderDetailRows(pl) {
      if (!pl) return;
      const rowsEl = els.main.querySelector('#nkmRows');
      if (!rowsEl) return;
      const all = plSongs(pl);
      const entries = filteredEntries(pl);
      S.visibleEntries = entries;
      const active = !!S.query.trim();
      const busy = S.reorderBusy || S.sortBusy;
      const canReorder = !active && !busy;
      const canDrag = canReorder && !S.batch && all.length > 1;
      const countEl = els.main.querySelector('#nkmPlCount');
      if (countEl) countEl.textContent = '显示 ' + entries.length + ' / ' + all.length + ' 首';
      const hintEl = els.main.querySelector('#nkmPlHint');
      if (hintEl) hintEl.textContent = active ? '筛选状态下已暂停拖拽与上下移，避免打乱整份歌单顺序' : (S.batch ? '批量选择模式：点击行或勾选框切换选中' : (busy ? '正在保存顺序…' : '拖拽行或使用 ↑ ↓ 调整顺序，新顺序立即保存'));
      const clearBtn = els.main.querySelector('#nkmSearchPlClear');
      if (clearBtn) clearBtn.hidden = !active;
      const wrap = els.main.querySelector('#nkmSearchWrap');
      if (wrap) wrap.classList.toggle('has-q', active);
      if (!all.length) {
        S.visibleEntries = [];
        rowsEl.innerHTML = '<div class="nkm-empty nkm-empty-pl"><div class="nkc-state-glyph">♫</div><h3>这个歌单还是空的</h3><p>从已收录曲目里挑一些放进来：可以搜索、多选，一次批量加入。</p><div class="nkc-state-actions"><button type="button" class="nk-btn primary" data-act="pl-add-saved" data-id="' + K.esc(pl.id) + '">＋ 从已收录添加</button><button type="button" class="nk-btn" data-act="goto-collection">去已收录曲目</button></div></div>';
        return;
      }
      if (!entries.length) {
        rowsEl.innerHTML = '<div class="nkc-state nkc-state-nofilter"><div class="nkc-state-glyph">⌕</div><h3>歌单里没有符合「' + K.esc(S.query.trim()) + '」的曲目</h3><p>这张歌单共有 ' + all.length + ' 首曲目。</p><div class="nkc-fixes"><button type="button" class="nk-fix" data-act="clear-pl-search">清除搜索 <b>恢复显示 ' + all.length + ' 首</b></button></div></div>';
        return;
      }
      let html = '<div class="nkm-rowhead" aria-hidden="true"><span></span><span></span><span>#</span><span></span><span>标题 / 歌手</span><span class="nkm-col-album">专辑</span><span class="nkm-lsrc">来源</span><span class="r">时长</span><span class="r">操作</span></div>';
      if (active) html += '<div class="nkm-drag-note" role="note">已暂停拖拽与上下移排序：当前只显示筛选结果，避免把整份歌单的顺序打乱。清除搜索后可继续调整。</div>';
      entries.forEach(({ entry, id, pos }, i) => {
        const s = songOf(entry); const title = K.songTitle(s); const artist = K.artistsOf(s); const album = K.albumOf(s);
        const sel = S.batch && S.sel.has(id);
        const playable = !!id;
        const upTitle = active ? '筛选状态下暂停排序，请先清除搜索' : (pos <= 1 ? '已经是第一首' : '上移（Alt+↑）');
        const downTitle = active ? '筛选状态下暂停排序，请先清除搜索' : (pos >= all.length ? '已经是最后一首' : '下移（Alt+↓）');
        html += '<div class="nkm-row' + (sel ? ' sel' : '') + (canDrag ? ' can-drag' : '') + '" role="listitem" tabindex="-1" data-entry="' + K.esc(id) + '" data-pos="' + pos + '" draggable="' + (canDrag ? 'true' : 'false') + '">'
          + '<span class="nkm-drag" title="' + K.esc(active ? '筛选状态下暂停拖拽' : (S.batch ? '批量选择模式下暂停拖拽' : (busy ? '正在保存顺序…' : '按住拖拽调整顺序'))) + '" aria-hidden="true">' + (canDrag ? '⠿' : '·') + '</span>'
          + '<span class="nkm-rowsel">' + (S.batch ? '<input type="checkbox" data-row-sel="' + K.esc(id) + '"' + (sel ? ' checked' : '') + ' aria-label="' + K.esc('选择《' + title + '》') + '">' : '') + '</span>'
          + '<span class="nkm-rowno">' + String(i + 1).padStart(2, '0') + '</span>'
          + '<span class="nkm-rowthumb">' + coverInner(entry) + '</span>'
          + '<span class="nkm-rowmain"><span class="nkm-rowtitle" title="' + K.esc(title) + '">' + K.esc(title) + '</span><span class="nkm-rowartist" title="' + K.esc(artist) + '">' + K.esc(artist) + '</span></span>'
          + '<span class="nkm-rowalbum" title="' + K.esc(album || '未知专辑') + '">' + K.esc(album || '—') + '</span>'
          + '<span class="nkm-lsrc">' + sourceBadge(s) + '</span>'
          + '<span class="nkm-rowdur">' + K.esc(K.fmtDur(s.duration)) + '</span>'
          + '<span class="nkm-rowacts">'
          + '<button type="button" class="nkm-actbtn nkm-act-play" data-act="row-play" data-entry="' + K.esc(id) + '"' + (playable ? '' : ' disabled') + ' title="从这首开始播放" aria-label="' + K.esc('从《' + title + '》开始播放') + '">▶</button>'
          + '<button type="button" class="nkm-actbtn" data-act="row-up" data-entry="' + K.esc(id) + '"' + ((!canReorder || pos <= 1) ? ' disabled' : '') + ' title="' + K.esc(upTitle) + '" aria-label="' + K.esc('上移《' + title + '》') + '">↑</button>'
          + '<button type="button" class="nkm-actbtn" data-act="row-down" data-entry="' + K.esc(id) + '"' + ((!canReorder || pos >= all.length) ? ' disabled' : '') + ' title="' + K.esc(downTitle) + '" aria-label="' + K.esc('下移《' + title + '》') + '">↓</button>'
          + '<button type="button" class="nkm-actbtn danger" data-act="row-remove" data-entry="' + K.esc(id) + '"' + (playable ? '' : ' disabled') + ' title="从歌单移除（不影响已收录）" aria-label="' + K.esc('从歌单移除《' + title + '》') + '">✕</button>'
          + '</span></div>';
      });
      rowsEl.innerHTML = html;
    }
    function updateBatchBar(pl) {
      if (!pl) return;
      const tools = els.main.querySelector('#nkmBatchTools');
      if (tools) tools.classList.toggle('is-off', !S.batch);
      let validSel = 0; const ids = new Set(plSongs(pl).map(entryIdOf));
      for (const id of S.sel) if (ids.has(id)) validSel++;
      const countEl = els.main.querySelector('#nkmSelCount');
      if (countEl) countEl.textContent = '已选 ' + validSel + ' 首';
      const toggle = els.main.querySelector('#nkmBatchToggle'); if (toggle) toggle.checked = !!S.batch;
      const dis = !S.batch || validSel === 0 || S.reorderBusy || S.sortBusy;
      for (const b of els.main.querySelectorAll('[data-batch="remove"],[data-batch="move"],[data-batch="copy"]')) b.disabled = dis;
      for (const b of els.main.querySelectorAll('[data-batch="all"],[data-batch="invert"]')) b.disabled = !S.batch || !S.visibleEntries.length;
      const clr = els.main.querySelector('[data-batch="clear"]'); if (clr) clr.disabled = !S.batch || validSel === 0;
    }
    function syncRowSelectionVisual() {
      const rows = els.main.querySelector('#nkmRows'); if (!rows) return;
      for (const r of rows.querySelectorAll('.nkm-row')) {
        const on = S.batch && S.sel.has(r.dataset.entry);
        r.classList.toggle('sel', on);
        const cb = r.querySelector('[data-row-sel]'); if (cb) cb.checked = on;
      }
    }
    function afterOrderChanged(pl, focus) {
      // 排序/移动后：side 不显示 order，但更新时间可能变化 → 轻量更新 main 头部即可；直接只重画列表以保证焦点/滚动稳定
      renderDetailRows(pl); updateBatchBar(pl);
      if (focus) {
        const row = rowElByEntry(focus.entry);
        if (row) {
          const btn = row.querySelector('[data-act="' + focus.act + '"]') || row.querySelector('[data-act="row-down"]') || row.querySelector('[data-act="row-up"]') || row.querySelector('[data-act="row-play"]');
          if (btn && !btn.disabled) { try { btn.focus({ preventScroll: false }); } catch { /* */ } }
        }
      }
    }

    /* ---------------------------------------------------------------- 写操作 */
    async function playPlaylist(pl, from) {
      if (!pl) return;
      if (!plCount(pl)) { toast(false, '这个歌单还是空的，先添加一些曲目'); return; }
      S.rowBusy = true;
      const body = { action: 'playPlaylist', id: pl.id };
      if (from != null) body.from = from;
      const r = await K.call(body);
      S.rowBusy = false;
      if (r && r.ok !== false) toast(true, r.msg || (from != null ? '已从选中的曲目开始播放' : '已开始播放歌单《' + pl.name + '》'));
      else toast(false, (r && r.msg) || '播放歌单失败');
      return r;
    }
    async function queuePlaylist(pl) {
      if (!pl) return;
      if (!plCount(pl)) { toast(false, '这个歌单还是空的，先添加一些曲目'); return; }
      const r = await K.call({ action: 'queuePlaylist', id: pl.id });
      if (r && r.ok !== false) {
        const n = r.queued != null ? r.queued : (r.added != null ? r.added : plCount(pl));
        toast(true, r.msg || ('已把 ' + n + ' 首曲目排进点歌队列'));
      } else toast(false, (r && r.msg) || '加入队列失败');
      return r;
    }
    async function removeEntries(pl, entryIds, opts) {
      const o = opts || {};
      if (!entryIds.length) return false;
      if (!o.skipConfirm) {
        const names = entryIds.slice(0, 3).map((id) => { const e = plSongs(pl).find((x) => entryIdOf(x) === id); return e ? '《' + K.songTitle(songOf(e)) + '》' : ''; }).filter(Boolean).join('、');
        const ok = await confirm('确定从歌单《' + pl.name + '》移出所选的 ' + entryIds.length + ' 首曲目吗？' + (names ? '\n' + names + (entryIds.length > 3 ? ' 等' : '') : '') + '\n\n只会从这个歌单移除，不会影响已收录曲目和其他歌单。');
        if (!ok) return false;
      }
      const r = await K.call({ action: 'removeFromPlaylist', id: pl.id, entryIds });
      if (!r || r.ok === false) { toast(false, (r && r.msg) || '移除曲目失败'); return false; }
      for (const id of entryIds) S.sel.delete(id);
      toast(true, r.msg || ('已从《' + pl.name + '》移出 ' + entryIds.length + ' 首曲目'));
      notifyChanged();
      await refreshAll(false);
      return true;
    }
    /** 拖拽/上下移统一入口：乐观更新本地，立即 reorderPlaylist；失败回滚。 */
    async function reorderEntries(pl, newOrderIds, focus) {
      if (S.reorderBusy || S.sortBusy) return;
      const oldSongs = pl.songs.slice();
      const map = new Map(plSongs(pl).map((e) => [entryIdOf(e), e]));
      const newSongs = newOrderIds.map((id) => map.get(String(id))).filter(Boolean);
      if (newSongs.length !== oldSongs.length) { toast(false, '排序数据不一致，已取消本次调整'); return; }
      if (newSongs.every((e, i) => e === oldSongs[i])) return;
      S.reorderBusy = true;
      pl.songs = newSongs;
      afterOrderChanged(pl, null);
      const r = await K.call({ action: 'reorderPlaylist', id: pl.id, order: newSongs.map(entryIdOf) });
      if (!r || r.ok === false) {
        pl.songs = oldSongs; S.reorderBusy = false;
        afterOrderChanged(pl, null);
        toast(false, '保存新顺序失败，已恢复原顺序：' + ((r && r.msg) || '未知错误'));
        return;
      }
      S.reorderBusy = false;
      const ret = extractPlaylist(r);
      if (ret && ret.id != null) { pl.songs = ret.songs.length === newSongs.length ? ret.songs : newSongs; pl.updatedAt = ret.updatedAt || Date.now(); }
      else pl.updatedAt = Date.now();
      afterOrderChanged(pl, focus || null);
      toast(true, '新顺序已保存');
    }
    async function moveEntry(pl, entryId, delta, act) {
      if (S.reorderBusy || S.sortBusy) return;
      if (S.query.trim()) { toast(false, '筛选状态下不能调整顺序，请先清除搜索'); return; }
      const ids = plSongs(pl).map(entryIdOf);
      const i = ids.indexOf(String(entryId));
      const j = i + delta;
      if (i < 0 || j < 0 || j >= ids.length) return;
      const tmp = ids[i]; ids[i] = ids[j]; ids[j] = tmp;
      await reorderEntries(pl, ids, { entry: String(entryId), act: act || (delta < 0 ? 'row-up' : 'row-down') });
    }
    async function applySort(pl) {
      if (S.sortBusy || S.reorderBusy) return;
      S.sortBusy = true;
      afterOrderChanged(pl, null);
      const by = S.sortBy, dir = S.sortDir;
      const r = await K.call({ action: 'sortPlaylist', id: pl.id, by, dir });
      S.sortBusy = false;
      if (!r || r.ok === false) {
        afterOrderChanged(pl, null);
        toast(false, '自动排序失败：' + ((r && r.msg) || '未知错误'));
        return;
      }
      S.sel.clear();
      let ret = extractPlaylist(r);
      if (ret) { pl.songs = ret.songs; pl.updatedAt = ret.updatedAt || Date.now(); }
      else {
        // 后端没回传整张歌单：重新拉一份，保证本地顺序与磁盘一致
        const lr = await K.call({ action: 'listPlaylists' });
        if (lr && lr.ok !== false && Array.isArray(lr.playlists)) {
          S.playlists = lr.playlists.map(normPl);
          const fresh = findPl(pl.id); if (fresh) { pl.songs = fresh.songs; pl.updatedAt = fresh.updatedAt; }
        }
      }
      renderSide();
      renderMain('nkmSortBy');
      const label = (SORT_OPTS.find(([v]) => v === by) || [by, by])[1];
      toast(true, '已按「' + label + '」' + (dir === 'desc' ? '降序' : '升序') + '排序，新顺序已保存');
      notifyChanged();
    }
    async function copyPlaylist(pl) {
      if (S.rowBusy) return;
      S.rowBusy = true;
      const r = await K.call({ action: 'copyPlaylist', id: pl.id });
      S.rowBusy = false;
      if (!r || r.ok === false) { toast(false, (r && r.msg) || '复制歌单失败'); return; }
      const newName = (extractPlaylist(r) || r.playlist || {}).name || ('《' + pl.name + '》的副本');
      toast(true, '已复制歌单为《' + newName + '》');
      notifyChanged();
      const id = createdIdOf(r);
      await refreshAll(false);
      if (id !== '' && findPl(id)) selectView(id); // 直接进入副本，便于继续编辑
    }
    function safeFilename(name, fallback) {
      let s = String(name == null ? '' : name).replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim();
      s = s.replace(/^\.+/, '');
      if (!s) s = fallback || 'playlist.m3u';
      if (!/\.m3u8?$/i.test(s)) s += '.m3u';
      return s.slice(0, 120);
    }
    async function exportPlaylist(pl) {
      const r = await K.call({ action: 'exportPlaylistM3u', id: pl.id });
      if (!r || r.ok === false) { toast(false, (r && r.msg) || '导出 M3U 失败'); return; }
      const content = typeof r.content === 'string' ? r.content : '';
      const filename = safeFilename(r.filename || (pl.name + '.m3u'), 'playlist.m3u');
      const blob = new Blob([content], { type: 'audio/x-mpegurl;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { try { a.remove(); URL.revokeObjectURL(url); } catch { /* */ } }, 2000);
      toast(true, '已导出 ' + filename + '（' + plCount(pl) + ' 首）');
    }
    async function deletePlaylist(pl) {
      const idleUses = S.idle.playlistIds && Array.from(S.idle.playlistIds).some((sid) => String(sid) === String(pl.id));
      const msg = '确定删除歌单《' + pl.name + '》吗？\n\n只会删除这个歌单本身（' + plCount(pl) + ' 首曲目）；已收录曲目与其他歌单不受影响。'
        + (idleUses ? '\n注意：直播闲时播放目前把它设为目标之一，删除后需要重新选择目标。' : '') + '\n此操作无法撤销。';
      const ok = await confirm(msg);
      if (!ok) return;
      const r = await K.call({ action: 'deletePlaylist', id: pl.id });
      if (!r || r.ok === false) { toast(false, (r && r.msg) || '删除歌单失败'); return; }
      let extra = '';
      const refs = r.references || r.refs || r.referenced || r.usedBy || r.usage;
      if (Array.isArray(refs) && refs.length) extra = '；引用信息：' + refs.map((x) => (typeof x === 'string' ? x : (x && (x.name || x.id)) || '')).filter(Boolean).join('、');
      else if (refs && typeof refs === 'object' && !Array.isArray(refs)) extra = '；引用信息：' + Object.keys(refs).map((k) => k + '=' + (typeof refs[k] === 'object' ? JSON.stringify(refs[k]) : refs[k])).join('，');
      else if (typeof r.warning === 'string' && r.warning) extra = '；' + r.warning;
      else if (r.idleCleared || r.idleAffected) extra = '；直播闲时播放对它的引用已更新';
      else if (r.removedFromIdle) extra = '；已从直播闲时播放目标中移除';
      toast(true, '已删除歌单《' + pl.name + '》' + extra);
      S.sel.clear(); S.batch = false;
      notifyChanged();
      await refreshAll(false);
      if (String(S.view) === String(pl.id)) selectView('overview');
      // 闲时状态可能被后端清理；若本地闲时没有未保存改动则同步刷新
      if (S.idle.loaded && !S.idle.dirty) loadIdle(false);
    }

    /* ================================================================ 加入歌单的目标选择弹窗（移动/复制所选） */
    // 通用弹窗框架 ------------------------------------------------------
    function modalShell(title, bodyHtml, footHtml, opts) {
      const o = opts || {};
      return '<div class="nkm-modal-scrim" data-modal-close="1"></div>'
        + '<section class="nkm-modal ' + (o.cls || '') + '" role="dialog" aria-modal="true" aria-labelledby="nkmModalTitle">'
        + '<header class="nkm-modal-head"><h3 id="nkmModalTitle">' + K.esc(title) + '</h3><button type="button" class="nk-iconbtn" data-modal-close="1" aria-label="关闭弹窗">✕</button></header>'
        + '<div class="nkm-modal-body">' + bodyHtml + '</div>'
        + '<footer class="nkm-modal-foot">' + footHtml + '</footer></section>';
    }
    function openModal(m) {
      if (S.modal) { S.modal = null; }
      m.lastFocus = document.activeElement;
      m.busy = false; m.err = '';
      S.modal = m;
      renderModal();
      els.layer.hidden = false;
      setTimeout(() => {
        try {
          const first = m.focusId ? els.layer.querySelector('#' + m.focusId) : els.layer.querySelector('.nkm-modal-body input:not([type=hidden]):not([disabled]), .nkm-modal-body textarea, .nkm-modal-body select, .nkm-modal-foot button.primary');
          if (first) { first.focus(); if (first.select && m.selectOnFocus) first.select(); }
        } catch { /* */ }
      }, 30);
    }
    function closeModal(restore) {
      const m = S.modal; if (!m) return;
      S.modal = null;
      els.layer.hidden = true; els.layer.innerHTML = '';
      if (restore !== false) {
        let f = m.lastFocus;
        if (f && f.isConnected && f.focus) { try { f.focus({ preventScroll: true }); } catch { /* */ } }
      }
    }
    function renderModal() {
      const m = S.modal; if (!m) { els.layer.hidden = true; els.layer.innerHTML = ''; return; }
      if (m.type === 'plform') renderPlFormModal(m);
      else if (m.type === 'merge') renderMergeModal(m);
      else if (m.type === 'import') renderImportModal(m);
      else if (m.type === 'target') renderTargetModal(m);
      else if (m.type === 'addSaved') renderAddSavedModal(m);
    }
    function modalErr(m, text) {
      if (m.type === 'plform') { const e = els.layer.querySelector('#nkmFErr'); if (e) { e.hidden = !text; e.textContent = text || ''; } }
      else { const e = els.layer.querySelector('#nkmMErr'); if (e) { e.hidden = !text; e.textContent = text || ''; } }
    }

    /* ------------------------------------------------ 新建 / 编辑 / 重命名表单 */
    function plFormThemeList(m) {
      const cur = K.themeColor(m.theme || THEME_FALLBACK);
      return SWATCHES.includes(cur) ? SWATCHES : SWATCHES.concat([cur]);
    }
    function openPlForm(mode, pl) {
      const m = { type: 'plform', mode, id: pl ? pl.id : null, name: pl ? pl.name : '', description: pl ? pl.description : '', theme: pl ? K.themeColor(pl.theme || THEME_FALLBACK) : SWATCHES[0], touched: false, focusId: 'nkmFName', selectOnFocus: mode !== 'create' };
      openModal(m);
    }
    function renderPlFormModal(m) {
      const title = m.mode === 'create' ? '新建歌单' : (m.mode === 'rename' ? '重命名歌单' : '编辑歌单信息');
      const descLen = String(m.description || '').length;
      const themeList = plFormThemeList(m);
      const body = ''
        + '<div class="nkm-field"><label for="nkmFName">歌单名称 <i class="nkm-req">必填</i> <span class="nkm-counter" id="nkmFNameCount">0 / 60</span></label>'
        + '<input id="nkmFName" type="text" maxlength="60" autocomplete="off" placeholder="例如：深夜电台 / 雨天循环" value="' + K.esc(m.name) + '" aria-describedby="nkmFNameErr">'
        + '<div class="nkm-field-err" id="nkmFNameErr" role="alert"></div></div>'
        + '<div class="nkm-field"><label for="nkmFDesc">描述 <i>可选，最多 300 字</i> <span class="nkm-counter" id="nkmFDescCount">' + descLen + ' / 300</span></label>'
        + '<textarea id="nkmFDesc" rows="4" maxlength="300" placeholder="写一句这张歌单的心情、场景或选曲标准…">' + K.esc(m.description) + '</textarea>'
        + '<div class="nkm-field-err" id="nkmFDescErr" role="alert"></div></div>'
        + '<fieldset class="nkm-field nkm-fieldset"><legend>主题色</legend><div class="nkm-swatches" id="nkmFSwatches" role="group" aria-label="主题色">'
        + themeList.map((c) => '<button type="button" class="nkm-swatch' + (K.themeColor(m.theme) === c ? ' on' : '') + '" data-form-theme="' + c + '" style="--tone:' + c + '" aria-label="主题色 ' + c + '" aria-pressed="' + (K.themeColor(m.theme) === c ? 'true' : 'false') + '"></button>').join('')
        + '</div><div class="nkm-theme-preview" id="nkmFThemePreview" style="--tone:' + K.esc(K.themeColor(m.theme)) + '"><span class="nkm-themedot" style="--tone:' + K.esc(K.themeColor(m.theme)) + '"></span>侧栏色条与标题圆点会使用这个颜色</div></fieldset>'
        + '<div class="nkm-form-err" id="nkmFErr" role="alert" hidden></div>';
      const foot = '<button type="button" class="nk-btn" data-modal-close="1">取消</button><button type="button" class="nk-btn primary" id="nkmFSubmit" data-modal-submit="1">' + (m.mode === 'create' ? '创建歌单' : '保存修改') + '</button>';
      els.layer.innerHTML = modalShell(title, body, foot, { cls: 'nkm-formmodal' });
      validatePlForm(m, false);
    }
    function validatePlForm(m, show) {
      const q = (id) => els.layer.querySelector('#' + id);
      if (!q('nkmFName')) return;
      const name = String(m.name || ''); const nm = name.trim();
      let nameErr = '', ok = true;
      if (!nm && (show || m.touched)) { nameErr = '请填写歌单名称'; ok = false; }
      if (name.length > 60) { nameErr = '歌单名称最多 60 个字'; ok = false; }
      const desc = String(m.description || '');
      let descErr = '';
      if (desc.length > 300) { descErr = '描述最多 300 个字'; ok = false; }
      const ne = q('nkmFNameErr'); if (ne) { ne.textContent = nameErr; ne.hidden = !nameErr; }
      const de = q('nkmFDescErr'); if (de) { de.textContent = descErr; de.hidden = !descErr; }
      const nb = q('nkmFName'); if (nb) nb.setAttribute('aria-invalid', nameErr ? 'true' : 'false');
      const nc = q('nkmFNameCount'); if (nc) nc.textContent = name.length + ' / 60';
      const dc = q('nkmFDescCount'); if (dc) dc.textContent = desc.length + ' / 300';
      const sb = q('nkmFSubmit'); if (sb) { sb.disabled = !ok || !!m.busy; sb.textContent = m.busy ? '正在保存…' : (m.mode === 'create' ? '创建歌单' : '保存修改'); }
      return ok;
    }
    async function submitPlForm() {
      const m = S.modal; if (!m || m.type !== 'plform' || m.busy) return;
      m.touched = true;
      if (!validatePlForm(m, true)) {
        const ne = els.layer.querySelector('#nkmFNameErr');
        if (ne && ne.textContent) { const n = els.layer.querySelector('#nkmFName'); if (n) n.focus(); }
        return;
      }
      m.busy = true; m.err = ''; modalErr(m, ''); validatePlForm(m, true);
      const name = String(m.name).trim(); const description = String(m.description || '').trim(); const theme = K.themeColor(m.theme);
      let r;
      if (m.mode === 'create') r = await K.call({ action: 'createPlaylist', name, description, theme });
      else {
        const body = { action: 'updatePlaylist', id: m.id, name, description, theme };
        r = await K.call(body);
      }
      m.busy = false;
      if (!r || r.ok === false) {
        const msg = (r && r.msg) || (m.mode === 'create' ? '新建歌单失败' : '保存修改失败');
        m.err = msg; modalErr(m, msg); validatePlForm(m, true); toast(false, msg);
        return;
      }
      if (m.mode === 'create') {
        const id = await resolveCreatedId(r, name);
        toast(true, '已新建歌单《' + name + '》');
        notifyChanged();
        closeModal(false);
        await refreshAll(false);
        const target = (id !== '' && findPl(id)) ? String(id) : 'overview';
        selectView(target);
      } else {
        toast(true, m.mode === 'rename' ? '歌单已重命名为《' + name + '》' : '歌单信息已更新');
        notifyChanged();
        const keep = String(S.view);
        closeModal(false);
        await refreshAll(false);
        if (String(S.view) !== keep) selectView(keep);
      }
    }

    /* ------------------------------------------------ 合并歌单 */
    function openMergeModal() {
      if (S.playlists.length < 2) { toast(false, '至少需要两个歌单才能合并'); return; }
      openModal({ type: 'merge', selected: new Set(), name: '', deleteSources: false, focusId: 'nkmMergeName' });
    }
    function renderMergeModal(m) {
      const rows = S.playlists.map((p) => '<label class="nkm-pick-row"><input type="checkbox" data-merge-id value="' + K.esc(p.id) + '"' + (m.selected.has(String(p.id)) ? ' checked' : '') + '><span class="nkm-dot" style="--tone:' + K.esc(K.themeColor(p.theme)) + '"></span><span class="nkm-pick-name">' + K.esc(p.name) + '</span><span class="nkm-pick-n">' + plCount(p) + ' 首</span></label>').join('');
      const body = '<p class="nkm-modal-lead">勾选两个或更多歌单，按下方顺序合并成一张新歌单；相同的曲目会自动去重。</p>'
        + '<div class="nkm-field"><span class="nkm-label">选择要合并的歌单 <i class="nkm-req">至少 2 个</i></span><div class="nkm-pick-list nkm-pick-list-tall" id="nkmMergeList" role="group" aria-label="选择要合并的歌单">' + rows + '</div></div>'
        + '<div class="nkm-field"><label for="nkmMergeName">新歌单名称 <i>可选，留空则自动命名</i></label><input id="nkmMergeName" type="text" maxlength="60" autocomplete="off" placeholder="合并歌单" value="' + K.esc(m.name) + '"><div class="nkm-field-err" id="nkmMergeNameErr" role="alert"></div></div>'
        + '<label class="nkm-checkline"><input type="checkbox" id="nkmMergeDel"' + (m.deleteSources ? ' checked' : '') + '><span><b>合并后删除源歌单</b><small>默认保留源歌单（不勾选）；勾选后只保留合并成的新歌单。</small></span></label>'
        + '<div class="nkm-form-err" id="nkmMErr" role="alert" hidden></div>';
      const foot = '<button type="button" class="nk-btn" data-modal-close="1">取消</button><button type="button" class="nk-btn primary" id="nkmMergeSubmit" data-modal-submit="1">合并为新歌单</button>';
      els.layer.innerHTML = modalShell('合并歌单', body, foot, { cls: 'nkm-formmodal' });
      updateMergeSubmit(m);
    }
    function updateMergeSubmit(m) {
      const b = els.layer.querySelector('#nkmMergeSubmit'); if (!b) return;
      const n = m.selected.size;
      b.disabled = n < 2 || !!m.busy;
      b.textContent = m.busy ? '正在合并…' : (n < 2 ? '合并为新歌单（已选 ' + n + ' / 2）' : '合并为新歌单（已选 ' + n + ' 个）');
    }
    async function submitMerge() {
      const m = S.modal; if (!m || m.type !== 'merge' || m.busy) return;
      if (m.selected.size < 2) { modalErr(m, '请至少勾选两个歌单'); return; }
      const nameRaw = String(m.name || '').trim();
      if (nameRaw.length > 60) { const ne = els.layer.querySelector('#nkmMergeNameErr'); if (ne) ne.textContent = '新歌单名称最多 60 个字'; return; }
      m.busy = true; modalErr(m, ''); updateMergeSubmit(m);
      const ids = S.playlists.filter((p) => m.selected.has(String(p.id))).map((p) => p.id);
      const body = { action: 'mergePlaylists', ids, deleteSources: !!m.deleteSources };
      if (nameRaw) body.name = nameRaw;
      const r = await K.call(body);
      m.busy = false;
      if (!r || r.ok === false) {
        const msg = (r && r.msg) || '合并歌单失败'; m.err = msg; modalErr(m, msg); updateMergeSubmit(m); toast(false, msg); return;
      }
      const newPl = extractPlaylist(r) || (r.playlist ? normPl(r.playlist) : null);
      const msg = r.msg || ('已合并为《' + ((newPl && newPl.name) || nameRaw || '新歌单') + '》' + (r.count != null ? '，共 ' + r.count + ' 首' : '') + (r.duplicates != null || r.removed != null ? '（跳过重复 ' + (r.duplicates != null ? r.duplicates : r.removed) + ' 首）' : ''));
      toast(true, msg);
      notifyChanged();
      closeModal(false);
      await refreshAll(false);
      const nid = createdIdOf(r);
      selectView((nid !== '' && findPl(nid)) ? String(nid) : 'overview');
    }

    /* ------------------------------------------------ 导入 M3U */
    function openImportModal() {
      openModal({ type: 'import', name: '', filename: '', content: '', focusId: 'nkmImportName' });
    }
    function renderImportModal(m) {
      const body = '<p class="nkm-modal-lead">从本机选择一个 <b>.m3u / .m3u8</b> 文本歌单，导入后会保存为一张新的普通歌单；已收录曲目不会改变。</p>'
        + '<div class="nkm-field"><label for="nkmImportName">歌单名称 <i>可选，留空则使用文件名</i></label><input id="nkmImportName" type="text" maxlength="60" autocomplete="off" placeholder="例如：旧播放器迁来的歌单" value="' + K.esc(m.name) + '"></div>'
        + '<div class="nkm-field"><span class="nkm-label">选择 M3U 文件</span><div class="nkm-filepick"><input id="nkmImportFile" type="file" accept=".m3u,.m3u8,audio/x-mpegurl,application/vnd.apple.mpegurl,text/plain"><span class="nkm-fileinfo" id="nkmImportFileInfo">' + K.esc(m.filename ? ('已读取：' + m.filename + '（' + m.content.length + ' 字符）') : '尚未选择文件') + '</span></div><div class="nkm-field-err" id="nkmImportFileErr" role="alert"></div></div>'
        + '<div class="nkm-form-err" id="nkmMErr" role="alert" hidden></div>';
      const foot = '<button type="button" class="nk-btn" data-modal-close="1">取消</button><button type="button" class="nk-btn primary" id="nkmImportSubmit" data-modal-submit="1"' + (m.content ? '' : ' disabled') + '>导入歌单</button>';
      els.layer.innerHTML = modalShell('导入 M3U', body, foot, { cls: 'nkm-formmodal' });
    }
    async function submitImport() {
      const m = S.modal; if (!m || m.type !== 'import' || m.busy) return;
      if (!m.content) { toast(false, '请先选择一个 M3U 文件'); return; }
      const nameRaw = String(m.name || '').trim();
      if (nameRaw.length > 60) { toast(false, '歌单名称最多 60 个字'); return; }
      m.busy = true; modalErr(m, '');
      const b = els.layer.querySelector('#nkmImportSubmit'); if (b) { b.disabled = true; b.textContent = '正在导入…'; }
      const body = { action: 'importPlaylistM3u', content: m.content };
      if (nameRaw) body.name = nameRaw;
      const r = await K.call(body);
      m.busy = false;
      if (!r || r.ok === false) {
        const msg = (r && r.msg) || '导入 M3U 失败';
        m.err = msg; modalErr(m, msg); if (b) { b.disabled = false; b.textContent = '导入歌单'; } toast(false, msg);
        return;
      }
      const newPl = extractPlaylist(r) || (r.playlist ? normPl(r.playlist) : null);
      const nm = (newPl && newPl.name) || nameRaw || '导入的歌单';
      // 后端返回 { count: 实际导入数, skipped: 跳过数（重复 / 非本机路径 / 本应用导出的远程条目） }。
      // skipped 不等于重复：远程曲目与 #NEKOFM 条目也会计入 skipped，提示不能说成「跳过重复」。
      const importedN = r.added != null ? r.added : (r.count != null ? r.count : null);
      const skippedRaw = r.duplicates != null ? r.duplicates : (r.skipped != null ? r.skipped : r.dup);
      const skippedN = skippedRaw != null ? Number(skippedRaw) : null;
      let extra = '';
      if (importedN != null) extra += '，导入 ' + importedN + ' 首';
      if (skippedN != null && skippedN > 0) extra += '，跳过 ' + skippedN + ' 条';
      if (r.failed != null && Number(r.failed) > 0) extra += '，' + r.failed + ' 条未能识别';
      toast(true, '已导入歌单《' + nm + '》' + extra
        + (importedN === 0 && skippedN > 0 ? '（目前只导入本机存在或可用的音频文件路径，远程曲目与重复条目会被跳过）' : ''));
      notifyChanged();
      closeModal(false);
      await refreshAll(false);
      const nid = createdIdOf(r);
      selectView((nid !== '' && findPl(nid)) ? String(nid) : 'overview');
    }

    /* ------------------------------------------------ 移动/复制所选到其他歌单 */
    function openTargetModal(mode) {
      const pl = currentPl(); if (!pl) return;
      const ids = plSongs(pl).map(entryIdOf).filter((id) => S.sel.has(id));
      if (!ids.length) { toast(false, '请先勾选要' + (mode === 'move' ? '移动' : '复制') + '的曲目'); return; }
      const others = S.playlists.filter((p) => String(p.id) !== String(pl.id));
      if (!others.length) { toast(false, '还没有其他歌单可以作为目标，请先新建一个歌单'); return; }
      openModal({ type: 'target', mode, fromId: pl.id, entryIds: ids, target: String(others[0].id), others });
    }
    function renderTargetModal(m) {
      const pl = findPl(m.fromId);
      const rows = (m.others || S.playlists.filter((p) => String(p.id) !== String(m.fromId))).map((p) => {
        const n = plCount(p);
        return '<label class="nkm-pick-row"><input type="radio" name="nkmTarget" data-target-id value="' + K.esc(p.id) + '"' + (String(m.target) === String(p.id) ? ' checked' : '') + '><span class="nkm-dot" style="--tone:' + K.esc(K.themeColor(p.theme)) + '"></span><span class="nkm-pick-name">' + K.esc(p.name) + '</span><span class="nkm-pick-n">' + n + ' 首' + (n === 0 ? ' · 空歌单' : '') + '</span></label>';
      }).join('');
      const verb = m.mode === 'move' ? '移动' : '复制';
      const body = '<p class="nkm-modal-lead">将《' + K.esc(pl ? pl.name : '') + '》里选中的 <b>' + m.entryIds.length + '</b> 首曲目' + verb + '到：</p>'
        + '<div class="nkm-pick-list" id="nkmTargetList" role="radiogroup" aria-label="目标歌单">' + rows + '</div>'
        + '<p class="nkm-modal-note">' + (m.mode === 'move' ? '移动会从当前歌单移除这些曲目，并追加到目标歌单；目标歌单里已有的同名曲目会被跳过。' : '复制会把所选曲目追加到目标歌单，目标歌单里已有的同名曲目会被跳过；当前歌单保持不变。') + '</p>'
        + '<div class="nkm-form-err" id="nkmMErr" role="alert" hidden></div>';
      const foot = '<button type="button" class="nk-btn" data-modal-close="1">取消</button><button type="button" class="nk-btn primary" id="nkmTargetSubmit" data-modal-submit="1">' + verb + '所选曲目</button>';
      els.layer.innerHTML = modalShell(verb + '到其他歌单', body, foot, { cls: 'nkm-formmodal' });
    }
    async function submitTarget() {
      const m = S.modal; if (!m || m.type !== 'target' || m.busy) return;
      const pl = findPl(m.fromId); if (!pl) { closeModal(); return; }
      if (!m.target) { modalErr(m, '请选择一个目标歌单'); return; }
      const target = findPl(m.target);
      if (!target) { modalErr(m, '目标歌单已经不存在了，请重新选择'); return; }
      m.busy = true; modalErr(m, '');
      const b = els.layer.querySelector('#nkmTargetSubmit'); if (b) { b.disabled = true; b.textContent = '正在处理…'; }
      let r;
      if (m.mode === 'move') {
        r = await K.call({ action: 'movePlaylistEntries', fromId: pl.id, toId: target.id, entryIds: m.entryIds });
      } else {
        const songs = [];
        for (const id of m.entryIds) { const e = plSongs(pl).find((x) => entryIdOf(x) === id); if (e) songs.push(songOf(e)); }
        r = await K.call({ action: 'addToPlaylist', id: target.id, songs });
      }
      m.busy = false;
      if (!r || r.ok === false) {
        const msg = (r && r.msg) || (m.mode === 'move' ? '移动曲目失败' : '复制曲目失败');
        m.err = msg; modalErr(m, msg); if (b) { b.disabled = false; b.textContent = (m.mode === 'move' ? '移动' : '复制') + '所选曲目'; } toast(false, msg); return;
      }
      let msg;
      if (m.mode === 'move') {
        msg = r.msg || ('已把 ' + m.entryIds.length + ' 首曲目移动到《' + target.name + '》' + (r.skipped || r.duplicates ? '（跳过重复 ' + (r.skipped || r.duplicates) + ' 首）' : ''));
      } else {
        const added = Number(r.added != null ? r.added : (Array.isArray(r.addedIds) ? r.addedIds.length : m.entryIds.length)) || 0;
        const dup = Number(r.duplicates != null ? r.duplicates : (r.dup != null ? r.dup : (r.skipped != null ? r.skipped : 0))) || 0;
        msg = '已复制 ' + added + ' 首曲目到《' + target.name + '》' + (dup ? '，跳过重复 ' + dup + ' 首' : '');
      }
      toast(true, msg);
      S.sel.clear();
      notifyChanged();
      closeModal(false);
      await refreshAll(false);
    }

    /* ------------------------------------------------ 从已收录添加（搜索多选批量加入；可新建目标歌单） */
    async function openAddSavedModal(defaultTargetId) {
      const targetId = defaultTargetId != null && findPl(defaultTargetId) ? String(defaultTargetId) : (currentPl() ? String(currentPl().id) : '__new__');
      const m = { type: 'addSaved', target: targetId, newName: '', newTheme: SWATCHES[0], songsRaw: [], loading: true, loadErr: '', filter: '', selected: new Set(), focusId: 'nkmAddSearch' };
      openModal(m);
      const r = await K.call({ action: 'listSaved' });
      if (S.modal !== m) return;
      m.loading = false;
      if (!r || r.ok === false) { m.loadErr = (r && r.msg) || '读取已收录曲目失败'; }
      else m.songsRaw = K.withRawIndex(Array.isArray(r.items) ? r.items : []);
      if (S.modal === m) { renderModal(); setTimeout(() => { try { const s = els.layer.querySelector('#nkmAddSearch'); if (s) s.focus(); } catch { /* */ } }, 20); }
    }
    function addSavedVisible(m) {
      const toks = String(m.filter || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      return m.songsRaw.filter(({ it }) => {
        if (!toks.length) return true;
        const s = it.song || {};
        const hay = [K.songTitle(s), K.artistsOf(s), K.albumOf(s), it.uname || ''].join('\n').toLowerCase();
        return toks.every((t) => hay.indexOf(t) >= 0);
      });
    }
    function renderAddSavedModal(m) {
      const targets = S.playlists.map((p) => '<option value="' + K.esc(p.id) + '"' + (String(m.target) === String(p.id) ? ' selected' : '') + '>' + K.esc(p.name) + '（' + plCount(p) + ' 首）</option>').join('');
      const body = '<p class="nkm-modal-lead">从「已收录曲目」里搜索并勾选要加入的曲目。可以一次多选，重复的曲目会自动跳过。</p>'
        + '<div class="nkm-addrow"><label class="nkm-field nkm-grow"><span class="nkm-label">目标歌单</span><select id="nkmAddTarget"><option value="__new__"' + (m.target === '__new__' ? ' selected' : '') + '>＋ 新建歌单并加入…</option>' + targets + '</select></label>'
        + '<div class="nkm-addnew" id="nkmAddNewWrap"' + (m.target === '__new__' ? '' : ' hidden') + '><label class="nkm-field nkm-grow"><span class="nkm-label">新歌单名称 <i class="nkm-req">必填</i></span><input id="nkmAddNewName" type="text" maxlength="60" autocomplete="off" placeholder="例如：睡前循环" value="' + K.esc(m.newName) + '"><div class="nkm-field-err" id="nkmAddNewNameErr" role="alert"></div></label><div class="nkm-swatches" id="nkmAddNewSwatches" role="group" aria-label="新歌单主题色">'
        + SWATCHES.map((c) => '<button type="button" class="nkm-swatch' + (m.newTheme === c ? ' on' : '') + '" data-add-theme="' + c + '" style="--tone:' + c + '" aria-label="主题色 ' + c + '" aria-pressed="' + (m.newTheme === c ? 'true' : 'false') + '"></button>').join('') + '</div></div></div>'
        + '<div class="nkc-search nkm-addsearch" id="nkmAddSearchWrap"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg><input id="nkmAddSearch" type="search" autocomplete="off" spellcheck="false" placeholder="搜索歌名 / 歌手 / 专辑 / 贡献者…" aria-label="搜索已收录曲目" value="' + K.esc(m.filter) + '"></div>'
        + '<div class="nkm-addbar"><span id="nkmAddCount" class="nkm-muted">已选 0 首</span><span class="nkm-addbar-btns"><button type="button" class="nk-btn small" id="nkmAddAll">全选当前</button><button type="button" class="nk-btn small" id="nkmAddNone">清除选择</button></span></div>'
        + '<div class="nkm-pick-list nkm-addlist" id="nkmAddList" role="group" aria-label="已收录曲目"></div>'
        + '<div class="nkm-form-err" id="nkmMErr" role="alert" hidden></div>';
      const foot = '<button type="button" class="nk-btn" data-modal-close="1">取消</button><button type="button" class="nk-btn primary" id="nkmAddSubmit" data-modal-submit="1">加入歌单</button>';
      els.layer.innerHTML = modalShell('从已收录添加曲目', body, foot, { cls: 'nkm-formmodal nkm-addmodal' });
      renderAddSavedList(m);
      updateAddSavedBar(m);
    }
    function renderAddSavedList(m) {
      const box = els.layer.querySelector('#nkmAddList'); if (!box) return;
      if (m.loading) { box.innerHTML = '<div class="nkm-pick-loading">正在读取已收录曲目…</div>'; return; }
      if (m.loadErr) { box.innerHTML = '<div class="nkm-pick-loading nkm-error">读取失败：' + K.esc(m.loadErr) + ' <button type="button" class="nk-btn small" id="nkmAddRetry">重试</button></div>'; return; }
      if (!m.songsRaw.length) { box.innerHTML = '<div class="nkm-empty nkm-empty-mini"><h3>收录夹还是空的</h3><p>先去「已收录曲目」里收录一些歌，再回来添加。</p><div class="nkc-state-actions"><button type="button" class="nk-btn small primary" data-add-goto-collection="1">去已收录曲目</button></div></div>'; return; }
      const vis = addSavedVisible(m);
      if (!vis.length) { box.innerHTML = '<div class="nkm-pick-loading">没有符合「' + K.esc(m.filter.trim()) + '」的已收录曲目。<button type="button" class="nk-btn small" id="nkmAddClearFilter">清除搜索</button></div>'; return; }
      box.innerHTML = vis.map(({ it, idx }) => {
        const s = it.song || {}; const id = String(idx);
        const info = K.sourceInfo(it);
        return '<label class="nkm-addrow-item' + (m.selected.has(id) ? ' sel' : '') + '" data-add-row="' + id + '">'
          + '<input type="checkbox" data-add-sel="' + id + '"' + (m.selected.has(id) ? ' checked' : '') + ' aria-label="' + K.esc('选择《' + K.songTitle(s) + '》') + '">'
          + '<span class="nkc-srcbadge nk-src-' + K.esc(info.key) + '"><i></i>' + K.esc(info.label) + '</span>'
          + '<span class="nkm-additem-tx"><b>' + K.esc(K.songTitle(s)) + '</b><small>' + K.esc(K.artistsOf(s)) + (K.albumOf(s) ? ' · ' + K.esc(K.albumOf(s)) : '') + '</small></span>'
          + '<span class="nkm-additem-dur">' + K.esc(K.fmtDur(s.duration)) + '</span></label>';
      }).join('');
    }
    function updateAddSavedBar(m) {
      const count = els.layer.querySelector('#nkmAddCount'); if (count) count.textContent = '已选 ' + m.selected.size + ' 首 · 当前显示 ' + addSavedVisible(m).length + ' / ' + m.songsRaw.length + ' 首';
      const sub = els.layer.querySelector('#nkmAddSubmit'); if (sub) { sub.disabled = !!m.busy || m.loading || m.selected.size === 0; sub.textContent = m.busy ? '正在加入…' : ('加入歌单' + (m.selected.size ? '（' + m.selected.size + ' 首）' : '')); }
    }
    async function submitAddSaved() {
      const m = S.modal; if (!m || m.type !== 'addSaved' || m.busy) return;
      if (!m.selected.size) { modalErr(m, '请至少勾选一首曲目'); return; }
      const songs = [];
      for (const { it, idx } of m.songsRaw) if (m.selected.has(String(idx)) && it.song) songs.push(it.song);
      if (!songs.length) { modalErr(m, '所选曲目没有可用的歌曲数据'); return; }
      const newErr = els.layer.querySelector('#nkmAddNewNameErr'); if (newErr) newErr.textContent = '';
      modalErr(m, '');
      let targetId = m.target; let targetName = ''; let createdNew = false;
      if (targetId === '__new__') {
        const nm = String(m.newName || '').trim();
        if (!nm) { if (newErr) newErr.textContent = '请填写新歌单名称'; const i = els.layer.querySelector('#nkmAddNewName'); if (i) i.focus(); return; }
        if (nm.length > 60) { if (newErr) newErr.textContent = '歌单名称最多 60 个字'; return; }
      }
      m.busy = true; updateAddSavedBar(m);
      if (targetId === '__new__') {
        const nm = String(m.newName).trim();
        const cr = await K.call({ action: 'createPlaylist', name: nm, description: '', theme: m.newTheme });
        if (!cr || cr.ok === false) {
          m.busy = false; updateAddSavedBar(m);
          const msg = (cr && cr.msg) || '新建歌单失败';
          if (newErr) newErr.textContent = msg;
          modalErr(m, msg); toast(false, msg); return;
        }
        const id = await resolveCreatedId(cr, nm);
        notifyChanged();
        if (id === '') { m.busy = false; updateAddSavedBar(m); modalErr(m, '歌单已创建，但没有取到编号；请刷新后在歌单列表里找到它再手动添加'); return; }
        targetId = String(id); targetName = nm; createdNew = true;
        // 重新拉取列表，让后续目标选择与侧栏包含新歌单
        await refreshAll(false);
      } else {
        const t = findPl(targetId);
        if (!t) { m.busy = false; updateAddSavedBar(m); modalErr(m, '目标歌单已经不存在，请重新选择'); return; }
        targetName = t.name; targetId = t.id;
      }
      const pl = findPl(targetId);
      const r = await K.call({ action: 'addToPlaylist', id: (pl ? pl.id : targetId), songs });
      m.busy = false;
      if (!r || r.ok === false) {
        const msg = (r && r.msg) || '加入歌单失败';
        modalErr(m, msg); if (createdNew) { updateAddSavedBar(m); toast(false, '已新建歌单《' + targetName + '》，但加入失败：' + msg); loadIdle(false); notifyChanged(); refreshAll(false); return; }
        updateAddSavedBar(m); toast(false, msg); return;
      }
      const added = Number(r.added != null ? r.added : (Array.isArray(r.addedIds) ? r.addedIds.length : 0)) || 0;
      const dup = Number(r.duplicates != null ? r.duplicates : (r.dup != null ? r.dup : (r.skipped != null ? r.skipped : 0))) || 0;
      toast(true, (createdNew ? '已新建歌单《' + targetName + '》并' : '') + '加入 ' + added + ' 首' + (dup ? '，跳过重复 ' + dup + ' 首' : '') + '到《' + targetName + '》');
      notifyChanged();
      S.sel.clear(); S.batch = false;
      closeModal(false);
      await refreshAll(false);
      if (createdNew || String(S.view) !== String(targetId)) selectView(String(targetId));
    }

    /* ================================================================ 直播闲时播放 */
    function adoptIdle(rawIdle, fallback) {
      const I = S.idle;
      const d = (rawIdle && typeof rawIdle === 'object') ? rawIdle : {};
      const fb = fallback || {};
      I.enabled = d.enabled !== undefined ? !!d.enabled : !!fb.enabled;
      const sc = d.scope !== undefined ? d.scope : fb.scope;
      I.scope = sc === 'playlists' ? 'playlists' : 'all_collected';
      const idsRaw = Array.isArray(d.playlistIds) ? d.playlistIds : (Array.isArray(fb.playlistIds) ? fb.playlistIds : []);
      I.playlistIds = new Set(idsRaw.map((x) => String(x)));
      I.shuffle = d.shuffle !== undefined ? d.shuffle !== false : (fb.shuffle !== undefined ? !!fb.shuffle : true);
      const ar = Number(d.avoidRecent !== undefined ? d.avoidRecent : (fb.avoidRecent !== undefined ? fb.avoidRecent : 10));
      I.avoidText = String(Number.isFinite(ar) ? Math.max(0, Math.floor(ar)) : 10);
      I.saved = idleSnapshotNow();
      I.saveError = '';
      I.dirty = false;
    }
    let idleReloadTimer = 0;
    function scheduleIdleReload() {
      clearTimeout(idleReloadTimer);
      idleReloadTimer = setTimeout(() => { if (!S.idle.dirty) loadIdle(false); }, 180);
    }
    async function loadIdle(force) {
      const I = S.idle;
      if (I.saving) return;
      if (I.dirty && !force) { scheduleIdleReload(); return; }
      if (I.loading) { I.pending = true; return; }
      I.loading = true;
      const [ir, sr] = await Promise.all([K.call({ action: 'getIdle' }), K.call({ action: 'listSaved' })]);
      I.loading = false;
      if (S.idle !== I) return;
      if (I.dirty && !force) { I.pending = true; return; }
      if (!ir || ir.ok === false) {
        I.error = (ir && ir.msg) || '读取闲时设置失败';
        if (!I.loaded && S.view === 'idle') renderMain();
        renderSide();
      } else {
        I.error = '';
        adoptIdle(ir.idle || {}, null);
        I.savedCount = (sr && sr.ok !== false && Array.isArray(sr.items)) ? sr.items.length : 0;
        I.savedKnown = !!(sr && sr.ok !== false);
        I.loaded = true;
        renderSide();
        if (S.view === 'idle') renderMain(force ? 'nkmIdleSave' : null);
        else if (S.view === 'overview') updateOverviewIdleBanner();
      }
      if (I.pending) { I.pending = false; loadIdle(false); }
    }
    // 与主进程 src/core/queue.js 的 dedupeKey 同口径：用来展示「有效曲目」数
    // （多张歌单里同一首歌只算一次；后端 _idlePoolTracks 也是按这个键去重的）。
    function idleSongKey(song) {
      if (!song) return '';
      const p = Number(song.page) > 1 ? '-p' + Number(song.page) : '';
      if (song.id && song.source) return song.source + ':' + song.id + p;
      if (song.bvid) return 'bilibili:' + song.bvid + p;
      const t = String(song.title || song.name || '').toLowerCase().replace(/[\s\-_（）()【】\[\]]/g, '');
      const artists = Array.isArray(song.artists) && song.artists.length ? song.artists.join('') : String(song.artistText || song.artist || '');
      return 'title:' + t + '|' + artists.toLowerCase();
    }
    function idleUniqueSongCount(pls) {
      const seen = new Set();
      for (const p of pls) {
        for (const it of plSongs(p)) {
          const s = it && it.song ? it.song : it;
          const k = idleSongKey(s);
          if (k) seen.add(k);
        }
      }
      return seen.size;
    }
    function idlePlRows() {
      const I = S.idle;
      let html = '';
      for (const p of S.playlists) {
        const sid = String(p.id); const n = plCount(p); const dur = plDur(p);
        const checked = I.playlistIds.has(sid);
        html += '<label class="nkm-idle-pl' + (checked ? ' sel' : '') + '" style="--tone:' + K.esc(K.themeColor(p.theme)) + '"><input type="checkbox" data-idle-pl value="' + K.esc(sid) + '"' + (checked ? ' checked' : '') + '><span class="nkm-idle-dot" aria-hidden="true"></span><span class="nkm-idle-plname">' + K.esc(p.name) + '</span><span class="nkm-idle-plmeta">' + n + ' 首 · ' + K.esc(dur ? K.fmtLong(dur) : '0 分钟') + '</span>' + (n === 0 ? '<span class="nkm-badge-note warn">空歌单</span>' : '') + '</label>';
      }
      // 已删除但仍在 playlistIds 里的 id：标注出来，保存时会从目标里剔除
      const missing = Array.from(I.playlistIds).filter((sid) => !findPl(sid)).sort();
      for (const sid of missing) {
        html += '<label class="nkm-idle-pl missing sel"><input type="checkbox" data-idle-pl value="' + K.esc(sid) + '" checked><span class="nkm-idle-dot" aria-hidden="true"></span><span class="nkm-idle-plname">已删除的歌单</span><span class="nkm-idle-plmeta">ID: ' + K.esc(sid) + '</span><span class="nkm-badge-note danger">歌单已删除</span></label>';
      }
      if (!html) html = '<div class="nkm-pick-loading">还没有歌单可选。可以到总览新建歌单，或改用「全部已收录曲目」。</div>';
      else if (missing.length) html += '<div class="nkm-idle-missingnote">标记为「歌单已删除」的目标已不存在，保存时会从目标中自动剔除。</div>';
      return html;
    }
    function renderIdle() {
      const I = S.idle;
      if (!I.loaded) {
        if (I.loading || !I.error) els.main.innerHTML = '<div class="nkm-idle"><div class="nkm-state nkm-state-loading"><div class="nkm-spinner" aria-hidden="true"></div><h3>正在读取直播闲时播放设置…</h3></div></div>';
        else els.main.innerHTML = '<div class="nkm-idle"><div class="nkm-state nkm-state-error" role="alert"><div class="nkc-state-glyph">!</div><h3>没能读取直播闲时播放设置</h3><p>' + K.esc(I.error) + '</p><div class="nkc-state-actions"><button type="button" class="nk-btn primary" data-act="idle-retry">重试</button></div></div></div>';
        return;
      }
      els.main.innerHTML = [
        '<div class="nkm-idle">',
        '  <header class="nkm-head">',
        '    <div class="nkm-head-main"><div class="nkc-crumb"><button type="button" class="nkm-linkbtn" data-act="open-playlist" data-id="">歌单</button> <span>/</span> <b>直播闲时播放</b></div>',
        '      <div class="nkm-title-row"><h2 class="nkm-title">直播闲时播放</h2><span class="nkm-title-en">IDLE PLAYBACK</span></div>',
        '      <p class="nkm-sub">直播时没有手动点歌的安排，就由这里接管：按设定目标接着播放。进入直播后自动启用并沿用下面的目标选择；手动点播、切歌不会改动它。</p></div>',
        '  </header>',
        '  <div class="nkm-idle-grid">',
        '    <section class="nkm-idle-card" aria-label="直播闲时播放设置">',
        '      <div class="nkm-idle-top">',
        '        <div><h3>启用直播闲时播放</h3><p>关闭后，进入直播时不会自动接着播放闲时曲目；设置会保留，随时可以再打开。</p></div>',
        '        <label class="nk-switch"><input type="checkbox" id="nkmIdleEnabled" role="switch"' + (I.enabled ? ' checked' : '') + '><span class="nk-switch-ui" aria-hidden="true"></span><span class="nkm-switch-tx" id="nkmIdleEnabledTx">' + (I.enabled ? '已开启' : '已关闭') + '</span></label>',
        '      </div>',
        '      <div class="nkm-idle-warn" id="nkmIdleWarn" role="alert" hidden></div>',
        '      <div class="nkm-idle-block">',
        '        <div class="nkm-block-head"><h3>闲时播放什么</h3><span class="nkm-muted">目标为空时保持开启并醒目提示，不会自动回退到其他来源</span></div>',
        '        <div class="nkm-idle-scope" role="radiogroup" aria-label="闲时播放目标">',
        '          <label class="nkm-scopeopt"><input type="radio" name="nkmIdleScope" value="all_collected" id="nkmIdleScopeAll"><span><b>全部已收录曲目</b><small id="nkmIdleAllHint"></small></span></label>',
        '          <label class="nkm-scopeopt"><input type="radio" name="nkmIdleScope" value="playlists" id="nkmIdleScopePls"><span><b>指定歌单</b><small>从下面的歌单里挑选一个或多个；只选一个就是单歌单循环</small></span></label>',
        '        </div>',
        '        <div class="nkm-idle-pls" id="nkmIdlePls" hidden>',
        '          <div class="nkm-idle-plbar"><span class="nkm-muted">已选 <b id="nkmIdleSelCount">0</b> 个歌单 · 有效曲目 <b id="nkmIdleSelSongs">0</b> 首</span><span class="nkm-idle-plbtns"><button type="button" class="nk-btn small" id="nkmIdleSelAll">全选</button><button type="button" class="nk-btn small" id="nkmIdleSelNone">清空</button></span></div>',
        '          <div class="nkm-idle-pllist" id="nkmIdlePlList" role="group" aria-label="选择目标歌单">' + idlePlRows() + '</div>',
        '        </div>',
        '      </div>',
        '      <div class="nkm-idle-block">',
        '        <div class="nkm-block-head"><h3>播放方式</h3></div>',
        '        <label class="nkm-checkline nkm-idle-line"><input type="checkbox" id="nkmIdleShuffle"' + (I.shuffle ? ' checked' : '') + '><span><b>随机顺序播放</b><small>不勾选则按目标与歌单里的顺序播放</small></span></label>',
        '        <label class="nkm-checkline nkm-idle-line nkm-idle-avoid"><span><b>近期不重复</b><small>最近播过的若干首不会很快再次出现；0 表示不限制</small></span><input id="nkmIdleAvoid" type="number" inputmode="numeric" min="0" max="200" step="1" class="nkm-num" value="' + K.esc(I.avoidText) + '" aria-label="近期不重复的曲目数量"><span class="nkm-muted">首</span></label>',
        '        <div class="nkm-field-err" id="nkmIdleAvoidErr" role="alert" hidden></div>',
        '      </div>',
        '      <div class="nkm-idle-actions">',
        '        <button type="button" class="nk-btn primary" id="nkmIdleSave">保存设置</button>',
        '        <button type="button" class="nk-btn" id="nkmIdleReset">还原为已保存设置</button>',
        '        <span class="nkm-idle-dirty" id="nkmIdleDirty" hidden>有未保存的更改</span>',
        '        <span class="nkm-idle-saving" id="nkmIdleSaving" hidden>正在保存…</span>',
        '      </div>',
        '      <div class="nkm-form-err" id="nkmIdleSaveErr" role="alert" hidden></div>',
        '    </section>',
        '    <aside class="nkm-idle-aside" aria-label="说明与当前状态">',
        '      <div class="nkm-idle-sidecard"><h3>生效规则</h3><ul>',
        '        <li><b>进入直播自动启用</b>：开播时沿用这里选定的目标与播放方式，不需要每次重新开。</li>',
        '        <li><b>手动播放不改它</b>：点歌、切歌、播放歌单只影响当前播放，不会改变闲时设置。</li>',
        '        <li><b>歌单变化下一首生效</b>：修改歌单内的曲目或删除歌单后，下一首闲时曲目会按最新歌单来选。</li>',
        '        <li><b>目标为空不回退</b>：保持开启并显示警告，直到你补齐目标或关闭它。</li>',
        '      </ul></div>',
        '      <div class="nkm-idle-sidecard nkm-idle-now" id="nkmIdleNow" aria-live="polite"></div>',
        '    </aside>',
        '  </div>',
        '</div>',
      ].join('\n');
      syncIdleDom();
    }
    function idlePayload() {
      const I = S.idle;
      const avoidN = Number(I.avoidText);
      return {
        enabled: !!I.enabled,
        scope: I.scope === 'playlists' ? 'playlists' : 'all_collected',
        // 目标选择与 scope 无关地保留（后端 _migrateIdleConfig / setPlayModeIdle 的新模型）：
        // 切到「全部已收录曲目」保存时不要把之前勾选的歌单清空，切回「指定歌单」时选择还在。
        // 只提交仍然存在的歌单 id（已删除的引用被剔除，否则 setIdle 会整次拒绝）。
        playlistIds: Array.from(I.playlistIds).map((sid) => { const p = findPl(sid); return p ? p.id : null; }).filter((x) => x !== null),
        shuffle: !!I.shuffle,
        avoidRecent: Number.isFinite(avoidN) ? Math.max(0, Math.min(200, Math.floor(avoidN))) : 10,
      };
    }
    function syncIdleDom() {
      // 侧栏与总览的摘要始终刷新
      renderSide();
      if (S.view === 'overview') updateOverviewIdleBanner();
      if (S.view !== 'idle' || !S.idle.loaded) return;
      const I = S.idle;
      const q = (id) => els.main.querySelector('#' + id);
      const en = q('nkmIdleEnabled'); if (!en) return;
      // 先把 DOM 上的用户输入读回草稿（程序修改 I 后也会调用本函数，所以只在有差异时同步）
      I.enabled = !!en.checked;
      const scopeRadio = els.main.querySelector('input[name="nkmIdleScope"]:checked');
      if (scopeRadio && (scopeRadio.value === 'playlists' || scopeRadio.value === 'all_collected')) I.scope = scopeRadio.value;
      else { const ra = q('nkmIdleScopeAll'), rp = q('nkmIdleScopePls'); if (ra) ra.checked = I.scope !== 'playlists'; if (rp) rp.checked = I.scope === 'playlists'; }
      const sh = q('nkmIdleShuffle'); if (sh) I.shuffle = !!sh.checked;
      const av = q('nkmIdleAvoid'); if (av && document.activeElement !== av) av.value = I.avoidText;
      // 歌单勾选框与草稿对齐
      for (const cb of els.main.querySelectorAll('#nkmIdlePlList input[data-idle-pl]')) {
        const sid = String(cb.value);
        if (cb.checked !== I.playlistIds.has(sid)) cb.checked = I.playlistIds.has(sid);
        const lab = cb.closest('.nkm-idle-pl'); if (lab) lab.classList.toggle('sel', cb.checked);
      }
      const allRadio = q('nkmIdleScopeAll'), plsRadio = q('nkmIdleScopePls');
      if (allRadio) allRadio.checked = I.scope !== 'playlists';
      if (plsRadio) plsRadio.checked = I.scope === 'playlists';
      const plsBox = q('nkmIdlePls'); if (plsBox) plsBox.hidden = I.scope !== 'playlists';
      const tx = q('nkmIdleEnabledTx'); if (tx) tx.textContent = I.enabled ? '已开启' : '已关闭';
      const allHint = q('nkmIdleAllHint'); if (allHint) allHint.textContent = I.savedKnown ? ('当前共 ' + I.savedCount + ' 首已收录曲目') : '以「已收录曲目」整份作为闲时歌单';
      // 有效目标统计
      const valid = []; const missing = []; let checkedValid = 0;
      for (const sid of Array.from(I.playlistIds)) { const p = findPl(sid); if (p) { checkedValid++; valid.push(p); } else missing.push(sid); }
      const validSongs = idleUniqueSongCount(valid);
      const sc = q('nkmIdleSelCount'); if (sc) sc.textContent = String(checkedValid);
      const ss = q('nkmIdleSelSongs'); if (ss) ss.textContent = String(validSongs);
      // 警告：enabled 且目标为空 → 醒目但不回退
      const warn = q('nkmIdleWarn');
      let warnText = '';
      if (I.enabled) {
        if (I.scope === 'all_collected') {
          if (I.savedKnown && I.savedCount === 0) warnText = '已开启直播闲时播放，但「已收录曲目」还是空的 —— 开播闲时没有可播放的曲目。请先收录歌曲，或改为「指定歌单」。';
        } else if (!checkedValid) {
          warnText = missing.length
            ? '已开启直播闲时播放，但所选的目标歌单都已被删除，目标为空 —— 开播闲时没有可播放的曲目。请重新勾选仍在的歌单，或改为「全部已收录曲目」。'
            : '已开启直播闲时播放，但还没有选择任何目标歌单 —— 开播闲时没有可播放的曲目。请在下面勾选至少一个歌单，或改为「全部已收录曲目」。';
        } else if (validSongs === 0) {
          warnText = '已开启直播闲时播放，但所选歌单都是空的 —— 开播闲时没有可播放的曲目。请往歌单里添加曲目，或改选其他目标。';
        }
      }
      if (warn) { warn.hidden = !warnText; warn.textContent = warnText; }
      // 先算 dirty 再画「当前草稿」卡，否则卡里的「有未保存的更改」会比按钮状态慢一拍
      // （还原之后仍显示有未保存的更改）。
      I.dirty = idleDirty();
      // 计数用的歌单内未勾选不影响。同步「现在」状态卡
      const now = q('nkmIdleNow');
      if (now) {
        const payload = idlePayload();
        const stateTxt = !I.enabled ? '未开启' : (warnText ? '已开启 · 目标为空' : '已开启');
        const targetTxt = payload.scope === 'all_collected' ? ('全部已收录曲目' + (I.savedKnown ? '（' + I.savedCount + ' 首）' : '')) : (checkedValid ? '指定歌单 ' + valid.map((p) => '《' + p.name + '》').join('、') + '（有效曲目 ' + validSongs + ' 首）' : '目标为空');
        now.innerHTML = '<h3>当前草稿</h3><dl class="nkm-idle-dl"><dt>状态</dt><dd>' + K.esc(stateTxt) + '</dd><dt>目标</dt><dd>' + K.esc(targetTxt) + '</dd><dt>顺序</dt><dd>' + (I.shuffle ? '随机' : '顺序') + ' · 近期不重复 ' + K.esc(I.avoidText || '0') + ' 首</dd>'
          + (I.dirty ? '<dt>保存</dt><dd class="nkm-warn-tx">有未保存的更改</dd>' : '') + '</dl>'
          + (missing.length ? '<p class="nkm-idle-missingsum">另有 ' + missing.length + ' 个已删除的歌单引用，保存时会自动移除。</p>' : '');
      }
      // dirty 状态（I.dirty 已在上方刷新）
      const dirtyEl = q('nkmIdleDirty'); if (dirtyEl) dirtyEl.hidden = !I.dirty;
      const saveBtn = q('nkmIdleSave'); if (saveBtn) { saveBtn.disabled = !!I.saving; saveBtn.textContent = I.saving ? '正在保存…' : '保存设置'; }
      const savingEl = q('nkmIdleSaving'); if (savingEl) savingEl.hidden = !I.saving;
      const resetBtn = q('nkmIdleReset'); if (resetBtn) resetBtn.disabled = !!I.saving || !I.dirty;
      const saveErr = q('nkmIdleSaveErr'); if (saveErr) { saveErr.hidden = !I.saveError; saveErr.textContent = I.saveError || ''; }
    }
    async function saveIdle() {
      const I = S.idle; if (!I.loaded || I.saving) return;
      const avEl = els.main.querySelector('#nkmIdleAvoid');
      if (avEl) I.avoidText = String(avEl.value == null ? '' : avEl.value).trim();
      const avErr = els.main.querySelector('#nkmIdleAvoidErr');
      const raw = I.avoidText;
      let avoidMsg = '';
      if (raw === '' || !/^\d+$/.test(raw)) avoidMsg = '近期不重复请填写 0–200 的整数';
      else if (Number(raw) > 200) avoidMsg = '近期不重复最多 200 首';
      if (avoidMsg) { if (avErr) { avErr.hidden = false; avErr.textContent = avoidMsg; } if (avEl) { avEl.focus(); avEl.setAttribute('aria-invalid', 'true'); } return; }
      if (avErr) { avErr.hidden = true; avErr.textContent = ''; }
      if (avEl) avEl.removeAttribute('aria-invalid');
      // 把 DOM 当前状态读回草稿（checkboxes 等）
      I.enabled = !!els.main.querySelector('#nkmIdleEnabled').checked;
      const sc = els.main.querySelector('input[name="nkmIdleScope"]:checked'); if (sc) I.scope = sc.value === 'playlists' ? 'playlists' : 'all_collected';
      I.shuffle = !!els.main.querySelector('#nkmIdleShuffle').checked;
      const payload = idlePayload();
      I.saving = true; I.saveError = ''; syncIdleDom();
      // commands.js 的 setIdle 读取 cmd.patch（engine.setPlayModeIdle(cmd.patch || {})），
      // 字段必须放在 patch 里；平铺在顶层会被当成空 patch 静默忽略（返回旧 idle，看起来还“保存成功”）。
      const r = await K.call({ action: 'setIdle', patch: payload });
      I.saving = false;
      if (!r || r.ok === false) {
        const msg = (r && r.msg) || '保存闲时设置失败';
        I.saveError = msg;
        I.dirty = idleDirty();
        // 只更新按钮与错误，不强刷输入
        const q = (id) => els.main.querySelector('#' + id);
        const saveBtn = q('nkmIdleSave'); if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '保存设置'; }
        const savingEl = q('nkmIdleSaving'); if (savingEl) savingEl.hidden = true;
        const resetBtn = q('nkmIdleReset'); if (resetBtn) resetBtn.disabled = !I.dirty;
        const se = q('nkmIdleSaveErr'); if (se) { se.hidden = false; se.textContent = msg; }
        renderSide();
        toast(false, msg);
        return;
      }
      const fallback = { enabled: payload.enabled, scope: payload.scope, playlistIds: payload.playlistIds, shuffle: payload.shuffle, avoidRecent: payload.avoidRecent };
      const returned = r.idle || (r.result && r.result.idle) || null;
      adoptIdle(returned || fallback, fallback);
      I.loaded = true;
      I.dirty = false;
      renderSide();
      if (S.view === 'idle') { renderMain('nkmIdleSave'); focusLater('nkmIdleSave'); }
      else if (S.view === 'overview') updateOverviewIdleBanner();
      toast(true, r.msg || '直播闲时播放设置已保存');
    }

    /* ================================================================ 主区域事件（事件委托） */
    function currentViewPlaylist() { return currentPl(); }
    els.main.addEventListener('click', async (e) => {
      // 直播闲时播放：保存 / 还原 / 全选 / 清空（这些控件没有 data-act，单独在这里接线）
      const idleBtn = e.target.closest && e.target.closest('#nkmIdleSave, #nkmIdleReset, #nkmIdleSelAll, #nkmIdleSelNone');
      if (idleBtn && els.main.contains(idleBtn) && S.view === 'idle') {
        if (idleBtn.id === 'nkmIdleSave') { await saveIdle(); return; }
        if (idleBtn.id === 'nkmIdleReset') {
          const I = S.idle; if (!I.loaded || I.saving || !I.saved) return;
          const b = I.saved;
          I.enabled = !!b.enabled;
          I.scope = b.scope === 'playlists' ? 'playlists' : 'all_collected';
          I.playlistIds = new Set((b.playlistIds || []).map(String));
          I.shuffle = !!b.shuffle;
          I.avoidText = String(b.avoidText == null ? '10' : b.avoidText);
          I.saveError = '';
          // syncIdleDom 会先把 DOM 控件状态读回草稿，所以还原必须同时把控件对齐到已保存值
          const en = els.main.querySelector('#nkmIdleEnabled'); if (en) en.checked = I.enabled;
          const ra = els.main.querySelector('#nkmIdleScopeAll'); if (ra) ra.checked = I.scope !== 'playlists';
          const rp = els.main.querySelector('#nkmIdleScopePls'); if (rp) rp.checked = I.scope === 'playlists';
          const sh = els.main.querySelector('#nkmIdleShuffle'); if (sh) sh.checked = I.shuffle;
          const av = els.main.querySelector('#nkmIdleAvoid'); if (av) { av.value = I.avoidText; av.removeAttribute('aria-invalid'); }
          const avErr = els.main.querySelector('#nkmIdleAvoidErr'); if (avErr) { avErr.hidden = true; avErr.textContent = ''; }
          for (const cb of els.main.querySelectorAll('#nkmIdlePlList input[data-idle-pl]')) cb.checked = I.playlistIds.has(String(cb.value));
          syncIdleDom();
          return;
        }
        if (idleBtn.id === 'nkmIdleSelAll') {
          for (const p of S.playlists) S.idle.playlistIds.add(String(p.id));
          for (const sid of Array.from(S.idle.playlistIds)) if (!findPl(sid)) S.idle.playlistIds.delete(sid);
          S.idle.saveError = ''; syncIdleDom(); return;
        }
        if (idleBtn.id === 'nkmIdleSelNone') { S.idle.playlistIds.clear(); S.idle.saveError = ''; syncIdleDom(); return; }
      }
      // 搜索框内的 ✕：清空歌单内搜索，恢复显示整份歌单（与空结果态里的 clear-pl-search 等价）
      if (e.target.closest && e.target.closest('#nkmSearchPlClear')) {
        const pl0 = currentViewPlaylist(); if (!pl0) return;
        S.query = '';
        const inp = els.main.querySelector('#nkmSearchPl'); if (inp) { inp.value = ''; inp.focus(); }
        renderDetailRows(pl0); updateBatchBar(pl0);
        return;
      }
      const batchBtn = e.target.closest('[data-batch]');
      if (batchBtn) {
        const pl = currentViewPlaylist(); if (!pl) return;
        const b = batchBtn.dataset.batch;
        if (b === 'all') { for (const x of S.visibleEntries) S.sel.add(x.id); }
        else if (b === 'invert') { for (const x of S.visibleEntries) { if (S.sel.has(x.id)) S.sel.delete(x.id); else S.sel.add(x.id); } }
        else if (b === 'clear') S.sel.clear();
        else if (b === 'remove') { const ids = plSongs(pl).map(entryIdOf).filter((id) => S.sel.has(id)); if (!ids.length) return; await removeEntries(pl, ids, { skipConfirm: false }); return; }
        else if (b === 'move' || b === 'copy') { openTargetModal(b); return; }
        syncRowSelectionVisual(); updateBatchBar(pl);
        return;
      }
      const el = e.target.closest('[data-act]');
      if (el && els.main.contains(el)) {
        const act = el.dataset.act;
        const pl = currentViewPlaylist();
        // 行内动作
        if (act.startsWith('row-')) {
          if (!pl) return;
          const id = el.dataset.entry;
          if (act === 'row-play') {
            const idx = plSongs(pl).findIndex((x) => entryIdOf(x) === id);
            if (idx >= 0) await playPlaylist(pl, idx + 1);
          } else if (act === 'row-up') await moveEntry(pl, id, -1, 'row-up');
          else if (act === 'row-down') await moveEntry(pl, id, 1, 'row-down');
          else if (act === 'row-remove') await removeEntries(pl, [id], { skipConfirm: true });
          return;
        }
        switch (act) {
          case 'retry-playlists': refreshAll(true); return;
          case 'new-playlist': if (S.modal) closeModal(false); renderSide(); renderMain(); openPlForm('create', null); return;
          case 'merge-playlists': if (S.modal) closeModal(false); renderMain(); openMergeModal(); return;
          case 'import-m3u': if (S.modal) closeModal(false); renderMain(); openImportModal(); return;
          case 'goto-idle': selectView('idle'); return;
          case 'goto-collection': if (window.__nekofmShowFace) window.__nekofmShowFace('collection'); return;
          case 'open-playlist': S.sel.clear(); S.batch = false; selectView(el.dataset.id ? String(el.dataset.id) : 'overview'); return;
          case 'pl-play': { const p = findPl(el.dataset.id); if (p) await playPlaylist(p, null); return; }
          case 'pl-queue': { const p = findPl(el.dataset.id); if (p) await queuePlaylist(p); return; }
          case 'pl-copy': { const p = findPl(el.dataset.id); if (p) await copyPlaylist(p); return; }
          case 'pl-export': { const p = findPl(el.dataset.id); if (p) await exportPlaylist(p); return; }
          case 'pl-delete': { const p = findPl(el.dataset.id); if (p) await deletePlaylist(p); return; }
          case 'pl-rename': { const p = findPl(el.dataset.id); if (p) openPlForm('rename', p); return; }
          case 'pl-edit': { const p = findPl(el.dataset.id); if (p) openPlForm('edit', p); return; }
          case 'pl-add-saved': { const p = findPl(el.dataset.id) || currentPl(); openAddSavedModal(p ? p.id : null); return; }
          case 'clear-pl-search': { S.query = ''; const inp = els.main.querySelector('#nkmSearchPl'); if (inp) { inp.value = ''; inp.focus(); } if (pl) { renderDetailRows(pl); updateBatchBar(pl); } return; }
          case 'idle-retry': loadIdle(true); return;
          default: return;
        }
      }
      // 批量模式点行任意空白处切换选中
      if (S.batch) {
        const row = e.target.closest('.nkm-row');
        if (row && els.main.contains(row)) {
          const pl2 = currentViewPlaylist(); if (!pl2) return;
          const id = row.dataset.entry;
          if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
          syncRowSelectionVisual(); updateBatchBar(pl2);
        }
      }
    });
    els.main.addEventListener('change', (e) => {
      const t = e.target;
      const pl = currentViewPlaylist();
      if (t.id === 'nkmBatchToggle' && pl) {
        S.batch = !!t.checked; if (!S.batch) S.sel.clear();
        renderDetailRows(pl); updateBatchBar(pl);
        return;
      }
      if (t.matches('[data-row-sel]') && pl) {
        const id = String(t.dataset.rowSel);
        if (t.checked) S.sel.add(id); else S.sel.delete(id);
        syncRowSelectionVisual(); updateBatchBar(pl);
        return;
      }
      if (t.id === 'nkmSortBy' && pl) { S.sortBy = t.value; applySort(pl); return; }
      if (t.id === 'nkmSortDir' && pl) { S.sortDir = t.value === 'desc' ? 'desc' : 'asc'; applySort(pl); return; }
      if ((t.id === 'nkmIdleEnabled' || t.id === 'nkmIdleShuffle' || t.name === 'nkmIdleScope' || t.matches('[data-idle-pl]')) && S.view === 'idle') {
        if (t.id === 'nkmIdleEnabled') S.idle.enabled = !!t.checked;
        else if (t.id === 'nkmIdleShuffle') S.idle.shuffle = !!t.checked;
        else if (t.name === 'nkmIdleScope') S.idle.scope = t.value === 'playlists' ? 'playlists' : 'all_collected';
        else if (t.matches('[data-idle-pl]')) {
          const sid = String(t.value);
          if (t.checked) S.idle.playlistIds.add(sid); else S.idle.playlistIds.delete(sid);
        }
        S.idle.saveError = '';
        syncIdleDom();
        return;
      }
    });
    els.main.addEventListener('input', (e) => {
      const t = e.target;
      if (t.id === 'nkmSearchPl') {
        S.query = t.value || '';
        const pl = currentViewPlaylist(); if (!pl) return;
        // 立即更新清除按钮与列表（140ms 防抖仅作用于重排 DOM；输入框本身在列表之外不会失焦）
        const btn = els.main.querySelector('#nkmSearchPlClear'); if (btn) btn.hidden = !S.query.trim();
        const wrap = els.main.querySelector('#nkmSearchWrap'); if (wrap) wrap.classList.toggle('has-q', !!S.query.trim());
        searchDebounced(pl);
      } else if (t.id === 'nkmIdleAvoid') {
        S.idle.avoidText = String(t.value == null ? '' : t.value);
        const err = els.main.querySelector('#nkmIdleAvoidErr'); if (err) { err.hidden = true; err.textContent = ''; }
        t.removeAttribute('aria-invalid');
        S.idle.saveError = '';
        syncIdleDom();
      }
    });
    const searchDebounced = K.debounce((pl) => {
      const cur = currentViewPlaylist(); if (!cur || String(cur.id) !== String(pl.id)) return;
      renderDetailRows(cur); updateBatchBar(cur);
    }, 150);
    els.main.addEventListener('keydown', (e) => {
      // 歌单详情：Alt+↑/↓ 调整当前行；Esc 清除歌单内搜索
      const pl = currentViewPlaylist(); if (!pl) return;
      if (e.key === 'Escape' && e.target && e.target.id === 'nkmSearchPl' && S.query) {
        e.preventDefault(); e.stopPropagation();
        e.target.value = ''; S.query = ''; renderDetailRows(pl); updateBatchBar(pl); return;
      }
      if (e.key === 'Enter' && e.target && e.target.id === 'nkmSearchPl') { e.preventDefault(); renderDetailRows(pl); updateBatchBar(pl); return; }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const row = e.target.closest('.nkm-row'); if (!row || !els.main.contains(row)) return;
        e.preventDefault();
        moveEntry(pl, row.dataset.entry, e.key === 'ArrowUp' ? -1 : 1, e.key === 'ArrowUp' ? 'row-up' : 'row-down');
      }
    });
    // ---------------- 拖拽排序（HTML5 DnD）
    function clearDropMarks() { const rows = els.main.querySelector('#nkmRows'); if (rows) for (const r of rows.querySelectorAll('.drop-before,.drop-after')) r.classList.remove('drop-before', 'drop-after'); }
    function dragAllowed() {
      const pl = currentViewPlaylist(); if (!pl) return false;
      return !S.query.trim() && !S.batch && !S.reorderBusy && !S.sortBusy && plSongs(pl).length > 1;
    }
    els.main.addEventListener('dragstart', (e) => {
      const row = e.target.closest && e.target.closest('.nkm-row');
      if (!row) return;
      if (!dragAllowed()) { e.preventDefault(); return; }
      S.dragging = row.dataset.entry;
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', S.dragging); } catch { /* */ }
      row.classList.add('dragging');
    });
    els.main.addEventListener('dragover', (e) => {
      if (!S.dragging) return;
      const row = e.target.closest && e.target.closest('.nkm-row');
      if (!row) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch { /* */ }
      const r = row.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      const rows = els.main.querySelector('#nkmRows');
      for (const x of rows.querySelectorAll('.nkm-row')) { if (x !== row) x.classList.remove('drop-before', 'drop-after'); }
      row.classList.toggle('drop-before', !after);
      row.classList.toggle('drop-after', after);
    });
    els.main.addEventListener('drop', async (e) => {
      if (!S.dragging) return;
      const pl = currentViewPlaylist(); const dragged = S.dragging; S.dragging = null;
      const row = e.target.closest && e.target.closest('.nkm-row');
      clearDropMarks();
      const rows = els.main.querySelector('#nkmRows');
      if (rows) for (const x of rows.querySelectorAll('.dragging')) x.classList.remove('dragging');
      if (!pl || !row) return;
      e.preventDefault();
      const target = row.dataset.entry; if (!target || target === dragged) return;
      const after = row.classList.contains('drop-after') || (e.clientY > row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2);
      const order = plSongs(pl).map(entryIdOf);
      const from = order.indexOf(String(dragged)); if (from < 0) return;
      order.splice(from, 1);
      let to = order.indexOf(String(target)); if (to < 0) return;
      if (after) to += 1;
      order.splice(to, 0, String(dragged));
      await reorderEntries(pl, order, null);
    });
    els.main.addEventListener('dragend', () => {
      S.dragging = null; clearDropMarks();
      const rows = els.main.querySelector('#nkmRows'); if (rows) for (const x of rows.querySelectorAll('.dragging')) x.classList.remove('dragging');
    });
    els.main.addEventListener('load', (e) => {
      const t = e.target;
      if (t && t.tagName === 'IMG' && t.closest && t.closest('.nkc-cover')) t.classList.add('nk-loaded');
    }, true);
    els.main.addEventListener('error', (e) => {
      const t = e.target;
      if (t && t.tagName === 'IMG' && t.closest && t.closest('.nkc-cover')) { t.classList.add('is-broken'); try { t.removeAttribute('src'); } catch { /* */ } }
    }, true);

    /* ================================================================ 侧栏事件 */
    els.sideNav.addEventListener('click', (e) => {
      const b = e.target.closest('[data-view]'); if (!b) return;
      selectView(b.dataset.view === 'overview' ? 'overview' : String(b.dataset.view));
    });
    els.idleNav.addEventListener('click', () => selectView('idle'));
    els.newBtn.addEventListener('click', () => { if (S.modal) closeModal(false); openPlForm('create', null); });
    els.importBtn.addEventListener('click', () => openImportModal());
    els.mergeBtn.addEventListener('click', () => openMergeModal());
    els.refreshBtn.addEventListener('click', async () => { const r = await refreshAll(false); if (r && r.ok !== false) { toast(true, '歌单列表已刷新'); if (!S.idle.dirty) loadIdle(false); } });

    /* ================================================================ 弹窗事件 */
    els.layer.addEventListener('click', async (e) => {
      const m = S.modal; if (!m) return;
      if (e.target.closest('[data-modal-close]')) { if (!m.busy) closeModal(true); return; }
      const th = e.target.closest('[data-form-theme]');
      if (th && m.type === 'plform') {
        m.theme = th.dataset.formTheme;
        for (const b of els.layer.querySelectorAll('[data-form-theme]')) { const on = b.dataset.formTheme === m.theme; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
        const pv = els.layer.querySelector('#nkmFThemePreview'); if (pv) { pv.style.setProperty('--tone', K.themeColor(m.theme)); const dot = pv.querySelector('.nkm-themedot'); if (dot) dot.style.setProperty('--tone', K.themeColor(m.theme)); }
        return;
      }
      const ath = e.target.closest('[data-add-theme]');
      if (ath && m.type === 'addSaved') {
        m.newTheme = ath.dataset.addTheme;
        for (const b of els.layer.querySelectorAll('[data-add-theme]')) { const on = b.dataset.addTheme === m.newTheme; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
        return;
      }
      const sub = e.target.closest('[data-modal-submit]');
      if (sub) {
        if (m.type === 'plform') await submitPlForm();
        else if (m.type === 'merge') await submitMerge();
        else if (m.type === 'import') await submitImport();
        else if (m.type === 'target') await submitTarget();
        else if (m.type === 'addSaved') await submitAddSaved();
        return;
      }
      if (m.type === 'addSaved') {
        if (e.target.closest('#nkmAddAll')) {
          for (const { idx } of addSavedVisible(m)) m.selected.add(String(idx));
          renderAddSavedList(m); updateAddSavedBar(m); return;
        }
        if (e.target.closest('#nkmAddNone')) { m.selected.clear(); renderAddSavedList(m); updateAddSavedBar(m); return; }
        if (e.target.closest('#nkmAddClearFilter')) { m.filter = ''; const s = els.layer.querySelector('#nkmAddSearch'); if (s) { s.value = ''; s.focus(); } renderAddSavedList(m); updateAddSavedBar(m); return; }
        if (e.target.closest('[data-add-goto-collection]')) { closeModal(false); if (window.__nekofmShowFace) window.__nekofmShowFace('collection'); return; }
        if (e.target.closest('#nkmAddRetry')) { m.loading = true; m.loadErr = ''; renderAddSavedList(m); const r = await K.call({ action: 'listSaved' }); m.loading = false; if (!r || r.ok === false) m.loadErr = (r && r.msg) || '读取失败'; else m.songsRaw = K.withRawIndex(Array.isArray(r.items) ? r.items : []); if (S.modal === m) { renderAddSavedList(m); updateAddSavedBar(m); } return; }
      }
    });
    els.layer.addEventListener('input', (e) => {
      const m = S.modal; if (!m) return;
      const t = e.target;
      if (m.type === 'plform') {
        if (t.id === 'nkmFName') { m.name = t.value; m.touched = true; validatePlForm(m, true); }
        else if (t.id === 'nkmFDesc') { m.description = t.value; validatePlForm(m, m.touched); }
      } else if (m.type === 'merge') {
        if (t.id === 'nkmMergeName') { m.name = t.value; const ne = els.layer.querySelector('#nkmMergeNameErr'); if (ne && t.value.trim().length <= 60) ne.textContent = ''; }
      } else if (m.type === 'import') {
        if (t.id === 'nkmImportName') m.name = t.value;
      } else if (m.type === 'addSaved') {
        if (t.id === 'nkmAddSearch') { m.filter = t.value || ''; renderAddSavedList(m); updateAddSavedBar(m); }
        else if (t.id === 'nkmAddNewName') { m.newName = t.value; const ne = els.layer.querySelector('#nkmAddNewNameErr'); if (ne) ne.textContent = ''; }
      }
    });
    els.layer.addEventListener('change', async (e) => {
      const m = S.modal; if (!m) return;
      const t = e.target;
      if (m.type === 'merge') {
        if (t.matches('[data-merge-id]')) { if (t.checked) m.selected.add(String(t.value)); else m.selected.delete(String(t.value)); updateMergeSubmit(m); modalErr(m, ''); return; }
        if (t.id === 'nkmMergeDel') { m.deleteSources = !!t.checked; return; }
      }
      if (m.type === 'import' && t.id === 'nkmImportFile') {
        const f = t.files && t.files[0];
        const errEl = els.layer.querySelector('#nkmImportFileErr'); const info = els.layer.querySelector('#nkmImportFileInfo'); const sb = els.layer.querySelector('#nkmImportSubmit');
        if (errEl) errEl.textContent = '';
        if (!f) { m.content = ''; m.filename = ''; if (info) info.textContent = '尚未选择文件'; if (sb) sb.disabled = true; return; }
        if (f.size > IMPORT_MAX_BYTES) {
          m.content = ''; m.filename = ''; t.value = '';
          if (errEl) errEl.textContent = 'M3U 文件过大（上限 2MB，当前 ' + f.size.toLocaleString() + ' 字节）';
          if (info) info.textContent = '尚未选择文件'; if (sb) sb.disabled = true;
          return;
        }
        try {
          const text = await f.text();
          if (S.modal !== m) return;
          m.content = text; m.filename = f.name;
          if (info) info.textContent = '已读取：' + f.name + '（' + f.size.toLocaleString() + ' 字节，' + text.length + ' 字符）';
          if (sb) sb.disabled = !text;
        } catch (err) {
          m.content = ''; m.filename = '';
          if (errEl) errEl.textContent = '读取文件失败：' + ((err && err.message) || err); if (info) info.textContent = '尚未选择文件'; if (sb) sb.disabled = true;
        }
        return;
      }
      if (m.type === 'target' && t.matches('[data-target-id]')) { m.target = String(t.value); modalErr(m, ''); return; }
      if (m.type === 'addSaved') {
        if (t.matches('[data-add-sel]')) {
          const id = String(t.dataset.addSel);
          if (t.checked) m.selected.add(id); else m.selected.delete(id);
          const row = t.closest('.nkm-addrow-item'); if (row) row.classList.toggle('sel', t.checked);
          updateAddSavedBar(m); return;
        }
        if (t.id === 'nkmAddTarget') {
          m.target = String(t.value);
          const wrap = els.layer.querySelector('#nkmAddNewWrap'); if (wrap) wrap.hidden = m.target !== '__new__';
          if (m.target === '__new__') { const i = els.layer.querySelector('#nkmAddNewName'); if (i) setTimeout(() => i.focus(), 20); }
          return;
        }
      }
    });
    els.layer.addEventListener('keydown', (e) => {
      const m = S.modal; if (!m) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!m.busy) closeModal(true); return; }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        const sub = els.layer.querySelector('[data-modal-submit]');
        if (sub && !sub.disabled) { e.preventDefault(); sub.click(); }
      }
    });
    // Tab 焦点陷阱（捕获层）
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      if (S.modal) {
        if (els.layer.contains(document.activeElement)) trapTab(e, els.layer.querySelector('.nkm-modal'));
        else if (!els.layer.hidden) { e.preventDefault(); const f = els.layer.querySelector('.nkm-modal input, .nkm-modal textarea, .nkm-modal select, .nkm-modal button'); if (f) f.focus(); }
      }
    }, true);
    function trapTab(e, container) {
      if (!container) return;
      const f = Array.from(container.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')).filter((n) => n.offsetParent !== null || n === document.activeElement);
      if (!f.length) { e.preventDefault(); return; }
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey) { if (document.activeElement === first || !container.contains(document.activeElement)) { e.preventDefault(); last.focus(); } }
      else if (document.activeElement === last || !container.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    }

    /* ================================================================ 外部事件 / 启动 */
    window.__nekofmOnIdleState = function () { scheduleIdleReload(); };
    window.addEventListener('nekofm:face', (e) => {
      const key = e && e.detail && e.detail.key;
      if (key !== 'playlists') return;
      refreshAll(false);
      if (!S.idle.dirty) loadIdle(false);
      else if (S.view === 'idle') { renderMain(); }
    });
    window.addEventListener('resize', () => { /* 布局自适应由 CSS 处理 */ });

    renderSide();
    renderMain();
    refreshAll(true);
    loadIdle(false);
  };
})();
