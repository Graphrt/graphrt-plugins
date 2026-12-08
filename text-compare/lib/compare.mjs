/**
 * Compares the entries of a written narrative with the entries of a reference text, entry by entry.
 * Nothing here calls a model or reads a file: the texts come in, the differences come out.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { countWords, extractNumbers } from "./numbers.mjs";

export const MAX_ENTRIES = 500;
export const MAX_TEXT_CHARS = 20000;

function invalid(message) {
  return new PluginError(message, { kind: "invalid_input" });
}

function keyOf(text) {
  return String(text).trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Entries of a value: a list of `{key, text}` objects (the field names are `keyField` and `textField`), or a
 * Markdown text where each `## heading` starts an entry named by the heading.
 *
 * @param value - The list or the Markdown (array | string)
 * @param name - `actual` or `reference`, for messages (string)
 * @param fields - `{keyField, textField}` (object)
 * @returns `[{key, label, text}]` (object[])
 * @throws PluginError kind `invalid_input` - When the value is neither, or too large
 */
export function entriesOf(value, name, { keyField, textField }) {
  let entries;
  if (typeof value === "string") {
    entries = entriesOfMarkdown(value);
  } else if (Array.isArray(value)) {
    entries = value.map((item, index) => {
      if (typeof item === "string") return { label: `entry ${index + 1}`, text: item };
      const label = item?.[keyField];
      const text = item?.[textField];
      if (typeof label !== "string" || typeof text !== "string") {
        throw invalid(`\`${name}\` entry ${index + 1} needs the text fields \`${keyField}\` and \`${textField}\``);
      }
      return { label, text };
    });
  } else {
    throw invalid(`\`${name}\` must be a list of entries or a Markdown text with a \`## heading\` for each entry`);
  }
  if (entries.length > MAX_ENTRIES) throw invalid(`\`${name}\` has more than ${MAX_ENTRIES} entries`);
  for (const entry of entries) {
    if (entry.text.length > MAX_TEXT_CHARS) throw invalid(`\`${name}\` entry "${entry.label}" is longer than ${MAX_TEXT_CHARS} characters`);
  }
  return entries.map((entry) => ({ ...entry, key: keyOf(entry.label) }));
}

function entriesOfMarkdown(markdown) {
  const entries = [];
  let current = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^#{2,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      current = { label: heading[1], lines: [] };
      entries.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return entries.map((entry) => ({ label: entry.label, text: entry.lines.join("\n").trim() }));
}

/**
 * The problems of one text against a rubric.
 *
 * @param text - The written text (string)
 * @param rubric - `{require?: string[], forbid?: string[], min_words?: number, max_words?: number}` (object)
 * @returns Short messages (string[])
 */
export function rubricIssues(text, rubric) {
  const issues = [];
  const lowered = text.toLowerCase();
  for (const phrase of rubric.require ?? []) {
    if (!lowered.includes(String(phrase).toLowerCase())) issues.push(`missing "${phrase}"`);
  }
  for (const phrase of rubric.forbid ?? []) {
    if (lowered.includes(String(phrase).toLowerCase())) issues.push(`has "${phrase}"`);
  }
  const words = countWords(text);
  if (rubric.min_words !== undefined && words < rubric.min_words) issues.push(`${words} words, fewer than ${rubric.min_words}`);
  if (rubric.max_words !== undefined && words > rubric.max_words) issues.push(`${words} words, more than ${rubric.max_words}`);
  return issues;
}

/**
 * @param actual - Entries written (object[])
 * @param reference - Entries of the reference text (object[])
 * @param options - `{rubric, ignoreIntegersUpTo}` (object)
 * @returns `{entries, summary}` where each entry says the numbers both have, only one has, the word counts and the rubric issues (object)
 */
export function compareEntries(actual, reference, { rubric = {}, ignoreIntegersUpTo = 10 } = {}) {
  const referenceByKey = new Map(reference.map((entry) => [entry.key, entry]));
  const used = new Set();
  const entries = actual.map((entry) => {
    const other = referenceByKey.get(entry.key);
    if (other) used.add(entry.key);
    const actualNumbers = extractNumbers(entry.text, ignoreIntegersUpTo);
    const referenceNumbers = other ? extractNumbers(other.text, ignoreIntegersUpTo) : [];
    const shared = actualNumbers.filter((number) => referenceNumbers.includes(number));
    const union = new Set([...actualNumbers, ...referenceNumbers]).size;
    return {
      entry: entry.label,
      status: other ? (shared.length === union ? "same_numbers" : "different_numbers") : "no_reference",
      words_actual: countWords(entry.text),
      words_reference: other ? countWords(other.text) : null,
      numbers_shared: shared,
      numbers_only_actual: actualNumbers.filter((number) => !referenceNumbers.includes(number)),
      numbers_only_reference: referenceNumbers.filter((number) => !actualNumbers.includes(number)),
      rubric_issues: rubricIssues(entry.text, rubric),
      text_actual: entry.text,
      text_reference: other ? other.text : null,
    };
  });
  const only_reference = reference.filter((entry) => !used.has(entry.key)).map((entry) => entry.label);
  const summary = {
    entries: entries.length,
    same_numbers: entries.filter((entry) => entry.status === "same_numbers").length,
    different_numbers: entries.filter((entry) => entry.status === "different_numbers").length,
    no_reference: entries.filter((entry) => entry.status === "no_reference").length,
    only_in_reference: only_reference,
    with_rubric_issues: entries.filter((entry) => entry.rubric_issues.length > 0).length,
  };
  return { entries, summary };
}
