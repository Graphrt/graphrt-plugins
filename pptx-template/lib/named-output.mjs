/**
 * Saves a deck under a name the caller chose, inside PPTX_TEMPLATE_OUTPUT_DIR (no subfolders). The file is
 * written to a private staging file next to its target first and then published: with link(), which never
 * replaces a file, or (overwrite, nodes only) with rename(), which replaces a plain regular file in one step.
 * The template itself is never replaced.
 */
import { randomBytes } from "node:crypto";
import { promises as defaultFileSystem } from "node:fs";
import { join } from "node:path";
import { describeOutputFile } from "./file-access.mjs";
import { invalidInput, operationFailed, setupRequired } from "./errors.mjs";

const STAGING_FILE_MODE = 0o600;
const OUTPUT_FILE_MODE = 0o644;
const MAX_NAME_LENGTH = 120;

/**
 * Checks an output file name and adds `.pptx` when it has no extension.
 *
 * @param rawName - e.g. "store-report-2026-11" (string)
 * @returns The file name (string)
 * @throws PluginError kind `invalid_input` - When it is a path, hidden, too long or has another extension
 */
export function checkOutputName(rawName) {
  const name = String(rawName ?? "").trim();
  if (!name || name.length > MAX_NAME_LENGTH) throw invalidInput(`\`output_name\` must be a file name of 1 to ${MAX_NAME_LENGTH} characters`);
  if (/[\\/\0-\x1f:*?"<>|]/.test(name) || name.startsWith(".")) throw invalidInput("`output_name` must be a plain file name: no folders, no leading dot, none of \\ / : * ? \" < > |");
  if (/\.[A-Za-z0-9]+$/.test(name) && !/\.pptx$/i.test(name)) throw invalidInput("`output_name` must end in .pptx (or have no extension)");
  return /\.pptx$/i.test(name) ? name : `${name}.pptx`;
}

/**
 * Writes a deck to `<output dir>/<name>`.
 *
 * @param settings - File access settings (object, from readFileAccessSettings)
 * @param request - `{name, bytes, overwrite, templatePath}` (object)
 * @param fileSystem - fs.promises or a fake (object, optional)
 * @returns `{path, file_name, size_bytes, replaced}` (object)
 */
export async function writeNamedOutput(settings, { name, bytes, overwrite, templatePath }, fileSystem = defaultFileSystem) {
  if (bytes.length > settings.maxOutputBytes) throw invalidInput(`The deck would be ${bytes.length} bytes, over the ${settings.maxOutputBytes}-byte limit (${settings.variables.maxOutputBytes}); nothing was written`);
  if (!settings.outputDirectory) throw setupRequired(`Set ${settings.variables.outputDir} to the folder (absolute) that decks are saved to`);
  const directory = await fileSystem.realpath(settings.outputDirectory).catch(() => null);
  if (!directory || !(await fileSystem.stat(directory)).isDirectory()) throw setupRequired(`${settings.variables.outputDir} (${settings.outputDirectory}) must be an existing folder`);
  const target = join(directory, name);
  const existing = await fileSystem.lstat(target).catch(() => null);
  if (existing && !overwrite) throw invalidInput(`${name} already exists in the output folder; choose another \`output_name\`, or set \`if_exists: overwrite\` (workflow nodes only)`);
  if (existing && !existing.isFile()) throw invalidInput(`${name} in the output folder is not a plain file; it is not replaced`);
  if (existing && templatePath && (await fileSystem.realpath(target)) === templatePath) throw invalidInput("The output would replace the template; choose another `output_name`");
  const staging = join(directory, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await fileSystem.open(staging, "wx", STAGING_FILE_MODE);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(OUTPUT_FILE_MODE);
  } finally {
    await handle.close();
  }
  try {
    if (existing) {
      await fileSystem.rename(staging, target);
    } else {
      await fileSystem.link(staging, target).catch((linkError) => {
        if (linkError?.code === "EEXIST") throw invalidInput(`${name} appeared in the output folder while the deck was being made; nothing was replaced`);
        throw operationFailed(`Could not save ${name}: ${linkError.message}`);
      });
      await fileSystem.rm(staging, { force: true });
    }
  } catch (publishError) {
    await fileSystem.rm(staging, { force: true }).catch(() => {});
    throw publishError;
  }
  return { ...describeOutputFile(target, bytes.length), replaced: Boolean(existing) };
}
