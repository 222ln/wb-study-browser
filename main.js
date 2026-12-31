// main.js —— WB 学习浏览器主进程
// 职责：多标签页浏览（WebContentsView）、接收页面注入脚本的事件、
//       在视频结束时 提取字幕 → 必要时语音转写 → 总结 → 写 txt 笔记 → 投递 ima 同步队列。
const { app, BrowserWindow, WebContentsView, ipcMain, shell, net, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const store = require('./src/lib/store');
const { extractInPage } = require('./src/lib/extract');
const S = require('./src/lib/summarize');
const { transcribeFile } = require('./src/lib/transcribe');

const TABBAR = 38;
const SEARCH = {
  bing: 'https://www.bing.com/search?q=',
  baidu: 'https://www.baidu.com/s?wd=',
  google: 'https://www.google.com/search?q=',
  bilibili: 'https://search.bilibili.com/all?keyword=',
};

// 允许自动播放（否则"自动下一条"点开的新视频可能被 Chromium 的自动播放策略拦下）
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win = null;
const tabs = new Map();
let activeTabId = null;
let tabSeq = 0;
let cfg = store.loadConfig();
let pageRect = { x: 302, y: TABBAR + 46, width: 1100, height: 700 };
let overlayOpen = false;
let broadcastTimer = null;

// ---------------------------------------------------------------- 工具
function normalizeInput(input) {
  let s = String(input || '').trim();
  if (!s) return cfg.general.homePage || 'https://www.baidu.com';
  if (/^(https?|file|about|chrome|edge|view-source):/i.test(s)) return s;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/.*)?$/i.test(s)) return 'http://' + s;
  if (!/\s/.test(s) && /^[\w-]+(\.[\w-]+)+(\/.*)?$/i.test(s)) return 'https://' + s;
  const base = SEARCH[cfg.general.searchEngine] || SEARCH.baidu;
  return base + encodeURIComponent(s);
}

function safeJson(str) {
  try { return JSON.parse(str); } catch (_) { return null; }
}

function setStatus(tab, text, kind = 'info', ttl = 0) {
  if (!tab) return;
  tab.status = text;
  tab.statusKind = kind;
  tab.statusUntil = ttl ? Date.now() + ttl : 0;
  broadcastState();
  if (ttl) {
    // 到期后自动清空提示条
    clearTimeout(tab._statusTimer);
    tab._statusTimer = setTimeout(() => {
      if (tab.statusUntil && tab.statusUntil <= Date.now() + 5) { tab.status = ''; broadcastState(); }
    }, ttl + 60);
  }
}

// ---------------------------------------------------------------- 本地 AI（语音识别 / 画面文字识别）
// local-ai/ 里是随浏览器分发的离线组件：venv（sherpa-onnx、rapidocr、av）+ SenseVoice 模型 + Silero VAD。
// 作用：不填任何 API Key 也能把视频"听懂、看懂"——录音 → 文字，画面 → 文字（OCR）。
const LOCAL_AI_DIR = path.join(__dirname, 'local-ai');
function localAiPython() { return path.join(LOCAL_AI_DIR, 'venv', 'Scripts', 'python.exe'); }
function localAiReady() {
  try {
    return fs.existsSync(localAiPython())
      && fs.existsSync(path.join(LOCAL_AI_DIR, 'asr.py'))
      && fs.existsSync(path.join(LOCAL_AI_DIR, 'models', 'sense-voice', 'model.int8.onnx'))
      && fs.existsSync(path.join(LOCAL_AI_DIR, 'models', 'sense-voice', 'tokens.txt'))
      && fs.existsSync(path.join(LOCAL_AI_DIR, 'models', 'silero_vad.onnx'));
  } catch (_) { return false; }
}
function localOcrReady() {
  try { return fs.existsSync(localAiPython()) && fs.existsSync(path.join(LOCAL_AI_DIR, 'ocr.py')); } catch (_) { return false; }
}
function localKwReady() {
  try { return fs.existsSync(localAiPython()) && fs.existsSync(path.join(LOCAL_AI_DIR, 'keywords.py')); } catch (_) { return false; }
}
function runLocalPy(script, args, inputText, timeoutMs) {
  return new Promise((resolve, reject) => {
    const py = localAiPython();
    const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', OMP_NUM_THREADS: '4' });
    let child;
    try {
      child = spawn(py, ['-X', 'utf8', path.join(LOCAL_AI_DIR, script)].concat(args || []), { cwd: LOCAL_AI_DIR, env, windowsHide: true });
    } catch (e) { return reject(e); }
    let out = '';
    let errOut = '';
    let settled = false;
    const finish = (fn, val) => { if (settled) return; settled = true; clearTimeout(timer); fn(val); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish(reject, new Error('本地处理超时'));
    }, timeoutMs || 600000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      errOut = (errOut + s).slice(-4000);
      if (process.env.WB_DEBUG) { try { fs.appendFileSync(path.join(store.DIRS.root, 'debug.log'), '[local-ai] ' + s.trimEnd() + '\n'); } catch (_) {} }
    });
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      const txt = out.trim();
      try {
        const j = JSON.parse(txt);
        if (j && j.ok === false) return finish(reject, new Error(j.error || '本地处理失败'));
        return finish(resolve, j);
      } catch (_) {
        return finish(reject, new Error('本地脚本输出无法解析（code=' + code + '）：' + (txt || errOut || '').slice(0, 200)));
      }
    });
    if (inputText != null) { try { child.stdin.end(inputText, 'utf8'); } catch (_) {} }
  });
}
async function localAsr(file) {
  const j = await runLocalPy('asr.py', [file], null, 40 * 60 * 1000);
  return { text: String(j.text || ''), segments: Array.isArray(j.segments) ? j.segments : [], duration: j.duration || 0 };
}
async function localOcr(files) {
  if (!files || !files.length) return [];
  const j = await runLocalPy('ocr.py', [], JSON.stringify(files), 30 * 60 * 1000);
  return Array.isArray(j) ? j : [];
}
async function localKeywords(text) {
  const j = await runLocalPy('keywords.py', [], String(text || '').slice(0, 60000), 60000);
  return Array.isArray(j) ? j : [];
}

// ---------------------------------------------------------------- 常驻本地 AI 进程（实时 OCR / 语音片段识别）
// 模型只在第一次请求时加载、之后常驻，避免每 6～8 秒重新启动 Python 和加载模型。
let liveWorker = null;
let liveWorkerSeq = 0;
const liveWorkerPending = new Map();
function getLiveWorker() {
  if (liveWorker && liveWorker.exitCode === null && !liveWorker.killed) return liveWorker;
  try {
    const py = localAiPython();
    const script = path.join(LOCAL_AI_DIR, 'live_worker.py');
    if (!fs.existsSync(py) || !fs.existsSync(script)) return null;
    const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', OMP_NUM_THREADS: '4' });
    const child = spawn(py, ['-X', 'utf8', script], { cwd: LOCAL_AI_DIR, env, windowsHide: true });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (_) { continue; }
        const p = liveWorkerPending.get(msg.id);
        if (!p) continue;
        liveWorkerPending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg); else p.reject(new Error(msg.error || 'worker error'));
      }
    });
    child.stderr.on('data', (d) => {
      if (process.env.WB_DEBUG) { try { fs.appendFileSync(path.join(store.DIRS.root, 'debug.log'), '[live-ai] ' + d.toString('utf8').trimEnd() + '\n'); } catch (_) {} }
    });
    const cleanup = () => {
      for (const [, p] of liveWorkerPending) { clearTimeout(p.timer); p.reject(new Error('本地 AI 进程已退出')); }
      liveWorkerPending.clear();
      if (liveWorker === child) liveWorker = null;
    };
    child.on('close', cleanup);
    child.on('error', cleanup);
    liveWorker = child;
    return child;
  } catch (_) { return null; }
}
function workerCall(type, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = getLiveWorker();
    if (!child) return reject(new Error('本地 AI 组件不可用'));
    const id = String(++liveWorkerSeq);
    const timer = setTimeout(() => { liveWorkerPending.delete(id); reject(new Error('本地处理超时')); }, timeoutMs || 90000);
    liveWorkerPending.set(id, { resolve, reject, timer });
    try { child.stdin.write(JSON.stringify(Object.assign({ id, type }, payload || {})) + '\n'); }
    catch (e) { liveWorkerPending.delete(id); clearTimeout(timer); reject(e); }
  });
}
// 画面去重：比较 32x18 缩略图的平均像素差（均值哈希对"白底+文字"的课件不敏感，实测会误判为同一页）
function frameDiff(bmpA, bmpB) {
  if (!bmpA || !bmpB || bmpA.length !== bmpB.length || !bmpA.length) return 999;
  let sum = 0;
  for (let i = 0; i + 3 < bmpA.length; i += 4) {
    sum += Math.abs(bmpA[i] - bmpB[i]) + Math.abs(bmpA[i + 1] - bmpB[i + 1]) + Math.abs(bmpA[i + 2] - bmpB[i + 2]);
  }
  return sum / ((bmpA.length / 4) * 3);
}

// ---------------------------------------------------------------- 窗口与视图
function createWindow() {
  win = new BrowserWindow({
    width: 1460,
    height: 940,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#0e1117',
    title: 'WB 学习浏览器',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#12161f', symbolColor: '#c9d2e3', height: TABBAR },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'src/preload-ui.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, 'src/ui/index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('resize', applyBounds);
  win.on('maximize', applyBounds);
  win.on('unmaximize', applyBounds);
  win.on('enter-full-screen', applyBounds);
  win.on('leave-full-screen', applyBounds);
  win.on('before-quit', () => { for (const t of tabs.values()) closeRecordings(t, 'quit'); });
  win.on('closed', () => { win = null; });
}

function setViewAttached(tab, visible) {
  if (!win || win.isDestroyed()) return;
  if (visible && !tab.attached) {
    win.contentView.addChildView(tab.view);
    tab.attached = true;
  } else if (!visible && tab.attached) {
    win.contentView.removeChildView(tab.view);
    tab.attached = false;
  }
}

function applyBounds() {
  if (!win || win.isDestroyed()) return;
  for (const [id, tab] of tabs) if (id !== activeTabId) setViewAttached(tab, false);
  const t = tabs.get(activeTabId);
  if (!t) return;
  if (overlayOpen) { setViewAttached(t, false); return; }
  const b = {
    x: Math.round(pageRect.x), y: Math.round(pageRect.y),
    width: Math.max(100, Math.round(pageRect.width)), height: Math.max(100, Math.round(pageRect.height)),
  };
  setViewAttached(t, true);
  t.view.setBounds(b);
  t.view.setVisible && t.view.setVisible(true);
}

// ---------------------------------------------------------------- 标签页
function createTab(url, opts = {}) {
  const id = 't' + (++tabSeq);
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'src/preload-page.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: true,
      sandbox: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  const wc = view.webContents;
  if (typeof view.setBackgroundColor === 'function') view.setBackgroundColor('#0e1117');
  const tab = {
    id, view, wc,
    url: '', title: '新标签页', favicons: [], loading: false, attached: false,
    lastState: null, pickedToken: null,
    autoNext: cfg.general.autoNext !== false,
    autoNote: cfg.general.autoNote !== false,
    recordings: new Map(), recByRecId: new Map(), noteBusy: new Set(),
    frames: new Map(), frameBusy: false, live: null,
    silentFrames: new Map(), audioSilent: false,   // 页面静音由主世界脚本接管，这里对整个标签页静音
    status: '', statusKind: 'info', statusUntil: 0,
    lastFullscreen: false, noteCount: 0,
  };
  tabs.set(id, tab);
  wireTab(tab);
  if (opts.active !== false) setActiveTab(id);
  wc.loadURL(normalizeInput(url || cfg.general.homePage));
  return tab;
}

function wireTab(tab) {
  const wc = tab.wc;

  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) createTab(url);
    else if (/^[a-z]+:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  wc.on('page-title-updated', (_e, title) => { tab.title = (title || '未命名').slice(0, 60); broadcastState(); });
  wc.on('page-favicon-updated', (_e, favs) => { tab.favicons = favs || []; broadcastState(); });
  wc.on('did-start-loading', () => { tab.loading = true; broadcastState(); });
  wc.on('did-stop-loading', () => { tab.loading = false; tab.url = wc.getURL() || tab.url; broadcastState(); });
  wc.on('did-navigate', (_e, url) => {
    tab.url = url; tab.lastState = null; tab.pickedToken = null;
    closeRecordings(tab, 'nav');
    // 新页面会重新上报静音状态，先解除标签页静音，避免停留在旧页面的静音状态
    tab.silentFrames.clear(); tab.audioSilent = false;
    tab.live = null;
    try { wc.setAudioMuted(false); } catch (_) {}
    if (tab.id === activeTabId) sendUi({ type: 'live-reset' });
    broadcastState();
  });
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (isMainFrame) { tab.url = url; tab.lastState = null; tab.pickedToken = null; broadcastState(); }
  });
  wc.on('did-fail-load', (_e, code, desc, validatedURL, isMainFrame) => {
    if (isMainFrame && code !== -3 && !/^about:/.test(validatedURL || '')) {
      setStatus(tab, `页面加载失败：${desc}（${code}）`, 'err', 7000);
    }
  });
  wc.on('render-process-gone', () => { setStatus(tab, '页面渲染进程异常退出，请刷新重试', 'err', 8000); });
  wc.on('enter-html-full-screen', () => {
    if (!win || win.isDestroyed()) return;
    const [w, h] = win.getContentSize();
    setViewAttached(tab, true);
    tab.view.setBounds({ x: 0, y: 0, width: w, height: h });
  });
  wc.on('leave-html-full-screen', () => applyBounds());

  // 快捷键：Ctrl+T 新标签 / Ctrl+W 关闭 / Ctrl+L 聚焦地址栏 / F12 开发者工具
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (input.control && !input.alt && !input.shift) {
      if (key === 't') { event.preventDefault(); createTab(); sendUi({ type: 'focus-omnibox' }); }
      else if (key === 'w') { event.preventDefault(); destroyTab(tab.id); }
      else if (key === 'l') { event.preventDefault(); sendUi({ type: 'focus-omnibox' }); }
    } else if (key === 'f12') {
      event.preventDefault();
      if (wc.isDevToolsOpened()) wc.closeDevTools(); else wc.openDevTools({ mode: 'detach' });
    }
  });
}

function setActiveTab(id) {
  if (!tabs.has(id)) return;
  activeTabId = id;
  applyBounds();
  broadcastState();
}

function destroyTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  closeRecordings(tab, 'close');
  setViewAttached(tab, false);
  try { tab.wc.close(); } catch (_) {}
  tabs.delete(id);
  if (activeTabId === id) {
    const next = [...tabs.keys()].pop();
    if (next) setActiveTab(next);
    else { activeTabId = null; createTab(); }
  } else broadcastState();
}

// ---------------------------------------------------------------- 录音文件管理
function closeRec(rec) {
  if (!rec) return;
  if (rec.fd !== null && rec.fd !== undefined) {
    try { fs.closeSync(rec.fd); } catch (_) {}
    rec.fd = null;
  }
  rec.closed = true;
}

function closeRecordings(tab, reason) {
  if (!tab) return;
  for (const rec of tab.recByRecId.values()) if (!rec.closed) closeRec(rec);
}

function waitRecClosed(rec, ms) {
  return new Promise((resolve) => {
    const start = Date.now();
    const iv = setInterval(() => {
      if (rec.closed || Date.now() - start > ms) { clearInterval(iv); resolve(rec.closed); }
    }, 100);
  });
}

// ---------------------------------------------------------------- 画面帧截取与 OCR
const FRAME_MAX = 180;
async function handleFrame(tab, msg) {
  if (!tab || tab.wc.isDestroyed() || !msg || !msg.rect) return;
  if (tab.id !== activeTabId) return; // 后台标签页无法截图
  if (tab.frameBusy) return;
  if (tab.frames.size > 12) tab.frames.delete(tab.frames.keys().next().value); // 防止长期积累
  tab.frameBusy = true;
  try {
    const token = String(msg.token || '');
    if (!token) return;
    let entry = tab.frames.get(token);
    if (!entry) {
      const dir = path.join(store.DIRS.frames, '_tmp_' + tab.id + '_' + token.replace(/[^\w-]/g, '').slice(-26) + '_' + Date.now().toString(36));
      fs.mkdirSync(dir, { recursive: true });
      entry = { dir, files: [], lastThumb: null, token };
      tab.frames.set(token, entry);
    }
    if (entry.files.length >= FRAME_MAX) return;
    const r = msg.rect;
    const full = await tab.wc.capturePage();
    const sz = full.getSize();
    const vb = tab.view.getBounds();
    if (!sz.width || !sz.height || !vb.width || !vb.height) return;
    const sx = sz.width / vb.width, sy = sz.height / vb.height;
    const rx = Math.max(0, Math.min(sz.width - 2, Math.round(r.x * sx)));
    const ry = Math.max(0, Math.min(sz.height - 2, Math.round(r.y * sy)));
    const rw = Math.max(2, Math.min(sz.width - rx, Math.round(r.w * sx)));
    // 裁掉底部约 9%，避开播放器控制条/进度条（以及常驻的页码、水印），避免把 "0:01/0:36" 这类 UI 文字识别进课件
    const rh = Math.max(2, Math.min(sz.height - ry, Math.round(r.h * sy * 0.91)));
    if (rw < 120 || rh < 70) return;
    let cropped = full.crop({ x: rx, y: ry, width: rw, height: rh });
    if (rw > 1280) cropped = cropped.resize({ width: 1280, quality: 'good' });
    const thumb = cropped.resize({ width: 32, height: 18, quality: 'good' }).toBitmap();
    if (entry.lastThumb && frameDiff(entry.lastThumb, thumb) < 1.0) return; // 与上一帧几乎相同（只有光标/进度变化）→ 跳过
    entry.lastThumb = Buffer.from(thumb);
    const idx = entry.files.length + 1;
    const fname = String(idx).padStart(3, '0') + '_' + Math.round(msg.t || 0) + 's.jpg';
    const file = path.join(entry.dir, fname);
    fs.writeFileSync(file, cropped.toJPEG(82));
    const trec = { file, t: Math.round(msg.t || 0) };
    entry.files.push(trec);
    if (process.env.WB_DEBUG) {
      try { fs.appendFileSync(path.join(store.DIRS.root, 'debug.log'), JSON.stringify({ type: 'frame-saved', n: idx, t: Math.round(msg.t || 0), bytes: fs.statSync(file).size }) + '\n'); } catch (_) {}
    }
    // 实时 OCR：马上识别这一帧并推到侧边栏；识别结果缓存在 trec.ocr，笔记阶段直接复用
    const thumbUrl = (() => { try { return cropped.resize({ width: 360, quality: 'good' }).toDataURL(); } catch (_) { return ''; } })();
    const live = liveOf(tab, token);
    if (localOcrReady()) {
      workerCall('ocr', { file }, 45000).then((r) => {
        const text = String((r && r.text) || '').trim();
        if (!text) return;
        trec.ocr = text;
        addLiveEntry(tab, { kind: 'frame', t: trec.t, text, file }, thumbUrl);
      }).catch((e) => {
        if (process.env.WB_DEBUG) { try { fs.appendFileSync(path.join(store.DIRS.root, 'debug.log'), JSON.stringify({ type: 'live-ocr-err', err: String((e && e.message) || e) }) + '\n'); } catch (_) {} }
      });
    }
  } catch (_) {
  } finally {
    tab.frameBusy = false;
  }
}

async function ocrFrames(files) {
  if (!files || !files.length) return [];
  const subset = files.slice(0, 160);
  const missing = subset.filter((f) => f.ocr === undefined);
  const map = new Map();
  if (missing.length && localOcrReady()) {
    try {
      const res = await localOcr(missing.map((f) => f.file));
      for (const r of res) { if (r && r.ok && r.file) map.set(r.file, String(r.text || '')); }
    } catch (_) {}
  }
  const slides = [];
  let lastNorm = '';
  for (const f of subset) {
    const raw = f.ocr !== undefined ? f.ocr : (map.get(f.file) || '');
    const text = String(raw || '').trim();
    if (!text) continue;
    const norm = text.replace(/\s+/g, '');
    if (norm === lastNorm) continue;
    lastNorm = norm;
    slides.push({ t: f.t, text });
  }
  return slides;
}

// ---------------------------------------------------------------- 侧边栏"实时解析"（每 5～8 秒滚动输出）
function startLiveSession(tab, token, info) {
  if (!tab || !token) return;
  if (tab.live && tab.live.token === token) {
    if (info && info.title && !tab.live.title) { tab.live.title = info.title; broadcastState(); }
    return;
  }
  tab.live = {
    token, title: (info && info.title) || '', entries: [], seq: 0, active: false,
    startedAt: Date.now(), prevTail: null, chain: Promise.resolve(), recentAudio: [],
  };
  if (tab.id === activeTabId) sendUi({ type: 'live-reset' });
  broadcastState();
}
function liveOf(tab, token) {
  if (!tab.live || tab.live.token !== token) {
    const info = (tab.lastState && tab.lastState.info) || {};
    startLiveSession(tab, token, info);
  }
  return tab.live;
}
function addLiveEntry(tab, entry, thumb) {
  if (!tab || !tab.live || !entry) return;
  const live = tab.live;
  const e = {
    kind: entry.kind, t: Math.max(0, Math.round(Number(entry.t) || 0)),
    end: entry.end != null ? Math.max(0, Math.round(Number(entry.end) || 0)) : undefined,
    text: String(entry.text || '').slice(0, 900), file: entry.file || '', thumb: thumb || '',
  };
  live.entries.push(e);
  live.seq++; live.active = true;
  if (process.env.WB_DEBUG) {
    try { fs.appendFileSync(path.join(store.DIRS.root, 'debug.log'), JSON.stringify({ t: new Date().toISOString().slice(11, 19), type: 'live-entry', kind: e.kind, at: e.t, end: e.end, text: e.text.slice(0, 70) }) + '\n'); } catch (_) {}
  }
  if (live.entries.length > 300) live.entries.splice(0, live.entries.length - 300);
  if (tab.id === activeTabId) sendUi({ type: 'live-entry', token: live.token, entry: e });
  broadcastState();
}
function handlePcmChunk(tab, msg) {
  if (!tab || !msg || !msg.pcm || !localAiReady()) return;
  const token = String(msg.token || '');
  if (!token) return;
  let bytes;
  try { bytes = Buffer.isBuffer(msg.pcm) ? msg.pcm : Buffer.from(msg.pcm.buffer ? msg.pcm.buffer.slice(msg.pcm.byteOffset, msg.pcm.byteOffset + msg.pcm.byteLength) : msg.pcm); } catch (_) { return; }
  const n = Math.floor(bytes.length / 2);
  if (n < 1600) return;
  const chunk = new Int16Array(n);
  for (let i = 0; i < n; i++) chunk[i] = bytes.readInt16LE(i * 2);
  const tEnd = Number(msg.tEnd) || 0;
  const chunkStart = Math.max(0, tEnd - n / 16000);
  const live = liveOf(tab, token);
  live.chain = live.chain.then(async () => {
    if (!tabs.has(tab.id)) return;
    try {
      const tail = live.prevTail || new Int16Array(0);
      const win = new Int16Array(tail.length + chunk.length);
      win.set(tail, 0); win.set(chunk, tail.length);
      const windowStart = chunkStart - tail.length / 16000;
      const r = await workerCall('asr', { pcm: Buffer.from(win.buffer).toString('base64') }, 90000);
      const segs = (r && r.segments) || [];
      for (const s of segs) {
        const aStart = windowStart + (Number(s.start) || 0);
        const aEnd = windowStart + (Number(s.end) || 0);
        if (aEnd <= chunkStart + 0.15) continue; // 重叠部分，上一段已展示
        const text = String(s.text || '').trim();
        if (!text) continue;
        const norm = text.replace(/\s+/g, '');
        if (live.recentAudio.includes(norm)) continue; // 防止跨段重复
        live.recentAudio.push(norm);
        if (live.recentAudio.length > 4) live.recentAudio.shift();
        addLiveEntry(tab, { kind: 'audio', t: Math.max(0, aStart), end: Math.max(0, aEnd), text });
      }
      const keep = Math.min(24000, win.length); // 保留最后 1.5 秒作为下一段的重叠上下文
      live.prevTail = win.slice(win.length - keep);
    } catch (e) {
      if (process.env.WB_DEBUG) { try { fs.appendFileSync(path.join(store.DIRS.root, 'debug.log'), JSON.stringify({ type: 'live-asr-err', err: String((e && e.message) || e) }) + '\n'); } catch (_) {} }
    }
  }).catch(() => {});
}

// ---------------------------------------------------------------- 字幕/数据提取
async function extractFromPage(tab) {
  if (!tab || tab.wc.isDestroyed()) return null;
  try {
    const code = '(' + extractInPage.toString() + ')()';
    return await tab.wc.executeJavaScript(code, true);
  } catch (err) {
    return { ok: false, note: '提取脚本执行失败：' + String((err && err.message) || err) };
  }
}

// 页面内受 CORS 限制时，由主进程用 Electron 网络栈再取一次字幕（带页面 Cookie / Referer）
async function fetchNoCors(url, referer) {
  const headers = {};
  if (referer) { try { headers.Referer = referer; headers.Origin = new URL(referer).origin; } catch (_) {} }
  const res = await net.fetch(url, { headers });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.text();
}

function parseSubtitleText(platform, raw) {
  const lines = [];
  if (platform === 'bilibili') {
    const j = safeJson(raw);
    for (const b of (j && j.body) || []) if (b && b.content) lines.push(String(b.content).trim());
  } else if (platform === 'youtube') {
    const j = safeJson(raw);
    for (const ev of (j && j.events) || []) {
      if (!ev.segs) continue;
      const t = ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
      if (t) lines.push(t);
    }
  }
  return lines.filter(Boolean).join('\n');
}

// ---------------------------------------------------------------- 视频结束处理
function handleEnded(tab, token, info) {
  const pageUrl = tab.wc.getURL();
  const rec = tab.recordings.get(token) || null;
  // 立刻开始提取：此刻页面还停留在"刚播完的这个视频"上
  const extractPromise = extractFromPage(tab);

  setTimeout(() => {
    if (!tab || tab.wc.isDestroyed() || !tabs.has(tab.id)) return;
    const st = tab.lastState;
    const stillEnded = !!(st && st.token === token && st.info && st.info.ended === true && !st.info.paused);

    // 很短的 ended（广告 / 几秒的片头）先交给 scheduleNote 判断：有字幕/简介才整理，否则跳过
    const dur = Number(info.duration) || 0;
    const isTiny = dur > 0 && dur < 20;
    if (tab.autoNote && cfg.general.autoNote !== false) {
      scheduleNote(tab, { token, info, pageUrl, extractPromise, rec, trigger: 'ended', tiny: isTiny });
    }
    // 自动下一条：只有当播放器还停在"已结束"状态（站点没有自己续播）时才点
    if (stillEnded && tab.autoNext && cfg.general.autoNext !== false) {
      sendCmd(tab, { cmd: 'next' });
    }
  }, 2000);
}

function manualNote(tab) {
  if (!tab || tab.wc.isDestroyed()) return { ok: false, reason: 'no-tab' };
  const st = tab.lastState;
  if (!st || !st.info) {
    setStatus(tab, '当前页面还没识别到视频，请先让视频处于播放或暂停状态', 'warn', 5000);
    return { ok: false, reason: 'no-video' };
  }
  const pageUrl = tab.wc.getURL();
  // 正在录制中也允许"立即整理"：先让页面收尾录音，拿到已录下的音频
  const rec = tab.recordings.get(st.token) || null;
  if (rec && !rec.closed) sendCmd(tab, { cmd: 'record-stop' });
  const extractPromise = extractFromPage(tab);
  scheduleNote(tab, {
    token: st.token, info: st.info, pageUrl, extractPromise,
    rec: rec || null, trigger: 'manual',
  });
  return { ok: true };
}

async function scheduleNote(tab, ctx) {
  const key = ctx.token || 'manual';
  if (tab.noteBusy.has(key)) { setStatus(tab, '该视频的笔记正在整理中，请稍候…', 'info', 4000); return; }
  tab.noteBusy.add(key);
  const id = Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
  const shortTitle = (ctx.info.title || '视频').slice(0, 26);
  setStatus(tab, `正在整理《${shortTitle}》…`, 'busy');

  try {
    const extract = (await ctx.extractPromise) || null;

    // 广告 / 过短片段：既没有字幕也没有像样的简介 → 不生成笔记
    if (ctx.tiny) {
      const hasText = (extract && extract.transcript && extract.transcript.length >= 60) || (extract && extract.desc && extract.desc.length > 80);
      if (!hasText) {
        setStatus(tab, `检测到 ${Math.round(Number(ctx.info.duration) || 0)} 秒的广告/过短片段，已跳过整理`, 'info', 5000);
        return;
      }
    }

    // ---------- 1. 文本来源优先级：页面字幕 > 主进程补抓字幕 > 语音转写 ----------
    let transcript = '';
    let kind = 'none';
    let src = '';
    let err = '';

    if (extract && extract.transcript && extract.transcript.length >= 60) {
      transcript = extract.transcript;
      kind = extract.transcriptKind || 'subtitles';
      src = extract.transcriptSource || '页面字幕';
    }
    if (!transcript && extract && extract.subtitleUrl) {
      try {
        const raw = await fetchNoCors(extract.subtitleUrl, ctx.pageUrl);
        const txt = parseSubtitleText(extract.platform, raw);
        if (txt.length >= 60) {
          transcript = txt;
          kind = 'subtitles';
          src = (extract.platform === 'bilibili' ? 'B站字幕' : '视频字幕') + '（主进程补抓）';
        }
      } catch (e) { /* 继续走转写 */ }
    }

    // ---------- 2. 语音转写：云端(可选) > 本地 SenseVoice（默认，零配置） ----------
    let audioPath = '';
    let asrSegments = [];
    if (!transcript && ctx.rec) {
      await waitRecClosed(ctx.rec, 8000);
      audioPath = ctx.rec.file;
      const bytes = ctx.rec.bytes || 0;
      if (bytes > 2000) {
        if (cfg.asr.apiKey && cfg.asr.baseUrl) {
          setStatus(tab, `未找到字幕，正在语音转写《${shortTitle}》（约 ${Math.round(bytes / 4000)} 秒音频）…`, 'busy');
          try {
            transcript = await transcribeFile(cfg, ctx.rec.file);
            kind = 'asr';
            src = '语音转写（' + (cfg.asr.model || 'ASR') + '）';
          } catch (e) {
            err = '语音转写失败：' + String((e && e.message) || e);
          }
        } else if (localAiReady()) {
          setStatus(tab, `未找到字幕，正在本地语音识别《${shortTitle}》（约 ${Math.round(bytes / 4000)} 秒音频）…`, 'busy');
          try {
            const r = await localAsr(ctx.rec.file);
            if (r.text && r.text.length >= 15) {
              transcript = r.text;
              asrSegments = r.segments || [];
              kind = 'asr';
              src = '本地语音识别（SenseVoice）';
            } else {
              err = '本地语音识别没有得到有效文字（录音可能太短或只有静音）';
            }
          } catch (e) {
            err = '本地语音识别失败：' + String((e && e.message) || e);
          }
        } else {
          err = '未配置云端语音转写，且本地语音识别组件不可用（local-ai 目录缺失），录音已保存在本地';
        }
      } else {
        err = '没有录到有效音频（可能是静音播放、DRM 加密视频或录制被页面中断）';
      }
    } else if (!transcript) {
      err = '页面没有可用字幕，且未开启录音兜底（设置中可开启）';
    }

    // ---------- 2.5 画面文字识别（本地 OCR，独立于字幕/音频，拿不到字幕也能补充内容） ----------
    let slides = [];
    let frameEntry = ctx.token ? tab.frames.get(ctx.token) || null : null;
    let frameFiles = frameEntry && frameEntry.files ? frameEntry.files.slice() : [];
    let frameErr = '';
    if (frameFiles.length && localOcrReady()) {
      setStatus(tab, `正在识别《${shortTitle}》的视频画面文字（${frameFiles.length} 帧）…`, 'busy');
      try { slides = await ocrFrames(frameFiles); } catch (e) { frameErr = '画面文字识别失败：' + String((e && e.message) || e); }
    }

    // ---------- 3. 汇总视频信息 ----------
    const meta = {
      title: (extract && extract.title) || ctx.info.title || '未命名视频',
      url: ctx.pageUrl || (extract && extract.url) || ctx.info.url || '',
      site: ctx.info.site || (extract && extract.url ? '' : ''),
      author: (extract && extract.author) || ctx.info.author || '',
      duration: (extract && extract.duration) || ctx.info.duration || 0,
      desc: (extract && extract.desc) || ctx.info.desc || '',
      cover: '',
    };
    const chapters = (extract && extract.chapters) || [];

    // ---------- 3.5 内容重构：画面文字 × 语音逐字稿，按播放进度对齐 ----------
    const recon = S.buildRecon(slides, asrSegments, transcript, meta.duration || 0);
    const reconText = recon.length ? S.reconToText(recon) : '';

    // ---------- 4. 总结：大模型优先，无 Key 或失败时用提取式摘要 ----------
    let summary;
    let llmError = '';
    const llmReady = !!(cfg.llm.apiKey && cfg.llm.baseUrl);
    // 画面文字按行用句号隔开，作为摘要材料的一部分（不要整段压成一行，否则会被当成一句超长要点）
    const slideText = slides.map((sl) => String(sl.text).split('\n').map((x) => x.trim()).filter(Boolean).join('。')).join('\n');
    const material = [transcript, slides.length ? `【课件/画面文字】\n${slideText}` : ''].filter(Boolean).join('\n') || reconText;
    let extKeywords = null;
    if (!llmReady && material && material.length >= 20 && localKwReady()) {
      try { extKeywords = await localKeywords(material); } catch (_) { extKeywords = null; }
    }
    if (llmReady && material && material.length >= 20) {
      setStatus(tab, `正在用大模型总结《${shortTitle}》…`, 'busy');
      try {
        summary = await S.llmSummary(cfg, meta, material, chapters);
      } catch (e) {
        llmError = String((e && e.message) || e);
        summary = S.extractiveSummary(meta, material, chapters, extKeywords);
        summary.error = '大模型调用失败，已回退到提取式摘要：' + llmError;
      }
    } else {
      summary = S.extractiveSummary(meta, material || `（视频《${meta.title}》暂无字幕文本）`, chapters, extKeywords);
      if (!llmReady) summary.hint = '未配置大模型 API Key，当前为提取式摘要';
    }

    // ---------- 5. 组装并保存 ----------
    // 把临时帧目录改名为以笔记 id 命名，便于以后查看、或交给 WorkBuddy 做视觉复核
    let framesDirFinal = '';
    if (frameFiles.length && frameEntry && fs.existsSync(frameEntry.dir)) {
      try {
        const target = path.join(store.DIRS.frames, id);
        try { fs.renameSync(frameEntry.dir, target); } catch (_) {
          try { fs.rmSync(target, { recursive: true, force: true }); } catch (__) {}
          fs.renameSync(frameEntry.dir, target);
        }
        framesDirFinal = target;
        tab.frames.delete(ctx.token);
      } catch (_) { framesDirFinal = frameEntry.dir; }
    }
    const { note, txt } = S.composeNote({
      id, meta, extract, transcript, transcriptKind: kind, transcriptSource: src,
      summary, transcriptError: err, audioPath, txtFile: '',
      slides, recon, framesDir: framesDirFinal, frameCount: frameFiles.length,
    });
    note.trigger = ctx.trigger || 'ended';
    note.asrSegments = asrSegments;
    if (tab.live && tab.live.token === ctx.token) tab.live.active = false; // 实时解析结束
    store.saveNote(note, txt);

    // 没有逐字稿 / 未用上大模型 / 有画面帧需要复核时，把原始材料投递给 WorkBuddy 的"接力收件箱"
    if (!transcript || summary.mode !== 'llm' || frameFiles.length) {
      try {
        fs.writeFileSync(path.join(store.DIRS.inbox, id + '.json'), JSON.stringify({
          id, createdAt: note.createdAt, title: meta.title, url: meta.url, site: meta.site,
          author: meta.author, duration: meta.duration, desc: meta.desc, chapters,
          transcript, transcriptKind: kind, transcriptSource: src, audioPath,
          transcriptError: err, llmError, summaryMode: summary.mode,
          slides, recon, framesDir: framesDirFinal, frameCount: frameFiles.length,
          frameFiles: frameFiles.map((f) => ({ t: f.t, name: path.basename(f.file) })),
          frameErr, asrSegments,
        }, null, 2), 'utf8');
      } catch (_) {}
    }

    const level = summary.mode === 'llm' ? 'full' : (transcript || slides.length ? 'extract' : 'brief');
    setStatus(tab, level === 'full'
      ? `笔记已生成：《${shortTitle}》`
      : level === 'extract'
        ? `笔记已生成（字幕/语音/画面要点摘录）：《${shortTitle}》`
        : `笔记已生成（简版，未拿到字幕/语音/画面文字）：《${shortTitle}》`, level === 'full' ? 'ok' : 'warn', 8000);
    sendUi({ type: 'note-added', id });
    broadcastState();
  } catch (e) {
    setStatus(tab, '整理失败：' + String((e && e.message) || e), 'err', 9000);
  } finally {
    tab.noteBusy.delete(key);
  }
}

// ---------------------------------------------------------------- 页面命令
function sendCmd(tab, msg) {
  if (!tab || tab.wc.isDestroyed()) return;
  try {
    const frames = tab.wc.mainFrame && tab.wc.mainFrame.framesInSubtree;
    if (frames && frames.length) {
      for (const f of frames) { try { f.send('wb:cmd', msg); } catch (_) {} }
    } else tab.wc.send('wb:cmd', msg);
  } catch (_) {
    try { tab.wc.send('wb:cmd', msg); } catch (__) {}
  }
}

function tabOf(wc) {
  for (const t of tabs.values()) if (t.wc === wc) return t;
  return null;
}

// ---------------------------------------------------------------- 页面事件（来自 preload-page）
ipcMain.on('wb:evt', (e, msg) => {
  const tab = tabOf(e.sender);
  if (!tab || !msg) return;
  if (process.env.WB_DEBUG) {
    try {
      fs.appendFileSync(path.join(store.DIRS.root, 'debug.log'), JSON.stringify({
        t: new Date().toISOString().slice(11, 19), type: msg.type, recId: msg.recId, n: msg.n, bytes: msg.bytes,
        chunkLen: msg.chunk ? msg.chunk.byteLength || msg.chunk.length : undefined, reason: msg.reason, ok: msg.ok,
        silent: msg.silent, tag: msg.tag,
      }) + '\n');
    } catch (_) {}
  }
  switch (msg.type) {
    case 'state': {
      if (!msg.info) break;
      const prev = tab.lastState;
      tab.lastState = { token: msg.token, info: msg.info, at: Date.now() };
      if (prev && prev.token !== msg.token && msg.info.frame === 'top') {
        tab.title = (msg.info.pageTitle || msg.info.title || tab.title).slice(0, 60);
      }
      broadcastState();
      break;
    }
    case 'ended': handleEnded(tab, msg.token, msg.info || {}); break;
    case 'frame': handleFrame(tab, msg); break;
    case 'video-changed': startLiveSession(tab, msg.token, msg.info || {}); break;
    case 'pcm-chunk': handlePcmChunk(tab, msg); break;
    case 'next-result':
      if (msg.ok) setStatus(tab, '已自动播放下一条' + (msg.text ? `（${msg.text}）` : ''), 'ok', 5000);
      else setStatus(tab, '没有找到"下一条"按钮，请手动切换视频', 'warn', 6000);
      break;
    case 'pick-started':
      if (!msg.count) {
        sendCmd(tab, { cmd: 'cancel-pick' });
        setStatus(tab, '当前页面没有可选的视频，请先打开一个正在播放视频的页面', 'warn', 6000);
      } else {
        setStatus(tab, '请在页面里点击你想识别的视频画面（Esc 取消）', 'info', 15000);
      }
      break;
    case 'pick-result':
      tab.pickedToken = msg.token || null;
      setStatus(tab, '已锁定所选画面，开始监听播放状态', 'ok', 5000);
      broadcastState();
      break;
    case 'pick-cancel':
      setStatus(tab, '已取消选择，恢复自动识别', 'info', 3500);
      break;
    case 'audio-start':
      setStatus(tab, '正在录制音频（字幕兜底）…', 'info', 4000);
      break;
    case 'audio-chunk': {
      const rec = tab.recByRecId.get(msg.recId);
      if (rec && rec.fd !== null && rec.fd !== undefined) {
        try {
          const buf = Buffer.from(msg.chunk);
          fs.writeSync(rec.fd, buf);
          rec.bytes += buf.length;
        } catch (_) {}
      }
      break;
    }
    case 'audio-end': {
      const rec = tab.recByRecId.get(msg.recId);
      if (rec) { closeRec(rec); rec.mime = msg.mime || ''; }
      broadcastState();
      break;
    }
    case 'audio-silent': {
      // 页面里被跟踪的视频被静音（muted / volume=0）→ 在标签页层面静音，元素本身保持有声以便录音
      tab.silentFrames.set(msg.tag || 'top', !!msg.silent);
      let any = false;
      for (const s of tab.silentFrames.values()) { if (s) { any = true; break; } }
      if (any !== tab.audioSilent) {
        tab.audioSilent = any;
        try { tab.wc.setAudioMuted(any); } catch (_) {}
      }
      break;
    }
    case 'audio-unavailable':
      if (msg.reason === 'no-audio-track' || msg.reason === 'no-captureStream' || msg.reason === 'recorder-error') {
        tab.audioIssue = msg.reason;
      }
      break;
    case 'pong': break;
    default: break;
  }
});

// 页面里的录音器申请开始一段录音
ipcMain.handle('wb:rec-begin', (e, payload) => {
  const tab = tabOf(e.sender);
  if (!tab || !cfg.general.recordAudio) return null;
  try {
    const old = tab.recordings.get(payload.token);
    if (old && !old.closed) closeRec(old);
    const recId = `${tab.id}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`;
    const file = path.join(store.DIRS.recordings, recId + '.webm');
    const fd = fs.openSync(file, 'w');
    const rec = { recId, file, fd, bytes: 0, closed: false, token: payload.token, title: payload.title || '', createdAt: Date.now(), mime: '' };
    tab.recordings.set(payload.token, rec);
    tab.recByRecId.set(recId, rec);
    // 同一标签页积累太多历史录音对象时清理已关闭的
    if (tab.recByRecId.size > 30) {
      for (const [k, r] of tab.recByRecId) { if (r.closed && tab.recByRecId.size > 20) { tab.recByRecId.delete(k); if (tab.recordings.get(r.token) === r) tab.recordings.delete(r.token); } }
    }
    return recId;
  } catch (err) {
    return null;
  }
});

ipcMain.handle('wb:get-flags', () => ({ recordAudio: !!cfg.general.recordAudio, captureFrames: cfg.general.captureFrames !== false }));

// ---------------------------------------------------------------- 界面状态
function buildState() {
  const t = tabs.get(activeTabId);
  const notes = store.listNotes();
  const ima = store.imaStatusMap();
  const st = t && t.lastState;
  const info = st && st.info;
  return {
    activeTabId,
    overlayOpen,
    tabs: [...tabs.values()].map((x) => ({ id: x.id, title: x.title, url: x.url, favicon: (x.favicons && x.favicons[0]) || '', loading: x.loading, active: x.id === activeTabId })),
    video: info ? {
      title: info.title, paused: !!info.paused, ended: !!info.ended,
      currentTime: info.currentTime || 0, duration: info.duration || 0,
      site: info.site || '', count: info.count || 0,
    } : null,
    picked: !!(t && t.pickedToken),
    autoNext: t ? t.autoNext : cfg.general.autoNext !== false,
    autoNote: t ? t.autoNote : cfg.general.autoNote !== false,
    recordAudio: !!cfg.general.recordAudio,
    recording: t ? [...t.recByRecId.values()].some((r) => !r.closed) : false,
    live: t && t.live ? {
      token: t.live.token, title: t.live.title, active: !!t.live.active,
      count: t.live.entries.length, seq: t.live.seq,
    } : null,
    busy: t ? t.noteBusy.size > 0 : false,
    status: t && t.status && (!t.statusUntil || t.statusUntil > Date.now()) ? t.status : '',
    statusKind: (t && t.statusKind) || 'info',
    notes: notes.map((n) => ({ ...n, imaStatus: ima[n.id] || n.imaStatus || 'pending' })),
    llmReady: !!(cfg.llm.apiKey && cfg.llm.baseUrl),
    asrReady: !!(cfg.asr.apiKey && cfg.asr.baseUrl),
    localAi: localAiReady(),
    localOcr: localOcrReady(),
    captureFrames: cfg.general.captureFrames !== false,
    llmModel: cfg.llm.model || '',
    dataDir: store.DIRS.root,
  };
}

function sendUi(msg) {
  if (win && !win.isDestroyed()) win.webContents.send('wb:ui', msg);
}

function broadcastState() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    sendUi({ type: 'state', state: buildState() });
  }, 200);
}

// ---------------------------------------------------------------- 界面动作
ipcMain.handle('wb:action', async (_e, req) => {
  const { type, payload } = req || {};
  const tab = tabs.get(activeTabId);
  try {
    switch (type) {
      case 'get-state': return buildState();
      case 'navigate': {
        if (tab) tab.wc.loadURL(normalizeInput(payload && payload.input));
        return { ok: true };
      }
      case 'back': if (tab && tab.wc.navigationHistory.canGoBack()) tab.wc.navigationHistory.goBack(); return { ok: true };
      case 'forward': if (tab && tab.wc.navigationHistory.canGoForward()) tab.wc.navigationHistory.goForward(); return { ok: true };
      case 'reload': if (tab) tab.wc.reload(); return { ok: true };
      case 'stop': if (tab) tab.wc.stop(); return { ok: true };
      case 'home': if (tab) tab.wc.loadURL(cfg.general.homePage); return { ok: true };
      case 'new-tab': createTab(payload && payload.url); return { ok: true };
      case 'switch-tab': setActiveTab(payload.id); return { ok: true };
      case 'close-tab': destroyTab(payload.id); return { ok: true };
      case 'set-rect': {
        if (payload && Number.isFinite(payload.x)) {
          pageRect = { x: payload.x, y: payload.y, width: payload.width, height: payload.height };
          applyBounds();
        }
        return { ok: true };
      }
      case 'pick': {
        if (!tab) return { ok: false };
        sendCmd(tab, { cmd: 'pick' });
        setStatus(tab, '正在进入选区模式…', 'info', 8000);
        return { ok: true };
      }
      case 'cancel-pick': if (tab) sendCmd(tab, { cmd: 'cancel-pick' }); return { ok: true };
      case 'note-now': return manualNote(tab);
      case 'toggle-auto-next': {
        cfg.general.autoNext = !!payload.on; store.saveConfig(cfg);
        if (tab) tab.autoNext = !!payload.on;
        broadcastState(); return { ok: true };
      }
      case 'toggle-auto-note': {
        cfg.general.autoNote = !!payload.on; store.saveConfig(cfg);
        if (tab) tab.autoNote = !!payload.on;
        broadcastState(); return { ok: true };
      }
      case 'toggle-record': {
        cfg.general.recordAudio = !!payload.on; store.saveConfig(cfg);
        for (const t of tabs.values()) {
          sendCmd(t, { cmd: 'record-allow', on: !!payload.on });
          if (!payload.on) { for (const r of t.recByRecId.values()) if (!r.closed) closeRec(r); }
        }
        broadcastState(); return { ok: true };
      }
      case 'open-overlay': {
        overlayOpen = !!payload.open;
        if (overlayOpen && tab) sendCmd(tab, { cmd: 'pause' });
        applyBounds();
        broadcastState();
        return { ok: true };
      }
      case 'read-note': return store.readNote(payload.id);
      case 'get-live': {
        const lv = tab && tab.live;
        if (!lv) return { token: null, entries: [] };
        const all = lv.entries.slice(-80);
        const cutoff = all.length - 14;
        return {
          token: lv.token, title: lv.title, active: !!lv.active,
          entries: all.map((e, i) => ({
            kind: e.kind, t: e.t, end: e.end, text: e.text,
            thumb: i >= cutoff ? (e.thumb || '') : '',
          })),
        };
      }
      case 'read-txt': {
        const n = store.readNote(payload.id);
        if (!n || !n.txtFile || !fs.existsSync(n.txtFile)) return { ok: false };
        return { ok: true, txt: fs.readFileSync(n.txtFile, 'utf8') };
      }
      case 'open-txt': {
        const n = store.readNote(payload.id);
        if (n && n.txtFile && fs.existsSync(n.txtFile)) shell.openPath(n.txtFile);
        return { ok: true };
      }
      case 'delete-note': store.deleteNote(payload.id); broadcastState(); return { ok: true };
      case 'refresh-notes': broadcastState(); return { ok: true };
      case 'get-config': return cfg;
      case 'save-config': {
        const merged = Object.assign({}, cfg, payload.config || {});
        for (const k of ['general', 'llm', 'asr']) merged[k] = Object.assign({}, cfg[k], (payload.config || {})[k] || {});
        cfg = merged;
        store.saveConfig(cfg);
        for (const t of tabs.values()) {
          sendCmd(t, { cmd: 'record-allow', on: !!cfg.general.recordAudio });
          sendCmd(t, { cmd: 'frames-allow', on: cfg.general.captureFrames !== false });
        }
        broadcastState();
        return { ok: true, config: cfg };
      }
      case 'open-path': {
        const map = { data: store.DIRS.root, notes: store.DIRS.notes, ima: store.DIRS.imaInbox, recordings: store.DIRS.recordings, inbox: store.DIRS.inbox, frames: store.DIRS.frames };
        const p = map[payload && payload.which] || store.DIRS.root;
        await shell.openPath(p);
        return { ok: true, path: p };
      }
      case 'open-external': if (payload && payload.url) await shell.openExternal(payload.url); return { ok: true };
      default: return { ok: false, reason: 'unknown-action' };
    }
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

// ---------------------------------------------------------------- 应用生命周期
store.ensureDirs();
app.whenReady().then(() => {
  app.setName('WB 学习浏览器');
  createWindow();
  createTab(process.env.WB_TEST_URL || undefined);
});
app.on('window-all-closed', () => { app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) { createWindow(); createTab(); } });

// 冒烟测试钩子：WB_SMOKE=毫秒数 时，定时截图并输出状态后退出（仅用于开发自检）
if (process.env.WB_SMOKE) {
  app.whenReady().then(() => {
    setTimeout(async () => {
      try {
        if (process.env.WB_TEST_DEBUG) {
          const t = tabs.get(activeTabId);
          const probe = await t.wc.executeJavaScript(`(() => { const v = document.querySelector('video'); return v ? { paused: v.paused, t: v.currentTime, ready: v.readyState, net: v.networkState, err: v.error && (v.error.code + ' ' + v.error.message), muted: v.muted, vis: document.visibilityState, title: document.title } : 'no-video'; })()`);
          fs.appendFileSync(path.join(store.DIRS.root, 'debug.log'), 'PROBE ' + JSON.stringify(probe) + '\n');
        }
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(store.DIRS.root, 'smoke-ui.png'), img.toPNG());
        const st = buildState();
        fs.writeFileSync(path.join(store.DIRS.root, 'smoke-state.json'), JSON.stringify({
          tabs: st.tabs.map((t) => ({ title: t.title, url: t.url })),
          video: st.video, status: st.status, notes: st.notes.length, llmReady: st.llmReady,
          live: st.live,
          noteList: st.notes.map((n) => ({ title: n.title, mode: n.summaryMode, kind: n.transcriptKind, oneLiner: n.oneLiner })),
        }, null, 2));
      } catch (e) {
        fs.writeFileSync(path.join(store.DIRS.root, 'smoke-error.txt'), String((e && e.stack) || e));
      }
      app.quit();
    }, Number(process.env.WB_SMOKE) || 6000);
  });
}
