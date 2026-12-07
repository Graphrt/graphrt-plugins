/**
 * Extra input checks for Drive operations that the declarative layer cannot express:
 * names must not be blank and `update_file` must change something.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const UPDATE_FIELD_NAMES = ["name", "description", "starred", "add_parents", "remove_parents"];

function isBlank(value) {
  return typeof value === "string" && value.trim() === "";
}

/**
 * Wraps an operation so a blank `name` (empty or only spaces) is refused before any request.
 *
 * @param operation - Operation with a `name` argument (object)
 * @returns Operation with a checked run (object)
 * @throws PluginError kind `invalid_input` - From the wrapped run, when `name` is given but blank
 */
export function requireNonBlankName(operation) {
  return {
    ...operation,
    run: (context) => {
      if (isBlank(context.args.name)) throw new PluginError("`name` must not be blank; leave it out to keep the default name", { kind: "invalid_input" });
      return operation.run(context);
    },
  };
}

/**
 * Wraps update_file so a call that changes nothing is refused (it would otherwise succeed and look like a rename).
 *
 * @param operation - The update_file operation (object)
 * @returns Operation with a checked run (object)
 * @throws PluginError kind `invalid_input` - From the wrapped run, when no change is given
 */
export function requireSomeChange(operation) {
  return {
    ...operation,
    run: (context) => {
      const hasChange = UPDATE_FIELD_NAMES.some((fieldName) => context.args[fieldName] !== undefined && context.args[fieldName] !== null && context.args[fieldName] !== "");
      if (!hasChange) throw new PluginError(`Nothing to change: give at least one of ${UPDATE_FIELD_NAMES.join(", ")}`, { kind: "invalid_input" });
      return operation.run(context);
    },
  };
}
