/** The way a job ends, how a person's answer is mapped, and the Slack summary (with the number of model calls). */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { codeNode } from "./workflow-code.mjs";

const result = (extra) => ({ job_id: "j", page_id: "p", platform: "web", component: "Tombol", event: "purchase", trigger: "onClick", verdict: "Pass", note: "ok", screenshot: "", model_calls: 1, model_tokens: 120, written: true, write_error: "", mark_error: "", ...extra });
const counts = { rows: 9, hold: 1, not_done: 2, has_result: 3, no_snippet: 1, jobs: 4, lint_ambiguous: 1, already_pass: 2 };

describe("terminal verdicts: every way a job ends has the same shape and an honest model-call count", () => {
  test("a lint-ambiguous job made no model call and opened no browser", () => {
    const { result: out } = codeNode("v_lint")({ reasons: "snippet rusak: kurung { tidak ditutup" });
    assert.deepEqual([out.verdict, out.model_calls, out.model_tokens, out.screenshot], ["Ambiguous", 0, 0, ""]);
    assert.match(out.note, /kurung \{ tidak ditutup/);
  });
  test("an unusable spec cost one model call and is Ambiguous", () => {
    const { result: out } = codeNode("v_spec")({ why: "trigger tidak jelas (On hover)", tokens: 120 });
    assert.deepEqual([out.verdict, out.model_calls, out.model_tokens], ["Ambiguous", 1, 120]);
  });
  test("a page that will not open, and a trigger that cannot be done, are Pending, not Failed", () => {
    const open = codeNode("v_open")({ message: "login habis", page: "https://x.com/", tokens: 120 }).result;
    assert.equal(open.verdict, "Pending");
    assert.match(open.note, /login habis/);
    const action = codeNode("v_action")({ trigger: "onClick", element: "Beli", tokens: 120, c: "`target` matched no element", s: null, d: null }).result;
    assert.equal(action.verdict, "Pending");
    assert.match(action.note, /"Beli".*matched no element/);
  });
  test("the comparator's verdict costs one call; with the judge, two", () => {
    assert.equal(codeNode("v_compare")({ verdict: "Pass", note: "n", screenshot: undefined, ctx_tokens: 120 }).result.model_calls, 1);
    const judge = codeNode("v_judge")({ verdict: "Pass", note: "n", screenshot: "/s.png", ctx_tokens: 120, judge_tokens: 80 }).result;
    assert.deepEqual([judge.model_calls, judge.model_tokens], [2, 200]);
  });
});

describe("item_out and a person's answer", () => {
  test("an Ambiguous job is not written; a written one with a Notion error is reported as not written", () => {
    const item = { job_id: "j", page_id: "p", platform: "web", component: "c", event: "e", trigger: "t" };
    const base = { model_calls: 1, model_tokens: 5, note: "n", screenshot: "" };
    const out = (res, write_error) => codeNode("item_out")({ job: item, res: { ...base, ...res }, write_error, mark_error: null }).result;
    assert.equal(out({ verdict: "Ambiguous" }, null).written, false);
    assert.equal(out({ verdict: "Pass" }, null).written, true);
    const failed = out({ verdict: "Pass" }, "Unknown property");
    assert.deepEqual([failed.written, failed.write_error], [false, "Unknown property"]);
  });

  test("each action id is one verdict, unknown ones are Pending, and the note keeps what the system said before", () => {
    const map = codeNode("h_map");
    const item = { note: "model tidak bisa memutuskan", screenshot: "/s.png" };
    assert.equal(map({ action: "pass", note: "", item }).verdict, "Pass");
    assert.equal(map({ action: "failed", note: "", item }).verdict, "Failed");
    assert.equal(map({ action: "not_implemented", note: "", item }).verdict, "Not implemented");
    assert.equal(map({ action: "whatever", note: "", item }).verdict, "Pending");
    const out = map({ action: "pass", note: "dicek manual", item });
    assert.match(out.note, /Diputuskan manusia \(Pass\).*model tidak bisa memutuskan.*Catatan: dicek manual/);
    assert.equal(out.note.includes("/s.png"), false, "the screenshot goes to Notion as an image, not as a path in the note");
  });

  test("a screenshot that could not be uploaded is carried to the summary, whichever step failed", () => {
    const item = { job_id: "j", page_id: "p", platform: "web", component: "c", event: "e", trigger: "t" };
    const res = { verdict: "Pass", model_calls: 1, model_tokens: 5, note: "n", screenshot: "/s.png" };
    const out = (upload_error, attach_error) => codeNode("item_out")({ job: item, res, write_error: null, mark_error: null, upload_error, attach_error }).result.screenshot_error;
    assert.equal(out(null, null), "");
    assert.equal(out("EACCES", null), "EACCES");
    assert.equal(out(null, "bad id"), "bad id");
  });
});

describe("Slack summary", () => {
  const summary = codeNode("summary");
  test("counts by verdict, shows skips, the model calls and what needs attention", () => {
    const written = [result({}), result({ verdict: "Failed", event: "add_to_cart", note: "kirim ganda" }), result({ verdict: "Not implemented", event: "wishlist", model_calls: 1 }), result({ verdict: "Pending", model_calls: 0, model_tokens: 0 })];
    const decided = [result({ verdict: "Pass", by_human: true, model_calls: 0, model_tokens: 0 })];
    const out = summary({ written, decided, counts, truncated: false });
    assert.equal(out.tested, 5);
    assert.deepEqual([out.passed, out.failed, out.model_calls, out.model_tokens], [2, 1, 3, 360]);
    assert.match(out.text, /5 job dites\. Pass 2, Failed 1, Pending 1, Not implemented 1, Ambiguous 0\. Diputuskan manusia.*: 1/);
    assert.match(out.text, /Hold 1, belum Done 2, sudah ada hasil 3, tanpa snippet web 1, sudah Pass 2\. Snippet rusak.*: 1/);
    assert.match(out.text, /Panggilan model: 3 \(360 token\)/);
    assert.match(out.text, /• Failed - add_to_cart \(Tombol\): kirim ganda/);
    assert.match(out.text, /• Not implemented - wishlist/);
    assert.equal(out.text.includes("jalankan lagi"), false);
  });

  test("a screenshot that failed to upload is listed, with the reason cut short", () => {
    const out = summary({ written: [result({ screenshot_error: `EACCES ${"x".repeat(400)}` })], decided: [], counts, truncated: false });
    assert.match(out.text, /• Screenshot purchase gagal diunggah ke Notion: EACCES x+/);
    assert.ok(out.text.length < 700);
  });

  test("a Notion write that failed is called out; more than one page of rows says to run again", () => {
    const out = summary({ written: [result({ written: false, write_error: "Unknown property" })], decided: [], counts, truncated: true });
    assert.match(out.text, /Notion belum terisi untuk purchase: Unknown property/);
    assert.match(out.text, /jalankan lagi/);
  });

  test("the list of problems is capped, and a long note is cut", () => {
    const many = Array.from({ length: 40 }, () => result({ verdict: "Failed", note: "x".repeat(500) }));
    const out = summary({ written: many, decided: [], counts, truncated: false });
    assert.equal(out.text.split("\n• ").length - 1, 15);
    assert.ok(out.text.length < 6000);
  });

  test("with nothing to test the message still says why, and that no model was called", () => {
    const { text } = codeNode("nothing")({ counts, truncated: false });
    assert.match(text, /tidak ada job yang perlu dites.*Hold 1.*sudah Pass 2.*Panggilan model: 0/);
  });
});
