/**
 * 面模块：直播台（live）—— 段2 第五刀
 *
 * 搬进来的四块（原来都长在 control.js 第一个 IIFE 里）：
 *   1. 当前播放列表（队列）的拉取与行渲染          ← renderQueue / refreshQueue
 *   2. 点歌 / 检索 / 视频入队                      ← doOrder / btnSearch / btnOrderVideo
 *   3. 底栏传输控件（播放模式、上一首/暂停/下一首、收藏、进度条拖动）
 *   4. 直播状态卡（开始/结束直播）—— 从 face-library.js 挪过来：
 *      那张卡属于直播台，逻辑留在曲库模块里是错的（第 4 刀遗留）
 *
 * 契约同 face-ops.js / face-overlay.js / face-account.js / face-library.js：
 *   - 只往 window.__nekofmFaces 挂一个 init(ctx)，不碰 DOM 结构、不改宿主内部变量
 *   - ctx 只有 { $, api, log, on, esc, toast, getState, mkKeepButton, ... }
 *   - init 返回宿主还需要主动调用的方法（renderQueue / highlightMode）
 *   - 模块缺席时宿主必须响亮报错（见 control.html 的接线注释）
 */
(function () {
  'use strict';
  if (!window.__nekofmFaces) window.__nekofmFaces = {};

  window.__nekofmFaces.live = function init(ctx) {
    const $ = ctx.$;
    const api = ctx.api;
    const log = ctx.log;
    const on = ctx.on;
    const esc = ctx.esc;
    const toast = ctx.toast || function () {};
    const getState = ctx.getState || function () { return null; };
    const mkKeepButton = ctx.mkKeepButton;

    // ------------------------------------------------------------------ 当前播放列表（队列）
    /** 完整队列的本地缓存（状态里只带前 8 条，见宿主 renderState 的说明） */
    let queueView = null;
    let queueFetchSeq = 0;
    /** 上次渲染用的队列变更签名（服务端算的 rev），变了才重画 */
    let _qRev = null;
    /**
     * 「当前待播放列表」：正在放歌单 / 已收录曲目 / 闲时歌单时，由服务端 pending
     * 给出那份列表的待播曲目（state 里只带前 8 条 + rev，完整列表按需拉）。
     */
    let pendingView = null;
    let pendingFetchSeq = 0;
    let _pRev = null;
    /** 点歌队列默认说明（切换列表来源后要能还原；从 DOM 里取，避免两处文案漂移） */
    const QUEUE_HINT_DEFAULT = $('qHint') ? $('qHint').textContent : '';

    /**
     * 拉一份**完整**的当前播放列表。
     * 用序号防乱序：连点几下（顶/撤/切歌）会并发几次请求，
     * 旧的那次晚回来不能盖掉新的（否则界面会闪回旧队列）。
     */
    async function refreshQueue() {
      const my = ++queueFetchSeq;
      const r = await api({ action: 'listQueue' });
      if (my !== queueFetchSeq) return;
      const d = (r && r.result) || {};
      if (!d.ok) return;
      queueView = { current: d.current || null, items: d.items || [], total: d.total || 0 };
    }
    /** 拉一份完整的「当前待播放列表」（同样用序号防乱序） */
    async function refreshPending() {
      const my = ++pendingFetchSeq;
      const r = await api({ action: 'listPending' });
      if (my !== pendingFetchSeq) return;
      const d = (r && r.result) || {};
      if (!d.ok) return;
      pendingView = d;
    }
    // 宿主 renderState 与曲库面的动作都要能主动拉一次
    window.__nekofmRefreshQueue = refreshQueue;

    /**
     * 渲染队列这一列。宿主每次收到状态就调（10Hz）。
     *
     * **内容没变就不重建 DOM。**
     * 原来每次都 innerHTML='' 整列重建 —— 用户在 mousedown 与 mouseup 之间
     * 按钮被换成新节点，click 就不会触发，表现成"点『撤』没反应""点『拉黑』没反应"
     * （实测被反馈）。用签名比较，只有队列真的变了才重画。
     */
    /**
     * 队列行的**动作定义（唯一真相）**：只喂给右键菜单（openCtx）。
     * 返回的按钮只是动作载体，不进 DOM —— 列表行内保持零控件。
     */
    const BL_OPTS = [['song', '这首歌'], ['keyword', '标题关键词'], ['artist', '歌手'], ['bvid', 'BV号']];
    const KEEP_TITLE = '保存到「已收录曲目」，开播时作为闲时播放的来源';

    function buildQueueActs(it) {
      const top = document.createElement('button');
      top.textContent = '顶';
      top.title = '把这首提到队列最前';
      top.onclick = () => api({ action: 'queueMove', index: it.position, where: 'top' });

      // 拉黑：外面套个"拉黑"字样的标签 ——
      // 原来是个光秃秃的下拉框，用户根本不知道它是干什么的（实测被问过）。
      const blWrap = document.createElement('span');
      blWrap.className = 'bl-wrap';
      blWrap.title = '选择拉黑的粒度，再点右边的「拉黑」';
      const blLabel = document.createElement('span');
      blLabel.className = 'bl-label';
      blLabel.textContent = '拉黑';
      const sel = document.createElement('select');
      BL_OPTS.forEach(([v, t]) => {
        const o = document.createElement('option');
        o.value = v; o.textContent = t;
        sel.appendChild(o);
      });
      sel.value = it.source === 'bilibili' ? 'bvid' : 'song';
      sel.title = '拉黑粒度：这首歌 / 标题关键词 / 歌手 / BV号';
      blWrap.appendChild(blLabel);
      blWrap.appendChild(sel);
      const blk = document.createElement('button');
      blk.textContent = '执行';
      blk.title = '按左边选的粒度加入黑名单，并把这首先从队列撤下';
      blk.onclick = async () => {
        const r = await api({ action: 'blacklistFromQueue', index: it.position, type: sel.value });
        if (r.ok) log('info', `已拉黑（${sel.options[sel.selectedIndex].textContent}）：${it.name}`);
      };

      // 保存到已收录曲目 —— 队列里的好歌可以留到下一场
      const keep = mkKeepButton({
        saved: it.saved,
        title: KEEP_TITLE,
        // 队列项没有 song 字段（精简版 `_brief`），要用 key 回查
        onAdd: () => api({ action: 'savedAdd', key: it.key }),
      });
      const rm = document.createElement('button');
      rm.textContent = '撤';
      rm.onclick = () => api({ action: 'remove', index: it.position });
      return { top, blWrap, sel, blk, keep, rm };
    }

    /** 把 buildQueueActs 的结果翻译成右键菜单项。 */
    function queueMenuOf(it, a) {
      const menu = [{ label: '置顶到队列最前', title: a.top.title, run: () => a.top.click() }, '-'];
      for (const [v, t] of BL_OPTS) {
        menu.push({
          label: `拉黑（${t}）`,
          title: `按「${t}」粒度加入黑名单，并把这首先从队列撤下`,
          run: () => { a.sel.value = v; a.blk.click(); },
        });
      }
      menu.push('-');
      menu.push({ label: a.keep.textContent, disabled: a.keep.disabled, title: a.keep.title, run: () => a.keep.click() });
      menu.push('-');
      menu.push({ label: '从队列移除', danger: true, title: '把这首先从当前播放列表撤下', run: () => a.rm.click() });
      return menu;
    }

    /**
     * 用 lit 画队列列（patch，不清空重建）。
     *
     * 这里是 lit 收益最大的地方：这是 **10Hz 热路径**，以前靠
     * `ul.dataset.sig` 签名比较 + `busy`（原生下拉展开时不重画）两个 hack
     * 来回避"整列重建把 mousedown/mouseup 之间的节点换掉"的毛病。
     * lit 本身就是最小 diff、节点复用，这两个 hack 在 v2 侧可以退休。
     */
    function queueCurSig(cur, items) {
      if (cur) {
        return `cur:${cur.key || ''}|${cur.name || ''}|${cur.uname || ''}`;
      }
      const playing = (items || []).find((it) => it && it.playing === true);
      return playing
        ? `item:${playing.key || ''}|${playing.position || ''}|${playing.name || ''}`
        : 'none';
    }
    /**
     * 重画前抓滚动状态：
     *   · 同一份列表、同一首当前曲 → 保留用户滚动位置（不能因为刷新列表回到最前面）
     *   · 当前曲变化 / 首次进入 / 换列表 → 把当前高亮行滚到可见（随当前歌曲走）
     */
    function queueScrollBefore(ul, opts, cur, items) {
      const kind = opts.kind || 'queue';
      const viewId = String(opts.viewId || kind);
      const curSig = queueCurSig(cur, items);
      const prev = ul.__qScroll || null;
      const sameView = !!(prev && prev.viewId === viewId && prev.kind === kind);
      return {
        kind, viewId, curSig, sameView, prevTop: ul.scrollTop,
        curChanged: !prev || !sameView || prev.curSig !== curSig,
      };
    }
    function queueScrollAfter(ul, view) {
      if (!ul || !view) return;
      if (view.sameView && !view.curChanged) {
        ul.scrollTop = view.prevTop;
      } else if (view.curChanged) {
        ul.scrollTop = view.sameView ? view.prevTop : 0;
        const row = ul.querySelector('li.q-current');
        if (row && ul.clientHeight > 0) {
          const ur = ul.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          const pad = 4;
          let delta = 0;
          if (rr.top < ur.top + pad) delta = rr.top - (ur.top + pad);
          else if (rr.bottom > ur.bottom - pad) delta = rr.bottom - (ur.bottom - pad);
          if (delta) ul.scrollTop = Math.max(0, ul.scrollTop + delta);
        } else if (!view.sameView) {
          ul.scrollTop = 0;
        }
      }
      ul.__qScroll = { viewId: view.viewId, kind: view.kind, curSig: view.curSig };
    }

    function paintQueueLit(ul, cur, items, opts = {}) {
      const { html, render, nothing } = window.__nekofmLit;
      const kind = opts.kind || 'queue';
      const emptyTip = opts.emptyTip || '队列为空，等弹幕点歌或在上方点歌';
      const scrollView = queueScrollBefore(ul, opts, cur, items);
      // 首次由 lit 接管时，容器里可能还留着第一帧（lit 未加载时）纯 DOM 拼的行 ——
      // 先清一次，保证同一行不会出现两份。
      if (!ul.__litOwned) { ul.textContent = ''; ul.__litOwned = true; }

      const rows = [];
      // 这些单元格的文字在 render() 之后整格写入，模板里不绑文本表达式。
      // 原因：第三方日语注音脚本（如「片假名终结者」/ AdGuard 用户脚本）会把文本节点
      // 拆成 <ruby>…<rt></rt></ruby> 等一串兄弟节点；lit 的文本绑定只改它最初创建的
      // 那一个节点，被拆出去的旧节点会留在原地，下一首的名字就会和旧歌名粘在一起。
      const texts = [];
      if (cur) {
        // 正在放的那首可能不在待播列表里（从「已播放」回退 / 手动播了队列之外的歌单）
        // —— 如实说明一句，免得用户以为列表丢歌
        const where = !cur.outsideQueue ? '正在播放'
          : (cur.outsideKind === 'idle' ? '正在播放（列表之外的歌单）' : '正在播放（从已播放回退）');
        rows.push(html`<li class="q-current" data-cur="1">
          <span class="idx">▶</span>
          <span class="nm" title=${cur.name}></span>
          <span class="by"></span>
          ${cur.uname ? html`<span class="by"></span>` : nothing}
        </li>`);
        texts.push(cur.name || '', where + (cur.artistText ? ' · ' + cur.artistText : ''));
        if (cur.uname) texts.push(cur.uname);
      }
      if (!items.length) {
        rows.push(html`<li><span class="tip">${emptyTip}</span></li>`);
      }
      items.forEach((it) => {
        const playing = it.playing === true;
        rows.push(html`<li class=${playing ? 'q-current' : ''} data-pos=${it.position}>
          <span class="idx">${playing ? '▶' : it.position}</span>
          <span class="nm" title=${it.name}></span>
          <span class="by"></span>
          ${it.uname ? html`<span class="by"></span>` : nothing}
        </li>`);
        texts.push(it.name || '', it.artistText || '');
        if (it.uname) texts.push(it.uname);
      });

      render(rows, ul);
      const cells = ul.querySelectorAll('.nm, .by');
      for (let i = 0; i < cells.length; i++) {
        const el = cells[i];
        const text = String(texts[i] == null ? '' : texts[i]);
        // 只在期望值变化时整格重写。扩展改写后的 textContent 仍等于歌名（<rt> 还是空的），
        // 但作者填过翻译后可能不同 —— 用自己记的期望值判断，避免每帧抹掉它的标注。
        if (el.__queueText === text) continue;
        el.textContent = text;
        el.__queueText = text;
      }
      ul.__q = { cur, items, kind };
      queueScrollAfter(ul, scrollView);

      // 监听器只挂一次（挂在 ul 上做事件委托）——
      // 每次右键现造动作节点：这些动作用完就丢，不会随 10Hz 反复创建。
      if (!ul.__ctxBound) {
        ul.__ctxBound = true;
        ul.addEventListener('contextmenu', (e) => {
          const li = e.target.closest('li');
          const ctxMenu = window.__nekofmCtxMenu;
          if (!li || !ctxMenu || !ul.__q) return;
          e.preventDefault();
          e.stopPropagation();
          // 已收录曲目 / 用户歌单 / 闲时歌单的「待播放列表」：可立刻播放、可从来源里真正移出
          if (ul.__q.kind === 'manual' || ul.__q.kind === 'idle') {
            const it = (ul.__q.items || []).find((x) => String(x.position) === String(li.dataset.pos));
            if (!it) return;
            ctxMenu.openCtx(e.clientX, e.clientY,
              `${it.name}${it.uname ? ' · ' + it.uname : ''}`, [
                {
                  label: '立刻播放',
                  title: '马上播放这首，随后仍按当前播放模式接着走',
                  run: () => { api({ action: 'playPending', key: it.key }); },
                },
                '-',
                {
                  label: '从列表中移出',
                  danger: true,
                  title: '从本次播放会话的待播放列表中移出这首（不改动原歌单与已收录曲目）；正在放的这首会播完，下一首按剩余列表接着来',
                  run: async () => {
                    const r = await api({ action: 'removePending', key: it.key });
                    const res = r && r.result;
                    if (res && !res.ok && res.msg) log('warn', res.msg);
                  },
                },
              ]);
            return;
          }
          // 其余只读待播视图不挂菜单：置顶、拉黑、撤下只属于点歌队列
          if (ul.__q.kind !== 'queue') return;
          if (li.dataset.cur) {
            const cur0 = ul.__q.cur;
            if (!cur0) return;
            const keep = mkKeepButton({
              saved: cur0.saved,
              title: KEEP_TITLE,
              onAdd: () => api({ action: 'savedAdd', key: cur0.key, uname: cur0.uname }),
            });
            ctxMenu.openCtx(e.clientX, e.clientY,
              `${cur0.name}${cur0.uname ? ' · ' + cur0.uname : ''}`,
              [{ label: keep.textContent, disabled: keep.disabled, run: () => keep.click() }]);
            return;
          }
          const it = (ul.__q.items || []).find((x) => String(x.position) === String(li.dataset.pos));
          if (!it) return;
          ctxMenu.openCtx(e.clientX, e.clientY,
            `${it.name}${it.uname ? ' · ' + it.uname : ''}`, queueMenuOf(it, buildQueueActs(it)));
        });
      }
    }

    function renderQueue(s) {
      /**
       * 空场（没有在播曲目、也没有任何待播任务，实际只出现在刚启动）：
       * 上一首 / 下一首没有可操作的对象，禁用掉，避免误点去起播旧逻辑的闲时歌单；
       * 想开始听歌就点「播放/暂停」，服务端会从已收录曲目里随机起播一首。
       */
      const vacant = !!(s && s.player && s.player.vacant);
      const btnPrev = $('btnPrev');
      const btnSkip = $('btnSkip');
      if (btnPrev) {
        btnPrev.disabled = vacant;
        btnPrev.title = vacant ? '还没有在播或待播的歌：先在「已收录曲目」选一首，或直接点「播放/暂停」随机开始' : '上一首';
      }
      if (btnSkip) {
        btnSkip.disabled = vacant;
        btnSkip.title = vacant ? '还没有在播或待播的歌：先在「已收录曲目」选一首，或直接点「播放/暂停」随机开始' : '下一首（工具本地操作，不受弹幕权限限制）';
      }
      const p = (s && s.pending) || null;
      const pKind = p && (p.kind === 'manual' || p.kind === 'idle') ? p.kind : null;
      const cnt = $('qCount');
      const titleEl = $('qTitle');
      const hintEl = $('qHint');
      const actionsEl = $('qActions');
      const ul = $('queue');

      /**
       * 正在放**歌单 / 已收录曲目 / 闲时歌单**（而不是点歌队列）：
       * 卡片显示这份列表的「当前待播放列表」——第一行是正在放的那首，下面是它后面要播的曲目。
       * 这份列表是只读序列（右键置顶/拉黑只属于点歌队列），所以隐藏队列动作行。
       */
      if (pKind) {
        if (p.rev && p.rev !== _pRev) {
          _pRev = p.rev;
          refreshPending();
        }
        // 状态里的 pending 只带前 8 条：新 rev 到达、完整列表还在拉取时，继续展示上一份同来源的完整列表，
        // 不能用 8 条快照把长列表瞬间截短（浏览器会把 scrollTop 夹回去，看起来就像自己滚回了顶部）。
        const pv = (pendingView && pendingView.rev === p.rev)
          ? pendingView
          : (pendingView && pendingView.kind === pKind && pendingView.title === p.title
            && pendingView.staticRange === p.staticRange ? pendingView : p);
        // 非直播的手动播放：列表是固定的「播放范围」，当前曲在列表内用 ▶ 标出（不再单独占第一行）
        const isStaticRange = pv.staticRange === true;
        if (titleEl) titleEl.textContent = '当前待播放列表';
        if (cnt) cnt.textContent = isStaticRange ? `（共 ${pv.total || 0} 首）` : `（待播 ${pv.total || 0} 首）`;
        if (hintEl) {
          const src = pv.title && pv.title !== pv.label ? pv.title : pv.label;
          hintEl.textContent = isStaticRange
            ? `正在播放：${src}。这里列出完整播放范围（共 ${pv.total || 0} 首），已播放的曲目保留在列表中${pv.repeatOne ? '（单曲循环中：将一直重复当前曲目）' : ''}。`
            : `正在播放：${src}。下面列出这份列表接下来要播的曲目${pv.repeatOne ? '（单曲循环中：将一直重复当前曲目）' : ''}。`;
        }
        if (actionsEl) actionsEl.style.display = 'none';
        if (!ul) return;
        const items = pv.items || [];
        const cur = isStaticRange ? null : (pv.current || null);
        const emptyTip = isStaticRange
          ? '播放列表为空'
          : pv.repeatOne
          ? '单曲循环中：将一直重复播放当前曲目'
          : '本轮已播到最后一首，播完后会重新开始一轮';
        const viewId = `pending|${pKind}|${pv.title || pv.label || ''}|${pv.staticRange ? 's' : 'd'}`;
        _lastQueue = { cur, items, kind: pKind, emptyTip, viewId };
        if (window.__nekofmLit && typeof window.__nekofmLit.render === 'function'
          && typeof window.__nekofmLit.html === 'function') {
          paintQueueLit(ul, cur, items, { kind: pKind, emptyTip, viewId });
        } else {
          paintQueuePlain(ul, cur, items, { kind: pKind, emptyTip, viewId });
        }
        return;
      }

      // ---- 点歌队列（或空闲）：与原来一致
      const q = (s && s.queue) || {};
      /**
       * 状态广播里只带**前 8 条**（10Hz，刻意压载荷），队列长了就看不到后续项
       * （用户报告"待播放列表无法查看后续项"）。
       *
       * 现在按 `rev`（服务端算的变更签名）判断：变了就拉一份**完整**的
       * （listQueue，人力频率的一次请求），渲染仍走下面同一段代码，
       * 只是数据源换成 `queueView`。签名而不是条数 —— 置顶/上一首回退这类
       * "条数不变的重排"也必须被发现。
       */
      if (q.rev && q.rev !== _qRev) {
        _qRev = q.rev;
        refreshQueue();
      }
      const qv = queueView || { current: q.current || null, items: q.items || [], total: q.total || 0 };
      if (titleEl) titleEl.textContent = '当前播放列表';
      if (cnt) cnt.textContent = `（待播 ${qv.total} 首）`;
      if (actionsEl) actionsEl.style.display = '';
      if (hintEl) {
        // 非直播时在控制台点歌会抢占本地播放：告诉操作者点歌队列播完会回到哪里
        hintEl.textContent = (p && p.kind === 'queue' && p.resume)
          ? `点歌队列播完后将回到「${p.resume.label}」继续播放${p.resume.name ? `《${p.resume.name}》` : '被打断的那首'}。`
          : QUEUE_HINT_DEFAULT;
      }
      if (!ul) return;

      // **正在播放的那首也要显示出来**：它已被 queue.next() 从待播里取出，
      // 只渲染 items 的话，用户点完歌立刻看到"队列为空"，会以为没点上（实测被反馈）。
      const items = qv.items || [];
      const cur = qv.current;
      const emptyTip = '队列为空，等弹幕点歌或在上方点歌';

      /* 唯一渲染路径：lit 已就绪走 patch（节点复用，10Hz 不重建）；
         lit 还没到（type=module，比 classic script 晚）时先用纯 DOM 占位，
         `nekofm:lit-ready` 到达后立即用同一份队列数据重画。行内零控件，动作只在右键菜单。 */
      _lastQueue = { cur, items, kind: 'queue', emptyTip, viewId: 'queue' };
      if (window.__nekofmLit && typeof window.__nekofmLit.render === 'function'
        && typeof window.__nekofmLit.html === 'function') {
        paintQueueLit(ul, cur, items, { kind: 'queue', emptyTip, viewId: 'queue' });
      } else {
        paintQueuePlain(ul, cur, items, { kind: 'queue', emptyTip, viewId: 'queue' });
      }
    }

    /** lit 未就绪时的纯 DOM 占位（textContent，无 innerHTML）。 */
    function paintQueuePlain(ul, cur, items, opts = {}) {
      const kind = opts.kind || 'queue';
      const emptyTip = opts.emptyTip || '队列为空，等弹幕点歌或在上方点歌';
      const scrollView = queueScrollBefore(ul, opts, cur, items);
      ul.textContent = '';
      ul.__q = { cur, items, kind };
      const mk = (tag, cls, text) => {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text != null) el.textContent = String(text);
        return el;
      };
      if (cur) {
        const li = mk('li', 'q-current');
        li.dataset.cur = '1';
        li.appendChild(mk('span', 'idx', '▶'));
        li.appendChild(mk('span', 'nm', cur.name)).title = cur.name || '';
        const where = !cur.outsideQueue ? '正在播放'
          : (cur.outsideKind === 'idle' ? '正在播放（列表之外的歌单）' : '正在播放（从已播放回退）');
        li.appendChild(mk('span', 'by', where + (cur.artistText ? ' · ' + cur.artistText : '')));
        if (cur.uname) li.appendChild(mk('span', 'by', cur.uname));
        ul.appendChild(li);
      }
      if (!items.length) {
        const li = mk('li');
        li.appendChild(mk('span', 'tip', emptyTip));
        ul.appendChild(li);
      }
      items.forEach((it) => {
        const playing = it.playing === true;
        const li = mk('li', playing ? 'q-current' : '');
        li.dataset.pos = String(it.position);
        li.appendChild(mk('span', 'idx', playing ? '▶' : it.position));
        li.appendChild(mk('span', 'nm', it.name)).title = it.name || '';
        li.appendChild(mk('span', 'by', it.artistText || ''));
        if (it.uname) li.appendChild(mk('span', 'by', it.uname));
        ul.appendChild(li);
      });
      queueScrollAfter(ul, scrollView);
    }

    // lit 是 type=module，到达晚于本模块：到了就把队列按最新数据重画一次
    let _lastQueue = null;
    window.addEventListener('nekofm:lit-ready', () => {
      const ul = $('queue');
      if (!ul || !_lastQueue) return;
      try {
        paintQueueLit(ul, _lastQueue.cur, _lastQueue.items, {
          kind: _lastQueue.kind, emptyTip: _lastQueue.emptyTip, viewId: _lastQueue.viewId,
        });
      } catch (e) { console.error('[live] lit ready 重画队列失败', e); }
    });

    // ------------------------------------------------------------------ 点歌 / 检索
    /** 把服务端返回的失败原因**明确显示出来**（以前失败是完全静默的，用户以为界面坏了） */
    function showOrderFailure(msg) {
      const box = $('results');
      if (box) box.innerHTML = `<div class="tip">⚠️ ${esc(msg)}</div>`;
      log('error', msg);
    }

    const doOrder = async () => {
      const kw = $('kw').value.trim();
      if (!kw) return;
      const src = $('src').value || null;
      const box = $('results');
      if (box) box.innerHTML = '<div class="tip">搜索并点歌中…</div>';
      // 网易云搜索偶尔要好几秒（限流时更久）。**必须给出进展提示**，
      // 否则就是一直挂着"点歌中…"，用户以为卡死了（实测被反馈）。
      const t1 = setTimeout(() => { if (box) box.innerHTML = '<div class="tip">还在搜索（网易云较慢或正在限流），请稍候…</div>'; }, 5000);
      const t2 = setTimeout(() => { if (box) box.innerHTML = '<div class="tip">搜索超过 15 秒，可能被网易云限流了 — 稍后再试，或先用「只搜索」</div>'; }, 15000);      let r;
      try {
        r = await api({ action: 'order', keyword: kw, source: src });
      } finally {
        clearTimeout(t1); clearTimeout(t2);
      }
      const d = (r && r.result) || {};
      if (d.ok) {
        const nm = d.item && d.item.song ? d.item.song.name : kw;
        // 自动匹配上了就直接放 —— 匹配度低时额外列出候选，但**不拦着播放**
        if (box) {
          // 跨源挑歌时把"这次走的是哪个库"写出来 —— 两个库都有同一首时，
          // 用户看到《晴天》播了谁，得知道是网易云还是酷狗，否则下次换成翻唱毫无线索。
          const from = d.auto && d.auto.from ? (d.auto.from === 'kugou' ? '酷狗' : '网易云') : '';
          box.innerHTML = `<div class="tip">✅ 已自动匹配并播放：《${esc(nm)}》第 ${d.position} 位`
            + (from ? `（${from}）` : '')
            + (d.lowConfidence ? '（匹配度不高，不是这首的话点下面换）' : '') + '</div>';
        }
        log('ok', `已点：《${nm}》第 ${d.position} 位`);
        $('kw').value = '';
        if (Array.isArray(d.candidates) && d.candidates.length) {
          d.candidates.forEach((c) => {
            const row = document.createElement('div');
            row.innerHTML = `<span>${esc(c.name)}</span> <span class="tip">— ${esc(c.artistText || '')}</span> `;
            const b = document.createElement('button');
            b.textContent = '换这首';
            b.onclick = async () => {
              const rr = await api({ action: 'order', song: c, force: true });
              const dd = (rr && rr.result) || {};
              if (dd.ok) { log('ok', `已切到：《${c.name}》`); if (box) box.innerHTML = `<div class="tip">✅ 已换：《${esc(c.name)}》</div>`; }
              else showOrderFailure(dd.msg || '点歌失败');
            };
            row.appendChild(b);
            box.appendChild(row);
          });
        }
        return;
      }
      // 失败一定要说清楚是哪一种
      const why = {
        duplicate: '这首刚放过或已经在队列里了',
        cooldown: '点歌太频繁，稍等一下',
        peruser: '你同时点的歌已达上限',
        full: '队列满了',
        blacklist: '这首在黑名单里',
        notfound: '没有搜到这首歌（换个更准确的名字，或先点「只搜索」挑一首）',
        limit: '接口被限流了，稍后再试',
      }[d.reason] || d.msg || '点歌失败';
      showOrderFailure(why + (d.msg && d.msg !== why ? `（${d.msg}）` : ''));
      // 搜到候选就顺手列出来，让用户直接挑，而不是自己猜歌名
      if (Array.isArray(d.candidates) && d.candidates.length) {
        if (box) box.innerHTML = '<div class="tip">没找到确切匹配，这几个是最接近的，点一首：</div>';
        d.candidates.slice(0, 8).forEach((c) => {
          const row = document.createElement('div');
          row.innerHTML = `<span>${esc(c.name)}</span> <span class="tip">— ${esc(c.artistText || '')}</span> `;
          const b = document.createElement('button');
          b.textContent = '点这首';
          b.onclick = async () => {
            const rr = await api({ action: 'order', song: c });
            const dd = (rr && rr.result) || {};
            if (dd.ok) log('ok', `已点：《${c.name}》第 ${dd.position} 位`);
            else showOrderFailure(dd.msg || '点歌失败');
          };
          row.appendChild(b);
          box.appendChild(row);
        });
      }
    };
    on('btnOrder', 'click', doOrder);
    on('kw', 'keydown', (e) => { if (e.key === 'Enter') doOrder(); });

    /**
     * 结果条的「收起 / 清空」（2026-11-12 加）。
     *
     * 原来只有 `#results` 一个容器，搜完就永久占着版面，用户找不到任何收起/清空的入口。
     * 「收起」只 `hidden`，数据留着 —— 再点「展开」原地恢复，不会因为收起而丢结果；
     * 「清空」才真的扔掉（连结果条一起藏掉）。
     */
    on('btnResultsToggle', 'click', () => {
      const box = $('results');
      if (box.hidden && !box.innerHTML.trim()) return; // 空的就别展开了
      box.hidden = !box.hidden;
      $('btnResultsToggle').textContent = box.hidden ? '展开' : '收起';
    });
    on('btnResultsClear', 'click', () => {
      const box = $('results');
      box.innerHTML = '';
      box.hidden = true;
      $('resultsBar').hidden = true;
      $('resultsInfo').textContent = '';
      $('btnResultsToggle').textContent = '收起';
    });

    on('btnSearch', 'click', async () => {
      const kw = $('kw').value.trim();
      if (!kw) return;
      const box = $('results');
      const bar = $('resultsBar');
      bar.hidden = false;
      box.hidden = false;
      $('btnResultsToggle').textContent = '收起';
      box.innerHTML = '<div class="tip">搜索中…</div>';
      /**
       * 「只搜索」跟着上面的音源下拉走（2026-11-12 加酷狗时一并修）。
       * 以前这里写死 `neteaseSearch`：选了酷狗再点「只搜索」，列出来的是网易云的歌，
       * 点「点这首」却把一首**没有 id 对应关系**的曲子当酷狗曲目塞进队列 ——
       * 界面上看不出问题，播放时才炸。
       *
       * 下拉选「自动」= 两个曲库都搜，结果合并后按相关度排；这种混合列表
       * **必须标出每条的来源**，否则用户看着《孤勇者》两条一模一样，不知道点哪条。
       *
       * 条数取 20：10 条在混合列表里平均每边只有 5 条，稍微冷门的原曲就翻不到
       * （跨源搜索的每源保底名额也是按这个 limit 算的，见 engine.searchAll）。
       */
      const LIMIT = 20;
      const srcSel = $('src').value;
      const r = srcSel === 'kugou'
        ? await api({ action: 'kugouSearch', keyword: kw, limit: LIMIT })
        : srcSel === ''
          ? await api({ action: 'musicSearch', keyword: kw, limit: LIMIT })
          : await api({ action: 'neteaseSearch', keyword: kw, limit: LIMIT });
      const list = (r.result && r.result.songs) || [];
      box.innerHTML = '';
      if (!list.length) {
        $('resultsInfo').textContent = '0 条';
        box.innerHTML = '<div class="tip">没有结果</div>';
        return;
      }
      const srcs = (r.result && r.result.sources) || null;
      const tagOf = (s) => (s.source === 'kugou' ? '酷狗' : s.source === 'bilibili' ? 'B站' : '网易云');
      $('resultsInfo').textContent = `找到 ${list.length} 条`
        + (srcs
          ? `（网易云 ${(srcs.netease && srcs.netease.count) || 0} · 酷狗 ${(srcs.kugou && srcs.kugou.count) || 0}）`
          : `（${tagOf(list[0])}）`);
      list.forEach((s) => {
        const d = document.createElement('div');
        const tag = tagOf(s);
        d.innerHTML = `<span class="tip">[${tag}]</span> <span>${esc(s.name)}</span> <span class="tip">— ${esc(s.artistText)}</span> `;
        const b = document.createElement('button');
        b.textContent = '点这首';
        b.onclick = async () => {
          const rr = await api({ action: 'order', song: s });
          const dd = (rr && rr.result) || {};
          if (dd.ok) log('ok', `已点：《${s.name}》第 ${dd.position} 位`);
          else showOrderFailure(dd.msg || '点歌失败');
        };
        d.appendChild(b);
        box.appendChild(d);
      });
    });

    on('btnOrderVideo', 'click', async () => {
      const v = $('bv').value.trim();
      if (!v) return;
      const r = await api({ action: 'orderVideo', target: v });
      if (r.ok) log('ok', '视频已入队');
      $('bv').value = '';
    });

    // ------------------------------------------------------------------ 传输控件 / 播放模式
    const MODE_LABEL = { order: '顺序播放', 'repeat-all': '列表循环', 'repeat-one': '单曲循环', shuffle: '随机播放' };

    function highlightMode(mode) {
      document.querySelectorAll('#modeGroup .mode').forEach((b) => {
        const on = b.dataset.mode === mode;
        b.style.borderColor = on ? '#1d7b93' : '';
        b.style.background = on ? '#14586b' : '';
        b.style.color = on ? '#d9f6ff' : '';
      });
    }

    document.querySelectorAll('#modeGroup .mode').forEach((b) => {
      b.addEventListener('click', async () => {
        const r = await api({ action: 'setPlayMode', mode: b.dataset.mode });
        if (r.ok) { highlightMode(b.dataset.mode); log('info', '播放模式：' + (r.result.label || MODE_LABEL[b.dataset.mode])); }
      });
    });

    on('btnPrev', 'click', () => api({ action: 'prev' }));
    /**
     * 播放 / 暂停。
     *
     * **如实反馈**（2026-09-26 修）：什么都没有在播的时候点"播放"，
     * 引擎不会假装播起来（状态保持 idle），这里也要说明白为什么，
     * 否则用户看到"点了没反应"又要以为程序坏了。
     */
    on('btnPlayToggle', 'click', async () => {
      const r = await api({ action: 'togglePlay' });
      const d = (r && r.result) || {};
      if (d.did === 'nothing_to_play') {
        log('info', '「已收录曲目」里还没有可播放的歌 —— 先收藏或导入曲目后再点播放');
      }
    });
    on('btnSkip', 'click', () => api({ action: 'skip', uname: '控制台' }));
    // 静音按钮已并入音量控件（点按钮＝静音开关，见 volume-dial.js）
    on('btnFavorite', 'click', async () => {
      const r = await api({ action: 'toggleFavorite' });
      if (r.ok) log('ok', r.result.favorited ? '已收藏当前曲目' : '已取消收藏');
    });

    // 进度条拖动跳转
    {
      const bar = $('seekBar');
      let dragging = false;
      const seekTo = (ev) => {
        const rect = bar.getBoundingClientRect();
        const st = getState();
        const d = (st && st.playback && st.playback.duration) || 0;
        if (!d) return;
        const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
        api({ action: 'seek', position: ratio * d });
      };
      if (bar) {
        bar.addEventListener('mousedown', (e) => { dragging = true; seekTo(e); });
        bar.addEventListener('mousemove', (e) => { if (dragging) seekTo(e); });
        window.addEventListener('mouseup', () => { dragging = false; });
        bar.style.cursor = 'pointer';
      }
    }

    // ------------------------------------------------------------------ 直播状态
    /** 只有两种状态：直播中 / 未直播。切换本身即动作（切到未直播会保存当前列表）。 */
    function paintLive(streaming, savedCount) {
      const isOn = !!streaming;
      const n = savedCount || 0;
      const p = $('livePill'); const b = $('btnToggleLive');
      if (p) { p.textContent = isOn ? '直播中' : '未直播'; p.className = 'pill ' + (isOn ? 'ok' : 'off'); }
      if (b) b.textContent = isOn ? '结束直播' : '开始直播';
      // 直播中（2026-12-27 起）：手动播放已收录 / 歌单 = 按点歌加入待播放列表
      // （单曲=只加该首；播放全部=按顺序全部加入；歌单=整张按顺序加入），播完回闲时歌单。
      const pb = $('btnPlaySaved');
      if (pb) {
        pb.disabled = false;
        pb.title = isOn
          ? '直播中：把手动播放的曲目按点歌加入待播放列表（单曲=只加这首；全部=按顺序全部加入），播完回闲时歌单'
          : '未直播：直接播放全部已收录曲目';
      }
      const hint = $('playSavedHint');
      if (hint) {
        hint.textContent = isOn
          ? '直播中：手动播放单曲 / 歌单 = 按点歌加入待播放列表，播完回闲时歌单'
          : '未直播时可直接播放全部已收录曲目';
      }
      const stat = $('liveStat');
      if (stat) {
        stat.textContent = isOn
          ? `正在直播 · 已收录 ${n} 首`
          : `未直播 · 已收录 ${n} 首`;
      }
    }

    async function setLive(isOn) {
      const r = await api({ action: 'setStreaming', on: isOn });
      const d = (r && r.result) || {};
      paintLive(d.streaming != null ? d.streaming : isOn, d.saved);
      // 已收录页面与闲时选择器的刷新归各自的模块管（这边只广播"直播状态变了"）
      if (window.__nekofmSyncSaved) window.__nekofmSyncSaved();
    }
    if ($('btnToggleLive')) $('btnToggleLive').onclick = async () => {
      const st = await (await fetch('/api/state')).json();
      setLive(!st.streaming);
    };
    // 直播状态开关只保留「直播状态」卡片里那一个（底栏不再重复）
    window.__nekofmPaintLive = paintLive;

    return {
      refreshQueue: refreshQueue,
      renderQueue: renderQueue,
      highlightMode: highlightMode,
      paintLive: paintLive,
      setLive: setLive,
    };
  };
})();
