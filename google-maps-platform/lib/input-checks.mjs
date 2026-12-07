/**
 * Input checks the declarative layer cannot express (it has `minLength` but no trim and no `minItems`). Every
 * operation here is billed, so a blank query or an empty matrix side is refused before a request is sent.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const NON_BLANK_TEXT = Object.freeze({
  search_text: ["text_query"],
  autocomplete_places: ["input"],
  get_place: ["place_id"],
  geocode_address: ["address"],
});
const NON_EMPTY_LISTS = Object.freeze({
  compute_route_matrix: ["origins", "destinations"],
});

function asList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined; // not JSON: the shared parameter check reports the wrong type
  }
}

function assertInputs(operationName, args) {
  for (const name of NON_BLANK_TEXT[operationName] ?? []) {
    if (typeof args[name] === "string" && args[name].trim() === "") {
      throw new PluginError(`\`${name}\` must not be blank`, { kind: "invalid_input" });
    }
  }
  for (const name of NON_EMPTY_LISTS[operationName] ?? []) {
    if (asList(args[name])?.length === 0) {
      throw new PluginError(`\`${name}\` needs at least one entry`, { kind: "invalid_input" });
    }
  }
}

/**
 * Returns the definition with blank text and empty matrix lists refused before the billed request.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns A new definition (object)
 * @throws PluginError kind `invalid_input` - At call time, for a blank query/address/id or an empty origins/destinations list
 */
export function requireUsableInputs(pluginDefinition) {
  const operations = pluginDefinition.operations.map((operation) => {
    if (!NON_BLANK_TEXT[operation.name] && !NON_EMPTY_LISTS[operation.name]) return operation;
    const run = (context) => {
      assertInputs(operation.name, context.args ?? {});
      return operation.run(context);
    };
    return { ...operation, run };
  });
  return { ...pluginDefinition, operations };
}
