import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDeck, fill, inches, run } from "./helpers.mjs";
import { PptxPackage } from "../lib/pptx-package.mjs";
import { listShapes, rowCells, tableRows, cellText } from "../lib/shapes.mjs";

// A table with a merged first column, as Google Slides exports it: rowSpan on the first cell, vMerge on
// the cells it covers. `opens` are the first cells' opening tags of the rows Total, Email, the
// {{table:}} row and Next.
const MERGED_ABOVE = ['<a:tc rowSpan="3">', '<a:tc vMerge="1">', '<a:tc vMerge="1">', "<a:tc>"];
const MERGED_FROM_MARK = ["<a:tc>", "<a:tc>", '<a:tc rowSpan="2">', '<a:tc vMerge="1">'];

function mergedTable(opens) {
  const cell = (open, text) => `${open}<a:txBody><a:bodyPr/><a:p>${run(text)}</a:p></a:txBody><a:tcPr/></a:tc>`;
  const row = (cells) => `<a:tr h="${inches(0.4)}">${cells.join("")}</a:tr>`;
  const rows = [
    row([cell("<a:tc>", "No"), cell("<a:tc>", "Channel"), cell("<a:tc>", "Sales")]),
    row([cell(opens[0], "1"), cell("<a:tc>", "Total"), cell("<a:tc>", "{{total}}")]),
    row([cell(opens[1], ""), cell("<a:tc>", "Email"), cell("<a:tc>", "{{email}}")]),
    row([cell(opens[2], "{{table:extra}}"), cell("<a:tc>", "WA"), cell("<a:tc>", "$1,234")]),
    row([cell(opens[3], ""), cell("<a:tc>", "Next"), cell("<a:tc>", "x")]),
  ];
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Table 3"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>`
    + `<p:xfrm><a:off x="0" y="0"/><a:ext cx="${inches(3)}" cy="${inches(2)}"/></p:xfrm>`
    + `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="${inches(1)}"/><a:gridCol w="${inches(1)}"/><a:gridCol w="${inches(1)}"/></a:tblGrid>${rows.join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

function firstColumn(bytes) {
  const [slide] = new PptxPackage(bytes).slides();
  const { table } = listShapes(slide.document).find((shape) => shape.table);
  return tableRows(table).map((row) => {
    const cell = rowCells(row)[0];
    return [cellText(rowCells(row)[1]), cell.getAttribute("rowSpan") || "", cell.getAttribute("vMerge") || ""];
  });
}

test("a {{table:}} row inside a vertical merge keeps the merge in step: no row", () => {
  const result = fill(buildDeck([[mergedTable(MERGED_ABOVE)]]), null, { total: "$9", email: "$5", extra: [] });
  assert.deepEqual(firstColumn(result.bytes), [["Channel", "", ""], ["Total", "2", ""], ["Email", "", "1"], ["Next", "", ""]]);
});

test("a {{table:}} row inside a vertical merge keeps the merge in step: two rows", () => {
  const result = fill(buildDeck([[mergedTable(MERGED_ABOVE)]]), null, { total: "$9", email: "$5", extra: [["", "WA", 4], ["", "SMS", 3]] });
  assert.deepEqual(firstColumn(result.bytes), [["Channel", "", ""], ["Total", "4", ""], ["Email", "", "1"], ["WA", "", "1"], ["SMS", "", "1"], ["Next", "", ""]]);
});

test("a merge that starts in the {{table:}} row moves to the next row, or spans the copies", () => {
  const none = fill(buildDeck([[mergedTable(MERGED_FROM_MARK)]]), null, { total: "$9", email: "$5", extra: [] });
  assert.deepEqual(firstColumn(none.bytes).at(-1), ["Next", "", ""]);
  const two = fill(buildDeck([[mergedTable(MERGED_FROM_MARK)]]), null, { total: "$9", email: "$5", extra: [["", "WA", 4], ["", "SMS", 3]] });
  assert.deepEqual(firstColumn(two.bytes).slice(-3), [["WA", "3", ""], ["SMS", "", "1"], ["Next", "", "1"]]);
});
