#!/usr/bin/env python3
"""Extract two-column academic PDFs in true reading order, stitch cross-column
and cross-page broken sentences, and translate into coherent Chinese JSON.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import as_completed
import json
from pathlib import Path
import re
import statistics
import sys
import threading
import time
from urllib.parse import urlparse

import httpx
import pymupdf

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

ACADEMIC_SYSTEM_PROMPT = (
    "你是严谨的学术文献英译中专家。请将用户提供的英文学术段落翻译为自然、准确、地道、前后连贯的中文学术文本。\n"
    "要求：\n"
    "1. 参考紧接其后的上文末尾语境（如有），确保指代、句式和专业术语前后一致；但**绝对不要**重复翻译上文内容。\n"
    "2. 保留数字、单位、文献引用（如 [1]、Smith et al., 2020）、公式变量（如 x、u(x,ω)、λ、μ）与百分比。\n"
    "3. 只输出最终中文译文，不要加“译文：”、注释、解释或 Markdown 代码块。"
)

CONTINUE_END_WORDS = (
    "and",
    "or",
    "of",
    "in",
    "on",
    "at",
    "to",
    "for",
    "with",
    "by",
    "as",
    "from",
    "that",
    "which",
    "where",
    "when",
    "the",
    "a",
    "an",
    "into",
    "than",
    "via",
    "between",
)

HEADER_FOOTER_RE = re.compile(
    r"^(?:\d{1,4}|Contents lists available.*|journal homepage:.*|Available online.*|ELSEVIER)$",
    re.I,
)
FOOTNOTE_RE = re.compile(
    r"^(?:[∗*†‡]\s*)?(?:Corresponding author|E-mail address|Email:|https?://doi\.org|©\s*\d{4}|Received\s+\d|0886-7798)",
    re.I,
)
CAPTION_RE = re.compile(
    r"^(?:Fig\.?|Figure|Table|Scheme|Algorithm|Plate)\s+\d+[\.:]?(?:\s|$)",
    re.I,
)
HEADING_RE = re.compile(
    r"^(?:\d+(?:\.\d+)*\.?\s+\S|Abstract$|Keywords:?$|Introduction$|Conclusions?$|Acknowledgements?$|References$|Appendix\b)",
    re.I,
)


def emit_progress(pct: int, msg: str) -> None:
    print(f"PROGRESS {pct} {msg}", flush=True)


def normalize_ligatures(text: str) -> str:
    return (
        text.replace("\ufb01", "fi")
        .replace("\ufb02", "fl")
        .replace("\ufb00", "ff")
        .replace("\ufb03", "ffi")
        .replace("\ufb04", "ffl")
        .replace("\u00a0", " ")
    )


def join_block_lines(lines: list[dict]) -> str:
    parts: list[str] = []
    for line in lines:
        spans = line.get("spans", [])
        raw = "".join(normalize_ligatures(s.get("text", "")) for s in spans)
        raw = re.sub(r"\s+", " ", raw).strip()
        if not raw:
            continue
        if not parts:
            parts.append(raw)
            continue
        prev = parts[-1]
        if prev.endswith("-") and len(prev) >= 2 and prev[-2].isalpha() and raw[0].islower():
            parts[-1] = prev[:-1] + raw
        else:
            parts.append(raw)
    text = " ".join(parts)
    return re.sub(r"\s+", " ", text).strip()


def block_font_metrics(block: dict) -> tuple[float, bool]:
    sizes: list[float] = []
    bold_chars = 0
    total_chars = 0
    for line in block.get("lines", []):
        for s in line.get("spans", []):
            txt = s.get("text", "").strip()
            if not txt:
                continue
            n = len(txt)
            total_chars += n
            sizes.append(float(s.get("size", 10.0)))
            font_name = str(s.get("font", "")).lower()
            flags = int(s.get("flags", 0))
            if "bold" in font_name or "black" in font_name or (flags & 16):
                bold_chars += n
    avg_size = statistics.median(sizes) if sizes else 10.0
    is_bold = total_chars > 0 and (bold_chars / total_chars) >= 0.65
    return avg_size, is_bold


def sort_two_column_blocks(blocks: list[dict], page_w: float) -> list[dict]:
    mid_x = page_w * 0.5
    full_blocks: list[dict] = []
    narrow_blocks: list[dict] = []

    for b in blocks:
        x0, y0, x1, y1 = b["bbox"]
        w = x1 - x0
        is_full = (x0 < mid_x - 24 and x1 > mid_x + 24 and w > page_w * 0.44)
        if is_full:
            full_blocks.append(b)
        else:
            narrow_blocks.append(b)

    full_blocks.sort(key=lambda b: (b["bbox"][1], b["bbox"][0]))

    def order_zone(zone_blocks: list[dict]) -> list[dict]:
        left = [b for b in zone_blocks if (b["bbox"][0] + b["bbox"][2]) * 0.5 < mid_x]
        right = [b for b in zone_blocks if (b["bbox"][0] + b["bbox"][2]) * 0.5 >= mid_x]
        left.sort(key=lambda b: (b["bbox"][1], b["bbox"][0]))
        right.sort(key=lambda b: (b["bbox"][1], b["bbox"][0]))
        return left + right

    ordered: list[dict] = []
    prev_y = -1e9
    for fb in full_blocks:
        fy0, fy1 = fb["bbox"][1], fb["bbox"][3]
        zone = [b for b in narrow_blocks if prev_y <= b["bbox"][1] < fy0]
        ordered.extend(order_zone(zone))
        ordered.append(fb)
        prev_y = max(prev_y, fy0)

    tail = [b for b in narrow_blocks if b["bbox"][1] >= prev_y]
    ordered.extend(order_zone(tail))
    return ordered


def looks_like_equation(text: str) -> bool:
    if len(text) > 160 or len(text) < 2:
        return False
    if re.search(r"\(\d+\)\s*$", text) and len(text) < 120:
        return True
    alpha = sum(c.isalpha() and c.isascii() for c in text)
    math_chars = sum(c in "=∑∫∂∇√±×÷≤≥≈≠ωλπμσφρδ()" for c in text)
    if math_chars >= 2 and alpha < len(text) * 0.55:
        return True
    return False


def classify_block(
    text: str,
    bbox: tuple[float, float, float, float],
    font_size: float,
    is_bold: bool,
    body_fs: float,
    page_w: float,
    page_h: float,
) -> str | None:
    x0, y0, x1, y1 = bbox
    if not text:
        return None

    # Running headers & footers
    if y0 < page_h * 0.055 or y1 > page_h * 0.945:
        if len(text) <= 150 or HEADER_FOOTER_RE.match(text):
            return None
    if HEADER_FOOTER_RE.match(text):
        return None
    if y0 < page_h * 0.085 and len(text) < 120 and ("et al." in text or re.search(r"\b(?:19|20)\d{2}\b", text)):
        if not text.endswith(".") and not CAPTION_RE.match(text):
            return None

    if FOOTNOTE_RE.match(text):
        return "footnote"
    if CAPTION_RE.match(text):
        return "caption"
    if y0 > page_h * 0.68 and font_size <= body_fs * 0.86 and len(text) < 350:
        return "footnote"
    if looks_like_equation(text):
        return "equation"
    if len(text) <= 180 and (
        font_size >= body_fs * 1.12
        or (is_bold and HEADING_RE.match(text) and not text.endswith("."))
        or (HEADING_RE.match(text) and len(text) <= 95 and not text.endswith("."))
    ):
        return "heading"
    if font_size <= body_fs * 0.80 and len(text) < 260 and y0 < page_h * 0.42:
        # Author affiliations near title
        return "footnote"
    return "body"


def extract_and_stitch(pdf_path: Path) -> tuple[int, list[dict], int]:
    doc = pymupdf.open(str(pdf_path))
    page_count = len(doc)

    # First pass: estimate body font size
    body_sizes: list[float] = []
    raw_pages: list[tuple[float, float, list[dict]]] = []
    for page in doc:
        pdict = page.get_text("dict")
        pw, ph = float(page.rect.width), float(page.rect.height)
        tblocks = [b for b in pdict.get("blocks", []) if b.get("type") == 0 and b.get("lines")]
        raw_pages.append((pw, ph, tblocks))
        for b in tblocks:
            txt = join_block_lines(b["lines"])
            if len(txt) >= 80:
                fs, _ = block_font_metrics(b)
                body_sizes.append(fs)

    body_fs = statistics.median(body_sizes) if body_sizes else 9.5

    # Second pass: order blocks and classify
    ordered_items: list[dict] = []
    for pno, (pw, ph, tblocks) in enumerate(raw_pages, start=1):
        sorted_blocks = sort_two_column_blocks(tblocks, pw)
        for b in sorted_blocks:
            txt = join_block_lines(b["lines"])
            fs, is_bold = block_font_metrics(b)
            kind = classify_block(txt, tuple(b["bbox"]), fs, is_bold, body_fs, pw, ph)
            if not kind:
                continue
            ordered_items.append(
                {
                    "kind": kind,
                    "page": pno,
                    "en": txt,
                }
            )

    # Third pass: stitch broken sentences across columns and pages
    def is_sentence_complete(text: str) -> bool:
        t = text.rstrip()
        if not t:
            return True
        if t.endswith(("-", ",", ";", ":")):
            return False
        if t.endswith((".", "!", "?", ".”", ".'", ".)", ".]", "…", "。", "！", "？")):
            return True
        return False

    def looks_like_continuation(prev_text: str, next_text: str) -> bool:
        p = prev_text.rstrip()
        n = next_text.lstrip()
        if not p or not n or len(p) < 18:
            return False
        if is_sentence_complete(p):
            return False
        if n[0].islower() or n[0].isdigit() or n[0] in "(,[;—%":
            return True
        last_word = re.sub(r"[^A-Za-z]+$", "", p.split()[-1]).lower() if p.split() else ""
        if p.endswith((",", "-")) or last_word in CONTINUE_END_WORDS:
            return True
        return False

    merged: list[dict] = []
    open_para: dict | None = None
    held: list[dict] = []
    stitched_count = 0

    def flush_open():
        nonlocal open_para, held
        if open_para is not None:
            merged.append(open_para)
            open_para = None
        if held:
            merged.extend(held)
            held = []

    for item in ordered_items:
        kind = item["kind"]
        if kind == "body":
            if open_para is None:
                open_para = {
                    "kind": "body",
                    "pageStart": item["page"],
                    "pageEnd": item["page"],
                    "stitched": False,
                    "en": item["en"],
                }
            elif looks_like_continuation(open_para["en"], item["en"]):
                prev_en = open_para["en"].rstrip()
                next_en = item["en"].lstrip()
                if prev_en.endswith("-") and len(prev_en) >= 2 and prev_en[-2].isalpha() and next_en[0].islower():
                    open_para["en"] = prev_en[:-1] + next_en
                else:
                    open_para["en"] = prev_en + " " + next_en
                open_para["pageEnd"] = item["page"]
                open_para["stitched"] = True
                stitched_count += 1
            else:
                flush_open()
                open_para = {
                    "kind": "body",
                    "pageStart": item["page"],
                    "pageEnd": item["page"],
                    "stitched": False,
                    "en": item["en"],
                }
        elif kind == "heading":
            # Flush any open paragraph and held notes before starting a new section
            flush_open()
            merged.append(
                {
                    "kind": "heading",
                    "pageStart": item["page"],
                    "pageEnd": item["page"],
                    "stitched": False,
                    "en": item["en"],
                }
            )
        else:
            # caption, footnote, equation
            if open_para is not None and not is_sentence_complete(open_para["en"]):
                held.append(
                    {
                        "kind": kind,
                        "pageStart": item["page"],
                        "pageEnd": item["page"],
                        "stitched": False,
                        "en": item["en"],
                    }
                )
            else:
                flush_open()
                merged.append(
                    {
                        "kind": kind,
                        "pageStart": item["page"],
                        "pageEnd": item["page"],
                        "stitched": False,
                        "en": item["en"],
                    }
                )

    flush_open()
    for idx, p in enumerate(merged):
        p["id"] = idx
    return page_count, merged, stitched_count


def split_chunks(text: str, max_chars: int) -> list[str]:
    if len(text) <= max_chars:
        return [text]
    sentences = re.split(r"(?<=[.!?])\s+", text)
    chunks: list[str] = []
    cur = ""
    for s in sentences:
        if not s:
            continue
        if len(s) > max_chars:
            if cur:
                chunks.append(cur)
                cur = ""
            for i in range(0, len(s), max_chars):
                chunks.append(s[i : i + max_chars])
            continue
        candidate = f"{cur} {s}".strip() if cur else s
        if len(candidate) <= max_chars:
            cur = candidate
        else:
            chunks.append(cur)
            cur = s
    if cur:
        chunks.append(cur)
    return chunks


def normalize_chat_url(engine: str, base_url: str) -> str:
    raw = (base_url or "").strip().rstrip("/")
    if engine == "deepseek":
        raw = raw or "https://api.deepseek.com/v1"
    elif engine == "gemini":
        raw = raw or "https://generativelanguage.googleapis.com/v1beta/openai"
    elif engine == "openai":
        raw = raw or "https://api.openai.com/v1"
    elif engine == "ollama":
        raw = raw or "http://127.0.0.1:11434"
        if not raw.endswith("/v1") and not raw.endswith("/chat/completions"):
            raw = raw + "/v1"

    if raw.endswith("/chat/completions"):
        return raw
    parsed = urlparse(raw)
    if not parsed.path or parsed.path == "/":
        return raw + "/v1/chat/completions"
    return raw + "/chat/completions"


class OpenAICompatRunner:
    def __init__(
        self,
        endpoint: str,
        api_key: str,
        model: str,
        system_prompt: str,
        engine: str = "openaicompatible",
    ):
        self.endpoint = endpoint
        self.api_key = api_key or "free"
        self.model = model or "gpt-4o-mini"
        self.system_prompt = system_prompt
        self.engine = engine

    @staticmethod
    def _strip_think(content: str) -> str:
        cleaned = re.sub(r"<think>[\s\S]*?</think>", "", content or "", flags=re.I)
        cleaned = re.sub(r"</?think>", "", cleaned, flags=re.I)
        return cleaned.strip()

    def translate(self, text: str, context_tail: str = "") -> str:
        user_msg = text
        if context_tail:
            user_msg = f"【上文末尾语境（仅供参考，勿重复翻译）】\n{context_tail}\n\n【当前待翻译段落】\n{text}"

        messages = [
            {"role": "system", "content": self.system_prompt},
            {"role": "user", "content": user_msg},
        ]
        use_ollama_native = self.engine == "ollama"
        native_url = re.sub(r"(?:/v1)?/chat/completions$", "/api/chat", self.endpoint)

        last_err: Exception | None = None
        for attempt in range(4):
            try:
                with httpx.Client(timeout=120.0) as client:
                    if use_ollama_native:
                        ollama_payload = {
                            "model": self.model,
                            "messages": messages,
                            "stream": False,
                            "think": False,
                            "options": {"temperature": 0.3},
                        }
                        resp = client.post(native_url, json=ollama_payload)
                        if resp.status_code in (400, 404):
                            use_ollama_native = False
                        else:
                            if resp.status_code == 429 or resp.status_code >= 500:
                                time.sleep(min(20, 2 * (2**attempt)))
                                last_err = RuntimeError(f"HTTP {resp.status_code}")
                                continue
                            resp.raise_for_status()
                            data = resp.json()
                            content = data.get("message", {}).get("content", "")
                            return self._strip_think(content)

                    payload = {
                        "model": self.model,
                        "messages": messages,
                        "temperature": 0.3,
                    }
                    headers = {
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {self.api_key}",
                    }
                    resp = client.post(self.endpoint, json=payload, headers=headers)
                    if resp.status_code == 429 or resp.status_code >= 500:
                        time.sleep(min(20, 2 * (2**attempt)))
                        last_err = RuntimeError(f"HTTP {resp.status_code}")
                        continue
                    resp.raise_for_status()
                    data = resp.json()
                    content = data["choices"][0]["message"]["content"]
                    return self._strip_think(content)
            except Exception as exc:
                last_err = exc
                time.sleep(min(15, 1.5 * (2**attempt)))
        raise RuntimeError(f"翻译接口请求失败：{last_err}")

    def translate_batch(
        self, items: list[tuple[int, str]], context_tail: str = ""
    ) -> list[tuple[int, str]]:
        if len(items) == 1:
            idx, txt = items[0]
            return [(idx, self.translate(txt, context_tail))]

        numbered = "\n\n".join(
            f"[P{k + 1}] {txt}" for k, (_, txt) in enumerate(items)
        )
        prefix = (
            "请按顺序逐段将以下带编号的学术段落翻译为自然连贯的中文。"
            "严格在每段译文开头保留原编号标记 [P1]、[P2]...（不可省略、合并或改动编号），仅输出译文。\n\n"
        )
        if context_tail:
            prefix += f"【上文末尾语境（仅供参考，勿重复翻译）】\n{context_tail}\n\n"

        raw = self.translate(prefix + numbered, "")
        parsed: dict[int, str] = {}
        for m in re.finditer(
            r"(?:^|\n)\s*\[P(\d+)\]\s*(.*?)(?=(?:\n\s*\[P\d+\]\s*)|\Z)",
            raw,
            re.S,
        ):
            parsed[int(m.group(1))] = m.group(2).strip()

        results: list[tuple[int, str]] = []
        for k, (idx, txt) in enumerate(items):
            zh = parsed.get(k + 1, "").strip()
            if not zh:
                prev_ctx = items[k - 1][1][-180:] if k > 0 else context_tail
                zh = self.translate(txt, prev_ctx)
            results.append((idx, zh))
        return results


def create_pdf2zh_free_translator(engine: str, lang_in: str, lang_out: str, qps: int):
    from pdf2zh_next.config.model import SettingsModel
    from pdf2zh_next.config.model import TranslationSettings
    from pdf2zh_next.config.translate_engine_model import BingSettings
    from pdf2zh_next.config.translate_engine_model import GoogleSettings
    from pdf2zh_next.config.translate_engine_model import SiliconFlowFreeSettings
    from pdf2zh_next.translator import get_translator

    eng_map = {
        "bing": BingSettings(),
        "google": GoogleSettings(),
        "siliconflowfree": SiliconFlowFreeSettings(),
    }
    settings = SettingsModel(
        translation=TranslationSettings(
            lang_in=lang_in,
            lang_out=lang_out,
            qps=max(1, qps),
        ),
        translate_engine_settings=eng_map.get(engine, BingSettings()),
    )
    settings.validate_settings()
    return get_translator(settings)


def should_skip_translation(p: dict, in_references: bool) -> bool:
    txt = p["en"].strip()
    if p["kind"] == "equation":
        return True
    if in_references and p["kind"] != "heading":
        return True
    if p["kind"] == "footnote" and re.match(r"^(?:https?://|E-mail|Email:|©\s*\d{4})", txt, re.I) and len(txt) < 180:
        return True
    return False


def emit_patch(updates: list[tuple[int, str]]) -> None:
    if not updates:
        return
    print(
        "PATCH " + json.dumps({"items": [[i, z] for i, z in updates]}, ensure_ascii=True),
        flush=True,
    )


def build_llm_batches(
    paragraphs: list[dict], target_indices: list[int], max_paras: int = 5, max_chars: int = 1400
) -> list[list[tuple[int, str]]]:
    batches: list[list[tuple[int, str]]] = []
    cur: list[tuple[int, str]] = []
    cur_chars = 0
    for idx in target_indices:
        txt = paragraphs[idx]["en"]
        if cur and (len(cur) >= max_paras or (cur_chars + len(txt) > max_chars)):
            batches.append(cur)
            cur = []
            cur_chars = 0
        cur.append((idx, txt))
        cur_chars += len(txt)
    if cur:
        batches.append(cur)
    return batches


def translate_paragraphs(
    paragraphs: list[dict],
    args: argparse.Namespace,
    out_path: Path | None = None,
    page_count: int = 0,
    stitched_count: int = 0,
) -> list[dict]:
    engine = (args.engine or "bing").strip().lower()
    total = len(paragraphs)
    if total == 0:
        if out_path is not None:
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(
                json.dumps(
                    {
                        "version": "1.2.1",
                        "engine": args.engine,
                        "pageCount": page_count,
                        "stitchedCount": stitched_count,
                        "paragraphs": paragraphs,
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            print(f"READY {out_path}", flush=True)
        return paragraphs

    # Pre-mark items that should stay verbatim (equations, bibliography entries, pure URLs)
    skip_flags: list[bool] = []
    in_references = False
    for p in paragraphs:
        if p["kind"] == "heading" and re.match(r"^(?:\d+(?:\.\d+)*\.?\s+)?References$", p["en"].strip(), re.I):
            in_references = True
        elif p["kind"] == "heading" and re.match(r"^(?:\d+(?:\.\d+)*\.?\s+)?Appendix\b", p["en"].strip(), re.I):
            in_references = False
        skip = should_skip_translation(p, in_references)
        skip_flags.append(skip)
        p["zh"] = p["en"] if skip else ""

    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(
            json.dumps(
                {
                    "version": "1.2.1",
                    "engine": args.engine,
                    "pageCount": page_count,
                    "stitchedCount": stitched_count,
                    "paragraphs": paragraphs,
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        print(f"READY {out_path}", flush=True)

    target_indices = [i for i, skip in enumerate(skip_flags) if not skip]
    target_total = len(target_indices)
    if target_total == 0:
        return paragraphs

    llm_engines = {"openaicompatible", "deepseek", "openai", "gemini", "ollama"}
    sys_prompt = ACADEMIC_SYSTEM_PROMPT
    if args.custom_prompt:
        sys_prompt = f"{sys_prompt}\n补充要求：{args.custom_prompt.strip()}"

    if engine in llm_engines:
        batches = build_llm_batches(paragraphs, target_indices)
        emit_progress(
            20,
            f"已合并断句并智能分组（共 {target_total} 段 -> {len(batches)} 批），正在启动 {engine}...",
        )
        endpoint = normalize_chat_url(engine, args.base_url)
        runner = OpenAICompatRunner(endpoint, args.api_key, args.model, sys_prompt, engine=engine)
        workers = 1 if engine == "ollama" else max(1, min(int(args.qps or 4), 4))

        def work_batch(b_items: list[tuple[int, str]]) -> list[tuple[int, str]]:
            first_idx = b_items[0][0]
            ctx = ""
            if first_idx > 0 and paragraphs[first_idx - 1]["kind"] in ("body", "heading"):
                ctx = paragraphs[first_idx - 1]["en"][-180:]
            return runner.translate_batch(b_items, ctx)

        done = 0
        with ThreadPoolExecutor(max_workers=workers) as ex:
            futures = [ex.submit(work_batch, b) for b in batches]
            for fut in as_completed(futures):
                results = fut.result()
                for idx, zh in results:
                    paragraphs[idx]["zh"] = zh
                emit_patch(results)
                done += len(results)
                pct = 25 + int((done / target_total) * 72)
                emit_progress(pct, f"边翻边看进行中 ({done}/{target_total})...")
    else:
        emit_progress(22, f"已完成跨页拼句（共 {target_total} 段待译），正在初始化 {engine} 翻译...")
        max_len = 850 if engine == "bing" else (3600 if engine == "google" else 2800)
        workers = max(1, min(int(args.qps or 4), 4))
        tls = threading.local()

        def get_thread_translator():
            tr = getattr(tls, "translator", None)
            if tr is not None:
                return tr
            tr = create_pdf2zh_free_translator(engine, args.lang_in, args.lang_out, args.qps or 4)
            if engine == "bing":
                orig_find_sid = tr.find_sid
                sid_cache = {"val": None, "ts": 0.0}

                def cached_find_sid():
                    now = time.monotonic()
                    if sid_cache["val"] is not None and (now - sid_cache["ts"]) < 300.0:
                        return sid_cache["val"]
                    sid_cache["val"] = orig_find_sid()
                    sid_cache["ts"] = now
                    return sid_cache["val"]

                orig_do_translate = tr.do_translate

                def fast_do_translate(text, rate_limit_params=None):
                    try:
                        return orig_do_translate(text, rate_limit_params)
                    except Exception:
                        sid_cache["val"] = None
                        return orig_do_translate(text, rate_limit_params)

                tr.find_sid = cached_find_sid
                tr.do_translate = fast_do_translate
            tls.translator = tr
            return tr

        # Warm up once on main thread so config/session errors surface immediately
        _ = get_thread_translator()

        def work_free(idx: int) -> tuple[int, str]:
            tr = get_thread_translator()
            p = paragraphs[idx]
            chunks = split_chunks(p["en"], max_len)
            out_parts = []
            for ch in chunks:
                if engine == "siliconflowfree":
                    zh_part = tr.llm_translate(
                        f"You are a professional academic translator. Translate into fluent {args.lang_out}, output translation only:\n\n{ch}"
                    )
                else:
                    zh_part = tr.translate(ch)
                out_parts.append((zh_part or "").strip())
            return idx, "".join(out_parts) if engine == "siliconflowfree" else " ".join(out_parts)

        done = 0
        with ThreadPoolExecutor(max_workers=workers) as ex:
            futures = {ex.submit(work_free, i): i for i in target_indices}
            for fut in as_completed(futures):
                idx = futures[fut]
                try:
                    _, zh = fut.result()
                    paragraphs[idx]["zh"] = zh
                except Exception as exc:
                    zh = f"[该段翻译失败: {exc}]"
                    paragraphs[idx]["zh"] = zh
                emit_patch([(idx, zh)])
                done += 1
                pct = 25 + int((done / target_total) * 72)
                emit_progress(pct, f"边翻边看进行中 ({done}/{target_total})...")

    return paragraphs


def main() -> int:
    parser = argparse.ArgumentParser(description="Reflow & stitch academic PDF for bilingual reading")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--engine", default="bing")
    parser.add_argument("--lang-in", default="en")
    parser.add_argument("--lang-out", default="zh")
    parser.add_argument("--api-key", nargs="?", const="", default="")
    parser.add_argument("--base-url", nargs="?", const="", default="")
    parser.add_argument("--model", nargs="?", const="", default="")
    parser.add_argument("--custom-prompt", nargs="?", const="", default="")
    parser.add_argument("--qps", type=int, default=4)
    args = parser.parse_args()

    pdf_path = Path(args.input)
    if not pdf_path.is_file():
        raise FileNotFoundError(f"PDF not found: {pdf_path}")

    emit_progress(10, "正在解析双栏版式并合并跨栏/跨页断句...")
    page_count, paragraphs, stitched_count = extract_and_stitch(pdf_path)

    out_path = Path(args.output)
    translate_paragraphs(
        paragraphs,
        args,
        out_path=out_path,
        page_count=page_count,
        stitched_count=stitched_count,
    )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": "1.2.1",
        "engine": args.engine,
        "pageCount": page_count,
        "stitchedCount": stitched_count,
        "paragraphs": paragraphs,
    }
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    emit_progress(99, "连贯译文生成完成")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
