/** M4: the comparator. Rules are code: null, array, index, equals, present, regex; count, order, masked values; the judge only reads what is left. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { codeNode } from "./workflow-code.mjs";

const compare = codeNode("compare");
const judged = codeNode("judged");
const MASK = "[disembunyikan]";
const event = (name, params = {}, extra = {}) => ({ name, params, user_properties: {}, outcome: "completed", ...extra });
const rule = (name, ruleName, value = "") => ({ name, rule: ruleName, value });
const spec = (params = [], extra = {}) => ({ event: "purchase", trigger: "onClick", element: "Beli", params, expected_count: 1, order_after: "", ...extra });
const run = (specification, events) => compare({ spec: specification, events, shot_path: "/shots/a.png", ctx_tokens: 120 });

describe("verdicts", () => {
  test("Pass: the event arrived once and every rule holds", () => {
    const out = run(spec([rule("currency", "equals", "IDR")]), [event("purchase", { currency: "IDR" })]);
    assert.equal(out.verdict, "Pass");
    assert.match(out.note, /terkirim 1x setelah trigger onClick, 1 aturan/);
    assert.equal(out.screenshot, "/shots/a.png");
  });

  test("Not implemented: the trigger ran and the event never came; the note says what did come", () => {
    const none = run(spec(), []);
    assert.equal(none.verdict, "Not implemented");
    assert.match(none.note, /tidak ada event GA4/);
    const other = run(spec(), [event("page_view"), event("scroll")]);
    assert.equal(other.verdict, "Not implemented");
    assert.match(other.note, /Terlihat: page_view, scroll/);
  });

  test("Pending, not Not implemented, when the event was called but its request never left (blocked or failed)", () => {
    const out = run(spec(), [event("purchase", {}, { outcome: "blocked", reason: "host tidak ada di allowlist" })]);
    assert.equal(out.verdict, "Pending");
    assert.match(out.note, /blocked.*host tidak ada di allowlist/);
  });

  test("Failed: a rule is broken; every broken rule is listed", () => {
    const out = run(spec([rule("currency", "equals", "IDR"), rule("value", "equals", "150000"), rule("tx", "present")]), [event("purchase", { currency: "USD", value: 99 })]);
    assert.equal(out.verdict, "Failed");
    assert.deepEqual(out.failures, ["currency = USD, harusnya IDR", "value = 99, harusnya 150000", "tx tidak terkirim"]);
    assert.match(out.note, /Param terkirim: currency=USD, value=99$/, "a developer sees what was really sent");
  });

  test("Ambiguous: a rule the model was already unsure about, or a hidden value, is left for the judge", () => {
    const out = run(spec([rule("value", "unclear", "harus masuk akal")]), [event("purchase", { value: 150000 })]);
    assert.equal(out.verdict, "Ambiguous");
    assert.deepEqual(out.unclear, [{ name: "value", rule: "unclear", value: "harus masuk akal", observed: "150000" }]);
  });

  test("a Failed rule wins over an unclear one: no model call is needed to say Failed", () => {
    const out = run(spec([rule("a", "equals", "1"), rule("b", "unclear", "?")]), [event("purchase", { a: "2", b: "x" })]);
    assert.equal(out.verdict, "Failed");
  });
});

describe("rules", () => {
  const check = (ruleName, value, params) => run(spec([rule("p", ruleName, value)]), [event("purchase", params)]);

  test("equals compares text, and numbers as numbers", () => {
    assert.equal(check("equals", "150000", { p: 150000 }).verdict, "Pass");
    assert.equal(check("equals", "150000", { p: "150000.0" }).verdict, "Pass");
    assert.equal(check("equals", "IDR", { p: "idr" }).verdict, "Failed", "case counts");
    assert.equal(check("equals", "abc", { p: "abd" }).verdict, "Failed");
    assert.equal(check("equals", "1", {}).verdict, "Failed", "missing");
  });

  test("present needs a value; null needs none (absent, empty and null all count as none)", () => {
    assert.equal(check("present", "", { p: "x" }).verdict, "Pass");
    assert.equal(check("present", "", { p: "" }).verdict, "Failed");
    assert.equal(check("present", "", {}).verdict, "Failed");
    for (const params of [{}, { p: "" }, { p: null }]) assert.equal(check("null", "", params).verdict, "Pass", JSON.stringify(params));
    assert.match(check("null", "", { p: "DISKON" }).failures[0], /harusnya null\/kosong, tapi terkirim dengan nilai DISKON/);
    assert.equal(check("null", "", { p: 0 }).verdict, "Failed", "0 is a value");
  });

  test("index is a whole-number position, optionally a given one", () => {
    assert.equal(check("index", "", { p: 2 }).verdict, "Pass");
    assert.equal(check("index", "", { p: 0 }).verdict, "Pass");
    for (const bad of ["a", "1.5", "-1", "2nd"]) assert.equal(check("index", "", { p: bad }).verdict, "Failed", bad);
    assert.equal(check("index", "3", { p: 3 }).verdict, "Pass");
    assert.match(check("index", "3", { p: 2 }).failures[0], /harusnya urutan 3/);
  });

  test("array: items needs at least one item (from the parsed batch); other params must be a JSON list or a comma list", () => {
    const items = (found, extra = {}) => run(spec([rule("items", "array")]), [event("purchase", {}, found ? { item_count: found, ...extra } : {})]);
    assert.equal(items(2).verdict, "Pass");
    assert.equal(items(0).verdict, "Failed");
    assert.match(items(0).failures[0], /item yang terkirim: 0/);
    assert.equal(check("array", "", { p: '["a","b"]' }).verdict, "Pass");
    assert.equal(check("array", "", { p: "a,b" }).verdict, "Pass");
    assert.equal(check("array", "", { p: "[]" }).verdict, "Failed");
    assert.equal(check("array", "", { p: "satu" }).verdict, "Failed");
    assert.equal(check("array", "", { p: "[1," }).verdict, "Failed", "broken JSON is not a list");
  });

  test("regex: matches, fails, and a pattern that does not compile is left to the judge", () => {
    assert.equal(check("regex", "^T-\\d+$", { p: "T-1001" }).verdict, "Pass");
    assert.equal(check("regex", "^T-\\d+$", { p: "X1" }).verdict, "Failed");
    assert.equal(check("regex", "([", { p: "X" }).verdict, "Ambiguous");
  });

  test("a value the plugin hid (a coupon, an e-mail) cannot be compared: Ambiguous for equals, fine for present, Failed for null", () => {
    assert.equal(check("equals", "DISKON50", { p: MASK }).verdict, "Ambiguous");
    assert.equal(check("equals", "DISKON50", { p: MASK }).unclear[0].observed, MASK);
    assert.equal(check("present", "", { p: MASK }).verdict, "Pass");
    assert.equal(check("null", "", { p: MASK }).verdict, "Failed");
  });

  test("user properties are read with the up. prefix", () => {
    const out = run(spec([rule("up.plan", "equals", "pro")]), [{ ...event("purchase"), user_properties: { plan: "pro" } }]);
    assert.equal(out.verdict, "Pass");
  });
});

describe("double fire and order", () => {
  test("the same event twice is Failed (kirim ganda); fewer than expected is Failed too", () => {
    const twice = run(spec(), [event("purchase"), event("purchase")]);
    assert.equal(twice.verdict, "Failed");
    assert.match(twice.note, /terkirim 2x, harusnya 1x \(kirim ganda\)/);
    const few = run(spec([], { expected_count: 2 }), [event("purchase")]);
    assert.match(few.note, /terkirim 1x, harusnya 2x/);
    assert.equal(run(spec([], { expected_count: 2 }), [event("purchase"), event("purchase")]).verdict, "Pass");
  });

  test("rules are checked on every expected occurrence, and the message says which one", () => {
    const out = run(spec([rule("a", "equals", "1")], { expected_count: 2 }), [event("purchase", { a: "1" }), event("purchase", { a: "2" })]);
    assert.equal(out.verdict, "Failed");
    assert.match(out.failures[0], /kali ke-2 a = 2/);
  });

  test("order: the other event must come first, and must come at all", () => {
    const wanted = spec([], { order_after: "begin_checkout" });
    assert.equal(run(wanted, [event("begin_checkout"), event("purchase")]).verdict, "Pass");
    assert.match(run(wanted, [event("purchase"), event("begin_checkout")]).note, /urutan salah: purchase terkirim sebelum begin_checkout/);
    assert.match(run(wanted, [event("purchase")]).note, /begin_checkout harusnya terkirim sebelum purchase, tapi tidak terkirim/);
  });
});

describe("judge: only the unclear rules, and only an answer that says so is believed", () => {
  const unclear = [{ name: "value", rule: "unclear", value: "masuk akal", observed: "150000" }, { name: "coupon_code", rule: "equals", value: "X", observed: MASK }];
  const merge = (text) => judged({ unclear, text, note: "", failures: [], seen: "purchase", screenshot: "/s.png", ctx_tokens: 120, tokens: 80 });

  test("every rule ok: Pass", () => {
    const out = merge('{"results":[{"name":"value","ok":true},{"name":"coupon_code","ok":true}]}');
    assert.deepEqual([out.verdict, out.judge_calls, out.judge_tokens, out.ctx_tokens], ["Pass", 1, 80, 120]);
  });
  test("one rule not ok: Failed, with the model's reason", () => {
    const out = merge('{"results":[{"name":"value","ok":false,"why":"terlalu kecil"},{"name":"coupon_code","ok":true}]}');
    assert.equal(out.verdict, "Failed");
    assert.match(out.note, /value: terlalu kecil/);
  });
  test("null, a missing answer, prose around the JSON, or no JSON at all never become a Pass", () => {
    assert.equal(merge('{"results":[{"name":"value","ok":true},{"name":"coupon_code","ok":null}]}').verdict, "Ambiguous");
    assert.equal(merge('{"results":[{"name":"value","ok":true}]}').verdict, "Ambiguous");
    assert.equal(merge("Tentu, saya rasa semuanya sesuai.").verdict, "Ambiguous");
    assert.equal(merge("").verdict, "Ambiguous");
    assert.equal(merge('{"results":[{"name":"value","ok":"true"},{"name":"coupon_code","ok":true}]}').verdict, "Ambiguous", "a string is not true");
    assert.equal(merge('Jawaban: {"results":[{"name":"value","ok":true},{"name":"coupon_code","ok":true}]} selesai').verdict, "Pass", "JSON inside prose is read");
  });
});
