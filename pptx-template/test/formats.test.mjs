import { test } from "node:test";
import assert from "node:assert/strict";
import { formatLike, parseNumberFormat } from "../lib/number-format.mjs";

test("numbers take the format of the example text", () => {
  const cases = [
    [1844, "$1,234", "$1,844"],
    [1234567.5, "$1,234", "$1,234,568"],
    [800.5, "$0", "$801"], // half up, not to even
    [0.142, "14.20%", "14.20%"],
    [0.14205, "0.00%", "14.21%"],
    [-0.2185, "25.44%", "-21.85%"],
    [-0.00001, "0.00%", "0.00%"], // no "-0.00%"
    [7.4, "13x", "7x"],
    [1620, "1000x", "1620x"], // four digits without a comma: no grouping
    [1.625, "1.00", "1.63"],
    [175481, "33,718", "175,481"],
    [42, "7", "42"],
    [1e-7, "0.00", "0.00"],
    [12500, "Rp1,000", "Rp12,500"],
  ];
  for (const [value, example, expected] of cases) {
    assert.equal(formatLike(value, example), expected, `${value} like ${example}`);
  }
});

test("null is the empty text, strings stay, a non-number example falls back to the value's own format", () => {
  assert.equal(formatLike(null, "$1,234"), "-");
  assert.equal(formatLike(null, "$1,234", ""), "");
  assert.equal(formatLike("n/a", "$1,234"), "n/a");
  assert.equal(formatLike(0.5, "-"), "0.5");
  assert.equal(formatLike({ value: 0.5, format: "0.00%" }, "-"), "50.00%");
  assert.equal(formatLike({ value: 0.5, format: "0.00%" }, "$1"), "$1", "the template cell's format wins");
  assert.equal(formatLike({ value: null, format: "0.00%" }, "1.0%"), "-");
});

test("parseNumberFormat reads prefix, suffix, decimals and grouping", () => {
  assert.deepEqual(parseNumberFormat("$1,844"), { prefix: "$", suffix: "", decimals: 0, thousands: true });
  assert.deepEqual(parseNumberFormat("14.20%"), { prefix: "", suffix: "%", decimals: 2, thousands: false });
  assert.equal(parseNumberFormat("Total"), null);
  assert.equal(parseNumberFormat(""), null);
});
