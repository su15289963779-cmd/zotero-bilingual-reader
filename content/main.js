/* global Zotero, Services, Components, Cu, Ci, PathUtils, IOUtils */

(() => {
  const { Subprocess } = ChromeUtils.importESModule(
    "resource://gre/modules/Subprocess.sys.mjs"
  );

  const PREF_PREFIX = "extensions.zotero.bilingualReader.";
  const TRANSLATION_TAG = "zbt-zh-translation";
  const DUAL_TAG = "zbt-dual-translation";
  const NATIVE_VIEWER_URL = "pdf/web/viewer.html";

  const ENGINE_LABELS = {
    bing: "Bing 免费",
    google: "Google 免费",
    siliconflowfree: "SiliconFlow 免费",
    deepseek: "DeepSeek",
    gemini: "Gemini",
    openaicompatible: "OpenAI 兼容",
    openai: "OpenAI",
    ollama: "Ollama 本地",
  };

  function getPref(key, fallback) {
    try {
      const val = Zotero.Prefs.get(PREF_PREFIX + key, true);
      return val === undefined || val === null ? fallback : val;
    } catch {
      return fallback;
    }
  }

  function setPref(key, val) {
    Zotero.Prefs.set(PREF_PREFIX + key, val, true);
  }

  function getStem(name) {
    return (name || "document").replace(/\.pdf$/i, "");
  }

  function isTranslationAttachment(item) {
    if (!item || !item.isAttachment?.()) return false;
    if (item.hasTag?.(TRANSLATION_TAG) || item.hasTag?.(DUAL_TAG)) return true;
    const title = item.getField?.("title") || "";
    return title.endsWith("[中文译文]") || title.endsWith("[双语对照]");
  }

  function getReaderWindow(reader) {
    return reader?._iframeWindow || reader?._internalReader?._iframeWindow || null;
  }

  function getPrimaryView(reader) {
    return reader?._internalReader?._primaryView || reader?._primaryView || null;
  }

  function getPdfApp(win) {
    if (!win) return null;
    try {
      return (win.wrappedJSObject || win)?.PDFViewerApplication || null;
    } catch {
      return win?.PDFViewerApplication || null;
    }
  }

  function awaitContentPromise(promise, targetWin) {
    if (!promise || typeof promise.then !== "function") {
      return Promise.resolve(promise);
    }
    return new Promise((resolve, reject) => {
      const onResolve = Cu.exportFunction((val) => resolve(val), targetWin);
      const onReject = Cu.exportFunction((err) => {
        let msg = "Unknown error";
        try {
          msg = err?.message || String(err || "Unknown error");
        } catch {}
        reject(new Error(msg));
      }, targetWin);
      promise.then(onResolve, onReject);
    });
  }

  function getPrimaryIframeWindow(reader, doc = null) {
    try {
      const iframeWin = doc?.querySelector?.("#primary-view iframe")?.contentWindow;
      if (iframeWin) return iframeWin;
    } catch {}
    const pv = getPrimaryView(reader);
    const raw = pv?._iframeWindow || null;
    if (!raw) return null;
    try {
      return Cu.unwaiveXrays(raw);
    } catch {
      return raw;
    }
  }

  async function waitForPrimaryViewReady(reader, doc = null) {
    for (let i = 0; i < 300; i++) {
      const pWin = getPrimaryIframeWindow(reader, doc);
      if (pWin) {
        try {
          const pv = getPrimaryView(reader);
          if (pv?.initializedPromise) {
            await awaitContentPromise(pv.initializedPromise, pWin);
          }
          const pages = getPdfApp(pWin)?.pdfViewer?._pages;
          if (pages && pages.length > 0) {
            return pWin;
          }
        } catch {}
      }
      await Zotero.Promise.delay(50);
    }
    return null;
  }

  const ACADEMIC_SYSTEM_PROMPT =
    "你是土木工程与岩土力学资深学术论文翻译专家。翻译长难句时，先理清主谓宾主干、定语/状语从句、非谓语及介词短语（如 additional to / in addition to 表示“除……之外”，切勿与主体混淆）的逻辑关系，再按中文科技论文习惯重组语序，杜绝生硬直译与语病。" +
    "严守中国土木工程规范术语（盾构机、掌子面、围岩、管片衬砌、本构模型、全波形反演、检波器等）；" +
    "遇栏尾或页尾未完长句自然衔接语义，勿擅自补句号；" +
    "原样保留任何公式或样式占位符，切勿自行添加不存在的占位符或 HTML/XML 标签。";

  const state = {
    pluginID: null,
    rootURI: null,
    menuID: null,
    prefPaneID: null,
    inFlight: new Map(), // sourceItemID -> { promise, listeners, lastPct, lastMsg }
    queueTail: Promise.resolve(),
    activeCount: 0,
    activeTitle: "",
    sessions: new WeakMap(), // reader -> session controller
    notifierID: null,
  };

  function getZbtCacheDir() {
    const prof = Services.dirsvc.get("ProfD", Ci.nsIFile).path;
    return PathUtils.join(prof, "zbt-cache");
  }

  async function ensurePdfRunnerScript() {
    const cacheDir = getZbtCacheDir();
    await IOUtils.makeDirectory(cacheDir);
    const destPath = PathUtils.join(cacheDir, "pdf_runner-1.4.3.py");
    const url = state.rootURI + "content/pdf_runner.py";
    let src = "";
    try {
      src = Zotero.File.getContentsFromURL(url);
    } catch {
      const resp = await fetch(url);
      src = await resp.text();
    }
    await IOUtils.writeUTF8(destPath, src);
    return destPath;
  }

  async function ensureCivilGlossaryFile() {
    const cacheDir = getZbtCacheDir();
    await IOUtils.makeDirectory(cacheDir);
    const destPath = PathUtils.join(cacheDir, "civil_glossary-1.4.2.csv");
    const url = state.rootURI + "content/civil_glossary.csv";
    let src = "";
    try {
      src = Zotero.File.getContentsFromURL(url);
    } catch {
      const resp = await fetch(url);
      src = await resp.text();
    }
    await IOUtils.writeUTF8(destPath, src);
    return destPath;
  }

  async function resolveExecutablePath() {
    const configured = String(getPref("executablePath", "") || "").trim();
    if (configured && (await IOUtils.exists(configured))) {
      return configured;
    }
    try {
      const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
      for (const binName of ["pdf2zh_next.exe", "pdf2zh_next"]) {
        const candidate = PathUtils.join(home, ".local", "bin", binName);
        if (await IOUtils.exists(candidate)) {
          return candidate;
        }
      }
    } catch {}
    try {
      const found = await Subprocess.pathSearch("pdf2zh_next");
      if (found) return found;
    } catch {}
    throw new Error(
      "未找到 pdf2zh_next.exe，请在「设置 -> 双语对照阅读器」中检查本地引擎路径。"
    );
  }

  async function resolvePythonPath(exePath = null) {
    const candidates = [];
    if (exePath) {
      const dir = PathUtils.parent(exePath);
      if (dir) {
        candidates.push(PathUtils.join(dir, "python.exe"), PathUtils.join(dir, "python"));
      }
    }
    try {
      const appData = Services.dirsvc.get("AppData", Ci.nsIFile).path;
      candidates.push(
        PathUtils.join(appData, "uv", "tools", "pdf2zh-next", "Scripts", "python.exe")
      );
    } catch {}
    try {
      const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
      candidates.push(
        PathUtils.join(home, ".local", "share", "uv", "tools", "pdf2zh-next", "bin", "python"),
        PathUtils.join(home, ".local", "share", "uv", "tools", "pdf2zh-next", "bin", "python3"),
        PathUtils.join(home, "AppData", "Roaming", "uv", "tools", "pdf2zh-next", "Scripts", "python.exe")
      );
    } catch {}

    for (const c of candidates) {
      try {
        if (c && (await IOUtils.exists(c))) return c;
      } catch {}
    }
    for (const name of ["python3", "python"]) {
      try {
        const found = await Subprocess.pathSearch(name);
        if (found) return found;
      } catch {}
    }
    throw new Error("未找到 pdf2zh-next 的 Python 运行环境，请确认已正确安装 pdf2zh_next。");
  }

  function buildCliArgs(inputPath, outDir, forceRetranslate = false, glossaryPath = null) {
    const engine = String(getPref("engine", "bing") || "bing").trim();
    const langIn = String(getPref("langIn", "en") || "en").trim();
    const langOut = String(getPref("langOut", "zh") || "zh").trim();
    const saveDual = Boolean(getPref("saveDualPdf", false));
    const apiKey = String(getPref("apiKey", "") || "").trim();
    const baseUrl = String(getPref("apiBaseUrl", "") || "").trim();
    const model = String(getPref("apiModel", "") || "").trim();
    const qps = Math.max(1, Math.min(20, parseInt(getPref("qps", 4), 10) || 4));
    const customPrompt = String(getPref("customPrompt", "") || "").trim();
    const sysPrompt = customPrompt
      ? `${ACADEMIC_SYSTEM_PROMPT}\n补充要求：${customPrompt}`
      : ACADEMIC_SYSTEM_PROMPT;

    const args = [];
    let isLlm = false;
    switch (engine) {
      case "google":
        args.push("--google");
        break;
      case "siliconflowfree":
        args.push("--siliconflowfree");
        break;
      case "deepseek":
        if (!apiKey) throw new Error("已选择 DeepSeek 引擎，请先在设置中填写 API Key。");
        args.push("--deepseek", "--deepseek-api-key", apiKey);
        if (model) args.push("--deepseek-model", model);
        isLlm = true;
        break;
      case "gemini":
        if (!apiKey) throw new Error("已选择 Gemini 引擎，请先在设置中填写 API Key。");
        args.push("--gemini", "--gemini-api-key", apiKey);
        if (model) args.push("--gemini-model", model);
        isLlm = true;
        break;
      case "openai":
        if (!apiKey) throw new Error("已选择 OpenAI 引擎，请先在设置中填写 API Key。");
        args.push("--openai", "--openai-api-key", apiKey);
        if (baseUrl) args.push("--openai-base-url", baseUrl);
        if (model) args.push("--openai-model", model);
        isLlm = true;
        break;
      case "openaicompatible":
        args.push("--openaicompatible", "--openai-compatible-api-key", apiKey || "free");
        if (baseUrl) args.push("--openai-compatible-base-url", baseUrl);
        if (model) args.push("--openai-compatible-model", model);
        isLlm = true;
        break;
      case "ollama":
        args.push(
          "--ollama",
          "--no-auto-extract-glossary",
          "--disable-rich-text-translate",
          "--min-text-length",
          "28"
        );
        if (baseUrl) args.push("--ollama-host", baseUrl);
        if (model) args.push("--ollama-model", model);
        isLlm = true;
        break;
      case "bing":
      default:
        args.push("--bing");
        break;
    }

    if (isLlm) {
      args.push("--custom-system-prompt", sysPrompt);
    }
    if (glossaryPath && /^zh/i.test(langOut)) {
      args.push("--glossaries", glossaryPath);
    }
    args.push(
      "--qps",
      String(qps),
      "--pool-max-workers",
      String(qps),
      "--term-qps",
      String(qps),
      "--term-pool-max-workers",
      String(qps),
      "--lang-in",
      langIn,
      "--lang-out",
      langOut,
      "--output",
      outDir
    );
    if (forceRetranslate) {
      args.push("--ignore-cache");
    }
    if (!saveDual) {
      args.push("--no-dual");
    }
    args.push(inputPath);
    return { args, engine };
  }

  async function findTranslatedAttachment(sourceItem) {
    if (!sourceItem) return null;
    if (isTranslationAttachment(sourceItem)) return sourceItem;

    const candidates = [];
    if (sourceItem.parentItemID) {
      const parent = await Zotero.Items.getAsync(sourceItem.parentItemID);
      if (parent) {
        const attIDs = parent.getAttachments();
        const atts = await Zotero.Items.getAsync(attIDs);
        candidates.push(...atts);
      }
    } else if (sourceItem.relatedItems?.length) {
      for (const key of sourceItem.relatedItems) {
        const rel = Zotero.Items.getByLibraryAndKey(sourceItem.libraryID, key);
        if (rel) candidates.push(rel);
      }
    }

    const baseTitle = getStem(sourceItem.getField("title"));
    for (const att of candidates) {
      if (!att || att.id === sourceItem.id) continue;
      if (att.attachmentContentType !== "application/pdf") continue;
      const isTagged = att.hasTag(TRANSLATION_TAG);
      const t = att.getField("title") || "";
      if (isTagged || t === `${baseTitle} [中文译文]`) {
        const fp = await att.getFilePathAsync();
        if (fp && (await IOUtils.exists(fp))) {
          return att;
        }
      }
    }
    return null;
  }

  async function runTranslation(sourceItem, onProgress, forceRetranslate = false) {
    const inputPath = await sourceItem.getFilePathAsync();
    if (!inputPath || !(await IOUtils.exists(inputPath))) {
      throw new Error("无法找到原 PDF 本地文件，请确认附件已下载到本地。");
    }

    const exePath = await resolveExecutablePath();
    let command = exePath;
    const tempOutDir = PathUtils.join(
      PathUtils.tempDir,
      "zbt-" + Zotero.Utilities.randomString()
    );
    await IOUtils.makeDirectory(tempOutDir);

    try {
      let glossaryPath = null;
      try {
        glossaryPath = await ensureCivilGlossaryFile();
      } catch {}
      const { args, engine } = buildCliArgs(inputPath, tempOutDir, forceRetranslate, glossaryPath);
      let launchArgs = args;
      try {
        const pyPath = await resolvePythonPath(exePath);
        const runnerPath = await ensurePdfRunnerScript();
        if (pyPath && runnerPath) {
          command = pyPath;
          launchArgs = [runnerPath, ...args];
        }
      } catch {}
      onProgress?.(5, `正在启动 ${ENGINE_LABELS[engine] || engine}...`);

      const STAGE_LABELS = [
        [/Parse PDF/i, "正在解析 PDF 结构"],
        [/Detect|Scanned/i, "正在检测页面类型"],
        [/Layout/i, "正在识别双栏版面与图表"],
        [/Formula|Style/i, "正在识别公式与段落"],
        [/Glossary|Term/i, "正在提取全文专业术语"],
        [/Translate Paragraphs/i, "正在翻译学术段落"],
        [/Paragraph/i, "正在识别公式与段落"],
        [/Typesetting/i, "正在保留原版式回填中文"],
        [/Font/i, "正在嵌入中文字体"],
        [/Save PDF/i, "正在生成中文译文 PDF"],
      ];

      const proc = await Subprocess.call({
        command,
        arguments: launchArgs,
        stderr: "stdout",
        environmentAppend: true,
        environment: {
          PYTHONIOENCODING: "utf-8",
          PYTHONUTF8: "1",
          PYTHONUNBUFFERED: "1",
          TTY_COMPATIBLE: "1",
          FORCE_COLOR: "1",
          COLUMNS: "200",
          NO_PROXY: "127.0.0.1,localhost,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12",
          no_proxy: "127.0.0.1,localhost,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12",
        },
      });

      let tail = "";
      let lastPct = 5;
      let lastMsg = `正在启动 ${ENGINE_LABELS[engine] || engine}...`;
      let chunk;
      while ((chunk = await proc.stdout.readString())) {
        const clean = chunk.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
        tail = (tail + clean).slice(-6000);

        let nextPct = lastPct;
        let nextMsg = lastMsg;

        for (const line of clean.split(/[\r\n]+/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          const transMatch = trimmed.match(/\btranslate\b[^\r\n]*?\b(\d{1,3})\/100\b/i);
          if (transMatch) {
            const parsed = parseInt(transMatch[1], 10);
            if (!Number.isNaN(parsed)) {
              nextPct = Math.max(nextPct, Math.min(99, parsed));
            }
          } else {
            const pctMatches = [...trimmed.matchAll(/(\d{1,3})\s*%/g)];
            if (pctMatches.length) {
              const parsed = parseInt(pctMatches[pctMatches.length - 1][1], 10);
              if (!Number.isNaN(parsed)) {
                nextPct = Math.max(nextPct, Math.min(99, parsed));
              }
            }
          }

          if (/RateLimitError|\b429\b|Retrying|before_sleep/i.test(trimmed)) {
            nextMsg = "翻译接口限流排队中，正在自动等待重试...（可在设置切回 Bing 免费提速）";
            continue;
          }

          for (const [re, label] of STAGE_LABELS) {
            if (re.test(trimmed)) {
              const allSteps = [...trimmed.matchAll(/\b(\d+\/\d+)\b/g)].map((m) => m[1]);
              const stepText = allSteps.length ? allSteps[allSteps.length - 1] : null;
              nextMsg = stepText ? `${label} (${stepText})...` : `${label}...`;
              break;
            }
          }
        }

        if (nextPct !== lastPct || nextMsg !== lastMsg) {
          lastPct = nextPct;
          lastMsg = nextMsg;
          onProgress?.(lastPct, lastMsg);
        }
      }

      const { exitCode } = await proc.wait();
      if (exitCode !== 0) {
        const snippet = tail.trim().split(/\r?\n/).slice(-8).join("\n");
        throw new Error(`翻译引擎退出码 ${exitCode}\n${snippet}`);
      }

      let monoPdfPath = null;
      let dualPdfPath = null;
      const children = await IOUtils.getChildren(tempOutDir);
      for (const childPath of children) {
        const lower = childPath.toLowerCase();
        if (!lower.endsWith(".pdf")) continue;
        if (lower.includes(".mono.pdf") || lower.endsWith("-mono.pdf")) {
          monoPdfPath = childPath;
        } else if (lower.includes(".dual.pdf") || lower.endsWith("-dual.pdf")) {
          dualPdfPath = childPath;
        } else if (!monoPdfPath) {
          monoPdfPath = childPath;
        }
      }

      if (!monoPdfPath) {
        const m = tail.match(/Mono PDF:\s*(.+\.pdf)/i);
        if (m && (await IOUtils.exists(m[1].trim()))) {
          monoPdfPath = m[1].trim();
        }
      }

      if (!monoPdfPath || !(await IOUtils.exists(monoPdfPath))) {
        throw new Error("翻译完成但未在输出目录找到中文 PDF 文件。");
      }

      let baseTitle = getStem(sourceItem.getField("title"));
      if (/^(pdf|full text pdf|full-text pdf)$/i.test(baseTitle) && sourceItem.parentItemID) {
        const parent = await Zotero.Items.getAsync(sourceItem.parentItemID);
        const pTitle = parent?.getField?.("title");
        if (pTitle) {
          baseTitle = pTitle.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
        }
      }
      const existing = await findTranslatedAttachment(sourceItem);
      let zhTitle = "";
      if (getPref("autoTranslateTitle", true) && sourceItem.parentItemID) {
        try {
          const parent = await Zotero.Items.getAsync(sourceItem.parentItemID);
          if (parent) {
            zhTitle = await translateItemTitle(parent);
          }
        } catch (err) {
          Zotero.logError(err);
        }
      }
      const displayAttTitle = zhTitle ? `${zhTitle} [中文译文]` : `${baseTitle} [中文译文]`;

      if (existing && existing.id !== sourceItem.id) {
        // Replace existing attachment file in place so Zotero library stays clean
        const existingPath = await existing.getFilePathAsync();
        if (existingPath) {
          await IOUtils.copy(monoPdfPath, existingPath);
          if (zhTitle) existing.setField("title", displayAttTitle);
          await existing.saveTx();
          return existing;
        }
      }

      const importedMono = await Zotero.Attachments.importFromFile({
        file: monoPdfPath,
        parentItemID: sourceItem.parentItemID || undefined,
        libraryID: sourceItem.libraryID,
        title: displayAttTitle,
        fileBaseName: `${baseTitle}_中文译文`,
        contentType: "application/pdf",
      });
      importedMono.addTag(TRANSLATION_TAG);
      if (!sourceItem.parentItemID) {
        importedMono.setCollections(sourceItem.getCollections());
        importedMono.addRelatedItem(sourceItem);
      }
      await importedMono.saveTx();
      if (!sourceItem.parentItemID) {
        sourceItem.addRelatedItem(importedMono);
        await sourceItem.saveTx();
      }

      if (dualPdfPath && (await IOUtils.exists(dualPdfPath)) && getPref("saveDualPdf", false)) {
        const importedDual = await Zotero.Attachments.importFromFile({
          file: dualPdfPath,
          parentItemID: sourceItem.parentItemID || undefined,
          libraryID: sourceItem.libraryID,
          title: `${baseTitle} [双语对照]`,
          fileBaseName: `${baseTitle}_双语对照`,
          contentType: "application/pdf",
        });
        importedDual.addTag(DUAL_TAG);
        await importedDual.saveTx();
      }

      return importedMono;
    } finally {
      await IOUtils.remove(tempOutDir, { recursive: true, ignoreAbsent: true });
    }
  }

  function translateItemShared(sourceItem, forceRetranslate = false, onProgress = null) {
    if (!sourceItem || !sourceItem.isAttachment()) {
      return Promise.reject(new Error("请选择有效的 PDF 附件。"));
    }

    const key = sourceItem.id;
    const progressListeners = new Set();
    if (onProgress) progressListeners.add(onProgress);

    if (state.inFlight.has(key)) {
      const existingEntry = state.inFlight.get(key);
      if (onProgress) {
        existingEntry.listeners.add(onProgress);
        if (existingEntry.lastPct !== null || existingEntry.lastMsg) {
          try {
            onProgress(existingEntry.lastPct, existingEntry.lastMsg);
          } catch {}
        }
      }
      return existingEntry.promise;
    }

    const entry = {
      promise: null,
      listeners: progressListeners,
      lastPct: state.activeCount > 0 ? 0 : 5,
      lastMsg:
        state.activeCount > 0
          ? `排队等待中，当前正在翻译《${state.activeTitle || "另一篇文献"}》...`
          : "正在启动翻译引擎...",
    };
    const notify = (pct, text) => {
      if (pct !== null && pct !== undefined) entry.lastPct = pct;
      if (text) entry.lastMsg = text;
      for (const fn of entry.listeners) {
        try {
          fn(entry.lastPct, entry.lastMsg);
        } catch {}
      }
    };

    const runQueued = async () => {
      if (!forceRetranslate) {
        const cached = await findTranslatedAttachment(sourceItem);
        if (cached) return cached;
      }
      state.activeCount++;
      state.activeTitle = getStem(sourceItem.getField("title"));
      try {
        notify(5, "正在启动翻译引擎...");
        return await runTranslation(sourceItem, notify, forceRetranslate);
      } finally {
        state.activeCount = Math.max(0, state.activeCount - 1);
        if (state.activeCount === 0) state.activeTitle = "";
      }
    };

    const promise = state.queueTail.then(runQueued, runQueued);
    state.queueTail = promise.catch(() => {});

    entry.promise = promise;
    state.inFlight.set(key, entry);
    if (state.activeCount > 0) {
      notify(entry.lastPct, entry.lastMsg);
    }
    promise.finally(() => {
      state.inFlight.delete(key);
    });
    return promise;
  }

  function injectReaderStyles(doc) {
    if (doc.getElementById("zbt-reader-style")) return;
    const style = doc.createElement("style");
    style.id = "zbt-reader-style";
    style.textContent = `
      .zbt-toolbar-btn {
        -moz-window-dragging: no-drag !important;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        width: auto !important;
        min-width: max-content !important;
        max-width: none !important;
        flex: 0 0 auto !important;
        height: 24px;
        padding: 0 9px;
        margin-inline: 2px;
        border-radius: 5px;
        border: 1px solid var(--fill-quinary, rgba(128, 128, 128, 0.35));
        background: var(--fill-quinary, rgba(128, 128, 128, 0.2));
        color: var(--fill-primary, #e5e7eb) !important;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      .zbt-toolbar-btn:hover {
        background: var(--fill-quaternary, rgba(128, 128, 128, 0.32));
      }
      .zbt-toolbar-btn.active {
        background: #1a73e8 !important;
        border-color: #1a73e8 !important;
        color: #ffffff !important;
      }
      #split-view.zbt-split-active {
        display: flex !important;
      }
      #split-view.zbt-split-lr {
        flex-direction: row !important;
      }
      #split-view.zbt-split-tb {
        flex-direction: column !important;
      }
      #split-view.zbt-split-active > #primary-view {
        flex: 1 1 0% !important;
        width: auto !important;
        height: auto !important;
        min-width: 220px;
        min-height: 180px;
      }
      #split-view.zbt-split-active > #secondary-view {
        display: none !important;
      }
      #zbt-resizer {
        display: none;
        background: var(--color-panedivider, rgba(128,128,128,0.28));
        z-index: 25;
        flex-shrink: 0;
        position: relative;
      }
      #split-view.zbt-split-lr > #zbt-resizer {
        display: block;
        width: 4px;
        cursor: ew-resize;
      }
      #split-view.zbt-split-tb > #zbt-resizer {
        display: block;
        height: 4px;
        cursor: ns-resize;
      }
      #zbt-pane {
        display: none;
        flex: 0 0 auto;
        flex-direction: column;
        position: relative;
        overflow: hidden;
        background: var(--material-background, #f3f4f6);
        color: var(--fill-primary, #1f2328);
      }
      #split-view.zbt-split-lr > #zbt-pane {
        display: flex;
        width: var(--zbt-pane-size, 50%);
        height: 100%;
      }
      #split-view.zbt-split-tb > #zbt-pane {
        display: flex;
        width: 100%;
        height: var(--zbt-pane-size, 50%);
      }
      #zbt-pane-toolbar {
        height: 36px;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 0 8px;
        background: var(--material-toolbar, #ffffff);
        border-bottom: 1px solid var(--fill-quinary, rgba(128,128,128,0.22));
        color: var(--fill-primary, #1f2328);
        font-size: 12px;
        user-select: none;
      }
      .zbt-mini-group {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .zbt-mini-center {
        flex: 1;
        min-width: 0;
        justify-content: center;
        gap: 6px;
      }
      .zbt-mini-divider {
        width: 1px;
        height: 16px;
        background: var(--fill-quinary, rgba(128,128,128,0.28));
      }
      .zbt-mini-btn {
        height: 24px;
        min-width: 24px;
        padding: 0 7px;
        border: 1px solid transparent;
        border-radius: 5px;
        background: transparent;
        color: var(--fill-primary, inherit);
        font-size: 12px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        white-space: nowrap;
      }
      .zbt-mini-btn:hover {
        background: var(--fill-quinary, rgba(128,128,128,0.16));
      }
      .zbt-mini-btn.active {
        background: rgba(52, 168, 83, 0.16);
        border-color: #34a853;
        color: #2e9b4d;
        font-weight: 500;
      }
      .zbt-mini-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: currentColor;
      }
      .zbt-mini-btn-close:hover {
        background: rgba(239, 68, 68, 0.16);
        color: #ef4444;
      }
      .zbt-mini-meta {
        color: var(--fill-secondary, #6b7280);
        font-variant-numeric: tabular-nums;
        min-width: 36px;
        text-align: center;
        white-space: nowrap;
      }
      .zbt-mini-badge {
        background: rgba(59, 130, 246, 0.15);
        color: #3b82f6;
        padding: 2px 7px;
        border-radius: 10px;
        font-size: 11px;
        white-space: nowrap;
        max-width: 120px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #zbt-pane-body {
        position: relative;
        flex: 1;
        min-height: 0;
        overflow: hidden;
      }
      #zbt-status-overlay {
        position: absolute;
        inset: 0;
        z-index: 10;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 10px;
        padding: 24px;
        text-align: center;
        background: var(--material-background, #f3f4f6);
        color: var(--fill-primary, #1f2328);
      }
      #zbt-status-overlay.hidden {
        display: none;
      }
      #zbt-status-spinner {
        width: 28px;
        height: 28px;
        border: 3px solid var(--fill-quinary, rgba(128,128,128,0.28));
        border-top-color: #1a73e8;
        border-radius: 50%;
        animation: zbt-spin 0.8s linear infinite;
      }
      #zbt-status-spinner.hidden {
        display: none;
      }
      #zbt-status-title {
        font-size: 14px;
        font-weight: 600;
      }
      #zbt-status-subtitle {
        font-size: 12px;
        color: var(--fill-secondary, #6b7280);
        max-width: 360px;
        line-height: 1.5;
        white-space: pre-wrap;
      }
      @keyframes zbt-spin {
        to { transform: rotate(360deg); }
      }
      #zbt-viewer-iframe {
        width: 100%;
        height: 100%;
        border: 0;
        display: block;
        visibility: visible !important;
      }
      #zbt-viewer-iframe.hidden {
        display: none !important;
      }
      #split-view.zbt-resizing iframe {
        pointer-events: none !important;
      }
    `;
    doc.head.appendChild(style);
  }

  function createReaderSession(reader, toolbarDoc) {
    if (state.sessions.has(reader)) {
      return state.sessions.get(reader);
    }

    const readerWin = getReaderWindow(reader);
    const doc = readerWin?.document || toolbarDoc;
    injectReaderStyles(doc);

    const session = {
      reader,
      doc,
      readerWin,
      button: null,
      busyLabel: null,
      paneOpen: false,
      splitMode: String(getPref("splitMode", "left-right")),
      syncScroll: Boolean(getPref("syncScroll", true)),
      translatedItem: null,
      loadedItemId: null,
      iframe: null,
      suppressLeftUntil: 0,
      suppressRightUntil: 0,
      primaryHooked: false,
      primaryScrollHandler: null,
      primaryContainer: null,
      rightHookedWin: null,
      rightScrollHandler: null,
      rightContainer: null,
      webviewerLoadedHandler: null,
      uiEls: {},

      updateButtonLabel(customText = undefined) {
        if (customText !== undefined) {
          this.busyLabel = customText;
        }
        if (!this.button) return;
        this.button.classList.toggle("active", this.paneOpen);
        if (this.busyLabel) {
          this.button.textContent = this.busyLabel;
        } else if (this.paneOpen) {
          this.button.textContent = "关闭对照";
        } else {
          this.button.textContent = "双语对照";
        }
      },

      setOverlayStatus(title, subtitle = "", spinning = false) {
        const { overlay, spinner, statusTitle, statusSubtitle } = this.uiEls;
        if (!overlay) return;
        statusTitle.textContent = title || "";
        statusSubtitle.textContent = subtitle || "";
        spinner.classList.toggle("hidden", !spinning);
        overlay.classList.remove("hidden");
      },

      hideOverlayStatus() {
        this.uiEls.overlay?.classList.add("hidden");
      },

      syncToolbarUi(engineLabel = null) {
        const { btnSync, btnLayout, badge, btnOpenTab } = this.uiEls;
        if (btnSync) {
          btnSync.classList.toggle("active", this.syncScroll);
        }
        if (btnLayout) {
          btnLayout.textContent =
            this.splitMode === "left-right" ? "左右视图" : "上下视图";
        }
        if (badge && engineLabel) {
          badge.textContent = engineLabel;
        }
        if (btnOpenTab) {
          btnOpenTab.style.display = "";
        }
        if (this.iframe) {
          this.iframe.classList.remove("hidden");
        }
      },

      updateRightReadout() {
        const app = getPdfApp(this.iframe?.contentWindow);
        const pdfViewer = app?.pdfViewer;
        if (!pdfViewer) return;
        if (this.uiEls.zoomLabel) {
          this.uiEls.zoomLabel.textContent = `${Math.round((pdfViewer.currentScale || 1) * 100)}%`;
        }
        if (this.uiEls.pageLabel) {
          const total = pdfViewer.pagesCount || pdfViewer._pages?.length || 0;
          const cur = pdfViewer.currentPageNumber || 1;
          this.uiEls.pageLabel.textContent = total ? `${cur} / ${total}` : "- / -";
        }
      },

      ensurePaneDom() {
        const splitView = this.doc.getElementById("split-view");
        if (!splitView) return null;

        let resizer = this.doc.getElementById("zbt-resizer");
        let pane = this.doc.getElementById("zbt-pane");

        if (!resizer) {
          resizer = this.doc.createElement("div");
          resizer.id = "zbt-resizer";
          splitView.appendChild(resizer);

          resizer.addEventListener("pointerdown", (ev) => {
            ev.preventDefault();
            resizer.setPointerCapture(ev.pointerId);
            splitView.classList.add("zbt-resizing");

            const onMove = (moveEv) => {
              const rect = splitView.getBoundingClientRect();
              let pct = 50;
              if (this.splitMode === "left-right") {
                pct = ((rect.right - moveEv.clientX) / Math.max(rect.width, 1)) * 100;
              } else {
                pct = ((rect.bottom - moveEv.clientY) / Math.max(rect.height, 1)) * 100;
              }
              pct = Math.max(22, Math.min(78, pct));
              splitView.style.setProperty("--zbt-pane-size", `${pct.toFixed(1)}%`);
            };

            const onUp = () => {
              splitView.classList.remove("zbt-resizing");
              resizer.removeEventListener("pointermove", onMove);
              resizer.removeEventListener("pointerup", onUp);
              resizer.removeEventListener("pointercancel", onUp);
            };

            resizer.addEventListener("pointermove", onMove);
            resizer.addEventListener("pointerup", onUp);
            resizer.addEventListener("pointercancel", onUp);
          });
        }

        if (!pane) {
          pane = this.doc.createElement("div");
          pane.id = "zbt-pane";

          const toolbar = this.doc.createElement("div");
          toolbar.id = "zbt-pane-toolbar";

          const makeBtn = (text, title, cls = "zbt-mini-btn") => {
            const b = this.doc.createElement("button");
            b.type = "button";
            b.className = cls;
            b.title = title;
            b.textContent = text;
            return b;
          };

          const leftGrp = this.doc.createElement("div");
          leftGrp.className = "zbt-mini-group";
          const btnZoomOut = makeBtn("−", "缩小");
          const zoomLabel = this.doc.createElement("span");
          zoomLabel.className = "zbt-mini-meta";
          zoomLabel.textContent = "100%";
          const btnZoomIn = makeBtn("+", "放大");
          const btnFit = makeBtn("适应", "适应宽度");
          leftGrp.append(btnZoomOut, zoomLabel, btnZoomIn, btnFit);

          const div1 = this.doc.createElement("div");
          div1.className = "zbt-mini-divider";

          const midGrp = this.doc.createElement("div");
          midGrp.className = "zbt-mini-group zbt-mini-center";
          const pageLabel = this.doc.createElement("span");
          pageLabel.className = "zbt-mini-meta";
          pageLabel.textContent = "- / -";

          const badge = this.doc.createElement("span");
          badge.className = "zbt-mini-badge";
          badge.textContent = "中文译文";
          midGrp.append(pageLabel, badge);

          const rightGrp = this.doc.createElement("div");
          rightGrp.className = "zbt-mini-group";
          const btnSync = this.doc.createElement("button");
          btnSync.type = "button";
          btnSync.className = "zbt-mini-btn";
          btnSync.title = "开启/关闭左右双向同步滚动";
          const dot = this.doc.createElement("span");
          dot.className = "zbt-mini-dot";
          btnSync.append(dot, this.doc.createTextNode("同步滚动"));

          const btnLayout = makeBtn("左右视图", "切换左右对照 / 上下对照");
          const btnRetranslate = makeBtn("重译", "使用当前设置的引擎重新翻译此文献");
          const btnOpenTab = makeBtn("独立打开", "在 Zotero 新标签页中单独打开此中文 PDF");
          const btnClose = makeBtn("✕", "关闭双语对照面板", "zbt-mini-btn zbt-mini-btn-close");
          rightGrp.append(btnSync, btnLayout, btnRetranslate, btnOpenTab, btnClose);

          toolbar.append(leftGrp, div1, midGrp, rightGrp);

          const body = this.doc.createElement("div");
          body.id = "zbt-pane-body";

          const overlay = this.doc.createElement("div");
          overlay.id = "zbt-status-overlay";
          const spinner = this.doc.createElement("div");
          spinner.id = "zbt-status-spinner";
          const statusTitle = this.doc.createElement("div");
          statusTitle.id = "zbt-status-title";
          statusTitle.textContent = "准备加载中文译文";
          const statusSubtitle = this.doc.createElement("div");
          statusSubtitle.id = "zbt-status-subtitle";
          overlay.append(spinner, statusTitle, statusSubtitle);

          if (!this.webviewerLoadedHandler) {
            this.webviewerLoadedHandler = (ev) => {
              if (!this.iframe) return;
              const src = ev.detail?.source || ev.detail?.wrappedJSObject?.source;
              const win = this.iframe.contentWindow;
              if (!win || (src !== win && src !== win.wrappedJSObject)) return;
              ev.stopImmediatePropagation();
              ev.stopPropagation();
              try {
                const rawWin = win.wrappedJSObject || win;
                rawWin?.PDFViewerApplicationOptions?.set?.("defaultUrl", "");
                rawWin?.PDFViewerApplicationOptions?.set?.("disablePreferences", true);
              } catch {}
            };
            this.doc.addEventListener("webviewerloaded", this.webviewerLoadedHandler, true);
          }

          const iframe = this.doc.createElement("iframe");
          iframe.id = "zbt-viewer-iframe";
          iframe.src = NATIVE_VIEWER_URL;

          body.append(overlay, iframe);
          pane.append(toolbar, body);
          splitView.appendChild(pane);

          this.iframe = iframe;
          this.uiEls = {
            zoomLabel,
            pageLabel,
            badge,
            btnSync,
            btnLayout,
            btnOpenTab,
            overlay,
            spinner,
            statusTitle,
            statusSubtitle,
          };

          btnZoomOut.addEventListener("click", () => {
            const pv = getPdfApp(this.iframe?.contentWindow)?.pdfViewer;
            if (!pv) return;
            pv.currentScale = Math.max(0.4, +((pv.currentScale || 1) - 0.15).toFixed(2));
            this.updateRightReadout();
          });
          btnZoomIn.addEventListener("click", () => {
            const pv = getPdfApp(this.iframe?.contentWindow)?.pdfViewer;
            if (!pv) return;
            pv.currentScale = Math.min(3.0, +((pv.currentScale || 1) + 0.15).toFixed(2));
            this.updateRightReadout();
          });
          btnFit.addEventListener("click", () => {
            const pv = getPdfApp(this.iframe?.contentWindow)?.pdfViewer;
            if (!pv) return;
            pv.currentScaleValue = "page-width";
            this.updateRightReadout();
          });
          btnSync.addEventListener("click", () => {
            this.syncScroll = !this.syncScroll;
            setPref("syncScroll", this.syncScroll);
            this.syncToolbarUi();
          });
          btnLayout.addEventListener("click", () => {
            this.splitMode =
              this.splitMode === "left-right" ? "top-bottom" : "left-right";
            setPref("splitMode", this.splitMode);
            this.applySplitClasses();
            this.syncToolbarUi();
          });
          btnRetranslate.addEventListener("click", () => {
            this.openAndTranslate(true).catch((e) => Zotero.logError(e));
          });
          btnOpenTab.addEventListener("click", () => {
            if (this.translatedItem) {
              Zotero.Reader.open(this.translatedItem.id);
            }
          });
          btnClose.addEventListener("click", () => {
            this.closePane();
          });

          this.syncToolbarUi();
        } else {
          this.iframe = this.doc.getElementById("zbt-viewer-iframe");
        }

        return splitView;
      },

      async waitForRightViewerReady() {
        for (let i = 0; i < 300; i++) {
          const rWin = this.iframe?.contentWindow;
          const app = getPdfApp(rWin);
          if (app && (app.initializedPromise || app.initialized)) {
            if (!app.initialized && app.initializedPromise) {
              await awaitContentPromise(app.initializedPromise, rWin);
            }
            const rDoc = rWin.document;
            if (rDoc && !rDoc.getElementById("zbt-pdfjs-override")) {
              rDoc.documentElement.setAttribute("data-native-text-selection", "true");
              const st = rDoc.createElement("style");
              st.id = "zbt-pdfjs-override";
              st.textContent = `
                .toolbar, #sidebarContainer, #secondaryToolbar, #loadingBar, .findbar, .doorHangerRight {
                  display: none !important;
                }
                #mainContainer {
                  min-width: 0 !important;
                  left: 0 !important;
                }
                #viewerContainer {
                  top: 0 !important;
                  inset-inline-start: 0 !important;
                }
              `;
              rDoc.head.appendChild(st);
            }
            if (this.rightHookedWin !== rWin) {
              const rContainer = rDoc?.getElementById("viewerContainer");
              if (rContainer) {
                let raf = 0;
                this.rightContainer = rContainer;
                this.rightScrollHandler = () => {
                  if (raf) return;
                  raf = rWin.requestAnimationFrame(() => {
                    raf = 0;
                    this.updateRightReadout();
                    if (!this.paneOpen || !this.syncScroll) return;
                    if (Date.now() < this.suppressRightUntil) return;
                    const pages = getPdfApp(rWin)?.pdfViewer?._pages || [];
                    if (!pages.length) return;
                    const anchor = this.computeAnchor(rContainer, pages);
                    this.scrollPrimaryTo(anchor.pageIndex, anchor.fraction);
                  });
                };
                rContainer.addEventListener("scroll", this.rightScrollHandler, { passive: true });
                try {
                  const onBusUpdate = Cu.exportFunction(() => this.updateRightReadout(), rWin);
                  app.eventBus?.on("scalechanging", onBusUpdate);
                  app.eventBus?.on("pagechanging", onBusUpdate);
                } catch {}
                this.rightHookedWin = rWin;
              }
            }
            return rWin;
          }
          await Zotero.Promise.delay(40);
        }
        throw new Error("右侧 PDF 查看器初始化超时。");
      },

      computeAnchor(container, pages) {
        const top = container.scrollTop;
        let activeIdx = 0;
        for (let i = 0; i < pages.length; i++) {
          const div = pages[i]?.div;
          if (!div) continue;
          if (div.offsetTop <= top + 24) activeIdx = i;
          else break;
        }
        const activeDiv = pages[activeIdx]?.div;
        const frac = activeDiv
          ? Math.max(
              0,
              Math.min(1, (top - activeDiv.offsetTop) / Math.max(activeDiv.offsetHeight, 1))
            )
          : 0;
        return { pageIndex: activeIdx, fraction: frac };
      },

      applySplitClasses() {
        const splitView = this.doc.getElementById("split-view");
        if (!splitView) return;
        splitView.classList.toggle("zbt-split-active", this.paneOpen);
        splitView.classList.toggle(
          "zbt-split-lr",
          this.paneOpen && this.splitMode === "left-right"
        );
        splitView.classList.toggle(
          "zbt-split-tb",
          this.paneOpen && this.splitMode === "top-bottom"
        );
      },

      async ensurePrimaryScrollHook() {
        if (this.primaryHooked) return;
        const pWin = await waitForPrimaryViewReady(this.reader, this.doc);
        const container = pWin?.document?.getElementById("viewerContainer");
        if (!pWin || !container) return;

        this.primaryContainer = container;
        let raf = 0;
        this.primaryScrollHandler = () => {
          if (raf) return;
          raf = pWin.requestAnimationFrame(() => {
            raf = 0;
            if (!this.paneOpen || !this.syncScroll) return;
            if (Date.now() < this.suppressLeftUntil) return;
            const pages = getPdfApp(pWin)?.pdfViewer?._pages || [];
            if (!pages.length) return;
            const anchor = this.computeAnchor(container, pages);
            this.scrollRightTo(anchor.pageIndex, anchor.fraction);
          });
        };
        container.addEventListener("scroll", this.primaryScrollHandler, { passive: true });
        this.primaryHooked = true;
      },

      scrollPrimaryTo(pageIndex, fraction) {
        const pWin = getPrimaryIframeWindow(this.reader, this.doc);
        const container = pWin?.document?.getElementById("viewerContainer");
        const pages = getPdfApp(pWin)?.pdfViewer?._pages || [];
        if (!container || !pages.length) return;
        const idx = Math.max(0, Math.min(pages.length - 1, pageIndex));
        const div = pages[idx]?.div;
        if (!div) return;
        this.suppressLeftUntil = Date.now() + 100;
        container.scrollTop = div.offsetTop + Math.max(0, Math.min(1, fraction)) * div.offsetHeight;
      },

      scrollRightTo(pageIndex, fraction) {
        const rWin = this.iframe?.contentWindow;
        const container = rWin?.document?.getElementById("viewerContainer");
        const pages = getPdfApp(rWin)?.pdfViewer?._pages || [];
        if (!container || !pages.length) return;
        const idx = Math.max(0, Math.min(pages.length - 1, pageIndex));
        const div = pages[idx]?.div;
        if (!div) return;
        this.suppressRightUntil = Date.now() + 100;
        container.scrollTop = div.offsetTop + Math.max(0, Math.min(1, fraction)) * div.offsetHeight;
        this.updateRightReadout();
      },

      async openAndTranslate(forceRetranslate = false) {
        try {
          const sourceItem = await Zotero.Items.getAsync(this.reader.itemID);
          if (!sourceItem) return;

          if (isTranslationAttachment(sourceItem)) {
            this.readerWin?.alert("当前打开的已经是中文译文附件；请在原英文 PDF 上开启双语对照。");
            return;
          }

          this.ensurePaneDom();
          this.paneOpen = true;
          this.applySplitClasses();
          this.ensurePrimaryScrollHook();

          const engine = String(getPref("engine", "bing"));
          const engineLabel = ENGINE_LABELS[engine] || engine;
          this.syncToolbarUi(engineLabel);

          if (!forceRetranslate) {
            const cached = await findTranslatedAttachment(sourceItem);
            if (cached) {
              await this.displayTranslatedItem(cached, engineLabel, false);
              this.updateButtonLabel(null);
              return;
            }
          }

          const existingInFlight = state.inFlight.get(sourceItem.id);
          if (existingInFlight) {
            const pct = existingInFlight.lastPct;
            this.updateButtonLabel(pct !== null ? `翻译中 ${pct}%` : "翻译中...");
            this.setOverlayStatus(
              pct !== null ? `正在翻译排版 (${pct}%)` : "正在翻译排版...",
              existingInFlight.lastMsg || "正在继续后台翻译...",
              true
            );
          } else {
            this.updateButtonLabel("翻译中...");
            this.setOverlayStatus(
              `正在保留排版翻译文献 (${engineLabel})`,
              "首次处理或长篇论文需要一定时间，可随时切换标签页，后台不会中断...",
              true
            );
          }

          const transItem = await translateItemShared(
            sourceItem,
            forceRetranslate,
            (pct, msg) => {
              const label = pct !== null ? `翻译中 ${pct}%` : "翻译中...";
              this.updateButtonLabel(label);
              this.setOverlayStatus(
                pct !== null ? `正在翻译排版 (${pct}%)` : "正在翻译排版...",
                msg || "正在使用 BabelDOC 保留公式与双栏版式...",
                true
              );
            }
          );
          await this.displayTranslatedItem(transItem, engineLabel, true);
          this.updateButtonLabel(null);
        } catch (err) {
          Zotero.logError(err);
          this.updateButtonLabel("翻译失败");
          this.setOverlayStatus("翻译失败", err?.message || String(err), false);
        }
      },

      async displayTranslatedItem(transItem, engineLabel, forceReload = false) {
        this.translatedItem = transItem;
        this.syncToolbarUi(engineLabel);
        if (!forceReload && this.loadedItemId === transItem.id && getPdfApp(this.iframe?.contentWindow)?.pdfViewer?._pages?.length > 0) {
          this.hideOverlayStatus();
          return;
        }
        const path = await transItem.getFilePathAsync();
        if (!path || !(await IOUtils.exists(path))) {
          throw new Error("中文译文附件文件不存在。");
        }
        this.setOverlayStatus("正在加载中文译文...", transItem.getField("title") || "", true);
        const rightWin = await this.waitForRightViewerReady();
        const rawWin = rightWin.wrappedJSObject || rightWin;
        const app = rawWin.PDFViewerApplication;
        const attachmentUrl = `zotero://attachment/${Zotero.API.getLibraryPrefix(transItem.libraryID)}/items/${transItem.key}/`;
        let opened = false;
        if (!forceReload) {
          try {
            const openArgs = Cu.cloneInto({ url: attachmentUrl }, rightWin);
            await awaitContentPromise(app.open(openArgs), rightWin);
            opened = true;
          } catch {}
        }
        if (!opened) {
          const bytes = await IOUtils.read(path);
          const openArgs = Cu.cloneInto({ data: bytes }, rightWin);
          await awaitContentPromise(app.open(openArgs), rightWin);
        }

        for (let i = 0; i < 100; i++) {
          if (app?.pdfViewer?._pages?.length > 0) break;
          await Zotero.Promise.delay(40);
        }
        if (app?.pdfViewer) {
          app.pdfViewer.currentScaleValue = "page-width";
        }
        this.loadedItemId = transItem.id;
        this.hideOverlayStatus();
        this.updateRightReadout();

        // Align initial scroll position to match left pane
        const pWin = getPrimaryIframeWindow(this.reader, this.doc);
        const pContainer = pWin?.document?.getElementById("viewerContainer");
        const pPages = getPdfApp(pWin)?.pdfViewer?._pages || [];
        if (pContainer && pPages.length && this.syncScroll) {
          const anchor = this.computeAnchor(pContainer, pPages);
          this.scrollRightTo(anchor.pageIndex, anchor.fraction);
        }
      },

      closePane() {
        this.paneOpen = false;
        this.applySplitClasses();
        const activeEntry = state.inFlight.get(this.reader?.itemID);
        if (activeEntry) {
          const pct = activeEntry.lastPct;
          this.updateButtonLabel(pct !== null ? `翻译中 ${pct}%` : "翻译中...");
        } else {
          this.updateButtonLabel(null);
        }
      },

      togglePane() {
        if (this.paneOpen) {
          this.closePane();
        } else {
          this.openAndTranslate(false).catch((err) => {
            Zotero.logError(err);
            this.updateButtonLabel("翻译失败");
          });
        }
      },

      destroy() {
        if (this.primaryContainer && this.primaryScrollHandler) {
          try {
            this.primaryContainer.removeEventListener("scroll", this.primaryScrollHandler);
          } catch {}
        }
        if (this.rightContainer && this.rightScrollHandler) {
          try {
            this.rightContainer.removeEventListener("scroll", this.rightScrollHandler);
          } catch {}
        }
        if (this.webviewerLoadedHandler) {
          try {
            this.doc.removeEventListener("webviewerloaded", this.webviewerLoadedHandler, true);
          } catch {}
        }
        this.doc.getElementById("zbt-resizer")?.remove();
        this.doc.getElementById("zbt-pane")?.remove();
        this.doc.getElementById("zbt-reader-style")?.remove();
        this.doc.getElementById("split-view")?.classList.remove(
          "zbt-split-active",
          "zbt-split-lr",
          "zbt-split-tb",
          "zbt-resizing"
        );
      },
    };

    state.sessions.set(reader, session);
    return session;
  }

  function handleRenderToolbar(event) {
    try {
      const { reader, doc, append } = event;
      if (!reader || reader.type !== "pdf") return;
      if (doc.getElementById("zbt-toggle-btn")) return;

      const session = createReaderSession(reader, doc);
      const btn = doc.createElement("button");
      btn.id = "zbt-toggle-btn";
      btn.type = "button";
      btn.className = "toolbar-button zbt-toolbar-btn";
      btn.title = "一键保留原排版翻译并开启左右双语 PDF 对照阅读";
      session.button = btn;
      session.updateButtonLabel();

      btn.addEventListener("click", () => {
        session.togglePane();
      });

      append(btn);

      // Re-attach to active background translation or auto-open cached translation
      (async () => {
        const sourceItem = await Zotero.Items.getAsync(reader.itemID);
        if (!sourceItem || isTranslationAttachment(sourceItem)) return;
        const activeEntry = state.inFlight.get(sourceItem.id);
        if (activeEntry) {
          if (getPref("autoOpenSplit", true) && !session.paneOpen) {
            await session.openAndTranslate(false);
          } else {
            const onLive = (pct) => {
              session.updateButtonLabel(pct !== null ? `翻译中 ${pct}%` : "翻译中...");
            };
            activeEntry.listeners.add(onLive);
            onLive(activeEntry.lastPct);
            activeEntry.promise.finally(() => {
              activeEntry.listeners.delete(onLive);
              if (!session.paneOpen) session.updateButtonLabel(null);
            });
          }
          return;
        }
        if (getPref("autoOpenSplit", true) && !session.paneOpen) {
          const hasCache = Boolean(await findTranslatedAttachment(sourceItem));
          if (hasCache && !session.paneOpen) {
            await session.openAndTranslate(false);
          }
        }
      })().catch((e) => Zotero.logError(e));
    } catch (err) {
      Zotero.logError(err);
    }
  }

  function getOriginalTitleFromItem(item) {
    const extra = String(item.getField("extra") || "");
    const m = extra.match(/^zbt-orig-title:\s*(.+)$/m);
    if (m && m[1].trim()) return m[1].trim();
    const cur = String(item.getField("title") || "").trim();
    return cur.replace(/^\[[^\]]+\]\s+/, "");
  }

  function upsertExtraOrigTitle(item, origTitle) {
    const extra = String(item.getField("extra") || "");
    if (/^zbt-orig-title:/m.test(extra)) return;
    const next = extra.trim() ? `${extra.trim()}\nzbt-orig-title: ${origTitle}` : `zbt-orig-title: ${origTitle}`;
    item.setField("extra", next);
  }

  function removeExtraOrigTitle(item) {
    const extra = String(item.getField("extra") || "");
    const lines = extra.split(/\r?\n/).filter((ln) => !/^zbt-orig-title:/i.test(ln.trim()));
    item.setField("extra", lines.join("\n").trim());
  }

  async function translateTitleViaRunner(rawTitle) {
    let exePath = null;
    try {
      exePath = await resolveExecutablePath();
    } catch {}
    const pyPath = await resolvePythonPath(exePath);
    const runnerPath = await ensurePdfRunnerScript();

    const engine = String(getPref("engine", "bing") || "bing").trim();
    const langIn = String(getPref("langIn", "en") || "en").trim();
    const langOut = String(getPref("langOut", "zh") || "zh").trim();
    const apiKey = String(getPref("apiKey", "") || "").trim();
    const baseUrl = String(getPref("apiBaseUrl", "") || "").trim();
    const model = String(getPref("apiModel", "") || "").trim();

    const cliArgs = [
      runnerPath,
      "--translate-title",
      rawTitle,
      "--engine",
      engine,
      "--lang-in",
      langIn,
      "--lang-out",
      langOut,
    ];
    if (baseUrl) cliArgs.push("--base-url", baseUrl);
    if (apiKey) cliArgs.push("--api-key", apiKey);
    if (model) cliArgs.push("--model", model);

    const proc = await Subprocess.call({
      command: pyPath,
      arguments: cliArgs,
      stderr: "stdout",
      environmentAppend: true,
      environment: {
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
        NO_PROXY: "127.0.0.1,localhost,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12",
        no_proxy: "127.0.0.1,localhost,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12",
      },
    });
    let out = "";
    let chunk;
    while ((chunk = await proc.stdout.readString())) out += chunk;
    const { exitCode } = await proc.wait();
    if (exitCode !== 0) {
      throw new Error(`标题翻译失败 (${exitCode}): ${out.trim()}`);
    }
    const lines = out.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return lines[lines.length - 1] || "";
  }

  async function translateItemTitle(item) {
    if (!item || !item.isRegularItem?.()) return "";
    const origTitle = getOriginalTitleFromItem(item);
    if (!origTitle) return "";
    const zhTitle = await translateTitleViaRunner(origTitle);
    if (!zhTitle) return "";

    upsertExtraOrigTitle(item, origTitle);
    try {
      item.setField("shortTitle", zhTitle);
    } catch {}
    const mode = String(getPref("titleDisplayMode", "bilingual") || "bilingual");
    if (mode === "bilingual") {
      item.setField("title", `[${zhTitle}] ${origTitle}`);
    } else if (mode === "replace") {
      item.setField("title", zhTitle);
    } else if (mode === "shortTitle") {
      item.setField("title", origTitle);
    }
    await item.saveTx();

    // Also rename any translated PDF child attachment for clarity
    const attIDs = item.getAttachments();
    const atts = await Zotero.Items.getAsync(attIDs);
    for (const att of atts) {
      if (att && isTranslationAttachment(att)) {
        const curName = String(att.getField("title") || "");
        if (!curName.endsWith("[双语对照]")) {
          att.setField("title", `${zhTitle} [中文译文]`);
          await att.saveTx();
        }
      }
    }
    return zhTitle;
  }

  async function restoreItemTitle(item) {
    if (!item || !item.isRegularItem?.()) return false;
    const origTitle = getOriginalTitleFromItem(item);
    if (!origTitle) return false;
    item.setField("title", origTitle);
    removeExtraOrigTitle(item);
    await item.saveTx();
    return true;
  }

  async function translateSelectedTitles() {
    const win = Zotero.getMainWindows()?.[0];
    const selected = win?.ZoteroPane?.getSelectedItems?.() || [];
    const regularItems = [];
    const seen = new Set();
    for (const it of selected) {
      const target = it.isRegularItem?.()
        ? it
        : it.parentItemID
          ? await Zotero.Items.getAsync(it.parentItemID)
          : null;
      if (target && target.isRegularItem?.() && !seen.has(target.id)) {
        seen.add(target.id);
        regularItems.push(target);
      }
    }
    if (!regularItems.length) {
      win?.alert("请先选中至少一篇文献条目。");
      return;
    }

    const pw = new Zotero.ProgressWindow();
    pw.changeHeadline("翻译条目标题为中文");
    const itemProg = new pw.ItemProgress(null, `正在翻译 ${regularItems.length} 篇标题...`);
    pw.show();

    let done = 0;
    let lastError = null;
    for (const it of regularItems) {
      try {
        await translateItemTitle(it);
        done++;
        itemProg.setProgress(Math.round((done / regularItems.length) * 100));
        itemProg.setText(`已完成 ${done}/${regularItems.length} 篇标题`);
      } catch (err) {
        lastError = err;
        Zotero.logError(err);
      }
    }
    if (lastError) {
      itemProg.setText(`完成 ${done}/${regularItems.length} 篇，部分失败：${lastError.message}`);
      pw.startCloseTimer(5000);
    } else {
      itemProg.setText(`已全部翻译为中文标题（共 ${done} 篇）`);
      pw.startCloseTimer(2500);
    }
  }

  async function restoreSelectedTitles() {
    const win = Zotero.getMainWindows()?.[0];
    const selected = win?.ZoteroPane?.getSelectedItems?.() || [];
    const seen = new Set();
    let count = 0;
    for (const it of selected) {
      const target = it.isRegularItem?.()
        ? it
        : it.parentItemID
          ? await Zotero.Items.getAsync(it.parentItemID)
          : null;
      if (target && target.isRegularItem?.() && !seen.has(target.id)) {
        seen.add(target.id);
        if (await restoreItemTitle(target)) count++;
      }
    }
    const pw = new Zotero.ProgressWindow();
    pw.changeHeadline("恢复原英文标题");
    const itemProg = new pw.ItemProgress(null, `已恢复 ${count} 篇条目的原英文标题`);
    itemProg.setProgress(100);
    pw.show();
    pw.startCloseTimer(2500);
  }

  async function translateSelectedLibraryItems(forceRetranslate = false) {
    const win = Zotero.getMainWindows()?.[0];
    const items = win?.ZoteroPane?.getSelectedItems?.() || [];
    const pdfAttachments = [];

    for (const item of items) {
      if (item.isAttachment() && item.attachmentContentType === "application/pdf") {
        if (!isTranslationAttachment(item)) pdfAttachments.push(item);
      } else if (item.isRegularItem()) {
        const best = await item.getBestAttachment();
        if (best && best.attachmentContentType === "application/pdf" && !isTranslationAttachment(best)) {
          pdfAttachments.push(best);
        }
      }
    }

    if (!pdfAttachments.length) {
      win?.alert("请先选中至少一篇包含 PDF 附件的文献条目。");
      return;
    }

    const pw = new Zotero.ProgressWindow();
    pw.changeHeadline("双语对照翻译 PDF");
    const itemProg = new pw.ItemProgress(
      null,
      `准备翻译 ${pdfAttachments.length} 篇文献...`
    );
    pw.show();

    let done = 0;
    let lastError = null;
    for (const att of pdfAttachments) {
      const title = att.getField("title") || "PDF";
      itemProg.setText(`[${done + 1}/${pdfAttachments.length}] ${title}`);
      try {
        await translateItemShared(att, forceRetranslate, (pct) => {
          if (pct !== null) itemProg.setProgress(pct);
        });
        done++;
        itemProg.setProgress(100);
      } catch (err) {
        lastError = err;
        Zotero.logError(err);
      }
    }

    if (lastError) {
      itemProg.setText(`完成 ${done}/${pdfAttachments.length} 篇，部分失败：${lastError.message}`);
      pw.startCloseTimer(6000);
    } else {
      itemProg.setText(`全部完成（共 ${done} 篇），双击原文献即可自动左右对照阅读。`);
      pw.startCloseTimer(3500);
    }
  }

  function bindPrefInput(doc, id, prefKey, isCheckbox = false) {
    const el = doc.getElementById(id);
    if (!el) return;
    const current = getPref(prefKey, isCheckbox ? false : "");
    if (isCheckbox) {
      el.checked = Boolean(current);
      el.addEventListener("change", () => setPref(prefKey, Boolean(el.checked)));
    } else {
      el.value = String(current ?? "");
      const eventName = el.tagName.toLowerCase() === "select" ? "change" : "input";
      el.addEventListener(eventName, () => setPref(prefKey, el.value));
    }
  }

  Zotero.BilingualReader = {
    async onStartup({ id, rootURI }) {
      state.pluginID = id;
      state.rootURI = rootURI;

      Zotero.Reader.registerEventListener("renderToolbar", handleRenderToolbar, id);

      state.menuID = Zotero.MenuManager.registerMenu({
        menuID: "zbt-library-translate-menu",
        pluginID: id,
        target: "main/library/item",
        menus: [
          {
            menuType: "menuitem",
            l10nID: "bilingual-reader-menu-translate",
            icon: rootURI + "content/icons/icon.svg",
            onCommand: () => translateSelectedLibraryItems(false),
          },
          {
            menuType: "menuitem",
            l10nID: "bilingual-reader-menu-retranslate",
            icon: rootURI + "content/icons/icon.svg",
            onCommand: () => translateSelectedLibraryItems(true),
          },
          {
            menuType: "menuitem",
            l10nID: "bilingual-reader-menu-translate-title",
            icon: rootURI + "content/icons/icon.svg",
            onCommand: () => translateSelectedTitles(),
          },
          {
            menuType: "menuitem",
            l10nID: "bilingual-reader-menu-restore-title",
            icon: rootURI + "content/icons/icon.svg",
            onCommand: () => restoreSelectedTitles(),
          },
        ],
      });

      state.prefPaneID = await Zotero.PreferencePanes.register({
        pluginID: id,
        id: "zotero-prefpane-bilingual-reader",
        label: "双语对照阅读器",
        image: rootURI + "content/icons/icon.svg",
        src: rootURI + "content/preferences.xhtml",
        scripts: [rootURI + "content/preferences.js"],
      });

      for (const win of Zotero.getMainWindows()) {
        await this.onMainWindowLoad(win);
      }
    },

    async onMainWindowLoad(win) {
      try {
        win?.MozXULElement?.insertFTLIfNeeded("zotero-bilingual-reader.ftl");
      } catch {}
    },

    async onMainWindowUnload(win) {},

    onPrefsLoad(win) {
      const doc = win.document;
      bindPrefInput(doc, "zbt-pref-engine", "engine");
      bindPrefInput(doc, "zbt-pref-apikey", "apiKey");
      bindPrefInput(doc, "zbt-pref-baseurl", "apiBaseUrl");
      bindPrefInput(doc, "zbt-pref-model", "apiModel");
      bindPrefInput(doc, "zbt-pref-prompt", "customPrompt");
      bindPrefInput(doc, "zbt-pref-langin", "langIn");
      bindPrefInput(doc, "zbt-pref-langout", "langOut");
      bindPrefInput(doc, "zbt-pref-qps", "qps");
      bindPrefInput(doc, "zbt-pref-splitmode", "splitMode");
      bindPrefInput(doc, "zbt-pref-autoopen", "autoOpenSplit", true);
      bindPrefInput(doc, "zbt-pref-sync", "syncScroll", true);
      bindPrefInput(doc, "zbt-pref-dual", "saveDualPdf", true);
      bindPrefInput(doc, "zbt-pref-titlemode", "titleDisplayMode");
      bindPrefInput(doc, "zbt-pref-autotitle", "autoTranslateTitle", true);
      bindPrefInput(doc, "zbt-pref-exe", "executablePath");

      const engineSel = doc.getElementById("zbt-pref-engine");
      const keyInput = doc.getElementById("zbt-pref-apikey");
      const baseInput = doc.getElementById("zbt-pref-baseurl");
      const modelInput = doc.getElementById("zbt-pref-model");
      const rowKey = doc.getElementById("zbt-row-apikey");
      const rowBase = doc.getElementById("zbt-row-baseurl");
      const rowModel = doc.getElementById("zbt-row-model");
      const rowPrompt = doc.getElementById("zbt-row-prompt");

      const updateVisibility = () => {
        const eng = engineSel?.value || "bing";
        const isFree = eng === "bing" || eng === "google" || eng === "siliconflowfree";
        const isOllama = eng === "ollama";
        const needsBase = eng === "openai" || eng === "openaicompatible" || isOllama;
        if (rowKey) rowKey.style.display = isFree || isOllama ? "none" : "flex";
        if (rowBase) rowBase.style.display = needsBase ? "flex" : "none";
        if (rowModel) rowModel.style.display = isFree ? "none" : "flex";
        if (rowPrompt) rowPrompt.style.display = isFree ? "none" : "flex";
      };
      updateVisibility();

      engineSel?.addEventListener("change", () => {
        const eng = engineSel.value;
        if (eng === "deepseek") {
          modelInput.value = "deepseek-chat";
          setPref("apiModel", "deepseek-chat");
        } else if (eng === "gemini") {
          modelInput.value = "gemini-2.5-flash";
          setPref("apiModel", "gemini-2.5-flash");
        } else if (eng === "ollama") {
          baseInput.value = "http://127.0.0.1:11434";
          modelInput.value = "qwen3.5:4b";
          setPref("apiBaseUrl", baseInput.value);
          setPref("apiModel", modelInput.value);
        }
        updateVisibility();
      });

      const importBtn = doc.getElementById("zbt-pref-import-zpt");
      const importStatus = doc.getElementById("zbt-pref-import-status");
      importBtn?.addEventListener("click", () => {
        try {
          const zptPrefix = "extensions.zotero.ZoteroPDFTranslate.";
          let endpoint = String(Zotero.Prefs.get(zptPrefix + "customGPT3.endPoint", true) || "").trim();
          const zptModel = String(Zotero.Prefs.get(zptPrefix + "customGPT3.model", true) || "").trim();
          const serviceName = String(Zotero.Prefs.get(zptPrefix + "renameServices.customgpt3", true) || "Translate for Zotero").trim();
          let secretMap = {};
          try {
            const rawSecret = Zotero.Prefs.get(zptPrefix + "secret", true);
            if (rawSecret) secretMap = JSON.parse(rawSecret);
          } catch {}

          const zptKey = String(secretMap.customgpt3 || secretMap.openai || secretMap.deepseek || "").trim();
          if (!endpoint) {
            importStatus.textContent = "未检测到 Translate for Zotero 的 customGPT3 接口地址。";
            return;
          }
          endpoint = endpoint.replace(/\/chat\/completions\/?$/i, "").replace(/\/+$/, "");

          engineSel.value = "openaicompatible";
          setPref("engine", "openaicompatible");
          baseInput.value = endpoint;
          setPref("apiBaseUrl", endpoint);
          if (zptModel) {
            modelInput.value = zptModel;
            setPref("apiModel", zptModel);
          }
          const finalKey = zptKey || "free";
          keyInput.value = finalKey;
          setPref("apiKey", finalKey);

          updateVisibility();
          importStatus.textContent = `已导入「${serviceName}」(${zptModel || "默认模型"})，回到论文点「重译」即可生效！`;
        } catch (err) {
          importStatus.textContent = `导入失败：${err.message}`;
        }
      });

      const testBtn = doc.getElementById("zbt-pref-test-btn");
      const statusEl = doc.getElementById("zbt-pref-test-status");
      testBtn?.addEventListener("click", async () => {
        statusEl.textContent = "正在检测本地排版引擎...";
        try {
          const exe = await resolveExecutablePath();
          const proc = await Subprocess.call({
            command: exe,
            arguments: ["--version"],
            stderr: "stdout",
          });
          let out = "";
          let chunk;
          while ((chunk = await proc.stdout.readString())) out += chunk;
          const { exitCode } = await proc.wait();
          if (exitCode === 0) {
            statusEl.textContent = `引擎就绪：${out.trim() || exe}`;
          } else {
            statusEl.textContent = `检测异常（退出码 ${exitCode}）：${out.trim()}`;
          }
        } catch (err) {
          statusEl.textContent = `检测失败：${err.message}`;
        }
      });
    },

    onShutdown() {
      if (state.menuID) {
        try {
          Zotero.MenuManager.unregisterMenu(state.menuID);
        } catch {}
      }
      for (const reader of Zotero.Reader?._readers || []) {
        const session = state.sessions.get(reader);
        if (session) {
          try {
            session.destroy();
          } catch {}
        }
      }
      delete Zotero.BilingualReader;
    },
  };
})();
