/**
 * The required check `auto-update-verify` (docs/plans/marketplace-auto-version-update.md, section 3), as pure functions. It proves **what the
 * repository proves**: the base is the current human-approved version and not yanked, the publisher is the same, the version is higher and within
 * the jump limit, the limits hold from the history, the file only grows, and the pull request touches only that file. It holds no credential and
 * reads no archive and no scan record: it **cannot** tie an entry to the publisher's upload, and does not pretend to. That binding is made by the
 * opener and again by the release (auto-update-release.mjs), with credentials.
 *
 * It compares the **content** of the file at the base and at the head (not the names of the changed files alone) and refuses a rename, a move, a
 * removal, a copy or a mode change of it.
 */
import { existsSync } from "node:fs";
import { AUTO_UPDATES_FILE_NAME, AUTO_UPDATE_LIMITS } from "./auto-update-constants.mjs";
import { approvedSourceDirectory } from "./auto-update-registry.mjs";
import { checkAutoUpdates, checkLimits, compareParsed, parseStableVersion, publisherIsClear, versionJumpAllowed } from "./auto-update.mjs";
import { fileChangeProblems, pathsOfChanges } from "./auto-yank.mjs";
import { isSubmissionEntry, versionFromTag } from "./community-plugins.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The `plugin@version` keys of a parsed file, raw (valid or not), with the canonical JSON of each entry. */
function rawEntries(parsed) {
  const entries = new Map();
  if (!isObject(parsed) || !isObject(parsed.updates)) return entries;
  for (const plugin of Object.keys(parsed.updates)) {
    if (!isObject(parsed.updates[plugin])) { entries.set(`${plugin}@`, JSON.stringify(parsed.updates[plugin])); continue; }
    for (const version of Object.keys(parsed.updates[plugin])) entries.set(`${plugin}@${version}`, JSON.stringify(parsed.updates[plugin][version]));
  }
  return entries;
}

/** The `plugin@version` keys that `headText` has and `baseText` has not, parsed as JSON (a file written on one line counts the same). Never throws. */
export function addedUpdateKeys(baseText, headText) {
  const parse = (text) => { try { return rawEntries(JSON.parse(text)); } catch { return new Map(); } };
  const before = parse(baseText);
  return [...parse(headText).keys()].filter((key) => !before.has(key));
}

/** Refusals about the file as a file: rename, move, removal, copy, mode, and any other file touched. */
export function autoUpdateFileProblems({ changes, baseMode = null, newMode = null }) {
  const problems = fileChangeProblems({ changes, baseMode, newMode, file: AUTO_UPDATES_FILE_NAME });
  const others = pathsOfChanges(changes).filter((path) => path !== AUTO_UPDATES_FILE_NAME);
  if (others.length > 0) problems.push(`the pull request touches other files than ${AUTO_UPDATES_FILE_NAME} (${others.slice(0, 3).map((path) => String(path).slice(0, 60)).join(", ")}${others.length > 3 ? ", ..." : ""}): refused`);
  return problems;
}

/**
 * Everything about what the pull request adds to the file, recomputed from the repository at the base.
 *
 * @param input.baseFile - The parsed file at the base, or null when it is not there (object|null)
 * @param input.newFile - The parsed file at the head, or null (object|null)
 * @param input.registry - `community-plugins.json` at the base (object)
 * @param input.state - The marketplace state at the base, automatic yanks included (object)
 * @param input.root - The checkout of the base (string)
 * @param input.officialNames - The first-party names (Set)
 * @param input.history - `[{plugin, publisher, at}]` of the last 24 hours, from other pull requests of the App (object[])
 * @param input.now - The time, in milliseconds (number)
 * @param input.createdAtMs - When the pull request was opened (number)
 * @param input.maintainerApproved - A person with write access approved the head commit (boolean)
 * @returns Sentences (string[])
 */
export function verifyAutoUpdateChange({ baseFile, newFile, registry, state, root, officialNames, history, now, createdAtMs, maintainerApproved }) {
  const problems = [];
  if (!isObject(baseFile) || !isObject(newFile)) return ["the file is missing or is not a JSON object at the base or at the head"];
  const baseEntries = rawEntries(baseFile);
  const newEntries = rawEntries(newFile);
  const known = new Set(Object.keys(registry));
  for (const [key, text] of baseEntries) {
    if (newEntries.get(key) === text) continue;
    if (!maintainerApproved) problems.push(`the entry ${key.slice(0, 80)} is removed or changed: the file only grows, unless a person with write access approves the head commit`);
  }
  const before = checkAutoUpdates(baseFile, { knownPlugins: known, officialNames });
  const after = checkAutoUpdates(newFile, { knownPlugins: known, officialNames });
  const baseKeys = new Set(before.entries.map((entry) => `${entry.plugin}@${entry.version}`));
  const added = after.entries.filter((entry) => !baseKeys.has(`${entry.plugin}@${entry.version}`));
  const addedKeys = new Set([...newEntries.keys()].filter((key) => !baseEntries.has(key)));
  const validAddedKeys = new Set(added.map((entry) => `${entry.plugin}@${entry.version}`));
  for (const key of addedKeys) if (!validAddedKeys.has(key)) problems.push(`the added entry ${key.slice(0, 80)} is not valid: ${after.ignored.find((item) => `${item.plugin}@${item.version}` === key)?.why ?? "it does not follow the grammar of the file"}`);
  if (after.problems.length > 0 && before.problems.length < after.problems.length) problems.push(...after.problems.map((problem) => problem.slice(0, 160)));
  if (added.length === 0) return problems;

  for (const update of added) {
    const label = `${update.plugin} ${update.version}`;
    const human = Object.hasOwn(registry, update.plugin) ? registry[update.plugin] : null;
    if (!isObject(human) || !isSubmissionEntry(human)) { problems.push(`${label}: the plugin is not a marketplace submission of the registry`); continue; }
    if (versionFromTag(human.tag) !== update.base_version || human.tarball_sha256 !== update.base_upload_sha256) problems.push(`${label}: its base is not the registry's current approved version`);
    if (human.publisher_slug !== update.publisher_slug) problems.push(`${label}: its publisher is not the one of the approved version`);
    if (!existsSync(approvedSourceDirectory(root, update.plugin, update.base_version))) problems.push(`${label}: the approved version has no reviewed source in the repository`);
    const publisherPluginNames = Object.keys(registry).filter((name) => registry[name]?.publisher_slug === update.publisher_slug);
    if (!publisherIsClear({ state, submission: { name: update.plugin }, published: { version: update.base_version }, publisherRecentlyRejected: false, publisherPluginNames })) problems.push(`${label}: its base or its publisher has a security yank`);
    const siblings = [...newEntries.keys()].filter((key) => key.startsWith(`${update.plugin}@`) && key !== `${update.plugin}@${update.version}`).map((key) => key.slice(update.plugin.length + 1)).map(parseStableVersion).filter(Boolean);
    const next = parseStableVersion(update.version);
    const older = [versionFromTag(human.tag), ...[...siblings].map((v) => `${v.major}.${v.minor}.${v.patch}`)].map(parseStableVersion).filter((version) => version && compareParsed(version, next) < 0);
    const newest = older.reduce((best, version) => (compareParsed(version, best) > 0 ? version : best), older[0]);
    if (siblings.some((version) => compareParsed(version, next) > 0 && !baseKeys.has(`${update.plugin}@${version.major}.${version.minor}.${version.patch}`))) problems.push(`${label}: another added version of the plugin is higher`);
    if (!newest || !versionJumpAllowed(`${newest.major}.${newest.minor}.${newest.patch}`, update.version)) problems.push(`${label}: its version is not a step of at most one patch range, one minor or one major from the newest version`);
    if (!Number.isFinite(createdAtMs) || update.validUntilMs < createdAtMs || update.validUntilMs > createdAtMs + AUTO_UPDATE_LIMITS.entryLifetimeMs + 60_000) problems.push(`${label}: valid_until is not within 7 days of the pull request`);
  }
  const consecutive = new Map();
  for (const update of before.entries) {
    const human = Object.hasOwn(registry, update.plugin) ? registry[update.plugin] : null;
    if (isObject(human) && versionFromTag(human.tag) === update.base_version) consecutive.set(update.plugin, (consecutive.get(update.plugin) ?? 0) + 1);
  }
  const limits = checkLimits({ history, added: added.map((update) => ({ plugin: update.plugin, publisher: update.publisher_slug })), consecutive, now, limits: AUTO_UPDATE_LIMITS });
  problems.push(...limits.violations);
  return problems;
}

/**
 * The entries of the last 24 hours that other pull requests of the App added, closed ones too, from the repository's own history: the file at each
 * pull request's base and head is read and compared.
 *
 * @param gh - `(args[]) => string` running `gh` and returning stdout (function)
 * @returns `[{plugin, publisher, at}]` (object[])
 */
export function updatesUsedLast24h(gh, { repository, author, now, excludePullRequest = null }) {
  const since = new Date(now - AUTO_UPDATE_LIMITS.windowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const listed = JSON.parse(gh(["pr", "list", "-R", repository, "--state", "all", "--author", author, "--search", `created:>=${since}`, "--limit", "200", "--json", "number,createdAt"]) || "[]");
  const fileAt = (reference) => {
    try {
      return Buffer.from(gh(["api", `repos/${repository}/contents/${AUTO_UPDATES_FILE_NAME}?ref=${reference}`, "--jq", ".content"]).trim(), "base64").toString("utf8");
    } catch {
      return "";
    }
  };
  const used = [];
  for (const { number, createdAt } of listed) {
    if (number === excludePullRequest) continue;
    const { base, head } = JSON.parse(gh(["api", `repos/${repository}/pulls/${number}`, "--jq", "{base: .base.sha, head: .head.sha}"]));
    const headText = fileAt(head);
    let parsed = null;
    try { parsed = JSON.parse(headText); } catch { parsed = null; }
    for (const key of addedUpdateKeys(fileAt(base), headText)) {
      const [plugin, version] = key.split("@");
      const entry = parsed?.updates?.[plugin]?.[version];
      used.push({ plugin, publisher: typeof entry?.publisher_slug === "string" ? entry.publisher_slug : "unknown", at: Date.parse(createdAt) });
    }
  }
  return used;
}
