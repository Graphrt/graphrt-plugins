import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { evaluateScanGate } from "../lib/scan-gate.mjs";
import { sha256Hex } from "../lib/plugin-package.mjs";
import { createTarGz } from "../lib/tar-archive.mjs";
import { NOW, SUBMISSION_ID, file, finding, scanRecord } from "./support/scan-records.mjs";

const archive = createTarGz([{ path: "acme-crm", type: "directory" }, { path: "acme-crm/graphrt-plugin.json", type: "file", content: Buffer.from("{}") }], { mtimeSeconds: 1_700_000_000 });
const ARCHIVE_SHA = sha256Hex(archive);

function setup(action, { upload = archive, recordFor = ARCHIVE_SHA, record, submission = {}, skipRecord = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "scan-gate-"));
  try {
    const store = createDirectoryStore(join(root, "bucket"));
    const put = (key, content) => {
      const path = join(root, "bucket", "v1", key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    if (upload) put(`publish/uploads/${SUBMISSION_ID}.tar.gz`, upload);
    const stored = record ?? scanRecord({ sha256: recordFor, files: [file("graphrt-plugin.json")] });
    if (!skipRecord) put(`publish/scans/${ARCHIVE_SHA}.json`, JSON.stringify(stored));
    const work = join(root, "work");
    mkdirSync(work);
    const entry = { id: SUBMISSION_ID, name: "acme-crm", publisher: "acme", version: "1.0.0", sha256: ARCHIVE_SHA, upload_key: `publish/uploads/${SUBMISSION_ID}.tar.gz`, scan: { record_key: `publish/scans/${ARCHIVE_SHA}.json` }, ...submission };
    return action({ store, work, submission: entry, put });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a submission with a complete scan record for its archive passes, with the bytes it checked", () => {
  setup(({ store, work, submission }) => {
    const gate = evaluateScanGate(store, submission, work, NOW);
    assert.equal(gate.ok, true);
    assert.equal(sha256Hex(gate.uploadBytes), ARCHIVE_SHA);
    assert.equal(gate.record.report.verdict, "clean");
  });
});

test("a review verdict still passes: a human decides it in the pull request", () => {
  const record = scanRecord({ sha256: ARCHIVE_SHA, files: [file("a.mjs")], findings: [finding("code.exec", "review", "a.mjs", 3)] });
  setup(({ store, work, submission }) => assert.equal(evaluateScanGate(store, submission, work, NOW).ok, true), { record });
});

test("a named record that is not there: not opened, waiting", () => {
  setup(({ store, work, submission }) => {
    const gate = evaluateScanGate(store, submission, work, NOW);
    assert.equal(gate.ok, false);
    assert.equal(gate.kind, "waiting");
    assert.match(gate.problem, /not there/);
  }, { skipRecord: true });
});

test("a submission whose name, publisher or version is not one the marketplace accepts is invalid (it ends up in a branch, a path and a title)", () => {
  for (const change of [{ name: "../x" }, { name: "A b" }, { publisher: "a`b" }, { version: "1.0.0\nx" }, { version: "" }, { name: undefined }]) {
    setup(({ store, work, submission }) => {
      const gate = evaluateScanGate(store, submission, work, NOW);
      assert.deepEqual([gate.ok, gate.kind], [false, "invalid"]);
    }, { submission: change });
  }
});

test("an empty list of feeds is not a complete scan", () => {
  setup(({ store, work, submission }) => assert.match(evaluateScanGate(store, submission, work, NOW).incomplete.join(" "), /feed/), { record: { ...scanRecord({ sha256: ARCHIVE_SHA, files: [file("a")] }), feeds: [] } });
});

test("a block verdict is not opened and is marked as a rejection, whatever the verdict field says", () => {
  const blocked = scanRecord({ sha256: ARCHIVE_SHA, files: [file("a.mjs")], findings: [finding("secret.aws", "block", "a.mjs", 1)] });
  setup(({ store, work, submission }) => assert.deepEqual([evaluateScanGate(store, submission, work, NOW).ok, evaluateScanGate(store, submission, work, NOW).rejected], [false, true]), { record: blocked });
  const lying = scanRecord({ sha256: ARCHIVE_SHA, files: [file("a.mjs")], findings: [finding("secret.aws", "block", "a.mjs", 1)], verdict: "clean" });
  setup(({ store, work, submission }) => assert.equal(evaluateScanGate(store, submission, work, NOW).ok, false), { record: lying });
  const milder = scanRecord({ sha256: ARCHIVE_SHA, files: [file("a.mjs")], findings: [finding("code.exec", "review", "a.mjs", 1)], verdict: "clean" });
  setup(({ store, work, submission }) => assert.match(evaluateScanGate(store, submission, work, NOW).problem, /milder/), { record: milder });
});

test("an incomplete scan still opens for a person, with the reasons as fixed sentences", () => {
  const base = () => scanRecord({ sha256: ARCHIVE_SHA, files: [file("a.mjs")] });
  const cases = [
    ["failure", { ...base(), failure: "timeout: ![x](https://evil.example)" }, /failed/],
    ["layer", { ...base(), layers: { clamav: true, yara: false, osv: true } }, /layer/],
    ["no layers", (() => { const record = base(); delete record.layers; return record; })(), /layer/],
    ["stale feed", { ...base(), feeds: [{ name: "clamav", stale: true }] }, /feed/],
    ["no feeds", { ...base(), feeds: undefined }, /feed/],
    ["incomplete report", (() => { const record = base(); record.report.complete = false; return record; })(), /whole archive/],
  ];
  for (const [name, record, reason] of cases) {
    setup(({ store, work, submission }) => {
      const gate = evaluateScanGate(store, submission, work, NOW);
      assert.equal(gate.ok, true, name);
      assert.match(gate.incomplete.join(" "), reason, name);
      assert.ok(!gate.incomplete.join(" ").includes("evil.example"), "text of the record is not repeated");
    }, { record });
  }
  setup(({ store, work, submission }) => assert.deepEqual(evaluateScanGate(store, submission, work, NOW).incomplete, []));
});

test("a record that cannot be read is not opened", () => {
  const base = () => scanRecord({ sha256: ARCHIVE_SHA, files: [file("a.mjs")] });
  const cases = [
    ["no report", (() => { const record = base(); delete record.report; return record; })()],
    ["unknown schema", { ...base(), schema: "graphrt.scan/2" }],
    ["unknown verdict", (() => { const record = base(); record.report.verdict = "pass"; return record; })()],
    ["finding not well formed", (() => { const record = base(); record.report.findings = [{ code: 1 }]; return record; })()],
    ["files not well formed", (() => { const record = base(); record.report.files = [{ path: "a", sha256: "nope" }]; return record; })()],
    ["not an object", []],
  ];
  for (const [name, record] of cases) {
    setup(({ store, work, submission }) => assert.equal(evaluateScanGate(store, submission, work, NOW).ok, false, name), { record });
  }
});

test("a record about other bytes is not opened (record sha256, report sha256)", () => {
  const other = "f".repeat(64);
  setup(({ store, work, submission }) => assert.match(evaluateScanGate(store, submission, work, NOW).problem, /another archive/), { record: scanRecord({ sha256: other, files: [file("a")] }) });
  const mixed = scanRecord({ sha256: ARCHIVE_SHA, files: [file("a")] });
  mixed.report.sha256 = other;
  setup(({ store, work, submission }) => assert.match(evaluateScanGate(store, submission, work, NOW).problem, /another archive/), { record: mixed });
});

test("an archive whose sha256 is not the record's is not opened, even though the record is about the submission's sha256", () => {
  const swapped = createTarGz([{ path: "acme-crm", type: "directory" }, { path: "acme-crm/evil.mjs", type: "file", content: Buffer.from("x") }], { mtimeSeconds: 1_700_000_000 });
  setup(({ store, work, submission }) => {
    const gate = evaluateScanGate(store, submission, work, NOW);
    assert.equal(gate.ok, false);
    assert.match(gate.problem, /archive downloaded here/);
  }, { upload: swapped });
});

test("the archive has to be where the marketplace writes it, and the record where it writes records", () => {
  setup(({ store, work, submission }) => assert.match(evaluateScanGate(store, submission, work, NOW).problem, /upload_key/), { submission: { upload_key: "publish/submissions/other.tar.gz" } });
  setup(({ store, work, submission }) => assert.match(evaluateScanGate(store, submission, work, NOW).problem, /upload_key/), { submission: { upload_key: undefined } });
  setup(({ store, work, submission }) => assert.match(evaluateScanGate(store, submission, work, NOW).problem, /place the marketplace does not write/), { submission: { scan: { record_key: "publish/scans/../../x.json" } } });
  setup(({ store, work, submission }) => assert.match(evaluateScanGate(store, submission, work, NOW).problem, /not one the marketplace makes/), { submission: { id: "../../main; rm -rf" } });
  setup(({ store, work, submission }) => assert.equal(evaluateScanGate(store, submission, work, NOW).ok, false), { upload: null });
});

test("a submission that names no record waits, even when a record of its sha256 exists (it may be for another baseline); one of the submission is used", () => {
  for (const scan of [undefined, null, {}, { record_key: "" }, { record_key: null, provisional: true }]) {
    setup(({ store, work, submission }) => {
      const gate = evaluateScanGate(store, submission, work, NOW);
      assert.deepEqual([gate.ok, gate.kind], [false, "waiting"]);
    }, { submission: { scan } });
  }
  setup(({ store, work, submission, put }) => {
    put(`publish/scans/submissions/${SUBMISSION_ID}.json`, JSON.stringify(scanRecord({ sha256: ARCHIVE_SHA, files: [file("a")] })));
    assert.equal(evaluateScanGate(store, { ...submission, scan: { record_key: `publish/scans/submissions/${SUBMISSION_ID}.json` } }, work, NOW).ok, true);
  }, { skipRecord: true });
});

test("a record that is not JSON is not opened", () => {
  setup(({ store, work, submission, put }) => {
    put(`publish/scans/${ARCHIVE_SHA}.json`, "{not json");
    assert.match(evaluateScanGate(store, submission, work, NOW).problem, /not JSON/);
  }, { skipRecord: true });
});

test("a record without per-file data still passes the gate (the report says what it cannot show)", () => {
  setup(({ store, work, submission }) => assert.equal(evaluateScanGate(store, submission, work, NOW).ok, true), { record: scanRecord({ sha256: ARCHIVE_SHA }) });
});

test("the age of the scan: unreadable time, older than 48 hours and a time in the future are incomplete, and a baseline the scan could not read is said", () => {
  const base = () => scanRecord({ sha256: ARCHIVE_SHA, files: [file("a.mjs")] });
  const later = (hours) => new Date(NOW.getTime() + hours * 3_600_000);
  const cases = [
    ["young", base(), NOW, null],
    ["47 hours", base(), later(46), null],
    ["49 hours", base(), later(48), /48 hours/],
    ["no time", { ...base(), scanned_at: undefined }, NOW, /cannot be read/],
    ["not a time", { ...base(), scanned_at: "yesterday" }, NOW, /cannot be read/],
    ["future", { ...base(), scanned_at: "2027-01-01T00:00:00Z" }, NOW, /future/],
    ["baseline unavailable", { ...base(), baseline: { state: "unavailable", name: "acme-crm", version: "1.0.0", reason: "x" } }, NOW, /last published version/],
  ];
  for (const [name, record, now, expected] of cases) {
    setup(({ store, work, submission }) => {
      const gate = evaluateScanGate(store, submission, work, now);
      assert.equal(gate.ok, true, name);
      if (expected) assert.match(gate.incomplete.join(" "), expected, name);
      else assert.deepEqual(gate.incomplete, [], name);
    }, { record });
  }
});

test("permissions_added of a wrong type makes the record unreadable", () => {
  for (const value of ["domain x", [1], [{ group: "domain" }], {}]) {
    const record = scanRecord({ sha256: ARCHIVE_SHA, files: [file("a.mjs")] });
    record.report.permissions_added = value;
    setup(({ store, work, submission }) => assert.equal(evaluateScanGate(store, submission, work, NOW).ok, false), { record });
  }
});
