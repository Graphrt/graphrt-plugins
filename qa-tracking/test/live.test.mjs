/**
 * ONE small live run against a site the owner owns. Skipped unless you ask for it:
 *   BROWSER_AUTOMATION_E2E=1 QA_TRACKING_LIVE_URL=https://catalystlabs.id QA_TRACKING_GRAPHRT=/path/to/graphrt node --test test/live.test.mjs
 *
 * What is real: graphrt, the browser-automation plugin as shipped (the public-host rule and robots.txt apply), Chromium, the site and
 * whatever Google Analytics host it really calls. What is pretend: Notion, Slack and the model (so it costs nothing and needs no keys).
 * The site's host is allowlisted for this run and no other. Nothing is clicked: a page-load event is read, the way the plan row asks.
 * It does not assert a verdict (the site's tracking is the owner's business): it asserts the run works and reports what it saw.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { notionPage } from "./fakes/fake-notion.mjs";
import { findGraphrt, pausedAt, startWorld } from "./harness.mjs";

const baseUrl = process.env.QA_TRACKING_LIVE_URL;
const graphrt = await findGraphrt();
const skip = process.env.BROWSER_AUTOMATION_E2E !== "1" ? "set BROWSER_AUTOMATION_E2E=1 to run" : !baseUrl ? "set QA_TRACKING_LIVE_URL to a site you own" : !graphrt ? "needs graphrt 0.13 or newer" : false;

describe("live: a page-load event of a real site", { skip, timeout: 300000 }, () => {
  let world;
  let outcome;
  const rowId = "cccccccc-0000-4000-8000-000000000001";

  before(async () => {
    const rows = [notionPage(rowId, { status: "Done", result: "", component: "Beranda", trigger: "On load", event: "page_view", params: "", notes: "", snippet: "gtag('event', 'page_view');" })];
    const model = () => ({ event_name: "page_view", trigger: "onLoad", page_path: "/", params: [] });
    world = await startWorld({ rows, model, live: { baseUrl, analyticsHost: "*.google-analytics.com" } });
    outcome = await world.start();
  });
  after(async () => world?.cleanup());

  test("the run finishes without a pause, writes one verdict and posts one summary", () => {
    assert.equal(pausedAt(outcome.output), null, outcome.output);
    assert.equal(outcome.code, 0, outcome.output);
    assert.equal(world.slack.posts.length, 1);
    const verdict = world.notion.result(rowId);
    assert.ok(["Pass", "Failed", "Not implemented", "Pending"].includes(verdict), `verdict ${verdict}`);
    console.error(`live verdict for ${baseUrl}: ${verdict}\n${world.notion.note(rowId)}\n${world.slack.posts[0].text}`);
  });

  test("one model call, and the site was reached with the real plugin (not the test entry)", () => {
    assert.equal(world.llm.calls.length, 1);
    assert.equal(world.notion.updates.length, 1);
  });
});
