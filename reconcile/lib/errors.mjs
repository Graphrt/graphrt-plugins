/** PluginError builders shared (identical copies) by the offline business plugins: finance-calc, id-tax, id-formats, forecast, kpi-analytics, reconcile. */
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

/**
 * Throws when a result holds a number that is not finite (an overflow would otherwise reach the user as `null`).
 *
 * @param value - A result object, array or number (any)
 * @returns The same value (any)
 * @throws PluginError kind `invalid_input` - When any number inside is NaN or infinite
 */
export function assertFiniteResult(value) {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "number" && !Number.isFinite(current)) throw invalidInput("The result is too large to calculate; use smaller numbers or a shorter period");
    if (current && typeof current === "object") stack.push(...Object.values(current));
  }
  return value;
}
