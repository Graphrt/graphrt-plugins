/**
 * `network_log` with a REAL Chromium and a local stand-in for Google Analytics (nothing is ever sent to Google). Skipped
 * unless BROWSER_AUTOMATION_E2E=1:
 *   BROWSER_AUTOMATION_E2E=1 node --test test/e2e-network.test.mjs
 *
 * The shop page (fixtures/site.mjs) lives on 127.0.0.1, which is on the allowlist; its "analytics" is the `/g/collect`
 * endpoint of 127.0.0.2, a host that is NOT on it, so STRICT_SUBRESOURCES=1 has something to block.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { startFixtureSite } from "./fixtures/site.mjs";
import { createHarness, rejection } from "./harness.mjs";

const isEnabled = process.env.BROWSER_AUTOMATION_E2E === "1";
const skip = isEnabled ? false : "set BROWSER_AUTOMATION_E2E=1 to run";

describe("network_log (real Chromium, local analytics endpoint)", { skip }, () => {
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
  const openShop = async (extra = {}, source = "node") => {
    const opened = await harness.run("open", { url: `${site.origin}/shop`, ...extra }, { source });
    return opened.data.session;
  };
  const settle = (session, source = "node") => harness.run("wait_for", { session, network_idle: true }, { source });

  test("recording is off unless `open` asks: network_log says so, and nothing is kept", async () => {
    harness = await createHarness({ environment });
    const session = await openShop();
    await settle(session);
    const error = await rejection(harness.runNode("network_log", { session }));
    assert.equal(error.kind, "invalid_input");
    assert.match(error.message, /capture_network/);
  });

  test("a click flow: page_view on load, then purchase and scroll after the click, read with a cursor", async () => {
    harness = await createHarness({ environment });
    const session = await openShop({ capture_network: { hosts: [analyticsHost()] } });
    await settle(session);

    const first = (await harness.runNode("network_log", { session })).data;
    assert.equal(first.untrusted_content, true);
    assert.deepEqual(first.capture_hosts, [analyticsHost()]);
    assert.deepEqual(first.event_names, ["page_view"]);
    assert.equal(first.events[0].measurement_id, "G-TEST123");
    assert.deepEqual(first.events[0].params, { page_title: "Toko" });
    assert.equal(first.events[0].outcome, "completed");
    assert.equal(first.events[0].status, 204);
    const before = first.cursor;

    await harness.runNode("click", { session, target: { role: "button", name: "Beli" } });
    await settle(session);
    const after = await harness.runNode("network_log", { session, cursor: before, path: "/g/collect*" });
    assert.equal(after.next_cursor, null);
    assert.deepEqual(after.data.events.map((event) => event.name), ["purchase", "scroll"]);
    const [purchase, scroll] = after.data.events;
    assert.deepEqual(purchase.params, { currency: "IDR", value: 150000, transaction_id: "T-1001", coupon_code: "[disembunyikan]", contact: "[disembunyikan]" });
    assert.deepEqual(purchase.user_properties, { plan: "pro" });
    assert.equal(purchase.item_count, 1);
    assert.deepEqual(scroll.params, { percent_scrolled: 90 });
    assert.equal(after.data.entries[0].method, "POST");
    assert.equal(after.data.entries[0].url, `${analytics.origin}/g/collect`);

    // The site really received the personal identifiers; the result never carries them.
    assert.ok(analytics.state.collects.some((collect) => collect.search.includes("cid=1111.2222")), "the endpoint got the real request");
    assert.equal(analytics.state.collects.length, 2);
    const text = JSON.stringify([first, after.data]);
    for (const secret of ["1111.2222", "203.0.113.9", "5551", "budi@example.com", "DISKON50", "1766"]) assert.equal(text.includes(secret), false, secret);
    assert.deepEqual(after.data.entries[0].ga4.omitted_params.sort(), ["_p", "cid", "sid", "uip"]);
    assert.equal(after.data.entries[0].ga4.page.location, `${site.origin}/shop`, "the page location lost its query and fragment");
  });

  test("a request to another recorded host has its sensitive query values masked; a host that is not recorded is not listed", async () => {
    harness = await createHarness({ environment });
    const session = await openShop({ capture_network: { hosts: ["127.0.0.1", analyticsHost()] } });
    await settle(session);
    await harness.runNode("click", { session, target: { role: "button", name: "Beli" } });
    await settle(session);
    const { data } = await harness.runNode("network_log", { session, host: "127.0.0.1", max_entries: 100 });
    const ping = data.entries.find((entry) => entry.path === "/api/ping");
    assert.equal(ping.url, `${site.origin}/api/ping?page=2&token=[disembunyikan]&email=[disembunyikan]&sort=asc`);
    assert.equal(ping.status, 200);
    assert.equal(ping.resource_type, "fetch");
    assert.equal(ping.frame, "main");
    assert.ok(data.entries.every((entry) => entry.host === "127.0.0.1"));
    assert.equal(JSON.stringify(data).includes("SECRET-TOKEN-1"), false);

    const filtered = await rejection(harness.runNode("network_log", { session, host: "127.0.0.3" }));
    assert.equal(filtered.kind, "invalid_input");
  });

  test("with STRICT_SUBRESOURCES=1 the blocked analytics request is listed with the reason, and nothing reaches the endpoint", async () => {
    harness = await createHarness({ environment: { ...environment, BROWSER_AUTOMATION_STRICT_SUBRESOURCES: "1" } });
    const session = await openShop({ capture_network: { hosts: [analyticsHost()] } });
    await settle(session);
    await harness.runNode("click", { session, target: { role: "button", name: "Beli" } });
    await settle(session);
    const { data } = await harness.runNode("network_log", { session });
    assert.ok(data.entries.length >= 2);
    for (const entry of data.entries) {
      assert.equal(entry.outcome, "blocked");
      assert.match(entry.reason, /BROWSER_AUTOMATION_STRICT_SUBRESOURCES=1/);
    }
    assert.deepEqual(data.event_names, ["page_view", "purchase", "scroll"]);
    assert.ok(data.events.every((event) => event.outcome === "blocked" && event.status === null));
    assert.equal(analytics.state.collects.length, 0, "strict mode kept every event from leaving; the log says so");
  });

  test("an agent tool can open with capture and read the log without BROWSER_AUTOMATION_TOOL_ALLOW_INPUT", async () => {
    harness = await createHarness({ environment });
    const session = await openShop({ capture_network: { hosts: analyticsHost() } }, "tool");
    await settle(session, "tool");
    const { data } = await harness.runTool("network_log", { session, since: new Date(Date.now() - 60000).toISOString() });
    assert.deepEqual(data.event_names, ["page_view"]);
    const refused = await rejection(harness.runTool("click", { session, target: { role: "button", name: "Beli" } }));
    assert.match(refused.message, /ALLOW_INPUT/);
  });

  test("max_entries pages through the buffer with next_cursor", async () => {
    harness = await createHarness({ environment });
    const session = await openShop({ capture_network: { hosts: ["127.0.0.1", analyticsHost()] } });
    await settle(session);
    const first = await harness.runNode("network_log", { session, max_entries: 1 });
    assert.equal(first.data.count, 1);
    assert.equal(first.data.truncated, true);
    assert.ok(first.next_cursor);
    const rest = await harness.runNode("network_log", { session, cursor: first.next_cursor, max_entries: 100 });
    assert.equal(rest.data.entries.every((entry) => entry.seq > Number(first.next_cursor)), true);
    assert.equal(rest.next_cursor, null);
  });

  describe("wait_for a request, and event_counts (a single-page app that sends its page_view twice)", () => {
    const openSpa = async (extra = {}) => {
      const opened = await harness.run("open", { url: `${site.origin}/spa-analytics`, capture_network: { hosts: [analyticsHost()] }, ...extra });
      return opened.data.session;
    };

    test("network_idle returns at once after a client-side route change; wait_for `request` waits for the event, from a cursor", async () => {
      harness = await createHarness({ environment });
      const session = await openSpa();
      const first = await harness.runNode("wait_for", { session, request: { path: "/g/collect*", event_name: "page_view" }, timeout_seconds: 10 });
      assert.equal(first.data.request_matches, 1);
      const before = (await harness.runNode("network_log", { session })).data;
      assert.equal(before.cursor, first.data.cursor, "the cursor of wait_for is the position of the log");
      assert.deepEqual(before.event_counts, { page_view: 1 });

      await harness.runNode("click", { session, target: { role: "link", name: "Tentang" } });
      await harness.runNode("wait_for", { session, url: "**/tentang" });
      await harness.runNode("wait_for", { session, network_idle: true });
      assert.equal(analytics.state.collects.length, 1, "network_idle came back before the tag sent anything: this is the gap");

      const sent = await harness.runNode("wait_for", { session, request: { host: analyticsHost(), path: "/g/collect*", event_name: "page_view", count: 2, cursor: before.cursor }, timeout_seconds: 10 });
      assert.equal(sent.data.request_matches, 2);
      assert.equal(analytics.state.collects.length, 3);

      const after = (await harness.runNode("network_log", { session, cursor: before.cursor, path: "/g/collect*" })).data;
      assert.deepEqual(after.event_names, ["page_view"], "event_names lists a name once");
      assert.deepEqual(after.event_counts, { page_view: 2 }, "event_counts shows it was sent twice");
      assert.equal(after.entries.length, 2);
    });

    test("without a cursor an earlier request counts; with the cursor of now it does not, and the wait times out saying what it saw", async () => {
      harness = await createHarness({ environment });
      const session = await openSpa();
      await harness.runNode("wait_for", { session, request: { event_name: "page_view" }, timeout_seconds: 10 });
      const { data } = await harness.runNode("network_log", { session });
      const started = Date.now();
      const error = await rejection(harness.runNode("wait_for", { session, request: { event_name: "page_view", cursor: data.cursor }, timeout_seconds: 1 }));
      assert.equal(error.kind, "timeout");
      assert.match(error.message, /0 of 1 matching `page_view` event\(s\) seen/);
      assert.ok(Date.now() - started >= 900, "it waited for the timeout");
    });

    test("an agent tool may wait for a request too (read only)", async () => {
      harness = await createHarness({ environment });
      const session = (await harness.run("open", { url: `${site.origin}/spa-analytics`, capture_network: { hosts: [analyticsHost()] } }, { source: "tool" })).data.session;
      const { data } = await harness.runTool("wait_for", { session, request: { event_name: "page_view" }, timeout_seconds: 10 });
      assert.equal(data.request_matches, 1);
    });

    test("it needs `capture_network`, stays inside the recorded hosts, and is one condition among the others", async () => {
      harness = await createHarness({ environment });
      const plain = (await harness.runNode("open", { url: `${site.origin}/spa-analytics` })).data.session;
      const unrecorded = await rejection(harness.runNode("wait_for", { session: plain, request: {}, timeout_seconds: 1 }));
      assert.equal(unrecorded.kind, "invalid_input");
      assert.match(unrecorded.message, /capture_network/);

      const session = await openSpa();
      const outside = await rejection(harness.runNode("wait_for", { session, request: { host: "127.0.0.1" }, timeout_seconds: 1 }));
      assert.equal(outside.kind, "invalid_input");
      const two = await rejection(harness.runNode("wait_for", { session, request: {}, network_idle: true }));
      assert.equal(two.kind, "invalid_input");
      assert.match(two.message, /exactly one/i);
    });
  });
});
