/**
 * The whole workflow, with a REAL graphrt and a REAL Chromium, against pretend Notion, Slack, model, shop and analytics (nothing
 * leaves the machine, no real model is called). Skipped unless both are there:
 *   BROWSER_AUTOMATION_E2E=1 QA_TRACKING_GRAPHRT=/path/to/graphrt node --test test/e2e.test.mjs
 * (graphrt 0.13 or newer, `graphrt` on the PATH works too; Chromium from `npx playwright install chromium` in browser-automation/).
 *
 * `graphrt run qa-tracking/ga4-web.yaml` is run as a person would run it; the only things added are the pretend services and the
 * answers to the `human-input` pauses, which graphrt asks for by design.
 */
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { notionPage } from "./fakes/fake-notion.mjs";
import { ROW_ID, trackingPlanRows } from "./fakes/tracking-plan.mjs";
import { findGraphrt, pausedAt, startWorld } from "./harness.mjs";

const graphrt = await findGraphrt();
const skip = process.env.BROWSER_AUTOMATION_E2E !== "1" ? "set BROWSER_AUTOMATION_E2E=1 to run" : !graphrt ? "needs graphrt 0.13 or newer: put it on the PATH or set QA_TRACKING_GRAPHRT" : false;

/** Answers every pause of a run with the action `answers` gives for its node (default pending); returns the final output and the pauses seen. */
async function answerAll(world, firstOutcome, answers) {
  const pauses = [];
  let outcome = firstOutcome;
  while (pausedAt(outcome.output)) {
    const node = pausedAt(outcome.output);
    pauses.push(node);
    outcome = await world.resume(node, answers[node] ?? "pending");
  }
  return { outcome, pauses };
}

describe("ga4-web.yaml end to end (real graphrt, real Chromium, pretend services)", { skip, timeout: 900000 }, () => {
  describe("a full run over the tracking plan", () => {
    let world;
    let first;
    let final;
    let atFirstPause;

    before(async () => {
      world = await startWorld();
      first = await world.start();
      atFirstPause = { attachments: world.notion.attachments.length, llmCalls: world.llm.calls.length, slackPosts: world.slack.posts.length, results: Object.fromEntries(Object.entries(ROW_ID).map(([name, id]) => [name, world.notion.result(id)])) };
      // The pauses come in the order of the rows: apply_coupon (hidden value), share (broken snippet), hover_menu (unknown trigger).
      final = await answerAll(world, first, { "humans[0]/ask": "pass", "humans[1]/ask": "failed", "humans[2]/ask": "pending" });
    });
    after(async () => world?.cleanup());

    test("the workflow is valid for this graphrt and the plugin copies", async () => {
      const validation = await world.validate();
      assert.equal(validation.code, 0, validation.output);
    });

    test("Notion is asked for Done rows whose result is empty or Failed, page after page until it has no more", () => {
      const filter = { and: [{ property: "Status", status: { equals: "Done" } }, { or: [{ property: "Testing Result", select: { is_empty: true } }, { property: "Testing Result", select: { equals: "Failed" } }] }] };
      const firstRunQueries = world.notion.queries.slice(0, 3);
      assert.deepEqual(firstRunQueries.map((query) => query.start_cursor), [undefined, "5", "10"], "14 matching rows at 5 a page: three pages, each asked with the cursor of the one before");
      for (const query of firstRunQueries) assert.deepEqual([query.page_size, query.filter], [5, filter]);
      assert.equal(world.notion.queries.length, 3, "nothing is asked after the last page");
    });

    test("every row of every page was tested: the rows of the second and third page too", () => {
      for (const name of ["view_promotion", "select_content", "add_payment_info", "view_item", "apply_coupon", "share", "ghost_click", "hover_menu"]) assert.notEqual(world.notion.result(ROW_ID[name]), null, name);
    });

    test("the run pauses only for Ambiguous rows, and only after every other row is done and written", () => {
      assert.equal(pausedAt(first.output), "humans[0]/ask");
      assert.match(first.output, /apply_coupon.*Model tidak bisa memutuskan/, "the first question is the hidden coupon the judge could not read");
      assert.deepEqual(final.pauses, ["humans[0]/ask", "humans[1]/ask", "humans[2]/ask"]);
      assert.equal(atFirstPause.slackPosts, 0, "no summary before the people answered");
      for (const name of ["share", "hover_menu", "apply_coupon"]) assert.equal(atFirstPause.results[name], null, `${name} is not written while it waits for a person`);
      for (const name of ["page_view", "purchase", "add_to_cart", "sign_up", "wishlist_add", "view_promotion", "select_content", "add_payment_info", "view_item", "ghost_click"]) assert.notEqual(atFirstPause.results[name], null, `${name} is written before the pauses`);
    });

    test("each row got the verdict its behaviour earns, in Notion", () => {
      const result = (name) => world.notion.result(ROW_ID[name]);
      assert.deepEqual(
        {
          page_view: result("page_view"), purchase: result("purchase"), add_to_cart: result("add_to_cart"), sign_up: result("sign_up"), wishlist_add: result("wishlist_add"),
          view_promotion: result("view_promotion"), select_content: result("select_content"), add_payment_info: result("add_payment_info"), view_item: result("view_item"),
          ghost_click: result("ghost_click"), share: result("share"), hover_menu: result("hover_menu"), apply_coupon: result("apply_coupon"),
        },
        {
          page_view: "Pass", purchase: "Pass", add_to_cart: "Failed", sign_up: "Pass", wishlist_add: "Not implemented",
          view_promotion: "Pass", select_content: "Pass", add_payment_info: "Failed", view_item: "Pass",
          ghost_click: "Pending", share: "Failed", hover_menu: "Pending", apply_coupon: "Pass",
        },
      );
    });

    test("rows that must not be tested were not touched", () => {
      for (const name of ["hold_row", "wip_row", "no_snippet"]) assert.equal(world.notion.result(ROW_ID[name]), null, name);
      assert.equal(world.notion.result(ROW_ID.passed_row), "Pass");
      const written = new Set(world.notion.updates.map((update) => update.page_id));
      for (const name of ["hold_row", "wip_row", "no_snippet", "passed_row"]) assert.equal(written.has(ROW_ID[name]), false, name);
    });

    test("the Test Note says why, with the numbers a developer needs", () => {
      const note = (name) => world.notion.note(ROW_ID[name]);
      assert.match(note("add_to_cart"), /terkirim 2x, harusnya 1x \(kirim ganda\)/);
      assert.match(note("add_payment_info"), /payment_type = gopay, harusnya ovo/);
      assert.match(note("wishlist_add"), /tidak terkirim setelah trigger onClick/);
      assert.match(note("purchase"), /terkirim 1x setelah trigger onClick, 5 aturan param sesuai/);
      assert.match(note("ghost_click"), /"Tombol Hantu"/);
      assert.match(note("share"), /Diputuskan manusia \(Failed\).*kurung \{ tidak ditutup/);
      for (const name of Object.keys(ROW_ID)) assert.equal(note(name).includes("Screenshot") || note(name).includes("/shots/"), false, `${name}: no local path in the note`);
    });

    test("each screenshot is uploaded to Notion and attached to its own page as an image", async () => {
      const files = await readdir(join(world.directory, "shots"));
      assert.equal(world.notion.uploads.size, 10, "one upload per job that reached the page");
      assert.equal(world.notion.attachments.length, 10);
      for (const upload of world.notion.uploads.values()) {
        assert.equal(upload.status, "uploaded");
        assert.match(upload.filename, /\.png$/);
        assert.equal(upload.bytes.subarray(1, 4).toString(), "PNG", "the bytes that arrived are a PNG");
        assert.ok(files.includes(upload.filename), "it is a file of the screenshot folder");
      }
      const attached = new Set(world.notion.attachments.map((attachment) => attachment.page_id));
      for (const name of ["page_view", "purchase", "add_to_cart", "sign_up", "wishlist_add", "view_promotion", "select_content", "add_payment_info", "view_item", "apply_coupon"]) assert.ok(attached.has(ROW_ID[name]), `${name} has its screenshot`);
      for (const name of ["ghost_click", "share", "hover_menu"]) assert.equal(attached.has(ROW_ID[name]), false, `${name} never reached a page`);
      const [block] = world.notion.attachments[0].children;
      assert.deepEqual([block.type, block.image.type], ["image", "file_upload"]);
      assert.ok(world.notion.uploads.has(block.image.file_upload.id));
      assert.match(block.image.caption[0].text.content, /^Screenshot: page_view \(Pass\)$/);
    });

    test("the screenshot of a row a person decided is attached after the answer, not before", () => {
      assert.equal(atFirstPause.attachments, 9, "apply_coupon waited for a person");
    });

    test("one screenshot per job that reached the page", async () => {
      const files = await readdir(join(world.directory, "shots"));
      assert.equal(files.length, 10, "10 jobs ran the trigger; the pending, lint-ambiguous and spec-ambiguous ones took none");
      for (const file of files) assert.match(file, /\.png$/);
    });

    test("the shop's analytics really received the calls the verdicts are based on", () => {
      const names = world.site.collects.flatMap((collect) => [...new URLSearchParams(collect.search).getAll("en"), ...collect.body.split("\n").map((line) => new URLSearchParams(line).get("en"))]).filter(Boolean);
      for (const name of ["page_view", "begin_checkout", "purchase", "add_to_cart", "sign_up", "view_promotion", "select_content", "add_payment_info", "view_item", "apply_coupon"]) assert.ok(names.includes(name), name);
      assert.equal(names.filter((name) => name === "add_to_cart").length >= 2, true, "the double fire really happened");
      assert.equal(world.site.hits.every((hit) => /^GET \/(produk)?$|favicon/.test(hit)), true, `only the shop page was asked for: ${world.site.hits.join(", ")}`);
    });

    test("the model was called as little as the design says: one per job that has a readable row, one per unclear rule set", () => {
      const withTools = world.llm.calls.filter((call) => call.tools?.length);
      const withoutTools = world.llm.calls.filter((call) => !call.tools?.length);
      assert.equal(withTools.length, 12, "13 jobs, one of them with a broken snippet that never reached the model");
      assert.equal(withoutTools.length, 2, "the judge ran for view_item and apply_coupon only");
      assert.equal(world.llm.calls.length, 14);
      assert.equal(atFirstPause.llmCalls, 14, "no model call is made after a person answers");
      for (const call of world.llm.calls) {
        assert.equal(call.model, "gpt-4o-mini");
        assert.equal(call.temperature, 0);
      }
      assert.equal(JSON.stringify(world.llm.calls).includes("old_feature"), false, "a Hold row never reached the model");
      assert.equal(JSON.stringify(world.llm.calls).includes("old_pass"), false, "a row that already has a result never reached the model");
    });

    test("one Slack summary, in the channel, with the counts and the number of model calls", () => {
      assert.equal(world.slack.posts.length, 1);
      const [post] = world.slack.posts;
      assert.equal(post.channel, "#qa-tracking");
      assert.match(post.text, /13 job dites\. Pass 7, Failed 3, Pending 2, Not implemented 1, Ambiguous 0\./);
      // Notion's own filter already left out Hold, not-Done and Pass rows (the plan checks them again, see plan.test.mjs): only the row without a web snippet reaches the plan.
      assert.match(post.text, /Hold 0, belum Done 0, sudah ada hasil 0, tanpa snippet web 1, sudah Pass 0\. Snippet rusak.*: 1/);
      assert.match(post.text, /Diputuskan manusia.*: 3/);
      assert.match(post.text, /Panggilan model: 14 \(1680 token\)/);
      assert.match(post.text, /Failed - add_to_cart/);
      assert.match(final.outcome.output, /13 job dites/);
    });

    test("no token or key appears in the output of the run", () => {
      for (const secret of ["ntn_fake_token_for_tests", "xoxb-fake-token-for-tests", "sk-fake-key-for-tests"]) assert.equal(`${first.output}${final.outcome.output}`.includes(secret), false, secret);
    });
  });

  describe("a second run when Notion forgot the writes: the state store keeps a Pass from being tested again", () => {
    let world;
    let firstRunCalls;
    let secondRun;
    before(async () => {
      world = await startWorld({ notionReadOnly: true });
      await answerAll(world, await world.start(), { "humans[0]/ask": "pass", "humans[1]/ask": "failed", "humans[2]/ask": "pending" });
      firstRunCalls = world.llm.calls.length;
      world.slack.posts.length = 0;
      secondRun = await answerAll(world, await world.start(), {});
    });
    after(async () => world?.cleanup());

    test("only the jobs that did not pass run again", () => {
      const rerun = world.llm.calls.slice(firstRunCalls).filter((call) => call.tools?.length).length;
      assert.equal(rerun, 5, "13 jobs, 7 passed before, 1 broken snippet: 5 reach the model (add_to_cart, wishlist_add, add_payment_info, ghost_click, hover_menu)");
      assert.equal(world.llm.calls.slice(firstRunCalls).filter((call) => !call.tools?.length).length, 0, "no judge: the jobs that needed it had passed");
    });

    test("the summary says how many were skipped as already Pass", () => {
      assert.equal(world.slack.posts.length, 1);
      assert.match(world.slack.posts[0].text, /6 job dites\. Pass 0.*sudah Pass 7/s);
      assert.equal(secondRun.pauses.length, 2, "the broken snippet and the unknown trigger ask again; the hidden coupon had passed");
    });
  });

  describe("nothing to test", () => {
    let world;
    let outcome;
    before(async () => {
      const rows = trackingPlanRows().filter((page) => ["hold_row", "wip_row", "passed_row", "no_snippet"].some((name) => page.id === ROW_ID[name]));
      rows.push(notionPage("bbbbbbbb-0000-4000-8000-000000000001", { status: "Done", result: "Pass", component: "x", trigger: "On click", event: "e", snippet: "gtag('event','e');" }));
      world = await startWorld({ rows });
      outcome = await world.start();
    });
    after(async () => world?.cleanup());

    test("the run finishes, says so in Slack, and spends nothing: no model call, no browser", () => {
      assert.equal(outcome.code, 0, outcome.output);
      assert.equal(world.llm.calls.length, 0);
      assert.equal(world.site.hits.length, 0);
      assert.equal(world.notion.updates.length, 0);
      assert.equal(world.slack.posts.length, 1);
      assert.match(world.slack.posts[0].text, /tidak ada job yang perlu dites.*Panggilan model: 0/);
    });
  });

  describe("a screenshot that cannot be uploaded", () => {
    let world;
    let outcome;
    before(async () => {
      const rows = trackingPlanRows().filter((page) => page.id === ROW_ID.page_view);
      world = await startWorld({ rows, failUploads: true });
      outcome = await world.start();
    });
    after(async () => world?.cleanup());

    test("never changes the verdict: the row is written, the summary says what failed", () => {
      assert.equal(outcome.code, 0, outcome.output);
      assert.equal(world.notion.result(ROW_ID.page_view), "Pass");
      assert.equal(world.notion.attachments.length, 0);
      assert.match(world.slack.posts[0].text, /Screenshot page_view gagal diunggah ke Notion: .*uploads are refused/);
    });
  });

  describe("a database bigger than the pages the workflow reads", () => {
    let world;
    let outcome;
    before(async () => {
      // 25 rows that match the filter but have no web snippet: nothing to test, so the run costs nothing, and 20 pages of 1 are the limit.
      const rows = Array.from({ length: 25 }, (_, index) => notionPage(`dddddddd-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, { status: "Done", result: "", component: `c${index}`, trigger: "On click", event: `e${index}`, snippet: "" }));
      world = await startWorld({ rows, pageSize: 1 });
      outcome = await world.start();
    });
    after(async () => world?.cleanup());

    test("reads at most 20 pages, and says so in Slack, so the next run takes the rest", () => {
      assert.equal(outcome.code, 0, outcome.output);
      assert.equal(world.notion.queries.length, 20);
      assert.match(world.slack.posts[0].text, /tanpa snippet web 20\b/);
      assert.match(world.slack.posts[0].text, /jalankan lagi/);
    });
  });
});
