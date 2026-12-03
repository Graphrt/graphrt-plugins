/**
 * Refreshes the marketplace download statistics (scripts/lib/marketplace-stats.mjs): reads every release's asset
 * download counts from GitHub, stores today's snapshot, adds the day to the history and writes the summary the API
 * serves, all under `v1/stats/` of the marketplace bucket. Run daily by .github/workflows/marketplace-stats.yml.
 *
 * Usage: node scripts/marketplace-stats.mjs [--dry-run] [--store-directory <dir>]
 * Environment: MARKETPLACE_BUCKET, GH_TOKEN (read the releases), AWS credentials.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RELEASE_REPOSITORY } from "./lib/plugin-package.mjs";
import { DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, createDirectoryStore, createS3Store } from "./lib/marketplace-publish.mjs";
import { STATS_SCHEMA, addDay, buildSnapshot, buildSummary } from "./lib/marketplace-stats.mjs";

export const STATS_PREFIX = "stats/";

/** Every release of the plugins repository with its assets (paginated). */
function readReleases() {
  const result = spawnSync("gh", ["api", "--paginate", `repos/${RELEASE_REPOSITORY}/releases?per_page=100`, "--jq", ".[] | {tag_name, assets: [.assets[] | {name, download_count}]}"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`gh api releases failed: ${result.stderr.trim()}`);
  return result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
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
export function refreshStats({ store, releases, now = new Date(), workDirectory, dryRun = false, log = console.error }) {
  const previous = readJson(store, `${STATS_PREFIX}snapshot.json`, workDirectory);
  const history = readJson(store, `${STATS_PREFIX}history.json`, workDirectory)?.days ?? {};
  const snapshot = buildSnapshot(releases, now);
  const days = addDay(history, previous, snapshot);
  const summary = buildSummary(snapshot, days, now);
  const files = {
    "snapshot.json": snapshot,
    "history.json": { schema: STATS_SCHEMA, days },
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
  const store = storeIndex >= 0
    ? createDirectoryStore(resolve(argumentList[storeIndex + 1] ?? ""))
    : createS3Store(process.env[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET);
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-stats-"));
  try {
    console.log(JSON.stringify(refreshStats({ store, releases: readReleases(), workDirectory, dryRun: argumentList.includes("--dry-run") })));
  } catch (error) {
    console.error(`marketplace-stats: ${error.message}`);
    process.exit(1);
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}
