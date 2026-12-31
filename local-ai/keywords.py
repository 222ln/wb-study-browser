# -*- coding: utf-8 -*-
"""keywords.py —— 本地中文分词 + TF-IDF 关键词提取（jieba），用于无大模型时的提取式摘要。

用法：python keywords.py < text.txt（stdin 传文本，UTF-8）
输出：[{"term": "变量", "weight": 0.68}, ...]
"""
import sys
import os
import json
import warnings

warnings.filterwarnings("ignore")


def main():
    try:
        data = sys.stdin.buffer.read().decode("utf-8", "ignore")
    except Exception:
        data = ""
    data = (data or "").strip()
    if not data:
        print(json.dumps([], ensure_ascii=False))
        return 0
    import logging
    logging.getLogger("jieba").setLevel(logging.ERROR)
    import jieba
    import jieba.analyse
    jieba.setLogLevel(logging.ERROR)
    try:
        tags = jieba.analyse.extract_tags(data, topK=18, withWeight=True)
    except Exception:
        tags = jieba.analyse.extract_tags(data, topK=18, withWeight=True)
    out = []
    for term, weight in tags:
        t = str(term or "").strip()
        if len(t) < 2 and not t.isascii():
            continue
        if t.isdigit():
            continue
        out.append({"term": t, "weight": round(float(weight), 4)})
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)
