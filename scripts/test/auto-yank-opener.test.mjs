/**
 * The pull requests of the automatic yank (scripts/lib/auto-yank-opener.mjs) on fixtures: the fake marketplace and osv.dev, a fake `gh` that keeps
 * pull requests in memory, and a fake `git` that writes the real file of a temporary checkout. Nothing real is yanked and nothing is called.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_NAME, STUCK_AFTER_MS, YANK_APP_AUTHOR, branchNameFor, shouldRunCheckAgain, withYanksAdded } from "../lib/auto-yank-opener.mjs";
import { run } from "../marketplace-yank.mjs";
import { MINUTES, NOW, fakeMarketplace, testVerifier } from "./support/fake-marketplace.mjs";

const REASON = "security:malware: osv MAL-2026-1 in bad-pkg@1.0.0";
const EMPTY = { $comment: "kept", schema: 1, plugins: {} };
const text = (value) => `${JSON.stringify(value, null, 2)}\n`;

function market({ advisories, extraPlugins = {}, down } = {}) {
  return fakeMarketplace({
    plugins: {
      "acme-crm": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0"] } } },
      "official-one": { versions: { "2.0.0": { source: "official", packages: ["zod@3.0.0"] } } },
      ...extraPlugins,
    },
    advisories: advisories ?? { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } },
    osvMatches: { "bad-pkg@1.0.0": ["MAL-2026-1"] },
    ...(down ? { down } : {}),
  });
}

/** A checkout of `main`, a repository of pull requests, and the `gh` and `git` that act on them. */
function world(directory, { required = true, mergeFails = null } = {}) {
  const root = join(directory, "root");
  mkdirSync(join(root, "official-one"), { recursive: true });
  writeFileSync(join(root, "official-one", "graphrt-plugin.json"), "{}");
  writeFileSync(join(root, "marketplace-state.json"), '{"plugins": {}, "skills": {}}');
  const filePath = join(root, "marketplace-auto-yanks.json");
  writeFileSync(filePath, text(EMPTY));
  const files = new Map([["main", text(EMPTY)]]);
  const branches = new Map();
  const pulls = [];
  const issues = [];
  const calls = [];
  const gitCalls = [];
  const state = { checkRuns: [], commits: 0 };
  const option = (args, name) => args[args.indexOf(name) + 1];
  const view = (pull) => ({ number: pull.number, url: pull.url, headRefName: pull.branch, headRefOid: branches.get(pull.branch), author: pull.author, isCrossRepository: pull.fork ?? false, createdAt: pull.createdAt, state: pull.state, mergedAt: null, autoMergeRequest: pull.queued ? {} : null, mergeable: pull.mergeable ?? "MERGEABLE" });
  const gh = (args) => {
    calls.push(args.join(" "));
    const [first, second] = args;
    if (first === "pr" && second === "list") {
      const wanted = option(args, "--state");
      if (args.includes("--author") && args.includes("--search") && option(args, "--search").startsWith("created:")) return JSON.stringify(pulls.map((pull) => ({ number: pull.number })));
      return JSON.stringify(pulls.filter((pull) => wanted === "all" || pull.state === wanted.toUpperCase()).map(view));
    }
    if (first === "pr" && second === "create") {
      const number = 100 + pulls.length;
      pulls.push({ number, url: `https://github.com/O/R/pull/${number}`, branch: option(args, "--head"), state: "OPEN", author: { is_bot: true, login: YANK_APP_AUTHOR }, createdAt: NOW.toISOString(), base: "main", title: option(args, "--title"), body: readFileSync(option(args, "--body-file"), "utf8") });
      return `https://github.com/O/R/pull/${number}\n`;
    }
    if (first === "pr" && second === "merge") {
      if (mergeFails) throw new Error(mergeFails);
      pulls.find((pull) => pull.url === args[2]).queued = true;
      return "";
    }
    if (first === "pr" && second === "close") {
      const pull = pulls.find((item) => String(item.number) === args[2]);
      pull.state = "CLOSED";
      pull.closedBy = "graphrt-plugins-yank[bot]";
      return "";
    }
    if (first === "pr") return "";
    if (first === "api" && second.includes("/rules/branches/main")) return JSON.stringify(required ? [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci-ok" }, { context: CHECK_NAME }] } }] : [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci-ok" }] } }]);
    if (first === "api" && second.includes("/check-runs")) return JSON.stringify(state.checkRuns);
    if (first === "api" && second.includes("/contents/")) return Buffer.from(files.get(/ref=(.+)$/.exec(second)[1])).toString("base64");
    if (first === "api" && second.includes("/issues/")) return `${pulls.find((pull) => String(pull.number) === second.split("/").at(-1)).closedBy}\n`;
    if (first === "api" && second.includes("/pulls/")) {
      const pull = pulls.find((item) => String(item.number) === second.split("/").at(-1));
      return option(args, "--jq") === ".base.sha" ? `${pull.base}\n` : JSON.stringify({ base: pull.base, head: branches.get(pull.branch) });
    }
    if (first === "issue" && second === "list") return JSON.stringify(issues);
    if (first === "issue" && second === "create") issues.push({ number: 1, title: option(args, "--title"), body: option(args, "--body") });
    if (first === "issue" && second === "edit") issues[0].body = option(args, "--body");
    return "";
  };
  let branch = null;
  const git = (args) => {
    gitCalls.push(args.join(" "));
    if (args[0] === "rev-parse") return "start\n";
    if (args[0] === "checkout" && args.includes("-B")) {
      branch = args[args.indexOf("-B") + 1];
      writeFileSync(filePath, files.get("main"));
    } else if (args[0] === "checkout") writeFileSync(filePath, files.get("main"));
    if (args[0] === "push") {
      state.commits += 1;
      const sha = `sha${state.commits}`;
      files.set(sha, readFileSync(filePath, "utf8"));
      branches.set(branch, sha);
    }
    return "";
  };
  const go = ({ at = NOW, fake = market(), environment = {} } = {}) => run({
    root, gh, git, log: () => {}, argumentList: [],
    environment: { GITHUB_REPOSITORY: "O/R", MARKETPLACE_AUTOYANK: "1", YANK_APP_TOKEN: "token-of-the-app", ...environment },
    ctxOptions: { fetch: fake.fetch, now: at, verifyEnvelope: testVerifier },
  });
  const fileOf = (pull) => JSON.parse(files.get(branches.get(pull.branch)));
  return { root, gh, go, pulls, issues, calls, gitCalls, files, state, fileOf };
}

async function withWorld(options, action) {
  const directory = mkdtempSync(join(tmpdir(), "auto-yank-open-"));
  try {
    return await action(world(directory, options));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const later = (minutes) => new Date(NOW.getTime() + minutes * 60_000);
const created = (w) => w.calls.filter((call) => call.startsWith("pr create")).length;

test("on: one pull request of the App that adds the yank, keeps the rest of the file, is queued and is said in the alert", async () => {
  await withWorld({}, async (w) => {
    const result = await w.go();
    assert.equal(result.mode, "on");
    assert.equal(result.exitCode, 1, "red: there is something to look at");
    assert.equal(w.pulls.length, 1);
    assert.equal(w.pulls[0].branch, branchNameFor([{ plugin: "acme-crm", version: "1.0.0", reason: REASON }]));
    assert.equal(w.pulls[0].queued, true);
    assert.deepEqual(w.fileOf(w.pulls[0]), { $comment: "kept", schema: 1, plugins: { "acme-crm": { "1.0.0": REASON } } });
    assert.ok(w.gitCalls.includes("add -- marketplace-auto-yanks.json"));
    assert.ok(w.gitCalls.includes("checkout -q -f start"), "the checkout goes back");
    assert.match(w.issues[0].body, /@bima-catalystlabs/);
    assert.match(w.pulls[0].body, /close this pull request/);
  });
});

test("an open pull request means nothing new is opened, and an entry is never added to it", async () => {
  await withWorld({}, async (w) => {
    await w.go();
    const more = market({ extraPlugins: { "beta-tool": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0"] } } } } });
    w.state.checkRuns = [{ status: "completed", conclusion: "failure", started_at: MINUTES(0), completed_at: NOW.toISOString() }];
    await w.go({ at: later(31), fake: more });
    assert.equal(created(w), 1);
    assert.deepEqual(Object.keys(w.fileOf(w.pulls[0]).plugins), ["acme-crm"]);
  });
});

test("a first-party plugin is never in a pull request, only in the alert, with what a person does", async () => {
  await withWorld({}, async (w) => {
    const fake = fakeMarketplace({
      plugins: { "official-one": { versions: { "2.0.0": { source: "official", packages: ["bad-pkg@1.0.0"] } } } },
      advisories: { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] } }, osvMatches: { "bad-pkg@1.0.0": ["MAL-2026-1"] },
    });
    const result = await w.go({ fake });
    assert.equal(result.exitCode, 1);
    assert.equal(created(w), 0);
    assert.equal(w.gitCalls.length, 0);
    assert.match(w.issues[0].body, /marketplace-state\.json/);
  });
});

test("without the App or without the switch it is shadow: nothing is opened and a missing App is not a fault", async () => {
  for (const environment of [{ MARKETPLACE_AUTOYANK: "" }, { MARKETPLACE_AUTOYANK: "0" }, { YANK_APP_TOKEN: "" }]) {
    await withWorld({}, async (w) => {
      const result = await w.go({ environment });
      assert.equal(result.mode, "shadow", JSON.stringify(environment));
      assert.deepEqual(result.notes, []);
      assert.equal(created(w), 0);
      assert.equal(w.gitCalls.length, 0);
    });
    // And with nothing to report it is green.
    await withWorld({}, async (w) => {
      const clean = fakeMarketplace({ plugins: { "acme-crm": { versions: { "1.0.0": { source: "community", packages: ["zod@3.0.0"] } } } } });
      assert.equal((await w.go({ environment, fake: clean })).exitCode, 0, JSON.stringify(environment));
    });
  }
  await withWorld({}, async (w) => {
    const result = await w.go({ environment: { YANK_APP_TOKEN: "", YANK_APP_CONFIGURED: "true" } });
    assert.match(result.notes.join(), /configured but gave no token/);
    assert.equal(created(w), 0);
  });
});

test("the pull request is not queued when auto-yank-verify is not a required check, because auto-merge would not wait for it", async () => {
  await withWorld({ required: false }, async (w) => {
    const result = await w.go();
    assert.equal(w.pulls.length, 1);
    assert.ok(!w.calls.some((call) => call.startsWith("pr merge")));
    assert.match(result.notes.join(), /not a required check/);
  });
});

test("a pull request that cannot be queued is said, and queued at a later run", async () => {
  await withWorld({ mergeFails: "auto-merge is not allowed" }, async (w) => {
    const result = await w.go();
    assert.match(result.notes.join(), /could not be queued/);
    await w.go({ at: later(10) });
    assert.equal(w.calls.filter((call) => call.startsWith("pr merge")).length, 2);
    assert.equal(created(w), 1);
  });
});

test("a failed check is run again after the second query is possible, by rebuilding the branch; not before", async () => {
  await withWorld({}, async (w) => {
    const young = market({ advisories: { "MAL-2026-1": { published: MINUTES(40), affected: [{ name: "bad-pkg" }] } } });
    await w.go({ fake: young });
    w.state.checkRuns = [{ status: "completed", conclusion: "failure", started_at: NOW.toISOString(), completed_at: later(3).toISOString() }];
    const soon = await w.go({ at: later(10), fake: young });
    assert.equal(w.state.commits, 1, "10 minutes after the opening the second query is not possible yet");
    assert.match(soon.notes.join(), /auto-yank-verify failed/);
    await w.go({ at: later(31), fake: young });
    assert.equal(w.state.commits, 2);
    assert.deepEqual(w.fileOf(w.pulls[0]).plugins, { "acme-crm": { "1.0.0": REASON } });
    assert.equal(created(w), 1);
  });
  const run = { status: "completed", conclusion: "failure", completed_at: later(3).toISOString() };
  const at = (minutes) => later(minutes).getTime();
  assert.equal(shouldRunCheckAgain(run, NOW.toISOString(), at(29)), false);
  assert.equal(shouldRunCheckAgain(run, NOW.toISOString(), at(30)), true);
  const second = { ...run, completed_at: later(33).toISOString() };
  assert.equal(shouldRunCheckAgain(second, NOW.toISOString(), at(40)), false, "not every run");
  assert.equal(shouldRunCheckAgain(second, NOW.toISOString(), at(63)), true);
  assert.equal(shouldRunCheckAgain({ status: "completed", conclusion: "success", completed_at: NOW.toISOString() }, NOW.toISOString(), at(60)), false);
  assert.equal(shouldRunCheckAgain({ status: "in_progress" }, NOW.toISOString(), at(60)), false);
  assert.equal(shouldRunCheckAgain(null, NOW.toISOString(), at(60)), false);
});

test("a pull request with nothing left to yank is closed by the App, and that is no cancel", async () => {
  await withWorld({}, async (w) => {
    await w.go();
    const withdrawn = market({ advisories: { "MAL-2026-1": { published: MINUTES(300), withdrawn: MINUTES(1), affected: [{ name: "bad-pkg" }] } } });
    await w.go({ at: later(40), fake: withdrawn });
    assert.equal(w.pulls[0].state, "CLOSED");
    await w.go({ at: later(50) });
    assert.equal(created(w), 2, "the advisory is back: opened again");
  });
});

test("an entry that is no candidate any more leaves the open pull request even while its check is green, and the others stay", async () => {
  await withWorld({}, async (w) => {
    const extraPlugins = { "beta-tool": { versions: { "1.0.0": { source: "community", packages: ["other-bad@1.0.0"] } } } };
    const both = (second) => fakeMarketplace({
      plugins: { "acme-crm": { versions: { "1.0.0": { source: "community", packages: ["bad-pkg@1.0.0"] } } }, ...extraPlugins },
      advisories: { "MAL-2026-1": { published: MINUTES(300), affected: [{ name: "bad-pkg" }] }, "MAL-2026-2": { published: MINUTES(300), affected: [{ name: "other-bad" }], ...second } },
      osvMatches: { "bad-pkg@1.0.0": ["MAL-2026-1"], "other-bad@1.0.0": ["MAL-2026-2"] },
    });
    await w.go({ fake: both({}) });
    assert.deepEqual(Object.keys(w.fileOf(w.pulls[0]).plugins), ["acme-crm", "beta-tool"]);
    w.state.checkRuns = [{ status: "completed", conclusion: "success", started_at: NOW.toISOString(), completed_at: later(3).toISOString() }];
    const withdrawn = both({ withdrawn: MINUTES(1) });
    await w.go({ at: later(40), fake: withdrawn });
    assert.deepEqual(Object.keys(w.fileOf(w.pulls[0]).plugins), ["acme-crm"]);
    assert.equal(w.pulls[0].state, "OPEN");
    assert.equal(w.pulls[0].queued, true);
    await w.go({ at: later(50), fake: withdrawn });
    assert.equal(w.state.commits, 2, "rebuilt once, not at every run");
  });
});

test("a source that does not answer changes nothing about an open pull request", async () => {
  await withWorld({}, async (w) => {
    await w.go();
    await w.go({ at: later(40), fake: market({ down: { osv: true } }) });
    assert.equal(w.pulls[0].state, "OPEN");
    assert.equal(w.state.commits, 1);
  });
});

test("a pull request a person closed is not opened again for the same advisory", async () => {
  await withWorld({}, async (w) => {
    await w.go();
    Object.assign(w.pulls[0], { state: "CLOSED", closedBy: "bima-catalystlabs" });
    const result = await w.go({ at: later(10) });
    assert.equal(created(w), 1);
    assert.match(result.notes.join(), /a person closed https:\/\/github\.com\/O\/R\/pull\/100/);
  });
});

test("a fork or another author with the branch name holds nothing back and is left alone", async () => {
  await withWorld({}, async (w) => {
    w.pulls.push({ number: 7, url: "u7", branch: "auto-yank/aaaaaaaaaaaaaaaa", state: "OPEN", author: { is_bot: false, login: "somebody" }, createdAt: NOW.toISOString(), base: "main" });
    w.pulls.push({ number: 8, url: "u8", branch: "auto-yank/bbbbbbbbbbbbbbbb", state: "OPEN", author: { is_bot: true, login: YANK_APP_AUTHOR }, fork: true, createdAt: NOW.toISOString(), base: "main" });
    w.files.set("undefined", text(EMPTY));
    // The count of 24 hours reads the App's pull requests only through the author search of the real `gh`; the fake lists all, so they add nothing.
    await w.go();
    assert.equal(w.pulls.length, 3);
    assert.ok(!w.calls.some((call) => /^pr (close|merge u[78])/.test(call)));
  });
});

test("an hour open is said in the alert", async () => {
  await withWorld({}, async (w) => {
    await w.go();
    const result = await w.go({ at: new Date(NOW.getTime() + STUCK_AFTER_MS) });
    assert.match(result.notes.join(), /open for more than an hour/);
  });
});

test("nothing is opened when the count of the last 24 hours or the pull requests cannot be read", async () => {
  await withWorld({}, async (w) => {
    for (const failing of ["--search created:", "--state open"]) {
      const result = await run({
        root: w.root, git: () => assert.fail("no git"), log: () => {}, argumentList: [],
        gh: (args) => {
          if (args.join(" ").includes(failing)) throw new Error("gh failed");
          return w.gh(args);
        },
        environment: { GITHUB_REPOSITORY: "O/R", MARKETPLACE_AUTOYANK: "1", YANK_APP_TOKEN: "t" },
        ctxOptions: { fetch: market().fetch, now: NOW, verifyEnvelope: testVerifier },
      });
      assert.equal(result.exitCode, 1);
      assert.match(result.notes.join(), /cannot be read|could not be handled/);
      assert.equal(w.pulls.length, 0, failing);
    }
  });
});

test("the entries are added sorted, an entry that is there is never changed, and the rest of the file is kept", () => {
  const next = withYanksAdded({ $comment: "c", schema: 1, plugins: { b: { "1.0.0": "old" } } }, [{ plugin: "b", version: "1.0.0", reason: "new" }, { plugin: "a", version: "2.0.0", reason: "r" }, { plugin: "constructor", version: "1.0.0", reason: "r" }]);
  assert.deepEqual(Object.keys(next.plugins), ["a", "b", "constructor"]);
  assert.equal(next.plugins.b["1.0.0"], "old");
  assert.equal(next.$comment, "c");
});
