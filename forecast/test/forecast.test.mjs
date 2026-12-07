import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";

const run = createOperationRunner(pluginDefinition, {});
const call = async (args, source = "tool") => (await run("forecast_series", args, { source })).data;

test("manifest: offline, one read-only tool", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.permissions.network, false);
  assert.deepEqual(manifest.tools.map((tool) => [tool.name, tool.effects.join()]), [["forecast_series", "read"]]);
});

test("a straight line continues as a straight line, whatever the method", async () => {
  const values = [10, 20, 30, 40, 50, 60, 70, 80];
  for (const method of ["linear_trend", "holt_linear"]) {
    const result = await call({ values, periods_ahead: 3, method });
    assert.deepEqual(result.forecast.map((point) => point.value), [90, 100, 110]);
  }
  const auto = await call({ values, periods_ahead: 2 });
  assert.deepEqual(auto.forecast.map((point) => point.value), [90, 100]);
  assert.equal(auto.backtest.smape_percent < 1, true);
});

test("moving average predicts the mean of the last three", async () => {
  const result = await call({ values: [1, 2, 3, 4, 5, 9], method: "moving_average", periods_ahead: 2 });
  assert.deepEqual(result.forecast.map((point) => point.value), [6, 6]);
  assert.equal(result.method, "moving_average");
});

test("seasonal data: a yearly pattern is picked up when the season length is given", async () => {
  const season = [100, 120, 90, 150];
  const values = [...season, ...season, ...season].map((value, index) => value + index * 2);
  const result = await call({ values, periods_ahead: 4, season_length: 4 });
  assert.equal(result.method, "seasonal_trend");
  const expected = [0, 1, 2, 3].map((position) => season[position] + (12 + position) * 2);
  result.forecast.forEach((point, index) => assert.ok(Math.abs(point.value - expected[index]) <= 2, `${point.value} vs ${expected[index]}`));
  assert.ok(result.forecast.every((point) => point.low <= point.value && point.value <= point.high));
});

test("forecasts are not negative for sales unless asked", async () => {
  const falling = [50, 40, 30, 20, 10, 5];
  assert.ok((await call({ values: falling, periods_ahead: 5, method: "linear_trend" })).forecast.every((point) => point.value >= 0));
  assert.ok((await call({ values: falling, periods_ahead: 5, method: "linear_trend", non_negative: false })).forecast.some((point) => point.value < 0));
});

test("short history gives warnings, not an error; too short is explained", async () => {
  const short = await call({ values: [5, 6, 7] });
  assert.ok(short.warnings.some((warning) => /Very little history/.test(warning)));
  assert.equal(short.backtest, null);
  assert.equal(short.forecast[0].low, undefined);
  await assert.rejects(call({ values: [1, 2] }), { kind: "invalid_input", message: /at least 3/ });
});

test("season problems are explained", async () => {
  await assert.rejects(call({ values: [1, 2, 3, 4, 5, 6], method: "seasonal_trend", season_length: 12 }), { message: /two full seasons/ });
  const ignored = await call({ values: [1, 2, 3, 4, 5, 6], season_length: 12 });
  assert.ok(ignored.warnings.some((warning) => /Seasonality ignored/.test(warning)));
  await assert.rejects(call({ values: [1, 2, 3, 4], method: "seasonal_trend" }), { kind: "invalid_input" });
});

test("inputs from workflow templates: strings and JSON text are accepted; junk is refused", async () => {
  const result = await call({ values: "[10, 20, 30, 40]", periods_ahead: "2", method: "linear_trend" }, "node");
  assert.deepEqual(result.forecast.map((point) => point.value), [50, 60]);
  await assert.rejects(call({ values: [1, "x", 3] }), { kind: "invalid_input" });
  await assert.rejects(call({ values: [1, 2, 3], periods_ahead: 500 }), { kind: "invalid_input" });
  await assert.rejects(call({}), { kind: "invalid_input" });
});

test("two full seasons are enough for auto to try the seasonal method", async () => {
  const season = [100, 140, 90, 160, 110, 150];
  const values = [...season, ...season.map((value) => value + 12)];
  const result = await call({ values, season_length: 6, periods_ahead: 6 });
  assert.equal(result.method, "seasonal_trend");
  assert.notEqual(result.backtest, null);
});

test("clamping, perfect fits and ignored seasons are reported, not hidden", async () => {
  const falling = await call({ values: [50, 40, 30, 20, 10, 5], periods_ahead: 3, method: "linear_trend" });
  assert.ok(falling.warnings.some((warning) => /shown as 0/.test(warning)));
  const perfect = await call({ values: [10, 20, 30, 40, 50, 60, 70, 80], method: "linear_trend" });
  assert.ok(perfect.warnings.some((warning) => /no width/.test(warning)));
  const ignored = await call({ values: Array.from({ length: 30 }, (_, index) => index), method: "linear_trend", season_length: 7 });
  assert.ok(ignored.warnings.some((warning) => /season_length was not used/.test(warning)));
  await assert.rejects(call({ values: [1e300, 2e300, 3e300] }), { message: /too large/ });
});
