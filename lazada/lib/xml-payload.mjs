/**
 * XML `payload` documents for Lazada product updates (/product/price_quantity/update,
 * /product/stock/sellable/update): `<Request><Product><Skus><Sku>...</Sku></Skus></Product></Request>`.
 * Values are escaped; only the listed fields are written, so a caller cannot inject other elements.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const XML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
export const MAX_SKUS_PER_UPDATE = 50;

/**
 * Escapes text for an XML element.
 *
 * @param value - Text (string | number)
 * @returns Escaped text (string)
 *
 * @example
 * escapeXml("A&B <1>"); // "A&amp;B &lt;1&gt;"
 */
export function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (character) => XML_ESCAPES[character]);
}

/**
 * Builds the payload for a list of SKUs.
 *
 * @param skus - Items from the caller, e.g. [{item_id, sku_id, quantity}] (object[])
 * @param fieldMap - `[[argumentName, ElementName], ...]` written in this order when present (Array)
 * @param requiredOneOf - Argument names of which each SKU needs at least one, e.g. ["price", "quantity"] (string[])
 * @returns XML document (string)
 * @throws PluginError kind `invalid_input` - Empty list, too many SKUs, a SKU without an id or a value
 */
export function buildSkuPayload(skus, fieldMap, requiredOneOf) {
  if (!Array.isArray(skus) || skus.length === 0) throw new PluginError("`skus` needs at least one SKU", { kind: "invalid_input" });
  if (skus.length > MAX_SKUS_PER_UPDATE) throw new PluginError(`\`skus\` takes at most ${MAX_SKUS_PER_UPDATE} SKUs per call`, { kind: "invalid_input" });
  const skuElements = skus.map((sku, index) => buildSkuElement(sku, index, fieldMap, requiredOneOf)).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Request><Product><Skus>${skuElements}</Skus></Product></Request>`;
}

const ID_FIELDS = new Set(["item_id", "sku_id"]);
const MONEY_FIELDS = new Set(["price", "sale_price"]);
const COUNT_FIELDS = new Set(["quantity", "sellable_quantity"]);
const DATE_FIELDS = new Set(["sale_start_date", "sale_end_date"]);
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function invalidField(index, argumentName, expectation) {
  return new PluginError(`skus[${index}].${argumentName} must be ${expectation}`, { kind: "invalid_input" });
}

// Returns the value as sent in the XML, or throws; keeps a typo, a negative stock or "[object Object]" out of a live shop.
function validateSkuValue(index, argumentName, value) {
  if (ID_FIELDS.has(argumentName)) {
    if (!/^[1-9]\d{0,18}$/.test(String(value)) || typeof value === "object") throw invalidField(index, argumentName, "a positive whole number (the id from list_products)");
    return String(value);
  }
  if (MONEY_FIELDS.has(argumentName)) {
    const amount = typeof value === "string" ? Number(value.trim() === "" ? Number.NaN : value) : value;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) throw invalidField(index, argumentName, "a number greater than 0");
    return String(amount);
  }
  if (COUNT_FIELDS.has(argumentName)) {
    const count = typeof value === "string" ? Number(value.trim() === "" ? Number.NaN : value) : value;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) throw invalidField(index, argumentName, "a whole number, 0 or more");
    return String(count);
  }
  if (DATE_FIELDS.has(argumentName)) {
    if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw invalidField(index, argumentName, "a date such as 2026-12-12 00:00:00 or 2026-12-12T00:00:00+07:00");
    return value;
  }
  if (typeof value !== "string" || value.trim() === "" || value.length > 200 || CONTROL_CHARACTERS.test(value)) throw invalidField(index, argumentName, "a non-empty text of at most 200 characters");
  return value;
}

function buildSkuElement(sku, index, fieldMap, requiredOneOf) {
  if (!sku || typeof sku !== "object" || Array.isArray(sku)) throw new PluginError(`skus[${index}] must be an object`, { kind: "invalid_input" });
  const knownNames = fieldMap.map(([argumentName]) => argumentName);
  const unknownNames = Object.keys(sku).filter((argumentName) => !knownNames.includes(argumentName));
  if (unknownNames.length > 0) throw new PluginError(`skus[${index}] has unknown field(s) ${unknownNames.join(", ")}; allowed: ${knownNames.join(", ")}`, { kind: "invalid_input" });
  const isSet = (argumentName) => sku[argumentName] !== undefined && sku[argumentName] !== null;
  const hasId = (isSet("item_id") && isSet("sku_id")) || isSet("seller_sku");
  if (!hasId) throw new PluginError(`skus[${index}] needs item_id and sku_id, or seller_sku`, { kind: "invalid_input" });
  if (!requiredOneOf.some(isSet)) {
    throw new PluginError(`skus[${index}] needs one of ${requiredOneOf.join(", ")}`, { kind: "invalid_input" });
  }
  const elements = fieldMap
    .filter(([argumentName]) => isSet(argumentName))
    .map(([argumentName, elementName]) => `<${elementName}>${escapeXml(validateSkuValue(index, argumentName, sku[argumentName]))}</${elementName}>`);
  return `<Sku>${elements.join("")}</Sku>`;
}
