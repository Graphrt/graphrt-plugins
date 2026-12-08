/**
 * The opener of the automatic version-only update (docs/plans/marketplace-auto-version-update.md, sections 3 and 5): it looks at the marketplace's
 * `pending` submissions, verifies every condition of section 1 itself (the scan record, the publisher's history, the repository, and the **bytes** of the
 * upload against the approved source), and for an eligible one opens a pull request that **adds one entry to `community-auto-updates.json`** and
 * nothing else. The required check then recomputes what the repository proves, the merge queue merges, and the release builds the version from the
 * approved source and verifies the upload again.
 *
 * It has three modes (`MARKETPLACE_AUTOUPDATE`): unset or `0` does nothing; `shadow` records in the job summary what it would open and opens nothing;
 * `1` opens the pull requests (it needs the GitHub App that does not exist yet, so it cannot run before the owner creates it).
 *
 * Everything that touches the world (the store, `git`, `gh`) is passed in, so the whole of it is tested on fixtures.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUTO_UPDATES_FILE_NAME, AUTO_UPDATE_LIMITS, MINIMUM_SCAN_VERSIONS } from "./auto-update-constants.mjs";
import { updatesUsedLast24h } from "./auto-update-check.mjs";
import { claimListArguments, claimsFromPullRequests, declinedFromPullRequests } from "./auto-update-claims.mjs";
import { approvedSourceDirectory, readAutoUpdatesFile } from "./auto-update-registry.mjs";
import { readAllSubmissionRecords } from "./auto-update-release.mjs";
import { autoUpdateReason, checkLimits, compareParsed, compareUploadToSource, judgeCandidate, parseStableVersion, publisherWasRecentlyRejected, readApprovedSource } from "./auto-update.mjs";
import { isSubmissionEntry, versionFromTag } from "./community-plugins.mjs";
import { readMarketplaceState } from "./marketplace-state.mjs";
import { publishedBaseline } from "./scan-compare.mjs";
import { evaluateScanGate } from "./scan-gate.mjs";
import { readTarGz } from "./tar-archive.mjs";
import { inert } from "./scan-report.mjs";

export const AUTOUPDATE_APP_AUTHOR = "app/graphrt-plugins-autoupdate";
export const BRANCH_PREFIX = "auto-update/";
export const ALERT_LABEL = "auto-update-alert";
export const PUBLISHED_LABEL = "auto-update-published";
// How long after the end of its validity a published version still gets its issue raised again when its state changes.
const ISSUE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const OWNER_MENTION = "@bima-catalystlabs";
const SUBMISSION_ID = /^[0-9]{8}-[0-9a-f]{12}$/;

/** Plain text for a title: only characters a plugin name or a version has. */
const plain = (text, max = 64) => String(text).replace(/[^A-Za-z0-9._-]/g, "?").slice(0, max);
const isoSeconds = (milliseconds) => new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The mode of the switch: `off`, `shadow` or `on`. Anything else, `true` and spaces included, is off. */
export function modeOf(value) {
  if (value === "1") return "on";
  if (value === "shadow") return "shadow";
  return "off";
}

/**
 * Looks at every `pending` submission and says whether it is eligible, with its entry, or why not (fixed sentences).
 *
 * @param input.store - The marketplace store (object)
 * @param input.root - The checkout of `main` (string)
 * @param input.registry - `community-plugins.json` (object)
 * @param input.state - The marketplace state with the automatic yanks (object)
 * @param input.entries - The entries of the file on `main` (object[])
 * @param input.claimed - Submission ids that an open pull request of the opener already holds (Set)
 * @param input.declined - Submission ids whose pull request of the opener was closed without merging: the people have them (Set)
 * @param input.submissionRecords - Every submission record, from `readAllSubmissionRecords` (object[]|null)
 * @param input.pendingItems - The actionable records `{key, record}` from `readSubmissionRecords` (object[])
 * @returns `{eligible, rejected}`: `eligible` is `[{submission, plugin, version, entry}]`; `rejected` is `[{id, plugin, version, why}]` (object)
 */
export function findCandidates({ store, root, registry, state, entries, claimed, declined = new Set(), submissionRecords, pendingItems, workDirectory, now }) {
  const eligible = [];
  const rejected = [];
  const pending = pendingItems.map((item) => item.record).filter((record) => record.status === "pending");
  for (const record of pending) {
    const id = SUBMISSION_ID.test(record.id ?? "") ? record.id : "(invalid id)";
    const skip = (why) => rejected.push({ id, plugin: inert(String(record.name ?? ""), 64), version: inert(String(record.version ?? ""), 64), why });
    try {
      const human = Object.hasOwn(registry, record.name) ? registry[record.name] : null;
      if (!human || !isSubmissionEntry(human)) { skip("not an update of an approved marketplace plugin (the registry has no entry of it)"); continue; }
      if (claimed.has(record.id)) { skip("a pull request of the opener already holds it"); continue; }
      if (declined.has(record.id)) { skip("its pull request was closed without merging: the review queue of people has it"); continue; }
      if (entries.some((entry) => entry.submission === record.id || (entry.plugin === record.name && entry.version === record.version))) { skip("it is already in community-auto-updates.json"); continue; }
      const gate = evaluateScanGate(store, record, workDirectory, new Date(now));
      if (!gate.ok) { skip(`the scan gate: ${gate.problem}`); continue; }
      const published = publishedBaseline(store, record.name, human, state, workDirectory);
      const baseVersion = versionFromTag(human.tag);
      const otherVersions = pending.filter((other) => other.name === record.name && other.id !== record.id).map((other) => other.version);
      const verdict = judgeCandidate({
        submission: { name: record.name, version: record.version, publisher: record.publisher },
        record: gate.record, sha256: record.sha256, published, registryEntry: human, state,
        knownVersions: [baseVersion, ...entries.filter((entry) => entry.plugin === record.name).map((entry) => entry.version), ...otherVersions],
        publisherPluginNames: Object.keys(registry).filter((name) => registry[name]?.publisher_slug === record.publisher),
        publisherRecentlyRejected: submissionRecords === null ? true : publisherWasRecentlyRejected({ records: submissionRecords, publisher: record.publisher, now, windowMs: AUTO_UPDATE_LIMITS.publisherFlagWindowMs }),
        sourceDirectoryPresent: existsSync(approvedSourceDirectory(root, record.name, baseVersion)),
        now, maxRecordAgeMs: AUTO_UPDATE_LIMITS.recordMaxAgeToOpenMs, minimums: MINIMUM_SCAN_VERSIONS,
      });
      if (!verdict.eligible) { skip(verdict.failed.map((failure) => `condition ${failure.condition}: ${failure.why}`).join("; ")); continue; }
      // The bytes: the upload is the approved source with the version rewritten and holds nothing else (node_modules aside).
      const uploadEntries = readTarGz(gate.uploadBytes, { maxUnpackedBytes: MAX_UNPACKED_BYTES });
      const comparison = compareUploadToSource({ uploadEntries, pluginName: record.name, approvedFiles: readApprovedSource(approvedSourceDirectory(root, record.name, baseVersion)), from: baseVersion, to: record.version });
      if (!comparison.ok) { skip(`the upload is not the approved source with the version rewritten (${comparison.problems.slice(0, 3).join("; ")})`); continue; }
      eligible.push({
        submission: record.id, plugin: record.name, version: record.version, publisher: record.publisher, baseVersion, createdAt: Date.parse(record.created_at ?? "") || 0,
        entry: {
          submission: record.id, upload_sha256: record.sha256, base_version: baseVersion, base_upload_sha256: human.tarball_sha256, publisher_slug: record.publisher, scan_sha256: gate.record.sha256,
          valid_until: isoSeconds(now + AUTO_UPDATE_LIMITS.entryLifetimeMs),
          reason: autoUpdateReason({ plugin: record.name, version: record.version, baseVersion, uploadSha256: record.sha256 }),
        },
      });
    } catch (error) {
      skip(`it could not be checked (${String(error.message).slice(0, 100).replace(/[^\x20-\x7e]/g, "?")})`);
    }
  }
  eligible.sort((left, right) => left.createdAt - right.createdAt || (left.submission < right.submission ? -1 : 1));
  return { eligible, rejected };
}

/**
 * Applies the limits of the constants, oldest candidate first, and **at most one pull request per run**.
 *
 * @returns `{chosen, held}`: `chosen` is the candidate to open or null; `held` is `[{candidate, why}]` (object)
 */
export function planOpening({ candidates, history, entries, registry, now }) {
  const held = [];
  const consecutive = new Map();
  for (const entry of entries) {
    const human = Object.hasOwn(registry, entry.plugin) ? registry[entry.plugin] : null;
    if (human && versionFromTag(human.tag) === entry.base_version) consecutive.set(entry.plugin, (consecutive.get(entry.plugin) ?? 0) + 1);
  }
  let chosen = null;
  for (const candidate of candidates) {
    const result = checkLimits({ history, added: [{ plugin: candidate.plugin, publisher: candidate.publisher }], consecutive, now, limits: AUTO_UPDATE_LIMITS });
    if (!result.ok) held.push({ candidate, why: result.violations.join("; ") });
    else if (!chosen) chosen = { ...candidate, alerts: result.alerts };
    else held.push({ candidate, why: "one pull request is opened per run; the next run takes it" });
  }
  return { chosen, held };
}

/** The file with the entry added (sorted, one entry per `(plugin, version)`); throws when the key is taken. */
export function withEntryAdded(parsed, candidate) {
  const updates = { ...(parsed?.updates ?? {}) };
  const versions = { ...(Object.hasOwn(updates, candidate.plugin) ? updates[candidate.plugin] : {}) };
  if (Object.hasOwn(versions, candidate.version)) throw new Error("the entry is already in the file");
  versions[candidate.version] = candidate.entry;
  updates[candidate.plugin] = Object.fromEntries(Object.keys(versions).sort((left, right) => compareParsed(parseStableVersion(left) ?? { major: 0, minor: 0, patch: 0 }, parseStableVersion(right) ?? { major: 0, minor: 0, patch: 0 })).map((version) => [version, versions[version]]));
  return { schema: 1, updates: Object.fromEntries(Object.keys(updates).sort().map((plugin) => [plugin, updates[plugin]])) };
}

/** The title and the body of the pull request: every value from a record goes through `inert`. */
export function renderPullRequest(candidate, { alerts = [], history = 0 } = {}) {
  const plugin = inert(candidate.plugin, 64);
  const title = `community(${plain(candidate.plugin)}): ${plain(candidate.version, 20)} published automatically from the reviewed ${plain(candidate.baseVersion, 20)} (marketplace submission ${plain(candidate.submission, 30)})`;
  const body = [
    `Automatic update of **${plugin}** from **${inert(candidate.baseVersion, 20)}** to **${inert(candidate.version, 20)}** (publisher \`${inert(candidate.publisher, 60)}\`, marketplace submission \`${candidate.submission}\`).`,
    "",
    "This pull request adds **one entry** to `community-auto-updates.json` and nothing else. **No person reviewed this version.** The version that ships is the source a person approved (`submissions/" + plugin + "/" + inert(candidate.baseVersion, 20) + "`) with the version number rewritten: the publisher's upload only had to equal it, byte for byte, and it did (checked here, and checked again by the release).",
    "",
    "- upload sha256 `" + candidate.entry.upload_sha256 + "`, the approved upload `" + candidate.entry.base_upload_sha256 + "`, scan record `" + candidate.entry.scan_sha256 + "`",
    "- the entry is valid until " + candidate.entry.valid_until + " (7 days); the release publishes it only when the switch `MARKETPLACE_AUTOUPDATE` is `1` and verifies it again with the marketplace's records",
    "- the required check `auto-update-verify` recomputes what the repository proves (the base, the publisher, the version step, the limits)",
    ...alerts.map((alert) => `- limit alert: ${inert(alert, 120)}`),
    "",
    "**To stop it, close this pull request**: the opener does not open it again, and the review queue of people takes the submission. If this pull request is still open after 72 hours the opener closes it itself and the same happens (an `auto-update-alert` issue says so). To stop a version that is already published, yank it in `marketplace-state.json`.",
  ].join("\n");
  return { title, body };
}

/** A fingerprint of what an issue says, so that it is edited, and commented on, only when that changes. */
export function fingerprintOfIssue(parts) {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(parts)) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

/**
 * One issue per automatic publication, naming the owner: created when the pull request is opened, **edited and commented on only when what it says
 * changes** (the fingerprint is in the body), never one comment per run.
 *
 * @param gh - `(args[]) => string` (function)
 * @returns `"created"`, `"updated"` or `"unchanged"` (string)
 */
/**
 * The issues that carry one of the two labels of the opener, open or closed, newest first (the author is checked by the caller): two list calls, one per label, and no
 * search. At most 200 per label: an issue that old belongs to a version published long ago, which the loop of `runOpener` no longer asks about.
 *
 * @param gh - `(args[]) => string` (function)
 * @returns The issues with `number, title, body, labels, author, state` (object[])
 */
export function listOwnIssues(gh, repository) {
  const seen = new Map();
  for (const label of [PUBLISHED_LABEL, ALERT_LABEL]) {
    for (const issue of JSON.parse(gh(["issue", "list", "-R", repository, "--state", "all", "--label", label, "--json", "number,title,body,labels,author,state", "--limit", "200"]) || "[]")) seen.set(issue.number, issue);
  }
  return [...seen.values()];
}

export function raiseUpdateIssue(gh, { repository, entry, state, pullRequestUrl = null, alert = false, issues = null }) {
  const title = `Automatic update: ${plain(entry.plugin)} ${plain(entry.version, 20)}`;
  const label = alert ? ALERT_LABEL : PUBLISHED_LABEL;
  const fingerprint = fingerprintOfIssue({ plugin: entry.plugin, version: entry.version, state, pullRequestUrl, upload: entry.upload_sha256 });
  const body = [
    `${OWNER_MENTION}: **${inert(entry.plugin, 64)} ${inert(entry.version, 20)}** is published without a person, from the reviewed ${inert(entry.base_version, 20)}.`,
    "",
    `- state: **${state}**`,
    `- publisher: \`${inert(entry.publisher_slug, 60)}\`, marketplace submission \`${inert(entry.submission, 30)}\``,
    `- upload sha256 \`${entry.upload_sha256}\`, scan record \`${entry.scan_sha256}\`, approved upload \`${entry.base_upload_sha256}\``,
    ...(pullRequestUrl ? [`- pull request: ${pullRequestUrl}`] : []),
    ...(alert ? ["", "**This needs a person**: the pull request is not in the merge queue. It holds its submission for at most 72 hours; then the opener closes it and the submission goes to the review queue of people."] : []),
    "",
    "To stop it: close the pull request (the submission then goes to the review queue of people), yank the published version in `marketplace-state.json`, or set the repository variable `MARKETPLACE_AUTOUPDATE` to `0` (it stops what is not released yet).",
    "",
    `<!-- auto-update-fingerprint:${fingerprint} -->`,
  ].join("\n");
  // Found by its title, whatever its label is now, but only among the issues **the opener's own identity created** and that carry one of its two labels: an issue
  // of the same title that anyone else made (and closed, or edited) is not the opener's, is never written to, and never mutes the alert. The lists are by label and
  // not by search: the search index of GitHub lags behind the creation of an issue (a second issue for the same state), the label lists do not, and `--author app/<slug>`
  // finds nothing for an App (measured with gh 2.104.0). The check on the author is made here, on `author` as the API gives it.
  const own = (issues ?? listOwnIssues(gh, repository)).filter((issue) => issue.title === title && issue.author?.is_bot === true && issue.author?.login === AUTOUPDATE_APP_AUTHOR
    && (issue.labels ?? []).some((item) => item?.name === PUBLISHED_LABEL || item?.name === ALERT_LABEL));
  const open = own.filter((issue) => issue.state === "OPEN");
  // A closed issue of its own stays closed while the state it describes has not changed (a person read it and closed it); a new state is a new issue, so that it is seen.
  const found = open[0] ?? own.find((issue) => issue.body?.includes(`auto-update-fingerprint:${fingerprint}`)) ?? null;
  if (!found) {
    gh(["label", "create", label, "-R", repository, "--description", alert ? "An automatic update that needs a person" : "A version published automatically from a reviewed one", "--color", alert ? "B60205" : "FBCA04", "--force"]);
    gh(["issue", "create", "-R", repository, "--title", title, "--body", body, "--label", label]);
    return "created";
  }
  if (found.body?.includes(`auto-update-fingerprint:${fingerprint}`)) return "unchanged";
  const other = alert ? PUBLISHED_LABEL : ALERT_LABEL;
  gh(["label", "create", label, "-R", repository, "--description", alert ? "An automatic update that needs a person" : "A version published automatically from a reviewed one", "--color", alert ? "B60205" : "FBCA04", "--force"]);
  gh(["issue", "edit", String(found.number), "-R", repository, "--body", body, "--add-label", label, "--remove-label", other]);
  gh(["issue", "comment", String(found.number), "-R", repository, "--body", `The state is now **${state}**.`]);
  return "updated";
}

/** What the job summary says: what was found, what would be opened (shadow) or was opened, and why the rest was not. */
export function renderOpenerSummary({ mode, generatedAt, eligible, rejected, chosen, held, opened = null, limitsKnown = true }) {
  const lines = [`## Automatic version-only updates, ${mode === "on" ? "on" : "shadow mode"}`, "", `Run at ${generatedAt}. ${mode === "on" ? "" : "Shadow: nothing is opened, this is what the path would do."}`, ""];
  lines.push("### Would open (eligible, within the limits)", "");
  if (!chosen) lines.push("None.");
  else lines.push(`- ${inert(chosen.plugin, 64)} ${inert(chosen.version, 20)} from ${inert(chosen.baseVersion, 20)} (submission \`${chosen.submission}\`, publisher ${inert(chosen.publisher, 60)})${opened ? `, opened: ${opened}` : ""}`);
  if (!limitsKnown) lines.push("", "The count of the last 24 hours could not be read: in shadow mode it is counted as zero, in mode 1 nothing is opened.");
  if (held.length > 0) {
    lines.push("", "### Eligible but held back", "");
    for (const item of held.slice(0, 40)) lines.push(`- ${inert(item.candidate.plugin, 64)} ${inert(item.candidate.version, 20)}: ${inert(item.why, 200)}`);
  }
  lines.push("", `### Not eligible (${rejected.length}): they go to a person through the review queue`, "");
  if (rejected.length === 0) lines.push("None.");
  for (const item of rejected.slice(0, 60)) lines.push(`- ${item.plugin} ${item.version} (\`${item.id}\`): ${inert(item.why, 300)}`);
  if (rejected.length > 60) lines.push(`- and ${rejected.length - 60} more`);
  lines.push("", `Eligible in all: ${eligible.length}.`);
  return `${lines.join("\n")}\n`;
}

/**
 * One run. Returns what it found, for the tests and the summary.
 *
 * @param options.environment - `MARKETPLACE_AUTOUPDATE`, `GITHUB_REPOSITORY`, `GITHUB_STEP_SUMMARY` (object)
 * @param options.store - The marketplace store (read only) (object)
 * @param options.readPendingItems - `() => [{key, record, etag}]` (function)
 * @param options.gh - `(args[]) => string` (function)
 * @param options.git - `(args[]) => string`, runs git in the checkout (function)
 */
export async function runOpener({ root, environment, store, readPendingItems, gh, git, now = Date.now(), workDirectory, log = console.error }) {
  const mode = modeOf(environment.MARKETPLACE_AUTOUPDATE);
  if (mode === "off") {
    log("MARKETPLACE_AUTOUPDATE is not shadow or 1: nothing to do");
    return { mode, opened: null };
  }
  const repository = environment.GITHUB_REPOSITORY ?? "Graphrt/graphrt-plugins";
  const registry = JSON.parse(readFileSync(join(root, "community-plugins.json"), "utf8"));
  const state = readMarketplaceState(join(root, "marketplace-state.json"), join(root, "marketplace-auto-yanks.json"), new Set(), null);
  const { entries } = readAutoUpdatesFile(join(root, AUTO_UPDATES_FILE_NAME), { knownPlugins: new Set(Object.keys(registry)), officialNames: new Set() });
  let claimed = new Set();
  let declined = new Set();
  let stale = [];
  try {
    ({ claimed, stale } = claimsFromPullRequests(JSON.parse(gh(claimListArguments({ state: "open" })) || "[]"), { now }));
    declined = declinedFromPullRequests(JSON.parse(gh(claimListArguments({ state: "closed" })) || "[]"));
  } catch (error) {
    if (mode === "on") throw new Error(`the pull requests of the opener cannot be listed: ${error.message}`);
    log(`the pull requests of the opener cannot be listed (${error.message}); shadow goes on`);
  }
  const submissionRecords = readAllSubmissionRecords(store, workDirectory);
  const { eligible, rejected } = findCandidates({ store, root, registry, state, entries, claimed, declined, submissionRecords, pendingItems: readPendingItems(), workDirectory, now });
  let history = [];
  let limitsKnown = true;
  try {
    history = updatesUsedLast24h(gh, { repository, author: AUTOUPDATE_APP_AUTHOR, now });
  } catch (error) {
    limitsKnown = false;
    log(`the count of the last 24 hours cannot be read (${error.message})`);
  }
  const { chosen, held } = planOpening({ candidates: eligible, history, entries, registry, now });
  let opened = null;
  let queueFailed = false;
  let swept = [];
  // A pull request of the opener that has not merged in 72 hours is closed, and its submission goes to the people: nothing eligible is held for ever.
  if (mode === "on") swept = sweepStalePullRequests({ stale, gh, repository, log });
  if (mode === "on" && chosen && limitsKnown) {
    const result = openPullRequest({ chosen, root, gh, git, repository, workDirectory, log });
    opened = result.url;
    queueFailed = !result.queued;
  }
  // The issue of a version the release has published (the release marked its submission `auto_published`): said once, when it changes.
  // Only the versions of the last two weeks: the file only grows, and the issue of an old version was said long ago; the labels' lists are read once for the whole loop.
  if (mode === "on" && Array.isArray(submissionRecords)) {
    let known = null;
    for (const entry of entries) {
      if (!submissionRecords.some((record) => record.id === entry.submission && record.status === "auto_published")) continue;
      const validUntil = Date.parse(entry.valid_until);
      if (Number.isFinite(validUntil) && validUntil < now - ISSUE_WINDOW_MS) continue;
      try {
        known ??= listOwnIssues(gh, repository);
        raiseUpdateIssue(gh, { repository, entry: { ...entry, publisher_slug: entry.publisher_slug }, state: "published", issues: known });
      } catch (error) {
        log(`the issue of ${entry.plugin} ${entry.version} could not be updated (${error.message})`);
      }
    }
  }
  const summary = renderOpenerSummary({ mode, generatedAt: isoSeconds(now), eligible, rejected, chosen, held, opened, limitsKnown });
  log(summary);
  if (environment.GITHUB_STEP_SUMMARY) appendFileSync(environment.GITHUB_STEP_SUMMARY, summary);
  const failed = queueFailed || swept.length > 0 || (mode === "on" && !limitsKnown && eligible.length > 0);
  if (queueFailed) annotate(environment, `the pull request ${opened} is open but is not in the merge queue: it holds its submission for at most 72 hours`);
  for (const item of swept) annotate(environment, `the pull request ${item.url} did not merge in 72 hours and was closed: its submission goes to the review queue of people`);
  return { mode, eligible, rejected, chosen, held, opened, queueFailed, swept, limitsKnown, summary, exitCode: failed ? 1 : 0 };
}

/** An error annotation of the run, so that a held submission is seen and not only logged. */
function annotate(environment, message) {
  if (environment.GITHUB_ACTIONS === "true") console.log(`::error title=automatic update::${String(message).replace(/[\r\n%:]/g, " ").slice(0, 300)}`);
}

/** Opens the pull request of one candidate, queues it, and raises its issue. Idempotent: a branch with an open pull request is left alone. */
export function openPullRequest({ chosen, root, gh, git, repository, workDirectory, log = console.error }) {
  const branch = `${BRANCH_PREFIX}${chosen.submission}`;
  git(["fetch", "-q", "origin", "main"]);
  git(["checkout", "-q", "-B", branch, "origin/main"]);
  try {
    const path = join(root, AUTO_UPDATES_FILE_NAME);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, `${JSON.stringify(withEntryAdded(parsed, chosen), null, 2)}\n`);
    git(["add", "--", AUTO_UPDATES_FILE_NAME]);
    const { title, body } = renderPullRequest(chosen);
    git(["-c", "user.name=graphrt-plugins-autoupdate[bot]", "-c", "user.email=autoupdate@graphrt.invalid", "commit", "-q", "-m", title, "-m", `Marketplace submission ${chosen.submission}; upload sha256 ${chosen.entry.upload_sha256}.`]);
    git(["push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`]);
    mkdirSync(workDirectory, { recursive: true });
    const bodyPath = join(workDirectory, `${chosen.submission}-body.md`);
    writeFileSync(bodyPath, body);
    const existing = gh(["pr", "list", "-R", repository, "--head", branch, "--state", "open", "--json", "url", "--jq", ".[0].url"]).trim();
    const url = existing || gh(["pr", "create", "-R", repository, "--base", "main", "--head", branch, "--title", title, "--body-file", bodyPath]).trim();
    try {
      gh(["label", "create", "auto-update", "-R", repository, "--description", "An automatic version-only update", "--color", "0E8A16", "--force"]);
      gh(["pr", "edit", url, "--add-label", "auto-update"]);
    } catch (error) {
      log(`the pull request ${url} is open but could not be labelled (${error.message})`);
    }
    let queued = true;
    try {
      // The App queues its own pull request: the required checks run, the merge queue merges, no person is asked.
      gh(["pr", "merge", url, "--squash", "--auto"]);
    } catch (error) {
      queued = false;
      log(`the pull request ${url} is open but could not be queued (${error.message}); it holds its submission for at most 72 hours, then it is closed`);
    }
    // An alert from the start when it is not queued: the issue says it needs a person and carries the alert label, not the label of a publication.
    raiseUpdateIssue(gh, { repository, entry: { plugin: chosen.plugin, version: chosen.version, base_version: chosen.baseVersion, ...chosen.entry }, state: queued ? "pull request opened" : "pull request opened, NOT in the merge queue", pullRequestUrl: url, alert: !queued });
    return { url, queued };
  } finally {
    git(["checkout", "-q", "-f", "main"]);
  }
}

/**
 * Closes the opener's own pull requests that are older than the claim (72 hours) and says so in an issue: their submissions go back to the review queue of
 * people (a pull request closed without merging is not opened again). The pull request that cannot merge (a check that fails, a merge queue that is stuck)
 * is therefore held for a bounded time, never for ever, and someone is told.
 *
 * @returns The pull requests closed (object[])
 */
export function sweepStalePullRequests({ stale, gh, repository, log = console.error }) {
  const closed = [];
  for (const item of stale) {
    try {
      gh(["pr", "close", String(item.number), "-R", repository, "--comment", "This automatic update did not merge within 72 hours. It is closed and the submission goes to the review queue of people."]);
      gh(["label", "create", ALERT_LABEL, "-R", repository, "--description", "An automatic update that needs a person", "--color", "B60205", "--force"]);
      gh(["issue", "create", "-R", repository, "--title", `Automatic update held too long: submission ${plain(item.id, 30)}`, "--label", ALERT_LABEL,
        "--body", `${OWNER_MENTION}: the pull request ${item.url} of the automatic update path did not merge within 72 hours and was closed. The submission \`${item.id}\` is now in the review queue of people.`]);
      closed.push(item);
    } catch (error) {
      log(`the old pull request ${item.url} could not be closed (${error.message})`);
    }
  }
  return closed;
}
