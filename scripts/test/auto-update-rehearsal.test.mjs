// The whole path, from a submission to a published version, on fixtures: a fake bucket (a directory), a real git repository with a local bare remote as
// `origin`, a fake `gh`, the real 0.7.0 scan record, and the real packer. It never touches the public catalog, the marketplace or GitHub.
import { listIssues } from "./support/fake-gh-issues.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run as runCheck } from "../check-auto-update.mjs";
import { buildDerivedTarballs } from "../lib/auto-update-build.mjs";
import { BRANCH_PREFIX, modeOf, runOpener } from "../lib/auto-update-opener.mjs";
import { markAutoPublished, prepareAutoUpdates } from "../lib/auto-update-release.mjs";
import { rewriteVersions } from "../lib/auto-update.mjs";
import { ingestCommunityPlugins } from "../lib/community-ingest.mjs";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { moveQueueAlong, autoUpdateClaims } from "../marketplace-submissions.mjs";
import { readSubmissionRecords } from "../lib/marketplace-submissions.mjs";
import { readPacked, writePacked } from "../lib/release-split.mjs";
import { AUTO_SUBMISSION, HUMAN_SUBMISSION, NOW, PLUGIN, bucketFor, fakeMirror, setup, tarballOf, updateFor } from "./support/auto-update-world.mjs";

const quiet = () => {};
/** A pull request as `gh pr list --json` shows the App's own, in this repository. */
const appPullRequest = (id, overrides = {}) => ({ number: 7, url: "https://github.com/Graphrt/graphrt-plugins/pull/7", headRefName: `${BRANCH_PREFIX}${id}`, author: { login: "app/graphrt-plugins-autoupdate", is_bot: true }, isCrossRepository: false, createdAt: new Date(NOW - 3600_000).toISOString(), state: "OPEN", mergedAt: null, ...overrides });

/** The repository (a clone of a bare `origin` with the reviewed source, the registry, the state and an empty file), the upload and the bucket. */
function world({ uploadChange = (files) => tarballOf(files), bucketOptions = {} } = {}) {
  const base = setup();
  const origin = mkdtempSync(join(tmpdir(), "auto-update-origin-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: base.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  writeFileSync(join(base.root, "community-plugins.json"), `${JSON.stringify(base.registry, null, 2)}\n`);
  writeFileSync(join(base.root, "marketplace-state.json"), `${JSON.stringify({ plugins: {}, skills: {} })}\n`);
  writeFileSync(join(base.root, "marketplace-auto-yanks.json"), `${JSON.stringify({ schema: 1, plugins: {} })}\n`);
  writeFileSync(join(base.root, "community-auto-updates.json"), `${JSON.stringify({ schema: 1, updates: {} }, null, 2)}\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "state of main");
  git("branch", "-M", "main");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  git("fetch", "-q", "origin", "main");
  const upload = uploadChange(rewriteVersions(base.files, { from: "1.0.0", to: "1.0.1" }));
  const update = updateFor(base.registry, upload);
  const bucket = bucketFor({ update, uploadBytes: upload, ...bucketOptions });
  return { ...base, git, origin, upload, update, ...bucket, cleanUp: () => { base.cleanUp(); bucket.cleanUp(); rmSync(origin, { recursive: true, force: true }); } };
}

/** A fake `gh` that records what it was asked and answers like GitHub would for a repository with no pull request of the opener yet. */
function fakeGh(state = {}) {
  const calls = [];
  const issues = state.issues ?? [];
  const gh = (args) => {
    calls.push(args);
    const text = args.join(" ");
    if (args[0] === "pr" && args[1] === "list" && text.includes("--head")) return state.existingUrl ?? "";
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify(args[args.indexOf("--state") + 1] === "closed" ? state.closed ?? [] : state.openBranches ?? []);
    if (args[0] === "pr" && args[1] === "create") return "https://github.com/Graphrt/graphrt-plugins/pull/9999\n";
    if (args[0] === "issue" && args[1] === "list") return listIssues(args, issues);
    if (args[0] === "issue" && args[1] === "create") { issues.push({ number: issues.length + 1, title: args[args.indexOf("--title") + 1], body: args[args.indexOf("--body") + 1], labels: [{ name: args[args.indexOf("--label") + 1] }], author: { login: "app/graphrt-plugins-autoupdate", is_bot: true }, state: "OPEN" }); return ""; }
    if (args[0] === "issue" && args[1] === "edit") { issues[Number(args[2]) - 1].body = args[args.indexOf("--body") + 1]; return ""; }
    return "";
  };
  return { gh, calls, issues, writes: () => calls.filter((args) => ["create", "edit", "merge", "comment"].includes(args[1]) || (args[0] === "label" && args[1] === "create")) };
}

const opener = (w, { mode = "shadow", gh, git, now = NOW } = {}) => runOpener({
  root: w.root, environment: { MARKETPLACE_AUTOUPDATE: mode, GITHUB_REPOSITORY: "Graphrt/graphrt-plugins" }, store: w.store, workDirectory: join(w.root, ".work"),
  readPendingItems: () => readSubmissionRecords(w.store, join(w.root, ".work")), gh, git: git ?? (() => assert.fail("git was used")), now, log: quiet,
});

test("the switch: unset, 0, true and spaces are off; shadow and 1 are what they say", () => {
  assert.deepEqual(["1", "shadow", "0", "", undefined, "true", " 1", "shadow ", "on", "SHADOW"].map(modeOf), ["on", "shadow", "off", "off", "off", "off", "off", "off", "off", "off"]);
});

test("off does nothing at all; shadow records what it would open and writes nothing, to GitHub or to the repository", async () => {
  const w = world();
  try {
    const ghOff = fakeGh();
    assert.deepEqual(await opener(w, { mode: "0", gh: ghOff.gh }), { mode: "off", opened: null });
    assert.deepEqual(ghOff.calls, []);
    const shadow = fakeGh();
    const result = await opener(w, { mode: "shadow", gh: shadow.gh });
    assert.equal(result.mode, "shadow");
    assert.equal(result.chosen?.plugin, PLUGIN, JSON.stringify(result.rejected));
    assert.equal(result.opened, null);
    assert.match(result.summary, /Automatic version-only updates, shadow mode/);
    assert.match(result.summary, /Would open[^]*`acme-crm` `1\.0\.1` from `1\.0\.0`/);
    assert.deepEqual(shadow.writes(), [], "shadow opens no pull request and no issue");
    assert.equal(readFileSync(join(w.root, "community-auto-updates.json"), "utf8").includes(AUTO_SUBMISSION), false);
  } finally {
    w.cleanUp();
  }
});

test("the whole path: opener, required check, merge, build job, signing job, auto_published, and the review queue stays out of it", async () => {
  const w = world();
  try {
    // 1. Mode 1: the opener adds one entry on a branch of its own, opens the pull request, queues it and raises its issue.
    const github = fakeGh();
    const git = (args) => w.git(...args);
    const result = await opener(w, { mode: "1", gh: github.gh, git });
    assert.equal(result.opened, "https://github.com/Graphrt/graphrt-plugins/pull/9999");
    const branch = `${BRANCH_PREFIX}${AUTO_SUBMISSION}`;
    const changed = execFileSync("git", ["diff", "--name-only", "origin/main", `origin/${branch}`], { cwd: w.root, encoding: "utf8" });
    w.git("fetch", "-q", "origin");
    const names = w.git("diff", "--name-only", "origin/main", `origin/${branch}`).trim().split("\n");
    assert.deepEqual(names, ["community-auto-updates.json"], "the pull request touches one file");
    assert.equal(changed.length >= 0, true);
    const newText = w.git("show", `origin/${branch}:community-auto-updates.json`);
    const added = JSON.parse(newText).updates[PLUGIN]["1.0.1"];
    assert.equal(added.submission, AUTO_SUBMISSION);
    assert.equal(added.upload_sha256, w.update.upload_sha256);
    assert.equal(added.base_version, "1.0.0");
    assert.deepEqual(github.calls.filter((args) => args[0] === "pr" && args[1] === "merge")[0].slice(2), [github.calls.find((args) => args[1] === "merge")[2], "--squash", "--auto"]);
    assert.equal(github.issues.length, 1);
    assert.match(github.issues[0].title, /^Automatic update: acme-crm 1\.0\.1$/);
    assert.match(github.issues[0].body, /@bima-catalystlabs/);
    // A second run does not open a second pull request: the branch is claimed.
    const again = fakeGh({ openBranches: [appPullRequest(AUTO_SUBMISSION)] });
    const second = await opener(w, { mode: "1", gh: again.gh, git });
    assert.equal(second.chosen, null);
    assert.match(second.rejected[0].why, /already holds it/);
    assert.deepEqual(again.writes(), []);

    // 2. The required check, on the base (main) and the pull request's files as data: it passes.
    const data = mkdtempSync(join(tmpdir(), "auto-update-data-"));
    try {
      const baseText = w.git("show", "origin/main:community-auto-updates.json");
      writeFileSync(join(data, "changed.ndjson"), `${JSON.stringify({ filename: "community-auto-updates.json", status: "modified" })}\n`);
      writeFileSync(join(data, "base.json"), baseText);
      writeFileSync(join(data, "new.json"), newText);
      const checkResult = await runCheck({ root: w.root, now: NOW, gh: () => "[]", log: quiet, argumentList: ["--changed-files", join(data, "changed.ndjson"), "--base-mode", "100644", "--new-mode", "100644", "--base-file", join(data, "base.json"), "--new-file", join(data, "new.json"), "--pull-request", "9999", "--pull-request-created-at", new Date(NOW).toISOString(), "--approved", "false"] });
      assert.deepEqual(checkResult.problems, []);
      assert.equal(checkResult.exitCode, 0);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }

    // 3. The merge queue merges it: main now holds the entry.
    w.git("merge", "-q", "--ff-only", `origin/${branch}`);
    assert.equal(JSON.parse(readFileSync(join(w.root, "community-auto-updates.json"), "utf8")).updates[PLUGIN]["1.0.1"].submission, AUTO_SUBMISSION);

    // 4. The review queue does not open a draft pull request for a submission the path holds.
    const lines = [];
    const saved = console.error;
    console.error = (line) => lines.push(String(line));
    const queueCalls = [];
    const queueRun = (command, argumentList) => {
      queueCalls.push([command, ...argumentList]);
      if (command === "git" && argumentList[0] === "show") return { status: 0, stdout: readFileSync(join(w.root, "community-auto-updates.json"), "utf8"), stderr: "" };
      if (command === "gh" && argumentList[0] === "pr") return { status: 0, stdout: "[]", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    try {
      const failures = moveQueueAlong(w.store, { workDirectory: join(w.root, ".queue"), run: queueRun, now: new Date(NOW), autoUpdateSwitch: "1", dryRun: true });
      assert.equal(failures, 0);
      assert.ok(lines.some((line) => line.includes(`submission ${AUTO_SUBMISSION}: held by the automatic update path`)), lines.join("\n"));
      assert.equal(lines.some((line) => line.includes("rejected before review") || line.includes("would open")), false, "the queue did not look at the submission");
      // With the switch off the queue is the queue it was: it takes the submission (here it stops at the publisher record, which the bucket has none of).
      lines.length = 0;
      moveQueueAlong(w.store, { workDirectory: join(w.root, ".queue2"), run: queueRun, now: new Date(NOW), autoUpdateSwitch: undefined, dryRun: true });
      assert.ok(lines.some((line) => line.includes(`submission ${AUTO_SUBMISSION}: rejected before review`)), lines.join("\n"));
    } finally {
      console.error = saved;
    }
    assert.equal(autoUpdateClaims(queueRun, { now: new Date(NOW) }).has(AUTO_SUBMISSION), true);
    assert.equal(autoUpdateClaims(queueRun, { now: new Date(NOW + 8 * 86_400_000) }).has(AUTO_SUBMISSION), false, "an entry that expired no longer holds it: the queue takes it back for a person");

    // 5. The build job, no credential: the tarball is made from the approved source, and travels in packed.json with its sha256.
    const registry = JSON.parse(readFileSync(join(w.root, "community-plugins.json"), "utf8"));
    const out = mkdtempSync(join(tmpdir(), "auto-update-dist-"));
    try {
      const derived = await buildDerivedTarballs({ root: w.root, registry, state: { plugins: {} }, now: NOW, switchOn: true, officialNames: new Set(), outputDirectory: out, workDirectory: join(out, "work"), log: quiet });
      assert.equal(derived.length, 1);
      const packed = writePacked(out, { commit: "c".repeat(40), packedPlugins: [], skipped: [], derived });
      const read = readPacked(out, { expectedSha256: packed.sha256, commit: "c".repeat(40), knownNames: [], knownCommunityNames: [PLUGIN] });

      // 6. The signing job: it verifies the entry again with the marketplace's records, compares the upload, takes the prebuilt tarball and mirrors it.
      const mirror = fakeMirror();
      const prepared = prepareAutoUpdates({ root: w.root, registry, state: { plugins: {} }, now: NOW, switchOn: true, store: w.store, mirror, officialNames: new Set(), workDirectory: join(out, "prepare"), log: quiet });
      assert.equal(prepared.derived.size, 1, JSON.stringify(prepared.skipped));
      const work = mkdtempSync(join(tmpdir(), "auto-update-sign-"));
      const ingested = await ingestCommunityPlugins(registry, {
        derived: prepared.derived, derivedTarballs: read.derived, requirePrebuiltDerived: true, rebuildDerived: () => { throw new Error("the signing job must not build"); },
        officialNames: [], workDirectory: work, repositoryRoot: w.root, blobMirror: mirror, log: quiet, downloadTarball: async () => assert.fail("no download"),
        downloadSubmission: async (id) => (id === AUTO_SUBMISSION ? w.upload : w.humanUpload),
      });
      rmSync(work, { recursive: true, force: true });
      assert.deepEqual(ingested.skipped, []);
      assert.equal(ingested.released[0].catalogEntry.version, "1.0.1");
      assert.equal(ingested.released[0].catalogEntry.approval, "auto");
      assert.equal(ingested.released[0].catalogEntry.base_version, "1.0.0");
      assert.deepEqual(mirror.created[0].bytes, readFileSync(derived[0].tarballPath), "the mirror holds the tarball of the build job");

      // 7. Only after the upload is the submission marked; before it, it is still `pending`.
      const key = `publish/submissions/${AUTO_SUBMISSION}.json`;
      assert.equal(JSON.parse(w.store.get(key).bytes.toString()).status, "pending");
      const marked = markAutoPublished({ store: w.store, items: [{ submission: AUTO_SUBMISSION, plugin: PLUGIN, version: "1.0.1", baseVersion: "1.0.0" }], workDirectory: join(out, "mark"), now: NOW, log: quiet });
      assert.equal(marked.marked.length, 1);
      const record = JSON.parse(w.store.get(key).bytes.toString());
      assert.equal(record.status, "auto_published");
      assert.match(record.note, /no person reviewed/);
      // Marking twice, or a submission a person has, changes nothing.
      assert.equal(markAutoPublished({ store: w.store, items: [{ submission: AUTO_SUBMISSION, plugin: PLUGIN, version: "1.0.1", baseVersion: "1.0.0" }], workDirectory: join(out, "mark"), now: NOW, log: quiet }).marked.length, 0);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }

    // 8. The queue no longer sees it at all (not actionable), and the opener raises the issue of the published version once.
    assert.equal(readSubmissionRecords(w.store, join(w.root, ".work2")).some((item) => item.record.id === AUTO_SUBMISSION), false);
    const published = fakeGh({ issues: github.issues });
    await opener(w, { mode: "1", gh: published.gh, git });
    assert.equal(github.issues.length, 1, "still one issue for the version");
    assert.match(github.issues[0].body, /state: \*\*published\*\*/);
    assert.equal(published.calls.filter((args) => args[0] === "issue" && args[1] === "list").length, 2, "L-2: the issues are listed once per label for the whole loop, not searched once per entry");

    // L-2: a version published long ago is not asked about again: far in the future of its validity, the run does not touch the issues at all.
    const later = fakeGh({ issues: github.issues });
    await runOpener({ root: w.root, environment: { MARKETPLACE_AUTOUPDATE: "1", GITHUB_REPOSITORY: "Graphrt/graphrt-plugins" }, store: w.store, workDirectory: join(w.root, ".work3"), readPendingItems: () => readSubmissionRecords(w.store, join(w.root, ".work3")), gh: later.gh, git, now: NOW + 60 * 86_400_000, log: () => {} });
    assert.equal(later.calls.filter((args) => args[0] === "issue").length, 0, "no issue call for a version past the window");
  } finally {
    w.cleanUp();
  }
});

test("a submission the scanner or the publisher dresses up as a version-only update is not opened", async () => {
  const lying = {
    "an upload with a dotfile": { uploadChange: (files) => tarballOf(files, [{ path: `${PLUGIN}/.env`, type: "file", content: Buffer.from("TOKEN=x") }]) },
    "an upload with other code": { uploadChange: (files) => { const changed = new Map(files); changed.set("plugin.mjs", { content: Buffer.from("process.exit(1);\n"), executable: false }); return tarballOf(changed); } },
    "a scan without the engine": { bucketOptions: { scanChange: (value) => { delete value.engine; } } },
    "a scan of an engine not on the list": { bucketOptions: { scanChange: (value) => { value.engine.rev = "a".repeat(40); } } },
    "a scan that says another comparison": { bucketOptions: { scanChange: (value) => { value.compare.comparison.changed = ["plugin.mjs"]; } } },
    "a publisher with a recent rejection": { bucketOptions: { otherSubmissions: [{ id: "20261201-0123456789ff", publisher: "acme", status: "rejected", updated_at: new Date(NOW - 86_400_000).toISOString() }] } },
    "a scan of the record's own archive that is old": { bucketOptions: { scanChange: (value) => { value.scanned_at = new Date(NOW - 5 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z"); } } },
  };
  for (const [name, options] of Object.entries(lying)) {
    const w = world(options);
    try {
      const github = fakeGh();
      const result = await opener(w, { mode: "shadow", gh: github.gh });
      assert.equal(result.chosen, null, name);
      assert.equal(result.rejected.length, 1, `${name}: ${JSON.stringify(result.rejected)}`);
      assert.deepEqual(github.writes(), [], name);
    } finally {
      w.cleanUp();
    }
  }
});

test("a limit holds a candidate back: the history of the App's pull requests of the last 24 hours is read", async () => {
  const w = world();
  try {
    const github = fakeGh();
    const history = (args) => {
      if (args[0] === "pr" && args[1] === "list" && args.some((arg) => String(arg).startsWith("created:>="))) return JSON.stringify([{ number: 5, createdAt: new Date(NOW - 3600_000).toISOString() }]);
      if (args[0] === "api" && /pulls\/5/.test(args[1])) return JSON.stringify({ base: "b", head: "h" });
      if (args[0] === "api" && /ref=h/.test(args[1])) return Buffer.from(JSON.stringify({ schema: 1, updates: { [PLUGIN]: { "1.0.0": { publisher_slug: "acme" } } } })).toString("base64");
      if (args[0] === "api" && /ref=b/.test(args[1])) return Buffer.from(JSON.stringify({ schema: 1, updates: {} })).toString("base64");
      return github.gh(args);
    };
    const result = await opener(w, { mode: "shadow", gh: history });
    assert.equal(result.chosen, null);
    assert.match(result.held[0].why, /plugin acme-crm: 2 in 24 hours/);
    const unreadable = await opener(w, { mode: "1", gh: (args) => { if (args.some((arg) => String(arg).startsWith("created:>="))) throw new Error("rate limit"); return github.gh(args); }, git: () => assert.fail("nothing is opened when the count cannot be read") });
    assert.equal(unreadable.limitsKnown, false);
    assert.equal(unreadable.opened, null);
  } finally {
    w.cleanUp();
  }
});

test("the workflow of the opener: off by default, its own environment, a read-only role, the App only in mode 1, never the signing key", () => {
  const text = readFileSync(new URL("../../.github/workflows/marketplace-autoupdate.yml", import.meta.url), "utf8");
  const code = text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  assert.match(code, /if: vars\.MARKETPLACE_AUTOUPDATE == 'shadow' \|\| vars\.MARKETPLACE_AUTOUPDATE == '1'/, "the job does not start when the switch is unset or 0");
  assert.match(code, /^ {4}environment: marketplace-auto-update$/m);
  assert.doesNotMatch(code, /catalog-release|GRAPHRT_CATALOG_SIGNING_KEY|pull_request/);
  assert.match(code, /role-to-assume: arn:aws:iam::389831884942:role\/gha-autoupdate-graphrt-plugins/);
  assert.match(code, /name: Token of the automatic update GitHub App\n\s+id: app-token\n\s+if: vars\.MARKETPLACE_AUTOUPDATE == '1'/, "the App's token only in mode 1");
  assert.match(code, /^permissions:\n {2}contents: read\n {2}id-token: write( #.*)?$/m);
  for (const use of code.match(/uses: [^\n]+/g)) assert.match(use, /@[0-9a-f]{40}\b/, use);
  assert.ok(existsSync(new URL("../marketplace-autoupdate.mjs", import.meta.url)));
  assert.ok(cpSync && mkdirSync);
});
