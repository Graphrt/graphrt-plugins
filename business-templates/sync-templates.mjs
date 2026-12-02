/**
 * Writes the `templates` of graphrt-plugin.json from templates.yaml, the one source of the starter cards.
 *
 * Usage: node sync-templates.mjs [--check]
 *   --check  change nothing, exit 1 when graphrt-plugin.json is not what templates.yaml produces
 *
 * The manifest takes only `id`, `title`, `description` and `prompt` per template (graphrt refuses other keys),
 * so `needs` and `en` stay in the YAML.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const PLUGIN_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const SOURCE_FILE = join(PLUGIN_DIRECTORY, "templates.yaml");
const MANIFEST_FILE = join(PLUGIN_DIRECTORY, "graphrt-plugin.json");

/**
 * Reads the templates from templates.yaml.
 *
 * @param sourceText - Text of templates.yaml (string)
 * @returns The `templates` list as written (object[])
 * @throws Error - When the file has no `templates` list
 */
export function readTemplates(sourceText) {
  const { templates } = parse(sourceText) ?? {};
  if (!Array.isArray(templates) || templates.length === 0) throw new Error("templates.yaml must have a non-empty `templates` list");
  return templates;
}

/**
 * The manifest entries for the templates: only the four fields graphrt reads.
 *
 * @param templates - From readTemplates (object[])
 * @returns Manifest `templates` (object[])
 */
export function toManifestTemplates(templates) {
  return templates.map(({ id, title, description, prompt }) => ({ id, title, description, prompt }));
}

/**
 * The manifest text with `templates` taken from the YAML.
 *
 * @param manifestText - Current graphrt-plugin.json (string)
 * @param templates - From readTemplates (object[])
 * @returns New manifest text (string)
 */
export function renderManifest(manifestText, templates) {
  return `${JSON.stringify({ ...JSON.parse(manifestText), templates: toManifestTemplates(templates) }, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const current = readFileSync(MANIFEST_FILE, "utf8");
  const wanted = renderManifest(current, readTemplates(readFileSync(SOURCE_FILE, "utf8")));
  if (process.argv.includes("--check")) {
    if (current !== wanted) {
      console.error("graphrt-plugin.json does not match templates.yaml. Run `npm run sync` in business-templates/ and commit it.");
      process.exit(1);
    }
    console.error("business-templates: manifest matches templates.yaml.");
  } else {
    if (current !== wanted) writeFileSync(MANIFEST_FILE, wanted);
    console.error(current === wanted ? "business-templates: already in sync." : "business-templates: wrote graphrt-plugin.json.");
  }
}
