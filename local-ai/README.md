# 本地 AI 组件（离线语音识别 + 画面文字识别 + 中文分词）

`local-ai/` 让 WB 学习浏览器**不填任何 API Key、不联网**也能“听懂、看懂”视频：

| 文件 | 作用 | 模型 / 依赖 |
| --- | --- | --- |
| `asr.py` | 整段录音 → 逐字稿（带时间段） | SenseVoice-Small int8 + Silero VAD（sherpa-onnx） |
| `live_worker.py` | 常驻进程：实时画面 OCR / 每 6 秒语音片段转写（JSON Lines 协议） | RapidOCR + SenseVoice |
| `ocr.py` | 批量画面文字识别 | RapidOCR（PP-OCRv4 onnx） |
| `keywords.py` | 无大模型时的中文关键词（TF-IDF） | jieba |

## 首次准备（从源码运行时）

仓库里**不包含** 约 500 MB 的模型与 Python 运行环境（GitHub 单文件限制 100 MB），拉下代码后执行一次：

```bat
cd wb-browser
python local-ai\setup.py
```

脚本会：

1. 在 `local-ai\venv` 创建独立 Python 环境并安装 `requirements.txt`；
2. 下载 SenseVoice int8 模型（约 239 MB）与 Silero VAD（约 2.3 MB）到 `local-ai\models\`。

模型来源（ModelScope，国内可直连）：

- `https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master/model.int8.onnx`
- `https://www.modelscope.cn/models/Mr7Cat/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/master/tokens.txt`
- `https://www.modelscope.cn/models/pengzhendong/silero-vad/resolve/master/silero_vad.onnx`

目录结构应为：

```
local-ai/
├─ asr.py / ocr.py / keywords.py / live_worker.py
├─ models/
│  ├─ sense-voice/model.int8.onnx   (239 MB)
│  ├─ sense-voice/tokens.txt
│  └─ silero_vad.onnx               (2.3 MB)
└─ venv/                             (Python 3.13 + 依赖)
```

若 `local-ai` 准备不完整：浏览器仍可正常浏览，语音/画面识别会降级为“填云端 Key 才可用”。

## 性能与说明

- 36 秒中文课程音频：本地转写约 2 秒；1 小时课程约 1～3 分钟（CPU）。
- 支持中文普通话、英文、粤语、日语、韩语；英文术语偶有误差，以字幕/课件为准。
- 模型与工具均为 Apache-2.0 / MIT 等开源许可，版权归各自作者所有。
