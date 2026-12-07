/**
 * Argument checks for every call (nodes and tools): `currency` is trimmed and uppercased (Xendit's codes are
 * uppercase, and the cap's currency allowlist compares the same value), and invoice redirect URLs must be https.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const REDIRECT_URL_ARGUMENTS = ["success_redirect_url", "failure_redirect_url"];

/**
 * A payout's `source_amount` / `destination_amount`, when present, must be positive numbers.
 *
 * @param payoutDetails - The payout_details argument (object | undefined)
 * @throws PluginError kind `invalid_input`
 */
function assertPayoutAmountPositive(payoutDetails) {
  for (const field of ["source_amount", "destination_amount"]) {
    const amount = payoutDetails?.[field];
    if (amount === undefined) continue;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      throw new PluginError(`payout_details.${field} must be a number greater than 0`, { kind: "invalid_input" });
    }
  }
}

/**
 * Normalizes and checks one call's arguments.
 *
 * @param args - Operation arguments (object)
 * @param operationName - Operation being run, for per-operation checks (string | undefined)
 * @returns Arguments with an uppercased currency (object)
 * @throws PluginError kind `invalid_input` - A redirect URL that is not https, a refund without a target payment, a non-positive payout amount
 *
 * @example
 * normalizeXenditArguments({ currency: " idr " }); // { currency: "IDR" }
 */
export function normalizeXenditArguments(args, operationName) {
  if (operationName === "create_refund" && !args.payment_request_id && !args.invoice_id) {
    throw new PluginError("create_refund needs `payment_request_id` or `invoice_id` to say which payment to refund", { kind: "invalid_input" });
  }
  if (operationName === "create_payout") assertPayoutAmountPositive(args.payout_details);
  for (const argumentName of REDIRECT_URL_ARGUMENTS) {
    if (args[argumentName] === undefined) continue;
    let redirectUrl;
    try {
      redirectUrl = new URL(args[argumentName]);
    } catch {
      redirectUrl = undefined;
    }
    if (redirectUrl?.protocol !== "https:") throw new PluginError(`\`${argumentName}\` must be an https URL`, { kind: "invalid_input" });
  }
  return typeof args.currency === "string" ? { ...args, currency: args.currency.trim().toUpperCase() } : args;
}

/**
 * Returns the definition with normalizeXenditArguments applied to every operation.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns A new definition (object)
 */
export function normalizeArguments(pluginDefinition) {
  const wrapOperation = (operation) => ({ ...operation, run: (context) => operation.run({ ...context, args: normalizeXenditArguments(context.args ?? {}, operation.name) }) });
  return { ...pluginDefinition, operations: pluginDefinition.operations.map(wrapOperation) };
}
