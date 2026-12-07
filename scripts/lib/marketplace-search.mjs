/**
 * Builds the plugin search index next to the signed marketplace files (docs/plans/marketplace-plugin-search.md,
 * appendix B). The service (Graphrt/graphrt-marketplace, `POST /v1/search`) reads it; this file is the writer and
 * the format below is the contract with `src/search/vectors.rs` there.
 *
 * Bucket layout under `v1/`:
 *
 * - `search/<model-id>/<head-seq>.bin`: int8 vectors, `dim` bytes each, no header. A vector is the embedding scaled to
 *   length 127 and rounded (the quantisation the 2026-12-04 comparison used).
 * - `search/current.json`: `{"search": "<manifest text>", "signature": "<minisign>"}`, uploaded last. The manifest
 *   is JSON: `model`, `dim`, `head_seq`, `bin_sha256` and per plugin version `name`, `version`, `statement_sha256`
 *   and `fields`: `field` (`overview`, `steps`, `terms`), `text_sha256` (of model + text, the reuse key), `offset`
 *   (bytes into the .bin) and `text` (what was embedded; the service uses it for BM25 and for a result's reason).
 *   The signature's trusted comment is `graphrt search model=<id> head_seq=<n> sha256=<sha256 of the manifest text>`.
 *
 * The signature is a consistency check for the service (which holds no key), not what clients trust: clients verify
 * every statement they get. A wrong index can only reorder results.
 *
 * Only the texts that changed since the previous index are embedded (Bedrock, Cohere Embed Multilingual v3, in
 * ap-southeast-1); the rest are copied from the previous .bin. The upload order is .bin, then current.json.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CATALOG_PUBLIC_KEY_PATH, SIGNATURE_SUFFIX, acceptedPublicKeyPaths, signFile, verifyFileSignature, withSigningKeyFile } from "./catalog-signing.mjs";
import { STATEMENTS_PREFIX, readCurrentHead, readVerifiedEnvelope, renderEnvelope, trustedCommentOf } from "./marketplace-publish.mjs";

export const SEARCH_MODEL = "cohere.embed-multilingual-v3";
export const SEARCH_REGION = "ap-southeast-1";
export const SEARCH_DIM = 1024;
export const SEARCH_MANIFEST_KEY = "search/current.json";
export const SEARCH_TERMS_FILE_NAME = "marketplace-search-terms.json";
export const FIELDS = ["overview", "steps", "terms"];
/** Characters of one indexed text (the comparison used the same cap). */
export const MAX_FIELD_CHARS = 1500;
/** Texts per Bedrock call (the model's limit is 96). */
export const EMBED_BATCH_SIZE = 96;
/** The most texts one run embeds: the whole catalog is about 500, so more means something is wrong and costs money. */
export const MAX_EMBED_TEXTS = 1500;
const MAX_DETAIL_BYTES = 1024 * 1024;
const NO_CACHE = "no-cache";

export function searchBinKey(model, headSeq) {
  return `search/${model}/${headSeq}.bin`;
}

export function searchTrustedComment(model, headSeq, manifestSha256) {
  return `graphrt search model=${model} head_seq=${headSeq} sha256=${manifestSha256}`;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The reuse key of a text: tied to the model, so a model change embeds everything again. */
export function textHash(model, text) {
  return sha256Hex(`${model}\u0000${text}`);
}

/**
 * Reads and checks marketplace-search-terms.json: `{"plugins": {"<name>": {"id": [...], "en": [...], "examples": [...]}}}`.
 *
 * @returns Map of plugin name to `{id, en, examples}` (object)
 * @throws Error - When the file is malformed
 */
export function parseSearchTerms(text, label = SEARCH_TERMS_FILE_NAME) {
  let document;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: not JSON (${error.message})`);
  }
  if (typeof document?.plugins !== "object" || document.plugins === null || Array.isArray(document.plugins)) throw new Error(`${label}: "plugins" must be an object`);
  for (const [name, terms] of Object.entries(document.plugins)) {
    for (const key of ["id", "en", "examples"]) {
      const list = terms?.[key];
      if (!Array.isArray(list) || list.length === 0 || list.some((item) => typeof item !== "string" || item.trim() === "")) throw new Error(`${label}: ${name}.${key} must be a non-empty list of non-empty strings`);
    }
  }
  return document.plugins;
}

/**
 * The texts of one plugin version to embed, in field order; a field without text is left out.
 *
 * @param statementEntry - The statement's `entry` (name, display_name, description)
 * @param detail - The detail file (`nodes`, `tools`), or null when it could not be read
 * @param terms - `{id, en, examples}` or undefined
 * @returns `[{field, text}]` (array)
 */
export function fieldTexts(statementEntry, detail, terms) {
  const name = statementEntry.name;
  const overview = `${statementEntry.display_name ?? name} (${name}). ${statementEntry.description ?? ""}`.slice(0, MAX_FIELD_CHARS);
  const steps = (detail?.nodes ?? []).map((node) => `${node.title}: ${node.description ?? ""}`.replace(/: $/, "")).join("; ");
  const tools = (detail?.tools ?? []).map((tool) => tool.description ?? "").join("; ");
  const stepsText = steps === "" && tools === "" ? "" : `${steps}. ${tools}`.slice(0, MAX_FIELD_CHARS);
  const termsText = terms ? `${[...terms.id, ...terms.en].join(", ")}. ${terms.examples.join(" ")}` : "";
  return [{ field: "overview", text: overview }, { field: "steps", text: stepsText }, { field: "terms", text: termsText }].filter((entry) => entry.text.trim() !== "");
}

/** An embedding scaled to length 127 and rounded to int8. */
export function quantize(vector) {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  const bytes = new Int8Array(vector.length);
  vector.forEach((value, index) => {
    bytes[index] = Math.max(-127, Math.min(127, Math.round((value / norm) * 127)));
  });
  return Buffer.from(bytes.buffer);
}

/**
 * An embedder that calls Bedrock Runtime through the AWS CLI (credentials from the environment: the OIDC role in CI).
 * `embed(texts)` returns one float array per text (`search_document`).
 */
export function createBedrockEmbedder({ model = SEARCH_MODEL, region = SEARCH_REGION, awsBinary = "aws", run = spawnSync, workDirectory }) {
  return {
    model,
    embed(texts) {
      mkdirSync(workDirectory, { recursive: true });
      const bodyPath = join(workDirectory, "embed-body.json");
      const outputPath = join(workDirectory, "embed-output.json");
      writeFileSync(bodyPath, JSON.stringify({ texts, input_type: "search_document", embedding_types: ["float"], truncate: "END" }));
      const result = run(awsBinary, [
        "bedrock-runtime", "invoke-model", "--region", region, "--model-id", model, "--content-type", "application/json",
        "--cli-binary-format", "raw-in-base64-out", "--body", `fileb://${bodyPath}`, outputPath,
      ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      if (result.error) throw new Error(`aws bedrock-runtime invoke-model: ${result.error.message}`);
      if (result.status !== 0) throw new Error(`aws bedrock-runtime invoke-model failed: ${(result.stderr || "").trim()}`);
      const answer = JSON.parse(readFileSync(outputPath, "utf8"));
      const rows = answer?.embeddings?.float ?? answer?.embeddings;
      if (!Array.isArray(rows) || rows.length !== texts.length) throw new Error(`Bedrock returned ${Array.isArray(rows) ? rows.length : "no"} embeddings for ${texts.length} texts`);
      if (rows.some((row) => !Array.isArray(row) || row.length !== SEARCH_DIM)) throw new Error(`Bedrock returned a vector that is not ${SEARCH_DIM} numbers long`);
      return rows;
    },
  };
}

/**
 * Reads the stored search index and verifies it with the public key (signature, trusted comment, .bin hash).
 *
 * @returns `{manifest, bin, etag}`; null when none is stored. A stored index that is unusable gives
 *   `{manifest: null, bin: null, etag}` and is only logged: the next index is built from scratch (a little cost, never
 *   a blocked publish) and replaces it under that etag.
 */
export function readSearchIndex(store, { workDirectory, publicKeyPath, minisignBinary, log }) {
  mkdirSync(workDirectory, { recursive: true });
  const stored = store.get(SEARCH_MANIFEST_KEY, join(workDirectory, "current-search.json"));
  if (stored === null) return null;
  try {
    const { document, signatureText, bytes } = readVerifiedSearchEnvelope(stored.bytes, { workDirectory, publicKeyPath, minisignBinary });
    const comment = trustedCommentOf(signatureText);
    if (comment !== searchTrustedComment(document.model, document.head_seq, sha256Hex(bytes))) throw new Error("the trusted comment does not name this manifest");
    const binStored = store.get(searchBinKey(document.model, document.head_seq), join(workDirectory, "previous.bin"));
    if (binStored === null) throw new Error("the vector file is not stored");
    if (sha256Hex(binStored.bytes) !== document.bin_sha256) throw new Error("the vector file does not match bin_sha256");
    return { manifest: document, bin: binStored.bytes, etag: stored.etag };
  } catch (error) {
    log(`marketplace search: the stored index is not usable (${error.message}); building it again`);
    return { manifest: null, bin: null, etag: stored.etag };
  }
}

function readVerifiedSearchEnvelope(envelopeBytes, { workDirectory, publicKeyPath, minisignBinary }) {
  const envelope = JSON.parse(envelopeBytes.toString("utf8"));
  if (typeof envelope?.search !== "string" || typeof envelope?.signature !== "string") throw new Error("not a signed search envelope");
  const documentPath = join(workDirectory, `search-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  const bytes = Buffer.from(envelope.search, "utf8");
  writeFileSync(documentPath, bytes);
  writeFileSync(`${documentPath}${SIGNATURE_SUFFIX}`, envelope.signature);
  verifyFileSignature(documentPath, { publicKeyPath, minisignBinary });
  return { document: JSON.parse(envelope.search), signatureText: envelope.signature, bytes };
}

/** The (name, version) pairs worth indexing: the stable and the beta pointer of each plugin, never a yanked version. */
function wantedVersions(head) {
  const wanted = [];
  for (const [name, entry] of Object.entries(head.plugins ?? {})) {
    const versions = new Set([entry.stable, entry.beta].filter((version) => typeof version === "string"));
    for (const version of [...versions].sort()) {
      const sha256 = entry.statements?.[version];
      if (sha256 && !entry.yanked?.[version]) wanted.push({ name, version, sha256 });
    }
  }
  return wanted;
}

function readDetail(store, entry, workDirectory, log) {
  if (typeof entry.detail_url !== "string") return null;
  const fileName = basename(new URL(entry.detail_url).pathname);
  const stored = store.get(`blobs/details/${fileName}`, join(workDirectory, `detail-${fileName}`));
  if (stored === null || stored.bytes.length > MAX_DETAIL_BYTES) {
    log(`marketplace search: ${entry.name}: detail file ${fileName} is ${stored === null ? "not stored" : "too large"}; its steps are not indexed`);
    return null;
  }
  if (entry.detail_sha256 && sha256Hex(stored.bytes) !== String(entry.detail_sha256).toLowerCase()) {
    log(`marketplace search: ${entry.name}: detail file ${fileName} does not match detail_sha256; its steps are not indexed`);
    return null;
  }
  try {
    return JSON.parse(stored.bytes.toString("utf8"));
  } catch {
    log(`marketplace search: ${entry.name}: detail file ${fileName} is not JSON; its steps are not indexed`);
    return null;
  }
}

/**
 * Builds the index for the live head, embedding only changed texts, and uploads `.bin` then `current.json`.
 *
 * @param options.store - The marketplace store (createS3Store or createDirectoryStore)
 * @param options.terms - Parsed search terms (name -> `{id, en, examples}`)
 * @param options.embedder - `{model, embed(texts)}`; not called on a dry run or when nothing changed
 * @param options.dryRun - Count what would be embedded, write and sign nothing
 * @returns `{head_seq, plugins, fields, embedded, reused, uploaded}` (object); `head_seq` is null without a head
 */
export function buildSearchIndex({ store, workDirectory, terms = {}, embedder, dryRun = false, maxEmbedTexts = MAX_EMBED_TEXTS, keyPath, environment = process.env, publicKeyPath = CATALOG_PUBLIC_KEY_PATH, minisignBinary = "minisign", log = console.error }) {
  const model = embedder.model;
  const verifyOptions = { workDirectory: join(workDirectory, "verify"), publicKeyPath: acceptedPublicKeyPaths(publicKeyPath), minisignBinary };
  const current = readCurrentHead(store, verifyOptions);
  if (current === null) {
    log(`marketplace search: no head in ${store.description}; nothing to index`);
    return { head_seq: null, plugins: 0, fields: 0, embedded: 0, reused: 0, uploaded: false };
  }
  const head = current.head;
  const wanted = wantedVersions(head);
  const statementsDirectory = join(workDirectory, "statements");
  if (wanted.length > 0) store.download(STATEMENTS_PREFIX, statementsDirectory);

  const planned = wanted.map(({ name, version, sha256 }) => {
    const statementPath = join(statementsDirectory, `${sha256}.json`);
    if (!existsSync(statementPath)) throw new Error(`plugin ${name}@${version}: the head pins statement ${sha256}, which is not stored`);
    const { document } = readVerifiedEnvelope(readFileSync(statementPath), "statement", { ...verifyOptions, label: `plugin ${name}@${version}` });
    if (document.kind !== "plugin" || document.name !== name || document.version !== version) throw new Error(`plugin ${name}@${version}: the stored statement ${sha256} is for ${document.kind} ${document.name}@${document.version}`);
    const detail = readDetail(store, document.entry, join(workDirectory, "details"), log);
    const fields = fieldTexts(document.entry, detail, terms[name]).map(({ field, text }) => ({ field, text, text_sha256: textHash(model, text) }));
    return { name, version, statement_sha256: sha256, fields };
  });

  const previous = readSearchIndex(store, { ...verifyOptions, log });
  const reusable = new Map();
  if (previous?.manifest && previous.manifest.model === model && previous.manifest.dim === SEARCH_DIM) {
    for (const plugin of previous.manifest.plugins ?? []) {
      for (const field of plugin.fields ?? []) {
        if (reusable.has(field.text_sha256)) continue;
        const vector = previous.bin.subarray(field.offset, field.offset + SEARCH_DIM);
        if (vector.length === SEARCH_DIM) reusable.set(field.text_sha256, vector);
      }
    }
  }

  const fieldCount = planned.reduce((sum, plugin) => sum + plugin.fields.length, 0);
  const toEmbed = new Map();
  for (const plugin of planned) {
    for (const field of plugin.fields) if (!reusable.has(field.text_sha256) && !toEmbed.has(field.text_sha256)) toEmbed.set(field.text_sha256, field.text);
  }
  const reused = planned.flatMap((plugin) => plugin.fields).filter((field) => reusable.has(field.text_sha256)).length;
  const summary = { head_seq: head.seq, plugins: planned.length, fields: fieldCount, embedded: toEmbed.size, reused, uploaded: false };

  const unchanged = previous?.manifest && toEmbed.size === 0 && sameLayout(previous.manifest, planned);
  if (unchanged) {
    log(`marketplace search: the index of head seq ${previous.manifest.head_seq} already covers ${planned.length} plugins and ${fieldCount} texts; nothing to do`);
    return summary;
  }
  if (toEmbed.size > maxEmbedTexts) throw new Error(`${toEmbed.size} texts to embed is more than ${maxEmbedTexts}; refusing (a model or format change should raise the limit on purpose)`);
  if (dryRun) {
    log(`marketplace search: dry run; would embed ${toEmbed.size} texts (${reused} reused) for ${planned.length} plugins and upload the index of head seq ${head.seq}`);
    return summary;
  }

  const vectors = new Map(reusable);
  const pending = [...toEmbed.entries()];
  for (let start = 0; start < pending.length; start += EMBED_BATCH_SIZE) {
    const batch = pending.slice(start, start + EMBED_BATCH_SIZE);
    const rows = embedder.embed(batch.map(([, text]) => text));
    batch.forEach(([hash], index) => vectors.set(hash, quantize(rows[index])));
  }

  const binParts = [];
  let offset = 0;
  const manifestPlugins = planned.map((plugin) => ({
    name: plugin.name,
    version: plugin.version,
    statement_sha256: plugin.statement_sha256,
    fields: plugin.fields.map((field) => {
      const vector = vectors.get(field.text_sha256);
      binParts.push(vector);
      const entry = { field: field.field, text_sha256: field.text_sha256, offset, text: field.text };
      offset += vector.length;
      return entry;
    }),
  }));
  const bin = Buffer.concat(binParts);
  const manifestText = JSON.stringify({ model, dim: SEARCH_DIM, head_seq: head.seq, bin_sha256: sha256Hex(bin), plugins: manifestPlugins });

  const outputDirectory = join(workDirectory, "search");
  mkdirSync(outputDirectory, { recursive: true });
  const manifestPath = join(outputDirectory, "manifest.json");
  writeFileSync(manifestPath, manifestText);
  const signed = withKey({ keyPath, environment }, (resolvedKeyPath) => {
    if (!existsSync(resolvedKeyPath)) throw new Error(`no catalog signing key at ${resolvedKeyPath}; refusing to publish an unsigned search index`);
    signFile(manifestPath, { keyPath: resolvedKeyPath, trustedComment: searchTrustedComment(model, head.seq, sha256Hex(Buffer.from(manifestText, "utf8"))), minisignBinary });
    verifyFileSignature(manifestPath, { publicKeyPath, minisignBinary });
    return readFileSync(`${manifestPath}${SIGNATURE_SUFFIX}`, "utf8");
  });
  const binPath = join(outputDirectory, "vectors.bin");
  writeFileSync(binPath, bin);
  const envelopePath = join(outputDirectory, "current.json");
  writeFileSync(envelopePath, renderEnvelope("search", Buffer.from(manifestText, "utf8"), signed));

  store.put(searchBinKey(model, head.seq), binPath, { contentType: "application/octet-stream", cacheControl: NO_CACHE });
  store.put(SEARCH_MANIFEST_KEY, envelopePath, { contentType: "application/json", cacheControl: NO_CACHE, ...(previous?.etag ? { ifMatch: previous.etag } : { ifNoneMatch: "*" }) });
  log(`marketplace search: uploaded the index of head seq ${head.seq}: ${planned.length} plugins, ${fieldCount} texts, ${toEmbed.size} embedded, ${reused} reused`);
  return { ...summary, uploaded: true };
}

function withKey({ keyPath, environment }, action) {
  return keyPath === undefined ? withSigningKeyFile(environment, action) : action(keyPath);
}

/** Whether the stored manifest lists exactly these plugin versions, statements and texts. */
function sameLayout(manifest, planned) {
  const flatten = (plugins) => JSON.stringify(plugins.map((plugin) => [plugin.name, plugin.version, plugin.statement_sha256, plugin.fields.map((field) => [field.field, field.text_sha256])]));
  return flatten(manifest.plugins ?? []) === flatten(planned);
}
