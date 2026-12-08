/**
 * After the release has uploaded to the marketplace and checked it (`.github/workflows/release.yml`): marks the submissions of the versions it published
 * automatically as `auto_published`, from `dist/auto-published.json` that publish-plugins.mjs wrote. Never earlier: a version that did not go out leaves
 * its submission `pending`. A failure to mark is an error annotation and not a failed release (the version is out; the next run marks it).
 *
 * Usage: node scripts/marketplace-auto-published.mjs [--out dist]
 * Environment: MARKETPLACE_BUCKET, AWS credentials (the release's).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { markAutoPublished } from "./lib/auto-update-release.mjs";
import { DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, createS3Store } from "./lib/marketplace-publish.mjs";

export function main(argumentList = process.argv.slice(2), environment = process.env, { store = null, now = Date.now() } = {}) {
  const outAt = argumentList.indexOf("--out");
  const listPath = join(outAt === -1 ? resolve(REPO_ROOT, "dist") : resolve(argumentList[outAt + 1] ?? ""), "auto-published.json");
  if (!existsSync(listPath)) {
    console.error("no version was published automatically in this run");
    return { marked: [], skipped: [] };
  }
  const items = JSON.parse(readFileSync(listPath, "utf8"));
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-auto-published-"));
  try {
    const result = markAutoPublished({ store: store ?? createS3Store(environment[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET), items, workDirectory, now });
    if (environment.GITHUB_ACTIONS === "true") for (const item of result.skipped) console.log(`::error title=auto_published::${String(item.submission).slice(0, 30)} is not marked: ${item.why.replace(/[\r\n%:]/g, " ")}`);
    return result;
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`marketplace-auto-published: ${error.message}`);
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=auto_published::${String(error.message).replace(/[\r\n%:]/g, " ").slice(0, 200)}`);
  }
}
