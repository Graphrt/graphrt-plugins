/**
 * End-to-end tests with a REAL headless Chromium against local fixture sites. Skipped unless
 * BROWSER_AUTOMATION_E2E=1 (the default suite never opens a browser):
 *   BROWSER_AUTOMATION_E2E=1 node --test test/e2e.test.mjs
 *
 * 127.0.0.1 (the fixture site, on the allowlist) and 127.0.0.2 (a second origin, NOT on it) are made "public" through
 * `allowedTestHosts`; a server on `::1` is the internal target nothing may reach.
 */
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { startFixtureSite } from "./fixtures/site.mjs";
import { createHarness, rejection } from "./harness.mjs";

const isEnabled = process.env.BROWSER_AUTOMATION_E2E === "1";
const skip = isEnabled ? false : "set BROWSER_AUTOMATION_E2E=1 to run";

describe("browser-automation end-to-end (real Chromium)", { skip }, () => {
  let site;
  let otherSite;
  let internalSite;
  let harness;
  let baseEnvironment;
  const liveSessions = [];

  before(async () => {
    internalSite = await startFixtureSite({ host: "::1" });
    otherSite = await startFixtureSite({ host: "127.0.0.2" });
    site = await startFixtureSite({ host: "127.0.0.1", otherOrigin: () => otherSite.origin, internalOrigin: () => internalSite.origin });
    baseEnvironment = { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1", BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100", BROWSER_AUTOMATION_RESPECT_ROBOTS: "0" };
  });

  after(async () => {
    await site?.close();
    await otherSite?.close();
    await internalSite?.close();
  });

  beforeEach(() => site.reset());

  async function withHarness(environment, body) {
    const local = await createHarness({ environment: { ...baseEnvironment, ...environment } });
    try {
      await body(local);
    } finally {
      await local.cleanup();
    }
  }

  const open = async (local, path = "/board", extra = {}) => {
    const { data } = await local.runNode("open", { url: `${site.origin}${path}`, ...extra });
    if (local === harness) liveSessions.push(data.session);
    return data;
  };

  describe("a task dashboard", () => {
    before(async () => {
      harness = await createHarness({ environment: baseEnvironment });
    });
    after(async () => harness.cleanup());

    test("open → wait → type → click within a row → select → check → screenshot → close", async () => {
      const { session, url, title, status } = await open(harness);
      assert.equal(session.length, 32);
      assert.equal(url, `${site.origin}/board`);
      assert.equal(title, "Papan tugas");
      assert.equal(status, 200);
      // The rows appear 300 ms after load: the wait and the actions below rely on auto-wait, not on sleeping.
      await harness.runNode("wait_for", { session, text: "Review kontrak", timeout_seconds: 5 });
      await harness.runNode("type", { session, target: { label: "Cari tugas" }, text: "Laporan", submit: true });
      await harness.runNode("click", { session, target: { role: "button", name: "Selesai", within: { css: "#task-row-1043" } } });
      await harness.runNode("select", { session, target: { label: "Status" }, option: "Selesai" });
      await harness.runNode("select", { session, target: { label: "Kirim notifikasi" }, checked: true });
      const shot = (await harness.runNode("screenshot", { session })).data;
      await harness.runNode("wait_for", { session, text: "Selesai 1043", timeout_seconds: 5 });
      assert.deepEqual(site.state.completed, ["1043"]);
      assert.ok(site.state.posts.includes("search:Laporan"));
      assert.ok(site.state.posts.includes("status:done"));
      assert.ok(site.state.posts.includes("notify:true"));
      assert.equal(shot.scope, "viewport");
      assert.equal((await stat(shot.path)).mode & 0o777, 0o600);
      assert.deepEqual((await harness.runNode("close", { session })).data, { session, closed: true, was_open: true });
      const afterClose = await rejection(harness.runNode("click", { session, target: { css: "button" } }));
      assert.equal(afterClose.kind, "session_lost");
    });

    test("snapshot gives refs that click, and a stale ref is refused", async () => {
      const { session } = await open(harness);
      await harness.runNode("wait_for", { session, text: "Kirim invoice", timeout_seconds: 5 });
      const snapshot = (await harness.runNode("snapshot", { session })).data;
      assert.equal(snapshot.untrusted_content, true);
      assert.equal(snapshot.url, `${site.origin}/board`);
      const heading = snapshot.elements.find((element) => element.role === "heading");
      assert.equal(heading.name, "Papan tugas");
      assert.equal(heading.level, 1);
      const buttons = snapshot.elements.filter((element) => element.role === "button");
      assert.equal(buttons.length, 3);
      assert.match(buttons[0].ref, /^e\d+#[0-9a-f]{6}$/);
      const search = snapshot.elements.find((element) => element.name === "Cari tugas");
      assert.equal(search.role, "searchbox");
      assert.equal(snapshot.elements.some((element) => "path" in element || "fingerprint" in element), false, "no internals leak");
      await harness.runNode("click", { session, target: { ref: buttons[2].ref } });
      await harness.runNode("wait_for", { session, text: "Selesai 1044", timeout_seconds: 5 });
      assert.deepEqual(site.state.completed, ["1044"]);
      // The clicked row's button text did not change but the status cell did; a ref to a changed element is stale.
      const reopened = (await harness.runNode("snapshot", { session })).data;
      const target = reopened.elements.find((element) => element.role === "button");
      assert.notEqual(target, undefined);
      const fake = target.ref.replace(/#[0-9a-f]{6}$/, "#000000");
      const staleError = await rejection(harness.runNode("click", { session, target: { ref: fake } }));
      assert.equal(staleError.kind, "stale_ref");
      const unknownError = await rejection(harness.runNode("click", { session, target: { ref: "e99#abcdef" } }));
      assert.equal(unknownError.kind, "stale_ref");
      assert.deepEqual(site.state.completed, ["1044"], "a stale ref does not act");
      await harness.runNode("close", { session });
    });

    test("a ref whose element changed is stale, not clicked", async () => {
      const { session } = await open(harness, "/changing");
      const snapshot = (await harness.runNode("snapshot", { session })).data;
      const button = snapshot.elements.find((element) => element.role === "button");
      await harness.runNode("click", { session, target: { css: "#go" } });
      await harness.runNode("snapshot", { session }); // refs are replaced by the new snapshot
      const error = await rejection(harness.runNode("click", { session, target: { ref: button.ref } }));
      assert.equal(error.kind, "stale_ref");
      await harness.runNode("close", { session });
    });

    test("zero matches is not_found and several is ambiguous_target; nth chooses on purpose", async () => {
      const { session } = await open(harness, "/dupes");
      const missing = await rejection(harness.runNode("click", { session, target: { role: "button", name: "Tidak ada" }, timeout_seconds: 1 }));
      assert.equal(missing.kind, "not_found");
      const ambiguous = await rejection(harness.runNode("click", { session, target: { role: "button", name: "Hapus" } }));
      assert.equal(ambiguous.kind, "ambiguous_target");
      assert.match(ambiguous.message, /matched 2 elements/);
      assert.match(ambiguous.message, /0: button/);
      const outOfRange = await rejection(harness.runNode("click", { session, target: { role: "button", name: "Hapus", nth: 5 }, timeout_seconds: 1 }));
      assert.equal(outOfRange.kind, "not_found");
      await harness.runNode("click", { session, target: { role: "button", name: "Hapus", nth: 1 } });
      await harness.runNode("close", { session });
    });

    test("wait_for waits on hydration, hidden/detached, url and network idle, and times out", async () => {
      const { session } = await open(harness);
      await harness.runNode("wait_for", { session, target: { css: "#task-row-1042" }, state: "attached", timeout_seconds: 5 });
      await harness.runNode("wait_for", { session, target: { role: "button", name: "Selesai", nth: 0 }, state: "enabled", timeout_seconds: 5 });
      await harness.runNode("wait_for", { session, network_idle: true, timeout_seconds: 5 });
      await harness.runNode("wait_for", { session, url: "**/board", timeout_seconds: 5 });
      await harness.runNode("wait_for", { session, target: { css: "#does-not-exist" }, state: "hidden", timeout_seconds: 2 });
      const timeout = await rejection(harness.runNode("wait_for", { session, text: "never appears", timeout_seconds: 1 }));
      assert.equal(timeout.kind, "timeout");
      await harness.runNode("close", { session });
    });

    test("extract reads text, attributes and several matches, and finds nothing for a missing selector", async () => {
      const { session } = await open(harness);
      await harness.runNode("wait_for", { session, text: "Kirim invoice", timeout_seconds: 5 });
      const { data } = await harness.runNode("extract", {
        session,
        fields: { heading: "h1", titles: { css: "tr td:first-child", all: true }, first_id: { css: "button", attribute: "data-id" }, absent: ".nothing", note: { role: "heading", name: "Papan tugas" } },
      });
      assert.equal(data.untrusted_content, true);
      assert.equal(data.fields.heading, "Papan tugas");
      assert.deepEqual(data.fields.titles, ["Laporan Q4", "Review kontrak", "Kirim invoice"]);
      assert.equal(data.fields.first_id, "1042");
      assert.equal(data.fields.absent, null);
      assert.equal(data.match_counts.absent, 0);
      assert.equal(data.fields.note, "Papan tugas");
      await harness.runNode("close", { session });
    });

    test("the same recipe works on the A and B variants of the page (stable targets)", async () => {
      for (const variant of ["a", "b", "b", "b"]) {
        site.reset();
        const { session } = await open(harness, `/board?variant=${variant}`);
        await harness.runNode("wait_for", { session, text: "Review kontrak", timeout_seconds: 5 });
        await harness.runNode("click", { session, target: { role: "button", name: "Selesai", within: { role: "row", name: "Review kontrak" } } });
        await harness.runNode("wait_for", { session, text: "Selesai 1043", timeout_seconds: 5 });
        assert.deepEqual(site.state.completed, ["1043"], `variant ${variant}`);
        await harness.runNode("close", { session });
      }
    });

    test("a renamed button makes the step fail with not_found instead of clicking something else", async () => {
      const { session } = await open(harness, "/changing");
      await harness.runNode("click", { session, target: { role: "button", name: "Lanjut" } });
      const error = await rejection(harness.runNode("click", { session, target: { role: "button", name: "Lanjut" }, timeout_seconds: 1 }));
      assert.equal(error.kind, "not_found");
      await harness.runNode("close", { session });
    });

    test("a form field typed with a sensitive value never shows up in results, logs or errors", async () => {
      const secret = "SENTINEL-OTP-7731";
      const { session } = await open(harness, "/form");
      const results = [];
      results.push(await harness.runNode("type", { session, target: { label: "Kode verifikasi" }, text: secret, sensitive: true }));
      results.push(await harness.runNode("snapshot", { session }));
      results.push(await harness.runNode("extract", { session, fields: { otp: "input[name=otp]", name: "input[name=nama]" } }));
      const snapshot = results[1].data;
      assert.equal(snapshot.elements.find((element) => element.name === "Kode verifikasi").value, "[disembunyikan]");
      assert.equal(results[2].data.fields.otp, "[disembunyikan]");
      assert.equal(results[2].data.fields.name, "Budi");
      await harness.runNode("click", { session, target: { role: "button", name: "Kirim" } });
      await harness.runNode("wait_for", { session, text: "Terkirim", timeout_seconds: 5 });
      assert.ok(site.state.posts.some((post) => post.includes(secret)), "the site did receive the value");
      const everything = JSON.stringify(results) + harness.logLines.join("\n");
      assert.equal(everything.includes(secret), false, "the value is in no result and no log line");
      assert.ok(harness.logLines.some((line) => line.includes('"text_length":17')), "only the length is logged");
      await harness.runNode("close", { session });
    });

    test("an ambiguity message lists candidates by tag and visible text, never by field value", async () => {
      const { session } = await open(harness, "/form");
      const error = await rejection(harness.runNode("click", { session, target: { css: "input" } }));
      assert.equal(error.kind, "ambiguous_target");
      assert.match(error.message, /matched 3 elements/);
      assert.equal(error.message.includes("Budi"), false);
      await harness.runNode("close", { session });
    });

    test("password fields are never typed into, and extract refuses a selector aimed at one", async () => {
      const { session } = await open(harness, "/form");
      const typed = await rejection(harness.runNode("type", { session, target: { label: "Password" }, text: "SENTINEL-PASSWORD-1" }));
      assert.equal(typed.kind, "permission_denied");
      const extracted = await rejection(harness.runNode("extract", { session, fields: { pw: "input[type=password]" } }));
      assert.equal(extracted.kind, "permission_denied");
      const snapshot = (await harness.runNode("snapshot", { session })).data;
      assert.equal(snapshot.elements.find((element) => element.name === "Password").value, "[disembunyikan]");
      assert.equal(JSON.stringify(harness.logLines).includes("SENTINEL-PASSWORD-1"), false);
      await harness.runNode("close", { session });
    });

    test("the action log names the host and path, never the query, the field names or the typed text", async () => {
      harness.logLines.length = 0;
      const { session } = await open(harness, "/board?q=SENTINEL-QUERY");
      await harness.runNode("wait_for", { session, text: "Laporan Q4", timeout_seconds: 5 });
      await harness.runNode("type", { session, target: { label: "Cari tugas" }, text: "SENTINEL-TYPED" });
      await harness.runNode("close", { session });
      const text = harness.logLines.join("\n");
      assert.equal(text.includes("SENTINEL"), false);
      assert.equal(text.includes("Cari tugas"), false);
      const typedLine = JSON.parse(harness.logLines.find((line) => line.includes('"op":"type"')));
      assert.deepEqual(Object.keys(typedLine), ["ts", "op", "session", "profile", "host", "path", "target", "result", "duration_ms", "text_length"]);
      assert.equal(typedLine.text_length, 14);
      assert.equal(typedLine.target, "label");
      assert.equal(typedLine.session.length, 8);
    });
  });

  describe("pages that try to leave the allowlist", () => {
    before(async () => {
      harness = await createHarness({ environment: baseEnvironment });
    });
    afterEach(async () => {
      for (const sessionId of liveSessions.splice(0)) await harness.runNode("close", { session: sessionId });
    });
    after(async () => harness.cleanup());

    test("a link to another host is refused and the page stays where it was", async () => {
      const { session } = await open(harness, "/links");
      const error = await rejection(harness.runNode("click", { session, target: { role: "link", name: "Situs lain", exact: true } }));
      assert.equal(error.kind, "permission_denied");
      assert.match(error.message, /127\.0\.0\.2/);
      assert.equal(otherSite.state.hits.length, 0, "the other site was never contacted");
      const still = (await harness.runNode("snapshot", { session })).data;
      assert.equal(still.title, "Links");
      await harness.runNode("close", { session });
    });

    test("a redirect to a host off the list is refused before the hop is requested", async () => {
      const { session } = await open(harness, "/links");
      const error = await rejection(harness.runNode("click", { session, target: { css: "#redir" } }));
      assert.equal(error.kind, "permission_denied");
      assert.equal(otherSite.state.hits.length, 0);
      await harness.runNode("close", { session });
    });

    test("a redirect to an internal address is refused and the internal server is never reached", async () => {
      const { session } = await open(harness, "/links");
      const error = await rejection(harness.runNode("click", { session, target: { role: "link", name: "Ke internal" } }));
      assert.equal(error.kind, "permission_denied");
      assert.equal(internalSite.state.hits.length, 0);
      await harness.runNode("close", { session });
    });

    test("open refuses hosts off the list, a missing allowlist, javascript: and internal hosts", async () => {
      const off = await rejection(harness.runNode("open", { url: `${otherSite.origin}/board` }));
      assert.equal(off.kind, "permission_denied");
      assert.match(off.message, /not in BROWSER_AUTOMATION_ALLOWED_DOMAINS/);
      const script = await rejection(harness.runNode("open", { url: "javascript:alert(1)" }));
      assert.equal(script.kind, "invalid_input");
      const internal = await rejection(harness.runNode("open", { url: `${internalSite.origin}/secret` }));
      assert.equal(internal.kind, "permission_denied");
      assert.equal(internalSite.state.hits.length, 0);
      await withHarness({ BROWSER_AUTOMATION_ALLOWED_DOMAINS: "" }, async (closed) => {
        const refused = await rejection(closed.runNode("open", { url: `${site.origin}/board` }));
        assert.equal(refused.kind, "permission_denied");
        assert.match(refused.message, /BROWSER_AUTOMATION_ALLOWED_DOMAINS is not set/);
      });
    });

    test("a link that opens a new window is closed; the session keeps working", async () => {
      const { session } = await open(harness, "/links");
      const error = await rejection(harness.runNode("click", { session, target: { role: "link", name: "Baru situs lain" } }));
      assert.equal(error.kind, "permission_denied");
      assert.equal(otherSite.state.hits.length, 0);
      const snapshot = (await harness.runNode("snapshot", { session })).data;
      assert.equal(snapshot.title, "Links");
      await harness.runNode("close", { session });
    });

    test("a javascript: link cannot leave the site, and dialogs never freeze the session", async () => {
      const { session } = await open(harness, "/links");
      // The page's own javascript: link runs inside the page like any of its scripts; it stays on the same host.
      await harness.runNode("click", { session, target: { role: "link", name: "JS link" } });
      assert.equal((await harness.runNode("snapshot", { session })).data.url.startsWith(site.origin), true);
      assert.equal(otherSite.state.hits.length, 0);
      const { session: second } = await open(harness, "/dialogs");
      await harness.runNode("click", { session: second, target: { role: "button", name: "Alert" } });
      await harness.runNode("wait_for", { session: second, text: "Alert", timeout_seconds: 5 });
      assert.equal((await harness.runNode("snapshot", { session: second })).data.title, "after-alert");
      await harness.runNode("close", { session });
      await harness.runNode("close", { session: second });
    });

    test("file inputs are refused, and no download ever starts", async () => {
      const { session } = await open(harness, "/upload");
      const error = await rejection(harness.runNode("click", { session, target: { label: "Berkas" } }));
      assert.equal(error.kind, "permission_denied");
      assert.match(error.message, /never uploads/);
      await harness.runNode("close", { session });
      const download = await rejection(harness.runNode("open", { url: `${site.origin}/download` }));
      assert.equal(download.kind, "invalid_input");
      assert.match(download.message, /download/);
    });

    test("WebSocket only as wss to listed hosts, WebRTC gone", async () => {
      const { session } = await open(harness, "/sockets");
      const { title } = (await harness.runNode("snapshot", { session })).data;
      const results = JSON.parse(title);
      assert.equal(results.insecure, "refused:SecurityError");
      assert.equal(results.foreign, "refused:SecurityError");
      assert.equal(results.webrtc, "undefined");
      assert.deepEqual(site.state.upgrades, []);
      await harness.runNode("close", { session });
    });

    test("a CAPTCHA page stops the session with challenge_detected", async () => {
      const error = await rejection(harness.runNode("open", { url: `${site.origin}/captcha` }));
      assert.equal(error.kind, "challenge_detected");
      assert.match(error.message, /does not solve or avoid bot challenges/);
    });

    test("a 429 ends the session as rate_limited and names Retry-After", async () => {
      const error = await rejection(harness.runNode("open", { url: `${site.origin}/limited` }));
      assert.equal(error.kind, "rate_limited");
      assert.match(error.message, /Retry-After: 30/);
    });

    test("iframes work when their host is on the list and are refused when it is not", async () => {
      const { session } = await open(harness, "/frames");
      await harness.runNode("wait_for", { session, target: { role: "button", name: "Di dalam" }, frame: { css: "#same" }, timeout_seconds: 5 });
      await harness.runNode("click", { session, target: { role: "button", name: "Di dalam" }, frame: { css: "#same" } });
      const foreign = await rejection(harness.runNode("click", { session, target: { role: "button", name: "Di dalam" }, frame: { css: "#foreign" }, timeout_seconds: 2 }));
      assert.equal(foreign.kind, "permission_denied");
      await harness.runNode("close", { session });
    });
  });

  describe("robots.txt and strict sub-resources", () => {
    test("robots.txt is respected by default and can be switched off by the owner", async () => {
      await withHarness({ BROWSER_AUTOMATION_RESPECT_ROBOTS: "1" }, async (local) => {
        const refused = await rejection(local.runNode("open", { url: `${site.origin}/private` }));
        assert.equal(refused.kind, "permission_denied");
        assert.match(refused.message, /robots\.txt/);
        const allowed = await local.runNode("open", { url: `${site.origin}/board` });
        await local.runNode("close", { session: allowed.data.session });
      });
      await withHarness({ BROWSER_AUTOMATION_RESPECT_ROBOTS: "0" }, async (local) => {
        const { data } = await local.runNode("open", { url: `${site.origin}/private` });
        await local.runNode("close", { session: data.session });
      });
    });

    test("sub-resources to other public hosts load by default and are blocked with the strict switch", async () => {
      await withHarness({}, async (local) => {
        const { data } = await local.runNode("open", { url: `${site.origin}/subresource`, wait_until: "load" });
        await local.runNode("wait_for", { session: data.session, network_idle: true, timeout_seconds: 5 });
        assert.ok(otherSite.state.hits.some((hit) => hit.includes("/pixel.png")), "the image reached the other host");
        await local.runNode("close", { session: data.session });
      });
      otherSite.reset();
      await withHarness({ BROWSER_AUTOMATION_STRICT_SUBRESOURCES: "1" }, async (local) => {
        const { data } = await local.runNode("open", { url: `${site.origin}/subresource` });
        await local.runNode("wait_for", { session: data.session, network_idle: true, timeout_seconds: 5 });
        assert.equal(otherSite.state.hits.length, 0);
        await local.runNode("close", { session: data.session });
      });
    });
  });

  describe("limits and sessions", () => {
    test("the action limit closes the session with limit_reached", async () => {
      await withHarness({ BROWSER_AUTOMATION_MAX_ACTIONS: "3" }, async (local) => {
        const { session } = await open(local, "/dupes"); // open is action 1
        await local.runNode("click", { session, target: { role: "button", name: "Simpan" } });
        await local.runNode("click", { session, target: { role: "button", name: "Simpan" } });
        const error = await rejection(local.runNode("click", { session, target: { role: "button", name: "Simpan" } }));
        assert.equal(error.kind, "limit_reached");
        assert.match(error.message, /BROWSER_AUTOMATION_MAX_ACTIONS/);
        const lost = await rejection(local.runNode("snapshot", { session }));
        assert.equal(lost.kind, "session_lost");
        assert.match(lost.message, /action limit/);
      });
    });

    test("only BROWSER_AUTOMATION_MAX_SESSIONS sessions live at once", async () => {
      await withHarness({ BROWSER_AUTOMATION_MAX_SESSIONS: "1" }, async (local) => {
        const first = await open(local);
        const error = await rejection(local.runNode("open", { url: `${site.origin}/board` }));
        assert.equal(error.kind, "limit_reached");
        await local.runNode("close", { session: first.session });
        const second = await open(local);
        await local.runNode("close", { session: second.session });
      });
    });

    test("the number of navigations per host per minute is capped", async () => {
      await withHarness({ BROWSER_AUTOMATION_MAX_NAVIGATIONS_PER_MINUTE: "2" }, async (local) => {
        const first = await open(local);
        const second = await open(local);
        const error = await rejection(local.runNode("open", { url: `${site.origin}/board` }));
        assert.equal(error.kind, "limit_reached");
        await local.runNode("close", { session: first.session });
        await local.runNode("close", { session: second.session });
      });
    });

    test("an idle session ends and says so; an unknown id is session_lost too", async () => {
      await withHarness({ BROWSER_AUTOMATION_SESSION_IDLE_SECONDS: "5" }, async (local) => {
        const { session } = await open(local);
        await new Promise((resolve) => setTimeout(resolve, 5600));
        const error = await rejection(local.runNode("snapshot", { session }));
        assert.equal(error.kind, "session_lost");
        assert.match(error.message, /idle for 5 s/);
        assert.match(error.message, /Start again from `open`/);
        const unknown = await rejection(local.runNode("snapshot", { session: "0".repeat(32) }));
        assert.equal(unknown.kind, "session_lost");
        assert.equal((await local.runNode("close", { session })).data.was_open, false, "closing an ended session is not an error");
      });
    });

    test("writes in one session are queued one at a time and spaced by the minimum interval", async () => {
      await withHarness({ BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "400" }, async (local) => {
        const { session } = await open(local, "/dupes");
        const startedAt = Date.now();
        await Promise.all([1, 2, 3].map(() => local.runNode("click", { session, target: { role: "button", name: "Simpan" } })));
        assert.ok(Date.now() - startedAt >= 800, "three clicks take at least two gaps");
        await local.runNode("close", { session });
      });
    });

    test("a cancelled call stops waiting and the session survives", async () => {
      await withHarness({}, async (local) => {
        const { session } = await open(local, "/dupes");
        const controller = new AbortController();
        const pending = rejection(local.run("wait_for", { session, text: "never", timeout_seconds: 30 }, { signal: controller.signal }));
        setTimeout(() => controller.abort(), 300);
        assert.equal((await pending).kind, "cancelled");
        await local.runNode("close", { session });
      });
    });
  });

  describe("agent policy", () => {
    test("a tool call to click, type, press or select is refused without the opt-in; nodes and reads are not", async () => {
      await withHarness({}, async (local) => {
        const { session } = (await local.runTool("open", { url: `${site.origin}/dupes` })).data;
        for (const [name, args] of [
          ["click", { target: { role: "button", name: "Simpan" } }],
          ["type", { target: { css: "button" }, text: "x" }],
          ["press", { key: "Enter" }],
          ["select", { target: { css: "button" }, checked: true }],
        ]) {
          const error = await rejection(local.runTool(name, { session, ...args }));
          assert.equal(error.kind, "permission_denied", name);
          assert.match(error.message, /BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1/);
        }
        assert.equal((await local.runTool("snapshot", { session })).data.title, "Dupes");
        await local.runNode("click", { session, target: { role: "button", name: "Simpan" } });
        await local.runTool("close", { session });
      });
      await withHarness({ BROWSER_AUTOMATION_TOOL_ALLOW_INPUT: "1" }, async (local) => {
        const { session } = (await local.runTool("open", { url: `${site.origin}/dupes` })).data;
        await local.runTool("click", { session, target: { role: "button", name: "Simpan" } });
        await local.runTool("press", { session, key: "Tab" });
        await local.runTool("close", { session });
      });
    });
  });
});
