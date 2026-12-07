import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";

const run = createOperationRunner(pluginDefinition, {});
const call = async (name, args, source = "tool") => (await run(name, args, { source })).data;

test("manifest: offline, five read-only tools", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.permissions.network, false);
  assert.deepEqual(manifest.tools.map((tool) => tool.name), ["compare_periods", "target_status", "summarize_series", "find_anomalies", "abc_analysis"]);
  assert.ok(manifest.tools.every((tool) => tool.effects.join() === "read"));
});

test("compare_periods: up is better for sales, worse for costs; a zero base has no percentage", async () => {
  const sales = await call("compare_periods", { current: 120, previous: 100 });
  assert.deepEqual([sales.change, sales.change_percent, sales.direction, sales.verdict], [20, 20, "up", "better"]);
  assert.equal((await call("compare_periods", { current: 120, previous: 100, higher_is_better: false })).verdict, "worse");
  assert.equal((await call("compare_periods", { current: 5, previous: 5 })).verdict, "unchanged");
  const zero = await call("compare_periods", { current: 5, previous: 0 });
  assert.equal(zero.change_percent, null);
  assert.match(zero.note, /earlier value is 0/);
  assert.equal((await call("compare_periods", { current: 50, previous: 100 })).change_percent, -50);
});

test("target_status: traffic light, pace and projection", async () => {
  assert.equal((await call("target_status", { actual: 100, target: 100 })).status, "green");
  assert.equal((await call("target_status", { actual: 85, target: 100 })).status, "amber");
  const red = await call("target_status", { actual: 50, target: 100 });
  assert.deepEqual([red.status, red.attainment_percent, red.gap], ["red", 50, 50]);
  const pace = await call("target_status", { actual: 30, target: 100, elapsed_percent: 40 });
  assert.equal(pace.pace.expected_by_now, 40);
  assert.equal(pace.pace.ahead_of_pace, -10);
  assert.equal(pace.pace.projected_at_period_end, 75);
});

test("target_status for costs: lower is better", async () => {
  assert.equal((await call("target_status", { actual: 90, target: 100, higher_is_better: false })).status, "green");
  assert.equal((await call("target_status", { actual: 200, target: 100, higher_is_better: false })).status, "red");
  assert.equal((await call("target_status", { actual: 50, target: 100, higher_is_better: false, elapsed_percent: 25 })).pace.projected_at_period_end, 200);
  await assert.rejects(call("target_status", { actual: -5, target: 10, higher_is_better: false }), { message: /0 or more/ });
  assert.equal((await call("target_status", { actual: 0, target: 100, higher_is_better: false })).status, "green");
  await assert.rejects(call("target_status", { actual: 1, target: 0 }), { message: /cannot be 0/ });
  await assert.rejects(call("target_status", { actual: 1, target: 1, green_at_percent: 70, amber_at_percent: 90 }), { kind: "invalid_input" });
  await assert.rejects(call("target_status", { actual: 1, target: 1, elapsed_percent: 0 }), { kind: "invalid_input" });
});

test("summarize_series: known statistics", async () => {
  const result = await call("summarize_series", { values: [10, 20, 30, 40] });
  assert.deepEqual([result.count, result.sum, result.mean, result.median, result.min, result.max], [4, 100, 25, 25, 10, 40]);
  assert.equal(result.stdev, 12.91);
  assert.equal(result.first_to_last_change_percent, 300);
  assert.deepEqual(result.period_changes_percent, [100, 50, 33.3]);
  assert.equal((await call("summarize_series", { values: [7] })).stdev, 0);
  assert.equal((await call("summarize_series", { values: "[1, 2, 3]" }, "node")).median, 2);
  await assert.rejects(call("summarize_series", { values: [] }), { kind: "invalid_input" });
});

test("find_anomalies: a spike and a drop are found by both methods", async () => {
  const values = [100, 102, 98, 101, 99, 100, 250, 103, 97, 5];
  const iqr = await call("find_anomalies", { values });
  assert.deepEqual(iqr.anomalies, [{ index: 6, value: 250, direction: "high" }, { index: 9, value: 5, direction: "low" }]);
  const zscore = await call("find_anomalies", { values, method: "zscore", threshold: 2 });
  assert.ok(zscore.anomalies.some((anomaly) => anomaly.value === 250));
  assert.equal((await call("find_anomalies", { values: [1, 2, 3, 4, 5, 6] })).count, 0);
  await assert.rejects(call("find_anomalies", { values: [1, 2, 3] }), { message: /at least 4/ });
});

test("abc_analysis: classes by cumulative share", async () => {
  const items = [{ name: "a", value: 700 }, { name: "b", value: 150 }, { name: "c", value: 100 }, { name: "d", value: 40 }, { name: "e", value: 10 }];
  const result = await call("abc_analysis", { items });
  assert.equal(result.total, 1000);
  assert.deepEqual(result.items.map((item) => item.class), ["A", "A", "B", "C", "C"]);
  assert.deepEqual(result.classes, { A: 2, B: 1, C: 2 });
  assert.equal(result.items[1].cumulative_percent, 85);
  assert.equal((await call("abc_analysis", { items: [{ name: "x", value: "5" }] })).total, 5);
  await assert.rejects(call("abc_analysis", { items: [{ name: "x", value: -1 }] }), { message: /items\[0\]/ });
  await assert.rejects(call("abc_analysis", { items: [{ name: "x", value: 0 }] }), { message: /nothing to rank/ });
  await assert.rejects(call("abc_analysis", { items: [{ name: "x", value: 1 }], a_percent: 90, b_percent: 80 }), { kind: "invalid_input" });
});

test("zscore finds one huge outlier in a small series, and uses its own default threshold", async () => {
  const result = await call("find_anomalies", { values: [100, 100, 100, 100, 100, 100, 100, 100, 100, 10000], method: "zscore" });
  assert.deepEqual(result.anomalies, [{ index: 9, value: 10000, direction: "high" }]);
  assert.equal(result.threshold, 3);
  assert.equal((await call("find_anomalies", { values: [100, 102, 98, 101, 99, 100, 103, 97] , method: "zscore" })).count, 0);
});

test("summaries say when a change cannot be a percentage; empty or text values are refused", async () => {
  const one = await call("summarize_series", { values: [5] });
  assert.equal(one.first_to_last_change_percent, null);
  const zero = await call("summarize_series", { values: [0, 5, 10] });
  assert.match(zero.note, /earlier period was 0/);
  await assert.rejects(call("abc_analysis", { items: [{ name: "a", value: "" }] }), { kind: "invalid_input" });
  await assert.rejects(call("summarize_series", { values: [1e308, 1e308] }), { message: /too large/ });
});
