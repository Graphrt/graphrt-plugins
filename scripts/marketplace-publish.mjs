/**
 * Writes the signed marketplace files to plugins.graphrt.com's bucket, for the release workflow (after the static
 * catalog is published). See scripts/lib/marketplace-publish.mjs.
 *
 * Usage:
 *   node scripts/marketplace-publish.mjs publish [--out dist] [--dry-run]   statements, blobs, then the head
 *   node scripts/marketplace-publish.mjs refresh [--dry-run]                re-sign the head with marketplace-state.json
 *                                                                           applied (weekly, D6, and on a state change)
 *   node scripts/marketplace-publish.mjs compare [--out dist] --seq <n>     the live API against index-v2.json
 *
 * Environment: MARKETPLACE_BUCKET (default graphrt-marketplace-389831884942), GRAPHRT_MARKETPLACE_URL (default
 * https://plugins.graphrt.com), the catalog signing key (GRAPHRT_CATALOG_SIGNING_KEY), AWS credentials.
 * With `--store-directory <dir>` a local directory stands in for the bucket.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { CATALOG_V2_INDEX_NAME } from "./lib/catalog-v2.mjs";
import { marketplaceBaseUrl } from "./lib/marketplace.mjs";
import { readMarketplaceState } from "./lib/marketplace-state.mjs";
import { PRERELEASES_FILE_NAME } from "./pack-plugins.mjs";
import {
  DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, compareApiWithIndex, createDirectoryStore, createS3Store, publishMarketplace, refreshMarketplaceHead,
} from "./lib/marketplace-publish.mjs";

export function parseArguments(argumentList) {
  const [command, ...rest] = argumentList;
  if (!["publish", "refresh", "compare"].includes(command)) throw new Error("usage: node scripts/marketplace-publish.mjs publish|refresh|compare [--out dist] [--dry-run] [--seq n] [--store-directory dir]");
  const options = { command, outputDirectory: join(REPO_ROOT, "dist"), dryRun: false, seq: null, storeDirectory: null };
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--out") options.outputDirectory = resolve(rest[++index] ?? "");
    else if (argument === "--seq") options.seq = Number(rest[++index]);
    else if (argument === "--store-directory") options.storeDirectory = resolve(rest[++index] ?? "");
    else throw new Error(`unknown argument ${argument}`);
  }
  if (command === "compare" && !Number.isSafeInteger(options.seq)) throw new Error("compare needs --seq <head seq>");
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const store = options.storeDirectory
    ? createDirectoryStore(options.storeDirectory)
    : createS3Store(process.env[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET);
  const catalogDirectory = join(options.outputDirectory, "catalog");
  const readIndex = () => JSON.parse(readFileSync(join(catalogDirectory, CATALOG_V2_INDEX_NAME), "utf8"));
  const readPrereleases = () => (existsSync(join(catalogDirectory, PRERELEASES_FILE_NAME)) ? JSON.parse(readFileSync(join(catalogDirectory, PRERELEASES_FILE_NAME), "utf8")).plugins ?? [] : []);
  const state = readMarketplaceState();
  if (options.command === "compare") {
    const problems = await compareApiWithIndex({ baseUrl: marketplaceBaseUrl(), indexV2: readIndex(), prereleasePlugins: readPrereleases(), state, seq: options.seq });
    if (problems.length > 0) throw new Error(`the marketplace API disagrees with ${CATALOG_V2_INDEX_NAME}:\n  ${problems.join("\n  ")}`);
    console.error(`marketplace: the API at ${marketplaceBaseUrl()} serves head seq ${options.seq} and agrees with ${CATALOG_V2_INDEX_NAME}`);
    return;
  }
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-marketplace-"));
  try {
    const result = options.command === "publish"
      ? publishMarketplace({ store, indexV2: readIndex(), prereleasePlugins: readPrereleases(), state, catalogDirectory, workDirectory, dryRun: options.dryRun })
      : refreshMarketplaceHead({ store, workDirectory, state, dryRun: options.dryRun });
    console.log(JSON.stringify(result));
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`marketplace-publish: ${error.message}`);
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=marketplace::${error.message.split("\n")[0].replace(/[\r\n%]/g, " ")}`);
    process.exit(1);
  });
}
