/** PluginError builder shared by the offline business plugins (finance-calc, id-tax, id-formats, forecast, kpi-analytics, reconcile). */
import { PluginError } from "./shared/graphrt-plugin.mjs";

/**
 * Builds an `invalid_input` error whose message says what to change, in plain words.
 *
 * @param message - What is wrong and how to fix it (string)
 * @returns PluginError kind `invalid_input`
 */
export function invalidInput(message) {
  return new PluginError(message, { kind: "invalid_input" });
}
