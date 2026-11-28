# Zotero 双语对照阅读器 (Bilingual Reader)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zotero](https://img.shields.io/badge/Zotero-7%20~%2010-red.svg)](https://www.zotero.org/)
[![Release](https://img.shields.io/github/v/release/su15289963779-cmd/zotero-bilingual-reader)](https://github.com/su15289963779-cmd/zotero-bilingual-reader/releases)

在 **Zotero** 原生 PDF 阅读器内实现「左英文原文 + 右中文译文」分屏对照阅读的免费开源插件，支持 **「连贯译文（智能合并跨栏/跨页断句）」** 与 **「原版式保留 PDF」** 双模式切换，底层由 [PyMuPDF](https://github.com/pymupdf/PyMuPDF) 与 [pdf2zh_next](https://github.com/PDFMathTranslate/PDFMathTranslate-next) / [BabelDOC](https://github.com/funstory-ai/BabelDOC) 驱动。

## 核心特性

- **双模式一键切换**：
  - **连贯译文模式（默认推荐）**：自动还原双栏阅读顺序，跳过页眉/页脚并将**跨栏、跨页被劈断的英文长句自动合并成完整句子后再整段翻译**（标注 `跨页连贯 P1→P2`），并支持 **多段批量合并请求 + 流式边翻边看**（约 5 秒首屏出字，后台自动续译全文）。
  - **原版式 PDF 模式**：调用 `BabelDOC` 1:1 保留原始双栏、数学公式、表格与插图排版。
- **零成本复用划词翻译接口**：在 Zotero 设置中支持 **「一键导入 Translate for Zotero 接口」**，可零成本直接复用您在划词翻译中已配置的免费/自定义大模型接口；也可直接使用 `Bing / Google / SiliconFlow` 免费引擎或本地 `Ollama`。
- **原生生态零冲突**：保留 Zotero 原生左侧阅读器，划词翻译（如 Translate for Zotero）、高亮与批注笔记继续正常使用。
- **双向同步滚动**：左右（或上下）视图在两种模式下均按页码与位置实时双向联动，支持拖拽分屏比例、缩放/字号调节与独立标签页打开。
- **纯静默后台调用**：直接通过 Zotero 子进程静默运行，无需额外启动命令行黑框或本地服务器。

---

## 快速安装（两步即可）

### 第 1 步：安装本地翻译与排版引擎 (`pdf2zh_next`)

- **Windows**：
  下载并双击运行仓库中的 [`scripts/install-engine.bat`](scripts/install-engine.bat)（自动安装 `uv`、`Python 3.12` 与 `pdf2zh_next`），或在 PowerShell 中依次运行：
  ```powershell
  powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
  uv tool install --python 3.12 pdf2zh-next
  ```
- **macOS / Linux**：
  在终端运行：
  ```bash
  curl -LsSf https://astral.sh/uv/install.sh | sh
  uv tool install --python 3.12 pdf2zh-next
  ```

安装完成后插件会自动识别 `~/.local/bin/pdf2zh_next`（Windows 为 `%USERPROFILE%\.local\bin\pdf2zh_next.exe`），无需手动配置路径。

### 第 2 步：安装 Zotero 插件（支持 Zotero 7 ~ 10）

1. 前往 [Releases 页面](https://github.com/su15289963779-cmd/zotero-bilingual-reader/releases) 下载最新版的 `zotero-bilingual-reader.xpi`。
2. 打开 Zotero → **工具 → 插件** → 点击右上角齿轮图标 → **Install Plugin From File...** → 选中 `.xpi` 文件即可。

---

## 使用说明

1. 在 Zotero 中打开任意一篇英文 PDF，点击阅读器工具栏右侧的 **「双语对照」** 按钮即可开启分屏。
2. 右侧工具栏顶部可随时切换 **「连贯译文」**（不断句、高可读性）或 **「原版式」**（保留原 PDF 公式表格），并支持调整字号/缩放、显示或隐藏每段英文原文。
3. 如已在 `Translate for Zotero` 中配置好大模型翻译服务，推荐进入 **Zotero 设置 → 双语对照阅读器**，点击 **「一键导入 Translate for Zotero 接口」**，然后回到论文点击 **「重译」**，即可免费获得高质量学术连贯译文。

### 支持的翻译引擎（Zotero 设置 → 双语对照阅读器）

| 引擎 | 类型 | 说明 |
| --- | --- | --- |
| **一键导入 Translate for Zotero** | 复用已有免费/自定义大模型 | 1 秒同步 `customGPT3` 接口与模型，零重复配置 |
| **Bing 免费**（默认） | 免费无需配置 | 速度快、稳定，连贯模式下可自动处理长句分段 |
| **Google 免费** | 免费无需配置 | 适合有稳定网络环境的用户 |
| **SiliconFlow 免费** | 免费无需配置 | 免费公共代理，高峰期可能触发 429 限流排队 |
| **DeepSeek / Gemini / OpenAI / 兼容接口** | 自填 API Key | 学术长难句与术语翻译质量最佳 |
| **Ollama 本地模型** | 本地离线 | 隐私保护，适合本地有 NVIDIA GPU 的电脑（如 RTX 4060 运行 `qwen2.5:7b`） |

---

## 本地构建

```bash
node --check bootstrap.js
node --check content/main.js
python -m py_compile content/reflow_helper.py
python build.py
```

构建产物将生成于 `dist/zotero-bilingual-reader.xpi`。

## 致谢

- [PDFMathTranslate-next (pdf2zh_next)](https://github.com/PDFMathTranslate/PDFMathTranslate-next)
- [BabelDOC](https://github.com/funstory-ai/BabelDOC)
- [PyMuPDF](https://github.com/pymupdf/PyMuPDF)

## License

[MIT License](LICENSE)
