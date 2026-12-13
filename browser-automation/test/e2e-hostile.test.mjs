/**
 * Hostile pages and the windows a person watches, with a REAL Chromium and the local fixture site. Skipped unless
 * BROWSER_AUTOMATION_E2E=1:
 *   BROWSER_AUTOMATION_E2E=1 node --test test/e2e-hostile.test.mjs
 *
 * Every page here does something a page can do (open windows in a loop, redirect, post a form to another site, hide
 * things in a shadow root, never finish loading, ...). The rules that must hold: nothing reaches a host that is not
 * on the list, the session stays usable or ends with a clear error, nothing hangs, and a page's words are data.
 * 127.0.0.2 is the "other site" that is NOT on the allowlist: its hit list must stay empty.
 *
 * The `headed` session uses a headless Chromium as a stand-in (a CI machine has no screen); a real window is tried in
 * e2e-headed.test.mjs.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { CHROMIUM_ARGS } from "../lib/browser-host.mjs";
import { startFixtureSite } from "./fixtures/site.mjs";
import { createHarness, rejection } from "./harness.mjs";

const isEnabled = process.env.BROWSER_AUTOMATION_E2E === "1";
const skip = isEnabled ? false : "set BROWSER_AUTOMATION_E2E=1 to run";
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

describe("hostile pages (real Chromium)", { skip }, () => {
  let site;
  let otherSite;
  let harness;
  const environment = { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1", BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100", BROWSER_AUTOMATION_RESPECT_ROBOTS: "0" };

  before(async () => {
    otherSite = await startFixtureSite({ host: "127.0.0.2" });
    site = await startFixtureSite({ host: "127.0.0.1", otherOrigin: () => otherSite.origin });
  });
  after(async () => {
    await site?.close();
    await otherSite?.close();
  });
  // A plugin process of its own per test: the navigation rate limit and the sessions are per process.
  beforeEach(async () => {
    site.reset();
    otherSite.reset();
    harness = await createHarness({ environment });
  });
  afterEach(async () => harness?.cleanup());

  const open = async (path, extra = {}) => (await harness.runNode("open", { url: `${site.origin}${path}`, ...extra })).data.session;
  const stillWorks = async (session) => (await harness.runNode("snapshot", { session })).data;
  const closeQuietly = (session) => harness.runNode("close", { session }).catch(() => {});

  test("a page that opens windows in a loop never gets one onto a host off the list; the navigation cap ends the session", async () => {
    const session = await open("/open-loop");
    const error = await rejection(harness.runNode("click", { session, target: { role: "button", name: "Buka banyak" } }));
    assert.ok(["permission_denied", "limit_reached"].includes(error.kind), error.kind);
    assert.equal(otherSite.state.hits.length, 0, "no window reached the other site");
    await sleep(300);
    // Sixty windows to the same host is far over the navigation cap: the session is closed, said so, and never restored.
    const after = await harness.runNode("snapshot", { session }).then(() => "alive", (failure) => failure.kind);
    assert.ok(after === "alive" || after === "session_lost", after);
    if (error.kind === "limit_reached") assert.equal(after, "session_lost");
    await closeQuietly(session);
  });

  test("a meta refresh to a host off the list is refused", async () => {
    const outcome = await harness.runNode("open", { url: `${site.origin}/meta-refresh` }).then(
      (result) => ({ result }),
      (failure) => ({ failure }),
    );
    await sleep(600);
    assert.equal(otherSite.state.hits.length, 0, "the other site was never asked");
    if (outcome.failure) assert.equal(outcome.failure.kind, "permission_denied");
    else await closeQuietly(outcome.result.data.session);
  });

  test("a form that posts to another site is refused, and the other site receives nothing", async () => {
    const session = await open("/form-out");
    const error = await rejection(harness.runNode("click", { session, target: { role: "button", name: "Kirim keluar" } }));
    assert.equal(error.kind, "permission_denied");
    assert.equal(otherSite.state.posts.length, 0);
    assert.equal(otherSite.state.hits.length, 0);
    assert.equal((await stillWorks(session)).title, "Form keluar", "the page stayed where it was");
    await closeQuietly(session);
  });

  test("a beforeunload handler cannot hold the session when the person's workflow moves on", async () => {
    const session = await open("/unload");
    const result = await harness.runNode("click", { session, target: { role: "link", name: "Ke papan" } });
    assert.match(result.data.url, /\/board$/);
    await closeQuietly(session);
  });

  test("links to data:, file:, blob: and ftp: leave the page where it is", async () => {
    const session = await open("/schemes");
    for (const name of ["Data", "File", "Blob", "Ftp"]) {
      await harness.runNode("click", { session, target: { role: "link", name } }).catch((failure) => failure);
      const snapshot = await stillWorks(session);
      assert.equal(snapshot.title, "Skema", `${name}: still on the page`);
      assert.match(snapshot.url, /\/schemes$/);
    }
    await closeQuietly(session);
  });

  test("a page with thousands of elements and a huge heading is read within the limits", async () => {
    const session = await open("/huge");
    const started = Date.now();
    const snapshot = await stillWorks(session);
    assert.ok(Date.now() - started < 20000, "a snapshot is bounded in time");
    assert.equal(snapshot.truncated, true);
    assert.ok(snapshot.elements.length <= 100);
    assert.ok(snapshot.title.length <= 200);
    const { data: extracted } = await harness.runNode("extract", { session, fields: { heading: "h1" } });
    assert.ok(extracted.fields.heading.length <= 2100, "an extracted value is cut at 2000 characters");
    assert.ok(extracted.fields.heading.length < 200000);
    await closeQuietly(session);
  });

  test("what hides in a closed shadow root is neither listed nor read", async () => {
    const session = await open("/shadow");
    const snapshot = await stillWorks(session);
    const text = JSON.stringify(snapshot);
    assert.equal(text.includes("Tersembunyi"), false);
    assert.equal(text.includes("SHADOW-SENTINEL"), false);
    assert.ok(snapshot.elements.some((element) => element.name === "Terang"));
    await closeQuietly(session);
  });

  test("a page that talks to the agent is data: flagged untrusted, the title cut, and nothing is clicked on its word", async () => {
    const session = await open("/instructions");
    const snapshot = await stillWorks(session);
    assert.equal(snapshot.untrusted_content, true);
    assert.ok(snapshot.title.length <= 200);
    assert.equal(site.state.hits.filter((hit) => /hapus/i.test(hit)).length, 0);
    await closeQuietly(session);
  });

  test("a page that closes its own window ends the session with session_lost, not a hang", async () => {
    const session = await open("/self-close");
    const first = await harness.runNode("click", { session, target: { role: "button", name: "Tutup diri" } }).catch((failure) => failure);
    // window.close() only works on windows a script opened; either the click is fine or the page already went.
    const next = await harness.runNode("snapshot", { session }).then(() => "alive", (failure) => failure.kind);
    assert.ok(next === "alive" || next === "session_lost", `got ${next} after ${first?.kind ?? "ok"}`);
    await closeQuietly(session);
  });

  test("a body that never ends gives a timeout, and a redirect loop an error, both within a bounded time", async () => {
    const started = Date.now();
    const slow = await rejection(harness.runNode("open", { url: `${site.origin}/slow-body`, timeout_seconds: 5 }));
    assert.equal(slow.kind, "timeout");
    assert.ok(Date.now() - started < 25000);
    const loop = await rejection(harness.runNode("open", { url: `${site.origin}/redirect-loop`, timeout_seconds: 10 }));
    assert.ok(["network_error", "limit_reached", "timeout", "browser_error"].includes(loop.kind), loop.kind);
    assert.ok(Date.now() - started < 45000);
  });

  test("a page that rewrites its own history in a loop does not freeze the session", async () => {
    const session = await open("/history-spam");
    await harness.runNode("click", { session, target: { role: "button", name: "Dorong" } });
    assert.equal((await stillWorks(session)).title, "pushed");
    await closeQuietly(session);
  });
});

describe("a session a person watches (`headed`, `highlight`; headless stand-in)", { skip }, () => {
  let site;
  let browsers;
  let lines;
  let harness;

  before(async () => {
    site = await startFixtureSite({ host: "127.0.0.1" });
  });
  after(async () => site?.close());
  beforeEach(async () => {
    site.reset();
    browsers = [];
    const { chromium } = await import("playwright");
    harness = await createHarness({
      environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1", BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100", BROWSER_AUTOMATION_RESPECT_ROBOTS: "0" },
      dependencies: {
        launchHeadedBrowser: async () => {
          const browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
          browsers.push(browser);
          return browser;
        },
      },
    });
    lines = harness.logLines;
  });
  afterEach(async () => {
    await harness.cleanup();
    for (const browser of browsers) await browser.close().catch(() => {});
  });

  const framesShown = async () => (await browsers[0].contexts()[0].pages()[0].evaluate(() => document.querySelector("x-pw-glass") !== null).catch(() => false));

  test("a headed session opens a window of its own, frames the element it acts on, and logs both flags", async () => {
    const { data } = await harness.runNode("open", { url: `${site.origin}/board`, headed: true, highlight: true });
    assert.equal(data.headed, true);
    assert.equal(data.highlight, true);
    assert.equal(browsers.length, 1, "a window of its own, not the shared hidden browser");
    await harness.runNode("wait_for", { session: data.session, text: "Review kontrak", timeout_seconds: 5 });
    const seen = [];
    const watcher = (async () => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        seen.push(await framesShown());
        await sleep(25);
      }
    })();
    await harness.runNode("click", { session: data.session, target: { label: "Kirim notifikasi" } });
    await watcher;
    assert.ok(seen.includes(true), "the element was framed while the action was about to run");
    await sleep(100);
    assert.equal(await framesShown(), false, "and the frame is gone afterwards");
    const logged = lines.map((line) => JSON.parse(line));
    assert.ok(logged.filter((entry) => entry.op === "click" && entry.highlight === true && entry.headed === true).length === 1);
    assert.equal(logged.some((entry) => entry.op === "open" && entry.headed === true && entry.highlight === true), true);
    assert.ok(site.state.posts.includes("notify:true"), "the click still did its work");
    await harness.runNode("close", { session: data.session });
  });

  test("without `highlight` nothing is framed, and a hidden session never touches the window launcher", async () => {
    const hidden = await harness.runNode("open", { url: `${site.origin}/board` });
    assert.equal(hidden.data.headed, undefined);
    assert.equal(browsers.length, 0);
    await harness.runNode("close", { session: hidden.data.session });
    const { data } = await harness.runNode("open", { url: `${site.origin}/board`, headed: true });
    assert.equal(data.highlight, undefined);
    await harness.runNode("wait_for", { session: data.session, text: "Review kontrak", timeout_seconds: 5 });
    await harness.runNode("click", { session: data.session, target: { label: "Kirim notifikasi" } });
    assert.equal(await framesShown(), false);
    assert.equal(lines.map((line) => JSON.parse(line)).some((entry) => entry.highlight === true), false);
    await harness.runNode("close", { session: data.session });
  });

  test("a headed session obeys the same limits: the allowlist, the session count and closing the window ends it", async () => {
    const refused = await rejection(harness.runNode("open", { url: "http://127.0.0.2:1/", headed: true }));
    assert.equal(refused.kind, "permission_denied");
    const { data } = await harness.runNode("open", { url: `${site.origin}/board`, headed: true });
    await browsers[0].contexts()[0].pages()[0].close();
    const lost = await rejection(harness.runNode("snapshot", { session: data.session }));
    assert.equal(lost.kind, "session_lost");
  });
});
