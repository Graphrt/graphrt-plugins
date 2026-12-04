/** Colour values of a scene: `#rgb` / `#rrggbb` text, or the word `transparent` where a background allows it. */
import { invalidInput } from "./errors.mjs";

const HEX_COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/**
 * Normalises a colour to lower-case `#rrggbb`.
 *
 * @param value - Colour text (unknown)
 * @param where - Name for error messages (string)
 * @returns `#rrggbb` (string)
 * @throws PluginError kind `invalid_input` - When it is not a hex colour
 */
export function normaliseColour(value, where) {
  if (typeof value !== "string" || !HEX_COLOUR.test(value)) throw invalidInput(`${where} must be a hex colour like #ff5a36 or #f53, got ${JSON.stringify(value)}`);
  const lower = value.toLowerCase();
  return lower.length === 4 ? `#${[...lower.slice(1)].map((digit) => digit + digit).join("")}` : lower;
}
