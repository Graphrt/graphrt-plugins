/**
 * The client one duckdb call works with: settings, the allowed directories and the query runner.
 */
import { resolveAllowedDirectories } from "./files.mjs";
import { resolveSettings } from "./settings.mjs";
import { runQueryRequest } from "./engine.mjs";

/**
 * Creates the client for one call.
 *
 * @param environment - Environment variables (object)
 * @param dependencies - `{runQueryRequest, fileSystem}` overrides for tests (object, optional)
 * @returns `{settings, resolveAllowedDirectories, runQuery}` (object)
 * @throws PluginError kind `invalid_input` - When the environment is invalid
 */
export function createDuckDbClient(environment, dependencies = {}) {
  const settings = resolveSettings(environment);
  const run = dependencies.runQueryRequest ?? runQueryRequest;
  return {
    settings,
    resolveAllowedDirectories: (workflowDir) => resolveAllowedDirectories(settings, workflowDir, dependencies.fileSystem),
    runQuery: (request, { allowedDirectories, signal }) => run(request, { settings, allowedDirectories, signal, timeoutMs: settings.timeoutMs }),
  };
}
