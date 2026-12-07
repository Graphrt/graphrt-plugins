/**
 * Snap amount consistency: when `item_details` is given, Midtrans requires gross_amount to equal the sum of
 * price * quantity over the items (discount items have a negative price). Checking it before the request gives a
 * clear error instead of a Snap 400, for nodes and agent tools alike.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

/**
 * Throws when the items are malformed or do not add up to gross_amount.
 *
 * @param args - create_snap_transaction arguments (object)
 * @throws PluginError kind `invalid_input` - Item price/quantity is not a whole number, or the total differs
 *
 * @example
 * assertSnapAmountsConsistent({ gross_amount: 10000, item_details: [{ price: 5000, quantity: 2 }] }); // passes
 */
export function assertSnapAmountsConsistent(args) {
  const items = args.item_details;
  if (!Array.isArray(items) || items.length === 0) return;
  let total = 0;
  items.forEach((item, index) => {
    const label = `item_details[${index}]`;
    if (!Number.isSafeInteger(item?.price)) throw new PluginError(`${label}.price must be a whole number of IDR`, { kind: "invalid_input" });
    if (!Number.isSafeInteger(item?.quantity) || item.quantity < 1) throw new PluginError(`${label}.quantity must be a whole number of at least 1`, { kind: "invalid_input" });
    total += item.price * item.quantity;
  });
  if (total !== Number(args.gross_amount)) {
    throw new PluginError(`gross_amount (${args.gross_amount}) must equal the sum of item_details price x quantity (${total})`, { kind: "invalid_input" });
  }
}

/**
 * Returns the definition with assertSnapAmountsConsistent applied to create_snap_transaction.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns A new definition (object)
 */
export function checkSnapAmounts(pluginDefinition) {
  const wrapOperation = (operation) => {
    if (operation.name !== "create_snap_transaction") return operation;
    return {
      ...operation,
      run: (context) => {
        assertSnapAmountsConsistent(context.args ?? {});
        return operation.run(context);
      },
    };
  };
  return { ...pluginDefinition, operations: pluginDefinition.operations.map(wrapOperation) };
}
