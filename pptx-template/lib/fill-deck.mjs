/**
 * Fills a .pptx template with values: first what the template map says (for templates without marks),
 * then every `{{...}}` mark. Returns the new deck and what a person should check before sending it:
 *
 * - text much longer than the text it replaces (it may overflow its box), or much shorter where the map asks,
 * - "[QC] " before every field whose path is in the `errors` list of the values, and a flag for every such
 *   path that has no place on the deck,
 * - slides, boxes, paragraphs, table rows and values that were not found,
 * - every table cell that differs from the template.
 *
 * Table cells get a fill colour where the data gives one (`{"value": ..., "fill": "#63BE7B"}`) or a colour rule
 * of the map says so (a scale over the cells' numbers), after every text is written.
 */
import { PptxPackage } from "./pptx-package.mjs";
import { countStacked, findShapes, listShapes, rowCells, shapeText, tableRows, tableTexts, cellText } from "./shapes.mjs";
import { describe, describeParagraph, findParagraph, findTableRow, matchSlides, sectionBoundaries } from "./map-targets.mjs";
import { fillTableMarks, fillTextBody, setCellText } from "./placeholders.mjs";
import { formatLike } from "./number-format.mjs";
import { colorTable, parseColor, setCellFill } from "./cell-colors.mjs";
import { createScope, isTruthy, lookup, parseReference, render, toText } from "./values.mjs";
import { DEFAULT_QC_PREFIX } from "./template-map.mjs";
import { excerpt, staleKind } from "./stale-text.mjs";
import {
  bodyText, childElements, cloneAfter, fillSection, firstChild, labelPattern, NS, paragraphsOf, paragraphText,
  removeElement, setBodyText, setParagraphText, setTextAfterLabel, WRITTEN,
} from "./xml.mjs";

const OVERFLOW_RATIO = 1.25;
const OVERFLOW_MIN_EXTRA_CHARS = 80;
const UNDERFILL_RATIO = 0.6;
const MAX_TABLE_CHANGES = 500;
const EMU_PER_POINT = 12700;
const MAX_UNCHANGED_FLAGS = 40;

/**
 * Fills a deck.
 *
 * @param input - `{bytes, map, values, reportUnchanged}`: the template (Buffer), a checked template map or null, the values (object), whether to flag the texts left as the template has them that name its period or figures (boolean)
 * @returns `{bytes, slides, flags, tableCells, tableCellsChanged, tableChanges}` (object)
 */
export function fillDeck({ bytes, map, values, reportUnchanged }) {
  const filler = new DeckFiller(new PptxPackage(bytes), map ?? { qcPrefix: DEFAULT_QC_PREFIX, slides: [] }, values ?? {}, Boolean(reportUnchanged));
  return filler.run();
}

class DeckFiller {
  constructor(deck, map, values, reportUnchanged = false) {
    this.deck = deck;
    this.reportUnchanged = reportUnchanged;
    this.map = map;
    this.root = createScope(values, null, "");
    this.scopes = [this.root];
    this.flags = [];
    this.touched = new Map();
    this.marked = new Set();
    this.used = new Map();
    this.slideScopes = new Map();
    this.templateTables = new Map();
    this.itemScopes = new Map();
    this.colorRules = [];
    this.dataFills = new Set();
  }

  run() {
    const before = this.reportUnchanged ? this.snapshotTexts() : null;
    for (const slide of this.deck.slides()) this.templateTables.set(slide.partName, this.tablesOf(slide));
    for (const rules of ruleUnits(this.map.slides)) this.applyRules(rules);
    for (const slide of this.deck.slides()) this.fillMarks(slide, this.slideScopes.get(slide.partName) ?? this.root);
    this.applyColorRules();
    this.checkLengths();
    this.flagUnplaced();
    if (before) this.flagUnchanged(before);
    const slides = this.deck.slides();
    const numberOf = new Map(slides.map((slide, index) => [slide.partName, index + 1]));
    const flags = this.flags.map(({ slide, ...flag }) => ({ ...flag, slide: slide ? numberOf.get(slide) ?? 0 : 0 }));
    const { cells, changes, total } = this.compareTables(slides, numberOf);
    return { bytes: this.deck.toBuffer(), slides: slides.length, flags, tableCells: cells, tableCellsChanged: total, tableChanges: changes };
  }

  // ---------------------------------------------------------------- unchanged texts

  // The paragraphs of every box and the cells of every table of the template, by element.
  snapshotTexts() {
    const texts = new Map();
    for (const slide of this.deck.slides()) {
      for (const shape of listShapes(slide.document)) {
        if (shape.textBody) for (const paragraph of paragraphsOf(shape.textBody)) texts.set(paragraph, paragraphText(paragraph));
        if (shape.table) for (const row of tableRows(shape.table)) for (const cell of rowCells(row)) texts.set(cell, cellText(cell));
      }
    }
    return texts;
  }

  // A text still the template's (same element, same text) that names a month, a year or figures is
  // last month's: flagged, at most MAX_UNCHANGED_FLAGS of them and then one line with the rest.
  flagUnchanged(before) {
    let found = 0;
    for (const slide of this.deck.slides()) {
      const current = [];
      for (const shape of listShapes(slide.document)) {
        if (shape.textBody) for (const paragraph of paragraphsOf(shape.textBody)) current.push([paragraph, paragraphText(paragraph), shape.name]);
        if (shape.table) for (const row of tableRows(shape.table)) for (const cell of rowCells(row)) current.push([cell, cellText(cell), shape.name]);
      }
      for (const [element, text, where] of current) {
        if (before.get(element) !== text) continue;
        // The fill wrote it, and the value is the same as last month's: it is this month's.
        if (WRITTEN.has(element)) continue;
        const kind = staleKind(text);
        if (!kind) continue;
        found += 1;
        if (found <= MAX_UNCHANGED_FLAGS) {
          this.flag("unchanged_text", "warn", slide, `"${excerpt(text)}" in "${where}" is still the template's text and names ${kind === "period" ? "a month or a year" : "figures"} of the month it was made for.`);
        }
      }
    }
    if (found > MAX_UNCHANGED_FLAGS) this.flag("unchanged_text", "warn", null, `${found - MAX_UNCHANGED_FLAGS} more texts are still the template's and name a month, a year or figures.`);
  }

  flag(code, severity, slide, message) {
    this.flags.push({ code, severity, slide: slide?.partName ?? null, message });
  }

  // ---------------------------------------------------------------- slides

  // One rule, or the rules of a `group`, which are copied together per item.
  applyRules(rules) {
    const [rule] = rules;
    if (!rule.forEach) {
      const slides = this.matchSlides(rule.match, this.root);
      if (slides.length === 0 && isTruthy(rule.required, this.root)) this.flag("slide_missing", "error", null, `${rule.name}: no slide matches ${describe(rule.match)}`);
      for (const slide of slides) this.applyToSlide(rule, slide, this.root);
      return;
    }
    const { value: items, found } = lookup(this.root, rule.forEach);
    if (!found || !Array.isArray(items)) {
      this.flag("value_missing", "warn", null, `${rule.name}: \`${rule.forEach}\` is not a list in the values; its slides keep the template text`);
      return;
    }
    const scopes = items.map((item, index) => this.itemScope(item, rule, index));
    if (rule.duplicate) {
      this.duplicateForItems(rules, scopes);
      return;
    }
    for (const scope of scopes) {
      if (!isTruthy(rule.when, scope)) continue;
      const slides = this.matchSlides(rule.match, scope);
      if (slides.length === 0 && isTruthy(rule.required, scope)) this.flag("slide_missing", "error", null, `${scope.label}: no slide matches ${describe(rule.match, scope)}`);
      for (const slide of slides) this.applyToSlide(rule, slide, scope);
    }
  }

  // One scope per item, shared by every rule that lists it, so its `errors` are checked once.
  itemScope(item, rule, index) {
    const key = item !== null && typeof item === "object" ? item : `${rule.forEach}[${index}]`;
    if (!this.itemScopes.has(key)) {
      const scope = createScope(item, this.root, "");
      scope.label = rule.label ? render(rule.label, scope).text : `${rule.forEach}[${index + 1}]`;
      this.scopes.push(scope);
      this.itemScopes.set(key, scope);
    }
    return this.itemScopes.get(key);
  }

  /**
   * Copies the template slides of the rules once per item, item by item: every item gets its slides (those
   * whose `when` holds for it) next to each other, in the templates' order, where the first template slide
   * was. The first item that has a slide fills the template slide itself; a template slide no item has is
   * removed.
   */
  duplicateForItems(rules, scopes) {
    // A template slide is found by the match's literal text: its marks belong to the items.
    const templates = [];
    for (const rule of rules) {
      const template = this.matchSlides(rule.match, createScope({}))[0];
      if (template) templates.push({ rule, template });
      else this.flag("slide_missing", "error", null, `${rule.name}: no slide matches ${describe(rule.match)}`);
    }
    if (templates.length === 0) return;
    if (scopes.length === 0) {
      for (const { rule, template } of templates) this.flag("no_items", "warn", template, `${rule.name}: \`${rule.forEach}\` is empty; the template slide is kept as it is`);
      return;
    }
    const order = this.deck.slides().map((slide) => slide.partName);
    templates.sort((a, b) => order.indexOf(a.template.partName) - order.indexOf(b.template.partName));
    const first = order.indexOf(templates[0].template.partName);
    let previous = first > 0 ? this.deck.slides()[first - 1] : null;
    const used = new Set();
    const placed = [];
    for (const scope of scopes) {
      for (const { rule, template } of templates) {
        if (!isTruthy(rule.when, scope)) continue;
        let slide = template;
        if (used.has(template)) {
          const copy = this.deck.duplicateSlide(template, template);
          slide = copy.slide;
          this.templateTables.set(slide.partName, this.templateTables.get(template.partName));
          if (copy.sharedParts > 0) this.flag("copy_shares_parts", "info", slide, `${scope.label}: the copied slide shares ${copy.sharedParts} chart(s) or embedded object(s) with the template slide; changing one changes all`);
        }
        used.add(template);
        this.deck.moveSlide(slide, previous);
        previous = slide;
        placed.push({ rule, slide, scope });
      }
    }
    for (const { rule, template } of templates) {
      if (used.has(template)) continue;
      this.deck.removeSlide(template);
      this.templateTables.delete(template.partName);
      this.flag("slide_removed", "info", null, `${rule.name}: no item of \`${rule.forEach}\` has this slide (\`when\`); the template slide was removed`);
    }
    for (const { rule, slide, scope } of placed) this.applyToSlide(rule, slide, scope);
  }

  matchSlides(match, scope) {
    return matchSlides(this.deck.slides(), match, scope);
  }

  applyToSlide(rule, slide, scope) {
    if (!this.slideScopes.has(slide.partName)) this.slideScopes.set(slide.partName, scope);
    const where = scope.label || rule.name;
    for (const spec of rule.tables) this.fillTables(spec, slide, scope, where);
    for (const spec of rule.shapes) this.fillShapes(spec, slide, scope, where);
    for (const check of rule.checks) this.runCheck(check, slide, scope);
  }

  // ---------------------------------------------------------------- values and [QC]

  /** Renders a text; returns null (and flags it unless optional) when a reference has no value. */
  value(template, scope, slide, where, optional) {
    const result = render(template, scope);
    if (result.missing.length > 0) {
      if (!optional) this.flag("value_missing", "warn", slide, `${where}: no value for ${result.missing.map((path) => `\`${path}\``).join(", ")}; the template text is kept`);
      return null;
    }
    const failed = result.references.filter((reference) => errorsOf(reference.scope).includes(reference.path));
    for (const reference of failed) this.markFailed(reference, slide);
    return { text: failed.length > 0 ? this.map.qcPrefix + result.text : result.text, value: result.value };
  }

  markFailed(reference, slide) {
    if (!this.used.has(reference.scope)) this.used.set(reference.scope, new Set());
    this.used.get(reference.scope).add(reference.path);
    const key = `${this.scopes.indexOf(reference.scope)}:${reference.path}`;
    if (this.marked.has(key)) return;
    this.marked.add(key);
    const owner = reference.scope.label ? `${reference.scope.label} ` : "";
    this.flag("field_failed_check", "error", slide, `${owner}${reference.path} failed a check. Marked ${this.map.qcPrefix.trim()} on the slide.`);
  }

  flagUnplaced() {
    for (const scope of this.scopes) {
      const used = this.used.get(scope) ?? new Set();
      for (const path of errorsOf(scope)) {
        if (used.has(path)) continue;
        const owner = scope.label ? `${scope.label} ` : "";
        this.flag("qc_flag_unplaced", "error", null, `${owner}${path}: failed a check but has no place on the deck to mark ${this.map.qcPrefix.trim()}. Check it before sending the deck.`);
      }
    }
  }

  touch(shape, slide, where) {
    if (!this.touched.has(shape.element)) this.touched.set(shape.element, { shape, slide, where, before: shapeText(shape), underfill: false });
    return this.touched.get(shape.element);
  }

  // ---------------------------------------------------------------- boxes

  fillShapes(spec, slide, scope, where) {
    let shapes = findShapes(listShapes(slide.document), spec.find, scope);
    if (shapes.length === 0) {
      if (isTruthy(spec.required, scope)) this.flag("shape_missing", "warn", slide, `${where}: no box matches ${describe(spec.find, scope)}`);
      return;
    }
    if (spec.variant !== undefined) shapes = this.keepVariant(spec, shapes, slide, scope, where);
    for (const shape of shapes) {
      if (!shape.textBody) continue;
      const record = this.touch(shape, slide, where);
      if (spec.underfill) record.underfill = true;
      this.applyLayout(spec, shape.textBody);
      if (spec.replace) this.replaceInShape(spec, shape, slide, scope, where);
      if (spec.text !== undefined) this.setShapeText(spec, shape, slide, scope, where);
      const boundaries = sectionBoundaries(spec, scope);
      for (const item of spec.paragraphs) this.fillParagraph(item, shape, slide, scope, where, boundaries);
    }
  }

  // Of variants stacked in the template (a flag per store), keeps the one whose alt text is the variant's.
  keepVariant(spec, shapes, slide, scope, where) {
    const wanted = render(spec.variant, scope).text.trim();
    const kept = shapes.filter((shape) => shape.altText.trim() === wanted);
    if (kept.length === 0) {
      this.flag("shape_missing", "warn", slide, `${where}: no box of ${describe(spec.find, scope)} has the alt text "${wanted}"; all are kept`);
      return shapes;
    }
    for (const shape of shapes) if (!kept.includes(shape)) removeElement(shape.element);
    return kept;
  }

  applyLayout(spec, textBody) {
    const bodyProperties = firstChild(textBody, NS.a, "bodyPr");
    if (spec.anchor && bodyProperties) bodyProperties.setAttribute("anchor", spec.anchor);
    if (spec.insetTop !== undefined && bodyProperties) bodyProperties.setAttribute("tIns", String(spec.insetTop));
    if (spec.space_before !== undefined) setSpaceBefore(paragraphsOf(textBody)[0], spec.space_before);
  }

  replaceInShape(spec, shape, slide, scope, where) {
    const replacement = this.value(spec.replace.with, scope, slide, where, spec.optional);
    if (!replacement) return;
    const pattern = new RegExp(spec.replace.pattern);
    for (const paragraph of paragraphsOf(shape.textBody)) {
      const text = paragraphText(paragraph);
      if (pattern.test(text)) setParagraphText(paragraph, text.replace(pattern, () => replacement.text));
    }
  }

  setShapeText(spec, shape, slide, scope, where) {
    const result = this.value(spec.text, scope, slide, where, spec.optional);
    if (!result) return;
    const before = bodyText(shape.textBody).trim();
    setBodyText(shape.textBody, result.text);
    if (spec.flag_if_changed && before !== result.text.trim()) {
      const messageScope = createScope({ old: before, new: result.text.trim() }, scope);
      this.flag("text_changed", "warn", slide, `${where}: ${render(spec.flag_if_changed, messageScope).text}`);
    }
  }

  fillParagraph(item, shape, slide, scope, where, boundaries) {
    const textBody = shape.textBody;
    const selector = describeParagraph(item, scope);
    const result = item.text === undefined ? null : this.value(item.text, scope, slide, `${where} ${selector}`, item.optional);
    if (item.text !== undefined && !result) return;
    let found;
    if (item.section !== undefined) {
      const lines = result.text.split("\n").filter((line) => line.trim() !== "");
      found = fillSection(textBody, labelPattern(render(item.section, scope).text), boundaries, lines.length > 0 ? lines : [""]);
    } else {
      const target = findParagraph(textBody, item, scope);
      found = Boolean(target);
      if (target && item.after !== undefined) {
        if (result) setTextAfterLabel(target.paragraph, target.pattern, result.text);
        if (item.expect) this.expect(item, target.paragraph, slide, scope, where);
      } else if (target) {
        if (item.expect) this.expect(item, target.paragraph, slide, scope, where);
        if (result) setParagraphLines(target.paragraph, result.text);
      }
    }
    if (!found && isTruthy(item.required, scope)) this.flag("paragraph_missing", "warn", slide, `${where}: the box has no ${selector} paragraph; ${result ? "its value was not placed" : "nothing was checked"}`);
  }

  expect(item, paragraph, slide, scope, where) {
    const text = paragraphText(paragraph);
    const absent = item.expect.map((expected) => render(expected, scope).text).filter((expected) => !text.includes(expected));
    if (absent.length === 0) return;
    const message = item.message ? render(item.message, scope).text : `the paragraph "${text.slice(0, 40)}" does not contain ${absent.map((value) => `"${value}"`).join(", ")}`;
    this.flag("text_mismatch", "warn", slide, `${where}: ${message}`);
  }

  // ---------------------------------------------------------------- tables

  fillTables(spec, slide, scope, where) {
    const tables = findShapes(listShapes(slide.document), spec.find, scope, "table");
    if (tables.length === 0) {
      if (isTruthy(spec.required, scope)) this.flag("table_missing", "warn", slide, `${where}: no table matches ${describe(spec.find, scope)}`);
      return;
    }
    if (spec.colors.length > 0) this.colorRules.push({ spec, slide, scope, where });
    for (const { table } of tables) {
      for (const entry of spec.rows) {
        const label = render(entry.label, scope).text.trim();
        const result = render(entry.values, scope);
        const required = isTruthy(entry.required, scope);
        const row = findTableRow(table, spec.labelColumn, label);
        if (result.missing.length > 0) {
          if (row && required) this.flag("value_missing", "warn", slide, `${where}: no value for ${result.missing.map((path) => `\`${path}\``).join(", ")} (table row "${label}"); the row keeps the template text`);
          continue;
        }
        if (!row) {
          if (required) this.flag("table_row_missing", "warn", slide, `${where}: the table has no row "${label}"; its values were not placed`);
          continue;
        }
        const values = Array.isArray(result.value) ? result.value : [result.value];
        const cells = rowCells(row);
        values.forEach((value, offset) => {
          const cell = cells[spec.firstColumn - 1 + offset];
          if (cell && value !== undefined) {
            setCellText(cell, formatLike(value, cellText(cell)));
            this.paintCell(cell, value, slide, where);
          }
        });
      }
    }
  }

  // ---------------------------------------------------------------- cell colours

  // A `{"value": ..., "fill": "#63BE7B"}` cell value colours its cell; the map's scales leave that cell alone.
  paintCell(cell, value, slide, where) {
    if (!isFormattedNumber(value) || value.fill === undefined || value.fill === null || value.fill === "") return;
    const color = parseColor(value.fill);
    if (!color) {
      this.flag("value_invalid", "warn", slide, `${where}: fill ${JSON.stringify(value.fill)} is not a colour such as "#63BE7B"; the cell keeps its fill`);
      return;
    }
    setCellFill(cell, color);
    this.dataFills.add(cell);
  }

  // The map's colour rules, once every text (also of {{table:}} rows) is written: the scales read the cells' numbers.
  applyColorRules() {
    const present = new Set(this.deck.slides().map((slide) => slide.partName));
    for (const { spec, slide, scope, where } of this.colorRules) {
      if (!present.has(slide.partName)) continue;
      const tables = findShapes(listShapes(slide.document), spec.find, scope, "table");
      if (tables.length === 0) {
        this.flag("table_missing", "warn", slide, `${where}: no table matches ${describe(spec.find, scope)} once filled; its colours were not set`);
        continue;
      }
      for (const { table } of tables) {
        const rows = tableRows(table).map(rowCells);
        for (const rule of spec.colors) colorTable(rows, rule, cellText, this.dataFills);
      }
    }
  }

  // ---------------------------------------------------------------- checks

  runCheck(check, slide, scope) {
    const matches = findShapes(listShapes(slide.document), check.find, scope);
    const count = check.stacked ? countStacked(matches) : matches.length;
    if (count === 0) return;
    const messageScope = createScope({ count, texts: matches.map((shape) => shapeText(shape).trim()).join(", ") }, scope);
    this.flag(check.code, check.severity, slide, `${scope.label ? `${scope.label}: ` : ""}${render(check.message, messageScope).text}`);
  }

  checkLengths() {
    for (const { shape, slide, where, before, underfill, marks } of this.touched.values()) {
      const after = shapeText(shape);
      if (marks) {
        // A mark says nothing about how much text fits: compare with what the box can hold.
        const capacity = estimateCapacity(shape);
        if (capacity !== null && after.length > capacity) {
          this.flag("text_overflow_risk", "warn", slide, `${where}: box "${shape.name}" has ${after.length} characters; about ${capacity} fit at its size and font. Check that it still fits.`);
        }
      } else if (after.length > OVERFLOW_RATIO * before.length && after.length - before.length > OVERFLOW_MIN_EXTRA_CHARS) {
        this.flag("text_overflow_risk", "warn", slide, `${where}: box "${shape.name}" has ${after.length} characters vs ${before.length} in the template. Check that it still fits.`);
      }
      if (underfill && after.length < UNDERFILL_RATIO * before.length) {
        this.flag("text_underfill", "info", slide, `${where}: box "${shape.name}" has ${after.length} characters vs ${before.length} in the template; part of the box stays empty.`);
      }
    }
  }

  // ---------------------------------------------------------------- marks

  fillMarks(slide, scope) {
    const where = scope.label || `slide ${this.deck.slides().findIndex((candidate) => candidate.partName === slide.partName) + 1}`;
    for (const shape of listShapes(slide.document)) {
      if (shape.table) {
        fillTableMarks(shape.table, (path) => this.resolveTable(path, scope, slide, where), (cell, value) => this.paintCell(cell, value, slide, where));
        for (const row of tableRows(shape.table)) {
          for (const cell of rowCells(row)) {
            const textBody = firstChild(cell, NS.a, "txBody");
            if (!textBody || !bodyText(textBody).includes("{{")) continue;
            const written = [];
            fillTextBody(textBody, (inner) => {
              const result = this.resolveMark(inner, scope, slide, where);
              if (result.value !== undefined) written.push(result.value);
              return result;
            });
            for (const value of written) this.paintCell(cell, value, slide, where);
          }
        }
      } else if (shape.textBody && shapeText(shape).includes("{{")) {
        this.touch(shape, slide, where).marks = true;
        fillTextBody(shape.textBody, (inner) => this.resolveMark(inner, scope, slide, where));
      }
    }
  }

  resolveMark(inner, scope, slide, where) {
    const { kind, path } = parseReference(inner);
    if (kind === "table") return { missing: true };
    const result = this.value(`{{${path}}}`, scope, slide, where, false);
    if (!result) return { missing: true };
    if (kind === "list") {
      const items = Array.isArray(result.value) ? result.value.map(toText) : toText(result.value).split("\n").filter((line) => line.trim() !== "");
      if (items.length > 0 && result.text.startsWith(this.map.qcPrefix)) items[0] = this.map.qcPrefix + items[0];
      return { items };
    }
    if (isFormattedNumber(result.value)) {
      // `{"value": 0.142, "format": "0.00%"}` in a text: the number in its own format.
      const prefix = result.text.startsWith(this.map.qcPrefix) ? this.map.qcPrefix : "";
      return { text: prefix + formatLike(result.value, ""), value: result.value };
    }
    return { text: result.text };
  }

  resolveTable(path, scope, slide, where) {
    const result = this.value(`{{${path}}}`, scope, slide, where, false);
    if (!result) return { missing: true };
    if (!Array.isArray(result.value) || !result.value.every(Array.isArray)) {
      this.flag("value_invalid", "warn", slide, `${where}: \`${path}\` must be a list of rows (each a list of cells) for {{table:${path}}}`);
      return { missing: true };
    }
    return { rows: result.value };
  }

  // ---------------------------------------------------------------- tables vs template

  tablesOf(slide) {
    return listShapes(slide.document).filter((shape) => shape.table).map((shape) => tableTexts(shape.table));
  }

  compareTables(slides, numberOf) {
    let cells = 0;
    const changes = [];
    let total = 0;
    for (const slide of slides) {
      const before = this.templateTables.get(slide.partName) ?? [];
      this.tablesOf(slide).forEach((table, tableIndex) => {
        table.forEach((row, rowIndex) => {
          cells += row.length;
          row.forEach((text, columnIndex) => {
            const template = before[tableIndex]?.[rowIndex]?.[columnIndex];
            if (template === undefined || template === text) return;
            total += 1;
            if (changes.length < MAX_TABLE_CHANGES) {
              changes.push({ slide: numberOf.get(slide.partName), table: tableIndex + 1, row: rowIndex + 1, column: columnIndex + 1, template, filled: text });
            }
          });
        });
      });
    }
    return { cells, changes, total };
  }
}

/**
 * About how many characters fit in a text box: an average character is half the font size wide and a line
 * 1.2 times the font size high (the first run's size, else 18 pt). Null when the box has no size.
 */
function estimateCapacity(shape) {
  const extent = firstChild(firstChild(firstChild(shape.element, NS.p, "spPr"), NS.a, "xfrm"), NS.a, "ext");
  if (!extent) return null;
  const sizes = [...shape.textBody.getElementsByTagNameNS(NS.a, "rPr")].map((properties) => Number(properties.getAttribute("sz"))).filter((size) => size > 0);
  const points = (sizes[0] ?? 1800) / 100;
  const widthPoints = Number(extent.getAttribute("cx")) / EMU_PER_POINT;
  const heightPoints = Number(extent.getAttribute("cy")) / EMU_PER_POINT;
  const perLine = Math.floor(widthPoints / (points * 0.5));
  const lines = Math.max(1, Math.floor(heightPoints / (points * 1.2)));
  return perLine > 0 ? perLine * lines : null;
}

/** The map's rules in order, a `group` as one unit at the place of its first rule. */
function ruleUnits(rules) {
  const units = [];
  const groups = new Map();
  for (const rule of rules) {
    if (rule.group === null || rule.group === undefined) {
      units.push([rule]);
    } else if (groups.has(rule.group)) {
      groups.get(rule.group).push(rule);
    } else {
      const unit = [rule];
      groups.set(rule.group, unit);
      units.push(unit);
    }
  }
  return units;
}

function isFormattedNumber(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "value");
}

function errorsOf(scope) {
  const errors = scope?.values?.errors;
  return Array.isArray(errors) ? errors.filter((entry) => typeof entry === "string") : [];
}

function setParagraphLines(paragraph, text) {
  const lines = text.split("\n");
  setParagraphText(paragraph, lines[0]);
  let previous = paragraph;
  for (const line of lines.slice(1)) {
    previous = cloneAfter(previous);
    setParagraphText(previous, line);
  }
}

// `<a:spcBef><a:spcPts val="..."/></a:spcBef>` in the paragraph properties, in schema order.
function setSpaceBefore(paragraph, points) {
  if (!paragraph) return;
  const document = paragraph.ownerDocument;
  let properties = firstChild(paragraph, NS.a, "pPr");
  if (!properties) {
    properties = document.createElementNS(NS.a, "a:pPr");
    paragraph.insertBefore(properties, paragraph.firstChild);
  }
  for (const existing of childElements(properties, NS.a, "spcBef")) properties.removeChild(existing);
  const spacing = document.createElementNS(NS.a, "a:spcBef");
  const value = document.createElementNS(NS.a, "a:spcPts");
  value.setAttribute("val", String(Math.round(points * 100)));
  spacing.appendChild(value);
  const lineSpacing = firstChild(properties, NS.a, "lnSpc");
  properties.insertBefore(spacing, lineSpacing ? lineSpacing.nextSibling : properties.firstChild);
}
