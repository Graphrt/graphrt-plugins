/**
 * pptx-template's operations: `fill` (fill a .pptx template with values and save the deck) and `read`
 * (read-operation.mjs, its inverse with the same template map).
 */
import { checkOutputName } from "../lib/named-output.mjs";
import { permissionDenied } from "../lib/errors.mjs";
import { buildReport } from "../lib/report.mjs";
import { readOperation } from "./read-operation.mjs";

const fillOperation = {
  name: "fill",
  title: "Fill a PowerPoint template",
  description: "Fills a .pptx template with values and saves a new deck, keeping the template's fonts, colours and layout: {{key}} marks in texts, {{list:key}} for one paragraph per item, {{table:key}} for one table row per item, and an optional template map (YAML/JSON) for decks without marks. Returns QC flags (text that may overflow, [QC] fields, slides or boxes not found) and the table cells that differ from the template. With `report_unchanged`, also the texts left as the template has them that still name a month, a year or figures",
  parameters: {
    type: "object",
    properties: {
      template: { type: "string", description: "The template .pptx inside PPTX_TEMPLATE_INPUT_DIRS (or PPTX_TEMPLATE_OUTPUT_DIR): absolute, ~/..., or relative to the first input folder. It is read, never changed" },
      values: { type: "object", description: "The values the {{...}} references read, e.g. {\"store\": \"North\", \"items\": [\"...\"], \"errors\": [\"headline\"]}. Paths listed in `errors` are written with \"[QC] \" in front" },
      map: { type: "string", description: "Optional template map for a template without marks: a .yaml/.yml/.json file inside PPTX_TEMPLATE_INPUT_DIRS. Says which slide, box, paragraph or table row each value goes to (see TEMPLATE-MAP.md)" },
      output_name: { type: "string", description: "File name of the new deck in PPTX_TEMPLATE_OUTPUT_DIR, e.g. \"report-2026-11.pptx\" (default: the template's name with -filled, a timestamp and a random part, never replacing a file)" },
      report_unchanged: { type: "boolean", default: false, description: "Flag (warn, code `unchanged_text`) every text of the template that the fill left as it was and that names a month, a year or figures (\"September 2026\", \"486 customers\"): they are last month's. Copyright lines are not flagged. Off by default" },
      if_exists: { type: "string", enum: ["error", "overwrite"], default: "error", description: "When a deck named `output_name` is already there: error (keep it; the default) or overwrite (replace it; workflow nodes only, never the template)" },
    },
    required: ["template"],
  },
  run: async ({ client, args, signal, source }) => {
    if (args.if_exists === "overwrite" && source !== "node") throw permissionDenied("`if_exists: overwrite` is for workflow nodes only");
    const result = await client.fill({
      template: args.template,
      map: args.map,
      values: args.values ?? {},
      outputName: args.output_name ? checkOutputName(args.output_name) : null,
      overwrite: args.if_exists === "overwrite",
      reportUnchanged: args.report_unchanged === true,
      signal,
    });
    return {
      data: {
        deck: result.output.path,
        file_name: result.output.file_name,
        size_bytes: result.output.size_bytes,
        replaced: Boolean(result.output.replaced),
        slides: result.slides,
        table_cells: result.tableCells,
        table_cells_changed: result.tableCellsChanged,
        table_changes: result.tableChanges,
        flags: result.flags,
        errors: result.flags.filter((flag) => flag.severity === "error").length,
        report: buildReport(result),
      },
    };
  },
};

export const deckOperations = [fillOperation, readOperation];
