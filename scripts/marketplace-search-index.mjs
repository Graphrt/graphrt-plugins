/**
 * Builds the plugin search index (vectors and a signed manifest) in plugins.graphrt.com's bucket, for the release
 * workflow. See scripts/lib/marketplace-search.mjs and docs/plans/marketplace-plugin-search.md.
 *
 * Usage:
 *   node scripts/marketplace-search-index.mjs build [--dry-run] [--store-directory <dir>]
 *   node scripts/marketplace-search-index.mjs check          the shape of marketplace-search-terms.json
 *
 * `build` reads the live head, statements and detail files from the bucket, embeds only the texts that changed with
 * Bedrock (Cohere Embed Multilingual v3, ap-southeast-1) and uploads the .bin, then current.json. A dry run embeds
 * nothing and writes nothing. Environment: MARKETPLACE_BUCKET (default graphrt-marketplace-389831884942), the catalog
 * signing key (GRAPHRT_CATALOG_SIGNING_KEY), AWS credentials (the OIDC role gha-publish-graphrt-plugins).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, createDirectoryStore, createS3Store } from "./lib/marketplace-publish.mjs";
import { SEARCH_TERMS_FILE_NAME, buildSearchIndex, createBedrockEmbedder, parseSearchTerms } from "./lib/marketplace-search.mjs";

export function parseArguments(argumentList) {
  const [command, ...rest] = argumentList;
  if (!["build", "check"].includes(command)) throw new Error("usage: node scripts/marketplace-search-index.mjs build|check [--dry-run] [--store-directory dir]");
  const options = { command, dryRun: false, storeDirectory: null };
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--store-directory") options.storeDirectory = resolve(rest[++index] ?? "");
    else throw new Error(`unknown argument ${argument}`);
  }
  return options;
}

function readTerms() {
  return parseSearchTerms(readFileSync(join(REPO_ROOT, SEARCH_TERMS_FILE_NAME), "utf8"));
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const terms = readTerms();
  if (options.command === "check") {
    console.error(`${SEARCH_TERMS_FILE_NAME}: ${Object.keys(terms).length} plugins`);
    return;
  }
  const store = options.storeDirectory
    ? createDirectoryStore(options.storeDirectory)
    : createS3Store(process.env[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET);
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-marketplace-search-"));
  try {
    const result = buildSearchIndex({ store, workDirectory, terms, embedder: createBedrockEmbedder({ workDirectory: join(workDirectory, "embed") }), dryRun: options.dryRun });
    console.log(JSON.stringify(result));
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`marketplace-search-index: ${error.message}`);
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=marketplace search index::${error.message.split("\n")[0].replace(/[\r\n%]/g, " ")}`);
    process.exit(1);
  }
}
