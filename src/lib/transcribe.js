// lib/transcribe.js —— 语音转写：把录下来的音频交给 OpenAI 兼容的 /audio/transcriptions 接口
const fs = require('fs');
const path = require('path');

function asrEndpoint(baseUrl) {
  let b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!b) return '';
  if (!/\/v\d+$/.test(b)) b += '/v1';
  return b + '/audio/transcriptions';
}

async function transcribeFile(cfg, filePath) {
  const { baseUrl, apiKey, model } = cfg.asr || {};
  if (!baseUrl || !apiKey) throw new Error('未配置语音转写服务（设置 → 语音转写）');
  if (!fs.existsSync(filePath)) throw new Error('录音文件不存在：' + filePath);
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  const name = path.basename(filePath);
  form.append('file', new Blob([buf], { type: 'audio/webm' }), name);
  form.append('model', model || 'whisper-1');
  form.append('language', 'zh');
  form.append('response_format', 'json');
  const res = await fetch(asrEndpoint(baseUrl), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey },
    body: form,
    signal: AbortSignal.timeout(600000),
  });
  const txt = await res.text();
  if (!res.ok) throw new Error(`转写接口 ${res.status}：${txt.slice(0, 300)}`);
  let j = null;
  try { j = JSON.parse(txt); } catch (_) {}
  const out = (j && (j.text || j.transcript)) || '';
  if (!out) throw new Error('转写接口未返回文本');
  return String(out).trim();
}

module.exports = { transcribeFile, asrEndpoint };
