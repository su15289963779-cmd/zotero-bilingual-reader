#!/usr/bin/env python3
"""Wrapper entrypoint for pdf2zh_next that disables Ollama thinking mode
by default and strips stray <think> tags for faster academic PDF translation.
"""

from __future__ import annotations

import re
import sys


def _patch_ollama_and_cot() -> None:
    try:
        import ollama  # type: ignore

        orig_chat = ollama.Client.chat

        def _fast_chat(self, *args, **kwargs):
            added_think = False
            if kwargs.get("think") is None:
                kwargs["think"] = False
                added_think = True
            if kwargs.get("keep_alive") is None:
                kwargs["keep_alive"] = "30m"
            try:
                return orig_chat(self, *args, **kwargs)
            except ollama.ResponseError as exc:
                if added_think and "think" in str(exc).lower():
                    kwargs.pop("think", None)
                    return orig_chat(self, *args, **kwargs)
                raise

        ollama.Client.chat = _fast_chat
    except ImportError:
        pass

    try:
        from pdf2zh_next.translator.base_translator import BaseTranslator

        def _clean_cot_content(self, content: str) -> str:
            cleaned = re.sub(r"<think>[\s\S]*?</think>", "", content or "", flags=re.I)
            cleaned = re.sub(r"</?think>", "", cleaned, flags=re.I)
            return cleaned.strip()

        BaseTranslator._remove_cot_content = _clean_cot_content
    except ImportError:
        pass


if __name__ == "__main__":
    _patch_ollama_and_cot()
    from pdf2zh_next.main import cli

    sys.exit(cli())
