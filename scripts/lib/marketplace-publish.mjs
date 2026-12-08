/**
 * Uploads the signed marketplace files to the marketplace bucket (plugins.graphrt.com, Graphrt/graphrt-marketplace)
 * and checks the live API afterwards. See docs/plans/marketplace-service.md, sections 4 to 6.
 *
 * Bucket layout under `v1/` (the service reads it, CloudFront serves `blobs/`):
 *
 * - `blobs/icons/*`, `blobs/details/*`: immutable files the statements link (content addressed names);
 * - `statements/<sha256>.json`: `{"statement": "<exact signed text>", "signature": "<minisign>"}`, content
 *   addressed by the sha256 of the statement text, so never overwritten with something else;
 * - `head.json`: `{"head": "<exact signed text>", "signature": "<minisign>"}`, uploaded last, with a conditional
 *   write on the previous head's ETag, so two runs can never silently overwrite each other.
 *
 * The previous head and statements are read back and **verified with the committed public key** before they are
 * reused (seq, published_at, earlier versions); a head that does not verify stops the run.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CATALOG_PUBLIC_KEY_PATH, SIGNATURE_SUFFIX, acceptedPublicKeyPaths, signFile, verifyFileSignature, withSigningKeyFile } from "./catalog-signing.mjs";
import { applyMarketplaceState, namesMovedByState } from "./marketplace-state.mjs";
import {
  HEAD_FILE_NAME, HEAD_SCHEMA, RELEASE_STATEMENT_SCHEMA, channelForVersion, marketplaceBaseUrl, parseSignedDocument, refreshHead,
  renderHead, writeMarketplaceFiles,
} from "./marketplace.mjs";

export const MARKETPLACE_BUCKET_VARIABLE = "MARKETPLACE_BUCKET";
export const DEFAULT_MARKETPLACE_BUCKET = "graphrt-marketplace-389831884942";
export const KEY_PREFIX = "v1/";
export const HEAD_KEY = "head.json";
export const STATEMENTS_PREFIX = "statements/";
export const BLOBS_PREFIX = "blobs/";
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const HEAD_CACHE = "no-cache";

/** The trusted comment line of a minisign signature text. */
export function trustedCommentOf(signatureText) {
  const line = signatureText.split("\n").find((candidate) => candidate.startsWith("trusted comment: "));
  if (!line) throw new Error("the signature has no trusted comment");
  return line.slice("trusted comment: ".length);
}

/** `{"<field>": "<text>", "signature": "<signature>"}` as stored. */
export function renderEnvelope(field, documentBytes, signatureText) {
  return `${JSON.stringify({ [field]: documentBytes.toString("utf8"), signature: signatureText })}\n`;
}

/**
 * Verifies a stored envelope with the public key and parses its document (signature first, then the trusted
 * comment binding, then JSON).
 *
 * @param envelopeBytes - The stored object (Buffer|string)
 * @param field - `head` or `statement` (string)
 * @param options - `{workDirectory, publicKeyPath, minisignBinary}` (`publicKeyPath` may be a list: acceptedPublicKeyPaths)
 * @returns `{document, bytes, signatureText}` (object)
 * @throws Error - When the envelope is malformed or does not verify
 */
export function readVerifiedEnvelope(envelopeBytes, field, { workDirectory, publicKeyPath = CATALOG_PUBLIC_KEY_PATH, minisignBinary = "minisign", label = field }) {
  let envelope;
  try {
    envelope = JSON.parse(envelopeBytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${label}: not JSON (${error.message})`);
  }
  if (typeof envelope?.[field] !== "string" || typeof envelope?.signature !== "string") throw new Error(`${label}: not a signed ${field} envelope`);
  mkdirSync(workDirectory, { recursive: true });
  const documentPath = join(workDirectory, `${field}-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  const bytes = Buffer.from(envelope[field], "utf8");
  writeFileSync(documentPath, bytes);
  writeFileSync(`${documentPath}${SIGNATURE_SUFFIX}`, envelope.signature);
  verifyFileSignature(documentPath, { publicKeyPath, minisignBinary });
  const document = parseSignedDocument(bytes, trustedCommentOf(envelope.signature));
  const expectedSchema = field === "head" ? HEAD_SCHEMA : RELEASE_STATEMENT_SCHEMA;
  if (document.schema !== expectedSchema) throw new Error(`${label}: schema ${document.schema}, expected ${expectedSchema}`);
  return { document, bytes, signatureText: envelope.signature };
}

/**
 * The marketplace bucket through the AWS CLI (credentials from the environment: the OIDC role in CI).
 *
 * @param bucket - Bucket name (string)
 * @param options - `{awsBinary, timeoutMs}`; `timeoutMs` is the longest one AWS CLI call may run (number, default none)
 * @returns A store: `get(key)`, `put(key, path, options)`, `sync(directory, prefix, options)`, `download(prefix, directory, options)`
 */
export function createS3Store(bucket, { awsBinary = "aws", run = spawnSync, timeoutMs = undefined } = {}) {
  const aws = (argumentList, { allowFailure = false, timeoutFactor = 1 } = {}) => {
    const result = run(awsBinary, argumentList, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...(timeoutMs ? { timeout: timeoutMs * timeoutFactor, killSignal: "SIGKILL" } : {}) });
    if (result.error) throw new Error(`aws ${argumentList.slice(0, 2).join(" ")}: ${result.error.message}`);
    if (result.status !== 0 && !allowFailure) throw new Error(`aws ${argumentList.slice(0, 2).join(" ")} failed: ${(result.stderr || "").trim()}`);
    return result;
  };
  const uri = (key) => `s3://${bucket}/${KEY_PREFIX}${key}`;
  return {
    description: `s3://${bucket}/${KEY_PREFIX}`,
    get(key, downloadPath) {
      // The AWS CLI writes the file but never creates its directory ("[Errno 2] No such file or directory").
      mkdirSync(dirname(downloadPath), { recursive: true });
      const result = aws(["s3api", "get-object", "--bucket", bucket, "--key", `${KEY_PREFIX}${key}`, downloadPath], { allowFailure: true });
      if (result.status !== 0) {
        if (/NoSuchKey|Not Found|\(404\)/.test(result.stderr)) return null;
        throw new Error(`reading ${uri(key)}: ${result.stderr.trim()}`);
      }
      return { bytes: readFileSync(downloadPath), etag: JSON.parse(result.stdout).ETag };
    },
    put(key, filePath, { contentType, cacheControl, ifMatch, ifNoneMatch } = {}) {
      const argumentList = ["s3api", "put-object", "--bucket", bucket, "--key", `${KEY_PREFIX}${key}`, "--body", filePath];
      if (contentType) argumentList.push("--content-type", contentType);
      if (cacheControl) argumentList.push("--cache-control", cacheControl);
      if (ifMatch) argumentList.push("--if-match", ifMatch);
      if (ifNoneMatch) argumentList.push("--if-none-match", ifNoneMatch);
      const result = aws(argumentList, { allowFailure: true });
      if (result.status !== 0) {
        if (/PreconditionFailed|ConditionalRequestConflict|\(412\)|\(409\)/.test(result.stderr)) throw new Error(`${uri(key)} changed while this run was publishing (another run wrote it); run the release again`);
        throw new Error(`writing ${uri(key)}: ${result.stderr.trim()}`);
      }
    },
    sync(directory, prefix, { cacheControl, contentType } = {}) {
      const argumentList = ["s3", "sync", directory, uri(prefix), "--size-only", "--no-progress", "--only-show-errors"];
      if (cacheControl) argumentList.push("--cache-control", cacheControl);
      if (contentType) argumentList.push("--content-type", contentType);
      aws(argumentList);
    },
    /** Copies everything under `prefix` into `directory`; `only` (a pattern such as `*.json`) limits it to those files. A sync is one process for many files, so it may run five times as long as one call. */
    download(prefix, directory, { only = null } = {}) {
      mkdirSync(directory, { recursive: true });
      aws(["s3", "sync", uri(prefix), directory, "--no-progress", "--only-show-errors", ...(only ? ["--exclude", "*", "--include", only] : [])], { timeoutFactor: 5 });
    },
    /** Keys under `prefix` (relative to `v1/`). */
    list(prefix) {
      const result = aws(["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", `${KEY_PREFIX}${prefix}`, "--query", "Contents[].Key", "--output", "json"]);
      const keys = JSON.parse(result.stdout || "null") ?? [];
      return keys.map((key) => key.slice(KEY_PREFIX.length));
    },
  };
}

/** A directory standing in for the bucket (tests, local dry runs). ETags are a counter per write. */
export function createDirectoryStore(root) {
  const etags = new Map();
  let writes = 0;
  const path = (key) => join(root, KEY_PREFIX, key);
  const copyTree = (from, to, accept = () => true) => {
    if (!existsSync(from)) return;
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.isDirectory()) copyTree(join(from, entry.name), join(to, entry.name), accept);
      else if (accept(entry.name)) {
        mkdirSync(to, { recursive: true });
        copyFileSync(join(from, entry.name), join(to, entry.name));
      }
    }
  };
  return {
    description: root,
    get(key) {
      if (!existsSync(path(key))) return null;
      return { bytes: readFileSync(path(key)), etag: etags.get(key) ?? "\"0\"" };
    },
    put(key, filePath, { ifMatch, ifNoneMatch } = {}) {
      const exists = existsSync(path(key));
      if (ifNoneMatch === "*" && exists) throw new Error(`${key} changed while this run was publishing (another run wrote it); run the release again`);
      if (ifMatch && (!exists || (etags.get(key) ?? "\"0\"") !== ifMatch)) throw new Error(`${key} changed while this run was publishing (another run wrote it); run the release again`);
      mkdirSync(dirname(path(key)), { recursive: true });
      copyFileSync(filePath, path(key));
      writes += 1;
      etags.set(key, `"${writes}"`);
    },
    sync(directory, prefix) {
      copyTree(directory, path(prefix));
    },
    download(prefix, directory, { only = null } = {}) {
      const suffix = only?.startsWith("*") ? only.slice(1) : null;
      copyTree(path(prefix), directory, suffix ? (name) => name.endsWith(suffix) : () => true);
    },
    list(prefix) {
      const keys = [];
      const walk = (directory, relative) => {
        if (!existsSync(directory)) return;
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          if (entry.isDirectory()) walk(join(directory, entry.name), `${relative}${entry.name}/`);
          else keys.push(`${relative}${entry.name}`);
        }
      };
      walk(path(prefix), prefix);
      return keys.sort();
    },
  };
}

/**
 * Reads and verifies the current head; null when none is published yet.
 *
 * @returns `{head, etag}` or null (object|null)
 */
export function readCurrentHead(store, { workDirectory, publicKeyPath, minisignBinary }) {
  mkdirSync(workDirectory, { recursive: true });
  const stored = store.get(HEAD_KEY, join(workDirectory, "current-head-envelope.json"));
  if (stored === null) return null;
  const { document } = readVerifiedEnvelope(stored.bytes, "head", { workDirectory, publicKeyPath, minisignBinary, label: `${store.description}${HEAD_KEY}` });
  return { head: document, etag: stored.etag };
}

/**
 * Verified previous statements of the versions in `indexV2` that the previous head pins (for published_at and the
 * no-change check). A pinned statement that is missing or does not verify stops the run.
 */
function readPreviousStatements(store, previousHead, indexV2, { workDirectory, publicKeyPath, minisignBinary }) {
  if (!previousHead) return [];
  const wanted = [];
  for (const [kind, entries] of [["plugin", indexV2.plugins ?? []], ["skill", indexV2.skills ?? []]]) {
    for (const entry of entries) {
      const sha256 = previousHead[`${kind}s`]?.[entry.name]?.statements?.[entry.version];
      if (sha256) wanted.push({ kind, name: entry.name, version: entry.version, sha256 });
    }
  }
  if (wanted.length === 0) return [];
  const directory = join(workDirectory, "previous-statements");
  store.download(STATEMENTS_PREFIX, directory);
  return wanted.map(({ kind, name, version, sha256 }) => {
    const filePath = join(directory, `${sha256}.json`);
    if (!existsSync(filePath)) throw new Error(`${kind} ${name}@${version}: the previous head pins statement ${sha256}, which is not stored`);
    const { document } = readVerifiedEnvelope(readFileSync(filePath), "statement", { workDirectory, publicKeyPath, minisignBinary, label: `${kind} ${name}@${version}` });
    if (document.kind !== kind || document.name !== name || document.version !== version) throw new Error(`${kind} ${name}@${version}: the stored statement ${sha256} is for ${document.kind} ${document.name}@${document.version}`);
    return document;
  });
}

/**
 * Turns writeMarketplaceFiles' output into the bucket layout: blobs as they are, statements and the head as
 * envelopes (`statements/<sha256>.json`, `head.json`).
 *
 * @returns `{blobsDirectory, statementsDirectory, headPath, seq}` (object)
 */
export function stageUpload(marketplaceDirectory, uploadDirectory) {
  const plan = JSON.parse(readFileSync(join(marketplaceDirectory, "upload.json"), "utf8"));
  const statementsDirectory = join(uploadDirectory, "statements");
  mkdirSync(statementsDirectory, { recursive: true });
  for (const { path, sha256 } of plan.statements) {
    const source = join(marketplaceDirectory, path);
    writeFileSync(join(statementsDirectory, `${sha256}.json`), renderEnvelope("statement", readFileSync(source), readFileSync(`${source}${SIGNATURE_SUFFIX}`, "utf8")));
  }
  const headSource = join(marketplaceDirectory, HEAD_FILE_NAME);
  const headPath = join(uploadDirectory, HEAD_KEY);
  writeFileSync(headPath, renderEnvelope("head", readFileSync(headSource), readFileSync(`${headSource}${SIGNATURE_SUFFIX}`, "utf8")));
  return { blobsDirectory: join(marketplaceDirectory, "blobs"), statementsDirectory, headPath, seq: plan.seq };
}

function uploadStaged(store, staged, currentEtag) {
  if (existsSync(staged.blobsDirectory)) store.sync(staged.blobsDirectory, BLOBS_PREFIX, { cacheControl: IMMUTABLE_CACHE });
  store.sync(staged.statementsDirectory, STATEMENTS_PREFIX, { cacheControl: IMMUTABLE_CACHE, contentType: "application/json" });
  store.put(HEAD_KEY, staged.headPath, { contentType: "application/json", cacheControl: HEAD_CACHE, ...(currentEtag ? { ifMatch: currentEtag } : { ifNoneMatch: "*" }) });
}

/**
 * Builds, signs and uploads the marketplace files of a publish run from its `index-v2.json`.
 *
 * @param options - `{store, indexV2, catalogDirectory, workDirectory, dryRun, keyPath, environment, publicKeyPath, minisignBinary, generatedAt, baseUrl, log}`
 * @returns `{seq, statements, uploaded}` (object)
 */
export function publishMarketplace({ store, indexV2, catalogDirectory, workDirectory, prereleasePlugins = [], state = { plugins: {}, skills: {} }, dryRun = false, keyPath, environment = process.env, publicKeyPath = CATALOG_PUBLIC_KEY_PATH, minisignBinary = "minisign", generatedAt = new Date(), baseUrl = marketplaceBaseUrl(environment), log = console.error }) {
  const verifyOptions = { workDirectory: join(workDirectory, "verify"), publicKeyPath: acceptedPublicKeyPaths(publicKeyPath), minisignBinary };
  const current = readCurrentHead(store, verifyOptions);
  const previousStatements = readPreviousStatements(store, current?.head ?? null, { plugins: [...(indexV2.plugins ?? []), ...prereleasePlugins], skills: indexV2.skills ?? [] }, verifyOptions);
  log(`marketplace: current head ${current ? `seq ${current.head.seq}` : "none"} in ${store.description}; ${previousStatements.length} statements carried over`);
  const marketplaceDirectory = join(workDirectory, "marketplace");
  const built = writeMarketplaceFiles(marketplaceDirectory, {
    indexV2, catalogDirectory, previousHead: current?.head ?? null, previousStatements, generatedAt, baseUrl, prereleasePlugins,
    adjustHead: (head) => applyMarketplaceState(head, state), movedByState: namesMovedByState(state), dryRun, keyPath, environment, publicKeyPath, minisignBinary, log,
  });
  const staged = stageUpload(marketplaceDirectory, join(workDirectory, "upload"));
  if (dryRun || !built.signed) {
    log(`marketplace: dry run; would upload head seq ${staged.seq} and ${built.statements.length} statements to ${store.description}`);
    return { seq: staged.seq, statements: built.statements.length, uploaded: false };
  }
  uploadStaged(store, staged, current?.etag ?? null);
  log(`marketplace: uploaded head seq ${staged.seq} and ${built.statements.length} statements to ${store.description}`);
  return { seq: staged.seq, statements: built.statements.length, uploaded: true };
}

/**
 * Re-signs the current head with a new seq and expiry (D6: weekly, so a head never expires while CI works), with
 * marketplace-state.json applied (a yank or deprecation needs no plugin release).
 *
 * @returns `{seq, uploaded}`, or `{seq: null}` when no head is published (object)
 */
export function refreshMarketplaceHead({ store, workDirectory, state = { plugins: {}, skills: {} }, dryRun = false, keyPath, environment = process.env, publicKeyPath = CATALOG_PUBLIC_KEY_PATH, minisignBinary = "minisign", generatedAt = new Date(), log = console.error }) {
  const current = readCurrentHead(store, { workDirectory: join(workDirectory, "verify"), publicKeyPath: acceptedPublicKeyPaths(publicKeyPath), minisignBinary });
  if (!current) {
    log(`marketplace: no head in ${store.description}; nothing to re-sign`);
    return { seq: null, uploaded: false };
  }
  const rendered = renderHead(applyMarketplaceState(refreshHead(current.head, { generatedAt }), state));
  const headDirectory = join(workDirectory, "refresh");
  mkdirSync(headDirectory, { recursive: true });
  const headPath = join(headDirectory, HEAD_FILE_NAME);
  writeFileSync(headPath, rendered.bytes);
  const signed = withKey({ keyPath, environment }, (resolvedKeyPath) => {
    if (!existsSync(resolvedKeyPath)) {
      if (!dryRun) throw new Error(`no catalog signing key at ${resolvedKeyPath}; refusing to publish an unsigned head`);
      return false;
    }
    signFile(headPath, { keyPath: resolvedKeyPath, trustedComment: rendered.trustedComment, minisignBinary });
    verifyFileSignature(headPath, { publicKeyPath, minisignBinary });
    return true;
  });
  if (dryRun || !signed) {
    log(`marketplace: dry run; would re-sign head seq ${current.head.seq} as seq ${rendered.head.seq}, expiring ${rendered.head.expires_at}`);
    return { seq: rendered.head.seq, uploaded: false };
  }
  const envelopePath = join(headDirectory, "head-envelope.json");
  writeFileSync(envelopePath, renderEnvelope("head", rendered.bytes, readFileSync(`${headPath}${SIGNATURE_SUFFIX}`, "utf8")));
  store.put(HEAD_KEY, envelopePath, { contentType: "application/json", cacheControl: HEAD_CACHE, ifMatch: current.etag });
  log(`marketplace: re-signed the head as seq ${rendered.head.seq}, expiring ${rendered.head.expires_at}`);
  return { seq: rendered.head.seq, uploaded: true };
}

function withKey({ keyPath, environment }, action) {
  return keyPath === undefined ? withSigningKeyFile(environment, action) : action(keyPath);
}

/**
 * Checks that the live API serves what this run published: once `/v1/healthz` reports `seq`, every plugin and skill
 * of `index-v2.json` (and each pre-release of the beta channel) must be its channel's current version in the API's
 * lists, and the API must list nothing else. Names whose pointers marketplace-state.json moves are not compared.
 *
 * @param options - `{baseUrl, indexV2, seq, fetchImplementation, timeoutMilliseconds, intervalMilliseconds, log}`
 * @returns The differences, empty when they agree (Promise<string[]>)
 */
export async function compareApiWithIndex({ baseUrl, indexV2, seq, prereleasePlugins = [], state = { plugins: {}, skills: {} }, fetchImplementation = fetch, timeoutMilliseconds = 300_000, intervalMilliseconds = 10_000, log = console.error }) {
  const getJson = async (path) => {
    const response = await fetchImplementation(`${baseUrl}${path}${path.includes("?") ? "&" : "?"}seq=${seq}`, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
  };
  const deadline = Date.now() + timeoutMilliseconds;
  for (;;) {
    let seen = null;
    try {
      seen = (await getJson(`/v1/healthz?attempt=${Date.now()}`)).seq;
    } catch (error) {
      log(`marketplace: ${error.message}`);
    }
    if (typeof seen === "number" && seen >= seq) break;
    if (Date.now() >= deadline) return [`the API still serves head seq ${seen} after ${Math.round(timeoutMilliseconds / 1000)} s; expected ${seq}`];
    await new Promise((resolve) => setTimeout(resolve, intervalMilliseconds));
  }
  const problems = [];
  for (const [kind, section] of [["plugin", "plugins"], ["skill", "skills"]]) {
    const listed = { stable: new Map(), beta: new Map() };
    for (const channel of ["stable", "beta"]) {
      let cursor = null;
      do {
        const page = await getJson(`/v1/${section}?channel=${channel}&include_yanked=true&limit=200${cursor ? `&cursor=${cursor}` : ""}`);
        for (const item of page.items ?? []) listed[channel].set(item.name, item.version);
        cursor = page.next_cursor ?? null;
      } while (cursor);
    }
    const moved = namesMovedByState(state);
    const indexEntries = [...(indexV2[section] ?? []), ...(kind === "plugin" ? prereleasePlugins : [])];
    for (const entry of indexEntries) {
      if (moved.has(`${kind}/${entry.name}`)) continue;
      const channel = channelForVersion(entry.version);
      const served = listed[channel].get(entry.name);
      if (served !== entry.version) problems.push(`${kind} ${entry.name}: index-v2.json lists ${entry.version}, the API's ${channel} serves ${served ?? "nothing"}`);
    }
    const indexNames = new Set(indexEntries.map(({ name }) => name));
    for (const name of new Set([...listed.stable.keys(), ...listed.beta.keys()])) if (!indexNames.has(name)) problems.push(`${kind} ${name}: served by the API, not in index-v2.json`);
  }
  return problems;
}

/** Where mirrored submission tarballs live in the bucket (served as `/blobs/tarballs/<name>-<version>.tar.gz`). */
export const SUBMISSION_TARBALLS_PREFIX = `${BLOBS_PREFIX}tarballs/`;
const SUBMISSION_MIRROR_NOTES_PREFIX = "publish/mirrors/";
const SUBMISSION_UPLOADS_PREFIX = "publish/submissions/";

/**
 * The mirror of marketplace submissions for community-ingest.mjs (the counterpart of the GitHub mirror releases):
 * the canonical repack goes to `blobs/tarballs/<name>-<version>.tar.gz`, written once (If-None-Match) and never
 * changed, and its notes (with the reviewed upload's sha256) to `publish/mirrors/<release tag>.md`.
 *
 * @param store - The marketplace bucket (createS3Store / createDirectoryStore)
 * @param workDirectory - Scratch directory for downloads (string)
 * @returns `{readMirroredTarball, readMirrorNotes, createMirrorRelease}` (object)
 */
export function createSubmissionMirror(store, workDirectory) {
  mkdirSync(workDirectory, { recursive: true });
  const download = (key) => store.get(key, join(workDirectory, key.replace(/\//g, "_")));
  return {
    readMirroredTarball(releaseTag, tarballName) {
      return download(`${SUBMISSION_TARBALLS_PREFIX}${tarballName}`)?.bytes ?? null;
    },
    readMirrorNotes(releaseTag) {
      return download(`${SUBMISSION_MIRROR_NOTES_PREFIX}${releaseTag}.md`)?.bytes.toString("utf8") ?? null;
    },
    createMirrorRelease({ releaseTag, tarballPath, notes }) {
      const notesPath = join(workDirectory, `${releaseTag}.md`);
      writeFileSync(notesPath, notes);
      // Notes first: a tarball is never there without the notes that say which upload it came from.
      store.put(`${SUBMISSION_MIRROR_NOTES_PREFIX}${releaseTag}.md`, notesPath, { contentType: "text/markdown" });
      store.put(`${SUBMISSION_TARBALLS_PREFIX}${basename(tarballPath)}`, tarballPath, { contentType: "application/gzip", cacheControl: IMMUTABLE_CACHE, ifNoneMatch: "*" });
    },
  };
}

/**
 * Reads a submission's upload from the quarantine (`publish/submissions/<id>.tar.gz`).
 *
 * @returns The bytes (Buffer)
 * @throws Error - When it is not there
 */
export function readSubmissionUpload(store, submissionId, workDirectory) {
  mkdirSync(workDirectory, { recursive: true });
  const stored = store.get(`${SUBMISSION_UPLOADS_PREFIX}${submissionId}.tar.gz`, join(workDirectory, `${submissionId}.tar.gz`));
  if (!stored) throw new Error(`the upload of submission ${submissionId} is not in the marketplace quarantine`);
  return stored.bytes;
}
