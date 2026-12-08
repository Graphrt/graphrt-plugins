/**
 * The opener of the automatic version-only update (scripts/lib/auto-update-opener.mjs, docs/plans/marketplace-auto-version-update.md), for
 * `.github/workflows/marketplace-autoupdate.yml` every 15 minutes. `MARKETPLACE_AUTOUPDATE`: unset or `0` does nothing; `shadow` writes the job summary
 * with what it would open and opens nothing; `1` opens the pull request of an eligible submission (it needs the GitHub App of the owner).
 *
 * Usage: node scripts/marketplace-autoupdate.mjs
 * Environment: MARKETPLACE_AUTOUPDATE, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, GH_TOKEN (the App's token, mode 1 only), MARKETPLACE_BUCKET, AWS credentials (read only).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { gitCredentialEnvironment, makeCommand } from "./lib/auto-update-commands.mjs";
import { modeOf, runOpener } from "./lib/auto-update-opener.mjs";
import { DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, createS3Store } from "./lib/marketplace-publish.mjs";
import { readSubmissionRecords } from "./lib/marketplace-submissions.mjs";

const COMMAND_TIMEOUT_MS = 2 * 60 * 1000;

/** `git` and `gh` with the App's token kept out of every argument, URL and message (scripts/lib/auto-update-commands.mjs). */
export function makeRunners(environment = process.env, { spawn } = {}) {
  const token = environment.GH_TOKEN ?? "";
  const command = makeCommand({ secrets: [token], timeoutMs: COMMAND_TIMEOUT_MS, cwd: REPO_ROOT, ...(spawn ? { spawn } : {}) });
  return {
    gh: (args) => command("gh", args),
    // Only a push authenticates, and only in mode 1 (the checkout keeps no credential): the token is in the environment of that one command.
    git: (args) => command("git", args, args.includes("push") && token ? { environment: gitCredentialEnvironment(token) } : {}),
  };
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
      ...makeRunners(environment),
    });
    return result.exitCode ?? 0;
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
