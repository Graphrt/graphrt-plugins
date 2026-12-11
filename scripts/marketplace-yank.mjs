/**
 * The automatic yank (docs/plans/marketplace-auto-yank.md): derives the packages of every published version from its tarball (checked against the
 * signed head), asks osv.dev for `MAL-*` advisories, writes the job summary and an artifact, and opens or updates one alert issue when there is
 * something to look at. In **shadow** mode that is all. It is **on** only with `MARKETPLACE_AUTOYANK=1` **and** a token of the yank App: then it
 * also opens the pull request (scripts/lib/auto-yank-opener.mjs). Without either it is shadow, which is not a failure.
 *
 * Usage: node scripts/marketplace-yank.mjs [--artifact-dir <dir>] [--cache-dir <dir>] [--no-issue]
 * Environment: GITHUB_STEP_SUMMARY, GITHUB_REPOSITORY, MARKETPLACE_AUTOYANK (unset or 0: shadow), GH_TOKEN (the issue; the App's token when on),
 *   YANK_APP_TOKEN (the App's token), YANK_APP_CONFIGURED (`true`: the App's id and key are set), READ_TOKEN (the workflow's token, reads checks)
 * Exit: 1 when there is a candidate, a first-party alert, a third-party version that could not be checked, or something of the pull request that a
 * person has to look at (red is how the path says "look"); 0 otherwise.
 * A source that does not answer (osv.dev, the marketplace) is no action and not red.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeRunners } from "./marketplace-autoupdate.mjs";
import { REPO_ROOT } from "./plugins.mjs";
import { makeCommand } from "./lib/auto-update-commands.mjs";
import { LIMITS, SourceUnavailable, createContext, planPullRequest, readHead, readSuppressions, scanHead } from "./lib/auto-yank.mjs";
import { YANK_APP_AUTHOR, runYankOpener } from "./lib/auto-yank-opener.mjs";
import { entriesUsedLast24h, fingerprintOf, raiseAlert, renderSummary } from "./lib/auto-yank-report.mjs";
import { SUPPRESSIONS_FILE_NAME } from "./lib/auto-yanks.mjs";
import { listFirstPartyPlugins } from "./lib/first-party-scan.mjs";
import { readMarketplaceState } from "./lib/marketplace-state.mjs";

/** `gh` with another token than the process has (the App may not read checks; the workflow's own token may), or null without one. */
function readerWith(token) {
  if (!token) return null;
  const command = makeCommand({ secrets: [token], cwd: REPO_ROOT });
  return (args) => command("gh", args, { environment: { GH_TOKEN: token } });
}

/**
 * One run. Returns the exit code and what it found, for the tests.
 *
 * @param options.ctxOptions - Passed to createContext (fetch, baseUrl, now, publicKeyPath...) (object)
 */
export async function run({ root = REPO_ROOT, environment = process.env, argumentList = [], ctxOptions = {}, gh, ghRead, git, log = console.error } = {}) {
  const option = (name) => (argumentList.includes(name) ? argumentList[argumentList.indexOf(name) + 1] : null);
  const switchedOn = environment.MARKETPLACE_AUTOYANK === "1";
  const mode = switchedOn && environment.YANK_APP_TOKEN ? "on" : "shadow";
  const notes = [];
  if (switchedOn && mode === "shadow") {
    log("MARKETPLACE_AUTOYANK=1 without a token of the yank App: this run is a shadow run");
    // The App is set up and gave no token: that is a fault. No App at all is the state before the owner's steps.
    if (environment.YANK_APP_CONFIGURED === "true") notes.push("the yank App is configured but gave no token: no pull request is opened");
  }
  const runners = makeRunners(environment);
  const runGh = gh ?? runners.gh;
  const readGh = ghRead ?? gh ?? readerWith(environment.READ_TOKEN) ?? runners.gh;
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
  let countKnown = true;
  try {
    usedLast24h = entriesUsedLast24h(runGh, { repository: environment.GITHUB_REPOSITORY ?? "Graphrt/graphrt-plugins", author: YANK_APP_AUTHOR, now });
  } catch (error) {
    countKnown = false;
    log(`the count of the last 24 hours could not be read (${error.message})${mode === "shadow" ? "; counted as zero in shadow mode" : ""}`);
  }
  let plan = planPullRequest(scanned.candidates, { usedLast24h });
  let actions = [];
  if (mode === "on") {
    if (!countKnown) notes.push("the count of the last 24 hours cannot be read: nothing is opened");
    else {
      try {
        const outcome = runYankOpener({
          candidates: scanned.candidates, notLookedAt: scanned.inventory.notLookedAt, usedLast24h, root, gh: runGh, ghRead: readGh, git: git ?? runners.git,
          repository: environment.GITHUB_REPOSITORY ?? "Graphrt/graphrt-plugins", now, workDirectory, log,
        });
        notes.push(...outcome.notes);
        actions = outcome.actions;
        plan = { ...plan, queued: outcome.queued };
      } catch (error) {
        log(`the pull request of the yank could not be handled: ${error.message}`);
        notes.push(`the pull request of the yank could not be handled: ${error.message.slice(0, 160)}`);
      }
    }
  }
  const summary = renderSummary({ mode, inventory: scanned.inventory, candidates: scanned.candidates, queued: plan.queued, alerts: scanned.alerts, usedLast24h, generatedAt: now.toISOString(), headSeq: head.seq, notes, actions });
  log(summary);
  if (environment.GITHUB_STEP_SUMMARY) appendFileSync(environment.GITHUB_STEP_SUMMARY, summary);
  const artifactDirectory = option("--artifact-dir");
  if (artifactDirectory) {
    mkdirSync(artifactDirectory, { recursive: true });
    writeFileSync(join(artifactDirectory, "auto-yank-candidates.json"), `${JSON.stringify({ mode, generatedAt: now.toISOString(), headSeq: head.seq, inventory: scanned.inventory, candidates: scanned.candidates, queued: plan.queued, alerts: scanned.alerts, usedLast24h, limits: LIMITS, notes, actions }, null, 2)}\n`);
  }
  const thirdPartyUnchecked = scanned.inventory.unchecked.filter((item) => item.origin === "third-party");
  const findings = scanned.candidates.length > 0 || scanned.alerts.length > 0 || thirdPartyUnchecked.length > 0 || notes.length > 0;
  if (findings && !argumentList.includes("--no-issue")) {
    try {
      const outcome = raiseAlert(runGh, { repository: environment.GITHUB_REPOSITORY ?? "Graphrt/graphrt-plugins", body: summary, hasFindings: true, fingerprint: fingerprintOf({ candidates: scanned.candidates, alerts: scanned.alerts, unchecked: thirdPartyUnchecked, notes }) });
      log(`alert issue: ${outcome}`);
    } catch (error) {
      log(`the alert issue could not be written (${error.message}); the red run is the alert`);
    }
  }
  return { exitCode: findings ? 1 : 0, mode, notes, actions, candidates: scanned.candidates, alerts: scanned.alerts, inventory: scanned.inventory, plan, summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ argumentList: process.argv.slice(2) }).then((result) => process.exit(result.exitCode), (error) => {
    console.error(`marketplace-yank: ${error.message}`);
    process.exit(2);
  });
}
