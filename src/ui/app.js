/* app.js —— 浏览器外壳界面逻辑 */
(() => {
  const native = window.wbNative;
  const $ = (id) => document.getElementById(id);

  const ui = {
    state: null,
    overlay: null,        // null | 'reader' | 'settings'
    reading: null,        // 当前阅读的笔记对象
    config: null,
    lastTabsKey: '',
    lastNotesKey: '',
    lastOmniSync: '',
    live: { key: '', entries: [], thumbs: new Map() },
  };

  // ---------------------------------------------------------------- 小工具
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function fmtTime(sec, withHours) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const p = (n) => String(n).padStart(2, '0');
    return (h > 0 ? h + ':' + p(m) : (withHours ? '0:' + p(m) : p(m))) + ':' + p(s);
  }
  function fmtDur(sec) {
    sec = Math.round(Number(sec) || 0);
    if (sec < 60) return sec + ' 秒';
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    return (h ? h + ' 小时 ' : '') + m + ' 分';
  }
  function shortDate(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function toast(text, kind = 'info', ms = 3200) {
    const t = el('div', 'toast ' + kind, text);
    $('toast-wrap').appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 320); }, ms);
  }

  // ---------------------------------------------------------------- 页面区域坐标上报
  function reportRect() {
    const r = $('page-area').getBoundingClientRect();
    native.invoke('set-rect', { x: r.left, y: r.top, width: r.width, height: r.height });
  }
  window.addEventListener('resize', reportRect);
  window.addEventListener('DOMContentLoaded', () => { reportRect(); setTimeout(reportRect, 120); });

  // ---------------------------------------------------------------- 状态应用
  function renderTabs(st) {
    const key = JSON.stringify(st.tabs.map((t) => [t.id, t.title, t.favicon, t.loading])) + '|' + st.activeTabId;
    if (key === ui.lastTabsKey) return;
    ui.lastTabsKey = key;
    const box = $('tabs');
    box.innerHTML = '';
    st.tabs.forEach((t) => {
      const d = el('div', 'tab' + (t.active ? ' active' : ''));
      d.title = (t.title || '') + '\n' + (t.url || '');
      d.addEventListener('click', () => native.invoke('switch-tab', { id: t.id }));
      d.addEventListener('auxclick', (e) => { if (e.button === 1) native.invoke('close-tab', { id: t.id }); });
      const fav = el('div', 'tab-fav');
      if (t.favicon) {
        const img = el('img'); img.src = t.favicon;
        img.onerror = () => { fav.innerHTML = ''; fav.textContent = (t.title || '?').trim().charAt(0).toUpperCase(); };
        fav.appendChild(img);
      } else if (t.loading) fav.appendChild(el('div', 'tab-spin'));
      else fav.textContent = (t.title || '?').trim().charAt(0).toUpperCase();
      d.appendChild(fav);
      d.appendChild(el('div', 'tab-title', t.title || '新标签页'));
      const x = el('button', 'tab-close', '×');
      x.title = '关闭标签页';
      x.addEventListener('click', (e) => { e.stopPropagation(); native.invoke('close-tab', { id: t.id }); });
      d.appendChild(x);
      box.appendChild(d);
    });
  }

  function renderWatch(st) {
    const v = st.video;
    const dot = $('watch-dot');
    dot.className = 'dot' + (st.busy ? ' busy' : (st.recording ? ' rec' : (v && !v.paused && !v.ended ? ' live' : '')));
    $('badge-mode').textContent = st.picked ? '已锁定画面' : '自动识别';
    $('badge-mode').className = 'badge' + (st.picked ? ' picked' : '');

    if (v) {
      $('video-title').textContent = v.title || '（未命名视频）';
      const parts = [v.site || '', v.duration ? fmtDur(v.duration) : '', v.count > 1 ? `页面共 ${v.count} 个视频` : ''].filter(Boolean);
      $('video-meta').textContent = parts.join(' · ') + (st.recording ? ' · 录音中' : '');
      const pct = v.duration ? Math.min(100, (v.currentTime / v.duration) * 100) : 0;
      $('progress-bar').style.width = pct.toFixed(1) + '%';
      $('time-cur').textContent = fmtTime(v.currentTime);
      $('time-dur').textContent = v.duration ? fmtTime(v.duration) : '--:--';
    } else {
      $('video-title').textContent = '等待播放视频…';
      $('video-meta').textContent = '打开 B站 / YouTube / 慕课等页面，开始播放后自动监听';
      $('progress-bar').style.width = '0%';
      $('time-cur').textContent = '00:00';
      $('time-dur').textContent = '00:00';
    }
    const sl = $('status-line');
    sl.textContent = st.status || '';
    sl.className = 'status-line' + (st.status ? ' ' + (st.statusKind || 'info') : '');

    $('tg-autonext').checked = !!st.autoNext;
    $('tg-autonote').checked = !!st.autoNote;
    $('tg-record').checked = !!st.recordAudio;

    // 地址栏同步（不在编辑时）
    const omni = $('omnibox');
    if (document.activeElement !== omni) {
      const active = st.tabs.find((t) => t.id === st.activeTabId);
      const url = active ? active.url || '' : '';
      if (url !== omni.value && ui.lastOmniSync !== url) { omni.value = url; ui.lastOmniSync = url; }
    }
  }

  // ---------------------------------------------------------------- 实时解析面板（每 5～8 秒滚动输出）
  function resetLivePanel() {
    ui.live.key = '';
    ui.live.entries = [];
    ui.live.thumbs.clear();
    const list = $('live-list');
    if (list) list.innerHTML = '';
    const hint = $('live-hint');
    if (hint) {
      hint.classList.remove('hidden');
      hint.textContent = '开始播放或点「选取画面」后，每 5～8 秒把听到的话和画面重点实时更新在这里';
    }
    const badge = $('live-count');
    if (badge) badge.textContent = '0 条';
    const sub = $('live-sub');
    if (sub) sub.textContent = '';
    const dot = $('live-dot');
    if (dot) dot.className = 'dot';
  }

  async function renderLive(st) {
    const live = st.live;
    const list = $('live-list');
    const hint = $('live-hint');
    const badge = $('live-count');
    const dot = $('live-dot');
    const sub = $('live-sub');
    if (!list) return;
    if (!live || !live.token) {
      if (ui.live.key !== '') resetLivePanel();
      return;
    }
    const key = live.token + '|' + live.seq;
    if (key === ui.live.key) {
      dot.className = 'dot' + (live.active && st.video && !st.video.paused && !st.video.ended ? ' live' : '');
      return;
    }
    ui.live.key = key;
    const data = await native.invoke('get-live');
    if (!data || !data.token || !data.entries) return;
    if (ui.state && ui.state.live && data.token !== ui.state.live.token) return;
    // 只保留最近 12 条缩略图在内存里，旧的释放
    data.entries.forEach((e) => {
      if (e.thumb) {
        const k = e.kind + '|' + e.t + '|' + e.text.slice(0, 16);
        ui.live.thumbs.set(k, e.thumb);
      }
    });
    if (ui.live.thumbs.size > 40) {
      const keep = new Set(data.entries.slice(-14).map((e) => e.kind + '|' + e.t + '|' + e.text.slice(0, 16)));
      for (const k of [...ui.live.thumbs.keys()]) if (!keep.has(k)) ui.live.thumbs.delete(k);
    }
    ui.live.entries = data.entries;
    const frames = data.entries.filter((e) => e.kind === 'frame').length;
    const audios = data.entries.length - frames;
    badge.textContent = data.entries.length + ' 条';
    hint.classList.toggle('hidden', data.entries.length > 0);
    if (sub) sub.textContent = data.entries.length ? `每 5～8 秒实时更新 · 画面 ${frames} 条 · 语音 ${audios} 条` : '';
    dot.className = 'dot' + (live.active && st.video && !st.video.paused && !st.video.ended ? ' live' : '');
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
    list.innerHTML = '';
    data.entries.forEach((e) => {
      const item = el('div', 'live-item ' + (e.kind === 'frame' ? 'frame' : 'audio'));
      const head = el('div', 'li-head');
      head.appendChild(el('span', 'li-time', fmtTime(e.t)));
      head.appendChild(el('span', 'li-kind', e.kind === 'frame' ? '画面' : '语音'));
      if (e.kind === 'audio' && e.end && e.end > e.t) head.appendChild(el('span', 'li-time', '→ ' + fmtTime(e.end)));
      item.appendChild(head);
      if (e.kind === 'frame') {
        const k = e.kind + '|' + e.t + '|' + e.text.slice(0, 16);
        const thumb = e.thumb || ui.live.thumbs.get(k) || '';
        if (thumb) {
          const img = el('img', 'li-thumb');
          img.src = thumb;
          img.alt = '视频画面';
          item.appendChild(img);
        }
      }
      item.appendChild(el('div', 'li-text', e.text));
      list.appendChild(item);
    });
    if (atBottom || data.entries.length <= 2) list.scrollTop = list.scrollHeight;
  }

  function renderNotes(st) {
    const notes = st.notes || [];
    const key = JSON.stringify(notes.map((n) => [n.id, n.imaStatus, n.oneLiner, n.summaryMode]));
    $('notes-count').textContent = notes.length;
    if (key === ui.lastNotesKey) return;
    ui.lastNotesKey = key;
    const box = $('notes-list');
    box.innerHTML = '';
    if (!notes.length) {
      box.appendChild(el('div', 'empty-notes', '还没有笔记。\n播放一个视频，结束后会自动在这里出现一篇整理好的笔记。'));
      return;
    }
    notes.forEach((n) => {
      const item = el('div', 'note-item');
      item.addEventListener('click', () => openReader(n.id));
      item.appendChild(el('div', 'ni-title', n.title || '未命名视频'));
      if (n.oneLiner) item.appendChild(el('div', 'ni-one', n.oneLiner));
      const meta = el('div', 'ni-meta');
      meta.appendChild(el('span', '', shortDate(n.createdAt)));
      const sm = el('span', 'pill ' + (n.summaryMode === 'llm' ? 'llm' : 'ext'), n.summaryMode === 'llm' ? 'AI 总结' : '提取式');
      meta.appendChild(sm);
      const tk = n.transcriptKind;
      meta.appendChild(el('span', 'pill', tk === 'asr' ? '语音转写' : (tk === 'none' ? '无逐字稿' : '字幕')));
      meta.appendChild(el('span', 'pill ima' + (n.imaStatus === 'synced' ? ' done' : ''), n.imaStatus === 'synced' ? '已入 ima' : '待同步 ima'));
      item.appendChild(meta);
      box.appendChild(item);
    });
  }

  function applyState(st) {
    ui.state = st;
    renderTabs(st);
    renderWatch(st);
    renderLive(st);
    renderNotes(st);
  }

  // ---------------------------------------------------------------- 覆盖层
  function showOverlay(view) {
    ui.overlay = view;
    $('placeholder').classList.toggle('hidden', view === null);
    $('reader').classList.toggle('hidden', view !== 'reader');
    $('settings').classList.toggle('hidden', view !== 'settings');
    native.invoke('open-overlay', { open: view !== null });
  }
  function closeOverlay() { ui.overlay = null; showOverlay(null); reportRect(); }

  // ---------------------------------------------------------------- 笔记阅读器
  async function openReader(id) {
    const note = await native.invoke('read-note', { id });
    if (!note) { toast('笔记文件不存在', 'err'); return; }
    ui.reading = note;
    renderReader(note);
    showOverlay('reader');
  }

  function renderReader(note) {
    const body = $('reader-body');
    body.innerHTML = '';
    body.scrollTop = 0;
    const doc = el('div', 'doc');
    const s = note.summary || {};

    doc.appendChild(el('h1', '', note.title || '未命名视频'));

    const meta = el('div', 'doc-meta');
    if (note.site) meta.appendChild(el('span', '', '来源：' + note.site));
    if (note.author) meta.appendChild(el('span', '', '作者：' + note.author));
    if (note.duration) meta.appendChild(el('span', '', '时长：' + fmtDur(note.duration)));
    meta.appendChild(el('span', '', '整理：' + shortDate(note.createdAt)));
    meta.appendChild(el('span', '', note.transcriptSource ? '文本：' + note.transcriptSource : '文本：无逐字稿'));
    doc.appendChild(meta);

    if (note.url) {
      const links = el('div', 'doc-links');
      const a = el('a', '', note.url.length > 90 ? note.url.slice(0, 90) + '…' : note.url);
      a.href = '#';
      a.title = '在浏览器中打开原视频';
      a.addEventListener('click', (e) => { e.preventDefault(); closeOverlay(); native.invoke('navigate', { input: note.url }); });
      links.appendChild(a);
      doc.appendChild(links);
    }

    if (s.oneLiner) doc.appendChild(el('div', 'hl', '“' + s.oneLiner + '”'));
    if (s.error) doc.appendChild(el('div', 'warn-box', s.error));
    if (!s.error && s.mode === 'extractive') doc.appendChild(el('div', 'warn-box', (s.hint || '当前笔记为提取式摘要（简版）。') + ' 在「设置 → 大模型总结」填入 API Key 后，新笔记将由大模型做语义级整理。'));

    if (s.overview) { doc.appendChild(el('h2', '', '整体概述')); doc.appendChild(el('p', '', s.overview)); }

    if (s.keyPoints && s.keyPoints.length) {
      doc.appendChild(el('h2', '', '核心要点'));
      s.keyPoints.forEach((p, i) => {
        const c = el('div', 'kp');
        const t = el('div', 'kp-t');
        t.appendChild(el('span', 'kp-no', String(i + 1).padStart(2, '0')));
        t.appendChild(document.createTextNode(p.point || ''));
        c.appendChild(t);
        if (p.detail) c.appendChild(el('div', 'kp-d', p.detail));
        doc.appendChild(c);
      });
    }

    if (s.concepts && s.concepts.length) {
      doc.appendChild(el('h2', '', '关键概念'));
      s.concepts.forEach((c) => {
        const row = el('div', 'concept');
        row.appendChild(el('b', '', c.term || ''));
        row.appendChild(el('span', '', c.explain || ''));
        doc.appendChild(row);
      });
    }

    if (s.timeline && s.timeline.length) {
      doc.appendChild(el('h2', '', '内容脉络'));
      const tl = el('div', 'tl');
      s.timeline.forEach((t) => {
        const it = el('div', 'tl-item');
        if (t.time) it.appendChild(el('div', 'tl-time', t.time));
        it.appendChild(el('div', 'tl-title', t.title || ''));
        if (t.gist) it.appendChild(el('div', 'tl-gist', t.gist));
        tl.appendChild(it);
      });
      doc.appendChild(tl);
    }

    if (s.takeaways && s.takeaways.length) {
      doc.appendChild(el('h2', '', '结论与行动建议'));
      const ol = el('ol', 'doc-list');
      s.takeaways.forEach((t) => ol.appendChild(el('li', '', t)));
      doc.appendChild(ol);
    }
    if (s.questions && s.questions.length) {
      doc.appendChild(el('h2', '', '复习自测'));
      const ol = el('ol', 'doc-list');
      s.questions.forEach((q) => ol.appendChild(el('li', '', q)));
      doc.appendChild(ol);
    }
    if (s.keywords && s.keywords.length) {
      doc.appendChild(el('h2', '', '关键词'));
      const row = el('div', 'kw-row');
      s.keywords.forEach((k) => row.appendChild(el('span', 'kw', '#' + k)));
      doc.appendChild(row);
    }

    if (Array.isArray(note.recon) && note.recon.length) {
      doc.appendChild(el('h2', '', '视频内容重构（画面 × 语音对齐）'));
      const wrap = el('div', 'recon-wrap');
      note.recon.forEach((r) => {
        if (!r || (!r.screen && !r.speech)) return;
        const item = el('div', 'recon-item');
        item.appendChild(el('div', 'recon-time', `${fmtTime(r.t)} – ${fmtTime(r.end || r.t)}`));
        const body = el('div', 'recon-body');
        if (r.screen) body.appendChild(el('div', 'recon-screen', r.screen));
        if (r.speech) {
          const sp = el('div', 'recon-speech');
          sp.appendChild(el('b', '', '讲解：'));
          sp.appendChild(document.createTextNode(r.speech));
          body.appendChild(sp);
        }
        item.appendChild(body);
        wrap.appendChild(item);
      });
      doc.appendChild(wrap);
    } else if (Array.isArray(note.slides) && note.slides.length) {
      doc.appendChild(el('h2', '', '画面文字 / 课件要点'));
      const wrap = el('div', 'recon-wrap');
      note.slides.forEach((sl) => {
        const item = el('div', 'recon-item');
        item.appendChild(el('div', 'recon-time', fmtTime(sl.t || 0)));
        const body = el('div', 'recon-body');
        body.appendChild(el('div', 'recon-screen', sl.text || ''));
        item.appendChild(body);
        wrap.appendChild(item);
      });
      doc.appendChild(wrap);
    }

    if (note.transcript) {
      const det = el('details');
      det.appendChild(el('summary', '', `原文逐字稿（${note.transcript.length} 字，点击展开）`));
      det.appendChild(el('pre', '', note.transcript));
      doc.appendChild(det);
    } else {
      doc.appendChild(el('h2', '', '原文逐字稿'));
      doc.appendChild(el('div', 'warn-box', '这篇笔记没有拿到逐字稿。' + (note.transcriptError ? '原因：' + note.transcriptError : '')));
    }

    if (note.txtName) doc.appendChild(el('div', 'src-line', 'txt 文件：data\\notes\\' + note.txtName + '\nima 同步队列：data\\ima_inbox\\' + note.txtName));
    body.appendChild(doc);
  }

  async function readerAction(kind) {
    const note = ui.reading;
    if (!note) return;
    if (kind === 'copy') {
      const res = await native.invoke('read-txt', { id: note.id });
      if (res && res.ok) { await navigator.clipboard.writeText(res.txt); toast('已复制笔记全文（含逐字稿）', 'ok'); }
      else toast('读取 txt 失败', 'err');
    } else if (kind === 'open') {
      native.invoke('open-txt', { id: note.id });
    } else if (kind === 'delete') {
      if (!window.confirm('确定删除这篇笔记吗？（会同时删除 txt 文件和 ima 同步队列里对应的条目）')) return;
      await native.invoke('delete-note', { id: note.id });
      toast('笔记已删除', 'ok');
      closeOverlay();
    }
  }

  // ---------------------------------------------------------------- 设置
  async function openSettings() {
    const c = await native.invoke('get-config');
    ui.config = c;
    $('set-home').value = (c.general && c.general.homePage) || '';
    $('set-engine').value = (c.general && c.general.searchEngine) || 'baidu';
    $('set-llm-base').value = (c.llm && c.llm.baseUrl) || '';
    $('set-llm-key').value = (c.llm && c.llm.apiKey) || '';
    $('set-llm-model').value = (c.llm && c.llm.model) || '';
    $('set-asr-base').value = (c.asr && c.asr.baseUrl) || '';
    $('set-asr-key').value = (c.asr && c.asr.apiKey) || '';
    $('set-asr-model').value = (c.asr && c.asr.model) || '';
    if (ui.state && ui.state.dataDir) $('set-datadir').textContent = ui.state.dataDir;
    showOverlay('settings');
  }
  async function saveSettings() {
    const config = {
      general: { homePage: $('set-home').value.trim() || 'https://www.baidu.com', searchEngine: $('set-engine').value },
      llm: { baseUrl: $('set-llm-base').value.trim(), apiKey: $('set-llm-key').value.trim(), model: $('set-llm-model').value.trim() || 'deepseek-chat' },
      asr: { baseUrl: $('set-asr-base').value.trim(), apiKey: $('set-asr-key').value.trim(), model: $('set-asr-model').value.trim() || 'whisper-1' },
    };
    const res = await native.invoke('save-config', { config });
    if (res && res.ok) { toast('设置已保存', 'ok'); closeOverlay(); }
    else toast('保存失败：' + ((res && res.reason) || '未知错误'), 'err');
  }

  // ---------------------------------------------------------------- 事件绑定
  function bind() {
    $('btn-back').addEventListener('click', () => native.invoke('back'));
    $('btn-forward').addEventListener('click', () => native.invoke('forward'));
    $('btn-reload').addEventListener('click', () => native.invoke('reload'));
    $('btn-home').addEventListener('click', () => native.invoke('home'));
    $('btn-newtab').addEventListener('click', () => native.invoke('new-tab'));

    const omni = $('omnibox');
    omni.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const v = omni.value.trim();
        if (v) { native.invoke('navigate', { input: v }); ui.lastOmniSync = ''; omni.blur(); }
      } else if (e.key === 'Escape') { omni.blur(); }
    });

    const doPick = () => native.invoke('pick');
    const doNote = async () => {
      const r = await native.invoke('note-now');
      if (r && r.ok === false && r.reason === 'no-video') toast('当前页面还没识别到视频', 'warn');
    };
    $('btn-pick').addEventListener('click', doPick);
    $('btn-pick2').addEventListener('click', doPick);
    $('btn-note').addEventListener('click', doNote);
    $('btn-note2').addEventListener('click', doNote);
    $('btn-settings').addEventListener('click', openSettings);

    $('tg-autonext').addEventListener('change', (e) => native.invoke('toggle-auto-next', { on: e.target.checked }));
    $('tg-autonote').addEventListener('change', (e) => native.invoke('toggle-auto-note', { on: e.target.checked }));
    $('tg-record').addEventListener('change', (e) => native.invoke('toggle-record', { on: e.target.checked }));

    $('btn-refresh').addEventListener('click', () => native.invoke('refresh-notes'));
    document.querySelectorAll('.foot-btn').forEach((b) => b.addEventListener('click', () => native.invoke('open-path', { which: b.dataset.open })));

    $('reader-back').addEventListener('click', closeOverlay);
    $('reader-copy').addEventListener('click', () => readerAction('copy'));
    $('reader-open').addEventListener('click', () => readerAction('open'));
    $('reader-del').addEventListener('click', () => readerAction('delete'));

    $('settings-back').addEventListener('click', closeOverlay);
    $('settings-save').addEventListener('click', saveSettings);
    $('set-open-data').addEventListener('click', () => native.invoke('open-path', { which: 'data' }));

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && ui.overlay) { closeOverlay(); return; }
      if (e.ctrlKey && !e.alt && !e.shift) {
        const k = e.key.toLowerCase();
        if (k === 'l') { e.preventDefault(); omni.focus(); omni.select(); }
        else if (k === 't') { e.preventDefault(); native.invoke('new-tab'); }
        else if (k === 'w' && ui.state) { e.preventDefault(); native.invoke('close-tab', { id: ui.state.activeTabId }); }
      }
    });
  }

  // ---------------------------------------------------------------- 启动
  native.onUi((msg) => {
    if (!msg) return;
    if (msg.type === 'state') applyState(msg.state);
    else if (msg.type === 'note-added') toast('新笔记已生成，点击左侧列表查看', 'ok', 4000);
    else if (msg.type === 'live-reset') { resetLivePanel(); }
    else if (msg.type === 'focus-omnibox') { const o = $('omnibox'); o.focus(); o.select(); }
  });

  document.addEventListener('DOMContentLoaded', async () => {
    bind();
    const st = await native.invoke('get-state');
    if (st) applyState(st);
  });
})();
