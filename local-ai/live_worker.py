# -*- coding: utf-8 -*-
"""live_worker.py —— 常驻本地的实时 AI 工作进程（JSON Lines 协议，按行读请求、按行写结果）。

请求（stdin，每行一个 JSON）：
  {"id":"1","type":"ocr","file":"C:/.../001_8s.jpg"}
  {"id":"2","type":"asr","pcm":"<base64 of int16 LE mono 16k>"}
响应（stdout，每行一个 JSON）：
  {"id":"1","ok":true,"type":"ocr","text":"...","lines":4}
  {"id":"2","ok":true,"type":"asr","segments":[{"start":0.1,"end":2.3,"text":"..."}]}
  {"id":"...","ok":false,"error":"..."}

模型只在第一次用到时加载，之后常驻内存，避免每个片段都重新启动 Python / 加载模型。
"""
import sys
import os
import json
import time
import base64
import warnings

warnings.filterwarnings("ignore")
os.environ.setdefault("OMP_NUM_THREADS", "4")

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.path.join(HERE, "models", "sense-voice")
MODEL = os.path.join(MODEL_DIR, "model.int8.onnx")
TOKENS = os.path.join(MODEL_DIR, "tokens.txt")
VAD_MODEL = os.path.join(HERE, "models", "silero_vad.onnx")
SR = 16000

_ocr_engine = None
_asr_rec = None


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def get_ocr():
    global _ocr_engine
    if _ocr_engine is None:
        from rapidocr_onnxruntime import RapidOCR
        _ocr_engine = RapidOCR()
    return _ocr_engine


def get_rec():
    global _asr_rec
    if _asr_rec is None:
        import sherpa_onnx
        _asr_rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=MODEL, tokens=TOKENS,
            num_threads=max(2, min(8, os.cpu_count() or 4)),
            use_itn=True, language="auto", debug=False, provider="cpu")
    return _asr_rec


def clean_lines(result):
    items = []
    for r in result or []:
        try:
            box, text, score = r[0], r[1], float(r[2])
        except Exception:
            continue
        t = str(text or "").strip()
        if not t or score < 0.45:
            continue
        ys = [p[1] for p in box]
        xs = [p[0] for p in box]
        items.append((min(ys), min(xs), t))
    items.sort(key=lambda x: (round(x[0] / 14.0), x[1]))
    lines = []
    for _, _, t in items:
        if lines and (t == lines[-1] or (len(t) <= 2 and t in lines[-1])):
            continue
        lines.append(t)
    return lines


def do_ocr(req):
    path = req.get("file") or ""
    if not os.path.exists(path):
        return {"ok": False, "error": "file not found"}
    eng = get_ocr()
    res, _ = eng(path)
    lines = clean_lines(res)
    text = "\n".join(lines)[:1500]
    return {"ok": True, "type": "ocr", "text": text, "lines": len(lines)}


def do_asr(req):
    import numpy as np
    raw = base64.b64decode(req.get("pcm") or "")
    pcm = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    dur = len(pcm) / float(SR)
    if dur < 0.2:
        return {"ok": True, "type": "asr", "segments": []}

    rec = get_rec()
    segs = []
    # 短片段先用 VAD 切分（得到分段时间），切不出就整段识别
    try:
        import sherpa_onnx
        cfg = sherpa_onnx.VadModelConfig()
        cfg.silero_vad.model = VAD_MODEL
        cfg.silero_vad.threshold = 0.5
        cfg.silero_vad.min_silence_duration = 0.3
        cfg.silero_vad.min_speech_duration = 0.2
        cfg.silero_vad.max_speech_duration = 25
        cfg.sample_rate = SR
        cfg.num_threads = 2
        cfg.provider = "cpu"
        vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=60)
        window = 512
        n = len(pcm)
        for i in range(0, n, window):
            chunk = pcm[i:i + window]
            if len(chunk) < window:
                chunk = np.pad(chunk, (0, window - len(chunk)))
            vad.accept_waveform(chunk)
            while not vad.empty():
                s = vad.front
                segs.append((int(s.start), np.array(s.samples, dtype=np.float32)))
                vad.pop()
        try:
            vad.flush()
            while not vad.empty():
                s = vad.front
                segs.append((int(s.start), np.array(s.samples, dtype=np.float32)))
                vad.pop()
        except Exception:
            pass
    except Exception as e:
        log("[live] vad failed:", e)
        segs = []

    if not segs:
        segs = [(0, pcm)]

    out = []
    for start, samples in segs:
        if len(samples) < int(0.12 * SR):
            continue
        try:
            stream = rec.create_stream()
            stream.accept_waveform(SR, samples)
            rec.decode_stream(stream)
            text = (stream.result.text or "").strip()
        except Exception as e:
            log("[live] decode failed:", e)
            continue
        if not text:
            continue
        s0 = start / float(SR)
        s1 = s0 + len(samples) / float(SR)
        out.append({"start": round(s0, 2), "end": round(s1, 2), "text": text})
    return {"ok": True, "type": "asr", "segments": out}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            typ = req.get("type")
            t0 = time.time()
            if typ == "ocr":
                res = do_ocr(req)
            elif typ == "asr":
                res = do_asr(req)
            elif typ == "ping":
                res = {"ok": True, "type": "ping"}
            else:
                res = {"ok": False, "error": "unknown type"}
            res["id"] = rid
            res["elapsed"] = round(time.time() - t0, 2)
        except Exception as e:
            res = {"id": rid, "ok": False, "error": str(e)[:300]}
        try:
            sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception:
            pass


if __name__ == "__main__":
    main()
