import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { describeTargetKind, locatorFor, normalizeTarget, validateCssSelector } from "../lib/target.mjs";

describe("validateCssSelector", () => {
  for (const good of ["button", "#id", ".a .b", "[data-testid=task-row]", "a[href^=\"/tasks/\"]", "tr:nth-child(2) > td", "li:not(.x)", "div:has(> img)", "input[name=q]"]) {
    test(`accepts ${good}`, () => assert.equal(validateCssSelector(good, "css"), good));
  }

  for (const bad of ["xpath=//a", "//a", "text=Save", "css=button", "id=main", "data-testid=foo", "internal:role=button", "a >> b", "button >> nth=0", "li:has-text(\"x\")", "p:text(\"x\")", "p:text-is(\"x\")", "a:visible", "div:nth-match(a, 2)", "a:right-of(b)", "(//a)[1]", "", "   ", "a\u0000b", "x".repeat(501)]) {
    test(`refuses ${JSON.stringify(bad.slice(0, 30))}`, () => assert.throws(() => validateCssSelector(bad, "target.css"), (error) => error.kind === "invalid_input"));
  }
});

describe("normalizeTarget", () => {
  test("accepts each form with exactly one main key", () => {
    assert.deepEqual(normalizeTarget({ ref: "e12#7f3a91" }), { kind: "ref", value: "e12#7f3a91", name: undefined, exact: false, hasText: null, nth: null, within: null });
    assert.deepEqual(normalizeTarget({ role: "Button", name: "Simpan" }), { kind: "role", value: "button", name: "Simpan", exact: false, hasText: null, nth: null, within: null });
    assert.equal(normalizeTarget({ text: "Tugas baru", exact: true }).exact, true);
    assert.equal(normalizeTarget({ label: "Cari tugas" }).kind, "label");
    assert.equal(normalizeTarget({ css: "[data-testid=task-row]", nth: "2" }).nth, 2);
  });

  test("scopes with within, which is itself a target but not a ref and not nested", () => {
    const target = normalizeTarget({ role: "button", name: "Selesai", within: { role: "row", name: "TASK-1042" } });
    assert.equal(target.within.kind, "role");
    assert.equal(target.within.value, "row");
    assert.throws(() => normalizeTarget({ css: "a", within: { ref: "e1#abcdef" } }), /cannot be a `ref`/);
    assert.throws(() => normalizeTarget({ css: "a", within: { css: "b", within: { css: "c" } } }), /not allowed here/);
  });

  const invalid = [
    ["no main key", {}],
    ["two main keys", { role: "button", text: "x" }],
    ["unknown key", { css: "a", force: true }],
    ["name without role", { text: "x", name: "y" }],
    ["unknown role", { role: "banana" }],
    ["bad ref", { ref: "12" }],
    ["ref with nth", { ref: "e1#abcdef", nth: 0 }],
    ["negative nth", { css: "a", nth: -1 }],
    ["huge nth", { css: "a", nth: 5000 }],
    ["non-numeric nth", { css: "a", nth: "x" }],
    ["xpath", { css: "xpath=//a" }],
    ["too long text", { text: "x".repeat(301) }],
    ["bad exact", { text: "x", exact: "maybe" }],
    ["array", []],
    ["string", "button"],
  ];
  for (const [label, raw] of invalid) test(`refuses ${label}`, () => assert.throws(() => normalizeTarget(raw), (error) => error.kind === "invalid_input"));

  test("has_text narrows a role or css target to elements whose text contains it, and goes with nothing else", () => {
    assert.equal(normalizeTarget({ role: "row", has_text: "Laporan Q4" }).hasText, "Laporan Q4");
    assert.equal(normalizeTarget({ css: "li", has_text: "x" }).hasText, "x");
    for (const raw of [{ text: "x", has_text: "y" }, { label: "x", has_text: "y" }, { role: "row", has_text: "" }, { role: "row", has_text: "x".repeat(301) }]) {
      assert.throws(() => normalizeTarget(raw), (error) => error.kind === "invalid_input", JSON.stringify(raw).slice(0, 40));
    }
  });

  test("describes a target by kind only, never by its value", () => {
    assert.equal(describeTargetKind(normalizeTarget({ label: "Kode verifikasi 8841" })), "label");
    assert.equal(describeTargetKind(normalizeTarget({ css: "a", within: { text: "SENTINEL" } })), "css+within");
  });
});

describe("locatorFor", () => {
  const scope = {
    getByRole: (role, options) => ({ via: "role", role, options }),
    getByText: (text, options) => ({ via: "text", text, options }),
    getByLabel: (text, options) => ({ via: "label", text, options }),
    locator: (selector) => ({ via: "locator", selector }),
  };
  test("maps every kind onto the matching Playwright call and never onto raw selector engines", () => {
    assert.deepEqual(locatorFor(scope, normalizeTarget({ role: "button", name: "Simpan", exact: true })), { via: "role", role: "button", options: { name: "Simpan", exact: true } });
    assert.deepEqual(locatorFor(scope, normalizeTarget({ role: "row" })), { via: "role", role: "row", options: { exact: false } });
    assert.deepEqual(locatorFor(scope, normalizeTarget({ text: "Hai" })), { via: "text", text: "Hai", options: { exact: false } });
    assert.deepEqual(locatorFor(scope, normalizeTarget({ label: "Cari" })), { via: "label", text: "Cari", options: { exact: false } });
    assert.deepEqual(locatorFor(scope, normalizeTarget({ css: "#a" })), { via: "locator", selector: "css=#a" });
    assert.throws(() => locatorFor(scope, normalizeTarget({ ref: "e1#abcdef" })), /no locator/);
  });

  test("has_text becomes a filter on the role or css locator", () => {
    const filtered = { ...scope, getByRole: (role, options) => ({ filter: (filter) => ({ via: "role", role, options, filter }) }) };
    assert.deepEqual(locatorFor(filtered, normalizeTarget({ role: "row", has_text: "Laporan Q4" })), { via: "role", role: "row", options: { exact: false }, filter: { hasText: "Laporan Q4" } });
  });
});
