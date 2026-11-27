# Zotero 双语对照阅读器 (Bilingual Reader)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zotero](https://img.shields.io/badge/Zotero-7%20~%2010-red.svg)](https://www.zotero.org/)
[![Release](https://img.shields.io/github/v/release/su15289963779-cmd/zotero-bilingual-reader)](https://github.com/su15289963779-cmd/zotero-bilingual-reader/releases)

在 **Zotero** 原生 PDF 阅读器内实现「左英文原文 + 右保留排版中文译文」分屏对照阅读的免费开源插件，底层由 [pdf2zh_next](https://github.com/PDFMathTranslate/PDFMathTranslate-next) / [BabelDOC](https://github.com/funstory-ai/BabelDOC) 驱动。

## 核心特性

- **保留学术排版**：完整保留双栏结构、数学公式、表格与插图位置，告别纯文本乱码或错位。
- **原生生态零冲突**：保留 Zotero 原生左侧阅读器，划词翻译（如 Translate for Zotero）、高亮与批注笔记继续正常使用。
- **双向同步滚动**：左右（或上下）视图按页码与页内比例实时双向联动，支持拖拽分屏比例与独立标签页打开。
- **纯静默后台调用**：直接通过 Zotero 子进程静默拉起本地 `pdf2zh_next`，无需额外启动命令行黑框或本地服务器。
- **实时进度与限流提示**：支持实时百分比与翻译阶段提示（版面识别、公式检测、学术段落翻译、版式回填）。
- **多引擎可选**：开箱内置免费引擎，也支持配置个人大模型 API Key 或本地 Ollama。

---

## 快速安装（两步即可）

### 第 1 步：安装本地排版翻译引擎 (`pdf2zh_next`)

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

安装完成后插件会自动识别 `~/.local/bin/pdf2zh_next`（Windows 为 `%USERPROFILE%\.local\bin\pdf2zh_next.exe`），通常无需手动配置路径。

### 第 2 步：安装 Zotero 插件（支持 Zotero 7 ~ 10）

1. 前往 [Releases 页面](https://github.com/su15289963779-cmd/zotero-bilingual-reader/releases) 下载最新版的 `zotero-bilingual-reader.xpi`。
2. 打开 Zotero → **工具 → 插件** → 点击右上角齿轮图标 → **Install Plugin From File...** → 选中 `.xpi` 文件即可。

---

## 使用说明

1. 在 Zotero 中打开任意一篇英文 PDF，点击阅读器工具栏右侧的 **「双语对照」** 按钮即可开始翻译并左右分屏显示。
2. 首次翻译时 `BabelDOC` 会自动下载所需字体与版面识别模型（约 1~2 分钟）；已翻译的文献会自动附加到当前条目并打上 `zbt-zh-translation` 标签，下次打开自动秒开缓存。
3. 也可在 Zotero 文献列表**右键点击条目** → **「翻译并生成中文对照 PDF」** 批量预处理文献。

### 支持的翻译引擎（Zotero 设置 → 双语对照阅读器）

| 引擎 | 类型 | 说明 |
| --- | --- | --- |
| **Bing 免费**（默认） | 免费无需配置 | 速度快、稳定，推荐日常首选 |
| **Google 免费** | 免费无需配置 | 适合有稳定网络环境的用户 |
| **SiliconFlow 免费** | 免费无需配置 | 免费公共大模型代理，高峰期可能触发 429 限流排队 |
| **DeepSeek / Gemini / OpenAI / 兼容接口** | 自填 API Key | 学术长难句翻译质量更高 |
| **Ollama 本地模型** | 本地离线 | 隐私保护，适合本地 GPU 环境 |

---

## 常见问题

- **为什么一直停留在初始进度或比较慢？**
  请检查是否同时并发翻译多篇长篇论文，或是否选择了 `SiliconFlow 免费` 并遇到免费接口限流排队；可在「设置 → 双语对照阅读器」切换回 `Bing 免费` 或配置个人 API Key 提速。
- **提示找不到 `pdf2zh_next`？**
  请确认已完成第 1 步安装；macOS/Linux 或自定义安装路径用户可在「设置 → 双语对照阅读器 → 本地引擎路径」填入完整可执行文件路径。

---

## 本地构建

```bash
node --check bootstrap.js
node --check content/main.js
python build.py
```

构建产物将生成于 `dist/zotero-bilingual-reader.xpi`。

## 致谢

- [PDFMathTranslate-next (pdf2zh_next)](https://github.com/PDFMathTranslate/PDFMathTranslate-next)
- [BabelDOC](https://github.com/funstory-ai/BabelDOC)

## License

[MIT License](LICENSE)
