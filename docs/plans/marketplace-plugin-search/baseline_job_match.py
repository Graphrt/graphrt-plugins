#!/usr/bin/env python3
"""Baseline for the plugin-search eval: a line by line Python port of the builder's two keyword matchers,
run over docs/plans/marketplace-plugin-search/eval-cases.json and a copy of the catalog's index-v2.json.

  plugins/job_match/mod.rs     (the note in the request, MAX_MATCHES = 3, MIN_SCORE = 3)
  plugins/prompt_guide.rs      (named_by_job: plugins named in the prompt with their steps, max 6)

No model is called. Usage: python3 -I baseline_job_match.py <index-v2.json> [k ...]
The port is by hand and was not diffed against the Rust output; check it with the Rust tests in the PR that
replaces job_match (see plan, section 8).
"""
import json
import re
import sys
from pathlib import Path

GENERIC = set("""api app web mcp the and for with tool tools data get set list use from into that this each every all any
new send read write create make buat tiap setiap untuk dari yang dan ini itu lalu kasih bikin agent agen step plugin
service free text item items file files""".split())
ALIASES = dict([("bisnis", "business"), ("usaha", "business"), ("peta", "map"), ("cari", "search"),
                ("carikan", "search"), ("surel", "email"), ("berita", "news"), ("harga", "price"), ("kurs", "exchange"),
                ("cuaca", "weather"), ("toko", "store"), ("pesan", "message"), ("ulasan", "review"),
                ("kontak", "contact"), ("lokasi", "location"), ("tempat", "place"), ("kafe", "cafe"),
                ("restoran", "restaurant"), ("kalender", "calendar"), ("unduh", "download")])


def meaningful_words(text):
    words = []
    for w in re.split(r"[^\w]+", text.lower()):
        if len(w) < 3 or w in GENERIC:
            continue
        w = ALIASES.get(w, w)
        if w not in words:
            words.append(w)
    return words


def same_word(a, b):
    a, b = a.rstrip("s"), b.rstrip("s")
    if a == b:
        return True
    shared = 0
    for x, y in zip(a, b):
        if x != y:
            break
        shared += 1
    return shared >= 5 and shared + 3 >= min(len(a), len(b))


def score(c, job_words):
    name_words = meaningful_words(f"{c['name']} {c['display']}")
    detail = meaningful_words(c["description"] + " " + " ".join(t for _, t in c["steps"]))

    def matches(ws):
        return len([j for j in job_words if any(same_word(w, j) for w in ws)])

    detail_only = [w for w in detail if not any(same_word(n, w) for n in name_words)]
    return matches(name_words) * 2 + matches(detail_only)


def job_match(job, cands, max_matches=3, min_score=3):
    jw = meaningful_words(job)
    scored = [(score(c, jw), c) for c in cands]
    scored = [s for s in scored if s[0] >= min_score]
    scored.sort(key=lambda s: -s[0])
    return [c["name"] for _, c in scored[:max_matches]]


def words(text):
    return [w for w in re.split(r"[^\w]+", text.lower()) if w]


def has_word(ws, w):
    return any(c == w or (c.endswith("s") and c[:-1] == w) for c in ws)


ALIAS_GROUPS = [
    (["excel", "xlsx", "xls", "spreadsheet", "sheet", "csv", "tsv", "parquet", "transaction", "transaksi", "duckdb", "sql"],
     ["duckdb", "excel-csv"]),
    (["powerpoint", "pptx", "ppt", "deck", "slide", "presentasi", "presentation"], ["pptx-template"]),
]
GENERIC_NAME = {"api", "app", "web", "mcp", "the", "and", "for", "with", "tool", "tools", "data"}


def prompt_guide_named(job, cands, limit=6):
    jw = words(job)
    aliased = []
    for ws, names in ALIAS_GROUPS:
        if any(has_word(jw, w) for w in ws):
            aliased += [n for n in names if n not in aliased]
    for i in range(len(jw) - 1):
        if jw[i] == "data" and jw[i + 1] == "export":
            aliased += [n for n in ["duckdb", "excel-csv"] if n not in aliased]
    scored = []
    for pos, c in enumerate(cands):
        nw = words(f"{c['name']} {c['display']}")
        m = len({w for w in nw if len(w) >= 3 and w not in GENERIC_NAME and has_word(jw, w)})
        al = c["name"] in aliased
        if m or al:
            scored.append((m, al, pos, c["name"]))
    scored.sort(key=lambda s: (-s[0], not s[1], s[2]))
    return [s[3] for s in scored[:limit]]


def load(index_path):
    plugins = json.load(open(index_path))["plugins"]
    return [{"name": p["name"], "display": p.get("display_name", ""), "description": p["description"],
             "steps": [(n["kind"], n["title"]) for n in p.get("node_kinds", [])]} for p in plugins if p.get("node_kinds")]


def evaluate(name, fn, cases, ks):
    print(f"\n{name}")
    rows = [c for c in cases if c["expected"]]
    for k in ks:
        recall = hit = 0.0
        for c in rows:
            got = fn(c["q"])[:k]
            found = [e for e in c["expected"] if e in got]
            if c.get("any_of"):
                recall += 1.0 if found else 0.0
            else:
                recall += len(found) / len(c["expected"])
            hit += 1.0 if found else 0.0
        print(f"  k={k}: recall {recall / len(rows):.2f}  hit {hit / len(rows):.2f}  ({len(rows)} cases)")
    empty = [c for c in cases if not c["expected"]]
    wrong = sum(1 for c in empty if fn(c["q"]))
    print(f"  cases that need no plugin but got one: {wrong}/{len(empty)}")


if __name__ == "__main__":
    cands = load(sys.argv[1])
    ks = [int(x) for x in sys.argv[2:]] or [3, 6]
    cases = json.load(open(Path(__file__).with_name("eval-cases.json")))["cases"]
    evaluate("job_match (the note, max 3)", lambda q: job_match(q, cands, max_matches=50), cases, ks)
    evaluate("prompt_guide named_by_job (plugins with steps in the prompt, max 6)", lambda q: prompt_guide_named(q, cands, 50), cases, ks)
    if "--misses" in sys.argv or True:
        print("\nmisses of job_match at k=3:")
        for c in cases:
            if not c["expected"]:
                continue
            got = job_match(c["q"], cands)
            found = [e for e in c["expected"] if e in got]
            ok = bool(found) if c.get("any_of") else len(found) == len(c["expected"])
            if not ok:
                print(f"  #{c['id']} [{c['lang']}] expected {c['expected']} got {got}")
