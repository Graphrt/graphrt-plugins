/**
 * PluginError builders for mobile-automation. Kinds: `invalid_input`, `setup_required`, `permission_denied`,
 * `not_found`, `device_unavailable`, `device_busy` (retryable), `session_expired`, `timeout`, `cancelled`, `plugin_error`.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

/** @param message - What is wrong (string) @returns PluginError kind `invalid_input` */
export function invalidInput(message) {
  return new PluginError(message, { kind: "invalid_input" });
}

/** @param message - What to set up (string) @returns PluginError kind `setup_required` */
export function setupRequired(message) {
  return new PluginError(message, { kind: "setup_required" });
}

/** @param message - What was refused and how to allow it (string) @returns PluginError kind `permission_denied` */
export function permissionDenied(message) {
  return new PluginError(message, { kind: "permission_denied" });
}

/** @param message - What was not found (string) @returns PluginError kind `not_found` */
export function notFound(message) {
  return new PluginError(message, { kind: "not_found" });
}

/** @param message - Why the device cannot be used (string) @returns PluginError kind `device_unavailable` */
export function deviceUnavailable(message) {
  return new PluginError(message, { kind: "device_unavailable" });
}

/**
 * Builds the error for a device that another job holds.
 *
 * @param message - Who holds it and what to do (string)
 * @returns PluginError kind `device_busy`, retryable
 */
export function deviceBusy(message) {
  return new PluginError(message, { kind: "device_busy", retryable: true });
}

/** @param message - Which session ended and why (string) @returns PluginError kind `session_expired` */
export function sessionExpired(message) {
  return new PluginError(message, { kind: "session_expired" });
}

/** @param what - What was stopped (string) @returns PluginError kind `cancelled` */
export function cancelled(what) {
  return new PluginError(`${what} was cancelled`, { kind: "cancelled" });
}

/**
 * @param what - What ran too long (string)
 * @param timeoutMs - The limit that passed (number)
 * @returns PluginError kind `timeout`
 */
export function timedOut(what, timeoutMs) {
  return new PluginError(`${what} exceeded the ${timeoutMs} ms timeout and was stopped`, { kind: "timeout" });
}

/** @param message - What failed (string) @returns PluginError kind `plugin_error` */
export function operationFailed(message) {
  return new PluginError(message, { kind: "plugin_error" });
}

/**
 * Throws `cancelled` when the signal has already fired.
 *
 * @param signal - AbortSignal (optional)
 * @param what - What is being cancelled (string)
 * @throws PluginError kind `cancelled`
 */
export function throwIfCancelled(signal, what) {
  if (signal?.aborted) throw cancelled(what);
}
