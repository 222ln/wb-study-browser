// preload-page.js —— 注入到每个被浏览的网页里，负责"看懂"页面上的视频。
// contextIsolation 开启：本脚本运行在隔离世界，可以访问 DOM 与 MediaRecorder，
// 但拿不到页面 JS 变量（页面变量由主进程用 executeJavaScript 在主世界读取）。
const { ipcRenderer, webFrame } = require('electron');

(() => {
  const IS_TOP = window.top === window;
  const FRAME_TAG = Math.random().toString(36).slice(2, 8);

  // ---------- 主世界静音接管 ----------
  // 实测（Chromium）：video.muted = true 时 captureStream 拿到的音轨是全 0 的静音数据，
  // 但 Electron 的 webContents.setAudioMuted(true)（标签页级静音）不会影响 captureStream。
  // 所以这里在主世界接管 muted / volume：对"正在被跟踪的视频"，页面以为已静音，
  // 实际元素保持有声，由外壳把整个标签页静音，录音兜底仍然能录到声音。
  // 未被跟踪的媒体元素完全走原生逻辑（页面里的背景静音视频不会突然出声）。
  const AUDIO_HOOK_SRC = `(function () {
    if (window.__wbAudioHook) return; window.__wbAudioHook = 1;
    var P = window.HTMLMediaElement && HTMLMediaElement.prototype;
    if (!P) return;
    var dMuted = Object.getOwnPropertyDescriptor(P, 'muted');
    var dVol = Object.getOwnPropertyDescriptor(P, 'volume');
    if (!dMuted || !dMuted.get || !dMuted.set || !dVol || !dVol.get || !dVol.set) return;
    var shadow = new WeakMap();
    function state(el) {
      var s = shadow.get(el);
      if (!s) {
        var mv = Number(dVol.get.call(el));
        s = { muted: !!dMuted.get.call(el), volume: (mv >= 0 && mv <= 1) ? mv : 1 };
        shadow.set(el, s);
      }
      return s;
    }
    function apply(el) {
      var s = state(el);
      var tracked = false;
      try { tracked = el.getAttribute('data-wb-track') === '1'; } catch (_) {}
      try {
        if (tracked) {
          dMuted.set.call(el, false);
          dVol.set.call(el, s.volume > 0 ? s.volume : 1);
          var silent = s.muted || !(s.volume > 0);
          if (silent) el.setAttribute('data-wb-silent', '1'); else el.removeAttribute('data-wb-silent');
        } else {
          el.removeAttribute('data-wb-silent');
          dMuted.set.call(el, !!s.muted);
          dVol.set.call(el, s.volume);
        }
      } catch (_) {}
    }
    Object.defineProperty(P, 'muted', {
      configurable: true, enumerable: true,
      get: function () { return !!state(this).muted; },
      set: function (v) { state(this).muted = !!v; apply(this); }
    });
    Object.defineProperty(P, 'volume', {
      configurable: true, enumerable: true,
      get: function () { return state(this).volume; },
      set: function (v) { v = Number(v); if (!(v >= 0 && v <= 1)) return; state(this).volume = v; apply(this); }
    });
    try {
      var mo = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var t = muts[i].target;
          if (t && t.nodeType === 1 && muts[i].attributeName === 'data-wb-track') apply(t);
        }
      });
      mo.observe(document.documentElement || document, { subtree: true, attributes: true, attributeFilter: ['data-wb-track'] });
    } catch (_) {}
  })();`;
  try { webFrame.executeJavaScript(AUDIO_HOOK_SRC).catch(() => {}); } catch (_) {}

  const S = {
    recordAllowed: true,   // 主进程下发：是否允许录音兜底
    framesAllowed: true,   // 主进程下发：是否允许定时截取视频画面
    lastFrameAt: 0,
    lastFrameToken: null,
    starting: false,
    current: null,         // 当前跟踪的 video 元素
    currentToken: null,
    pinned: null,          // 用户手动选定的 video 元素
    tokens: new WeakMap(),
    seq: 0,
    listeners: new WeakMap(),
    recorder: null,
    recorderVideo: null,
    recId: null,
    chunks: 0,
    recBytes: 0,
    lastStateStr: '',
    pick: null,
    lastReportAt: 0,
    endedAt: 0,
    trackedEl: null,       // 当前打上 data-wb-track 的 video 元素
    lastSilent: null,      // 最近一次上报给主进程的有效静音状态
    pcm: null,             // 实时 PCM 音频流（侧边栏实时转写用）
    captureStream: null,   // 每个视频元素只调用一次 captureStream()，录音与实时 PCM 共用，避免互相抢音轨
    captureStreamEl: null,
  };

  const send = (msg) => { try { ipcRenderer.send('wb:evt', msg); } catch (_) {} };

  // ---------- 静音状态同步（配合主世界静音接管） ----------
  // 只跟踪"正在被识别的那个视频"：它被页面静音（muted 或 volume=0）时，主世界脚本会
  // 给它打上 data-wb-silent 属性，这里把状态告诉主进程，由主进程对整个标签页做静音。
  function sendSilent(force) {
    const v = S.current;
    let silent = false;
    try { silent = !!(v && v.isConnected && v.getAttribute('data-wb-silent') === '1'); } catch (_) {}
    if (!force && silent === S.lastSilent) return;
    S.lastSilent = silent;
    send({ type: 'audio-silent', tag: FRAME_TAG, silent });
  }

  function trackCurrent(v) {
    if (S.trackedEl && S.trackedEl !== v) {
      try { S.trackedEl.removeAttribute('data-wb-track'); } catch (_) {}
    }
    S.trackedEl = v || null;
    if (v) {
      try { if (v.getAttribute('data-wb-track') !== '1') v.setAttribute('data-wb-track', '1'); } catch (_) {}
    }
    sendSilent(true);
  }

  // 主世界脚本改写 data-wb-silent 属性时立刻同步（否则静音会晚最多 0.7 秒生效）
  function observeSilent() {
    try {
      const mo = new MutationObserver((muts) => {
        for (const m of muts) {
          if (m.target === S.current && m.attributeName === 'data-wb-silent') { sendSilent(false); break; }
        }
      });
      mo.observe(document.documentElement || document, { subtree: true, attributes: true, attributeFilter: ['data-wb-silent'] });
    } catch (_) {}
  }

  // ---------- 视频发现 ----------
  function visibleArea(v) {
    const r = v.getBoundingClientRect();
    if (r.width < 120 || r.height < 68) return 0;
    const cs = getComputedStyle(v);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) return 0;
    const vw = window.innerWidth, vh = window.innerHeight;
    const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    // 只露出一点点的不算（比如吸底迷你播放器给 0.35 权重，仍然可被选中）
    const ratio = (w * h) / (r.width * r.height);
    if (ratio < 0.25) return 0;
    return w * h * (ratio > 0.6 ? 1 : 0.35);
  }

  function collectVideos() {
    const out = [];
    document.querySelectorAll('video').forEach((v) => { if (visibleArea(v) > 0) out.push(v); });
    return out;
  }

  function autoPick() {
    const vids = collectVideos();
    if (!vids.length) return null;
    vids.sort((a, b) => {
      const pa = (!a.paused && !a.ended ? 1 : 0), pb = (!b.paused && !b.ended ? 1 : 0);
      if (pa !== pb) return pb - pa;
      return visibleArea(b) - visibleArea(a);
    });
    return vids[0];
  }

  function tokenOf(v) {
    let t = S.tokens.get(v);
    if (!t) { t = 'f' + FRAME_TAG + '-v' + (++S.seq); S.tokens.set(v, t); }
    return t;
  }

  function metaOf(v) {
    const og = (p) => { const m = document.querySelector(`meta[property="${p}"],meta[name="${p}"]`); return m ? (m.content || '') : ''; };
    const h1 = document.querySelector('h1');
    let title = og('og:title') || (IS_TOP && document.title) || (h1 && h1.textContent.trim()) || location.hostname;
    // 站点标题常带后缀，清理一下
    title = title.replace(/\s*[-_|｜·]\s*(哔哩哔哩|bilibili|YouTube|腾讯视频|爱奇艺|优酷|芒果TV|西瓜视频|抖音|网易公开课|中国大学MOOC).*$/i, '').trim();
    return {
      title: title.slice(0, 160),
      pageTitle: (IS_TOP ? document.title : '').slice(0, 200),
      url: location.href,
      site: location.hostname,
      desc: (og('og:description') || og('description') || '').slice(0, 600),
      author: og('author') || og('og:site_name') || '',
      duration: Number.isFinite(v.duration) ? Math.round(v.duration) : 0,
      currentTime: Number.isFinite(v.currentTime) ? Math.round(v.currentTime) : 0,
      paused: !!v.paused,
      ended: !!v.ended,
      muted: !!v.muted,
      count: collectVideos().length,
      frame: IS_TOP ? 'top' : 'iframe',
    };
  }

  function reportState(force) {
    const v = S.current;
    if (!v || !v.isConnected) return;
    const token = S.currentToken;
    const now = Date.now();
    const m = metaOf(v);
    const key = [token, m.paused, Math.floor(m.currentTime / 1), m.title, m.duration].join('|');
    if (!force && key === S.lastStateStr) return;
    S.lastStateStr = key;
    send({ type: 'state', token, info: m, at: now });
  }

  // ---------- 当前视频切换 ----------
  function attach(v) {
    if (!v || S.listeners.has(v)) return;
    const onEnded = () => {
      if (S.current !== v) return;
      S.endedAt = Date.now();
      const info = metaOf(v);
      send({ type: 'ended', token: S.currentToken, info });
      stopRecording('ended');
      stopPcm(true);
    };
    const onPlay = () => { if (S.current === v) { reportState(true); maybeStartRecording(v); S.lastFrameAt = 0; setTimeout(tick, 1200); } };
    v.addEventListener('ended', onEnded);
    v.addEventListener('play', onPlay);
    S.listeners.set(v, { onEnded, onPlay });
  }

  // 录音依赖的是元素解码出的音轨：页面静音会被主世界脚本接管，所以静音也能录（见文件顶部）
  function tick() {
    let v = null;
    if (S.pinned && S.pinned.isConnected) v = S.pinned;
    else if (S.pinned && !S.pinned.isConnected) S.pinned = null;

    if (!v) {
      // 自动模式：优先正在播放的最大视频
      const cand = autoPick();
      if (cand) v = cand;
    }
    if (v !== S.current) {
      S.current = v;
      trackCurrent(v);
      stopPcm(false);
      S.captureStream = null; S.captureStreamEl = null; // 换视频后重新取共用流
      if (v) {
        S.currentToken = tokenOf(v);
        attach(v);
        reportState(true);
        send({ type: 'video-changed', token: S.currentToken, info: metaOf(v) });
        if (!v.paused && !v.ended) { maybeStartRecording(v); ensurePcm(v); }
      } else {
        S.currentToken = null;
      }
    } else if (v) {
      reportState(false);
      if (!v.paused && !v.ended) { maybeStartRecording(v); maybeCaptureFrame(v); ensurePcm(v); }
    } else if (S.trackedEl) {
      trackCurrent(null);
    }
  }

  // ---------- 画面截取（主进程用 capturePage 截，避免跨域视频 canvas 被污染） ----------
  // 每 8 秒（真实时间）请求截一帧正在播放的视频区域；主进程负责裁剪、去重、保存并实时 OCR。
  function frameRect(v) {
    try {
      const r = v.getBoundingClientRect();
      let ox = 0, oy = 0, w = window;
      while (w !== window.top) {
        const fe = w.frameElement;
        if (!fe) return null; // 跨域 iframe 取不到偏移，跳过
        const fr = fe.getBoundingClientRect();
        ox += fr.left; oy += fr.top;
        w = w.parent;
      }
      const vw = window.innerWidth, vh = window.innerHeight;
      const x = Math.max(0, r.left), y = Math.max(0, r.top);
      const cw = Math.min(r.width, vw - x), ch = Math.min(r.height, vh - y);
      if (cw < 200 || ch < 110) return null;
      if (r.width * r.height > 0 && (cw * ch) / (r.width * r.height) < 0.5) return null;
      return { x: Math.round(x + ox), y: Math.round(y + oy), w: Math.round(cw), h: Math.round(ch) };
    } catch (_) { return null; }
  }

  function maybeCaptureFrame(v) {
    if (!S.framesAllowed) return;
    const token = S.currentToken;
    if (!token) return;
    const now = Date.now();
    const changed = S.lastFrameToken !== token;
    if (changed) { S.lastFrameToken = token; S.lastFrameAt = 0; }
    if (v.currentTime < 1) return;
    if (!changed && now - S.lastFrameAt < 8000) return;
    const rect = frameRect(v);
    if (!rect) return;
    S.lastFrameAt = now;
    send({ type: 'frame', token, t: Number(v.currentTime) || 0, rect });
  }

  // ---------- 实时音频流（WebAudio 抓 16k 单声道 PCM，每约 6 秒送一段给主进程做实时转写） ----------
  function flushPcmBuffer(st) {
    if (!st || !st.samples) return;
    const merged = new Int16Array(st.samples);
    let o = 0;
    for (const a of st.parts) { merged.set(a, o); o += a.length; }
    st.parts = []; st.samples = 0;
    try { ipcRenderer.send('wb:evt', { type: 'pcm-chunk', token: st.token, tEnd: st.lastT || 0, samples: merged.length, pcm: merged.buffer }); } catch (_) {}
  }

  function stopPcm(flush) {
    const st = S.pcm;
    if (!st) return;
    try { if (flush && st.samples >= 16000 && st.video && st.video.isConnected) flushPcmBuffer(st); } catch (_) {}
    S.pcm = null;
    try {
      st.active = false;
      st.proc.onaudioprocess = null;
      st.proc.disconnect(); st.src.disconnect(); st.gain.disconnect();
      st.ac.close();
    } catch (_) {}
  }

  function getCaptureStream(v) {
    try {
      if (!S.captureStream || S.captureStreamEl !== v) {
        S.captureStreamEl = v;
        S.captureStream = v.captureStream();
      }
      return S.captureStream;
    } catch (_) { S.captureStream = null; S.captureStreamEl = null; return null; }
  }

  function ensurePcm(v) {
    if (!S.framesAllowed) { if (S.pcm) stopPcm(false); return; }
    if (S.pcm && S.pcm.active) {
      if (S.pcm.video === v && S.pcm.token === S.currentToken) return;
      stopPcm(false);
    }
    try {
      if (typeof v.captureStream !== 'function') return;
      const stream = getCaptureStream(v);
      if (!stream) return;
      const at = stream.getAudioTracks();
      if (!at.length) return;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ac = new AC();
      if (ac.state === 'suspended') { try { ac.resume(); } catch (_) {} }
      const src = ac.createMediaStreamSource(new MediaStream(at));
      const proc = ac.createScriptProcessor(4096, 1, 1);
      const gain = ac.createGain();
      gain.gain.value = 0; // 只为驱动 onaudioprocess，不额外外放声音
      src.connect(proc); proc.connect(gain); gain.connect(ac.destination);
      const st = { active: true, ac, proc, src, gain, stream, video: v, token: S.currentToken, rate: ac.sampleRate || 48000, parts: [], samples: 0, lastT: Number(v.currentTime) || 0 };
      proc.onaudioprocess = (ev) => {
        if (!st.active) return;
        const cur = S.current;
        if (!cur || cur !== v || cur.paused || cur.ended) return;
        st.lastT = Number(v.currentTime) || st.lastT;
        const inp = ev.inputBuffer.getChannelData(0);
        const ratio = st.rate / 16000;
        const outLen = Math.floor(inp.length / ratio);
        if (outLen <= 0) return;
        const arr = new Int16Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const s0 = Math.floor(i * ratio), s1 = Math.min(inp.length, Math.max(s0 + 1, Math.floor((i + 1) * ratio)));
          let s = 0, n = 0;
          for (let j = s0; j < s1; j++) { s += inp[j]; n++; }
          let val = n ? s / n : 0;
          val = val < -1 ? -1 : (val > 1 ? 1 : val);
          arr[i] = val < 0 ? val * 0x8000 : val * 0x7fff;
        }
        st.parts.push(arr);
        st.samples += outLen;
        if (st.samples >= 96000) flushPcmBuffer(st); // 6 秒一段
      };
      S.pcm = st;
    } catch (_) { stopPcm(false); }
  }

  // ---------- 音频录制（字幕拿不到时的兜底） ----------
  async function maybeStartRecording(v) {
    if (!S.recordAllowed || S.starting) return;
    if (S.audioFail && S.audioFail.has(v)) return;      // 这个视频元素已确认拿不到音轨，不再反复尝试
    if (S.recorder && S.recorder.state !== 'inactive' && S.recorderVideo === v) return;
    S.starting = true;
    let stream = null;
    const fail = (reason) => {
      (S.audioFail || (S.audioFail = new WeakSet())).add(v);
      send({ type: 'audio-unavailable', reason });
    };
    try {
      if (S.recorder && S.recorder.state !== 'inactive') stopRecording('switch');
      if (typeof v.captureStream !== 'function') { fail('no-captureStream'); return; }
      stream = getCaptureStream(v);
      if (!stream) { fail('no-captureStream'); return; }
      const audio = stream.getAudioTracks();
      if (!audio.length) { fail('no-audio-track'); return; }
      const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find((m) => MediaRecorder.isTypeSupported(m));
      if (!mime) { fail('no-mime'); return; }

      // 向主进程申请一个录音会话 id；视频中途切走/结束都会各自成文件
      let recId = null;
      try { recId = await ipcRenderer.invoke('wb:rec-begin', { token: tokenOf(v), title: (metaOf(v).title || '').slice(0, 60) }); } catch (_) {}
      if (!recId || v !== S.current || v.ended) { return; }

      const rec = new MediaRecorder(new MediaStream(audio), { mimeType: mime, audioBitsPerSecond: 32000 });
      S.recorder = rec;
      S.recorderVideo = v;
      S.chunks = 0; S.recBytes = 0;
      const pending = [];   // 未完成的 chunk 发送任务，onstop 前要等它们发完
      rec.ondataavailable = (e) => {
        if (!e.data || !e.data.size) return;
        const job = e.data.arrayBuffer().then((buf) => {
          S.recBytes += buf.byteLength;
          S.chunks++;
          // 第三个参数是 transfer 列表的占位：ipcRenderer.send 不支持 transfer，数组会被当普通参数忽略
          ipcRenderer.send('wb:evt', { type: 'audio-chunk', recId, chunk: buf, n: S.chunks, token: tokenOf(v) });
        }).catch(() => {});
        pending.push(job);
      };
      rec.onerror = () => { fail('recorder-error'); };
      rec.onstop = async () => {
        try { await Promise.all(pending); } catch (_) {}
        send({ type: 'audio-end', recId, bytes: S.recBytes, mime, token: tokenOf(v) });
        if (S.recorder === rec) { S.recorder = null; S.recorderVideo = null; }
        // 共用流不能在这里 stop 音轨，否则实时 PCM 会被一起掐断
      };
      rec.start(8000);
      send({ type: 'audio-start', recId, mime });
    } catch (err) {
      fail(String((err && err.message) || err));
    } finally {
      S.starting = false;
    }
  }

  function stopRecording(reason) {
    const rec = S.recorder;
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch (_) {}
    }
    if (reason === 'switch') { S.recorder = null; S.recorderVideo = null; }
  }

  // ---------- 选区（点选画面） ----------
  function startPick() {
    if (S.pick) return;
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #4f8cff;background:rgba(79,140,255,.12);border-radius:4px;box-shadow:0 0 0 1px rgba(0,0,0,.4),0 0 24px rgba(79,140,255,.45);transition:all .05s linear;display:none;';
    const tip = document.createElement('div');
    tip.textContent = '点击选择这个视频画面（Esc 取消）';
    tip.style.cssText = 'position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;background:#111827;color:#fff;font:13px/1.4 "Microsoft YaHei",sans-serif;padding:8px 14px;border-radius:999px;box-shadow:0 8px 24px rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.15);';
    document.documentElement.appendChild(box);
    document.documentElement.appendChild(tip);

    const vids = collectVideos();
    // 页面里只有一个小视频（或无视频）时也允许直接点页面区域
    let hover = null;
    const onMove = (e) => {
      const els = document.elementsFromPoint(e.clientX, e.clientY);
      let v = null;
      for (const el of els) { if (el.tagName === 'VIDEO') { v = el; break; } }
      if (!v) {
        // 有些播放器 video 被透明层盖着，退一步用"最近的 video 容器"
        for (const el of els) {
          const cand = el.querySelector && el.querySelector('video');
          if (cand && visibleArea(cand) > 0) { v = cand; break; }
        }
      }
      if (!v || v !== hover) {
        hover = v && visibleArea(v) > 0 ? v : null;
        if (hover) {
          const r = hover.getBoundingClientRect();
          box.style.display = 'block';
          box.style.left = r.left + 'px'; box.style.top = r.top + 'px';
          box.style.width = r.width + 'px'; box.style.height = r.height + 'px';
        } else {
          box.style.display = 'none';
        }
      }
      if (hover) { e.preventDefault(); }
    };
    const finish = (chosen) => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      box.remove(); tip.remove();
      clearTimeout(S.pick.timer);
      S.pick = null;
      if (chosen) {
        S.pinned = chosen;
        S.current = null; // 强制下一 tick 重新绑定
        tick();
        send({ type: 'pick-result', token: S.currentToken || tokenOf(chosen), info: metaOf(chosen) });
      } else {
        send({ type: 'pick-cancel' });
      }
    };
    const onClick = (e) => {
      e.preventDefault(); e.stopPropagation();
      const els = document.elementsFromPoint(e.clientX, e.clientY);
      let v = hover;
      if (!v) {
        for (const el of els) {
          if (el.tagName === 'VIDEO') { v = el; break; }
          const cand = el.querySelector && el.querySelector('video');
          if (cand && visibleArea(cand) > 0) { v = cand; break; }
        }
      }
      finish(v || null);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); finish(null); } };
    S.pick = { timer: setTimeout(() => finish(null), 90000) };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    send({ type: 'pick-started', count: vids.length });
  }

  // ---------- 自动下一条 ----------
  const NEXT_SELECTORS = [
    // YouTube
    '.ytp-next-button[href]', 'a.ytp-next-button', '.ytp-next-button',
    // 哔哩哔哩
    '.bpx-player-ctrl-next', '.video-next-btn', '.next-button', '.bilibili-player-video-btn-next',
    // 通用播放器
    '.vjs-next-button', '.plyr__control--next', '.dplayer-next', '.xgplayer-next',
    '[data-role="next"]', '[aria-label*="下一" i]', '[aria-label*="next" i]',
    '[title*="下一集"]', '[title*="下一条"]', '[title*="下一个"]',
    // 列表的下一项
    'a[rel="next"]',
  ];
  const NEXT_TEXT = /^(下一[集条个课节讲期步]?|下一条|下一页|下一个|next(\s*video|\s*episode)?|up next)$/i;

  function isVisibleEl(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.pointerEvents !== 'none';
  }

  function findNext() {
    // 1) 站点专属/通用选择器
    for (const sel of NEXT_SELECTORS) {
      let els;
      try { els = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of els) {
        if (!isVisibleEl(el)) continue;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled')) continue;
        // ytp-next-button 若是 a[href] 直接点；否则点击其内部
        return el;
      }
    }
    // 2) 文本匹配
    const cands = document.querySelectorAll('a,button,[role="button"]');
    for (const el of cands) {
      if (!isVisibleEl(el)) continue;
      const t = (el.innerText || el.textContent || '').trim();
      if (t && t.length <= 14 && NEXT_TEXT.test(t)) return el;
    }
    return null;
  }

  function clickNext() {
    const el = findNext();
    if (!el) { send({ type: 'next-result', ok: false, reason: 'not-found' }); return; }
    try {
      el.scrollIntoView({ block: 'center' });
      el.click();
      send({ type: 'next-result', ok: true, how: (el.className || el.tagName || '').toString().slice(0, 60), text: (el.innerText || '').trim().slice(0, 20) });
      // 点击后把当前跟踪解绑，等下一条视频出现
      S.pinned = null;
      S.current = null;
      trackCurrent(null);
    } catch (err) {
      send({ type: 'next-result', ok: false, reason: String(err && err.message || err) });
    }
  }

  // ---------- 与主进程通信 ----------
  ipcRenderer.on('wb:cmd', (_e, msg) => {
    if (!msg || !msg.cmd) return;
    switch (msg.cmd) {
      case 'pick': startPick(); break;
      case 'cancel-pick': if (S.pick) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); } break;
      case 'next': if (IS_TOP) clickNext(); break;
      case 'pause': if (S.current && !S.current.paused) { try { S.current.pause(); } catch (_) {} } break;
      case 'record-allow': S.recordAllowed = !!msg.on; if (!msg.on) stopRecording('disarm'); break;
      case 'frames-allow': S.framesAllowed = !!msg.on; if (!msg.on) stopPcm(false); break;
      case 'record-stop': stopRecording('manual'); break;
      case 'state-now': tick(); reportState(true); break;
      case 'clear-pin': S.pinned = null; S.current = null; trackCurrent(null); break;
      case 'ping': send({ type: 'pong', frame: FRAME_TAG, top: IS_TOP, url: location.href, videos: collectVideos().length }); break;
    }
  });

  observeSilent();
  setInterval(tick, 700);
  // 启动时向主进程询问"是否允许录音兜底"（子框架也能拿到）
  try {
    ipcRenderer.invoke('wb:get-flags').then((f) => {
      if (f && typeof f.recordAudio === 'boolean') {
        S.recordAllowed = f.recordAudio;
        if (!f.recordAudio) stopRecording('disarm');
      }
      if (f && typeof f.captureFrames === 'boolean') { S.framesAllowed = f.captureFrames; if (!f.captureFrames) stopPcm(false); }
    }).catch(() => {});
  } catch (_) {}
  // 页面可见性变化 / 路由变化（SPA）时立刻刷新
  window.addEventListener('popstate', () => setTimeout(tick, 300));
  window.addEventListener('hashchange', () => setTimeout(tick, 300));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(tick, 300));
  setTimeout(tick, 500);
})();
