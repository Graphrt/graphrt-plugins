/** M1: normalize, lint, filter and plan: the `plan` and `pick` code nodes, with Notion pages as plain objects. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { notionPage } from "./fakes/fake-notion.mjs";
import { codeNode } from "./workflow-code.mjs";

const plan = codeNode("plan");
const pick = codeNode("pick");
const BASE = "https://shop.example.com";
const gtag = "gtag('event', 'purchase', { currency: 'IDR' });";
const page = (id, fields) => notionPage(id, { status: "Done", result: "", component: "Tombol Beli", trigger: "On click", event: "purchase", params: "", notes: "", snippet: gtag, ...fields });
const run = (pages, extra = {}) => plan({ pages, base_url: BASE, more: null, ...extra });

describe("filter: Done, and a result that is empty or Failed", () => {
  test("Done with no result and Done with Failed run; every other row is counted and skipped", () => {
    const out = run([
      page("a", {}),
      page("b", { result: "Failed" }),
      page("c", { result: "Pass" }),
      page("d", { result: "Pending" }),
      page("e", { result: "Ambiguous" }),
      page("f", { status: "Hold" }),
      page("g", { status: "In progress" }),
      page("h", { status: "" }),
    ]);
    assert.deepEqual(out.jobs.map((job) => job.page_id), ["a", "b"]);
    assert.deepEqual({ ...out.counts }, { rows: 8, hold: 1, not_done: 2, has_result: 3, no_snippet: 0, jobs: 2, lint_ambiguous: 0, already_pass: 0 });
  });

  test("Hold wins over everything and the status is read without regard to case", () => {
    const out = run([page("a", { status: "hold" }), page("b", { status: "DONE", result: "failed" })]);
    assert.deepEqual(out.jobs.map((job) => job.page_id), ["b"]);
    assert.equal(out.counts.hold, 1);
  });

  test("a row without a web snippet is no web job (and is counted)", () => {
    const out = run([page("a", { snippet: "" }), page("b", { snippet: "   \n " })]);
    assert.deepEqual(out.jobs, []);
    assert.equal(out.counts.no_snippet, 2);
  });

  test("nothing at all is fine: no jobs, no ids", () => {
    const out = run([]);
    assert.deepEqual([out.jobs, out.job_ids], [[], []]);
  });
});

describe("planner: one job per row and platform", () => {
  test("a job carries what the later stages need, and the brief has every column the Context Builder reads", () => {
    const [job] = run([page("p1", { component: "Tombol Beli", params: "currency IDR", notes: "coupon null", devNote: "sudah rilis v2" })]).jobs;
    assert.equal(job.platform, "web");
    assert.equal(job.page_id, "p1");
    assert.equal(job.lint_status, "ok");
    assert.match(job.job_id, /^p1:web:[0-9a-f]{8}$/);
    for (const part of ["Component: Tombol Beli", "Trigger: On click", "Event: purchase", "Params: currency IDR", "Notes: coupon null", "Dev/Test Note: sudah rilis v2", `Snippet (web): ${gtag}`]) assert.ok(job.brief.includes(part), part);
  });

  test("the job id is stable for the same row and changes when the snippet, params, notes, event or trigger change", () => {
    const id = (fields) => run([page("p1", fields)]).jobs[0].job_id;
    const same = id({});
    assert.equal(id({}), same);
    for (const change of [{ snippet: `${gtag} // v2` }, { params: "x" }, { notes: "y" }, { event: "purchase2", snippet: gtag.replace("purchase", "purchase2") }, { trigger: "On load" }]) assert.notEqual(id(change), same, JSON.stringify(change));
  });

  test("long fields are cut, so one huge cell cannot make the model call expensive", () => {
    const [job] = run([page("p1", { notes: "x".repeat(10000) })]).jobs;
    assert.ok(job.brief.length < 3000);
    assert.match(job.brief, /\[dipotong\]/);
  });

  test("property types: select, status, rich text, title and multi-select read as plain text", () => {
    const pages = [{ id: "x", properties: { Status: { type: "select", select: { name: "Done" } }, "Testing Result": { type: "select", select: null }, Event: { type: "title", title: [{ plain_text: "pur" }, { plain_text: "chase" }] }, Trigger: { type: "multi_select", multi_select: [{ name: "On click" }, { name: "x" }] }, "Snippet Web": { type: "rich_text", rich_text: [{ type: "text", text: { content: gtag } }] } } }];
    const [job] = run(pages).jobs;
    assert.equal(job.event, "pur" + "chase");
    assert.equal(job.trigger, "On click, x");
  });

  test("site host and origin come from base_url; anything that is not an http(s) URL stops the run", () => {
    const out = run([], { base_url: "https://Shop.Example.com:8443/path?x=1" });
    assert.deepEqual([out.base_origin, out.site_host], ["https://shop.example.com:8443", "shop.example.com"]);
    assert.equal(run([], { base_url: "http://127.0.0.1:5000" }).site_host, "127.0.0.1");
    for (const bad of ["", "ftp://x.com", "shop.example.com", "javascript:alert(1)", "https://user:pw@evil.com"]) assert.throws(() => run([], { base_url: bad }), /base_url/, bad);
  });

  test("more than one page of rows is reported", () => {
    assert.equal(run([], { more: "cursor-2" }).truncated, true);
    assert.equal(run([], { more: null }).truncated, false);
  });
});

describe("lint: a snippet that cannot be trusted becomes an Ambiguous job (no model, no browser)", () => {
  const lint = (snippet, fields = {}) => run([page("a", { snippet, ...fields })]).jobs[0];
  const bad = (job) => {
    assert.equal(job.lint_status, "bad");
    return job.lint_reasons;
  };

  test("a clean gtag or dataLayer snippet is fine", () => {
    assert.equal(lint(gtag).lint_status, "ok");
    assert.equal(lint("dataLayer.push({ event: 'purchase', value: 1 });").lint_status, "ok");
    assert.equal(lint("window.dataLayer = window.dataLayer || [];\n// kirim\ndataLayer.push({ event: \"purchase\", note: \"a } b\" });").lint_status, "ok", "brackets inside strings and comments are not counted");
  });

  test("unbalanced brackets and unterminated strings or comments", () => {
    assert.match(bad(lint("dataLayer.push({ event: 'purchase'")), /kurung \{ tidak ditutup/);
    assert.match(bad(lint("gtag('event', 'purchase', { a: 1 }));")), /tidak berpasangan/);
    assert.match(bad(lint("gtag('event', 'purchase)")), /kutip ' tidak ditutup/);
    assert.match(bad(lint("gtag('event', 'purchase'); /* belum")), /komentar/);
  });

  test("placeholders and a snippet that sends nothing", () => {
    assert.match(bad(lint("gtag('event', 'purchase', { value: ... });")), /placeholder/);
    assert.match(bad(lint("gtag('event', 'purchase', { value: <nilai> });")), /placeholder/);
    assert.match(bad(lint("// TODO isi nanti\ngtag('event', 'purchase');")), /placeholder/);
    assert.match(bad(lint("console.log('purchase');")), /tidak ada pemanggilan analytics/);
  });

  test("the event name of the snippet must agree with the Event column, and one of them must exist", () => {
    assert.match(bad(lint("gtag('event', 'checkout_done', {});")), /checkout_done\) beda dengan kolom Event \(purchase\)/);
    assert.match(bad(lint("dataLayer.push({ event: 'other' });")), /beda/);
    assert.match(bad(lint("dataLayer.push({ value: 1 });", { event: "" })), /nama event tidak ada/);
    assert.equal(lint("gtag('event', 'purchase');", { event: "" }).lint_status, "ok", "the snippet names the event when the column is empty");
  });

  test("every reason is reported at once, and the counts say how many jobs were lint-ambiguous", () => {
    const out = run([page("a", { snippet: "console.log({ ... }" }), page("b", {})]);
    assert.equal(out.counts.lint_ambiguous, 1);
    assert.ok(out.jobs[0].lint_reasons.split("; ").length >= 3, out.jobs[0].lint_reasons);
  });
});

describe("state-store filter: a job that already passed is not tested again", () => {
  const jobs = [{ job_id: "a" }, { job_id: "b" }, { job_id: "c" }];
  test("keeps the unseen ids, in order, and counts the rest as already passed", () => {
    const out = pick({ jobs, new_ids: ["c", "a"], counts: { rows: 3 } });
    assert.deepEqual(out.jobs.map((job) => job.job_id), ["a", "c"]);
    assert.equal(out.run_count, 2);
    assert.equal(out.counts.already_pass, 1);
    assert.equal(out.counts.rows, 3);
  });
  test("everything seen means nothing to run", () => {
    assert.equal(pick({ jobs, new_ids: [], counts: {} }).run_count, 0);
  });
});
