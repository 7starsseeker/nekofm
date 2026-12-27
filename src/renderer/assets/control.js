/* ==========================================================================
   NekoFM 控制台逻辑
   与后端只通过 HTTP + SSE 通信，不依赖 Electron API，因此同一份页面
   既能在 Electron 里用，也能在普通浏览器里打开（headless 模式）。
   ========================================================================== */
'use strict';

/* ==========================================================================
   行的操作菜单（右键）—— 2026-10-24
   --------------------------------------------------------------------------
   用户决定：「列表中的各种功能确实不用显示，给右键菜单就行」。
   依据是 8 个成熟列表（foobar2000 / Columns UI / MusicBee / AIMP / Quod Libet /
   Spotify / Apple Music / 点歌机 Songify）的实测与文档：没有一家把播放/删除/收藏
   常驻在行内。常驻 5 个控件在 1016px 的宽列表里吃掉约 380px（歌名只剩 199px），
   在 344px 的队列栏里更是把行挤成好几层。

   **为什么放在这里**：control.js 由多个互不共享作用域的 IIFE / 面模块组成，
   队列行、已播放行、已收录行分属不同模块，所以要有一个大家都能拿到的入口。
   这里按本文件既有的 `window.__nekofm*` 约定挂到 window 上。
   旧版面已整体下线：`/console` 是唯一控制台，列表右键菜单无条件可用。
   ========================================================================== */
(function attachCtxMenu() {
  let el = null;

  function ensure() {
    if (el) return el;
    el = document.createElement('div');
    el.id = 'v2ctx';
    el.hidden = true;
    document.body.appendChild(el);
    const close = () => { el.hidden = true; };
    // 捕获阶段：点在菜单外任何地方、Esc、滚列表、切窗口都收起来
    addEventListener('mousedown', (e) => { if (!el.contains(e.target)) close(); }, true);
    addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    addEventListener('blur', close);
    document.addEventListener('scroll', close, true);
    return el;
  }

  /** items: (['-'] | {label,title?,run,danger?,disabled?})[] */
  function openCtx(x, y, head, items) {
    const box = ensure();
    box.innerHTML = '';
    if (head) {
      const h = document.createElement('div');
      h.className = 'hd';
      h.textContent = head;
      box.appendChild(h);
    }
    for (const it of items) {
      if (!it) continue;
      if (it === '-') { const s = document.createElement('div'); s.className = 'sep'; box.appendChild(s); continue; }
      const b = document.createElement('button');
      b.className = 'it' + (it.danger ? ' danger' : '') + (it.disabled ? ' off' : '');
      b.textContent = it.label;
      if (it.title) b.title = it.title;
      if (it.disabled) b.disabled = true;
      b.onclick = () => {
        box.hidden = true;
        try { it.run(); } catch (e) {
          const msg = String((e && e.message) || e);
          if (window.__nekofmToast) window.__nekofmToast(false, msg); else console.error(msg);
        }
      };
      box.appendChild(b);
    }
    box.hidden = false;
    // 贴着光标但不许出窗口（最后一行的右键也要能用）
    const r = box.getBoundingClientRect();
    box.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 8)) + 'px';
    box.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 8)) + 'px';
  }

  window.__nekofmCtxMenu = { openCtx };
})();

(function () {
  const $ = (id) => document.getElementById(id);
  const coverEl = $('cover');
  if (coverEl) {
    coverEl.addEventListener('load', () => { coverEl.style.visibility = ''; });
    coverEl.addEventListener('error', () => { coverEl.style.visibility = 'hidden'; });
  }
  const api = async (body) => {
    const r = await fetch('/api/command', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({ ok: false, error: 'bad json' }));
    if (!j.ok) log('error', `${body.action} 失败：${j.error || (j.result && j.result.msg) || '未知'}`);
    return j;
  };
  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  };

  /**
   * **非阻塞**的结果提示（2026-09-26 替换掉 alert）。
   *
   * 为什么必须换掉 `alert()`：它是**模态、阻塞**的 —— 弹出来的时候整个页面的
   * JS 线程停住，10Hz 的状态渲染、按钮点击全都不响应。用户连点几下
   * （比如"播放"在引擎忙时会被拒）就会叠出好几个 alert，
   * 表现就是"页面卡死了"。而本项目的要求是**本地控制必须实时响应**。
   *
   * 改成写进右下角日志（本来就在显示），不打断任何操作。
   */
    const toast = (ok, text) => {
      try { window.__nekofmLog && window.__nekofmLog(ok ? 'info' : 'warn', String(text)); }
      catch { /* 忽略 */ }
      // v2 界面把 `#log` 盒子藏起来了，光写那儿等于没写：再送一份给主进程日志，
      // 「审核诊断 → 日志」和 logs.txt 才看得见（2026-11-13 用户实测的坑）。
      try { api({ action: 'clientLog', level: ok ? 'info' : 'warn', text: String(text) }).catch(() => {}); }
      catch { /* 页在卸载 */ }
    };

    /**
     * 诊断留痕：页面日志 + 主进程日志各写一份。
     *
     * 为什么不能只用 `log()`：v2 把 v1 的 `#log` 藏了，用户在界面上永远看不到
     * —— 2026-11-13「点配词选完文件毫无反应」就是这个看不见的盒子造成的。
     * 关键分支（尤其是失败分支）走这里，出问题至少有据可查。
     */
    const report = (text, level = 'info') => {
      log(level === 'error' ? 'warn' : level, text);
      try { api({ action: 'clientLog', level, text: String(text) }).catch(() => {}); }
      catch { /* 页在卸载 */ }
    };

  /**
   * **页面内确认框**（2026-09-27 替换掉原生 `confirm()`）。
   *
   * 为什么必须换掉（用户实测报告）：Electron 里的 `confirm()` 是**系统模态对话框**，
   * 在 Windows 上关掉之后窗口会**收不到键盘输入** —— 光标还在点歌框里闪，
   * 但打字毫无反应，必须让窗口失去焦点再回来才恢复。
   * 触发场景极不直观："清理掉非已保存音乐的缓存之后，点歌框就打不了字了"。
   *
   * `alert()` 早就因为同类问题换成了 toast（见上面的注释），`confirm()` 是漏网的那批。
   * 和 toast 相反，确认框**必须**阻断用户（删缓存这类不可逆操作不该盲点），
   * 所以做成"页面内的模态"：挡操作、不挡主线程，也完全不碰系统焦点。
   *
   * @param {string} message 支持 \n 换行（CSS 用 white-space: pre-wrap）
   * @returns {Promise<boolean>} 确定 → true；取消 / Esc / 点遮罩 → false
   */
  function confirmDialog(message) {
    const mask = $('confirmMask');
    if (!mask) return Promise.resolve(window.confirm(message));   // 老页面兜底
    const btnOk = $('confirmOk');
    const btnCancel = $('confirmCancel');
    $('confirmText').textContent = String(message == null ? '' : message);
    const prevFocus = document.activeElement;
    mask.hidden = false;
    try { btnOk.focus(); } catch { /* 忽略 */ }

    return new Promise((resolve) => {
      const done = (val) => {
        mask.hidden = true;
        document.removeEventListener('keydown', onKey, true);
        mask.removeEventListener('mousedown', onMask);
        btnOk.onclick = null;
        btnCancel.onclick = null;
        /**
         * **把焦点还给原来的元素**。删缓存这类操作常从列表行的按钮点起，
         * 焦点丢到 body 之后用户接着敲键盘就全落在空气里 —— 这也是
         * "点歌框打不了字"的另一半原因。
         */
        try { if (prevFocus && prevFocus.focus) prevFocus.focus(); } catch { /* 忽略 */ }
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); done(false); }
      };
      // 只有点"遮罩本身"才算取消；点框内不关（免得误点正文就退出）
      const onMask = (e) => { if (e.target === mask) done(false); };
      btnOk.onclick = () => done(true);          // 确定按钮默认聚焦 → 回车即确定
      btnCancel.onclick = () => done(false);
      document.addEventListener('keydown', onKey, true);
      mask.addEventListener('mousedown', onMask);
    });
  }
  window.__nekofmConfirm = confirmDialog;   // 第二个 IIFE（新版面板）也要用

  // ------------------------------------------------------------------ 日志
  const logBox = $('log');
  /**
   * 日志输出。同时挂到 window 上，让**别的 IIFE**（新版面板那一块）也能写日志 ——
   * 它里面的 alert 都换成了 toast（见上面的说明）。
   */
  function log(level, text) {
    const d = document.createElement('div');
    d.className = level;
    d.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
    logBox.prepend(d);
    while (logBox.childElementCount > 200) logBox.lastElementChild.remove();
    // v2 把旧 #log 折进了「说明」。info / 错误除了进日志，还要在页面里冒泡；
    // 否则大量旧按钮（连接弹幕、保存凭据、复制地址、缓存清理…）点完像没反应。
    // 只读启动自检的“控制台已就绪”不冒泡，免得上线先糊一条提示。
    const isBootLine = String(text) === 'NekoFM 控制台已就绪';
    if (!isBootLine && typeof window.__nekofmShowToast === 'function') {
      try { window.__nekofmShowToast(level === 'info', String(text)); } catch { /* 提示失败不影响日志与业务 */ }
    }
  }
  window.__nekofmLog = log;   // 供其它 IIFE（新版面板）写日志用
  /**
   * 同理把 toast 也暴露出去。
   *
   * 为什么必须暴露（2026-10-16 用户实测）：`newPanels()` 那个 IIFE 里 9 处
   * 都写了 `toast(...)`，但 `toast` 只在这个 IIFE 里定义 —— 严格模式下
   * 那是 `ReferenceError: toast is not defined`。而它**几乎总是出现在
   * `await 某命令` 之后、`onChanged()` 之前**，异常一抛，后面的刷新就没了：
   * 「缓存」按钮因此永远停在"缓存中…"（缓存成功与否都停）。
   */
  window.__nekofmToast = toast;

  let config = null;
  let state = null;
  /**
   * 竖刻度音量控件（2026-10-13）。
   *
   * 为什么音量控件是**共享模块**：控制台底部栏与播放核心窗都要它，而
   * "每格 2%""面板向上弹出""动态音量开关"这些约束只要两边各写一遍就必然走样。
   * 挂载在下面的接线区（`dial = window.NekoVolumeDial.mount(...)`），
   * 这里先声明是因为 10Hz 的 renderState 要回填它。
   */
  let dial = null;
  /** 动态音量的最近读数（由 state.player.autoGain 来；测量在播放核心窗做） */
  let agcReading = { db: null, gainDb: null, live: false, capped: false };

  /**
   * 底部歌词条（2026-09-26 加）。
   *
   * 与直播姬叠加层**共用同一份 lyric-sync.js 与同一条 SSE**，所以
   * "显示哪一行、唱到第几个字"必然一致 —— 不会出现控制台和画面不同步。
   *
   * 渲染策略（照抄叠加层踩过的经验）：
   *   · 行没变 → 只改一个 CSS 变量（进度填充），**零 DOM 重建**
   *   · 行变了 → 只改 3 个 textContent
   *   · 位置**直接用上报值**，不做本地外推：position 由播放核心 5Hz 上报、状态 10Hz 广播，
   *     外推会在每个广播周期里先推进、再被新快照拉回去，换行点就会闪回。
   *     控制台歌词条与叠加层**都栽过这个坑**（见 overlay.js 的 currentPosition 注释）。
   */
  const SNAP = { position: 0, serverTime: Date.now(), paused: true, timeline: null, diag: null, hasLyric: false, rev: -1 };
  const strip = { el: null, panel: null, preview: null, prev: null, cur: null, trans: null, next: null, on: false, lastIdx: -2, lastCfgSig: null, lastRev: -1, raf: 0 };

  function onLyrics(m) {
    // 歌词是"大对象、低频变"（只在 rev 变化时推），收到就整体换掉
    if (m.rev === SNAP.rev) return;
    SNAP.rev = m.rev;
    SNAP.timeline = m.timeline || null;
    /**
     * 强制重画。**这里不要动 `strip.lastRev`** —— 那个字段由渲染帧自己推进
     * （`tickLyricStrip` 靠 `lastRev !== SNAP.rev` 判断"换歌了，整条重画"）。
     * 在这一起改掉的话，这个信号当场就被吃掉了。
     */
    strip.lastIdx = -2;
  }

  /* 队列的拉取与行渲染已搬进 face-live.js（段2 第五刀）：那里管 queueView、
     防乱序 seq 和「内容没变不重建 DOM」的签名比较，宿主只调 live.renderQueue(s)。 */

  /**
   * 「保存到已收录曲目」按钮（队列 / 已播放 / 已收录三处共用）。
   *
   * 用户要求"点了要有实时反馈"：成功之后按钮**立刻**变成「已收录 ✓」并禁用，
   * 而不是只在右下角日志里写一行。已经在已收录里的（服务端算好的 `saved`
   * 字段）一上来就画成已收录态 —— 不用点也知道这首留过没有。
   */
  function mkKeepButton({ saved, title, onAdd }) {
    const b = document.createElement('button');
    const markSaved = () => {
      b.textContent = '已收录 ✓';
      b.disabled = true;
      b.title = '已经在「已收录曲目」里了';
      b.style.borderColor = '#2c8a4b';
      b.style.color = '#7fe0a3';
    };
    const markIdle = () => {
      b.textContent = '保存到已收录曲目';
      b.disabled = false;
      b.title = title || '保存到「已收录曲目」，开播时作为闲时播放的来源';
      b.style.borderColor = '';
      b.style.color = '';
    };
    if (saved) markSaved(); else markIdle();
    b.onclick = async () => {
      b.disabled = true;
      b.textContent = '保存中…';
      let r = null;
      try { r = await onAdd(); } catch { /* 网络异常按失败处理 */ }
      const d = (r && r.result) || {};
      // 「已经在里面了」不算失败：用户的意图本来就达成了
      if (d.ok || /已经在/.test(d.msg || '')) {
        markSaved();
        toast(true, d.ok ? `已保存到已收录曲目：${d.name}` : d.msg);
        window.__nekofmRefreshLists && window.__nekofmRefreshLists();
        return;
      }
      markIdle();
      toast(false, '保存到已收录曲目失败：' + (d.msg || '未知原因'));
    };
    return b;
  }
  window.__nekofmMkKeepButton = mkKeepButton;   // 队列行与曲库面的列表共用同一套按钮
  // window.__nekofmRefreshQueue 由 face-live.js 挂（队列已搬进那个模块）

  // ------------------------------------------------------------------ 渲染
  function renderState(s) {
    state = s;
    // 声音处理卡片（assets/ui/audio-fx-ui.js）据此展示当前曲目的响度归一化状态；未加载时无操作。
    if (typeof window.__nekofmOnPlayerState === 'function') {
      try { window.__nekofmOnPlayerState(s); } catch (e) { /* 卡片异常不影响主状态渲染 */ }
    }
    /**
     * 「关于」卡里的版本号。**只从状态里拿**（主进程 `statePayload()` 补的 `version`），
     * 不在前端写死 —— 写死就一定会和实际跑的版本对不上。
     * 变化时才写 DOM（状态约 10Hz 刷新，没必要每次都碰）。
     */
    const aboutVer = $('aboutVer');
    if (aboutVer && s.version && aboutVer.dataset.v !== s.version) {
      aboutVer.dataset.v = s.version;
      aboutVer.textContent = 'v' + s.version;
    }
    const pb = s.playback || {};
    // 歌词条插值要用的播放快照：position + serverTime + paused
    // （服务端约 5Hz 报进度，靠 serverTime 在本地外推，60fps 平滑）
    SNAP.position = pb.position || 0;
    SNAP.serverTime = s.serverTime || Date.now();
    SNAP.paused = pb.status !== 'playing';
    // 没有歌词时把原因也带出来（"限流" / "没匹配上" 和 "这首歌本来就没词" 是两回事）
    SNAP.diag = (s.lyric && s.lyric.diag) || null;
    SNAP.hasLyric = !!(s.lyric && s.lyric.count);

    // 顶部 pill 只反映"cookie 在不在"；**详细状态（昵称/VIP）由 checkNeteaseStatus 写**。
    // 一旦核验过就以核验结果为准，否则状态广播每 100ms 会把它覆盖掉。
    // 限流冷却中：明确告诉用户在等什么（而不是让"点歌中…"一直挂着）
    const cool = s.netease && s.netease.coolLeft;
    if (cool > 0) {
      $('stNet').dataset.verified = '1';
      $('stNet').textContent = `网易云 限流冷却 ${cool}s`;
      $('stNet').className = 'pill off';
    }
    if (!$('stNet').dataset.verified) {
      $('stNet').textContent = '网易云 ' + (s.netease && s.netease.loggedIn ? '已登录' : '未登录');
      $('stNet').className = 'pill ' + (s.netease && s.netease.loggedIn ? 'ok' : 'off');
    }
    // 酷狗 pill：只反映 token 在不在（酷狗没有免密的会员状态端点，不敢标"会员"）
    if ($('stKugou') && !$('stKugou').dataset.verified) {
      const kg = !!(s.kugou && s.kugou.loggedIn);
      $('stKugou').textContent = '酷狗 ' + (kg ? '已登录' : '未登录');
      $('stKugou').className = 'pill ' + (kg ? 'ok' : 'off');
    }
    /**
     * 弹幕状态。这里**只写房间的直播状态**，不再断言"收不到弹幕"。
     *
     * 历史：曾经写成「未开播·不收弹幕」，依据是"未开播房间 12 秒 0 条、直播中 46 条"。
     * 2026-10-25 实测推翻了这条 —— 官方开放平台通道在**未开播时也能收到弹幕并点歌**
     * （用户实测通过）。那次"收不到"的真因是二进制帧被当成 Blob 丢了（见 commit
     * 28ed336），跟开播状态无关。所以现在改成只说状态：收到就会计数、就会生效。
     */
    if (s.room) {
      const ls = s.room.liveStatus;
      const suffix = ls === 1 ? '' : (ls === 2 ? '（轮播）' : (ls == null ? '' : '（未开播）'));
      const via = s.room.via;
      const viaShort = via === 'openlive' ? '开放平台' : (via === 'browser' ? '浏览器' : '直连');
      /**
       * 把"认出主播是谁"写进 tooltip。
       * 用户反馈过"我本身就是主播，打指令却说我没权限" —— 有这个就能一眼看出
       * 是"没认出主播"还是"认成了别人"，不用翻日志。
       */
      const anchor = s.room.anchor || {};
      const anchorTxt = anchor.uid
        ? `已认出主播：${anchor.name || '(昵称待首条弹幕)'} · uid ${anchor.uid}`
        : '还没认到主播 uid（房间信息未返回）—— 主播权限会退化为"仅房管"';
      $('stRoom').textContent = `弹幕 房间 ${s.room.roomId}（${viaShort}）${suffix}`;
      $('stRoom').className = 'pill ' + (ls === 1 ? 'ok' : (ls == null ? 'ok' : ''));
      $('stRoom').title = (ls === 1 ? '' : 'B站不保证在未开播/轮播时推送弹幕：连上是正常的，收到一条就计数、就生效。开播后一般更稳。') + '\n' + anchorTxt;

      /**
       * 通道说明。**房间号输入框的启用/禁用不在这里管** —— 那由通道单选按钮
       * （`applyDmModeUI`）统一决定。否则状态每次刷新都会把用户刚点的选择覆盖掉。
       * 这里只负责把"**实际正在用哪条通道**"如实写出来（它和用户选的可能不同：
       * 选了 openlive 但凭据不全时会回落浏览器）。
       */
      $('roomViaTip').innerHTML = via === 'openlive'
        ? `当前走 <b>官方开放平台</b>通道：房间由<b>主播身份码</b>绑定，固定为 <b>${s.room.roomId}</b>，
           上面的房间号<b>不生效</b>（要换房间得去开放平台换身份码）。`
        : (via === 'browser'
          ? '当前走<b>浏览器通道</b>：房间号生效，可以连任意直播间。'
          : '当前走 <b>Node 直连</b>：B站风控基本会拒收，建议用开放平台凭据（最稳）或浏览器通道。');
    } else {
      $('stRoom').textContent = '弹幕 未连接';
      $('stRoom').className = 'pill off';
      $('roomViaTip').textContent = '';
      $('stRoom').title = '';
    }
    $('stPlay').textContent = '播放 ' + pb.status + (pb.error ? '（' + pb.error + '）' : '');
    $('stPlay').className = 'pill ' + (pb.status === 'playing' ? 'ok' : pb.status === 'error' ? 'off' : '');
    // 歌词状态：没有歌词时把**原因**也显示出来。
    // 否则用户只看到"0 行"，根本分不清是没这首歌的歌词、还是网易云限流
    // （这件事真实发生过，让人以为程序坏了）。
    const ly = s.lyric || {};
    const n = ly.count || 0;
    if (n > 0) {
      $('stLyric').textContent = `歌词 ${n} 行`;
      $('stLyric').className = 'pill ok';
      $('stLyric').title = '';
    } else if (ly.diag && ly.diag.reason) {
      const limited = /操作频繁|请稍候|频繁/.test(ly.diag.reason);
      $('stLyric').textContent = limited ? '歌词 被网易云限流' : '歌词 无';
      $('stLyric').className = 'pill ' + (limited ? 'off' : '');
      $('stLyric').title = ly.diag.reason + (ly.diag.keyword ? `（搜索词：${ly.diag.keyword}）` : '');
    } else {
      $('stLyric').textContent = '歌词 0 行';
      $('stLyric').className = 'pill';
      $('stLyric').title = '';
    }

    const t = s.track;
    $('name').textContent = t ? (t.name || t.title || '—') : '—';
    $('artist').textContent = t ? (t.artistText || (t.artists || []).join(' / ') || '') : '';
    $('srcTag').textContent = t ? ({ netease: '网易云', kugou: '酷狗', local: '本地', bilibili: 'B站' }[t.source] || t.source) : '—';
    $('lyricTag').textContent = s.lyric
      ? ('歌词来源 ' + ({ manual: '手动配词', 缓存: '缓存' }[s.lyric.source] || s.lyric.source || '无'))
      : '—';
    /**
     * 封面取**服务端统一解析过**的那一份（`nowPlaying.cover`），不要用原始的 `track.cover`。
     *
     * 踩过的坑（2026-09-26 用户："控制台播放器中封面依然裂的（覆盖层中有了）"）：
     * 覆盖层读的是 `nowPlaying.cover`，控制台读的是 `track.cover` ——
     * 两者**不是一回事**：
     *   · `nowPlaying.cover` 走 `engine.coverUrlFor()`：本地曲目会补成
     *     `/stream/cover` 代理地址；历史坏的网易云封面（手拼成 404 的那种）会被修好
     *   · `track.cover` 是**原始字段**：本地曲目为空、老数据里可能是坏 URL
     * 于是同一首歌在覆盖层正常、在控制台却是裂的。
     */
    const coverUrl = (s.nowPlaying && s.nowPlaying.cover) || (t && t.cover) || '';
    if (coverUrl) {
      // 状态每 100ms 重绘一次：同一地址只赋一次 src。反复赋同一个 src 也会让浏览器
      // 重新加载图片（实测 15 次赋值触发 15 次 load），坏图则会不停闪裂图图标。
      if (coverEl.dataset.want !== coverUrl) {
        coverEl.dataset.want = coverUrl;
        coverEl.style.visibility = '';
        coverEl.style.display = 'block';
        coverEl.src = coverUrl;
      }
    } else {
      delete coverEl.dataset.want;
      coverEl.removeAttribute('src');
      coverEl.style.display = 'none';
    }
    const dur = pb.duration || (t && t.duration) || 0;
    $('time').textContent = `${fmt(pb.position)} / ${fmt(dur)}`;
    $('prog').style.width = dur ? Math.min(100, (pb.position / dur) * 100).toFixed(1) + '%' : '0%';

    /* 队列（当前播放列表）已整体搬进 face-live.js（段2 第五刀）。
       那里管三件事：queueView 缓存、按 rev 拉完整队列（防乱序）、
       「内容没变不重建 DOM」的签名比较 —— 宿主这边只递一个 state 过去。
       行内控件 / 右键菜单也都在那个模块里，这里不再重复。 */
    live.renderQueue(s);

    // 提示
    if (s.notices && s.notices.length) {
      const newest = s.notices[0];
      if (renderState._last !== newest.at) {
        renderState._last = newest.at;
        log(newest.level || 'info', newest.text);
      }
    }

    // 计数变化驱动的列表刷新（从 state.counts 来，避免各页自己去数）
    if (s.counts) {
      /**
       * **计数变了就刷列表**。
       *
       * 「已播放」归 face-library.js，「已收录」归 face-collection.js（都监听各自
       * 的 window.__nekofmSync* 钩子）。计数一变立刻拉列表，两者永远一致。
       */
      if (s.counts.history !== renderState._lastHist) {
        renderState._lastHist = s.counts.history;
        if (window.__nekofmSyncHistory) window.__nekofmSyncHistory();
      }
      if (s.counts.saved !== renderState._lastSaved) {
        renderState._lastSaved = s.counts.saved;
        if (window.__nekofmSyncSaved) window.__nekofmSyncSaved();
      }
      if (window.__nekofmPaintLive && !window.__nekofmPaintLive._busy) {
        window.__nekofmLastStreaming = !!s.streaming;
        window.__nekofmPaintLive(s.streaming, s.counts.saved);
      }
    }
    if (s.cache && s.cache.dir) { const el = $('cacheDirNow'); if (el) el.textContent = '当前目录：' + s.cache.dir; }

    // 黑名单与已导入歌单（低频变化，但列表不长，随状态一起刷即可）
    renderBlacklist(s.blacklist);
    renderImported(s.playlists);
    // 「歌词配错」按钮 + 被禁名单（2026-10-16）：低频变化，同样随状态刷
    renderLyricBan(s.lyric, s.lyricBan);

    // 播放器：模式 / 静音 / 收藏 / 闲时 / 缓存
    if (s.player) {
      live.highlightMode(s.player.mode);
      // 静音不再有独立按钮：喇叭图标与百分比合成在音量控件里（点了直接静音）
      $('btnFavorite').textContent = s.favorited ? '★ 已收藏' : '☆ 收藏';
      // 音量控件回填（服务端记着的值）—— 不回填的话每次开机都停在 100%
      // 动态音量：开关/目标/实时读数一起回填（读数只有播放核心窗测得出来，
      // 控制台显示的是它 2Hz 报上来的值）
      if (s.player.autoGain) {
        agcReading = {
          autoGain: { enabled: !!s.player.autoGain.enabled, targetDb: s.player.autoGain.targetDb },
          db: s.player.autoGain.db == null ? null : s.player.autoGain.db,
          gainDb: s.player.autoGain.gainDb == null ? null : s.player.autoGain.gainDb,
          live: !!s.player.autoGain.live,
          capped: !!s.player.autoGain.capped,
        };
      }
      syncVolSlider(s.player.volume, s.player.muted);
      syncAgcBar();
      const badges = [];
      if (s.player.playingIdle) badges.push('闲时歌单');
      if (s.player.cached) badges.push('来自缓存');
      if (s.player.muted) badges.push('静音');
      if (s.favoritesCount) badges.push(`收藏 ${s.favoritesCount}`);
      $('npBadges').textContent = badges.length ? '· ' + badges.join(' · ') : '';
    }
    if (s.favoritesCount != null && state && state.track) {
      // 收藏按钮状态由 setConfig 广播的 favorites 决定，这里只在本地已知时更新
    }
    // 闲时设置（直播闲时播放）整块归 face-playlists.js：这里只在配置**真的变了**时
    // 通知它重新取数，避免 10Hz 状态广播覆盖用户正在编辑但未保存的草稿。
    const idleSig = JSON.stringify(s.idle || {}) + '|' + JSON.stringify((s.playlists || []).map((p) => p.id));
    if (idleSig !== renderState._idleSig) {
      renderState._idleSig = idleSig;
      if (typeof window.__nekofmOnIdleState === 'function') {
        try { window.__nekofmOnIdleState(s.idle); } catch (e) { console.error('[control] 通知闲时设置失败', e); }
      }
    }
    // 缓存只刷摘要 + 批量缓存进度；详细列表按需拉（见 refreshCacheList）
    if (s.cache) {
      fillCacheSummary(s.cache);
      // 跨 IIFE 调用（该函数定义在下面的 newPanels 里）
      if (window.__nekofmPaintCacheBusy) window.__nekofmPaintCacheBusy(s.cache.prefetch);
    }

    // 设备下拉（由播放核心页上报）—— 数据本来就在状态里，直接用它，不再轮询
    if (window.__nekofmRefreshDevices && (s.playerDevices || (s.player && s.player.deviceId))) {
      window.__nekofmRefreshDevices(s);
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // strokeHint（描边宽度提示文案）随「歌词叠加层」表单一起搬进了 face-overlay.js

  // ------------------------------------------------------------------ SSE
  /**
   * SSE 连接：**单连接 + 断开后退避重连**（2026-09-26 修）。
   *
   * 不能只靠 EventSource 自己的自动重连：它 error 后立刻重连，服务端可能还没
   * 回收旧连接。Chromium 对同一 host 只有 6 条并发连接，每条 SSE 都长占一条，
   * control / player / 每个预览窗各一条 —— 重连一堆积就把连接池吃光，
   * 表现就是"按钮全都没反应"。这里显式 close + 退避，保证任一时刻只有一条。
   */
  let es = null;
  let esRetry = 0;
  function connect() {
    if (es) { try { es.close(); } catch { /* 忽略 */ } es = null; }
    es = new EventSource('/events');
    es.onopen = () => { esRetry = 0; };
    es.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'state') renderState(m);
      else if (m.type === 'lyrics') { onLyrics(m); }
      else if (m.type === 'config' && m.overlay) {
        fillOverlayForm(m.overlay);
        // 歌词条要用同一套歌词内容设置（主题/翻译），所以得记住它；
        // 外观（字体/字号/颜色/描边）是歌词条自己的 strip* 键，面板保存时自己应用。
        config = config || {};
        config.overlay = m.overlay;
      }
    };
    es.onerror = () => {
      try { es.close(); } catch { /* 忽略 */ }
      es = null;
      const delay = Math.min(1000 * 2 ** esRetry, 15000);
      esRetry++;
      setTimeout(connect, delay);
    };
  }

  // ------------------------------------------------------------------ 交互
  const on = (id, ev, fn) => { const e = $(id); if (e) e.addEventListener(ev, fn); };

  // ------------------------------------------------ 叠加层面（已搬到模块）
  /*
   * 段 2 第二刀：叠加层预览三键 + 歌词叠加层表单 + 播放器信息栏表单
   * 全部搬进 `/assets/ui/face-overlay.js`。这里只负责把它接上，并拿到
   * `fillOverlayForm` —— 服务端推 config 时（下面 connect 的 'config' 分支）
   * 和启动时（boot 里）都要用它把表单刷成当前值。
   */
  const overlayFace = (window.__nekofmFaces && typeof window.__nekofmFaces.overlay === 'function')
    ? window.__nekofmFaces.overlay({ $, api, log, on })
    : null;
  if (!overlayFace) {
    log('error', '/assets/ui/face-overlay.js 没加载 —— 叠加层预览与两个表单会没反应');
  }
  const fillOverlayForm = (o) => { if (overlayFace) overlayFace.fillOverlayForm(o); };

  on('btnShowPlayer', 'click', () => api({ action: 'showPlayerWindow' }));
  on('btnClearQ', 'click', () => api({ action: 'clearQueue' }));
  const copyText = async (txt, what) => {
    try { await navigator.clipboard.writeText(txt); log('info', `${what}已复制：${txt}`); }
    catch { log('error', '复制失败，请手动选中复制'); }
  };
  on('copyAddr', 'click', () => copyText($('addr').textContent, '歌词叠加层地址'));
  on('copyAddrInfo', 'click', () => copyText($('addrInfo').textContent, '信息卡片地址'));
  on('copyAddrBoth', 'click', () => copyText(location.origin + '/overlay', '合并地址'));
  /**
   * 「关于」卡（2026-10-25 用户要求）。
   * 文案（作者 / 授权 / 地址）写在 control.html 里 —— 它们是稳定事实，和 README / NOTICE
   * 同一份；**版本号不写死**，由状态推送填（见 renderState 顶部）。
   * 两个链接用系统浏览器打开：Electron 的窗口没有地址栏，在窗口内跳走就回不来了。
   */
  const REPO_URL = 'https://github.com/7starsseeker/nekofm';
  const RELEASES_URL = REPO_URL + '/releases';
  on('btnAboutReleases', 'click', () => api({ action: 'openExternal', url: RELEASES_URL }));
  on('btnAboutRepo', 'click', () => api({ action: 'openExternal', url: REPO_URL }));
  on('btnAboutCopy', 'click', () => copyText([
    `NekoFM ${state && state.version ? 'v' + state.version : '(版本未知)'}`,
    '作者：7starsseeker（NekoFM contributors）',
    '授权：Apache License 2.0',
    '发布页：' + RELEASES_URL,
    '源码：' + REPO_URL,
  ].join('\n'), '版本信息'));
  /**
   * 竖刻度音量控件（2026-10-13 换掉原来的 72px 横条）。
   *
   * 用户要求：横条 → 按钮，鼠标移上去弹出**竖着的、带刻度的**音量条（更长），
   * 并且按每格 2% 走。控件本体在 `/shared/volume-dial.js`
   * （控制台与播放核心窗**共用同一份实现**），这里只接四件事：
   * 改音量、切静音、切动态音量、把状态回填进去。
   *
   * 2026-10-13 第二次调整（用户反馈"喇叭图标、百分比、动态音量状态三个按钮整合一下"）：
   * 栏里只剩**一个**按钮（🔊 + 百分比），点击＝静音开关、悬停＝展开竖条；
   * 动态音量的开关与 dB 读数都收进弹出面板。
   */
  dial = window.NekoVolumeDial.mount($('volSlot'), {
    volume: 1,
    showAgc: true,
    // 音量是高频拖动 → 服务端那边走防抖落盘（见 main/commands.js 的 setVolume）
    onVolume: (v) => { api({ action: 'setVolume', volume: v }); },
    // 用 setMuted 带上明确的目标值（而不是 toggleMute）：控件的本地状态已经翻转了，
    // 两边各翻一次万一不同步，图标就会和实际值反着显示
    onMute: (m) => { api({ action: 'setMuted', muted: m }); },
    onAutoGain: (g) => { api({ action: 'setAutoGain', enabled: g.enabled, targetDb: g.targetDb }); },
  });

  /**
   * 把服务端记着的音量/静音/动态音量**回填**成界面状态。
   *
   * 2026-09-26 用户反馈："每次启动程序进去音量都是 100%"。
   * 音量本身其实存住了（`config.player.volume`，实测 0.37），问题在于控件
   * **只有出没有进** —— 于是每次开机都停在 HTML 里的默认值。后果不只是"看着不对"：
   * 从 100% 往下拖一点，设进去的是 0.9x，音量会**突然变响**
   * （看起来像没记住，其实是拖错了基准）。
   *
   * 拖动过程中不回填滑块（`activeElement` 判据在控件内部），否则 10Hz 的
   * 状态广播会在手指按着的时候把滑块拽回去。动态音量的读数也走这里 ——
   * 它由播放核心窗测量、经 state 广播回来，控制台只是显示。
   */
  function syncVolSlider(volume, muted) {
    if (!dial) return;
    dial.update(Object.assign({}, agcReading, {
      volume: volume == null ? undefined : volume,
      muted: muted == null ? undefined : muted,
    }));
  }

  /**
   * 底部栏传输控件右边那枚动态音量读数（用户 2026-10-13 指定的位置）。
   *
   * 数据只有一个来源：`engine.state().player.autoGain` —— 由播放核心窗 2Hz 上报
   * （控制台自己没有 `<audio>`，测不出电平）。所以这里**只显示、不计算**。
   * 开关没开就整块 hidden：不然常温下底部栏白占一块地方。
   */
  function syncAgcBar() {
    const el = $('agcBar');
    if (!el) return;
    const on = !!(agcReading.autoGain && agcReading.autoGain.enabled);
    if (!on) {
      if (!el.hidden) { el.hidden = true; el.className = 'pill pb-agc'; }
      return;
    }
    const fmt = (v) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(1) : '—');
    let tx;
    if (agcReading.db == null) tx = '动态音量 测量中…';
    else if (!agcReading.live) tx = '动态音量 安静段（不追）';
    else tx = `动态音量 ${fmt(agcReading.db)} dBFS · 增益 ${fmt(agcReading.gainDb)} dB`;
    el.className = 'pill pb-agc' + (agcReading.capped ? ' capped' : '');
    el.hidden = false;
    $('agcBarTx').textContent = tx + (agcReading.capped ? ' · 已达上限' : '');
  }

  // ------------------------------------------------ 直播台面：队列 / 点歌 / 传输 / 直播状态
  /**
   * 段2 第五刀：这四块已搬进 `assets/ui/face-live.js`。
   * 它们都是"一次点击 → 一次 API 调用"的直筒子逻辑，搬走之后宿主这里只剩接线。
   * 少了那个 script 必须**响亮报错**，不能让按钮静默失效（这正是拆模块最容易出的坏法）。
   */
  const liveFace = (window.__nekofmFaces && typeof window.__nekofmFaces.live === 'function')
    ? window.__nekofmFaces.live({
      $, api, log, on, esc: escapeHtml, toast,
      getState: () => state,
      mkKeepButton,
    })
    : null;
  if (!liveFace) log('error', '/assets/ui/face-live.js 没加载 —— 队列、点歌、传输控件、直播状态按钮都会没反应');
  /** 模块缺席时的哑实现：界面还在，但不能因为一个 throw 把整条 renderState 拖死 */
  const live = liveFace || {
    refreshQueue() {}, renderQueue() {}, highlightMode() {}, paintLive() {}, setLive() {},
  };

  // ---- 歌单导入
  /**
   * @param {'saved'|'queue'} mode
   *   saved（默认）→ 汇入「已收录曲目」，不打断正在播/正在排的点歌
   *   queue        → 整单排进当前播放列表
   */
  async function doImportPlaylist(mode = 'saved') {
    const input = $('plInput').value.trim();
    if (!input) {
      toast(false, '请先输入网易云歌单 ID、链接或分享短链');
      try { $('plInput').focus(); } catch { /* 忽略 */ }
      return;
    }
    const limit = Number($('plLimit').value) || 0;
    const toQueue = mode === 'queue';
    toast(true, toQueue ? '正在导入并整单排进当前队列…' : '正在导入到「已收录曲目」…');
    const r = await api({
      action: 'playlistImport', input, limit,
      toSaved: !toQueue, autoQueue: toQueue, filterBlacklist: true,
    });
    const res = r.result || {};
    if (!res.ok) { toast(false, '导入失败：' + (res.msg || r.error || '未知')); return; }
    const p = res.playlist || {};
    let msg = `《${p.name}》已取到 ${p.fetched} 首（歌单共 ${p.trackCount} 首）`;
    // 网易云只给了一部分（多半是没登录）——必须说清，否则用户只会看到"怎么才几首"
    if (res.truncated) msg += '　⚠️ 网易云没给全，登录网易云后可重导';
    if (res.blockedCount) {
      msg += `；黑名单拦下 ${res.blockedCount} 首` + (res.blockedPreview && res.blockedPreview.length
        ? '：' + res.blockedPreview.map((b) => b.name).join(' / ') : '');
    }
    if (!toQueue) msg += `；已收录 ${res.savedAdded} 首${res.savedDup ? `（跳过重复 ${res.savedDup} 首）` : ''}`;
    else msg += `；已排进当前队列 ${res.queued} 首`;
    toast(!res.truncated, msg);
    if (!toQueue) refreshSavedList();
  }
  on('btnPlImport', 'click', () => doImportPlaylist('saved'));
  on('btnPlImportQueue', 'click', () => doImportPlaylist('queue'));
  on('plInput', 'keydown', (e) => { if (e.key === 'Enter') doImportPlaylist('saved'); });

  /**
   * 「我的歌单」列表：每个歌单两个动作。
   *
   * 2026-09-26 改：原来只有一个「入队」按钮，而且**硬编码 limit 50** ——
   * 100+ 首的歌单点一下就只进 50 首（再叠上服务端只给 10 首的老问题，体感就是"丢了"）。
   * 现在两个按钮都取全量（limit 0），默认入口是「保存到已收录曲目」。
   */
  on('btnMyPl', 'click', async () => {
    const box = $('plList');
    // 「读取中…」与失败/空态都用 lit 画，这样和列表本体是同一套渲染（段 2b）
    const paint = (rows, placeholder) => {
      if (!canLit()) return;
      const { html, render } = window.__nekofmLit;
      render(html`${placeholder
        ? html`<div class="tip">${placeholder}</div>`
        : rows.map((p) => html`<div>
            <span>${p.name}</span> <span class="tip">${p.trackCount} 首</span>
            <button title=${`把《${p.name}》整张保存到「已收录曲目」（取全量，不打断点歌）`}
              @click=${async () => {
                const rr = await api({ action: 'playlistImport', input: String(p.id), limit: 0, toSaved: true });
                const d2 = rr.result || {};
                if (d2.ok) {
                  toast(!d2.truncated, `《${(d2.playlist || {}).name || p.name}》已保存到已收录曲目 ${d2.savedAdded} 首`
                    + (d2.savedDup ? `（跳过重复 ${d2.savedDup} 首）` : '') + (d2.truncated ? '　⚠️ 网易云没给全' : ''));
                  refreshSavedList();
                } else toast(false, `《${p.name}》保存失败：${d2.msg || rr.error || '未知原因'}`);
              }}>保存到已收录曲目</button>
            <button title=${`把《${p.name}》整张排进当前播放列表（取全量）`}
              @click=${async () => {
                const rr = await api({ action: 'playlistImport', input: String(p.id), limit: 0, autoQueue: true, toSaved: false });
                const d2 = rr.result || {};
                if (d2.ok) toast(!d2.truncated, `《${(d2.playlist || {}).name || p.name}》已排进当前队列 ${d2.queued} 首${d2.truncated ? '　⚠️ 网易云没给全' : ''}`);
                else toast(false, `《${p.name}》入队失败：${d2.msg || rr.error || '未知原因'}`);
              }}>排进队列</button>
          </div>`)}`, box);
    };
    paint([], '读取中…');
    const r = await api({ action: 'neteaseMyPlaylists' });
    const list = (r.result && r.result.playlists) || [];
    if (!list.length) { paint([], '没有歌单（需先登录网易云）'); return; }
    paint(list.slice(0, 50), null);
  });

  on('btnConnRoom', 'click', async () => {
    const room = $('room').value.trim();
    if (!room) return;
    const r = await api({ action: 'connectDanmaku', roomId: room });
    if (r.ok) log('info', '弹幕已连接，真实房间号 ' + (r.result && r.result.room));
  });
  on('btnDiscRoom', 'click', () => api({ action: 'disconnectDanmaku' }));

  // ---- 弹幕通道：官方开放平台 / 浏览器
  /**
   * 两条通道是**互斥的两种模式**，由用户显式选：
   *   - `openlive`：官方开放平台。房间由**主播身份码绑定**，所以「房间号」这个框
   *                 对它没有意义 —— 选它就把房间号禁掉，免得用户以为填了能换房间。
   *   - `browser` ：系统 Edge/Chrome 通道，**房间号在这里才生效**，可以连任意直播间。
   */
  const dmMode = () => ($('dmOpenLive') && $('dmOpenLive').checked) ? 'openlive' : 'browser';
  function applyDmModeUI() {
    const openlive = dmMode() === 'openlive';
    $('room').disabled = openlive;
    $('btnConnRoom').disabled = openlive;
    $('olBox').hidden = !openlive;
  }
  async function switchDmMode(mode) {
    applyDmModeUI();
    const room = $('room').value.trim();
    log('info', mode === 'openlive' ? '切到「官方开放平台」通道…' : '切到「浏览器」通道…');
    try {
      const r = await api({ action: 'setDanmakuMode', mode, roomId: room || undefined });
      if (r.ok) log('info', `通道已切换（${r.result && r.result.mode}），房间 ${(r.result && r.result.room) || '?'}`);
    } catch (e) {
      log('error', '通道切换失败：' + (e && e.message));
    }
  }
  on('dmOpenLive', 'change', () => switchDmMode('openlive'));
  on('dmBrowser', 'change', () => switchDmMode('browser'));

  // 保存开放平台凭据（secret 留空 = 不改已存的那份）
  on('btnSaveOpenLive', 'click', async () => {
    const body = {
      action: 'setOpenLive',
      enabled: true,
      accessKeyId: $('olKeyId').value.trim(),
      accessKeySecret: $('olKeySecret').value.trim(),
      appId: $('olAppId').value.trim(),
      roomOwnerAuthCode: $('olAuthCode').value.trim(),
    };
    const missing = [];
    if (!body.accessKeyId) missing.push('access_key_id');
    if (!body.appId) missing.push('app_id');
    if (!body.roomOwnerAuthCode) missing.push('身份码');
    if (missing.length && !$('olKeySecret').placeholder.includes('已保存')) {
      missing.push('access_key_secret');
    }
    if (missing.length) {
      $('olInfo').textContent = '还缺：' + missing.join(' / ');
      return;
    }
    try {
      await api(body);
      $('olKeySecret').value = '';
      $('olInfo').textContent = '已保存并重连 ✓';
      log('info', '开放平台凭据已保存，正在按新凭据重连');
    } catch (e) {
      $('olInfo').textContent = '保存失败：' + (e && e.message);
      log('error', '开放平台凭据保存失败：' + (e && e.message));
    }
  });

  /* 网易云登录（扫码 / 登录窗 / 核验 / 登出 / cookie）已搬进 face-account.js。
     宿主只留下面的接线与两个转发；模块没加载时上面那行 log('error') 会说出来。 */
  const accountFace = (window.__nekofmFaces && typeof window.__nekofmFaces.account === 'function')
    ? window.__nekofmFaces.account({ $, api, log, on, confirm: confirmDialog })
    : null;
  if (!accountFace) { log('error', '/assets/ui/face-account.js 没加载 —— 网易云登录与输出设备下拉会没反应'); }
  const checkNeteaseStatus = (quiet) => (accountFace ? accountFace.checkNeteaseStatus(quiet) : Promise.resolve({}));
  const refreshDevices = (s) => { if (accountFace) accountFace.refreshDevices(s); };
  const fillAccountForm = (c) => { if (accountFace) accountFace.fillFromConfig(c); };

  /**
   * B站登录（视频字幕要用）。
   *
   * 两条路：登录窗扫码（省事，但要过 B站对自动化环境的检测）与 SESSDATA 粘贴
   * （一定可用，headless 下也能用）。哪条成了都会把 cookie 写进配置，
   * 之后字幕接口就能拿到列表了。
   */
  on('btnBiliLogin', 'click', async () => {
    $('biliStat').textContent = '等待登录窗完成…';
    log('info', '已打开 B站登录窗，请扫码或输入账号密码…');
    const r = await api({ action: 'biliBrowserLogin' });
    const res = r.result || {};
    if (res.ok && res.loggedIn) {
      $('biliStat').textContent = '✅ 已登录' + (res.nick ? '：' + res.nick : '');
      log('info', 'B站登录成功，视频的 CC/AI 字幕现在可以当歌词用了');
    } else {
      $('biliStat').textContent = res.msg || '未完成登录';
      log('error', 'B站登录未完成：' + (res.msg || '（可改用下面的 SESSDATA 粘贴框）'));
    }
  });

  on('btnBiliLogout', 'click', async () => {
    if (!await confirmDialog('登出 B站？\n\n会清掉本工具保存的 B站登录态（不影响你浏览器里的 B站登录）。\n之后视频歌词会回落到"按标题匹配网易云"。')) return;
    await api({ action: 'biliBrowserLogout' });
    $('biliStat').textContent = '已登出';
    log('info', '已登出 B站');
  });

  on('btnBiliCookie', 'click', async () => {
    const v = $('biliCookie').value.trim();
    if (!v) { log('error', '先粘贴 cookie 再保存'); return; }
    const r = await api({ action: 'biliSetCookie', cookie: v });
    const res = r.result || {};
    $('biliStat').textContent = res.loggedIn ? '✅ 已登录' + (res.nick ? '：' + res.nick : '') : '⚠️ cookie 已保存但核验未通过';
    log(res.loggedIn ? 'info' : 'error',
      res.loggedIn ? 'B站已登录' + (res.nick ? '：' + res.nick : '') + '，视频字幕可用' : 'B站 cookie 无效（没拿到 SESSDATA，或已过期）');
    if (res.loggedIn) $('biliCookie').value = '';
  });

  /* 播放设备下拉（含签名守卫、以及"重建时必须保留当前选择"那段坑）已搬进 face-account.js。 */

  // 叠加层表单已搬进 face-overlay.js（宿主侧只留一个 fillOverlayForm 转发，见上面接线）

  // refreshBoxHint / collectOverlay 也搬进了 face-overlay.js

  // btnSaveOverlay 现在由 face-overlay.js 处理（那里的 collectOverlay 才读真正的表单）

  // ------------------------------------------------------------------ 黑名单 / 歌单渲染
  const RULE_LABEL = { song: '歌曲ID', keyword: '关键词', artist: '歌手', bvid: 'BV号' };

  /**
   * 已导入歌单列表。
   *
   * **内容没变就不重建 DOM**（2026-09-26 修）：这个函数在 10Hz 的状态广播里被调用，
   * 旧版每次都 `innerHTML=''` 整块重建 —— 白耗主线程，而且按钮在
   * mousedown/mouseup 之间被换成新节点会导致 click 丢失（和队列列表同一类坑）。
   *
   * 2026-10-25（段 2b）：改成 lit patch 之后，那条 `dataset.sig` 签名缓存可以扔了 ——
   * lit 自己就是最小 diff，本来就不会动没变的节点。所以这里只保留 `canLit()` 闸门。
   */
  function renderImported(list) {
    const box = $('importedList');
    if (!box) return;
    if (!canLit()) return;                       // lit 还没到：这一帧不画，ready 后补
    const { html, render } = window.__nekofmLit;
    const rows = (list || []).slice().reverse();
    render(html`${rows.length === 0
      ? html`<div class="tip">还没有导入过歌单</div>`
      : rows.map((p) => html`<div>
          <span>${p.name}</span> <span class="tip">${p.trackCount} 首 · id ${p.id}</span>
          <button @click=${async () => {
            const r = await api({ action: 'playlistQueue', id: p.id, filterBlacklist: true });
            const res = r.result || {};
            if (res.ok) log('info', `《${res.name}》入队 ${res.queued}/${res.total} 首${res.blockedCount ? `（拦下 ${res.blockedCount}）` : ''}`);
          }}>入队</button>
          <button @click=${() => api({ action: 'playlistRemove', id: p.id })}>移除</button>
        </div>`)}`, box);
  }

  /**
   * 黑名单列表。
   *
   * **内容没变就不重建 DOM**（2026-09-26 修）：`renderBlacklist` 也在 10Hz 的
   * 状态广播里跑。旧版每次都整块重建 —— 黑名单有 N 条规则时，等于
   * **每秒 10×N 次元素创建**，主线程被这条白白压住（叠加层预览、输入框、
   * 按钮都会跟着变迟钝）。而且规则一多就会踩"按钮被换节点、click 丢失"的坑。
   */
  function renderBlacklist(bl) {
    if (!bl) return;
    const cb = $('blEnabled');
    if (document.activeElement !== cb) cb.checked = !!bl.enabled;
    $('blCount').textContent = `共 ${bl.total} 条规则${bl.enabled ? '' : '（已停用）'}`;
    const ul = $('blList');
    if (!ul) return;
    lastBlacklist = bl;
    paintBlacklist();
  }
  /** 最近一次的黑名单状态：lit 就绪后要重画一次（首帧拿不到模板引擎）。 */
  let lastBlacklist = null;
  /**
   * 黑名单列表 —— lit 版。
   *
   * 2026-10-25 换 lit 时顺手删掉两处 hack：
   *   · `ul.dataset.sig` 签名比较 —— 那是为了省掉"没变也重建"的开销；
   *   · `busy`（`ul.contains(document.activeElement) && tagName === 'SELECT'`）——
   *     那是为了防"重建把展开的下拉收起"。现在行内早没有 select 了，这条守卫
   *     一直是死的；而 lit 是 patch 不是重建，焦点与滚动位置本来就不会丢。
   * 另外 `escapeHtml` 也免了：lit 对 `${}` 插值自动转义（按文本节点/属性拼接，
   * 不会再走一遍字符串拼接），少一个"忘了 escape"的机会。
   */
  function paintBlacklist() {
    const bl = lastBlacklist;
    const ul = $('blList');
    if (!bl || !ul || !canLit()) return;
    const { html, render, nothing } = window.__nekofmLit;
    const rules = bl.rules || [];
    render(html`
      ${rules.length === 0
        ? html`<li><span class="tip">暂无规则。可添加关键词/歌手/歌曲ID/BV号。</span></li>`
        : rules.map((r) => html`
            <li>
              <span class="tip">${RULE_LABEL[r.type] || r.type}</span>
              <span class="nm">${r.value}</span>
              ${r.note ? html`<span class="by">${String(r.note).slice(0, 16)}</span>` : nothing}
              <button @click=${() => api({ action: 'blacklistRemove', id: r.id })}>删</button>
            </li>`)}
    `, ul);
  }
  /* 注意：这里**不能**写 onLitReady(paintBlacklist) —— onLitReady/litReadyHooks
     定义在本文件靠后（在线缓存那一节），在这里调用会撞 TDZ
     （`ReferenceError: Cannot access 'litReadyHooks' before initialization`），
     而它是 IIFE#1 的顶层语句 ⇒ 整个 IIFE#1 挂掉、旧版面的 pageShell 都不再执行
     （2026-10-25 实测：旧版面 21 张卡全堆在 main 里、5 个页签点了没反应）。
     lit 迟到的重画注册放在 onLitReady 定义之后，见那边的 `onLitReady(paintBlacklist)`。 */

  on('blEnabled', 'change', () => api({ action: 'blacklistToggle', enabled: $('blEnabled').checked }));
  on('btnBlAdd', 'click', async () => {
    const value = $('blValue').value.trim();
    if (!value) return;
    const r = await api({ action: 'blacklistAdd', type: $('blType').value, value });
    const res = r.result || {};
    if (res.ok) {
      log('info', res.duplicate ? '该规则已存在' : `已添加拦截规则：${RULE_LABEL[$('blType').value]} = ${value}`);
      $('blValue').value = '';
    } else {
      log('error', '添加失败：' + (res.msg || ''));
    }
  });
  on('blValue', 'keydown', (e) => { if (e.key === 'Enter') $('btnBlAdd').click(); });
  on('btnBlBlockCurrent', 'click', async () => {
    const r = await api({ action: 'blacklistBlockTrack' });
    const res = r.result || {};
    if (res.ok) log('info', `已拉黑当前曲目（${res.rule ? RULE_LABEL[res.rule.type] + '=' + res.rule.value : ''}）`);
    else log('error', res.msg || '拉黑失败');
  });
  on('btnBlBlockKw', 'click', async () => {
    const r = await api({ action: 'blacklistBlockTrack', asKeyword: true });
    const res = r.result || {};
    if (res.ok) log('info', '已按曲名关键词拉黑');
    else log('error', res.msg || '拉黑失败');
  });
  on('btnBlPurge', 'click', async () => {
    const r = await api({ action: 'blacklistPurgeQueue' });
    log('info', `已从队列清理 ${(r.result && r.result.removed) || 0} 首违规曲目`);
  });
  on('btnBlClear', 'click', async () => {
    const r = await api({ action: 'blacklistClear' });
    log('info', `已清空黑名单（${(r.result && r.result.count) || 0} 条）`);
  });

  // ---- 歌词配错（2026-10-16）
  /** 被禁名单里显示"来源"用；跟 engine 的 SOURCE_LABEL 是两码事（这里只管三个值） */
  const LYRIC_SRC_TXT = { netease: '网易云', kugou: '酷狗', bilibili: 'B站', local: '本地' };

  /**
   * 底部歌词条上那颗按钮 + 「在线缓存」卡片里的被禁名单。
   *
   * 跑在 10Hz 的状态广播里，所以**内容没变就不重建 DOM**（跟 renderBlacklist
   * 同一个道理：每条按钮每秒被重建 10 次，点击就会丢，也会白白压住主线程）。
   */
  function renderLyricBan(lyric, ban) {
    const list = (ban && ban.list) || [];
    const stat = $('lyricBanStat');
    if (stat) stat.textContent = list.length ? `已禁止自动匹配的曲目：${list.length}` : '自动匹配歌词：没有被禁的曲目';

    const btn = $('btnLyricMismatch');
    if (btn) {
      const banned = !!(lyric && lyric.banned);
      const key = (lyric && lyric.banKey) || '';
      const label = banned ? '恢复自动匹配' : '歌词配错 ✕';
      if (btn.textContent !== label) btn.textContent = label;
      // 没有在播曲目（或算不出标识）时不可点 —— 点了也不知道该删谁的词
      btn.disabled = !key;
      btn.title = banned
        ? '这首歌已被禁止自动匹配歌词（那份词已经删了）。点一下恢复：马上重新取一次歌词。'
        : '这份歌词配错了（比如配上了别的版本、后半段对不上）？点一下删掉它，并禁止这首歌以后再自动匹配。';
    }

    const ul = $('lyricBanList');
    if (!ul) return;
    /* 用 lit patch 而不是整块重建（2026-10-25，段 2b）：
       原来靠 `ul.dataset.sig` 比签名来省掉"没变也重建"的开销 —— lit 自己就是
       最小 diff，这层签名缓存没必要了；而且重建会吞掉 mousedown/mouseup 之间的
       节点（点「恢复」时手正按着）。`list` 每帧都会重画，签名缓存也就失去了意义。 */
    if (!canLit()) return;                       // lit 还没到：这一帧不画，ready 后补
    const { html, render, nothing } = window.__nekofmLit;
    render(html`${!list.length
      ? html`<li><span class="tip">没有被禁的曲目。歌词配错时点底部歌词条上的「歌词配错 ✕」。</span></li>`
      : list.map((e) => html`<li>
          <span class="nm" title=${e.name || e.key}>${e.name || e.key}</span>
          <span class="by">${LYRIC_SRC_TXT[e.source] || e.source || ''}</span>
          <button @click=${async () => {
            const r = await api({ action: 'lyricAutoUnban', key: e.key });
            const res = r.result || {};
            toast(!!res.ok, res.ok ? `已恢复《${e.name || e.key}》的自动匹配歌词` : (res.msg || '恢复失败'));
          }}>恢复</button>
        </li>`)}`, ul);
  }

  on('btnLyricMismatch', 'click', async () => {
    const s = state || {};
    const lyric = s.lyric || {};
    const name = (s.track && (s.track.name || s.track.title)) || '当前曲目';

    // 已经禁过 → 这颗按钮变成"恢复"
    if (lyric.banned) {
      const r = await api({ action: 'lyricAutoUnban', key: lyric.banKey });
      const res = r.result || {};
      toast(!!res.ok, res.ok ? `已恢复《${name}》的自动匹配歌词，正在重新取词…` : (res.msg || '恢复失败'));
      return;
    }

    const yes = await confirmDialog(
      `把《${name}》的歌词删掉，并且以后不再自动匹配？\n\n`
      + '· 删掉这份歌词（磁盘缓存；本地曲目会连同名 .lrc / .trans.lrc 一起删）\n'
      + '· 之后播放它不再查任何自动来源（原平台歌词 / B站字幕 / 按歌名匹配），显示"无歌词"\n'
      + '· 音频缓存不动；「在线缓存」卡片里可以随时恢复',
    );
    if (!yes) return;

    const r = await api({ action: 'lyricAutoBan' });
    const res = r.result || {};
    if (!res.ok) { toast(false, '操作失败：' + (res.msg || '未知原因')); return; }
    toast(true, `已删除《${res.name || name}》的歌词并禁止自动匹配${
      res.files && res.files.length ? `（连带删掉 ${res.files.length} 个旁车文件）` : ''}`);
    if (res.fileErrors && res.fileErrors.length) {
      toast(false, '旁车歌词删除失败：' + res.fileErrors.map((e) => `${e.path}（${e.msg}）`).join('；'));
    }
  });

  on('btnLyricBanClear', 'click', async () => {
    const n = (state && state.lyricBan && state.lyricBan.total) || 0;
    if (!n) { log('info', '没有被禁的曲目'); return; }
    const yes = await confirmDialog(`把 ${n} 条「禁止自动匹配歌词」全部恢复？\n\n以后播放它们会重新联网匹配歌词（正在播的那首会立刻重取一次）。`);
    if (!yes) return;
    const r = await api({ action: 'lyricAutoBanClear' });
    const res = r.result || {};
    toast(!!res.ok, res.ok ? `已恢复 ${res.removed || 0} 首的自动匹配歌词` : (res.msg || '恢复失败'));
  });

  // ---- 播放器信息栏：整块（fillInfoBarForm / collectInfoBar / 即时生效）搬进 face-overlay.js

  // ---- 传输控件 / 播放模式：整块（模式高亮、上一首/暂停/下一首、收藏、进度条拖动）搬进 face-live.js

  // ------------------------------------------------------------------ 直播闲时播放
  // 设置 UI 与保存逻辑已整体搬到「歌单」面的「直播闲时播放」视图（assets/ui/face-playlists.js）：
  // 读取 getIdle / listPlaylists，保存 setIdle { enabled, scope, playlistIds, shuffle, avoidRecent }。
  // 这里不再保留旧 #idleEnabled / #btnSaveIdle 接线，避免双份表单与重复 id。
  // control.js 只负责在状态里 idle / playlists 变化时调 window.__nekofmOnIdleState()。

  /**
   * 刷新「已收录曲目」。
   *
   * **必须走 window 钩子**：control.js 按功能拆成了几个 IIFE，`refreshSaved`
   * 定义在后面那个 IIFE 里 —— 这里直接写 `refreshSaved()` 是 ReferenceError
   * （「我的收藏」/「本地曲库」按钮点了只记日志、列表不刷新，就是踩了这个）。
   * 页面加载后钩子已就绪，用户点击时必定可用。
   */
  const refreshSavedList = () => {
    if (window.__nekofmRefreshLists) window.__nekofmRefreshLists();
    else if (window.__nekofmSyncSaved) window.__nekofmSyncSaved();
  };

  /**
   * 从各来源整批保存到「已收录曲目」——一视同仁。
   *
   * 「已导入歌单」这个来源按钮去掉了：歌单导入现在**默认就直接落进已收录曲目**，
   * 再留一个"从已导入歌单加入"的按钮纯属多余（用户反馈"那几个来源按钮好像没意义了"）。
   * 收藏 / 本地曲库这两个来源与歌单无关，仍然保留。
   */
  const pullFrom = async (source, label) => {
    const r = await api({ action: 'savedPullFrom', source });
    const d = r.result || {};
    if (d.ok) { toast(true, `已从「${label}」收录 ${d.added} 首${d.dup ? `（跳过重复 ${d.dup} 首）` : ''}，已收录共 ${d.count} 首`); refreshSavedList(); }
    else toast(false, `从「${label}」收录失败：${d.msg || r.error || '未知原因'}`);
  };
  on('btnSavedFromFav', 'click', () => pullFrom('favorites', '我的收藏'));
  on('btnSavedFromLocal', 'click', () => pullFrom('local', '本地曲库'));

  // ------------------------------------------------------------------ 媒体缓存
  // 缓存开关的请求在途时，不被广播里的旧快照回写复选框；成功与否以 cacheToggle 返回为准。
  let cacheToggleBusy = false;
  /** 摘要（随状态广播刷新，很轻） */
  function fillCacheSummary(c) {
    if (!c) return;
    if (!cacheToggleBusy) $('cacheEnabled').checked = c.enabled !== false;
    // 音频与歌词是同一个缓存子系统，统计一起显示
    const ly = c.lyricCount || 0;
    const parts = [];
    if (c.count) parts.push(`音频 ${c.count} 首 / ${c.mb} MB`);
    if (ly) parts.push(`歌词 ${ly} 首`);
    $('cacheStat').textContent = parts.length
      ? `已缓存：${parts.join('，')}（音频上限 ${c.maxMB} MB）`
      : '暂无缓存';
  }

  /** 详细列表（含最近缓存条目 + 逐条删除），按需拉取 */
  /**
   * 缓存条目列表一次最多渲染多少行。
   *
   * 缓存条目可以到几千条（每行带一个删除按钮），一次性铺满 DOM 没必要；
   * 超过就只渲染前 N 条 + 一个「显示全部」按钮。
   * 注意这**不是**后端限制：数据是完整的，只是默认不一次画出来。
   */
  const CACHE_RENDER_MAX = 300;

  /* ─────────────────────── lit-html 闸门（试点：在线缓存列表） ───────────────────────
   *
   * 为什么需要闸门：`assets/vendor/lit-html.js` 是纯 ESM，只能以
   * `<script type="module">` 加载，而 module 一律 defer ⇒ 它执行在所有 classic
   * 脚本**之后**。control.js 在解析期就跑第一帧，那时 window.__nekofmLit 一定
   * 还不存在。
   *
   * 所以渲染侧统一先问 canLit()：拿不到就**什么都不画**，再由 nekofm:lit-ready
   * 事件重画一次。**刻意不写「退回字符串拼接」的备用实现** —— 同一个列表有两套
   * 实现就是同一个事实两个副本，改一处漏一处。
   */
  function canLit() { return !!(window.__nekofmLit && window.__nekofmLit.render); }
  const litReadyHooks = [];
  window.addEventListener('nekofm:lit-ready', () => {
    while (litReadyHooks.length) {
      const fn = litReadyHooks.shift();
      try { fn(); } catch (e) { console.error('[lit] ready 回调失败', e); }
    }
  }, { once: true });
  function onLitReady(fn) { if (canLit()) fn(); else litReadyHooks.push(fn); }
  // lit 一直没来 → 列表会空着，这是**静默**失败，必须自己喊出来。
  setTimeout(() => {
    if (!canLit()) {
      log('error', 'lit-html 没加载 —— 在线缓存列表会空着。检查 /assets/ui/lit.js 与 CSP（script-src 只允许 self）');
    }
  }, 3000);

  /** 最近一次取到的缓存数据，供 lit 就绪后重画。 */
  let lastCacheView = null;

  /* 黑名单列表的 lit 迟到重画（paintBlacklist 在文件靠前定义，这里才能安全注册） */
  onLitReady(paintBlacklist);
  /* 歌词禁令列表同理：首帧若早于 lit 加载，这里补画一次 */
  onLitReady(() => { if (state) renderLyricBan(state.lyric, state.lyricBan); });
  /* 已导入歌单列表 / 本地搜索结果同理（首帧若早于 lit 加载，这里补画一次） */
  onLitReady(() => { if (state) renderImported(state.playlists); });
  onLitReady(() => { if (lastLocalRes !== undefined) renderLocalList(lastLocalRes); });

  /** 用 lit 把缓存列表 patch 到 DOM（不再整块 innerHTML 重建）。 */
  function paintCacheList() {
    const view = lastCacheView;
    if (!view) return;
    const ul = $('cacheList');
    if (!ul || !canLit()) return;
    const { html, render, nothing } = window.__nekofmLit;
    render(html`
      ${view.shown.map((m) => html`
        <li>
          <span class="nm">${m.name || m.key}</span>
          <span class="by">${m.artist || ''}</span>
          <span class="by">${m.mb} MB</span>
          <button title="手动配给这一条：可同时选主歌词 .lrc 和译文 .trans.lrc"
                  @click=${() => pickLyricFile({ key: m.key, name: m.name })}>配词</button>
          <button title="删除这一条缓存（音频 + 对应歌词）"
                  @click=${() => dropCacheKey(m.key)}>删</button>
        </li>`)}
      ${view.all.length === 0 ? html`<li><span class="tip">还没有缓存条目</span></li>` : nothing}
      ${view.more > 0 ? html`<li><button @click=${() => refreshCacheList(true)}>显示全部（还有 ${view.more} 条）</button></li>` : nothing}
    `, ul);
  }
  onLitReady(paintCacheList);

  /** 删一条缓存。挂在模板里的 @click 上（lit 会用同一个函数引用，不重复绑）。 */
  async function dropCacheKey(key) {
    const rr = await api({ action: 'cacheDropKeys', keys: [key] });
    const d = (rr && rr.result) || {};
    if (!rr || !rr.ok || d.ok === false) {
      toast(false, '删除缓存失败：' + (d.msg || (rr && rr.error) || '未知原因'));
    } else if (d.audio || d.lyrics) {
      const failed = (d.failed || []).length;
      toast(!failed, `已删除该曲缓存（音频 ${d.audio || 0} 条 · 歌词 ${d.lyrics || 0} 条）${failed ? `；${failed} 项未能删除：${(d.failed || []).join('；')}` : ''}`);
    } else {
      toast(true, '该曲已没有可删除的缓存');
    }
    refreshCacheList(lastCacheView ? lastCacheView.showAll : false);
  }

  /**
   * 刷新缓存列表。
   *
   * 2026-09-26 修：旧实现取 `stats().recent`（服务端只截 10 条）再 `slice(0, 12)`，
   * 两处上限叠起来 —— 55 条缓存只显示 10 条，用户反馈"显示的项目不全"。
   * 现在摘要走 `cacheStats`、明细走 `cacheList`（全量）。
   *
   * 2026-10-25：渲染改走 lit（`paintCacheList`），本函数只负责取数与摘要文字。
   *
   * @param {boolean} showAll 是否铺开全部行（点「显示全部」后为 true）
   */
  async function refreshCacheList(showAll = false) {
    const r = await api({ action: 'cacheStats' });
    const st = r.result;
    if (!st) return;
    fillCacheSummary({ enabled: st.enabled, count: st.count, mb: Number(((st.bytes || 0) / 1048576).toFixed(1)), maxMB: Math.round((st.maxBytes || 0) / 1048576) });

    const lr = await api({ action: 'cacheList' });
    const all = (lr.result && lr.result.items) || [];
    const shown = all.slice(0, showAll ? all.length : CACHE_RENDER_MAX);
    lastCacheView = { showAll, all, shown, more: all.length - shown.length };
    paintCacheList();

    const info = $('cacheListInfo');
    if (info) {
      info.textContent = all.length
        ? `缓存了 ${all.length} 条（按缓存时间倒序）`
          + (shown.length < all.length ? `，下面先列最近 ${shown.length} 条` : '')
        : '';
    }
  }

  /**
   * 手动配词（2026-11-13，用户要求；2026-12-28 支持多选主歌词 + 译文）：
   * 点一下 → 选 `.lrc`（可同时选 `.trans.lrc` 译文）→ 这一首就用这份词。
   *
   * 为什么用 `<input type="file">` 而不是主进程的 `dialog.showOpenDialog`：
   *   · 这套界面同时也跑在 headless（纯 Node，没有 Electron dialog）里；
   *   · 编码判定在浏览器里一行 `TextDecoder` 就能做（LRC 十有八九是 GBK），
   *     主进程那边还得自己写猜测逻辑。
   * 前端只负责"读字节 → 解成字符串 → 把文本送上去"，落盘与键的计算全在引擎里。
   */
  let lyricBindTarget = null;
  let lyricFileInput = null;

  /** LRC 编码：先严格 UTF-8，失败退 GBK，再失败就带替换字符的 UTF-8（不静默丢内容） */
  function decodeLrcBytes(buf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* 不是 UTF-8 */ }
    try { return new TextDecoder('gbk').decode(buf); } catch { /* 浏览器不认 gbk */ }
    return new TextDecoder('utf-8').decode(buf);
  }

  function ensureLyricFileInput() {
    if (lyricFileInput && lyricFileInput.isConnected) return lyricFileInput;
    const inp = document.createElement('input');
    inp.type = 'file';
    // 多选：主歌词 + 译文（按文件名 .trans.lrc 区分，与本地旁车命名约定一致）
    inp.multiple = true;
    // 只做提示，不做拦截：有些 lrc 的文件名后缀千奇百怪，accept 只是让对话框先过滤
    inp.accept = '.lrc,.txt,text/plain';
    inp.style.display = 'none';
    inp.addEventListener('change', async () => {
      const picked = Array.from(inp.files || []);
      const target = lyricBindTarget;
      lyricBindTarget = null;
      inp.value = '';          // 清掉，否则"再选同一个文件"不会触发 change
      // 这两条早退原来是静默 return —— 2026-11-13 用户实测打包版：「点配词 → 选文件 →
      // 什么都没发生，日志也没有一行」。静默失败让人只能猜，先留痕再判断。
      report(`配词：选中 ${picked.length ? picked.map((f) => f.name).join(' + ') : '(没有文件)'}；目标 ${target ? (target.key || (target.song && target.song.name) || '有') : '(丢失)'}`);
      if (!picked.length || !target) {
        toast(false, !picked.length ? '没拿到文件（对话框被取消，或系统没把文件交回来）' : '没记住是哪一首，请重新点「配词」');
        return;
      }
      const files = [];
      try {
        for (const f of picked) {
          files.push({ name: f.name || '', text: decodeLrcBytes(await f.arrayBuffer()) });
        }
      } catch (e) {
        toast(false, '读取歌词文件失败：' + (e && e.message ? e.message : e));
        return;
      }
      let r;
      try {
        r = await api({
          action: 'lyricBind',
          key: target.key || null,
          song: target.song || null,
          name: target.name || '',
          files,
        });
      } catch (e) {
        const m = e && e.message ? e.message : e;
        report('配词请求没发出去：' + m, 'error');
        toast(false, '配词请求没发出去：' + m);
        return;
      }
      const d = (r && r.result) || {};
      if (d.ok) {
        toast(true, `已配词：${d.lines} 行${d.transLines ? `（含译文 ${d.transLines} 行）` : ''}${d.applied ? '（正在播的这首已换上）' : ''}`);
        // 列表里的"歌词"那半要跟着变（缓存列表 + 曲库/已播放/已保存的角标）
        refreshCacheList(lastCacheView ? lastCacheView.showAll : false);
        if (window.__nekofmRefreshLists) { try { window.__nekofmRefreshLists(); } catch { /* 各面自己会重画 */ } }
      } else {
        toast(false, d.msg || (r && r.error) || '配词失败');
      }
    });
    inp.addEventListener('cancel', () => {
      // 对话框被关掉（取消）时 Change 不会来 —— 留一行，好跟"根本没弹"区分开
      report('配词：文件对话框被取消（没有选中文件）');
      lyricBindTarget = null;
    });
    document.body.appendChild(inp);
    lyricFileInput = inp;
    return inp;
  }

  /**
   * 打开选文件的对话框。
   * @param {{key?:string, song?:object, name?:string}} target 缓存列表行给 key，曲库行给 song
   */
  function pickLyricFile(target) {
    report(`配词：打开文件对话框（${target ? (target.key || 'song') : '无目标'}）`);
    lyricBindTarget = target || null;
    ensureLyricFileInput().click();
  }
  /* 曲库/已播放/已保存那几个面在另一个文件里，跨 IIFE 只能走 window（与 __nekofmRefreshLists 同款） */
  window.__nekofmPickLyricFile = pickLyricFile;

  /**
   * 批量缓存进度：由状态广播（state.cache.prefetch）驱动显示。
   *
   * 注意跨 IIFE：`renderState` 在**上一个** IIFE 里，访问不到这个函数，
   * 所以挂到 window 上（和 `__nekofmPaintLive` 一个套路）。
   */
  function paintCacheBusy(pf) {
    const el = $('cacheBusy');
    if (!el) return;
    el.textContent = pf && pf.running ? `正在批量缓存 ${pf.done || 0}/${pf.total || 0}…` : '';
  }
  window.__nekofmPaintCacheBusy = paintCacheBusy;

  on('cacheEnabled', 'change', async () => {
    const box = $('cacheEnabled');
    if (cacheToggleBusy) return;
    const want = box.checked;
    cacheToggleBusy = true;
    box.disabled = true;
    try {
      const r = await api({ action: 'cacheToggle', enabled: want });
      const d = (r && r.result) || {};
      if (r && r.ok && d.ok !== false) {
        const actual = d.enabled !== false;
        box.checked = actual;
        toast(true, actual ? '已开启在线缓存' : '已关闭在线缓存');
      } else {
        box.checked = !want;
        toast(false, '切换在线缓存失败：' + ((r && (d.msg || r.error)) || '未知原因'));
      }
    } catch (e) {
      box.checked = !want;
      toast(false, '切换在线缓存失败：' + ((e && e.message) || e || '未知原因'));
    } finally {
      cacheToggleBusy = false;
      box.disabled = false;
    }
    refreshCacheList();
  });
  on('btnCacheClear', 'click', async () => {
    if (!await confirmDialog('清空全部缓存？\n\n音频 + 歌词都会删掉。\n下次播放这些歌会重新从网络取（不受限流保护影响，但会慢一点）。')) return;
    const r = await api({ action: 'cacheClear' });
    const d = (r && r.result) || {};
    if (r && r.ok && d.ok !== false) {
      toast(true, (d.removed || d.lyricsRemoved)
        ? `已清空缓存（音频 ${d.removed || 0} 条${d.lyricsRemoved ? ` · 歌词 ${d.lyricsRemoved} 条` : ''}）`
        : '缓存已经是空的，没有需要清理的内容');
    } else {
      const busy = (d.failed || []).length + (d.lyricsFailed || []).length;
      toast(false, `清空缓存未完成：已删音频 ${d.removed || 0} 条${busy ? `，${busy} 条文件被占用或无法删除` : ''}${d.msg || r.error ? `（${d.msg || r.error}）` : ''}`);
    }
    refreshCacheList();
  });
  // 只清歌词、保留音频：适合"歌词配错了想重新匹配"
  on('btnCacheClearLyrics', 'click', async () => {
    if (!await confirmDialog('只清歌词缓存？\n\n音频保留不动 —— 适合「歌词配错了想重新匹配」的场景。\n清完后播放时会重新联网匹配歌词。')) return;
    const r = await api({ action: 'cacheClearLyrics' });
    const d = (r && r.result) || {};
    if (r && r.ok && d.ok !== false) {
      toast(true, d.removed ? `已清掉 ${d.removed} 条歌词缓存（音频保留）` : '本来就没有歌词缓存，无需清理');
    } else {
      toast(false, '清理歌词缓存失败：' + (d.msg || (r && r.error) || '未知原因'));
    }
    refreshCacheList();
  });
  /**
   * 清理孤儿缓存：只看"在不在已收录曲目/收藏里"，与播放历史无关。
   *
   * 先 dryRun 拿数量给用户看清楚再确认 —— 批量删除不该让人凭感觉点。
   */
  on('btnCacheDropOrphans', 'click', async () => {
    const scanRes = await api({ action: 'cacheDropOrphans', dryRun: true });
    const scan = (scanRes && scanRes.result) || {};
    if (!scanRes || !scanRes.ok || scan.ok === false) {
      toast(false, '无法检查缓存：' + (scan.msg || (scanRes && scanRes.error) || '未知原因'));
      return;
    }
    if (!scan.count) {
      toast(true, '没有可清理的缓存：现有缓存都还属于已收录曲目、收藏、歌单或正在播放的歌曲');
      refreshCacheList();
      return;
    }
    const preview = (scan.preview || []).slice(0, 6).join('\n  ');
    if (!await confirmDialog(`将清理 ${scan.count} 条不在「已收录曲目」、收藏或歌单里的缓存（约 ${scan.mb} MB）。\n\n`
      + `保留：已收录曲目 + 收藏 + 歌单 + 正在播放的那首。\n`
      + `下次播放到这些歌时会重新从网络缓存。\n\n`
      + `其中（最多列出 6 条键名）：\n  ${preview}`)) return;
    const res = await api({ action: 'cacheDropOrphans' });
    const r = (res && res.result) || {};
    if (!res || !res.ok || r.ok === false) {
      toast(false, '清理缓存失败：' + (r.msg || (res && res.error) || '未知原因'));
    } else if (r.audio || r.lyrics) {
      toast(!r.skipped, `已清理 ${r.audio || 0} 条音频 + ${r.lyrics || 0} 条歌词缓存（约 ${r.mb || 0} MB）`
        + (r.skipped ? `；${r.skipped} 条文件被占用已跳过（停掉播放再清）` : ''));
    } else if (r.skipped) {
      toast(false, `没有清理成功：${r.skipped} 条缓存文件正被占用，请停掉播放后再试`);
    } else {
      toast(true, '没有可清理的缓存，列表已刷新');
    }
    refreshCacheList();
  });
  /** 批量缓存（后台串行跑，进度看顶栏通知 + 本行的"正在批量缓存 N/M"） */
  const prefetch = async (source, label) => {
    if (!await confirmDialog(`批量缓存「${label}」里的在线曲目？\n\n· 后台串行下载，不影响当前播放\n· 已缓存过的会自动跳过\n· 本地曲目不需要缓存`)) return;
    const r = await api({ action: 'cachePrefetch', source });
    const d = (r && r.result) || {};
    if (d.ok) toast(true, `已开始批量缓存「${label}」（共 ${d.total} 首，后台进行，可在本行查看进度）`);
    else toast(false, d.msg || (r && r.error) || '批量缓存启动失败');
  };
  on('btnCachePrefetchSaved', 'click', () => prefetch('saved', '已收录曲目'));
  on('btnCachePrefetchHist', 'click', () => prefetch('history', '已播放'));

  // ------------------------------------------------ 测试中心 / 演练·注入（已搬到模块）
  /*
   * 段 2 第一刀：这两张卡的代码已经搬进 `/assets/ui/face-ops.js`。
   * 「面」模块的契约写在那个文件头上：模块只往 `window.__nekofmFaces` 挂 `init(ctx)`，
   * ctx 由这里注入（$ / api / log / on / esc），模块不碰宿主的其它内部变量。
   *
   * 为什么先搬这一块：它是五个面里**最不缠数据流**的一段（只发指令、画结果），
   * 适合先把契约跑通再动别的。缺少模块时**必须响亮报错**——静默少一块功能
   * 正是这次改造要消灭的那类问题。
   */
  const opsFace = (window.__nekofmFaces && typeof window.__nekofmFaces.ops === 'function')
    ? window.__nekofmFaces.ops({ $, api, log, on, esc: escapeHtml })
    : null;
  if (!opsFace) {
    log('error', '/assets/ui/face-ops.js 没加载 —— 测试中心与演练/注入按钮会没反应');
  }

  // ------------------------------------------------------------------ 本地音乐
  const fmtDur = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  };

  /* 最近一次 renderLocalList 的入参：lit 迟到时要靠它补画一次。
     用 var 而不是 let —— onLitReady 的注册可能比这里的声明更早执行，
     let 会在"lit 已就绪、回调立刻同步跑"的情况下撞 TDZ（2026-10-25 踩过同一类坑）。 */
  var lastLocalRes;

  /* ---------------- 本地曲库：标签 / 技术信息 / 缺失提示的展示辅助 ----------------
     数据来自后端 localList（src/main/sources/local.js parseProbeResult + engine.listLocal）：
       albumArtist genre year track disc composer comment bitrate sampleRate channels codec
       hasEmbeddedCover metaSource{title,artist,album} missingFields[]
     这里只做「如实展示」：字段为空就写缺失，不猜、不补默认值。 */
  const LOC_FIELD_LABELS = {
    title: '标题', artist: '歌手', album: '专辑', albumArtist: '专辑艺人', genre: '流派',
    year: '年份', track: '曲目号', disc: '碟号', composer: '作曲', comment: '备注',
  };
  function locFieldLabel(k) { return LOC_FIELD_LABELS[k] || k; }
  function locOriginLabel(v) {
    return v === 'tags' ? '标签' : v === 'filename' ? '文件名回退' : v === 'fallback' ? '回退值' : v === 'missing' ? '缺失' : '';
  }
  function locOriginClass(v) {
    return v === 'tags' ? 'ok' : v === 'missing' ? 'miss' : 'fall';
  }
  function locSafeCover(t) {
    const c = t && t.cover;
    return (typeof c === 'string' && /^(https?:\/\/|\/)/i.test(c)) ? c : '';
  }
  function locTechText(t) {
    const bits = [];
    if (t.codec) bits.push(String(t.codec).toUpperCase());
    if (t.bitrate) bits.push(Math.round(Number(t.bitrate) / 1000) + ' kbps');
    if (t.sampleRate) bits.push((Number(t.sampleRate) / 1000).toFixed(1).replace(/\.0$/, '') + ' kHz');
    if (t.channels) bits.push(t.channels + ' 声道');
    return bits.join(' · ');
  }

  function renderLocalList(res) {
    lastLocalRes = res;
    const ul = $('localList');
    $('localStat').textContent = res
      ? `曲库 ${res.libraryTotal} 首${res.adhoc ? `（含 ${res.adhoc} 个临时打开）` : ''}${res.total !== res.libraryTotal ? `，匹配 ${res.total} 首` : ''}`
      : '';
    const tracks = (res && res.tracks) || [];
    /* 2026-10-25（段 2b）：改 lit patch。这里没有状态广播压力（只在搜索/刷新时重画），
       但列要用和别处一样的结构，所以一起换掉，顺便不再手写 escapeHtml。 */
    if (!canLit()) return;                       // lit 还没到：这一帧不画
    const { html, render, nothing } = window.__nekofmLit;
    const rows = tracks.slice(0, 200);
    render(html`${!rows.length
      ? html`<li><span class="tip">曲库为空。点「打开音乐文件夹…」加入目录，或「打开音乐文件…」直接放一首。</span></li>`
      : rows.map((t) => {
          const coverSrc = locSafeCover(t);
          const ms = (t.metaSource && typeof t.metaSource === 'object') ? t.metaSource : {};
          const miss = Array.isArray(t.missingFields) ? t.missingFields : [];
          const tech = locTechText(t);
          const titleTxt = t.title || t.name || '';
          const commentShort = t.comment ? (String(t.comment).length > 30 ? String(t.comment).slice(0, 30) + '…' : String(t.comment)) : '';
          const origins = ['title', 'artist', 'album'].filter((k) => ms[k]);
          return html`<li class="loc-row">
          <span class="loc-thumb" aria-hidden="true">${coverSrc ? html`<img src=${coverSrc} alt="" loading="lazy" decoding="async" @error=${(e) => { e.target.style.display = 'none'; }} />` : nothing}<i>♪</i></span>
          <span class="loc-main">
            <span class="loc-titlerow">
              <span class="nm" title=${t.file}>${titleTxt}</span>
              ${t.adhoc ? html`<span class="loc-badge">临时</span>` : nothing}
              ${t.hasEmbeddedCover ? html`<span class="loc-badge ok" title="ffprobe 在音频流里检出 attached_pic 内嵌封面${coverSrc ? '，右侧缩略图即后端提供的封面地址' : ''}">内嵌封面</span>` : nothing}
            </span>
            <span class="loc-meta loc-tags">
              <span class="by loc-artist" title=${ms.artist === 'fallback' ? '音频标签里没有歌手，显示回退文字' : '歌手标签'}>${t.artistText || '未知艺术家'}</span>
              ${t.album ? html`<span class="loc-alb" title=${'专辑：' + t.album}>《${t.album}》</span>` : html`<span class="loc-miss">专辑缺失</span>`}
              ${t.albumArtist && t.albumArtist !== t.artistText ? html`<span class="loc-dim">专辑艺人：${t.albumArtist}</span>` : nothing}
              ${t.year ? html`<span class="loc-dim">${t.year}</span>` : nothing}
              ${t.genre ? html`<span class="loc-chip">${t.genre}</span>` : nothing}
              ${t.track ? html`<span class="loc-dim">曲目 ${t.track}</span>` : nothing}
              ${t.disc ? html`<span class="loc-dim">碟 ${t.disc}</span>` : nothing}
              ${t.composer ? html`<span class="loc-dim">作曲：${t.composer}</span>` : nothing}
              ${commentShort ? html`<span class="loc-dim" title=${t.comment}>备注：${commentShort}</span>` : nothing}
            </span>
            <span class="loc-meta loc-tech">
              ${tech ? html`<span class="loc-dim">${tech}</span>` : html`<span class="loc-miss">未读到编码 / 码率</span>`}
              ${origins.map((k) => html`<span class=${'loc-origin loc-origin-' + locOriginClass(ms[k])} title=${'「' + locFieldLabel(k) + '」来源：' + locOriginLabel(ms[k])}>${locFieldLabel(k)}：${locOriginLabel(ms[k])}</span>`)}
              ${miss.length ? html`<span class="loc-miss" title=${'音频文件里没有这些标签：' + miss.map(locFieldLabel).join('、')}>未标注：${miss.map(locFieldLabel).join('、')}</span>` : nothing}
              ${!t.hasEmbeddedCover ? html`<span class="loc-dim">无内嵌封面</span>` : nothing}
            </span>
          </span>
          <span class="by loc-dur">${fmtDur(t.duration)}</span>
          <span class="loc-acts">
          <button @click=${async () => {
            const r = await api({ action: 'localQueue', file: t.file, urgent: true });
            const d = (r && r.result) || {};
            if (r && r.ok && d.ok !== false) toast(true, `已排入并播放：${t.name}`);
            else toast(false, `播放《${t.name}》失败：${d.msg || (r && r.error) || '未知原因'}`);
          }}>播放</button>
          <button @click=${async () => {
            const r = await api({ action: 'localQueue', file: t.file });
            const d = (r && r.result) || {};
            if (r && r.ok && d.ok !== false) toast(true, `已入队：${t.name}`);
            else toast(false, `《${t.name}》入队失败：${d.msg || (r && r.error) || '未知原因'}`);
          }}>入队</button>
          <button title="手动配给这一首：可同时选主歌词 .lrc 和译文 .trans.lrc（本地曲写到音频旁的旁车歌词）"
                  @click=${() => {
                    /* 本地曲的歌词只能靠旁车文件 —— 自动匹配够不到它，这个是主要入口。
                       跨 IIFE：pickLyricFile 在下方那个闭包里，只能走 window（同 __nekofmRefreshLists）。 */
                    if (window.__nekofmPickLyricFile) {
                      window.__nekofmPickLyricFile({
                        song: { source: 'local', file: t.file, name: t.name },
                        name: t.name,
                      });
                    }
                  }}>配词</button>
          </span>
        </li>`;
        })}`, ul);
  }

  async function loadLocal(keyword = '') {
    const r = await api({ action: 'localList', keyword, limit: 200 });
    renderLocalList(r.result);
  }

  // 主栏与右栏两个入口走同一套逻辑（避免两处实现漂移）
  const doOpenFiles = async () => {
    const r = await api({ action: 'localOpenFiles' });
    const res = r.result || {};
    if (res.canceled) return;
    if (!r.ok || !res.ok) { toast(false, '打开音乐文件失败：' + (res.msg || r.error || '未知原因')); return; }
    toast(true, `已打开 ${res.added.length} 个文件，入队 ${res.queued} 首`);
    loadLocal($('localSearch').value.trim());
  };

  const doOpenFolder = async () => {
    const r = await api({ action: 'localOpenFolder' });
    const res = r.result || {};
    if (res.canceled) return;
    if (!r.ok || !res.ok) { toast(false, '加入曲库失败：' + ((res.results && res.results[0] && res.results[0].msg) || res.msg || r.error || '未知原因')); return; }
    toast(true, `已加入曲库，共 ${res.total} 首`);
    const cfg = await api({ action: 'getConfig' });
    if (cfg.result && cfg.result.config) $('localDirs').value = (cfg.result.config.local.dirs || []).join(';');
    loadLocal();
  };

  // 本地入口只有「本地音乐」卡片那一套（点歌卡片里的重复按钮已移除）
  on('btnOpenFiles', 'click', doOpenFiles);
  on('btnOpenFolder', 'click', doOpenFolder);

  on('btnLocalSearch', 'click', () => loadLocal($('localSearch').value.trim()));
  on('btnLocalAll', 'click', () => { $('localSearch').value = ''; loadLocal(); });
  on('localSearch', 'keydown', (e) => { if (e.key === 'Enter') loadLocal($('localSearch').value.trim()); });

  // ------------------------------------------------------------------ 本地曲库（目录配置）
  on('btnSaveDirs', 'click', async () => {
    const dirs = $('localDirs').value.split(';').map((s) => s.trim()).filter(Boolean);
    const saved = await api({ action: 'setConfig', patch: { local: { dirs, enabled: true } } });
    if (!saved || !saved.ok) { toast(false, '保存曲库目录失败：' + ((saved && saved.error) || '未知原因')); return; }
    toast(true, '曲库目录已保存，正在重新扫描…');
    const r = await api({ action: 'localRescan' });
    const d = (r && r.result) || {};
    if (!r || !r.ok || d.ok === false) {
      toast(false, '目录已保存，但扫描失败：' + (d.msg || (r && r.error) || '未知原因'));
    } else {
      $('localStat').textContent = `已索引 ${d.count || 0} 首`;
      toast(true, `扫描完成：曲库中已索引 ${d.count || 0} 首`);
    }
    loadLocal();
  });
  on('btnRescan', 'click', async () => {
    const r = await api({ action: 'localRescan' });
    const d = (r && r.result) || {};
    if (!r || !r.ok || d.ok === false) {
      toast(false, '扫描本地曲库失败：' + (d.msg || (r && r.error) || '未知原因'));
    } else {
      $('localStat').textContent = `已索引 ${d.count || 0} 首`;
      toast(true, `扫描完成：曲库中已索引 ${d.count || 0} 首`);
    }
    loadLocal();
  });

  // ------------------------------------------------------------------ 底部歌词条
  /**
   * 初始化（只在 boot 里调一次）。**默认开启** —— 用户要的就是"当播放器用能看词"。
   * 开关状态存 localStorage，下次打开还记得。
   */
  function initLyricStrip() {
    strip.el = $('lyricStrip');
    strip.panel = $('lyricStylePanel');
    strip.prev = $('lsPrev');
    strip.cur = $('lsCur');
    strip.trans = $('lsTrans');
    strip.next = $('lsNext');
    if (!strip.el) return;

    // 右侧按钮列与左侧占位列等宽，中间歌词才数学居中。按钮文案会变宽
    // （「歌词配错 ✕」↔「恢复自动匹配」），所以实测而不是写死宽度。
    const tools = strip.el.querySelector('.ls-tools');
    if (tools) {
      strip.syncTools = () => {
        if (strip.el.hidden) return;
        const w = Math.ceil(tools.getBoundingClientRect().width);
        if (w > 0) strip.el.style.setProperty('--ls-tools-w', w + 'px');
      };
      if (typeof ResizeObserver !== 'undefined') new ResizeObserver(strip.syncTools).observe(tools);
      else window.addEventListener('resize', strip.syncTools);
    }

    if (config && config.overlay) applyStripStyle(config.overlay);

    // 歌词条右侧「设置 ⚙」：打开/关闭它自己的外观面板。
    // 面板里的字体/字号/颜色/描边/透明度全部写 strip* 键，和叠加层互不影响。
    on('btnLyricStyle', 'click', () => {
      if (!strip.panel) return;
      if (strip.panel.hidden) {
        strip.preview = null;   // 重新打开时从已保存配置开始
        fillStripPanel(config && config.overlay);
        strip.panel.hidden = false;
      } else {
        closeStripPanel();
      }
    });
    on('btnLyricStyleClose', 'click', () => closeStripPanel());
    on('btnLyricStyleCancel', 'click', () => closeStripPanel());
    on('btnLyricStyleSave', 'click', saveStripPanel);
    // 改控件就即时预览（不落盘）；点「保存」才写配置，保存后面板不关闭。
    ['lsFont', 'lsSize', 'lsColor', 'lsActive', 'lsStroke', 'lsStrokeW', 'lsOpacity'].forEach((id) => {
      on(id, 'input', previewStripPanel);
      on(id, 'change', previewStripPanel);
    });

    let saved = '1';
    try { saved = localStorage.getItem('nekofm.lyricStrip') || '1'; } catch { /* 忽略 */ }
    setLyricStrip(saved !== '0');

    const toggle = () => setLyricStrip(!strip.on);
    on('btnLyricStrip', 'click', toggle);
    on('btnLyricClose', 'click', toggle);
    if (typeof LyricSync === 'undefined') {
      // 共享模块没加载（理论上不会）—— 给个明确提示，别静默不动
      strip.cur.textContent = '歌词模块未加载';
      log('error', '共享模块 /shared/lyric-sync.js 未加载，底部歌词条不可用');
      return;
    }
    tickLyricStrip();
  }

  /** 开/关歌词条：改两个高度变量，播放器栏和整页留白一起让位 */
  function setLyricStrip(on) {
    strip.on = !!on;
    try { localStorage.setItem('nekofm.lyricStrip', strip.on ? '1' : '0'); } catch { /* 忽略 */ }
    updateStripHeight();
    if (strip.el) strip.el.hidden = !strip.on;
    if (strip.on && strip.syncTools) strip.syncTools();
    if (!strip.on) closeStripPanel();   // 收起歌词条时别把设置浮层孤零零留在页面上
    const b = $('btnLyricStrip');
    if (b) { b.style.borderColor = strip.on ? '#1d7b93' : ''; b.style.background = strip.on ? '#14586b' : ''; }
    if (strip.on) strip.lastIdx = -2;   // 重新展开时强制重画
  }

  /**
   * 每帧渲染。只在"歌词条开着 + 有歌词"时真的做事，其余情况开销接近 0。
   * 用 rAF 而不是定时器：跟随显示器刷新率，窗口最小化时浏览器自动暂停。
   */
  function tickLyricStrip() {
    strip.raf = requestAnimationFrame(tickLyricStrip);
    if (!strip.on || !strip.el) return;

    /**
     * **换歌（歌词 rev 变了）就无条件重画三行 + 翻译行。**
     *
     * 2026-09-27 修（用户报"切下一首时上一首的歌词还残留一部分"）：
     * 原来重建条件只有"行号变了"，而两个提前 return 的分支（无歌词 / 前奏）
     * 只清了「上一行」「下一行」，**没清翻译行** —— 于是歌词条上会一直挂着
     * 上一首的翻译那一行（`with-trans` 的高度也赖着不走）。另外，如果新歌的
     * 当前行号恰好与旧歌相同（长歌词切到中间），行号比较也发现不了歌词换了。
     * 用 rev 做判据，这一整类残留就都堵住了。
     */
    const tlRev = SNAP.rev;
    const force = strip.lastRev !== tlRev;
    strip.lastRev = tlRev;

    const tl = SNAP.timeline;
    if (!tl || !(tl.lines || []).length) {
      // 没歌词：把**原因**写出来，而不是干挂一个"♪"
      // （"被限流"和"这首歌本来就没词"是两回事，用户需要分得清）
      const why = SNAP.hasLyric ? '' : (SNAP.diag && SNAP.diag.reason) || '';
      const txt = why
        ? (/操作频繁|请稍候|频繁/.test(why) ? '歌词被网易云限流，稍后自动重试' : '无歌词：' + why)
        : (state && state.track ? '♪ 这首歌没有歌词' : '♪ 未在播放');
      if (force || strip.lastIdx !== -3 || strip.cur._why !== txt) {
        strip.lastIdx = -3;
        strip.cur._why = txt;
        strip.cur.className = 'ls-line ls-cur ls-plain ls-none';
        strip.cur.textContent = txt;
        strip.prev.textContent = '';
        strip.next.textContent = '';
        applyTransRow(null);       // 翻译行也要清（否则残留上一首的译文）
      }
      return;
    }

    /**
     * 位置**直接用上报值，不做外推**（2026-09-26 修"切换时文字闪烁"）。
     *
     * 之前这里用 `LyricSync.interpolate()` 按 serverTime 外推 —— 那套是给叠加层的
     * **逐字填充**准备的（已下线）。对歌词条来说外推有害无益，而且会**系统性抖动**：
     *   · 状态 10Hz 推、播放核心 5Hz 上报位置
     *   · 于是每隔一条消息，`position` 还没更新，而 `now - serverTime` 变小了
     *     → 外推值比上一条**倒退**一次（实测约 0.2s 一步）
     *   · `locate()` 的 0.35s 预滚让换行点很"脆"，一倒退就把行号翻回上一行
     *     → 文字在相邻两行之间来回跳，看起来就是闪烁
     *
     * 现在只画"当前行"、行内没有动画，所以用上报值就够：它本身就是
     * `audio.currentTime`，**播放期间单调递增**，换行点确定、不再抖。
     * 代价只是换行最多晚 100ms（10Hz），没有逐字染色，完全看不出来。
     */
    const pos = SNAP.position;
    const at = LyricSync.locate(tl, pos);

    // ---- 还没唱到第一行（前奏 / 刚起播）
    if (!at || at.index < 0) {
      applyStripStyle(effectiveStripCfg());
      if (force || strip.lastIdx !== -1) {
        strip.lastIdx = -1;
        strip.cur.className = 'ls-line ls-cur ls-plain ls-none';
        strip.cur.textContent = '♪ 前奏…';
        strip.prev.textContent = '';
        strip.next.textContent = (tl.lines[0] && tl.lines[0].text) || '';
        applyTransRow(null);       // 前奏期间不该还挂着上一首的译文
      }
      return;
    }

    // 歌词外观来自「已保存配置 + 面板里的即时预览」，见 effectiveStripCfg/applyStripStyle
    const ovCfg = effectiveStripCfg();

    /**
     * **行变了才动 DOM** —— 每帧只改一个 CSS 变量。
     * 行没变的绝大多数帧里开销≈0（这是叠加层那边踩出来的经验：
     * 10Hz 状态 + 60fps 渲染，一旦每帧重建 DOM 就会拖垮主线程）。
     */
    /**
     * 重建条件 = **行号变了 或 歌词设置变了**。
     *
     * 后半条是必须的（和叠加层 renderSig 同一个道理）：用户在面板里改
     * 「翻译」/「逐字」开关时，当前行并没有换行，只比较行号就永远不重建 ——
     * 表现就是"改了没反应，要等下一行才生效"。
     */
    /**
     * 签名要覆盖**所有会改变歌词条长相的设置**（主题/逐字/翻译 + 外观）。
     * 只放前三个的话，改字号/颜色这些还是会"点了没反应"（用户报告的那个）。
     */
    const cfgSig = [
      ovCfg.theme, ovCfg.showTranslation,
      // 只认歌词条自己的 stripFontSize；叠加层的 fontSize 是另一套设置，
      // 放进签名会导致"改直播字幕字号，底部歌词条也跟着重建"（2026-11-05 用户反馈）。
      ovCfg.stripFontSize, ovCfg.stripFontFamily, ovCfg.stripColor, ovCfg.stripActiveColor,
      ovCfg.stripStrokeColor, ovCfg.stripStrokeWidth, ovCfg.stripOpacity, ovCfg.align,
    ].join('|');
    if (force || at.index !== strip.lastIdx || cfgSig !== strip.lastCfgSig) {
      strip.lastCfgSig = cfgSig;
      applyStripStyle(ovCfg);
      strip.lastIdx = at.index;
      strip.prev.textContent = at.prev ? at.prev.text : '';
      strip.next.textContent = at.next ? at.next.text : '';
      strip.cur.textContent = at.current.text || '♪';
      // 恒为纯色高亮（逐字染色已下线，2026-09-26）
      strip.cur.className = 'ls-line ls-cur ls-plain';
    }
    // 翻译行每帧都过一遍（内部"没变就直接 return"）——
    // 这样中途改「翻译」开关也能立刻生效，不必等下一行
    applyTransRow(at.current);
  }

  /**
   * 翻译行（"双语"就是它）。
   *
   * 跟随**叠加层的同一套设置**：`showTranslation` 关掉就不显示，
   * 有翻译才占位并加高歌词条 —— 这样在面板里改歌词设置，
   * 叠加层和底部歌词条会**一起变**（之前歌词条完全忽略这些设置，
   * 用户以为"改了没生效"）。
   */
  function applyTransRow(line) {
    if (!strip.trans) return;   // 旧页面缓存时元素可能不在
    const ov = (config && config.overlay) || {};
    const txt = ov.showTranslation && line && line.trans ? line.trans : '';
    const show = !!txt;
    if (strip.trans.hidden === !show && strip.trans.textContent === txt) return;
    strip.trans.textContent = txt;
    strip.trans.hidden = !show;
    strip.el.classList.toggle('with-trans', show);
    updateStripHeight();
  }

  /**
   * 把叠加层的**歌词外观设置**同步到底部歌词条（2026-09-26）。
   *
   * 之前歌词条只有自己一套写死的样式 —— 用户在面板里改字号/颜色/描边/对齐，
   * 叠加层跟着变了，歌词条却纹丝不动，于是"点了保存没变化"（用户报告）。
   * 现在这些设置都映射成 `--ls-*` 变量：
   *   stripFontSize → 当前行字号（**歌词条自己的设置**，与叠加层 `fontSize` 无关；
   *                   10~24px，因为 74/94px 高的条再大就会挤掉上下行）
   *   color       → 非当前行颜色
   *   activeColor → 当前行（含它的翻译行）颜色
   *   stroke*     → 文字描边（text-shadow）
   *   opacity     → 整条文字透明度
   *   align       → 对齐
   */
  /** 底部歌词条自己的字号（10~24px）。缺省 23 = 旧版 round(42 * 0.55)，升级观感不变 */
  function stripFontPx(ov) {
    const n = Number(ov && ov.stripFontSize);
    return Math.max(10, Math.min(24, Math.round(Number.isFinite(n) && n > 0 ? n : 23)));
  }

  /** 回填歌词条字体下拉；配置里是自定义字体栈时追加一项，避免保存时静默丢配置 */
  function fillStripFontSelect(sel, value) {
    if (!sel) return;
    const v = value || '"Microsoft YaHei UI", "Noto Sans SC", system-ui, sans-serif';
    let found = false;
    for (let i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === v) { found = true; break; }
    }
    if (!found) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = '自定义：' + v;
      sel.appendChild(opt);
    }
    sel.value = v;
  }

  /** 打开面板时把当前配置回填进去（缺键回退到叠加层的旧值，保证老配置观感不变） */
  function fillStripPanel(ov) {
    ov = ov || {};
    fillStripFontSelect($('lsFont'), ov.stripFontFamily || ov.fontFamily);
    $('lsSize').value = stripFontPx(ov);
    const color = ov.stripColor || ov.color;
    const active = ov.stripActiveColor || ov.activeColor;
    const stroke = ov.stripStrokeColor || ov.strokeColor;
    if (/^#[0-9a-f]{6}$/i.test(color || '')) $('lsColor').value = color;
    if (/^#[0-9a-f]{6}$/i.test(active || '')) $('lsActive').value = active;
    if (/^#[0-9a-f]{6}$/i.test(stroke || '')) $('lsStroke').value = stroke;
    const sw = Number(ov.stripStrokeWidth != null ? ov.stripStrokeWidth : ov.strokeWidth) || 0;
    $('lsStrokeW').value = Math.max(0, Math.min(12, sw));
    const op = ov.stripOpacity != null ? ov.stripOpacity : (ov.opacity == null ? 1 : ov.opacity);
    $('lsOpacity').value = Math.round(Math.max(0, Math.min(1, Number(op) || 0)) * 100);
    updateStripPanelReadouts();
  }

  function updateStripPanelReadouts() {
    const sw = $('lsStrokeW');
    if (sw && $('lsStrokeTxt')) $('lsStrokeTxt').textContent = sw.value + 'px';
    const op = $('lsOpacity');
    if (op && $('lsOpTxt')) $('lsOpTxt').textContent = op.value + '%';
  }

  /** 已保存配置 + 面板里的临时预览；每帧重绘都必须走这里，否则预览会被旧配置盖回去 */
  function effectiveStripCfg() {
    const base = (config && config.overlay) || {};
    return strip.preview ? Object.assign({}, base, strip.preview) : base;
  }

  /**
   * 面板里的控件一改就套到歌词条上（只改内联样式，不写配置）。
   * 同时把预览值存进 strip.preview —— tickLyricStrip 每帧都会重算样式，
   * 只改一次内联样式会被下一帧的已保存配置覆盖。
   */
  function previewStripPanel() {
    if (!strip.panel || strip.panel.hidden) return;   // 关闭后延迟触发的 change 不能再把预览拉回来
    updateStripPanelReadouts();
    strip.preview = collectStripStyle();
    applyStripStyle(effectiveStripCfg());
    strip.lastCfgSig = null;
  }

  /** 面板里只收集歌词条自己的键；setOverlay 会深合进 overlay，不碰其它设置 */
  function collectStripStyle() {
    const hex = (id, fallback) => {
      const v = $(id).value;
      return /^#[0-9a-f]{6}$/i.test(v || '') ? v : fallback;
    };
    return {
      stripFontSize: stripFontPx({ stripFontSize: $('lsSize').value }),
      stripFontFamily: $('lsFont').value,
      stripColor: hex('lsColor', '#ffe9a8'),
      stripActiveColor: hex('lsActive', '#ffd54a'),
      stripStrokeColor: hex('lsStroke', '#000000'),
      stripStrokeWidth: Math.max(0, Math.min(12, Number($('lsStrokeW').value) || 0)),
      stripOpacity: Math.max(0, Math.min(1, Number($('lsOpacity').value) / 100)),
    };
  }

  /**
   * 收起面板。丢掉未保存的预览：把歌词条恢复成「上次保存的配置」，
   * 避免用户改了一半直接关掉、界面和配置文件对不上。
   */
  function closeStripPanel() {
    strip.preview = null;
    applyStripStyle((config && config.overlay) || {});
    strip.lastCfgSig = null;
    if (strip.panel) strip.panel.hidden = true;
  }

  async function saveStripPanel() {
    const patch = collectStripStyle();
    const r = await api({ action: 'setOverlay', overlay: patch });
    if (!r || !r.ok) {
      log('error', `底部歌词条设置保存失败：${(r && (r.error || (r.result && r.result.msg))) || '未知错误'}`);
      return;
    }
    config = config || {};
    config.overlay = Object.assign({}, config.overlay, patch);
    strip.preview = null;      // 已落盘，之后每帧直接用 config.overlay
    applyStripStyle(config.overlay);
    strip.lastCfgSig = null;   // 下一帧按新字体/颜色/描边重画
    closeStripPanel();         // 用户要求：保存后自动收起
    log('info', '底部歌词条外观已保存');
  }

  function applyStripStyle(ov) {
    if (!strip.el) return;
    const st = strip.el.style;
    const fs = stripFontPx(ov);
    st.setProperty('--ls-fs', fs + 'px');
    const font = ov.stripFontFamily || ov.fontFamily;
    if (font) st.fontFamily = font;
    const color = ov.stripColor || ov.color;
    const active = ov.stripActiveColor || ov.activeColor;
    if (/^#[0-9a-f]{3,8}$/i.test(color || '')) st.setProperty('--ls-color', color);
    if (/^#[0-9a-f]{3,8}$/i.test(active || '')) st.setProperty('--ls-active', active);
    const sw = Number(ov.stripStrokeWidth != null ? ov.stripStrokeWidth : ov.strokeWidth) || 0;
    const sc = ov.stripStrokeColor || ov.strokeColor || '#000';
    st.setProperty('--ls-stroke', sw > 0
      ? `0 1px ${Math.max(1, Math.round(sw / 2))}px ${sc}`
      : 'none');
    st.textAlign = ov.align || 'center';
    /**
     * 透明度也独立：stripOpacity 优先，老配置没有时回退到 overlay.opacity。
     * 直接设元素 opacity（全工程只在这里真正让歌词条变淡）。
     */
    const op = ov.stripOpacity != null ? ov.stripOpacity : (ov.opacity == null ? 1 : ov.opacity);
    strip.el.style.opacity = String(op);
  }

  /** 歌词条高度：关掉=0 / 有翻译行=94 / 无翻译=74。播放器栏的 bottom 用同一个变量，会一起让位 */
  function updateStripHeight() {
    const h = !strip.on ? 0 : (strip.trans && !strip.trans.hidden ? 94 : 74);
    document.documentElement.style.setProperty('--strip-h', h + 'px');
  }

  /**
   * **页面干扰自检**（2026-09-26 加）。
   *
   * 为什么需要：装了 AdGuard 这类过滤软件时，它会拦截本机 HTTP、往我们页面的
   * `<head>` 里**注入一个外站 `<script>`**，还会**改写我们的 CSP** 好让那个脚本
   * 能加载。那个域名一旦不可达，浏览器就会**阻塞 HTML 解析 20~30 秒**
   * （实测：`readyState` 一直 `loading`、连 `<body>` 都建不出来），
   * 界面和图片看起来全是坏的 —— 用户只会以为程序坏了，根本想不到是过滤软件。
   *
   * 我们**改不动它**（它连 CSP 都改写），能做的是**如实告知**：
   * 把"加载慢了多久 / 页面上有哪些非本机脚本"写进日志，并给出对策。
   */
  function detectPageInterference() {
    try {
      const foreign = Array.from(document.scripts)
        .map((el) => el.src)
        .filter((src) => src && !src.startsWith(location.origin) && !src.startsWith('file:'));
      let elapsed = 0;
      const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
      if (nav) elapsed = nav.domContentLoadedEventEnd || nav.duration || 0;
      if (!foreign.length && elapsed < 3000) return;
      const list = [...new Set(foreign)].slice(0, 4).join('、');
      if (foreign.length) {
        // 注：这个日志面板是 textContent 渲染的 —— 这里不能写 Markdown 的 `**` （会原样显示星号），
        // 也不能写 `<b>`（会被当成普通文字）。强调一律用中文引号。
        log('error', `检测到页面被注入了 ${foreign.length} 个「非本机脚本」（${list}）——`
          + '通常是过滤软件（如 AdGuard）注入了 userscript。'
          + '它会阻塞页面解析、让界面和图片显示不出来。'
          + '请在过滤软件里把「127.0.0.1」或本程序加入「白名单 / 不做过滤」。');
      }
      if (elapsed >= 3000) {
        log('warn', `本次页面加载耗时 ${(elapsed / 1000).toFixed(1)} 秒（正常应 <1 秒）——`
          + '常见原因是过滤软件在拦截本机请求。'
          + '对策：在 AdGuard 等软件里关闭「过滤本机/localhost」或把本程序加入白名单。');
      }
    } catch { /* 诊断失败无所谓，绝不能影响启动 */ }
  }

  // ------------------------------------------------------------------ 启动
  async function boot() {
    const r = await api({ action: 'getConfig' });
    config = (r.result && r.result.config) || null;
    if (config) {
      fillOverlayForm(config.overlay);
      $('room').value = config.bilibili.roomId || '';
      $('localDirs').value = (config.local.dirs || []).join(';');
      fillAccountForm(config);   // 「已配置」占位文案在 face-account.js 里
      // B站登录态：配置里的 cookie 是脱敏后的「（已配置）」，有值就说明存过登录态
      if (config.bilibili.cookie) $('biliStat').textContent = '已配置登录态';

      // 弹幕通道 + 开放平台凭据（secret 在配置里是脱敏值，只用来判断"填过没有"）
      const ol = config.bilibili.openLive || {};
      $('olKeyId').value = ol.accessKeyId || '';
      $('olAppId').value = ol.appId || '';
      $('olAuthCode').value = ol.roomOwnerAuthCode || '';
      if (ol.accessKeySecret) $('olKeySecret').placeholder = '已保存（留空则不改）';
      const dmMode = config.bilibili.danmakuMode === 'browser' ? 'browser' : 'openlive';
      $('dmOpenLive').checked = dmMode === 'openlive';
      $('dmBrowser').checked = dmMode === 'browser';
      applyDmModeUI();
    }
    // 两个独立地址：直播姬里各放一个浏览器源，位置互不干扰
    $('addr').textContent = location.origin + '/overlay?only=lyrics';
    $('addrInfo').textContent = location.origin + '/overlay?only=info';
    // 设备清单改为状态驱动（见 refreshDevices 注释），不再 15 秒轮询。
    // 要在 connect() 之前挂好，免得第一帧状态到了却调不到。
    window.__nekofmRefreshDevices = refreshDevices;
    connect();
    checkNeteaseStatus(true).catch(() => {});   // 启动就核验一次，别让用户猜
    refreshDevices();
    if (opsFace && opsFace.loadTestGroups) opsFace.loadTestGroups();   // 在 face-ops.js 里
    loadLocal();
    refreshCacheList();
    initLyricStrip();   // 底部歌词条（开着的话立即开始跟帧）
    log('info', 'NekoFM 控制台已就绪');
    detectPageInterference();
  }
  boot();
})();

/* 旧版分页 layoutShell 已整体移除：页面唯一的版面由 assets/ui/shell.js 构建，
   所有逻辑不再有 v1/v2 分支。 */

/* ==========================================================================
   直播状态 / 列表页 / 点歌设置 / 缓存目录
   ---- 整块已搬到 /assets/ui/face-library.js（段2 第四刀），这里只剩接线。
   少挂一个 script 页面照样能开、只是这 6 张卡全没反应 —— 所以缺席必须响亮。
   ========================================================================== */
(function wireLibraryFace() {
  const libraryFace = (window.__nekofmFaces && typeof window.__nekofmFaces.library === 'function')
    ? window.__nekofmFaces.library({ toast: window.__nekofmToast, confirm: window.__nekofmConfirm })
    : null;
  if (libraryFace) return;
  const msg = '/assets/ui/face-library.js 没加载 —— 曲库面的列表、点歌设置、缓存目录按钮都会没反应';
  if (window.__nekofmToast) window.__nekofmToast(false, msg);
  else console.error(msg);
})();

/* ==========================================================================
   已收录曲目 / 歌单两个独立面（face-collection.js / face-playlists.js）
   --------------------------------------------------------------------------
   外壳 assets/ui/shell.js 在 window load 时建好 #v2wrap 与两个挂载点
   #v2mount-collection / #v2mount-playlists，然后派发 nekofm:shell-ready。
   这里收到信号后把两个面模块初始化到各自挂载点（与 library / ops 等面同一接线口径）。
   两个面模块只往 __nekofmFaces 注册工厂、自己不自动运行，所以这里少调一个，
   那个面就是一块空白 —— 缺席时必须响亮（console.error + toast）。
   ========================================================================== */
(function wireCurationFaces() {
  let inited = false;
  function mountCuration() {
    if (inited) return;
    const elC = document.getElementById('v2mount-collection');
    const elP = document.getElementById('v2mount-playlists');
    if (!elC || !elP) return; // 外壳还没建好：等 nekofm:shell-ready
    const F = window.__nekofmFaces || {};
    // 只传 confirm（页内确认框）；toast 由模块内部走 curation-kit 的 K.toast（页内可见 + 主日志）。
    const base = { confirm: window.__nekofmConfirm };
    let ok = true;
    if (typeof F.collection === 'function') {
      try { window.__nekofmFaces.collection(Object.assign({}, base, { mount: elC })); }
      catch (e) { ok = false; console.error('[control] 初始化已收录曲目面失败：', e); }
    } else { ok = false; console.error('[control] window.__nekofmFaces.collection 未加载（检查 control.html 脚本顺序）'); }
    if (typeof F.playlists === 'function') {
      try { window.__nekofmFaces.playlists(Object.assign({}, base, { mount: elP })); }
      catch (e) { ok = false; console.error('[control] 初始化歌单面失败：', e); }
    } else { ok = false; console.error('[control] window.__nekofmFaces.playlists 未加载（检查 control.html 脚本顺序）'); }
    inited = true;
    if (!ok) {
      const msg = '已收录曲目 / 歌单面模块没加载完整 —— 新页面可能无法操作（检查 assets/ui/ 脚本）';
      if (window.__nekofmToast) window.__nekofmToast(false, msg);
    }
  }
  window.addEventListener('nekofm:shell-ready', mountCuration);
  if (document.getElementById('v2wrap')) mountCuration();
})();
