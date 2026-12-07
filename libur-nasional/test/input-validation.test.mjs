import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { createTtlCache } from "../lib/holiday-cache.mjs";
import { createPluginDefinition } from "../definition.mjs";

const YEAR_2026 = [
  { name: "Cuti Bersama Hari Raya Natal", date: "2026-12-24", is_national_holiday: false },
  { name: "Hari Raya Natal", date: "2026-12-25", is_national_holiday: true },
];
const YEAR_2027 = [{ name: "Tahun Baru 2027 Masehi", date: "2027-01-01", is_national_holiday: true }];

function createRunner(responses) {
  const recordingFetch = createRecordingFetch(responses);
  const definition = createPluginDefinition({ cache: createTtlCache(), now: () => Date.parse("2026-12-07T03:00:00Z") });
  const runner = createOperationRunner(definition, {}, { fetchImpl: recordingFetch });
  return { run: (name, args, source = "tool") => runner(name, args, { source }), calls: recordingFetch.calls };
}

test("numbers and booleans that arrive as strings are accepted", async () => {
  const { run } = createRunner([{ body: YEAR_2026 }, { body: YEAR_2027 }]);
  const next = await run("next_holidays", { from_date: "2026-12-01", count: "2", include_cuti_bersama: "false" });
  assert.deepEqual(next.data.holidays.map((holiday) => holiday.date), ["2026-12-25", "2027-01-01"]);
  const list = await run("list_holidays", { year: "2026", month: "12", kind: "cuti_bersama" });
  assert.deepEqual(list.data.map((holiday) => holiday.date), ["2026-12-24"]);
  const counted = await run("count_working_days", { start_date: "2026-12-21", end_date: "2026-12-25", cuti_bersama_is_day_off: "false" });
  assert.equal(counted.data.working_days, 4);
});

test("out-of-range or unknown values are refused with invalid_input before any request", async () => {
  const { run, calls } = createRunner([]);
  const bad = [
    ["list_holidays", { year: 2026, month: 13 }],
    ["list_holidays", { year: 2026, kind: "bogus" }],
    ["list_holidays", { year: 1999 }],
    ["next_holidays", { count: 0 }],
    ["next_holidays", { count: 51 }],
    ["check_date", { date: "2026-02-30" }],
    ["count_working_days", { start_date: "2026-12-01" }],
    ["count_working_days", { start_date: "2026-12-10", end_date: "2026-12-01" }],
    ["count_working_days", { start_date: "2020-01-01", end_date: "2023-01-01" }],
  ];
  for (const [name, args] of bad) {
    await assert.rejects(run(name, args), (error) => error.kind === "invalid_input", `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(calls.length, 0);
});
