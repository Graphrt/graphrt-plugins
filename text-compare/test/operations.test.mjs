import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";
import { extractNumbers } from "../lib/numbers.mjs";

const run = createOperationRunner(pluginDefinition, {});
const compare = async (args) => (await run("compare", args, { source: "node" })).data;

const WRITTEN = [
  { title: "Indonesia", status: "Indonesia converted 486 customers (18.16%) and drove USD 53,088 in sales. Keep the winback flow." },
  { title: "Philippines", status: "The Philippines converted 212 customers, 12.1% of all customers." },
  { title: "Vietnam", status: "Vietnam had 90 customers." },
];
const REFERENCE = [
  "# Lead notes",
  "## Indonesia",
  "CRM converted 486 customers, 18.16% of customers, USD 53088 in sales. Winback stays on.",
  "## Philippines",
  "212 customers converted and 14.0% of customers.",
  "## Malaysia",
  "Not run this month.",
].join("\n");

test("manifest: local only, no env, both operations are nodes", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.permissions.network, false);
  assert.deepEqual(manifest.nodes.map((node) => node.kind), ["text-compare.compare", "text-compare.render_report"]);
});

test("numbers are normalised and small counts are left out", () => {
  assert.deepEqual(extractNumbers("486 customers (18.16%) drove USD 53,088, 3 stores"), ["486", "18.16%", "53088"]);
  assert.deepEqual(extractNumbers("up 7 and 12"), ["12"]);
  assert.deepEqual(extractNumbers("5%", 10), ["5%"]);
});

test("compare matches entries by name and says which numbers each side has alone", async () => {
  const data = await compare({ actual: WRITTEN, reference: REFERENCE });
  const byName = Object.fromEntries(data.entries.map((entry) => [entry.entry, entry]));

  assert.equal(byName.Indonesia.status, "same_numbers");
  assert.deepEqual(byName.Indonesia.numbers_shared, ["486", "18.16%", "53088"]);
  assert.equal(byName.Philippines.status, "different_numbers");
  assert.deepEqual(byName.Philippines.numbers_only_actual, ["12.1%"]);
  assert.deepEqual(byName.Philippines.numbers_only_reference, ["14%"]);
  assert.equal(byName.Vietnam.status, "no_reference");
  assert.deepEqual(data.summary, { entries: 3, same_numbers: 1, different_numbers: 1, no_reference: 1, only_in_reference: ["Malaysia"], with_rubric_issues: 0 });
});

test("the markdown report has the table and both texts and never a raw pipe in a cell", async () => {
  const data = await compare({ actual: [{ title: "A|B", status: "Sales 120 | 130." }], reference: "## A|B\nSales 120.", report_title: "Evaluation of October" });
  assert.match(data.markdown, /^# Evaluation of October/);
  assert.match(data.markdown, /\| A\\\|B \|/);
  assert.match(data.markdown, /Written:[\s\S]*Reference:/);
});

test("a rubric flags missing, forbidden and too long texts", async () => {
  const data = await compare({
    actual: [{ title: "Indonesia", status: "Sales rose; then fell." }],
    reference: [{ title: "indonesia", status: "Sales rose." }],
    rubric: { require: ["recommend"], forbid: [";"], max_words: 3 },
  });
  assert.deepEqual(data.entries[0].rubric_issues, ['missing "recommend"', 'has ";"', "4 words, more than 3"]);
  assert.equal(data.summary.with_rubric_issues, 1);
});

test("bad input is refused with invalid_input", async () => {
  await assert.rejects(compare({ actual: 5, reference: "## A\nx" }), (error) => error.kind === "invalid_input");
  await assert.rejects(compare({ actual: [{ title: "A" }], reference: "## A\nx" }), (error) => error.kind === "invalid_input" && /status/.test(error.message));
  await assert.rejects(compare({ actual: [{ title: "A", status: "x".repeat(20001) }], reference: [] }), (error) => error.kind === "invalid_input");
});

test("render_report lists flags, objects with a message and an empty section", async () => {
  const { data } = await run("render_report", {
    report_title: "QC of 2026-10",
    sections: [
      { heading: "Checks run", items: ["no countries", "no orders per country"] },
      { heading: "Flags", items: [{ severity: "warning", section: "Vietnam", message: "No orders for Vietnam" }] },
      { heading: "Unsupported numbers", items: [] },
      { heading: "Note", text: "Reviewed by the owner." },
    ],
  }, { source: "node" });
  assert.equal(
    data.markdown,
    "# QC of 2026-10\n\n## Checks run\n\n- no countries\n- no orders per country\n\n## Flags\n\n- warning: Vietnam: No orders for Vietnam\n\n## Unsupported numbers\n\nNone.\n\n## Note\n\nReviewed by the owner.\n",
  );
  await assert.rejects(run("render_report", { report_title: "x", sections: [{ items: [] }] }, { source: "node" }), (error) => error.kind === "invalid_input");
});
