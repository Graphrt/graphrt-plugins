/**
 * Which files a call may read.
 *
 * Files come from DUCKDB_ALLOWED_DIRS or, for a workflow node when it is unset, from the node's project folder
 * (see project-folder.mjs). Relative paths start at the first allowed directory. A path is checked after
 * realpath against the realpath of every allowed directory with a separator-suffixed prefix, so `/data/in-evil`
 * never matches `/data/in` and a symlink out of the allowlist is refused. A glob (`sales-*.csv`) is checked on
 * the folder part before its first wildcard. DuckDB itself enforces the same directories for everything the SQL
 * reads (`allowed_directories` with `enable_external_access = false`), so these checks only give a clear error
 * early.
 */
import { promises as defaultFileSystem } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { invalidInput, notFound, setupRequired } from "./errors.mjs";
import { directoriesOrProjectFolder } from "./project-folder.mjs";
import { ALLOWED_DIRS_VARIABLE } from "./settings.mjs";

const MAX_SQL_FILE_BYTES = 1024 * 1024;
const GLOB_CHARACTERS = /[*?[{]/;

/**
 * Resolves the directories of one call to their real paths.
 *
 * @param settings - From resolveSettings (object)
 * @param workflowDir - The node's workflow folder, null for other calls (string | null)
 * @param fileSystem - `{realpath, stat}` promise API, for tests (object, default node:fs/promises)
 * @returns Real paths of the existing allowed directories, the first one is where relative paths start (string[])
 * @throws PluginError kind `setup_required` - When no directory is configured or none exists
 */
export async function resolveAllowedDirectories(settings, workflowDir, fileSystem = defaultFileSystem) {
  const configured = directoriesOrProjectFolder(settings.allowedDirectories, workflowDir);
  if (configured.length === 0) {
    throw setupRequired(`Set ${ALLOWED_DIRS_VARIABLE} to the directories (comma-separated, absolute) that files may be read from`);
  }
  const realDirectories = [];
  for (const directory of configured) {
    const realDirectory = await fileSystem.realpath(directory).catch(() => null);
    const directoryStats = realDirectory ? await fileSystem.stat(realDirectory).catch(() => null) : null;
    if (directoryStats?.isDirectory()) realDirectories.push(realDirectory);
  }
  if (realDirectories.length === 0) throw setupRequired(`None of the allowed directories exist: ${configured.join(", ")}`);
  return realDirectories;
}

/**
 * Resolves a data file path (or a glob) for DuckDB.
 *
 * @param rawPath - Path from the node config: absolute, `~/...`, or relative to the first allowed directory (string)
 * @param allowedDirectories - From resolveAllowedDirectories (string[])
 * @param parameterName - For messages, e.g. "`tables.sales.path`" (string)
 * @param fileSystem - For tests (object, optional)
 * @returns The path DuckDB reads: the real path of the file, or of the glob's folder followed by the pattern (string)
 * @throws PluginError kind `not_found` - When the file (or the glob's folder) is missing or outside the allowed directories
 * @throws PluginError kind `invalid_input` - When the path is empty or not a regular file
 */
export async function resolveDataPath(rawPath, allowedDirectories, parameterName, fileSystem = defaultFileSystem) {
  const givenPath = expandPath(rawPath, allowedDirectories[0], parameterName);
  const outsideError = notFound(`${parameterName}: no file at ${JSON.stringify(rawPath)} inside the allowed directories`);
  const segments = givenPath.split(sep);
  const firstGlobSegment = segments.findIndex((segment) => GLOB_CHARACTERS.test(segment));
  if (firstGlobSegment === -1) {
    const realPath = await fileSystem.realpath(givenPath).catch(() => {
      throw outsideError;
    });
    if (!isInsideAny(realPath, allowedDirectories)) throw outsideError;
    const fileStats = await fileSystem.stat(realPath);
    if (!fileStats.isFile()) throw invalidInput(`${parameterName}: ${JSON.stringify(rawPath)} is not a regular file`);
    return realPath;
  }
  const folder = segments.slice(0, firstGlobSegment).join(sep) || sep;
  const realFolder = await fileSystem.realpath(folder).catch(() => {
    throw outsideError;
  });
  if (!isInsideAny(realFolder, allowedDirectories) && !allowedDirectories.includes(realFolder)) throw outsideError;
  if (segments.slice(firstGlobSegment).some((segment) => segment === "..")) throw invalidInput(`${parameterName}: a glob must not contain ..`);
  return join(realFolder, ...segments.slice(firstGlobSegment));
}

/**
 * Reads a `.sql` file inside the allowed directories.
 *
 * @param rawPath - Path from the node config, like a data path (string)
 * @param allowedDirectories - From resolveAllowedDirectories (string[])
 * @param parameterName - For messages, e.g. "`queries[2].file`" (string)
 * @param fileSystem - For tests (object, optional)
 * @returns The SQL text (string)
 * @throws PluginError kinds `not_found`, `invalid_input` - Missing, outside, not .sql, too large or empty
 */
export async function readSqlFile(rawPath, allowedDirectories, parameterName, fileSystem = defaultFileSystem) {
  if (typeof rawPath === "string" && GLOB_CHARACTERS.test(rawPath)) throw invalidInput(`${parameterName}: name one .sql file, not a glob`);
  const realPath = await resolveDataPath(rawPath, allowedDirectories, parameterName, fileSystem);
  if (extname(realPath).toLowerCase() !== ".sql") throw invalidInput(`${parameterName}: ${JSON.stringify(rawPath)} must be a .sql file`);
  const fileStats = await fileSystem.stat(realPath);
  if (fileStats.size > MAX_SQL_FILE_BYTES) throw invalidInput(`${parameterName}: ${JSON.stringify(rawPath)} is larger than ${MAX_SQL_FILE_BYTES} bytes`);
  const text = await fileSystem.readFile(realPath, "utf8");
  if (text.trim() === "") throw invalidInput(`${parameterName}: ${JSON.stringify(rawPath)} is empty`);
  return text;
}

function expandPath(rawPath, baseDirectory, parameterName) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") throw invalidInput(`${parameterName} must be a file path`);
  if (rawPath.includes("\0")) throw invalidInput(`${parameterName} must not contain NUL characters`);
  const trimmedPath = rawPath.trim();
  if (trimmedPath === "~") return homedir();
  if (trimmedPath.startsWith("~/")) return join(homedir(), trimmedPath.slice(2));
  return isAbsolute(trimmedPath) ? resolve(trimmedPath) : resolve(baseDirectory, trimmedPath);
}

/**
 * Whether a real path is inside one of the real directories.
 *
 * @param realPath - Absolute real path (string)
 * @param directories - Absolute real directories (string[])
 * @returns True when inside (boolean)
 */
export function isInsideAny(realPath, directories) {
  return directories.some((directory) => realPath.startsWith(directory.endsWith(sep) ? directory : directory + sep));
}
