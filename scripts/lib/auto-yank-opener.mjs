/**
 * The pull requests of the automatic yank (docs/plans/marketplace-auto-yank.md): what `MARKETPLACE_AUTOYANK=1` does with the candidates of a run.
 * It adds lines to `marketplace-auto-yanks.json` and nothing else, in a pull request of the yank App that the required check `auto-yank-verify`
 * recomputes and the merge queue merges. It never removes an entry (un-yanking is a person) and it never sees a first-party plugin (the scan keeps
 * those apart, as alerts).
 *
 * - **One pull request at a time.** While one is open nothing new is opened; what is found meanwhile is a candidate again at the next run.
 * - **An open one is rebuilt** from `main` when one of its entries is no candidate any more (whatever its check says: the merge queue would refuse
 *   it and it would hold the one slot), when its check failed or when it conflicts, with only the entries it already has that are still candidates:
 *   the check counts "seen twice" from the creation of the pull request, so an entry is never added to an open one. With none left it is closed.
 * - **A pull request a person closed is a cancel**: the same entry for the same advisory is not opened again.
 * - It is queued for merge only when `auto-yank-verify` is a required check of `main`: without that, auto-merge would not wait for the check.
 *
 * Everything that touches the world (`gh`, `git`) is passed in, so the whole of it is tested on fixtures.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIMITS, SECOND_QUERY_AFTER_MS, planPullRequest } from "./auto-yank.mjs";
import { AUTO_YANKS_FILE_NAME, parseAutoYankReason } from "./auto-yanks.mjs";
import { inert } from "./scan-report.mjs";

export const YANK_APP_AUTHOR = "app/graphrt-plugins-yank";
/** The same App, as the REST API names whoever closed a pull request. */
const YANK_APP_BOT = "graphrt-plugins-yank[bot]";
export const BRANCH_PREFIX = "auto-yank/";
export const CHECK_NAME = "auto-yank-verify";
const PULL_REQUEST_LABEL = "auto-yank";
/** An open pull request of the path older than this has not done its work: it is said in the alert. */
export const STUCK_AFTER_MS = 3_600_000;
const FIELDS = "number,url,headRefName,headRefOid,author,isCrossRepository,createdAt,state,mergedAt,autoMergeRequest,mergeable";

const keyOf = (entry) => `${entry.plugin}@${entry.version}`;
/** What a person cancels when closing a pull request: this version for this advisory (a new, different advisory can still yank). */
const declinedKey = (key, reason) => `${key} ${parseAutoYankReason(reason)?.id ?? reason}`;

/** Only the App's own pull requests in this repository: a fork can use any branch name. */
function isOurs(item) {
  return item?.isCrossRepository === false && item.author?.is_bot === true && item.author?.login === YANK_APP_AUTHOR && String(item.headRefName ?? "").startsWith(BRANCH_PREFIX);
}

/** The `(plugin, version, reason)` of a text of `marketplace-auto-yanks.json`. */
function entriesIn(text) {
  const parsed = JSON.parse(String(text).replace(/^﻿/, ""));
  return Object.entries(parsed?.plugins ?? {}).flatMap(([plugin, versions]) => Object.entries(versions ?? {}).map(([version, reason]) => ({ plugin, version, reason })));
}

const fileAt = (gh, repository, reference) => Buffer.from(gh(["api", `repos/${repository}/contents/${AUTO_YANKS_FILE_NAME}?ref=${reference}`, "--jq", ".content"]).trim(), "base64").toString("utf8");

/** The file with the entries added (sorted), the rest of it kept; an entry that is there already is left as it is. */
export function withYanksAdded(parsed, entries) {
  const plugins = { ...(parsed?.plugins ?? {}) };
  for (const { plugin, version, reason } of entries) {
    const versions = Object.hasOwn(plugins, plugin) ? { ...plugins[plugin] } : {};
    if (!Object.hasOwn(versions, version)) versions[version] = reason;
    plugins[plugin] = Object.fromEntries(Object.keys(versions).sort().map((key) => [key, versions[key]]));
  }
  return { ...parsed, schema: 1, plugins: Object.fromEntries(Object.keys(plugins).sort().map((key) => [key, plugins[key]])) };
}

export function branchNameFor(entries) {
  const lines = entries.map((entry) => `${keyOf(entry)} ${entry.reason}`).sort().join("\n");
  return `${BRANCH_PREFIX}${createHash("sha256").update(lines).digest("hex").slice(0, 16)}`;
}

/** The title and body of a pull request: the reasons are from the template, and every value goes through `inert`. */
export function renderPullRequest(entries) {
  const title = `fix(marketplace): yank ${entries.length} plugin version${entries.length === 1 ? "" : "s"} with a malware advisory`;
  const body = [
    "Automatic yank (docs/plans/marketplace-auto-yank.md). It adds these lines to `marketplace-auto-yanks.json` and changes nothing else:",
    "",
    ...entries.map((entry) => `- ${inert(keyOf(entry), 100)}: ${inert(entry.reason, 200)}`),
    "",
    "The required check `auto-yank-verify` recomputes every line from the published tarball and osv.dev; the merge queue merges it without a person.",
    "",
    "**To cancel, close this pull request**: the same version is not opened again for the same advisory. After it is merged, un-yanking is a reviewed pull request that removes the line and adds one to `yank-suppressions.json`.",
  ].join("\n");
  return { title, body };
}

/** Whether `main` requires the check, read from the rules that apply to the branch. */
export function checkIsRequired(gh, repository) {
  const rules = JSON.parse(gh(["api", `repos/${repository}/rules/branches/main`]) || "[]");
  return rules.some((rule) => rule?.type === "required_status_checks" && (rule.parameters?.required_status_checks ?? []).some((item) => item?.context === CHECK_NAME));
}

/**
 * The newest run of the check on a commit, or null. Read with `gh` of a token that may read checks (the App may not).
 *
 * @returns `{status, conclusion, completed_at}` (object|null)
 */
function latestCheckRun(ghRead, repository, sha) {
  const runs = JSON.parse(ghRead(["api", `repos/${repository}/commits/${sha}/check-runs?check_name=${CHECK_NAME}&filter=latest&per_page=100`, "--jq", ".check_runs"]) || "[]");
  return [...runs].sort((left, right) => String(right.started_at ?? "").localeCompare(String(left.started_at ?? "")))[0] ?? null;
}

/**
 * Whether a failed check is worth running again: the second query (SECOND_QUERY_AFTER_MS after the pull request was opened) is possible now and
 * the failure is from before it, or the failure is that old itself (a source that did not answer).
 */
export function shouldRunCheckAgain(run, createdAt, now) {
  if (!run || run.status !== "completed" || run.conclusion === "success") return false;
  const created = Date.parse(createdAt);
  const completed = Date.parse(run.completed_at);
  if (!(now - created >= SECOND_QUERY_AFTER_MS)) return false;
  return !(completed - created >= SECOND_QUERY_AFTER_MS) || now - completed >= SECOND_QUERY_AFTER_MS;
}

/** Commits the entries on a branch from `origin/main` and pushes it; the checkout goes back to where it was. False when main has them all. */
function pushBranch({ branch, entries, root, git, title }) {
  const start = git(["rev-parse", "HEAD"]).trim();
  git(["fetch", "-q", "origin", "main"]);
  git(["checkout", "-q", "-B", branch, "origin/main"]);
  try {
    const path = join(root, AUTO_YANKS_FILE_NAME);
    const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
    const present = (entry) => Object.hasOwn(parsed.plugins ?? {}, entry.plugin) && Object.hasOwn(parsed.plugins[entry.plugin], entry.version);
    if (entries.every(present)) return false;
    writeFileSync(path, `${JSON.stringify(withYanksAdded(parsed, entries), null, 2)}\n`);
    git(["add", "--", AUTO_YANKS_FILE_NAME]);
    git(["-c", "user.name=graphrt-plugins-yank[bot]", "-c", "user.email=yank@graphrt.invalid", "commit", "-q", "-m", title]);
    git(["push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`]);
    return true;
  } finally {
    git(["checkout", "-q", "-f", start]);
  }
}

/** Puts the pull request in the merge queue; a note when it cannot be. */
function queue({ url, required, gh, notes, log }) {
  if (!required) {
    notes.push(`${url} is not queued for merge: ${CHECK_NAME} is not a required check of main (or the rules cannot be read), so auto-merge would not wait for it`);
    return false;
  }
  try {
    gh(["pr", "merge", url, "--squash", "--auto"]);
    return true;
  } catch (error) {
    if (/already (queued|in the)/i.test(error.message)) return true;
    log(`the pull request ${url} could not be queued: ${error.message}`);
    notes.push(`${url} is open but could not be queued for merge`);
    return false;
  }
}

/** The entries a person cancelled: those of the App's pull requests that were closed unmerged by someone else than the App. */
function declinedEntries(gh, repository) {
  const closed = JSON.parse(gh(["pr", "list", "-R", repository, "--state", "closed", "--author", YANK_APP_AUTHOR, "--search", `head:${BRANCH_PREFIX}`, "--json", FIELDS, "--limit", "200"]) || "[]");
  const declined = new Map();
  for (const item of closed.filter((pull) => isOurs(pull) && pull.state === "CLOSED" && !pull.mergedAt)) {
    if (gh(["api", `repos/${repository}/issues/${item.number}`, "--jq", ".closed_by.login"]).trim() === YANK_APP_BOT) continue;
    const base = gh(["api", `repos/${repository}/pulls/${item.number}`, "--jq", ".base.sha"]).trim();
    const before = new Set(entriesIn(fileAt(gh, repository, base)).map(keyOf));
    for (const entry of entriesIn(fileAt(gh, repository, item.headRefOid)).filter((added) => !before.has(keyOf(added)))) declined.set(declinedKey(keyOf(entry), entry.reason), item.url);
  }
  return declined;
}

/** Looks after one open pull request: closes it, rebuilds it, or queues it. */
function tendPullRequest(pull, context) {
  const { candidates, notLookedAt, root, gh, ghRead, git, repository, required, now, notes, actions, log } = context;
  if (now.getTime() - Date.parse(pull.createdAt) >= STUCK_AFTER_MS) notes.push(`${pull.url} has been open for more than an hour and is not merged`);
  const onMain = new Set(entriesIn(readFileSync(join(root, AUTO_YANKS_FILE_NAME), "utf8")).map(keyOf));
  const entries = entriesIn(fileAt(gh, repository, pull.headRefOid)).filter((entry) => !onMain.has(keyOf(entry)));
  // A version that was not looked at (a source did not answer) is not known to be gone: nothing is changed.
  if (entries.some((entry) => notLookedAt.has(keyOf(entry)))) return;
  const found = new Map(candidates.map((candidate) => [keyOf(candidate), candidate]));
  const kept = entries.filter((entry) => {
    const named = parseAutoYankReason(entry.reason);
    const evidence = found.get(keyOf(entry))?.evidence ?? [];
    return named !== null && named.more <= evidence.length - 1 && evidence.some((item) => item.id === named.id && item.package === named.package);
  });
  if (kept.length === 0) {
    gh(["pr", "close", String(pull.number), "-R", repository, "--comment", "Nothing in this pull request is a candidate any more (the advisory, a suppression or another yank). The automatic path closes it."]);
    actions.push(`closed ${pull.url}: nothing in it is a candidate any more`);
    return;
  }
  const run = latestCheckRun(ghRead, repository, pull.headRefOid);
  if (run?.status === "completed" && run.conclusion !== "success") notes.push(`${CHECK_NAME} failed on ${pull.url}`);
  if (kept.length < entries.length || pull.mergeable === "CONFLICTING" || shouldRunCheckAgain(run, pull.createdAt, now.getTime())) {
    const { title, body } = renderPullRequest(kept);
    if (!pushBranch({ branch: pull.headRefName, entries: kept, root, git, title })) return;
    gh(["pr", "edit", pull.url, "--title", title, "--body", body]);
    actions.push(`rebuilt ${pull.url} from main with ${kept.length} entries`);
    queue({ url: pull.url, required, gh, notes, log });
    return;
  }
  // The queue lets go of a pull request whose check failed or whose branch moved: it is put back.
  if (!pull.autoMergeRequest && run?.conclusion !== "failure") queue({ url: pull.url, required, gh, notes, log });
}

/**
 * What a run in mode `1` does with its candidates.
 *
 * @param options.candidates - Third-party candidates of the scan (object[])
 * @param options.notLookedAt - `name@version` that the scan could not look at this time (string[])
 * @param options.usedLast24h - Entries the App's pull requests of the last 24 hours added (number)
 * @param options.gh - `(args[]) => string` with the App's token (function)
 * @param options.ghRead - The same with the workflow's token, which may read checks (function)
 * @param options.git - `(args[]) => string`, runs git in the checkout; a push uses the App's token (function)
 * @returns `{opened, queued, notes, actions}`: `notes` is what a person has to look at, `actions` what was done (object)
 * @throws Error - When `gh` or `git` fails: nothing is assumed about what is open
 */
export function runYankOpener({ candidates, notLookedAt = [], usedLast24h, root, gh, ghRead = gh, git, repository, now, workDirectory, log = console.error }) {
  const notes = [];
  const actions = [];
  const listed = JSON.parse(gh(["pr", "list", "-R", repository, "--state", "open", "--json", FIELDS, "--limit", "200"]) || "[]");
  const open = listed.filter(isOurs);
  let required = false;
  try {
    required = checkIsRequired(gh, repository);
  } catch (error) {
    log(`the rules of main cannot be read: ${error.message}`);
  }
  if (open.length > 0) {
    for (const pull of open) tendPullRequest(pull, { candidates, notLookedAt: new Set(notLookedAt), root, gh, ghRead, git, repository, required, now, notes, actions, log });
    const waiting = planPullRequest(candidates, { usedLast24h });
    return { opened: null, queued: waiting.queued, notes, actions };
  }
  const declined = candidates.length > 0 ? declinedEntries(gh, repository) : new Map();
  const wanted = candidates.filter((candidate) => {
    const url = declined.get(declinedKey(keyOf(candidate), candidate.reason));
    if (url) notes.push(`${keyOf(candidate)} is not yanked: a person closed ${url}. Reopen it to yank, or add the suppression to yank-suppressions.json`);
    return !url;
  });
  const plan = planPullRequest(wanted, { usedLast24h });
  if (plan.alert) notes.push(usedLast24h + plan.selected.length >= LIMITS.alertAt ? `${LIMITS.alertAt} or more automatic yanks in 24 hours` : "candidates are over the limits and wait");
  if (plan.selected.length === 0) return { opened: null, queued: plan.queued, notes, actions };
  const branch = branchNameFor(plan.selected);
  const { title, body } = renderPullRequest(plan.selected);
  if (!pushBranch({ branch, entries: plan.selected, root, git, title })) return { opened: null, queued: plan.queued, notes, actions };
  mkdirSync(workDirectory, { recursive: true });
  const bodyPath = join(workDirectory, "auto-yank-body.md");
  writeFileSync(bodyPath, body);
  const url = gh(["pr", "create", "-R", repository, "--base", "main", "--head", branch, "--title", title, "--body-file", bodyPath]).trim();
  actions.push(`opened ${url} with ${plan.selected.length} entries`);
  try {
    gh(["pr", "edit", url, "--add-label", PULL_REQUEST_LABEL]);
  } catch (error) {
    log(`the pull request ${url} is open but could not be labelled: ${error.message}`);
  }
  queue({ url, required, gh, notes, log });
  return { opened: url, queued: plan.queued, notes, actions };
}
