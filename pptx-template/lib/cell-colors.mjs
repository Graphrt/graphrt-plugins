/**
 * Cell fill colours of tables: a solid fill per cell, either given by the data (`{"value": ..., "fill":
 * "#63BE7B"}`) or worked out from the cell's number by a colour scale of the template map (a heat map:
 * the lowest number gets the first colour, the highest the last, the numbers between a blend).
 *
 * Only the cell's fill changes (`a:tcPr`); its text, borders and the template's other cells stay as they are.
 */
import { parseNumberText } from "./number-format.mjs";
import { childElements, firstChild, NS } from "./xml.mjs";

const COLOR_PATTERN = /^#?([0-9a-f]{6})$/i;
const FILL_ELEMENTS = new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"]);
// What follows the fill in `a:tcPr` (CT_TableCellProperties: lines, cell3D, fill, headers, extLst).
const AFTER_FILL = new Set(["headers", "extLst"]);

/**
 * Reads a colour.
 *
 * @param value - "#63BE7B" or "63be7b" (string)
 * @returns The six hex digits in upper case, or null when it is no colour (string | null)
 */
export function parseColor(value) {
  const match = typeof value === "string" ? COLOR_PATTERN.exec(value.trim()) : null;
  return match ? match[1].toUpperCase() : null;
}

/**
 * Gives a table cell a solid fill, replacing the fill it had (none, solid, gradient, picture or pattern).
 *
 * @param cell - `a:tc` element
 * @param color - Six hex digits (string)
 */
export function setCellFill(cell, color) {
  const document = cell.ownerDocument;
  let properties = firstChild(cell, NS.a, "tcPr");
  if (!properties) {
    properties = document.createElementNS(NS.a, "a:tcPr");
    cell.insertBefore(properties, firstChild(cell, NS.a, "extLst"));
  }
  for (const child of childElements(properties, NS.a)) if (FILL_ELEMENTS.has(child.localName)) properties.removeChild(child);
  const fill = document.createElementNS(NS.a, "a:solidFill");
  const rgb = document.createElementNS(NS.a, "a:srgbClr");
  rgb.setAttribute("val", color);
  fill.appendChild(rgb);
  properties.insertBefore(fill, childElements(properties, NS.a).find((child) => AFTER_FILL.has(child.localName)) ?? null);
}

/**
 * The colour of a number on a scale.
 *
 * @param value - The number (number)
 * @param scale - `{colors, min, mid, max}`: two or three colours (hex digits), the numbers at the ends and, with three colours, in the middle (object)
 * @returns Six hex digits (string)
 */
export function scaleColor(value, { colors, min, mid, max }) {
  if (max <= min) return colors.length === 3 ? colors[1] : blend(colors[0], colors[1], 0.5);
  const clamped = Math.min(max, Math.max(min, value));
  if (colors.length === 2) return blend(colors[0], colors[1], (clamped - min) / (max - min));
  const middle = Math.min(max, Math.max(min, mid ?? (min + max) / 2));
  if (clamped <= middle) return middle === min ? colors[1] : blend(colors[0], colors[1], (clamped - min) / (middle - min));
  return middle === max ? colors[1] : blend(colors[1], colors[2], (clamped - middle) / (max - middle));
}

/**
 * Colours the cells of a table by a colour rule of the template map.
 *
 * @param rows - The table's `a:tr` rows, each a list of its `a:tc` cells (Element[][])
 * @param rule - Checked colour rule: `{columns, firstRow, lastRow, skipRows, labelColumn, colors, min, mid, max, per}` (object)
 * @param cellText - `(cell) => text` (function)
 * @param keep - Cells that keep their fill (the data gave them one) (Set)
 * @returns How many cells were coloured (number)
 */
export function colorTable(rows, rule, cellText, keep) {
  const last = Math.min(rows.length, rule.lastRow ?? rows.length);
  const skip = new Set(rule.skipRows.map((label) => label.trim().toLowerCase()));
  const numbers = [];
  for (let index = rule.firstRow - 1; index < last; index += 1) {
    const cells = rows[index];
    const label = cells[rule.labelColumn - 1];
    if (label && skip.has(cellText(label).trim().toLowerCase())) continue;
    for (const column of rule.columns) {
      const cell = cells[column - 1];
      if (!cell || cell.getAttribute("hMerge") || cell.getAttribute("vMerge")) continue;
      const value = parseNumberText(cellText(cell));
      if (value !== null) numbers.push({ cell, column, value });
    }
  }
  const groups = new Map();
  for (const entry of numbers) {
    const key = rule.per === "table" ? "table" : entry.column;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  let colored = 0;
  for (const entries of groups.values()) {
    const values = entries.map((entry) => entry.value);
    const scale = { colors: rule.colors, min: rule.min ?? Math.min(...values), mid: rule.mid, max: rule.max ?? Math.max(...values) };
    // One number, or all the same: nothing to compare, so the cells keep the template's fill (as in a hand-made heat map).
    if (scale.max <= scale.min) continue;
    for (const { cell, value } of entries) {
      if (keep.has(cell)) continue;
      setCellFill(cell, scaleColor(value, scale));
      colored += 1;
    }
  }
  return colored;
}

// Linear blend of two colours in RGB, `share` (0 to 1) of the way from `from` to `to`.
function blend(from, to, share) {
  const channel = (color, index) => Number.parseInt(color.slice(index * 2, index * 2 + 2), 16);
  return [0, 1, 2]
    .map((index) => Math.round(channel(from, index) + (channel(to, index) - channel(from, index)) * share).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}
