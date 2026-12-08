/**
 * The opener of the automatic version-only update (scripts/lib/auto-update-opener.mjs, docs/plans/marketplace-auto-version-update.md), for
 * `.github/workflows/marketplace-autoupdate.yml` every 15 minutes. `MARKETPLACE_AUTOUPDATE`: unset or `0` does nothing; `shadow` writes the job summary
 * with what it would open and opens nothing; `1` opens the pull request of an eligible submission (it needs the GitHub App of the owner).
 *
 * Usage: node scripts/marketplace-autoupdate.mjs
 * Environment: MARKETPLACE_AUTOUPDATE, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, GH_TOKEN (the App's token, mode 1 only), MARKETPLACE_BUCKET, AWS credentials (read only).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { modeOf, runOpener } from "./lib/auto-update-opener.mjs";
import { DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, createS3Store } from "./lib/marketplace-publish.mjs";
import { readSubmissionRecords } from "./lib/marketplace-submissions.mjs";

const COMMAND_TIMEOUT_MS = 2 * 60 * 1000;

function command(name, argumentList, { cwd = REPO_ROOT } = {}) {
  const result = spawnSync(name, argumentList, { cwd, encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${name} ${argumentList.slice(0, 2).join(" ")} failed: ${(result.stderr || result.error?.message || "").trim().split("\n")[0].slice(0, 200)}`);
  return result.stdout;
}

/** `git` with the App's token as the credential of the push (the checkout keeps none), only in mode 1. */
function git(argumentList) {
  const token = process.env.GH_TOKEN;
  const auth = token && argumentList.includes("push") ? ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`] : [];
  return command("git", [...auth, ...argumentList]);
}

export async function main(environment = process.env) {
  if (modeOf(environment.MARKETPLACE_AUTOUPDATE) === "off") {
    console.error("MARKETPLACE_AUTOUPDATE is not shadow or 1: nothing to do");
    return 0;
  }
  const store = createS3Store(environment[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET, { timeoutMs: COMMAND_TIMEOUT_MS });
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-autoupdate-"));
  try {
    const result = await runOpener({
      root: REPO_ROOT, environment, store, workDirectory,
      readPendingItems: () => readSubmissionRecords(store, workDirectory),
      gh: (args) => command("gh", args), git,
    });
    return result.mode === "on" && result.chosen && !result.opened ? 1 : 0;
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`marketplace-autoupdate: ${error.message}`);
    process.exit(2);
  });
}
