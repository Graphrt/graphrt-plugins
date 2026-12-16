/** M2: the Expected Spec the Context Builder's answer is turned into. The model's output is never trusted as it comes. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { codeNode } from "./workflow-code.mjs";

const spec = codeNode("spec");
const job = { event: "purchase", trigger: "On click" };
const answer = (extra = {}) => spec({ job, ok: 1, event_name: "purchase", trigger: "onClick", element: "Beli", page_path: "/produk", expected_count: 1, order_after: "", params: [], base_origin: "https://shop.example.com", ...extra });

describe("Expected Spec", () => {
  test("a good answer becomes a spec and an address on the site under test", () => {
    const out = answer({ params: [{ name: "currency", rule: "equals", value: "IDR" }] });
    assert.equal(out.status, "ok");
    assert.equal(out.page_url, "https://shop.example.com/produk");
    assert.deepEqual(out.spec, { event: "purchase", trigger: "onClick", element: "Beli", params: [{ name: "currency", rule: "equals", value: "IDR" }], expected_count: 1, order_after: "" });
  });

  test("the model never picks the address: only a path on the site is used", () => {
    for (const path of ["https://evil.example/x", "//evil.example/x", "produk", "/a b", "javascript:alert(1)", "", undefined, null]) assert.equal(answer({ page_path: path }).page_url, "https://shop.example.com/", String(path));
    assert.equal(answer({ page_path: "/produk/1?utm=a" }).page_url, "https://shop.example.com/produk/1?utm=a");
  });

  test("the Event column wins over the model's event name", () => {
    assert.equal(answer({ event_name: "something_else" }).event, "purchase");
    assert.equal(spec({ job: { event: "" }, ok: 1, event_name: "from_model", trigger: "onLoad", base_origin: "https://x.com" }).event, "from_model");
  });

  test("an unknown trigger, a missing element or a failed extraction is bad, with the reason", () => {
    assert.match(answer({ trigger: "unknown" }).why, /trigger tidak jelas \(On click\)/);
    assert.match(answer({ trigger: "hover" }).why, /trigger tidak jelas/);
    assert.match(answer({ element: "  " }).why, /elemen untuk trigger onClick tidak jelas/);
    assert.match(answer({ ok: 0 }).why, /Context Builder gagal/);
    assert.match(spec({ job: { event: "" }, ok: 1, event_name: "", trigger: "onLoad", base_origin: "https://x.com" }).why, /nama event kosong/);
    assert.equal(answer({ trigger: "unknown" }).status, "bad");
  });

  test("onLoad needs no element", () => {
    const out = answer({ trigger: "onLoad", element: "" });
    assert.equal(out.status, "ok");
    assert.equal(out.trigger, "onLoad");
  });

  test("params: prefixes are stripped, an unknown rule becomes unclear, nameless and surplus items are dropped", () => {
    const params = [{ name: "ep.currency", rule: "equals", value: "IDR" }, { name: "epn.value", rule: "guess", value: 5 }, { name: "", rule: "present" }, null, ...Array.from({ length: 40 }, (_, index) => ({ name: `p${index}`, rule: "present" }))];
    const out = answer({ params }).spec.params;
    assert.deepEqual(out.slice(0, 2), [{ name: "currency", rule: "equals", value: "IDR" }, { name: "value", rule: "unclear", value: "5" }]);
    assert.equal(out.length, 30);
  });

  test("expected_count is a whole number from 1 to 5, otherwise 1", () => {
    assert.equal(answer({ expected_count: 2 }).spec.expected_count, 2);
    for (const bad of [0, -1, 9, "x", null, undefined]) assert.equal(answer({ expected_count: bad }).spec.expected_count, 1, String(bad));
  });
});
