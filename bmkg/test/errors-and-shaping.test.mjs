import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

async function run(operationName, args, responses) {
  const recordingFetch = createRecordingFetch(responses);
  const runner = createOperationRunner(pluginDefinition, {}, { fetchImpl: recordingFetch });
  return { result: await runner(operationName, args, { source: "tool" }), calls: recordingFetch.calls };
}

test("list_recent_earthquakes adds shakemap_url to every record that has a shakemap file", async () => {
  const body = { Infogempa: { gempa: [{ Magnitude: "5.8", Shakemap: "a.mmi.jpg" }, { Magnitude: "5.1" }] } };
  const { result } = await run("list_recent_earthquakes", {}, [{ body }]);
  assert.equal(result.data[0].shakemap_url, "https://data.bmkg.go.id/DataMKG/TEWS/a.mmi.jpg");
  assert.equal(result.data[1].shakemap_url, undefined);
});

test("a 429 from BMKG is a rate_limited error", async () => {
  const responses = Array.from({ length: 5 }, () => ({ status: 429, body: { error: "Too many requests" }, headers: { "retry-after": "0" } }));
  await assert.rejects(run("get_latest_earthquake", {}, responses), (error) => error.kind === "rate_limited");
});

test("a 400 for a bad adm4 is invalid_input with BMKG's message and is not retried", async () => {
  const recordingFetch = createRecordingFetch([{ status: 400, body: { error: "Parameter adm tidak valid" } }]);
  const runner = createOperationRunner(pluginDefinition, {}, { fetchImpl: recordingFetch });
  await assert.rejects(runner("get_weather_forecast", { adm4: "31.71.03.1001" }, { source: "tool" }), (error) => error.message.includes("Parameter adm tidak valid"));
  assert.equal(recordingFetch.calls.length, 1);
});

test("a forecast with an unexpected shape is returned unchanged, not an empty list", async () => {
  const { result } = await run("get_weather_forecast", { adm4: "31.71.03.1001" }, [{ body: { lokasi: {}, data: [] } }]);
  assert.deepEqual(result.data, { lokasi: {}, data: [] });
});
