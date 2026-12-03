/**
 * Finds the blocks of a "summary tab": several small tables on one sheet, each
 * with an optional title above its header row. Pure functions over raw rows
 * (arrays of cell values, row 1 first), so they are tested without a workbook.
 *
 * What counts as a block:
 * - Cells that touch (up and down, left and right) form one area; blank rows
 *   and blank columns separate areas. Areas whose bounding boxes overlap merge.
 * - Inside an area, a first row with a single filled cell above a row with two
 *   or more is the block's **title**; the next row is the **header**.
 * - When the header row repeats its first label further right, the area holds
 *   side-by-side blocks and is cut there. When a later row repeats the header
 *   (the same labels in the same columns), a new block starts at that row, with
 *   the single-cell row just above it as its title.
 * - An area of one row is not a table: it is reported as a note (a sheet caption).
 */
import { buildColumnNames } from "./table-values.mjs";

const NAME_SOURCES = ["title", "first_value"];

/** @returns Whether a cell holds something (not null, not blank text). */
function isFilled(value) {
  return value !== null && value !== undefined && !(typeof value === "string" && value.trim() === "");
}

function labelOf(value) {
  return isFilled(value) ? String(value).trim() : "";
}

/**
 * Converts a 0-based column index to letters (0 is "A", 26 is "AA").
 *
 * @param index - 0-based column index (number)
 * @returns Column letters (string)
 */
export function columnLetters(index) {
  let letters = "";
  for (let number = index + 1; number > 0; number = Math.floor((number - 1) / 26)) letters = String.fromCharCode(65 + ((number - 1) % 26)) + letters;
  return letters;
}

function cellsInRow(rows, row, left, right) {
  let count = 0;
  for (let column = left; column <= right; column += 1) if (isFilled(rows[row]?.[column])) count += 1;
  return count;
}

/** Tightest box around the filled cells inside `box`, or null when there are none. */
function shrink(rows, box) {
  let top = Infinity;
  let bottom = -1;
  let left = Infinity;
  let right = -1;
  for (let row = box.top; row <= box.bottom; row += 1) {
    for (let column = box.left; column <= box.right; column += 1) {
      if (!isFilled(rows[row]?.[column])) continue;
      top = Math.min(top, row);
      bottom = Math.max(bottom, row);
      left = Math.min(left, column);
      right = Math.max(right, column);
    }
  }
  return bottom < 0 ? null : { top, bottom, left, right };
}

// Areas of touching filled cells (4-neighbourhood), found without recursion.
function findAreas(rows) {
  const width = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
  const seen = new Set();
  const key = (row, column) => row * (width + 1) + column;
  const areas = [];
  for (let row = 0; row < rows.length; row += 1) {
    for (let column = 0; column < rows[row].length; column += 1) {
      if (!isFilled(rows[row][column]) || seen.has(key(row, column))) continue;
      const box = { top: row, bottom: row, left: column, right: column };
      const pending = [[row, column]];
      seen.add(key(row, column));
      while (pending.length > 0) {
        const [currentRow, currentColumn] = pending.pop();
        box.top = Math.min(box.top, currentRow);
        box.bottom = Math.max(box.bottom, currentRow);
        box.left = Math.min(box.left, currentColumn);
        box.right = Math.max(box.right, currentColumn);
        for (const [nextRow, nextColumn] of [[currentRow - 1, currentColumn], [currentRow + 1, currentColumn], [currentRow, currentColumn - 1], [currentRow, currentColumn + 1]]) {
          if (nextRow < 0 || nextRow >= rows.length || nextColumn < 0 || !isFilled(rows[nextRow]?.[nextColumn]) || seen.has(key(nextRow, nextColumn))) continue;
          seen.add(key(nextRow, nextColumn));
          pending.push([nextRow, nextColumn]);
        }
      }
      areas.push(box);
    }
  }
  return areas;
}

function boxesOverlap(first, second) {
  return first.top <= second.bottom && second.top <= first.bottom && first.left <= second.right && second.left <= first.right;
}

function mergeOverlappingAreas(areas) {
  const merged = [...areas];
  for (let changed = true; changed;) {
    changed = false;
    for (let first = 0; first < merged.length && !changed; first += 1) {
      for (let second = first + 1; second < merged.length && !changed; second += 1) {
        if (!boxesOverlap(merged[first], merged[second])) continue;
        merged[first] = { top: Math.min(merged[first].top, merged[second].top), bottom: Math.max(merged[first].bottom, merged[second].bottom), left: Math.min(merged[first].left, merged[second].left), right: Math.max(merged[first].right, merged[second].right) };
        merged.splice(second, 1);
        changed = true;
      }
    }
  }
  return merged.sort((first, second) => first.top - second.top || first.left - second.left);
}

/** The title row (or null) and the header row of an area: a lone cell above a wider row is a title. */
function locateHeader(rows, box) {
  const rowCount = box.bottom - box.top + 1;
  const hasTitle = rowCount >= 3 && cellsInRow(rows, box.top, box.left, box.right) === 1 && cellsInRow(rows, box.top + 1, box.left, box.right) >= 2;
  return hasTitle ? { titleRow: box.top, headerRow: box.top + 1 } : { titleRow: null, headerRow: box.top };
}

// Side-by-side blocks: the header row repeats its first label to the right.
function splitAtRepeatedLabel(rows, box, headerRow) {
  const filledColumns = [];
  for (let column = box.left; column <= box.right; column += 1) if (isFilled(rows[headerRow]?.[column])) filledColumns.push(column);
  const firstLabel = labelOf(rows[headerRow][filledColumns[0]]);
  const starts = filledColumns.filter((column, position) => position === 0 || labelOf(rows[headerRow][column]) === firstLabel);
  if (starts.length < 2) return [box];
  return starts.map((start, position) => ({ ...box, left: start, right: position + 1 < starts.length ? starts[position + 1] - 1 : box.right }));
}

function rowRepeatsHeader(rows, row, headerRow, box) {
  let filled = 0;
  for (let column = box.left; column <= box.right; column += 1) {
    const headerLabel = labelOf(rows[headerRow]?.[column]);
    const rowLabel = labelOf(rows[row]?.[column]);
    if (rowLabel !== "") filled += 1;
    if (rowLabel !== headerLabel) return false;
  }
  return filled >= 2;
}

// Stacked blocks without a blank row between them: a row equal to the header starts the next block.
function splitAtRepeatedHeader(rows, box, headerRow) {
  const starts = [box.top];
  for (let row = headerRow + 1; row <= box.bottom; row += 1) {
    if (!rowRepeatsHeader(rows, row, headerRow, box)) continue;
    const hasTitleAbove = row - 1 > headerRow && cellsInRow(rows, row - 1, box.left, box.right) === 1 && !starts.includes(row - 1);
    starts.push(hasTitleAbove ? row - 1 : row);
  }
  return starts.map((start, position) => ({ ...box, top: start, bottom: position + 1 < starts.length ? starts[position + 1] - 1 : box.bottom }));
}

function isRowBlank(rows, row, box) {
  return cellsInRow(rows, row, box.left, box.right) === 0;
}

function nameOf(nameFrom, title, firstDataRow) {
  const firstValue = firstDataRow?.[0];
  if (nameFrom === "first_value" && typeof firstValue === "string" && firstValue !== "") return firstValue;
  return title;
}

function buildBlock(rows, box, { nameFrom, rowShape, rowOffset, columnOffset }) {
  const { titleRow, headerRow } = locateHeader(rows, box);
  const width = box.right - box.left + 1;
  const columns = buildColumnNames(rows[headerRow].slice(box.left, box.right + 1), width);
  const dataRows = [];
  for (let row = headerRow + 1; row <= box.bottom; row += 1) {
    if (isRowBlank(rows, row, box)) continue;
    dataRows.push(Array.from({ length: width }, (_, offset) => rows[row]?.[box.left + offset] ?? null).map((value) => (typeof value === "string" ? value.trim() : value)));
  }
  const title = titleRow === null ? null : labelOf(rows[titleRow].slice(box.left, box.right + 1).find(isFilled));
  return {
    name: nameOf(nameFrom, title, dataRows[0]),
    title,
    range: `${columnLetters(box.left + columnOffset)}${box.top + rowOffset + 1}:${columnLetters(box.right + columnOffset)}${box.bottom + rowOffset + 1}`,
    header_row: headerRow + rowOffset + 1,
    columns,
    rows: rowShape === "arrays" ? dataRows : dataRows.map((row) => Object.fromEntries(columns.map((name, index) => [name, row[index]]))),
    row_count: dataRows.length,
  };
}

function uniqueNames(blocks) {
  const taken = new Map();
  return blocks.map((block, index) => {
    const base = block.name ?? `block_${index + 1}`;
    const times = (taken.get(base) ?? 0) + 1;
    taken.set(base, times);
    return { ...block, name: times === 1 ? base : `${base}_${times}` };
  });
}

/**
 * Detects the blocks of a sheet (see the file comment for the rules).
 *
 * @param rawRows - Rows as arrays of cell values, the first row being sheet row 1 (unknown[][])
 * @param options - `{nameFrom, splitRepeatedHeader, rowShape, rowOffset, columnOffset}`: nameFrom "title" (default; a block
 *   without title is `block_N`) or "first_value" (the first cell of the first data row names it, for blocks that open with
 *   their subject in the first column); splitRepeatedHeader (default true) cuts side-by-side and stacked blocks that
 *   repeat their header; rowShape "objects" (default) or "arrays"; rowOffset/columnOffset are the 0-based sheet position
 *   of rawRows[0][0], for ranges (object, optional)
 * @returns `{blocks: [{name, title, range, header_row, columns, rows, row_count}], notes: [{range, values}]}` (object)
 *
 * @example
 * detectBlocks([["Total", null], ["DF", "Sales"], ["a", 1]]).blocks[0]; // { name: "Total", columns: ["DF", "Sales"], rows: [{ DF: "a", Sales: 1 }], ... }
 */
export function detectBlocks(rawRows, { nameFrom = "title", splitRepeatedHeader = true, rowShape = "objects", rowOffset = 0, columnOffset = 0 } = {}) {
  if (!NAME_SOURCES.includes(nameFrom)) throw new TypeError(`nameFrom must be one of ${NAME_SOURCES.join(", ")}`);
  const blocks = [];
  const notes = [];
  for (const area of mergeOverlappingAreas(findAreas(rawRows))) {
    const { headerRow } = locateHeader(rawRows, area);
    const columnSegments = splitRepeatedHeader && area.bottom > headerRow ? splitAtRepeatedLabel(rawRows, area, headerRow) : [area];
    for (const segment of columnSegments) {
      const trimmed = shrink(rawRows, segment);
      if (trimmed === null) continue;
      const own = locateHeader(rawRows, trimmed);
      const pieces = splitRepeatedHeader ? splitAtRepeatedHeader(rawRows, trimmed, own.headerRow) : [trimmed];
      for (const piece of pieces) {
        const box = shrink(rawRows, piece);
        if (box === null) continue;
        if (box.top === box.bottom) {
          notes.push({ range: `${columnLetters(box.left + columnOffset)}${box.top + rowOffset + 1}:${columnLetters(box.right + columnOffset)}${box.bottom + rowOffset + 1}`, values: rawRows[box.top].slice(box.left, box.right + 1).filter(isFilled) });
          continue;
        }
        blocks.push({ top: box.top, left: box.left, block: buildBlock(rawRows, box, { nameFrom, rowShape, rowOffset, columnOffset }) });
      }
    }
    }
  // Reading order: top to bottom, left to right.
  const inReadingOrder = blocks.sort((first, second) => first.top - second.top || first.left - second.left).map((entry) => entry.block);
  return { blocks: uniqueNames(inReadingOrder), notes };
}

/**
 * Flattens blocks into "digest" lines a prompt can quote: `block | row label | column: value`, one per filled cell
 * (the row label is the row's first value; the first column itself is not repeated).
 *
 * @param blocks - Blocks from detectBlocks with rowShape "objects" (object[])
 * @returns Lines (string[])
 */
export function digestLines(blocks) {
  return blocks.flatMap((block) => block.rows.flatMap((row) => {
    const [labelColumn, ...valueColumns] = block.columns;
    const label = row[labelColumn];
    return valueColumns.filter((column) => isFilled(row[column])).map((column) => `${block.name} | ${isFilled(label) ? label : "-"} | ${column}: ${row[column]}`);
  }));
}
