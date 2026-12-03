import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildManifest } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";
import { columnLetters, detectBlocks, digestLines } from "../lib/block-detection.mjs";
import { AS_NODE, AS_TOOL, Excel, SKIP_WITHOUT_LIBRARIES, withTableRunner } from "./helpers.mjs";

const options = { skip: SKIP_WITHOUT_LIBRARIES };
const _ = null;

// Synthetic shapes of a summary tab (fictional stores and numbers).
const STACKED = [
  ["Store summary (caption)"],
  [],
  [_, "Store / Channel", "Orders", "Sales"],
  [_, "North", 10, 100.5],
  [_, "Email", 6, 60],
  [_, "Chat", 4, 40.5],
  [],
  [_, "Store / Channel", "Orders", "Sales"],
  [_, "South", 7, 70],
  [_, "Email", 7, 70],
];
const TITLED_SIDE_BY_SIDE = [
  ["North", _, _, _, _, "South", _, _],
  ["No", "Metric", "Control", "Exposed", _, "No", "Metric", "Control"],
  [1, "Sales", 5, 6, _, 1, "Sales", 7],
  [2, "ATV", 1.5, 2.5, _, 2, "ATV", 3.5],
  [],
  ["East"],
  ["No", "Metric", "Control", "Exposed"],
  [1, "Sales", 9, 8],
];
const ADJACENT_REPEATING = [
  ["Store", "Type", "Customers", "Store", "Type", "Customers"],
  ["North", "Total", 100, "South", "Total", 50],
  [_, "New", 40, _, "New", 20],
  ["Store", "Type", "Customers", "Store", "Type", "Customers"],
  ["East", "Total", 70, "West", "Total", 30],
  [_, "New", 10, _, "New", 5],
  ["Store", "Type", "Customers"],
  ["Far", "Total", 1],
];

test("stacked blocks: notes for captions, header per block, names block_N or the first value", () => {
  const { blocks, notes } = detectBlocks(STACKED);
  assert.deepEqual(notes, [{ range: "A1:A1", values: ["Store summary (caption)"] }]);
  assert.deepEqual(blocks.map((block) => [block.name, block.range, block.header_row, block.row_count]), [["block_1", "B3:D6", 3, 3], ["block_2", "B8:D10", 8, 2]]);
  assert.deepEqual(blocks[0].columns, ["Store / Channel", "Orders", "Sales"]);
  assert.deepEqual(blocks[0].rows[0], { "Store / Channel": "North", Orders: 10, Sales: 100.5 });
  const named = detectBlocks(STACKED, { nameFrom: "first_value" }).blocks;
  assert.deepEqual(named.map((block) => block.name), ["North", "South"]);
});

test("titles above the header, side by side across blank columns and stacked across blank rows", () => {
  const { blocks } = detectBlocks(TITLED_SIDE_BY_SIDE);
  assert.deepEqual(blocks.map((block) => [block.name, block.title, block.range, block.row_count]), [["North", "North", "A1:D4", 2], ["South", "South", "F1:H4", 2], ["East", "East", "A6:D8", 1]]);
  assert.deepEqual(blocks[1].rows[1], { No: 2, Metric: "ATV", Control: 3.5 });
});

test("adjacent blocks that repeat their header are cut at the repeat, to the right and downward", () => {
  const { blocks } = detectBlocks(ADJACENT_REPEATING, { nameFrom: "first_value" });
  assert.deepEqual(blocks.map((block) => [block.name, block.range, block.row_count]), [["North", "A1:C3", 2], ["South", "D1:F3", 2], ["East", "A4:C6", 2], ["West", "D4:F6", 2], ["Far", "A7:C8", 1]]);
  assert.deepEqual(blocks[1].rows, [{ Store: "South", Type: "Total", Customers: 50 }, { Store: null, Type: "New", Customers: 20 }]);
  const uncut = detectBlocks(ADJACENT_REPEATING, { splitRepeatedHeader: false }).blocks;
  assert.equal(uncut.length, 1);
  assert.deepEqual(uncut[0].columns, ["Store", "Type", "Customers", "Store_2", "Type_2", "Customers_2"]);
});

test("repeated names get a suffix; a title row repeated right above a repeated header belongs to the next block", () => {
  const rows = [["Totals"], ["a", "b"], [1, 2], ["Totals"], ["a", "b"], [3, 4]];
  assert.deepEqual(detectBlocks(rows).blocks.map((block) => [block.name, block.range]), [["Totals", "A1:B3"], ["Totals_2", "A4:B6"]]);
});

test("blank cells, numbers as header labels, offsets and the arrays shape", () => {
  const { blocks } = detectBlocks([[_, "x", "y"], [_, 1, 2], [_, _, 3]], { rowShape: "arrays", rowOffset: 4, columnOffset: 2 });
  assert.deepEqual(blocks.map((block) => [block.range, block.columns, block.rows]), [["D5:E7", ["x", "y"], [[1, 2], [_, 3]]]]);
  assert.deepEqual(detectBlocks([]), { blocks: [], notes: [] });
  assert.deepEqual(detectBlocks([[" ", ""], []]), { blocks: [], notes: [] });
  assert.throws(() => detectBlocks([["a"]], { nameFrom: "nope" }), TypeError);
  assert.deepEqual([0, 25, 26, 27, 701, 702].map(columnLetters), ["A", "Z", "AA", "AB", "ZZ", "AAA"]);
});

test("digest lines quote block, row label, column and value", () => {
  const { blocks } = detectBlocks([["Region", "Sales", "Orders"], ["North", 5, _], ["South", 7, 2]]);
  assert.deepEqual(digestLines(blocks), ["block_1 | North | Sales: 5", "block_1 | South | Sales: 7", "block_1 | South | Orders: 2"]);
});

test("manifest: extract_blocks is a tool and a node with a lowest graphrt version", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.ok(manifest.tools.some((tool) => tool.name === "extract_blocks"));
  assert.ok(manifest.nodes.some((node) => node.kind === "excel-csv.extract_blocks"));
  assert.equal(manifest.min_graphrt_version, "0.8.0");
});

async function writeSummaryWorkbook(filePath) {
  const workbook = new Excel.Workbook();
  const sheet = workbook.addWorksheet("Summary");
  sheet.getCell("B1").value = "Store summary";
  for (const [index, row] of STACKED.slice(2).entries()) row.forEach((value, column) => value !== null && (sheet.getCell(3 + index, column + 1).value = value));
  sheet.getCell("D4").value = { formula: "C4*10", result: 100.5 };
  const uplift = workbook.addWorksheet("Uplift");
  TITLED_SIDE_BY_SIDE.forEach((row, index) => row.forEach((value, column) => value !== null && (uplift.getCell(index + 2, column + 1).value = value)));
  await writeFile(filePath, Buffer.from(await workbook.xlsx.writeBuffer()));
}

test("extract_blocks on an XLSX sheet: named facts with sheet coordinates, a range, a digest", options, () =>
  withTableRunner({}, async ({ runOperation, inputDirectory }) => {
    await writeSummaryWorkbook(join(inputDirectory, "report.xlsx"));
    const { data } = await runOperation("extract_blocks", { input: "report.xlsx", sheet: "Summary", name_from: "first_value", digest: true }, AS_TOOL);
    assert.equal(data.sheet, "Summary");
    assert.deepEqual([data.block_count, data.names], [2, ["North", "South"]]);
    assert.deepEqual(data.facts.map((block) => block.range), ["B3:D6", "B8:D10"]);
    assert.deepEqual(data.facts[0].rows[0], { "Store / Channel": "North", Orders: 10, Sales: 100.5 });
    assert.deepEqual(data.notes, [{ range: "B1:B1", values: ["Store summary"] }]);
    assert.ok(data.digest.split("\n").includes("North | North | Orders: 10"));
    const uplift = await runOperation("extract_blocks", { input: "report.xlsx", sheet: "2" }, AS_NODE);
    assert.deepEqual(uplift.data.names, ["North", "South", "East"]);
    assert.deepEqual(uplift.data.facts.map((block) => block.range), ["A2:D5", "F2:H5", "A7:D9"]);
    const inRange = await runOperation("extract_blocks", { input: "report.xlsx", sheet: "Uplift", range: "F2:H5" }, AS_TOOL);
    assert.deepEqual(inRange.data.facts.map((block) => [block.name, block.range]), [["South", "F2:H5"]]);
    assert.equal((await runOperation("extract_blocks", { input: "report.xlsx", sheet: "Summary" }, AS_TOOL)).data.digest, undefined);
    await assert.rejects(runOperation("extract_blocks", { input: "report.xlsx", sheet: "Nope" }, AS_TOOL), { kind: "invalid_input" });
    await assert.rejects(runOperation("extract_blocks", { input: "report.xlsx", digest: true, row_format: "arrays" }, AS_TOOL), { kind: "invalid_input" });
  }));

test("extract_blocks on a CSV, and a sheet over the read budget is refused instead of cut", options, () =>
  withTableRunner({ environment: { EXCEL_CSV_MAX_ROWS: "4" } }, async ({ runOperation, inputDirectory }) => {
    await writeFile(join(inputDirectory, "small.csv"), "Region,Sales,Code\nNorth,5,007\nSouth,7.5,x\n");
    const { data } = await runOperation("extract_blocks", { input: "small.csv" }, AS_TOOL);
    assert.deepEqual(data.facts.map((block) => [block.name, block.rows]), [["block_1", [{ Region: "North", Sales: 5, Code: "007" }, { Region: "South", Sales: 7.5, Code: "x" }]]]);
    assert.equal(data.sheet, null);
    await writeFile(join(inputDirectory, "long.csv"), "a,b\n1,2\n3,4\n5,6\n7,8\n9,10\n");
    await assert.rejects(runOperation("extract_blocks", { input: "long.csv" }, AS_TOOL), { kind: "invalid_input" });
  }));
