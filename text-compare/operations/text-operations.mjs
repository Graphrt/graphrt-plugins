/**
 * The two operations of text-compare. Both are pure: texts in, texts and numbers out.
 */
import { PluginError } from "../lib/shared/graphrt-plugin.mjs";
import { compareEntries, entriesOf } from "../lib/compare.mjs";
import { comparisonMarkdown, reportMarkdown } from "../lib/markdown.mjs";

const MAX_SECTIONS = 50;
const MAX_ITEMS = 2000;
const RUBRIC_SCHEMA = {
  type: "object",
  description: "Rules a written entry is held to: `require` and `forbid` (phrases), `min_words`, `max_words`. Kept in the project's own file, per client",
  properties: {
    require: { type: "array", items: { type: "string" } },
    forbid: { type: "array", items: { type: "string" } },
    min_words: { type: "integer", minimum: 0 },
    max_words: { type: "integer", minimum: 1 },
  },
  additionalProperties: false,
};

const compareOperation = {
  name: "compare",
  title: "Compare a narrative with a reference text",
  description:
    "Compares the entries of a written narrative with a reference text (a person's own writing), entry by entry and with no model: which numbers both have, which only one has, the word counts and the issues against a rubric. Returns `entries`, a `summary` and a `markdown` report with the two texts side by side. Send narrative and aggregate facts only, never raw rows",
  parameters: {
    type: "object",
    properties: {
      actual: { description: "The written entries: a list of objects with a name and a text (`key_field`, `text_field`), or Markdown with a `## heading` per entry" },
      reference: { description: "The reference text, in the same two forms" },
      key_field: { type: "string", default: "title", description: "Field of an entry that names it, to match entries of the two texts (default `title`)" },
      text_field: { type: "string", default: "status", description: "Field of an entry that holds its text (default `status`)" },
      rubric: RUBRIC_SCHEMA,
      ignore_integers_up_to: { type: "integer", minimum: 0, default: 10, description: "Whole numbers up to this value are not compared (counts like \"3 stores\"); percentages always are" },
      report_title: { type: "string", default: "Narrative evaluation", description: "Heading of the markdown report" },
    },
    required: ["actual", "reference"],
  },
  run: async ({ args }) => {
    const fields = { keyField: args.key_field ?? "title", textField: args.text_field ?? "status" };
    const actual = entriesOf(args.actual, "actual", fields);
    const reference = entriesOf(args.reference, "reference", fields);
    const result = compareEntries(actual, reference, { rubric: args.rubric ?? {}, ignoreIntegersUpTo: args.ignore_integers_up_to ?? 10 });
    return { data: { ...result, markdown: comparisonMarkdown(result, args.report_title ?? "Narrative evaluation") } };
  },
};

const renderReportOperation = {
  name: "render_report",
  title: "Render a Markdown report",
  description:
    "Turns sections (a heading, a text and a list of items such as the flags of a check) into one Markdown text, so a run can save its checks as a file with a file step. Items may be texts or objects with a `message` (and `severity`, `section`). Returns `markdown`",
  parameters: {
    type: "object",
    properties: {
      report_title: { type: "string", description: "Heading of the report" },
      sections: {
        type: "array",
        maxItems: MAX_SECTIONS,
        description: "Sections in order: `{heading, text?, items?}`",
        items: {
          type: "object",
          properties: { heading: { type: "string" }, text: { type: "string" }, items: { type: "array", maxItems: MAX_ITEMS } },
          required: ["heading"],
        },
      },
    },
    required: ["report_title", "sections"],
  },
  run: async ({ args }) => {
    if (!Array.isArray(args.sections)) throw new PluginError("`sections` must be a list", { kind: "invalid_input" });
    for (const section of args.sections) {
      if (typeof section?.heading !== "string" || section.heading.trim() === "") throw new PluginError("every section needs a `heading`", { kind: "invalid_input" });
    }
    return { data: { markdown: reportMarkdown(args.report_title, args.sections) } };
  },
};

export const textOperations = [compareOperation, renderReportOperation];
