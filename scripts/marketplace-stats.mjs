/**
 * Refreshes the marketplace download statistics (scripts/lib/marketplace-stats.mjs): reads every release's asset
 * download counts from GitHub, stores today's snapshot, adds the day to the history and writes the summary the API
 * serves, all under `v1/stats/` of the marketplace bucket. Run daily by .github/workflows/marketplace-stats.yml.
 *
 * Usage: node scripts/marketplace-stats.mjs [--dry-run] [--store-directory <dir>]
 * Environment: MARKETPLACE_BUCKET, GH_TOKEN (read the releases), AWS credentials.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RELEASE_REPOSITORY } from "./lib/plugin-package.mjs";
import { DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, createDirectoryStore, createS3Store } from "./lib/marketplace-publish.mjs";
import { STATS_SCHEMA, addCdnDays, addDay, buildSnapshot, buildSummary, countTarballDownloads, isoDay, mergeCdnCounts } from "./lib/marketplace-stats.mjs";

export const STATS_PREFIX = "stats/";

/** Every release of the plugins repository with its assets (paginated). */
function readReleases() {
  const result = spawnSync("gh", ["api", "--paginate", `repos/${RELEASE_REPOSITORY}/releases?per_page=100`, "--jq", ".[] | {tag_name, assets: [.assets[] | {name, download_count}]}"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`gh api releases failed: ${result.stderr.trim()}`);
  return result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** `name -> Set(version)` of every plugin the marketplace head pins (to read tarball names in the logs). */
function readKnownVersions(store, workDirectory) {
  const stored = store.get("head.json", join(workDirectory, "head-envelope.json"));
  if (!stored) return new Map();
  const head = JSON.parse(JSON.parse(stored.bytes.toString("utf8")).head);
  return new Map(Object.entries(head.plugins ?? {}).map(([name, entry]) => [name, new Set(Object.keys(entry.statements ?? {}))]));
}

/**
 * The CloudFront access logs (gzip files) of the logs bucket, unzipped. They are kept 7 days; only the date, path
 * and status of each line are used (countTarballDownloads).
 */
function readAccessLogs(bucket, workDirectory) {
  const directory = join(workDirectory, "access-logs");
  const result = spawnSync("aws", ["s3", "sync", `s3://${bucket}/cloudfront/`, directory, "--no-progress", "--only-show-errors"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`reading the access logs failed: ${result.stderr.trim()}`);
  const texts = [];
  const walk = (path) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      if (statSync(child).isDirectory()) walk(child);
      else if (name.endsWith(".gz")) texts.push(gunzipSync(readFileSync(child)).toString("utf8"));
    }
  };
  try {
    walk(directory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return texts;
}

function readJson(store, key, workDirectory) {
  const stored = store.get(key, join(workDirectory, key.replace(/\//g, "_")));
  if (!stored) return null;
  const document = JSON.parse(stored.bytes.toString("utf8"));
  return document?.schema === STATS_SCHEMA ? document : null;
}

/**
 * One refresh: snapshot, history and summary.
 *
 * @returns `{date, assets, days}` (object)
 */
export function refreshStats({ store, releases, logTexts = [], now = new Date(), workDirectory, dryRun = false, log = console.error }) {
  const previous = readJson(store, `${STATS_PREFIX}snapshot.json`, workDirectory);
  const historyDocument = readJson(store, `${STATS_PREFIX}history.json`, workDirectory);
  const snapshot = buildSnapshot(releases, now);
  const days = addDay(historyDocument?.days ?? {}, previous, snapshot);
  const knownVersions = readKnownVersions(store, workDirectory);
  const logDays = {};
  for (const text of logTexts) {
    for (const [day, counts] of Object.entries(countTarballDownloads(text, knownVersions))) {
      const target = (logDays[day] ??= {});
      for (const [key, count] of Object.entries(counts)) target[key] = (target[key] ?? 0) + count;
    }
  }
  const cdn = addCdnDays(historyDocument, logDays, isoDay(now));
  const merged = mergeCdnCounts(snapshot, days, cdn);
  const summary = buildSummary(merged.snapshot, merged.days, now);
  const files = {
    "snapshot.json": snapshot,
    "history.json": { schema: STATS_SCHEMA, days, ...cdn },
    "summary.json": summary,
  };
  if (dryRun) {
    log(`marketplace stats: dry run; ${Object.keys(snapshot.counts).length} assets, ${Object.keys(days).length} days of history`);
  } else {
    for (const [name, document] of Object.entries(files)) {
      const path = join(workDirectory, `out-${name}`);
      writeFileSync(path, `${JSON.stringify(document)}\n`);
      store.put(`${STATS_PREFIX}${name}`, path, { contentType: "application/json", cacheControl: "no-cache" });
    }
    log(`marketplace stats: ${Object.keys(snapshot.counts).length} assets on ${snapshot.date}, ${Object.keys(days).length} days of history`);
  }
  return { date: snapshot.date, assets: Object.keys(snapshot.counts).length, days: Object.keys(days).length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argumentList = process.argv.slice(2);
  const storeIndex = argumentList.indexOf("--store-directory");
  const bucket = process.env[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET;
  const store = storeIndex >= 0 ? createDirectoryStore(resolve(argumentList[storeIndex + 1] ?? "")) : createS3Store(bucket);
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-stats-"));
  try {
    const logTexts = storeIndex >= 0 ? [] : readAccessLogs(`${bucket}-logs`, workDirectory);
    console.log(JSON.stringify(refreshStats({ store, releases: readReleases(), logTexts, workDirectory, dryRun: argumentList.includes("--dry-run") })));
  } catch (error) {
    console.error(`marketplace-stats: ${error.message}`);
    process.exit(1);
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}
