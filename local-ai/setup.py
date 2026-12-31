# -*- coding: utf-8 -*-
"""setup.py —— 一键准备 WB 学习浏览器的本地 AI 环境（Windows / Python 3.10+）。

用法（在 wb-browser 目录下）：
    python local-ai/setup.py

做三件事：
1. 在 local-ai/venv 创建独立 Python 环境并安装 requirements.txt；
2. 下载 SenseVoice-Small int8 模型、tokens.txt、Silero VAD 到 local-ai/models/；
3. 自检能否正常 import 依赖。
已存在的文件会自动跳过，可重复执行。
"""
import os
import sys
import subprocess
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
VENV = os.path.join(HERE, "venv")
VENV_PY = os.path.join(VENV, "Scripts", "python.exe")
MODELS = os.path.join(HERE, "models")
SENSE_DIR = os.path.join(MODELS, "sense-voice")
SENSE_MODEL = os.path.join(SENSE_DIR, "model.int8.onnx")
TOKENS = os.path.join(SENSE_DIR, "tokens.txt")
VAD = os.path.join(MODELS, "silero_vad.onnx")

FILES = [
    ("SenseVoice int8 模型", SENSE_MODEL, 239233841,
     "https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master/model.int8.onnx"),
    ("tokens.txt", TOKENS, 315894,
     "https://www.modelscope.cn/models/Mr7Cat/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/master/tokens.txt"),
    ("Silero VAD", VAD, 2327524,
     "https://www.modelscope.cn/models/pengzhendong/silero-vad/resolve/master/silero_vad.onnx"),
]
MIRROR = "https://pypi.tuna.tsinghua.edu.cn/simple"


def run(args, **kw):
    print(">>>", " ".join(args), flush=True)
    subprocess.check_call(args, **kw)


def make_venv():
    if not os.path.exists(VENV_PY):
        print("[1/3] 创建 Python 虚拟环境 local-ai/venv ...")
        run([sys.executable, "-m", "venv", VENV])
    else:
        print("[1/3] 已存在 local-ai/venv，跳过创建")
    print("[1/3] 安装依赖（sherpa-onnx / rapidocr / av / jieba ...）")
    req = os.path.join(HERE, "requirements.txt")
    run([VENV_PY, "-m", "pip", "install", "-q", "-i", MIRROR, "-r", req])


def download(name, path, size, url):
    if os.path.exists(path) and os.path.getsize(path) >= size:
        print("  - %s 已存在（%.1f MB），跳过" % (name, os.path.getsize(path) / 1048576))
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    print("  - 下载 %s（约 %.0f MB）..." % (name, size / 1048576), flush=True)
    tmp = path + ".part"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "wb") as f:
        total = int(r.headers.get("Content-Length") or 0)
        got = 0
        last = 0
        while True:
            chunk = r.read(262144)
            if not chunk:
                break
            f.write(chunk)
            got += len(chunk)
            if got - last >= 8 * 1048576:
                last = got
                pct = (" %d%%" % (got * 100 / total)) if total else ""
                print("      %.1f MB%s" % (got / 1048576, pct), flush=True)
    if total and got != total:
        os.remove(tmp)
        raise RuntimeError("下载不完整：%s（%d/%d 字节），请重试" % (name, got, total))
    os.replace(tmp, path)
    print("     完成（%.1f MB）" % (os.path.getsize(path) / 1048576), flush=True)


def check():
    print("[3/3] 自检 ...")
    code = "import sherpa_onnx, onnxruntime, av, jieba, numpy, PIL; import rapidocr_onnxruntime; print('  deps OK', sherpa_onnx.__version__ if hasattr(sherpa_onnx,'__version__') else '')"
    run([VENV_PY, "-c", code])
    for name, path, _, _ in FILES:
        if not os.path.exists(path):
            raise RuntimeError("缺少模型文件：" + path)
    print("  models OK")


def main():
    print("WB 学习浏览器 · 本地 AI 环境准备")
    print("目标目录：", HERE)
    make_venv()
    print("[2/3] 下载模型（ModelScope）...")
    for name, path, size, url in FILES:
        download(name, path, size, url)
    check()
    print("\n全部就绪！现在可以运行浏览器：npm start 或双击 启动-WB学习浏览器.bat")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("\n[失败] %s" % e, file=sys.stderr)
        print("可重试：python local-ai/setup.py；或参考 local-ai/README.md 手动准备。", file=sys.stderr)
        sys.exit(1)
