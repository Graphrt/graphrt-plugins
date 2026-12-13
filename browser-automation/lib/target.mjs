/**
 * Validation of element targets (pure functions) and their translation to Playwright locators.
 *
 * A target has exactly one main key (`ref`, `role`, `text`, `label` or `css`) and may add `nth` and `within`.
 * Only standard CSS and the role/text/label forms exist: Playwright's other selector engines (`xpath=`,
 * `text=`, `>>` chaining, `internal:`, `:has-text()` and friends) are refused, so a string from an agent
 * cannot smuggle in behaviour outside the contract.
 */
import { invalidInput } from "./errors.mjs";

export const MAX_SELECTOR_LENGTH = 500;
export const MAX_TEXT_LENGTH = 300;
export const MAX_NTH = 1000;

const MAIN_KEYS = ["ref", "role", "text", "label", "css"];
const ALLOWED_KEYS = new Set([...MAIN_KEYS, "name", "exact", "has_text", "nth", "within"]);
const ARIA_ROLES = new Set([
  "alert", "alertdialog", "application", "article", "banner", "blockquote", "button", "caption", "cell", "checkbox", "code", "columnheader", "combobox",
  "complementary", "contentinfo", "definition", "deletion", "dialog", "directory", "document", "emphasis", "feed", "figure", "form", "generic", "grid",
  "gridcell", "group", "heading", "img", "insertion", "link", "list", "listbox", "listitem", "log", "main", "marquee", "math", "meter", "menu", "menubar",
  "menuitem", "menuitemcheckbox", "menuitemradio", "navigation", "none", "note", "option", "paragraph", "presentation", "progressbar", "radio",
  "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar", "search", "searchbox", "separator", "slider", "spinbutton", "status", "strong",
  "subscript", "superscript", "switch", "tab", "table", "tablist", "tabpanel", "term", "textbox", "time", "timer", "toolbar", "tooltip", "tree", "treegrid",
  "treeitem",
]);
const ENGINE_PREFIX = /^\s*(?:[a-z][a-z0-9_-]*|internal:[a-z-]+)\s*=/i;
const FORBIDDEN_PSEUDO = /:(?:has-text|text|text-is|text-matches|nth-match|visible|light|above|below|near|left-of|right-of|scope)\b/i;
const REF_PATTERN = /^e\d{1,6}#[0-9a-f]{6,8}$/;

/**
 * Validates a CSS selector string against the contract (standard CSS only).
 *
 * @param selector - Candidate selector (string)
 * @param label - Parameter name for messages, e.g. "target.css" (string)
 * @returns The trimmed selector (string)
 * @throws PluginError kind `invalid_input` - Empty, too long, or uses a Playwright engine or extension
 */
export function validateCssSelector(selector, label) {
  if (typeof selector !== "string" || selector.trim() === "") throw invalidInput(`\`${label}\` must be a non-empty CSS selector`);
  const trimmed = selector.trim();
  if (trimmed.length > MAX_SELECTOR_LENGTH) throw invalidInput(`\`${label}\` must be at most ${MAX_SELECTOR_LENGTH} characters`);
  if (/[\u0000-\u001f]/.test(trimmed)) throw invalidInput(`\`${label}\` must not contain control characters`);
  if (trimmed.includes(">>") || trimmed.startsWith("/") || trimmed.startsWith("(") || ENGINE_PREFIX.test(trimmed) || FORBIDDEN_PSEUDO.test(trimmed)) {
    throw invalidInput(`\`${label}\` must be standard CSS: selector engines (xpath=, text=, css=, internal:), \`>>\` chaining and :has-text()/:text()/:visible style extensions are not supported`);
  }
  return trimmed;
}

/**
 * Removes the `<key>_raw` entries graphrt adds next to a templated value inside a nested object: for
 * `{name: "{{#start.x#}}"}` the plugin receives `{name: "<the value>", name_raw: "{{#start.x#}}"}`. They are the host's own
 * bookkeeping, not part of a target, so they must not trip the unknown-key check.
 *
 * @param raw - An object from the operation arguments (object)
 * @returns The object without `<key>_raw` entries whose `<key>` is present (object)
 */
export function withoutHostRawKeys(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !(key.endsWith("_raw") && key.slice(0, -4) in raw)));
}

/**
 * Validates and normalises one target object.
 *
 * @param raw - The `target`/`within` value from the operation arguments (object)
 * @param options - `{label, allowRef, allowWithin}`; `within` and `frame` targets forbid `ref` and nesting (object)
 * @returns Normalised target `{kind, value, name?, exact, nth, within}` (object)
 * @throws PluginError kind `invalid_input` - Unknown keys, zero or several main keys, bad values
 *
 * @example
 * normalizeTarget({ role: "button", name: "Save" }, { label: "target" });
 * // { kind: "role", value: "button", name: "Save", exact: false, hasText: null, nth: null, within: null }
 */
export function normalizeTarget(rawTarget, { label = "target", allowRef = true, allowWithin = true } = {}) {
  const raw = withoutHostRawKeys(rawTarget);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalidInput(`\`${label}\` must be an object such as {"role": "button", "name": "Save"} or {"ref": "e3#a1b2c3"}`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) throw invalidInput(`\`${label}.${key}\` is not a known key; use ${MAIN_KEYS.join(", ")}, name, exact, has_text, nth or within`);
  }
  const mainKeys = MAIN_KEYS.filter((key) => raw[key] !== undefined && raw[key] !== null && raw[key] !== "");
  if (mainKeys.length !== 1) throw invalidInput(`\`${label}\` needs exactly one of ${MAIN_KEYS.join(", ")} (got ${mainKeys.length === 0 ? "none" : mainKeys.join(" and ")})`);
  const [kind] = mainKeys;
  if (kind === "ref" && !allowRef) throw invalidInput(`\`${label}\` cannot be a \`ref\`; use role, text, label or css`);
  if (raw.name !== undefined && kind !== "role") throw invalidInput(`\`${label}.name\` only goes with \`role\``);
  if (raw.has_text !== undefined && kind !== "role" && kind !== "css") throw invalidInput(`\`${label}.has_text\` only goes with \`role\` or \`css\``);
  if (raw.within !== undefined && !allowWithin) throw invalidInput(`\`${label}.within\` is not allowed here`);
  const normalized = {
    kind,
    value: normalizeValue(kind, raw[kind], label),
    name: raw.name === undefined ? undefined : normalizeText(raw.name, `${label}.name`),
    exact: normalizeBoolean(raw.exact, `${label}.exact`),
    hasText: raw.has_text === undefined ? null : normalizeText(raw.has_text, `${label}.has_text`),
    nth: normalizeNth(raw.nth, label),
    within: raw.within === undefined ? null : normalizeTarget(raw.within, { label: `${label}.within`, allowRef: false, allowWithin: false }),
  };
  if (kind === "ref" && (normalized.nth !== null || normalized.within !== null)) throw invalidInput(`\`${label}\` with \`ref\` cannot also use nth or within`);
  return normalized;
}

function normalizeValue(kind, value, label) {
  if (kind === "css") return validateCssSelector(value, `${label}.css`);
  if (kind === "ref") {
    if (typeof value !== "string" || !REF_PATTERN.test(value.trim())) throw invalidInput(`\`${label}.ref\` must look like e12#7f3a91 (copy it from \`snapshot\`)`);
    return value.trim();
  }
  if (kind === "role") {
    const role = String(value).trim().toLowerCase();
    if (!ARIA_ROLES.has(role)) throw invalidInput(`\`${label}.role\` ${JSON.stringify(String(value))} is not a known ARIA role`);
    return role;
  }
  return normalizeText(value, `${label}.${kind}`);
}

function normalizeText(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw invalidInput(`\`${label}\` must be a non-empty string`);
  if (value.length > MAX_TEXT_LENGTH) throw invalidInput(`\`${label}\` must be at most ${MAX_TEXT_LENGTH} characters`);
  return value;
}

function normalizeBoolean(value, label) {
  if (value === undefined || value === null || value === "") return false;
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "false") return value === "true";
  throw invalidInput(`\`${label}\` must be true or false`);
}

function normalizeNth(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const numeric = typeof value === "string" ? Number(value) : value;
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > MAX_NTH) throw invalidInput(`\`${label}.nth\` must be an integer from 0 to ${MAX_NTH}`);
  return numeric;
}

/**
 * Builds the Playwright locator for a normalised, non-ref target inside `scope`.
 *
 * @param scope - Page, Frame locator or Locator to search in (object)
 * @param target - From normalizeTarget with a kind other than `ref` (object)
 * @returns Locator that may match zero, one or several elements (object)
 */
export function locatorFor(scope, target) {
  const locator = baseLocatorFor(scope, target);
  // `has_text` keeps the elements whose text contains the string (case-insensitive): "the row that says Laporan Q4".
  return target.hasText === null || target.hasText === undefined ? locator : locator.filter({ hasText: target.hasText });
}

function baseLocatorFor(scope, target) {
  switch (target.kind) {
    case "role":
      return scope.getByRole(target.value, { ...(target.name === undefined ? {} : { name: target.name }), exact: target.exact });
    case "text":
      return scope.getByText(target.value, { exact: target.exact });
    case "label":
      return scope.getByLabel(target.value, { exact: target.exact });
    case "css":
      return scope.locator(`css=${target.value}`);
    default:
      throw invalidInput(`A \`${target.kind}\` target has no locator`);
  }
}

/**
 * Short, value-free description of a target for logs: its kind only, never the name, text or selector.
 *
 * @param target - Normalised target (object)
 * @returns `ref`, `role`, `text`, `label` or `css`, with `+within` when scoped (string)
 */
export function describeTargetKind(target) {
  return target.within ? `${target.kind}+within` : target.kind;
}
