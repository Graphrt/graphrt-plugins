/**
 * Compares, for every plugin, what the repository says with what is published: the manifest version, the maturity
 * label in plugin-status.json, the GitHub Release `<name>-v<version>` (a Pre-release only when the version has a
 * suffix) and the marketplace (plugins.graphrt.com: the stable or beta pointer must be that version). Needs the
 * network and `gh`; read-only. Exit 1 when anything does not match.
 *
 * Usage: node scripts/verify-release-consistency.mjs [--table]
 *   --table  also print one line per plugin
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./plugins.mjs";
import { listPluginNames, RELEASE_REPOSITORY } from "./lib/plugin-package.mjs";
import { channelForVersion, marketplaceBaseUrl } from "./lib/marketplace.mjs";
import { readPluginStatuses } from "./lib/plugin-status.mjs";
import { readMarketplaceState } from "./lib/marketplace-state.mjs";

const releasesOutput = spawnSync("gh", ["api", `repos/${RELEASE_REPOSITORY}/releases`, "--paginate", "--jq", ".[] | [.tag_name, .prerelease, .draft] | @tsv"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
if (releasesOutput.status !== 0) throw new Error(`gh api failed: ${releasesOutput.stderr}`);
const releases = new Map(releasesOutput.stdout.trim().split("\n").map((line) => line.split("\t")).map(([tag, prerelease, draft]) => [tag, { prerelease: prerelease === "true", draft: draft === "true" }]));

const baseUrl = marketplaceBaseUrl();
async function listChannel(channel) {
  const served = new Map();
  let cursor = null;
  do {
    const response = await fetch(`${baseUrl}/v1/plugins?channel=${channel}&limit=200${cursor ? `&cursor=${cursor}` : ""}`);
    if (!response.ok) throw new Error(`${baseUrl} answered ${response.status}`);
    const page = await response.json();
    for (const item of page.items ?? []) served.set(item.name, item.version);
    cursor = page.next_cursor ?? null;
  } while (cursor);
  return served;
}
const marketplace = { stable: await listChannel("stable"), beta: await listChannel("beta") };

const statuses = readPluginStatuses();
// The static catalog (older CLI and Desktop) must not list a version that marketplace-state.json yanks.
const state = readMarketplaceState();
const staticCatalog = await (await fetch(`https://github.com/${RELEASE_REPOSITORY}/releases/download/catalog/index-v2.json`)).json();
const staticVersions = new Map((staticCatalog.plugins ?? []).map((entry) => [entry.name, entry.version]));
const rows = [];
const problems = [];
for (const name of listPluginNames()) {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, name, "graphrt-plugin.json"), "utf8"));
  const version = manifest.version;
  const channel = channelForVersion(version);
  const release = releases.get(`${name}-v${version}`);
  const served = marketplace[channel].get(name);
  const status = statuses[name]?.status ?? "none";
  const rowProblems = [];
  if (!release) rowProblems.push("no GitHub release");
  else if (release.draft) rowProblems.push("release is a draft");
  else if (release.prerelease !== (channel === "beta")) rowProblems.push(`GitHub ${release.prerelease ? "Pre-release" : "release"} but version is ${channel}`);
  if (served !== version) rowProblems.push(`marketplace ${channel} serves ${served ?? "nothing"}`);
  const staticVersion = staticVersions.get(name);
  if (staticVersion && state.plugins?.[name]?.yanked?.[staticVersion]) rowProblems.push(`the static catalog still lists yanked ${staticVersion}`);
  if (channel === "stable" && /^1\./.test(version) && status === "experimental") rowProblems.push("1.x but experimental");
  rows.push({ name, version, status, github: release ? (release.prerelease ? "pre" : "stable") : "-", marketplace: served ?? "-", ok: rowProblems.length === 0 });
  for (const problem of rowProblems) problems.push(`${name}@${version}: ${problem}`);
}
if (process.argv.includes("--table")) for (const row of rows) console.log(`${row.ok ? "ok " : "BAD"} ${row.name.padEnd(28)} ${row.version.padEnd(14)} ${row.status.padEnd(13)} gh:${row.github.padEnd(7)} mp:${row.marketplace}`);
const count = (predicate) => rows.filter(predicate).length;
console.error(`${rows.length} plugins: ${count((row) => row.ok)} consistent; stable versions ${count((row) => !row.version.includes("-"))}, pre-release versions ${count((row) => row.version.includes("-"))}.`);
if (problems.length > 0) {
  console.error(`Mismatches:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
