import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import { MAX_CAPTURE_HOSTS, MAX_WAIT_COUNT, createNetworkRecorder, parseCaptureNetwork, parseHostFilter, parseRequestCondition } from "../lib/network-recorder.mjs";
import { matchesWildcard } from "../lib/wildcard.mjs";

const GA_HOSTS = ["*.google-analytics.com", "*.googletagmanager.com", "metrics.shop.example"];

function fakeRequest(url, { method = "GET", type = "xhr", postData = null, subframe = null } = {}) {
  return {
    url: () => url,
    method: () => method,
    resourceType: () => type,
    postData: () => postData,
    failure: () => null,
    frame: () => ({ parentFrame: () => (subframe ? {} : null), url: () => subframe ?? "https://shop.example/" }),
  };
}

function setup({ hosts = GA_HOSTS, maxEntries, clock = { now: 1000 } } = {}) {
  const context = new EventEmitter();
  const recorder = createNetworkRecorder({ capture: parseCaptureNetwork({ hosts }), maxEntries, now: () => clock.now });
  recorder.attach(context);
  const complete = (request, status = 200) => {
    context.emit("request", request);
    context.emit("response", { request: () => request, status: () => status });
    context.emit("requestfinished", request);
  };
  return { context, recorder, complete, clock };
}

describe("capture_network argument", () => {
  test("is off unless given, and takes a list or a comma separated text", () => {
    assert.equal(parseCaptureNetwork(undefined), null);
    assert.equal(parseCaptureNetwork(""), null);
    assert.deepEqual(parseCaptureNetwork({ hosts: "a.example, *.b.example" }).hosts, ["a.example", "*.b.example"]);
    assert.deepEqual(parseCaptureNetwork({ hosts: ["a.example"], hosts_raw: "{{x}}" }).hosts, ["a.example"]);
  });

  test("refuses what could record the whole web or is malformed", () => {
    for (const bad of [{}, { hosts: [] }, { hosts: ["*"] }, { hosts: ["*.com"] }, { hosts: ["a.example/path"] }, { hosts: ["https://a.example"] }, { hosts: [1] }, { hosts: ["a.example"], extra: 1 }, "yes", [], { hosts: Array.from({ length: MAX_CAPTURE_HOSTS + 1 }, (_, index) => `h${index}.example`) }]) {
      assert.throws(() => parseCaptureNetwork(bad), (error) => error.kind === "invalid_input", JSON.stringify(bad).slice(0, 50));
    }
  });
});

describe("host filter of network_log", () => {
  const capture = parseCaptureNetwork({ hosts: GA_HOSTS });
  test("no filter is no filter; a host inside the recorded ones is accepted", () => {
    assert.equal(parseHostFilter(undefined, capture), null);
    for (const host of ["*.google-analytics.com", "region1.google-analytics.com", "*.region1.google-analytics.com", "metrics.shop.example", "www.googletagmanager.com"]) assert.ok(parseHostFilter(host, capture), host);
  });
  test("a host outside what `open` recorded is refused, so the filter never reaches past it", () => {
    for (const host of ["evil.example", "google-analytics.com", "*.example", "*", "*.shop.example", "a.shop.example", "shop.example", "*.com", "a.example,b.example"]) {
      assert.throws(() => parseHostFilter(host, capture), (error) => error.kind === "invalid_input", host);
    }
  });
});

describe("network recorder", () => {
  test("records only the listed hosts, with method, masked URL, type, status, frame and no fragment", () => {
    const { recorder, complete, clock } = setup();
    complete(fakeRequest("https://shop.example/api?token=abc"));
    clock.now = 1100;
    complete(fakeRequest("https://region1.google-analytics.com/something?api_key=xyz&page=2#frag", { method: "POST", type: "fetch", subframe: "https://frame.example/f?x=1" }));
    const { entries, cursor } = recorder.read({ max: 10 });
    assert.equal(entries.length, 1, "shop.example is not a listed host");
    assert.equal(cursor, "1");
    assert.deepEqual({ ...entries[0], at: undefined }, {
      seq: 1, at: undefined, method: "POST", url: "https://region1.google-analytics.com/something?api_key=[disembunyikan]&page=2", host: "region1.google-analytics.com", path: "/something",
      resource_type: "fetch", outcome: "completed", status: 200, duration_ms: 0, frame: "https://frame.example/f",
    });
    assert.equal(entries[0].at, new Date(1100).toISOString());
  });

  test("the wildcard does not match the apex, exact entries only match themselves", () => {
    const { recorder, complete } = setup();
    complete(fakeRequest("https://google-analytics.com/x"));
    complete(fakeRequest("https://metrics.shop.example/x"));
    complete(fakeRequest("https://a.metrics.shop.example/x"));
    assert.deepEqual(recorder.read({ max: 10 }).entries.map((entry) => entry.host), ["metrics.shop.example"]);
  });

  test("a GA4 request becomes events; its URL drops the query and keeps no identifier; the body is not kept", () => {
    const { recorder, complete } = setup();
    complete(fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-ABC123&cid=111.222&sid=9&uip=203.0.113.9&en=page_view&ep.page_title=Home", { method: "POST", type: "ping", postData: "en=scroll&epn.percent_scrolled=90" }), 204);
    const read = recorder.read({ max: 10 });
    assert.equal(read.entries[0].url, "https://www.google-analytics.com/g/collect");
    assert.deepEqual(read.entries[0].ga4.event_names, ["page_view", "scroll"]);
    assert.equal(read.entries[0].ga4.events, undefined, "events are listed once, at the top");
    assert.deepEqual(read.events.map((event) => [event.name, event.measurement_id, event.outcome, event.status]), [["page_view", "G-ABC123", "completed", 204], ["scroll", "G-ABC123", "completed", 204]]);
    const text = JSON.stringify(read);
    for (const secret of ["111.222", "203.0.113.9"]) assert.equal(text.includes(secret), false, secret);
    assert.deepEqual(read.entries[0].ga4.omitted_params.sort(), ["cid", "sid", "uip"]);
  });

  test("a request still running is not in the list yet but is counted; the sequence follows completion", () => {
    const { recorder, context, complete } = setup();
    const slow = fakeRequest("https://www.googletagmanager.com/gtm.js?id=GTM-1");
    context.emit("request", slow);
    complete(fakeRequest("https://www.googletagmanager.com/b"));
    assert.equal(recorder.inFlight(), 1);
    assert.equal(recorder.read({ max: 10 }).entries.length, 1);
    context.emit("requestfinished", slow);
    assert.equal(recorder.inFlight(), 0);
    assert.deepEqual(recorder.read({ max: 10 }).entries.map((entry) => entry.seq), [1, 2]);
  });

  test("a failed request keeps the browser's error text; one a plugin guard aborted is `blocked` with the guard's reason", () => {
    const { recorder, context } = setup();
    const failed = { ...fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1&en=x"), failure: () => ({ errorText: "net::ERR_ABORTED" }) };
    context.emit("request", failed);
    context.emit("requestfailed", failed);
    const refused = { ...fakeRequest("https://stats.googletagmanager.com/s"), failure: () => ({ errorText: "net::ERR_BLOCKED_BY_CLIENT" }) };
    context.emit("request", refused);
    recorder.noteRefusal("stats.googletagmanager.com", "stats.googletagmanager.com is an internal host");
    context.emit("requestfailed", refused);
    const unexplained = { ...fakeRequest("https://other.googletagmanager.com/s"), failure: () => ({ errorText: "net::ERR_BLOCKED_BY_CLIENT" }) };
    context.emit("request", unexplained);
    context.emit("requestfailed", unexplained);
    const { entries, events } = recorder.read({ max: 10 });
    assert.deepEqual(entries.map((entry) => [entry.outcome, entry.reason]), [["failed", "net::ERR_ABORTED"], ["blocked", "stats.googletagmanager.com is an internal host"], ["blocked", "refused by the plugin (request cap, public-host rule or robots.txt)"]]);
    assert.equal(events[0].outcome, "failed", "an event whose request failed says so");
  });

  test("noteBlocked records a refusal with its reason once, even when the browser then reports the abort; a hop is its own entry", () => {
    const { recorder, context } = setup();
    const request = { ...fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1&en=purchase"), failure: () => ({ errorText: "net::ERR_BLOCKED_BY_CLIENT" }) };
    recorder.noteBlocked(request, { url: request.url(), reason: "host www.google-analytics.com is not in BROWSER_AUTOMATION_ALLOWED_DOMAINS (BROWSER_AUTOMATION_STRICT_SUBRESOURCES=1 limits sub-requests to the allowlist)" });
    context.emit("request", request);
    context.emit("requestfailed", request);
    recorder.noteBlocked(fakeRequest("https://shop.example/go"), { url: "https://x.googletagmanager.com/hop?token=zzz", reason: "redirect refused" });
    const { entries, events } = recorder.read({ max: 10 });
    assert.equal(entries.length, 2);
    assert.equal(entries[0].outcome, "blocked");
    assert.match(entries[0].reason, /STRICT_SUBRESOURCES=1/);
    assert.equal(events[0].name, "purchase");
    assert.equal(events[0].outcome, "blocked");
    assert.equal(entries[1].url, "https://x.googletagmanager.com/hop?token=[disembunyikan]");
  });

  test("the buffer keeps the last N; a cursor older than that reports how many were lost", () => {
    const { recorder, complete } = setup({ maxEntries: 3 });
    for (let index = 1; index <= 5; index += 1) complete(fakeRequest(`https://www.googletagmanager.com/r${index}`));
    const all = recorder.read({ max: 10 });
    assert.deepEqual(all.entries.map((entry) => entry.seq), [3, 4, 5]);
    assert.equal(all.lost, 2);
    assert.equal(recorder.read({ cursor: 2, max: 10 }).lost, 0);
    assert.equal(recorder.read({ cursor: 1, max: 10 }).lost, 1);
    assert.equal(recorder.read({ cursor: 5, max: 10 }).entries.length, 0);
  });

  test("cursor, since, host, path and max narrow the list; a truncated read hands back where to continue", () => {
    const { recorder, complete, clock } = setup();
    complete(fakeRequest("https://a.google-analytics.com/g/collect?v=2&tid=G-1&en=a"));
    clock.now = 5000;
    complete(fakeRequest("https://b.google-analytics.com/g/collect?v=2&tid=G-1&en=b"));
    complete(fakeRequest("https://b.google-analytics.com/other"));
    complete(fakeRequest("https://www.googletagmanager.com/gtag/js?id=G-1"));
    const capture = parseCaptureNetwork({ hosts: GA_HOSTS });
    assert.deepEqual(recorder.read({ since: 4000, max: 10 }).entries.map((entry) => entry.seq), [2, 3, 4]);
    assert.deepEqual(recorder.read({ hostFilter: parseHostFilter("b.google-analytics.com", capture), max: 10 }).entries.map((entry) => entry.seq), [2, 3]);
    assert.deepEqual(recorder.read({ hostFilter: parseHostFilter("*.google-analytics.com", capture), pathMatches: (path) => matchesWildcard("/g/collect*", path), max: 10 }).entries.map((entry) => entry.seq), [1, 2]);
    const first = recorder.read({ max: 2 });
    assert.equal(first.truncated, true);
    assert.equal(first.matched, 4);
    assert.equal(first.nextCursor, "2");
    assert.equal(first.cursor, "4");
    const rest = recorder.read({ cursor: Number(first.nextCursor), max: 2 });
    assert.deepEqual(rest.entries.map((entry) => entry.seq), [3, 4]);
    assert.equal(rest.truncated, false);
    assert.equal(rest.nextCursor, null);
  });

  test("a request that never ends cannot pile up", () => {
    const { recorder, context } = setup({ maxEntries: 3 });
    for (let index = 0; index < 10; index += 1) context.emit("request", fakeRequest(`https://www.googletagmanager.com/p${index}`));
    assert.equal(recorder.inFlight(), 3);
  });
});

describe("event_counts", () => {
  test("counts every event by name, so a doubled page_view shows while event_names still lists it once", () => {
    const { recorder, complete } = setup();
    complete(fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1&en=page_view"));
    complete(fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1&en=page_view"));
    complete(fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1", { method: "POST", postData: "en=scroll\nen=page_view" }));
    complete(fakeRequest("https://www.google-analytics.com/other"));
    const read = recorder.read({ max: 10 });
    assert.deepEqual(read.event_counts, { page_view: 3, scroll: 1 });
    assert.deepEqual(read.events.map((event) => event.name), ["page_view", "page_view", "scroll", "page_view"]);
  });

  test("follows the cursor and the filters, is empty without events, and is safe with an event named __proto__", () => {
    const { recorder, complete } = setup();
    assert.deepEqual(recorder.read({ max: 10 }).event_counts, {});
    complete(fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1&en=page_view"));
    const { cursor } = recorder.read({ max: 10 });
    complete(fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1&en=__proto__"));
    const after = recorder.read({ cursor: Number(cursor), max: 10 });
    assert.equal(Object.keys(after.event_counts).length, 1);
    assert.equal(Object.getOwnPropertyDescriptor(after.event_counts, "__proto__").value, 1);
    assert.equal(Object.prototype.isPrototypeOf(after.event_counts) && after.event_counts.toString === Object.prototype.toString, true);
  });

  test("counts all events of the read, not only the first 500 that are returned", () => {
    const { recorder, complete } = setup({ maxEntries: 600 });
    for (let index = 0; index < 520; index += 1) complete(fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1&en=page_view"));
    const read = recorder.read({ max: 600 });
    assert.equal(read.events.length, 500);
    assert.equal(read.events_truncated, true);
    assert.equal(read.event_counts.page_view, 520);
  });
});

describe("request condition of wait_for", () => {
  const capture = parseCaptureNetwork({ hosts: GA_HOSTS });

  test("defaults: any request, count 1, from the start of the buffer", () => {
    const condition = parseRequestCondition({}, capture);
    assert.deepEqual({ ...condition, hostFilter: null, pathMatches: null }, { hostFilter: null, pathMatches: null, eventName: null, count: 1, cursor: 0, outcome: null });
  });

  test("takes strings from workflow templates and drops the *_raw keys a template leaves behind", () => {
    const condition = parseRequestCondition({ count: "2", cursor: "17", event_name: "page_view", path: "/g/collect*", host: "*.google-analytics.com", outcome: "completed", count_raw: "{{x}}" }, capture);
    assert.equal(condition.count, 2);
    assert.equal(condition.cursor, 17);
    assert.equal(condition.eventName, "page_view");
    assert.equal(condition.pathMatches("/g/collect"), true);
    assert.equal(condition.pathMatches("/x/g/collect"), false);
    assert.ok(condition.hostFilter);
  });

  test("refuses what is malformed, unknown, out of range, or outside the recorded hosts", () => {
    const bad = ["yes", [], null, { nope: 1 }, { count: 0 }, { count: MAX_WAIT_COUNT + 1 }, { count: 1.5 }, { count: "x" }, { cursor: "-1" }, { cursor: "abc" }, { outcome: "ok" }, { path: "a".repeat(201) }, { event_name: "a".repeat(101) }, { host: "evil.example" }, { host: "*.example" }];
    for (const value of bad) assert.throws(() => parseRequestCondition(value, capture), (error) => error.kind === "invalid_input", JSON.stringify(value));
  });
});

describe("recorder scan (what wait_for counts)", () => {
  const capture = parseCaptureNetwork({ hosts: GA_HOSTS });
  const collect = (name) => `https://www.google-analytics.com/g/collect?v=2&tid=G-1&en=${name}`;

  test("counts requests after a position, filters by host, path and outcome, and hands back the new position", () => {
    const { recorder, context, complete } = setup();
    complete(fakeRequest(collect("page_view")));
    complete(fakeRequest("https://www.googletagmanager.com/gtag/js?id=G-1"));
    const failed = { ...fakeRequest(collect("scroll")), failure: () => ({ errorText: "net::ERR_ABORTED" }) };
    context.emit("request", failed);
    context.emit("requestfailed", failed);
    assert.deepEqual(recorder.scan({}), { count: 3, last: 3 });
    assert.deepEqual(recorder.scan({ after: 1 }), { count: 2, last: 3 });
    assert.equal(recorder.scan({ pathMatches: parseRequestCondition({ path: "/g/collect*" }, capture).pathMatches }).count, 2);
    assert.equal(recorder.scan({ hostFilter: parseRequestCondition({ host: "www.googletagmanager.com" }, capture).hostFilter }).count, 1);
    assert.equal(recorder.scan({ outcome: "failed" }).count, 1);
    assert.equal(recorder.scan({ outcome: "blocked" }).count, 0);
    assert.deepEqual(recorder.scan({ after: 3 }), { count: 0, last: 3 });
  });

  test("with an event name it counts events, not requests: a batch of two page_view counts twice, other events and plain requests not at all", () => {
    const { recorder, complete } = setup();
    complete(fakeRequest("https://www.google-analytics.com/g/collect?v=2&tid=G-1", { method: "POST", postData: "en=page_view\nen=page_view\nen=scroll" }));
    complete(fakeRequest(collect("scroll")));
    complete(fakeRequest("https://www.googletagmanager.com/gtag/js?id=G-1"));
    assert.equal(recorder.scan({ eventName: "page_view" }).count, 2);
    assert.equal(recorder.scan({ eventName: "scroll" }).count, 2);
    assert.equal(recorder.scan({ eventName: "purchase" }).count, 0);
  });

  test("a request still running is not counted until it finishes", () => {
    const { recorder, context } = setup();
    const slow = fakeRequest(collect("page_view"));
    context.emit("request", slow);
    assert.equal(recorder.scan({}).count, 0);
    context.emit("requestfinished", slow);
    assert.equal(recorder.scan({}).count, 1);
  });
});
