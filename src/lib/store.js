// lib/store.js —— 本地数据目录、配置、笔记存取与 ima 同步队列
const fs = require('fs');
const path = require('path');

// 数据目录：开发时在项目下 data/；打包成便携版后放在 exe 同级的 data/（与程序一起拷走即可）；
// 如果 exe 所在目录不可写（例如装进了 Program Files），退回系统用户数据目录。
function resolveDataDir() {
  if (process.env.WB_DATA_DIR) return path.resolve(process.env.WB_DATA_DIR);
  try {
    const electron = require('electron');
    if (electron && electron.app && electron.app.isPackaged) {
      const portable = path.join(path.dirname(process.execPath), 'data');
      try {
        fs.mkdirSync(portable, { recursive: true });
        fs.accessSync(portable, fs.constants.W_OK);
        return portable;
      } catch (_) {
        return path.join(electron.app.getPath('userData'), 'data');
      }
    }
  } catch (_) {}
  return path.join(__dirname, '..', '..', 'data');
}

const DATA_DIR = resolveDataDir();
const DIRS = {
  root: DATA_DIR,
  notes: path.join(DATA_DIR, 'notes'),
  recordings: path.join(DATA_DIR, 'recordings'),
  frames: path.join(DATA_DIR, 'frames'),
  imaInbox: path.join(DATA_DIR, 'ima_inbox'),
  inbox: path.join(DATA_DIR, 'inbox'),
  config: path.join(DATA_DIR, 'config.json'),
  index: path.join(DATA_DIR, 'notes', 'index.json'),
  imaManifest: path.join(DATA_DIR, 'ima_inbox', 'manifest.json'),
};

const DEFAULT_CONFIG = {
  general: {
    homePage: 'https://www.baidu.com',
    searchEngine: 'baidu', // bing | baidu | google | bilibili
    autoNext: true,
    autoNote: true,
    recordAudio: true,
    captureFrames: true, // 播放时定时截取画面，供本地 OCR / 视觉复核
  },
  llm: {
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    model: 'deepseek-chat',
  },
  asr: {
    baseUrl: '',
    apiKey: '',
    model: 'whisper-1',
  },
};

function ensureDirs() {
  for (const k of ['root', 'notes', 'recordings', 'frames', 'imaInbox', 'inbox']) {
    if (!fs.existsSync(DIRS[k])) fs.mkdirSync(DIRS[k], { recursive: true });
  }
}

function deepMerge(base, extra) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const k of Object.keys(extra || {})) {
    const v = extra[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object') out[k] = deepMerge(base[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

function loadConfig() {
  ensureDirs();
  let cur = {};
  try { if (fs.existsSync(DIRS.config)) cur = JSON.parse(fs.readFileSync(DIRS.config, 'utf8')); } catch (_) {}
  const cfg = deepMerge(DEFAULT_CONFIG, cur);
  if (!fs.existsSync(DIRS.config)) saveConfig(cfg);
  return cfg;
}

function saveConfig(cfg) {
  ensureDirs();
  fs.writeFileSync(DIRS.config, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

function safeName(s) {
  return String(s || '未命名').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || '未命名';
}

function loadIndex() {
  try { if (fs.existsSync(DIRS.index)) return JSON.parse(fs.readFileSync(DIRS.index, 'utf8')); } catch (_) {}
  return [];
}
function saveIndex(list) {
  ensureDirs();
  fs.writeFileSync(DIRS.index, JSON.stringify(list, null, 2), 'utf8');
}

// 保存笔记：写 .txt + .json，更新索引，并投递到 ima 同步队列
function saveNote(note, txt) {
  ensureDirs();
  const d = new Date(note.createdAt || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  const fname = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}_${safeName(note.title)}_${note.id.slice(-4)}.txt`;
  const txtPath = path.join(DIRS.notes, fname);
  fs.writeFileSync(txtPath, txt, 'utf8');
  note.txtFile = txtPath;
  note.txtName = fname;
  fs.writeFileSync(path.join(DIRS.notes, note.id + '.json'), JSON.stringify(note, null, 2), 'utf8');

  // 同步队列：把 txt 复制到 ima_inbox，并在 manifest 中登记为 pending（由 WorkBuddy 负责写入 ima 知识库）
  const inboxTxt = path.join(DIRS.imaInbox, fname);
  fs.writeFileSync(inboxTxt, txt, 'utf8');
  let manifest = [];
  try { if (fs.existsSync(DIRS.imaManifest)) manifest = JSON.parse(fs.readFileSync(DIRS.imaManifest, 'utf8')); } catch (_) {}
  manifest = manifest.filter((m) => m.id !== note.id);
  manifest.push({
    id: note.id, title: note.title, url: note.url, site: note.site,
    txtFile: inboxTxt, createdAt: note.createdAt, status: 'pending', syncedAt: null, imaNoteId: null,
  });
  fs.writeFileSync(DIRS.imaManifest, JSON.stringify(manifest, null, 2), 'utf8');

  const idx = loadIndex().filter((x) => x.id !== note.id);
  idx.push({
    id: note.id, title: note.title, url: note.url, site: note.site, author: note.author,
    duration: note.duration, createdAt: note.createdAt, txtName: fname,
    oneLiner: (note.summary && note.summary.oneLiner) || '',
    summaryMode: (note.summary && note.summary.mode) || '',
    transcriptKind: note.transcriptKind || 'none',
    transcriptSource: note.transcriptSource || '',
    imaStatus: 'pending',
  });
  idx.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  saveIndex(idx);
  return note;
}

function listNotes() {
  return loadIndex();
}

function readNote(id) {
  const p = path.join(DIRS.notes, id + '.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}

function deleteNote(id) {
  const idx = loadIndex();
  const item = idx.find((x) => x.id === id);
  saveIndex(idx.filter((x) => x.id !== id));
  for (const p of [path.join(DIRS.notes, id + '.json'), item && path.join(DIRS.notes, item.txtName), item && path.join(DIRS.imaInbox, item.txtName)]) {
    try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
  }
  try {
    if (fs.existsSync(DIRS.imaManifest)) {
      const m = JSON.parse(fs.readFileSync(DIRS.imaManifest, 'utf8')).filter((x) => x.id !== id);
      fs.writeFileSync(DIRS.imaManifest, JSON.stringify(m, null, 2), 'utf8');
    }
  } catch (_) {}
}

// 读取 ima 同步清单（给界面显示"已同步/待同步"）
function imaStatusMap() {
  const map = {};
  try {
    if (fs.existsSync(DIRS.imaManifest)) {
      JSON.parse(fs.readFileSync(DIRS.imaManifest, 'utf8')).forEach((m) => { map[m.id] = m.status; });
    }
  } catch (_) {}
  return map;
}

module.exports = {
  DIRS, ensureDirs, loadConfig, saveConfig, saveNote, listNotes, readNote, deleteNote,
  imaStatusMap, safeName, DEFAULT_CONFIG,
};
