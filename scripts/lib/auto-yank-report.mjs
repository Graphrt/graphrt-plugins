/**
 * What a run of the automatic yank says: the job summary, the artifact and the alert issue (docs/plans/marketplace-auto-yank.md). Everything that comes
 * from a plugin or an advisory goes through `inert` (a code span), as in the review reports; the reasons are built from the template.
 */
import { createHash } from "node:crypto";
import { inert } from "./scan-report.mjs";
import { LIMITS } from "./auto-yank.mjs";

const percent = (checked, published) => (published === 0 ? "n/a (none published)" : `${Math.round((checked / published) * 1000) / 10}%`);

const FILE = "marketplace-auto-yanks.json";

/** The `(plugin, version)` pairs of a `marketplace-auto-yanks.json` text, empty when it is not readable. */
function entriesOf(text) {
  try {
    const parsed = JSON.parse(String(text ?? "").replace(/^\uFEFF/, ""));
    return new Set(Object.entries(parsed?.plugins ?? {}).flatMap(([name, versions]) => Object.keys(versions ?? {}).map((version) => `${name}@${version}`)));
  } catch {
    return new Set();
  }
}

/** How many entries `headText` has that `baseText` has not: counted by parsing the JSON, so a file written on one line counts the same. */
export function addedEntryCount(baseText, headText) {
  const before = entriesOf(baseText);
  return [...entriesOf(headText)].filter((entry) => !before.has(entry)).length;
}

/**
 * Entries of the last 24 hours that other pull requests of the yank App added, closed ones too, from the repository's own history: the file
 * at each pull request's base and head is read and compared, not its patch lines.
 *
 * @param gh - `(args[]) => string` running `gh` and returning stdout (function)
 * @param options.author - The search qualifier of the App's pull requests, e.g. `app/graphrt-plugins-yank` (string)
 * @param options.excludePullRequest - A pull request number not to count (the one being checked) (number|null)
 */
export function entriesUsedLast24h(gh, { repository, author, now, excludePullRequest = null }) {
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const listed = JSON.parse(gh(["pr", "list", "-R", repository, "--state", "all", "--author", author, "--search", `created:>=${since}`, "--limit", "200", "--json", "number"]) || "[]");
  const fileAt = (reference) => {
    try {
      return Buffer.from(gh(["api", `repos/${repository}/contents/${FILE}?ref=${reference}`, "--jq", ".content"]).trim(), "base64").toString("utf8");
    } catch {
      return "";
    }
  };
  let used = 0;
  for (const { number } of listed) {
    if (number === excludePullRequest) continue;
    const { base, head } = JSON.parse(gh(["api", `repos/${repository}/pulls/${number}`, "--jq", "{base: .base.sha, head: .head.sha}"]));
    used += addedEntryCount(fileAt(base), fileAt(head));
  }
  return used;
}

/** The markdown of the job summary of one run. */
export function renderSummary({ mode, inventory, candidates, queued, alerts, waiting = 0, usedLast24h, generatedAt, headSeq, notes = [], actions = [] }) {
  const lines = [`## Automatic yank, ${mode === "on" ? "on" : "shadow mode"}`, ""];
  lines.push(`Run at ${generatedAt}, head seq ${headSeq}. ${mode === "on" ? "" : "Shadow: nothing is opened; this is what the path would do."}`, "");
  if (notes.length > 0) lines.push("### Needs a person", "", ...notes.slice(0, 40).map((note) => `- ${inert(note, 300)}`), "");
  if (actions.length > 0) lines.push("### Done", "", ...actions.slice(0, 40).map((action) => `- ${inert(action, 300)}`), "");
  lines.push("### Coverage", "");
  lines.push(`- Official: ${inventory.official.checked} of ${inventory.official.published} published versions checked (${percent(inventory.official.checked, inventory.official.published)})`);
  lines.push(`- Third-party: ${inventory.thirdParty.checked} of ${inventory.thirdParty.published} published versions checked (${percent(inventory.thirdParty.checked, inventory.thirdParty.published)})`);
  if (inventory.notLookedAt.length > 0) lines.push("", `${inventory.notLookedAt.length} versions were not looked at in this run because a source (the marketplace or osv.dev) did not answer: nothing was done about them, they are not a gap.`);
  const unchecked = inventory.unchecked.slice(0, 40);
  if (unchecked.length > 0) {
    lines.push("", `${inventory.unchecked.length} versions could not be checked:`, "");
    for (const item of unchecked) lines.push(`- ${inert(item.key, 100)} (${item.origin}): ${inert(item.why, 160)}`);
    if (inventory.unchecked.length > unchecked.length) lines.push(`- and ${inventory.unchecked.length - unchecked.length} more`);
  }
  lines.push("", "### Candidates (third-party versions with a malware advisory)", "");
  if (candidates.length === 0) lines.push("None.");
  for (const candidate of candidates.slice(0, 60)) lines.push(`- ${inert(`${candidate.plugin}@${candidate.version}`, 100)}: ${inert(candidate.reason, 200)}`);
  if (candidates.length > 60) lines.push(`- and ${candidates.length - 60} more`);
  if (queued.length > 0) lines.push("", `${queued.length} candidates are over the limits (${LIMITS.perPullRequest} per pull request, ${LIMITS.perDay} per 24 hours; used: ${usedLast24h}) and wait for the next run.`);
  if (waiting > 0) lines.push("", `${waiting} versions have an advisory that is too young to act on (it has to be 30 minutes old and seen twice, or 3 hours old).`);
  lines.push("", "### First-party versions with a malware advisory (never yanked automatically: a person decides)", "");
  if (alerts.length === 0) lines.push("None.");
  for (const alert of alerts.slice(0, 60)) lines.push(`- ${inert(alert.key, 100)}: ${inert(alert.reason, 200)}`);
  if (alerts.length > 0) lines.push("", "To yank one: a pull request, reviewed by a code owner, that adds the reason above to `marketplace-state.json` at `plugins.<name>.yanked.<version>`.");
  return `${lines.join("\n")}\n`;
}

const ALERT_TITLE = "Automatic yank: needs a look";
const OWNER_MENTION = "@bima-catalystlabs";
const ALERT_LABEL = "auto-yank-alert";
const FINGERPRINT = /<!-- fingerprint: ([0-9a-f]{16}) -->/;

/** A short hash of what the alert is about: the candidates and the first-party versions, by key and reason, in order. */
export function fingerprintOf({ candidates, alerts, unchecked, notes = [] }) {
  const lines = [...candidates.map((item) => `c ${item.plugin}@${item.version} ${item.reason}`), ...alerts.map((item) => `a ${item.key} ${item.reason}`), ...unchecked.map((item) => `u ${item.key}`), ...notes.map((note) => `n ${note}`)].sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

/**
 * Opens or updates the one alert issue when there is something to look at, and closes nothing (a person closes it). One issue, not one per
 * run, and **a comment only when what it is about changed**: the issue body keeps the fingerprint of the last findings, so the same candidate
 * does not add a comment every 10 minutes. The label is created when it is missing. The issue mentions the owner. `gh` has the App's token when the path is on, else the workflow's (issues: write).
 *
 * @param gh - `(args[]) => string` (function)
 * @returns `"created"`, `"updated"`, `"unchanged"` or `"none"` (string)
 */
export function raiseAlert(gh, { repository, body, hasFindings, fingerprint }) {
  if (!hasFindings) return "none";
  const marked = `${OWNER_MENTION}\n\n${body}\n<!-- fingerprint: ${fingerprint} -->\n`;
  const found = JSON.parse(gh(["issue", "list", "-R", repository, "--label", ALERT_LABEL, "--state", "open", "--json", "number,title,body", "--limit", "5"]) || "[]").find((issue) => issue.title === ALERT_TITLE);
  if (found) {
    if (FINGERPRINT.exec(found.body ?? "")?.[1] === fingerprint) return "unchanged";
    gh(["issue", "edit", String(found.number), "-R", repository, "--body", marked]);
    gh(["issue", "comment", String(found.number), "-R", repository, "--body", `The findings changed (${fingerprint}); the description above is current.`]);
    return "updated";
  }
  try {
    gh(["label", "create", ALERT_LABEL, "-R", repository, "--description", "The automatic yank found something to look at", "--color", "B60205"]);
  } catch {
    // The label exists already, or cannot be created: the issue is still created, with the label if it can.
  }
  gh(["issue", "create", "-R", repository, "--title", ALERT_TITLE, "--label", ALERT_LABEL, "--body", marked]);
  return "created";
}
