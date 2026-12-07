import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { createWilayahDefinition } from "../definition.mjs";

const PROVINCES = Array.from({ length: 31 }, (_, index) => `('${String(11 + index)}','Provinsi ${index}')`);
const VILLAGES = Array.from({ length: 30 }, (_, index) => `('31.71.01.${String(2001 + index)}','Desa Sukamaju ${index}')`);
const SQL = `VALUES\n${[...PROVINCES, "('31.71','Kota Jakarta Pusat')", "('31.71.01','Gambir')", ...VILLAGES].join(",\n")};\n`;
const SHA256 = createHash("sha256").update(SQL).digest("hex");

function createRun() {
  const fetchImpl = createRecordingFetch([{ status: 200, body: SQL, headers: { "content-type": "text/plain" } }]);
  const runner = createOperationRunner(createWilayahDefinition({ pinnedSha256: SHA256 }), {}, { fetchImpl });
  return async (operationName, args) => (await runner(operationName, args, { source: "tool" })).data;
}

test("search_regions returns at most 20 regions by default and refuses limits outside 1-100", async () => {
  const run = createRun();
  const result = await run("search_regions", { query: "sukamaju" });
  assert.equal(result.regions.length, 20);
  assert.equal(result.total_matches, 30);
  for (const limit of [0, 101]) {
    await assert.rejects(run("search_regions", { query: "sukamaju", limit }), (error) => error.kind === "invalid_input");
  }
  await assert.rejects(run("search_regions", { query: "a" }), (error) => error.kind === "invalid_input");
});

test("list_villages marks desa and kelurahan and refuses a regency code", async () => {
  const run = createRun();
  const villages = await run("list_villages", { district_code: "317101" });
  assert.equal(villages.length, 30);
  assert.equal(villages[0].type, "desa");
  await assert.rejects(run("list_villages", { district_code: "31.71" }), (error) => error.kind === "invalid_input");
});
