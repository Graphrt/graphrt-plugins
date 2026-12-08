import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, SourceUnavailable, advisoryIsOldEnough, createContext, evidenceFor, packagesOfTarball, planPullRequest, readHead, scanHead, verifyAutoYankChange } from "../lib/auto-yank.mjs";
import { autoYankReason, checkAutoYanks, parseAutoYankReason, securityReasonProblem } from "../lib/auto-yanks.mjs";
import { countAddedEntries, entriesUsedLast24h, raiseAlert, renderSummary } from "../lib/auto-yank-report.mjs";
import { run as runShadow } from "../marketplace-yank.mjs";
import { run as runCheck } from "../check-auto-yank.mjs";
import { BASE, MINUTES, NOW, fakeMarketplace, tarballWith, testVerifier } from "./support/fake-marketplace.mjs";

async function withDirectory(action) {
  const directory = mkdtempSync(join(tmpdir(), "auto-yank-"));
  try {
    return await action(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const contextFor = (directory, market, extra = {}) => createContext({ fetch: market.fetch, now: NOW, workDirectory: join(directory, "work"), verifyEnvelope: testVerifier, ...extra });

/** A marketplace with one third-party and one first-party plugin that both ship `bad-pkg@1.0.0`, and one clean third-party plugin. */
function market(extra = {}) {
  return fakeMarketplace({
    plugins: {
      "acme-crm": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0", "zod@3.0.0"] }, "1.1.0": { source: "community", packages: ["zod@3.0.0"] } } },
      "official-one": { versions: { "2.0.0": { source: "official", packages: ["bad-pkg@1.0.0"] } } },
    },
    advisories: { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } },
    osvMatches: { "bad-pkg@1.0.0": ["MAL-2026-1"] },
    ...extra,
  });
}

const official = (name) => name === "official-one";

test("a third-party version that ships a package with a MAL advisory is a candidate, with a reason from the template; a first-party one only an alert", async () => {
  await withDirectory(async (directory) => {
    const fake = market();
    const ctx = contextFor(directory, fake);
    const head = await readHead(ctx);
    const scanned = await scanHead(ctx, head, { official });
    assert.deepEqual(scanned.candidates.map((item) => `${item.plugin}@${item.version}`), ["acme-crm@1.0.0"]);
    assert.equal(scanned.candidates[0].reason, "security:malware: osv MAL-2026-1 in bad-pkg@1.0.0");
    assert.deepEqual(scanned.alerts.map((item) => item.key), ["official-one@2.0.0"]);
    assert.deepEqual(scanned.inventory.thirdParty, { published: 2, checked: 2 });
    assert.deepEqual(scanned.inventory.official, { published: 1, checked: 1 });
    assert.deepEqual(scanned.inventory.unchecked, []);
  });
});

test("an advisory that osv.dev withdrew, one of another ecosystem, and one that names another package are not evidence", async () => {
  await withDirectory(async (directory) => {
    for (const advisories of [
      { "MAL-2026-1": { published: MINUTES(300), withdrawn: MINUTES(100), affected: [{ name: "bad-pkg" }] } },
      { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg", ecosystem: "PyPI" }] } },
      { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "other-pkg" }] } },
    ]) {
      const fake = market({ advisories });
      const ctx = contextFor(directory, fake);
      const scanned = await scanHead(ctx, await readHead(ctx), { official });
      assert.deepEqual(scanned.candidates, []);
      assert.deepEqual(scanned.alerts, []);
    }
    // An advisory id that is not MAL-* (a GHSA, a vulnerability) never yanks.
    const fake = market({ osvMatches: { "bad-pkg@1.0.0": ["GHSA-aaaa-bbbb-cccc"] } });
    const ctx = contextFor(directory, fake);
    assert.deepEqual((await scanHead(ctx, await readHead(ctx), { official })).candidates, []);
  });
});

test("the age gate: too young is waiting, and the pull request needs 30 minutes and a second query, or 3 hours", async () => {
  assert.equal(advisoryIsOldEnough(MINUTES(10), NOW), false);
  assert.equal(advisoryIsOldEnough(MINUTES(45), NOW), false, "45 minutes with no first query");
  assert.equal(advisoryIsOldEnough(MINUTES(45), NOW, MINUTES(31)), true, "45 minutes, first seen 31 minutes ago");
  assert.equal(advisoryIsOldEnough(MINUTES(45), NOW, MINUTES(10)), false, "the second query is too soon after the first");
  assert.equal(advisoryIsOldEnough(MINUTES(20), NOW, MINUTES(100)), false, "younger than 30 minutes never");
  assert.equal(advisoryIsOldEnough(MINUTES(181), NOW), true);
  assert.equal(advisoryIsOldEnough(MINUTES(45), NOW, null, { opening: true }), true, "the workflow may open at 30 minutes");
  assert.equal(advisoryIsOldEnough(MINUTES(20), NOW, null, { opening: true }), false);
  await withDirectory(async (directory) => {
    const fake = market({ advisories: { "MAL-2026-1": { published: MINUTES(10), affected: [{ name: "bad-pkg" }] } } });
    const ctx = contextFor(directory, fake);
    const head = await readHead(ctx);
    assert.equal((await evidenceFor(ctx, head, "acme-crm", "1.0.0", { opening: true })).state, "waiting");
    const young = await scanHead(ctx, head, { official });
    assert.deepEqual(young.candidates, []);
  });
});

test("no action when a source does not answer: osv.dev down, a bad status, the marketplace down", async () => {
  await withDirectory(async (directory) => {
    for (const down of [{ osv: true }, { osvStatus: true }, { blobs: true }]) {
      const fake = market({ down });
      const ctx = contextFor(directory, fake);
      const scanned = await scanHead(ctx, await readHead(ctx), { official });
      assert.deepEqual(scanned.candidates, [], JSON.stringify(down));
      assert.deepEqual(scanned.alerts, []);
      assert.equal(scanned.inventory.notLookedAt.length, 3, "the versions were not looked at, and are no gap");
      assert.deepEqual(scanned.inventory.unchecked, []);
    }
    await assert.rejects(readHead(contextFor(directory, market({ down: { marketplace: true } }))), SourceUnavailable);
  });
});

test("what cannot be trusted is not read: an unsigned head, a statement the head does not pin, a tarball that is not the statement's, a tarball from another place", async () => {
  await withDirectory(async (directory) => {
    await assert.rejects(readHead(contextFor(directory, market({ down: { unsignedHead: true } }))), /signature/);
    const cases = {
      "statement not pinned": { pin: "0".repeat(64) },
      "forged statement signature": { signature: "forged" },
      "tarball with another sha256": { sha256: "1".repeat(64) },
      "tarball from another host": { tarballUrl: "https://evil.example/x.tar.gz" },
    };
    for (const [name, info] of Object.entries(cases)) {
      const fake = fakeMarketplace({
        plugins: { "acme-crm": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0"], ...info } } } },
        advisories: { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } }, osvMatches: { "bad-pkg@1.0.0": ["MAL-2026-1"] },
      });
      const ctx = contextFor(directory, fake);
      const scanned = await scanHead(ctx, await readHead(ctx), { official });
      assert.deepEqual(scanned.candidates, [], name);
      assert.equal(scanned.inventory.unchecked.length, 1, name);
      assert.equal(scanned.inventory.thirdParty.checked, 0, name);
    }
  });
});

test("the packages come from the tarball itself: node_modules, scoped names, the lockfile, nothing deeper; odd names are counted, not asked about", () => {
  const bytes = tarballWith("acme", ["a@1.0.0", "@scope/b@2.0.0-rc.1"]);
  const { packages, skipped } = packagesOfTarball(bytes);
  assert.deepEqual(packages, ["@scope/b@2.0.0-rc.1", "a@1.0.0"]);
  assert.equal(skipped, 0);
});

test("limits and the queue: 50 in a pull request, 200 in 24 hours, the rest waits for the next run; an alert from 25", () => {
  const candidates = Array.from({ length: 60 }, (_, index) => ({ plugin: `p${String(index).padStart(2, "0")}`, version: "1.0.0" }));
  const first = planPullRequest(candidates, { usedLast24h: 0 });
  assert.equal(first.selected.length, LIMITS.perPullRequest);
  assert.equal(first.queued.length, 10);
  assert.equal(first.alert, true);
  assert.deepEqual(first.queued[0], candidates[50], "what waits is what comes next in the order");
  const nearly = planPullRequest(candidates, { usedLast24h: 190 });
  assert.equal(nearly.selected.length, 10);
  assert.equal(nearly.queued.length, 50);
  assert.equal(planPullRequest(candidates, { usedLast24h: 200 }).selected.length, 0);
  assert.equal(planPullRequest(candidates.slice(0, 2), { usedLast24h: 0 }).alert, false);
});

test("the used count reads the repository: pull requests of the App in 24 hours, closed ones too, and leaves out the one being checked", () => {
  const patch = '@@ -1,4 +1,8 @@\n+    "acme": {\n+      "1.0.0": "security:malware: osv MAL-1 in a@1.0.0",\n+      "1.1.0": "security:malware: osv MAL-1 in a@1.0.0"\n+    }\n';
  assert.equal(countAddedEntries(patch), 2);
  assert.equal(countAddedEntries('+      "1.0.0": "an ordinary reason"'), 0);
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pr") return JSON.stringify([{ number: 11 }, { number: 12 }, { number: 13 }]);
    return JSON.stringify([patch]);
  };
  assert.equal(entriesUsedLast24h(gh, { repository: "O/R", author: "app/x", now: NOW }), 6);
  assert.equal(entriesUsedLast24h(gh, { repository: "O/R", author: "app/x", now: NOW, excludePullRequest: 12 }), 4);
  assert.match(calls[0], /--state all/, "closed pull requests are counted");
});

test("the reason is from the template: the shape and the alphabet are fixed, and anything else is refused", () => {
  assert.equal(autoYankReason([{ id: "MAL-2026-2", package: "b@1.0.0" }, { id: "MAL-2026-1", package: "a@2.0.0" }]), "security:malware: osv MAL-2026-1 in a@2.0.0 (+1 more)");
  assert.deepEqual(parseAutoYankReason("security:malware: osv MAL-1 in @scope/pkg@1.0.0"), { id: "MAL-1", package: "@scope/pkg@1.0.0", more: 0 });
  for (const bad of ["security:malware: osv MAL-1 in a@1.0.0 and `x`", "security:malware: osv MAL-1 in a@1.0.0\nmore", " security:malware: osv MAL-1 in a@1.0.0", "security:malware: osv GHSA-1 in a@1.0.0", "security:malware: osv MAL-1 in [x](http://e.co)@1", "security:malware: osv MAL-1 in a b@1.0.0", "Security:malware: osv MAL-1 in a@1.0.0"]) assert.equal(parseAutoYankReason(bad), null, bad);
  assert.throws(() => autoYankReason([{ id: "MAL-1", package: "a b@1.0.0" }]));
  assert.throws(() => autoYankReason([{ id: "MAL-1\n", package: "a@1.0.0" }]));
  assert.equal(securityReasonProblem("security:malware: x"), null);
  assert.equal(securityReasonProblem("security:other: x"), null);
  assert.equal(securityReasonProblem("an ordinary reason"), null);
  for (const bad of ["security:", "security:malware:", "security:malware:x", "security:vuln: x", "security: x"]) assert.ok(securityReasonProblem(bad), bad);
  const checked = checkAutoYanks({ schema: 1, plugins: { good: { "1.0.0": "security:malware: osv MAL-1 in a@1.0.0" }, bad: { "1.0.0": "free text" }, "Bad Name": { "1.0.0": "x" }, worse: { "not-a-version": "security:malware: osv MAL-1 in a@1.0.0" } } });
  assert.deepEqual(Object.keys(checked.plugins), ["good"]);
  assert.equal(checked.ignored.length, 3);
  assert.equal(checkAutoYanks({ schema: 2, plugins: {} }).ignored.length, 1);
  assert.equal(checkAutoYanks([]).ignored.length, 1);
});

// ---- the check ----

const REASON = "security:malware: osv MAL-2026-1 in bad-pkg@1.0.0";
const emptyFile = { schema: 1, plugins: {} };
const fileWith = (entries) => ({ schema: 1, plugins: entries });

async function check(directory, fake, input, extra = {}) {
  const ctx = contextFor(directory, fake, extra);
  return verifyAutoYankChange(ctx, { baseFile: emptyFile, changedFiles: ["marketplace-auto-yanks.json"], firstSeenAt: MINUTES(60), isOfficial: official, ...input });
}

test("the check accepts a pull request whose every added yank it can recompute, and refuses each forgery", async () => {
  await withDirectory(async (directory) => {
    const fake = market();
    const good = fileWith({ "acme-crm": { "1.0.0": REASON } });
    assert.deepEqual(await check(directory, fake, { newFile: good }), []);
    const refused = async (newFile, input = {}, market2 = fake) => (await check(directory, market2, { newFile, ...input })).join(" | ");
    // The evidence is not there.
    assert.match(await refused(fileWith({ "acme-crm": { "1.1.0": "security:malware: osv MAL-2026-1 in bad-pkg@1.0.0" } })), /evidence is not there \(clean\)/);
    // A reason that is not the template's, or that names evidence that is not there.
    assert.match(await refused(fileWith({ "acme-crm": { "1.0.0": "security:malware: it is bad, trust me" } })), /not the template's/);
    assert.match(await refused(fileWith({ "acme-crm": { "1.0.0": "security:malware: osv MAL-2026-9 in bad-pkg@1.0.0" } })), /names evidence that is not there/);
    assert.match(await refused(fileWith({ "acme-crm": { "1.0.0": "security:malware: osv MAL-2026-1 in bad-pkg@1.0.0 (+5 more)" } })), /names evidence that is not there/);
    // A version the head does not pin, a plugin that is not there.
    assert.match(await refused(fileWith({ "acme-crm": { "9.9.9": REASON } })), /not pinned by the signed head/);
    assert.match(await refused(fileWith({ "ghost": { "1.0.0": REASON } })), /not pinned by the signed head/);
    // A first-party plugin is never yanked by this path.
    assert.match(await refused(fileWith({ "official-one": { "2.0.0": REASON } })), /first-party plugin/);
    // Already yanked (by the head, or by the human state).
    assert.match(await refused(good, { isYanked: () => true }), /already yanked/);
    // Another file, an edit, a missing file.
    assert.match(await refused(good, { changedFiles: ["marketplace-auto-yanks.json", "marketplace-state.json"] }), /marketplace-state\.json, which this path may not change/);
    assert.match(await refused(good, { changedFiles: ["marketplace-auto-yanks.json", ".github/workflows/ci.yml"] }), /may not change/);
    assert.match(await refused(fileWith({ "acme-crm": { "1.0.0": "security:malware: osv MAL-2026-1 in bad-pkg@1.0.0" } }), { baseFile: fileWith({ "acme-crm": { "1.0.0": "security:malware: osv MAL-2026-2 in bad-pkg@1.0.0" } }) }), /edited, not added/);
    assert.match(await refused({ schema: 2, plugins: {} }), /not schema 1/);
    // Limits.
    assert.match(await refused(good, { usedLast24h: 200 }), /more than 200/);
    // A suppression made by a person.
    assert.match(await refused(good, { baseSuppressions: [{ plugin: "acme-crm", version: "1.0.0", advisory: "MAL-2026-1" }] }), /evidence is not there \(suppressed\)/);
    // The age gate, at the check: a young advisory, then 45 minutes old with the first query 10 or 60 minutes ago.
    const young = market({ advisories: { "MAL-2026-1": { published: MINUTES(45), affected: [{ name: "bad-pkg" }] } } });
    assert.match(await refused(good, { firstSeenAt: MINUTES(10) }, young), /\(waiting\)/);
    assert.deepEqual(await check(directory, young, { newFile: good, firstSeenAt: MINUTES(40) }), []);
    const tooYoung = market({ advisories: { "MAL-2026-1": { published: MINUTES(10), affected: [{ name: "bad-pkg" }] } } });
    assert.match(await refused(good, { firstSeenAt: MINUTES(100) }, tooYoung), /\(waiting\)/);
  });
});

test("the check fails closed when it cannot recompute: osv.dev down, the marketplace down, an unsigned head, a tarball that is not the statement's", async () => {
  await withDirectory(async (directory) => {
    const good = fileWith({ "acme-crm": { "1.0.0": REASON } });
    assert.match((await check(directory, market({ down: { osv: true } }), { newFile: good })).join(), /a source did not answer/);
    assert.match((await check(directory, market({ down: { osvStatus: true } }), { newFile: good })).join(), /a source did not answer/);
    assert.match((await check(directory, market({ down: { blobs: true } }), { newFile: good })).join(), /a source did not answer/);
    assert.match((await check(directory, market({ down: { marketplace: true } }), { newFile: good })).join(), /signed head cannot be read/);
    assert.match((await check(directory, market({ down: { unsignedHead: true } }), { newFile: good })).join(), /signed head cannot be read/);
    const swapped = fakeMarketplace({
      plugins: { "acme-crm": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0"], sha256: "2".repeat(64) } } } },
      advisories: { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } }, osvMatches: { "bad-pkg@1.0.0": ["MAL-2026-1"] },
    });
    assert.match((await check(directory, swapped, { newFile: good })).join(), /not the one the signed statement pins/);
  });
});

test("a removal is a person's pull request: an approving review of a maintainer and a suppression, in the same pull request, and only then another file is allowed", async () => {
  await withDirectory(async (directory) => {
    const fake = market();
    const baseFile = fileWith({ "acme-crm": { "1.0.0": REASON } });
    const base = { baseFile, newFile: emptyFile, changedFiles: ["marketplace-auto-yanks.json", "yank-suppressions.json"] };
    const suppression = { plugin: "acme-crm", version: "1.0.0", advisory: "MAL-2026-1" };
    assert.deepEqual(await check(directory, fake, { ...base, maintainerApproved: true, newSuppressions: [suppression] }), []);
    assert.match((await check(directory, fake, { ...base, maintainerApproved: false, newSuppressions: [suppression] })).join(), /without an approving review/);
    assert.match((await check(directory, fake, { ...base, maintainerApproved: true, newSuppressions: [] })).join(), /without a suppression/);
    assert.match((await check(directory, fake, { ...base, maintainerApproved: true, baseSuppressions: [suppression], newSuppressions: [suppression] })).join(), /without a suppression/, "a suppression that was already there is not this pull request's");
    // Without a removal, the suppressions file is not for this path.
    assert.match((await check(directory, fake, { newFile: fileWith({ "acme-crm": { "1.0.0": REASON } }), changedFiles: ["marketplace-auto-yanks.json", "yank-suppressions.json"] })).join(), /yank-suppressions\.json, which this path may not change/);
  });
});

test("the check script: a pull request that does not touch the file passes; a forged one fails; the count reads the repository", async () => {
  await withDirectory(async (directory) => {
    const write = (name, value) => {
      const path = join(directory, name);
      writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
      return path;
    };
    const root = join(directory, "root");
    mkdirSync(join(root, "official-one"), { recursive: true });
    writeFileSync(join(root, "official-one", "graphrt-plugin.json"), "{}");
    writeFileSync(join(root, "marketplace-state.json"), '{"plugins": {}, "skills": {}}');
    const gh = (args) => (args[0] === "pr" ? "[]" : "[]");
    const quiet = () => {};
    const options = (changed, newFile) => ({
      root, log: quiet, gh, environment: {}, ctxOptions: { fetch: market().fetch, now: NOW, verifyEnvelope: testVerifier },
      argumentList: ["--changed-files", write("changed.txt", changed.join("\n")), "--base-file", write("base.json", emptyFile), "--new-file", write("new.json", newFile), "--base-suppressions", write("bs.json", { suppressions: [] }), "--new-suppressions", write("ns.json", { suppressions: [] }), "--pull-request", "7", "--pull-request-created-at", MINUTES(60), "--approved", "false"],
    });
    assert.equal((await runCheck(options(["README.md"], emptyFile))).exitCode, 0);
    const accepted = await runCheck(options(["marketplace-auto-yanks.json"], fileWith({ "acme-crm": { "1.0.0": REASON } })));
    assert.deepEqual([accepted.exitCode, accepted.problems], [0, []]);
    const forged = await runCheck(options(["marketplace-auto-yanks.json"], fileWith({ "acme-crm": { "1.1.0": REASON }, "official-one": { "2.0.0": REASON } })));
    assert.equal(forged.exitCode, 1);
    assert.equal(forged.problems.length, 2);
    // The count cannot be read: the check fails, it does not assume zero.
    const broken = await runCheck({ ...options(["marketplace-auto-yanks.json"], fileWith({ "acme-crm": { "1.0.0": REASON } })), gh: () => { throw new Error("gh failed"); } });
    assert.equal(broken.exitCode, 1);
    assert.match(broken.problems[0], /count of the last 24 hours cannot be read/);
  });
});

// ---- the shadow run ----

test("the shadow run reports candidates in the summary and the artifact, raises one alert issue, opens no pull request, and is red", async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, "root");
    mkdirSync(join(root, "official-one"), { recursive: true });
    writeFileSync(join(root, "official-one", "graphrt-plugin.json"), "{}");
    writeFileSync(join(root, "marketplace-state.json"), '{"plugins": {}, "skills": {}}');
    const ghCalls = [];
    let issues = "[]";
    const gh = (args) => {
      ghCalls.push(args.join(" "));
      if (args[0] === "pr" && args[1] === "list") return "[]";
      if (args[0] === "issue" && args[1] === "list") return issues;
      if (args[0] === "issue" && args[1] === "create") {
        issues = JSON.stringify([{ number: 5, title: "Automatic yank: candidates (shadow mode)" }]);
        return "";
      }
      return "";
    };
    const summary = join(directory, "summary.md");
    const artifacts = join(directory, "artifacts");
    const logs = [];
    const options = { root, gh, log: (line) => logs.push(line), environment: { GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: "O/R" }, ctxOptions: { fetch: market().fetch, now: NOW, verifyEnvelope: testVerifier }, argumentList: ["--artifact-dir", artifacts] };
    const first = await runShadow(options);
    assert.equal(first.exitCode, 1);
    const text = readFileSync(summary, "utf8");
    assert.match(text, /Automatic yank, shadow mode/);
    assert.match(text, /`acme-crm@1\.0\.0`: `security:malware: osv MAL-2026-1 in bad-pkg@1\.0\.0`/);
    assert.match(text, /Third-party: 2 of 2 published versions checked \(100%\)/);
    assert.match(text, /First-party versions with a malware advisory[\s\S]*`official-one@2\.0\.0`/);
    const artifact = JSON.parse(readFileSync(join(artifacts, "auto-yank-candidates.json"), "utf8"));
    assert.equal(artifact.candidates.length, 1);
    assert.ok(ghCalls.some((call) => call.startsWith("issue create")));
    const second = await runShadow(options);
    assert.equal(second.exitCode, 1);
    assert.ok(ghCalls.some((call) => call.startsWith("issue comment 5")), "the alert is updated, not duplicated");
    assert.equal(ghCalls.filter((call) => call.startsWith("issue create")).length, 1);
    assert.ok(!ghCalls.some((call) => /^pr (create|merge|edit)|--add-label|api .*(git|contents|merge)/.test(call)), "shadow mode opens no pull request and changes nothing");
    // With MARKETPLACE_AUTOYANK=1 the version is still shadow.
    const on = await runShadow({ ...options, environment: { ...options.environment, MARKETPLACE_AUTOYANK: "1" } });
    assert.equal(on.exitCode, 1);
    assert.ok(logs.some((line) => /is not in this version/.test(line)));
  });
});

test("the shadow run: nothing to report is green with no issue; osv.dev down is no action and green; a head that does not verify is an error", async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, "root");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "marketplace-state.json"), '{"plugins": {}, "skills": {}}');
    const ghCalls = [];
    const gh = (args) => {
      ghCalls.push(args[0]);
      return args[0] === "pr" || args[1] === "list" ? "[]" : "";
    };
    const base = { root, gh, log: () => {}, environment: { GITHUB_REPOSITORY: "O/R" }, argumentList: [] };
    const clean = fakeMarketplace({ plugins: { "acme-crm": { versions: { "1.0.0": { source: "community", packages: ["zod@3.0.0"] } } } } });
    const green = await runShadow({ ...base, ctxOptions: { fetch: clean.fetch, now: NOW, verifyEnvelope: testVerifier } });
    assert.equal(green.exitCode, 0);
    assert.ok(!ghCalls.includes("issue"), "no issue without a finding");
    const osvDown = await runShadow({ ...base, ctxOptions: { fetch: market({ down: { osv: true } }).fetch, now: NOW, verifyEnvelope: testVerifier } });
    assert.equal(osvDown.exitCode, 0);
    const marketDown = await runShadow({ ...base, ctxOptions: { fetch: market({ down: { marketplace: true } }).fetch, now: NOW, verifyEnvelope: testVerifier } });
    assert.deepEqual([marketDown.exitCode, marketDown.noAction], [0, true]);
    await assert.rejects(runShadow({ ...base, ctxOptions: { fetch: market({ down: { unsignedHead: true } }).fetch, now: NOW, verifyEnvelope: testVerifier } }), /signature/);
  });
});

test("the alert issue is one issue, created once and then updated; a summary escapes what comes from a plugin or an advisory", () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    return args[1] === "list" ? "[]" : "";
  };
  assert.equal(raiseAlert(gh, { repository: "O/R", body: "b", hasFindings: false }), "none");
  assert.equal(raiseAlert(gh, { repository: "O/R", body: "b", hasFindings: true }), "created");
  const summary = renderSummary({ mode: "shadow", inventory: { official: { published: 0, checked: 0 }, thirdParty: { published: 1, checked: 0 }, unchecked: [{ key: "[x](http://e.co)@1.0.0", origin: "third-party", why: "@octocat fixes #1" }], notLookedAt: [] }, candidates: [{ plugin: "`a", version: "1", reason: "r" }], queued: [], alerts: [], usedLast24h: 0, generatedAt: "now", headSeq: 1 });
  assert.match(summary, /`\[x\]\(http:\/\/e\.co\)@1\.0\.0`/);
  assert.match(summary, /`@octocat fixes #1`/);
  assert.doesNotMatch(summary.replace(/`[^`\n]*`/g, ""), /octocat|e\.co/);
});
