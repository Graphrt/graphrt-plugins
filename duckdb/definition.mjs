/**
 * duckdb plugin definition: SQL over local CSV, TSV, Parquet and JSON files and over rows from earlier
 * nodes, run by DuckDB in a fresh in-memory database that may read only the allowed directories.
 *
 * There is no token and no network (`localOnly`, `noCredentials`). Files come from DUCKDB_ALLOWED_DIRS or,
 * for a workflow node when it is unset, from the node's project folder (the folder of its graphrt.yaml).
 */
import { createDuckDbClient } from "./lib/client.mjs";
import { ALLOWED_DIRS_VARIABLE, CALL_TIMEOUT_MS, LIMIT_VARIABLES } from "./lib/settings.mjs";
import { queryOperations } from "./operations/query.mjs";

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - `{runQueryRequest, fileSystem}` overrides (object, optional)
 * @returns Plugin definition (object)
 */
export function createPluginDefinition(dependencies = {}) {
  return {
    name: "duckdb",
    version: "0.1.1",
    description: "SQL over local CSV, TSV, Parquet and JSON files and rows from earlier nodes (DuckDB): named queries, $name parameters, hashed personal data columns, read only",
    extraEnv: [ALLOWED_DIRS_VARIABLE, ...LIMIT_VARIABLES],
    localOnly: true,
    noCredentials: true,
    // The first Graphrt that reads the catalog's per-platform tarballs (this plugin ships a native binding).
    minGraphrtVersion: "0.10.0",
    limits: { timeout_ms: CALL_TIMEOUT_MS, max_concurrency: 2 },
    createClient: ({ environment }) => createDuckDbClient(environment, dependencies),
    operations: queryOperations,
  };
}

export const pluginDefinition = createPluginDefinition();
