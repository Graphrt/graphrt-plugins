/**
 * The automatic yank in shadow mode (docs/plans/marketplace-auto-yank.md): derives the packages of every published version from its tarball (checked
 * against the signed head), asks osv.dev for `MAL-*` advisories, and reports what the path would do. It opens **no** pull request and needs no App:
 * it writes the job summary and an artifact, and (with the workflow's token) opens or updates one alert issue when there is a candidate. Opening the
 * pull request is the next step, behind `MARKETPLACE_AUTOYANK=1`; until it exists that value behaves as shadow too.
 *
 * Usage: node scripts/marketplace-yank.mjs [--artifact-dir <dir>] [--cache-dir <dir>] [--no-issue]
 * Environment: GITHUB_STEP_SUMMARY, GITHUB_REPOSITORY, GH_TOKEN (the issue), MARKETPLACE_AUTOYANK (unset or 0: shadow)
 * Exit: 1 when there is a candidate, a first-party alert, or a third-party version that could not be checked (red is how shadow mode says "look"); 0 otherwise.
 * A source that does not answer (osv.dev, the marketplace) is no action and not red.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { LIMITS, SourceUnavailable, createContext, planPullRequest, readHead, readSuppressions, scanHead } from "./lib/auto-yank.mjs";
import { entriesUsedLast24h, fingerprintOf, raiseAlert, renderSummary } from "./lib/auto-yank-report.mjs";
import { SUPPRESSIONS_FILE_NAME } from "./lib/auto-yanks.mjs";
import { listFirstPartyPlugins } from "./lib/first-party-scan.mjs";
import { readMarketplaceState } from "./lib/marketplace-state.mjs";

const YANK_APP_AUTHOR = "app/graphrt-plugins-yank";

function runGh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(result.stderr || result.error?.message || "").trim().slice(0, 200)}`);
  return result.stdout;
}

/**
 * One run. Returns the exit code and what it found, for the tests.
 *
 * @param options.ctxOptions - Passed to createContext (fetch, baseUrl, now, publicKeyPath...) (object)
 */
export async function run({ root = REPO_ROOT, environment = process.env, argumentList = [], ctxOptions = {}, gh = runGh, log = console.error } = {}) {
  const option = (name) => (argumentList.includes(name) ? argumentList[argumentList.indexOf(name) + 1] : null);
  const mode = environment.MARKETPLACE_AUTOYANK === "1" ? "on" : "shadow";
  if (mode === "on") log("MARKETPLACE_AUTOYANK=1: opening pull requests is not in this version, so this run is a shadow run too");
  const now = ctxOptions.now ?? new Date();
  const workDirectory = join(tmpdir(), `marketplace-yank-${process.pid}`);
  const ctx = createContext({ workDirectory, now, ...ctxOptions });
  // The highest `seq` of the head seen so far is kept with the cache: a head with a lower one is an older head played back, and nothing is done with it.
  const seqPath = option("--cache-dir") ? join(option("--cache-dir"), "head-seq.json") : null;
  let minimumSeq = 0;
  if (seqPath && existsSync(seqPath)) {
    try {
      minimumSeq = Number(JSON.parse(readFileSync(seqPath, "utf8")).seq) || 0;
    } catch {
      minimumSeq = 0;
    }
  }
  let head;
  try {
    head = await readHead(ctx, { minimumSeq });
    if (seqPath && Number.isInteger(head.seq) && head.seq >= minimumSeq) {
      mkdirSync(option("--cache-dir"), { recursive: true });
      writeFileSync(seqPath, JSON.stringify({ seq: head.seq }));
    }
  } catch (error) {
    if (error instanceof SourceUnavailable) {
      log(`no action: ${error.message}`);
      if (environment.GITHUB_ACTIONS === "true") console.log(`::warning title=automatic yank::no action: ${error.message.replace(/[\r\n%]/g, " ").slice(0, 200)}`);
      return { exitCode: 0, noAction: true };
    }
    throw error;
  }
  const state = readMarketplaceState(join(root, "marketplace-state.json"), join(root, "marketplace-auto-yanks.json"));
  const alreadyYanked = new Set();
  for (const [name, entry] of Object.entries(head.plugins ?? {})) for (const version of Object.keys(entry.yanked ?? {})) alreadyYanked.add(`${name}@${version}`);
  for (const [name, entry] of Object.entries(state.plugins ?? {})) for (const version of Object.keys(entry.yanked ?? {})) alreadyYanked.add(`${name}@${version}`);
  const officialNames = new Set(listFirstPartyPlugins(root));
  const suppressions = readSuppressions(join(root, SUPPRESSIONS_FILE_NAME));
  const scanned = await scanHead(ctx, head, { suppressions, alreadyYanked, cacheDirectory: option("--cache-dir"), official: (name) => officialNames.has(name), log });
  let usedLast24h = 0;
  try {
    usedLast24h = entriesUsedLast24h(gh, { repository: environment.GITHUB_REPOSITORY ?? "Graphrt/graphrt-plugins", author: YANK_APP_AUTHOR, now });
  } catch (error) {
    log(`the count of the last 24 hours could not be read (${error.message}); counted as zero in shadow mode`);
  }
  const plan = planPullRequest(scanned.candidates, { usedLast24h });
  const summary = renderSummary({ mode, inventory: scanned.inventory, candidates: scanned.candidates, queued: plan.queued, alerts: scanned.alerts, usedLast24h, generatedAt: now.toISOString(), headSeq: head.seq });
  log(summary);
  if (environment.GITHUB_STEP_SUMMARY) appendFileSync(environment.GITHUB_STEP_SUMMARY, summary);
  const artifactDirectory = option("--artifact-dir");
  if (artifactDirectory) {
    mkdirSync(artifactDirectory, { recursive: true });
    writeFileSync(join(artifactDirectory, "auto-yank-candidates.json"), `${JSON.stringify({ mode, generatedAt: now.toISOString(), headSeq: head.seq, inventory: scanned.inventory, candidates: scanned.candidates, queued: plan.queued, alerts: scanned.alerts, usedLast24h, limits: LIMITS }, null, 2)}\n`);
  }
  const thirdPartyUnchecked = scanned.inventory.unchecked.filter((item) => item.origin === "third-party");
  const findings = scanned.candidates.length > 0 || scanned.alerts.length > 0 || thirdPartyUnchecked.length > 0;
  if (findings && !argumentList.includes("--no-issue")) {
    try {
      const outcome = raiseAlert(gh, { repository: environment.GITHUB_REPOSITORY ?? "Graphrt/graphrt-plugins", body: summary, hasFindings: true, fingerprint: fingerprintOf({ candidates: scanned.candidates, alerts: scanned.alerts, unchecked: thirdPartyUnchecked }) });
      log(`alert issue: ${outcome}`);
    } catch (error) {
      log(`the alert issue could not be written (${error.message}); the red run is the alert`);
    }
  }
  return { exitCode: findings ? 1 : 0, candidates: scanned.candidates, alerts: scanned.alerts, inventory: scanned.inventory, plan, summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ argumentList: process.argv.slice(2) }).then((result) => process.exit(result.exitCode), (error) => {
    console.error(`marketplace-yank: ${error.message}`);
    process.exit(2);
  });
}
