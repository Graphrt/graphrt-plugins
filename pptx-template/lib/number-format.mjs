/**
 * Formats a number the way an example text is formatted: "$1,844" -> prefix $, no decimals, thousands
 * separator; "14.20%" -> two decimals, a percentage; "7x" -> suffix x. Table cells take the format of the
 * template cell they replace, so re-filling a deck with its own numbers gives the same texts.
 *
 * Percent values are ratios (0.142 is 14.20%), as in spreadsheets. Rounding is half up on the decimal value
 * (like Google Sheets and Excel), never binary floating-point rounding.
 */

const NUMBER_TEXT_PATTERN = /^\s*(-?)([^\d\s.,%-]{0,4})(-?)([\d,]+)(?:\.(\d+))?\s*(%|x)?\s*$/;

/**
 * Reads the format of a number text.
 *
 * @param text - e.g. "$1,844", "14.20%", "7x", "0.00" (string)
 * @returns `{prefix, suffix, decimals, thousands}`, or null when the text is not a number (object | null)
 */
export function parseNumberFormat(text) {
  const match = NUMBER_TEXT_PATTERN.exec(String(text ?? ""));
  if (!match) return null;
  const [, , prefix, , integer, fraction, suffix] = match;
  // A short integer says nothing about grouping: counts and money are grouped, percentages are not.
  const thousands = integer.includes(",") || (integer.length <= 3 && suffix !== "%");
  return { prefix, suffix: suffix ?? "", decimals: (fraction ?? "").length, thousands };
}

/**
 * Reads the number of a number text, as it is written: "$1,844" is 1844, "14.20%" is 14.2, "-7x" is -7.
 *
 * @param text - A cell text (string)
 * @returns The number, or null when the text is not a number ("-", "n/a", "") (number | null)
 */
export function parseNumberText(text) {
  const match = NUMBER_TEXT_PATTERN.exec(String(text ?? ""));
  if (!match) return null;
  const [, sign, prefix, innerSign, integer, fraction] = match;
  // "Q1", "H2" or "W3" name a period, not a number; "$", "Rp" or "US$" are a currency.
  if (!/\d/.test(integer) || /^[A-Za-z]$/.test(prefix)) return null;
  const value = Number(`${integer.replace(/,/g, "")}.${fraction ?? "0"}`);
  if (!Number.isFinite(value)) return null;
  return sign || innerSign ? -value : value;
}

/**
 * Formats a value like an example text.
 *
 * @param value - The number (number), or a `{value, format}` object whose format is used when the example is no number
 * @param example - The template cell's text (string)
 * @param emptyText - Text for null (string)
 * @returns The formatted text; strings are returned as they are (string)
 */
export function formatLike(value, example, emptyText = "-") {
  if (value === null) return emptyText;
  if (typeof value === "object" && !Array.isArray(value)) {
    const format = parseNumberFormat(example) ?? parseNumberFormat(value.format);
    return format && typeof value.value === "number" ? formatNumber(value.value, format) : formatLike(value.value ?? null, value.format ?? "", emptyText);
  }
  if (typeof value !== "number") return String(value);
  const format = parseNumberFormat(example);
  return format ? formatNumber(value, format) : String(value);
}

/**
 * Formats a number with a parsed format.
 *
 * @param value - Number (number)
 * @param format - From parseNumberFormat (object)
 * @returns Text such as "-$1,234.50" (string)
 */
export function formatNumber(value, format) {
  if (!Number.isFinite(value)) return String(value);
  const decimal = toDecimal(value);
  if (format.suffix === "%") decimal.exponent += 2;
  const rounded = roundHalfUp(decimal, format.decimals);
  const digits = rounded.toString().padStart(format.decimals + 1, "0");
  const integerPart = digits.slice(0, digits.length - format.decimals);
  const fractionPart = digits.slice(digits.length - format.decimals);
  const grouped = format.thousands ? integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : integerPart;
  const body = format.decimals > 0 ? `${grouped}.${fractionPart}` : grouped;
  const sign = decimal.negative && rounded !== 0n ? "-" : "";
  return `${sign}${format.prefix}${body}${format.suffix}`;
}

// The shortest decimal text of a double, as digits and a power of ten (1.5 -> 15 x 10^-1).
function toDecimal(value) {
  const [mantissa, exponentText] = Math.abs(value).toString().toLowerCase().split("e");
  const [integerDigits, fractionDigits = ""] = mantissa.split(".");
  return {
    negative: value < 0,
    digits: BigInt(`${integerDigits}${fractionDigits}` || "0"),
    exponent: Number(exponentText ?? 0) - fractionDigits.length,
  };
}

// The absolute value rounded half up to `decimals` places, as an integer count of 10^-decimals.
function roundHalfUp({ digits, exponent }, decimals) {
  const shift = exponent + decimals;
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  const quotient = digits / divisor;
  return digits % divisor * 2n >= divisor ? quotient + 1n : quotient;
}
