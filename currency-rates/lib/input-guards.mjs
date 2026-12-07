/**
 * Input checks for currency-rates that the declarative REST layer cannot express (it has no `pattern`).
 * Bad codes and dates are refused before any request, with a message a non-technical person can act on.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const CURRENCY_CODE = /^[A-Za-z]{3,10}$/;
const DATE_FORMAT = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_CONVERT_AMOUNT = 1e15;

function invalid(message) {
  return new PluginError(message, { kind: "invalid_input" });
}

/**
 * Checks a currency code (3-10 letters, e.g. USD, IDR). Absent values pass (optional params).
 *
 * @param name - Parameter name for the message (string)
 * @param value - Value to check (unknown)
 * @returns void
 * @throws PluginError kind `invalid_input` when the value is not a currency code
 */
export function assertCurrencyCode(name, value) {
  if (value === undefined || value === null || value === "") return;
  if (typeof value !== "string" || !CURRENCY_CODE.test(value)) {
    throw invalid(`\`${name}\` must be a currency code of letters only, like USD or IDR (got "${String(value).slice(0, 20)}")`);
  }
}

/**
 * Checks a date is a real calendar day written YYYY-MM-DD. Absent values pass.
 *
 * @param name - Parameter name for the message (string)
 * @param value - Value to check (unknown)
 * @returns void
 * @throws PluginError kind `invalid_input` when the value is not a valid date
 */
export function assertIsoDate(name, value) {
  if (value === undefined || value === null || value === "") return;
  const match = typeof value === "string" ? DATE_FORMAT.exec(value) : null;
  const parsed = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  const isRealDay = parsed && parsed.toISOString().slice(0, 10) === value;
  if (!isRealDay) throw invalid(`\`${name}\` must be a real date written YYYY-MM-DD, like 2026-01-31 (got "${String(value).slice(0, 20)}")`);
}

/**
 * Checks every entry of a list of currency codes.
 *
 * @param name - Parameter name (string)
 * @param values - Array of codes, or undefined (array|undefined)
 * @returns void
 */
export function assertCurrencyCodes(name, values) {
  for (const value of values ?? []) assertCurrencyCode(name, value);
}

/**
 * Checks a conversion amount is a finite number small enough to multiply without losing precision.
 *
 * @param value - Amount (unknown)
 * @returns void
 * @throws PluginError kind `invalid_input`
 */
export function assertConvertAmount(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_CONVERT_AMOUNT) {
    throw invalid(`\`amount\` must be a number between 0 and ${MAX_CONVERT_AMOUNT}`);
  }
}

/**
 * Checks a date range is not reversed.
 *
 * @param from - Start date (string|undefined)
 * @param to - End date (string|undefined)
 * @returns void
 */
export function assertDateOrder(from, to) {
  if (from && to && from > to) throw invalid("`from` must not be later than `to`");
}

/**
 * Wraps an operation so `check(args)` runs before the request.
 *
 * @param operation - Operation object with `run` (object)
 * @param check - Function that throws on bad args (function)
 * @returns Copy of the operation with a guarded `run` (object)
 */
export function withInputCheck(operation, check) {
  return { ...operation, run: (context) => { check(context.args); return operation.run(context); } };
}
