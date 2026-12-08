/**
 * What of an upload becomes the reviewed source, in one place: `writeReviewSource` (marketplace-submissions.mjs) writes these files under
 * `submissions/<name>/<version>/`, and the automatic path (auto-update.mjs) compares an upload with that source after the same filter, so the two
 * cannot drift. The filter drops everything that is not a regular file, all of `node_modules`, and every path with a segment that starts with a dot
 * (`.npmrc`, `.env`, `.gitignore`, ...: never committed, never shipped); the mode is folded to the executable bit.
 */

/**
 * @param entries - The entries of the upload (readTarGz) (object[])
 * @param pluginName - The plugin's name, the one top-level directory of the upload (string)
 * @returns The entries that are part of the reviewed source (object[])
 */
export function reviewSourceEntries(entries, pluginName) {
  const prefix = `${pluginName}/`;
  const dependencies = `${pluginName}/node_modules`;
  return entries.filter((entry) => entry.type === "file" && entry.path !== dependencies && !entry.path.startsWith(`${dependencies}/`)
    && !entry.path.slice(prefix.length).split("/").some((segment) => segment.startsWith(".")));
}

/** The first entry that is not the plugin's directory or inside it, or undefined. */
export function entryOutsideDirectory(entries, pluginName) {
  const prefix = `${pluginName}/`;
  return entries.find((entry) => entry.path !== pluginName && !entry.path.startsWith(prefix));
}
