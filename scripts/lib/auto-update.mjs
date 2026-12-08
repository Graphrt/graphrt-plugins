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
import { AUTO_UPDATE_LIMITS, MAX_AUTO_UPDATE_ENTRIES, MINIMUM_SCAN_VERSIONS } from "./auto-update-constants.mjs";
import { isSubmissionEntry } from "./community-plugins.mjs";
import { entryOutsideDirectory, reviewSourceEntries } from "./review-source.mjs";
import { readComparison } from "./scan-compare.mjs";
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
 * The files of an upload that count (the filter of `writeReviewSource`) as a Map of relative path to `{content, executable}`.
 *
 * @param entries - The entries of the upload (readTarGz) (object[])
 * @param pluginName - The plugin's name (string)
 * @throws NotEligible - When something is outside the plugin's directory
 */
export function uploadSourceFiles(entries, pluginName) {
  if (entryOutsideDirectory(entries, pluginName)) throw new NotEligible("the upload has an entry outside the plugin's directory");
  const prefix = `${pluginName}/`;
  const files = new Map();
  for (const entry of reviewSourceEntries(entries, pluginName)) {
    files.set(entry.path.slice(prefix.length), { content: Buffer.from(entry.content), executable: (entry.mode & 0o111) !== 0 });
  }
  return files;
}

/**
 * Whether an upload is the approved source with only the version rewritten: the same set of files, the same bytes, the same executable bit, once the
 * upload has gone through the filter of `writeReviewSource` and the approved source's version has been rewritten. Differences are listed with fixed
 * sentences and paths, never with content.
 *
 * @param input.uploadEntries - The upload's entries (readTarGz) (object[])
 * @param input.pluginName - The plugin's name (string)
 * @param input.approvedFiles - `readApprovedSource` of the approved version (Map)
 * @param input.from - The approved version (string)
 * @param input.to - The new version (string)
 * @returns `{ok, problems}` (object)
 */
export function compareUploadToSource({ uploadEntries, pluginName, approvedFiles, from, to }) {
  let expected;
  let actual;
  try {
    expected = rewriteVersions(approvedFiles, { from, to });
    actual = uploadSourceFiles(uploadEntries, pluginName);
  } catch (error) {
    if (error instanceof NotEligible) return { ok: false, problems: [error.message] };
    throw error;
  }
  const problems = [];
  const note = (text) => { if (problems.length < MAX_LISTED_DIFFERENCES) problems.push(text); };
  for (const [path, file] of expected) {
    const found = actual.get(path);
    if (!found) note(`missing from the upload: ${safePath(path)}`);
    else if (!found.content.equals(file.content)) note(`differs: ${safePath(path)}`);
    else if (found.executable !== file.executable) note(`the executable bit differs: ${safePath(path)}`);
  }
  for (const path of actual.keys()) if (!expected.has(path)) note(`not in the approved source: ${safePath(path)}`);
  return { ok: problems.length === 0 && expected.size === actual.size, problems };
}

/** A path for a message: printable ASCII only, short. */
function safePath(path) {
  return path.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Conditions that come from the scan record and the repository
// ---------------------------------------------------------------------------------------------------------------------------------------------

/** `[n, n, n...]` of a dotted-number label, or null. */
function dottedNumbers(label) {
  if (typeof label !== "string" || !/^[0-9]+(?:\.[0-9]+){0,3}$/.test(label)) return null;
  return label.split(".").map(Number);
}

function atLeast(actual, minimum) {
  const have = dottedNumbers(actual);
  const need = dottedNumbers(minimum);
  if (!have || !need) return false;
  for (let index = 0; index < Math.max(have.length, need.length); index += 1) {
    const left = have[index] ?? 0;
    const right = need[index] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

/**
 * The conditions of section 1 that a scan record and the repository decide. The caller has already checked the record's shape
 * (`checkScanRecord`) and passes what it knows; nothing here reads a file.
 *
 * @param input.submission - `{name, version, publisher}` of the upload (object)
 * @param input.record - The checked scan record of the upload (object)
 * @param input.incomplete - Fixed sentences why the scan is incomplete, empty when complete (string[])
 * @param input.published - `publishedBaseline` of the registry entry (object|null)
 * @param input.registryEntry - The human-approved registry entry of the plugin (object|null)
 * @param input.state - The marketplace state with the automatic yanks merged in (object)
 * @param input.knownVersions - Every version of the plugin published or pending (string[])
 * @param input.publisherPluginNames - The plugins of the registry whose entry has this publisher (string[])
 * @param input.publisherRecentlyRejected - The marketplace's record: a rejection or suspension in the flag window (boolean)
 * @param input.sourceDirectoryPresent - `submissions/<name>/<base version>/` exists (boolean)
 * @param input.now - The time, in milliseconds (number)
 * @param input.maxRecordAgeMs - The oldest the record may be (number)
 * @param input.minimums - `{ruleset, scanner}` (object)
 * @returns `{eligible, failed}` where each failure is `{condition, why}` with a fixed sentence (object)
 */
export function judgeCandidate(input) {
  const failed = [];
  const fail = (condition, why) => failed.push({ condition, why });
  const { submission, record, published, registryEntry, state } = input;
  const maxRecordAgeMs = input.maxRecordAgeMs ?? AUTO_UPDATE_LIMITS.recordMaxAgeToOpenMs;
  const minimums = input.minimums ?? MINIMUM_SCAN_VERSIONS;

  const comparison = readComparison(record, published ?? null);
  if (comparison.state !== "ok") fail(2, comparison.state === "absent" ? "the scan record has no comparison with the approved version" : "the comparison in the scan record cannot be trusted");
  const bump = comparison.state === "ok" ? versionBumpOnly({ record, comparison: comparison.comparison, incomplete: input.incomplete ?? [] }) : { versionOnly: false };
  if (comparison.state === "ok" && !bump.versionOnly) fail(2, bump.why);
  if ((input.incomplete ?? []).length > 0) fail(1, "the scan is incomplete");

  if (comparison.state === "ok") {
    const { version } = comparison.comparison;
    if (!version || version.from !== published?.version || version.to !== submission.version) fail(13, "the comparison is not between the approved version and this one");
  }

  if (!registryEntry || !published || published.problem) fail(3, published?.problem ?? "there is no approved version published");
  else if (registryEntry.tarball_sha256 !== published.uploadSha256) fail(3, "the approved upload is not the one the registry pins");
  if (registryEntry && registryEntry.publisher_slug !== submission.publisher) fail(4, "the publisher is not the one of the approved version");
  if (registryEntry && !isSubmissionEntry(registryEntry)) fail(11, "the approved version is not a marketplace submission");
  if (!input.sourceDirectoryPresent) fail(11, "the approved version has no reviewed source in this repository");

  const next = parseStableVersion(submission.version);
  if (!next) fail(9, "the version is not a plain stable version");
  else {
    const known = (input.knownVersions ?? []).map(parseStableVersion);
    if (known.some((version) => version === null)) fail(9, "a published version is not a plain stable version");
    else if (known.some((version) => compareParsed(version, next) >= 0)) fail(9, "the version is not greater than every published or pending version");
    else if (known.length > 0) {
      const newest = known.reduce((best, version) => (compareParsed(version, best) > 0 ? version : best));
      if (!versionJumpAllowed(`${newest.major}.${newest.minor}.${newest.patch}`, submission.version)) fail(9, "the version jumps further than one step");
    }
  }

  if (!publisherIsClear(input, state)) fail(5, "the publisher has a security yank or a recent rejection");

  const ruleset = record?.report?.ruleset;
  if (minimums.ruleset === null || minimums.scanner === null) fail(7, "the minimum ruleset and scanner are not set");
  else if (!atLeast(ruleset, minimums.ruleset) || !atLeast(record?.scanner, minimums.scanner)) fail(7, "the scan is older than the engine and rules the path requires");

  const scannedAt = Date.parse(record?.scanned_at ?? "");
  if (!Number.isFinite(scannedAt) || input.now - scannedAt > maxRecordAgeMs || scannedAt - input.now > 5 * 60_000) fail(14, "the scan record is too old, or from the future");

  return { eligible: failed.length === 0, failed };
}

function publisherIsClear(input, state) {
  if (input.publisherRecentlyRejected !== false) return false;
  for (const name of input.publisherPluginNames ?? []) {
    const yanked = Object.hasOwn(state?.plugins ?? {}, name) ? state.plugins[name]?.yanked : null;
    for (const version of Object.keys(yanked ?? {})) {
      if (isMalwareReason(yanked[version])) return false;
    }
  }
  const baseName = input.submission.name;
  const baseYanks = Object.hasOwn(state?.plugins ?? {}, baseName) ? state.plugins[baseName]?.yanked : null;
  return !(input.published?.version && baseYanks && Object.hasOwn(baseYanks, input.published.version));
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
 * closed, and the entries the file has), plus the entries being added.
 *
 * @param input.history - `[{plugin, publisher, at}]` with `at` in milliseconds (object[])
 * @param input.added - `[{plugin, publisher}]` being added now (object[])
 * @param input.consecutive - Map of plugin to the automatic updates since a person last reviewed one (Map)
 * @param input.now - The time, in milliseconds (number)
 * @returns `{ok, violations, alerts}` with fixed sentences (object)
 */
export function checkLimits({ history, added, consecutive = new Map(), now, limits = AUTO_UPDATE_LIMITS }) {
  const recent = history.filter((item) => Number.isFinite(item.at) && now - item.at < limits.windowMs && item.at <= now + 60_000);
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
