/**
 * Where a template map points in a deck: the slides a rule matches, one paragraph of a box, the label
 * patterns of a box's sections and a table row by its label. `fill` writes there and `read` reads there,
 * so both find the same places with the same code.
 */
import { cellText, listShapes, rowCells, shapeText, tableRows } from "./shapes.mjs";
import { createScope, render } from "./values.mjs";
import { labelPattern, paragraphsOf, paragraphText } from "./xml.mjs";

/**
 * The slides a rule's `match` picks: every slide that meets all the conditions given.
 *
 * @param slides - From PptxPackage.slides(), in presentation order (object[])
 * @param match - `{index, title, contains, lacks, has_table}` (object)
 * @param scope - For references in the conditions (object)
 * @returns Matching slides (object[])
 */
export function matchSlides(slides, match, scope) {
  return slides.filter((slide, index) => {
    if (match.index !== undefined && match.index !== index + 1) return false;
    const shapes = listShapes(slide.document);
    const texts = shapes.filter((shape) => shape.textBody).map((shape) => shapeText(shape));
    if (match.title !== undefined && !texts.some((text) => text.trim() === render(match.title, scope).text)) return false;
    if (match.contains !== undefined && !texts.some((text) => text.includes(render(match.contains, scope).text))) return false;
    if (match.lacks !== undefined && texts.some((text) => text.includes(render(match.lacks, scope).text))) return false;
    if (match.has_table !== undefined && shapes.some((shape) => shape.table) !== match.has_table) return false;
    return true;
  });
}

/**
 * The label patterns of every `section` item of a box rule: where one section ends and the next begins.
 *
 * @param spec - A checked box rule (object)
 * @param scope - For references in the labels (object)
 * @returns Label patterns (RegExp[])
 */
export function sectionBoundaries(spec, scope) {
  return spec.paragraphs.filter((item) => item.section !== undefined).map((item) => labelPattern(render(item.section, scope).text));
}

/**
 * Finds the paragraph an `index`, `starts_with` or `after` item picks (`section` items use findSection).
 *
 * @param textBody - Text body element
 * @param item - A checked paragraph item (object)
 * @param scope - For references in the label (object)
 * @returns `{paragraph, pattern}`; `pattern` is the label pattern of an `after` item, else null; null when no paragraph matches (object | null)
 */
export function findParagraph(textBody, item, scope) {
  const paragraphs = paragraphsOf(textBody);
  if (item.after !== undefined) {
    const pattern = labelPattern(render(item.after, scope).text);
    const paragraph = paragraphs.find((candidate) => pattern.test(paragraphText(candidate)));
    return paragraph ? { paragraph, pattern } : null;
  }
  if (item.index !== undefined) {
    const paragraph = paragraphs[item.index - 1];
    return paragraph ? { paragraph, pattern: null } : null;
  }
  const prefix = render(item.starts_with, scope).text;
  const paragraph = paragraphs.find((candidate) => paragraphText(candidate).trimStart().startsWith(prefix));
  return paragraph ? { paragraph, pattern: null } : null;
}

/** How flags name a paragraph item: `paragraph 2`, or its label in quotes. */
export function describeParagraph(item, scope) {
  if (item.index !== undefined) return `paragraph ${item.index}`;
  const label = [item.section, item.after, item.starts_with].find((selector) => selector !== undefined);
  return `"${render(label, scope).text}"`;
}

/**
 * Finds a table row by the text of its label column (trimmed, exact).
 *
 * @param table - `a:tbl` element
 * @param labelColumn - Column number from 1 (number)
 * @param label - The row's label (string)
 * @returns The `a:tr` element, or undefined (Element | undefined)
 */
export function findTableRow(table, labelColumn, label) {
  return tableRows(table).find((candidate) => {
    const cell = rowCells(candidate)[labelColumn - 1];
    return cell !== undefined && cellText(cell).trim() === label;
  });
}

/** How flags name a selector: `title "Store Kemang", near (text "Summary")`. */
export function describe(selector, scope = createScope({})) {
  const parts = Object.entries(selector).map(([key, value]) => (key === "near" ? `near (${describe(value, scope)})` : `${key} ${JSON.stringify(typeof value === "string" ? render(value, scope).text : value)}`));
  return parts.join(", ");
}
