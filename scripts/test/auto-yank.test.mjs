import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTarGz } from "../lib/tar-archive.mjs";
import { LIMITS, SourceUnavailable, advisoryIsOldEnough, createContext, evidenceFor, packagesOfTarball, planPullRequest, readHead, scanHead, verifyAutoYankChange } from "../lib/auto-yank.mjs";
import { autoYankReason, checkAutoYanks, parseAutoYankReason, securityReasonProblem } from "../lib/auto-yanks.mjs";
import { addedEntryCount, entriesUsedLast24h, fingerprintOf, raiseAlert, renderSummary } from "../lib/auto-yank-report.mjs";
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

test("the used count reads the repository: the entries pull requests of the App added in 24 hours, closed ones too, counted from the JSON and not from patch lines", () => {
  const file = (entries) => JSON.stringify({ schema: 1, plugins: entries });
  const files = {
    base11: file({}), head11: file({ acme: { "1.0.0": "security:malware: osv MAL-1 in a@1.0.0", "1.1.0": "security:malware: osv MAL-1 in a@1.0.0" } }),
    base12: file({ acme: { "1.0.0": "x" } }), head12: JSON.stringify({ schema: 1, plugins: { acme: { "1.0.0": "x" }, beta: { "2.0.0": "r" } } }),
    base13: file({}), head13: `\uFEFF${file({ gamma: { "3.0.0": "r" } })}`,
  };
  assert.equal(addedEntryCount(file({}), "{not json"), 0);
  assert.equal(addedEntryCount(file({ a: { "1.0.0": "x" } }), file({ a: { "1.0.0": "x" }, b: { "1.0.0": "y" } })), 1);
  assert.equal(addedEntryCount("", file({ a: { "1.0.0": "x", "1.1.0": "x" } })), 2, "a file written on one line counts every entry");
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pr") return JSON.stringify([{ number: 11 }, { number: 12 }, { number: 13 }]);
    const pull = /pulls\/(\d+)/.exec(args[1]);
    if (pull) return JSON.stringify({ base: `base${pull[1]}`, head: `head${pull[1]}` });
    const content = /ref=(base|head)(\d+)/.exec(args[1]);
    return Buffer.from(files[`${content[1]}${content[2]}`]).toString("base64");
  };
  assert.equal(entriesUsedLast24h(gh, { repository: "O/R", author: "app/x", now: NOW }), 4);
  assert.equal(entriesUsedLast24h(gh, { repository: "O/R", author: "app/x", now: NOW, excludePullRequest: 11 }), 2);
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
      argumentList: ["--changed-files", write("changed.ndjson", changed.map((filename) => JSON.stringify(typeof filename === "string" ? { filename, status: "modified" } : filename)).join("\n")), "--base-mode", "100644", "--new-mode", "100644", "--base-file", write("base.json", emptyFile), "--new-file", write("new.json", newFile), "--base-suppressions", write("bs.json", { suppressions: [] }), "--new-suppressions", write("ns.json", { suppressions: [] }), "--pull-request", "7", "--pull-request-created-at", MINUTES(60), "--approved", "false"],
    });
    assert.equal((await runCheck(options(["README.md"], emptyFile))).exitCode, 0);
    // A rename, a removal, a copy, a symlink and a mode change of the file are refused, and a rename is seen by its OLD name.
    const refused = async (change, modes = {}) => {
      const run = options([change], emptyFile);
      if (modes.newMode !== undefined) run.argumentList[run.argumentList.indexOf("--new-mode") + 1] = modes.newMode;
      if (modes.baseMode !== undefined) run.argumentList[run.argumentList.indexOf("--base-mode") + 1] = modes.baseMode;
      return runCheck(run);
    };
    const renamed = await refused({ filename: "yanks-moved.json", previous_filename: "marketplace-auto-yanks.json", status: "renamed" });
    assert.equal(renamed.applicable, true, "the old name of a rename is a touch of the file");
    assert.equal(renamed.exitCode, 1);
    assert.match(renamed.problems.join("\n"), /renamed or moved/);
    assert.match((await refused({ filename: "marketplace-auto-yanks.json", status: "removed" })).problems.join("\n"), /is removed/);
    assert.match((await refused({ filename: "marketplace-auto-yanks.json", status: "copied", previous_filename: "other.json" })).problems.join("\n"), /copied/);
    assert.match((await refused({ filename: "other.json", previous_filename: "marketplace-auto-yanks.json", status: "removed" })).problems.join("\n"), /is removed/);
    assert.match((await refused({ filename: "marketplace-auto-yanks.json", status: "modified" }, { newMode: "120000" })).problems.join("\n"), /not a regular file/);
    assert.match((await refused({ filename: "marketplace-auto-yanks.json", status: "modified" }, { newMode: "100755" })).problems.join("\n"), /not a regular file/);
    assert.match((await refused({ filename: "marketplace-auto-yanks.json", status: "modified" }, { baseMode: "100755", newMode: "100644" })).problems.join("\n"), /mode of marketplace-auto-yanks.json changes/);
    assert.match((await refused({ filename: "marketplace-auto-yanks.json", status: "modified" }, { newMode: "" })).problems.join("\n"), /not in the pull request any more|not schema 1/);
    // A list of changed files that cannot be read fails.
    const garbled = options(["marketplace-auto-yanks.json"], emptyFile);
    writeFileSync(garbled.argumentList[1], "not json\n");
    assert.equal((await runCheck(garbled)).exitCode, 1);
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
    let issue = null;
    const gh = (args) => {
      ghCalls.push(args.join(" "));
      if (args[0] === "pr" && args[1] === "list") return "[]";
      if (args[0] === "issue" && args[1] === "list") return JSON.stringify(issue ? [issue] : []);
      if (args[0] === "issue" && args[1] === "create") {
        issue = { number: 5, title: "Automatic yank: needs a look", body: args[args.indexOf("--body") + 1] };
        return "";
      }
      if (args[0] === "issue" && args[1] === "edit") {
        issue = { ...issue, body: args[args.indexOf("--body") + 1] };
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
    assert.equal(ghCalls.filter((call) => call.startsWith("issue create")).length, 1, "one issue");
    assert.ok(!ghCalls.some((call) => call.startsWith("issue comment") || call.startsWith("issue edit")), "the same findings are not commented again every run");
    // The findings change (the advisory is new): the issue is edited and commented once.
    const other = fakeMarketplace({ plugins: { "other-plug": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0"] } } } }, advisories: { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } }, osvMatches: { "bad-pkg@1.0.0": ["MAL-2026-1"] } });
    await runShadow({ ...options, ctxOptions: { fetch: other.fetch, now: NOW, verifyEnvelope: testVerifier } });
    assert.equal(ghCalls.filter((call) => call.startsWith("issue comment 5")).length, 1, "a different candidate is one comment");
    assert.equal(ghCalls.filter((call) => call.startsWith("issue edit 5")).length, 1);
    assert.ok(!ghCalls.some((call) => /^pr (create|merge|edit)|--add-label|api .*(git|contents|merge)/.test(call)), "shadow mode opens no pull request and changes nothing");
    // With MARKETPLACE_AUTOYANK=1 and no token of the App it is still shadow.
    const on = await runShadow({ ...options, environment: { ...options.environment, MARKETPLACE_AUTOYANK: "1" } });
    assert.equal(on.exitCode, 1);
    assert.ok(logs.some((line) => /without a token of the yank App/.test(line)));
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
  assert.equal(raiseAlert(gh, { repository: "O/R", body: "b", hasFindings: false, fingerprint: "0".repeat(16) }), "none");
  assert.equal(raiseAlert(gh, { repository: "O/R", body: "b", hasFindings: true, fingerprint: "0".repeat(16) }), "created");
  assert.ok(calls.some((call) => call.startsWith("label create")), "the label is created when there is none");
  assert.equal(fingerprintOf({ candidates: [{ plugin: "a", version: "1", reason: "r" }], alerts: [], unchecked: [] }), fingerprintOf({ candidates: [{ plugin: "a", version: "1", reason: "r" }], alerts: [], unchecked: [] }));
  assert.notEqual(fingerprintOf({ candidates: [{ plugin: "a", version: "1", reason: "r" }], alerts: [], unchecked: [] }), fingerprintOf({ candidates: [{ plugin: "a", version: "2", reason: "r" }], alerts: [], unchecked: [] }));
  const summary = renderSummary({ mode: "shadow", inventory: { official: { published: 0, checked: 0 }, thirdParty: { published: 1, checked: 0 }, unchecked: [{ key: "[x](http://e.co)@1.0.0", origin: "third-party", why: "@octocat fixes #1" }], notLookedAt: [] }, candidates: [{ plugin: "`a", version: "1", reason: "r" }], queued: [], alerts: [], usedLast24h: 0, generatedAt: "now", headSeq: 1 });
  assert.match(summary, /`\[x\]\(http:\/\/e\.co\)@1\.0\.0`/);
  assert.match(summary, /`@octocat fixes #1`/);
  assert.doesNotMatch(summary.replace(/`[^`\n]*`/g, ""), /octocat|e\.co/);
});

// ---- the review of PR 204 ----

function tarballOf(entriesByPath) {
  return createTarGz([{ path: "acme", type: "directory" }, ...Object.entries(entriesByPath).map(([path, content]) => ({ path: `acme/${path}`, type: "file", content: Buffer.from(content) }))], { mtimeSeconds: 1_700_000_000 });
}

test("a lock entry that is dev, optional, peer, devOptional or a link is not counted as installed; only the installed tree and the lock entries npm ci installs are", () => {
  const lock = { lockfileVersion: 3, packages: {
    "": { name: "acme" },
    "node_modules/runtime": { version: "1.0.0" },
    "node_modules/devtool": { version: "2.0.0", dev: true },
    "node_modules/optionalnative": { version: "3.0.0", optional: true },
    "node_modules/peerdep": { version: "4.0.0", peer: true },
    "node_modules/devopt": { version: "5.0.0", devOptional: true },
    "node_modules/linked": { version: "6.0.0", link: true },
    "node_modules/runtime/node_modules/nested": { version: "7.0.0" },
  } };
  const { packages } = packagesOfTarball(tarballOf({ "package-lock.json": JSON.stringify(lock) }));
  assert.deepEqual(packages, ["nested@7.0.0", "runtime@1.0.0"]);
  // An optional package that IS installed (in the tarball) is counted, through the installed tree.
  const installed = packagesOfTarball(tarballOf({ "package-lock.json": JSON.stringify(lock), "node_modules/optionalnative/package.json": JSON.stringify({ name: "optionalnative", version: "3.0.0" }) }));
  assert.ok(installed.packages.includes("optionalnative@3.0.0"));
  assert.ok(!installed.packages.includes("devtool@2.0.0"));
});

test("a dev-only package with a MAL advisory does not yank a plugin that does not ship it", async () => {
  await withDirectory(async (directory) => {
    const bytes = tarballOf({ "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/bad-pkg": { version: "1.0.0", dev: true }, "node_modules/zod": { version: "3.0.0" } } }) });
    const fake = fakeMarketplace({
      plugins: { "acme-crm": { versions: { "1.0.0": { source: "community", bytes } } } },
      advisories: { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } }, osvMatches: { "bad-pkg@1.0.0": ["MAL-2026-1"] },
    });
    const ctx = contextFor(directory, fake);
    const scanned = await scanHead(ctx, await readHead(ctx), { official });
    assert.deepEqual(scanned.candidates, []);
    assert.equal(scanned.inventory.thirdParty.checked, 1);
  });
});

test("a byte order mark is dropped, and entries that cannot be read are reported as a coverage gap, not silently skipped", async () => {
  const bom = (value) => `﻿${JSON.stringify(value)}`;
  const { packages, skipped } = packagesOfTarball(tarballOf({ "node_modules/bad-pkg/package.json": bom({ name: "bad-pkg", version: "1.0.0" }) }));
  assert.deepEqual([packages, skipped], [["bad-pkg@1.0.0"], 0], "the package behind a BOM is found");
  const odd = packagesOfTarball(tarballOf({ "node_modules/a/package.json": "{not json", "node_modules/b/package.json": JSON.stringify({ name: "b b", version: "1.0.0" }), "node_modules/c/package.json": JSON.stringify({ name: "c" }) }));
  assert.equal(odd.skipped, 3);
  await withDirectory(async (directory) => {
    const bytes = tarballOf({ "node_modules/a/package.json": "{not json", "node_modules/zod/package.json": JSON.stringify({ name: "zod", version: "3.0.0" }) });
    const fake = fakeMarketplace({ plugins: { "acme-crm": { versions: { "1.0.0": { source: "community", bytes } } } } });
    const ctx = contextFor(directory, fake);
    const scanned = await scanHead(ctx, await readHead(ctx), { official });
    assert.equal(scanned.inventory.thirdParty.checked, 0, "not counted as checked");
    assert.equal(scanned.inventory.unchecked.length, 1);
    assert.match(scanned.inventory.unchecked[0].why, /1 entries of the tarball could not be read/);
  });
});

test("a package version longer than a reason can name is a coverage gap of that version, and the rest of the run goes on", async () => {
  await withDirectory(async (directory) => {
    const long = `1.0.0-${"a".repeat(59)}`;
    assert.equal(long.length, 65);
    assert.deepEqual(packagesOfTarball(tarballWith("acme", [`bad-pkg@${long}`, `edge@${long.slice(0, 64)}`])).packages, [`edge@${long.slice(0, 64)}`]);
    const fake = fakeMarketplace({
      plugins: {
        "acme-crm": { versions: { "1.0.0": { source: "community", packages: [`bad-pkg@${long}`] } } },
        "beta-tool": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0"] } } },
      },
      advisories: { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } },
      osvMatches: { [`bad-pkg@${long}`]: ["MAL-2026-1"], "bad-pkg@1.0.0": ["MAL-2026-1"] },
    });
    const ctx = contextFor(directory, fake);
    const scanned = await scanHead(ctx, await readHead(ctx), { official });
    assert.deepEqual(scanned.candidates.map((item) => item.plugin), ["beta-tool"]);
    assert.deepEqual(scanned.inventory.unchecked.map((item) => item.key), ["acme-crm@1.0.0"]);
  });
});

test("a version whose reason cannot be built (an advisory id out of shape, a cached package list from before) is unchecked, not the end of the run", async () => {
  await withDirectory(async (directory) => {
    const id = `MAL-2026-${"9".repeat(60)}`;
    const fake = fakeMarketplace({
      plugins: {
        "acme-crm": { versions: { "1.0.0": { source: "community", packages: ["odd-pkg@1.0.0"] } } },
        "beta-tool": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0"] } } },
      },
      advisories: { [id]: { published: MINUTES(300), affected: [{ name: "odd-pkg" }] }, "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } },
      osvMatches: { "odd-pkg@1.0.0": [id], "bad-pkg@1.0.0": ["MAL-2026-1"] },
    });
    const ctx = contextFor(directory, fake);
    const scanned = await scanHead(ctx, await readHead(ctx), { official });
    assert.deepEqual(scanned.candidates.map((item) => item.plugin), ["beta-tool"]);
    assert.deepEqual(scanned.inventory.unchecked.map((item) => item.key), ["acme-crm@1.0.0"]);
    assert.equal(scanned.inventory.thirdParty.checked, 1);
  });
});

test("the questions to osv.dev follow the distinct packages, and a package found clean a moment ago is not asked about again", async () => {
  await withDirectory(async (directory) => {
    const many = { "acme-one": { versions: { "1.0.0": { source: "community", packages: ["zod@3.0.0", "left@1.0.0"] }, "1.1.0": { source: "community", packages: ["zod@3.0.0", "left@1.0.0"] } } }, "acme-two": { versions: { "1.0.0": { source: "community", packages: ["zod@3.0.0", "right@2.0.0"] } } } };
    const fake = fakeMarketplace({ plugins: many });
    const queried = () => fake.calls.filter((call) => call.method === "POST").length;
    const ctx = contextFor(directory, fake);
    const head = await readHead(ctx);
    const cache = join(directory, "cache");
    await scanHead(ctx, head, { official, cacheDirectory: cache });
    assert.equal(queried(), 1, "three versions, three distinct packages, one batch");
    const later = contextFor(directory, fake, { now: new Date(NOW.getTime() + 10 * 60_000) });
    await scanHead(later, head, { official, cacheDirectory: cache });
    assert.equal(queried(), 1, "ten minutes later nothing is asked again");
    const muchLater = contextFor(directory, fake, { now: new Date(NOW.getTime() + 31 * 60_000) });
    await scanHead(muchLater, head, { official, cacheDirectory: cache });
    assert.equal(queried(), 2, "after 30 minutes it is asked again");
    // The check never uses a cache: it asks every time.
    await check(directory, fake, { newFile: fileWith({ "acme-one": { "1.0.0": REASON } }) });
    assert.ok(queried() >= 3);
  });
});

test("a package with an advisory is never cached as clean, so it is asked about at every tick", async () => {
  await withDirectory(async (directory) => {
    const fake = market();
    const ctx = contextFor(directory, fake);
    const head = await readHead(ctx);
    const cache = join(directory, "cache");
    const first = await scanHead(ctx, head, { official, cacheDirectory: cache });
    const second = await scanHead(contextFor(directory, fake, { now: new Date(NOW.getTime() + 10 * 60_000) }), head, { official, cacheDirectory: cache });
    assert.deepEqual(first.candidates.map((item) => item.plugin), ["acme-crm"]);
    assert.deepEqual(second.candidates.map((item) => item.plugin), ["acme-crm"]);
    assert.ok(!Object.keys(JSON.parse(readFileSync(join(cache, "osv-clean.json"), "utf8"))).includes("bad-pkg@1.0.0"));
  });
});

test("the age of an advisory counts from its last modification too, so a just-extended old advisory waits", () => {
  assert.equal(advisoryIsOldEnough(MINUTES(1000), NOW, null, { modified: MINUTES(1000) }), true);
  assert.equal(advisoryIsOldEnough(MINUTES(1000), NOW, null, { modified: MINUTES(20) }), false, "extended 20 minutes ago");
  assert.equal(advisoryIsOldEnough(MINUTES(1000), NOW, MINUTES(100), { modified: MINUTES(45) }), true, "extended 45 minutes ago and seen twice");
  assert.equal(advisoryIsOldEnough(MINUTES(1000), NOW, null, { modified: MINUTES(45), opening: true }), true);
  assert.equal(advisoryIsOldEnough(MINUTES(1000), NOW, null, { modified: "not a time" }), true, "an unreadable modified time is no later than published");
});

test("an older head played back is not read: a head with a seq lower than the highest seen is no action; the shadow run keeps the highest seq with its cache", async () => {
  await withDirectory(async (directory) => {
    const ctx = contextFor(directory, market());
    assert.equal((await readHead(ctx, { minimumSeq: 7 })).seq, 7);
    await assert.rejects(readHead(ctx, { minimumSeq: 8 }), (error) => error instanceof SourceUnavailable && /lower than 8 seen before/.test(error.message));
    const root = join(directory, "root");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "marketplace-state.json"), '{"plugins": {}, "skills": {}}');
    const cache = join(directory, "cache");
    const options = { root, gh: () => "[]", log: () => {}, environment: {}, argumentList: ["--cache-dir", cache, "--no-issue"], ctxOptions: { fetch: market().fetch, now: NOW, verifyEnvelope: testVerifier } };
    await runShadow(options);
    assert.equal(JSON.parse(readFileSync(join(cache, "head-seq.json"), "utf8")).seq, 7);
    writeFileSync(join(cache, "head-seq.json"), JSON.stringify({ seq: 99 }));
    const replayed = await runShadow(options);
    assert.deepEqual([replayed.exitCode, replayed.noAction], [0, true], "a head older than the one seen is no action");
    assert.equal(JSON.parse(readFileSync(join(cache, "head-seq.json"), "utf8")).seq, 99, "the highest seq is not lowered");
  });
});
