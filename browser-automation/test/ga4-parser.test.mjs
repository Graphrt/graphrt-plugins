import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_EVENTS_PER_REQUEST, isGa4CollectPath, parseGa4Collect } from "../lib/ga4-parser.mjs";

const COMMON = "v=2&tid=G-ABC123&gtm=45je5&_p=1766&cid=1111.2222&uid=user-77&uip=203.0.113.9&sid=5551&sct=2&seg=1&ul=id&sr=1280x720&dt=Toko&dl=https%3A%2F%2Fshop.example%2Fcart%3Femail%3Dbudi%40example.com%23x&dr=https%3A%2F%2Fgoogle.com%2Fsearch%3Fq%3Drahasia";
const COLLECT = "https://www.google-analytics.com/g/collect";

describe("GA4 collect parser: GET (one event in the query)", () => {
  const result = parseGa4Collect({ url: `${COLLECT}?${COMMON}&en=page_view&_et=10&ep.page_title=Toko&epn.value=12.5&up.plan=pro&upn.visits=3` });

  test("reads the event name, measurement ID, parameters and user properties", () => {
    assert.equal(result.measurement_id, "G-ABC123");
    assert.equal(result.event_count, 1);
    assert.deepEqual(result.events, [{ name: "page_view", params: { page_title: "Toko", value: 12.5 }, user_properties: { plan: "pro", visits: 3 }, engagement_time_ms: 10 }]);
  });

  test("the page location and referrer lose their query string and fragment", () => {
    assert.deepEqual(result.page, { title: "Toko", location: "https://shop.example/cart", referrer: "https://google.com/search" });
  });

  test("client, user, session and IP identifiers never come back; only their names are listed", () => {
    const text = JSON.stringify(result);
    for (const secret of ["1111.2222", "user-77", "203.0.113.9", "5551", "1766", "budi", "rahasia"]) assert.equal(text.includes(secret), false, secret);
    assert.deepEqual(result.omitted_params.sort(), ["_p", "cid", "uid", "uip", "sid"].sort());
    assert.deepEqual(result.context, { protocol_version: "2", gtm: "45je5", session_count: "2", session_engaged: "1", language: "id", screen: "1280x720" });
  });
});

describe("GA4 collect parser: POST batch (one event per line)", () => {
  const body = "en=purchase&_et=120&ep.currency=IDR&epn.value=150000&ep.transaction_id=T-1001&pr1=id123~nmKemeja&pr2=id9~nmCelana\r\nen=scroll&epn.percent_scrolled=90\n\nen=click&ep.link_url=https%3A%2F%2Fa.example%2F";
  const result = parseGa4Collect({ url: `${COLLECT}?${COMMON}`, postData: body });

  test("every line is an event, in order; a blank line is not", () => {
    assert.deepEqual(result.events.map((event) => event.name), ["purchase", "scroll", "click"]);
    assert.equal(result.event_count, 3);
    assert.deepEqual(result.events[0], { name: "purchase", params: { currency: "IDR", value: 150000, transaction_id: "T-1001" }, user_properties: {}, engagement_time_ms: 120, item_count: 2 });
    assert.deepEqual(result.events[1].params, { percent_scrolled: 90 });
  });

  test("the common fields come from the query and the events from the body", () => {
    assert.equal(result.measurement_id, "G-ABC123");
    assert.equal(result.page.location, "https://shop.example/cart");
    assert.equal(result.events.some((event) => JSON.stringify(event).includes("1111.2222")), false);
  });

  test("an event in the query and more in the body are all listed, query first", () => {
    const both = parseGa4Collect({ url: `${COLLECT}?${COMMON}&en=page_view`, postData: "en=scroll&epn.percent_scrolled=25" });
    assert.deepEqual(both.events.map((event) => event.name), ["page_view", "scroll"]);
  });
});

describe("GA4 collect parser: limits and odd input", () => {
  test("not a collect URL, or not a URL, is null", () => {
    assert.equal(parseGa4Collect({ url: "https://www.google-analytics.com/j/collect?v=1" }), null);
    assert.equal(parseGa4Collect({ url: "https://shop.example/api?en=purchase" }), null);
    assert.equal(parseGa4Collect({ url: "not a url" }), null);
    assert.equal(isGa4CollectPath("/g/collect"), true);
    assert.equal(isGa4CollectPath("/analytics/g/collect"), true);
    assert.equal(isGa4CollectPath("/g/collect/more"), false);
  });

  test("a first-party (server-side tagging) host works the same", () => {
    assert.equal(parseGa4Collect({ url: "https://metrics.shop.example/g/collect?v=2&tid=G-X1&en=login" }).events[0].name, "login");
  });

  test("values that look secret are masked even inside event parameters", () => {
    const [event] = parseGa4Collect({ url: `${COLLECT}?v=2&tid=G-X1&en=generate_lead&ep.contact=budi%40example.com&ep.coupon_code=DISKON50&ep.auth_token=abc&ep.note=halo&ep.blob=${"a".repeat(40)}&ep.order_uuid=123e4567-e89b-12d3-a456-426614174000` }).events;
    assert.deepEqual(event.params, { contact: "[disembunyikan]", coupon_code: "[disembunyikan]", auth_token: "[disembunyikan]", note: "halo", blob: "[disembunyikan]", order_uuid: "123e4567-e89b-12d3-a456-426614174000" });
  });

  test("a hostile parameter name stays a plain key; numbers that are not numbers stay text", () => {
    const [event] = parseGa4Collect({ url: `${COLLECT}?v=2&tid=G-X1&en=x&ep.__proto__=1&epn.value=abc&epn.count=%20` }).events;
    assert.deepEqual(Object.keys(event.params).sort(), ["__proto__", "count", "value"]);
    assert.equal(event.params.value, "abc");
    assert.equal(Object.prototype.isPrototypeOf(event.params) && event.params.toString === Object.prototype.toString, true);
  });

  test("events, parameters and body size are bounded", () => {
    const lines = Array.from({ length: MAX_EVENTS_PER_REQUEST + 20 }, (_, index) => `en=e${index}`).join("\n");
    const many = parseGa4Collect({ url: `${COLLECT}?v=2&tid=G-X1`, postData: lines });
    assert.equal(many.events.length, MAX_EVENTS_PER_REQUEST);
    assert.equal(many.truncated, true);
    const wide = parseGa4Collect({ url: `${COLLECT}?v=2&tid=G-X1&en=x&${Array.from({ length: 80 }, (_, index) => `ep.p${index}=1`).join("&")}` });
    assert.equal(Object.keys(wide.events[0].params).length, 50);
  });

  test("a request with no event (a ping) has an empty list", () => {
    const ping = parseGa4Collect({ url: `${COLLECT}?v=2&tid=G-X1` });
    assert.deepEqual(ping.events, []);
    assert.equal(ping.event_count, 0);
  });
});
