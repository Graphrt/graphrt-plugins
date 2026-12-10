import { test } from "node:test";
import assert from "node:assert/strict";
import { fillDeck } from "../lib/fill-deck.mjs";
import { checkTemplateMap } from "../lib/template-map.mjs";
import { staleKind } from "../lib/stale-text.mjs";
import { buildDeck, table, textBox } from "./helpers.mjs";

const DECK = () => buildDeck([
  [textBox(2, ["September 2026"]), textBox(3, ["CRM converted 486 customers"]), textBox(4, ["© 2026 Kestrel Retail Group"]), textBox(5, ["Thank you"])],
  [table(6, [["Metric", "Value"], ["Sales", "45043.47"], ["Name", "x"]])],
]);

const MAP = checkTemplateMap({ version: 1, slides: [{ name: "headline", match: { index: 1 }, shapes: [{ find: { starts_with: "CRM converted" }, text: "CRM converted 461 customers" }] }] });

test("report_unchanged flags the texts left as the template has them that name a period or figures", () => {
  const result = fillDeck({ bytes: DECK(), map: MAP, values: {}, reportUnchanged: true });
  const flags = result.flags.filter((flag) => flag.code === "unchanged_text");

  assert.equal(flags.length, 2, JSON.stringify(flags));
  assert.match(flags[0].message, /"September 2026".*names a month or a year/);
  assert.equal(flags[0].slide, 1);
  assert.match(flags[1].message, /"45043\.47".*figures/);
  assert.equal(flags[1].slide, 2);
  assert.ok(flags.every((flag) => flag.severity === "warn"));
});

test("a text the fill changed, a notice and a text with no period or figures are not flagged", () => {
  const result = fillDeck({ bytes: DECK(), map: MAP, values: {}, reportUnchanged: true });
  const messages = result.flags.map((flag) => flag.message).join("\n");

  assert.doesNotMatch(messages, /461|Kestrel|Thank you/);
});

test("without the option nothing is flagged for unchanged texts", () => {
  const result = fillDeck({ bytes: DECK(), map: MAP, values: {} });

  assert.equal(result.flags.filter((flag) => flag.code === "unchanged_text").length, 0);
});

test("more than the cap of unchanged texts end with one line saying how many more", () => {
  const boxes = Array.from({ length: 45 }, (_, index) => textBox(index + 2, [`Sales of October ${index}`]));
  const result = fillDeck({ bytes: buildDeck([boxes]), map: null, values: {}, reportUnchanged: true });
  const flags = result.flags.filter((flag) => flag.code === "unchanged_text");

  assert.equal(flags.length, 41);
  assert.match(flags.at(-1).message, /^5 more texts/);
});

test("staleKind tells a period from figures from a plain text", () => {
  assert.equal(staleKind("Laporan Oktober"), "period");
  assert.equal(staleKind("Sep 2026 review"), "period");
  assert.equal(staleKind("Open rate: 47.87%"), "figures");
  assert.equal(staleKind("1,234 orders"), "figures");
  assert.equal(staleKind("Top 3 campaigns, may drive sales"), null);
  assert.equal(staleKind("(c) 2026 Company"), null);
});

test("a text the fill wrote with the value the template already had is this month's, not last month's", () => {
  // Round 30: the Uplift table of a deck was filled from the workbook, whose control group (2,600 customers) is the same as last
  // month's: every such cell was flagged as the template's text. A box and a cell the map writes are not flagged, one it does not write is.
  const map = checkTemplateMap({
    version: 1,
    slides: [
      { match: { index: 1 }, shapes: [{ find: { starts_with: "CRM converted" }, text: "CRM converted 486 customers" }] },
      { match: { index: 2 }, tables: [{ find: { contains: "Metric" }, label_column: 1, first_column: 2, rows: { Sales: "{{sales}}" } }] },
    ],
  });
  const result = fillDeck({ bytes: DECK(), map, values: { sales: ["45043.47"] }, reportUnchanged: true });
  const flags = result.flags.filter((flag) => flag.code === "unchanged_text");

  assert.equal(flags.length, 1, JSON.stringify(flags));
  assert.match(flags[0].message, /"September 2026"/, "the month nobody wrote stays flagged");
});
