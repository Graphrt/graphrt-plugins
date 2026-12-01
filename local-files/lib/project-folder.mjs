/**
 * The project folder of a workflow node: the default allowed directory of the
 * local file plugins when their `*_DIRS` variable is unset.
 *
 * graphrt sends a node the folder of its workflow file (`workflow_dir`,
 * graphrt 0.8.0+). The project folder is the nearest folder at or above it
 * that holds a `graphrt.yaml` (or `graphrt.yml`, the project config of
 * `graphrt run`), else the workflow folder itself. Agent tool calls never get
 * this default: their directories must be configured.
 *
 * This file is copied from shared/optional into the plugins that
 * shared/optional/plugins.json names (npm run sync); edit it only there.
 */
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const PROJECT_CONFIG_NAMES = ["graphrt.yaml", "graphrt.yml"];

/**
 * Finds the project folder of a workflow folder.
 *
 * @param workflowDir - Absolute folder of the workflow file (string)
 * @param fileExists - `(path) => boolean`, for tests (function, default existsSync)
 * @returns The nearest folder at or above `workflowDir` with a graphrt.yaml, else `workflowDir` (string)
 */
export function projectFolderOf(workflowDir, fileExists = existsSync) {
  const start = resolve(workflowDir);
  for (let folder = start; ; folder = dirname(folder)) {
    if (PROJECT_CONFIG_NAMES.some((name) => fileExists(join(folder, name)))) return folder;
    if (dirname(folder) === folder) return start;
  }
}

/**
 * The configured directories, or the project folder for a workflow node when none are configured.
 *
 * @param configuredDirectories - Absolute directories from the plugin's environment (string[])
 * @param workflowDir - The node's workflow folder, null for tool calls and older hosts (string | null)
 * @param fileExists - For tests (function, optional)
 * @returns The directories to allow (string[])
 */
export function directoriesOrProjectFolder(configuredDirectories, workflowDir, fileExists = existsSync) {
  if (configuredDirectories.length > 0) return configuredDirectories;
  if (typeof workflowDir !== "string" || !isAbsolute(workflowDir)) return [];
  return [projectFolderOf(workflowDir, fileExists)];
}
