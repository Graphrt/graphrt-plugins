/**
 * Text of a template that names the period or the figures of the month it was made for. A deck filled
 * from last month's keeps every text the map or the marks do not reach, and those texts say "September 2026"
 * over this month's numbers. `report_unchanged` flags the ones that are still the template's.
 */

const MONTHS = "january|february|march|april|june|july|august|september|october|november|december|januari|februari|maret|juni|juli|agustus|oktober|desember";
const SHORT_MONTHS = "jan|feb|mar|apr|may|mei|jun|jul|aug|agu|sep|sept|oct|okt|nov|dec|des";
const MONTH_PATTERN = new RegExp(`\\b(?:${MONTHS}|(?:${SHORT_MONTHS})\\.?\\s+20\\d\\d)\\b`, "i");
const YEAR_PATTERN = /\b20\d\d\b/;
const FIGURES_PATTERN = /\d{3,}|\d+[.,]\d+|\d\s*%/;

/**
 * What a text of the template holds that belongs to its month, or null: "period" for a month name or a
 * year, "figures" for numbers of three digits or more, decimals and percentages. A notice ("© 2026 ...")
 * is neither.
 *
 * @param text - A paragraph or a table cell (string)
 * @returns "period", "figures" or null
 */
export function staleKind(text) {
  const trimmed = text.trim();
  if (!trimmed || /^(?:©|\(c\)|copyright)/i.test(trimmed)) return null;
  if (MONTH_PATTERN.test(trimmed) || YEAR_PATTERN.test(trimmed)) return "period";
  if (FIGURES_PATTERN.test(trimmed)) return "figures";
  return null;
}

/** The first characters of a text on one line, for a flag message. */
export function excerpt(text, length = 60) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length)}...` : flat;
}
