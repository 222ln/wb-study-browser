# -*- coding: utf-8 -*-
"""ocr.py —— 本地画面文字识别（RapidOCR / PP-OCRv4 onnx），不联网、不需要 API Key。

用法：echo '["a.jpg","b.jpg"]' | python ocr.py      （stdin 传图片路径 JSON 数组）
输出（stdout，UTF-8 JSON）：
  [{"file": "a.jpg", "ok": true, "text": "识别到的文字，按行", "lines": 3}, ...]
"""
import sys
import os
import json
import time
import warnings

warnings.filterwarnings("ignore")
os.environ.setdefault("OMP_NUM_THREADS", "4")

HERE = os.path.dirname(os.path.abspath(__file__))


def clean_lines(result):
    """result: [[box, text, score], ...] → 去重后的行列表（保持阅读顺序）。"""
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
    # 大致按行排序：y 坐标相近的视为同一行，再按 x 排
    items.sort(key=lambda x: (round(x[0] / 14.0), x[1]))
    lines = []
    for _, _, t in items:
        if lines and (t == lines[-1] or (len(t) <= 2 and t in lines[-1])):
            continue
        lines.append(t)
    return lines


def main():
    t0 = time.time()
    raw = ""
    if len(sys.argv) > 1:
        paths = sys.argv[1:]
    else:
        try:
            raw = sys.stdin.read()
        except Exception:
            raw = ""
        try:
            paths = json.loads(raw) if raw.strip() else []
        except Exception:
            paths = [x.strip() for x in raw.splitlines() if x.strip()]

    if not paths:
        print(json.dumps([], ensure_ascii=False))
        return 0

    try:
        from rapidocr_onnxruntime import RapidOCR
        engine = RapidOCR()
    except Exception as e:
        print(json.dumps({"ok": False, "error": "OCR 引擎加载失败：%s" % e}, ensure_ascii=False))
        return 2

    out = []
    for i, p in enumerate(paths):
        rec = {"file": p, "ok": False, "text": "", "lines": 0}
        try:
            if not os.path.exists(p):
                rec["error"] = "not-found"
            else:
                res, _ = engine(p)
                lines = clean_lines(res)
                txt = "\n".join(lines)[:1500]
                rec.update({"ok": True, "text": txt, "lines": len(lines)})
        except Exception as e:
            rec["error"] = str(e)[:200]
        out.append(rec)
        if (i + 1) % 10 == 0:
            print("[ocr] %d/%d, %.1fs" % (i + 1, len(paths), time.time() - t0), file=sys.stderr, flush=True)

    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print(json.dumps({"ok": False, "error": "未预期错误：%s" % e}, ensure_ascii=False))
        sys.exit(1)
