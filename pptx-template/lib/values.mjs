/**
 * Values and `{{...}}` references. A reference is a dotted path into the values ("store.name",
 * "rows.0.total", "rows[0].total"). Inside a `for_each` slide the item is looked up first, then the root
 * values. `{{list:key}}` and `{{table:key}}` are the list and table marks of placeholder templates.
 */

export const REFERENCE_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;
const MARK_PATTERN = /^(list|table):\s*(.+)$/;

/**
 * Splits a reference into its kind and path.
 *
 * @param inner - Text between the braces, e.g. "list:items" (string)
 * @returns `{kind: "value" | "list" | "table", path}` (object)
 */
export function parseReference(inner) {
  const mark = MARK_PATTERN.exec(inner.trim());
  return mark ? { kind: mark[1], path: mark[2].trim() } : { kind: "value", path: inner.trim() };
}

/**
 * A scope: where references are looked up, first to last.
 *
 * @param values - The values of this level (object)
 * @param parent - The enclosing scope (object, optional)
 * @param label - How flags name this level, e.g. "Store A" (string, optional)
 * @returns Scope (object)
 */
export function createScope(values, parent = null, label = "") {
  return { values: values ?? {}, parent, label };
}

/**
 * Looks a path up in a scope chain.
 *
 * @param scope - From createScope (object)
 * @param path - Dotted path (string)
 * @returns `{found, value, scope}`: the scope is the level that held the first segment (object)
 */
export function lookup(scope, path) {
  const segments = splitPath(path);
  for (let level = scope; level; level = level.parent) {
    if (!hasKey(level.values, segments[0])) continue;
    let value = level.values;
    for (const segment of segments) {
      if (!hasKey(value, segment)) return { found: false, value: undefined, scope: level };
      value = value[segment];
    }
    return { found: value !== undefined && value !== null, value, scope: level };
  }
  return { found: false, value: undefined, scope: null };
}

/**
 * Renders a text with references.
 *
 * @param template - Text such as "Store - {{name}}" (string)
 * @param scope - Scope (object)
 * @returns `{text, value, references: [{path, scope}], missing: string[]}`; `value` is the typed value when the
 *   text is exactly one reference, else the text (object)
 */
export function render(template, scope) {
  const references = [];
  const missing = [];
  const source = String(template);
  const single = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(source);
  const text = source.replace(REFERENCE_PATTERN, (whole, inner) => {
    const { path } = parseReference(inner);
    const result = lookup(scope, path);
    if (!result.found) {
      missing.push(path);
      return whole;
    }
    references.push({ path, scope: result.scope });
    return toText(result.value);
  });
  const value = single && missing.length === 0 ? lookup(scope, parseReference(single[1]).path).value : text;
  return { text, value, references, missing };
}

/** Whether a config value is truthy: a boolean, or a reference whose value is not empty (an empty list or mapping is empty). */
export function isTruthy(setting, scope) {
  if (setting === undefined) return true;
  if (typeof setting === "boolean") return setting;
  const { value, missing } = render(setting, scope);
  if (missing.length > 0) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (value !== null && typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

/** Text of a value: arrays become lines. */
export function toText(value) {
  if (Array.isArray(value)) return value.map(toText).join("\n");
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/**
 * The path of a text that is exactly one value reference ("{{headline}}", " {{ metrics.units }} ").
 *
 * @param template - A text from the map, or undefined (string | undefined)
 * @returns The path, or null for any other text: literal text around the reference, several references, a list or table mark (string | null)
 */
export function loneReference(template) {
  if (typeof template !== "string") return null;
  const single = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(template.trim());
  if (!single) return null;
  const { kind, path } = parseReference(single[1]);
  return kind === "value" && splitPath(path).length > 0 ? path : null;
}

/**
 * Sets a value at a dotted path, creating the mappings (or lists, for a number segment) on the way.
 *
 * @param target - The object to write into (object)
 * @param path - Dotted path such as "summary.Kemang" or "rows[0].total" (string)
 * @param value - The value (any)
 * @returns Whether it was set: false when a segment is a reserved name (`__proto__`, `prototype`,
 *   `constructor`) or the path runs through a value that is not a mapping or list (boolean)
 */
export function setPath(target, path, value) {
  const segments = splitPath(path);
  if (segments.length === 0 || segments.some((segment) => RESERVED_SEGMENTS.has(segment))) return false;
  let container = target;
  for (const [index, segment] of segments.entries()) {
    if (container === null || typeof container !== "object") return false;
    if (index === segments.length - 1) {
      container[segment] = value;
      return true;
    }
    if (!hasKey(container, segment) || container[segment] === null || container[segment] === undefined) {
      container[segment] = /^\d+$/.test(segments[index + 1]) ? [] : {};
    }
    container = container[segment];
  }
  return false;
}

const RESERVED_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function splitPath(path) {
  return String(path).replace(/\[(\d+)\]/g, ".$1").split(".").map((segment) => segment.trim()).filter(Boolean);
}

function hasKey(container, key) {
  return container !== null && typeof container === "object" && Object.hasOwn(container, key);
}
