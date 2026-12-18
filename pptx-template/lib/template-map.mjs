/**
 * Reads and checks a template map: the YAML or JSON file that says, for a template without `{{...}}`
 * marks, which slide and which box or table cell each value goes to. Unknown keys are errors, so a typo
 * fails before a deck is made. See TEMPLATE-MAP.md for the format.
 */
import { parse as parseYaml } from "yaml";
import { invalidInput } from "./errors.mjs";
import { parseColor } from "./cell-colors.mjs";

const ROOT_KEYS = ["version", "qc_prefix", "slides"];
const SLIDE_KEYS = ["name", "match", "for_each", "label", "duplicate", "group", "when", "required", "shapes", "tables", "checks"];
const MATCH_KEYS = ["index", "title", "contains", "lacks", "has_table"];
const FIND_KEYS = ["text", "starts_with", "contains", "pattern", "alt_pattern", "near"];
const SHAPE_KEYS = ["find", "variant", "text", "replace", "paragraphs", "anchor", "inset_top", "space_before", "underfill", "required", "optional", "flag_if_changed"];
const PARAGRAPH_KEYS = ["index", "starts_with", "after", "section", "text", "expect", "message", "required", "optional"];
const PARAGRAPH_SELECTORS = ["index", "starts_with", "after", "section"];
const TABLE_KEYS = ["find", "label_column", "first_column", "rows", "colors", "required"];
const ROW_KEYS = ["values", "required"];
const COLOR_KEYS = ["columns", "first_row", "last_row", "skip_rows", "scale", "min", "mid", "max", "per"];
const COLOR_PER = ["column", "table"];
const MAX_COLUMN = 1000;
const CHECK_KEYS = ["find", "stacked", "code", "severity", "message"];
const SEVERITIES = ["info", "warn", "error"];
const ANCHORS = { top: "t", middle: "ctr", bottom: "b" };
const EMU_PER_UNIT = { in: 914400, cm: 360000, pt: 12700 };
export const DEFAULT_QC_PREFIX = "[QC] ";

/**
 * Parses a template map from YAML or JSON text.
 *
 * @param text - File content (string)
 * @returns The checked map (object)
 * @throws PluginError kind `invalid_input` - When it does not parse or breaks the format
 */
export function parseTemplateMap(text) {
  let parsed;
  try {
    parsed = parseYaml(text);
  } catch (parseError) {
    throw invalidInput(`The template map is not valid YAML or JSON: ${parseError.message}`);
  }
  return checkTemplateMap(parsed);
}

/**
 * Checks a template map object and fills in defaults.
 *
 * @param map - The parsed map (object)
 * @returns `{qcPrefix, slides}` with normalised entries (object)
 * @throws PluginError kind `invalid_input` - When it breaks the format
 */
export function checkTemplateMap(map) {
  const where = "template map";
  requireObject(map, where);
  allowKeys(map, ROOT_KEYS, where);
  if (map.version !== undefined && map.version !== 1) throw invalidInput(`${where}: \`version\` must be 1`);
  if (map.qc_prefix !== undefined && typeof map.qc_prefix !== "string") throw invalidInput(`${where}: \`qc_prefix\` must be a text`);
  const slides = map.slides ?? [];
  if (!Array.isArray(slides)) throw invalidInput(`${where}: \`slides\` must be a list`);
  const checked = slides.map((slide, index) => checkSlide(slide, `slides[${index}]`));
  checkGroups(checked);
  return { qcPrefix: map.qc_prefix ?? DEFAULT_QC_PREFIX, slides: checked };
}

function checkSlide(slide, where) {
  requireObject(slide, where);
  allowKeys(slide, SLIDE_KEYS, where);
  requireObject(slide.match, `${where}.match`);
  allowKeys(slide.match, MATCH_KEYS, `${where}.match`);
  if (Object.keys(slide.match).length === 0) throw invalidInput(`${where}.match: say how to find the slide (${MATCH_KEYS.join(", ")})`);
  if (slide.match.index !== undefined && !(Number.isInteger(slide.match.index) && slide.match.index >= 1)) throw invalidInput(`${where}.match.index must be a slide number from 1`);
  if (slide.duplicate && !slide.for_each) throw invalidInput(`${where}: \`duplicate\` needs \`for_each\``);
  if (slide.group !== undefined && !(slide.for_each && slide.duplicate)) throw invalidInput(`${where}: \`group\` needs \`for_each\` and \`duplicate: true\``);
  if (slide.when !== undefined && !slide.for_each) throw invalidInput(`${where}: \`when\` needs \`for_each\``);
  return {
    name: slide.name ?? where,
    match: slide.match,
    forEach: slide.for_each === undefined ? null : stripBraces(requireText(slide.for_each, `${where}.for_each`)),
    label: slide.label,
    duplicate: Boolean(slide.duplicate),
    group: slide.group === undefined ? null : requireText(slide.group, `${where}.group`),
    when: slide.when === undefined ? undefined : requireText(slide.when, `${where}.when`),
    required: slide.required,
    shapes: list(slide.shapes, `${where}.shapes`).map((shape, index) => checkShape(shape, `${where}.shapes[${index}]`)),
    tables: list(slide.tables, `${where}.tables`).map((table, index) => checkTable(table, `${where}.tables[${index}]`)),
    checks: list(slide.checks, `${where}.checks`).map((check, index) => checkCheck(check, `${where}.checks[${index}]`)),
  };
}

// The rules of a group are copied together per item, so they must go over the same list.
function checkGroups(slides) {
  const lists = new Map();
  for (const slide of slides) {
    if (slide.group === null) continue;
    if (!lists.has(slide.group)) lists.set(slide.group, slide.forEach);
    else if (lists.get(slide.group) !== slide.forEach) throw invalidInput(`template map: group \`${slide.group}\`: every rule must list the same \`for_each\``);
  }
}

function checkShape(shape, where) {
  requireObject(shape, where);
  allowKeys(shape, SHAPE_KEYS, where);
  const find = checkFind(shape.find, `${where}.find`);
  if (shape.replace !== undefined) {
    requireObject(shape.replace, `${where}.replace`);
    allowKeys(shape.replace, ["pattern", "with"], `${where}.replace`);
    compilePattern(shape.replace.pattern, `${where}.replace.pattern`);
    requireText(shape.replace.with, `${where}.replace.with`);
  }
  if (shape.variant !== undefined) requireText(shape.variant, `${where}.variant`);
  if (shape.anchor !== undefined && !ANCHORS[shape.anchor]) throw invalidInput(`${where}.anchor must be one of ${Object.keys(ANCHORS).join(", ")}`);
  if (shape.space_before !== undefined && !(typeof shape.space_before === "number" && shape.space_before >= 0)) throw invalidInput(`${where}.space_before must be points, 0 or more`);
  return {
    ...shape,
    find,
    anchor: shape.anchor ? ANCHORS[shape.anchor] : undefined,
    insetTop: shape.inset_top === undefined ? undefined : toEmu(shape.inset_top, `${where}.inset_top`),
    paragraphs: list(shape.paragraphs, `${where}.paragraphs`).map((paragraph, index) => checkParagraph(paragraph, `${where}.paragraphs[${index}]`)),
  };
}

function checkParagraph(paragraph, where) {
  requireObject(paragraph, where);
  allowKeys(paragraph, PARAGRAPH_KEYS, where);
  const selectors = PARAGRAPH_SELECTORS.filter((key) => paragraph[key] !== undefined);
  if (selectors.length !== 1) throw invalidInput(`${where}: give exactly one of ${PARAGRAPH_SELECTORS.join(", ")}`);
  if (paragraph.index !== undefined && !(Number.isInteger(paragraph.index) && paragraph.index >= 1)) throw invalidInput(`${where}.index must be a paragraph number from 1`);
  if (paragraph.text === undefined && paragraph.expect === undefined) throw invalidInput(`${where}: give \`text\` (what to write) or \`expect\` (what to check)`);
  if (paragraph.expect !== undefined && !(Array.isArray(paragraph.expect) && paragraph.expect.every((item) => typeof item === "string"))) throw invalidInput(`${where}.expect must be a list of texts`);
  return paragraph;
}

function checkTable(table, where) {
  requireObject(table, where);
  allowKeys(table, TABLE_KEYS, where);
  if (table.rows === undefined && table.colors === undefined) throw invalidInput(`${where}: give \`rows\` (what to write) or \`colors\` (how to colour the cells)`);
  // Columns are needed to write rows; a colour rule alone only reads the label column (default 1).
  const columnKeys = table.rows === undefined ? [] : ["label_column", "first_column"];
  for (const key of columnKeys) {
    if (!(Number.isInteger(table[key]) && table[key] >= 1)) throw invalidInput(`${where}.${key} must be a column number from 1`);
  }
  if (table.label_column !== undefined && !(Number.isInteger(table.label_column) && table.label_column >= 1)) throw invalidInput(`${where}.label_column must be a column number from 1`);
  let rows = [];
  if (table.rows !== undefined) {
    requireObject(table.rows, `${where}.rows`);
    rows = Object.entries(table.rows).map(([label, row]) => {
      if (typeof row === "string") return { label, values: row, required: true };
      requireObject(row, `${where}.rows.${label}`);
      allowKeys(row, ROW_KEYS, `${where}.rows.${label}`);
      return { label, values: requireText(row.values, `${where}.rows.${label}.values`), required: row.required ?? true };
    });
  }
  const labelColumn = table.label_column ?? 1;
  const colors = list(table.colors, `${where}.colors`).map((rule, index) => checkColorRule(rule, labelColumn, `${where}.colors[${index}]`));
  return { find: checkFind(table.find, `${where}.find`), labelColumn, firstColumn: table.first_column, rows, colors, required: table.required };
}

function checkColorRule(rule, labelColumn, where) {
  requireObject(rule, where);
  allowKeys(rule, COLOR_KEYS, where);
  const columns = checkColumns(rule.columns, `${where}.columns`);
  for (const key of ["first_row", "last_row"]) {
    if (rule[key] !== undefined && !(Number.isInteger(rule[key]) && rule[key] >= 1)) throw invalidInput(`${where}.${key} must be a row number from 1`);
  }
  if (!(Array.isArray(rule.scale) && (rule.scale.length === 2 || rule.scale.length === 3))) throw invalidInput(`${where}.scale must be a list of two or three colours, lowest number first (e.g. ["#FFFFFF", "#63BE7B"])`);
  const colors = rule.scale.map((color, index) => {
    const parsed = parseColor(color);
    if (!parsed) throw invalidInput(`${where}.scale[${index}] must be a colour such as "#63BE7B"`);
    return parsed;
  });
  for (const key of ["min", "mid", "max"]) {
    if (rule[key] !== undefined && !(typeof rule[key] === "number" && Number.isFinite(rule[key]))) throw invalidInput(`${where}.${key} must be a number, as the cells show it (14.2 for "14.20%")`);
  }
  if (rule.mid !== undefined && colors.length !== 3) throw invalidInput(`${where}.mid needs three colours in \`scale\``);
  if (rule.min !== undefined && rule.max !== undefined && rule.min >= rule.max) throw invalidInput(`${where}: \`min\` must be below \`max\``);
  if (rule.per !== undefined && !COLOR_PER.includes(rule.per)) throw invalidInput(`${where}.per must be one of ${COLOR_PER.join(", ")}`);
  const skipRows = rule.skip_rows === undefined ? [] : rule.skip_rows;
  if (!(Array.isArray(skipRows) && skipRows.every((label) => typeof label === "string"))) throw invalidInput(`${where}.skip_rows must be a list of row labels (texts)`);
  return {
    columns,
    firstRow: rule.first_row ?? 2,
    lastRow: rule.last_row,
    skipRows,
    labelColumn,
    colors,
    min: rule.min,
    mid: rule.mid,
    max: rule.max,
    per: rule.per ?? "column",
  };
}

// A column number, a list of them, or a range such as "3-11".
function checkColumns(value, where) {
  const problem = () => invalidInput(`${where} must be a column number from 1, a list of them or a range such as "3-11"`);
  if (Number.isInteger(value) && value >= 1) return [value];
  if (Array.isArray(value) && value.length > 0 && value.every((item) => Number.isInteger(item) && item >= 1)) return [...new Set(value)];
  const range = typeof value === "string" ? /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(value) : null;
  if (!range) throw problem();
  const [from, to] = [Number(range[1]), Number(range[2])];
  if (from < 1 || to < from || to > MAX_COLUMN) throw problem();
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}

function checkCheck(check, where) {
  requireObject(check, where);
  allowKeys(check, CHECK_KEYS, where);
  if (check.severity !== undefined && !SEVERITIES.includes(check.severity)) throw invalidInput(`${where}.severity must be one of ${SEVERITIES.join(", ")}`);
  return { find: checkFind(check.find, `${where}.find`), stacked: Boolean(check.stacked), code: check.code ?? "template_check", severity: check.severity ?? "warn", message: requireText(check.message, `${where}.message`) };
}

function checkFind(find, where) {
  requireObject(find, where);
  allowKeys(find, FIND_KEYS, where);
  if (Object.keys(find).length === 0) throw invalidInput(`${where}: say how to find it (${FIND_KEYS.join(", ")})`);
  if (find.pattern !== undefined) compilePattern(find.pattern, `${where}.pattern`);
  if (find.alt_pattern !== undefined) compilePattern(find.alt_pattern, `${where}.alt_pattern`);
  if (find.near !== undefined) checkFind(find.near, `${where}.near`);
  return find;
}

function compilePattern(pattern, where) {
  try {
    return new RegExp(requireText(pattern, where));
  } catch (patternError) {
    throw invalidInput(`${where} is not a valid regular expression: ${patternError.message}`);
  }
}

function toEmu(value, where) {
  if (typeof value === "number" && value >= 0) return Math.round(value);
  const match = /^(\d+(?:\.\d+)?)\s*(in|cm|pt)$/.exec(String(value).trim());
  if (!match) throw invalidInput(`${where} must be EMU (a number) or a length such as "0.25in", "0.6cm" or "18pt"`);
  return Math.round(Number(match[1]) * EMU_PER_UNIT[match[2]]);
}

function stripBraces(text) {
  const match = /^\{\{\s*(.+?)\s*\}\}$/.exec(text.trim());
  return match ? match[1] : text.trim();
}

function list(value, where) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalidInput(`${where} must be a list`);
  return value;
}

function requireObject(value, where) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalidInput(`${where} must be a mapping (key: value)`);
}

function requireText(value, where) {
  if (typeof value !== "string" || value === "") throw invalidInput(`${where} must be a non-empty text`);
  return value;
}

function allowKeys(object, allowed, where) {
  const unknown = Object.keys(object).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw invalidInput(`${where}: unknown key ${unknown.map((key) => `\`${key}\``).join(", ")} (allowed: ${allowed.join(", ")})`);
}
