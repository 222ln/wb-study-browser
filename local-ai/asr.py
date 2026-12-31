# -*- coding: utf-8 -*-
"""asr.py —— 本地语音识别（SenseVoice-Small int8 + Silero VAD），不联网、不需要 API Key。

用法：python asr.py <audio-or-video-file>
输出（stdout，UTF-8 JSON）：
  {"ok": true, "text": "整段文本", "segments": [{"start": 0.5, "end": 3.2, "text": "..."}], "duration": 123.4}
失败时：{"ok": false, "error": "..."}

支持 webm/opus（浏览器录音）、mp4、wav、mp3 等（由 PyAV 解码，不依赖系统 ffmpeg）。
"""
import sys
import os
import json
import time
import warnings

warnings.filterwarnings("ignore")
os.environ.setdefault("OMP_NUM_THREADS", "4")

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.path.join(HERE, "models", "sense-voice")
MODEL = os.path.join(MODEL_DIR, "model.int8.onnx")
TOKENS = os.path.join(MODEL_DIR, "tokens.txt")
VAD_MODEL = os.path.join(HERE, "models", "silero_vad.onnx")
SR = 16000


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def decode_audio(path, sr=SR):
    """任意音视频文件 → 单声道 16k float32 PCM。"""
    import av
    import numpy as np

    container = av.open(path)
    if not container.streams.audio:
        raise RuntimeError("文件里没有音频流")
    stream = container.streams.audio[0]
    try:
        stream.thread_type = "AUTO"
    except Exception:
        pass
    resampler = av.audio.resampler.AudioResampler(format="s16", layout="mono", rate=sr)
    chunks = []
    for frame in container.decode(stream):
        try:
            frames = resampler.resample(frame)
        except Exception:
            frames = []
        for rf in frames:
            arr = rf.to_ndarray()
            chunks.append(arr.reshape(-1))
    try:
        for rf in resampler.resample(None) or []:
            chunks.append(rf.to_ndarray().reshape(-1))
    except Exception:
        pass
    container.close()
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    pcm = np.concatenate(chunks).astype(np.float32) / 32768.0
    return np.clip(pcm, -1.0, 1.0)


def build_vad():
    """优先用 sherpa-onnx 的 VAD；模型不兼容时退回直接 onnxruntime 推理。"""
    import sherpa_onnx
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = VAD_MODEL
    cfg.silero_vad.threshold = 0.5
    cfg.silero_vad.min_silence_duration = 0.35
    cfg.silero_vad.min_speech_duration = 0.25
    cfg.silero_vad.max_speech_duration = 25
    cfg.sample_rate = SR
    cfg.num_threads = 2
    cfg.provider = "cpu"
    vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=600)
    return vad


def vad_segments(pcm):
    """返回 [(start_sample, samples_float32), ...]"""
    import numpy as np
    import sherpa_onnx

    vad = build_vad()
    window = vad.config.silero_vad.window_size if hasattr(vad, "config") else 512
    segs = []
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
    return segs


def make_recognizer():
    import sherpa_onnx
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=MODEL,
        tokens=TOKENS,
        num_threads=max(2, min(8, os.cpu_count() or 4)),
        use_itn=True,
        language="auto",
        debug=False,
        provider="cpu",
    )


def main():
    t0 = time.time()
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "用法: python asr.py <audio-file>"}, ensure_ascii=False))
        return 2
    path = sys.argv[1]
    for p in (MODEL, TOKENS, VAD_MODEL):
        if not os.path.exists(p):
            print(json.dumps({"ok": False, "error": "缺少本地模型文件：" + os.path.basename(p)}, ensure_ascii=False))
            return 3
    try:
        pcm = decode_audio(path)
    except Exception as e:
        print(json.dumps({"ok": False, "error": "音频解码失败：%s" % e}, ensure_ascii=False))
        return 4
    dur = len(pcm) / float(SR)
    if dur < 0.2:
        print(json.dumps({"ok": False, "error": "音频太短或为空"}, ensure_ascii=False))
        return 5
    log("[asr] decoded %.1fs audio in %.1fs" % (dur, time.time() - t0))

    try:
        segs = vad_segments(pcm)
    except Exception as e:
        log("[asr] VAD failed (%s), fallback to fixed chunks" % e)
        # 兜底：按 20 秒静音无关切块
        import numpy as np
        segs = []
        step = 20 * SR
        for i in range(0, len(pcm), step):
            segs.append((i, pcm[i:i + step]))
    log("[asr] %d speech segments, vad %.1fs" % (len(segs), time.time() - t0))

    try:
        rec = make_recognizer()
    except Exception as e:
        print(json.dumps({"ok": False, "error": "语音模型加载失败：%s" % e}, ensure_ascii=False))
        return 6

    out = []
    for k, (start, samples) in enumerate(segs):
        if len(samples) < int(0.15 * SR):
            continue
        try:
            stream = rec.create_stream()
            stream.accept_waveform(SR, samples)
            rec.decode_stream(stream)
            text = (stream.result.text or "").strip()
        except Exception as e:
            log("[asr] segment %d failed: %s" % (k, e))
            continue
        if not text:
            continue
        end = start / float(SR) + len(samples) / float(SR)
        out.append({"start": round(start / float(SR), 2), "end": round(end, 2), "text": text})
        if (k + 1) % 20 == 0:
            log("[asr] %d/%d segments, %.1fs elapsed" % (k + 1, len(segs), time.time() - t0))

    # 合并：相邻且时间间隔很小的片段并成一行（SenseVoice 自带标点，直接拼接）
    merged = []
    for seg in out:
        if merged and seg["start"] - merged[-1]["end"] < 0.6 and len(merged[-1]["text"]) < 120:
            merged[-1]["text"] += seg["text"]
            merged[-1]["end"] = seg["end"]
        else:
            merged.append(dict(seg))

    full = "\n".join(m["text"] for m in merged).strip()
    res = {"ok": True, "text": full, "segments": merged, "duration": round(dur, 1), "elapsed": round(time.time() - t0, 1)}
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # 顶层兜底，保证 stdout 一定是 JSON
        print(json.dumps({"ok": False, "error": "未预期错误：%s" % e}, ensure_ascii=False))
        sys.exit(1)
