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
import { baselineOf, readComparison } from "./lib/scan-compare.mjs";
import { evaluateScanGate } from "./lib/scan-gate.mjs";
import { VERSION_BUMP_LABEL, VERSION_BUMP_LABEL_DESCRIPTION, renderScanReport } from "./lib/scan-report.mjs";
import {
  PUBLISHER_RECORDS_PREFIX, readPublisherRecord, readSubmissionRecords, recordAfterReview, registryEntryForSubmission, reviewPullRequest,
  writeRecord, writeReviewSource,
} from "./lib/marketplace-submissions.mjs";

function run(command, argumentList, { allowFailure = false } = {}) {
  const result = spawnSync(command, argumentList, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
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
export function openReview(store, item, { workDirectory, dryRun, run: runCommand = run }) {
  const { record } = item;
  // The gate: a submission without a readable scan record for the sha256 of its archive, with an archive that does not have
  // that sha256, or whose scan rejected it, is not opened. It stays `pending` (a record that arrives later opens it on a later
  // run); a rejection was already made by the marketplace. A scan that did not finish is opened for a person, with a banner.
  const gate = evaluateScanGate(store, record, workDirectory);
  if (!gate.ok) {
    console.error(`submission ${record.id}: not opened: ${gate.problem}`);
    if (!gate.rejected && process.env.GITHUB_ACTIONS === "true") console.log(`::warning title=submission ${record.id} waits for a scan::${gate.problem}`);
    return;
  }
  const publisher = readPublisherRecord(store, record.publisher, workDirectory)?.record;
  if (!publisher) return rejectSubmission(store, item, `the publisher \`${record.publisher}\` is not registered`, workDirectory, dryRun);
  const branch = `submission/${record.id}`;
  runCommand("git", ["checkout", "-q", "-B", branch, "origin/main"]);
  try {
    let written;
    try {
      written = writeReviewSource(gate.uploadBytes, record, REPO_ROOT);
    } catch (error) {
      return rejectSubmission(store, item, error.message, workDirectory, dryRun);
    }
    const registryPath = join(REPO_ROOT, COMMUNITY_PLUGINS_FILE_NAME);
    const registry = JSON.parse(readFileSync(registryPath, "utf8"));
    // The last published version of this plugin is the entry as it is on main, before this submission replaces it.
    const baseline = baselineOf(registry[record.name]);
    const scanReport = renderScanReport({
      record: gate.record, incomplete: gate.incomplete, baseline, comparison: baseline ? readComparison(gate.record, baseline.sha256) : null,
    });
    registry[record.name] = registryEntryForSubmission(record, publisher, written.manifest);
    const sorted = Object.fromEntries(Object.keys(registry).sort().map((name) => [name, registry[name]]));
    writeFileSync(registryPath, `${JSON.stringify(sorted, null, 2)}\n`);
    runCommand("git", ["add", "--", COMMUNITY_PLUGINS_FILE_NAME, join(SUBMISSIONS_DIRECTORY_NAME, record.name, record.version)]);
    // The same rebuild the release runs: a source that cannot be built is refused now, not after the review.
    try {
      rebuildSubmittedPlugin({ pluginName: record.name, sourceDirectory: written.directory, workDirectory });
    } catch (error) {
      return rejectSubmission(store, item, `it cannot be built from its source: ${error.message}`, workDirectory, dryRun);
    }
    const pullRequest = reviewPullRequest(record, publisher, written, scanReport.markdown);
    if (dryRun) {
      console.error(`submission ${record.id}: would open "${pullRequest.title}"`);
      return;
    }
    runCommand("git", ["-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit", "-q", "-m", pullRequest.title, "-m", `Marketplace submission ${record.id}; upload sha256 ${record.sha256}.`]);
    runCommand("git", ["push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`]);
    const existing = runCommand("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "url", "--jq", ".[0].url"]).stdout.trim();
    const bodyPath = join(workDirectory, `${record.id}-body.md`);
    writeFileSync(bodyPath, pullRequest.body);
    const url = existing || runCommand("gh", ["pr", "create", "--draft", "--base", "main", "--head", branch, "--title", pullRequest.title, "--body-file", bodyPath]).stdout.trim();
    if (scanReport.labels.includes(VERSION_BUMP_LABEL)) labelPullRequest(url, VERSION_BUMP_LABEL, VERSION_BUMP_LABEL_DESCRIPTION, runCommand);
    writeRecord(store, item.key, { ...record, status: "in_review", review_url: url, updated_at: isoNow() }, item.etag, workDirectory);
    console.error(`submission ${record.id}: in review at ${url}`);
  } finally {
    runCommand("git", ["checkout", "-q", "-f", "main"], { allowFailure: true });
    runCommand("git", ["clean", "-q", "-fd", "--", SUBMISSIONS_DIRECTORY_NAME], { allowFailure: true });
  }
}

/** Follows the review pull request of one `in_review` submission. */
function followReview(store, item, { workDirectory, dryRun }) {
  const { record } = item;
  if (!record.review_url) return;
  const view = run("gh", ["pr", "view", record.review_url, "--json", "state,comments"], { allowFailure: true });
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

/**
 * One pass of the queue, as the workflow runs it every 15 minutes: every `pending` submission goes through
 * `openReview` (whose first step is the scan gate), every `in_review` one through `followReview`.
 *
 * @returns The number of submissions that failed (number)
 */
export function moveQueueAlong(store, { workDirectory, dryRun = false, run: runCommand = run }) {
  let failures = 0;
  runCommand("git", ["fetch", "-q", "origin", "main"]);
  for (const item of readSubmissionRecords(store, workDirectory)) {
    try {
      if (item.record.status === "pending") openReview(store, item, { workDirectory, dryRun, run: runCommand });
      else if (item.record.status === "in_review") followReview(store, item, { workDirectory, dryRun });
    } catch (error) {
      failures += 1;
      console.error(`submission ${item.record.id}: ${error.message}`);
      if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=submission ${item.record.id}::${error.message.split("\n")[0].replace(/[\r\n%]/g, " ")}`);
    }
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes("--dry-run");
  const store = createS3Store(process.env[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET);
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-submissions-"));
  let failures = 0;
  try {
    failures = moveQueueAlong(store, { workDirectory, dryRun });
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
}
