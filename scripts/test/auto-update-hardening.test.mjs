// The four blockers of the review of PR 213 and the notes of the review of 212: claims that cannot be forged and do not last for ever, a pull request
// that cannot merge falls back to people (with an alarm), a token that cannot reach a log, and a prebuilt tarball that is trusted for its digest and no further.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDerivedTarballs } from "../lib/auto-update-build.mjs";
import { claimListArguments, claimsFromEntries, claimsFromPullRequests, declinedFromPullRequests } from "../lib/auto-update-claims.mjs";
import { AUTO_UPDATE_LIMITS } from "../lib/auto-update-constants.mjs";
import { gitCredentialEnvironment, makeCommand, redactSecrets, secretForms } from "../lib/auto-update-commands.mjs";
import { BRANCH_PREFIX, raiseUpdateIssue, runOpener, sweepStalePullRequests } from "../lib/auto-update-opener.mjs";
import { listIssues } from "./support/fake-gh-issues.mjs";
import { rewriteVersions } from "../lib/auto-update.mjs";
import { ingestCommunityPlugins } from "../lib/community-ingest.mjs";
import { readSubmissionRecords } from "../lib/marketplace-submissions.mjs";
import { createTarGz, readTarGz, toWritableEntries } from "../lib/tar-archive.mjs";
import { makeRunners } from "../marketplace-autoupdate.mjs";
import { autoUpdateClaims, moveQueueAlong } from "../marketplace-submissions.mjs";
import { AUTO_SUBMISSION, NOW, PLUGIN, bucketFor, fakeMirror, setup, tarballOf, updateFor } from "./support/auto-update-world.mjs";

const quiet = () => {};
const ID = "20261208-0123456789cd";
const hour = 3600_000;
const appPullRequest = (overrides = {}) => ({ number: 7, url: "https://github.com/Graphrt/graphrt-plugins/pull/7", headRefName: `${BRANCH_PREFIX}${ID}`, author: { login: "app/graphrt-plugins-autoupdate", is_bot: true }, isCrossRepository: false, createdAt: new Date(NOW - hour).toISOString(), state: "OPEN", mergedAt: null, ...overrides });

// ---- (2) the claim cannot be forged and does not last for ever ------------------------------------------------------------------------------

test("only the App's own pull request in this repository holds a submission, and only for 72 hours", () => {
  const claims = (listed) => claimsFromPullRequests(listed, { now: NOW });
  assert.deepEqual([...claims([appPullRequest()]).claimed], [ID]);
  assert.equal(claims([appPullRequest({ author: { login: "graphrt-plugins-autoupdate", is_bot: true } })]).claimed.size, 0, "a login without the app/ qualifier is a user account, not the App");
  assert.equal(claims([appPullRequest({ author: { login: "app/graphrt-plugins-autoupdate" } })]).claimed.size, 0, "without the bot flag it is not the App");
  assert.equal(claims([appPullRequest({ author: { login: "app/graphrt-plugins-autoupdate", is_bot: "true" } })]).claimed.size, 0, "the flag has to be true");
  assert.equal(claims([appPullRequest({ author: { login: "app/graphrt-plugins-autoupdate", is_bot: false } })]).claimed.size, 0);
  const notClaims = {
    "a pull request from a fork": appPullRequest({ isCrossRepository: true }),
    "a fork with the field missing": (({ isCrossRepository, ...rest }) => rest)(appPullRequest()),
    "another author": appPullRequest({ author: { login: "someone", is_bot: false } }),
    "another App": appPullRequest({ author: { login: "app/graphrt-plugins-yank", is_bot: true } }),
    "no author": appPullRequest({ author: null }),
    "an author that only looks like the App": appPullRequest({ author: { login: "app/graphrt-plugins-autoupdate-evil" } }),
    "a branch that is not a submission id": appPullRequest({ headRefName: `${BRANCH_PREFIX}../x` }),
    "a branch with another prefix": appPullRequest({ headRefName: `submission/${ID}` }),
    "an unreadable date": appPullRequest({ createdAt: "yesterday" }),
    "a date in the future": appPullRequest({ createdAt: new Date(NOW + 3 * hour).toISOString() }),
  };
  for (const [name, item] of Object.entries(notClaims)) assert.equal(claims([item]).claimed.size, 0, name);
  assert.equal(claims([appPullRequest({ createdAt: new Date(NOW - 71 * hour).toISOString() })]).claimed.size, 1, "71 hours: still held");
  const old = claims([appPullRequest({ createdAt: new Date(NOW - 73 * hour).toISOString() })]);
  assert.equal(old.claimed.size, 0, "73 hours: the submission is back with the people");
  assert.equal(old.stale.length, 1, "and the opener closes the pull request");
  // A hundred forged pull requests do not push the real one out: the search is for the App, and each one is checked again.
  const forged = Array.from({ length: 150 }, (_, index) => appPullRequest({ number: 100 + index, headRefName: `${BRANCH_PREFIX}20261208-${String(index).padStart(12, "0").replace(/./g, "a")}`, isCrossRepository: true }));
  assert.deepEqual([...claims([...forged, appPullRequest()]).claimed], [ID]);
  assert.ok(claimListArguments().includes("app/graphrt-plugins-autoupdate") && claimListArguments().includes("--author") && claimListArguments().join(" ").includes("isCrossRepository"));
  for (const bad of [null, undefined, "x", {}, [null], [1]]) assert.equal(claimsFromPullRequests(bad, { now: NOW }).claimed.size, 0);
  assert.equal(AUTO_UPDATE_LIMITS.claimMaxAgeMs, 72 * hour);
});

test("an entry of the file holds its submission until it expires, then the people have it again; a closed pull request is not opened again", () => {
  const file = { schema: 1, updates: { [PLUGIN]: { "1.0.1": { submission: ID, valid_until: new Date(NOW + hour).toISOString() } } } };
  assert.deepEqual([...claimsFromEntries(file, { now: NOW })], [ID]);
  assert.equal(claimsFromEntries(file, { now: NOW + 2 * hour }).size, 0);
  for (const bad of [null, "x", { updates: null }, { updates: { a: null } }, { updates: { a: { b: { submission: 7 } } } }]) assert.equal(claimsFromEntries(bad, { now: NOW }).size, 0);
  const closed = (overrides) => appPullRequest({ state: "CLOSED", ...overrides });
  assert.deepEqual([...declinedFromPullRequests([closed()])], [ID]);
  assert.equal(declinedFromPullRequests([closed({ mergedAt: "2026-12-08T11:00:00Z" })]).size, 0, "a merged one is not declined");
  assert.equal(declinedFromPullRequests([closed({ isCrossRepository: true })]).size, 0, "a fork cannot decline a submission");
  assert.equal(declinedFromPullRequests([closed({ author: { login: "someone", is_bot: false } })]).size, 0);
  assert.equal(declinedFromPullRequests([closed({ author: { login: "graphrt-plugins-autoupdate", is_bot: true } })]).size, 0, "a user account with the slug is not the App");
});

test("the review queue asks for the claims with the App as author, and a pull request from a fork holds nothing", () => {
  const calls = [];
  const run = (listed) => (command, args) => {
    calls.push([command, ...args]);
    if (command === "git") return { status: 0, stdout: JSON.stringify({ schema: 1, updates: {} }), stderr: "" };
    return { status: 0, stdout: JSON.stringify(listed), stderr: "" };
  };
  assert.equal(autoUpdateClaims(run([appPullRequest({ isCrossRepository: true })]), { now: new Date(NOW) }).size, 0);
  assert.equal(autoUpdateClaims(run([appPullRequest()]), { now: new Date(NOW) }).has(ID), true);
  assert.equal(autoUpdateClaims(run([appPullRequest({ createdAt: new Date(NOW - 80 * hour).toISOString() })]), { now: new Date(NOW) }).size, 0);
  assert.ok(calls.some((call) => call[0] === "gh" && call.includes("--author") && call.includes("app/graphrt-plugins-autoupdate")));
});

test("(1) the workflow of the review queue passes the switch to the queue, or the claims are never read", () => {
  const text = readFileSync(new URL("../../.github/workflows/marketplace-submissions.yml", import.meta.url), "utf8");
  assert.match(text, /MARKETPLACE_AUTOUPDATE: \$\{\{ vars\.MARKETPLACE_AUTOUPDATE \}\}\n\s+run: node scripts\/marketplace-submissions\.mjs/);
});

// ---- (3) a pull request that cannot merge falls back to people, with an alarm -----------------------------------------------------------------

function fakeGh(state = {}) {
  const calls = [];
  const issues = [];
  const gh = (args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list" && args.some((arg) => String(arg).startsWith("created:>="))) return "[]";
    if (args[0] === "pr" && args[1] === "list" && args.includes("--head")) return "";
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify(args[args.indexOf("--state") + 1] === "closed" ? state.closed ?? [] : state.open ?? []);
    if (args[0] === "pr" && args[1] === "create") return "https://github.com/Graphrt/graphrt-plugins/pull/9999\n";
    if (args[0] === "pr" && args[1] === "merge" && state.mergeFails) throw new Error("gh pr merge failed: not allowed");
    if (args[0] === "issue" && args[1] === "list") return listIssues(args, issues);
    if (args[0] === "issue" && args[1] === "create") { issues.push({ number: issues.length + 1, title: args[args.indexOf("--title") + 1], body: args[args.indexOf("--body") + 1], labels: [{ name: args[args.indexOf("--label") + 1] }], author: { login: "app/graphrt-plugins-autoupdate", is_bot: true }, state: "OPEN" }); return ""; }
    if (args[0] === "issue" && args[1] === "edit") { const issue = issues[Number(args[2]) - 1]; issue.body = args[args.indexOf("--body") + 1]; issue.labels = [{ name: args[args.indexOf("--add-label") + 1] }]; return ""; }
    return "";
  };
  return { gh, calls, issues };
}

function world(options = {}) {
  const base = setup();
  const upload = tarballOf(rewriteVersions(base.files, { from: "1.0.0", to: "1.0.1" }));
  const update = updateFor(base.registry, upload);
  writeFileSync(join(base.root, "community-plugins.json"), `${JSON.stringify(base.registry, null, 2)}\n`);
  writeFileSync(join(base.root, "marketplace-state.json"), `${JSON.stringify({ plugins: {}, skills: {} })}\n`);
  writeFileSync(join(base.root, "marketplace-auto-yanks.json"), `${JSON.stringify({ schema: 1, plugins: {} })}\n`);
  writeFileSync(join(base.root, "community-auto-updates.json"), `${JSON.stringify({ schema: 1, updates: {} })}\n`);
  const bucket = bucketFor({ update, uploadBytes: upload, ...options });
  return { ...base, upload, update, ...bucket, cleanUp: () => { base.cleanUp(); bucket.cleanUp(); } };
}

const opener = (w, { mode = "1", gh, git = () => "" }) => runOpener({
  root: w.root, environment: { MARKETPLACE_AUTOUPDATE: mode, GITHUB_REPOSITORY: "Graphrt/graphrt-plugins" }, store: w.store, workDirectory: join(w.root, ".work"),
  readPendingItems: () => readSubmissionRecords(w.store, join(w.root, ".work")), gh, git, now: NOW, log: quiet,
});

test("a pull request that is not queued is an alarm, and the opener closes its own pull request after 72 hours so the people have the submission", async () => {
  const w = world();
  try {
    // Not queued: the run is red, an annotation and the issue say so, and the pull request is still the claim (for at most 72 hours).
    const failing = fakeGh({ mergeFails: true });
    const lines = [];
    const saved = console.log;
    console.log = (line) => lines.push(String(line));
    let result;
    try {
      result = await runOpener({ root: w.root, environment: { MARKETPLACE_AUTOUPDATE: "1", GITHUB_REPOSITORY: "Graphrt/graphrt-plugins", GITHUB_ACTIONS: "true" }, store: w.store, workDirectory: join(w.root, ".work"), readPendingItems: () => readSubmissionRecords(w.store, join(w.root, ".work")), gh: failing.gh, git: () => "", now: NOW, log: quiet });
    } finally {
      console.log = saved;
    }
    assert.equal(result.queueFailed, true);
    assert.equal(result.exitCode, 1, "the job is red");
    assert.ok(lines.some((line) => line.startsWith("::error title=automatic update::") && /not in the merge queue/.test(line)));
    assert.match(failing.issues[0].body, /NOT in the merge queue/);
    assert.equal(failing.issues[0].labels[0].name, "auto-update-alert", "an alert from the start, not the label of a publication");
    assert.match(failing.issues[0].body, /needs a person/);
    // 72 hours later it is still open: closed by the opener, an alarm issue, and the run is red; its submission is not claimed any more.
    const stale = fakeGh({ open: [appPullRequest({ createdAt: new Date(NOW - 80 * hour).toISOString() })] });
    const swept = await opener(w, { gh: stale.gh });
    assert.equal(swept.swept.length, 1);
    assert.equal(swept.exitCode, 1);
    assert.ok(stale.calls.some((args) => args[0] === "pr" && args[1] === "close" && args.includes("7")));
    assert.ok(stale.issues.some((issue) => /held too long/.test(issue.title) && /@bima-catalystlabs/.test(issue.body) && /review queue of people/.test(issue.body)));
    // After it, the closed pull request is a decision: the opener does not open it again, the people have it.
    const closed = fakeGh({ closed: [appPullRequest({ state: "CLOSED" })] });
    const afterwards = await opener(w, { gh: closed.gh });
    assert.equal(afterwards.chosen, null);
    assert.match(afterwards.rejected[0].why, /closed without merging/);
    assert.equal(afterwards.exitCode, 0);
    assert.equal(closed.calls.some((args) => args[0] === "pr" && args[1] === "create"), false);
    assert.deepEqual(sweepStalePullRequests({ stale: [], gh: () => assert.fail("nothing to close"), repository: "x" }), []);
  } finally {
    w.cleanUp();
  }
});

test("the review queue takes a submission back once the claim is older than 72 hours or the pull request was closed", () => {
  const w = world();
  try {
    const seen = [];
    const saved = console.error;
    console.error = (line) => seen.push(String(line));
    const take = (listed) => {
      seen.length = 0;
      moveQueueAlong(w.store, {
        workDirectory: join(w.root, `.queue-${Math.random()}`), now: new Date(NOW), autoUpdateSwitch: "1", dryRun: true,
        run: (command, args) => (command === "git" ? { status: 0, stdout: JSON.stringify({ schema: 1, updates: {} }), stderr: "" } : { status: 0, stdout: JSON.stringify(listed), stderr: "" }),
      });
      return seen.join("\n");
    };
    try {
      assert.match(take([appPullRequest()]), /held by the automatic update path/);
      assert.doesNotMatch(take([appPullRequest({ createdAt: new Date(NOW - 80 * hour).toISOString() })]), /held by the automatic update path/);
      assert.doesNotMatch(take([]), /held by the automatic update path/);
      assert.doesNotMatch(take([appPullRequest({ isCrossRepository: true })]), /held by the automatic update path/, "a pull request from a fork holds nothing");
    } finally {
      console.error = saved;
    }
  } finally {
    w.cleanUp();
  }
});

// ---- (4) the token never reaches a log --------------------------------------------------------------------------------------------------------

const TOKEN = "ghs_Abc123Def456Ghi789Jkl012Mno345Pqr678";

test("redaction takes the token out in every form it can take", () => {
  const forms = secretForms(TOKEN);
  assert.ok(forms.length >= 6);
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  const texts = [
    TOKEN,
    `fatal: unable to access 'https://x-access-token:${TOKEN}@github.com/Graphrt/graphrt-plugins.git/': The requested URL returned error: 403`,
    `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
    `Authorization: Basic ${basic}`,
    `Authorization: Bearer ${TOKEN}`,
    Buffer.from(TOKEN).toString("base64"),
    encodeURIComponent(TOKEN),
    `x-access-token:${TOKEN}`,
    basic.replace(/=+$/, ""),
    basic.replace(/\+/g, "-").replace(/\//g, "_"),
  ];
  for (const text of texts) {
    const redacted = redactSecrets(text, [TOKEN]);
    for (const form of [TOKEN, basic, basic.replace(/=+$/, ""), Buffer.from(TOKEN).toString("base64")]) assert.ok(!redacted.includes(form), `${text} -> ${redacted}`);
    assert.doesNotMatch(redacted, new RegExp(TOKEN.slice(4, 20)), text);
  }
  assert.equal(redactSecrets("nothing here", [TOKEN]), "nothing here");
  assert.equal(redactSecrets("short", ["abc"]), "short", "a secret too short to be one is not used to redact");
  assert.deepEqual(secretForms(""), []);
});

test("the token is never in an argument, a URL or a -c option; only the environment of the push has it; a failure's message has none of it in any form", () => {
  const spawned = [];
  const fail = (stderr) => (name, args, options) => { spawned.push({ name, args, env: options.env }); return { status: 1, stdout: "", stderr }; };
  for (const stderr of [
    `fatal: unable to access 'https://x-access-token:${TOKEN}@github.com/Graphrt/graphrt-plugins.git/': error`,
    `remote: Invalid credentials: AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`,
    `error: ${TOKEN} was rejected`,
    `error: ${encodeURIComponent(TOKEN)}`,
  ]) {
    const { git, gh } = makeRunners({ GH_TOKEN: TOKEN }, { spawn: fail(stderr) });
    for (const run of [() => git(["push", "-q", "-f", "origin", "HEAD:refs/heads/auto-update/x"]), () => gh(["pr", "create"]), () => git(["fetch", "-q", "origin", "main"])]) {
      let message = "";
      try { run(); } catch (error) { message = `${error.message}\n${error.stack}`; }
      assert.ok(message.length > 0, "the failure is reported");
      for (const form of secretForms(TOKEN)) assert.ok(!message.includes(form), `the message holds a form of the token: ${message}`);
      assert.doesNotMatch(message, /ghs_|x-access-token:[A-Za-z0-9]/, message);
    }
  }
  // What was run: no argument holds the token in any form; only the push has it, in its environment, behind a credential helper.
  for (const call of spawned) {
    for (const argument of call.args) for (const form of secretForms(TOKEN)) assert.ok(!String(argument).includes(form), `an argument holds the token: ${argument}`);
    assert.ok(!call.args.includes("-c"), "no -c option carries a credential");
  }
  const push = spawned.find((call) => call.name === "git" && call.args.includes("push"));
  assert.equal(push.env.AUTOUPDATE_PUSH_TOKEN, TOKEN);
  assert.equal(push.env.GIT_CONFIG_COUNT, "2");
  assert.equal(push.env.GIT_CONFIG_KEY_0, "credential.helper", "the machine's own helpers are cleared first");
  assert.equal(push.env.GIT_CONFIG_VALUE_0, "");
  assert.equal(push.env.GIT_CONFIG_KEY_1, "credential.https://github.com.helper");
  assert.ok(!push.env.GIT_CONFIG_VALUE_1.includes(TOKEN), "the helper reads the variable, it does not hold the token");
  assert.equal(push.env.GIT_TERMINAL_PROMPT, "0");
  const fetchCall = spawned.find((call) => call.name === "git" && call.args.includes("fetch"));
  assert.equal(fetchCall.env.AUTOUPDATE_PUSH_TOKEN, undefined, "only a push authenticates");
  assert.equal(gitCredentialEnvironment(TOKEN).AUTOUPDATE_PUSH_TOKEN, TOKEN);
  // Success prints nothing and returns the output.
  const ok = makeCommand({ secrets: [TOKEN], spawn: () => ({ status: 0, stdout: "out", stderr: `${TOKEN}` }) });
  assert.equal(ok("git", ["status"]), "out");
});

// ---- the notes of the review of 212 -------------------------------------------------------------------------------------------------------------

test("the signing job trusts the build job's tarball for its digest and no further: another code, another mtime, an extra file are refused", async () => {
  const w = world();
  const out = mkdtempSync(join(tmpdir(), "auto-update-hardening-"));
  try {
    const registry = w.registry;
    writeFileSync(join(w.root, "community-auto-updates.json"), JSON.stringify({ schema: 1, updates: { [PLUGIN]: { "1.0.1": Object.fromEntries(["submission", "upload_sha256", "base_version", "base_upload_sha256", "publisher_slug", "scan_sha256", "valid_until", "reason"].map((key) => [key, w.update[key]])) } } }));
    const [built] = await buildDerivedTarballs({ root: w.root, registry, state: { plugins: {} }, now: NOW, switchOn: true, officialNames: new Set(), outputDirectory: out, workDirectory: join(out, "work"), log: quiet });
    const good = readFileSync(built.tarballPath);
    const entries = readTarGz(good);
    const canonical = (list) => createTarGz(toWritableEntries(list), { mtimeSeconds: 0 });
    const changed = (path, content) => entries.map((entry) => (entry.path === path ? { ...entry, content: Buffer.from(content) } : entry));
    const cases = {
      "other code, canonical": canonical(changed(`${PLUGIN}/plugin.mjs`, "process.exit(1);\n")),
      "an extra file, canonical": canonical([...entries, { path: `${PLUGIN}/extra.mjs`, type: "file", content: Buffer.from("x"), mode: 0o644 }]),
      "a manifest that says more, canonical": canonical(entries.map((entry) => (entry.path === `${PLUGIN}/graphrt-plugin.json` ? { ...entry, content: Buffer.from(JSON.stringify({ ...JSON.parse(entry.content.toString()), permissions: { network: true, secrets: true, env: ["ACME_API_KEY", "AWS_SECRET_ACCESS_KEY"] } }, null, 2)) } : entry))),
      "the right files with another mtime": createTarGz(toWritableEntries(entries), { mtimeSeconds: 12345 }),
    };
    const run = async (bytes) => {
      const work = mkdtempSync(join(tmpdir(), "auto-update-sign-"));
      try {
        return await ingestCommunityPlugins(registry, {
          derived: new Map([[PLUGIN, { entry: { ...registry[PLUGIN], submission: w.update.submission, tag: "v1.0.1", tarball_sha256: w.update.upload_sha256 }, update: w.update, released: false }]]),
          derivedTarballs: new Map([[`${PLUGIN}@1.0.1`, { bytes, sha256: "x" }]]), requirePrebuiltDerived: true, rebuildDerived: () => { throw new Error("the signing job must not build"); },
          officialNames: [], workDirectory: work, repositoryRoot: w.root, blobMirror: fakeMirror(), log: quiet, downloadTarball: async () => assert.fail("no download"),
          downloadSubmission: async (id) => (id === AUTO_SUBMISSION ? w.upload : w.humanUpload),
        });
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };
    assert.equal((await run(good)).released[0].catalogEntry.version, "1.0.1", "the honest tarball ships");
    for (const [name, bytes] of Object.entries(cases)) {
      const result = await run(bytes);
      assert.equal(result.released[0].catalogEntry.version, "1.0.0", `${name}: the approved version stays`);
      assert.match(result.skipped[0].reason, /build job/, name);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
    w.cleanUp();
  }
});

test("the build job does not build a version that is already public", async () => {
  const w = world();
  const out = mkdtempSync(join(tmpdir(), "auto-update-published-"));
  try {
    writeFileSync(join(w.root, "community-auto-updates.json"), JSON.stringify({ schema: 1, updates: { [PLUGIN]: { "1.0.1": Object.fromEntries(["submission", "upload_sha256", "base_version", "base_upload_sha256", "publisher_slug", "scan_sha256", "valid_until", "reason"].map((key) => [key, w.update[key]])) } } }));
    const options = { root: w.root, registry: w.registry, state: { plugins: {} }, now: NOW, switchOn: true, officialNames: new Set(), outputDirectory: out, workDirectory: join(out, "work"), log: quiet };
    assert.equal((await buildDerivedTarballs({ ...options, isPublished: async () => true })).length, 0);
    assert.equal((await buildDerivedTarballs({ ...options, isPublished: async () => { throw new Error("offline"); } })).length, 1, "a lookup that fails is not a reason to skip");
    assert.equal((await buildDerivedTarballs({ ...options })).length, 1);
  } finally {
    rmSync(out, { recursive: true, force: true });
    w.cleanUp();
  }
});

// ---- (R1) the issue of a version is found only among the issues the opener's own identity made ------------------------------------------------

const APP = { login: "app/graphrt-plugins-autoupdate", is_bot: true };
const ISSUE_ENTRY = { plugin: "acme-crm", version: "1.0.1", base_version: "1.0.0", publisher_slug: "acme", submission: "20261208-aaaaaaaaaaaa", upload_sha256: "a".repeat(64), scan_sha256: "b".repeat(64), base_upload_sha256: "c".repeat(64) };
const ISSUE_TITLE = "Automatic update: acme-crm 1.0.1";

/** A `gh` that lists the given issues the way the real one does (scripts/test/support/fake-gh-issues.mjs) and records what is written. */
function issueGh(existing) {
  const writes = [];
  const gh = (args) => {
    if (args[0] === "issue" && args[1] === "list") return listIssues(args, existing);
    writes.push(args.slice(0, 2).join(" "));
    return "";
  };
  return { gh, writes };
}
const issueOf = (overrides) => ({ number: 41, title: ISSUE_TITLE, body: "someone's text", labels: [{ name: "auto-update-published" }], author: APP, state: "OPEN", ...overrides });
const raise = (gh, extra = {}) => raiseUpdateIssue(gh, { repository: "Graphrt/graphrt-plugins", entry: ISSUE_ENTRY, state: "published", ...extra });

test("R1: an issue of the same title that someone else made (and closed) is not the opener's: it is never edited or commented on, and a new issue is created", () => {
  const decoys = {
    "another person, closed, with the label": issueOf({ author: { login: "mallory", is_bot: false }, state: "CLOSED" }),
    "another person, open, with the label": issueOf({ author: { login: "mallory", is_bot: false } }),
    "another App": issueOf({ author: { login: "app/graphrt-plugins-yank", is_bot: true }, state: "CLOSED" }),
    "the right login without the bot flag": issueOf({ author: { login: APP.login, is_bot: false }, state: "CLOSED" }),
    "the right login with is_bot as a string": issueOf({ author: { login: APP.login, is_bot: "true" }, state: "CLOSED" }),
    "a lookalike login": issueOf({ author: { login: "app/graphrt-plugins-autoupdate ", is_bot: true }, state: "CLOSED" }),
    "the opener's identity but without either label": issueOf({ labels: [{ name: "bug" }], state: "CLOSED" }),
  };
  for (const [name, decoy] of Object.entries(decoys)) {
    const { gh, writes } = issueGh([decoy]);
    assert.equal(raise(gh), "created", name);
    assert.deepEqual(writes, ["label create", "issue create"], `${name}: nothing is written to the other issue`);
  }
});

test("R1: the opener's own issue is reused while it is open, left alone when closed and unchanged, and a new state after it was closed is a new issue", () => {
  const first = issueGh([]);
  assert.equal(raise(first.gh), "created");
  const fingerprint = /auto-update-fingerprint:([0-9a-f]+)/;
  let body = "";
  const record = (args) => { if (args[1] === "create") body = args[args.indexOf("--body") + 1]; return ""; };
  raise((args) => (args[0] === "issue" && args[1] === "list" ? "[]" : record(args)));
  assert.match(body, fingerprint);

  const open = issueGh([issueOf({ body: "an older state", state: "OPEN" })]);
  assert.equal(raise(open.gh), "updated");
  assert.deepEqual(open.writes, ["label create", "issue edit", "issue comment"]);

  const same = issueGh([issueOf({ body, state: "CLOSED" })]);
  assert.equal(raise(same.gh), "unchanged", "closed by a person, same state: not opened again, not noisy");
  assert.deepEqual(same.writes, []);

  const changed = issueGh([issueOf({ body: "an older state", state: "CLOSED" })]);
  assert.equal(raise(changed.gh, { state: "pull request opened, NOT in the merge queue", alert: true }), "created", "closed, but this is a new state and it must be seen");
  assert.deepEqual(changed.writes, ["label create", "issue create"]);
});

test("B-1: the opener finds its own issue the way the real gh does (an App's issue is not found by `--author app/<slug>`): the same call three times is one issue, not three", () => {
  const issues = [];
  const gh = (args) => {
    if (args[0] === "issue" && args[1] === "list") return listIssues(args, issues);
    if (args[0] === "issue" && args[1] === "create") issues.push({ number: issues.length + 1, title: args[args.indexOf("--title") + 1], body: args[args.indexOf("--body") + 1], labels: [{ name: args[args.indexOf("--label") + 1] }], author: APP, state: "OPEN" });
    return "";
  };
  assert.deepEqual([raise(gh), raise(gh), raise(gh)], ["created", "unchanged", "unchanged"]);
  assert.equal(issues.length, 1);
  // The fake itself is honest about what a lookup that finds nothing means.
  assert.equal(listIssues(["issue", "list", "--state", "all", "--author", "app/graphrt-plugins-autoupdate"], issues), "[]", "the filter that does not work for an App");
  assert.equal(JSON.parse(listIssues(["issue", "list", "--state", "all", "--search", 'author:app/graphrt-plugins-autoupdate "Automatic update: acme-crm 1.0.1" in:title'], issues)).length, 1, "the search qualifier that does");
});

test("B-1: another person's issues with the same title do not push the opener's own out of the list", () => {
  const decoys = Array.from({ length: 40 }, (_, index) => issueOf({ number: 100 + index, author: { login: "mallory", is_bot: false }, state: "CLOSED" }));
  const own = issueOf({ number: 7, body: "an older state" });
  const { gh, writes } = issueGh([...decoys, own]);
  assert.equal(raise(gh), "updated");
  assert.deepEqual(writes, ["label create", "issue edit", "issue comment"]);
});

test("B-1/L-1: the lookup lists by label (no search, whose index lags behind the creation of an issue) and never asks the server for `--author app/...`", () => {
  const calls = [];
  raise((args) => { calls.push(args); return args[0] === "issue" && args[1] === "list" ? "[]" : ""; });
  const lists = calls.filter((args) => args[0] === "issue" && args[1] === "list");
  assert.deepEqual(lists.map((args) => args[args.indexOf("--label") + 1]).sort(), ["auto-update-alert", "auto-update-published"]);
  for (const args of lists) {
    assert.equal(args.includes("--search"), false);
    assert.equal(args.includes("--author"), false);
    assert.equal(args[args.indexOf("--state") + 1], "all");
  }
});

test("L-1: an issue created a moment ago is found by the next call: the same state twice is one issue even when a search index would not have it yet", () => {
  const issues = [];
  const gh = (args) => {
    if (args[0] === "issue" && args[1] === "list") {
      assert.equal(args.includes("--search"), false, "a search is what lags");
      return listIssues(args, issues);
    }
    if (args[0] === "issue" && args[1] === "create") issues.push({ number: issues.length + 1, title: args[args.indexOf("--title") + 1], body: args[args.indexOf("--body") + 1], labels: [{ name: args[args.indexOf("--label") + 1] }], author: APP, state: "OPEN" });
    return "";
  };
  assert.deepEqual([raise(gh), raise(gh)], ["created", "unchanged"]);
  assert.equal(issues.length, 1);
});

