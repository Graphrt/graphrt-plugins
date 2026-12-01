/**
 * The duckdb plugin's environment: the directories files may be read from and the limits of a call.
 */
import { readDirectoryList, readInteger } from "./environment-readers.mjs";

export const ALLOWED_DIRS_VARIABLE = "DUCKDB_ALLOWED_DIRS";
export const LIMIT_VARIABLES = ["DUCKDB_MAX_MEMORY_MB", "DUCKDB_THREADS", "DUCKDB_TIMEOUT_MS", "DUCKDB_MAX_RESULT_BYTES"];
/** The host's limit for one call; the query timeout stays below it so its error reaches the run. */
export const CALL_TIMEOUT_MS = 600000;
const MEBIBYTE = 1024 * 1024;

/**
 * Builds settings from environment variables.
 *
 * @param environment - Environment variables (object)
 * @returns `{allowedDirectories, maxMemoryMb, threads, timeoutMs, maxResultBytes}` (object)
 * @throws PluginError kind `invalid_input` - When a variable has an invalid value
 */
export function resolveSettings(environment = {}) {
  return {
    allowedDirectories: readDirectoryList(environment, ALLOWED_DIRS_VARIABLE),
    maxMemoryMb: readInteger(environment, "DUCKDB_MAX_MEMORY_MB", 2048, { minimum: 64, maximum: 65536 }),
    threads: readInteger(environment, "DUCKDB_THREADS", 4, { minimum: 1, maximum: 64 }),
    timeoutMs: readInteger(environment, "DUCKDB_TIMEOUT_MS", 300000, { minimum: 1000, maximum: CALL_TIMEOUT_MS - 10000 }),
    maxResultBytes: readInteger(environment, "DUCKDB_MAX_RESULT_BYTES", 8 * MEBIBYTE, { minimum: 1024, maximum: 15 * MEBIBYTE }),
  };
}
