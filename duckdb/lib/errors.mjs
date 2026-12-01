/**
 * PluginError builders of the duckdb plugin.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

/**
 * Builds an `invalid_input` error.
 *
 * @param message - What is wrong (string)
 * @returns PluginError kind `invalid_input`
 */
export function invalidInput(message) {
  return new PluginError(message, { kind: "invalid_input" });
}

/**
 * Builds a `setup_required` error (missing configuration or npm dependencies).
 *
 * @param message - What to set up (string)
 * @returns PluginError kind `setup_required`
 */
export function setupRequired(message) {
  return new PluginError(message, { kind: "setup_required" });
}

/**
 * Builds a `permission_denied` error.
 *
 * @param message - What was refused (string)
 * @returns PluginError kind `permission_denied`
 */
export function permissionDenied(message) {
  return new PluginError(message, { kind: "permission_denied" });
}

/**
 * Builds a `not_found` error.
 *
 * @param message - What was not found (string)
 * @returns PluginError kind `not_found`
 */
export function notFound(message) {
  return new PluginError(message, { kind: "not_found" });
}

/**
 * Builds the error of a query stopped at its time limit or by a cancel.
 *
 * @param message - What happened (string)
 * @param kind - "timeout" or "cancelled" (string)
 * @returns PluginError of that kind, not retryable
 */
export function stopped(message, kind) {
  return new PluginError(message, { kind, retryable: false });
}

/**
 * Turns a DuckDB error into a PluginError: permission errors of the file sandbox become `permission_denied`,
 * everything else the SQL or the data got wrong `invalid_input`.
 *
 * @param caughtError - Error thrown by @duckdb/node-api (unknown)
 * @param where - What was running, e.g. "query `totals`" (string)
 * @returns PluginError
 */
export function fromDuckDbError(caughtError, where) {
  if (caughtError instanceof PluginError) return caughtError;
  const message = caughtError instanceof Error ? caughtError.message : String(caughtError);
  if (/^Permission Error/i.test(message)) {
    return permissionDenied(`${where}: ${message} (only files inside the allowed directories can be read)`);
  }
  return invalidInput(`${where}: ${message}`);
}
