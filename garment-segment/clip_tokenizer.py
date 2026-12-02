"""The CLIP text tokenizer (byte level BPE) of OWLv2, in plain Python.

It reads the vocabulary and merges from the model's pinned ``tokenizer.json`` and gives the same ids as the
Hugging Face ``tokenizers`` package for this file (NFC, whitespace collapsed, lowercase, CLIP's split, byte
level symbols, ``</w>`` at the end of each word, start and end tokens around the text), without its
dependencies.
"""

from __future__ import annotations

import json
import re
import unicodedata
from functools import lru_cache
from typing import Dict, List, Optional, Tuple

START_TOKEN = "<|startoftext|>"
END_TOKEN = "<|endoftext|>"
WORD_END = "</w>"
# CLIP's split, `[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+`, with the standard library's classes: letters are word
# characters that are neither digits nor `_`, `_` joins the punctuation runs.
_SPLIT = re.compile(r"'s|'t|'re|'ve|'m|'ll|'d|[^\W\d_]+|\d|(?:[^\s\w]|_)+")


@lru_cache(maxsize=1)
def _byte_symbols() -> Dict[int, str]:
    """GPT-2's map of the 256 bytes to printable characters."""
    printable = list(range(ord("!"), ord("~") + 1)) + list(range(ord("¡"), ord("¬") + 1)) + \
        list(range(ord("®"), ord("ÿ") + 1))
    symbols = {byte: chr(byte) for byte in printable}
    extra = 0
    for byte in range(256):
        if byte not in symbols:
            symbols[byte] = chr(256 + extra)
            extra += 1
    return symbols


class ClipTokenizer:
    def __init__(self, vocab: Dict[str, int], merges: List[Tuple[str, str]],
                 added: Optional[Dict[str, int]] = None) -> None:
        self.vocab = vocab
        # Added tokens are matched in the raw text before anything else (this file adds `!` as id 0).
        self.added = dict(added or {})
        self._added_split = (
            re.compile("(" + "|".join(re.escape(t) for t in sorted(self.added, key=len, reverse=True)) + ")")
            if self.added else None
        )
        self.ranks = {pair: rank for rank, pair in enumerate(merges)}
        self.start = vocab[START_TOKEN]
        self.end = vocab[END_TOKEN]
        self._cache: Dict[str, List[int]] = {}

    @classmethod
    def from_file(cls, path: str) -> "ClipTokenizer":
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
        model = data.get("model") or {}
        if model.get("type") != "BPE" or model.get("end_of_word_suffix") != WORD_END:
            raise ValueError(f"{path} is not a CLIP BPE tokenizer")
        merges = []
        for merge in model["merges"]:
            first, second = merge.split(" ", 1) if isinstance(merge, str) else merge
            merges.append((first, second))
        added = {token["content"]: int(token["id"]) for token in data.get("added_tokens") or []
                 if isinstance(token, dict) and isinstance(token.get("content"), str) and "id" in token}
        return cls(dict(model["vocab"]), merges, added)

    def _bpe(self, word: str) -> List[int]:
        cached = self._cache.get(word)
        if cached is not None:
            return cached
        symbols = list(word[:-1]) + [word[-1] + WORD_END]
        while len(symbols) > 1:
            pairs = [(self.ranks.get((a, b)), index) for index, (a, b) in enumerate(zip(symbols, symbols[1:]))]
            known = [(rank, index) for rank, index in pairs if rank is not None]
            if not known:
                break
            best = min(known)[0]
            merged: List[str] = []
            index = 0
            while index < len(symbols):
                if index + 1 < len(symbols) and self.ranks.get((symbols[index], symbols[index + 1])) == best:
                    merged.append(symbols[index] + symbols[index + 1])
                    index += 2
                else:
                    merged.append(symbols[index])
                    index += 1
            symbols = merged
        ids = [self.vocab[symbol] for symbol in symbols if symbol in self.vocab]
        if len(self._cache) < 10_000:
            self._cache[word] = ids
        return ids

    def encode(self, text: str) -> List[int]:
        """Token ids of ``text`` with the start and end tokens."""
        table = _byte_symbols()
        ids = [self.start]
        parts = self._added_split.split(text) if self._added_split else [text]
        for part in parts:
            if part in self.added:
                ids.append(self.added[part])
                continue
            normalized = re.sub(r"\s+", " ", unicodedata.normalize("NFC", part)).lower()
            for piece in _SPLIT.findall(normalized):
                ids.extend(self._bpe("".join(table[byte] for byte in piece.encode("utf-8"))))
        ids.append(self.end)
        return ids
