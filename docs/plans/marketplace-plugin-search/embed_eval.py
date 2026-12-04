#!/usr/bin/env python3
"""Embedding comparison for the plugin search plan (docs/plans/marketplace-plugin-search.md, appendix B and H).

Three steps, each its own command, so the paid one is separate and cannot run by accident:

  prepare <index-v2.json> <workdir>   build the texts of every plugin field (overview, steps, terms) and every test
                                      sentence, print the token and cost estimate. Reads the public catalog and its
                                      detail files over HTTPS. No Bedrock call.
  embed   <workdir> <model>           the ONLY command that calls Bedrock. Refuses to run when the estimate for the
                                      model is above HARD_LIMIT_USD or when its vectors already exist (no repeat).
  score   <workdir> [models...]       recall@k and hit@k per model from the saved vectors, offline and free; also the
                                      keyword baseline and a lexical (BM25) comparison.

Models: cohere-v3 (cohere.embed-multilingual-v3, ap-southeast-1), cohere-v4 (global.cohere.embed-v4:0, an inference profile called from ap-southeast-1; on-demand in-region is refused),
titan-v2 (amazon.titan-embed-text-v2:0, ap-southeast-2). Credentials come from the AWS profile in $AWS_PROFILE
(never written anywhere). `embed` needs boto3: `uv run --with boto3 embed_eval.py embed ...`.
"""
import base64
import json
import math
import os
import re
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent.parent
CASES = HERE / "eval-cases.json"
TERMS = ROOT / "marketplace-search-terms.json"
HARD_LIMIT_USD = 0.05  # total for all models; each model is also checked alone
MODELS = {
    "cohere-v3": {"id": "cohere.embed-multilingual-v3", "region": "ap-southeast-1", "usd_per_m": 0.10},
    "cohere-v4": {"id": "global.cohere.embed-v4:0", "region": "ap-southeast-1", "usd_per_m": 0.12},
    "titan-v2": {"id": "amazon.titan-embed-text-v2:0", "region": "ap-southeast-2", "usd_per_m": 0.02},
}
FIELD_WEIGHT = {"overview": 1.0, "steps": 0.9, "terms": 1.0}
MAX_FIELD_CHARS = 1500
CHARS_PER_TOKEN = 3.0  # pessimistic for Indonesian and for names; real counts are recorded after the run


def fetch_json(url):
    with urllib.request.urlopen(url, timeout=30) as response:
        return json.load(response)


def build_texts(index_path):
    catalog = json.load(open(index_path))["plugins"]
    terms = json.load(open(TERMS))["plugins"]
    docs = []
    for plugin in catalog:
        name = plugin["name"]
        detail = fetch_json(plugin["detail_url"])
        steps = "; ".join(
            f"{node['title']}: {node.get('description', '')}".strip(": ") for node in detail.get("nodes", [])
        )
        tools = "; ".join(tool.get("description", "") for tool in detail.get("tools", []))
        t = terms[name]
        docs.append({
            "name": name,
            "overview": f"{plugin.get('display_name', name)} ({name}). {plugin['description']}"[:MAX_FIELD_CHARS],
            "steps": f"{steps}. {tools}"[:MAX_FIELD_CHARS],
            "terms": ", ".join(t["id"] + t["en"]) + ". " + " ".join(t["examples"]),
        })
    queries = [{"id": c["id"], "q": c["q"]} for c in json.load(open(CASES))["cases"]]
    return docs, queries


def estimate(docs, queries):
    doc_chars = sum(len(d[f]) for d in docs for f in FIELD_WEIGHT)
    query_chars = sum(len(q["q"]) for q in queries)
    tokens = (doc_chars + query_chars) / CHARS_PER_TOKEN
    return doc_chars, query_chars, tokens


def prepare(index_path, workdir):
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    docs, queries = build_texts(index_path)
    json.dump({"docs": docs, "queries": queries}, open(workdir / "texts.json", "w"), ensure_ascii=False)
    doc_chars, query_chars, tokens = estimate(docs, queries)
    print(f"{len(docs)} plugins x {len(FIELD_WEIGHT)} fields, {len(queries)} sentences")
    print(f"chars: docs {doc_chars}, sentences {query_chars}; estimated tokens per model {tokens:,.0f} (at {CHARS_PER_TOKEN} chars per token)")
    total = 0.0
    for key, model in MODELS.items():
        cost = tokens / 1e6 * model["usd_per_m"]
        total += cost
        print(f"  {key}: estimated ${cost:.4f}")
    print(f"  all three: estimated ${total:.4f} (hard limit ${HARD_LIMIT_USD})")


def quantize(vector):
    norm = math.sqrt(sum(x * x for x in vector)) or 1.0
    return [max(-127, min(127, round(x / norm * 127))) for x in vector]


def pack(vectors):
    return [base64.b64encode(bytes(v & 0xFF for v in quantize(vec))).decode() for vec in vectors]


def unpack(strings):
    out = []
    for s in strings:
        raw = base64.b64decode(s)
        vec = [b - 256 if b > 127 else b for b in raw]
        norm = math.sqrt(sum(x * x for x in vec)) or 1.0
        out.append([x / norm for x in vec])
    return out


def embed(workdir, key):
    import boto3  # imported here: prepare and score need nothing but the standard library

    workdir = Path(workdir)
    model = MODELS[key]
    target = workdir / f"vectors-{key}.json"
    if target.exists():
        sys.exit(f"{target} exists: not repeating a paid run")
    texts = json.load(open(workdir / "texts.json"))
    _, _, tokens = estimate(texts["docs"], texts["queries"])
    cost = tokens / 1e6 * model["usd_per_m"]
    if cost > HARD_LIMIT_USD:
        sys.exit(f"estimate ${cost:.4f} for {key} is above ${HARD_LIMIT_USD}: stopping")
    client = boto3.client("bedrock-runtime", region_name=model["region"])
    counted = 0

    def call_cohere(batch, input_type):
        nonlocal counted
        body = {"texts": batch, "input_type": input_type, "embedding_types": ["float"], "truncate": "END"}
        if key == "cohere-v4":
            body["output_dimension"] = 1024
        response = client.invoke_model(modelId=model["id"], body=json.dumps(body), contentType="application/json")
        counted += int(response["ResponseMetadata"]["HTTPHeaders"].get("x-amzn-bedrock-input-token-count", 0))
        result = json.load(response["body"])
        embeddings = result["embeddings"]
        return embeddings["float"] if isinstance(embeddings, dict) else embeddings

    def call_titan(text):
        nonlocal counted
        body = {"inputText": text, "dimensions": 1024, "normalize": True}
        response = client.invoke_model(modelId=model["id"], body=json.dumps(body), contentType="application/json")
        result = json.load(response["body"])
        counted += int(result.get("inputTextTokenCount", 0))
        return result["embedding"]

    def run(items, input_type):
        if key == "titan-v2":
            return [call_titan(t) for t in items]
        vectors = []
        for start in range(0, len(items), 96):
            vectors.extend(call_cohere(items[start:start + 96], input_type))
        return vectors

    out = {"model": model["id"], "dim": 1024, "docs": {}, "queries": {}}
    for field in FIELD_WEIGHT:
        out["docs"][field] = pack(run([d[field] for d in texts["docs"]], "search_document"))
    out["queries"] = pack(run([q["q"] for q in texts["queries"]], "search_query"))
    out["input_tokens"] = counted
    out["actual_usd"] = round(counted / 1e6 * model["usd_per_m"], 6)
    json.dump(out, open(target, "w"))
    print(f"{key}: input tokens {counted:,}, about ${out['actual_usd']} at ${model['usd_per_m']} per million tokens")


# ---- scoring (offline) ----

SLANG = {"gak": "tidak", "nggak": "tidak", "ga": "tidak", "bikin": "buat", "bikinin": "buat", "kasih": "beri", "tiap": "setiap",
         "dong": "", "nih": "", "udah": "sudah", "bener": "benar", "bos": "atasan"}


def tokens_of(text):
    words = re.split(r"[^\w]+", text.lower())
    return [SLANG.get(w, w) for w in words if len(w) > 1 and SLANG.get(w, w)]


def bm25_scores(docs, query, with_terms=True):
    texts = [tokens_of(f"{d['name']} {d['overview']} {d['steps']} {d['terms'] if with_terms else ''}") for d in docs]
    avg = sum(len(t) for t in texts) / len(texts)
    n = len(texts)
    qt = set(tokens_of(query))
    scores = []
    for toks in texts:
        s = 0.0
        for w in qt:
            tf = toks.count(w)
            if not tf:
                continue
            df = sum(1 for other in texts if w in other)
            idf = math.log(1 + (n - df + 0.5) / (df + 0.5))
            s += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * len(toks) / avg))
        scores.append(s)
    return scores


def rank(scores, docs):
    order = sorted(range(len(docs)), key=lambda i: -scores[i])
    return [docs[i]["name"] for i in order]


def metrics(cases, ranked_by_case, ks):
    rows = [c for c in cases if c["expected"]]
    out = {}
    for k in ks:
        recall = hit = 0.0
        for c in rows:
            got = ranked_by_case[c["id"]][:k]
            found = [e for e in c["expected"] if e in got]
            recall += (1.0 if found else 0.0) if c.get("any_of") else len(found) / len(c["expected"])
            hit += 1.0 if found else 0.0
        out[k] = (recall / len(rows), hit / len(rows))
    return out


def score(workdir, keys):
    workdir = Path(workdir)
    texts = json.load(open(workdir / "texts.json"))
    docs = texts["docs"]
    cases = json.load(open(CASES))["cases"]
    ks = (3, 6, 8)
    results = {}
    lex = {c["id"]: bm25_scores(docs, c["q"]) for c in cases}
    lex_plain = {c["id"]: bm25_scores(docs, c["q"], with_terms=False) for c in cases}
    results["bm25 only (free, no terms)"] = metrics(cases, {i: rank(s, docs) for i, s in lex_plain.items()}, ks)
    results["bm25 only (free, with terms)"] = metrics(cases, {i: rank(s, docs) for i, s in lex.items()}, ks)
    for key in keys:
        data = json.load(open(workdir / f"vectors-{key}.json"))
        dv = {f: unpack(v) for f, v in data["docs"].items()}
        qv = unpack(data["queries"])
        for variant, fields in (("no terms", ("overview", "steps")), ("with terms", tuple(FIELD_WEIGHT))):
            dense, hybrid = {}, {}
            for case, q in zip(cases, qv):
                s = [max(FIELD_WEIGHT[f] * sum(a * b for a, b in zip(q, dv[f][i])) for f in fields) for i in range(len(docs))]
                dense[case["id"]] = rank(s, docs)
                top = max(lex[case["id"]]) or 1.0
                h = [x + 0.2 * l / top for x, l in zip(s, lex[case["id"]])]
                hybrid[case["id"]] = rank(h, docs)
            results[f"{key} dense, {variant}"] = metrics(cases, dense, ks)
            results[f"{key} + bm25 0.2, {variant}"] = metrics(cases, hybrid, ks)
    sys.path.insert(0, str(HERE))
    import baseline_job_match as base

    catalog = base.load(os.environ["INDEX"]) if "INDEX" in os.environ else None
    if catalog:
        results["job_match today (max 3)"] = metrics(cases, {c["id"]: base.job_match(c["q"], catalog, 50) for c in cases}, ks)
        results["named_by_job today (max 6)"] = metrics(cases, {c["id"]: base.prompt_guide_named(c["q"], catalog, 50) for c in cases}, ks)
    print(f"{'method':46} " + " ".join(f"r@{k} h@{k}".rjust(10) for k in ks))
    for name, m in results.items():
        print(f"{name:46} " + " ".join(f"{m[k][0]:.2f} {m[k][1]:.2f}".rjust(10) for k in ks))
    # Misses of every semantic variant, for the plan: which plugin cases fail at k=6.
    return results


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "prepare":
        prepare(sys.argv[2], sys.argv[3])
    elif command == "embed":
        embed(sys.argv[2], sys.argv[3])
    elif command == "score":
        score(sys.argv[2], sys.argv[3:] or list(MODELS))
    else:
        sys.exit(__doc__)
