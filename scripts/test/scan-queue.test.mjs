/**
 * The gate protects only if the queue that runs every 15 minutes (.github/workflows/marketplace-submissions.yml runs
 * `node scripts/marketplace-submissions.mjs`, whose main calls `moveQueueAlong` -> `openReview` -> `evaluateScanGate`)
 * stops where the gate says no. These tests run that path with a recording stand-in for git and gh.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { sha256Hex } from "../lib/plugin-package.mjs";
import { createTarGz } from "../lib/tar-archive.mjs";
import { moveQueueAlong } from "../marketplace-submissions.mjs";
import { SUBMISSION_ID, file, finding, scanRecord } from "./support/scan-records.mjs";

const archive = createTarGz([{ path: "acme-crm", type: "directory" }, { path: "acme-crm/graphrt-plugin.json", type: "file", content: Buffer.from("{}") }], { mtimeSeconds: 1_700_000_000 });
const SHA = sha256Hex(archive);

function queue({ upload = archive, record, scanKey = `publish/scans/${SHA}.json`, scan, createdAt = "2026-12-08T00:00:00Z", now = new Date("2026-12-08T01:00:00Z") } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scan-queue-"));
  const put = (key, content) => {
    const path = join(root, "bucket", "v1", key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  put(`publish/submissions/${SUBMISSION_ID}.json`, JSON.stringify({
    id: SUBMISSION_ID, account_id: "a", publisher: "acme", name: "acme-crm", version: "1.0.0", size_bytes: archive.length, sha256: SHA, status: "pending",
    created_at: createdAt, updated_at: createdAt, upload_key: `publish/uploads/${SUBMISSION_ID}.tar.gz`,
    scan: scan === undefined ? { record_key: scanKey } : scan,
  }));
  put("publish/publishers/acme.json", JSON.stringify({ slug: "acme", display_name: "Acme", account_id: "a", status: "approved" }));
  if (upload) put(`publish/uploads/${SUBMISSION_ID}.tar.gz`, upload);
  if (record) put(scanKey, typeof record === "string" ? record : JSON.stringify(record));
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args.slice(0, 2)].join(" "));
    // The first step of an opened review is a checkout: stop there, the test only asks whether the queue got that far.
    if (command === "git" && args[0] === "checkout") throw new Error("stop here");
    return { status: 0, stdout: "", stderr: "" };
  };
  const work = join(root, "work");
  mkdirSync(work);
  const store = createDirectoryStore(join(root, "bucket"));
  const failures = moveQueueAlong(store, { workDirectory: work, run, now });
  const status = JSON.parse(readFileSync(join(root, "bucket", "v1", `publish/submissions/${SUBMISSION_ID}.json`), "utf8")).status;
  rmSync(root, { recursive: true, force: true });
  return { calls, failures, status };
}

const good = () => scanRecord({ sha256: SHA, files: [file("graphrt-plugin.json")] });
const reachedReview = (result) => result.calls.some((call) => call.startsWith("git checkout"));

test("control: a complete record lets the queue start the review (it reaches git checkout)", () => {
  const result = queue({ record: good() });
  assert.equal(reachedReview(result), true);
  assert.equal(result.failures, 1, "the stand-in stops it there");
});

test("an incomplete scan still reaches the review, for a person", () => {
  assert.equal(reachedReview(queue({ record: { ...good(), failure: "timeout" } })), true);
});

test("the queue stops at the gate: no scan record, nothing is checked out, pushed or opened, and the submission stays pending", () => {
  const result = queue({ record: null });
  assert.deepEqual(result.calls, ["git fetch -q"]);
  assert.equal(result.failures, 0, "a young submission waiting for its scan is a warning, not a failure");
  assert.equal(result.status, "pending");
});

test("a provisional decision (no record named, record_key empty) waits like a missing record: nothing is opened, and it is visible once it is old", () => {
  for (const scan of [{ record_key: "", provisional: true }, null, {}]) {
    const young = queue({ record: good(), scan });
    assert.deepEqual(young.calls, ["git fetch -q"]);
    assert.equal(young.failures, 0);
    assert.equal(young.status, "pending");
    const old = queue({ record: good(), scan, createdAt: "2026-12-06T00:00:00Z" });
    assert.deepEqual(old.calls, ["git fetch -q"]);
    assert.equal(old.failures, 1, "a submission that waited more than 24 hours fails the run, so it is seen");
  }
  assert.equal(queue({ record: null, createdAt: "not a time" }).failures, 1, "an age that cannot be read counts as old");
});

test("the queue stops at the gate: archive with another sha256 than the record", () => {
  const swapped = createTarGz([{ path: "acme-crm", type: "directory" }, { path: "acme-crm/evil.mjs", type: "file", content: Buffer.from("x") }], { mtimeSeconds: 1_700_000_000 });
  const result = queue({ upload: swapped, record: good() });
  assert.deepEqual(result.calls, ["git fetch -q"]);
  assert.equal(result.status, "pending");
});

test("the queue stops at the gate: no archive, a record that cannot be read, a record that is not JSON, a record named elsewhere (each is a failure of the run)", () => {
  for (const options of [{ upload: null, record: good() }, { record: { ...good(), schema: "other" } }, { record: "{not json" }, { record: good(), scan: { record_key: "publish/scans/other.json" } }]) {
    const result = queue(options);
    assert.deepEqual(result.calls, ["git fetch -q"]);
    assert.equal(result.failures, 1);
    assert.equal(result.status, "pending");
  }
});

test("the queue stops at the gate: a block verdict", () => {
  const blocked = scanRecord({ sha256: SHA, files: [file("a.mjs")], findings: [finding("secret.aws", "block", "a.mjs", 1)] });
  const result = queue({ record: blocked });
  assert.deepEqual(result.calls, ["git fetch -q"]);
  assert.equal(result.status, "pending");
});
