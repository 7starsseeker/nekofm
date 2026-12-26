/* ==========================================================================
   NekoFM 控制台外壳（/console 唯一界面，无旧版回退）
   --------------------------------------------------------------------------
   本脚本**不重新实现任何功能**：卡片标记留在 control.html 里，事件绑定留在
   control.js / 各面模块里，这里只做：
     ① 把卡片按「使用频次 × 作用域」分到固定的面；
      ② 队列卡归到直播台主列末尾，与其它卡片一起上下排布（右栏已退役）；
     ③ 把常驻说明折叠成每卡一行「说明」；
     ④ 构建「已收录曲目」「歌单」两个独立面并交给 face-collection.js /
        face-playlists.js 挂载（window.__nekofmFaces）；
     ⑤ 给沿用旧标记的页面插入统一的页头（面包屑 / 标题 / 英文眉题 / 说明）。
   ========================================================================== */
(function () {
  'use strict';

  /* 界面固定暗色。清掉旧版存过的主题偏好，避免残留键误导排查。 */
  try { localStorage.removeItem('nekofm.theme'); } catch (e) { /* 存储被禁用 */ }

  /* 渲染层确保唯一控制台地址：旧书签/旧配置停在 `/` 时也一律进新外壳并规范化 URL。
     （服务端 302 仍应由 server.js 补上，这里只兜底。） */
  if (location.pathname !== '/console') {
    try { history.replaceState(null, '', '/console' + location.search + location.hash); } catch (e) { /* 忽略 */ }
  }

  /* ------------------------------------------------------------ 面的划分 */
  var FACES = [
    {
      key: 'live', label: '直播台', hint: '开播、点歌、切歌、看队列',
      cards: ['直播状态', '点歌 / 检索'],
    },
    // 已收录与歌单：内容由 face-collection.js / face-playlists.js 整页渲染
    { key: 'collection', label: '已收录曲目', hint: '收藏的曲目：搜索、筛选、缓存、编进歌单', mount: true },
    {
      key: 'library', label: '曲库管理', hint: '导入歌单、播放足迹、本地音乐与在线缓存',
      cards: ['已播放', '本地音乐', '歌单导入（网易云）', '在线缓存'],
    },
    { key: 'playlists', label: '歌单', hint: '自建歌单与直播闲时播放', mount: true },
    {
      key: 'overlay', label: '叠加层', hint: '给直播姬的浏览器源：歌词、信息卡、地址',
      cards: ['叠加层预览', '歌词叠加层', '播放器信息栏'],
    },
    {
      key: 'ops', label: '审核诊断', hint: '黑名单、自检、注入演练、日志',
      cards: ['黑名单 / 审核', '测试中心 / 自检', '演练 / 注入（不需要开播）', '提示 / 日志'],
    },
    {
      key: 'settings', label: '设置', hint: '每场直播只碰一次的东西', pinned: true,
    cards: ['网易云登录', '酷狗登录（可选', '播放核心 / 输出设备', '声音处理', '点歌设置', '弹幕点歌', '关于'],
    },
  ];

  /* 沿用 control.html 旧标记的五个面：标题区由这里统一生成，卡片仍由原业务模块驱动。 */
  var HEROES = {
    live: {
      en: 'LIVE STUDIO',
      sub: '主持直播、搜索点歌与查看当前队列。开播后闲时曲目自动接力，观众点歌即时应答。',
    },
    library: {
      en: 'LIBRARY MANAGER',
      sub: '管理音乐来源、播放足迹与缓存。导入的歌单、本地曲库和离线音频都在这里安顿。',
    },
    overlay: {
      en: 'STREAM OVERLAY',
      sub: '为直播姬的浏览器源配置歌词与信息卡。复制地址、实时预览，并调校每一处显示细节。',
    },
    ops: {
      en: 'REVIEW & DIAGNOSTICS',
      sub: '自检、黑名单与演练。开播前在这里确认链路健康，遇到问题从日志里找线索。',
    },
    settings: {
      en: 'PREFERENCES',
      sub: '账号、音源、输出与声音处理。调好一次，之后每次开播都会记住。',
    },
  };

  /* 卡片标题前缀匹配：h2 里常带被 JS 改写的计数 span（「已播放 共 190 首」），
     所以用前缀而不是全等，长的先试。 */
  function titleOf(card) {
    var h = card.querySelector('h2');
    if (!h) return '';
    return (h.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function build() {
    var all = Array.prototype.slice.call(document.querySelectorAll('main .card, aside .card'));
    all = all.filter(function (c, i) { return all.indexOf(c) === i; });
    if (!all.length) return;

    /* -------------------------------------------------- 1) 骨架 */
    var wrap = document.createElement('div');
    wrap.id = 'v2wrap';

    var nav = document.createElement('nav');
    nav.id = 'v2nav';
    nav.setAttribute('aria-label', '控制台导航');

    var mainEl = document.createElement('div');
    mainEl.id = 'v2main';

    // 必须是 div：shell.css 用 aside 选择器隐藏旧页面的侧栏
    var rail = document.createElement('div');
    rail.id = 'v2rail';

    var faceEls = {};
    var mounts = {};
    FACES.forEach(function (f) {
      var sec = document.createElement('section');
      sec.className = 'v2face';
      sec.dataset.face = f.key;
      if (f.key === 'live') sec.classList.add('active');
      if (f.mount) {
        var mount = document.createElement('div');
        mount.className = 'v2-mount';
        mount.id = 'v2mount-' + f.key;
        sec.appendChild(mount);
        mounts[f.key] = mount;
      }
      faceEls[f.key] = sec;
      mainEl.appendChild(sec);
    });

    /* -------------------------------------------------- 2) 卡片分堆 */
    var prefixList = [];
    FACES.forEach(function (f) {
      (f.cards || []).forEach(function (t) { prefixList.push({ t: t, key: f.key }); });
    });
    prefixList.sort(function (a, b) { return b.t.length - a.t.length; });

    function faceOf(card) {
      var t = titleOf(card);
      for (var i = 0; i < prefixList.length; i++) {
        if (t.indexOf(prefixList[i].t) === 0) return prefixList[i].key;
      }
      return null;
    }

    var unmatched = [];
    var liveSearchCard = null;
    all.forEach(function (card) {
      var t = titleOf(card);
      if (t.indexOf('当前播放列表') === 0 || t.indexOf('队列') === 0) { faceEls.live.appendChild(card); return; }
      var key = faceOf(card);
      if (!key) { unmatched.push(t); key = 'ops'; }
      faceEls[key].appendChild(card);
      if (key === 'live' && t.indexOf('点歌 / 检索') === 0) liveSearchCard = card;
    });
    /* 直播台 DOM 顺序：直播状态 → 当前播放列表（上面队列分支先追加）→ 点歌 / 检索（挪到最下面） */
    if (liveSearchCard) faceEls.live.appendChild(liveSearchCard);

    /* -------------------------------------------------- 3) 说明折叠
       只搬卡片直接子级的 div.tip；.v2-keep 是必须常驻可见的状态行。 */
    all.forEach(function (card) {
      var tips = Array.prototype.filter.call(card.children, function (el) {
        return el.classList && el.classList.contains('tip')
          && !el.classList.contains('v2-keep')
          && el.tagName === 'DIV';
      });
      if (!tips.length) return;
      var d = document.createElement('details');
      d.className = 'v2-notes';
      var s = document.createElement('summary');
      s.textContent = '说明';
      d.appendChild(s);
      tips.forEach(function (t) { d.appendChild(t); });
      card.appendChild(d);
    });

    /* -------------------------------------------------- 4) 叠加层地址卡 */
    var addr = document.getElementById('addr');
    var addrInfo = document.getElementById('addrInfo');
    if (addr && addrInfo) {
      var card = document.createElement('div');
      card.className = 'card v2-wide';
      var h2 = document.createElement('h2');
      h2.textContent = '叠加层地址（两个源各填一个）';
      card.appendChild(h2);

      var mkRow = function (labelText, addrEl, copyId, title, btnText) {
        var row = document.createElement('div');
        row.className = 'row v2-addr-row';
        var lb = document.createElement('span');
        lb.className = 'tip v2-addr-label';
        lb.textContent = labelText;
        row.appendChild(lb);
        row.appendChild(addrEl);
        var btn = document.getElementById(copyId);
        if (btn) {
          if (title) btn.title = title;
          if (btnText) btn.textContent = btnText;
          row.appendChild(btn);
        }
        card.appendChild(row);
      };
      mkRow('歌词叠加层', addr, 'copyAddr',
        '复制歌词叠加层地址（填进直播姬的浏览器源 1）', '复制歌词地址');
      mkRow('信息卡片', addrInfo, 'copyAddrInfo',
        '复制信息卡片地址（填进直播姬的浏览器源 2）', '复制信息卡地址');

      var both = document.getElementById('copyAddrBoth');
      if (both) {
        var rowBoth = document.createElement('div');
        rowBoth.className = 'row v2-addr-row';
        var lbBoth = document.createElement('span');
        lbBoth.className = 'tip v2-addr-label';
        lbBoth.textContent = '二合一';
        rowBoth.appendChild(lbBoth);
        var bothHint = document.createElement('span');
        bothHint.className = 'tip';
        bothHint.textContent = '一个源里同时显示歌词 + 信息卡片时才用（两个框要合成一个大框）';
        rowBoth.appendChild(bothHint);
        both.textContent = '复制二合一地址';
        both.title = '复制 /overlay（不带 only 参数）：一个浏览器源同时画歌词和信息卡片';
        rowBoth.appendChild(both);
        card.appendChild(rowBoth);
      }

      var note = document.createElement('div');
      note.className = 'tip';
      note.textContent = '直播姬里加两个浏览器源：源 1 填「歌词叠加层」地址，框设成想要的歌词区域（如 1280×200）；'
        + '源 2 填「信息卡片」地址，框贴合卡片（约 320×100）。浏览器源的框就是页面尺寸 —— '
        + '一个源里塞两样东西，框必然比各自都大得多；分开就刚刚好。'
        + '地址里的端口跟本程序监听端口一致，换机器/换端口后这里会跟着变，重新复制一次即可。';
      var d = document.createElement('details');
      d.className = 'v2-notes';
      var s = document.createElement('summary');
      s.textContent = '说明';
      d.appendChild(s);
      d.appendChild(note);
      card.appendChild(d);

      faceEls.overlay.insertBefore(card, faceEls.overlay.firstChild);
    }

    // 顶栏里指向地址的旧标签（地址已搬到叠加层面）
    Array.prototype.forEach.call(document.querySelectorAll('header .tip'), function (el) { el.remove(); });

    /* -------------------------------------------------- 5) 顶部常驻教程 → 设置面说明卡 */
    var topTip = document.querySelector('body > .tip');
    if (topTip) {
      var help = document.createElement('div');
      help.className = 'card';
      var hh = document.createElement('h2');
      hh.textContent = '直播姬用法（说明）';
      help.appendChild(hh);
      var dl = document.createElement('details');
      dl.className = 'v2-notes';
      dl.open = true;
      var ss = document.createElement('summary');
      ss.textContent = '展开';
      dl.appendChild(ss);
      dl.appendChild(topTip);
      help.appendChild(dl);
      faceEls.settings.appendChild(help);
    }

    /* -------------------------------------------------- 6) 旧卡页面统一页头 */
    FACES.forEach(function (f) {
      var meta = HEROES[f.key];
      if (!meta || !faceEls[f.key]) return;
      var hero = document.createElement('div');
      hero.className = 'v2-hero';
      var crumb = document.createElement('div');
      crumb.className = 'v2-hero-crumb';
      crumb.textContent = '控制台  /  ';
      var crumbNow = document.createElement('b');
      crumbNow.textContent = f.label;
      crumb.appendChild(crumbNow);
      var row = document.createElement('div');
      row.className = 'v2-hero-row';
      var title = document.createElement('h1');
      title.className = 'v2-hero-title';
      title.textContent = f.label;
      var en = document.createElement('span');
      en.className = 'v2-hero-en';
      en.textContent = meta.en;
      row.appendChild(title);
      row.appendChild(en);
      var sub = document.createElement('p');
      sub.className = 'v2-hero-sub';
      sub.textContent = meta.sub;
      hero.appendChild(crumb);
      hero.appendChild(row);
      hero.appendChild(sub);
      faceEls[f.key].insertBefore(hero, faceEls[f.key].firstChild);
    });

    /* -------------------------------------------------- 7) 导航按钮 */
    FACES.forEach(function (f) {
      if (f.pinned) {
        var spacer = document.createElement('div');
        spacer.className = 'v2-nav-spacer';
        nav.appendChild(spacer);
        var sep = document.createElement('div');
        sep.className = 'v2-nav-sep';
        nav.appendChild(sep);
      }
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'v2-nav-btn';
      b.dataset.face = f.key;
      b.textContent = f.label;
      if (f.hint) b.title = f.hint;
      if (f.key === 'live') b.classList.add('active');
      nav.appendChild(b);
    });

    /* -------------------------------------------------- 8) 装进文档 */
    wrap.appendChild(nav);
    wrap.appendChild(mainEl);
    wrap.appendChild(rail);
    document.body.appendChild(wrap);
    document.documentElement.dataset.v2 = '1';
    // 旧页面的分页容器（若模板里仍残留）一律不参与布局
    var oldTabs = document.getElementById('tabs');
    if (oldTabs) oldTabs.remove();

    /* -------------------------------------------------- 9) 交给 control.js 挂载新面模块
       已收录曲目 / 歌单两面的初始化由 control.js 末尾的 wireCurationFaces 显式调用
       window.__nekofmFaces.collection / .playlists（和 library / ops 等面同一接线口径，
       静态接线测试 shell-faces.test.js 会检查 control.js 里真的有这两个调用）。
       此处只广播「外壳已建好、两个挂载点已在 DOM 中」，不自己调用面模块，避免双初始化。 */
    try {
      window.dispatchEvent(new CustomEvent('nekofm:shell-ready', { detail: { mounts: mounts } }));
    } catch (e) { /* 旧内核没有 CustomEvent 构造器时忽略 */ }

    /* -------------------------------------------------- 10) 切面 */
    var current = null;
    function show(key) {
      if (!faceEls[key]) key = 'live';
      current = key;
      Object.keys(faceEls).forEach(function (k) {
        faceEls[k].classList.toggle('active', k === key);
      });
      Array.prototype.forEach.call(nav.querySelectorAll('.v2-nav-btn'), function (b) {
        var on = b.dataset.face === key;
        b.classList.toggle('active', on);
        if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
      });
      wrap.dataset.face = key;
      rail.hidden = true;
      mainEl.scrollTop = 0;
      try { localStorage.setItem('nekofm.face', key); } catch (e) { /* 忽略 */ }
      // 通知对应面刷新（face-collection / face-playlists 监听后各自 refresh）
      try {
        window.dispatchEvent(new CustomEvent('nekofm:face', { detail: { key: key } }));
      } catch (e) { /* 旧内核没有 CustomEvent 构造器时忽略 */ }
    }

    nav.addEventListener('click', function (e) {
      var b = e.target.closest('.v2-nav-btn');
      if (!b) return;
      show(b.dataset.face);
    });

    window.__nekofmShowFace = show;

    var last = null;
    try { last = localStorage.getItem('nekofm.face'); } catch (e) { /* 忽略 */ }
    // 旧版本存下的已下线面（saved 等）不再存在 → 回落到直播台
    show(last && faceEls[last] ? last : 'live');

    if (unmatched.length && window.console) {
      console.warn('[shell] 这些卡片没在 FACES 里登记，已放进「审核诊断」：', unmatched.join(' / '));
    }
  }

  if (document.readyState === 'complete') build();
  else window.addEventListener('load', build, { once: true });
})();

/**
 * 全局可见提示（v2 控制台）。
 *
 * 旧卡片的按钮仍走 control.js 的 toast()/log()，而 v1 的 #log 盒子在 v2 已折叠，
 * 结果「清理缓存」「导入歌单」等操作完成后页面毫无可见反馈。这里提供唯一的
 * DOM 提示出口；control.js 的 toast() 负责写日志后调用它，已收录/歌单页的
 * NkCuration.toast() 也复用它，避免同一句话出现两遍。
 */
(function () {
  function showToast(ok, text) {
    if (!document.body) return;
    var box = document.getElementById('nkToasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'nkToasts';
      box.className = 'nk-toasts';
      box.setAttribute('aria-live', 'polite');
      box.setAttribute('aria-atomic', 'false');
      document.body.appendChild(box);
    }
    var d = document.createElement('div');
    d.className = 'nk-toast ' + (ok ? 'ok' : 'err');
    d.setAttribute('role', ok ? 'status' : 'alert');
    d.textContent = String(text == null ? '' : text);
    box.appendChild(d);
    while (box.childElementCount > 4) box.firstElementChild.remove();
    setTimeout(function () {
      d.classList.add('out');
      setTimeout(function () { try { d.remove(); } catch (e) { /* 已移除 */ } }, 260);
    }, ok ? 3600 : 5200);
  }
  window.__nekofmShowToast = showToast;
})();
