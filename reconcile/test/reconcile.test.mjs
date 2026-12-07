import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";
import { parseDay } from "../lib/reconcile.mjs";

const run = createOperationRunner(pluginDefinition, {});
const call = async (name, args, source = "tool") => (await run(name, args, { source })).data;

test("manifest: offline, two read-only tools", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.permissions.network, false);
  assert.deepEqual(manifest.tools.map((tool) => [tool.name, tool.effects.join()]), [["match_transactions", "read"], ["find_duplicates", "read"]]);
});

test("dates: ISO and Indonesian day-first forms mean the same day; impossible days are refused", () => {
  assert.equal(parseDay("2026-12-01"), parseDay("01/12/2026"));
  assert.equal(parseDay("2026-12-01T10:00:00Z"), parseDay("1-12-2026"));
  assert.throws(() => parseDay("31/02/2026", "x"), { kind: "invalid_input", message: /does not exist/ });
  assert.throws(() => parseDay("tomorrow", "x"), { kind: "invalid_input", message: /not understood/ });
});

test("matching: reference wins over a closer date, and each row is used once", async () => {
  const bank = [
    { id: "B1", date: "2026-12-01", amount: 1500000, description: "TRF INV-0042 PT MAJU" },
    { id: "B2", date: "2026-12-02", amount: 1500000, description: "TRF INV-0043 CV SUKA" },
    { id: "B3", date: "2026-12-03", amount: 99000, description: "Biaya admin" },
  ];
  const records = [
    { id: "INV-0043", date: "2026-11-30", amount: 1500000, reference: "INV-0043" },
    { id: "INV-0042", date: "2026-12-02", amount: 1500000, reference: "INV-0042" },
    { id: "INV-0050", date: "2026-12-01", amount: 700000, reference: "INV-0050" },
  ];
  const result = await call("match_transactions", { bank, records });
  assert.deepEqual(result.matches.map((match) => [match.bank_id, match.record_id, match.confidence]).sort(), [["B1", "INV-0042", "confirmed"], ["B2", "INV-0043", "confirmed"]]);
  assert.deepEqual(result.unmatched_bank.map((row) => row.id), ["B3"]);
  assert.deepEqual(result.unmatched_records.map((row) => row.id), ["INV-0050"]);
  assert.equal(result.summary.unmatched_bank_total, 99000);
  assert.equal(result.summary.confirmed, 2);
});

test("matching without a reference is only 'likely' or 'possible'; money out matches an invoice by absolute value", async () => {
  const result = await call("match_transactions", {
    bank: [{ date: "01/12/2026", amount: "-2,000,000", description: "Pembayaran supplier" }, { date: "2026-12-10", amount: 500, description: "x" }],
    records: [{ id: "BILL-7", date: "2026-12-01", amount: 2000000 }, { id: "BILL-8", date: "2026-12-04", amount: 500 }],
  }, "node");
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].confidence, "likely");
  assert.equal(result.matches[0].record_id, "BILL-7");
  assert.equal(result.unmatched_records[0].id, "BILL-8");
});

test("matching: tolerance, window and strict modes", async () => {
  const bank = [{ id: "B", date: "2026-12-01", amount: 997500, description: "INV-9" }];
  const records = [{ id: "INV-9", date: "2026-12-01", amount: 1000000, reference: "INV-9" }];
  assert.equal((await call("match_transactions", { bank, records })).matches.length, 0);
  const tolerant = await call("match_transactions", { bank, records, amount_tolerance: 2500 });
  assert.equal(tolerant.matches[0].amount_difference, 2500);
  assert.equal((await call("match_transactions", { bank, records: [{ ...records[0], date: "2026-12-20" }], amount_tolerance: 2500 })).matches.length, 0);
  assert.equal((await call("match_transactions", { bank: [{ ...bank[0], description: "no ref" }], records, amount_tolerance: 2500, require_reference: true })).matches.length, 0);
});

test("matching refuses bad rows with a plain message", async () => {
  await assert.rejects(call("match_transactions", { bank: [], records: [{ amount: 1, date: "2026-01-01" }] }), { message: /at least one row/ });
  await assert.rejects(call("match_transactions", { bank: [{ amount: "abc", date: "2026-01-01" }], records: [{ amount: 1, date: "2026-01-01" }] }), { message: /bank\[0\]\.amount/ });
  await assert.rejects(call("match_transactions", { bank: [{ amount: 1 }], records: [{ amount: 1, date: "2026-01-01" }] }), { kind: "invalid_input" });
  await assert.rejects(call("match_transactions", { bank: Array.from({ length: 5001 }, () => ({ amount: 1, date: "2026-01-01" })), records: [{ amount: 1, date: "2026-01-01" }] }), { kind: "invalid_input" });
});

test("duplicates: same amount and text close in time; far apart or different text are not duplicates", async () => {
  const rows = [
    { id: "1", date: "2026-12-01", amount: 250000, description: "Beli ATK" },
    { id: "2", date: "2026-12-02", amount: 250000, description: "beli  atk" },
    { id: "3", date: "2026-12-20", amount: 250000, description: "Beli ATK" },
    { id: "4", date: "2026-12-01", amount: 250000, description: "Sewa" },
  ];
  const result = await call("find_duplicates", { rows });
  assert.deepEqual(result.groups, [{ ids: ["1", "2"], amount: 250000, dates: ["2026-12-01", "2026-12-02"] }]);
  assert.equal(result.duplicate_rows, 1);
  assert.equal((await call("find_duplicates", { rows, date_window_days: 30 })).groups[0].ids.length, 3);
});
