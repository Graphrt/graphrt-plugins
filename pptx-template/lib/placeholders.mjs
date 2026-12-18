/**
 * Placeholder templates: `{{key}}` anywhere in a text (also split over several runs, as PowerPoint and
 * Google Slides often store it), `{{list:key}}` alone in a paragraph for one paragraph per item, and
 * `{{table:key}}` in a table row for one row per item. The text takes the formatting of the run the mark
 * starts in; list paragraphs and table rows are copies of the marked one.
 */
import { cellText, rowCells, tableRows } from "./shapes.mjs";
import { cloneAfter, firstChild, NS, paragraphsOf, removeElement, runsOf, runText, setParagraphText, setRunText, WRITTEN } from "./xml.mjs";
import { formatLike } from "./number-format.mjs";
import { REFERENCE_PATTERN } from "./values.mjs";

const WHOLE_MARK_PATTERN = /^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$/;
const TABLE_MARK_PATTERN = /\{\{\s*table:\s*([^{}]+?)\s*\}\}/;

/**
 * Fills the marks of one text body.
 *
 * @param textBody - Text body element
 * @param resolve - `(inner) => {text, items, missing}`: the value of a mark, `items` for lists (function)
 * @returns Whether anything was replaced (boolean)
 */
export function fillTextBody(textBody, resolve) {
  let changed = false;
  for (const paragraph of paragraphsOf(textBody)) {
    const text = runsOf(paragraph).map(runText).join("");
    if (!text.includes("{{")) continue;
    const whole = WHOLE_MARK_PATTERN.exec(text);
    if (whole) {
      const result = resolve(whole[1]);
      if (result.missing) continue;
      const lines = result.items ?? String(result.text).split("\n").filter((line) => line.trim() !== "");
      if (lines.length === 0 && result.items) {
        removeElement(paragraph);
      } else {
        writeLines(paragraph, lines.length > 0 ? lines : [""]);
      }
      changed = true;
      continue;
    }
    changed = replaceInline(paragraph, resolve) || changed;
  }
  return changed;
}

function writeLines(paragraph, lines) {
  let current = paragraph;
  lines.forEach((line, index) => {
    if (index > 0) current = cloneAfter(current);
    setParagraphText(current, line);
  });
}

function replaceInline(paragraph, resolve) {
  const runs = runsOf(paragraph);
  const texts = runs.map(runText);
  const starts = [];
  let offset = 0;
  for (const text of texts) {
    starts.push(offset);
    offset += text.length;
  }
  const runAt = (position) => {
    let index = 0;
    while (index + 1 < runs.length && starts[index + 1] <= position) index += 1;
    return index;
  };
  const matches = [...texts.join("").matchAll(REFERENCE_PATTERN)].reverse();
  let changed = false;
  for (const match of matches) {
    const result = resolve(match[1]);
    if (result.missing) continue;
    const value = String(result.text).replace(/\s*\n\s*/g, " ");
    const first = runAt(match.index);
    const last = runAt(match.index + match[0].length - 1);
    const head = texts[first].slice(0, match.index - starts[first]);
    const tail = texts[last].slice(match.index + match[0].length - starts[last]);
    if (first === last) {
      texts[first] = head + value + tail;
    } else {
      texts[first] = head + value;
      for (let index = first + 1; index < last; index += 1) texts[index] = "";
      texts[last] = tail;
    }
    changed = true;
  }
  runs.forEach((run, index) => {
    if (texts[index] === runText(run)) return;
    if (texts[index] === "") removeElement(run);
    else setRunText(run, texts[index]);
  });
  return changed;
}

/**
 * Expands `{{table:key}}` rows of a table: the marked row is copied once per item (an item is a list of
 * cells), numbers take the format of the marked row's cell texts ("$1,234", "12.5%"), and the marked row
 * is removed. An empty list leaves no row.
 *
 * @param table - `a:tbl` element
 * @param resolve - `(path) => {rows, missing}` (function)
 * @param paint - `(cell, value) => void`, called for every cell written with its value, to colour it (function, optional)
 * @returns Number of rows written, or null when the table has no mark (number | null)
 */
export function fillTableMarks(table, resolve, paint = () => {}) {
  let written = null;
  for (const row of tableRows(table)) {
    const cells = rowCells(row);
    const markCell = cells.findIndex((cell) => TABLE_MARK_PATTERN.test(cellText(cell)));
    if (markCell === -1) continue;
    const path = TABLE_MARK_PATTERN.exec(cellText(cells[markCell]))[1];
    const result = resolve(path);
    if (result.missing) continue;
    const examples = cells.map((cell) => cellText(cell).replace(TABLE_MARK_PATTERN, "").trim());
    let previous = row;
    const copies = [];
    for (const item of result.rows) {
      // A copy of the marked row, not of the previous copy: a fill one item's data gave stays with that item.
      const copy = row.cloneNode(true);
      previous.parentNode.insertBefore(copy, previous.nextSibling);
      rowCells(copy).forEach((cell, index) => {
        setCellText(cell, index < item.length ? formatLike(item[index], examples[index], "") : "");
        if (index < item.length) paint(cell, item[index]);
      });
      copies.push(copy);
      previous = copy;
    }
    keepMergesInStep(table, row, copies);
    growFrame(table, row, result.rows.length - 1);
    removeElement(row);
    written = (written ?? 0) + result.rows.length;
  }
  return written;
}

/** Sets the text of a table cell: its first paragraph keeps its formatting, the others are removed. */
export function setCellText(cell, text) {
  const textBody = firstChild(cell, NS.a, "txBody");
  if (!textBody) return;
  const paragraphs = paragraphsOf(textBody);
  WRITTEN.add(cell);
  setParagraphText(paragraphs[0], text);
  paragraphs.slice(1).forEach(removeElement);
}

/**
 * Keeps vertical merges in step when the marked row becomes `copies` (none, one or more): a merge from a
 * row above that covers the marked row grows or shrinks by the rows added or removed; a merge that starts
 * in the marked row spans all its copies, or starts in the next row when there is no copy.
 */
function keepMergesInStep(table, row, copies) {
  const rows = tableRows(table);
  const index = rows.indexOf(row);
  const added = copies.length - 1;
  rows.slice(0, index).forEach((above, aboveIndex) => {
    for (const cell of rowCells(above)) {
      const span = rowSpan(cell);
      if (span > 1 && aboveIndex + span > index) setRowSpan(cell, span + added);
    }
  });
  rowCells(row).forEach((cell, column) => {
    const span = rowSpan(cell);
    if (span <= 1) return;
    if (copies.length === 0) {
      const below = rows[index + 1] ? rowCells(rows[index + 1])[column] : undefined;
      if (below) {
        below.removeAttribute("vMerge");
        setRowSpan(below, span - 1);
      }
      return;
    }
    copies.forEach((copy, copyIndex) => {
      const copyCell = rowCells(copy)[column];
      if (copyIndex === 0) {
        setRowSpan(copyCell, span + added);
      } else {
        copyCell.removeAttribute("rowSpan");
        copyCell.setAttribute("vMerge", "1");
      }
    });
  });
}

function rowSpan(cell) {
  return Number(cell.getAttribute("rowSpan") || 1);
}

function setRowSpan(cell, span) {
  if (span > 1) cell.setAttribute("rowSpan", String(span));
  else cell.removeAttribute("rowSpan");
}

// Keeps the table frame's height in step with its rows (PowerPoint lays the table out from the rows).
function growFrame(table, row, addedRows) {
  const height = Number(row.getAttribute("h") || 0);
  const frame = table.parentNode?.parentNode?.parentNode;
  const extent = firstChild(firstChild(frame, NS.p, "xfrm"), NS.a, "ext");
  if (!extent || !height) return;
  extent.setAttribute("cy", String(Math.max(0, Number(extent.getAttribute("cy") || 0) + height * addedRows)));
}

/** Whether a text holds a `{{...}}` mark. */
export function hasMarks(text) {
  return /\{\{[^{}]+\}\}/.test(text);
}

