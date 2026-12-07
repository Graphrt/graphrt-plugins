import { test } from "node:test";
import assert from "node:assert/strict";
import { combineSignals } from "../lib/cancellation.mjs";
import { isAllowedNavigationUrl, isMapsPlaceUrl, validateSearchConfig } from "../lib/parse.mjs";
import { createRateGuard } from "../lib/rate-guard.mjs";

function invalidInputMessage(config) {
  try {
    validateSearchConfig(config);
  } catch (error) {
    assert.equal(error.kind, "invalid_input");
    return error.message;
  }
  assert.fail("expected invalid_input");
}

test("validateSearchConfig accepts string booleans and treats null as default", () => {
  const options = validateSearchConfig({ query: "kopi", headless: "false", max_results: null, language: null });
  assert.deepEqual(options, { query: "kopi", maxResults: 20, language: "id", headless: false });
  assert.equal(validateSearchConfig({ query: "kopi", headless: "TRUE" }).headless, true);
});

test("validateSearchConfig rejects wrong types with a plain message", () => {
  assert.match(invalidInputMessage({ query: 5 }), /must be text/);
  assert.match(invalidInputMessage({ query: "   " }), /must not be empty/);
  assert.match(invalidInputMessage({ query: "kopi", headless: "yes" }), /true or false/);
  assert.match(invalidInputMessage({ query: "kopi", max_results: "" }), /whole number/);
  assert.match(invalidInputMessage({ query: "kopi", max_results: "2.5" }), /whole number/);
  assert.match(invalidInputMessage({ query: "kopi", max_results: 101 }), /between 1 and 100/);
  assert.match(invalidInputMessage({ query: "kopi", language: "id&output=json" }), /language code/);
  assert.match(invalidInputMessage("kopi"), /must be an object/);
  assert.match(invalidInputMessage([]), /must be an object/);
});

test("validateSearchConfig cleans control characters and caps the query length", () => {
  assert.equal(validateSearchConfig({ query: "  kopi\n\tBandung\u0000  " }).query, "kopi Bandung");
  assert.match(invalidInputMessage({ query: "a".repeat(201) }), /too long/);
  assert.equal(validateSearchConfig({ query: "a".repeat(200) }).query.length, 200);
});

test("isAllowedNavigationUrl allows Google hosts only", () => {
  for (const allowed of [
    "https://www.google.com/maps/search/kopi?hl=id",
    "https://consent.google.com/m?continue=x",
    "https://www.google.co.id/maps/place/x",
    "https://www.google.com.br/maps",
    "http://maps.google.com/maps",
  ]) {
    assert.equal(isAllowedNavigationUrl(allowed), true, allowed);
  }
  for (const refused of [
    "https://evil.example/maps/place/x",
    "https://google.evil.com/maps/place/x",
    "https://google.com.evil.com/maps/place/x",
    "https://evilgoogle.com/maps/place/x",
    "https://www.google.com@evil.example/maps/place/x",
    "https://user:pw@www.google.com/maps",
    "http://127.0.0.1/maps/place/x",
    "http://169.254.169.254/latest/meta-data",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "not a url",
    "",
  ]) {
    assert.equal(isAllowedNavigationUrl(refused), false, refused);
  }
});

test("isMapsPlaceUrl requires a Google place path", () => {
  assert.equal(isMapsPlaceUrl("https://www.google.com/maps/place/Kopi+Toko/@-6.9,107.6,17z"), true);
  assert.equal(isMapsPlaceUrl("https://www.google.com/maps/search/kopi"), false);
  assert.equal(isMapsPlaceUrl("https://evil.example/maps/place/x"), false);
});

function createClock() {
  const clock = { time: 1_000_000, sleeps: [] };
  clock.now = () => clock.time;
  clock.sleep = async (delayMs) => {
    clock.sleeps.push(delayMs);
    clock.time += delayMs;
  };
  return clock;
}

test("rate guard lets the first search start at once and spaces later ones", async () => {
  const clock = createClock();
  const guard = createRateGuard({ now: clock.now, sleep: clock.sleep, minIntervalMs: 5000 });
  await guard.acquire();
  assert.deepEqual(clock.sleeps, []);
  await guard.acquire();
  assert.deepEqual(clock.sleeps, [5000]);
  clock.time += 60000;
  await guard.acquire();
  assert.deepEqual(clock.sleeps, [5000]);
});

test("rate guard queues parallel callers one interval apart", async () => {
  const clock = createClock();
  const guard = createRateGuard({ now: clock.now, sleep: async (delayMs) => clock.sleeps.push(delayMs), minIntervalMs: 5000 });
  await Promise.all([guard.acquire(), guard.acquire(), guard.acquire()]);
  assert.deepEqual(clock.sleeps, [5000, 10000]);
});

test("rate guard refuses searches after a CAPTCHA until the cooldown ends", async () => {
  const clock = createClock();
  const guard = createRateGuard({ now: clock.now, sleep: clock.sleep, minIntervalMs: 0, blockedCooldownMs: 600000 });
  guard.reportBlocked();
  clock.time += 120000;
  await assert.rejects(guard.acquire(), (error) => {
    assert.equal(error.kind, "blocked");
    assert.equal(error.retryable, true);
    assert.equal(error.retryAfterMs, 480000);
    assert.match(error.message, /8 more minute/);
    return true;
  });
  clock.time += 480000;
  await guard.acquire();
});

test("rate guard default sleep stops when the signal aborts", async () => {
  const guard = createRateGuard({ minIntervalMs: 60000 });
  await guard.acquire();
  const abortController = new AbortController();
  const waiting = guard.acquire(abortController.signal);
  abortController.abort();
  await assert.rejects(waiting, (error) => error.kind === "cancelled");
});

test("combineSignals aborts when any source aborts and ignores undefined", () => {
  const first = new AbortController();
  const second = new AbortController();
  const combined = combineSignals(first.signal, undefined, second.signal);
  assert.equal(combined.aborted, false);
  second.abort();
  assert.equal(combined.aborted, true);
  assert.equal(combineSignals(AbortSignal.abort()).aborted, true);
  assert.equal(combineSignals(undefined).aborted, false);
});
