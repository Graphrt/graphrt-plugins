import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";
import { findIrr, roundMoney } from "../lib/finance.mjs";

const run = createOperationRunner(pluginDefinition, {});
const call = async (name, args, source = "tool") => (await run(name, args, { source })).data;

test("manifest: offline, no secrets, six read-only tools, a minimum graphrt version", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.permissions.network, false);
  assert.equal(manifest.permissions.secrets, false);
  assert.deepEqual(manifest.tools.map((tool) => tool.name), ["loan_schedule", "price_margin", "break_even", "evaluate_investment", "cash_runway", "compound_growth"]);
  assert.ok(manifest.tools.every((tool) => tool.effects.length === 1 && tool.effects[0] === "read"));
  assert.equal(manifest.min_graphrt_version, "0.7.0");
});

test("roundMoney rounds half away from zero without binary artefacts", () => {
  assert.equal(roundMoney(1.005, 2), 1.01);
  assert.equal(roundMoney(-1.005, 2), -1.01);
  assert.equal(roundMoney(2.5, 0), 3);
  assert.equal(roundMoney(0.1 + 0.2, 2), 0.3);
});

test("annuity loan: 12 months of 12% on 12,000,000 is 1,066,185 a month (known value)", async () => {
  const result = await call("loan_schedule", { principal: 12000000, annual_rate_percent: 12, term_months: 12 });
  assert.equal(result.payment_first, 1066185);
  assert.equal(result.schedule.length, 12);
  assert.equal(result.schedule[11].balance, 0);
  const principalPaid = result.schedule.reduce((sum, row) => sum + row.principal, 0);
  assert.equal(principalPaid, 12000000);
  assert.equal(result.total_paid, 12000000 + result.total_interest);
  assert.ok(Math.abs(result.effective_annual_rate_percent - 12.68) < 0.01);
});

test("flat loan: 10,000,000 at 12% flat for 10 months is 1,100,000 a month and the real yearly cost is much higher", async () => {
  const result = await call("loan_schedule", { principal: 10000000, annual_rate_percent: 12, term_months: 10, method: "flat" });
  assert.equal(result.payment_first, 1100000);
  assert.equal(result.total_interest, 1000000);
  assert.ok(result.effective_annual_rate_percent > 20 && result.effective_annual_rate_percent < 24);
});

test("declining principal loan: installments fall and sum of principal is exact", async () => {
  const result = await call("loan_schedule", { principal: 1000, annual_rate_percent: 12, term_months: 3, method: "declining_principal", decimals: 2 });
  assert.deepEqual(result.schedule.map((row) => row.payment), [343.33, 340, 336.67]);
  assert.equal(result.schedule[2].balance, 0);
});

test("zero interest loan divides evenly and the schedule can be left out", async () => {
  const result = await call("loan_schedule", { principal: 1200, annual_rate_percent: 0, term_months: 12, include_schedule: false });
  assert.equal(result.payment_first, 100);
  assert.equal(result.schedule, undefined);
});

test("loan inputs come in as strings from workflow templates; bad ones give a plain message", async () => {
  assert.equal((await call("loan_schedule", { principal: "1200", annual_rate_percent: "0", term_months: "12" }, "node")).payment_first, 100);
  await assert.rejects(call("loan_schedule", { principal: 0, annual_rate_percent: 5, term_months: 12 }), { kind: "invalid_input", message: /more than 0/ });
  await assert.rejects(call("loan_schedule", { principal: 100, annual_rate_percent: 5, term_months: 0 }), { kind: "invalid_input" });
  await assert.rejects(call("loan_schedule", { principal: 100, annual_rate_percent: 5 }), { kind: "invalid_input", message: /term_months/ });
});

test("margin: price from margin, price from markup, margin from price", async () => {
  assert.deepEqual(await call("price_margin", { cost: 70000, margin_percent: 30 }), { cost: 70000, price: 100000, profit: 30000, margin_percent: 30, markup_percent: 42.86 });
  assert.equal((await call("price_margin", { cost: 80, markup_percent: 25 })).price, 100);
  const fromPrice = await call("price_margin", { cost: 60, price: 80 });
  assert.equal(fromPrice.margin_percent, 25);
  assert.equal(fromPrice.markup_percent, 33.33);
});

test("margin refuses ambiguous or impossible input", async () => {
  await assert.rejects(call("price_margin", { cost: 10 }), { message: /exactly one/ });
  await assert.rejects(call("price_margin", { cost: 10, price: 20, margin_percent: 5 }), { message: /exactly one/ });
  await assert.rejects(call("price_margin", { cost: 10, margin_percent: 100 }), { message: /below 100/ });
});

test("break-even: 10,000,000 fixed, 50,000 price, 30,000 variable is 500 units; a profit target adds units", async () => {
  const plain = await call("break_even", { fixed_costs: 10000000, price_per_unit: 50000, variable_cost_per_unit: 30000 });
  assert.equal(plain.units_rounded_up, 500);
  assert.equal(plain.revenue, 25000000);
  assert.equal(plain.contribution_margin_percent, 40);
  const withProfit = await call("break_even", { fixed_costs: 10000000, price_per_unit: 50000, variable_cost_per_unit: 30000, target_profit: 5000000 });
  assert.equal(withProfit.units_rounded_up, 750);
});

test("break-even explains when it can never happen", async () => {
  await assert.rejects(call("break_even", { fixed_costs: 1, price_per_unit: 10, variable_cost_per_unit: 10 }), { message: /never break even/ });
});

test("investment: NPV, IRR and payback of a textbook project", async () => {
  const result = await call("evaluate_investment", { cash_flows: [-1000, 300, 400, 500], discount_rate_percent: 10, decimals: 2 });
  assert.equal(result.npv, -21.04);
  assert.ok(Math.abs(result.irr_percent - 8.9) < 0.1);
  assert.equal(result.payback_periods, 2.6);
  assert.equal(result.total_outflow, -1000);
});

test("investment: array may arrive as a JSON string; flows without a sign change have no IRR", async () => {
  assert.equal((await call("evaluate_investment", { cash_flows: "[-100, 150]", discount_rate_percent: 0 }, "node")).npv, 50);
  assert.equal((await call("evaluate_investment", { cash_flows: [100, 100] })).irr_percent, null);
  assert.equal(findIrr([-100, 110]) !== null && Math.abs(findIrr([-100, 110]) - 0.1) < 1e-9, true);
  await assert.rejects(call("evaluate_investment", { cash_flows: [-100] }), { message: /at least 2/ });
});

test("runway: 120 million at 20 million net burn is 6 months, rated healthy at 6 and critical under 3", async () => {
  assert.deepEqual(await call("cash_runway", { cash: 120000000, monthly_expenses: 50000000, monthly_revenue: 30000000 }), { net_burn_per_month: 20000000, runway_months: 6, status: "healthy" });
  assert.equal((await call("cash_runway", { cash: 100, monthly_expenses: 60 })).status, "critical");
  const profitable = await call("cash_runway", { cash: 100, monthly_expenses: 10, monthly_revenue: 20 });
  assert.equal(profitable.runway_months, null);
  assert.equal(profitable.status, "profitable");
});

test("growth: future value and CAGR agree", async () => {
  assert.equal((await call("compound_growth", { start_value: 1000, rate_percent: 10, periods: 3 })).end_value, 1331);
  assert.equal((await call("compound_growth", { start_value: 1000, end_value: 1331, periods: 3 })).rate_percent, 10);
  await assert.rejects(call("compound_growth", { start_value: 1000, periods: 3 }), { message: /either/ });
  await assert.rejects(call("compound_growth", { start_value: 0, end_value: 5, periods: 3 }), { message: /above 0/ });
});

test("no operation is node only and unknown operations are refused", async () => {
  await assert.rejects(run("nope", {}, { source: "tool" }), { kind: "invalid_input" });
});

test("long loans still show their real yearly cost (IRR must not overflow)", async () => {
  const result = await call("loan_schedule", { principal: 500000000, annual_rate_percent: 9, term_months: 240, method: "flat", include_schedule: false });
  assert.ok(result.effective_annual_rate_percent > 13 && result.effective_annual_rate_percent < 14.5);
  const long = await call("evaluate_investment", { cash_flows: [-1000, ...Array.from({ length: 200 }, () => 15)] });
  assert.ok(Math.abs(long.irr_percent - 1.3) < 0.3, String(long.irr_percent));
});

test("small principal over a long term never goes negative", async () => {
  const result = await call("loan_schedule", { principal: 1000, annual_rate_percent: 0, term_months: 600 });
  assert.ok(result.schedule.every((row) => row.balance >= 0 && row.payment >= 0));
  assert.equal(result.schedule[599].balance, 0);
});

test("investment: payback and IRR are left out, with a reason, when they do not make sense", async () => {
  const noInvestment = await call("evaluate_investment", { cash_flows: [100, 50] });
  assert.equal(noInvestment.payback_periods, null);
  assert.ok(noInvestment.notes.some((note) => /no investment/.test(note)));
  const twoTurns = await call("evaluate_investment", { cash_flows: [-100, 150, -200, 10] });
  assert.equal(twoTurns.irr_percent, null);
  assert.equal(twoTurns.payback_periods, null);
  assert.ok(twoTurns.notes.some((note) => /more than once/.test(note)));
  assert.equal((await call("evaluate_investment", { cash_flows: [-1000, 500, 600] })).discount_rate_percent, 10);
});

test("results too large to hold are refused, not returned as null", async () => {
  await assert.rejects(call("compound_growth", { start_value: 1e300, rate_percent: 1000, periods: 100 }), { kind: "invalid_input", message: /too large/ });
  await assert.rejects(call("loan_schedule", { principal: 1e308, annual_rate_percent: 12, term_months: 12 }), { kind: "invalid_input" });
});
