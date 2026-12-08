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
 * Usage: node scripts/marketplace-submissions.mjs [--dry-run]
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

/** Longest one git or gh command may run, and longest `npm ci` of a rebuild. */
export const COMMAND_TIMEOUT_MS = 2 * 60 * 1000;
export const REBUILD_TIMEOUT_MS = 10 * 60 * 1000;
/** All the time one submission may take in a pass: past it the submission is skipped and marked, and the pass goes on. */
export const SUBMISSION_BUDGET_MS = 20 * 60 * 1000;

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
export function openReview(store, item, { workDirectory, dryRun, run: runCommand = run, remainingMs = () => SUBMISSION_BUDGET_MS, now = new Date() }) {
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
      written = writeReviewSource(gate.uploadBytes, record, REPO_ROOT);
    } catch (error) {
      rejectSubmission(store, item, error.message, workDirectory, dryRun);
      return { opened: false, kind: "rejected" };
    }
    const registryPath = join(REPO_ROOT, COMMUNITY_PLUGINS_FILE_NAME);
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
      rebuildSubmittedPlugin({ pluginName: record.name, sourceDirectory: written.directory, workDirectory, commandTimeoutMs: Math.min(REBUILD_TIMEOUT_MS, Math.max(remainingMs(), 1)) });
    } catch (error) {
      rejectSubmission(store, item, `it cannot be built from its source: ${error.message}`, workDirectory, dryRun);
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
    const { queue_timeouts: _count, ...withoutCount } = record;
    writeRecord(store, item.key, { ...withoutCount, status: "in_review", review_url: url, updated_at: isoNow() }, item.etag, workDirectory);
    console.error(`submission ${record.id}: in review at ${url}`);
    return { opened: true };
  } finally {
    runCommand("git", ["checkout", "-q", "-f", "main"], { allowFailure: true });
    runCommand("git", ["clean", "-q", "-fd", "--", SUBMISSIONS_DIRECTORY_NAME], { allowFailure: true });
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

/** After this many passes in a row that failed on a timeout or the time budget, a submission is not tried again: a person looks at it. */
export const MAX_TIMEOUT_PASSES = 3;
const NEEDS_A_PERSON_NOTE = "The review queue could not open a pull request for this submission in 3 runs in a row (a command timed out or the time budget ran out). It is not tried again; a maintainer has to look at the workflow log.";
/** An error that is a command or budget running out of time (run, the S3 store, npm ci). */
const isTimeoutError = (error) => /did not finish in|time budget|ETIMEDOUT/.test(String(error?.message));

/**
 * Counts a pass of the queue that ended in a timeout (or, with `timedOut` false, clears the count). The count is `queue_timeouts` on the
 * submission record, which this script already writes (`in_review`, `rejected`); at MAX_TIMEOUT_PASSES the record also gets a `note`
 * that says a person has to look, and the status stays `pending`: the statuses of the design have no "needs a person", and `rejected`
 * would tell the publisher their plugin was refused. No new right is used.
 */
function recordTimeoutPass(store, item, timedOut, { workDirectory, dryRun }) {
  const before = item.record.queue_timeouts ?? 0;
  const count = timedOut ? before + 1 : 0;
  if (dryRun || count === before) return count;
  const { queue_timeouts: _dropped, ...rest } = item.record;
  const next = { ...rest, ...(count > 0 ? { queue_timeouts: count } : {}), ...(count >= MAX_TIMEOUT_PASSES ? { note: NEEDS_A_PERSON_NOTE } : {}), updated_at: isoNow() };
  try {
    writeRecord(store, item.key, next, item.etag, workDirectory);
  } catch (error) {
    console.error(`${printableId(item.record)}: could not write the failure count: ${error.message.split("\n")[0]}`);
  }
  return count;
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
export function moveQueueAlong(store, { workDirectory, dryRun = false, run: runCommand = run, now = new Date(), clock = Date.now, budgetMs = SUBMISSION_BUDGET_MS }) {
  let failures = 0;
  runCommand("git", ["fetch", "-q", "origin", "main"]);
  const items = readSubmissionRecords(store, workDirectory);
  // An object that cannot be used is marked and skipped, the others go on, and the run ends as failed so it is seen.
  for (const { key, why } of items.unreadable) {
    failures += 1;
    console.error(`${printableKey(key)}: skipped: ${why}`);
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=${printableKey(key)} cannot be used::${why}`);
  }
  for (const item of items) {
    const deadline = clock() + budgetMs;
    try {
      if (item.record.status === "pending" && (item.record.queue_timeouts ?? 0) >= MAX_TIMEOUT_PASSES) {
        // Stopped after MAX_TIMEOUT_PASSES timeouts in a row; its note says a person has to look. Said once per pass, not an error.
        const id = printableId(item.record);
        console.error(`submission ${id}: not tried again, it needs a person (it timed out ${item.record.queue_timeouts} runs in a row)`);
        if (process.env.GITHUB_ACTIONS === "true") console.log(`::warning title=submission ${id} needs a person::the review queue stopped trying after ${MAX_TIMEOUT_PASSES} timeouts in a row`);
      } else if (item.record.status === "pending") {
        const outcome = openReview(store, item, { workDirectory, dryRun, run: runCommand, remainingMs: () => deadline - clock(), now });
        if (outcome?.kind === "waiting") failures += reportWaiting(item.record, now);
        else if (outcome?.kind === "invalid") failures += 1;
        if (!outcome?.opened && item.record.queue_timeouts) recordTimeoutPass(store, item, false, { workDirectory, dryRun });
      } else if (item.record.status === "in_review") followReview(store, item, { workDirectory, dryRun, run: runCommand });
    } catch (error) {
      failures += 1;
      const id = printableId(item.record);
      if (item.record.status === "pending") {
        const count = recordTimeoutPass(store, item, isTimeoutError(error) || clock() >= deadline, { workDirectory, dryRun });
        if (count >= MAX_TIMEOUT_PASSES) console.error(`submission ${id}: ${count} timeouts in a row, marked as needing a person`);
      }
      const why = clock() >= deadline ? `the time budget of ${Math.round(budgetMs / 60_000)} minutes was used up (${error.message})` : error.message;
      console.error(`submission ${id}: skipped: ${why}`);
      if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=submission ${id} was skipped::${why.split("\n")[0].replace(/[\r\n%:]/g, " ")}`);
    }
  }
  return failures;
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
    failures = moveQueueAlong(store, { workDirectory, dryRun });
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
}
