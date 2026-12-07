import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCurrencyInputs, isRealDate } from "../definition.mjs";

test("real calendar dates only", () => {
  for (const good of ["2026-11-23", "2024-02-29", "2000-02-29"]) assert.equal(isRealDate(good), true, good);
  for (const bad of ["2023-02-29", "1900-02-29", "2026-13-01", "2026-00-10", "2026-04-31", "2026-4-1", "2026/11/23", "latest", ""]) {
    assert.equal(isRealDate(bad), false, bad);
  }
});

test("a currency code is three ASCII letters, in any case", () => {
  checkCurrencyInputs("get_pair_rate", { base: "usd", quote: "IDR" });
  for (const bad of ["US", "USDD", "U S", "US1", "ÜSD", "U/D", "../x"]) {
    assert.throws(() => checkCurrencyInputs("get_currency", { code: bad }), { kind: "invalid_input", message: "`code` must be a 3-letter currency code such as USD or IDR" }, bad);
  }
});

test("each operation checks its own arguments, and unchecked ones are left alone", () => {
  assert.throws(() => checkCurrencyInputs("get_latest_rates", { quotes: ["IDR", "RUPIAH"] }), /`quotes\[1\]`/);
  assert.throws(() => checkCurrencyInputs("get_rate_time_series", { from: "2026-01-01", to: "2026-02-30" }), /`to` must be a real date/);
  assert.throws(() => checkCurrencyInputs("convert", { amount: 1, from: "USD", to: "IDR", date: "soon" }), /`date`/);
  checkCurrencyInputs("get_rate_time_series", { from: "2026-01-01" });
  checkCurrencyInputs("list_providers", { anything: "goes" });
  checkCurrencyInputs("api_request", { path: "/v2/rates" });
});
