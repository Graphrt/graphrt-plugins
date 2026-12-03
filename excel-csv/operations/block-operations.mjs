/**
 * excel-csv `extract_blocks`: finds the blocks (title, header, rows) of a
 * summary tab and returns them as named facts, with no SQL and no model.
 */
import { digestLines, detectBlocks } from "../lib/block-detection.mjs";
import { parseA1Range, typeNumericText } from "../lib/table-values.mjs";
import { invalidInput } from "../lib/errors.mjs";

const MAX_BLOCKS = 1000;

const extractBlocksOperation = {
  name: "extract_blocks",
  title: "Extract blocks from a sheet",
  description: "Finds the blocks of a summary sheet (several small tables on one tab, each with an optional title above its header row, stacked or side by side), splits them and returns named facts: for each block its name, title, A1 range, columns and rows as objects. Deterministic: no SQL and no model. Feed `facts` to a narrative step and its grounding check",
  parameters: {
    type: "object",
    properties: {
      input: { type: "string", description: ".csv, .tsv, .txt or .xlsx file inside EXCEL_CSV_INPUT_DIRS (or EXCEL_CSV_OUTPUT_DIR); absolute, ~/..., or relative to the first input directory. Without EXCEL_CSV_INPUT_DIRS a workflow node reads from its project folder (the graphrt.yaml folder) and relative paths start there" },
      sheet: { type: "string", description: "XLSX sheet name or 1-based index (default: the first sheet)" },
      range: { type: "string", description: "XLSX A1 range to look in, such as A1:AC40 (default: the used area). Block ranges stay in sheet coordinates" },
      delimiter: { type: "string", enum: ["auto", ",", ";", "\t", "|"], description: "CSV delimiter (default: auto-detect, tab for .tsv)" },
      name_from: { type: "string", enum: ["title", "first_value"], default: "title", description: "What names a block: its title row (default; a block without one is block_1, block_2, ...), or `first_value`, the first cell of its first data row, for blocks that open with their subject in the first column (a store, a country). Names repeated on the sheet get _2, _3, ..." },
      split_repeated_header: { type: "boolean", default: true, description: "Cut blocks that sit side by side (a header that repeats its first label to the right) or stacked without a blank row (a row equal to the header). Turn off when one table legitimately repeats its first column name" },
      row_format: { type: "string", enum: ["objects", "arrays"], default: "objects", description: "Rows as objects keyed by column name, or as arrays in column order" },
      digest: { type: "boolean", default: false, description: "Also return `digest`: one line per value, `block | row label | column: value`, for a prompt that quotes the numbers (needs row_format objects)" },
    },
    required: ["input"],
  },
  run: async ({ client, args, signal }) => {
    if (args.digest && args.row_format === "arrays") throw invalidInput("`digest` needs `row_format: objects`");
    const table = await client.readTable({ input: args.input, sheet: args.sheet, range: args.range, delimiter: args.delimiter, maxRecords: client.settings.maxRows + 1, signal });
    if (table.truncated || table.rawRows.length > client.settings.maxRows) throw invalidInput("The sheet is larger than the read budget (EXCEL_CSV_MAX_ROWS, EXCEL_CSV_MAX_COLUMNS, EXCEL_CSV_MAX_CELLS, EXCEL_CSV_MAX_RESULT_BYTES); blocks cut off by it would be wrong, so nothing was extracted. Narrow it with `range`");
    const origin = args.range ? parseA1Range(args.range) : { firstRow: 1, firstColumn: 1 };
    // CSV cells are text; decimal numbers become numbers (so a grounding check sees them), "007" stays text.
    const rawRows = table.kind === "csv" ? table.rawRows.map((row) => row.map(typeNumericText)) : table.rawRows;
    const { blocks, notes } = detectBlocks(rawRows, { nameFrom: args.name_from, splitRepeatedHeader: args.split_repeated_header, rowShape: args.row_format, rowOffset: origin.firstRow - 1, columnOffset: origin.firstColumn - 1 });
    if (blocks.length > MAX_BLOCKS) throw invalidInput(`The sheet has ${blocks.length} blocks, over the limit of ${MAX_BLOCKS}; narrow it with \`range\``);
    return {
      data: {
        path: table.path,
        format: table.kind,
        sheet: table.sheetName,
        block_count: blocks.length,
        names: blocks.map((block) => block.name),
        facts: blocks,
        notes,
        ...(args.digest ? { digest: digestLines(blocks).join("\n") } : {}),
      },
    };
  },
};

export const blockOperations = [extractBlocksOperation];
