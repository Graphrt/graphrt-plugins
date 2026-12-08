/**
 * The check `auto-yank-verify` (docs/plans/marketplace-auto-yank.md): for a pull request that touches `marketplace-auto-yanks.json`, recomputes
 * the evidence of every added yank from public data (scripts/lib/auto-yank.mjs) and refuses what does not match. It runs the code of `main`
 * (the workflow checks out the base, never the pull request) and reads the pull request's files only as data, through the API.
 *
 * Usage: node scripts/check-auto-yank.mjs --changed-files <ndjson of {filename, previous_filename, status}> --base-mode <mode> --new-mode <mode> --base-file <json> --new-file <json> --base-suppressions <json> --new-suppressions <json>
 *          --pull-request <n> --pull-request-created-at <iso> --approved true|false
 * Environment: GITHUB_REPOSITORY, GH_TOKEN (the count of the last 24 hours)
 * Exit: 0 when the pull request does not touch the file, or when everything holds; 1 with the list of what is wrong.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { createContext, fileChangeProblems, pathsOfChanges, verifyAutoYankChange } from "./lib/auto-yank.mjs";
import { entriesUsedLast24h } from "./lib/auto-yank-report.mjs";
import { AUTO_YANKS_FILE_NAME, SUPPRESSIONS_FILE_NAME } from "./lib/auto-yanks.mjs";
import { listFirstPartyPlugins } from "./lib/first-party-scan.mjs";
import { readMarketplaceState } from "./lib/marketplace-state.mjs";

const YANK_APP_AUTHOR = "app/graphrt-plugins-yank";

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

/**
 * @returns `{exitCode, problems}` (object)
 */
export async function run({ root = REPO_ROOT, environment = process.env, argumentList = [], ctxOptions = {}, gh = runGh, log = console.error } = {}) {
  const option = (name) => (argumentList.includes(name) ? argumentList[argumentList.indexOf(name) + 1] : null);
  // The compare API's files, one JSON object per line: `{filename, previous_filename, status}`. A rename lists the new name in `filename` and the old
  // one in `previous_filename`, so both are read; a file this check cannot read is a failure, not a pass.
  let changes;
  try {
    const listPath = option("--changed-files");
    changes = existsSync(listPath ?? "") ? readFileSync(listPath, "utf8").split("\n").map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line)) : [];
  } catch {
    log("auto-yank-verify: the list of changed files cannot be read");
    return { exitCode: 1, problems: ["the list of changed files cannot be read"], applicable: true };
  }
  const changedFiles = pathsOfChanges(changes);
  const touches = changedFiles.includes(AUTO_YANKS_FILE_NAME);
  if (!touches) {
    // Not ours to check: the pull request touches the file neither by its name nor as the old name of a rename. (A change of the suppressions alone is a reviewed file of the owner.)
    log("this pull request does not touch marketplace-auto-yanks.json: nothing to check");
    return { exitCode: 0, problems: [], applicable: false };
  }
  const pullRequest = Number(option("--pull-request"));
  const now = ctxOptions.now ?? new Date();
  const baseFile = readJsonFile(option("--base-file")) ?? { schema: 1, plugins: {} };
  const newFile = readJsonFile(option("--new-file"));
  const suppressionsOf = (path) => (readJsonFile(path)?.suppressions ?? []);
  const state = readMarketplaceState(join(root, "marketplace-state.json"), join(root, AUTO_YANKS_FILE_NAME));
  const officialNames = new Set(listFirstPartyPlugins(root));
  let usedLast24h;
  try {
    usedLast24h = entriesUsedLast24h(gh, { repository: environment.GITHUB_REPOSITORY ?? "Graphrt/graphrt-plugins", author: YANK_APP_AUTHOR, now, excludePullRequest: Number.isInteger(pullRequest) ? pullRequest : null });
  } catch (error) {
    // The count is a limit that cannot be checked: the check fails (it does not assume zero).
    const problems = [`the count of the last 24 hours cannot be read: ${error.message.slice(0, 160)}`];
    problems.forEach((problem) => log(`auto-yank-verify: ${problem}`));
    return { exitCode: 1, problems, applicable: true };
  }
  const ctx = createContext({ workDirectory: join(tmpdir(), `auto-yank-verify-${process.pid}`), now, ...ctxOptions });
  const problems = fileChangeProblems({ changes, baseMode: option("--base-mode") || null, newMode: option("--new-mode") || null });
  problems.push(...await verifyAutoYankChange(ctx, {
    baseFile, newFile, changedFiles,
    baseSuppressions: suppressionsOf(option("--base-suppressions")), newSuppressions: suppressionsOf(option("--new-suppressions")),
    maintainerApproved: option("--approved") === "true", usedLast24h, firstSeenAt: option("--pull-request-created-at"),
    isYanked: (name, version) => Boolean(state.plugins?.[name]?.yanked?.[version]),
    isOfficial: (name) => officialNames.has(name),
  }));
  for (const problem of problems) {
    log(`auto-yank-verify: ${problem}`);
    if (environment.GITHUB_ACTIONS === "true") console.log(`::error title=auto-yank-verify::${problem.replace(/[\r\n%:]/g, " ").slice(0, 300)}`);
  }
  if (problems.length === 0) log("auto-yank-verify: every added yank is recomputed and holds");
  return { exitCode: problems.length > 0 ? 1 : 0, problems, applicable: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run({ argumentList: process.argv.slice(2) }).then((result) => process.exit(result.exitCode), (error) => {
    console.error(`auto-yank-verify: ${error.message}`);
    process.exit(2);
  });
}
