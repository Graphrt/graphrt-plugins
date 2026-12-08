/**
 * What the shadow run says: the job summary, the artifact and the alert issue (docs/plans/marketplace-auto-yank.md). Everything that comes
 * from a plugin or an advisory goes through `inert` (a code span), as in the review reports; the reasons are built from the template.
 */
import { inert } from "./scan-report.mjs";
import { LIMITS } from "./auto-yank.mjs";

const percent = (checked, published) => (published === 0 ? "n/a (none published)" : `${Math.round((checked / published) * 1000) / 10}%`);

/** The `+` lines of a pull request's patch that add an automatic yank (an entry of marketplace-auto-yanks.json). */
export function countAddedEntries(patch) {
  return String(patch ?? "").split("\n").filter((line) => /^\+\s*"[0-9][^"]*":\s*"security:malware: /.test(line)).length;
}

/**
 * Entries of the last 24 hours that other pull requests of the yank App added, closed ones too, from the repository's own history.
 *
 * @param gh - `(args[]) => string` running `gh` and returning stdout (function)
 * @param options.author - The search qualifier of the App's pull requests, e.g. `app/graphrt-plugins-yank` (string)
 * @param options.excludePullRequest - A pull request number not to count (the one being checked) (number|null)
 */
export function entriesUsedLast24h(gh, { repository, author, now, excludePullRequest = null }) {
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const listed = JSON.parse(gh(["pr", "list", "-R", repository, "--state", "all", "--author", author, "--search", `created:>=${since}`, "--limit", "200", "--json", "number"]) || "[]");
  let used = 0;
  for (const { number } of listed) {
    if (number === excludePullRequest) continue;
    const files = JSON.parse(gh(["api", `repos/${repository}/pulls/${number}/files`, "--paginate", "--jq", "[.[] | select(.filename == \"marketplace-auto-yanks.json\") | .patch]"]) || "[]");
    used += (Array.isArray(files) ? files.flat() : []).reduce((sum, patch) => sum + countAddedEntries(patch), 0);
  }
  return used;
}

/** The markdown of the job summary of one run. */
export function renderSummary({ mode, inventory, candidates, queued, alerts, waiting = 0, usedLast24h, generatedAt, headSeq }) {
  const lines = [`## Automatic yank, ${mode === "on" ? "on" : "shadow mode"}`, ""];
  lines.push(`Run at ${generatedAt}, head seq ${headSeq}. ${mode === "on" ? "" : "Shadow: nothing is opened; this is what the path would do."}`, "");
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
  return `${lines.join("\n")}\n`;
}

const ALERT_TITLE = "Automatic yank: candidates (shadow mode)";
const ALERT_LABEL = "auto-yank-alert";

/**
 * Opens or updates the one alert issue when there is something to look at, and closes nothing (a person closes it). One issue, not one
 * per run. Uses the workflow's own token (issues: write).
 *
 * @param gh - `(args[]) => string` (function)
 * @returns `"created"`, `"updated"` or `"none"` (string)
 */
export function raiseAlert(gh, { repository, body, hasFindings }) {
  if (!hasFindings) return "none";
  const found = JSON.parse(gh(["issue", "list", "-R", repository, "--label", ALERT_LABEL, "--state", "open", "--json", "number,title", "--limit", "5"]) || "[]").find((issue) => issue.title === ALERT_TITLE);
  if (found) {
    gh(["issue", "comment", String(found.number), "-R", repository, "--body", body]);
    return "updated";
  }
  gh(["issue", "create", "-R", repository, "--title", ALERT_TITLE, "--label", ALERT_LABEL, "--body", body]);
  return "created";
}
