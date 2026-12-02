/**
 * The shapes of a slide and how a template map finds them: by their text (`text`, `starts_with`,
 * `contains`, `pattern`), by their alt text (`alt_pattern`, also for pictures) and by being the closest one
 * to another shape (`near`).
 */
import { bodyText, childElements, firstChild, NS } from "./xml.mjs";
import { render } from "./values.mjs";

// Boxes closer than this (EMU, about 0.05 inch) sit on the same spot.
const SAME_SPOT_EMU = 50000;

/**
 * Lists the shapes of a slide in z-order (back to front), group members included.
 *
 * @param slideDocument - Slide XML (Document)
 * @returns `[{element, textBody, table, name, altText, x, y}]`; `textBody` for shapes with text, `table` (`a:tbl`)
 *   for tables, `altText` the description (alt text) of the shape or picture (object[])
 */
export function listShapes(slideDocument) {
  const tree = firstChild(firstChild(slideDocument.documentElement, NS.p, "cSld"), NS.p, "spTree");
  const shapes = [];
  collect(tree, shapes);
  return shapes;
}

function collect(container, shapes) {
  for (const element of childElements(container, NS.p)) {
    if (element.localName === "grpSp") {
      collect(element, shapes);
      continue;
    }
    if (!["sp", "graphicFrame", "pic", "cxnSp"].includes(element.localName)) continue;
    const properties = firstChild(element, NS.p, element.localName === "graphicFrame" ? "xfrm" : "spPr");
    const transform = element.localName === "graphicFrame" ? properties : firstChild(properties, NS.a, "xfrm");
    const offset = firstChild(transform, NS.a, "off");
    const nonVisual = firstChild(childElements(element, NS.p).find((child) => child.localName.startsWith("nv")), NS.p, "cNvPr");
    shapes.push({
      element,
      textBody: element.localName === "sp" ? firstChild(element, NS.p, "txBody") : null,
      table: element.localName === "graphicFrame" ? findTable(element) : null,
      name: nonVisual?.getAttribute("name") ?? "",
      altText: nonVisual?.getAttribute("descr") ?? "",
      x: Number(offset?.getAttribute("x") ?? 0),
      y: Number(offset?.getAttribute("y") ?? 0),
    });
  }
}

function findTable(frame) {
  const data = firstChild(firstChild(frame, NS.a, "graphic"), NS.a, "graphicData");
  return firstChild(data, NS.a, "tbl");
}

/** Rows of a table as `a:tr` elements. */
export function tableRows(table) {
  return childElements(table, NS.a, "tr");
}

/** Cells (`a:tc`) of a table row. */
export function rowCells(row) {
  return childElements(row, NS.a, "tc");
}

/** Text of a table cell. */
export function cellText(cell) {
  const textBody = firstChild(cell, NS.a, "txBody");
  return textBody ? bodyText(textBody) : "";
}

/** Texts of a table, row by row. */
export function tableTexts(table) {
  return tableRows(table).map((row) => rowCells(row).map(cellText));
}

/** Text of a shape: its text body, or every cell of its table. */
export function shapeText(shape) {
  if (shape.textBody) return bodyText(shape.textBody);
  if (shape.table) return tableTexts(shape.table).map((row) => row.join(" ")).join("\n");
  return "";
}

/**
 * Finds the shapes a `find` describes. Without `near` every match is returned; with `near`, the match
 * closest to the first shape the `near` selector finds (of boxes stacked on one spot, the visible top one).
 *
 * @param shapes - From listShapes (object[])
 * @param find - `{text, starts_with, contains, pattern, alt_pattern, near}` (object)
 * @param scope - For references in the selector (object)
 * @param kind - "text" or "table" (string)
 * @returns Matching shapes (object[])
 */
export function findShapes(shapes, find, scope, kind = "text") {
  // With `alt_pattern` a box without text (a picture) can be found too.
  const kindMatches = (shape) => (kind === "table" ? shape.table : shape.textBody || find.alt_pattern !== undefined);
  const candidates = shapes.filter((shape) => kindMatches(shape) && matchesText(shapeText(shape), find, scope)
    && (find.alt_pattern === undefined || new RegExp(find.alt_pattern).test(shape.altText.trim())));
  if (!find.near) return candidates;
  const anchor = findShapes(shapes, find.near, scope, "text")[0];
  if (!anchor) return [];
  const nearest = closestTo(anchor, candidates.filter((shape) => shape !== anchor));
  return nearest ? [nearest] : [];
}

/** Whether a text matches a selector's text conditions (all of those given). */
export function matchesText(text, find, scope) {
  const trimmed = text.trim();
  const value = (setting) => render(setting, scope).text;
  if (find.text !== undefined && trimmed !== value(find.text)) return false;
  if (find.starts_with !== undefined && !trimmed.startsWith(value(find.starts_with))) return false;
  if (find.contains !== undefined && !text.includes(value(find.contains))) return false;
  if (find.pattern !== undefined && !new RegExp(find.pattern).test(trimmed)) return false;
  return true;
}

function closestTo(anchor, candidates) {
  if (candidates.length === 0) return null;
  const distance = (shape) => Math.abs(shape.x - anchor.x) + Math.abs(shape.y - anchor.y) / 4;
  const best = Math.min(...candidates.map(distance));
  const stacked = candidates.filter((shape) => distance(shape) - best < SAME_SPOT_EMU);
  return stacked[stacked.length - 1];
}

/** How many of the shapes sit almost exactly on top of another one (stale copies in a template). */
export function countStacked(shapes) {
  let count = 0;
  shapes.forEach((first, index) => {
    for (const second of shapes.slice(index + 1)) {
      if (Math.abs(first.x - second.x) < SAME_SPOT_EMU && Math.abs(first.y - second.y) < SAME_SPOT_EMU) count += 1;
    }
  });
  return count;
}
