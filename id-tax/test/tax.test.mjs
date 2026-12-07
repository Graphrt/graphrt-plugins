import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";

const run = createOperationRunner(pluginDefinition, {});
const call = async (name, args, source = "tool") => (await run(name, args, { source })).data;

test("manifest: offline, no secrets, four read-only tools", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.permissions.network, false);
  assert.equal(manifest.permissions.secrets, false);
  assert.deepEqual(manifest.tools.map((tool) => tool.name), ["calculate_ppn", "calculate_withholding", "umkm_final_tax", "invoice_totals"]);
  assert.ok(manifest.tools.every((tool) => tool.effects.join() === "read"));
});

test("PPN: 1,000,000 plus 11% is 1,110,000; from a price that includes PPN the parts add up exactly", async () => {
  assert.deepEqual(await call("calculate_ppn", { amount: 1000000 }), { tax_base: 1000000, ppn: 110000, total: 1110000, rate_percent: 11 });
  const included = await call("calculate_ppn", { amount: 1110000, amount_includes_tax: true });
  assert.deepEqual(included, { tax_base: 1000000, ppn: 110000, total: 1110000, rate_percent: 11 });
  const odd = await call("calculate_ppn", { amount: 99999, amount_includes_tax: "true" }, "node");
  assert.equal(odd.tax_base + odd.ppn, 99999);
  assert.equal((await call("calculate_ppn", { amount: 100, rate_percent: 12 })).ppn, 12);
  await assert.rejects(call("calculate_ppn", { amount: -1 }), { kind: "invalid_input" });
  await assert.rejects(call("calculate_ppn", { amount: 1, rate_percent: 150 }), { kind: "invalid_input" });
});

test("withholding: PPh 23 services 2%, doubled without NPWP; royalties 15%; rent 10%; custom needs a rate", async () => {
  assert.deepEqual(await call("calculate_withholding", { kind: "pph23_services", gross: 5000000 }), {
    kind: "pph23_services", basis: "PPh 23 on service fees (UU PPh Pasal 23, PMK 141/2015 list of services)", rate_percent: 2, tax: 100000, net_paid_to_recipient: 4900000,
  });
  const noNpwp = await call("calculate_withholding", { kind: "pph23_services", gross: 5000000, has_npwp: false });
  assert.equal(noNpwp.rate_percent, 4);
  assert.equal(noNpwp.tax, 200000);
  assert.match(noNpwp.note, /no NPWP/);
  assert.equal((await call("calculate_withholding", { kind: "pph23_dividend_interest_royalty", gross: 1000000 })).tax, 150000);
  assert.equal((await call("calculate_withholding", { kind: "pph4_2_rent_land_building", gross: 12000000, has_npwp: false })).tax, 1200000);
  assert.equal((await call("calculate_withholding", { kind: "custom", gross: 1000, rate_percent: 3 })).tax, 30);
  await assert.rejects(call("calculate_withholding", { kind: "custom", gross: 1000 }), { message: /needs `rate_percent`/ });
  await assert.rejects(call("calculate_withholding", { kind: "bogus", gross: 1000 }), { kind: "invalid_input" });
});

test("UMKM final tax: an individual pays nothing until yearly turnover passes 500 million, then 0.5% of the part above", async () => {
  assert.equal((await call("umkm_final_tax", { month_turnover: 40000000, turnover_before_this_month: 100000000 })).tax, 0);
  const crossing = await call("umkm_final_tax", { month_turnover: 100000000, turnover_before_this_month: 450000000 });
  assert.equal(crossing.taxable_turnover, 50000000);
  assert.equal(crossing.tax, 250000);
  assert.equal(crossing.exempt_turnover_left, 0);
  assert.equal((await call("umkm_final_tax", { month_turnover: 100000000, turnover_before_this_month: 600000000 })).tax, 500000);
});

test("UMKM final tax: a company has no tax-free part", async () => {
  assert.equal((await call("umkm_final_tax", { month_turnover: 10000000, is_individual: false })).tax, 50000);
  assert.equal((await call("umkm_final_tax", { month_turnover: 10000000, is_individual: "false" }, "node")).tax, 50000);
});

test("invoice: lines, discount, PPN, a line without PPN, and withholding by the customer", async () => {
  const result = await call("invoice_totals", {
    lines: [
      { description: "Konsultasi", quantity: 2, unit_price: 1500000, discount_percent: 10 },
      { description: "Materai", quantity: 1, unit_price: 10000, ppn: false },
    ],
    withholding_kind: "pph23_services",
  });
  assert.equal(result.subtotal, 3010000);
  assert.equal(result.discount_total, 300000);
  assert.equal(result.tax_base, 2710000);
  assert.equal(result.ppn, 297000);
  assert.equal(result.total, 3007000);
  assert.equal(result.withholding.tax, 54200);
  assert.equal(result.amount_to_pay, 3007000 - 54200);
});

test("invoice: prices that include PPN split exactly; bad lines are explained", async () => {
  const result = await call("invoice_totals", { lines: [{ quantity: 1, unit_price: 111000 }], prices_include_ppn: true });
  assert.equal(result.tax_base, 100000);
  assert.equal(result.ppn, 11000);
  assert.equal(result.total, 111000);
  assert.equal(result.withholding, null);
  await assert.rejects(call("invoice_totals", { lines: [] }), { message: /at least one/ });
  await assert.rejects(call("invoice_totals", { lines: [{ quantity: 0, unit_price: 5 }] }), { message: /lines\[0\]\.quantity/ });
  await assert.rejects(call("invoice_totals", { lines: ["x"] }), { kind: "invalid_input" });
  await assert.rejects(call("invoice_totals", { lines: [{ quantity: 1, unit_price: 5, discount_percent: 120 }] }), { message: /discount_percent/ });
});

test("invoice lines: text values from templates work, typos are refused instead of ignored", async () => {
  const exempt = await call("invoice_totals", { lines: [{ quantity: "2", unit_price: "500000", discount_percent: "10", ppn: "false" }] });
  assert.equal(exempt.ppn, 0);
  assert.equal(exempt.total, 900000);
  await assert.rejects(call("invoice_totals", { lines: [{ quantity: 1, unit_price: 5, discount: 10 }] }), { message: /unknown field `discount`/ });
  await assert.rejects(call("invoice_totals", { lines: [{ quantity: 1, unit_price: 5, ppn: "maybe" }] }), { message: /true or false/ });
  await assert.rejects(call("invoice_totals", { lines: [{ quantity: 1e200, unit_price: 1e200 }] }), { message: /too large/ });
});

test("withholding: a rate you type is used as given, never doubled or above 100%", async () => {
  const typed = await call("calculate_withholding", { kind: "pph23_services", gross: 1000000, has_npwp: false, rate_percent: 60 });
  assert.equal(typed.rate_percent, 60);
  assert.equal(typed.net_paid_to_recipient, 400000);
  assert.equal(typed.basis, "Rate given by you");
  await assert.rejects(call("calculate_withholding", { kind: "custom", gross: 1, rate_percent: 120 }), { kind: "invalid_input" });
});
