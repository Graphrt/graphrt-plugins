/**
 * Reads a deck with a template map: the inverse of fill with the same map. Wherever fill would write a
 * value from a lone `{{path}}` reference, the deck's current text is read and put at that path (relative
 * to the item for `for_each` rules), so the result has the shape of the values fill takes. Nothing is
 * written.
 *
 * Writes whose text is not a lone reference, `expect`, `checks`, `flag_if_changed` and the layout keys say
 * nothing about where a value sits, so read skips them. A slide, box, paragraph or table row the map names
 * but the deck lacks is left out of the values and flagged, with the same codes and `required` rules as fill.
 */
import { PptxPackage } from "./pptx-package.mjs";
import { findShapes, listShapes, rowCells } from "./shapes.mjs";
import { describe, describeParagraph, findParagraph, findTableRow, matchSlides, sectionBoundaries } from "./map-targets.mjs";
import { createScope, isTruthy, lookup, loneReference, render, setPath } from "./values.mjs";
import { findSection, firstChild, labelPattern, NS, paragraphsOf, paragraphText } from "./xml.mjs";

/**
 * Reads a deck.
 *
 * @param input - `{bytes, map, values}`: the deck (Buffer), a checked template map, the values that choose
 *   slides and items (object)
 * @returns `{values, flags, slides}`: the given values with the read texts added, flags (`code`,
 *   `severity`, `slide`, `message`) and the slide count (object)
 */
export function readDeck({ bytes, map, values }) {
  return new DeckReader(new PptxPackage(bytes), map, values ?? {}).run();
}

class DeckReader {
  constructor(deck, map, values) {
    this.deck = deck;
    this.map = map;
    this.root = createScope(values, null, "");
    this.output = structuredClone(values);
    this.flags = [];
  }

  run() {
    this.slides = this.deck.slides();
    for (const rule of this.map.slides) {
      if (readsAnything(rule)) this.readRule(rule);
    }
    const numberOf = new Map(this.slides.map((slide, index) => [slide.partName, index + 1]));
    const flags = this.flags.map(({ slide, ...flag }) => ({ ...flag, slide: slide ? numberOf.get(slide) ?? 0 : 0 }));
    return { values: this.output, flags, slides: this.slides.length };
  }

  flag(code, severity, slide, message) {
    this.flags.push({ code, severity, slide: slide?.partName ?? null, message });
  }

  // ---------------------------------------------------------------- slides

  readRule(rule) {
    if (!rule.forEach) {
      this.readMatchedSlide(rule, this.root, this.output, rule.name);
      return;
    }
    const { value: items, found } = lookup(this.root, rule.forEach);
    const { value: outputItems } = lookup(createScope(this.output), rule.forEach);
    if (!found || !Array.isArray(items)) {
      this.flag("value_missing", "warn", null, `${rule.name}: \`${rule.forEach}\` is not a list in the values; its slides were not read`);
      return;
    }
    items.forEach((item, index) => {
      const scope = createScope(item, this.root, "");
      scope.label = rule.label ? render(rule.label, scope).text : `${rule.forEach}[${index + 1}]`;
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        this.flag("value_invalid", "warn", null, `${scope.label}: the items of \`${rule.forEach}\` must be mappings to hold the texts read; this one was not read`);
        return;
      }
      // `when` decides only when the values hold what it names; otherwise the slide may be there or not.
      const when = rule.when === undefined ? null : render(rule.when, scope);
      if (when && when.missing.length === 0 && !isTruthy(rule.when, scope)) return;
      this.readMatchedSlide(rule, scope, outputItems[index], scope.label, when === null);
    });
  }

  // A filled deck has one slide per item, so a `duplicate` rule (in a `group` or not) is matched like any
  // `for_each` rule: with the item's values in its `match`.
  readMatchedSlide(rule, scope, target, where, expected = true) {
    const slide = matchSlides(this.slides, rule.match, scope)[0];
    if (!slide) {
      if (expected && isTruthy(rule.required, scope)) this.flag("slide_missing", "error", null, `${where}: no slide matches ${describe(rule.match, scope)}`);
      return;
    }
    const reader = { slide, scope, target, where };
    for (const spec of rule.tables) this.readTable(spec, reader);
    for (const spec of rule.shapes) this.readShape(spec, reader);
  }

  put(reader, path, text) {
    if (!setPath(reader.target, path, text)) {
      this.flag("value_invalid", "warn", reader.slide, `${reader.where}: the text read for \`${path}\` cannot be placed at that path in the values`);
    }
  }

  // ---------------------------------------------------------------- boxes

  readShape(spec, reader) {
    const textPath = loneReference(spec.text);
    const replacePath = loneReference(spec.replace?.with);
    const items = spec.paragraphs.map((item) => ({ item, path: loneReference(item.text) })).filter(({ path }) => path !== null);
    if (textPath === null && replacePath === null && items.length === 0) return;
    const { slide, scope, where } = reader;
    const shape = findShapes(listShapes(slide.document), spec.find, scope)[0];
    if (!shape) {
      if (isTruthy(spec.required, scope)) this.flag("shape_missing", "warn", slide, `${where}: no box matches ${describe(spec.find, scope)}`);
      return;
    }
    if (replacePath !== null) {
      const match = firstMatch(shape.textBody, new RegExp(spec.replace.pattern));
      if (match !== null) this.put(reader, replacePath, match);
    }
    if (textPath !== null) this.put(reader, textPath, paragraphsOf(shape.textBody).map(readableText).join("\n").trim());
    const boundaries = sectionBoundaries(spec, scope);
    for (const { item, path } of items) {
      const text = readParagraph(shape.textBody, item, scope, boundaries);
      if (text !== null) {
        this.put(reader, path, text);
      } else if (isTruthy(item.required, scope)) {
        this.flag("paragraph_missing", "warn", slide, `${where}: the box has no ${describeParagraph(item, scope)} paragraph; its value was not read`);
      }
    }
  }

  // ---------------------------------------------------------------- tables

  readTable(spec, reader) {
    const entries = spec.rows.map((entry) => ({ entry, path: loneReference(entry.values) })).filter(({ path }) => path !== null);
    if (entries.length === 0) return;
    const { slide, scope, where } = reader;
    const shape = findShapes(listShapes(slide.document), spec.find, scope, "table")[0];
    if (!shape) {
      if (isTruthy(spec.required, scope)) this.flag("table_missing", "warn", slide, `${where}: no table matches ${describe(spec.find, scope)}`);
      return;
    }
    for (const { entry, path } of entries) {
      const label = render(entry.label, scope).text.trim();
      const row = findTableRow(shape.table, spec.labelColumn, label);
      if (!row) {
        if (isTruthy(entry.required, scope)) this.flag("table_row_missing", "warn", slide, `${where}: the table has no row "${label}"; its values were not read`);
        continue;
      }
      this.put(reader, path, rowCells(row).slice(spec.firstColumn - 1).map(readableCellText));
    }
  }
}

/** Whether a rule has anything to read: a lone `{{path}}` reference in a box's or a table row's write. */
function readsAnything(rule) {
  const shapeReads = rule.shapes.some((spec) => loneReference(spec.text) !== null
    || loneReference(spec.replace?.with) !== null
    || spec.paragraphs.some((item) => loneReference(item.text) !== null));
  return shapeReads || rule.tables.some((spec) => spec.rows.some((entry) => loneReference(entry.values) !== null));
}

/**
 * The text fill would replace for one paragraph item: the whole paragraph (`index`, `starts_with`), the
 * text after the label (`after`), or the section's text (`section`).
 *
 * @returns The text, trimmed, or null when the box has no such paragraph (string | null)
 */
function readParagraph(textBody, item, scope, boundaries) {
  if (item.section !== undefined) {
    const section = findSection(textBody, labelPattern(render(item.section, scope).text), boundaries);
    if (!section) return null;
    const inline = afterLabel(readableText(section.header), labelPattern(render(item.section, scope).text)).replace(/^\s*:/, "");
    return [inline, ...section.body.map(readableText)].join("\n").trim();
  }
  const target = findParagraph(textBody, item, scope);
  if (!target) return null;
  const text = readableText(target.paragraph);
  return (target.pattern ? afterLabel(text, target.pattern) : text).trim();
}

function afterLabel(text, pattern) {
  const match = pattern.exec(text);
  return match ? text.slice(match.index + match[0].length) : text;
}

/** First match of a pattern in a box, paragraph by paragraph (as fill replaces it), or null. */
function firstMatch(textBody, pattern) {
  for (const paragraph of paragraphsOf(textBody)) {
    const match = pattern.exec(readableText(paragraph));
    if (match) return match[0];
  }
  return null;
}

/** Text of a paragraph with its runs joined and a line break as "\n". */
function readableText(paragraph) {
  return paragraphText(paragraph).replace(/\v/g, "\n");
}

/** Text of a table cell: its paragraphs (and line breaks) joined with a space, trimmed. */
function readableCellText(cell) {
  const textBody = firstChild(cell, NS.a, "txBody");
  if (!textBody) return "";
  return paragraphsOf(textBody).map((paragraph) => paragraphText(paragraph).replace(/\v/g, " ")).join(" ").trim();
}
