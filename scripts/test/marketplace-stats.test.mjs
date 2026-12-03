import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HISTORY_DAYS, addCdnDays, addDay, buildSnapshot, buildSummary, classifyAsset, countTarballDownloads, mergeCdnCounts } from "../lib/marketplace-stats.mjs";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { refreshStats } from "../marketplace-stats.mjs";

test("assets are classified by their release tag and file name", () => {
  assert.deepEqual(classifyAsset("duckdb-v0.1.1", "duckdb-0.1.1-linux-x64.tar.gz"), { kind: "plugin", name: "duckdb", version: "0.1.1", platform: "linux-x64" });
  assert.deepEqual(classifyAsset("todoist-v0.2.1-beta.1", "todoist-0.2.1-beta.1.tar.gz"), { kind: "plugin", name: "todoist", version: "0.2.1-beta.1", platform: "any" });
  assert.deepEqual(classifyAsset("skill-writer-v0.1.0", "skill-writer-0.1.0.tar.gz"), { kind: "skill", name: "writer", version: "0.1.0", platform: "any" });
  assert.deepEqual(classifyAsset("community-acme-v1.0.0", "acme-1.0.0.tar.gz"), { kind: "plugin", name: "acme", version: "1.0.0", platform: "any" });
  for (const [tag, asset] of [["catalog", "index.json"], ["duckdb-v0.1.1", "duckdb-0.1.1.tar.gz.minisig"], ["duckdb-v0.1.1", "other-0.1.1.tar.gz"], ["duckdb-v0.1.1", "SHA256SUMS"]]) {
    assert.equal(classifyAsset(tag, asset), null, `${tag} ${asset}`);
  }
});

const releasesOn = (counts) => [
  { tag_name: "a-v1.0.0", assets: [{ name: "a-1.0.0.tar.gz", download_count: counts.a1 }] },
  { tag_name: "a-v1.1.0", assets: [{ name: "a-1.1.0-linux-x64.tar.gz", download_count: counts.a2 }, { name: "a-1.1.0-win32-x64.tar.gz", download_count: counts.a3 }] },
  { tag_name: "catalog", assets: [{ name: "index.json", download_count: 999 }] },
];

test("days are the difference of two snapshots, and the summary adds them up", () => {
  const first = buildSnapshot(releasesOn({ a1: 10, a2: 5, a3: 1 }), new Date("2026-12-01T01:00:00Z"));
  let history = addDay({}, null, first);
  assert.deepEqual(history, {}, "the first snapshot adds no day");
  const second = buildSnapshot(releasesOn({ a1: 12, a2: 9, a3: 1 }), new Date("2026-12-02T01:00:00Z"));
  history = addDay(history, first, second);
  assert.deepEqual(history, { "2026-12-02": { "plugin/a@1.0.0/any": 2, "plugin/a@1.1.0/linux-x64": 4 } });
  const summary = buildSummary(second, history, new Date("2026-12-02T01:00:00Z"));
  assert.equal(summary.plugins.a.total, 22);
  assert.equal(summary.plugins.a.last_7_days, 6);
  assert.deepEqual(summary.plugins.a.versions["1.1.0"], { total: 10, platforms: { "linux-x64": 9, "win32-x64": 1 } });
  assert.deepEqual(summary.plugins.a.daily, [{ date: "2026-12-02", count: 6 }]);
  assert.equal(JSON.stringify(summary).includes("index.json"), false);
});

test("a total that goes down counts nothing, and old days are dropped", () => {
  const before = buildSnapshot(releasesOn({ a1: 10, a2: 5, a3: 1 }), new Date("2026-12-01T00:00:00Z"));
  const after = buildSnapshot(releasesOn({ a1: 3, a2: 5, a3: 1 }), new Date("2026-12-02T00:00:00Z"));
  assert.deepEqual(addDay({}, before, after), { "2026-12-02": {} });
  const old = { "2026-01-01": { "plugin/a@1.0.0/any": 1 } };
  assert.deepEqual(Object.keys(addDay(old, before, after)), ["2026-12-02"]);
  assert.ok(HISTORY_DAYS >= 30);
});

test("a refresh stores snapshot, history and summary, and the next day adds to them", () => {
  const directory = mkdtempSync(join(tmpdir(), "stats-test-"));
  try {
    const store = createDirectoryStore(join(directory, "bucket"));
    refreshStats({ store, releases: releasesOn({ a1: 1, a2: 1, a3: 1 }), now: new Date("2026-12-01T00:40:00Z"), workDirectory: directory, log: () => {} });
    const result = refreshStats({ store, releases: releasesOn({ a1: 4, a2: 1, a3: 1 }), now: new Date("2026-12-02T00:40:00Z"), workDirectory: directory, log: () => {} });
    assert.deepEqual(result, { date: "2026-12-02", assets: 3, days: 1 });
    const summary = JSON.parse(readFileSync(join(directory, "bucket", "v1", "stats", "summary.json"), "utf8"));
    assert.equal(summary.plugins.a.last_30_days, 3);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("S3 tarball downloads are counted per day from the access logs, without the client address", () => {
  const log = [
    "#Version: 1.0",
    "#Fields: date time x-edge-location sc-bytes c-ip cs-method cs(Host) cs-uri-stem sc-status",
    "2026-12-02\t10:00:00\tSIN2\t100\t203.0.113.9\tGET\td.example\t/blobs/tarballs/acme-crm-1.2.0.tar.gz\t200",
    "2026-12-02\t10:01:00\tSIN2\t100\t203.0.113.10\tGET\td.example\t/blobs/tarballs/acme-crm-1.2.0.tar.gz\t200",
    "2026-12-02\t10:02:00\tSIN2\t100\t203.0.113.11\tGET\td.example\t/blobs/tarballs/acme-crm-1.2.0.tar.gz\t304",
    "2026-12-02\t10:03:00\tSIN2\t100\t203.0.113.12\tHEAD\td.example\t/blobs/tarballs/acme-crm-1.2.0.tar.gz\t200",
    "2026-12-03\t01:00:00\tSIN2\t100\t203.0.113.13\tGET\td.example\t/blobs/tarballs/acme-crm-1.2.0.tar.gz\t200",
    "2026-12-02\t10:04:00\tSIN2\t100\t203.0.113.14\tGET\td.example\t/blobs/icons/icon.svg\t200",
  ].join("\n");
  const known = new Map([["acme-crm", new Set(["1.2.0"])]]);
  const days = countTarballDownloads(log, known);
  assert.deepEqual(days, { "2026-12-02": { "plugin/acme-crm@1.2.0/any": 2 }, "2026-12-03": { "plugin/acme-crm@1.2.0/any": 1 } });
  assert.equal(JSON.stringify(days).includes("203.0.113"), false);

  // Only finished days are counted, each once.
  let cdn = addCdnDays(null, days, "2026-12-03");
  assert.deepEqual(cdn.cdn_totals, { "plugin/acme-crm@1.2.0/any": 2 });
  cdn = addCdnDays(cdn, days, "2026-12-04");
  assert.deepEqual(cdn.cdn_totals, { "plugin/acme-crm@1.2.0/any": 3 });
  const snapshot = buildSnapshot([], new Date("2026-12-04T00:40:00Z"));
  const merged = mergeCdnCounts(snapshot, {}, cdn);
  const summary = buildSummary(merged.snapshot, merged.days, new Date("2026-12-04T00:40:00Z"));
  assert.equal(summary.plugins["acme-crm"].total, 3);
  assert.equal(summary.plugins["acme-crm"].last_7_days, 3);
});
