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
import { CLEAN_UP_AND_SLACK_MS, JOB_TIMEOUT_MS, REBUILD_TIMEOUT_MS, ROUND_BUDGET_MS, STEPS_AROUND_THE_SCRIPT_MS, SUBMISSION_BUDGET_MS, WRITE_ALLOWANCE_MS, clearTimeouts, isParked, moveQueueAlong, timeoutCount } from "../marketplace-submissions.mjs";
import { readSubmissionRecords } from "../lib/marketplace-submissions.mjs";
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

// One of the broken keys has a line break in it. The bucket of this test is a folder, and Windows has no such file name.
test("broken objects among good submissions are skipped and marked, the rest of the pass runs, and the run ends failed", { skip: process.platform === "win32" ? "an object key with a line break is not a file name on Windows, and the bucket of this test is a folder" : false }, () => {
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
  assert.deepEqual(none.calls.filter((call) => !call.startsWith("git ls-remote")), ["git fetch -q"], "no command of the review ran for a submission with no time");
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

// ---- follow-ups: recovery after an outage, npm ci timeouts, reading records, round budget, count types ----

/** One bucket with the pieces a pending submission needs; `records` are `[id, extra fields]`. Returns helpers over it. */
function bucketWith(records, { archiveBytes = archive } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scan-queue-more-"));
  const put = (key, content) => {
    const path = join(root, "bucket", "v1", key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const sha = sha256Hex(archiveBytes);
  put("publish/publishers/acme.json", JSON.stringify({ slug: "acme", display_name: "Acme", account_id: "a", status: "approved" }));
  put(`publish/scans/${sha}.json`, JSON.stringify(scanRecord({ sha256: sha, files: [file("graphrt-plugin.json")] })));
  for (const [id, extra] of records) {
    put(`publish/uploads/${id}.tar.gz`, archiveBytes);
    put(`publish/submissions/${id}.json`, JSON.stringify({
      id, account_id: "a", publisher: "acme", name: "acme-crm", version: "1.0.0", size_bytes: archiveBytes.length, sha256: sha, status: "pending",
      created_at: "2026-12-08T00:00:00Z", updated_at: "x", upload_key: `publish/uploads/${id}.tar.gz`, scan: { record_key: `publish/scans/${sha}.json` }, ...extra,
    }));
  }
  const work = join(root, "work");
  mkdirSync(work);
  mkdirSync(join(root, "repo"));
  writeFileSync(join(root, "repo", "community-plugins.json"), "{}\n");
  return {
    root,
    work,
    store: createDirectoryStore(join(root, "bucket")),
    read: (id) => JSON.parse(readFileSync(join(root, "bucket", "v1", `publish/submissions/${id}.json`), "utf8")),
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

function quiet(action) {
  const saved = [console.error, console.log];
  const lines = [];
  const actions = process.env.GITHUB_ACTIONS;
  console.error = () => {};
  console.log = (line) => lines.push(line);
  process.env.GITHUB_ACTIONS = "true";
  try {
    return { value: action(), lines };
  } finally {
    [console.error, console.log] = saved;
    if (actions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = actions;
  }
}

const NOW = new Date("2026-12-08T10:00:00Z");
const timesOutAtCheckout = (command, args) => {
  if (command === "git" && args[0] === "checkout") throw new Error("git checkout did not finish in 120 seconds and was stopped");
  return { status: 0, stdout: "", stderr: "" };
};

test("immediately counted: each submission that times out has its count written right after it, and an outage (GitHub does not answer) is counted against nobody", () => {
  const bucket = bucketWith([[IDS[0], {}], [IDS[1], {}], [IDS[2], {}]]);
  try {
    // Each pass, all three time out while GitHub answers: every one is counted, three passes park all three.
    for (let pass = 1; pass <= 3; pass += 1) {
      quiet(() => moveQueueAlong(bucket.store, { workDirectory: bucket.work, run: timesOutAtCheckout, now: NOW }));
      for (const id of IDS) assert.equal(bucket.read(id).queue_timeouts, pass, `pass ${pass}`);
    }
    assert.match(bucket.read(IDS[0]).note, /3 runs in a row/);
  } finally {
    bucket.done();
  }
  const outage = bucketWith([[IDS[0], {}], [IDS[1], {}]]);
  try {
    const run = (command, args) => {
      if (command === "git" && args[0] === "ls-remote") return { status: 128, stdout: "", stderr: "unable to access" };
      return timesOutAtCheckout(command, args);
    };
    for (let pass = 0; pass < 4; pass += 1) quiet(() => moveQueueAlong(outage.store, { workDirectory: outage.work, run, now: NOW }));
    for (const id of IDS.slice(0, 2)) assert.equal(outage.read(id).queue_timeouts, undefined, "four passes while GitHub does not answer, none counted");
    const probeThrows = (command, args) => {
      if (command === "git" && args[0] === "ls-remote") throw new Error("git ls-remote did not finish in 30 seconds and was stopped");
      return timesOutAtCheckout(command, args);
    };
    quiet(() => moveQueueAlong(outage.store, { workDirectory: outage.work, run: probeThrows, now: NOW }));
    assert.equal(outage.read(IDS[0]).queue_timeouts, undefined);
  } finally {
    outage.done();
  }
});

test("the time of a run closes: the budgets add up to less than the job, the submissions that follow a timed out one are counted before the job ends, and the ones not reached are not", () => {
  // The job: 30 minutes in the workflow, and the constants are derived from it.
  const workflow = readFileSync(join(import.meta.dirname, "..", "..", ".github", "workflows", "marketplace-submissions.yml"), "utf8");
  assert.equal(Number(/timeout-minutes: (\d+)/.exec(workflow)[1]) * 60_000, JOB_TIMEOUT_MS);
  assert.ok(ROUND_BUDGET_MS + STEPS_AROUND_THE_SCRIPT_MS + CLEAN_UP_AND_SLACK_MS <= JOB_TIMEOUT_MS);
  assert.ok(SUBMISSION_BUDGET_MS + WRITE_ALLOWANCE_MS < ROUND_BUDGET_MS, "a submission fits in a round");
  assert.ok(REBUILD_TIMEOUT_MS < SUBMISSION_BUDGET_MS, "a build is only part of a submission's budget");
  // A fake clock: every submission's build uses its whole 5 minutes (a timeout). The run must end before the job's limit with every
  // submission it started counted, and the rest untouched.
  const ids = Array.from({ length: 6 }, (_, index) => `20261207-00000000000${index + 1}`);
  const bucket = bucketWith(ids.map((id) => [id, {}]));
  try {
    let now = 0;
    const run = (command, args, options) => {
      if (command === "git" && args[0] === "checkout") {
        now += REBUILD_TIMEOUT_MS;
        throw new Error("npm ci did not finish in 300 seconds and was stopped");
      }
      now += 1_000;
      return { status: 0, stdout: "", stderr: "" };
    };
    quiet(() => moveQueueAlong(bucket.store, { workDirectory: bucket.work, run, now: NOW, clock: () => now }));
    assert.ok(now < JOB_TIMEOUT_MS - STEPS_AROUND_THE_SCRIPT_MS, `the run took ${now / 60_000} minutes`);
    const counted = ids.filter((id) => bucket.read(id).queue_timeouts === 1);
    const untouched = ids.filter((id) => bucket.read(id).queue_timeouts === undefined);
    assert.ok(counted.length >= 3, `${counted.length} counted`);
    assert.equal(counted.length + untouched.length, 6);
    assert.deepEqual(counted, ids.slice(0, counted.length), "the ones that were started, oldest first, are the ones counted");
    assert.ok(untouched.length > 0, "the run did not start them all");
  } finally {
    bucket.done();
  }
});

test("a parked submission is tried again after the cooldown, not before, and clearing it by hand works", () => {
  const parked = (hoursAgo) => ({ queue_timeouts: 3, queue_timeouts_at: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(), note: "parked" });
  const bucket = bucketWith([[IDS[0], parked(1)], [IDS[1], parked(7)]]);
  try {
    const seen = [];
    const run = (command, args) => {
      if (command === "git" && args[0] === "checkout") {
        seen.push(args.at(-2));
        throw new Error("a different failure");
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    quiet(() => moveQueueAlong(bucket.store, { workDirectory: bucket.work, run, now: NOW }));
    assert.deepEqual(seen, [`submission/${IDS[1]}`], "only the one parked more than 6 hours ago is tried");
    assert.equal(bucket.read(IDS[1]).queue_timeouts, undefined, "a failure that is not a timeout clears its count");
    assert.equal(bucket.read(IDS[0]).queue_timeouts, 3, "the other is left alone");
    assert.equal(clearTimeouts(bucket.store, IDS[0], bucket.work), true);
    assert.deepEqual([bucket.read(IDS[0]).queue_timeouts, bucket.read(IDS[0]).queue_timeouts_at], [undefined, undefined]);
    assert.equal(clearTimeouts(bucket.store, IDS[0], bucket.work), false);
    assert.throws(() => clearTimeouts(bucket.store, "../x", bucket.work), /not a submission id/);
    assert.throws(() => clearTimeouts(bucket.store, "20261207-ffffffffffff", bucket.work), /no pending or in_review/);
  } finally {
    bucket.done();
  }
});

test("the count of timeouts has to be a count: a string, a list, a negative or fractional number, or no time of the last one, parks nothing", () => {
  for (const value of ["3", "9", [5], -7, 2.9, true, null, {}]) {
    assert.equal(isParked({ queue_timeouts: value, queue_timeouts_at: NOW.toISOString() }, NOW), false, JSON.stringify(value));
  }
  assert.equal(isParked({ queue_timeouts: 3 }, NOW), false, "no time of the last timeout: tried again");
  assert.equal(isParked({ queue_timeouts: 3, queue_timeouts_at: "not a time" }, NOW), false);
  assert.equal(isParked({ queue_timeouts: 3, queue_timeouts_at: NOW.toISOString() }, NOW), true);
  assert.equal(timeoutCount({ queue_timeouts: "3" }), 0);
  assert.equal(timeoutCount({ queue_timeouts: 4 }), 4);
});

test("a build that times out is counted as a timeout and the submission stays pending; another build failure refuses it, without paths of the runner", () => {
  const manifest = JSON.stringify({ name: "acme-crm", version: "1.0.0", display_name: "Acme", permissions: {} });
  const good = createTarGz([{ path: "acme-crm", type: "directory" }, { path: "acme-crm/graphrt-plugin.json", type: "file", content: Buffer.from(manifest) }], { mtimeSeconds: 1_700_000_000 });
  const bucket = bucketWith([[IDS[0], {}]], { archiveBytes: good });
  try {
    const repositoryRoot = join(bucket.root, "repo");
    const git = () => ({ status: 0, stdout: "", stderr: "" });
    const run = (command, args) => (command === "git" || command === "gh" ? git() : git());
    const timeout = () => {
      throw new Error(`${bucket.work}/x: npm ci did not finish in 600 seconds and was stopped`);
    };
    const { value: failures } = quiet(() => moveQueueAlong(bucket.store, { workDirectory: bucket.work, run, now: NOW, openOptions: { repositoryRoot, rebuild: timeout } }));
    assert.equal(failures, 1);
    assert.equal(bucket.read(IDS[0]).status, "pending");
    assert.equal(bucket.read(IDS[0]).queue_timeouts, 1);
    const broken = () => {
      throw new Error(`${bucket.work}/rebuild/plugin: npm ci failed (exit 1)`);
    };
    quiet(() => moveQueueAlong(bucket.store, { workDirectory: bucket.work, run, now: NOW, openOptions: { repositoryRoot, rebuild: broken } }));
    assert.equal(bucket.read(IDS[0]).status, "rejected");
    assert.match(bucket.read(IDS[0]).note, /cannot be built from its source: <work>\/rebuild\/plugin: npm ci failed/);
    assert.ok(!bucket.read(IDS[0]).note.includes(bucket.work));
  } finally {
    bucket.done();
  }
});

test("the round has its own budget: no submission is started once it is used up, and that is not a failure", () => {
  const bucket = bucketWith([[IDS[0], {}], [IDS[1], {}]]);
  try {
    const calls = [];
    const { value: failures, lines } = quiet(() => moveQueueAlong(bucket.store, { workDirectory: bucket.work, run: (command, args) => { calls.push(`${command} ${args[0]}`); return { status: 0, stdout: "", stderr: "" }; }, now: NOW, roundBudgetMs: 0 }));
    assert.deepEqual(calls, ["git fetch"]);
    assert.equal(failures, 0);
    assert.ok(lines.some((line) => /::warning title=2 submissions left for the next run/.test(line)));
  } finally {
    bucket.done();
  }
});

test("the records are fetched with one download, and only the pending and in_review ones are read again", () => {
  const bucket = bucketWith([[IDS[0], {}], [IDS[1], { status: "in_review" }], ["20261207-aaaaaaaaaa01", { status: "approved" }], ["20261207-aaaaaaaaaa02", { status: "rejected" }], ["20261207-aaaaaaaaaa03", { status: "scanning" }]]);
  try {
    const counts = { get: 0, download: 0 };
    const counting = { ...bucket.store, get: (...args) => { counts.get += 1; return bucket.store.get(...args); }, download: (...args) => { counts.download += 1; return bucket.store.download(...args); } };
    const items = readSubmissionRecords(counting, bucket.work);
    assert.deepEqual(items.map((item) => item.record.id).sort(), [IDS[0], IDS[1]]);
    assert.deepEqual(counts, { get: 2, download: 1 });
    assert.deepEqual(items.unreadable, []);
  } finally {
    bucket.done();
  }
});

test("a key with objects below it (x.json/inner.json) is an unreadable object, not the end of the run", () => {
  const bucket = bucketWith([[IDS[0], {}]]);
  try {
    mkdirSync(join(bucket.root, "bucket", "v1", "publish", "submissions", "20261207-aaaaaaaaaaaa.json"), { recursive: true });
    writeFileSync(join(bucket.root, "bucket", "v1", "publish", "submissions", "20261207-aaaaaaaaaaaa.json", "inner.json"), "{}");
    const items = readSubmissionRecords(bucket.store, bucket.work);
    assert.deepEqual(items.map((item) => item.record.id), [IDS[0]]);
    assert.equal(items.unreadable.length, 1);
    assert.match(items.unreadable[0].why, /objects below it/);
    const { value: failures } = quiet(() => moveQueueAlong(bucket.store, { workDirectory: bucket.work, run: timesOutAtCheckout, now: NOW }));
    assert.equal(failures, 2, "the nested key and the submission that timed out");
  } finally {
    bucket.done();
  }
});
