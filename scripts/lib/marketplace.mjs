/**
 * Marketplace data: one signed release statement per plugin or skill version, and one signed head for the whole
 * marketplace (docs/plans/marketplace-service.md, section 4). The marketplace service (plugins.graphrt.com) only
 * stores and serves these files; clients trust the signature, never the server.
 *
 * - A **release statement** (`graphrt.release/1`) is the exact `index-v2.json` entry of that version (plugin or
 *   skill), with its icon and detail file moved to the marketplace's immutable blobs, plus `kind`, `name`,
 *   `version`, `channel` and `published_at`. Its detached minisign signature has the trusted comment
 *   `graphrt release <kind> <name>@<version> sha256=<sha256 of the statement bytes>`, so a signature cannot be
 *   replayed for another name, version or document. The service returns the statement as the signed bytes.
 * - The **head** (`graphrt.head/1`) pins, per plugin and skill, the sha256 of every valid statement, which
 *   version each channel points at, and what is yanked or deprecated. `seq` only grows and `expires_at` is
 *   `generated_at` + 14 days (D6), so a frozen server cannot keep serving an old head. Trusted comment:
 *   `graphrt head seq=<seq> sha256=<sha256 of the head bytes>`.
 *
 * Both are built from the same data as `index-v2.json` in the same publish run, so they cannot disagree with it
 * (compareHeadWithIndex checks it). A version keeps its statement across runs: `published_at` is taken from the
 * previous statement, so the bytes only change when the listing does (a status, an icon), and the artifacts of
 * a published version may never change (findStatementRegressions). Versions that left the static index stay
 * pinned in the head, so they stay installable as `name@version`.
 *
 * Signing uses the catalog release key (D5) through catalog-signing.mjs; the key is never written anywhere but a
 * private temp file while minisign runs.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CATALOG_PUBLIC_KEY_PATH, SIGNATURE_SUFFIX, signFile, verifyFileSignature, withSigningKeyFile } from "./catalog-signing.mjs";

export const MARKETPLACE_URL_VARIABLE = "GRAPHRT_MARKETPLACE_URL";
export const DEFAULT_MARKETPLACE_URL = "https://plugins.graphrt.com";
export const RELEASE_STATEMENT_SCHEMA = "graphrt.release/1";
export const HEAD_SCHEMA = "graphrt.head/1";
/** D6: a head is valid for 14 days; the weekly re-sign keeps it fresh, an alarm fires 3 days before expiry. */
export const HEAD_LIFETIME_DAYS = 14;
export const STATEMENT_KINDS = ["plugin", "skill"];
export const CHANNELS = ["stable", "beta"];
/** Paths inside the output directory and under `/blobs/` on the service. */
export const HEAD_FILE_NAME = "head.json";
export const BLOB_ICON_DIRECTORY = "icons";
export const BLOB_DETAIL_DIRECTORY = "details";
export const STATEMENT_DIRECTORY = "statements";
/** Largest statement and head a client accepts; building refuses bigger ones. */
export const MAX_STATEMENT_BYTES = 256 * 1024;
export const MAX_HEAD_BYTES = 4 * 1024 * 1024;

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

/** @returns The marketplace base URL, without a trailing slash (string) */
export function marketplaceBaseUrl(environment = process.env) {
  const configured = environment?.[MARKETPLACE_URL_VARIABLE]?.trim();
  return (configured || DEFAULT_MARKETPLACE_URL).replace(/\/+$/, "");
}

/** @returns The public URL of a blob, e.g. `https://plugins.graphrt.com/blobs/icons/icon-x-1234.svg` (string) */
export function blobUrl(baseUrl, ...pathParts) {
  return `${baseUrl}/blobs/${pathParts.join("/")}`;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The channel of a version: a semver pre-release (`1.3.0-beta.1`) goes to `beta`, every other version to `stable`.
 *
 * @throws Error - When the version is not semver
 */
export function channelForVersion(version) {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) throw new Error(`\`${version}\` is not a semver version`);
  return match[4] ? "beta" : "stable";
}

/**
 * Whether a version is a pre-release: only a semver pre-release suffix (`1.3.0-beta.1`, `2.0.0-rc.1`) makes it one.
 * `0.x` and `1.x` versions without a suffix are normal releases (GitHub "latest-able", marketplace `stable`).
 *
 * @param version - Semver version (string)
 * @returns True for a pre-release (boolean)
 * @throws Error - When the version is not semver
 */
export function isPrereleaseVersion(version) {
  return channelForVersion(version) === "beta";
}

/**
 * Compares two semver versions (pre-releases sort before their release, identifiers per semver 2.0.0).
 *
 * @returns Negative, zero or positive (number)
 */
export function compareSemver(left, right) {
  const [leftMatch, rightMatch] = [SEMVER_PATTERN.exec(left), SEMVER_PATTERN.exec(right)];
  if (!leftMatch || !rightMatch) throw new Error(`cannot compare \`${left}\` and \`${right}\` as semver`);
  for (let part = 1; part <= 3; part += 1) {
    const difference = Number(leftMatch[part]) - Number(rightMatch[part]);
    if (difference !== 0) return difference;
  }
  const [leftPre, rightPre] = [leftMatch[4], rightMatch[4]];
  if (!leftPre || !rightPre) return (leftPre ? -1 : 0) - (rightPre ? -1 : 0);
  const [leftIds, rightIds] = [leftPre.split("."), rightPre.split(".")];
  for (let index = 0; index < Math.max(leftIds.length, rightIds.length); index += 1) {
    const [leftId, rightId] = [leftIds[index], rightIds[index]];
    if (leftId === undefined) return -1;
    if (rightId === undefined) return 1;
    const [leftNumeric, rightNumeric] = [/^\d+$/.test(leftId), /^\d+$/.test(rightId)];
    if (leftNumeric && rightNumeric && Number(leftId) !== Number(rightId)) return Number(leftId) - Number(rightId);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
  }
  return 0;
}

/** The trusted comment of a release statement's signature. */
export function statementTrustedComment(kind, name, version, statementSha256) {
  return `graphrt release ${kind} ${name}@${version} sha256=${statementSha256}`;
}

/** The trusted comment of the head's signature. */
export function headTrustedComment(seq, headSha256) {
  return `graphrt head seq=${seq} sha256=${headSha256}`;
}

/** Path of a statement inside the output directory (and its blob path): `statements/<kind>/<name>/<version>.json`. */
export function statementPath(kind, name, version) {
  return join(STATEMENT_DIRECTORY, kind, name, `${version}.json`);
}

function assertListable(kind, entry) {
  if (!STATEMENT_KINDS.includes(kind)) throw new Error(`unknown statement kind \`${kind}\``);
  if (!NAME_PATTERN.test(entry?.name ?? "")) throw new Error(`${kind} name \`${entry?.name}\` cannot be listed in the marketplace`);
  channelForVersion(entry.version);
}

/**
 * Moves an `index-v2.json` plugin entry's icon and detail file to the marketplace blobs. Their bytes are the same
 * (content addressed icon names, immutable detail files), so `detail_sha256` and `detail_size_bytes` stay.
 *
 * @param entry - A `plugins[]` entry of `index-v2.json` (object)
 * @param baseUrl - Marketplace base URL (string)
 * @returns The entry with `icon_url` and `detail_url` on the blobs (object)
 */
export function moveEntryAssetsToBlobs(entry, baseUrl) {
  const moved = { ...entry };
  if (typeof entry.icon_url === "string") moved.icon_url = blobUrl(baseUrl, BLOB_ICON_DIRECTORY, basename(new URL(entry.icon_url).pathname));
  if (typeof entry.detail_url === "string") moved.detail_url = blobUrl(baseUrl, BLOB_DETAIL_DIRECTORY, basename(new URL(entry.detail_url).pathname));
  return moved;
}

/**
 * Builds a release statement.
 *
 * @param kind - `plugin` or `skill` (string)
 * @param entry - The version's `index-v2.json` entry, assets already on the blobs for a plugin (object)
 * @param publishedAt - When the version was first listed in the marketplace (Date)
 * @returns The statement (object)
 */
export function buildReleaseStatement(kind, entry, publishedAt) {
  assertListable(kind, entry);
  return {
    schema: RELEASE_STATEMENT_SCHEMA,
    kind,
    name: entry.name,
    version: entry.version,
    channel: channelForVersion(entry.version),
    published_at: isoSeconds(publishedAt),
    entry,
  };
}

/**
 * Serialises a statement as compact JSON.
 *
 * @returns `{statement, bytes, sha256, path, trustedComment}` (object)
 * @throws Error - When the statement is larger than MAX_STATEMENT_BYTES
 */
export function renderReleaseStatement(statement) {
  const bytes = Buffer.from(`${JSON.stringify(statement)}\n`);
  if (bytes.length > MAX_STATEMENT_BYTES) throw new Error(`${statement.kind} ${statement.name}@${statement.version}: the statement is ${bytes.length} bytes, more than ${MAX_STATEMENT_BYTES}`);
  const sha256 = sha256Hex(bytes);
  return {
    statement,
    bytes,
    sha256,
    path: statementPath(statement.kind, statement.name, statement.version),
    trustedComment: statementTrustedComment(statement.kind, statement.name, statement.version, sha256),
  };
}

/** The artifacts of an entry that may never change for a published version: `platform -> sha256`. */
function artifactDigests(entry) {
  const digests = { "": entry.sha256 };
  for (const [platform, build] of Object.entries(entry.platforms ?? {})) digests[platform] = build?.sha256;
  return digests;
}

/**
 * Lists published versions whose tarballs would change: a statement of the same kind, name and version as a
 * previous one must pin the same tarball sha256 for every platform.
 *
 * @param previousStatements - Statements already published (object[])
 * @param nextStatements - Statements of this run (object[])
 * @returns One message per change, empty when there is none (string[])
 */
export function findStatementRegressions(previousStatements, nextStatements) {
  const previousByKey = new Map(previousStatements.map((statement) => [`${statement.kind}/${statement.name}@${statement.version}`, statement]));
  const regressions = [];
  for (const statement of nextStatements) {
    const previous = previousByKey.get(`${statement.kind}/${statement.name}@${statement.version}`);
    if (!previous) continue;
    const [before, after] = [artifactDigests(previous.entry), artifactDigests(statement.entry)];
    for (const platform of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[platform] !== after[platform]) {
        regressions.push(`${statement.kind} ${statement.name}@${statement.version}${platform ? ` (${platform})` : ""}: tarball sha256 ${before[platform] ?? "none"} -> ${after[platform] ?? "none"}`);
      }
    }
  }
  return regressions;
}

function emptyHeadEntry() {
  return { stable: null, beta: null, statements: {}, yanked: {}, deprecated: null };
}

/**
 * Builds the head for this run's statements.
 *
 * - Every name of this run is listed; a name that left the static index leaves the head too.
 * - A name keeps the statement pins of its earlier versions from the previous head (still installable), and the
 *   pin of each version of this run is its new statement's sha256.
 * - The channel of each statement of this run points at it; the other channel keeps its previous pointer when that
 *   version is still pinned (a beta stays while a stable is listed and the other way round), else null.
 * - `yanked` and `deprecated` are carried over from the previous head (managed by marketplace-state.json in phase 2).
 *
 * @param renderedStatements - Statements of this run from renderReleaseStatement (object[])
 * @param options - Head options
 * @param options.previousHead - The previous verified head, or null for the first one (object|null)
 * @param options.generatedAt - Generation time (Date)
 * @param options.lifetimeDays - Days until `expires_at` (number, default HEAD_LIFETIME_DAYS)
 * @returns The head (object)
 * @throws Error - When two statements of this run share a kind, name and channel, or the previous head is not a head
 */
export function buildHead(renderedStatements, { previousHead = null, generatedAt, lifetimeDays = HEAD_LIFETIME_DAYS }) {
  if (previousHead !== null && previousHead?.schema !== HEAD_SCHEMA) throw new Error(`the previous head is not a ${HEAD_SCHEMA} document`);
  const sections = { plugin: {}, skill: {} };
  for (const { statement, sha256 } of renderedStatements) {
    const section = sections[statement.kind];
    const previousEntry = previousHead?.[`${statement.kind}s`]?.[statement.name];
    section[statement.name] ??= previousEntry
      ? { ...emptyHeadEntry(), statements: { ...previousEntry.statements }, yanked: { ...(previousEntry.yanked ?? {}) }, deprecated: previousEntry.deprecated ?? null, carried: { stable: previousEntry.stable ?? null, beta: previousEntry.beta ?? null } }
      : { ...emptyHeadEntry(), carried: { stable: null, beta: null } };
    const headEntry = section[statement.name];
    if (headEntry[statement.channel] !== null) {
      throw new Error(`${statement.kind} ${statement.name}: two versions for channel ${statement.channel} (${headEntry[statement.channel]}, ${statement.version})`);
    }
    headEntry.statements[statement.version] = sha256;
    headEntry[statement.channel] = statement.version;
  }
  const finish = (section) => Object.fromEntries(Object.keys(section).sort().map((name) => {
    const { carried, ...headEntry } = section[name];
    for (const channel of CHANNELS) {
      if (headEntry[channel] === null && carried[channel] !== null && headEntry.statements[carried[channel]]) headEntry[channel] = carried[channel];
    }
    headEntry.statements = Object.fromEntries(Object.keys(headEntry.statements).sort(compareSemver).map((version) => [version, headEntry.statements[version]]));
    return [name, headEntry];
  }));
  return {
    schema: HEAD_SCHEMA,
    seq: (Number.isSafeInteger(previousHead?.seq) ? previousHead.seq : 0) + 1,
    generated_at: isoSeconds(generatedAt),
    expires_at: isoSeconds(new Date(generatedAt.getTime() + lifetimeDays * DAY_MILLISECONDS)),
    plugins: finish(sections.plugin),
    skills: finish(sections.skill),
  };
}

/**
 * The previous head with a new `seq`, `generated_at` and `expires_at` and nothing else changed: the weekly re-sign.
 *
 * @returns The head (object)
 */
export function refreshHead(previousHead, { generatedAt, lifetimeDays = HEAD_LIFETIME_DAYS }) {
  if (previousHead?.schema !== HEAD_SCHEMA || !Number.isSafeInteger(previousHead.seq)) throw new Error(`the previous head is not a ${HEAD_SCHEMA} document`);
  return {
    ...previousHead,
    seq: previousHead.seq + 1,
    generated_at: isoSeconds(generatedAt),
    expires_at: isoSeconds(new Date(generatedAt.getTime() + lifetimeDays * DAY_MILLISECONDS)),
  };
}

/**
 * Serialises the head as compact JSON.
 *
 * @returns `{head, bytes, sha256, trustedComment}` (object)
 * @throws Error - When the head is larger than MAX_HEAD_BYTES
 */
export function renderHead(head) {
  const bytes = Buffer.from(`${JSON.stringify(head)}\n`);
  if (bytes.length > MAX_HEAD_BYTES) throw new Error(`the head is ${bytes.length} bytes, more than ${MAX_HEAD_BYTES}`);
  const sha256 = sha256Hex(bytes);
  return { head, bytes, sha256, trustedComment: headTrustedComment(head.seq, sha256) };
}

/**
 * Lists where the head disagrees with `index-v2.json`: every index plugin and skill must be the head's pointer of its
 * channel, and the head must list nothing the index does not. Names in `movedByState` (marketplace-state.json yanks
 * or pins their pointers, see marketplace-state.mjs) only need to be in the head. `prereleasePlugins` (index-v2
 * entries of pre-release versions, kept out of the static index) are checked against the head's beta channel.
 *
 * @returns One message per difference, empty when they agree (string[])
 */
export function compareHeadWithIndex(head, indexV2, { movedByState = new Set(), prereleasePlugins = [] } = {}) {
  const problems = [];
  // Pre-release versions (1.0.0-beta.1) are not in the static index but are in the head's beta channel, so a plugin
  // that has only a pre-release is in the head and not in index-v2.json.
  for (const [kind, indexEntries] of [["plugin", [...(indexV2.plugins ?? []), ...prereleasePlugins]], ["skill", indexV2.skills ?? []]]) {
    const headSection = head[`${kind}s`] ?? {};
    const indexNames = new Set();
    for (const entry of indexEntries) {
      indexNames.add(entry.name);
      if (movedByState.has(`${kind}/${entry.name}`) && headSection[entry.name]) continue;
      const headEntry = headSection[entry.name];
      const channel = SEMVER_PATTERN.test(entry.version) ? channelForVersion(entry.version) : "stable";
      if (!headEntry) problems.push(`${kind} ${entry.name}: in ${"index-v2.json"} (${entry.version}), not in the head`);
      else if (headEntry[channel] !== entry.version) problems.push(`${kind} ${entry.name}: index-v2.json lists ${entry.version}, the head's ${channel} is ${headEntry[channel]}`);
    }
    for (const name of Object.keys(headSection)) if (!indexNames.has(name)) problems.push(`${kind} ${name}: in the head, not in index-v2.json`);
  }
  return problems;
}

/**
 * Parses and checks a previous statement or head read back from the marketplace before it is reused. The caller
 * verifies the signature first (verifyFileSignature); this checks what the signature's trusted comment binds.
 *
 * @param bytes - The signed bytes (Buffer)
 * @param trustedComment - The trusted comment of the verified signature (string)
 * @returns The parsed document (object)
 * @throws Error - When the comment does not match the document
 */
export function parseSignedDocument(bytes, trustedComment) {
  const document = JSON.parse(bytes.toString("utf8"));
  const sha256 = sha256Hex(bytes);
  const expected = document.schema === HEAD_SCHEMA
    ? headTrustedComment(document.seq, sha256)
    : document.schema === RELEASE_STATEMENT_SCHEMA ? statementTrustedComment(document.kind, document.name, document.version, sha256) : null;
  if (expected === null || trustedComment !== expected) throw new Error(`the signed document does not match its trusted comment (${trustedComment})`);
  return document;
}

/**
 * Writes the marketplace files of one publish run into `outputDirectory` (replacing what was there):
 *
 * - `statements/<kind>/<name>/<version>.json` and `.minisig` for every plugin and skill of `index-v2.json`;
 * - `head.json` and `head.json.minisig`;
 * - `blobs/icons/*` and `blobs/details/*`, copied from the catalog staging directories;
 * - `upload.json`: what a publish uploads, in order (blobs, statements, then the head).
 *
 * Signatures are verified with the committed public key before this returns. Without a key, a dry run writes
 * unsigned files and warns; a real publish refuses.
 *
 * @param outputDirectory - Where to write (string)
 * @param options - Build options
 * @param options.indexV2 - The parsed `index-v2.json` of this run (object)
 * @param options.catalogDirectory - The catalog staging directory with `icons/` and `details/` (string)
 * @param options.previousHead - The previous verified head (object|null, default null)
 * @param options.previousStatements - The previous verified statements of this run's versions (object[], default [])
 * @param options.generatedAt - Generation time (Date, default now)
 * @param options.baseUrl - Marketplace base URL (string, default marketplaceBaseUrl())
 * @param options.prereleasePlugins - index-v2 entries of pre-release versions, listed only in the marketplace's beta
 *   channel, never in the static indexes (object[], default [])
 * @param options.adjustHead - Applied to the built head before it is checked and signed: marketplace-state.json
 *   (function, default identity)
 * @param options.movedByState - Names whose pointers the state moves (Set, see compareHeadWithIndex)
 * @param options.dryRun - Warn instead of refusing without a key (boolean, default false)
 * @param options.keyPath - Secret key file (string, default from the environment, see withSigningKeyFile)
 * @param options.environment - Variables the key comes from (object, default process.env)
 * @param options.publicKeyPath - Public key to verify with (string, default CATALOG_PUBLIC_KEY_PATH)
 * @param options.minisignBinary - minisign executable (string, default "minisign")
 * @param options.log - Logs a line (function, default console.error)
 * @returns `{head, headPath, statements, signed, uploadPlanPath}` (object)
 * @throws Error - For a statement regression, a head that disagrees with the index, or a signing failure
 */
export function writeMarketplaceFiles(outputDirectory, {
  indexV2, catalogDirectory, previousHead = null, previousStatements = [], generatedAt = new Date(), baseUrl = marketplaceBaseUrl(),
  prereleasePlugins = [], adjustHead = (head) => head, movedByState = new Set(), dryRun = false, keyPath, environment = process.env, publicKeyPath = CATALOG_PUBLIC_KEY_PATH, minisignBinary = "minisign", log = console.error,
}) {
  const publishedAtByKey = new Map(previousStatements.map((statement) => [`${statement.kind}/${statement.name}@${statement.version}`, new Date(statement.published_at)]));
  const publishedAt = (kind, entry) => publishedAtByKey.get(`${kind}/${entry.name}@${entry.version}`) ?? generatedAt;
  const statements = [
    ...(indexV2.plugins ?? []).map((entry) => buildReleaseStatement("plugin", moveEntryAssetsToBlobs(entry, baseUrl), publishedAt("plugin", entry))),
    ...prereleasePlugins.map((entry) => buildReleaseStatement("plugin", moveEntryAssetsToBlobs(entry, baseUrl), publishedAt("plugin", entry))),
    ...(indexV2.skills ?? []).map((entry) => buildReleaseStatement("skill", entry, publishedAt("skill", entry))),
  ];
  const regressions = findStatementRegressions(previousStatements, statements);
  if (regressions.length > 0) throw new Error(`refusing to change published versions in the marketplace:\n  ${regressions.join("\n  ")}`);
  const rendered = statements.map((statement) => renderReleaseStatement(statement));
  const head = renderHead(adjustHead(buildHead(rendered, { previousHead, generatedAt })));
  const problems = compareHeadWithIndex(head.head, indexV2, { movedByState, prereleasePlugins });
  if (problems.length > 0) throw new Error(`the marketplace head disagrees with index-v2.json:\n  ${problems.join("\n  ")}`);

  rmSync(outputDirectory, { recursive: true, force: true });
  const blobFiles = copyBlobs(outputDirectory, catalogDirectory, [...(indexV2.plugins ?? []), ...prereleasePlugins]);
  for (const { bytes, path } of rendered) {
    mkdirSync(dirname(join(outputDirectory, path)), { recursive: true });
    writeFileSync(join(outputDirectory, path), bytes);
  }
  const headPath = join(outputDirectory, HEAD_FILE_NAME);
  writeFileSync(headPath, head.bytes);
  const signed = signMarketplaceFiles(outputDirectory, rendered, head, { dryRun, keyPath, environment, publicKeyPath, minisignBinary, log });
  const uploadPlanPath = join(outputDirectory, "upload.json");
  writeFileSync(uploadPlanPath, `${JSON.stringify({
    seq: head.head.seq,
    blobs: blobFiles,
    statements: rendered.map(({ statement, path, sha256 }) => ({ kind: statement.kind, name: statement.name, version: statement.version, channel: statement.channel, path, sha256 })),
    head: { path: HEAD_FILE_NAME, sha256: head.sha256 },
  }, null, 2)}\n`);
  log(`marketplace: head seq ${head.head.seq}, ${Object.keys(head.head.plugins).length} plugins and ${Object.keys(head.head.skills).length} skills, ${rendered.length} statements, ${blobFiles.length} blobs${signed ? "; signed and verified" : "; unsigned (dry run without a key)"}`);
  return { head: head.head, headPath, statements: rendered.map(({ statement, sha256, path }) => ({ statement, sha256, path })), signed, uploadPlanPath };
}

/** Copies every icon and detail file the plugins link into `blobs/`; returns their paths relative to the output. */
function copyBlobs(outputDirectory, catalogDirectory, pluginEntries) {
  const blobFiles = [];
  const copy = (directoryName, url) => {
    if (typeof url !== "string") return;
    const assetName = basename(new URL(url).pathname);
    const source = join(catalogDirectory, directoryName, assetName);
    if (!existsSync(source)) throw new Error(`${assetName} is not staged in ${join(catalogDirectory, directoryName)}`);
    const relativePath = join("blobs", directoryName, assetName);
    if (blobFiles.includes(relativePath)) return;
    mkdirSync(join(outputDirectory, "blobs", directoryName), { recursive: true });
    copyFileSync(source, join(outputDirectory, relativePath));
    blobFiles.push(relativePath);
  };
  for (const entry of pluginEntries) {
    copy(BLOB_ICON_DIRECTORY, entry.icon_url);
    copy(BLOB_DETAIL_DIRECTORY, entry.detail_url);
  }
  return blobFiles;
}

/** Signs every statement and the head, then verifies them; false for a dry run without a key. */
function signMarketplaceFiles(outputDirectory, rendered, head, { dryRun, keyPath, environment, publicKeyPath, minisignBinary, log }) {
  if (keyPath === undefined) {
    return withSigningKeyFile(environment, (resolvedKeyPath) => signMarketplaceFiles(outputDirectory, rendered, head, { dryRun, keyPath: resolvedKeyPath, publicKeyPath, minisignBinary, log }));
  }
  if (!existsSync(keyPath)) {
    const message = `no catalog signing key at ${keyPath}`;
    if (!dryRun) throw new Error(`${message}; refusing to publish unsigned marketplace files`);
    log(`warning: ${message}; this dry run writes unsigned marketplace files`);
    return false;
  }
  const signed = [
    ...rendered.map(({ path, trustedComment }) => ({ filePath: join(outputDirectory, path), trustedComment })),
    { filePath: join(outputDirectory, HEAD_FILE_NAME), trustedComment: head.trustedComment },
  ];
  for (const { filePath, trustedComment } of signed) signFile(filePath, { keyPath, trustedComment, minisignBinary });
  for (const { filePath, trustedComment } of signed) {
    verifyFileSignature(filePath, { publicKeyPath, minisignBinary });
    const signatureText = readFileSync(`${filePath}${SIGNATURE_SUFFIX}`, "utf8");
    if (!signatureText.split("\n").includes(`trusted comment: ${trustedComment}`)) throw new Error(`${filePath}: the signature does not carry its trusted comment`);
  }
  return true;
}
