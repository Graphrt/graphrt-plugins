import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";

const read = (name) => readFileSync(join(REPO_ROOT, ".github", "workflows", name), "utf8");

test("auto-yank-verify runs the base's code: it checks out the base, never the pull request's head, and reads the pull request only as data", () => {
  const text = read("auto-yank-verify.yml");
  assert.match(text, /^  pull_request:/m);
  assert.ok(!/^\s*pull_request_target:/m.test(text), "the repository does not use pull_request_target");
  assert.match(text, /merge_group:/);
  const checkouts = [...text.matchAll(/uses: actions\/checkout@[^\n]*\n\s+with:\n((?:\s+[^\n]+\n)+)/g)];
  assert.equal(checkouts.length, 1);
  assert.match(checkouts[0][1], /ref: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}/);
  assert.match(checkouts[0][1], /persist-credentials: false/);
  // The head's sha is used only to name a file to read through the API, never to check out or to run.
  const runLines = text.split("\n").filter((line) => /^\s+(run:|node |git )/.test(line));
  assert.ok(!runLines.some((line) => /git (checkout|fetch|merge|pull)/.test(line)), "no git checkout of the head");
  assert.ok(!/ref:\s*\$\{\{[^}]*head/.test(text), "no checkout ref from the head");
  assert.match(text, /permissions:\n\s+contents: read\n\s+pull-requests: read/, "read only");
  assert.ok(!/secrets\./.test(text), "no secret");
  // Nothing from the pull request is put into a shell command line: it goes through env.
  const runBlocks = text.split(/\n\s+run: /).slice(1).join("\n");
  assert.ok(!/\$\{\{\s*github\.event\.(pull_request|merge_group)/.test(runBlocks), "github.event values are passed with env, not interpolated into a script");
});

test("the shadow workflow has no secret, no App, no AWS, opens no pull request, and gives the workflow's own token no more than issues", () => {
  const text = read("marketplace-yank.yml");
  assert.ok(!/secrets\./.test(text));
  assert.ok(!/create-github-app-token|aws-actions|id-token/.test(text));
  assert.ok(!/gh pr (create|merge)|pull-requests: write|contents: write/.test(text));
  assert.match(text, /issues: write # the alert issue/);
  assert.match(text, /cron: "\*\/10 \* \* \* \*"/);
  assert.match(text, /pull_request:\n\s+paths:/, "the pull request run is limited to this path's own files");
  assert.match(text, /if \[ "\$EVENT_NAME" = "pull_request" \]; then flags="--no-issue"/);
  assert.match(text, /group: marketplace-yank\n\s+cancel-in-progress: false/);
  const pinned = [...text.matchAll(/uses: ([^\s@]+)@([^\s]+)/g)];
  assert.ok(pinned.length >= 4 && pinned.every(([, , ref]) => /^[0-9a-f]{40}$/.test(ref)), "every action is pinned to a commit");
});

test("the pull request that introduces the check is not failed by a script the base does not have yet, and nothing else is let through that way", () => {
  const text = read("auto-yank-verify.yml");
  const at = text.indexOf("if [ ! -f scripts/check-auto-yank.mjs ]");
  assert.ok(at > text.indexOf("grep -qx 'marketplace-auto-yanks.json'"), "after the pull request is known to touch the file");
  const block = text.slice(at, text.indexOf("fi\n", at) + 3);
  assert.match(block, /touches=false/);
  assert.match(block, /::notice/);
});
