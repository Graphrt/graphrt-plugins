import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { publishedBaseline } from "../lib/scan-compare.mjs";

const UPLOAD = "a".repeat(64);
const NOTES = (upload = UPLOAD, repack = "b".repeat(64)) => `- Marketplace submission: \`x\`\n- Original asset sha256: \`${upload}\`\n- Mirrored (canonical repack) sha256: \`${repack}\`\n`;
const ENTRY = { tag: "v1.0.0", tarball_sha256: UPLOAD, submission: "x" };
const NOTES_KEY = "publish/mirrors/community-acme-crm-v1.0.0.md";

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

test("the last published version is the registry's: its tarball_sha256 (the reviewed upload) is what the comparison has to be about, once the release has run", () => {
  withBucket({ [NOTES_KEY]: NOTES() }, (store, work) => {
    assert.deepEqual(publishedBaseline(store, "acme-crm", ENTRY, { plugins: {} }, work), { version: "1.0.0", uploadSha256: UPLOAD });
  });
});

test("no entry is a first submission; anything that does not add up is a reason, not a published version", () => {
  withBucket({ [NOTES_KEY]: NOTES() }, (store, work) => {
    assert.equal(publishedBaseline(store, "acme-crm", undefined, {}, work), null);
    const problem = (entry, state = {}) => publishedBaseline(store, "acme-crm", entry, state, work).problem;
    assert.match(problem({ tag: "v1.0.0" }), /no usable tag or archive sha256/);
    assert.match(problem({ tarball_sha256: UPLOAD }), /no usable tag/);
    assert.match(problem({ tag: "v1.0.0; rm -rf /", tarball_sha256: UPLOAD }), /no usable tag/);
    assert.match(problem(ENTRY, { plugins: { "acme-crm": { yanked: { "1.0.0": "bad" } } } }), /yanked/);
    assert.match(problem({ ...ENTRY, tarball_sha256: "c".repeat(64) }), /do not name the registry's archive sha256 exactly once/);
    assert.match(problem({ ...ENTRY, tag: "v1.1.0" }), /not released yet/);
  });
  withBucket({}, (store, work) => assert.match(publishedBaseline(store, "acme-crm", ENTRY, {}, work).problem, /not released yet/));
  // The line has to be there exactly once: with none the notes prove nothing, with two the first is no better than the second.
  const real = NOTES();
  for (const notes of [`${real}${real}`, `- Original asset sha256: \`${"b".repeat(64)}\`\n${real}`, "no sha256 in these notes", real.split("\n").filter((line) => !line.includes("Original")).join("\n")]) {
    withBucket({ [NOTES_KEY]: notes }, (store, work) => assert.match(publishedBaseline(store, "acme-crm", ENTRY, {}, work).problem, /exactly once/));
  }
});
