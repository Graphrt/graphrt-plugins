import { test } from "node:test";
import assert from "node:assert/strict";
import PizZip from "pizzip";
import { checkTemplateMap, parseTemplateMap } from "../lib/template-map.mjs";
import { parseNumberText } from "../lib/number-format.mjs";
import { scaleColor } from "../lib/cell-colors.mjs";
import { buildDeck, fill, inches, readDeck, readWithMap, run, table, textBox } from "./helpers.mjs";

const WHITE = "FFFFFF";
const GREEN = "63BE7B";

// The fill colour of every cell of the first table of the first slide, read from the saved slide XML.
function cellFills(bytes, slideNumber = 1) {
  const xml = new PizZip(bytes).file(`ppt/slides/slide${slideNumber}.xml`).asText();
  const rows = [...xml.matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)].map((match) => match[1]);
  return rows.map((row) => [...row.matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)].map(([, cell]) => {
    const properties = /<a:tcPr\b[^>]*\/>|<a:tcPr\b[^>]*>([\s\S]*?)<\/a:tcPr>/.exec(cell);
    const fill = /<a:solidFill><a:srgbClr val="([0-9A-F]{6})"\/><\/a:solidFill>/.exec(properties?.[1] ?? "");
    return fill ? fill[1] : null;
  }));
}

function slideXml(bytes, slideNumber = 1) {
  return new PizZip(bytes).file(`ppt/slides/slide${slideNumber}.xml`).asText();
}

const map = (tables) => checkTemplateMap({ slides: [{ match: { index: 1 }, tables }] });

const SEGMENTS = [
  ["Segment", "Buyers", "Conversion"],
  ["All", "900", "9.00%"],
  ["VIP", "100", "5.00%"],
  ["Lapsed", "300", "1.00%"],
  ["New", "500", "3.00%"],
];

test("a two-colour scale colours each column from its lowest to its highest number", () => {
  const deck = buildDeck([[table(3, SEGMENTS)]]);
  const result = fill(deck, map([{ find: { contains: "Segment" }, colors: [{ columns: [2, 3], first_row: 3, scale: ["#ffffff", "#63BE7B"] }] }]), {});
  assert.deepEqual(cellFills(result.bytes), [
    [null, null, null],
    [null, null, null],
    [null, WHITE, GREEN],
    [null, scaleColor(300, { colors: [WHITE, GREEN], min: 100, max: 500 }), WHITE],
    [null, GREEN, scaleColor(3, { colors: [WHITE, GREEN], min: 1, max: 5 })],
  ]);
  assert.equal(scaleColor(300, { colors: [WHITE, GREEN], min: 100, max: 500 }), "B1DFBD");
  assert.deepEqual(readDeck(result.bytes)[0].tables[0], SEGMENTS, "the texts stay as they were");
  assert.deepEqual(result.flags, []);
});

test("by default the first row (the header) is not coloured, even when it holds numbers", () => {
  const rows = [["Store", "2025", "2026"], ["A", "1", "4"], ["B", "3", "2"]];
  const result = fill(buildDeck([[table(3, rows)]]), map([{ find: { contains: "Store" }, colors: [{ columns: "2-3", scale: ["#FFFFFF", "#000000"] }] }]), {});
  assert.deepEqual(cellFills(result.bytes), [[null, null, null], [null, "FFFFFF", "000000"], [null, "000000", "FFFFFF"]]);
});

test("a column whose numbers are all the same, or only one, is not coloured; the other columns are", () => {
  const rows = [["Segment", "Buyers", "Rate", "Sales"], ["A", "5", "2.00%", "100"], ["B", "5", "4.00%", "n/a"]];
  const result = fill(buildDeck([[table(3, rows)]]), map([{ find: { contains: "Segment" }, colors: [{ columns: "2-4", scale: ["#FFFFFF", "#63BE7B"] }] }]), {});
  assert.deepEqual(cellFills(result.bytes), [[null, null, null, null], [null, null, WHITE, null], [null, null, GREEN, null]]);
  assert.doesNotMatch(slideXml(result.bytes), /B1DFBD/);
  assert.deepEqual(result.flags, []);
});

test("skip_rows leaves a total row out of the scale, and per: table shares one scale over the columns", () => {
  const rows = [["Segment", "Jan", "Feb"], ["All", "1,000", "2,000"], ["A", "10", "20"], ["B", "30", "40"]];
  const result = fill(buildDeck([[table(3, rows)]]), map([{ find: { contains: "Segment" }, colors: [{ columns: "2-3", skip_rows: ["all"], per: "table", scale: ["#FFFFFF", "#000000"] }] }]), {});
  assert.deepEqual(cellFills(result.bytes), [
    [null, null, null],
    [null, null, null],
    [null, "FFFFFF", "AAAAAA"],
    [null, "555555", "000000"],
  ]);
});

test("a three-colour scale goes through the middle colour at `mid`, and fixed min and max clamp", () => {
  const scale = ["#F8696B", "#FFEB84", "#63BE7B"];
  const rows = [["Store", "Growth"], ["A", "-20.0%"], ["B", "0.0%"], ["C", "5.0%"], ["D", "40.0%"], ["E", "n/a"]];
  const result = fill(buildDeck([[table(3, rows)]]), map([{ find: { contains: "Growth" }, colors: [{ columns: 2, scale, min: -10, mid: 0, max: 10 }] }]), {});
  assert.deepEqual(cellFills(result.bytes).map((row) => row[1]), [null, "F8696B", "FFEB84", scaleColor(5, { colors: ["F8696B", "FFEB84", "63BE7B"], min: -10, mid: 0, max: 10 }), "63BE7B", null]);
  assert.equal(scaleColor(5, { colors: ["F8696B", "FFEB84", "63BE7B"], min: -10, mid: 0, max: 10 }), "B1D580");
  assert.equal(scaleColor(7, { colors: [WHITE, GREEN], min: 7, max: 7 }), "B1DFBD", "one number: halfway on two colours");
  assert.equal(scaleColor(7, { colors: ["F8696B", "FFEB84", "63BE7B"], min: 7, max: 7 }), "FFEB84", "one number: the middle colour");
});

test("colours a {{table:}} table once its rows are written, with the numbers the rows got", () => {
  const deck = buildDeck([[table(3, [["Segmentation", "Buyers", "Rate"], ["{{table:segments}}", "1,234", "0.00%"]])]]);
  const tableMap = parseTemplateMap(`
version: 1
slides:
  - match: {index: 1}
    tables:
      - find: {contains: Segmentation}
        colors:
          - {columns: "2-3", first_row: 2, scale: ["#FFFFFF", "#63BE7B"]}
`);
  const result = fill(deck, tableMap, { segments: [["VIP", 100, 0.05], ["Lapsed", 300, 0.01], ["New", 500, 0.03]] });
  assert.deepEqual(readDeck(result.bytes)[0].tables[0], [["Segmentation", "Buyers", "Rate"], ["VIP", "100", "5.00%"], ["Lapsed", "300", "1.00%"], ["New", "500", "3.00%"]]);
  assert.deepEqual(cellFills(result.bytes), [
    [null, null, null],
    [null, WHITE, GREEN],
    [null, "B1DFBD", WHITE],
    [null, GREEN, "B1DFBD"],
  ]);
});

test("a {value, fill} cell value colours its cell in map rows, {{table:}} rows and {{key}} cells; the scale leaves it", () => {
  const deck = buildDeck([[
    table(3, [["Metric", "Q1", "Q2"], ["Units", "1,000", "2,000"]]),
    table(4, [["Product", "Units"], ["{{table:rows}}", "1,234"]], { y: 5 }),
    table(5, [["Total", "{{total}}"]], { y: 7 }),
  ]]);
  const tableMap = map([{
    find: { contains: "Metric" }, label_column: 1, first_column: 2,
    rows: { Units: "{{units}}" },
    colors: [{ columns: [2, 3], per: "table", scale: ["#FFFFFF", "#000000"] }],
  }]);
  const values = {
    units: [{ value: 10, fill: "#ff0000" }, 30],
    rows: [["Shoes", { value: 5, fill: "00FF00" }], ["Socks", { value: 7, fill: null }]],
    total: { value: 12, fill: "#0000ff" },
  };
  const result = fill(deck, tableMap, values);
  const [slide] = readDeck(result.bytes);
  assert.deepEqual(slide.tables, [[["Metric", "Q1", "Q2"], ["Units", "10", "30"]], [["Product", "Units"], ["Shoes", "5"], ["Socks", "7"]], [["Total", "12"]]]);
  const xml = slideXml(result.bytes);
  const fills = [...xml.matchAll(/<a:srgbClr val="([0-9A-F]{6})"\/>/g)].map((match) => match[1]);
  // Units row: Q1 from the data (red; its 10 still counts as the lowest), Q2 from the scale (30, the highest:
  // black). Then Shoes green and Socks (fill null) none, although its row is a copy of the same marked row, then blue.
  assert.deepEqual(fills, ["FF0000", "000000", "00FF00", "0000FF"]);
  assert.deepEqual(result.flags, []);
});

test("a fill that is no colour is flagged and the cell keeps its fill", () => {
  const deck = buildDeck([[table(3, [["Total", "{{total}}"]])]]);
  const result = fill(deck, null, { total: { value: 12, fill: "green" } });
  assert.deepEqual(readDeck(result.bytes)[0].tables[0], [["Total", "12"]]);
  assert.deepEqual(cellFills(result.bytes), [[null, null]]);
  assert.deepEqual(result.flags.map((flag) => [flag.code, flag.severity]), [["value_invalid", "warn"]]);
  assert.match(result.flags[0].message, /"green" is not a colour/);
});

test("the solid fill replaces the cell's old fill and sits before extLst in a:tcPr; a cell without a:tcPr gets one", () => {
  const cell = (text, properties) => `<a:tc><a:txBody><a:bodyPr/><a:p>${run(text)}</a:p></a:txBody>${properties}</a:tc>`;
  const frame = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Table 3"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>`
    + `<p:xfrm><a:off x="0" y="0"/><a:ext cx="${inches(2)}" cy="${inches(0.8)}"/></p:xfrm>`
    + `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="${inches(1)}"/><a:gridCol w="${inches(1)}"/></a:tblGrid>`
    + `<a:tr h="${inches(0.4)}">${cell("Score", "<a:tcPr/>")}${cell("{{a}}", '<a:tcPr><a:lnL w="1"/><a:noFill/><a:extLst/></a:tcPr>')}</a:tr>`
    + `<a:tr h="${inches(0.4)}">${cell("Other", "")}${cell("{{b}}", "")}</a:tr>`
    + `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const result = fill(buildDeck([[frame]]), null, { a: { value: 1, fill: "#112233" }, b: { value: 2, fill: "#445566" } });
  const xml = slideXml(result.bytes);
  assert.match(xml, /<a:tcPr><a:lnL w="1"\/><a:solidFill><a:srgbClr val="112233"\/><\/a:solidFill><a:extLst\/><\/a:tcPr>/);
  assert.doesNotMatch(xml, /noFill/);
  assert.match(xml, /<a:t>2<\/a:t><\/a:r><\/a:p><\/a:txBody><a:tcPr><a:solidFill><a:srgbClr val="445566"\/><\/a:solidFill><\/a:tcPr><\/a:tc>/);
});

test("without colours nothing about a cell's fill changes (a {value} cell, a table rule with rows only)", () => {
  const deck = buildDeck([[table(3, [["Metric", "Q1"], ["Units", "1,000"]]), textBox(4, ["{{rate}}"])]]);
  const result = fill(deck, map([{ find: { contains: "Metric" }, label_column: 1, first_column: 2, rows: { Units: "{{units}}" } }]), { units: [{ value: 5 }], rate: { value: 0.5, format: "0%" } });
  assert.doesNotMatch(slideXml(result.bytes), /solidFill|srgbClr/);
  assert.deepEqual(readDeck(result.bytes)[0].tables[0], [["Metric", "Q1"], ["Units", "5"]]);
});

test("a colour rule's table that is missing is flagged once; read skips colour rules", () => {
  const deck = buildDeck([[table(3, SEGMENTS)]]);
  const missing = fill(deck, map([{ find: { contains: "Nope" }, colors: [{ columns: 2, scale: ["#FFFFFF", "#63BE7B"] }] }]), {});
  assert.deepEqual(missing.flags.map((flag) => flag.code), ["table_missing"]);
  const read = readWithMap(deck, map([{ find: { contains: "Segment" }, colors: [{ columns: 2, scale: ["#FFFFFF", "#63BE7B"] }] }]), {});
  assert.deepEqual(read.values, {});
  assert.deepEqual(read.flags, []);
});

test("the map checks colour rules before a deck is made", () => {
  const bad = (rule, message) => assert.throws(() => map([{ find: { contains: "x" }, colors: [rule] }]), message);
  bad({ columns: 2, scale: ["#FFFFFF"] }, /scale must be a list of two or three colours/);
  bad({ columns: 2, scale: ["#FFFFFF", "green"] }, /scale\[1\] must be a colour/);
  bad({ columns: 0, scale: ["#FFFFFF", "#000000"] }, /columns must be a column number/);
  bad({ columns: "5-2", scale: ["#FFFFFF", "#000000"] }, /columns must be a column number/);
  bad({ columns: 2, scale: ["#FFFFFF", "#000000"], mid: 1 }, /mid needs three colours/);
  bad({ columns: 2, scale: ["#FFFFFF", "#000000"], min: 5, max: 5 }, /`min` must be below `max`/);
  bad({ columns: 2, scale: ["#FFFFFF", "#000000"], per: "row" }, /per must be one of column, table/);
  bad({ columns: 2, scale: ["#FFFFFF", "#000000"], skip_rows: "All" }, /skip_rows must be a list/);
  bad({ columns: 2, scale: ["#FFFFFF", "#000000"], colour: "x" }, /unknown key `colour`/);
  assert.throws(() => map([{ find: { contains: "x" } }]), /give `rows` \(what to write\) or `colors`/);
  assert.throws(() => map([{ find: { contains: "x" }, rows: { A: "{{a}}" } }]), /label_column must be a column number/);
});

test("parseNumberText reads the number a cell shows", () => {
  assert.equal(parseNumberText("$1,844"), 1844);
  assert.equal(parseNumberText("14.20%"), 14.2);
  assert.equal(parseNumberText("-7x"), -7);
  assert.equal(parseNumberText("-$1,234.50"), -1234.5);
  assert.equal(parseNumberText("Rp1,000"), 1000);
  for (const text of ["-", "n/a", "", ",", "INPUT MANUAL", "Q1", "H2"]) assert.equal(parseNumberText(text), null, text);
});
