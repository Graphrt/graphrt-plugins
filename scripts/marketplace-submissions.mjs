/**
 * Moves the marketplace review queue along (scripts/lib/marketplace-submissions.mjs), for
 * .github/workflows/marketplace-submissions.yml every 15 minutes:
 *
 * - a `pending` submission becomes a draft pull request (branch `submission/<id>`) with its source under
 *   `submissions/<name>/<version>/` and its `community-plugins.json` entry, after the same rebuild the release
 *   runs; the record becomes `in_review` (or `rejected`, with the reason, when the upload cannot be reviewed);
 * - an `in_review` submission whose pull request was merged becomes `approved` (its publisher too), a closed one
 *   `rejected` with the reviewer's last comment.
 *
 * Usage: node scripts/marketplace-submissions.mjs [--dry-run | --clear-timeouts <submission id>]
 * Environment: GH_TOKEN (pull requests; the workflow passes a GitHub App token, the push uses the checkout credentials), MARKETPLACE_BUCKET, AWS credentials.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { COMMUNITY_PLUGINS_FILE_NAME, SUBMISSIONS_DIRECTORY_NAME } from "./lib/community-plugins.mjs";
import { rebuildSubmittedPlugin } from "./lib/community-rebuild.mjs";
import { DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, createS3Store } from "./lib/marketplace-publish.mjs";
import { consistencyProblems, publishedBaseline, readComparison } from "./lib/scan-compare.mjs";
import { evaluateScanGate, printableId } from "./lib/scan-gate.mjs";
import { readMarketplaceState } from "./lib/marketplace-state.mjs";
import { VERSION_BUMP_LABEL, VERSION_BUMP_LABEL_DESCRIPTION, renderScanReport } from "./lib/scan-report.mjs";
import {
  PUBLISHER_RECORDS_PREFIX, readPublisherRecord, readSubmissionRecords, recordAfterReview, registryEntryForSubmission, reviewPullRequest,
  writeRecord, writeReviewSource,
} from "./lib/marketplace-submissions.mjs";

/**
 * The time of one run, from the 30 minutes of the job (`timeout-minutes` of marketplace-submissions.yml, which scripts/test keeps in step):
 *
 *   30 minutes of the job
 *   -  5  the steps around the script (checkout, node, AWS credentials, the App token, the post steps)
 *   -  2  the clean-up after the last submission (two git commands with a short timeout each) and slack
 *   = 23  ROUND_BUDGET_MS - 1: the script, from its first command (the read of the records included) to the end
 *
 * A submission is started only when what is left of the round holds its whole budget (SUBMISSION_BUDGET_MS) and the time to write its
 * result (WRITE_ALLOWANCE_MS, one command at its longest). So the last one ends before the round does, and the run before the job: a
 * submission that times out is counted (immediately, right after it) in a run that ends in time, and the ones not reached are not
 * counted.
 */
export const JOB_TIMEOUT_MS = 30 * 60 * 1000;
export const STEPS_AROUND_THE_SCRIPT_MS = 5 * 60 * 1000;
export const CLEAN_UP_AND_SLACK_MS = 2 * 60 * 1000;
export const ROUND_BUDGET_MS = JOB_TIMEOUT_MS - STEPS_AROUND_THE_SCRIPT_MS - CLEAN_UP_AND_SLACK_MS;
/** Longest one git or gh command (or AWS call) may run, and longest `npm ci` of a rebuild. */
export const COMMAND_TIMEOUT_MS = 2 * 60 * 1000;
export const WRITE_ALLOWANCE_MS = COMMAND_TIMEOUT_MS;
export const REBUILD_TIMEOUT_MS = 5 * 60 * 1000;
/** All the time one submission may take in a pass: past it the submission is skipped and counted, and the pass goes on. */
export const SUBMISSION_BUDGET_MS = 8 * 60 * 1000;
/** The clean-up after a submission must not take long: it is not inside the submission's budget. */
const CLEAN_UP_TIMEOUT_MS = 30 * 1000;
/** A quick look at whether GitHub answers at all, after a timeout (see `githubAnswers`). */
const PROBE_TIMEOUT_MS = 30 * 1000;

function run(command, argumentList, { allowFailure = false, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  const result = spawnSync(command, argumentList, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" });
  if (result.error?.code === "ETIMEDOUT") throw new Error(`${command} ${argumentList[0]} did not finish in ${Math.round(timeoutMs / 1000)} seconds and was stopped`);
  if (result.error) throw new Error(`${command} ${argumentList[0]}: ${result.error.message}`);
  if (result.status !== 0 && !allowFailure) throw new Error(`${command} ${argumentList.slice(0, 2).join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result;
}

const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

function rejectSubmission(store, item, reason, workDirectory, dryRun) {
  console.error(`submission ${item.record.id}: rejected before review: ${reason}`);
  if (dryRun) return;
  writeRecord(store, item.key, { ...item.record, status: "rejected", note: reason.slice(0, 500), updated_at: isoNow() }, item.etag, workDirectory);
}

/** Puts a label on a pull request; the review does not depend on it, so a failure is only said. */
function labelPullRequest(url, label, description, runCommand = run) {
  runCommand("gh", ["label", "create", label, "--description", description, "--color", "0E8A16", "--force"], { allowFailure: true });
  const result = runCommand("gh", ["pr", "edit", url, "--add-label", label], { allowFailure: true });
  if (result.status !== 0) console.error(`could not label ${url} with ${label}: ${result.stderr.trim().split("\n")[0]}`);
}

/** Opens the review pull request of one `pending` submission. */
export function openReview(store, item, { workDirectory, dryRun, run: runCommand = run, remainingMs = () => SUBMISSION_BUDGET_MS, now = new Date(), repositoryRoot = REPO_ROOT, rebuild = rebuildSubmittedPlugin }) {
  const { record } = item;
  // Every command of this review runs inside what is left of the submission's time budget; the clean-up at the end does not.
  const timed = (command, argumentList, options = {}) => {
    const left = remainingMs();
    if (left <= 0) throw new Error("the time budget of this submission is used up");
    return runCommand(command, argumentList, { ...options, timeoutMs: Math.min(options.timeoutMs ?? COMMAND_TIMEOUT_MS, left) });
  };
  // The gate: a submission without a readable scan record for the sha256 of its archive, with an archive that does not have
  // that sha256, or whose scan rejected it, is not opened. It stays `pending` (a record that arrives later opens it on a later
  // run); a rejection was already made by the marketplace. A scan that did not finish is opened for a person, with a banner.
  const gate = evaluateScanGate(store, record, workDirectory, now);
  if (!gate.ok) {
    const id = printableId(record);
    console.error(`submission ${id}: not opened: ${gate.problem}`);
    // `waiting` is a scan that has not arrived (watched, see moveQueueAlong); `rejected` was decided by the marketplace; the rest
    // is a record or archive that does not add up, which is an error for a person to look at.
    if (gate.kind === "invalid" && process.env.GITHUB_ACTIONS === "true") console.log(`::error title=submission ${id} has a scan record that cannot be used::${gate.problem}`);
    return { opened: false, kind: gate.kind };
  }
  const publisher = readPublisherRecord(store, record.publisher, workDirectory)?.record;
  if (!publisher) {
    rejectSubmission(store, item, `the publisher \`${record.publisher}\` is not registered`, workDirectory, dryRun);
    return { opened: false, kind: "rejected" };
  }
  const branch = `submission/${record.id}`;
  timed("git", ["checkout", "-q", "-B", branch, "origin/main"]);
  try {
    let written;
    try {
      written = writeReviewSource(gate.uploadBytes, record, repositoryRoot);
    } catch (error) {
      rejectSubmission(store, item, error.message, workDirectory, dryRun);
      return { opened: false, kind: "rejected" };
    }
    const registryPath = join(repositoryRoot, COMMUNITY_PLUGINS_FILE_NAME);
    const registry = JSON.parse(readFileSync(registryPath, "utf8"));
    // The last published version of this plugin is the entry as it is on main, before this submission replaces it.
    const published = publishedBaseline(store, record.name, registry[record.name], readMarketplaceState(), workDirectory);
    const scanReport = renderScanReport({
      record: gate.record, incomplete: [...gate.incomplete, ...consistencyProblems(gate.record, record, published)], published, compare: published ? readComparison(gate.record, published) : { state: "absent" },
    });
    registry[record.name] = registryEntryForSubmission(record, publisher, written.manifest);
    const sorted = Object.fromEntries(Object.keys(registry).sort().map((name) => [name, registry[name]]));
    writeFileSync(registryPath, `${JSON.stringify(sorted, null, 2)}\n`);
    timed("git", ["add", "--", COMMUNITY_PLUGINS_FILE_NAME, join(SUBMISSIONS_DIRECTORY_NAME, record.name, record.version)]);
    // The same rebuild the release runs: a source that cannot be built is refused now, not after the review.
    try {
      rebuild({ pluginName: record.name, sourceDirectory: written.directory, workDirectory, commandTimeoutMs: Math.min(REBUILD_TIMEOUT_MS, Math.max(remainingMs(), 1)) });
    } catch (error) {
      // A build that ran out of time says nothing about the submission (a registry that is slow or down): it is counted as a timeout, not a refusal.
      if (isTimeoutError(error)) throw error;
      rejectSubmission(store, item, `it cannot be built from its source: ${error.message.replaceAll(workDirectory, "<work>").replaceAll(repositoryRoot, "<repo>")}`, workDirectory, dryRun);
      return { opened: false, kind: "rejected" };
    }
    const pullRequest = reviewPullRequest(record, publisher, written, scanReport.markdown);
    if (dryRun) {
      console.error(`submission ${record.id}: would open "${pullRequest.title}"`);
      return { opened: false, kind: "dry-run" };
    }
    timed("git", ["-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit", "-q", "-m", pullRequest.title, "-m", `Marketplace submission ${record.id}; upload sha256 ${record.sha256}.`]);
    timed("git", ["push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`]);
    const existing = timed("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "url", "--jq", ".[0].url"]).stdout.trim();
    const bodyPath = join(workDirectory, `${record.id}-body.md`);
    writeFileSync(bodyPath, pullRequest.body);
    const url = existing || timed("gh", ["pr", "create", "--draft", "--base", "main", "--head", branch, "--title", pullRequest.title, "--body-file", bodyPath]).stdout.trim();
    if (scanReport.labels.includes(VERSION_BUMP_LABEL)) labelPullRequest(url, VERSION_BUMP_LABEL, VERSION_BUMP_LABEL_DESCRIPTION, timed);
    writeRecord(store, item.key, { ...withoutTimeouts(record), status: "in_review", review_url: url, updated_at: isoNow() }, item.etag, workDirectory);
    console.error(`submission ${record.id}: in review at ${url}`);
    return { opened: true };
  } finally {
    runCommand("git", ["checkout", "-q", "-f", "main"], { allowFailure: true, timeoutMs: CLEAN_UP_TIMEOUT_MS });
    runCommand("git", ["clean", "-q", "-fd", "--", SUBMISSIONS_DIRECTORY_NAME], { allowFailure: true, timeoutMs: CLEAN_UP_TIMEOUT_MS });
  }
}

/** Follows the review pull request of one `in_review` submission. */
function followReview(store, item, { workDirectory, dryRun, run: runCommand = run }) {
  const { record } = item;
  if (!record.review_url) return;
  const view = runCommand("gh", ["pr", "view", record.review_url, "--json", "state,comments"], { allowFailure: true });
  if (view.status !== 0) {
    console.error(`submission ${record.id}: cannot read ${record.review_url}: ${view.stderr.trim()}`);
    return;
  }
  const pullRequest = JSON.parse(view.stdout);
  const lastComment = pullRequest.comments?.at(-1)?.body ?? null;
  const next = recordAfterReview(record, { state: pullRequest.state, lastComment }, new Date());
  if (!next) return;
  console.error(`submission ${record.id}: ${next.status}`);
  if (dryRun) return;
  writeRecord(store, item.key, next, item.etag, workDirectory);
  if (next.status === "approved") {
    const publisher = readPublisherRecord(store, record.publisher, workDirectory);
    if (publisher && publisher.record.status !== "approved") {
      writeRecord(store, `${PUBLISHER_RECORDS_PREFIX}${record.publisher}.json`, { ...publisher.record, status: "approved" }, publisher.etag, workDirectory);
    }
  }
}

/** After this many passes in a row that failed on a timeout or the time budget, a submission is parked: a person looks at it, or it is tried once more after PARK_COOLDOWN_HOURS. */
export const MAX_TIMEOUT_PASSES = 3;
export const PARK_COOLDOWN_HOURS = 6;
const NEEDS_A_PERSON_NOTE = "The review queue could not open a pull request for this submission in 3 runs in a row (a command timed out or the time budget ran out). It is tried again every 6 hours; a maintainer can look at the workflow log.";
/** An error that is a command or budget running out of time (run, the S3 store, npm ci). */
const isTimeoutError = (error) => /did not finish in|time budget|ETIMEDOUT/.test(String(error?.message));

/** The count of timed out passes of a record: a non-negative integer, anything else (a string, a list, a negative number) is no count. */
export function timeoutCount(record) {
  return Number.isInteger(record?.queue_timeouts) && record.queue_timeouts > 0 ? record.queue_timeouts : 0;
}

/** Whether a record is parked: counted MAX_TIMEOUT_PASSES times and not yet PARK_COOLDOWN_HOURS since the last one. */
export function isParked(record, now) {
  if (timeoutCount(record) < MAX_TIMEOUT_PASSES) return false;
  const last = Date.parse(record.queue_timeouts_at);
  return Number.isFinite(last) && now.getTime() - last < PARK_COOLDOWN_HOURS * 3_600_000;
}

/** The record without the count of timed out passes, and without the note this script wrote for it. */
function withoutTimeouts(record) {
  const { queue_timeouts: _count, queue_timeouts_at: _at, ...rest } = record;
  return rest.note === NEEDS_A_PERSON_NOTE ? (({ note: _note, ...others }) => others)(rest) : rest;
}

/**
 * Counts a pass of the queue that ended in a timeout, or (`timedOut` false) clears the count. The count is `queue_timeouts` (with
 * `queue_timeouts_at`) on the submission record, which this script already writes (`in_review`, `rejected`); at MAX_TIMEOUT_PASSES the
 * record also gets a `note` that says a person can look, and the status stays `pending`: the statuses of the design have no "needs a
 * person", and `rejected` would tell the publisher their plugin was refused. A parked submission is tried again after
 * PARK_COOLDOWN_HOURS, so a long outage of GitHub or AWS parks nothing for good. No new right is used.
 *
 * @returns The count after this pass (number)
 */
function recordTimeoutPass(store, item, timedOut, { workDirectory, dryRun, now = new Date() }) {
  const before = timeoutCount(item.record);
  const count = timedOut ? before + 1 : 0;
  if (dryRun || (count === before && !(!timedOut && item.record.queue_timeouts !== undefined))) return count;
  const next = { ...withoutTimeouts(item.record), ...(count > 0 ? { queue_timeouts: count, queue_timeouts_at: now.toISOString().replace(/\.\d{3}Z$/, "Z") } : {}), ...(count >= MAX_TIMEOUT_PASSES ? { note: NEEDS_A_PERSON_NOTE } : {}), updated_at: isoNow() };
  try {
    writeRecord(store, item.key, next, item.etag, workDirectory);
  } catch (error) {
    console.error(`${printableId(item.record)}: could not write the failure count: ${error.message.split("\n")[0]}`);
  }
  return count;
}

/**
 * Takes a submission out of the parked state by hand (`node scripts/marketplace-submissions.mjs --clear-timeouts <id>`, with the AWS
 * credentials of the workflow's role): the count and the note go, and the next pass tries it.
 *
 * @returns Whether the record was changed (boolean)
 */
export function clearTimeouts(store, id, workDirectory) {
  if (!/^[0-9]{8}-[0-9a-f]{12}$/.test(id ?? "")) throw new Error("that is not a submission id");
  const found = readSubmissionRecords(store, workDirectory).find((entry) => entry.record.id === id);
  if (!found) throw new Error(`there is no pending or in_review submission ${id}`);
  if (found.record.queue_timeouts === undefined && found.record.queue_timeouts_at === undefined) return false;
  writeRecord(store, found.key, { ...withoutTimeouts(found.record), updated_at: isoNow() }, found.etag, workDirectory);
  return true;
}

/**
 * The submissions the automatic update path holds: the review queue does not open a draft pull request for them, so that one submission is not both
 * published automatically and put in front of a person. A claim is (a) an entry of `community-auto-updates.json` on `main` that has not expired yet
 * (the release publishes it, or skips it and, once the entry expires, the queue takes the submission back for a person), or (b) an open pull request
 * of the opener, whose branch is `auto-update/<submission id>`. It is read only when the switch is `1`: with it off the queue is the queue it was.
 * What cannot be read is no claim (the queue then behaves as it did), and said.
 *
 * @returns Submission ids (Set<string>)
 */
export function autoUpdateClaims(runCommand, { now = new Date(), root = REPO_ROOT } = {}) {
  const claimed = new Set();
  try {
    const shown = runCommand("git", ["show", "origin/main:community-auto-updates.json"], { allowFailure: true });
    const parsed = shown.status === 0 ? JSON.parse(shown.stdout) : { updates: {} };
    for (const versions of Object.values(parsed.updates ?? {})) {
      for (const entry of Object.values(versions ?? {})) {
        if (typeof entry?.submission === "string" && Date.parse(entry.valid_until) > now.getTime()) claimed.add(entry.submission);
      }
    }
  } catch (error) {
    console.error(`the automatic updates of main cannot be read (${String(error.message).slice(0, 80)}); no submission is held for them`);
  }
  try {
    const listed = runCommand("gh", ["pr", "list", "--state", "open", "--search", "head:auto-update/", "--json", "headRefName", "--limit", "100"], { allowFailure: true });
    if (listed.status === 0) for (const { headRefName } of JSON.parse(listed.stdout || "[]")) if (/^auto-update\/[0-9]{8}-[0-9a-f]{12}$/.test(headRefName)) claimed.add(headRefName.slice("auto-update/".length));
  } catch (error) {
    console.error(`the open pull requests of the opener cannot be read (${String(error.message).slice(0, 80)})`);
  }
  return claimed;
}

/** A submission that waits this long for a scan record is an error, not a note: nobody else will see that it is stuck. */
export const WAITING_ERROR_AFTER_HOURS = 24;

/**
 * One pass of the queue, as the workflow runs it every 15 minutes: every `pending` submission goes through `openReview` (whose
 * first step is the scan gate), every `in_review` one through `followReview`.
 *
 * A `pending` submission without a scan record (the scan has not arrived, or the marketplace decided without one: a provisional
 * decision, `scan.record_key` empty) is not opened: with no record there is nothing to report and nothing says the archive was
 * read. The marketplace watches a provisional decision for a late record and writes a failed record when its scanner fails, which
 * opens it with the incomplete-scan banner. When no record ever comes (a scanner killed before it could write one, a message in the
 * dead letter queue), the submission would hang unseen, so the pass says so: a warning for each, and a failure of the run once one
 * has waited WAITING_ERROR_AFTER_HOURS.
 *
 * @returns The number of submissions that failed (number)
 */
export function moveQueueAlong(store, { workDirectory, dryRun = false, run: runCommand = run, now = new Date(), clock = Date.now, budgetMs = SUBMISSION_BUDGET_MS, roundBudgetMs = ROUND_BUDGET_MS, openOptions = {}, autoUpdateSwitch = process.env.MARKETPLACE_AUTOUPDATE }) {
  let failures = 0;
  const roundStart = clock();
  runCommand("git", ["fetch", "-q", "origin", "main"]);
  const items = readSubmissionRecords(store, workDirectory);
  const held = autoUpdateSwitch === "1" ? autoUpdateClaims(runCommand, { now }) : new Set();
  // An object that cannot be used is marked and skipped, the others go on, and the run ends as failed so it is seen.
  for (const { key, why } of items.unreadable) {
    failures += 1;
    console.error(`${printableKey(key)}: skipped: ${why}`);
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=${printableKey(key)} cannot be used::${why}`);
  }
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    // A submission is started only when the round holds its whole budget and the time to write its result; the ones not reached
    // wait for the next run and are not counted against.
    if (roundStart + roundBudgetMs - clock() < budgetMs + WRITE_ALLOWANCE_MS) {
      const left = items.length - index;
      console.error(`${left} submission${left === 1 ? "" : "s"} left for the next run: the time of this run is used up`);
      if (process.env.GITHUB_ACTIONS === "true") console.log(`::warning title=${left} submissions left for the next run::the time of one run is used up`);
      break;
    }
    const deadline = clock() + budgetMs;
    try {
      if (item.record.status === "pending" && isParked(item.record, now)) {
        // Counted MAX_TIMEOUT_PASSES times in a row; its note says so. It is tried again once PARK_COOLDOWN_HOURS have passed. Not an error.
        const id = printableId(item.record);
        console.error(`submission ${id}: parked after ${timeoutCount(item.record)} timeouts in a row, tried again ${PARK_COOLDOWN_HOURS} hours after the last one`);
        if (process.env.GITHUB_ACTIONS === "true") console.log(`::warning title=submission ${id} is parked::${timeoutCount(item.record)} timeouts in a row; tried again ${PARK_COOLDOWN_HOURS} hours after the last one, or clear it with --clear-timeouts`);
      } else if (item.record.status === "pending" && held.has(item.record.id)) {
        console.error(`submission ${printableId(item.record)}: held by the automatic update path; no draft pull request is opened for it`);
      } else if (item.record.status === "pending") {
        const outcome = openReview(store, item, { workDirectory, dryRun, run: runCommand, remainingMs: () => deadline - clock(), now, ...openOptions });
        if (outcome?.kind === "waiting") failures += reportWaiting(item.record, now);
        else if (outcome?.kind === "invalid") failures += 1;
        if (!outcome?.opened && item.record.queue_timeouts !== undefined) recordTimeoutPass(store, item, false, { workDirectory, dryRun, now });
      } else if (item.record.status === "in_review") followReview(store, item, { workDirectory, dryRun, run: runCommand });
    } catch (error) {
      failures += 1;
      const id = printableId(item.record);
      const budgetUsed = clock() >= deadline;
      if (item.record.status === "pending") {
        // Counted right now, not at the end of the run: a run that is killed still has the count of what it saw. A timeout while GitHub
        // does not answer at all is an outage, and no submission's fault.
        if ((isTimeoutError(error) || budgetUsed) && githubAnswers(runCommand)) {
          const count = recordTimeoutPass(store, item, true, { workDirectory, dryRun, now });
          if (count >= MAX_TIMEOUT_PASSES) console.error(`submission ${id}: ${count} timeouts in a row, parked`);
        } else if (isTimeoutError(error) || budgetUsed) {
          console.error(`submission ${id}: GitHub does not answer: counted as an outage, nothing is counted against the submission`);
          if (process.env.GITHUB_ACTIONS === "true") console.log("::warning title=GitHub does not answer::a timeout while GitHub does not answer is not counted against a submission");
        } else if (item.record.queue_timeouts !== undefined) recordTimeoutPass(store, item, false, { workDirectory, dryRun, now });
      }
      const why = budgetUsed ? `the time budget of ${Math.round(budgetMs / 60_000)} minutes was used up (${error.message})` : error.message;
      console.error(`submission ${id}: skipped: ${why}`);
      if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=submission ${id} was skipped::${why.split("\n")[0].replace(/[\r\n%:]/g, " ")}`);
    }
  }
  return failures;
}

/** Whether GitHub answers a quick `git ls-remote`: after a timeout, the difference between a submission that is slow and an outage. */
function githubAnswers(runCommand) {
  try {
    const result = runCommand("git", ["ls-remote", "--exit-code", "origin", "main"], { allowFailure: true, timeoutMs: PROBE_TIMEOUT_MS });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** A key of an object for a log line: the key when it is one the marketplace writes, else a fixed word. */
function printableKey(key) {
  return /^publish\/submissions\/[0-9]{8}-[0-9a-f]{12}\.json$/.test(key) ? key : "an object under publish/submissions/";
}

/** Says that a submission waits for a scan record; 1 when it has waited too long (or its age cannot be read), else 0. */
function reportWaiting(record, now) {
  const id = printableId(record);
  const since = Date.parse(record.created_at);
  const hours = Number.isFinite(since) ? (now.getTime() - since) / 3_600_000 : Number.POSITIVE_INFINITY;
  const stale = !(hours < WAITING_ERROR_AFTER_HOURS);
  if (process.env.GITHUB_ACTIONS === "true") {
    console.log(`::${stale ? "error" : "warning"} title=submission ${id} waits for a scan record::no pull request is opened until the scan record exists${stale ? ` (waiting for more than ${WAITING_ERROR_AFTER_HOURS} hours)` : ""}`);
  }
  return stale ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes("--dry-run");
  const store = createS3Store(process.env[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET, { timeoutMs: COMMAND_TIMEOUT_MS });
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-submissions-"));
  let failures = 0;
  try {
    const clearAt = process.argv.indexOf("--clear-timeouts");
    if (clearAt !== -1) {
      const changed = clearTimeouts(store, process.argv[clearAt + 1], workDirectory);
      console.error(changed ? "the count of timeouts and its note are cleared; the next run tries the submission" : "nothing to clear");
      process.exit(0);
    }
    failures = moveQueueAlong(store, { workDirectory, dryRun });
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
}
