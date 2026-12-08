/**
 * The check `auto-update-verify` (docs/plans/marketplace-auto-version-update.md): for a pull request that touches `community-auto-updates.json`,
 * recomputes from the repository (never from a scan record or an archive: it holds no credential) what the pull request adds, and refuses what does
 * not hold (scripts/lib/auto-update-check.mjs). It runs the code of the base: the workflow checks out the base, never the pull request, and reads the
 * pull request's files only as data, through the API.
 *
 * Usage: node scripts/check-auto-update.mjs --changed-files <ndjson of {filename, previous_filename, status}> --base-mode <mode> --new-mode <mode> --base-file <json> --new-file <json>
 *          --pull-request <n> --pull-request-created-at <iso> --approved true|false
 * Environment: GITHUB_REPOSITORY, GH_TOKEN (the count of the last 24 hours)
 * Exit: 0 when the pull request does not touch the file, or when everything holds; 1 with the list of what is wrong.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { AUTO_UPDATES_FILE_NAME } from "./lib/auto-update-constants.mjs";
import { autoUpdateFileProblems, updatesUsedLast24h, verifyAutoUpdateChange } from "./lib/auto-update-check.mjs";
import { pathsOfChanges } from "./lib/auto-yank.mjs";
import { readCommunityPlugins } from "./lib/community-plugins.mjs";
import { listFirstPartyPlugins } from "./lib/first-party-scan.mjs";
import { readMarketplaceState } from "./lib/marketplace-state.mjs";
import { join } from "node:path";

const AUTOUPDATE_APP_AUTHOR = "app/graphrt-plugins-autoupdate";

function runGh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(result.stderr || result.error?.message || "").trim().slice(0, 200)}`);
  return result.stdout;
}

function readJsonFile(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { unreadable: true };
  }
}

/** @returns `{exitCode, problems, applicable}` (object) */
export async function run({ root = REPO_ROOT, environment = process.env, argumentList = [], now = Date.now(), gh = runGh, log = console.error } = {}) {
  const option = (name) => (argumentList.includes(name) ? argumentList[argumentList.indexOf(name) + 1] : null);
  let changes;
  try {
    const listPath = option("--changed-files");
    changes = existsSync(listPath ?? "") ? readFileSync(listPath, "utf8").split("\n").map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line)) : [];
  } catch {
    log("auto-update-verify: the list of changed files cannot be read");
    return { exitCode: 1, problems: ["the list of changed files cannot be read"], applicable: true };
  }
  if (!pathsOfChanges(changes).includes(AUTO_UPDATES_FILE_NAME)) {
    log(`this pull request does not touch ${AUTO_UPDATES_FILE_NAME}: nothing to check`);
    return { exitCode: 0, problems: [], applicable: false };
  }
  const pullRequest = Number(option("--pull-request"));
  const problems = autoUpdateFileProblems({ changes, baseMode: option("--base-mode") || null, newMode: option("--new-mode") || null });
  let history;
  try {
    history = updatesUsedLast24h(gh, { repository: environment.GITHUB_REPOSITORY ?? "Graphrt/graphrt-plugins", author: AUTOUPDATE_APP_AUTHOR, now, excludePullRequest: Number.isInteger(pullRequest) ? pullRequest : null });
  } catch (error) {
    // The count is a limit that cannot be checked: the check fails (it does not assume zero).
    const reasons = [`the count of the last 24 hours cannot be read: ${error.message.slice(0, 160)}`];
    reasons.forEach((reason) => log(`auto-update-verify: ${reason}`));
    return { exitCode: 1, problems: reasons, applicable: true };
  }
  let registry;
  let state;
  try {
    registry = readCommunityPlugins(join(root, "community-plugins.json"));
    state = readMarketplaceState(join(root, "marketplace-state.json"), join(root, "marketplace-auto-yanks.json"), new Set(listFirstPartyPlugins(root)), null);
  } catch (error) {
    problems.push(`the registry or the state at the base cannot be read: ${String(error.message).slice(0, 120)}`);
    problems.forEach((problem) => log(`auto-update-verify: ${problem}`));
    return { exitCode: 1, problems, applicable: true };
  }
  problems.push(...verifyAutoUpdateChange({
    baseFile: readJsonFile(option("--base-file")), newFile: readJsonFile(option("--new-file")), registry, state, root,
    officialNames: new Set(listFirstPartyPlugins(root)), history, now, createdAtMs: Date.parse(option("--pull-request-created-at") ?? ""),
    maintainerApproved: option("--approved") === "true",
  }));
  for (const problem of problems) {
    log(`auto-update-verify: ${problem}`);
    if (environment.GITHUB_ACTIONS === "true") console.log(`::error title=auto-update-verify::${problem.replace(/[\r\n%:]/g, " ").slice(0, 300)}`);
  }
  if (problems.length === 0) log("auto-update-verify: every added entry is recomputed from the repository and holds");
  return { exitCode: problems.length > 0 ? 1 : 0, problems, applicable: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ argumentList: process.argv.slice(2) }).then((result) => process.exit(result.exitCode), (error) => {
    console.error(`auto-update-verify: ${error.message}`);
    process.exit(2);
  });
}
