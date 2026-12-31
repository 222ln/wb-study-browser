// lib/extract.js
// 这个函数会被 toString() 后丢进网页的"主世界"执行（webContents.executeJavaScript），
// 因此函数体内不能引用任何外部变量，所有辅助函数都写在内部。
// 它的任务：尽量不靠录音，直接拿页面上"现成"的文字（字幕 / 章节 / 简介）。
async function extractInPage() {
  const out = {
    ok: false, platform: 'generic', title: '', desc: '', author: '', duration: 0,
    chapters: [], transcript: '', transcriptKind: 'none', transcriptSource: '', note: '',
  };
  const clean = (s) => String(s == null ? '' : s).replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
  const fetchText = async (url, ms) => {
    const r = await fetch(url, { credentials: 'include', signal: timeout(ms || 15000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  };
  const meta = (p) => { const m = document.querySelector('meta[property="' + p + '"],meta[name="' + p + '"]'); return m ? (m.content || '') : ''; };
  const host = location.hostname;

  // ---------- 0. 公共信息 ----------
  out.title = clean(meta('og:title') || document.title || '');
  out.desc = clean(meta('og:description') || meta('description') || '');
  out.author = clean(meta('author') || meta('og:site_name') || '');
  try {
    const m = document.querySelector('video');
    if (m && isFinite(m.duration)) out.duration = Math.round(m.duration);
  } catch (_) {}

  // ---------- 1. <track> 字幕（通用，最高优先级） ----------
  try {
    const vids = Array.from(document.querySelectorAll('video'));
    const texts = [];
    for (const v of vids) {
      const tracks = v.textTracks || [];
      for (let i = 0; i < tracks.length; i++) {
        const tt = tracks[i];
        const cues = tt.cues;
        if (cues && cues.length) {
          for (let j = 0; j < cues.length; j++) texts.push(String(cues[j].text || '').replace(/<[^>]+>/g, ''));
        }
      }
    }
    if (texts.length > 3) {
      out.transcript = clean(texts.join('\n'));
      out.transcriptKind = 'tracks';
      out.transcriptSource = '页面 <track> 字幕';
    }
  } catch (_) {}

  // ---------- 2. B 站 ----------
  const isBili = /(^|\.)bilibili\.com$/i.test(host) || /^(b23\.tv)$/i.test(host);
  if (isBili) {
    out.platform = 'bilibili';
    try {
      const st = window.__INITIAL_STATE__ || {};
      const vd = (st.videoData) || (st.videoInfo && st.videoInfo.videoData) || {};
      const bvid = vd.bvid || (location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/) || [])[1] || st.bvid || '';
      const aid = vd.aid || st.aid || 0;
      const cid = vd.cid || st.cid || (st.videoInfo && st.videoInfo.cid) || 0;
      if (vd.title) out.title = clean(vd.title);
      if (vd.desc) out.desc = clean(vd.desc).slice(0, 1200);
      if (vd.owner && vd.owner.name) out.author = clean(vd.owner.name);
      if (vd.duration) out.duration = Number(vd.duration) || out.duration;
      if (Array.isArray(vd.pages) && vd.pages.length > 1) {
        out.chapters = vd.pages.map((p, i) => ({ t: Math.round(Number(p.duration) || 0), title: 'P' + (i + 1) + ' ' + clean(p.part || '') }));
      }
      if (cid && (bvid || aid)) {
        const q = bvid ? ('bvid=' + encodeURIComponent(bvid)) : ('aid=' + aid);
        const api = 'https://api.bilibili.com/x/player/v2?' + q + '&cid=' + cid;
        const j = JSON.parse(await fetchText(api, 12000));
        const subs = (j && j.data && j.data.subtitle && j.data.subtitle.subtitles) || [];
        out.note = 'B站字幕数量=' + subs.length;
        if (subs.length && !out.transcript) {
          // 优先中文（含 AI 字幕 lan=ai-zh）
          const pick = subs.find((s) => /zh|ai-zh/i.test(s.lan || '')) || subs[0];
          let u = pick.subtitle_url || '';
          if (u.startsWith('//')) u = 'https:' + u;
          if (u) {
            try {
              const sj = JSON.parse(await fetchText(u, 15000));
              const lines = (sj.body || []).map((b) => clean(b.content || '')).filter(Boolean);
              if (lines.length > 2) {
                out.transcript = clean(lines.join('\n'));
                out.transcriptKind = 'subtitles';
                out.transcriptSource = 'B站字幕（' + (pick.lan_doc || pick.lan || '') + (pick.type === 1 ? ' · AI 生成' : '') + '）';
                // 用字幕里的大间隔粗切章节（每 ~4 分钟或间隔 > 6s 且当前段够长）
                const segs = []; let cur = []; let curStart = 0; let lastT = 0;
                for (const b of sj.body || []) {
                  const t = Number(b.from) || 0; const txt = clean(b.content || '');
                  if (!txt) continue;
                  if (cur.length === 0) curStart = t;
                  if (cur.length && (t - lastT > 8) && cur.length >= 5) {
                    segs.push({ t: Math.round(curStart), title: cur.slice(0, 1)[0].slice(0, 30) });
                    cur = []; curStart = t;
                  }
                  cur.push(txt); lastT = t;
                }
                if (cur.length) segs.push({ t: Math.round(curStart), title: cur.slice(0, 1)[0].slice(0, 30) });
                if (segs.length > 1 && segs.length <= 40 && !out.chapters.length) out.chapters = segs;
              }
            } catch (e) {
              out.subtitleUrl = u; // 让主进程用无 CORS 限制的方式再试一次
            }
          }
        }
      }
    } catch (e) { out.note = 'B站提取异常: ' + (e && e.message || e); }
  }

  // ---------- 3. YouTube ----------
  if (/(^|\.)youtube\.com$/i.test(host) || /(^|\.)youtu\.be$/i.test(host)) {
    out.platform = 'youtube';
    try {
      let pr = null;
      try { const mp = document.querySelector('#movie_player'); if (mp && typeof mp.getPlayerResponse === 'function') pr = mp.getPlayerResponse(); } catch (_) {}
      if (!pr) pr = window.ytInitialPlayerResponse || null;
      if (pr) {
        const vd = pr.videoDetails || {};
        if (vd.title) out.title = clean(vd.title);
        if (vd.shortDescription) out.desc = clean(vd.shortDescription).slice(0, 1500);
        if (vd.author) out.author = clean(vd.author);
        if (vd.lengthSeconds) out.duration = Number(vd.lengthSeconds) || out.duration;
        const tracks = (((pr.captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks) || [];
        if (tracks.length && !out.transcript) {
          const pick = tracks.find((t) => /zh/i.test(t.languageCode || '')) || tracks.find((t) => /^en/i.test(t.languageCode || '')) || tracks[0];
          const base = pick.baseUrl || '';
          if (base) {
            try {
              const u = base + (base.includes('fmt=') ? '' : '&fmt=json3');
              const j = JSON.parse(await fetchText(u, 15000));
              const lines = [];
              for (const ev of (j.events || [])) {
                if (!ev.segs) continue;
                const t = ev.segs.map((s) => s.utf8 || '').join('').replace(/\n+/g, ' ').trim();
                if (t) lines.push(t);
              }
              if (lines.length > 2) {
                out.transcript = clean(lines.join('\n'));
                out.transcriptKind = 'subtitles';
                out.transcriptSource = 'YouTube 字幕（' + (pick.languageCode || '') + (pick.kind === 'asr' ? ' · 自动生成' : '') + '）';
              }
            } catch (e) { out.subtitleUrl = base; }
          }
        }
        // 章节（从 ytInitialData 深度查找 chapterRenderer）
        try {
          const data = window.ytInitialData;
          const found = [];
          const walk = (o, depth) => {
            if (!o || depth > 14 || found.length > 60) return;
            if (Array.isArray(o)) { o.forEach((x) => walk(x, depth + 1)); return; }
            if (typeof o !== 'object') return;
            if (o.chapterRenderer) {
              const c = o.chapterRenderer;
              const title = (c.title && (c.title.simpleText || (c.title.runs && c.title.runs.map((r) => r.text).join('')))) || '';
              const ms = c.timeRangeStartMillis || 0;
              if (title) found.push({ t: Math.round(ms / 1000), title: clean(title) });
            }
            for (const k in o) walk(o[k], depth + 1);
          };
          walk(data, 0);
          if (found.length) out.chapters = found.map((c) => ({ t: c.t, title: c.title.slice(0, 80) }));
        } catch (_) {}
      }
    } catch (e) { out.note = 'YouTube 提取异常: ' + (e && e.message || e); }
  }

  // ---------- 4. 通用兜底：页面里的字幕/文稿类 DOM 文本 ----------
  if (!out.transcript) {
    try {
      const sel = '[class*="subtitle" i],[class*="caption" i],[class*="transcript" i],[id*="subtitle" i],[id*="transcript" i],[class*="cue" i]';
      const seen = new Set(); const parts = [];
      document.querySelectorAll(sel).forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 10) return;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        if (el.querySelector(sel)) return; // 只取最内层
        const t = clean(el.innerText || '');
        if (t.length < 4 || t.length > 600 || seen.has(t)) return;
        seen.add(t); parts.push(t);
      });
      const joined = clean(parts.join('\n'));
      if (joined.length > 120) {
        out.transcript = joined.slice(0, 60000);
        out.transcriptKind = 'dom';
        out.transcriptSource = '页面字幕层文本';
      }
    } catch (_) {}
  }

  out.ok = true;
  return out;
}

module.exports = { extractInPage };
