/** Walks structured data (the JSON of a table or a record) and rewrites its text, keeping its shape. */
import { invalidInput } from "./errors.mjs";

const MAX_DEPTH = 40;
const MAX_NODES = 500_000;
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Parses what a node got as structured input: an object or list, or the JSON text of one (templates give text).
 *
 * @param value - Object, list or JSON text (any)
 * @returns Object or list (object)
 */
export function structuredInput(value) {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw invalidInput("`structured` must be an object or a list (or the JSON text of one); for plain text use `text`");
    }
  }
  if (typeof parsed !== "object" || parsed === null) throw invalidInput("`structured` must be an object or a list; for plain text use `text`");
  return parsed;
}

/**
 * Applies `rewrite` to every text in `value`, and to every number or true/false under a flagged field.
 *
 * @param value - Object, list or scalar (any)
 * @param options - `{fields, rewrite(text, path, fieldType | null) => text}` where `fields` maps lower-case key to type (object)
 * @returns A copy with the rewritten texts (any)
 * @throws PluginError kind `invalid_input` - When the data is nested too deep or too large
 */
export function mapTexts(value, { fields, rewrite }) {
  let nodes = 0;
  let bytes = 0;
  const visit = (current, path, fieldType, depth) => {
    nodes += 1;
    if (nodes > MAX_NODES || depth > MAX_DEPTH) throw invalidInput("The structured input is too large or nested too deep; split it");
    if (typeof current === "string") {
      bytes += Buffer.byteLength(current);
      if (bytes > MAX_TEXT_BYTES) throw invalidInput("The input has more than 5 MB of text; split it");
      return rewrite(current, path, fieldType);
    }
    if (fieldType && (typeof current === "number" || typeof current === "boolean")) return rewrite(String(current), path, fieldType);
    if (Array.isArray(current)) return current.map((item, index) => visit(item, `${path}[${index}]`, fieldType, depth + 1));
    if (isPlainObject(current)) {
      const copy = {};
      for (const [key, child] of Object.entries(current)) {
        copy[key] = visit(child, path === "" ? key : `${path}.${key}`, fields[key.toLowerCase()] ?? fieldType, depth + 1);
      }
      return copy;
    }
    return current;
  };
  return visit(value, "", null, 0);
}
