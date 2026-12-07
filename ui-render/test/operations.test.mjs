import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";
import { humanizeKey, inferColumns, seriesFromRows, summarizeForModel } from "../operations/ui-operations.mjs";

const runOperation = createOperationRunner(pluginDefinition, {});
const asNode = { source: "node" };

test("show_chart builds a chart block from categories and series", async () => {
  const { data } = await runOperation("show_chart", {
    chart_type: "bar", heading: "Sales", x_values: ["Jan", "Feb"], series: [{ name: "2026", values: [120, 150] }],
    y_format: "currency", currency: "IDR", subtitle: "",
  }, asNode);
  assert.deepEqual(data, {
    $ui: "chart", version: 1, type: "bar", title: "Sales",
    x: { values: ["Jan", "Feb"] }, y: { format: "currency", currency: "IDR" }, series: [{ name: "2026", values: [120, 150] }],
  });
});

test("show_chart turns rows into series, numbers given as strings included", async () => {
  const rows = [{ month: "Jan", revenue: "1200", orders: 10 }, { month: "Feb", revenue: 1500, orders: null }];
  const { data } = await runOperation("show_chart", { chart_type: "line", rows, x_key: "month", y_keys: ["revenue", "orders"] }, asNode);
  assert.deepEqual(data.x.values, ["Jan", "Feb"]);
  assert.deepEqual(data.series, [{ name: "Revenue", values: [1200, 1500] }, { name: "Orders", values: [10, null] }]);
});

test("show_chart explains what to fix", async () => {
  const mismatch = { chart_type: "bar", x_values: ["a", "b"], series: [{ name: "s", values: [1] }] };
  await assert.rejects(runOperation("show_chart", mismatch, asNode), { kind: "invalid_input", message: /one value \(or null\) per category/ });
  await assert.rejects(runOperation("show_chart", { chart_type: "radar", x_values: ["a"], series: [] }, asNode), { kind: "invalid_input" });
  await assert.rejects(runOperation("show_chart", { chart_type: "bar" }, asNode), { message: /x_values and series, or rows/ });
  const both = { chart_type: "bar", rows: [{ a: 1 }], x_key: "a", y_keys: ["a"], x_values: ["a"] };
  await assert.rejects(runOperation("show_chart", both, asNode), { message: /not both/ });
  await assert.rejects(runOperation("show_chart", { chart_type: "bar", rows: [{ m: "Jan", n: "lots" }], x_key: "m", y_keys: ["n"] }, asNode), {
    message: /rows\[0\]\.n is `lots`, not a number/,
  });
});

test("show_table infers columns when none are given", async () => {
  const rows = [{ product: "Kopi", units_sold: 12 }, { product: "Teh", units_sold: 7, note: "promo" }];
  const { data } = await runOperation("show_table", { rows, heading: "Products" }, asNode);
  assert.deepEqual(data.columns, [
    { key: "product", label: "Product" },
    { key: "units_sold", label: "Units sold", format: "number" },
    { key: "note", label: "Note" },
  ]);
  assert.equal(data.title, "Products");
  await assert.rejects(runOperation("show_table", { rows: [{}] }, asNode), { message: /no fields/ });
});

test("show_stats and show_adaptive_card validate their payloads", async () => {
  const { data } = await runOperation("show_stats", { items: [{ label: "Orders", value: 12, delta: 3 }] }, asNode);
  assert.equal(data.$ui, "stats");
  await assert.rejects(runOperation("show_stats", { items: [{ label: "Orders", value: { n: 1 } }] }, asNode), { kind: "invalid_input" });
  const card = { type: "AdaptiveCard", version: "1.5", body: [{ type: "TextBlock", text: "Hello ${name}" }] };
  await assert.rejects(runOperation("show_adaptive_card", { card }, asNode), { message: /template expressions/ });
  const cardFromTemplate = JSON.stringify({ type: "AdaptiveCard", version: "1.5", body: [{ type: "TextBlock", text: "Hi" }] });
  const { data: block } = await runOperation("show_adaptive_card", { card: cardFromTemplate }, asNode);
  assert.equal(block.card.body[0].text, "Hi", "a JSON string from a workflow template is parsed");
});

test("show_diagram builds a Mermaid diagram block and explains what to remove", async () => {
  const source = "flowchart TD\n  A[Customer asks] --> B{In stock?}\n  B -- Yes --> C[Take order]";
  const { data } = await runOperation("show_diagram", { source, heading: "Order flow", fallback_text: "The bot checks stock, then takes the order." }, asNode);
  assert.deepEqual(data, { $ui: "diagram", version: 1, title: "Order flow", fallback_text: "The bot checks stock, then takes the order.", syntax: "mermaid", source });
  const fenced = await runOperation("show_diagram", { source: "```mermaid\n" + source + "\n```" }, asNode);
  assert.equal(fenced.data.source, source, "a ```mermaid fence around the source is dropped");
  await assert.rejects(runOperation("show_diagram", { source: source + "\n  click A call alert()" }, asNode), { kind: "invalid_input", message: /line 4: `click` statements/ });
  await assert.rejects(runOperation("show_diagram", { source: source + "\n  style A fill:#f00" }, asNode), { message: /the host colours the diagram/ });
  await assert.rejects(runOperation("show_diagram", { source: "A --> B" }, asNode), { message: /must start with a diagram type/ });
  await assert.rejects(runOperation("show_diagram", {}, asNode), { kind: "invalid_input" });
});

test("the model gets a summary, not the data", () => {
  const chart = { $ui: "chart", type: "bar", title: "Sales", x: { values: ["a", "b"] }, series: [{ name: "s", values: [1, 2] }] };
  assert.equal(summarizeForModel(chart), 'Shown to the user: bar chart "Sales" with 1 series over 2 categories. They can see it, so do not repeat its contents; add only your conclusions.');
  assert.match(summarizeForModel({ $ui: "table", rows: [{}], columns: [{}, {}] }), /table with 1 row and 2 columns/);
  assert.match(summarizeForModel({ $ui: "stats", items: [{}] }), /1 KPI tile\./);
  assert.match(summarizeForModel({ $ui: "adaptive_card", title: "Refund" }), /Adaptive Card "Refund"/);
  assert.match(summarizeForModel({ $ui: "diagram", title: "Order flow", source: "flowchart TD\n A --> B" }), /flowchart diagram "Order flow"/);
});

test("helpers", () => {
  assert.equal(humanizeKey("monthlyRevenue"), "Monthly revenue");
  assert.equal(humanizeKey("units-sold"), "Units sold");
  assert.deepEqual(inferColumns([{ a: 1 }, { a: null }]), [{ key: "a", label: "A", format: "number" }]);
  assert.throws(() => seriesFromRows([{ a: 1 }], "a", ["b"]), /no row has the field `b`/);
});

test("manifest: local only, five nodes and tools", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.deepEqual(manifest.permissions, { network: false, secrets: false, env: [] });
  assert.deepEqual(manifest.tools.map((tool) => tool.name), ["show_adaptive_card", "show_chart", "show_table", "show_stats", "show_diagram"]);
  assert.deepEqual(manifest.nodes.map((node) => node.kind), ["ui-render.show_adaptive_card", "ui-render.show_chart", "ui-render.show_table", "ui-render.show_stats", "ui-render.show_diagram"]);
});

test("show_adaptive_card and show_table refuse absurdly deep nesting with a plain error, not a stack overflow", async () => {
  let deepElement = { type: "TextBlock", text: "x" };
  for (let level = 0; level < 20000; level += 1) deepElement = { type: "Container", items: [deepElement] };
  await assert.rejects(runOperation("show_adaptive_card", { card: { type: "AdaptiveCard", version: "1.5", body: [deepElement] } }, asNode), { kind: "invalid_input", message: /nested too deeply/ });
  let deepValue = [];
  for (let level = 0; level < 50000; level += 1) deepValue = [deepValue];
  await assert.rejects(runOperation("show_table", { rows: [{ a: deepValue }] }, asNode), { kind: "invalid_input" });
});
