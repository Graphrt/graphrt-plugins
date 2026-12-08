/**
 * The part of the release that builds the tarballs of the versions published automatically (docs/plans/marketplace-auto-version-update.md): it runs in
 * the build job, which holds **no credential**, next to the packing of the official plugins. It needs nothing but the repository: the approved source,
 * `community-auto-updates.json`, the registry and the state. It never sees an upload and never throws; a version whose build fails is skipped, and the
 * job that signs then finds no tarball for it and skips it too (the approved version stays in the catalog).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUTO_UPDATES_FILE_NAME } from "./auto-update-constants.mjs";
import { readAutoUpdatesFile, selectAutoUpdates } from "./auto-update-registry.mjs";
import { deriveRepack } from "./community-ingest.mjs";
import { sha256Hex, tarballNameFor } from "./plugin-package.mjs";

/**
 * @param input.switchOn - `MARKETPLACE_AUTOUPDATE === "1"` (boolean)
 * @param input.isPublished - `async (plugin, version) => boolean`: the version's tarball is already public (the marketplace's blobs, readable with no credential), so it is not built again (function)
 * @returns `[{plugin, version, baseVersion, tarballName, tarballPath, sha256, sizeBytes}]` (Promise<object[]>)
 */
export async function buildDerivedTarballs({ root, registry, state, now, switchOn, officialNames, outputDirectory, workDirectory, isPublished = async () => false, log = console.error }) {
  const built = [];
  try {
    if (!switchOn) return built;
    const { entries } = readAutoUpdatesFile(join(root, AUTO_UPDATES_FILE_NAME), { knownPlugins: new Set(Object.keys(registry)), officialNames });
    // Whether a version was released already is the signing job's to know (it holds the marketplace credentials): every usable one is built here, and a
    // released one is reused from its mirror there.
    const { derived } = selectAutoUpdates({ registry, entries, state, now, switchOn: true, isReleased: () => false });
    for (const [plugin, { update }] of derived) {
      try {
        // A version that is out already is reused from its mirror by the job that signs: building it again is a lot of `npm ci` for nothing.
        if (await isPublished(plugin, update.version).catch(() => false)) { log(`auto-update: ${plugin} ${update.version} is already published; it is not built again`); continue; }
        const { repackBytes } = await deriveRepack(plugin, update.base_version, update.version, { root, workDirectory });
        const tarballName = tarballNameFor(plugin, update.version);
        mkdirSync(join(outputDirectory, "derived"), { recursive: true });
        const tarballPath = join(outputDirectory, "derived", tarballName);
        writeFileSync(tarballPath, repackBytes);
        built.push({ plugin, version: update.version, baseVersion: update.base_version, tarballName, tarballPath, sha256: sha256Hex(repackBytes), sizeBytes: repackBytes.length });
      } catch (error) {
        log(`auto-update: the version ${plugin} ${update.version} is not built (${String(error.message).slice(0, 160)})`);
      }
    }
  } catch (error) {
    log(`auto-update: no automatic version is built (${String(error.message).slice(0, 160)})`);
  }
  return built;
}
