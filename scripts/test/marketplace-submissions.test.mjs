import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTarGz } from "../lib/tar-archive.mjs";
import { sha256Hex } from "../lib/plugin-package.mjs";
import { findCommunityEntryProblems, withPendingReviewStandIns } from "../lib/community-plugins.mjs";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { readSubmissionRecords, recordAfterReview, registryEntryForSubmission, reviewPullRequest, writeReviewSource } from "../lib/marketplace-submissions.mjs";

function upload(files, name = "acme-crm") {
  const entries = [{ path: name, type: "directory" }, ...files.map(([path, content, executable]) => ({ path: `${name}/${path}`, type: "file", content: Buffer.from(content), executable: Boolean(executable) }))];
  return createTarGz(entries, { mtimeSeconds: 1_700_000_000 });
}

function recordFor(bytes, overrides = {}) {
  return { id: "20261203-0123456789ab", account_id: "acct", publisher: "acme", name: "acme-crm", version: "1.0.0", size_bytes: bytes.length, sha256: sha256Hex(bytes), status: "pending", created_at: "x", updated_at: "x", ...overrides };
}

const manifest = JSON.stringify({ name: "acme-crm", version: "1.0.0", display_name: "Acme CRM", permissions: { network: true } });

function withScratch(action) {
  const directory = mkdtempSync(join(tmpdir(), "submissions-test-"));
  try {
    return action(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the review source is the upload's files without node_modules", () => {
  withScratch((root) => {
    const bytes = upload([["graphrt-plugin.json", manifest], ["plugin.mjs", "export {};\n"], ["bin/run.sh", "#!/bin/sh\n", true], ["node_modules/x/index.js", "1"]]);
    const written = writeReviewSource(bytes, recordFor(bytes), root);
    assert.deepEqual(written.files, ["bin/run.sh", "graphrt-plugin.json", "plugin.mjs"]);
    assert.equal(written.manifest.display_name, "Acme CRM");
    assert.ok(existsSync(join(root, "submissions", "acme-crm", "1.0.0", "plugin.mjs")));
    assert.ok(!existsSync(join(root, "submissions", "acme-crm", "1.0.0", "node_modules")));
    // Windows keeps no executable bit.
    if (process.platform !== "win32") assert.equal(statSync(join(root, "submissions", "acme-crm", "1.0.0", "bin", "run.sh")).mode & 0o111, 0o111);
  });
});

test("an upload that is not what the submission says is refused with a reason", () => {
  withScratch((root) => {
    const bytes = upload([["graphrt-plugin.json", manifest]]);
    assert.throws(() => writeReviewSource(bytes, recordFor(bytes, { sha256: "0".repeat(64) }), root), /sha256/);
    assert.throws(() => writeReviewSource(bytes, recordFor(bytes, { size_bytes: 1 }), root), /bytes/);
    assert.throws(() => writeReviewSource(bytes, recordFor(bytes, { version: "2.0.0" }), root), /manifest is acme-crm 1\.0\.0/);
    const other = upload([["graphrt-plugin.json", manifest]], "other");
    assert.throws(() => writeReviewSource(other, recordFor(other), root), /one top-level directory/);
    const empty = upload([["plugin.mjs", "x"]]);
    assert.throws(() => writeReviewSource(empty, recordFor(empty), root), /no `acme-crm\/graphrt-plugin\.json`/);
  });
});

test("the registry entry is valid once the reviewer fills the review fields", () => {
  const bytes = upload([["graphrt-plugin.json", manifest]]);
  const entry = registryEntryForSubmission(recordFor(bytes), { display_name: "Acme Inc.", status: "pending" }, JSON.parse(manifest));
  assert.match(findCommunityEntryProblems("acme-crm", entry, []).join("\n"), /not reviewed yet/);
  assert.deepEqual(findCommunityEntryProblems("acme-crm", withPendingReviewStandIns(entry), []), []);
  assert.equal(entry.tag, "v1.0.0");
  assert.equal(entry.display_name, "Acme CRM");
});

test("the pull request says when it is a publisher's first review", () => {
  const bytes = upload([["graphrt-plugin.json", manifest]]);
  const written = { files: ["graphrt-plugin.json"], sourceBytes: 10, manifest: JSON.parse(manifest) };
  const first = reviewPullRequest(recordFor(bytes), { display_name: "Acme Inc.", status: "pending" }, written);
  assert.match(first.title, /^community\(acme-crm\): 1\.0\.0 from acme/);
  assert.match(first.body, /First submission of this publisher/);
  assert.match(reviewPullRequest(recordFor(bytes), { display_name: "Acme Inc.", status: "approved" }, written).body, /was approved before/);
});

test("a merged review approves, a closed one rejects with the reviewer's last comment", () => {
  const record = { id: "x", status: "in_review" };
  const now = new Date("2026-12-03T00:00:00Z");
  assert.equal(recordAfterReview(record, { state: "OPEN" }, now), null);
  assert.equal(recordAfterReview(record, { state: "MERGED" }, now).status, "approved");
  const rejected = recordAfterReview(record, { state: "CLOSED", lastComment: "Please remove the telemetry call." }, now);
  assert.deepEqual([rejected.status, rejected.note], ["rejected", "Please remove the telemetry call."]);
});

test("records are read from the quarantine prefix", () => {
  withScratch((root) => {
    const store = createDirectoryStore(join(root, "bucket"));
    const path = join(root, "r.json");
    writeFileSync(path, JSON.stringify({ id: "a", status: "pending" }));
    store.put("publish/submissions/a.json", path);
    store.put("publish/submissions/a.tar.gz", path);
    const records = readSubmissionRecords(store, join(root, "work"));
    assert.deepEqual(records.map((item) => [item.key, item.record.status]), [["publish/submissions/a.json", "pending"]]);
  });
});
