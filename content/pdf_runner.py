#!/usr/bin/env python3
"""Wrapper entrypoint for pdf2zh_next that hardens local/LAN Ollama calls:
- bypasses system/Clash proxies for private/LAN hosts (trust_env=False)
- sets a sane HTTP timeout so single requests cannot hang indefinitely
- clones options per call, caps num_predict, boosts num_ctx & repeat_penalty
- disables thinking mode (think=False) and strips stray <think> tags
"""

from __future__ import annotations

import ipaddress
import re
import sys
from urllib.parse import urlparse


def _is_private_or_local_host(host: str | None) -> bool:
    if not host:
        return True
    parsed = urlparse(host if "://" in host else f"http://{host}")
    hostname = (parsed.hostname or "").strip().lower()
    if not hostname or hostname in ("localhost", "::1"):
        return True
    if hostname.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(hostname)
        return ip.is_private or ip.is_loopback or ip.is_link_local
    except ValueError:
        return False


def _calc_prompt_chars(messages) -> int:
    total = 0
    if not messages:
        return 0
    for m in messages:
        if isinstance(m, dict):
            total += len(str(m.get("content", "")))
        else:
            total += len(str(getattr(m, "content", "")))
    return total


_PATCHED = False


def _patch_ollama_and_cot() -> None:
    global _PATCHED
    if _PATCHED:
        return
    _PATCHED = True

    try:
        import httpx  # type: ignore
        import ollama  # type: ignore

        orig_init = ollama.Client.__init__
        orig_chat = ollama.Client.chat

        def _safe_init(self, host: str | None = None, **kwargs):
            kwargs.setdefault("timeout", 120.0)
            if _is_private_or_local_host(host):
                kwargs.setdefault("trust_env", False)
            return orig_init(self, host=host, **kwargs)

        def _fast_chat(self, *args, **kwargs):
            opts = dict(kwargs.get("options") or {})
            msgs = kwargs.get("messages")
            if msgs is None and len(args) > 1:
                msgs = args[1]
            prompt_chars = _calc_prompt_chars(msgs)
            opts["num_predict"] = min(max(384, int(prompt_chars * 1.2)), 1536)
            opts["num_ctx"] = max(int(opts.get("num_ctx") or 0), 3072)
            opts["repeat_penalty"] = max(float(opts.get("repeat_penalty") or 0), 1.15)
            if opts.get("temperature") in (None, 0, 0.0):
                opts["temperature"] = 0.15
            kwargs["options"] = opts

            added_think = False
            if kwargs.get("think") is None:
                kwargs["think"] = False
                added_think = True
            if kwargs.get("keep_alive") is None:
                kwargs["keep_alive"] = "5m"

            try:
                return orig_chat(self, *args, **kwargs)
            except ollama.ResponseError as exc:
                if added_think and "think" in str(exc).lower():
                    kwargs.pop("think", None)
                    return orig_chat(self, *args, **kwargs)
                raise
            except httpx.TimeoutException:
                retry_opts = dict(opts)
                retry_opts["repeat_penalty"] = 1.25
                retry_opts["num_predict"] = min(retry_opts["num_predict"], 1024)
                kwargs["options"] = retry_opts
                return orig_chat(self, *args, **kwargs)

        ollama.Client.__init__ = _safe_init
        ollama.Client.chat = _fast_chat
    except ImportError:
        pass

    try:
        from pdf2zh_next.translator.base_translator import BaseTranslator

        def _clean_cot_content(self, content: str) -> str:
            cleaned = re.sub(r"<think>[\s\S]*?</think>", "", content or "", flags=re.I)
            cleaned = re.sub(r"</?think>", "", cleaned, flags=re.I)
            cleaned = re.sub(r"<\s*style\b[^>]*/\s*>", "", cleaned, flags=re.I)
            if "--disable-rich-text-translate" in sys.argv:
                cleaned = re.sub(r"<\s*/?\s*style\b[^>]*>", "", cleaned, flags=re.I)
            cleaned = re.sub(
                r"<\s*/?\s*(?:b|i|em|strong|u|span|br|p)\b[^>]*>",
                "",
                cleaned,
                flags=re.I,
            )
            return cleaned.strip()

        BaseTranslator._remove_cot_content = _clean_cot_content
    except ImportError:
        pass

    try:
        from pdf2zh_next.translator.translator_impl.ollama import OllamaTranslator

        _orig_ollama_do_translate = getattr(OllamaTranslator.do_translate, "__wrapped__", OllamaTranslator.do_translate)
        _orig_ollama_do_llm = getattr(OllamaTranslator.do_llm_translate, "__wrapped__", OllamaTranslator.do_llm_translate)

        def _compact_prompt(self, text: str):
            return [
                {
                    "role": "user",
                    "content": (
                        f"You are a senior civil & geotechnical engineering academic translator. "
                        f"First parse the English sentence backbone, clauses, prepositional phrases (e.g. 'in addition to / additional to X, Y'), and passive/participle logic, "
                        f"then translate into concise, idiomatic academic {self.lang_out}. "
                        f"If a sentence is cut mid-way at a column/page break, continue smoothly without adding extra periods; "
                        f"preserve any existing placeholder tokens unchanged; output translation only:\n\n{text}"
                    ),
                }
            ]

        def _should_skip_text(text: str) -> bool:
            s = (text or "").strip()
            if not s:
                return True
            if re.match(r"^(?:https?://|doi:\s*|E-?mail:|©\s*\d{4})", s, re.I) and len(s) < 160:
                return True
            if len(s) < 480 and (
                re.match(r"^[A-Z][a-zA-Z\-]+,\s+[A-Z]\..*\(\d{4}\)\.", s)
                or re.match(r"^\[\d+\]\s+[A-Z].*(?:19|20)\d{2}", s)
                or re.search(r"\bpp?\.\s*\d+\s*[-–]\s*\d+", s)
                or (len(s) < 120 and re.match(r"^[A-Z]\.\s+[A-Z][a-zA-Z\-]+\s+et\s+al\.?$", s))
            ):
                return True
            prose_only = re.sub(r"\{v\d+\}|[\d\s\.,;:()\[\]\-+=/*%<>'\"]+", "", s)
            return len(prose_only) < 8

        def _smart_ollama_do_translate(self, text, rate_limit_params: dict = None) -> str:
            if _should_skip_text(text):
                return text
            for attempt in range(2):
                try:
                    return _orig_ollama_do_translate(self, text, rate_limit_params)
                except Exception:
                    if attempt == 0:
                        continue
                    return text
            return text

        def _extract_source_from_llm_prompt(prompt_text: str) -> str:
            for marker in ("Now translate the following text:", "\n\nInput:\n\n"):
                idx = prompt_text.rfind(marker)
                if idx != -1:
                    return prompt_text[idx + len(marker) :].strip()
            return prompt_text

        def _safe_ollama_do_llm(self, text, rate_limit_params: dict = None):
            if text is None:
                return None
            for attempt in range(2):
                try:
                    return _orig_ollama_do_llm(self, text, rate_limit_params)
                except Exception:
                    if attempt == 0:
                        continue
                    return _extract_source_from_llm_prompt(text)
            return _extract_source_from_llm_prompt(text)

        OllamaTranslator.prompt = _compact_prompt
        OllamaTranslator.do_translate = _smart_ollama_do_translate
        OllamaTranslator.do_llm_translate = _safe_ollama_do_llm
    except ImportError:
        pass


_patch_ollama_and_cot()


def _run_title_cli() -> int:
    import argparse
    import httpx

    ap = argparse.ArgumentParser()
    ap.add_argument("--translate-title", required=True)
    ap.add_argument("--engine", default="ollama")
    ap.add_argument("--base-url", default="")
    ap.add_argument("--api-key", default="")
    ap.add_argument("--model", default="")
    ap.add_argument("--lang-in", default="en")
    ap.add_argument("--lang-out", default="zh")
    args = ap.parse_args()

    title = args.translate_title.strip()
    eng = (args.engine or "ollama").strip().lower()
    prompt = (
        f"你是土木工程学术论文翻译专家。请将下面这篇英文论文题目准确、简洁地翻译为中文论文标题，"
        f"只输出中文标题本身（不要加引号、句号或任何解释）：\n\n{title}"
    )

    if eng == "ollama":
        host = (args.base_url or "http://127.0.0.1:11434").rstrip("/")
        with httpx.Client(timeout=45.0, trust_env=not _is_private_or_local_host(host)) as c:
            r = c.post(
                f"{host}/api/chat",
                json={
                    "model": args.model or "qwen3.5:9b",
                    "think": False,
                    "stream": False,
                    "keep_alive": "5m",
                    "options": {"temperature": 0.15, "num_predict": 128, "num_ctx": 1024},
                    "messages": [{"role": "user", "content": prompt}],
                },
            )
            r.raise_for_status()
            out = r.json().get("message", {}).get("content", "")
            out = re.sub(r"<think>[\s\S]*?</think>", "", out, flags=re.I).strip()
            print(out.strip("\"'《》。 "), flush=True)
            return 0

    if eng in ("openai", "openaicompatible", "deepseek"):
        base = (args.base_url or "https://api.deepseek.com/v1").rstrip("/")
        if not base.endswith("/chat/completions"):
            if not base.endswith("/v1"):
                base += "/v1"
            base += "/chat/completions"
        with httpx.Client(timeout=45.0, trust_env=not _is_private_or_local_host(base)) as c:
            r = c.post(
                base,
                headers={"Authorization": f"Bearer {args.api_key or 'free'}"},
                json={
                    "model": args.model or "deepseek-chat",
                    "temperature": 0.15,
                    "messages": [{"role": "user", "content": prompt}],
                },
            )
            r.raise_for_status()
            out = r.json()["choices"][0]["message"]["content"].strip()
            print(out.strip("\"'《》。 "), flush=True)
            return 0

    if eng == "gemini":
        m = args.model or "gemini-2.5-flash"
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{m}:generateContent?key={args.api_key}"
        with httpx.Client(timeout=45.0) as c:
            r = c.post(url, json={"contents": [{"parts": [{"text": prompt}]}]})
            r.raise_for_status()
            out = r.json()["candidates"][0]["content"]["parts"][0]["text"].strip()
            print(out.strip("\"'《》。 "), flush=True)
            return 0

    from pdf2zh_next.config.model import SettingsModel, TranslationSettings
    from pdf2zh_next.config.translate_engine_model import BingSettings, GoogleSettings, SiliconFlowFreeSettings
    from pdf2zh_next.translator import get_translator

    eng_map = {"bing": BingSettings(), "google": GoogleSettings(), "siliconflowfree": SiliconFlowFreeSettings()}
    settings = SettingsModel(
        translation=TranslationSettings(lang_in=args.lang_in, lang_out=args.lang_out, qps=2),
        translate_engine_settings=eng_map.get(eng, BingSettings()),
    )
    settings.validate_settings()
    tr = get_translator(settings)
    print(str(tr.translate(title) or "").strip("\"'《》。 "), flush=True)
    return 0


if __name__ == "__main__":
    if "--translate-title" in sys.argv:
        sys.exit(_run_title_cli())
    from pdf2zh_next.main import cli

    sys.exit(cli())
