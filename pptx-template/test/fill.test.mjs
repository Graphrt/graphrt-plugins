import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkTemplateMap, parseTemplateMap } from "../lib/template-map.mjs";
import { buildDeck, fill, paragraph, readDeck, run, table, textBox } from "./helpers.mjs";

const example = (name, file) => readFileSync(new URL(`../examples/${name}/${file}`, import.meta.url));
const codes = (result) => result.flags.map((flag) => flag.code);

test("{{key}} marks are filled even when split over runs, keeping the first run's formatting", () => {
  const deck = buildDeck([[
    textBox(2, [paragraph(run("Sales {{", { bold: true }), run("sales"), run("}} in {{month}}"))]),
    textBox(3, ["{{missing}} stays"]),
  ]]);
  const result = fill(deck, null, { sales: "$1,200", month: "May" });
  const [slide] = readDeck(result.bytes);
  assert.deepEqual(slide.boxes[0].paragraphs[0], [{ text: "Sales $1,200", bold: true }, { text: " in May", bold: false }]);
  assert.equal(slide.texts[1], "{{missing}} stays");
  assert.deepEqual(codes(result), ["value_missing"]);
});

test("a {value, format} cell in a text mark is written in its format", () => {
  const deck = buildDeck([[textBox(2, ["Rate {{rate}}, sales {{sales}}"])]]);
  const result = fill(deck, null, { rate: { value: 0.1423, format: "0.00%" }, sales: { value: 1844.5, format: "$1,234" } });
  assert.deepEqual(readDeck(result.bytes)[0].texts, ["Rate 14.23%, sales $1,845"]);
});

test("{{list:key}} gives one paragraph per item and {{table:key}} one row per item", () => {
  const deck = buildDeck([[
    textBox(2, ["Highlights", "{{list:points}}", "{{list:none}}", "end"]),
    table(3, [["Product", "Units", "Revenue"], ["{{table:rows}}", "1,234", "$1,234.50"], ["Total", "", ""]]),
  ]]);
  const result = fill(deck, null, { points: ["a", "b"], none: [], rows: [["Shoes", 1200, 25200], ["Socks", 3, null]] });
  const [slide] = readDeck(result.bytes);
  assert.equal(slide.texts[0], "Highlights\na\nb\nend");
  assert.deepEqual(slide.tables[0], [["Product", "Units", "Revenue"], ["Shoes", "1,200", "$25,200.00"], ["Socks", "3", ""], ["Total", "", ""]]);
  assert.deepEqual(result.flags, []);
});

test("a field whose path is in `errors` gets [QC] and a flag; an error with no place is flagged too", () => {
  const deck = buildDeck([[textBox(2, ["{{headline}}"]), textBox(3, ["{{list:notes}}"])]]);
  const result = fill(deck, null, { headline: "Up 5%", notes: ["one", "two"], errors: ["headline", "notes", "totals"] });
  const [slide] = readDeck(result.bytes);
  assert.deepEqual(slide.texts, ["[QC] Up 5%", "[QC] one\ntwo"]);
  assert.deepEqual(codes(result).sort(), ["field_failed_check", "field_failed_check", "qc_flag_unplaced"]);
  assert.match(result.flags.find((flag) => flag.code === "qc_flag_unplaced").message, /totals/);
});

test("duplicate copies the matched slide once per item, and each copy reads its item", () => {
  const deck = buildDeck([[textBox(2, ["Cover"])], [textBox(2, ["Store {{name}}"]), textBox(3, ["{{sales}} ({{month}})"])], [textBox(2, ["End"])]]);
  const map = checkTemplateMap({ slides: [{ for_each: "stores", duplicate: true, label: "{{name}}", match: { title: "Store {{name}}" } }] });
  const result = fill(deck, map, { month: "May", stores: [{ name: "North", sales: "$9" }, { name: "South", sales: "$7", errors: ["sales"] }, { name: "East", sales: "$5" }] });
  const slides = readDeck(result.bytes);
  assert.deepEqual(slides.map((slide) => slide.texts.join(" | ")), ["Cover", "Store North | $9 (May)", "Store South | [QC] $7 (May)", "Store East | $5 (May)", "End"]);
  assert.equal(result.flags[0].slide, 3);
  assert.equal(result.flags[0].message, "South sales failed a check. Marked [QC] on the slide.");
});

test("the legacy example: slides, boxes, paragraphs and table rows found by text", () => {
  const map = parseTemplateMap(example("legacy-map", "map.yaml").toString());
  const result = fill(example("legacy-map", "template.pptx"), map, JSON.parse(example("legacy-map", "values.json")));
  const slides = readDeck(result.bytes);
  assert.equal(slides[0].texts[1], "November 2026");
  assert.deepEqual(slides[1].tables[0], [["Metric", "November", "October"], ["Units", "1,310", "1,180"], ["Revenue", "$58,200", "$52,400"], ["Return rate", "2.15%", "2.40%"]]);
  const notes = slides[1].boxes.find((box) => box.text.startsWith("Highlights:"));
  assert.equal(notes.text, "Highlights:\nRunning shoes led the month again.\nWeekend traffic grew 18%.\nTwo new staff started.\nRisks: Size 42 is still short.");
  assert.equal(notes.anchor, "t");
  assert.deepEqual(slides[1].boxes.find((box) => box.text.startsWith("Manager")).paragraphs[0], [{ text: "Manager: ", bold: false }, { text: "Ana", bold: true }]);
  assert.match(slides[2].texts[1], /^South sold more running shoes/, "no headline: last month's kept");
  assert.match(slides[2].texts.find((text) => text.startsWith("Highlights")), /Risks: \[QC\] The mall/);
  assert.deepEqual(slides[3].texts[1], "North grew 11% on running shoes.\nSouth held steady during the mall renovation.");
  assert.deepEqual(codes(result), ["field_failed_check"]);
  assert.equal(result.tableCells, 24);
  assert.equal(result.tableCellsChanged, 16);
  assert.deepEqual(result.tableChanges[0], { slide: 2, table: 1, row: 1, column: 2, template: "October", filled: "November" });
});

test("re-filling a deck with its own values changes no table cell", () => {
  const deck = buildDeck([[textBox(2, ["Report - North"]), table(3, [["Metric", "Now"], ["Sales", "$1,844"], ["Rate", "14.20%"]])]]);
  const map = checkTemplateMap({ slides: [{ match: { title: "Report - North" }, tables: [{ find: { contains: "Metric" }, label_column: 1, first_column: 2, rows: { Sales: "{{sales}}", Rate: "{{rate}}" } }] }] });
  const result = fill(deck, map, { sales: [1844], rate: [0.142] });
  assert.equal(result.tableCellsChanged, 0);
  assert.deepEqual(result.flags, []);
});

test("what the map cannot find becomes a clear flag", () => {
  const deck = buildDeck([[textBox(2, ["Report"]), textBox(3, ["Notes:", "x"]), table(4, [["Metric", "Now"], ["Sales", "1"]]), textBox(5, ["stray"])]]);
  const map = checkTemplateMap({
    slides: [
      { match: { title: "No such slide" }, shapes: [{ find: { text: "x" }, text: "y" }] },
      { match: { title: "Report" },
        shapes: [
          { find: { starts_with: "Missing box" }, text: "{{a}}" },
          { find: { starts_with: "Notes:" }, paragraphs: [{ section: "Risks:", text: "{{a}}" }, { starts_with: "y", expect: ["z"] }, { index: 1, expect: ["Notes:", "zzz"] }] },
          { find: { starts_with: "Notes:" }, text: "{{nothing}}" },
        ],
        tables: [{ find: { contains: "Metric" }, label_column: 1, first_column: 2, rows: { Units: "{{a}}", Sales: { values: "{{nothing}}", required: false } } }],
        checks: [{ find: { text: "stray" }, message: "{{count}} stray box" }] },
    ],
  });
  const result = fill(deck, map, { a: "1" });
  assert.deepEqual(codes(result), ["slide_missing", "table_row_missing", "shape_missing", "paragraph_missing", "paragraph_missing", "text_mismatch", "value_missing", "template_check"]);
  assert.match(result.flags.at(-1).message, /1 stray box/);
});

test("a long text in a box sized for a short one is flagged", () => {
  const deck = buildDeck([[textBox(2, ["Short headline"]), textBox(3, [paragraph(run("{{body}}", { size: 1800 }))], { width: 2, height: 0.5 })]]);
  const map = checkTemplateMap({ slides: [{ match: { index: 1 }, shapes: [{ find: { starts_with: "Short" }, text: "{{long}}" }] }] });
  const result = fill(deck, map, { long: "x".repeat(200), body: "y".repeat(100) });
  assert.deepEqual(codes(result), ["text_overflow_risk", "text_overflow_risk"]);
});

test("the template map is checked before anything is filled", () => {
  const bad = [
    [{ slides: [{ match: {} }] }, /say how to find the slide/],
    [{ slides: [{ match: { title: "x" }, shapes: [{ find: { txt: "x" } }] }] }, /unknown key `txt`/],
    [{ slides: [{ match: { title: "x" }, shapes: [{ find: { text: "x" }, paragraphs: [{ after: "a", index: 1, text: "b" }] }] }] }, /exactly one of/],
    [{ slides: [{ match: { title: "x" }, duplicate: true }] }, /needs `for_each`/],
    [{ slides: [{ match: { title: "x" }, shapes: [{ find: { pattern: "(" } }] }] }, /not a valid regular expression/],
    [{ slides: [{ match: { title: "x" }, shapes: [{ find: { text: "x" }, inset_top: "1 mile" }] }] }, /inset_top/],
    [{ version: 2 }, /version/],
  ];
  for (const [map, message] of bad) assert.throws(() => checkTemplateMap(map), message);
  assert.throws(() => parseTemplateMap("slides: [unclosed"), /not valid YAML/);
  assert.equal(checkTemplateMap({ slides: [{ match: { index: 1 }, shapes: [{ find: { text: "x" }, inset_top: "0.25in" }] }] }).slides[0].shapes[0].insetTop, 228600);
});
