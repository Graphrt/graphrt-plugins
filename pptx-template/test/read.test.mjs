import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkTemplateMap } from "../lib/template-map.mjs";
import { AS_NODE, AS_TOOL, buildDeck, fill, paragraph, readWithMap, run, table, textBox, withDeckRunner } from "./helpers.mjs";

const MONTH = "(January|February|March|April|May|June|July|August|September|October|November|December) \\d{4}";

// A fictitious shop deck: a title slide with the month, one slide per store and a summary slide.
function storeSlide(store) {
  return [
    textBox(2, [`Store report - ${store.name}`], { y: 0.3 }),
    textBox(3, [`<a:p>${run(store.headline[0])}<a:br/>${run(store.headline[1])}</a:p>`], { y: 1 }),
    table(4, [["Metric", ...store.columns], ["Revenue", ...store.revenue], ["Orders", ...store.orders]], { y: 2.2 }),
    textBox(5, [
      paragraph(run("Highlights:", { bold: true })),
      ...store.highlights,
      paragraph(run("Risks: ", { bold: true }), run(store.risks)),
    ], { x: 6, y: 1 }),
    textBox(6, [
      paragraph(run("Topic: "), run(store.topic, { bold: true })),
      paragraph(run("Manager:"), run(" "), run(store.manager)),
      paragraph(run(store.footnote)),
    ], { x: 6, y: 3.5 }),
  ];
}

const KEMANG = {
  name: "Kemang", headline: ["Kemang grew 8%", "on weekend traffic."], columns: ["October", "September"],
  revenue: ["$52,400", "$48,100"], orders: ["1,180", "1,090"], highlights: ["Coffee sales grew.", "Two new baristas started."],
  risks: "Milk prices rose.", topic: "Weekend promo", manager: "Rina", footnote: "Footnote: prices in USD.",
};
const DAGO = {
  name: "Dago", headline: ["Dago held steady", "through the rainy weeks."], columns: ["October", "September"],
  revenue: ["$31,900", "$32,300"], orders: ["870", "880"], highlights: ["Pastry sales doubled."],
  risks: "A road closure cut foot traffic.", topic: "Rainy day bundle", manager: "Bayu", footnote: "Footnote: prices in USD.",
};

function shopDeck() {
  return buildDeck([
    [textBox(2, ["Monthly Store Report"], { y: 0.5 }), textBox(3, ["October 2026"], { y: 2 })],
    storeSlide(KEMANG),
    storeSlide(DAGO),
    [
      textBox(2, ["Summary"], { y: 0.3 }),
      textBox(3, [paragraph(run("Kemang", { bold: true }), run(" led the month.")), paragraph(run("Dago", { bold: true }), run(" kept its regulars."))], { y: 1.2 }),
      textBox(4, ["Prepared by the retail team"], { y: 4.5 }),
    ],
  ]);
}

const SHOP_MAP = checkTemplateMap({
  version: 1,
  slides: [
    { name: "title", match: { index: 1 }, shapes: [{ find: { pattern: MONTH }, replace: { pattern: MONTH, with: "{{month_name}}" } }] },
    {
      for_each: "stores",
      label: "{{name}}",
      match: { title: "Store report - {{name}}" },
      tables: [{
        find: { contains: "Metric" },
        label_column: 1,
        first_column: 2,
        rows: { Metric: "{{columns}}", Revenue: "{{metrics.revenue}}", Orders: { values: "{{metrics.orders}}" }, Note: "USD {{rate}}" },
      }],
      shapes: [
        { find: { near: { starts_with: "Store report" } }, text: "{{headline}}", anchor: "top", flag_if_changed: "headline changed" },
        { find: { starts_with: "Highlights:" }, underfill: true, paragraphs: [{ section: "Highlights:", text: "{{highlights}}" }, { section: "Risks:", text: "{{risks}}" }] },
        {
          find: { starts_with: "Topic:" },
          paragraphs: [
            { after: "Topic:", text: "{{topic}}" },
            { after: "Manager:", text: "{{manager}}" },
            { starts_with: "Footnote:", text: "{{footnote}}" },
            { index: 1, expect: ["Topic"] },
            { index: 9, text: "Prices in {{currency}}" },
          ],
        },
      ],
      checks: [{ find: { text: "Store report - {{name}}" }, message: "{{count}} title box" }],
    },
    { name: "summary", match: { title: "Summary" }, shapes: [{ find: { near: { text: "Summary" } }, paragraphs: [{ after: "Kemang", text: "{{summary.Kemang}}" }, { after: "Dago", text: "{{summary.Dago}}" }] }] },
  ],
});

const SELECT_STORES = { stores: [{ name: "Kemang" }, { name: "Dago" }] };

test("read returns the texts where the map would write, in the shape of the values fill takes", () => {
  const result = readWithMap(shopDeck(), SHOP_MAP, SELECT_STORES);
  assert.deepEqual(result.flags, []);
  assert.equal(result.slides, 4);
  assert.deepEqual(result.values, {
    month_name: "October 2026",
    stores: [
      {
        name: "Kemang",
        columns: ["October", "September"],
        metrics: { revenue: ["$52,400", "$48,100"], orders: ["1,180", "1,090"] },
        headline: "Kemang grew 8%\non weekend traffic.",
        highlights: "Coffee sales grew.\nTwo new baristas started.",
        risks: "Milk prices rose.",
        topic: "Weekend promo",
        manager: "Rina",
        footnote: "Footnote: prices in USD.",
      },
      {
        name: "Dago",
        columns: ["October", "September"],
        metrics: { revenue: ["$31,900", "$32,300"], orders: ["870", "880"] },
        headline: "Dago held steady\nthrough the rainy weeks.",
        highlights: "Pastry sales doubled.",
        risks: "A road closure cut foot traffic.",
        topic: "Rainy day bundle",
        manager: "Bayu",
        footnote: "Footnote: prices in USD.",
      },
    ],
    summary: { Kemang: "led the month.", Dago: "kept its regulars." },
  });
});

test("fill then read with the same map gives the filled values back", () => {
  const values = {
    month_name: "November 2026",
    stores: [
      {
        name: "Kemang",
        columns: ["November", "October"],
        metrics: { revenue: ["$58,200", "$52,400"], orders: ["1,310", "1,180"] },
        headline: "Kemang grew 11% on coffee.",
        highlights: "Cold brew launched.\nWeekend queues shortened.\nOne barista moved to Dago.",
        risks: "Rent goes up in January.\nThe espresso machine needs a service.",
        topic: "Cold brew launch",
        manager: "Rina",
        footnote: "Footnote: prices in IDR.",
      },
      {
        name: "Dago",
        columns: ["November", "October"],
        metrics: { revenue: ["$33,000", "$31,900"], orders: ["905", "870"] },
        headline: "Dago recovered after the road reopened.\nPastry stayed strong.",
        highlights: "Foot traffic is back.",
        risks: "None this month.",
        topic: "Back to campus",
        manager: "Bayu",
        footnote: "Footnote: prices in IDR.",
      },
    ],
    summary: { Kemang: "led again.", Dago: "came back." },
  };
  const filled = fill(shopDeck(), SHOP_MAP, values);
  const result = readWithMap(filled.bytes, SHOP_MAP, SELECT_STORES);
  assert.deepEqual(result.flags, []);
  assert.deepEqual(result.values, values);
});

test("a slide, box, paragraph or table row the deck lacks is left out and flagged", () => {
  const map = checkTemplateMap({
    slides: [
      { name: "cover", match: { title: "No such cover" }, shapes: [{ find: { text: "x" }, text: "{{cover}}" }] },
      { name: "appendix", match: { title: "Appendix" }, required: false, shapes: [{ find: { text: "x" }, text: "{{appendix}}" }] },
      {
        for_each: "stores",
        label: "{{name}}",
        match: { title: "Store report - {{name}}" },
        tables: [{ find: { contains: "Metric" }, label_column: 1, first_column: 2, rows: { Revenue: "{{revenue}}", Margin: "{{margin}}", Returns: { values: "{{returns}}", required: false } } }],
        shapes: [
          { find: { starts_with: "Weather" }, text: "{{weather}}" },
          { find: { starts_with: "Weather" }, required: false, text: "{{weather_note}}" },
          { find: { starts_with: "Topic:" }, paragraphs: [{ after: "Topic:", text: "{{topic}}" }, { after: "Staff:", text: "{{staff}}" }, { section: "Plans:", text: "{{plans}}", required: false }] },
        ],
      },
    ],
  });
  const result = readWithMap(shopDeck(), map, { stores: [{ name: "Kemang" }, { name: "Sudirman" }] });
  assert.deepEqual(result.flags.map((flag) => [flag.code, flag.severity, flag.slide]), [
    ["slide_missing", "error", 0],
    ["table_row_missing", "warn", 2],
    ["shape_missing", "warn", 2],
    ["paragraph_missing", "warn", 2],
    ["slide_missing", "error", 0],
  ]);
  assert.match(result.flags[1].message, /^Kemang: the table has no row "Margin"/);
  assert.match(result.flags[4].message, /^Sudirman: no slide matches title "Store report - Sudirman"/);
  assert.deepEqual(result.values, { stores: [{ name: "Kemang", revenue: ["$52,400", "$48,100"], topic: "Weekend promo" }, { name: "Sudirman" }] });
});

test("for_each needs its list in the values, and a reserved path is refused", () => {
  const map = checkTemplateMap({
    slides: [
      { for_each: "stores", match: { title: "Store report - {{name}}" }, shapes: [{ find: { starts_with: "Topic:" }, paragraphs: [{ after: "Topic:", text: "{{topic}}" }] }] },
      { match: { index: 1 }, shapes: [{ find: { pattern: MONTH }, text: "{{__proto__.polluted}}" }] },
    ],
  });
  const result = readWithMap(shopDeck(), map, {});
  assert.deepEqual(result.flags.map((flag) => flag.code), ["value_missing", "value_invalid"]);
  assert.deepEqual(result.values, {});
  assert.equal({}.polluted, undefined);
});

test("the read operation runs in the worker, needs a map and writes nothing", async () => {
  await withDeckRunner({ worker: true }, async ({ runOperation, inputDirectory, outputDirectory }) => {
    await writeFile(join(inputDirectory, "shop.pptx"), shopDeck());
    await writeFile(join(inputDirectory, "shop-map.json"), JSON.stringify({
      slides: [
        { match: { index: 1 }, shapes: [{ find: { pattern: MONTH }, replace: { pattern: MONTH, with: "{{month_name}}" } }] },
        { for_each: "stores", match: { title: "Store report - {{name}}" }, tables: [{ find: { contains: "Metric" }, label_column: 1, first_column: 2, rows: { Orders: "{{orders}}" } }] },
      ],
    }));
    const { data } = await runOperation("read", { template: "shop.pptx", map: "shop-map.json", values: { stores: [{ name: "Dago" }] } }, AS_TOOL);
    assert.deepEqual(data, { values: { month_name: "October 2026", stores: [{ name: "Dago", orders: ["870", "880"] }] }, flags: [], slides: 4 });
    await assert.rejects(runOperation("read", { template: "shop.pptx" }, AS_NODE), /`map` is required/);
    assert.deepEqual(await readdir(outputDirectory), []);
  });
});
