import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MASKED_VALUE, parseAndroidLogLine, parseBundle, parseIosEventMessage, parseIosLogLine } from "../lib/firebase-log-parser.mjs";

const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8").split("\n");
const androidEvents = fixture("logcat-firebase.txt").map(parseAndroidLogLine).filter(Boolean);
const iosEvents = fixture("ios-log-stream.ndjson").map(parseIosLogLine).filter(Boolean);

describe("logcat (Android)", () => {
  test("finds the Firebase 'Logging event' lines and nothing else (other tags, user properties, Event recorded)", () => {
    assert.deepEqual(androidEvents.map((entry) => entry.event.name), ["screen_view", "add_to_cart", "login", "view_item_list", "custom_ping"]);
  });

  test("drops the alias of a name and of every key, and keeps the origin, the tag and the time", () => {
    const [screenView] = androidEvents;
    assert.equal(screenView.event.origin, "auto");
    assert.equal(screenView.tag, "FA-SVC");
    assert.equal(screenView.time_text, "12-16 10:00:01.123");
    assert.equal(screenView.pid, 4242);
    assert.deepEqual(screenView.event.params, { firebase_event_origin: "auto", firebase_screen_class: "MainActivity", firebase_screen_id: "-123456789", firebase_screen: "Home" });
  });

  test("reads the '(FE)' variant and keeps a comma inside a value (the next `key=` starts the next parameter)", () => {
    const addToCart = androidEvents[1].event;
    assert.deepEqual(addToCart.params, { currency: "IDR", item_id: "SKU-1", value: "12500.5", item_name: "Kopi Susu, Gula, Es", firebase_event_origin: "app" });
  });

  test("masks the value of a key that looks personal or secret, but keeps the key", () => {
    assert.deepEqual(androidEvents[2].event.params, { method: "email", user_email: MASKED_VALUE, auth_token: MASKED_VALUE });
  });

  test("keeps a nested Bundle list as one value", () => {
    const params = androidEvents[3].event.params;
    assert.equal(params.item_list_name, "Promo");
    assert.equal(params.items, "[Bundle[{item_id=1, price=2}], Bundle[{item_id=2, price=3}]]");
  });

  test("an event whose Bundle was not unpacked has no parameters", () => {
    assert.deepEqual(androidEvents[4].event.params, {});
  });

  test("a value that is too long is cut and a bundle with too many parameters says so", () => {
    const long = parseBundle(`Bundle[{a=${"x".repeat(900)}}]`);
    assert.equal(long.params.a.length, 501);
    const many = parseBundle(`Bundle[{${Array.from({ length: 60 }, (_, index) => `k${index}=v`).join(", ")}}]`);
    assert.equal(Object.keys(many.params).length, 50);
    assert.equal(many.truncated, true);
  });

  test("a hostile parameter name never reaches the prototype", () => {
    const { params } = parseBundle("Bundle[{__proto__=x, constructor=y, ok=1}]");
    assert.equal(Object.getPrototypeOf(params), Object.prototype);
    assert.equal(({}).x, undefined);
    assert.equal(params.ok, "1");
  });

  test("garbage and lines of other shapes give null", () => {
    for (const line of ["", "plain text", "12-16 10:00:01.123  1  1 V FA : Logging event: name only", "12-16 10:00:01.123  4242  4242 V FA-SVC : Logging event: origin=app,name=bad name!,params=Bundle[{a=b}]"]) assert.equal(parseAndroidLogLine(line), null, line);
  });
});

describe("log stream (iOS)", () => {
  test("reads the JSON lines of Firebase's debug logging and skips user properties and lines that are not JSON", () => {
    assert.deepEqual(iosEvents.map((entry) => entry.event.name), ["screen_view", "add_to_cart", "app_open"]);
    assert.equal(iosEvents[0].time_text, "2026-12-16 10:00:01.123456+0700");
    assert.equal(iosEvents[0].pid, 812);
  });

  test("reads `key = value;` lines, quoted keys and values, an escaped quote and a semicolon inside a quoted value", () => {
    assert.deepEqual(iosEvents[0].event.params, { firebase_screen_class: "ViewController", firebase_screen_id: "-12345", firebase_event_origin: "auto" });
    assert.equal(iosEvents[1].event.params.item_name, 'Kopi; Susu "Besar"');
    assert.equal(iosEvents[1].event.params.currency, "IDR");
    assert.equal(iosEvents[1].event.params.value, "12.5");
  });

  test("keeps a nested list as one value", () => {
    assert.match(iosEvents[1].event.params.items, /^\( \{ item_id = 1; \} \)$/);
  });

  test("an event without parameters has an empty object", () => {
    assert.deepEqual(iosEvents[2].event.params, {});
    assert.equal(iosEvents[2].event.origin, "app");
  });

  test("the older `params:` wording and a plain one-line message work too", () => {
    const parsed = parseIosEventMessage("Logging event: origin, name, params: app, select_content, {\n    item_id = 7;\n}");
    assert.deepEqual(parsed, { name: "select_content", origin: "app", params: { item_id: "7" }, truncated: false });
    assert.equal(parseIosLogLine("[Firebase] Logging event: origin, name, parameters: app, purchase").event.name, "purchase");
  });

  test("masks secret-looking keys and refuses odd event names", () => {
    assert.equal(parseIosEventMessage("Logging event: origin, name, parameters: app, login, {\n  password = hunter2;\n}").params.password, MASKED_VALUE);
    assert.equal(parseIosEventMessage("Logging event: origin, name, parameters: app, bad-name, {\n}"), null);
  });
});
