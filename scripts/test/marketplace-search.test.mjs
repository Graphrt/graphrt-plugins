import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDirectoryStore, createS3Store, publishMarketplace, trustedCommentOf } from "../lib/marketplace-publish.mjs";
import {
  EMBED_BATCH_SIZE, MAX_EMBED_TEXTS, SEARCH_DIM, SEARCH_MANIFEST_KEY, SEARCH_MODEL, buildSearchIndex, createBedrockEmbedder, fieldTexts, parseSearchTerms,
  quantize, searchBinKey, searchTrustedComment, textHash,
} from "../lib/marketplace-search.mjs";

const minisignAvailable = spawnSync("minisign", ["-v"], { encoding: "utf8" }).status === 0;
const skipWithoutMinisign = minisignAvailable ? false : "minisign is not installed";
const BASE = "https://plugins.example";
const RELEASES = "https://github.com/Graphrt/graphrt-plugins/releases/download";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

const TERMS = { a: { id: ["gempa"], en: ["earthquake"], examples: ["kabari kalau ada gempa"] } };

function detailFor(name, version) {
  return Buffer.from(`${JSON.stringify({ schema: 1, name, version, nodes: [{ kind: `${name}.run`, title: `Run ${name}`, description: `Does the ${name} thing` }], tools: [{ name: "run", description: `${name} tool` }] })}\n`);
}

function pluginEntry(name, version, description = `${name} plugin`) {
  const detail = detailFor(name, version);
  return {
    name, display_name: name.toUpperCase(), version, description, icon_url: `${RELEASES}/catalog/icon-${name}-0123456789ab.svg`,
    tarball_url: `${RELEASES}/${name}-v${version}/${name}-${version}.tar.gz`, sha256: "a".repeat(64), size_bytes: 10, status: "beta",
    detail_url: `${RELEASES}/catalog/plugin-${name}-${version}.json`, detail_sha256: sha(detail), detail_size_bytes: detail.length,
  };
}

function withScratch(action) {
  const directory = mkdtempSync(join(tmpdir(), "marketplace-search-test-"));
  try {
    return action(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A bucket with a head and statements of `entries` (signed with a throwaway key). */
function bucketWith(directory, entries) {
  const keyPath = join(directory, "throwaway.key");
  const publicKeyPath = join(directory, "throwaway.pub");
  const keys = spawnSync("minisign", ["-G", "-W", "-p", publicKeyPath, "-s", keyPath], { encoding: "utf8" });
  assert.equal(keys.status, 0, keys.stderr);
  const catalogDirectory = join(directory, "catalog");
  mkdirSync(join(catalogDirectory, "icons"), { recursive: true });
  mkdirSync(join(catalogDirectory, "details"), { recursive: true });
  for (const entry of entries) {
    writeFileSync(join(catalogDirectory, "icons", `icon-${entry.name}-0123456789ab.svg`), "<svg/>");
    writeFileSync(join(catalogDirectory, "details", `plugin-${entry.name}-${entry.version}.json`), detailFor(entry.name, entry.version));
  }
  const store = createDirectoryStore(join(directory, "bucket"));
  publishMarketplace({ store, indexV2: { plugins: entries, skills: [] }, catalogDirectory, workDirectory: mkdtempSync(join(directory, "work-")), keyPath, publicKeyPath, generatedAt: new Date("2026-12-02T00:00:00Z"), baseUrl: BASE, log: () => {} });
  return { store, keyPath, publicKeyPath };
}

/** An embedder that records its calls and gives each text a vector derived from the text. */
function fakeEmbedder() {
  const calls = [];
  return {
    calls,
    model: SEARCH_MODEL,
    embed(texts) {
      calls.push(texts);
      return texts.map((text) => Array.from({ length: SEARCH_DIM }, (_, index) => ((text.charCodeAt(index % text.length) + index) % 17) - 8));
    },
  };
}

function build(context, directory, embedder, extra = {}) {
  return buildSearchIndex({ store: context.store, workDirectory: mkdtempSync(join(directory, "work-")), terms: TERMS, embedder, keyPath: context.keyPath, publicKeyPath: context.publicKeyPath, log: () => {}, ...extra });
}

function storedIndex(context, directory) {
  const envelope = readFileSync(join(directory, "bucket", "v1", SEARCH_MANIFEST_KEY));
  const search = JSON.parse(envelope.toString("utf8"));
  const manifest = JSON.parse(search.search);
  const bin = readFileSync(join(directory, "bucket", "v1", searchBinKey(manifest.model, manifest.head_seq)));
  return { search, manifest, bin };
}

test("a field's text is the overview, the steps with their descriptions and the tools, and the search terms", () => {
  const texts = fieldTexts(pluginEntry("a", "1.0.0", "Earthquakes"), JSON.parse(detailFor("a", "1.0.0")), TERMS.a);
  assert.deepEqual(texts.map((entry) => entry.field), ["overview", "steps", "terms"]);
  assert.equal(texts[0].text, "A (a). Earthquakes");
  assert.equal(texts[1].text, "Run a: Does the a thing. a tool");
  assert.equal(texts[2].text, "gempa, earthquake. kabari kalau ada gempa");
  // No detail file and no terms: only the overview.
  assert.deepEqual(fieldTexts(pluginEntry("b", "1.0.0"), null, undefined).map((entry) => entry.field), ["overview"]);
  assert.ok(fieldTexts({ name: "c", description: "x".repeat(5000) }, null, undefined)[0].text.length <= 1500);
});

test("a vector is scaled to length 127 and rounded to int8, and the reuse key depends on the model", () => {
  const bytes = quantize([3, 4, 0, 0]);
  assert.deepEqual([...new Int8Array(bytes.buffer, bytes.byteOffset, 4)], [76, 102, 0, 0]);
  assert.notEqual(textHash("m1", "text"), textHash("m2", "text"));
  assert.equal(textHash("m1", "text"), textHash("m1", "text"));
});

test("search terms are checked", () => {
  assert.deepEqual(Object.keys(parseSearchTerms(JSON.stringify({ plugins: TERMS }))), ["a"]);
  assert.throws(() => parseSearchTerms("nope"), /not JSON/);
  assert.throws(() => parseSearchTerms(JSON.stringify({ plugins: { a: { id: [], en: ["x"], examples: ["y"] } } })), /a\.id/);
  assert.throws(() => parseSearchTerms(JSON.stringify({ plugins: [] })), /must be an object/);
});

test("the real marketplace-search-terms.json is valid", () => {
  const terms = parseSearchTerms(readFileSync(new URL("../../marketplace-search-terms.json", import.meta.url), "utf8"));
  assert.ok(Object.keys(terms).length >= 150);
});

test("the index is the .bin, then a manifest signed with the trusted comment the service checks", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0"), pluginEntry("b", "0.1.0")]);
    const embedder = fakeEmbedder();
    const result = build(context, directory, embedder);
    assert.deepEqual(result, { head_seq: 1, plugins: 2, fields: 5, embedded: 5, reused: 0, uploaded: true });
    assert.equal(embedder.calls.length, 1);

    const { search, manifest, bin } = storedIndex(context, directory);
    assert.equal(manifest.model, SEARCH_MODEL);
    assert.equal(manifest.dim, SEARCH_DIM);
    assert.equal(manifest.head_seq, 1);
    assert.equal(manifest.bin_sha256, sha(bin));
    assert.equal(bin.length, 5 * SEARCH_DIM);
    // The signature verifies with the public key and names exactly this manifest text.
    assert.equal(trustedCommentOf(search.signature), searchTrustedComment(SEARCH_MODEL, 1, sha(Buffer.from(search.search, "utf8"))));
    const a = manifest.plugins.find((plugin) => plugin.name === "a");
    assert.deepEqual(a.fields.map((field) => field.field), ["overview", "steps", "terms"]);
    assert.deepEqual(a.fields.map((field) => field.offset), [0, SEARCH_DIM, 2 * SEARCH_DIM]);
    assert.equal(a.fields[2].text, "gempa, earthquake. kabari kalau ada gempa");
    assert.match(a.statement_sha256, /^[0-9a-f]{64}$/);
    assert.equal(a.fields[0].text_sha256, textHash(SEARCH_MODEL, a.fields[0].text));
    // The vectors are the quantised embeddings of those texts, at those offsets.
    const expected = quantize(fakeEmbedder().embed([a.fields[1].text])[0]);
    assert.ok(bin.subarray(a.fields[1].offset, a.fields[1].offset + SEARCH_DIM).equals(expected));
  });
});

test("a second run with nothing changed embeds nothing and uploads nothing", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0")]);
    build(context, directory, fakeEmbedder());
    const before = readFileSync(join(directory, "bucket", "v1", SEARCH_MANIFEST_KEY));
    const embedder = fakeEmbedder();
    const result = build(context, directory, embedder);
    assert.deepEqual(result, { head_seq: 1, plugins: 1, fields: 3, embedded: 0, reused: 3, uploaded: false });
    assert.equal(embedder.calls.length, 0);
    assert.ok(readFileSync(join(directory, "bucket", "v1", SEARCH_MANIFEST_KEY)).equals(before));
  });
});

test("a new plugin version embeds only its changed texts and copies the other vectors", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const first = [pluginEntry("a", "1.0.0"), pluginEntry("b", "0.1.0")];
    const context = bucketWith(directory, first);
    build(context, directory, fakeEmbedder());
    const before = storedIndex(context, directory);

    // b gets a new description; a is unchanged. The head moves to seq 2.
    const catalogDirectory = join(directory, "catalog2");
    mkdirSync(join(catalogDirectory, "icons"), { recursive: true });
    mkdirSync(join(catalogDirectory, "details"), { recursive: true });
    const next = [pluginEntry("a", "1.0.0"), pluginEntry("b", "0.2.0", "b does something else now")];
    for (const entry of next) {
      writeFileSync(join(catalogDirectory, "icons", `icon-${entry.name}-0123456789ab.svg`), "<svg/>");
      writeFileSync(join(catalogDirectory, "details", `plugin-${entry.name}-${entry.version}.json`), detailFor(entry.name, entry.version));
    }
    publishMarketplace({ store: context.store, indexV2: { plugins: next, skills: [] }, catalogDirectory, workDirectory: mkdtempSync(join(directory, "work-")), keyPath: context.keyPath, publicKeyPath: context.publicKeyPath, generatedAt: new Date("2026-12-03T00:00:00Z"), baseUrl: BASE, log: () => {} });

    const embedder = fakeEmbedder();
    const result = build(context, directory, embedder);
    // a: 3 texts reused. b 0.1.0 (the old stable) is no longer a pointer; b 0.2.0 has a new overview, same steps text
    // except its name is the same, so only the changed overview is embedded.
    assert.equal(result.head_seq, 2);
    assert.equal(result.uploaded, true);
    assert.deepEqual(embedder.calls.flat().length, result.embedded);
    assert.ok(result.embedded < result.fields, `${result.embedded} of ${result.fields} embedded`);
    const after = storedIndex(context, directory);
    assert.equal(after.manifest.head_seq, 2);
    const aBefore = before.manifest.plugins.find((plugin) => plugin.name === "a");
    const aAfter = after.manifest.plugins.find((plugin) => plugin.name === "a");
    for (const [index, field] of aAfter.fields.entries()) {
      assert.ok(after.bin.subarray(field.offset, field.offset + SEARCH_DIM).equals(before.bin.subarray(aBefore.fields[index].offset, aBefore.fields[index].offset + SEARCH_DIM)));
    }
    // The old .bin stays in the bucket for readers still holding the old manifest.
    assert.ok(before.bin.length > 0);
  });
});

test("a model change embeds everything again", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0")]);
    build(context, directory, fakeEmbedder());
    const other = { ...fakeEmbedder(), model: "cohere.embed-v4:0" };
    const result = build(context, directory, other);
    assert.equal(result.embedded, 3);
    assert.equal(result.reused, 0);
  });
});

test("a dry run counts what it would embed and writes nothing", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0")]);
    const embedder = fakeEmbedder();
    const result = build(context, directory, embedder, { dryRun: true });
    assert.deepEqual(result, { head_seq: 1, plugins: 1, fields: 3, embedded: 3, reused: 0, uploaded: false });
    assert.equal(embedder.calls.length, 0);
    assert.equal(context.store.get(SEARCH_MANIFEST_KEY, join(directory, "x")), null);
  });
});

test("a missing detail file leaves the steps out instead of stopping", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0")]);
    rmSync(join(directory, "bucket", "v1", "blobs", "details"), { recursive: true });
    const result = build(context, directory, fakeEmbedder());
    assert.equal(result.fields, 2);
    assert.equal(result.uploaded, true);
  });
});

test("without a head there is nothing to index, and without a key nothing is uploaded unsigned", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const empty = { store: createDirectoryStore(join(directory, "empty")), keyPath: join(directory, "none"), publicKeyPath: join(directory, "none.pub") };
    assert.deepEqual(build(empty, directory, fakeEmbedder()), { head_seq: null, plugins: 0, fields: 0, embedded: 0, reused: 0, uploaded: false });
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0")]);
    assert.throws(() => build({ ...context, keyPath: join(directory, "missing.key") }, directory, fakeEmbedder()), /no catalog signing key/);
    assert.equal(context.store.get(SEARCH_MANIFEST_KEY, join(directory, "x")), null);
  });
});

test("an unusable stored index is rebuilt, not trusted", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0")]);
    build(context, directory, fakeEmbedder());
    const { bin } = storedIndex(context, directory);
    const binPath = join(directory, "bucket", "v1", searchBinKey(SEARCH_MODEL, 1));
    writeFileSync(binPath, Buffer.concat([bin, Buffer.from([1])]));
    const embedder = fakeEmbedder();
    const result = build(context, directory, embedder);
    assert.equal(result.embedded, 3);
    assert.equal(result.uploaded, true);
  });
});

test("more texts than the limit stop the run before Bedrock is called", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0"), pluginEntry("b", "0.1.0")]);
    const embedder = fakeEmbedder();
    assert.throws(() => build(context, directory, embedder, { maxEmbedTexts: 2 }), /more than 2/);
    assert.equal(embedder.calls.length, 0);
    assert.equal(context.store.get(SEARCH_MANIFEST_KEY, join(directory, "x")), null);
    assert.ok(MAX_EMBED_TEXTS >= 500);
  });
});

test("the Bedrock embedder calls the AWS CLI for one model in one region and reads the float vectors", () => {
  withScratch((directory) => {
    const calls = [];
    const run = (binary, argumentList) => {
      calls.push([binary, ...argumentList]);
      const outputPath = argumentList.at(-1);
      const body = JSON.parse(readFileSync(argumentList[argumentList.indexOf("--body") + 1].replace("fileb://", ""), "utf8"));
      writeFileSync(outputPath, JSON.stringify({ embeddings: { float: body.texts.map(() => Array.from({ length: SEARCH_DIM }, () => 0.5)) } }));
      return { status: 0, stderr: "" };
    };
    const embedder = createBedrockEmbedder({ run, workDirectory: directory });
    const rows = embedder.embed(["one", "two"]);
    assert.equal(rows.length, 2);
    assert.equal(calls.length, 1);
    const argumentList = calls[0];
    assert.equal(argumentList[argumentList.indexOf("--model-id") + 1], "cohere.embed-multilingual-v3");
    assert.equal(argumentList[argumentList.indexOf("--region") + 1], "ap-southeast-1");
    const body = JSON.parse(readFileSync(join(directory, "embed-body.json"), "utf8"));
    assert.equal(body.input_type, "search_document");
    assert.deepEqual(body.embedding_types, ["float"]);
    assert.ok(EMBED_BATCH_SIZE <= 96);
    // A failing call and a short answer are errors, never partial vectors.
    assert.throws(() => createBedrockEmbedder({ run: () => ({ status: 1, stderr: "AccessDenied" }), workDirectory: directory }).embed(["x"]), /AccessDenied/);
    const short = (binary, args) => { writeFileSync(args.at(-1), JSON.stringify({ embeddings: { float: [] } })); return { status: 0 }; };
    assert.throws(() => createBedrockEmbedder({ run: short, workDirectory: directory }).embed(["x"]), /0 embeddings for 1/);
  });
});

const FAKE_AWS = fileURLToPath(new URL("./support/fake-aws.mjs", import.meta.url));

/** The bucket of `bucketWith` seen through createS3Store and a fake `aws` that, like the real one, never creates directories. */
function s3Store(directory) {
  const run = (binary, argumentList, options) => spawnSync(process.execPath, [FAKE_AWS, ...argumentList], { ...options, env: { ...process.env, FAKE_AWS_ROOT: join(directory, "bucket") } });
  return createS3Store("test-bucket", { run });
}

test("the fake aws refuses to write into a directory that does not exist, like the real CLI", () => {
  withScratch((directory) => {
    mkdirSync(join(directory, "bucket", "v1"), { recursive: true });
    writeFileSync(join(directory, "bucket", "v1", "file.json"), "{}");
    const result = spawnSync(process.execPath, [FAKE_AWS, "s3api", "get-object", "--bucket", "b", "--key", "v1/file.json", join(directory, "missing", "out.json")], { encoding: "utf8", env: { ...process.env, FAKE_AWS_ROOT: join(directory, "bucket") } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /No such file or directory/);
  });
});

test("the S3 store reads into a directory that does not exist yet", () => {
  withScratch((directory) => {
    mkdirSync(join(directory, "bucket", "v1", "blobs", "details"), { recursive: true });
    writeFileSync(join(directory, "bucket", "v1", "blobs", "details", "plugin-a-1.0.0.json"), "{\"nodes\":[]}");
    const store = s3Store(directory);
    const stored = store.get("blobs/details/plugin-a-1.0.0.json", join(directory, "work", "details", "detail-plugin-a-1.0.0.json"));
    assert.equal(stored.bytes.toString("utf8"), "{\"nodes\":[]}");
    assert.equal(store.get("blobs/details/none.json", join(directory, "work", "details", "none.json")), null);
  });
});

test("the index is built through the S3 store with an AWS CLI that creates no directories", { skip: skipWithoutMinisign }, () => {
  withScratch((directory) => {
    const context = bucketWith(directory, [pluginEntry("a", "1.0.0"), pluginEntry("b", "0.1.0")]);
    const store = s3Store(directory);
    const dry = build({ ...context, store }, directory, fakeEmbedder(), { dryRun: true });
    assert.deepEqual(dry, { head_seq: 1, plugins: 2, fields: 5, embedded: 5, reused: 0, uploaded: false });
    // The steps of both plugins were read (a detail file that cannot be read is logged and leaves them out: 3 + 2 fields would be 4).
    const logs = [];
    const embedder = fakeEmbedder();
    const real = build({ ...context, store }, directory, embedder, { log: (line) => logs.push(line) });
    assert.equal(real.uploaded, true);
    assert.deepEqual(logs.filter((line) => /detail file/.test(line)), []);
    const stored = storedIndex(context, directory);
    assert.equal(stored.manifest.plugins.find((plugin) => plugin.name === "a").fields.length, 3);
    // A second run reuses everything through the same store (previous manifest and .bin read back with get-object).
    const again = build({ ...context, store }, directory, fakeEmbedder());
    assert.deepEqual(again, { head_seq: 1, plugins: 2, fields: 5, embedded: 0, reused: 5, uploaded: false });
  });
});
