/**
 * Numbers in a text, written the way a report writes them: `1,844`, `1.844,5` is not read (a comma is a thousands
 * separator), `$53,088`, `USD 53,088`, `18.16%`, `41.07x`. A number is kept as a normalised text so two texts that
 * write it in different ways ("53088" and "53,088") compare equal; a percentage keeps its `%` because 18% and 18
 * are not the same claim.
 */

const NUMBER_PATTERN = /(?<![\w.])-?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|(?<![\w.])-?\d+(?:\.\d+)?%?/g;

/**
 * @param text - Any text (string)
 * @param ignoreIntegersUpTo - Whole numbers up to this value without a percent sign are left out (counts like "3 stores", and list numbers) (number)
 * @returns The normalised numbers in order of appearance, repeated ones once (string[])
 *
 * @example
 * extractNumbers("486 customers (18.16%) drove USD 53,088") // ["486", "18.16%", "53088"]
 */
export function extractNumbers(text, ignoreIntegersUpTo = 10) {
  const found = [];
  for (const match of String(text ?? "").matchAll(NUMBER_PATTERN)) {
    const normalised = normalise(match[0]);
    const isPercent = normalised.endsWith("%");
    const value = Number(isPercent ? normalised.slice(0, -1) : normalised);
    if (!isPercent && Number.isInteger(value) && Math.abs(value) <= ignoreIntegersUpTo) continue;
    if (!found.includes(normalised)) found.push(normalised);
  }
  return found;
}

function normalise(raw) {
  const isPercent = raw.endsWith("%");
  const digits = raw.replace(/[,%]/g, "");
  const number = Number(digits);
  const text = Number.isFinite(number) ? String(number) : digits;
  return isPercent ? `${text}%` : text;
}

/**
 * @param text - Any text (string)
 * @returns The number of words (number)
 */
export function countWords(text) {
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  return words.length;
}
