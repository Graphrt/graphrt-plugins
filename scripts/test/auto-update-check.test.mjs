import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { run } from "../check-auto-update.mjs";
import { AUTO_UPDATE_LIMITS } from "../lib/auto-update-constants.mjs";
import { addedUpdateKeys, autoUpdateFileProblems, updatesUsedLast24h, verifyAutoUpdateChange } from "../lib/auto-update-check.mjs";
import { autoUpdateReason } from "../lib/auto-update.mjs";
import { REPO_ROOT } from "../plugins.mjs";

const FILE = "community-auto-updates.json";
const NOW = Date.parse("2026-12-08T12:00:00Z");
const CREATED = "2026-12-08T11:00:00Z";
const HUMAN_SHA = "b".repeat(64);
const PLUGIN = "acme-crm";

const registry = (overrides = {}) => ({
  [PLUGIN]: { submission: "20261203-0123456789ab", publisher_slug: "acme", tag: "v1.0.0", tarball_sha256: HUMAN_SHA, publisher: "Acme", display_name: "Acme CRM", status: "beta", status_reason: "x", tos_risk: "low", reviewed_by: "m", reviewed_at: "2026-11-20", ...overrides },
  other: { submission: "20261203-0123456789ac", publisher_slug: "other-inc", tag: "v2.0.0", tarball_sha256: "c".repeat(64), publisher: "Other", display_name: "Other", status: "beta", status_reason: "x", tos_risk: "low", reviewed_by: "m", reviewed_at: "2026-11-20" },
});

function entry(version = "1.0.1", overrides = {}) {
  const upload = "a".repeat(64);
  return { submission: "20261208-0123456789cd", upload_sha256: upload, base_version: "1.0.0", base_upload_sha256: HUMAN_SHA, publisher_slug: "acme", scan_sha256: upload, valid_until: "2026-12-14T11:00:00Z", reason: autoUpdateReason({ plugin: PLUGIN, version, baseVersion: "1.0.0", uploadSha256: upload }), ...overrides };
}
const file = (updates) => ({ schema: 1, updates });
const EMPTY = file({});

/** A checkout of the base: the reviewed source of 1.0.0 exists. */
function withRoot(action) {
  const root = mkdtempSync(join(tmpdir(), "auto-update-check-"));
  mkdirSync(join(root, "submissions", PLUGIN, "1.0.0"), { recursive: true });
  writeFileSync(join(root, "submissions", PLUGIN, "1.0.0", "graphrt-plugin.json"), "{}");
  try {
    return action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function verify(root, { base = EMPTY, head, reg = registry(), state = { plugins: {} }, history = [], approved = false, now = NOW, created = Date.parse(CREATED) }) {
  return verifyAutoUpdateChange({ baseFile: base, newFile: head, registry: reg, state, root, officialNames: new Set(), history, now, createdAtMs: created, maintainerApproved: approved });
}

test("a pull request that adds one valid entry to the file passes; the same entry with anything wrong is refused", () => withRoot((root) => {
  const good = file({ [PLUGIN]: { "1.0.1": entry() } });
  assert.deepEqual(verify(root, { head: good }), []);
  const refused = {
    "a base that is not the registry's version": verify(root, { head: good, reg: registry({ tag: "v1.1.0" }) }),
    "another upload pinned": verify(root, { head: good, reg: registry({ tarball_sha256: "d".repeat(64) }) }),
    "another publisher": verify(root, { head: good, reg: registry({ publisher_slug: "evil" }) }),
    "a base that is yanked": verify(root, { head: good, state: { plugins: { [PLUGIN]: { yanked: { "1.0.0": "broken" } } } } }),
    "a malware yank of the publisher's other plugin": verify(root, { head: good, reg: { ...registry(), sibling: { ...registry()[PLUGIN], tag: "v1.0.0" } }, state: { plugins: { sibling: { yanked: { "1.0.0": "security:malware: osv MAL-1 in x@1" } } } } }),
    "a plugin that is not in the registry": verify(root, { head: file({ unknown: { "1.0.1": entry() } }) }),
    "a first-party name": verify(root, { head: good }).concat(verifyAutoUpdateChange({ baseFile: EMPTY, newFile: good, registry: registry(), state: { plugins: {} }, root, officialNames: new Set([PLUGIN]), history: [], now: NOW, createdAtMs: Date.parse(CREATED), maintainerApproved: false })),
    "a version that jumps": verify(root, { head: file({ [PLUGIN]: { "9.0.0": entry("9.0.0") } }) }),
    "a pre-release": verify(root, { head: file({ [PLUGIN]: { "1.0.1-beta.1": entry("1.0.1-beta.1") } }) }),
    "a version that is not greater": verify(root, { head: file({ [PLUGIN]: { "1.0.0": entry("1.0.0") } }) }),
    "a reason that is not the template's": verify(root, { head: file({ [PLUGIN]: { "1.0.1": entry("1.0.1", { reason: "all good" }) } }) }),
    "an entry with an extra field": verify(root, { head: file({ [PLUGIN]: { "1.0.1": { ...entry(), extra: 1 } } }) }),
    "a valid_until too far": verify(root, { head: file({ [PLUGIN]: { "1.0.1": entry("1.0.1", { valid_until: "2026-12-30T11:00:00Z" }) } }) }),
    "a valid_until in the past": verify(root, { head: file({ [PLUGIN]: { "1.0.1": entry("1.0.1", { valid_until: "2026-12-08T10:00:00Z" }) } }) }),
    "no reviewed source": verify(root, { head: file({ [PLUGIN]: { "1.0.1": entry("1.0.1", { base_version: "0.9.0" }) } }) }),
    "a file that is missing at the base": verify(root, { base: null, head: good }),
    "a head that is not an object": verify(root, { head: null }),
    "a head that is unreadable": verify(root, { head: { unreadable: true } }),
  };
  for (const [name, problems] of Object.entries(refused)) assert.ok(problems.length > 0, name);
}));

test("the file only grows: a removed or changed entry is refused unless a person with write access approved the head commit", () => withRoot((root) => {
  const base = file({ [PLUGIN]: { "1.0.1": entry() } });
  const removed = EMPTY;
  const changed = file({ [PLUGIN]: { "1.0.1": entry("1.0.1", { valid_until: "2026-12-20T11:00:00Z" }) } });
  const reordered = JSON.parse(JSON.stringify(base));
  assert.ok(verify(root, { base, head: removed }).some((problem) => /removed or changed/.test(problem)));
  assert.ok(verify(root, { base, head: changed }).some((problem) => /removed or changed/.test(problem)));
  assert.deepEqual(verify(root, { base, head: removed, approved: true }), []);
  assert.deepEqual(verify(root, { base, head: reordered }), [], "the same file is not a change");
  assert.ok(verify(root, { base, head: file({ [PLUGIN]: { "1.0.1": entry(), "1.0.2": entry("1.0.2") } }), history: [] }).every((problem) => !/removed/.test(problem)));
}));

test("the limits come from the history of the last 24 hours and from the file", () => withRoot((root) => {
  const hour = 3600_000;
  const head = file({ [PLUGIN]: { "1.0.1": entry() } });
  assert.ok(verify(root, { head, history: [{ plugin: PLUGIN, publisher: "acme", at: NOW - hour }] }).some((problem) => /plugin/.test(problem)), "one per plugin per day");
  assert.deepEqual(verify(root, { head, history: [{ plugin: PLUGIN, publisher: "acme", at: NOW - 30 * hour }] }), []);
  assert.ok(verify(root, { head, history: Array.from({ length: 3 }, (_, index) => ({ plugin: `p${index}`, publisher: "acme", at: NOW - hour })) }).length > 0, "three per publisher");
  assert.ok(verify(root, { head, history: Array.from({ length: 10 }, (_, index) => ({ plugin: `p${index}`, publisher: `q${index}`, at: NOW - hour })) }).length > 0, "ten in total");
  // Five automatic updates on the same base already: a person has to review one.
  const base = file({ [PLUGIN]: Object.fromEntries([1, 2, 3, 4, 5].map((patch) => [`1.0.${patch}`, entry(`1.0.${patch}`)])) });
  const sixth = file({ [PLUGIN]: { ...base.updates[PLUGIN], "1.0.6": entry("1.0.6") } });
  assert.ok(verify(root, { base, head: sixth }).some((problem) => /in a row/.test(problem)));
}));

test("the file itself: a rename, a move, a removal, a copy, a mode change and any other file in the pull request are refused", () => {
  const status = (value, extra = {}) => [{ filename: FILE, status: value, ...extra }];
  assert.deepEqual(autoUpdateFileProblems({ changes: status("modified"), baseMode: "100644", newMode: "100644" }), []);
  assert.deepEqual(autoUpdateFileProblems({ changes: status("added"), baseMode: null, newMode: "100644" }), []);
  for (const [name, input] of Object.entries({
    "renamed away": { changes: [{ filename: "elsewhere.json", previous_filename: FILE, status: "renamed" }], baseMode: "100644", newMode: null },
    "renamed over": { changes: status("renamed", { previous_filename: "x.json" }), baseMode: "100644", newMode: "100644" },
    "removed": { changes: status("removed"), baseMode: "100644", newMode: null },
    "copied": { changes: status("copied", { previous_filename: "x.json" }), baseMode: "100644", newMode: "100644" },
    "a symlink": { changes: status("modified"), baseMode: "100644", newMode: "120000" },
    "executable": { changes: status("modified"), baseMode: "100644", newMode: "100755" },
    "a mode change": { changes: status("modified"), baseMode: "100755", newMode: "100644" },
    "another file with it": { changes: [...status("modified"), { filename: "marketplace-auto-yanks.json", status: "modified" }], baseMode: "100644", newMode: "100644" },
    "a workflow with it": { changes: [...status("modified"), { filename: ".github/workflows/release.yml", status: "modified" }], baseMode: "100644", newMode: "100644" },
    "an unknown status": { changes: status("weird"), baseMode: "100644", newMode: "100644" },
  })) assert.ok(autoUpdateFileProblems(input).length > 0, name);
});

test("the count of the last 24 hours reads the pull requests of the App, closed ones too, by the content of the file at their base and head", () => {
  const files = { b1: JSON.stringify(EMPTY), h1: JSON.stringify(file({ [PLUGIN]: { "1.0.1": entry() } })), b2: JSON.stringify(file({ [PLUGIN]: { "1.0.1": entry() } })), h2: JSON.stringify(file({ [PLUGIN]: { "1.0.1": entry() } })) };
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pr") return JSON.stringify([{ number: 1, createdAt: "2026-12-08T10:00:00Z" }, { number: 2, createdAt: "2026-12-08T09:00:00Z" }, { number: 3, createdAt: "2026-12-08T08:00:00Z" }]);
    const pull = /pulls\/(\d)/.exec(args[1]);
    if (pull) return JSON.stringify({ base: `b${pull[1]}`, head: `h${pull[1]}` });
    const ref = /ref=([a-z0-9]+)/.exec(args[1])?.[1];
    if (!files[ref]) throw new Error("not there");
    return Buffer.from(files[ref]).toString("base64");
  };
  const used = updatesUsedLast24h(gh, { repository: "Graphrt/graphrt-plugins", author: "app/graphrt-plugins-autoupdate", now: NOW, excludePullRequest: 3 });
  assert.deepEqual(used.map((item) => [item.plugin, item.publisher]), [[PLUGIN, "acme"]], "pull request 1 added one entry; 2 added none; 3 is the one being checked");
  assert.ok(calls[0].includes("--state all") && calls[0].includes("app/graphrt-plugins-autoupdate"));
  assert.deepEqual(addedUpdateKeys("not json", JSON.stringify(file({ [PLUGIN]: { "1.0.1": entry() } }))), [`${PLUGIN}@1.0.1`], "an unreadable base counts everything as added");
  assert.deepEqual(addedUpdateKeys(JSON.stringify(EMPTY), "not json"), []);
});

test("the script: not touching the file passes at once; touching it runs the checks from the base's repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-update-run-"));
  try {
    mkdirSync(join(root, "submissions", PLUGIN, "1.0.0"), { recursive: true });
    writeFileSync(join(root, "submissions", PLUGIN, "1.0.0", "graphrt-plugin.json"), "{}");
    writeFileSync(join(root, "community-plugins.json"), JSON.stringify(registry()));
    writeFileSync(join(root, "marketplace-state.json"), JSON.stringify({ plugins: {}, skills: {} }));
    writeFileSync(join(root, "marketplace-auto-yanks.json"), JSON.stringify({ schema: 1, plugins: {} }));
    const data = (name, content) => { const path = join(root, name); writeFileSync(path, content); return path; };
    const ndjson = (...items) => data("changed.ndjson", `${items.map((item) => JSON.stringify(item)).join("\n")}\n`);
    const gh = () => "[]";
    const args = (changed, head) => ["--changed-files", changed, "--base-mode", "100644", "--new-mode", "100644", "--base-file", data("base.json", JSON.stringify(EMPTY)), "--new-file", data("new.json", JSON.stringify(head)), "--pull-request", "7", "--pull-request-created-at", CREATED, "--approved", "false"];
    const quiet = () => {};
    assert.deepEqual(await run({ root, argumentList: args(ndjson({ filename: "README.md", status: "modified" }), EMPTY), now: NOW, gh, log: quiet }), { exitCode: 0, problems: [], applicable: false });
    const good = await run({ root, argumentList: args(ndjson({ filename: FILE, status: "modified" }), file({ [PLUGIN]: { "1.0.1": entry() } })), now: NOW, gh, log: quiet });
    assert.deepEqual(good.problems, []);
    assert.equal(good.exitCode, 0);
    const bad = await run({ root, argumentList: args(ndjson({ filename: FILE, status: "modified" }), file({ [PLUGIN]: { "9.9.9": entry("9.9.9") } })), now: NOW, gh, log: quiet });
    assert.equal(bad.exitCode, 1);
    const renamed = await run({ root, argumentList: args(ndjson({ filename: "x.json", previous_filename: FILE, status: "renamed" }), EMPTY), now: NOW, gh, log: quiet });
    assert.equal(renamed.exitCode, 1, "a rename of the file is a change of the file");
    const unreadableCount = await run({ root, argumentList: args(ndjson({ filename: FILE, status: "modified" }), file({ [PLUGIN]: { "1.0.1": entry() } })), now: NOW, gh: () => { throw new Error("rate limit"); }, log: quiet });
    assert.equal(unreadableCount.exitCode, 1, "a count that cannot be read fails the check, it does not assume zero");
    const brokenList = await run({ root, argumentList: ["--changed-files", data("broken.ndjson", "{ nope\n")], now: NOW, gh, log: quiet });
    assert.equal(brokenList.exitCode, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the workflow runs on pull requests and the merge queue, holds no secret, and runs the base's scripts, never the pull request's", () => {
  const text = readFileSync(join(REPO_ROOT, ".github", "workflows", "auto-update-verify.yml"), "utf8");
  const code = text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  assert.match(code, /^ {2}pull_request:/m);
  assert.match(code, /^ {2}merge_group:/m);
  assert.doesNotMatch(code, /pull_request_target|secrets\.|id-token|aws-actions|: write\b/);
  assert.match(code, /^permissions:\n {2}contents: read\n {2}pull-requests: read$/m);
  assert.match(code, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}/, "the checkout is the base");
  assert.match(code, /persist-credentials: false/);
  assert.match(code, /node scripts\/check-auto-update\.mjs/);
  assert.match(code, /^ {2}auto-update-verify:\n {4}name: auto-update-verify$/m);
  for (const use of code.match(/uses: [^\n]+/g)) assert.match(use, /@[0-9a-f]{40}\b/, use);
  assert.equal(AUTO_UPDATE_LIMITS.entryLifetimeMs, 7 * 24 * 3600 * 1000);
  assert.ok(dirname(fileURLToPath(import.meta.url)).endsWith("test"));
});
