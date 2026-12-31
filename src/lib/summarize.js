// lib/summarize.js —— 把"视频信息 + 字幕/转写文本"整理成结构化笔记
const MAX_TRANSCRIPT_FOR_LLM = 16000;

function pad2(n) { return String(n).padStart(2, '0'); }
function fmtTime(sec, withHours) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h > 0 || withHours) return `${h}:${pad2(m)}:${pad2(s)}`;
  return `${pad2(m)}:${pad2(s)}`;
}
function fmtDuration(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  if (sec < 60) return `${sec} 秒`;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h} 小时 ` : '') + (m ? `${m} 分 ` : '') + (s ? `${s} 秒` : '');
}

// 把带时间的字幕文本压成纯文本（保留换行作为停顿）
function normalizeTranscript(t) {
  return String(t || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/^\s*[\[(]?\d{1,2}:\d{2}(:\d{2})?[\])]?\s*/, '').trim())
    .filter(Boolean)
    .join('\n');
}

function splitSentences(text) {
  const t = normalizeTranscript(text).replace(/\n+/g, '。');
  const out = [];
  let buf = '';
  for (const ch of t) {
    buf += ch;
    if (/[。！？!?；;]/.test(ch) || buf.length > 90) {
      if (buf.trim().length >= 6) out.push(buf.trim());
      buf = '';
    }
  }
  if (buf.trim().length >= 6) out.push(buf.trim());
  return out;
}

const STOP = new Set('的了是在和就都而及与着或一个我们你们他们它们这个那个这样那样什么怎么因为所以但是然后如果虽然可以没有不是自己什么时候还是已经就是非常比较一些这些那些对于通过进行关于以及并且不过只是这种那种'.split(''));
// 词的两端不应出现的虚词/方位词，避免把"内存中存""使用前必"这类半截词当关键词
const EDGE = new Set('的了着过和与及或为以于对把被让向从到更很太都也又还只才就便则即而并且但虽因所如若中里上下前后内外'.split(''));
function tokenize(s) {
  const freq = new Map();
  const text = String(s).replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ');
  // 英文单词
  (text.match(/[A-Za-z][A-Za-z0-9_+-]{1,}/g) || []).forEach((w) => {
    const k = w.toLowerCase(); if (k.length < 3) return;
    freq.set(k, (freq.get(k) || 0) + 1);
  });
  // 中文 2~4 字 n-gram
  const segs = text.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const seg of segs) {
    for (let n = 2; n <= 6; n++) {
      for (let i = 0; i + n <= seg.length; i++) {
        const g = seg.slice(i, i + n);
        if ([...g].some((c) => STOP.has(c))) continue;
        if (EDGE.has(g[0]) || EDGE.has(g[g.length - 1])) continue;
        // 只统计以非虚词开头的
        freq.set(g, (freq.get(g) || 0) + 1);
      }
    }
  }
  // 去掉被更长高频词包含的子串
  const cand = [...freq.entries()].filter(([k, v]) => v >= 2 && k.length >= 2).sort((a, b) => b[1] - a[1]).slice(0, 320);
  const items = cand.filter(([k, v]) => !cand.some(([k2, v2]) => k2 !== k && k2.length > k.length && k2.includes(k) && v2 >= v * 0.5));
  items.sort((a, b) => b[1] * Math.pow(b[0].length, 0.6) - a[1] * Math.pow(a[0].length, 0.6));
  return items;
}

function topKeywords(text, n) {
  const items = tokenize(text);
  const picked = [];
  for (const [k, v] of items) {
    if (picked.some((p) => p.term.includes(k) || k.includes(p.term))) continue;
    picked.push({ term: k, weight: v });
    if (picked.length >= n) break;
  }
  return picked;
}

// ---------- 无 LLM 时的兜底：提取式摘要 ----------
// extKeywords：可选，由本地分词（jieba TF-IDF）给出的关键词及权重；不传则用内置 n-gram 词频
function extractiveSummary(meta, transcript, chapters, extKeywords) {
  const plain = normalizeTranscript(transcript);
  const sents = splitSentences(plain);
  let kw = topKeywords(plain, 14);
  if (Array.isArray(extKeywords) && extKeywords.length) {
    kw = extKeywords
      .filter((k) => k && k.term)
      .map((k) => ({ term: String(k.term), weight: Math.max(1, Number(k.weight) * 10 || 1) }));
  }
  const weight = new Map(kw.map((k) => [k.term, k.weight]));

  const scored = sents.map((s, i) => {
    let sc = 1; // 基础分
    for (const [term, w] of weight) if (s.includes(term)) sc += Math.log(1 + w) * Math.min(term.length, 4) / 2;
    if (/\d/.test(s)) sc += 0.6;                       // 数字、年份、数据更可能是干货
    if (/[：:=>→]/.test(s)) sc += 0.3;                 // 定义/因果句式
    if (s.length < 12 || s.length > 110) sc *= 0.6;    // 过长过短降权
    if (/^(那么|好的|然后|接下来|我们来看|大家好|哈喽)/.test(s)) sc *= 0.5;
    return { i, s, sc };
  });
  const topN = Math.max(6, Math.min(14, Math.round(sents.length * 0.16)));
  // 去重：同一句话在字幕/画面文字里重复出现时只保留一句（互相包含的近似句也跳过）
  const normCmp = (s) => String(s).replace(/^[\s\d.、,，)）(（]+/, '').replace(/[\s，。；：、,.;:!?！？"'“”‘’]/g, '');
  const chosen = [];
  for (const c of scored.slice().sort((a, b) => b.sc - a.sc)) {
    if (chosen.length >= topN) break;
    const nc = normCmp(c.s);
    if (nc.length >= 8 && chosen.some((x) => { const nx = normCmp(x.s); return nx.includes(nc) || nc.includes(nx); })) continue;
    chosen.push(c);
  }
  chosen.sort((a, b) => a.i - b.i);

  const keyPoints = chosen.map((c, idx) => ({ point: c.s.replace(/^[，,、\s]+/, '').slice(0, 80), detail: '' }));

  // 脉络：优先用页面章节，否则按文本长度切段
  let timeline = (chapters || []).map((c) => ({ time: fmtTime(c.t), title: c.title, gist: '' }));
  if (!timeline.length && sents.length >= 8) {
    const per = Math.ceil(sents.length / Math.min(8, Math.max(3, Math.round(sents.length / 14))));
    for (let i = 0; i < sents.length; i += per) {
      const chunk = sents.slice(i, i + per).join('');
      const first = chunk.replace(/^[，,、\s]+/, '').slice(0, 26);
      timeline.push({ time: `段落 ${Math.floor(i / per) + 1}`, title: first, gist: '' });
    }
  }

  const concepts = kw.slice(0, 6).map((k) => {
    const sent = sents.find((s) => s.includes(k.term)) || '';
    return { term: k.term, explain: sent ? sent.slice(0, 90) : '' };
  });

  // 一句话概括：优先第一句有信息量的话（跳过"大家好/今天我们来"这类开场白），没有逐字稿时才退回页面简介
  const introSkip = /^(大家好|各位|欢迎|今天我们来|这节课|我们来看|那么|好的)/;
  const lead = sents.find((s) => s.length >= 12 && !introSkip.test(s)) || sents[0] || '';
  const cleanLead = lead.replace(/^[，,、：:\s]+/, '').replace(/[。；;，,]+$/, '');
  const oneLiner = cleanLead
    ? cleanLead.slice(0, 60)
    : (meta.desc ? String(meta.desc).slice(0, 110) : `本视频围绕「${meta.title}」展开，涉及 ${kw.slice(0, 3).map((k) => k.term).join('、')} 等内容。`);

  return {
    mode: 'extractive',
    oneLiner,
    keywords: kw.slice(0, 10).map((k) => k.term),
    overview: `视频《${meta.title}》时长约 ${fmtDuration(meta.duration)}。本笔记在未配置大模型的情况下，由系统对字幕/语音转写/画面文字做词频与句式加权的提取式摘要生成：共分析 ${sents.length} 个句子，选出信息密度最高的 ${keyPoints.length} 句作为要点。配置大模型 API Key 后可获得真正的语义级概括、概念解释与结论提炼。`,
    keyPoints,
    concepts,
    timeline,
    takeaways: chosen.slice(-3).map((c) => c.s.slice(0, 100)),
    questions: [
      `视频中关于「${kw[0] ? kw[0].term : meta.title}」的核心结论是什么？`,
      '哪些要点可以立即应用到自己的学习或工作中？',
    ],
  };
}

// ---------- LLM 总结 ----------
function llmEndpoint(baseUrl, suffix) {
  let b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!b) b = 'https://api.deepseek.com';
  if (!/\/v\d+$/.test(b) && !/\/v\d+\//.test(b + '/')) b += '/v1';
  return b + suffix;
}

async function llmChat(cfg, messages, opts = {}) {
  const { baseUrl, apiKey, model } = cfg.llm || {};
  if (!apiKey) throw new Error('未配置大模型 API Key');
  const url = llmEndpoint(baseUrl, '/chat/completions');
  const body = {
    model: model || 'deepseek-chat',
    messages,
    temperature: opts.temperature == null ? 0.3 : opts.temperature,
    max_tokens: opts.maxTokens || 4096,
    stream: false,
  };
  if (opts.json) body.response_format = { type: 'json_object' };
  const doReq = async (b) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify(b),
      signal: AbortSignal.timeout(opts.timeoutMs || 180000),
    });
    const txt = await res.text();
    if (!res.ok) {
      const err = new Error(`大模型接口 ${res.status}：${txt.slice(0, 300)}`);
      err.status = res.status; err.body = txt;
      throw err;
    }
    const j = JSON.parse(txt);
    return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  };
  try {
    return await doReq(body);
  } catch (e) {
    // 个别兼容接口不支持 response_format，自动重试
    if (opts.json && e.status === 400) {
      delete body.response_format;
      return await doReq(body);
    }
    throw e;
  }
}

function tryParseJson(text) {
  if (!text) return null;
  let t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/,'');
  try { return JSON.parse(t); } catch (_) {}
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try { return JSON.parse(t.slice(i, j + 1)); } catch (_) {}
  }
  return null;
}

function clipTranscript(text, max) {
  const t = normalizeTranscript(text);
  if (t.length <= max) return { text: t, truncated: false };
  const head = t.slice(0, Math.floor(max * 0.75));
  const tail = t.slice(-Math.floor(max * 0.2));
  return { text: head + '\n……（中间部分省略）……\n' + tail, truncated: true };
}

async function llmSummary(cfg, meta, transcript, chapters) {
  const { text: sub, truncated } = clipTranscript(transcript, MAX_TRANSCRIPT_FOR_LLM);
  const sys = [
    '你是一位资深的学习笔记整理专家，擅长把视频课程/讲座/科普内容整理成结构化、专业、可复习的中文笔记。',
    '要求：',
    '1) 只依据给定材料，不编造材料中没有的事实、数字和结论；材料不足时如实说明。',
    '2) 语言精炼专业，去掉口语废话（"大家好""那么我们来看"），保留关键论证、定义、公式/数字与例子。',
    '3) 用简体中文输出；专有名词保留原文。',
    '4) 严格输出一个 JSON 对象，不要 markdown 代码块、不要额外解释。',
  ].join('\n');
  const user = [
    `视频标题：${meta.title}`,
    `来源：${meta.author || meta.site || ''} ${meta.url || ''}`,
    `时长：${fmtDuration(meta.duration)}`,
    chapters && chapters.length ? `页面章节：${chapters.map((c) => `${fmtTime(c.t)} ${c.title}`).join('；')}` : '',
    meta.desc ? `简介：${String(meta.desc).slice(0, 600)}` : '',
    '',
    '下面是视频字幕/语音转写文本' + (truncated ? '（较长，已做首尾截取）' : '') + '：',
    '"""',
    sub,
    '"""',
    '',
    '请输出 JSON，字段如下（全部为中文内容）：',
    '{',
    '  "oneLiner": "一句话概括（不超过 50 字）",',
    '  "overview": "200~350 字的整体概述：讲了什么、核心观点、适合谁看",',
    '  "keywords": ["关键词1", "..."],  // 5~10 个',
    '  "keyPoints": [{"point": "要点标题（短句）", "detail": "展开说明 1~2 句，含关键数据/论证"}],  // 5~9 条，按逻辑顺序',
    '  "concepts": [{"term": "术语/概念", "explain": "通俗解释（材料中的含义）"}],  // 3~8 个',
    '  "timeline": [{"time": "mm:ss", "title": "阶段标题", "gist": "该阶段一句话内容"}],  // 3~10 段，按时间顺序；无时间信息则用"阶段1/2"',
    '  "takeaways": ["值得记住的结论/金句/可执行建议"],  // 3~6 条',
    '  "questions": ["帮助复习自测的问题"]  // 3~5 个',
    '}',
  ].filter(Boolean).join('\n');

  const raw = await llmChat(cfg, [{ role: 'system', content: sys }, { role: 'user', content: user }], { json: true, temperature: 0.25 });
  const obj = tryParseJson(raw);
  if (!obj) throw new Error('大模型返回内容无法解析为 JSON');
  const arr = (x) => (Array.isArray(x) ? x : []);
  return {
    mode: 'llm',
    model: (cfg.llm && cfg.llm.model) || '',
    oneLiner: String(obj.oneLiner || '').trim(),
    overview: String(obj.overview || '').trim(),
    keywords: arr(obj.keywords).map(String).slice(0, 12),
    keyPoints: arr(obj.keyPoints).map((p) => (typeof p === 'string' ? { point: p, detail: '' } : { point: String(p.point || ''), detail: String(p.detail || '') })).filter((p) => p.point).slice(0, 12),
    concepts: arr(obj.concepts).map((c) => (typeof c === 'string' ? { term: c, explain: '' } : { term: String(c.term || ''), explain: String(c.explain || '') })).filter((c) => c.term).slice(0, 10),
    timeline: arr(obj.timeline).map((t) => ({ time: String(t.time || ''), title: String(t.title || ''), gist: String(t.gist || '') })).filter((t) => t.title).slice(0, 12),
    takeaways: arr(obj.takeaways).map(String).slice(0, 8),
    questions: arr(obj.questions).map(String).slice(0, 6),
  };
}

// ---------- 内容重构：把"画面文字"和"语音逐字稿"按播放进度对齐 ----------
// slides: [{t, text}]；segments: [{start, end, text}]（本地语音识别带时间）；transcript: 无时间戳的整段字幕
function buildRecon(slides, segments, transcript, duration) {
  const slidesArr = (slides || []).filter((s) => s && String(s.text || '').trim()).map((s) => ({ t: Math.max(0, Number(s.t) || 0), text: String(s.text).trim() })).sort((a, b) => a.t - b.t);
  const segs = (segments || []).filter((s) => s && String(s.text || '').trim()).map((s) => ({ start: Math.max(0, Number(s.start) || 0), end: Math.max(0, Number(s.end) || Number(s.start) || 0), text: String(s.text).trim() }));
  const out = [];
  if (slidesArr.length) {
    for (let i = 0; i < slidesArr.length; i++) {
      const s = slidesArr[i];
      const t0 = s.t;
      const t1 = i + 1 < slidesArr.length ? Math.max(t0, slidesArr[i + 1].t) : Math.max(t0, Number(duration) || t0);
      let speech = '';
      if (segs.length) {
        speech = segs.filter((g) => {
          const mid = (g.start + g.end) / 2;
          if (i < slidesArr.length - 1) return mid >= t0 - 0.8 && mid < t1 - 0.3;
          return mid >= t0 - 0.8;
        }).map((g) => g.text).join('');
      }
      out.push({ t: Math.round(t0), end: Math.round(t1), screen: s.text, speech });
    }
    if (segs.length && out.length) {
      const first = slidesArr[0].t;
      const pre = segs.filter((g) => (g.start + g.end) / 2 < first - 0.8).map((g) => g.text).join('');
      if (pre) out.unshift({ t: 0, end: Math.round(first), screen: '', speech: pre });
    }
  } else if (segs.length) {
    for (const g of segs) out.push({ t: Math.round(g.start), end: Math.round(g.end), screen: '', speech: g.text });
  }
  // 没有带时间的逐字稿（如字幕/云端转写）：按各画面时间段的时长占比，把整段文字大致分摊到每个画面
  if (out.length && !out.some((x) => x.speech) && transcript && String(transcript).trim()) {
    const plain = normalizeTranscript(transcript).replace(/\s+/g, '');
    const total = plain.length;
    const totalT = out.reduce((a, x) => a + Math.max(1, (x.end || x.t) - x.t), 0) || 1;
    let pos = 0;
    out.forEach((x, i) => {
      const share = i === out.length - 1 ? total - pos : Math.round(total * Math.max(1, (x.end || x.t) - x.t) / totalT);
      x.speech = plain.slice(pos, pos + Math.max(0, share));
      pos += Math.max(0, share);
    });
  }
  return out;
}

function reconToText(recon) {
  return (recon || []).map((r) => {
    const range = `${fmtTime(r.t)}-${fmtTime(r.end || r.t)}`;
    const parts = [];
    if (r.screen) parts.push('画面：' + String(r.screen).split('\n').map((x) => x.trim()).filter(Boolean).join(' / '));
    if (r.speech) parts.push('讲解：' + String(r.speech).replace(/\s*\n\s*/g, ' '));
    return parts.length ? `[${range}] ${parts.join('；')}` : '';
  }).filter(Boolean).join('\n');
}

// ---------- 组装最终笔记对象 + txt ----------
function composeNote(input) {
  const { meta, extract, transcript, transcriptKind, transcriptSource, summary, transcriptError, audioPath } = input;
  const slides = Array.isArray(input.slides) ? input.slides.filter((x) => x && String(x.text || '').trim()) : [];
  const recon = Array.isArray(input.recon) ? input.recon.filter((x) => x && (x.screen || x.speech)) : [];
  const now = new Date();
  const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const note = {
    id: input.id,
    createdAt: now.toISOString(),
    title: meta.title || '未命名视频',
    url: meta.url || '',
    site: meta.site || '',
    author: (extract && extract.author) || meta.author || '',
    duration: meta.duration || (extract && extract.duration) || 0,
    cover: meta.cover || '',
    transcriptKind: transcriptKind || 'none',
    transcriptSource: transcriptSource || '',
    transcriptError: transcriptError || '',
    audioPath: audioPath || '',
    summary,
    transcript: transcript || '',
    slides,
    recon,
    framesDir: input.framesDir || '',
    frameCount: input.frameCount || 0,
    txtFile: input.txtFile || '',
  };
  return { note, txt: renderNoteTxt(note, stamp) };
}

function renderNoteTxt(note, stamp) {
  const s = note.summary || {};
  const L = [];
  const rule = '='.repeat(64);
  const thin = '-'.repeat(64);
  L.push(rule);
  L.push(`《${note.title}》`);
  L.push(rule);
  L.push(`来源：${note.site || '未知站点'}${note.url ? '  ' + note.url : ''}`);
  if (note.author) L.push(`作者 / UP主：${note.author}`);
  L.push(`时长：${fmtDuration(note.duration)}    整理时间：${stamp}`);
  const slideCount = Array.isArray(note.slides) ? note.slides.length : 0;
  L.push(`内容来源：${note.transcriptSource || '无字幕（仅依据页面信息）'}${slideCount ? ` + 画面文字识别（${note.frameCount || slideCount} 帧）` : ''}`);
  if (s.mode === 'extractive') L.push('总结方式：提取式摘要（未配置大模型时的兜底算法，建议配置 API Key 获得更高质量的总结）');
  else if (s.model) L.push(`总结方式：大模型语义总结（${s.model}）`);
  L.push(thin);
  L.push('');
  L.push('【一句话概括】');
  L.push(s.oneLiner || '（暂无）');
  L.push('');
  if (s.overview) { L.push('【整体概述】'); L.push(s.overview); L.push(''); }
  L.push('【核心要点】');
  (s.keyPoints && s.keyPoints.length ? s.keyPoints : [{ point: '（字幕/转写文本不足，未能提取要点）', detail: '' }]).forEach((p, i) => {
    L.push(`${i + 1}. ${p.point}`);
    if (p.detail) L.push(`   ${p.detail}`);
  });
  L.push('');
  if (s.concepts && s.concepts.length) {
    L.push('【关键概念】');
    s.concepts.forEach((c) => L.push(`· ${c.term}${c.explain ? '：' + c.explain : ''}`));
    L.push('');
  }
  if (s.timeline && s.timeline.length) {
    L.push('【内容脉络】');
    s.timeline.forEach((t) => L.push(`${t.time ? '[' + t.time + '] ' : ''}${t.title}${t.gist ? ' —— ' + t.gist : ''}`));
    L.push('');
  }
  if (s.takeaways && s.takeaways.length) {
    L.push('【结论与行动建议】');
    s.takeaways.forEach((t, i) => L.push(`${i + 1}. ${t}`));
    L.push('');
  }
  if (s.questions && s.questions.length) {
    L.push('【复习自测】');
    s.questions.forEach((q, i) => L.push(`${i + 1}. ${q}`));
    L.push('');
  }
  if (s.keywords && s.keywords.length) {
    L.push('【关键词】' + s.keywords.map((k) => '#' + String(k).replace(/\s+/g, '')).join(' '));
    L.push('');
  }
  const reconList = Array.isArray(note.recon) ? note.recon.filter((r) => r && (r.screen || r.speech)) : [];
  if (reconList.length) {
    L.push('【视频内容重构（画面 × 语音 按播放进度对齐）】');
    reconList.forEach((r) => {
      const range = `${fmtTime(r.t)}–${fmtTime(r.end || r.t)}`;
      const screenLines = String(r.screen || '').split('\n').map((x) => x.trim()).filter(Boolean);
      if (screenLines.length) {
        L.push(`[${range}] 画面：${screenLines[0]}`);
        for (let k = 1; k < screenLines.length; k++) L.push(`                 ${screenLines[k]}`);
      }
      if (r.speech) L.push(`${screenLines.length ? '          ' : `[${range}] `}讲解：${r.speech}`);
      L.push('');
    });
  } else if (slideCount) {
    L.push('【画面文字 / 课件要点】（本地画面识别，按出现时间排列，同一画面只保留一次）');
    note.slides.forEach((sl) => {
      const body = String(sl.text || '').split('\n').map((x) => x.trim()).filter(Boolean);
      if (!body.length) return;
      L.push(`[${fmtTime(sl.t || 0)}] ${body[0]}`);
      for (let k = 1; k < body.length; k++) L.push(`        ${body[k]}`);
    });
    L.push('');
  }
  L.push(thin);
  if (note.transcript) {
    L.push(`【原文逐字稿】（${note.transcriptSource || '字幕/转写'}，共 ${note.transcript.length} 字，可能有个别识别误差）`);
    L.push('');
    L.push(normalizeTranscript(note.transcript));
  } else {
    L.push('【原文逐字稿】（未能获取字幕或转写文本）');
    if (note.transcriptError) L.push('原因：' + note.transcriptError);
    if (note.audioPath) L.push('音频已保存：' + note.audioPath + '（可在"设置 → 语音转写"配置后重新整理，或交给 WorkBuddy 转写）');
  }
  L.push('');
  L.push(rule);
  L.push('由 WB 学习浏览器自动生成');
  L.push('');
  return L.join('\n');
}

module.exports = {
  fmtTime, fmtDuration, normalizeTranscript, extractiveSummary, llmSummary,
  llmChat, llmEndpoint, composeNote, renderNoteTxt, splitSentences, topKeywords, tryParseJson,
  buildRecon, reconToText,
};
