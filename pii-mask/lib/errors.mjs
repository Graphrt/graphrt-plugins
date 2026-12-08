/** PluginError builders of pii-mask. Messages never contain a detected value: they reach events and logs. */
import { PluginError } from "./shared/graphrt-plugin.mjs";

/**
 * @param message - What is wrong and how to fix it, without any personal value (string)
 * @returns PluginError kind `invalid_input`
 */
export function invalidInput(message) {
  return new PluginError(message, { kind: "invalid_input" });
}

/**
 * @param message - What was found (types and places only) and what to do (string)
 * @returns PluginError kind `pii_detected`, not retryable
 */
export function piiDetected(message) {
  return new PluginError(message, { kind: "pii_detected", retryable: false });
}

/**
 * @param message - Why the vault cannot be used (string)
 * @returns PluginError kind `vault_unavailable`, not retryable
 */
export function vaultUnavailable(message) {
  return new PluginError(message, { kind: "vault_unavailable", retryable: false });
}
