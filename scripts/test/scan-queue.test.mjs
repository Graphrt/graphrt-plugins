/**
 * The gate protects only if the queue that runs every 15 minutes (.github/workflows/marketplace-submissions.yml runs
 * `node scripts/marketplace-submissions.mjs`, whose main calls `moveQueueAlong` -> `openReview` -> `evaluateScanGate`)
 * stops where the gate says no. These tests run that path with a recording stand-in for git and gh.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { sha256Hex } from "../lib/plugin-package.mjs";
import { createTarGz } from "../lib/tar-archive.mjs";
import { moveQueueAlong } from "../marketplace-submissions.mjs";
import { SUBMISSION_ID, file, finding, scanRecord } from "./support/scan-records.mjs";

const archive = createTarGz([{ path: "acme-crm", type: "directory" }, { path: "acme-crm/graphrt-plugin.json", type: "file", content: Buffer.from("{}") }], { mtimeSeconds: 1_700_000_000 });
const SHA = sha256Hex(archive);

function queue({ upload = archive, record, scanKey = `publish/scans/${SHA}.json`, scan, createdAt = "2026-12-08T00:00:00Z", now = new Date("2026-12-08T01:00:00Z") } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scan-queue-"));
  const put = (key, content) => {
    const path = join(root, "bucket", "v1", key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  put(`publish/submissions/${SUBMISSION_ID}.json`, JSON.stringify({
    id: SUBMISSION_ID, account_id: "a", publisher: "acme", name: "acme-crm", version: "1.0.0", size_bytes: archive.length, sha256: SHA, status: "pending",
    created_at: createdAt, updated_at: createdAt, upload_key: `publish/uploads/${SUBMISSION_ID}.tar.gz`,
    scan: scan === undefined ? { record_key: scanKey } : scan,
  }));
  put("publish/publishers/acme.json", JSON.stringify({ slug: "acme", display_name: "Acme", account_id: "a", status: "approved" }));
  if (upload) put(`publish/uploads/${SUBMISSION_ID}.tar.gz`, upload);
  if (record) put(scanKey, typeof record === "string" ? record : JSON.stringify(record));
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args.slice(0, 2)].join(" "));
    // The first step of an opened review is a checkout: stop there, the test only asks whether the queue got that far.
    if (command === "git" && args[0] === "checkout") throw new Error("stop here");
    return { status: 0, stdout: "", stderr: "" };
  };
  const work = join(root, "work");
  mkdirSync(work);
  const store = createDirectoryStore(join(root, "bucket"));
  const failures = moveQueueAlong(store, { workDirectory: work, run, now });
  const status = JSON.parse(readFileSync(join(root, "bucket", "v1", `publish/submissions/${SUBMISSION_ID}.json`), "utf8")).status;
  rmSync(root, { recursive: true, force: true });
  return { calls, failures, status };
}

const good = () => scanRecord({ sha256: SHA, files: [file("graphrt-plugin.json")] });
const reachedReview = (result) => result.calls.some((call) => call.startsWith("git checkout"));

test("control: a complete record lets the queue start the review (it reaches git checkout)", () => {
  const result = queue({ record: good() });
  assert.equal(reachedReview(result), true);
  assert.equal(result.failures, 1, "the stand-in stops it there");
});

test("an incomplete scan still reaches the review, for a person", () => {
  assert.equal(reachedReview(queue({ record: { ...good(), failure: "timeout" } })), true);
});

test("the queue stops at the gate: no scan record, nothing is checked out, pushed or opened, and the submission stays pending", () => {
  const result = queue({ record: null });
  assert.deepEqual(result.calls, ["git fetch -q"]);
  assert.equal(result.failures, 0, "a young submission waiting for its scan is a warning, not a failure");
  assert.equal(result.status, "pending");
});

test("a provisional decision (no record named, record_key empty) waits like a missing record: nothing is opened, and it is visible once it is old", () => {
  for (const scan of [{ record_key: "", provisional: true }, null, {}]) {
    const young = queue({ record: good(), scan });
    assert.deepEqual(young.calls, ["git fetch -q"]);
    assert.equal(young.failures, 0);
    assert.equal(young.status, "pending");
    const old = queue({ record: good(), scan, createdAt: "2026-12-06T00:00:00Z" });
    assert.deepEqual(old.calls, ["git fetch -q"]);
    assert.equal(old.failures, 1, "a submission that waited more than 24 hours fails the run, so it is seen");
  }
  assert.equal(queue({ record: null, createdAt: "not a time" }).failures, 1, "an age that cannot be read counts as old");
});

test("the queue stops at the gate: archive with another sha256 than the record", () => {
  const swapped = createTarGz([{ path: "acme-crm", type: "directory" }, { path: "acme-crm/evil.mjs", type: "file", content: Buffer.from("x") }], { mtimeSeconds: 1_700_000_000 });
  const result = queue({ upload: swapped, record: good() });
  assert.deepEqual(result.calls, ["git fetch -q"]);
  assert.equal(result.status, "pending");
});

test("the queue stops at the gate: no archive, a record that cannot be read, a record that is not JSON, a record named elsewhere (each is a failure of the run)", () => {
  for (const options of [{ upload: null, record: good() }, { record: { ...good(), schema: "other" } }, { record: "{not json" }, { record: good(), scan: { record_key: "publish/scans/other.json" } }]) {
    const result = queue(options);
    assert.deepEqual(result.calls, ["git fetch -q"]);
    assert.equal(result.failures, 1);
    assert.equal(result.status, "pending");
  }
});

test("the queue stops at the gate: a block verdict", () => {
  const blocked = scanRecord({ sha256: SHA, files: [file("a.mjs")], findings: [finding("secret.aws", "block", "a.mjs", 1)] });
  const result = queue({ record: blocked });
  assert.deepEqual(result.calls, ["git fetch -q"]);
  assert.equal(result.status, "pending");
});

/** A bucket with several submissions at once: `[{id, status, record?: object|string, key?}]`, each with its archive and a good scan record. */
function mixedQueue(entries, { run, clock, budgetMs, now = new Date("2026-12-08T01:00:00Z") } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scan-queue-mixed-"));
  const put = (key, content) => {
    const path = join(root, "bucket", "v1", key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  put("publish/publishers/acme.json", JSON.stringify({ slug: "acme", display_name: "Acme", account_id: "a", status: "approved" }));
  put(`publish/uploads/${SUBMISSION_ID}.tar.gz`, archive);
  put(`publish/scans/${SHA}.json`, JSON.stringify(good()));
  for (const entry of entries) {
    const base = {
      id: entry.id, account_id: "a", publisher: "acme", name: "acme-crm", version: "1.0.0", size_bytes: archive.length, sha256: SHA, status: entry.status ?? "pending",
      created_at: "2026-12-08T00:00:00Z", updated_at: "2026-12-08T00:00:00Z", upload_key: `publish/uploads/${entry.id}.tar.gz`, scan: { record_key: `publish/scans/${SHA}.json` },
      review_url: "https://github.com/Graphrt/graphrt-plugins/pull/9",
    };
    put(entry.key ?? `publish/submissions/${entry.id}.json`, typeof entry.record === "string" ? entry.record : JSON.stringify(entry.record ?? base));
    put(`publish/uploads/${entry.id}.tar.gz`, archive);
  }
  const calls = [];
  const options = [];
  const fake = run ?? ((command, args) => {
    if (command === "git" && args[0] === "checkout") throw new Error("stop here");
    return { status: 0, stdout: JSON.stringify({ state: "MERGED", comments: [] }), stderr: "" };
  });
  const recorder = (command, args, opts) => {
    calls.push(`${command} ${args.slice(0, 2).join(" ")}`);
    options.push(opts);
    return fake(command, args, opts);
  };
  const work = join(root, "work");
  mkdirSync(work);
  const store = createDirectoryStore(join(root, "bucket"));
  const logs = [];
  const originalError = console.error;
  const originalLog = console.log;
  const savedActions = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = "true";
  console.error = () => {};
  console.log = (line) => logs.push(line);
  let failures;
  try {
    failures = moveQueueAlong(store, { workDirectory: work, run: recorder, now, ...(clock ? { clock } : {}), ...(budgetMs !== undefined ? { budgetMs } : {}) });
  } finally {
    console.error = originalError;
    console.log = originalLog;
    if (savedActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = savedActions;
  }
  const status = (id) => JSON.parse(readFileSync(join(root, "bucket", "v1", `publish/submissions/${id}.json`), "utf8")).status;
  const result = { failures, calls, options, logs, statuses: Object.fromEntries(entries.filter((entry) => !entry.key && typeof entry.record !== "string").map((entry) => [entry.id, status(entry.id)])) };
  rmSync(root, { recursive: true, force: true });
  return result;
}

const IDS = ["20261207-000000000001", "20261207-000000000002", "20261207-000000000003"];

test("broken objects among good submissions are skipped and marked, the rest of the pass runs, and the run ends failed", () => {
  const result = mixedQueue([
    { id: "20261207-aaaaaaaaaaaa", record: "{oops" },
    { id: "20261207-bbbbbbbbbbbb", record: "[1,2]" },
    { id: "20261207-cccccccccccc", record: "null" },
    { id: "20261207-dddddddddddd", record: JSON.stringify({ id: "20261207-eeeeeeeeeeee" }) },
    { id: "20261207-ffffffffffff", record: JSON.stringify({ id: "::set-env\n%0A" }), key: "publish/submissions/not an id\n::set-env.json" },
    { id: IDS[0], status: "pending" },
    { id: IDS[1], status: "in_review" },
  ]);
  assert.equal(result.failures, 6, "five broken objects, and the pending good one stops at the stand-in's checkout");
  // The good submissions were reached: the pending one got to git checkout, the in_review one to gh pr view (and became approved).
  assert.ok(result.calls.some((call) => call.startsWith("git checkout")));
  assert.ok(result.calls.some((call) => call.startsWith("gh pr")));
  assert.equal(result.statuses[IDS[1]], "approved");
  // Each broken object has an annotation that prints only a key the marketplace writes, and nothing of its content.
  const errors = result.logs.filter((line) => line.startsWith("::error title="));
  assert.ok(errors.length >= 5);
  for (const line of errors) {
    assert.equal(line.split("\n").length, 1);
    assert.doesNotMatch(line, /set-env|oops|%0A|not an id/);
  }
  assert.ok(errors.some((line) => line.includes("publish/submissions/20261207-aaaaaaaaaaaa.json")));
  assert.ok(errors.some((line) => line.includes("an object under publish/submissions/")));
});

test("a command that times out skips that submission, marks it, and the next one is still processed", () => {
  const seen = [];
  const result = mixedQueue([{ id: IDS[0] }, { id: IDS[1] }], {
    run: (command, args) => {
      if (command === "git" && args[0] === "checkout") {
        seen.push(args.at(-2));
        throw new Error(seen.length === 1 ? "git checkout did not finish in 120 seconds and was stopped" : "stop here");
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(seen.length, 2, "both submissions got to their checkout");
  assert.equal(result.failures, 2);
  const errors = result.logs.filter((line) => line.startsWith("::error title=submission"));
  assert.equal(errors.length, 2);
  assert.match(errors[0], /submission 20261207-000000000001 was skipped::git checkout did not finish in 120 seconds and was stopped/);
});

test("every command has a timeout, inside what is left of the submission's budget; a submission without budget is skipped before it runs anything", () => {
  const generous = mixedQueue([{ id: IDS[0] }]);
  const checkout = generous.calls.findIndex((call) => call.startsWith("git checkout"));
  assert.ok(generous.options[checkout].timeoutMs > 0 && generous.options[checkout].timeoutMs <= 2 * 60 * 1000);
  const tight = mixedQueue([{ id: IDS[0] }], { budgetMs: 5_000 });
  assert.ok(tight.options[tight.calls.findIndex((call) => call.startsWith("git checkout"))].timeoutMs <= 5_000);
  const none = mixedQueue([{ id: IDS[0] }, { id: IDS[1] }], { budgetMs: 0 });
  assert.deepEqual(none.calls, ["git fetch -q"], "no command ran for a submission with no time");
  assert.equal(none.failures, 2);
  assert.ok(none.logs.some((line) => /was skipped::the time budget of 0 minutes was used up/.test(line)));
});

test("three passes in a row that fail on a timeout stop the submission and mark it for a person, in its record, without a new right", () => {
  const timeout = (command, args) => {
    if (command === "git" && args[0] === "checkout") throw new Error("git checkout did not finish in 120 seconds and was stopped");
    return { status: 0, stdout: "", stderr: "" };
  };
  const base = (extra = {}) => ({
    id: IDS[0], account_id: "a", publisher: "acme", name: "acme-crm", version: "1.0.0", size_bytes: archive.length, sha256: SHA, status: "pending",
    created_at: "2026-12-08T00:00:00Z", updated_at: "x", upload_key: `publish/uploads/${IDS[0]}.tar.gz`, scan: { record_key: `publish/scans/${SHA}.json` }, ...extra,
  });
  // A one-off bucket, so the whole record can be read back after each pass.
  const root = mkdtempSync(join(tmpdir(), "scan-queue-timeouts-"));
  try {
    const put = (key, content) => {
      const path = join(root, "bucket", "v1", key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    put("publish/publishers/acme.json", JSON.stringify({ slug: "acme", display_name: "Acme", account_id: "a", status: "approved" }));
    put(`publish/uploads/${IDS[0]}.tar.gz`, archive);
    put(`publish/scans/${SHA}.json`, JSON.stringify(good()));
    put(`publish/submissions/${IDS[0]}.json`, JSON.stringify(base()));
    const work = join(root, "work");
    mkdirSync(work);
    const store = createDirectoryStore(join(root, "bucket"));
    const read = () => JSON.parse(readFileSync(join(root, "bucket", "v1", `publish/submissions/${IDS[0]}.json`), "utf8"));
    const calls = [];
    const run = (command, args, options) => {
      calls.push(`${command} ${args[0]}`);
      return timeout(command, args, options);
    };
    const quiet = (action) => {
      const saved = [console.error, console.log];
      console.error = () => {};
      console.log = () => {};
      try {
        return action();
      } finally {
        [console.error, console.log] = saved;
      }
    };
    const pass1 = quiet(() => moveQueueAlong(store, { workDirectory: work, run, now: new Date("2026-12-08T01:00:00Z") }));
    assert.deepEqual([pass1, read().queue_timeouts, read().note, read().status], [1, 1, undefined, "pending"]);
    quiet(() => moveQueueAlong(store, { workDirectory: work, run, now: new Date("2026-12-08T01:00:00Z") }));
    assert.equal(read().queue_timeouts, 2);
    quiet(() => moveQueueAlong(store, { workDirectory: work, run, now: new Date("2026-12-08T01:00:00Z") }));
    assert.equal(read().queue_timeouts, 3);
    assert.match(read().note, /not tried again|3 runs in a row/);
    assert.equal(read().status, "pending", "not rejected: the publisher is not told their plugin was refused");
    // The fourth pass does not try it: no checkout.
    const before = calls.filter((call) => call === "git checkout").length;
    const pass4 = quiet(() => moveQueueAlong(store, { workDirectory: work, run, now: new Date("2026-12-08T01:00:00Z") }));
    assert.equal(calls.filter((call) => call === "git checkout").length, before);
    assert.equal(pass4, 0, "stopped, marked, and not a failing run every 15 minutes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pass that fails on something other than a timeout, or does not fail, clears the count: only runs in a row are counted", () => {
  const root = mkdtempSync(join(tmpdir(), "scan-queue-reset-"));
  try {
    const put = (key, content) => {
      const path = join(root, "bucket", "v1", key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    put("publish/publishers/acme.json", JSON.stringify({ slug: "acme", display_name: "Acme", account_id: "a", status: "approved" }));
    put(`publish/uploads/${IDS[0]}.tar.gz`, archive);
    put(`publish/scans/${SHA}.json`, JSON.stringify(good()));
    put(`publish/submissions/${IDS[0]}.json`, JSON.stringify({
      id: IDS[0], account_id: "a", publisher: "acme", name: "acme-crm", version: "1.0.0", size_bytes: archive.length, sha256: SHA, status: "pending",
      created_at: "2026-12-08T00:00:00Z", updated_at: "x", upload_key: `publish/uploads/${IDS[0]}.tar.gz`, scan: { record_key: `publish/scans/${SHA}.json` }, queue_timeouts: 2,
    }));
    const work = join(root, "work");
    mkdirSync(work);
    const store = createDirectoryStore(join(root, "bucket"));
    const saved = [console.error, console.log];
    console.error = () => {};
    console.log = () => {};
    try {
      moveQueueAlong(store, { workDirectory: work, run: (command, args) => { if (command === "git" && args[0] === "checkout") throw new Error("a different failure"); return { status: 0, stdout: "", stderr: "" }; }, now: new Date("2026-12-08T01:00:00Z") });
    } finally {
      [console.error, console.log] = saved;
    }
    const record = JSON.parse(readFileSync(join(root, "bucket", "v1", `publish/submissions/${IDS[0]}.json`), "utf8"));
    assert.equal(record.queue_timeouts, undefined);
    assert.equal(record.note, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
