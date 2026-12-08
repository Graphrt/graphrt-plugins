import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { publishedBaseline } from "../lib/scan-compare.mjs";
import { sha256Hex } from "../lib/plugin-package.mjs";

const UPLOAD = "a".repeat(64);
const REPACK = Buffer.from("the canonical repack");
const REPACK_SHA = sha256Hex(REPACK);
const NOTES = (upload = UPLOAD, repack = REPACK_SHA) => `- Marketplace submission: \`x\`\n- Original asset sha256: \`${upload}\`\n- Mirrored (canonical repack) sha256: \`${repack}\`\n`;
const ENTRY = { tag: "v1.0.0", tarball_sha256: UPLOAD, submission: "x" };

function withBucket(files, action) {
  const root = mkdtempSync(join(tmpdir(), "published-"));
  try {
    for (const [key, content] of Object.entries(files)) {
      const path = join(root, "bucket", "v1", key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
    const work = join(root, "work");
    mkdirSync(work);
    return action(createDirectoryStore(join(root, "bucket")), work);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const published = (extra = {}) => ({
  "blobs/tarballs/acme-crm-1.0.0.tar.gz": REPACK,
  "publish/mirrors/community-acme-crm-v1.0.0.md": NOTES(),
  ...extra,
});

test("the published version is proved from the registry, the mirrored tarball and its notes: the repack's sha256 is the one to compare, the upload's is not", () => {
  withBucket(published(), (store, work) => {
    assert.deepEqual(publishedBaseline(store, "acme-crm", ENTRY, { plugins: {} }, work), { version: "1.0.0", uploadSha256: UPLOAD, publishedSha256: REPACK_SHA });
    assert.notEqual(REPACK_SHA, UPLOAD);
  });
});

test("no entry is a first submission; anything that does not add up is a reason, not a published version", () => {
  withBucket(published(), (store, work) => {
    assert.equal(publishedBaseline(store, "acme-crm", undefined, {}, work), null);
    const problem = (entry, state = {}) => publishedBaseline(store, "acme-crm", entry, state, work).problem;
    assert.match(problem({ tag: "v1.0.0" }), /no usable tag or archive sha256/);
    assert.match(problem({ tarball_sha256: UPLOAD }), /no usable tag/);
    assert.match(problem({ tag: "v1.0.0; rm -rf /", tarball_sha256: UPLOAD }), /no usable tag/);
    assert.match(problem(ENTRY, { plugins: { "acme-crm": { yanked: { "1.0.0": "bad" } } } }), /yanked/);
    assert.match(problem({ ...ENTRY, tarball_sha256: "b".repeat(64) }), /do not name the registry's archive sha256/);
    assert.match(problem({ ...ENTRY, tag: "v1.1.0" }), /not published yet/);
  });
  withBucket({ "blobs/tarballs/acme-crm-1.0.0.tar.gz": REPACK }, (store, work) => assert.match(publishedBaseline(store, "acme-crm", ENTRY, {}, work).problem, /not published yet/));
  withBucket({ "publish/mirrors/community-acme-crm-v1.0.0.md": NOTES() }, (store, work) => assert.match(publishedBaseline(store, "acme-crm", ENTRY, {}, work).problem, /not published yet/));
  withBucket(published({ "blobs/tarballs/acme-crm-1.0.0.tar.gz": Buffer.from("another file") }), (store, work) => assert.match(publishedBaseline(store, "acme-crm", ENTRY, {}, work).problem, /not the one the mirror notes record/));
  withBucket(published({ "publish/mirrors/community-acme-crm-v1.0.0.md": "no sha256 in these notes" }), (store, work) => assert.match(publishedBaseline(store, "acme-crm", ENTRY, {}, work).problem, /do not name/));
  // Exactly one of each line: a second line, even the same one, or a forged one before the real one, is no proof.
  const real = NOTES();
  for (const notes of [`${real}${real}`, `- Original asset sha256: \`${"b".repeat(64)}\`\n${real}`, `${NOTES(UPLOAD, "c".repeat(64))}- Mirrored (canonical repack) sha256: \`${REPACK_SHA}\`\n`, real.split("\n").filter((line) => !line.includes("Mirrored")).join("\n")]) {
    withBucket(published({ "publish/mirrors/community-acme-crm-v1.0.0.md": notes }), (store, work) => assert.match(publishedBaseline(store, "acme-crm", ENTRY, {}, work).problem, /exactly once|do not name/));
  }
});
