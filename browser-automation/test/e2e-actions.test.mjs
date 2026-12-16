/**
 * `goto`, `scroll` and `drag` with a REAL Chromium and a local stand-in for Google Analytics (nothing is sent to Google).
 * Skipped unless BROWSER_AUTOMATION_E2E=1:
 *   BROWSER_AUTOMATION_E2E=1 node --test test/e2e-actions.test.mjs
 *
 * The lab page (fixtures/site.mjs) lives on 127.0.0.1, which is on the allowlist; its "analytics" is the `/g/collect` endpoint
 * of 127.0.0.2. A far-away banner reports `view_promotion` once it is on screen, a carousel reports `select_content` after a
 * leftward swipe and a drop area reports `drop_item`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { startFixtureSite } from "./fixtures/site.mjs";
import { createHarness, rejection } from "./harness.mjs";

const skip = process.env.BROWSER_AUTOMATION_E2E === "1" ? false : "set BROWSER_AUTOMATION_E2E=1 to run";

describe("goto, scroll and drag (real Chromium, local analytics endpoint)", { skip }, () => {
  let site;
  let analytics;
  let harness;
  const environment = { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1", BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100", BROWSER_AUTOMATION_RESPECT_ROBOTS: "0" };

  before(async () => {
    analytics = await startFixtureSite({ host: "127.0.0.2" });
    site = await startFixtureSite({ host: "127.0.0.1", otherOrigin: () => analytics.origin });
  });
  after(async () => {
    await site?.close();
    await analytics?.close();
  });
  beforeEach(() => {
    site.reset();
    analytics.reset();
  });
  afterEach(async () => harness?.cleanup());

  const analyticsHost = () => new URL(analytics.origin).hostname;
  const openLab = async () => {
    harness = await createHarness({ environment });
    const opened = await harness.runNode("open", { url: `${site.origin}/lab`, capture_network: { hosts: [analyticsHost()] } });
    await harness.runNode("wait_for", { session: opened.data.session, network_idle: true });
    return opened.data.session;
  };
  const eventNames = async (session) => (await harness.runNode("network_log", { session, path: "/g/collect*", max_entries: 100 })).data.event_names;
  const waitForEvent = (session, name) => harness.runNode("wait_for", { session, request: { event_name: name }, timeout_seconds: 10 });

  test("goto moves the session to another page of the same site", async () => {
    const session = await openLab();
    const moved = await harness.runNode("goto", { session, url: `${site.origin}/lab/dua` });
    assert.equal(moved.data.title, "Lab dua");
    assert.equal(moved.data.status, 200);
    assert.equal(moved.data.url, `${site.origin}/lab/dua`);
  });

  test("goto refuses a host that is not on the allowlist, and a non-http URL", async () => {
    const session = await openLab();
    const elsewhere = await rejection(harness.runNode("goto", { session, url: `${analytics.origin}/lab` }));
    assert.equal(elsewhere.kind, "permission_denied");
    const scheme = await rejection(harness.runNode("goto", { session, url: "file:///etc/passwd" }));
    assert.equal(scheme.kind, "invalid_input");
  });

  test("scroll to an element makes an element-visible event fire; nothing fires before", async () => {
    const session = await openLab();
    assert.deepEqual(await eventNames(session), ["page_view"]);
    await harness.runNode("scroll", { session, target: { label: "Promo musim panas" } });
    await waitForEvent(session, "view_promotion");
    const log = (await harness.runNode("network_log", { session, path: "/g/collect*" })).data;
    const promotion = log.events.find((event) => event.name === "view_promotion");
    assert.deepEqual(promotion.params, { promotion_name: "musim-panas", index: 1 });
  });

  test("scroll by direction moves the page; `top` brings it back", async () => {
    const session = await openLab();
    await harness.runNode("scroll", { session, direction: "bottom" });
    await waitForEvent(session, "view_promotion");
    await harness.runNode("scroll", { session, direction: "top" });
    await harness.runNode("scroll", { session, direction: "down", pixels: 300 });
  });

  test("scroll wants exactly one of target or direction", async () => {
    const session = await openLab();
    assert.equal((await rejection(harness.runNode("scroll", { session }))).kind, "invalid_input");
    assert.equal((await rejection(harness.runNode("scroll", { session, direction: "down", target: { text: "Lab" } }))).kind, "invalid_input");
    assert.equal((await rejection(harness.runNode("scroll", { session, direction: "sideways" }))).kind, "invalid_input");
    assert.equal((await rejection(harness.runNode("scroll", { session, target: { text: "Lab" }, pixels: 5 }))).kind, "invalid_input");
  });

  test("drag by an offset swipes the carousel; a short drag does not count as a swipe", async () => {
    const session = await openLab();
    await harness.runNode("scroll", { session, target: { label: "Banner carousel" } });
    await harness.runNode("drag", { session, target: { label: "Banner carousel" }, offset: { x: -30, y: 0 } });
    await harness.runNode("wait_for", { session, network_idle: true });
    assert.equal((await eventNames(session)).includes("select_content"), false);
    await harness.runNode("drag", { session, target: { label: "Banner carousel" }, offset: { x: -200, y: 0 } });
    await waitForEvent(session, "select_content");
    const log = (await harness.runNode("network_log", { session, path: "/g/collect*" })).data;
    assert.deepEqual(log.events.find((event) => event.name === "select_content").params, { content_type: "banner" });
  });

  test("drag onto another element drops it there", async () => {
    const session = await openLab();
    await harness.runNode("scroll", { session, target: { label: "Banner carousel" } });
    await harness.runNode("drag", { session, target: { label: "Banner carousel" }, to: { label: "Area lepas" } });
    await waitForEvent(session, "drop_item");
  });

  test("drag wants exactly one of `to` or `offset`, and a real move", async () => {
    const session = await openLab();
    const target = { label: "Banner carousel" };
    assert.equal((await rejection(harness.runNode("drag", { session, target }))).kind, "invalid_input");
    assert.equal((await rejection(harness.runNode("drag", { session, target, to: { label: "Area lepas" }, offset: { x: 5 } }))).kind, "invalid_input");
    assert.equal((await rejection(harness.runNode("drag", { session, target, offset: { x: 0, y: 0 } }))).kind, "invalid_input");
  });

  test("a missing element is not_found for scroll and drag, and drag needs the agent opt-in", async () => {
    const session = await openLab();
    const missing = { text: "Tidak ada", exact: true };
    assert.equal((await rejection(harness.runNode("scroll", { session, target: missing, timeout_seconds: 1 }))).kind, "not_found");
    assert.equal((await rejection(harness.runNode("drag", { session, target: missing, offset: { x: 5 }, timeout_seconds: 1 }))).kind, "not_found");
    const refused = await rejection(harness.runTool("drag", { session, target: { label: "Banner carousel" }, offset: { x: -200 } }));
    assert.equal(refused.kind, "permission_denied");
  });
});
