/* ==========================================================================
   face-collection.js — 「已收录曲目」独立面（/console 新外壳）
   --------------------------------------------------------------------------
   数据流：listSaved → S.raw（每项带 __index = 后端 savedPlaylist 的原始 1 起索引）
          → 过滤(搜索/来源/缓存) → 排序 → S.shown → 网格/紧凑列表 / 详情抽屉
   不变量：
     · 任何写操作（播放/移除/缓存）只用 __index，绝不用过滤后的显示序号；
     · 所有歌曲元数据/用户文本走 textContent 或 esc()；封面 URL 只允许 http(s) 与站内绝对路径；
     · 抽屉只覆盖表头以下、播放器栏以上（JS 量 #v2wrap 顶与 #playerBar 顶写入 CSS 变量）。
   写入后统一 refresh()；外部变更由 window.__nekofmSyncSaved 触发。
   ========================================================================== */
(function () {
  'use strict';
  const K = window.NkCuration;
  const FACES = (window.__nekofmFaces = window.__nekofmFaces || {});

  const SWATCHES = ['#3fb8cf', '#46b889', '#e0a548', '#e06c6c', '#9d7fe8', '#e37fb4', '#5286e8', '#7c8ea3'];
  const VIEW_KEY = 'nekofm.collection.view';
  const CMP = (a, b) => String(a || '').localeCompare(String(b || ''), 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });

  FACES.collection = function (ctx) {
    const root = ctx.mount;
  // 统一走 K.toast：它既写主进程日志（window.__nekofmToast），也在页内弹 #nkToasts。
  // 不要直接用 control.js 的旧 ctx.toast —— 那个只写日志，页面里看不见任何提示。
  const toast = (ok, text) => K.toast(ok, text);
    const confirm = (msg) => (typeof ctx.confirm === 'function' ? ctx.confirm(msg) : K.confirm(msg));

    root.innerHTML = [
      '<div class="nkc-page nk-newpage" id="nkcPage">',
      '  <header class="nkc-head">',
      '    <div class="nkc-head-main">',
      '      <div class="nkc-crumb">资料库 <span>/</span> <b>已收录曲目</b></div>',
      '      <div class="nkc-title-row"><h2 class="nkc-title" id="nkcPageTitle">已收录曲目</h2><span class="nkc-title-en">COLLECTION</span></div>',
      '      <p class="nkc-sub">把喜欢的声音收进同一个地方。这里的每一首都可以离线缓存、编进歌单，也会成为直播闲时播放的曲源。</p>',
      '      <p class="nkc-hint" id="playSavedHint"></p>',
      '    </div>',
      '    <div class="nkc-head-actions">',
      '      <button type="button" id="btnPlaySaved" class="nk-btn primary"><span aria-hidden="true">▶</span> 播放全部</button>',
      '      <button type="button" id="btnQueueSaved" class="nk-btn">排进当前队列</button>',
      '      <button type="button" id="btnSavedSelect" class="nk-btn nkc-sel-toggle" aria-pressed="false"><span aria-hidden="true">☑</span> 批量选择</button>',
      '      <button type="button" id="btnSavedToPlaylist" class="nk-btn">＋ 加入歌单</button>',
      '      <button type="button" id="btnSavedNewPlaylist" class="nk-btn">新建歌单</button>',
      '    </div>',
      '  </header>',
      '  <section class="nkc-stats" aria-label="收录统计">',
      '    <div class="nkc-stat"><div class="nkc-stat-v" id="nkcStatCount">—</div><div class="nkc-stat-k">收录曲目 <span>TRACKS</span></div></div>',
      '    <div class="nkc-stat"><div class="nkc-stat-v nkc-stat-dur" id="nkcStatDur">—</div><div class="nkc-stat-k">总时长 <span>RUNTIME</span></div></div>',
      '    <div class="nkc-stat"><div class="nkc-stat-v" id="nkcStatAlbums">—</div><div class="nkc-stat-k">专辑 <span>ALBUMS</span></div></div>',
      '    <div class="nkc-stat"><div class="nkc-stat-v" id="nkcStatArtists">—</div><div class="nkc-stat-k">歌手 / 演出者 <span>ARTISTS</span></div></div>',
      '  </section>',
      '  <div class="nkc-toolbar">',
      '    <div class="nkc-toolbar-row">',
      '      <div class="nkc-search" id="nkcSearchWrap">',
      '        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
      '        <input id="nkcSearch" type="search" autocomplete="off" spellcheck="false" placeholder="搜索歌名 / 歌手 / 专辑 / 贡献者…" aria-label="搜索已收录曲目">',
      '        <button type="button" id="nkcSearchClear" class="nkc-search-clear" title="清除搜索" aria-label="清除搜索" hidden>✕</button>',
      '      </div>',
      '      <div class="nkc-tools-right">',
      '        <label class="nkc-select"><span>排序</span><select id="nkcSort" aria-label="排序方式">',
      '          <option value="saved">收录顺序</option><option value="name">歌名</option><option value="artist">歌手</option><option value="duration">时长</option><option value="album">专辑</option>',
      '        </select></label>',
      '        <button type="button" id="nkcSortDir" class="nk-iconbtn nkc-sortdir" title="切换升序 / 降序" aria-label="切换升序降序">↑</button>',
      '        <div class="nkc-seg" role="group" aria-label="视图切换">',
      '          <button type="button" id="nkcViewGrid" title="网格视图" aria-label="网格视图" aria-pressed="true"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/></svg></button>',
      '          <button type="button" id="nkcViewList" title="紧凑列表视图" aria-label="紧凑列表视图" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>',
      '        </div>',
      '      </div>',
      '    </div>',
      '    <div class="nkc-toolbar-row">',
      '      <div class="nkc-chips" id="nkcChips" role="group" aria-label="按来源筛选"></div>',
      '      <label class="nkc-select nkc-cache-select"><span>缓存</span><select id="nkcCacheFilter" aria-label="按缓存状态筛选">',
      '        <option value="all">全部状态</option><option value="audio">已缓存音频</option><option value="lyrics">已缓存歌词</option><option value="any">有任一种缓存</option><option value="none">未缓存</option>',
      '      </select></label>',
      '    </div>',
      '  </div>',
      '  <div class="nkc-banner" id="nkcBanner" role="status" hidden></div>',
      '  <div class="nkc-resultbar"><span class="nkc-count" id="nkcCount" aria-live="polite">正在读取已收录曲目…</span><span class="nkc-resulthint" id="nkcFilterHint"></span></div>',
      '  <div class="nkc-selbar" id="nkcSelBar" role="region" aria-label="批量选择操作" hidden>',
      '    <div class="nkc-sel-state">',
      '      <span class="nkc-sel-dot" aria-hidden="true">✓</span>',
      '      <span class="nkc-sel-text"><span class="nkc-sel-count" id="nkcSelCount" aria-live="polite">已选 0 首</span><span class="nkc-sel-sub" id="nkcSelSub">点选下方曲目，可跨筛选累计选择</span></span>',
      '    </div>',
      '    <div class="nkc-sel-actions">',
      '      <button type="button" id="nkcSelAll" class="nk-btn small">全选当前</button>',
      '      <button type="button" id="nkcSelClear" class="nk-btn small">清空选择</button>',
      '      <button type="button" id="nkcSelExit" class="nk-btn small">退出选择</button>',
      '      <button type="button" id="nkcSelAdd" class="nk-btn small primary">加入歌单…</button>',
      '    </div>',
      '  </div>',
      '  <div class="nkc-results" id="nkcResults">',
      '    <div class="nkc-body" id="nkcBody" aria-live="polite"></div>',
      '    <footer class="nkc-foot">',
      '      <div class="nkc-foot-group"><span class="nkc-foot-lbl">从来源补充</span><button type="button" id="btnSavedFromFav" class="nk-btn small">我的收藏</button><button type="button" id="btnSavedFromLocal" class="nk-btn small">本地曲库</button></div>',
      '      <div class="nkc-foot-group nkc-foot-danger"><span class="nkc-foot-lbl">危险操作</span><button type="button" id="btnClearSaved" class="nk-btn small danger">清空已收录…</button></div>',
      '    </footer>',
      '  </div>',
      '  <div class="nkc-drawer-layer" id="nkcDrawerLayer" hidden>',
      '    <div class="nkc-drawer-scrim" id="nkcDrawerScrim"></div>',
      '    <aside class="nkc-drawer" id="nkcDrawer" role="dialog" aria-modal="true" aria-labelledby="nkcDTitle" tabindex="-1">',
      '      <header class="nkc-dhead"><span class="nkc-dhead-lbl">曲目档案 <span id="nkcDPos" class="nkc-dpos"></span></span><button type="button" id="nkcDClose" class="nk-iconbtn" aria-label="关闭详情" title="关闭（Esc）">✕</button></header>',
      '      <div class="nkc-dbody" id="nkcDBody"></div>',
      '    </aside>',
      '  </div>',
      '  <div class="nkc-modal-layer" id="nkcPickLayer" hidden>',
      '    <div class="nkc-modal-scrim" data-pick-close="1"></div>',
      '    <section class="nkc-modal nkc-pickmodal" role="dialog" aria-modal="true" aria-labelledby="nkcPickTitle">',
      '      <header class="nkc-modal-head"><h3 id="nkcPickTitle">加入歌单</h3><button type="button" class="nk-iconbtn" data-pick-close="1" aria-label="关闭加入歌单">✕</button></header>',
      '      <div class="nkc-modal-body">',
      '        <p class="nkc-pick-summary" id="nkcPickSummary"></p>',
      '        <div class="nkc-pick-scope" id="nkcPickScope" role="radiogroup" aria-label="加入范围"></div>',
      '        <div class="nkc-pick-list" id="nkcPickList"></div>',
      '        <details class="nkc-pick-new" id="nkcPickNew">',
      '          <summary>＋ 新建歌单并加入</summary>',
      '          <div class="nkc-field"><label for="nkcPickNewName">歌单名称 <i>必填，最多 60 字</i></label><input id="nkcPickNewName" type="text" maxlength="60" autocomplete="off" placeholder="例如：深夜电台"><div class="nkc-field-err" id="nkcPickNewNameErr" role="alert"></div></div>',
      '          <div class="nkc-swatches" id="nkcPickSwatches" role="group" aria-label="主题色"></div>',
      '          <button type="button" id="nkcPickCreateBtn" class="nk-btn">新建并加入所选歌曲</button>',
      '        </details>',
      '        <div class="nkc-form-err" id="nkcPickErr" role="alert" hidden></div>',
      '      </div>',
      '      <footer class="nkc-modal-foot"><button type="button" class="nk-btn" data-pick-close="1">取消</button><button type="button" id="nkcPickConfirm" class="nk-btn primary">加入所选歌单</button></footer>',
      '    </section>',
      '  </div>',
      '</div>',
    ].join('\n');

    const $ = (id) => root.querySelector('#' + id);
    const els = {
      page: $('nkcPage'), body: $('nkcBody'), count: $('nkcCount'), hint: $('nkcFilterHint'), banner: $('nkcBanner'),
      chips: $('nkcChips'), search: $('nkcSearch'), searchWrap: $('nkcSearchWrap'), searchClear: $('nkcSearchClear'),
      cacheFilter: $('nkcCacheFilter'), sort: $('nkcSort'), sortDir: $('nkcSortDir'), viewGrid: $('nkcViewGrid'), viewList: $('nkcViewList'),
      statCount: $('nkcStatCount'), statDur: $('nkcStatDur'), statAlbums: $('nkcStatAlbums'), statArtists: $('nkcStatArtists'),
      playAll: $('btnPlaySaved'), queueAll: $('btnQueueSaved'), selectToggle: $('btnSavedSelect'), pickAll: $('btnSavedToPlaylist'), newPl: $('btnSavedNewPlaylist'),
      selBar: $('nkcSelBar'), selCount: $('nkcSelCount'), selSub: $('nkcSelSub'), selAll: $('nkcSelAll'), selClear: $('nkcSelClear'), selExit: $('nkcSelExit'), selAdd: $('nkcSelAdd'),
      clearSaved: $('btnClearSaved'), fromFav: $('btnSavedFromFav'), fromLocal: $('btnSavedFromLocal'), playHint: $('playSavedHint'),
      drawerLayer: $('nkcDrawerLayer'), drawer: $('nkcDrawer'), drawerBody: $('nkcDBody'), drawerPos: $('nkcDPos'), drawerClose: $('nkcDClose'), drawerScrim: $('nkcDrawerScrim'),
      pickLayer: $('nkcPickLayer'), pickTitle: $('nkcPickTitle'), pickSummary: $('nkcPickSummary'), pickScope: $('nkcPickScope'), pickList: $('nkcPickList'),
      pickNew: $('nkcPickNew'), pickNewName: $('nkcPickNewName'), pickNewNameErr: $('nkcPickNewNameErr'), pickSwatches: $('nkcPickSwatches'), pickCreate: $('nkcPickCreateBtn'), pickErr: $('nkcPickErr'), pickConfirm: $('nkcPickConfirm'),
    };
    const ctxMenu = () => window.__nekofmCtxMenu || null;

    let savedView = 'grid';
    try { const v = localStorage.getItem(VIEW_KEY); if (v === 'list' || v === 'grid') savedView = v; } catch { /* 存储被禁用就用默认 */ }

    const S = {
      raw: [], shown: [], byIdx: new Map(),
      query: '', source: 'all', cache: 'all', sort: 'saved', dir: 'asc', view: savedView,
      loading: false, loaded: false, error: '', seq: 0, banner: '',
      drawer: null, // { idx, lastFocus }
      selection: { on: false, ids: new Set() }, // 批量选择：保存后端原始序号 raw.idx，跨筛选保留
      pick: { open: false, mode: 'bulk', fixedSongs: [], scope: 'all', playlists: [], selected: new Set(), theme: SWATCHES[0], busy: false, lastFocus: null, err: '' },
      mutating: false,
    };

    /* ------------------------------------------------------------ 小工具 */
    function rawItem(idx) { const r = S.byIdx.get(Number(idx)); return r ? r.it : null; }
    function cacheBits(it) {
      const c = (it && (it.cache || it.cacheInfo)) || {};
      const a = c.audio || {};
      const l = c.lyrics || {};
      return { audio: !!a.cached, mb: Number(a.mb) || 0, lyrics: !!l.cached, lines: Number(l.lines) || 0 };
    }
    function hueOf(str) { let h = 0; const s = String(str || ''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360; }
    function artistSet(it) {
      const s = (it && it.song) || {};
      const out = new Set();
      if (Array.isArray(s.artists)) for (const a of s.artists) { const n = typeof a === 'string' ? a : (a && a.name); if (n && String(n).trim()) out.add(String(n).trim()); }
      const txt = String((it && it.artistText) || s.artistText || '');
      if (txt) txt.split(/\s*(?:\/|、|,|，|&|;|；)\s*|\s+(?:feat\.?|ft\.?|with)\s+/i).forEach((x) => { const n = x.trim(); if (n) out.add(n); });
      if (!out.size) { const a = K.artistsOf(s); if (a && a !== '未知歌手') out.add(a); }
      return out;
    }
    function haystack(it) {
      const s = it.song || {};
      const arr = Array.isArray(s.artists) ? s.artists.map((a) => (typeof a === 'string' ? a : (a && a.name) || '')) : [];
      return [it.name, s.name, s.title, it.artistText, s.artistText, K.artistsOf(s), K.albumOf(s), it.uname, s.uname, arr.join(' ')].join('\n').toLowerCase();
    }
    function queryTokens() { return S.query.trim().toLowerCase().split(/\s+/).filter(Boolean); }
    function passQuery(it, toks) {
      if (!toks || !toks.length) return true;
      const hay = it._hay || (it._hay = haystack(it));
      return toks.every((t) => hay.indexOf(t) >= 0);
    }
    function passCache(it) {
      if (S.cache === 'all') return true;
      const c = cacheBits(it);
      if (S.cache === 'audio') return c.audio;
      if (S.cache === 'lyrics') return c.lyrics;
      if (S.cache === 'any') return c.audio || c.lyrics;
      if (S.cache === 'none') return !c.audio && !c.lyrics;
      return true;
    }
    function passSource(it) { return S.source === 'all' || K.sourceKey(it) === S.source; }
    /** 过滤 + 排序。relax 用来算「放宽某一条件可恢复多少首」。 */
    function compute(relax) {
      const r = relax || {};
      const toks = (r.query !== undefined ? r.query : S.query).trim().toLowerCase().split(/\s+/).filter(Boolean);
      const src = r.source !== undefined ? r.source : S.source;
      const cache = r.cache !== undefined ? r.cache : S.cache;
      const keep = [];
      for (const raw of S.raw) {
        const it = raw.it;
        if (src !== 'all' && K.sourceKey(it) !== src) continue;
        if (!passQuery(it, toks)) continue;
        if (cache !== 'all') {
          const c = cacheBits(it);
          const ok = cache === 'audio' ? c.audio : cache === 'lyrics' ? c.lyrics : cache === 'any' ? (c.audio || c.lyrics) : (!c.audio && !c.lyrics);
          if (!ok) continue;
        }
        keep.push(raw);
      }
      const dir = S.dir === 'desc' ? -1 : 1;
      const keyOf = (it) => {
        const s = it.song || {};
        if (S.sort === 'name') return K.songTitle(s);
        if (S.sort === 'artist') return K.artistsOf(s);
        if (S.sort === 'album') return K.albumOf(s);
        return '';
      };
      keep.sort((a, b) => {
        let d = 0;
        if (S.sort === 'saved') d = 0;
        else if (S.sort === 'duration') { d = (Number((a.it.song || {}).duration) || 0) - (Number((b.it.song || {}).duration) || 0); }
        else d = CMP(keyOf(a.it), keyOf(b.it));
        if (S.sort === 'saved') { if (dir < 0) d = b.idx - a.idx; }
        else d *= dir;
        return d || (a.idx - b.idx);
      });
      return keep;
    }
    function statsOf(raw) {
      let total = 0; const albums = new Set(); const artists = new Set();
      for (const r of raw) {
        const s = r.it.song || {};
        total += Number(s.duration) || 0;
        const al = K.albumOf(s); if (al) albums.add(al);
        for (const a of artistSet(r.it)) artists.add(a);
      }
      return { count: raw.length, total, albums: albums.size, artists: artists.size };
    }
    function setText(el, text) { if (el) el.textContent = String(text == null ? '' : text); }
    function h(tag, cls, text) {
      const d = document.createElement(tag);
      if (cls) d.className = cls;
      if (text !== undefined && text !== null) d.textContent = String(text);
      return d;
    }
    function sourceBadge(it, extraCls) {
      const info = K.sourceInfo(it);
      return '<span class="nkc-srcbadge nk-src-' + K.esc(info.key) + (extraCls ? ' ' + extraCls : '') + '" style="--tone:' + K.esc(info.tone) + '"><i></i>' + K.esc(info.label) + '</span>';
    }
    function cacheFlagHtml(it) {
      const c = cacheBits(it);
      const cls = c.audio ? 'cached' : (c.lyrics ? 'lyrics' : 'none');
      const txt = c.audio ? '已缓存' : (c.lyrics ? '仅歌词' : '未缓存');
      const title = (c.audio ? '音频已缓存 ' + c.mb + ' MB' : '音频未缓存') + (c.lyrics ? ' · 歌词 ' + c.lines + ' 行' : ' · 歌词未缓存');
      return '<span class="nkc-cacheflag ' + cls + '" title="' + K.esc(title) + '">' + txt + '</span>';
    }
    function coverInner(it, large) {
      const s = it.song || {};
      const src = K.safeCover(s.cover || it.cover);
      const info = K.sourceInfo(it);
      const title = K.songTitle(s);
      const toneStyle = '--h:' + hueOf(title + '|' + K.artistsOf(s)) + ';--tone:' + K.esc(info.tone);
      return '<span class="nkc-cover' + (large ? ' large' : '') + ' nk-src-' + K.esc(info.key) + '" style="' + toneStyle + '">'
        + '<b class="nkc-cover-fb" aria-hidden="true">' + K.esc(K.firstChar(title)) + '</b>'
        + (src ? '<img src="' + K.esc(src) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '')
        + '</span>';
    }

    /* ------------------------------------------------------------ 渲染 */
    function renderChips() {
      const counts = { all: S.raw.length };
      for (const k of K.SOURCE_ORDER) counts[k] = 0;
      for (const r of S.raw) { const k = K.sourceKey(r.it); counts[k] = (counts[k] || 0) + 1; }
      const defs = [{ key: 'all', label: '全部来源', tone: '' }].concat(K.SOURCE_ORDER.map((k) => ({ key: k, label: K.SOURCES[k].label, tone: K.SOURCES[k].tone })));
      els.chips.innerHTML = defs.map((d) => {
        const n = counts[d.key] || 0;
        const dot = d.tone ? '<span class="nkc-chip-dot" style="--tone:' + d.tone + '"></span>' : '';
        return '<button type="button" class="nk-chip" data-source="' + d.key + '" aria-pressed="' + (S.source === d.key ? 'true' : 'false') + '">' + dot + K.esc(d.label) + ' <span class="n">' + n + '</span></button>';
      }).join('');
    }
    function setViewButtons() {
      els.viewGrid.setAttribute('aria-pressed', S.view === 'grid' ? 'true' : 'false');
      els.viewList.setAttribute('aria-pressed', S.view === 'list' ? 'true' : 'false');
    }
    function skeletonHtml() {
      let cards = '';
      for (let i = 0; i < 10; i++) cards += '<div class="nkc-skel-card"><div class="nkc-skel nkc-skel-cover"></div><div class="nkc-skel nkc-skel-line w70"></div><div class="nkc-skel nkc-skel-line w45"></div></div>';
      return '<div class="nkc-skel-grid" aria-label="正在加载">' + cards + '</div>';
    }
    function selectionLabel(it, selected) {
      const s = (it && it.song) || {};
      return (selected ? '已选：' : '未选：') + K.songTitle(s) + ' — ' + K.artistsOf(s) + '，按回车' + (selected ? '取消选择' : '选择');
    }
    function renderBody() {
      const raw = S.raw;
      els.page.dataset.loading = S.loading ? '1' : '0';
      // 横幅（刷新失败但已有旧数据可看）
      if (S.banner) { els.banner.hidden = false; els.banner.innerHTML = K.esc(S.banner) + ' <button type="button" class="nk-btn small" data-act="retry">重试</button>'; }
      else { els.banner.hidden = true; els.banner.textContent = ''; }

      if (!S.loaded && S.loading) {
        els.body.className = 'nkc-body is-loading';
        els.body.innerHTML = skeletonHtml();
        setText(els.count, '正在读取已收录曲目…');
        return;
      }
      if (!S.loaded && S.error) {
        els.body.className = 'nkc-body';
        els.body.innerHTML = '<div class="nkc-state nkc-state-error" role="alert"><div class="nkc-state-glyph">!</div><h3>没能读取已收录曲目</h3><p>' + K.esc(S.error) + '</p><div class="nkc-state-actions"><button type="button" class="nk-btn primary" data-act="retry">重试</button></div></div>';
        setText(els.count, '加载失败');
        return;
      }
      if (!raw.length) {
        els.body.className = 'nkc-body';
        els.body.innerHTML = '<div class="nkc-state nkc-state-empty"><div class="nkc-state-glyph">♪</div><h3>收录夹还是空的</h3>'
          + '<p>在「曲库」里把喜欢的歌保存到已收录曲目，或从收藏、本地曲库整批补充；也可以先新建一个歌单，再从已收录里挑选。</p>'
          + '<div class="nkc-state-actions"><button type="button" class="nk-btn primary" data-act="goto-library">去曲库看看</button><button type="button" class="nk-btn" data-act="goto-import">导入网易云歌单</button><button type="button" class="nk-btn" data-act="goto-playlists">打开歌单</button></div></div>';
        return;
      }
      if (!S.shown.length) {
        els.body.className = 'nkc-body';
        const toks = queryTokens();
        const fixes = [];
        if (toks.length) {
          const n = compute({ query: '' }).length;
          fixes.push({ label: '清除搜索词「' + K.esc(S.query.trim()) + '」', n, act: 'relax-query' });
        }
        if (S.source !== 'all') {
          const n = compute({ source: 'all' }).length;
          fixes.push({ label: '切到全部来源', n, act: 'relax-source' });
        }
        if (S.cache !== 'all') {
          const n = compute({ cache: 'all' }).length;
          fixes.push({ label: '不限缓存状态', n, act: 'relax-cache' });
        }
        const conds = [];
        if (toks.length) conds.push('搜索「' + K.esc(S.query.trim()) + '」');
        if (S.source !== 'all') conds.push('来源：' + K.esc((K.SOURCES[S.source] || {}).label || S.source));
        if (S.cache !== 'all') conds.push('缓存：' + K.esc(els.cacheFilter.options[els.cacheFilter.selectedIndex].text));
        els.body.innerHTML = '<div class="nkc-state nkc-state-nofilter"><div class="nkc-state-glyph">⌕</div><h3>没有符合条件的曲目</h3>'
          + '<p>当前条件：<span class="nkc-cond">' + conds.join(' · ') + '</span>，在全部 ' + raw.length + ' 首里找不到匹配。</p>'
          + '<div class="nkc-fixes">' + fixes.map((f) => '<button type="button" class="nk-fix" data-act="' + f.act + '">' + f.label + ' <b>可恢复 ' + f.n + ' 首</b></button>').join('') + '</div>'
          + '<button type="button" class="nkc-allreset" data-act="relax-all">重置全部筛选条件</button></div>';
        return;
      }
      const selecting = S.selection.on;
      if (S.view === 'list') {
        let html = '<div class="nkc-list" role="list" aria-label="已收录曲目列表">'
          + '<div class="nkc-lhead" aria-hidden="true"><span>' + (selecting ? '选' : '#') + '</span><span></span><span>标题</span><span>歌手</span><span>专辑</span><span>来源</span><span>缓存</span><span class="r">时长</span><span class="r">' + (selecting ? '勾选' : '操作') + '</span></div>';
        S.shown.forEach((idx0, i) => {
          const raw = S.byIdx.get(idx0); if (!raw) return;
          const it = raw.it; const s = it.song || {};
          const cur = S.drawer && S.drawer.idx === raw.idx;
          const isSelected = selecting && S.selection.ids.has(raw.idx);
          const rowLabel = selecting ? selectionLabel(it, isSelected) : ('第 ' + (i + 1) + ' 首，' + K.songTitle(s) + '，' + K.artistsOf(s) + '，按回车查看详情');
          // role=listitem + 整行可聚焦：行内不再嵌套 <button>（嵌套交互控件不合 ARIA），「详情」只是视觉提示。
          html += '<div class="nkc-lrow' + (cur ? ' current' : '') + (isSelected ? ' is-selected' : '') + '" role="listitem" tabindex="0" data-idx="' + raw.idx + '"' + (cur ? ' aria-current="true"' : '') + (selecting ? '' : ' aria-haspopup="dialog"') + ' aria-label="' + K.esc(rowLabel) + '">'
            + (selecting ? '<span class="nkc-selmark" aria-hidden="true">✓</span>' : '<span class="nkc-lno">' + String(i + 1).padStart(2, '0') + '</span>')
            + '<span class="nkc-lthumb">' + coverInner(it, false) + '</span>'
            + '<span class="nkc-ltitle" title="' + K.esc(K.songTitle(s)) + '">' + K.esc(K.songTitle(s)) + '</span>'
            + '<span class="nkc-lartist" title="' + K.esc(K.artistsOf(s)) + '">' + K.esc(K.artistsOf(s)) + '</span>'
            + '<span class="nkc-lalbum" title="' + K.esc(K.albumOf(s) || '未知专辑') + '">' + K.esc(K.albumOf(s) || '—') + '</span>'
            + '<span class="nkc-lsrc">' + sourceBadge(it) + '</span>'
            + '<span class="nkc-lcache">' + cacheFlagHtml(it) + '</span>'
            + '<span class="nkc-ldur">' + K.esc(K.fmtDur(s.duration)) + '</span>'
            + '<span class="nkc-lact" aria-hidden="true"><span class="nkc-detail-btn">' + (selecting ? (isSelected ? '已选' : '选择') : '详情') + '</span></span>'
            + '</div>';
        });
        html += '</div>';
        els.body.className = 'nkc-body view-list';
        els.body.innerHTML = html;
      } else {
        let html = '<div class="nkc-grid" role="list" aria-label="已收录曲目网格">';
        S.shown.forEach((idx0) => {
          const raw = S.byIdx.get(idx0); if (!raw) return;
          const it = raw.it; const s = it.song || {};
          const cur = S.drawer && S.drawer.idx === raw.idx;
          const isSelected = selecting && S.selection.ids.has(raw.idx);
          const info = K.sourceInfo(it);
          const cardLabel = selecting ? selectionLabel(it, isSelected) : (K.songTitle(s) + ' — ' + K.artistsOf(s) + '，查看详情');
          html += '<button type="button" role="listitem" class="nkc-card nk-src-' + K.esc(info.key) + (cur ? ' current' : '') + (isSelected ? ' is-selected' : '') + '" data-idx="' + raw.idx + '"' + (cur ? ' aria-current="true"' : '') + (selecting ? '' : ' aria-haspopup="dialog"') + ' aria-label="' + K.esc(cardLabel) + '">'
            + coverInner(it, false)
            + (selecting ? '<span class="nkc-selmark" aria-hidden="true">✓</span>' : '')
            + '<span class="nkc-badge-src">' + sourceBadge(it) + '</span>'
            + '<span class="nkc-badge-cache">' + cacheFlagHtml(it) + '</span>'
            + '<span class="nkc-badge-dur">' + K.esc(K.fmtDur(s.duration)) + '</span>'
            + '<span class="nkc-c-title">' + K.esc(K.songTitle(s)) + '</span>'
            + '<span class="nkc-c-artist">' + K.esc(K.artistsOf(s)) + '</span>'
            + '<span class="nkc-c-album">' + K.esc(K.albumOf(s) || '未知专辑') + '</span>'
            + '</button>';
        });
        html += '</div>';
        els.body.className = 'nkc-body view-grid';
        els.body.innerHTML = html;
      }
    }
    /* ------------------------------------------------------------ 批量选择
       选择集合保存后端原始序号 raw.idx：切搜索/来源/排序/视图都不丢，刷新时只剔除已不存在的曲目。
       点选只更新被点的那张卡和操作条，不重绘整个列表。 */
    function syncSelectionUI() {
      const on = S.selection.on;
      const ids = S.selection.ids;
      els.page.classList.toggle('is-selecting', on);
      els.selectToggle.disabled = !S.loaded || !S.raw.length;
      els.selectToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      els.selectToggle.innerHTML = on ? '<span aria-hidden="true">✓</span> 完成选择' : '<span aria-hidden="true">☑</span> 批量选择';
      els.selBar.hidden = !on;
      if (!on) return;
      const total = ids.size;
      const shownSelected = S.shown.reduce((n, idx) => n + (ids.has(idx) ? 1 : 0), 0);
      setText(els.selCount, '已选 ' + total + ' 首');
      let sub = '点选下方曲目，可跨筛选累计选择';
      if (total && shownSelected === 0) sub = '所选曲目当前都不在筛选结果中';
      else if (total && shownSelected < total) sub = '当前筛选可见其中 ' + shownSelected + ' 首';
      else if (total) sub = '再点一次可取消选择当前曲目';
      setText(els.selSub, sub);
      const allShown = S.shown.length > 0 && shownSelected === S.shown.length;
      els.selAll.disabled = !S.shown.length;
      els.selAll.textContent = allShown ? '取消全选当前' : '全选当前';
      els.selAll.title = (allShown ? '取消选择' : '选择') + '当前筛选结果中的 ' + S.shown.length + ' 首';
      els.selClear.disabled = total === 0;
      els.selExit.disabled = false;
      els.selAdd.disabled = total === 0;
      els.selAdd.textContent = total ? '加入歌单（' + total + ' 首）…' : '加入歌单…';
    }
    function paintSelectionRow(row, selected) {
      if (!row) return;
      const raw = S.byIdx.get(Number(row.dataset.idx));
      if (!raw) return;
      row.classList.toggle('is-selected', selected);
      row.setAttribute('aria-label', selectionLabel(raw.it, selected));
    }
    function setSelectionMode(on) {
      on = !!on;
      if (on && (!S.loaded || !S.raw.length)) return;
      if (!on) S.selection.ids.clear();
      // 进入批量选择时收起详情，避免抽屉遮住网格；离开时会话内不再保留任何勾选。
      if (on && S.drawer) closeDrawer(false);
      S.selection.on = on;
      renderBody();
      syncSelectionUI();
      try { els.selectToggle.focus({ preventScroll: true }); } catch { /* */ }
    }
    function toggleSelect(idx) {
      if (!S.selection.on) return;
      idx = Number(idx);
      if (!S.byIdx.has(idx)) return;
      const selected = !S.selection.ids.has(idx);
      if (selected) S.selection.ids.add(idx); else S.selection.ids.delete(idx);
      const row = els.body.querySelector('[data-idx="' + idx + '"]');
      paintSelectionRow(row, selected);
      syncSelectionUI();
    }
    function toggleSelectAllShown() {
      if (!S.selection.on) return;
      const ids = S.selection.ids;
      const allShown = S.shown.length > 0 && S.shown.every((idx) => ids.has(idx));
      S.shown.forEach((idx) => { if (allShown) ids.delete(idx); else ids.add(idx); });
      els.body.querySelectorAll('[data-idx]').forEach((row) => paintSelectionRow(row, ids.has(Number(row.dataset.idx))));
      syncSelectionUI();
    }
    function clearSelection() {
      if (!S.selection.on || !S.selection.ids.size) return;
      S.selection.ids.clear();
      els.body.querySelectorAll('[data-idx].is-selected').forEach((row) => paintSelectionRow(row, false));
      syncSelectionUI();
    }
    function selectedSongs() {
      return Array.from(S.selection.ids).sort((a, b) => a - b).map((idx) => rawItem(idx)).filter(Boolean).map((it) => it.song).filter(Boolean);
    }
    function openSelectedPicker() {
      if (!S.selection.on || !S.selection.ids.size) { toast(false, '请先勾选要加入歌单的曲目'); return; }
      const songs = selectedSongs();
      if (!songs.length) { toast(false, '所选曲目已不在收录夹里，请重新选择'); return; }
      openPicker({ mode: 'selected', songs });
    }
    function render() {
      S.byIdx = new Map(S.raw.map((r) => [r.idx, r]));
      // 刷新可能移除了曲目：把已经不存在的原始序号从选择集合里剔掉。
      if (S.selection.ids.size) {
        const valid = new Set(S.raw.map((r) => r.idx));
        for (const idx of Array.from(S.selection.ids)) if (!valid.has(idx)) S.selection.ids.delete(idx);
      }
      if (S.selection.on && (!S.loaded || !S.raw.length)) S.selection.on = false;
      // 过滤/排序变化后，失效的缓存 haystack 无需保留（raw 对象每次 refresh 重建）
      S.shown = compute().map((r) => r.idx);
      const st = statsOf(S.raw);
      setText(els.statCount, String(st.count));
      setText(els.statDur, st.total ? K.fmtLong(st.total) : '—');
      setText(els.statAlbums, String(st.albums));
      setText(els.statArtists, String(st.artists));
      els.statDur.title = st.total ? K.fmtDur(st.total) + '（' + st.total + ' 秒）' : '';
      renderChips();
      setViewButtons();
      els.sortDir.disabled = S.sort === 'saved';
      els.sortDir.textContent = S.dir === 'desc' ? '↓' : '↑';
      els.sortDir.title = S.sort === 'saved' ? '收录顺序按索引排列' : (S.dir === 'desc' ? '当前降序，点击切换升序' : '当前升序，点击切换降序');
      els.searchWrap.classList.toggle('has-q', !!S.query.trim());
      els.searchClear.hidden = !S.query.trim();
      const nShown = S.raw.length ? S.shown.length : 0;
      setText(els.count, S.loaded && !S.error ? ('显示 ' + nShown + ' / ' + S.raw.length + ' 首') : (S.error ? '加载失败' : '正在读取已收录曲目…'));
      const active = [];
      const toks = queryTokens();
      if (toks.length) active.push('搜索 ' + toks.length + ' 个关键词');
      if (S.source !== 'all') active.push('来源 ' + ((K.SOURCES[S.source] || {}).label || S.source));
      if (S.cache !== 'all') active.push('缓存 ' + els.cacheFilter.options[els.cacheFilter.selectedIndex].text);
      if (S.sort !== 'saved') active.push('按' + els.sort.options[els.sort.selectedIndex].text + (S.dir === 'desc' ? '降序' : '升序'));
      setText(els.hint, active.length ? active.join(' · ') : '按收录顺序排列');
      const playing = S.drawer ? S.drawer.idx : null;
      renderBody();
      syncSelectionUI();
      if (playing !== null) highlightCurrent();
      if (S.drawer) renderDrawer();
    }
    function highlightCurrent() {
      els.body.querySelectorAll('[data-idx].current').forEach((n) => { if (!S.drawer || Number(n.dataset.idx) !== S.drawer.idx) { n.classList.remove('current'); n.removeAttribute('aria-current'); } });
      if (!S.drawer) return;
      const cur = els.body.querySelector('[data-idx="' + S.drawer.idx + '"]');
      if (cur) { cur.classList.add('current'); cur.setAttribute('aria-current', 'true'); }
    }

    /* ------------------------------------------------------------ 数据刷新 */
    async function refresh(showLoading) {
      const seq = ++S.seq;
      S.loading = true;
      if (showLoading || !S.loaded) render();
      const r = await K.call({ action: 'listSaved' });
      if (seq !== S.seq) return r;
      S.loading = false;
      if (!r || r.ok === false) {
        const msg = (r && r.msg) || '未知错误';
        S.error = msg;
        if (!S.loaded) { S.raw = []; }
        else { S.banner = '刷新已收录曲目失败：' + msg; }
        render();
        return r;
      }
      const items = Array.isArray(r.items) ? r.items : [];
      S.raw = K.withRawIndex(items).map(({ it, idx }) => ({ it, idx }));
      S.loaded = true; S.error = ''; S.banner = '';
      render();
      if (S.drawer && !rawItem(S.drawer.idx)) { closeDrawer(false); }
      return r;
    }

    /* ------------------------------------------------------------ 抽屉 */
    function fitLayer() {
      const head = document.querySelector('header');
      const bar = document.getElementById('playerBar');
      const top = head ? Math.max(0, Math.round(head.getBoundingClientRect().bottom)) : 0;
      const bottom = bar ? Math.max(0, Math.round(window.innerHeight - bar.getBoundingClientRect().top)) : 0;
      els.drawerLayer.style.top = top + 'px';
      els.drawerLayer.style.bottom = bottom + 'px';
    }
    function openDrawer(idx, trigger) {
      const it = rawItem(idx);
      if (!it) { toast(false, '这首已经不在收录夹里了'); return; }
      S.drawer = { idx: Number(idx), lastFocus: trigger || document.activeElement };
      fitLayer();
      els.drawerLayer.hidden = false;
      // 强制 reflow 让滑入过渡生效
      void els.drawerLayer.offsetWidth;
      els.drawerLayer.classList.add('open');
      renderDrawer();
      highlightCurrent();
      try { els.drawer.focus({ preventScroll: true }); } catch { els.drawer.focus(); }
    }
    function closeDrawer(restoreFocus = true) {
      const d = S.drawer;
      if (!d) return;
      S.drawer = null;
      els.drawerLayer.classList.remove('open');
      els.drawerLayer.hidden = true;
      els.drawerBody.textContent = '';
      highlightCurrent();
      if (restoreFocus) {
        let f = d.lastFocus;
        if (!f || !f.isConnected) f = els.body.querySelector('[data-idx="' + d.idx + '"]');
        if (f && f.isConnected && f.focus) { try { f.focus({ preventScroll: true }); } catch { f.focus(); } }
        else { try { els.search.focus({ preventScroll: true }); } catch { /* */ } }
      }
    }
    function drow(k, v, mono) {
      const r = h('div', 'nkc-drow');
      r.appendChild(h('span', 'k', k));
      r.appendChild(h('span', 'v' + (mono ? ' mono' : ''), v));
      return r;
    }
    function daction(label, act, cls) {
      const b = h('button', 'nk-btn' + (cls ? ' ' + cls : ''), label);
      b.type = 'button';
      b.dataset.act = act;
      return b;
    }
    /* 本地曲（source='local'）在已收录详情里展示后端 localList/localSearch 带回的标签与音频信息。
       缺字段就写「—」/「未记录」，不替后端补值；旧收录快照没有这些字段时给出说明。 */
    const LOCAL_FIELD_NAMES = {
      title: '标题', artist: '歌手', album: '专辑', albumArtist: '专辑艺人', genre: '流派',
      year: '年份', track: '曲目号', disc: '碟号', composer: '作曲', comment: '备注',
    };
    function localFieldName(k) { return LOCAL_FIELD_NAMES[k] || k; }
    function localOriginName(v) {
      return v === 'tags' ? '标签' : v === 'filename' ? '文件名回退' : v === 'fallback' ? '回退值' : v === 'missing' ? '缺失' : (v == null ? '' : String(v));
    }
    function appendLocalMeta(frag, s) {
      frag.appendChild(h('div', 'nkc-dsec-title', '本地标签'));
      const txt = (v) => (v === 0 || v == null ? '' : String(v).trim());
      const lm = h('div', 'nkc-dmeta nkc-dlocal');
      lm.appendChild(drow('专辑艺人', txt(s.albumArtist) || '—'));
      lm.appendChild(drow('流派', txt(s.genre) || '—'));
      lm.appendChild(drow('年份', txt(s.year) || '—'));
      lm.appendChild(drow('曲目号 / 碟号', (txt(s.track) || '—') + ' / ' + (txt(s.disc) || '—')));
      lm.appendChild(drow('作曲', txt(s.composer) || '—'));
      lm.appendChild(drow('备注', txt(s.comment) || '—'));
      frag.appendChild(lm);
      frag.appendChild(h('div', 'nkc-dsec-title', '音频信息'));
      const au = h('div', 'nkc-dmeta nkc-dlocal');
      au.appendChild(drow('编码', txt(s.codec) ? String(s.codec).toUpperCase() : '—'));
      au.appendChild(drow('码率', s.bitrate ? Math.round(Number(s.bitrate) / 1000) + ' kbps' : '—'));
      au.appendChild(drow('采样率', s.sampleRate ? (Number(s.sampleRate) / 1000).toFixed(1).replace(/\.0$/, '') + ' kHz' : '—'));
      au.appendChild(drow('声道', s.channels ? s.channels + ' 声道' : '—'));
      au.appendChild(drow('内嵌封面', s.hasEmbeddedCover ? '有（音频内嵌，后端提供封面地址）' : '无'));
      const miss = Array.isArray(s.missingFields) ? s.missingFields : null;
      au.appendChild(drow('标签缺失', miss ? (miss.length ? miss.map(localFieldName).join('、') : '无') : '未记录'));
      const ms = (s.metaSource && typeof s.metaSource === 'object') ? s.metaSource : {};
      const bits = ['title', 'artist', 'album'].filter((k) => ms[k]).map((k) => localFieldName(k) + '：' + localOriginName(ms[k]));
      au.appendChild(drow('标签来源', bits.length ? bits.join(' / ') : '未记录'));
      frag.appendChild(au);
      if (!s.metaSource && !miss) {
        frag.appendChild(h('p', 'nkc-dnote', '这条收录记录是旧快照，没有保存本地标签信息；最新读到的标签可在「曲库 → 本地音乐」查看。'));
      }
    }
    function renderDrawer() {
      if (!S.drawer) return;
      const it = rawItem(S.drawer.idx);
      if (!it) return;
      const s = it.song || {};
      const title = K.songTitle(s);
      const artist = K.artistsOf(s);
      const album = K.albumOf(s);
      const info = K.sourceInfo(it);
      const c = cacheBits(it);
      const shownPos = S.shown.indexOf(S.drawer.idx);
      els.drawerPos.textContent = '收录 #' + String(S.drawer.idx).padStart(3, '0') + (shownPos >= 0 ? ' · 当前结果 ' + (shownPos + 1) + ' / ' + S.shown.length : ' · 不在当前筛选结果中');
      els.drawer.dataset.source = info.key;
      const frag = document.createDocumentFragment();
      const hero = h('div', 'nkc-dhero');
      const coverWrap = document.createElement('div');
      coverWrap.innerHTML = coverInner(it, true);
      hero.appendChild(coverWrap.firstElementChild);
      const ttl = h('h3', 'nkc-dtitle', title); ttl.id = 'nkcDTitle'; hero.appendChild(ttl);
      hero.appendChild(h('div', 'nkc-dartist', artist));
      hero.appendChild(h('div', 'nkc-dalbum', album || '未知专辑'));
      const tags = h('div', 'nkc-dtags');
      const badge = document.createElement('span');
      badge.innerHTML = sourceBadge(it);
      tags.appendChild(badge.firstElementChild);
      tags.appendChild(h('span', 'nkc-tag ' + (c.audio ? 'on' : ''), c.audio ? '音频 ' + c.mb + ' MB' : '音频未缓存'));
      tags.appendChild(h('span', 'nkc-tag ' + (c.lyrics ? 'on' : ''), c.lyrics ? '歌词 ' + c.lines + ' 行' : '歌词未缓存'));
      hero.appendChild(tags);
      frag.appendChild(hero);
      frag.appendChild(h('div', 'nkc-dsec-title', '曲目资料'));
      const meta = h('div', 'nkc-dmeta');
      meta.appendChild(drow('收录序号', '#' + S.drawer.idx, true));
      meta.appendChild(drow('歌手 / 演出者', artist));
      meta.appendChild(drow('专辑', album || '—'));
      meta.appendChild(drow('时长', K.fmtDur(s.duration), true));
      meta.appendChild(drow('来源', info.label));
      meta.appendChild(drow('贡献者', it.uname || s.uname || '—'));
      meta.appendChild(drow('缓存 · 音频', c.audio ? '已缓存 · ' + c.mb + ' MB' : '未缓存'));
      meta.appendChild(drow('缓存 · 歌词', c.lyrics ? '已缓存 · ' + c.lines + ' 行' : '未缓存'));
      frag.appendChild(meta);
      if (K.sourceKey(it) === 'local' || info.key === 'local' || s.source === 'local') appendLocalMeta(frag, s);
      frag.appendChild(h('div', 'nkc-dsec-title', '单曲操作'));
      const acts = h('div', 'nkc-dactions');
      const play = daction('▶ 从这首开始播放', 'playFrom', 'primary full');
      play.id = 'nkcDPlay';
      acts.appendChild(play);
      const cacheBtn = daction(c.audio && c.lyrics ? '重新缓存音频与歌词' : '缓存音频与歌词', 'cache');
      cacheBtn.id = 'nkcDCache';
      acts.appendChild(cacheBtn);
      const lyricBtn = daction('手动配词…', 'pickLyric');
      lyricBtn.id = 'nkcDPickLyric';
      acts.appendChild(lyricBtn);
      const plBtn = daction('保存到歌单…', 'addPlaylist');
      plBtn.id = 'nkcDAddPlaylist';
      acts.appendChild(plBtn);
      const rmBtn = daction('移出已收录', 'remove', 'danger full');
      rmBtn.id = 'nkcDRemove';
      acts.appendChild(rmBtn);
      frag.appendChild(acts);
      frag.appendChild(h('p', 'nkc-dnote', '按 J / K 或 ↑ / ↓ 在当前结果中切换相邻曲目 · Esc 关闭 · 移出已收录只会把它从收录夹移除，不影响任何歌单里的曲目'));
      els.drawerBody.replaceChildren(frag);
    }
    function navigateDrawer(delta) {
      if (!S.drawer) return;
      const list = S.shown;
      if (!list.length) return;
      let pos = list.indexOf(S.drawer.idx);
      let next;
      if (pos < 0) next = delta > 0 ? list[0] : list[list.length - 1];
      else { const np = pos + delta; if (np < 0 || np >= list.length) return; next = list[np]; }
      S.drawer.idx = next;
      renderDrawer();
      highlightCurrent();
      try { els.drawer.focus({ preventScroll: true }); } catch { /* */ }
      const card = els.body.querySelector('[data-idx="' + next + '"]');
      if (card && card.scrollIntoView) { try { card.scrollIntoView({ block: 'nearest' }); } catch { /* */ } }
    }
    function isTypingTarget(t) { return t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable); }
    function trapTab(e, container) {
      const f = Array.from(container.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')).filter((n) => n.offsetParent !== null || n === document.activeElement);
      if (!f.length) { e.preventDefault(); return; }
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey) { if (document.activeElement === first || !container.contains(document.activeElement)) { e.preventDefault(); last.focus(); } }
      else if (document.activeElement === last || !container.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    }
    function onDrawerKey(e) {
      if (!S.drawer || els.drawerLayer.hidden) return;
      if (S.pick.open) return; // 加入歌单弹窗在上层，键盘交给它
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeDrawer(true); return; }
      if (e.key === 'Tab') { trapTab(e, els.drawerLayer); return; }
      if (e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'J') { e.preventDefault(); e.stopPropagation(); navigateDrawer(1); }
      else if (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'K') { e.preventDefault(); e.stopPropagation(); navigateDrawer(-1); }
    }
    document.addEventListener('keydown', onDrawerKey, true);
    window.addEventListener('resize', () => { if (S.drawer) fitLayer(); });
    els.drawerClose.addEventListener('click', () => closeDrawer(true));
    els.drawerScrim.addEventListener('click', () => closeDrawer(true));

    /* ------------------------------------------------------------ 单曲/批量操作 */
    async function playFrom(idx) {
      const it = rawItem(idx); if (!it) return;
      const btn = (S.drawer && S.drawer.idx === Number(idx)) ? document.getElementById('nkcDPlay') : null;
      if (btn) { btn.disabled = true; btn.textContent = '正在开始播放…'; }
      const r = await K.call({ action: 'playSaved', from: Number(idx) });
      if (btn) { btn.disabled = false; btn.textContent = '▶ 从这首开始播放'; }
      if (r && r.ok !== false) toast(true, r.msg || ('从《' + K.songTitle(it.song) + '》开始播放'));
      else toast(false, (r && r.msg) || '播放失败');
    }
    function cacheSummary(r) {
      const a = (r && r.audio) || {}; const l = (r && r.lyrics) || {};
      const parts = [];
      let anyOk = false;
      if (a.ok) { anyOk = true; parts.push(a.skipped ? '音频已有缓存' : ('音频已缓存' + (a.size ? ' ' + (Number(a.size) / 1048576).toFixed(1) + ' MB' : ''))); }
      else parts.push(a.na ? '这首没有可缓存的音频' : ('音频缓存失败' + (a.msg ? '：' + a.msg : '')));
      if (l.ok) { anyOk = true; parts.push(l.skipped ? '歌词已有缓存' : ('歌词已缓存' + (l.lines ? ' ' + l.lines + ' 行' : ''))); }
      else parts.push(l.na ? '没有可用歌词' : ('歌词缓存失败' + (l.msg ? '：' + l.msg : '')));
      const ok = r && r.ok !== false ? anyOk : false;
      return { ok, msg: (parts.length ? parts.join(' · ') : ((r && r.msg) || (ok ? '缓存完成' : '缓存失败'))) };
    }
    async function cacheItem(idx, btn) {
      const it = rawItem(idx); if (!it) return;
      if (btn) { btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = '缓存中…'; }
      const r = await K.call({ action: 'cacheSongFetch', song: it.song });
      const sum = cacheSummary(r);
      toast(sum.ok, sum.msg);
      await refresh(false);
      // refresh 之后按钮已重建，无需还原
    }
    function pickLyricFor(idx) {
      const it = rawItem(idx); if (!it) return;
      if (typeof window.__nekofmPickLyricFile === 'function') {
        try { window.__nekofmPickLyricFile({ song: it.song, name: K.songTitle(it.song), bvid: (it.song || {}).bvid }); }
        catch (e) { toast(false, '打开配词入口失败：' + ((e && e.message) || e)); }
      } else toast(false, '配词入口尚未就绪，请稍后再试');
    }
    async function removeItem(idx) {
      const it = rawItem(idx); if (!it) return;
      const title = K.songTitle(it.song);
      const wasOpen = S.drawer && S.drawer.idx === Number(idx);
      const list = S.shown.slice();
      const pos = list.indexOf(Number(idx));
      const neighbor = pos >= 0 ? (list[pos + 1] !== undefined ? list[pos + 1] : (list[pos - 1] !== undefined ? list[pos - 1] : null)) : null;
      const r = await K.call({ action: 'savedRemove', index: Number(idx) });
      if (!r || r.ok === false) { toast(false, (r && r.msg) || '移出失败'); return; }
      toast(true, '已把《' + title + '》移出已收录');
      // 若详情正开着：先让抽屉指向相邻曲目（没有相邻曲目则保留旧 idx，refresh 发现它不在了会关闭抽屉）
      if (wasOpen && neighbor !== null && rawItem(neighbor)) S.drawer.idx = neighbor;
      await refresh(false);
      if (wasOpen) {
        if (S.drawer) { renderDrawer(); highlightCurrent(); }
        else { try { els.search.focus({ preventScroll: true }); } catch { /* */ } }
      }
    }
    async function pullSource(kind, label) {
      const r = await K.call({ action: 'savedPullFrom', source: kind });
      if (!r || r.ok === false) { toast(false, (r && r.msg) || ('从' + label + '补充失败')); return; }
      const added = Number(r.added ?? r.savedAdded ?? 0) || 0;
      const dup = Number(r.dup ?? r.savedDup ?? 0) || 0;
      toast(true, '已从「' + label + '」收录 ' + added + ' 首' + (dup ? '（跳过重复 ' + dup + ' 首）' : '') + (r.count ? '，共 ' + r.count + ' 首' : ''));
      await refresh(false);
    }

    /* ------------------------------------------------------------ 加入歌单弹窗 */
    function pickSongsForScope() {
      if (S.pick.mode === 'single' || S.pick.mode === 'selected') return S.pick.fixedSongs.slice();
      if (S.pick.mode === 'all') return S.raw.map((r) => r.it.song).filter(Boolean);
      if (S.pick.scope === 'shown') return S.shown.map((i) => rawItem(i)).filter(Boolean).map((it) => it.song).filter(Boolean);
      return S.raw.map((r) => r.it.song).filter(Boolean);
    }
    function pickErr(text) { els.pickErr.hidden = !text; els.pickErr.textContent = text || ''; }
    function renderPickScope() {
      if (S.pick.mode !== 'bulk') { els.pickScope.innerHTML = ''; els.pickScope.hidden = true; return; }
      els.pickScope.hidden = false;
      const opt = (val, label, n) => '<label class="nkc-radio"><input type="radio" name="nkcPickScope" value="' + val + '"' + (S.pick.scope === val ? ' checked' : '') + (n === 0 ? ' disabled' : '') + '><span>' + K.esc(label) + ' <b>' + n + '</b> 首</span></label>';
      els.pickScope.innerHTML = '<span class="nkc-pick-scope-lbl">加入范围</span>' + opt('shown', '当前显示', S.shown.length) + opt('all', '全部已收录', S.raw.length);
    }
    function renderPickSwatches() {
      els.pickSwatches.innerHTML = SWATCHES.map((c) => '<button type="button" class="nkc-swatch' + (S.pick.theme === c ? ' on' : '') + '" data-theme="' + c + '" style="--tone:' + c + '" aria-label="主题色 ' + c + '" aria-pressed="' + (S.pick.theme === c ? 'true' : 'false') + '"></button>').join('');
    }
    function renderPickList() {
      if (S.pick.loading) { els.pickList.innerHTML = '<div class="nkc-pick-loading">正在读取歌单…</div>'; }
      else if (!S.pick.playlists.length) { els.pickList.innerHTML = '<div class="nkc-pick-empty">还没有歌单。可以在下面「新建歌单并加入」直接创建一个。</div>'; }
      else {
        els.pickList.innerHTML = S.pick.playlists.map((p) => {
          const n = Array.isArray(p.songs) ? p.songs.length : Number(p.count) || 0;
          return '<label class="nkc-pick-row"><input type="checkbox" value="' + K.esc(p.id) + '"' + (S.pick.selected.has(p.id) ? ' checked' : '') + '><span class="nkc-dot" style="--tone:' + K.esc(K.themeColor(p.theme)) + '"></span><span class="nkc-pick-name">' + K.esc(p.name || '未命名歌单') + '</span><span class="nkc-pick-n">' + n + ' 首</span></label>';
        }).join('');
      }
    }
    function updatePickSummary() {
      const songs = pickSongsForScope();
      if (S.pick.mode === 'single') {
        setText(els.pickTitle, '保存到歌单');
        setText(els.pickSummary, '将《' + K.songTitle(songs[0]) + '》加入下面勾选的歌单；已经存在的曲目会自动跳过。');
      } else if (S.pick.mode === 'selected') {
        setText(els.pickTitle, '把已选曲目加入歌单');
        setText(els.pickSummary, '本次将加入你刚勾选的 ' + songs.length + ' 首曲目。可同时勾选多个歌单，已经存在的曲目会自动跳过。');
      } else {
        setText(els.pickTitle, '把已收录曲目加入歌单');
        setText(els.pickSummary, '本次将加入 ' + songs.length + ' 首' + (S.pick.scope === 'shown' && S.pick.mode === 'bulk' ? '（当前筛选结果）' : '') + '。可同时勾选多个歌单，重复的曲目会自动跳过。');
      }
      els.pickConfirm.disabled = S.pick.loading || S.pick.busy || !songs.length;
      els.pickConfirm.textContent = S.pick.busy ? '正在加入…' : '加入所选歌单';
      els.pickCreate.disabled = S.pick.busy || !songs.length;
      els.pickCreate.textContent = S.pick.busy ? '正在处理…' : '新建并加入所选歌曲';
    }
    async function loadPickPlaylists() {
      S.pick.loading = true; renderPickList(); updatePickSummary();
      const r = await K.call({ action: 'listPlaylists' });
      S.pick.loading = false;
      if (!r || r.ok === false) { S.pick.playlists = []; pickErr('读取歌单失败：' + ((r && r.msg) || '未知错误')); }
      else { S.pick.playlists = Array.isArray(r.playlists) ? r.playlists : []; pickErr(''); }
      renderPickList(); updatePickSummary();
    }
    async function openPicker(opts) {
      S.pick.open = true;
      S.pick.mode = opts.mode || 'bulk';
      S.pick.fixedSongs = opts.songs || [];
      S.pick.selected = new Set();
      S.pick.busy = false; S.pick.err = '';
      S.pick.lastFocus = document.activeElement;
      S.pick.scope = (S.shown.length && S.shown.length < S.raw.length) ? 'shown' : 'all';
      if (S.pick.scope === 'shown' && !S.shown.length) S.pick.scope = 'all';
      els.pickNewName.value = ''; els.pickNewNameErr.textContent = ''; els.pickNew.open = false;
      S.pick.theme = SWATCHES[0]; renderPickSwatches();
      pickErr(''); renderPickScope();
      els.pickLayer.hidden = false;
      renderPickList(); updatePickSummary();
      loadPickPlaylists();
      setTimeout(() => { try { (S.pick.playlists.length ? els.pickList.querySelector('input') : els.pickNewName).focus(); } catch { /* */ } }, 30);
    }
    function closePicker() {
      if (!S.pick.open) return;
      S.pick.open = false;
      els.pickLayer.hidden = true;
      const f = S.pick.lastFocus;
      if (f && f.isConnected && f.focus) { try { f.focus({ preventScroll: true }); } catch { /* */ } }
      else if (S.drawer) { try { els.drawer.focus({ preventScroll: true }); } catch { /* */ } }
    }
    function finishPickSuccess() {
      const fromSelection = S.pick.mode === 'selected';
      closePicker();
      if (fromSelection && S.selection.on) {
        setSelectionMode(false);
        try { els.selectToggle.focus({ preventScroll: true }); } catch { /* */ }
      }
    }
    function createdIdOf(r) {
      if (!r) return '';
      const p = r.playlist || r.created || r.item || r;
      if (p && typeof p === 'object' && (p.id || p.playlistId)) return p.id || p.playlistId;
      return r.id || r.playlistId || '';
    }
    async function resolveCreatedId(r, name) {
      const direct = createdIdOf(r);
      if (direct) return direct;
      const lr = await K.call({ action: 'listPlaylists' });
      if (lr && lr.ok !== false && Array.isArray(lr.playlists)) {
        const same = lr.playlists.filter((p) => p.name === name);
        same.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
        if (same[0]) return same[0].id;
      }
      return '';
    }
    async function addSongsTo(playlist, songs) {
      const r = await K.call({ action: 'addToPlaylist', id: playlist.id, songs });
      if (!r || r.ok === false) return { ok: false, msg: (r && r.msg) || '加入失败', added: 0, dup: 0 };
      const added = Number(r.added ?? (Array.isArray(r.addedIds) ? r.addedIds.length : 0)) || 0;
      const dup = Number(r.duplicates ?? r.dup ?? r.skipped ?? (Array.isArray(r.duplicateIds) ? r.duplicateIds.length : 0)) || 0;
      return { ok: true, added, dup, raw: r };
    }
    function addResultText(name, res) {
      if (!res.ok) return '《' + name + '》加入失败：' + res.msg;
      return '《' + name + '》：加入 ' + res.added + ' 首' + (res.dup ? '，跳过重复 ' + res.dup + ' 首' : '');
    }
    async function confirmPick() {
      if (S.pick.busy) return;
      const songs = pickSongsForScope();
      if (!songs.length) { pickErr('没有可加入的曲目'); return; }
      const ids = Array.from(S.pick.selected);
      if (!ids.length) { pickErr('请至少勾选一个歌单，或在下面新建一个。'); return; }
      pickErr('');
      S.pick.busy = true; updatePickSummary();
      let allOk = true; const parts = []; let anyAdded = 0; let anyDup = 0;
      for (const id of ids) {
        const pl = S.pick.playlists.find((p) => p.id === id) || { id, name: id };
        const res = await addSongsTo(pl, songs);
        parts.push(addResultText(pl.name || id, res));
        if (res.ok) { anyAdded += res.added; anyDup += res.dup; } else allOk = false;
      }
      S.pick.busy = false; updatePickSummary();
      toast(allOk || anyAdded > 0, parts.join('；'));
      if (allOk) {
        window.dispatchEvent(new CustomEvent('nekofm:playlists-changed'));
        finishPickSuccess();
      } else {
        pickErr(parts.join('；'));
        loadPickPlaylists();
      }
    }
    async function createAndAddFromPick() {
      if (S.pick.busy) return;
      const name = els.pickNewName.value.trim();
      if (!name) { els.pickNewNameErr.textContent = '请填写歌单名称'; els.pickNewName.focus(); return; }
      if (name.length > 60) { els.pickNewNameErr.textContent = '歌单名称最多 60 个字'; return; }
      const songs = pickSongsForScope();
      if (!songs.length) { pickErr('没有可加入的曲目'); return; }
      els.pickNewNameErr.textContent = ''; pickErr('');
      S.pick.busy = true; updatePickSummary();
      const cr = await K.call({ action: 'createPlaylist', name, description: '', theme: S.pick.theme });
      if (!cr || cr.ok === false) {
        S.pick.busy = false; updatePickSummary();
        const msg = (cr && cr.msg) || '新建歌单失败';
        els.pickNewNameErr.textContent = msg;
        toast(false, msg);
        return;
      }
      const id = await resolveCreatedId(cr, name);
      window.dispatchEvent(new CustomEvent('nekofm:playlists-changed'));
      if (!id) {
        S.pick.busy = false; updatePickSummary();
        els.pickNewNameErr.textContent = '歌单已创建，但没有取到它的编号，请到「歌单」页面手动添加曲目';
        toast(false, '已新建歌单《' + name + '》，但未能自动加入曲目');
        return;
      }
      const res = await addSongsTo({ id, name }, songs);
      S.pick.busy = false; updatePickSummary();
      if (res.ok) {
        toast(true, '已新建歌单《' + name + '》并加入 ' + res.added + ' 首' + (res.dup ? '，跳过重复 ' + res.dup + ' 首' : ''));
        window.dispatchEvent(new CustomEvent('nekofm:playlists-changed'));
        finishPickSuccess();
      } else {
        els.pickNewNameErr.textContent = res.msg;
        toast(false, '已新建歌单《' + name + '》，但加入失败：' + res.msg);
        loadPickPlaylists();
      }
    }
    function onPickKey(e) {
      if (!S.pick.open) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(); return; }
      if (e.key === 'Tab') { trapTab(e, els.pickLayer.querySelector('.nkc-modal')); }
    }
    document.addEventListener('keydown', onPickKey, true);
    els.pickLayer.addEventListener('click', (e) => {
      const c = e.target.closest('[data-pick-close]');
      if (c) { e.preventDefault(); closePicker(); }
    });
    els.pickList.addEventListener('change', (e) => {
      const cb = e.target.closest('input[type="checkbox"]'); if (!cb) return;
      if (cb.checked) S.pick.selected.add(cb.value); else S.pick.selected.delete(cb.value);
      pickErr('');
    });
    els.pickScope.addEventListener('change', (e) => {
      const r = e.target.closest('input[type="radio"]'); if (!r) return;
      S.pick.scope = r.value; updatePickSummary();
    });
    els.pickSwatches.addEventListener('click', (e) => {
      const b = e.target.closest('[data-theme]'); if (!b) return;
      S.pick.theme = b.dataset.theme; renderPickSwatches();
    });
    els.pickNewName.addEventListener('input', () => {
      const v = els.pickNewName.value.trim();
      els.pickNewNameErr.textContent = v.length > 60 ? '歌单名称最多 60 个字' : '';
    });
    els.pickConfirm.addEventListener('click', confirmPick);
    els.pickCreate.addEventListener('click', createAndAddFromPick);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !S.selection.on || S.pick.open || S.drawer) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault(); e.stopPropagation();
      setSelectionMode(false);
    }, true);

    /* ------------------------------------------------------------ 页头/工具条事件 */
    els.search.addEventListener('input', K.debounce(() => { S.query = els.search.value || ''; render(); }, 140));
    els.search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && els.search.value) { e.preventDefault(); e.stopPropagation(); els.search.value = ''; S.query = ''; render(); }
    });
    els.searchClear.addEventListener('click', () => { els.search.value = ''; S.query = ''; render(); els.search.focus(); });
    els.chips.addEventListener('click', (e) => { const b = e.target.closest('[data-source]'); if (!b) return; S.source = b.dataset.source; render(); });
    els.cacheFilter.addEventListener('change', () => { S.cache = els.cacheFilter.value; render(); });
    els.sort.addEventListener('change', () => { S.sort = els.sort.value; if (S.sort === 'saved') S.dir = 'asc'; render(); });
    els.sortDir.addEventListener('click', () => { if (S.sort === 'saved') return; S.dir = S.dir === 'asc' ? 'desc' : 'asc'; render(); });
    els.viewGrid.addEventListener('click', () => { S.view = 'grid'; try { localStorage.setItem(VIEW_KEY, 'grid'); } catch { /* */ } render(); });
    els.viewList.addEventListener('click', () => { S.view = 'list'; try { localStorage.setItem(VIEW_KEY, 'list'); } catch { /* */ } render(); });

    els.playAll.addEventListener('click', async () => {
      if (els.playAll.disabled) return;
      const label = els.playAll.dataset.label || els.playAll.textContent;
      els.playAll.dataset.label = label;
      els.playAll.disabled = true; els.playAll.textContent = '正在开始播放…';
      const r = await K.call({ action: 'playSaved' });
      els.playAll.textContent = label;
      els.playAll.disabled = false;
      if (window.__nekofmPaintLive) { try { window.__nekofmPaintLive(window.__nekofmLastStreaming, S.raw.length); } catch { /* 下一帧状态会修正 */ } }
      if (r && r.ok !== false) toast(true, r.msg || ('已开始播放全部 ' + S.raw.length + ' 首已收录曲目'));
      else toast(false, (r && r.msg) || '播放失败');
    });
    els.queueAll.addEventListener('click', async () => {
      if (els.queueAll.disabled) return;
      els.queueAll.disabled = true;
      const r = await K.call({ action: 'queueSaved' });
      els.queueAll.disabled = false;
      if (r && r.ok !== false) toast(true, r.msg || ('已把 ' + S.raw.length + ' 首已收录曲目排进当前队列'));
      else toast(false, (r && r.msg) || '排进队列失败');
    });
    els.selectToggle.addEventListener('click', () => setSelectionMode(!S.selection.on));
    els.selAll.addEventListener('click', toggleSelectAllShown);
    els.selClear.addEventListener('click', clearSelection);
    els.selExit.addEventListener('click', () => setSelectionMode(false));
    els.selAdd.addEventListener('click', openSelectedPicker);
    els.pickAll.addEventListener('click', () => {
      if (S.selection.on) { openSelectedPicker(); return; }
      openPicker({ mode: 'bulk' });
    });
    els.newPl.addEventListener('click', () => {
      if (S.selection.on) {
        if (!S.selection.ids.size) { toast(false, '请先勾选要加入歌单的曲目'); return; }
        openSelectedPicker();
      }
      else openPicker({ mode: 'bulk' });
      setTimeout(() => { const d = els.pickNew; if (d) d.open = true; try { els.pickNewName.focus(); } catch { /* */ } }, 40);
    });
    els.clearSaved.addEventListener('click', async () => {
      if (!S.raw.length) { toast(true, '收录夹已经是空的'); return; }
      const ok = await confirm('确定要清空已收录曲目吗？\n\n将移除全部 ' + S.raw.length + ' 首已收录曲目（不删除已建好的歌单和其中的曲目）。\n此操作无法撤销。');
      if (!ok) return;
      const r = await K.call({ action: 'clearSaved' });
      if (r && r.ok !== false) { toast(true, r.msg || ('已清空 ' + S.raw.length + ' 首已收录曲目')); await refresh(false); }
      else toast(false, (r && r.msg) || '清空失败');
    });
    els.fromFav.addEventListener('click', () => pullSource('favorites', '我的收藏'));
    els.fromLocal.addEventListener('click', () => pullSource('local', '本地曲库'));

    /* ------------------------------------------------------------ 结果区事件 */
    els.body.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]');
      if (act && els.body.contains(act)) {
        const a = act.dataset.act;
        if (a === 'retry') { refresh(true); return; }
        if (a === 'relax-query') { els.search.value = ''; S.query = ''; render(); return; }
        if (a === 'relax-source') { S.source = 'all'; render(); return; }
        if (a === 'relax-cache') { S.cache = 'all'; els.cacheFilter.value = 'all'; render(); return; }
        if (a === 'relax-all') { els.search.value = ''; S.query = ''; S.source = 'all'; S.cache = 'all'; els.cacheFilter.value = 'all'; render(); return; }
        if (a === 'goto-library') { if (window.__nekofmShowFace) window.__nekofmShowFace('library'); return; }
        if (a === 'goto-playlists') { if (window.__nekofmShowFace) window.__nekofmShowFace('playlists'); return; }
        if (a === 'goto-import') {
          if (window.__nekofmShowFace) window.__nekofmShowFace('library');
          setTimeout(() => { const c = document.getElementById('neteaseImportCard') || document.getElementById('plImportUrl'); if (c && c.scrollIntoView) c.scrollIntoView({ block: 'center' }); if (c && c.focus) { try { c.focus(); } catch { /* */ } } }, 90);
          return;
        }
        if (a === 'detail') { if (!S.selection.on) openDrawer(Number(act.dataset.idx), act); return; }
      }
      const item = e.target.closest('[data-idx]');
      if (item && els.body.contains(item)) {
        if (S.selection.on) toggleSelect(Number(item.dataset.idx));
        else openDrawer(Number(item.dataset.idx), item);
      }
    });
    els.body.addEventListener('keydown', (e) => {
      const item = e.target.closest('[data-idx]');
      if (!item || !els.body.contains(item)) return;
      if (e.target !== item) return; // 让内部按钮走原生键盘行为
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (S.selection.on) toggleSelect(Number(item.dataset.idx));
        else openDrawer(Number(item.dataset.idx), item);
      }
    });
    // 封面默认透明压在下层渐变占位之上；真正加载成功才显形，失败则隐藏裂图。
    // 捕获阶段接 load/error，不写内联 onload，符合 CSP。
    els.body.addEventListener('load', (e) => {
      const t = e.target;
      if (t && t.tagName === 'IMG' && t.closest && t.closest('.nkc-cover')) t.classList.add('nk-loaded');
    }, true);
    els.body.addEventListener('error', (e) => {
      const t = e.target;
      if (t && t.tagName === 'IMG' && t.closest && t.closest('.nkc-cover')) { t.classList.add('is-broken'); try { t.removeAttribute('src'); } catch { /* */ } }
    }, true);
    els.drawerBody.addEventListener('load', (e) => {
      const t = e.target;
      if (t && t.tagName === 'IMG' && t.closest && t.closest('.nkc-cover')) t.classList.add('nk-loaded');
    }, true);
    els.drawerBody.addEventListener('error', (e) => {
      const t = e.target;
      if (t && t.tagName === 'IMG' && t.closest && t.closest('.nkc-cover')) { t.classList.add('is-broken'); try { t.removeAttribute('src'); } catch { /* */ } }
    }, true);

    els.drawerBody.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-act]');
      if (!b || !S.drawer) return;
      const idx = S.drawer.idx;
      const a = b.dataset.act;
      if (a === 'playFrom') await playFrom(idx);
      else if (a === 'cache') await cacheItem(idx, b);
      else if (a === 'pickLyric') pickLyricFor(idx);
      else if (a === 'addPlaylist') { const it = rawItem(idx); if (it) openPicker({ mode: 'single', songs: [it.song] }); }
      else if (a === 'remove') { b.disabled = true; await removeItem(idx); }
    });

    /* ------------------------------------------------------------ 右键菜单（复用 openCtx） */
    els.body.addEventListener('contextmenu', (e) => {
      const item = e.target.closest('[data-idx]');
      if (!item) return;
      if (S.selection.on) { e.preventDefault(); return; }
      const idx = Number(item.dataset.idx);
      const it = rawItem(idx);
      const menu = ctxMenu();
      if (!it || !menu) return;
      e.preventDefault();
      const title = K.songTitle(it.song);
      const c = cacheBits(it);
      menu.openCtx(e.clientX, e.clientY, '已收录 #' + idx + ' · ' + title, [
        { label: '查看详情', run: () => openDrawer(idx, item) },
        { label: '从这首开始播放', run: () => playFrom(idx) },
        '-',
        { label: c.audio && c.lyrics ? '重新缓存音频与歌词' : '缓存音频与歌词', run: async () => { const r = await K.call({ action: 'cacheSongFetch', song: it.song }); const s = cacheSummary(r); toast(s.ok, s.msg); await refresh(false); } },
        { label: '手动配词…', run: () => pickLyricFor(idx) },
        '-',
        { label: '保存到已收录曲目', disabled: true, title: '已经在「已收录曲目」里了（已收录 ✓）' },
        '-',
        { label: '移出已收录…', danger: true, run: () => removeItem(idx) },
      ]);
    });

    /* ------------------------------------------------------------ 外部同步入口 */
    const syncDebounced = K.debounce(() => { refresh(false); }, 120);
    window.__nekofmSyncSaved = function () { syncDebounced(); };
    window.addEventListener('nekofm:face', (e) => {
      const key = e && e.detail && e.detail.key;
      if (key === 'collection') refresh(false);
      else if (S.selection.on) { S.selection.on = false; S.selection.ids.clear(); syncSelectionUI(); }
    });
    window.addEventListener('nekofm:playlists-changed', () => { if (S.pick.open) loadPickPlaylists(); });

    // 初始状态
    render();
    refresh(true);
  };
})();
