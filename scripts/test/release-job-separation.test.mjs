// The release workflow keeps plugin code away from the credentials (docs/plans/release-job-separation.md).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { REPO_ROOT } from "../plugins.mjs";

const workflowText = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
const jobsStart = workflowText.indexOf("\njobs:\n");

/** The text of each job under `jobs:` (a job starts at a two-space key). */
function readJobs() {
  const jobsText = workflowText.slice(jobsStart + "\njobs:\n".length);
  const parts = jobsText.split(/^ {2}(?=[a-z][a-z0-9-]*:\s*$)/m).filter((part) => /^[a-z][a-z0-9-]*:/.test(part));
  return Object.fromEntries(parts.map((part) => [part.slice(0, part.indexOf(":")), part]));
}

const jobs = readJobs();
// Comments explain, they do not run: only the executable text counts.
const code = (text) => text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

test("the release workflow has the four jobs, chained plan -> verify -> build -> publish", () => {
  assert.deepEqual(Object.keys(jobs), ["plan", "verify", "build", "publish"]);
  assert.match(jobs.verify, /^ {4}needs: plan$/m);
  assert.match(jobs.build, /^ {4}needs: \[plan, verify\]$/m);
  assert.match(jobs.publish, /^ {4}needs: \[plan, build\]$/m);
});

test("no job but publish has a secret, OIDC, an environment, a write permission or AWS credentials", () => {
  for (const jobId of ["plan", "verify", "build"]) {
    const text = code(jobs[jobId]);
    assert.doesNotMatch(text, /secrets\./, `${jobId}: no secret`);
    assert.doesNotMatch(text, /id-token/, `${jobId}: no OIDC`);
    assert.doesNotMatch(text, /^ {4}environment:/m, `${jobId}: no environment`);
    assert.doesNotMatch(text, /aws-actions|configure-aws-credentials|AWS_/, `${jobId}: no AWS credentials`);
    assert.doesNotMatch(text, /: write\b/, `${jobId}: no write permission`);
    assert.match(text, /^ {4}permissions:\n {6}contents: read$/m, `${jobId}: read-only token`);
    assert.doesNotMatch(text, /GRAPHRT_CATALOG_SIGNING_KEY|MARKETPLACE_PUBLISH/, `${jobId}: nothing of the publishing configuration`);
    for (const checkout of text.match(/uses: actions\/checkout@[\s\S]*?\n\n/g) ?? []) assert.match(checkout, /persist-credentials: false/, `${jobId}: the checkout keeps no token in .git`);
  }
  assert.doesNotMatch(code(workflowText.slice(0, jobsStart)), /id-token|: write\b/, "the workflow-wide permissions are read-only");
  assert.equal(workflowText.match(/secrets\.GRAPHRT_CATALOG_SIGNING_KEY/g).length, workflowText.slice(workflowText.indexOf("  publish:\n")).match(/secrets\.GRAPHRT_CATALOG_SIGNING_KEY/g).length, "the signing key appears only in publish");
  assert.match(jobs.publish, /^ {4}environment: catalog-release$/m);
  assert.match(jobs.publish, /uses: actions\/checkout@[^\n]*\n\s+with:\n\s+fetch-depth: 0\n(\s+#[^\n]*\n)?\s+persist-credentials: false/, "publish: the checkout keeps no token in .git/config either");
});

test("the plugin code runs only in verify (tests) and build (packing without install scripts), never in publish", () => {
  assert.match(jobs.verify, /scripts\/install-plugin-dependencies\.sh/);
  assert.match(jobs.verify, /publish-plugins\.mjs --test-only/);
  assert.match(jobs.build, /publish-plugins\.mjs --pack-only --tested/);
  const publish = code(jobs.publish);
  for (const forbidden of [/install-plugin-dependencies/, /\bnpm (ci|install|test|run|exec|i)\b/, /\bnpx\b/, /node --test/, /check:release/, /--test-only/, /--pack-only/, /sync-shared/]) {
    assert.doesNotMatch(publish, forbidden, `publish must not run ${forbidden}`);
  }
  assert.match(publish, /publish_args\+=\(--from-packed dist --packed-sha256 "\$PACKED_SHA256"\)/);
  assert.match(publish, /PACKED_SHA256: \$\{\{ needs\.build\.outputs\.packed_sha256 \}\}/, "the sha256 comes from the build job's output, not from the artifact");
  assert.match(publish, /name: plugin-packed\n\s+path: dist/);
});

test("plan reads versions as data and runs no plugin code", () => {
  const plan = code(jobs.plan);
  assert.doesNotMatch(plan, /npm |install-plugin-dependencies|publish-plugins|--test/);
  for (const script of plan.match(/node scripts\/[\w.-]+/g)) assert.match(script, /find-unreleased|read-skill-version|read-manifest-version/);
});

test("publish does not run when verify or build failed, and the weekly run needs neither", () => {
  assert.match(jobs.publish, /needs\.build\.result == 'success' \|\| needs\.build\.result == 'skipped'/);
  assert.match(jobs.publish, /needs\.plan\.outputs\.mode != 'nothing'/);
  assert.match(jobs.verify, /if: needs\.plan\.outputs\.mode == 'release'/);
  assert.match(jobs.build, /if: needs\.plan\.outputs\.mode == 'release'/);
  assert.match(jobs.plan, /mode=refresh/);
});
