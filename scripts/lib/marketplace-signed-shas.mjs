/**
 * The tarball shas the **signed marketplace head and its signed statements** list, for every version of every plugin since the marketplace began
 * (docs/plans/owner-steps-automatic-paths.md, F1). The static catalog lists one version per plugin and no pre-release; the head lists every version
 * (stable and beta), so it is what tells a version that was signed long ago, or a beta, from a release made by someone else.
 *
 * Read with the same code that reads them elsewhere (auto-yank.mjs): the head is verified with the committed public keys, each statement is matched to the
 * sha256 the signed head pins for it and verified too. Any failure throws: without a reference the release job lists no existing release it did not build.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signedAssetsOf } from "./signed-catalog.mjs";
import { createContext, readHead, readStatement } from "./auto-yank.mjs";

const CONCURRENCY = 4;
const ATTEMPTS = 5;

/** A statement read, tried again after a short wait when the marketplace answers with an error (a 503 under load): a failure that lasts still throws. */
async function readStatementWithRetry(ctx, head, name, version, kind) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readStatement(ctx, head, name, version, kind);
    } catch (error) {
      if (attempt >= ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
}

/**

 * @returns `{assets, stable}`: `assets` maps `kind:name@version` to `{assetName: sha256}` of the tarballs its statement lists (the tarball's and the platforms'), `stable` maps `kind:name` to the version the signed head points `stable` at (or null) (Promise<object>)
 */
export async function readMarketplaceSignedShas(options) {
  const ctx = createContext(options);
  const head = await readHead(ctx);
  const wanted = [];
  for (const [kind, section] of [["plugin", head.plugins], ["skill", head.skills]]) {
    for (const [name, entry] of Object.entries(section ?? {})) for (const version of Object.keys(entry?.statements ?? {})) wanted.push({ kind, name, version });
  }
  const shas = new Map();
  let next = 0;
  const worker = async () => {
    while (next < wanted.length) {
      const { kind, name, version } = wanted[next];
      next += 1;
      const statement = await readStatementWithRetry(ctx, head, name, version, kind);
      shas.set(`${kind}:${name}@${version}`, signedAssetsOf(statement.entry ?? {}, kind === "plugin"));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, wanted.length) }, worker));
  const stable = {};
  for (const [kind, section] of [["plugin", head.plugins], ["skill", head.skills]]) for (const [name, entry] of Object.entries(section ?? {})) stable[`${kind}:${name}`] = typeof entry?.stable === "string" ? entry.stable : null;
  return { assets: shas, stable };
}

/**
 * The release script is synchronous all the way down, so it reads the marketplace through this file run as a child process: it prints the result as JSON.
 * `GRAPHRT_MARKETPLACE_BASE_URL` points it elsewhere than the live marketplace (the tests' local server); the keys are always the committed ones.
 *
 * @param baseUrl - The marketplace base URL (string, default the live one)
 * @param workDirectory - Where the minisign check keeps its temporary files (string)
 * @returns `{assets: Map, stable: Map}`: `kind:name@version` to `{assetName: sha256}`, and `kind:name` to the version the signed head points `stable` at (object)
 * @throws Error - When the head or a statement cannot be read or does not verify
 */
export function readMarketplaceSignedShasSync({ baseUrl, workDirectory }) {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000, killSignal: "SIGKILL",
    env: { ...process.env, ...(baseUrl ? { GRAPHRT_MARKETPLACE_BASE_URL: baseUrl } : {}), GRAPHRT_SIGNED_SHAS_WORKDIR: workDirectory },
  });
  if (result.error || result.status !== 0) throw new Error(`the signed marketplace head cannot be read (${(result.error?.message ?? result.stderr ?? "").trim().slice(0, 300)})`);
  const parsed = JSON.parse(result.stdout);
  return { assets: new Map(Object.entries(parsed.assets ?? {})), stable: new Map(Object.entries(parsed.stable ?? {})) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const shas = await readMarketplaceSignedShas({ ...(process.env.GRAPHRT_MARKETPLACE_BASE_URL ? { baseUrl: process.env.GRAPHRT_MARKETPLACE_BASE_URL } : {}), workDirectory: process.env.GRAPHRT_SIGNED_SHAS_WORKDIR });
    process.stdout.write(JSON.stringify({ assets: Object.fromEntries(shas.assets), stable: shas.stable }));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
