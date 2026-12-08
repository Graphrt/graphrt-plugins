/**
 * The pure parts of the automatic publishing of a version-only update of a third-party plugin
 * (docs/plans/marketplace-auto-version-update.md). Nothing here reads the network, a bucket or a clock of its own: the opener, the required check
 * and the release pass in what they know, so all three run the same code.
 *
 * - `parseStableVersion`, `versionJumpAllowed`: the version numbers and the largest step (section 5);
 * - `readApprovedSource`, `rewriteVersions`, `compareUploadToSource`: what ships is the **approved source with the version rewritten**, and an upload
 *   is only a witness that must equal it (section 2);
 * - `judgeCandidate`: the conditions of section 1 that come from a scan record and the repository;
 * - `checkAutoUpdates`: the grammar of `community-auto-updates.json` (never throws: the signing job reads it);
 * - `checkLimits`: the daily limits, counted from the history it is given.
 */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isMalwareReason } from "./auto-yanks.mjs";
import { AUTO_UPDATE_LIMITS, MAX_AUTO_UPDATE_ENTRIES } from "./auto-update-constants.mjs";
import { isSubmissionEntry } from "./community-plugins.mjs";
import { entryOutsideDirectory } from "./review-source.mjs";
import { readComparison } from "./scan-compare.mjs";
import { checkScanRecord } from "./scan-gate.mjs";
import { versionBumpOnly } from "./scan-report.mjs";

const MANIFEST_NAME = "graphrt-plugin.json";
const SHA256 = /^[0-9a-f]{64}$/;
const STABLE_VERSION = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;
const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const MAX_JSON_DEPTH = 64;
const MAX_LISTED_DIFFERENCES = 10;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Why a candidate or an update is not for the automatic path: a fixed sentence, never text from the upload. */
export class NotEligible extends Error {}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Version numbers
// ---------------------------------------------------------------------------------------------------------------------------------------------

/**
 * `{major, minor, patch}` of a plain `X.Y.Z` (no leading zeros, no pre-release, no build metadata, nothing around it), or null. The numbers are
 * compared as numbers, never as text (`1.10.0` is greater than `1.9.0`).
 */
export function parseStableVersion(text) {
  if (typeof text !== "string") return null;
  const match = STABLE_VERSION.exec(text);
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : null;
}

/** -1, 0 or 1 for two parsed versions. */
export function compareParsed(left, right) {
  for (const part of ["major", "minor", "patch"]) {
    if (left[part] !== right[part]) return left[part] < right[part] ? -1 : 1;
  }
  return 0;
}

/**
 * Whether `next` is an allowed step from `current` (section 5): exactly one of the same major and minor with a patch from +1 to +10; the next minor with
 * a patch from 0 to 10; the next major with minor 0 and a patch from 0 to 10. Both are text; anything that is not a stable `X.Y.Z` is refused.
 */
export function versionJumpAllowed(current, next, { maxPatchStep = AUTO_UPDATE_LIMITS.maxPatchStep } = {}) {
  const from = parseStableVersion(current);
  const to = parseStableVersion(next);
  if (!from || !to) return false;
  if (to.major === from.major && to.minor === from.minor) return to.patch > from.patch && to.patch - from.patch <= maxPatchStep;
  if (to.major === from.major && to.minor === from.minor + 1) return to.patch <= maxPatchStep;
  if (to.major === from.major + 1) return to.minor === 0 && to.patch <= maxPatchStep;
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// JSON, located: where the value of a key is, as bytes
// ---------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Parses JSON text and remembers where every value is. It is strict where `JSON.parse` is not: a **duplicate key** in any object, a byte order mark, a
 * depth beyond 64 and anything after the root value throw. Each node is `{start, end, kind, members?}` with offsets into the text.
 */
function locateJson(text) {
  if (typeof text !== "string") throw new NotEligible("a file is not text");
  if (text.charCodeAt(0) === 0xfeff) throw new NotEligible("a JSON file starts with a byte order mark");
  let position = 0;
  const skipSpace = () => {
    while (position < text.length && " \t\n\r".includes(text[position])) position += 1;
  };
  const fail = () => { throw new NotEligible("a JSON file is not valid JSON"); };
  const parseValue = (depth) => {
    if (depth > MAX_JSON_DEPTH) throw new NotEligible("a JSON file is nested too deep");
    skipSpace();
    const start = position;
    const character = text[position];
    if (character === "{") return parseObject(depth, start);
    if (character === "[") return parseArray(depth, start);
    if (character === '"') return parseString(start);
    const literal = /^(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/.exec(text.slice(position, position + 400));
    if (!literal) return fail();
    position += literal[0].length;
    return { kind: "literal", start, end: position };
  };
  const parseString = (start) => {
    position += 1;
    while (position < text.length && text[position] !== '"') {
      if (text.charCodeAt(position) < 0x20) fail();
      position += text[position] === "\\" ? 2 : 1;
    }
    if (position >= text.length) fail();
    position += 1;
    let value;
    try {
      value = JSON.parse(text.slice(start, position));
    } catch {
      return fail();
    }
    return { kind: "string", start, end: position, value };
  };
  const parseArray = (depth, start) => {
    position += 1;
    skipSpace();
    if (text[position] === "]") { position += 1; return { kind: "array", start, end: position }; }
    for (;;) {
      parseValue(depth + 1);
      skipSpace();
      if (text[position] === ",") { position += 1; continue; }
      if (text[position] === "]") { position += 1; return { kind: "array", start, end: position }; }
      return fail();
    }
  };
  const parseObject = (depth, start) => {
    position += 1;
    const members = new Map();
    skipSpace();
    if (text[position] === "}") { position += 1; return { kind: "object", start, end: position, members }; }
    for (;;) {
      skipSpace();
      if (text[position] !== '"') fail();
      const key = parseString(position);
      if (members.has(key.value)) throw new NotEligible("a JSON file has a duplicate key");
      skipSpace();
      if (text[position] !== ":") fail();
      position += 1;
      members.set(key.value, parseValue(depth + 1));
      skipSpace();
      if (text[position] === ",") { position += 1; continue; }
      if (text[position] === "}") { position += 1; return { kind: "object", start, end: position, members }; }
      return fail();
    }
  };
  const root = parseValue(0);
  skipSpace();
  if (position !== text.length) fail();
  return root;
}

/**
 * The nodes of the `version` values of a file that the automatic path may rewrite: `graphrt-plugin.json` (required), `package.json` (when it has a
 * `version`), `package-lock.json` (its root `version` and `packages[""].version`, when they are there). Each must hold exactly `from`; any other value,
 * or a `version` that is not a plain string, makes the update not eligible.
 */
function versionNodes(path, text, from) {
  const root = locateJson(text);
  if (root.kind !== "object") throw new NotEligible(`${path} is not a JSON object`);
  const nodes = [];
  const take = (container, label, { required }) => {
    const node = container.members.get("version");
    if (!node) {
      if (required) throw new NotEligible(`${label} has no version`);
      return;
    }
    if (node.kind !== "string" || node.value !== from) throw new NotEligible(`${label} has a version that is not the approved version`);
    if (text.slice(node.start, node.end) !== JSON.stringify(from)) throw new NotEligible(`${label} writes its version in a form the rewrite does not accept`);
    nodes.push(node);
  };
  take(root, path, { required: path === MANIFEST_NAME });
  if (path === "package-lock.json") {
    const packages = root.members.get("packages");
    const rootPackage = packages?.kind === "object" ? packages.members.get("") : null;
    if (rootPackage) {
      if (rootPackage.kind !== "object") throw new NotEligible("package-lock.json has a root package that is not an object");
      take(rootPackage, 'package-lock.json "packages[\\"\\"]"', { required: false });
    }
  }
  return nodes;
}

const REWRITTEN_FILES = [MANIFEST_NAME, "package.json", "package-lock.json"];

/**
 * The approved source with the version rewritten: the same files, byte for byte, except that `from` becomes `to` at the value of `version` in
 * `graphrt-plugin.json`, in `package.json` and in `package-lock.json` (at its root and at `packages[""]`), and nowhere else.
 *
 * @param files - The approved source: Map of relative path to `{content: Buffer, executable: boolean}` (Map)
 * @param versions - `{from, to}`: two stable versions (object)
 * @returns A new Map (Map)
 * @throws NotEligible - When a file the rewrite touches is not what it expects (a duplicate key, a byte order mark, another version value, ...)
 */
export function rewriteVersions(files, { from, to }) {
  if (!parseStableVersion(from) || !parseStableVersion(to)) throw new NotEligible("a version is not a plain stable version");
  const rewritten = new Map(files);
  for (const path of REWRITTEN_FILES) {
    const file = files.get(path);
    if (!file) {
      if (path === MANIFEST_NAME) throw new NotEligible("the approved source has no manifest");
      continue;
    }
    const text = file.content.toString("utf8");
    if (Buffer.from(text, "utf8").compare(file.content) !== 0) throw new NotEligible(`${path} is not valid UTF-8`);
    const nodes = versionNodes(path, text, from).sort((left, right) => right.start - left.start);
    let result = text;
    for (const node of nodes) result = `${result.slice(0, node.start)}${JSON.stringify(to)}${result.slice(node.end)}`;
    rewritten.set(path, { content: Buffer.from(result, "utf8"), executable: file.executable });
  }
  return rewritten;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The approved source and the upload
// ---------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Reads an approved source directory (`submissions/<name>/<version>/`) as a Map of relative path to `{content, executable}`. A symbolic link, anything
 * that is not a regular file or directory, or more files than the limit, throws NotEligible: a reviewed source holds none of them.
 */
export function readApprovedSource(directory, { maxFiles = AUTO_UPDATE_LIMITS.maxSourceFiles } = {}) {
  const files = new Map();
  const walk = (relative) => {
    for (const name of readdirSync(join(directory, relative)).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      const stat = lstatSync(join(directory, path));
      if (stat.isDirectory()) {
        walk(path);
      } else if (stat.isFile()) {
        if (files.size >= maxFiles) throw new NotEligible("the approved source has too many files");
        files.set(path, { content: readFileSync(join(directory, path)), executable: (stat.mode & 0o111) !== 0 });
      } else {
        throw new NotEligible("the approved source holds something that is not a regular file");
      }
    }
  };
  walk("");
  return files;
}

/**
 * Whether an upload is the approved source with only the version rewritten: the same set of files, the same bytes, the same executable bit, once the
 * approved source's version has been rewritten. **Nothing else may be in the upload.** The filter of `writeReviewSource` (no dotfiles) is *not* applied
 * to the upload: a file that is in the new upload and not in the approved source, a dotfile such as `.env` or `.hidden.mjs` included, or an empty
 * directory, is a difference, because it is something the publisher put into the new version that the reviewed source never held (and that would
 * silently not ship). **The one exception is the contents of `node_modules`**: `writeReviewSource` and the rebuild never take them ("if any, never
 * shipped"), a normal upload carries them, and they are installed again from the lockfile that this comparison proves unchanged. Treating them as a
 * difference would turn the path off for nearly every publisher.
 *
 * Differences are listed with fixed sentences and printable paths, never with content.
 *
 * @param input.uploadEntries - The upload's entries (readTarGz) (object[])
 * @param input.pluginName - The plugin's name (string)
 * @param input.approvedFiles - `readApprovedSource` of the approved version (Map)
 * @param input.from - The approved version (string)
 * @param input.to - The new version (string)
 * @returns `{ok, problems}` (object)
 */
export function compareUploadToSource({ uploadEntries, pluginName, approvedFiles, from, to }) {
  const problems = [];
  const note = (text) => { if (problems.length < MAX_LISTED_DIFFERENCES) problems.push(text); };
  if (!Array.isArray(uploadEntries) || typeof pluginName !== "string" || !(approvedFiles instanceof Map)) return { ok: false, problems: ["the comparison was not given an upload, a plugin name and an approved source"] };
  let expected;
  try {
    expected = rewriteVersions(approvedFiles, { from, to });
  } catch (error) {
    if (error instanceof NotEligible) return { ok: false, problems: [error.message] };
    throw error;
  }
  if (entryOutsideDirectory(uploadEntries, pluginName)) return { ok: false, problems: ["the upload has an entry outside the plugin's directory"] };
  const prefix = `${pluginName}/`;
  const dependencies = `${pluginName}/node_modules`;
  const actual = new Map();
  const directories = new Set();
  for (const item of uploadEntries) {
    if (item.path === pluginName || item.path === dependencies || item.path.startsWith(`${dependencies}/`)) continue;
    const relative = item.path.slice(prefix.length);
    if (item.type === "file") actual.set(relative, { content: Buffer.from(item.content), executable: (item.mode & 0o111) !== 0 });
    else if (item.type === "directory") directories.add(relative.replace(/\/$/, ""));
    else note(`not a regular file or directory: ${safePath(relative)}`);
  }
  for (const [path, file] of expected) {
    const found = actual.get(path);
    if (!found) note(`missing from the upload: ${safePath(path)}`);
    else if (!found.content.equals(file.content)) note(`differs: ${safePath(path)}`);
    else if (found.executable !== file.executable) note(`the executable bit differs: ${safePath(path)}`);
  }
  for (const path of actual.keys()) if (!expected.has(path)) note(`not in the approved source: ${safePath(path)}`);
  const ancestors = new Set();
  for (const path of expected.keys()) for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) ancestors.add(path.slice(0, slash));
  for (const directory of directories) if (!ancestors.has(directory)) note(`a directory the approved source does not have: ${safePath(directory)}`);
  return { ok: problems.length === 0, problems };
}

/** A path for a message: printable ASCII only, short. */
function safePath(path) {
  return path.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
}

/**
 * Whether a tarball that the build job made is what the approved source gives: every file of it outside `node_modules` is a file of the source with
 * the version rewritten, with the same bytes and executable bit (the packer drops tests and dotfiles, so the source may have more), and the manifest is the
 * rewritten manifest apart from `checksums`, which the packer writes. A pure check, with no code run: the job that signs uses it so that it trusts the
 * build job's tarball for its digest and no further.
 *
 * @param input.tarballEntries - The entries of the tarball (readTarGz) (object[])
 * @param input.derivedFiles - `rewriteVersions(approvedFiles, ...)` (Map)
 * @returns Fixed sentences, empty when it holds (string[])
 */
export function tarballDifferences({ tarballEntries, pluginName, derivedFiles }) {
  const problems = [];
  const note = (text) => { if (problems.length < MAX_LISTED_DIFFERENCES) problems.push(text); };
  const prefix = `${pluginName}/`;
  const dependencies = `${pluginName}/node_modules`;
  for (const item of tarballEntries) {
    if (item.path === pluginName || item.path === dependencies || item.path.startsWith(`${dependencies}/`)) continue;
    if (!item.path.startsWith(prefix)) { note("an entry outside the plugin's directory"); continue; }
    if (item.type === "directory") continue;
    if (item.type !== "file") { note(`not a regular file or directory: ${safePath(item.path)}`); continue; }
    const relative = item.path.slice(prefix.length);
    const source = derivedFiles.get(relative);
    if (!source) { note(`not in the approved source: ${safePath(relative)}`); continue; }
    if (relative === MANIFEST_NAME) {
      try {
        const left = JSON.parse(item.content.toString("utf8"));
        const right = JSON.parse(source.content.toString("utf8"));
        delete left.checksums;
        delete right.checksums;
        if (JSON.stringify(sortedKeys(left)) !== JSON.stringify(sortedKeys(right))) note(`differs: ${MANIFEST_NAME}`);
      } catch {
        note(`differs: ${MANIFEST_NAME}`);
      }
      continue;
    }
    if (!Buffer.from(item.content).equals(source.content)) note(`differs: ${safePath(relative)}`);
    else if (((item.mode & 0o111) !== 0) !== source.executable) note(`the executable bit differs: ${safePath(relative)}`);
  }
  return problems;
}

/** The same value with the keys of every object in order, so that two documents are compared by what they say and not by the order they say it in. */
function sortedKeys(value) {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedKeys(value[key])]));
  return value;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Conditions that come from the scan record and the repository
// ---------------------------------------------------------------------------------------------------------------------------------------------

const SCANNER_LABEL = /^graphrt-marketplace-scanner\/(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:\+rules\.[0-9a-f]{6,64})?$/;
const RULESET_LABEL = /^plugin-scan\/(0|[1-9][0-9]{0,8})$/;

/** The integer of a `plugin-scan/<n>` ruleset label as the scanner writes it, or null. */
export function parseRuleset(label) {
  const match = typeof label === "string" ? RULESET_LABEL.exec(label) : null;
  return match ? Number(match[1]) : null;
}

/** `{major, minor, patch}` of `graphrt-marketplace-scanner/X.Y.Z[+rules.<hash>]` as the scanner writes it, or null. */
export function parseScanner(label) {
  const match = typeof label === "string" ? SCANNER_LABEL.exec(label) : null;
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : null;
}

/** The engine's comparison schema the path reads (`COMPARISON_SCHEMA` of the crate): a record that says another one is not read. */
const EXPECTED_COMPARISON_SCHEMA = 1;

/**
 * Whether the record's `engine` is well formed, as the marketplace writes it since 0.7.0 (`{name, version, rev, ruleset, report_schema,
 * comparison_schema}`): a record **without** it was written by an older scanner, whose engine cannot be told from one that compared numbers wrongly
 * (the version of the crate and the ruleset did not change with Graphrt/graphrt PR 309), so it is **too old**.
 */
function engineIsReadable(record) {
  const { engine } = record ?? {};
  return isObject(engine) && typeof engine.name === "string" && engine.name.length > 0 && typeof engine.version === "string" && engine.version.length > 0
    && typeof engine.rev === "string" && /^[0-9a-f]{7,64}$/.test(engine.rev) && engine.ruleset === record?.report?.ruleset
    && Number.isInteger(engine.report_schema) && engine.comparison_schema === EXPECTED_COMPARISON_SCHEMA;
}

/**
 * Whether the record is from a scanner and rules at least the minimums, in the formats of a real record. The scanner's own version (`scanner`,
 * which does change with every marketplace release) is what carries the engine fix, so the minimum is a scanner `X.Y.Z` (0.7.0 and later write the
 * `engine` field), and a record **without a readable `engine` is too old**. A minimum that is not set (`null`), a minimum or a label in any other
 * format, is "no".
 */
export function scanIsNewEnough(record, minimums) {
  const rulesetMinimum = minimums?.ruleset;
  const scannerMinimum = parseStableVersion(minimums?.scanner);
  const revs = minimums?.engineRevs;
  if (!Number.isInteger(rulesetMinimum) || rulesetMinimum < 0 || !scannerMinimum) return false;
  if (!Array.isArray(revs) || revs.length === 0 || !revs.every((rev) => typeof rev === "string" && /^[0-9a-f]{7,64}$/.test(rev))) return false;
  if (!engineIsReadable(record) || !revs.includes(record.engine.rev)) return false;
  const ruleset = parseRuleset(record?.report?.ruleset);
  const scanner = parseScanner(record?.scanner);
  return ruleset !== null && scanner !== null && ruleset >= rulesetMinimum && compareParsed(scanner, scannerMinimum) >= 0;
}

/**
 * Whether the publisher was rejected recently, from the **submission records** (the marketplace's publisher record holds a text status and no
 * history): any record of this publisher with status `rejected` whose `updated_at` is inside the window counts. Fails closed: a rejected record
 * whose time cannot be read counts as recent, and anything that is not a list of records is "rejected".
 *
 * @param input.records - The submission records `{publisher, status, updated_at}` (object[])
 * @param input.publisher - The publisher's slug (string)
 * @param input.now - The time, in milliseconds (number)
 * @param input.windowMs - How far back a rejection counts (number)
 * @returns True when there was a recent rejection, or when the answer cannot be known (boolean)
 */
export function publisherWasRecentlyRejected({ records, publisher, now, windowMs }) {
  if (!Array.isArray(records) || typeof publisher !== "string" || publisher.length === 0 || !isFiniteNumber(now) || !isFiniteNumber(windowMs) || windowMs <= 0) return true;
  for (const record of records) {
    if (!isObject(record)) return true;
    if (record.publisher !== publisher || record.status !== "rejected") continue;
    const at = typeof record.updated_at === "string" ? Date.parse(record.updated_at) : Number.NaN;
    if (!Number.isFinite(at) || now - at < windowMs) return true;
  }
  return false;
}

const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);

/**
 * What is wrong with the input of `judgeCandidate`, as fixed sentences. **Every input is required**: a missing, null or malformed one is a reason, not a
 * default that lets the candidate through (the review of PR 210 found that 30 of 96 mutations of the input were still eligible).
 */
function judgeInputProblems(input) {
  if (!isObject(input)) return ["the input is not an object"];
  const problems = [];
  const need = (name, ok) => { if (!Object.hasOwn(input, name) || !ok(input[name])) problems.push(`${name} is missing or malformed`); };
  const text = (value) => typeof value === "string" && value.length > 0;
  need("submission", (value) => isObject(value) && text(value.name) && text(value.version) && text(value.publisher));
  need("record", isObject);
  need("sha256", (value) => typeof value === "string" && SHA256.test(value));
  need("published", (value) => value === null || isObject(value));
  need("registryEntry", (value) => value === null || isObject(value));
  need("state", (value) => isObject(value) && isObject(value.plugins));
  need("knownVersions", isStringList);
  need("publisherPluginNames", isStringList);
  need("publisherRecentlyRejected", (value) => typeof value === "boolean");
  need("sourceDirectoryPresent", (value) => typeof value === "boolean");
  need("now", isFiniteNumber);
  need("maxRecordAgeMs", (value) => isFiniteNumber(value) && value > 0);
  need("minimums", (value) => isObject(value) && Object.hasOwn(value, "ruleset") && Object.hasOwn(value, "scanner") && Object.hasOwn(value, "engineRevs"));
  return problems;
}

/**
 * The conditions of section 1 that a scan record and the repository decide. The caller has already checked the record's shape
 * (`checkScanRecord`) and passes what it knows; nothing here reads a file. **Every field of the input is required** (see `judgeInputProblems`): the
 * answer for a missing or malformed one is "not eligible", with the field named.
 *
 * @param input.submission - `{name, version, publisher}` of the upload (object)
 * @param input.record - The scan record of the upload **as read** (object): `judgeCandidate` runs `checkScanRecord` on it itself and never takes the
 *   caller's word that it was checked
 * @param input.sha256 - The sha256 of the archive that was downloaded; the record must be about it (string)
 * @param input.published - `publishedBaseline` of the registry entry (object|null)
 * @param input.registryEntry - The human-approved registry entry of the plugin (object|null)
 * @param input.state - The marketplace state with the automatic yanks merged in (object)
 * @param input.knownVersions - Every version of the plugin published or pending, the approved one included (string[])
 * @param input.publisherPluginNames - The plugins of the registry whose entry has this publisher, the plugin itself included (string[])
 * @param input.publisherRecentlyRejected - The marketplace's record: a rejection or suspension in the flag window (boolean)
 * @param input.sourceDirectoryPresent - `submissions/<name>/<base version>/` exists (boolean)
 * @param input.now - The time, in milliseconds (number)
 * @param input.maxRecordAgeMs - The oldest the record may be (number)
 * @param input.minimums - `{ruleset, scanner, engineRevs}`, `MINIMUM_SCAN_VERSIONS` of the constants (object)
 * @returns `{eligible, failed}` where each failure is `{condition, why}` with a fixed sentence; condition 0 is a bad input (object)
 */
export function judgeCandidate(input) {
  const inputProblems = judgeInputProblems(input);
  if (inputProblems.length > 0) return { eligible: false, failed: inputProblems.map((why) => ({ condition: 0, why })) };
  try {
    return judge(input);
  } catch {
    return { eligible: false, failed: [{ condition: 0, why: "the input has a shape the checks do not understand" }] };
  }
}

function judge(input) {
  const failed = [];
  const fail = (condition, why) => failed.push({ condition, why });
  const { submission, published, registryEntry, state } = input;
  const checked = checkScanRecord(input.record, { sha256: input.sha256, now: new Date(input.now) });
  if (!checked.record) return { eligible: false, failed: [{ condition: 1, why: checked.problem }] };
  const { record, incomplete } = checked;

  const comparison = readComparison(record, published);
  if (comparison.state !== "ok") fail(2, comparison.state === "absent" ? "the scan record has no comparison with the approved version" : "the comparison in the scan record cannot be trusted");
  const bump = comparison.state === "ok" ? versionBumpOnly({ record, comparison: comparison.comparison, incomplete }) : { versionOnly: false };
  if (comparison.state === "ok" && !bump.versionOnly) fail(2, bump.why);
  if (incomplete.length > 0) fail(1, "the scan is incomplete");

  if (comparison.state === "ok") {
    const { version } = comparison.comparison;
    if (!version || version.from !== published?.version || version.to !== submission.version) fail(13, "the comparison is not between the approved version and this one");
  }

  if (!registryEntry || !published || published.problem) fail(3, published?.problem ?? "there is no approved version published");
  else if (registryEntry.tarball_sha256 !== published.uploadSha256) fail(3, "the approved upload is not the one the registry pins");
  if (!registryEntry || registryEntry.publisher_slug !== submission.publisher) fail(4, "the publisher is not the one of the approved version");
  if (!registryEntry || !isSubmissionEntry(registryEntry)) fail(11, "the approved version is not a marketplace submission");
  if (!input.sourceDirectoryPresent) fail(11, "the approved version has no reviewed source in this repository");

  const next = parseStableVersion(submission.version);
  const known = input.knownVersions.map(parseStableVersion);
  if (!next) fail(9, "the version is not a plain stable version");
  else if (known.length === 0) fail(9, "no published version is known, so the version cannot be compared");
  else if (known.some((version) => version === null)) fail(9, "a published version is not a plain stable version");
  else if (published?.version && !input.knownVersions.includes(published.version)) fail(9, "the approved version is not among the known versions");
  else if (known.some((version) => compareParsed(version, next) >= 0)) fail(9, "the version is not greater than every published or pending version");
  else {
    const newest = known.reduce((best, version) => (compareParsed(version, best) > 0 ? version : best));
    if (!versionJumpAllowed(`${newest.major}.${newest.minor}.${newest.patch}`, submission.version)) fail(9, "the version jumps further than one step");
  }

  if (!publisherIsClear(input)) fail(5, "the publisher has a security yank, a yank of the approved version or a recent rejection, or the plugin is not in the publisher's list");

  if (!scanIsNewEnough(record, input.minimums)) fail(7, "the scan is older than the engine and rules the path requires, is in a format that cannot be compared, or the minimums are not set");

  const scannedAt = Date.parse(record.scanned_at ?? "");
  if (!Number.isFinite(scannedAt) || input.now - scannedAt > input.maxRecordAgeMs || scannedAt - input.now > 5 * 60_000) fail(14, "the scan record is too old, or from the future");

  return { eligible: failed.length === 0, failed };
}

/** Whether the publisher has no malware yank on any version and the base version is not yanked (the yank half of condition 5), plus the rejection flag the input carries. */
export function publisherIsClear(input) {
  const { state, submission, published } = input;
  if (input.publisherRecentlyRejected !== false) return false;
  if (!input.publisherPluginNames.includes(submission.name)) return false;
  for (const name of input.publisherPluginNames) {
    const yanked = Object.hasOwn(state.plugins, name) && isObject(state.plugins[name]) ? state.plugins[name].yanked : null;
    if (!isObject(yanked)) continue;
    for (const version of Object.keys(yanked)) if (isMalwareReason(yanked[version])) return false;
  }
  const baseYanks = Object.hasOwn(state.plugins, submission.name) && isObject(state.plugins[submission.name]) ? state.plugins[submission.name].yanked : null;
  return !(published?.version && isObject(baseYanks) && Object.hasOwn(baseYanks, published.version));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------------------------------------------------------------------------

/** The reason of an entry: built from the entry's fields only, never from text of the archive or the record. */
export function autoUpdateReason({ plugin, version, baseVersion, uploadSha256 }) {
  return `auto-update: ${plugin} ${version} published automatically from the reviewed ${baseVersion} (upload ${uploadSha256.slice(0, 12)})`;
}

const ENTRY_FIELDS = ["submission", "upload_sha256", "base_version", "base_upload_sha256", "publisher_slug", "scan_sha256", "valid_until", "reason"];

/**
 * Checks `community-auto-updates.json` and **never throws**: the signing job reads it. An entry that is not exactly the grammar is ignored with a fixed
 * reason, and the rest is kept. The maps have no prototype, a name that is not a plugin of `knownPlugins` or is in `officialNames` is ignored, and at
 * most `maxEntries` entries are read.
 *
 * @param parsed - The parsed JSON (anything)
 * @param options.knownPlugins - The plugin names of the registry (Set)
 * @param options.officialNames - The names of the first-party plugins (Set)
 * @returns `{entries, ignored, problems}`: `entries` is `[{plugin, version, ...fields, validUntilMs}]` (object)
 */
export function checkAutoUpdates(parsed, { knownPlugins = new Set(), officialNames = new Set(), maxEntries = MAX_AUTO_UPDATE_ENTRIES } = {}) {
  const entries = [];
  const ignored = [];
  const problems = [];
  if (!isObject(parsed) || parsed.schema !== 1 || !isObject(parsed.updates)) {
    problems.push("the file is not {schema: 1, updates: {...}}");
    return { entries, ignored, problems };
  }
  let seen = 0;
  for (const plugin of Object.keys(parsed.updates)) {
    const versions = parsed.updates[plugin];
    if (!PLUGIN_NAME.test(plugin) || !knownPlugins.has(plugin) || officialNames.has(plugin) || !isObject(versions)) {
      ignored.push({ plugin: safePath(plugin), version: null, why: "the plugin is not a third-party plugin of the registry" });
      continue;
    }
    for (const version of Object.keys(versions)) {
      seen += 1;
      if (seen > maxEntries) {
        problems.push(`more than ${maxEntries} entries; the rest are ignored`);
        return { entries, ignored, problems };
      }
      const why = entryProblem(plugin, version, versions[version]);
      if (why) ignored.push({ plugin, version: safePath(version), why });
      else entries.push({ plugin, version, ...pick(versions[version]), validUntilMs: Date.parse(versions[version].valid_until) });
    }
  }
  return { entries, ignored, problems };
}

function pick(entry) {
  return Object.fromEntries(ENTRY_FIELDS.map((field) => [field, entry[field]]));
}

function entryProblem(plugin, version, entry) {
  if (!parseStableVersion(version)) return "the version is not a plain stable version";
  if (!isObject(entry)) return "the entry is not an object";
  const keys = Object.keys(entry).sort();
  if (keys.join() !== [...ENTRY_FIELDS].sort().join()) return "the entry does not have exactly the fields of the grammar";
  for (const field of ["submission", "publisher_slug", "base_version", "valid_until", "reason"]) if (typeof entry[field] !== "string") return `${field} is not a string`;
  for (const field of ["upload_sha256", "base_upload_sha256", "scan_sha256"]) if (typeof entry[field] !== "string" || !SHA256.test(entry[field])) return `${field} is not a sha256`;
  if (!/^[0-9A-Za-z_-]{1,64}$/.test(entry.submission)) return "the submission id is not well formed";
  if (!SLUG.test(entry.publisher_slug)) return "the publisher slug is not well formed";
  if (!parseStableVersion(entry.base_version)) return "the base version is not a plain stable version";
  if (compareParsed(parseStableVersion(version), parseStableVersion(entry.base_version)) <= 0) return "the version is not greater than the base version";
  if (!TIMESTAMP.test(entry.valid_until) || !Number.isFinite(Date.parse(entry.valid_until))) return "valid_until is not a UTC timestamp";
  if (entry.reason !== autoUpdateReason({ plugin, version, baseVersion: entry.base_version, uploadSha256: entry.upload_sha256 })) return "the reason is not the template's";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------------------------------------------------------

/**
 * The limits of section 5, counted from the history that the caller reads from the repository (every pull request with the label, open, merged or
 * closed, and the entries the file has), plus the entries being added. **Every input is required and checked**: a history item without a finite `at`,
 * a missing `now` or a `consecutive` that is not a Map is a violation (the answer is "no"), never a history that is silently not counted. A history
 * item dated in the future counts (it is inside the window).
 *
 * @param input.history - `[{plugin, publisher, at}]` with `at` in milliseconds (object[])
 * @param input.added - `[{plugin, publisher}]` being added now, at least one (object[])
 * @param input.consecutive - Map of plugin to the automatic updates since a person last reviewed one (Map)
 * @param input.now - The time, in milliseconds (number)
 * @param input.limits - The limits (object)
 * @returns `{ok, violations, alerts}` with fixed sentences (object)
 */
export function checkLimits(input) {
  const bad = limitsInputProblems(input);
  if (bad.length > 0) return { ok: false, violations: bad, alerts: [] };
  const { history, added, consecutive, now, limits } = input;
  const recent = history.filter((item) => now - item.at < limits.windowMs);
  const all = [...recent, ...added];
  const count = (predicate) => all.filter(predicate).length;
  const violations = [];
  const alerts = [];
  const check = (label, used, limit) => {
    if (used > limit) violations.push(`${label}: ${used} in 24 hours, the limit is ${limit}`);
    else if (used >= limit * limits.alertShare) alerts.push(`${label}: ${used} of ${limit}`);
  };
  check("all publishers", all.length, limits.totalPerDay);
  for (const publisher of new Set(added.map((item) => item.publisher))) check(`publisher ${safePath(publisher)}`, count((item) => item.publisher === publisher), limits.perPublisherPerDay);
  for (const plugin of new Set(added.map((item) => item.plugin))) {
    check(`plugin ${safePath(plugin)}`, count((item) => item.plugin === plugin), limits.perPluginPerDay);
    const inARow = (consecutive.get(plugin) ?? 0) + added.filter((item) => item.plugin === plugin).length;
    if (inARow > limits.consecutivePerPlugin) violations.push(`plugin ${safePath(plugin)}: ${inARow} automatic updates in a row, a person has to review one first`);
  }
  return { ok: violations.length === 0, violations, alerts };
}

function limitsInputProblems(input) {
  if (!isObject(input)) return ["the input of the limits is not an object"];
  const problems = [];
  const need = (name, ok) => { if (!Object.hasOwn(input, name) || !ok(input[name])) problems.push(`${name} of the limits is missing or malformed`); };
  const text = (value) => typeof value === "string" && value.length > 0;
  need("history", (value) => Array.isArray(value) && value.every((item) => isObject(item) && text(item.plugin) && text(item.publisher) && isFiniteNumber(item.at)));
  need("added", (value) => Array.isArray(value) && value.length > 0 && value.every((item) => isObject(item) && text(item.plugin) && text(item.publisher)));
  need("consecutive", (value) => value instanceof Map && [...value.values()].every((count) => Number.isInteger(count) && count >= 0));
  need("now", isFiniteNumber);
  need("limits", (value) => isObject(value) && ["perPluginPerDay", "perPublisherPerDay", "totalPerDay", "consecutivePerPlugin", "windowMs", "alertShare"].every((key) => isFiniteNumber(value[key]) && value[key] > 0));
  return problems;
}
