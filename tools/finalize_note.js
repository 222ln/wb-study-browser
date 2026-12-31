// tools/finalize_note.js —— 把 WorkBuddy（或大模型）润色后的结构化摘要写回已有笔记
// 用法：node tools/finalize_note.js <noteId> <patch.json> [--keep-inbox]
// patch.json 字段（都可选，但建议完整）：model, oneLiner, overview, keywords[], keyPoints[{point,detail}],
//   concepts[{term,explain}], timeline[{time,title,gist}], takeaways[], questions[]
// 作用：更新 data/notes/<id>.json 里的 summary → 重新渲染 txt → 复制到 ima_inbox 并重置为 pending
//       → 更新 notes/index.json → 删除 data/inbox/<id>.json（除非 --keep-inbox）
const fs = require('fs');
const path = require('path');
const S = require('../src/lib/summarize');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.WB_DATA_DIR ? path.resolve(process.env.WB_DATA_DIR) : path.join(ROOT, 'data');
const NOTES = path.join(DATA, 'notes');
const INBOX = path.join(DATA, 'inbox');
const IMA = path.join(DATA, 'ima_inbox');
const INDEX = path.join(NOTES, 'index.json');
const MANIFEST = path.join(IMA, 'manifest.json');

function pad2(n) { return String(n).padStart(2, '0'); }
function fail(msg) { console.error(JSON.stringify({ ok: false, error: msg }, null, 2)); process.exit(1); }
function strArr(x, n) { return Array.isArray(x) ? x.map((v) => String(v == null ? '' : v).trim()).filter(Boolean).slice(0, n || 12) : []; }

function main() {
  const args = process.argv.slice(2);
  const id = args[0];
  const patchFile = args[1];
  const keepInbox = args.includes('--keep-inbox');
  if (!id || !patchFile) fail('用法: node tools/finalize_note.js <noteId> <patch.json> [--keep-inbox]');
  const noteFile = path.join(NOTES, id + '.json');
  if (!fs.existsSync(noteFile)) fail('找不到笔记：' + noteFile);
  if (!fs.existsSync(patchFile)) fail('找不到 patch 文件：' + patchFile);

  let note, patch;
  try { note = JSON.parse(fs.readFileSync(noteFile, 'utf8')); } catch (e) { fail('笔记 JSON 读取失败：' + e.message); }
  try { patch = JSON.parse(fs.readFileSync(patchFile, 'utf8')); } catch (e) { fail('patch JSON 解析失败：' + e.message); }

  const old = note.summary || {};
  const summary = {
    mode: 'llm',
    model: String(patch.model || 'WorkBuddy'),
    oneLiner: String(patch.oneLiner || old.oneLiner || '').trim(),
    overview: String(patch.overview || old.overview || '').trim(),
    keywords: patch.keywords !== undefined ? strArr(patch.keywords, 12) : (old.keywords || []),
    keyPoints: Array.isArray(patch.keyPoints)
      ? patch.keyPoints.map((p) => (typeof p === 'string' ? { point: p, detail: '' } : { point: String((p && p.point) || '').trim(), detail: String((p && p.detail) || '').trim() })).filter((p) => p.point).slice(0, 12)
      : (old.keyPoints || []),
    concepts: Array.isArray(patch.concepts)
      ? patch.concepts.map((c) => (typeof c === 'string' ? { term: c, explain: '' } : { term: String((c && c.term) || '').trim(), explain: String((c && c.explain) || '').trim() })).filter((c) => c.term).slice(0, 10)
      : (old.concepts || []),
    timeline: Array.isArray(patch.timeline)
      ? patch.timeline.map((t) => ({ time: String((t && t.time) || ''), title: String((t && t.title) || '').trim(), gist: String((t && t.gist) || '').trim() })).filter((t) => t.title).slice(0, 12)
      : (old.timeline || []),
    takeaways: patch.takeaways !== undefined ? strArr(patch.takeaways, 8) : (old.takeaways || []),
    questions: patch.questions !== undefined ? strArr(patch.questions, 6) : (old.questions || []),
  };
  if (!summary.oneLiner || !summary.overview || !summary.keyPoints.length) fail('patch 至少要包含 oneLiner、overview、keyPoints');

  note.summary = summary;
  note.summaryMode = 'llm';
  note.finalizedAt = new Date().toISOString();
  if (patch.slidesDigest) note.slidesDigest = String(patch.slidesDigest);

  const d = new Date(note.createdAt || Date.now());
  const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const txt = S.renderNoteTxt(note, stamp);

  // 找到原 txt 文件名
  let txtName = note.txtName || '';
  let idx = [];
  try { if (fs.existsSync(INDEX)) idx = JSON.parse(fs.readFileSync(INDEX, 'utf8')); } catch (_) {}
  if (!txtName) {
    const it = idx.find((x) => x.id === id);
    if (it && it.txtName) txtName = it.txtName;
  }
  if (!txtName) fail('找不到该笔记的 txt 文件名');
  const txtPath = note.txtFile && fs.existsSync(path.dirname(note.txtFile)) ? note.txtFile : path.join(NOTES, txtName);
  fs.writeFileSync(txtPath, txt, 'utf8');
  note.txtFile = txtPath;
  note.txtName = txtName;
  fs.writeFileSync(noteFile, JSON.stringify(note, null, 2), 'utf8');

  // 同步队列：覆盖 ima_inbox 的 txt 副本，manifest 重置为 pending（由 ima 同步任务重新上传）
  try {
    fs.mkdirSync(IMA, { recursive: true });
    fs.writeFileSync(path.join(IMA, txtName), txt, 'utf8');
    let manifest = [];
    try { if (fs.existsSync(MANIFEST)) manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch (_) {}
    let m = manifest.find((x) => x.id === id);
    if (!m) {
      m = { id, title: note.title, url: note.url, site: note.site, txtFile: path.join(IMA, txtName), createdAt: note.createdAt };
      manifest.push(m);
    }
    m.title = note.title; m.url = note.url; m.site = note.site; m.txtFile = path.join(IMA, txtName);
    m.status = 'pending'; m.syncedAt = null; m.imaNoteId = null;
    fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2), 'utf8');
  } catch (e) { /* 不影响主流程 */ }

  // 索引
  try {
    const it = idx.find((x) => x.id === id);
    if (it) {
      it.oneLiner = summary.oneLiner;
      it.summaryMode = 'llm';
      fs.writeFileSync(INDEX, JSON.stringify(idx, null, 2), 'utf8');
    }
  } catch (_) {}

  // 删除 inbox 记录（已补全）
  if (!keepInbox) {
    try { fs.unlinkSync(path.join(INBOX, id + '.json')); } catch (_) {}
    try { fs.unlinkSync(patchFile); } catch (_) {}
  }

  console.log(JSON.stringify({ ok: true, id, title: note.title, txt: txtPath, summaryMode: 'llm', noteCount: txt.length }, null, 2));
}

main();
