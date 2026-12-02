import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTemplateMap } from "../lib/template-map.mjs";
import { buildDeck, fill, picture, pictureAltTexts, readDeck, readWithMap, table, textBox } from "./helpers.mjs";

const codes = (result) => result.flags.map((flag) => flag.code);
const slideTexts = (bytes) => readDeck(bytes).map((slide) => slide.texts.join(" | "));

// A cover, three slides per store (figures with a table, notes, promo) and an end slide.
const storeDeck = () => buildDeck([
  [textBox(2, ["Cover"])],
  [textBox(2, ["Store {{name}}: figures"]), table(3, [["Metric", "Now"], ["Sales", "{{sales}}"]])],
  [textBox(2, ["Store {{name}}: notes"]), textBox(3, ["{{notes}}"])],
  [textBox(2, ["Store {{name}}: promo"]), textBox(3, ["Promo: {{promo.title}}"])],
  [textBox(2, ["End"])],
]);

const storeMap = (extra = {}) => checkTemplateMap({
  slides: [
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: figures" } },
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: notes" } },
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: promo" }, when: "{{promo}}", ...extra },
  ],
});

const stores = [
  { name: "North", sales: "$9", notes: "Busy", promo: { title: "Socks" } },
  { name: "South", sales: "$7", notes: "Quiet", errors: ["notes"] },
  { name: "East", sales: "$5", notes: "New", promo: { title: "Caps" } },
];

test("a group copies its slides together per item, item by item, and `when` skips an item's slide", () => {
  const result = fill(storeDeck(), storeMap(), { stores });
  assert.deepEqual(slideTexts(result.bytes), [
    "Cover",
    "Store North: figures", "Store North: notes | Busy", "Store North: promo | Promo: Socks",
    "Store South: figures", "Store South: notes | [QC] Quiet",
    "Store East: figures", "Store East: notes | New", "Store East: promo | Promo: Caps",
    "End",
  ]);
  const tables = readDeck(result.bytes).map((slide) => slide.tables[0]?.[1]).filter(Boolean);
  assert.deepEqual(tables, [["Sales", "$9"], ["Sales", "$7"], ["Sales", "$5"]]);
  assert.deepEqual(codes(result), ["field_failed_check"]);
  assert.equal(result.flags[0].slide, 6);
  assert.equal(result.slides, 10);
});

test("the first item that has a slide fills the template slide itself, at the group's place", () => {
  const result = fill(storeDeck(), storeMap(), { stores: [stores[1], stores[0]] });
  assert.deepEqual(slideTexts(result.bytes), [
    "Cover",
    "Store South: figures", "Store South: notes | [QC] Quiet",
    "Store North: figures", "Store North: notes | Busy", "Store North: promo | Promo: Socks",
    "End",
  ]);
});

test("a slide no item has is removed and flagged as info", () => {
  const result = fill(storeDeck(), storeMap(), { stores: [stores[1]] });
  assert.deepEqual(slideTexts(result.bytes), ["Cover", "Store South: figures", "Store South: notes | [QC] Quiet", "End"]);
  assert.deepEqual(codes(result), ["slide_removed", "field_failed_check"]);
  assert.equal(result.flags[0].severity, "info");
  assert.match(result.flags[0].message, /no item of `stores`/);
});

test("`when` on a plain duplicate rule, and on a for_each rule that fills existing slides", () => {
  const deck = buildDeck([[textBox(2, ["Store {{name}}"]), textBox(3, ["{{sales}}"])], [textBox(2, ["Report North"]), textBox(3, ["old"])], [textBox(2, ["Report South"]), textBox(3, ["old"])]]);
  const map = checkTemplateMap({
    slides: [
      { for_each: "stores", duplicate: true, when: "{{sales}}", label: "{{name}}", match: { title: "Store {{name}}" } },
      { for_each: "stores", when: "{{sales}}", label: "{{name}}", match: { title: "Report {{name}}" }, shapes: [{ find: { text: "old" }, text: "{{sales}}" }] },
    ],
  });
  const result = fill(deck, map, { stores: [{ name: "North" }, { name: "South", sales: "$7" }, { name: "West" }] });
  assert.deepEqual(slideTexts(result.bytes), ["Store South | $7", "Report North | old", "Report South | $7"]);
  assert.deepEqual(result.flags, [], "West has no slide and no sales: skipped, not missing");
});

test("an empty list keeps the group's template slides and flags it", () => {
  const result = fill(storeDeck(), storeMap(), { stores: [] });
  assert.equal(readDeck(result.bytes).length, 5);
  assert.deepEqual(codes(result).filter((code) => code === "no_items"), ["no_items", "no_items", "no_items"]);
});

test("a group slide the template lacks is flagged and the others are still copied", () => {
  const deck = buildDeck([[textBox(2, ["Store {{name}}: figures"])], [textBox(2, ["Store {{name}}: notes"]), textBox(3, ["{{notes}}"])]]);
  const result = fill(deck, storeMap(), { stores: [stores[0], stores[2]] });
  assert.deepEqual(slideTexts(result.bytes), ["Store North: figures", "Store North: notes | Busy", "Store East: figures", "Store East: notes | New"]);
  assert.deepEqual(codes(result), ["slide_missing"]);
});

test("read takes a grouped deck back per item; `when` skips items whose value says so", () => {
  const filled = fill(storeDeck(), checkTemplateMap({ slides: [
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: notes" } },
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: promo" }, when: "{{promo}}" },
  ] }), { stores }).bytes;
  const readMap = checkTemplateMap({ slides: [
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: notes" }, shapes: [{ find: { pattern: "^(?!Store)" }, text: "{{notes}}" }] },
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: promo" }, when: "{{promo}}", shapes: [{ find: { starts_with: "Promo:" }, replace: { pattern: "(?<=Promo: ).*", with: "{{promo_title}}" } }] },
  ] });
  // `promo` unknown (not in the values): read where there is a slide, no flag where there is none.
  const result = readWithMap(filled, readMap, { stores: [{ name: "North" }, { name: "South" }, { name: "East", promo: false }] });
  assert.deepEqual(result.values.stores.map((store) => [store.notes, store.promo_title]), [["Busy", "Socks"], ["[QC] Quiet", undefined], ["New", undefined]]);
  assert.deepEqual(result.flags, []);
});

test("the map checks group and when", () => {
  const bad = [
    [{ slides: [{ match: { title: "x" }, group: "g" }] }, /`group` needs `for_each` and `duplicate: true`/],
    [{ slides: [{ match: { title: "x" }, when: "{{a}}" }] }, /`when` needs `for_each`/],
    [{ slides: [{ match: { title: "x" }, for_each: "a", when: "" }] }, /when must be a non-empty text/],
    [{ slides: [
      { match: { title: "x" }, for_each: "a", duplicate: true, group: "g" },
      { match: { title: "y" }, for_each: "b", duplicate: true, group: "g" },
    ] }, /group `g`: every rule must list the same `for_each`/],
  ];
  for (const [map, message] of bad) assert.throws(() => checkTemplateMap(map), message);
});

test("`variant` keeps the picture whose alt text is the item's and removes the others", () => {
  const deck = buildDeck([[textBox(2, ["Store {{name}}"]), picture(3, "flag North"), picture(4, "flag South"), picture(5, "logo")]]);
  const map = checkTemplateMap({ slides: [{
    for_each: "stores", duplicate: true, label: "{{name}}", match: { title: "Store {{name}}" },
    shapes: [{ find: { alt_pattern: "^flag " }, variant: "flag {{name}}" }],
  }] });
  const result = fill(deck, map, { stores: [{ name: "South" }, { name: "North" }, { name: "West" }] });
  assert.deepEqual(pictureAltTexts(result.bytes), [["flag South", "logo"], ["flag North", "logo"], ["flag North", "flag South", "logo"]]);
  assert.deepEqual(codes(result), ["shape_missing"]);
  assert.match(result.flags[0].message, /West: no box of alt_pattern "\^flag " has the alt text "flag West"; all are kept/);
});

test("the map checks variant and alt_pattern", () => {
  assert.throws(() => checkTemplateMap({ slides: [{ match: { index: 1 }, shapes: [{ find: { alt_pattern: "(" }, variant: "x" }] }] }), /alt_pattern is not a valid regular expression/);
  assert.throws(() => checkTemplateMap({ slides: [{ match: { index: 1 }, shapes: [{ find: { text: "x" }, variant: "" }] }] }), /variant must be a non-empty text/);
});

test("two layouts of a slide, told apart by contains and lacks, chosen per item by when", () => {
  const deck = buildDeck([
    [textBox(2, ["Store {{name}}: promo"]), textBox(3, ["First: {{first}}"]), textBox(4, ["SECOND: {{second}}"])],
    [textBox(2, ["Store {{name}}: promo"]), textBox(3, ["Only: {{first}}"])],
  ]);
  const map = checkTemplateMap({ slides: [
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: promo", contains: "SECOND" }, when: "{{second}}" },
    { for_each: "stores", duplicate: true, group: "store", label: "{{name}}", match: { title: "Store {{name}}: promo", lacks: "SECOND" }, when: "{{only_one}}" },
  ] });
  const result = fill(deck, map, { stores: [{ name: "North", first: "a", second: "b" }, { name: "South", first: "c", only_one: true }] });
  assert.deepEqual(slideTexts(result.bytes), ["Store North: promo | First: a | SECOND: b", "Store South: promo | Only: c"]);
  assert.deepEqual(result.flags, []);
});
