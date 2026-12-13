/**
 * Saved logins end to end: a REAL Chromium and the local fixture site with a fake login. Skipped unless
 * BROWSER_AUTOMATION_E2E=1:
 *   BROWSER_AUTOMATION_E2E=1 node --test test/e2e-profiles.test.mjs
 *
 * The login window is a headless Chromium here (a CI machine has no screen); the "person" is a script that types into
 * the window's page exactly where a person would. The plugin itself never looks at that page. The password, the cookie
 * and the localStorage value of the fixture account are sentinels: the leak test searches everything the plugin
 * produced for them.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CHROMIUM_ARGS } from "../lib/browser-host.mjs";
import { createProfileStore } from "../lib/profile-store.mjs";
import { FIXTURE_LOCAL_STORAGE, FIXTURE_PASSWORD, FIXTURE_USER, startFixtureSite } from "./fixtures/site.mjs";
import { createHarness, rejection } from "./harness.mjs";

const isEnabled = process.env.BROWSER_AUTOMATION_E2E === "1";
const skip = isEnabled ? false : "set BROWSER_AUTOMATION_E2E=1 to run";
const keyText = randomBytes(32).toString("base64");
const PROFILE = "dashboard-tugas";

describe("browser-automation saved logins (real Chromium)", { skip }, () => {
  let site;
  let otherSite;
  let scratch;
  let stateDirectory;
  let auditFile;
  let harnesses;
  let loginBrowsers;
  let collected;
  let logSources;

  before(async () => {
    otherSite = await startFixtureSite({ host: "127.0.0.2" });
    site = await startFixtureSite({ host: "127.0.0.1", otherOrigin: () => otherSite.origin });
  });
  after(async () => {
    await site?.close();
    await otherSite?.close();
  });

  beforeEach(async () => {
    site.reset();
    otherSite.reset();
    for (const harness of harnesses ?? []) await harness.cleanup();
    for (const browser of loginBrowsers ?? []) await browser.close().catch(() => {});
    if (scratch) await rm(scratch, { recursive: true, force: true });
    scratch = await mkdtemp(join(tmpdir(), "ba-e2e-profiles-"));
    stateDirectory = join(scratch, "profiles");
    auditFile = join(scratch, "audit.jsonl");
    harnesses = [];
    loginBrowsers = [];
    collected = [];
    logSources = [];
  });
  after(async () => {
    for (const harness of harnesses ?? []) await harness.cleanup();
    for (const browser of loginBrowsers ?? []) await browser.close().catch(() => {});
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  // A fresh plugin process every time, all sharing one state folder and one key: what a later run sees.
  async function plugin(environment = {}, dependencies = {}) {
    const harness = await createHarness({
      environment: {
        BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1",
        BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100",
        BROWSER_AUTOMATION_RESPECT_ROBOTS: "0",
        BROWSER_AUTOMATION_SESSION_KEY: keyText,
        BROWSER_AUTOMATION_STATE_DIR: stateDirectory,
        ...environment,
      },
      dependencies: { launchHeadedBrowser: launchVisibleStandIn, ...dependencies },
    });
    harnesses.push(harness);
    logSources.push(harness.logLines);
    return {
      ...harness,
      runNode: (name, args) => record(harness.runNode(name, args)),
      runTool: (name, args) => record(harness.runTool(name, args)),
    };
  }
  const record = async (promise) => {
    try {
      const result = await promise;
      collected.push(JSON.stringify(result));
      return result;
    } catch (failure) {
      collected.push(`${failure.kind}: ${failure.message}`);
      throw failure;
    }
  };
  async function launchVisibleStandIn() {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
    loginBrowsers.push(browser);
    return browser;
  }
  const storeFor = () => createProfileStore({ directory: stateDirectory });

  // The person: types into the login window, as one would.
  async function loginWindow() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const page = loginBrowsers.at(-1)?.contexts()[0]?.pages()[0];
      if (page) return page;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("no login window opened");
  }
  async function logInByHand(password = FIXTURE_PASSWORD) {
    const page = await loginWindow();
    await page.getByLabel("Nama pengguna").fill(FIXTURE_USER);
    await page.getByLabel("Kata sandi").fill(password);
    await page.getByRole("button", { name: "Masuk" }).click();
    await page.waitForURL("**/account");
    return page;
  }
  async function untilStatus(local, predicate, description) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { data } = await local.runNode("session_status", { profile: PROFILE });
      if (predicate(data)) return data;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting for: ${description}`);
  }
  // Logs in once by hand (closing the window) and returns the saved status.
  async function saveLogin(local, profile = PROFILE) {
    const started = await local.runNode("login", { profile, url: `${site.origin}/login` });
    assert.equal(started.data.status, "waiting_for_login");
    const page = await logInByHand();
    await page.close();
    return untilStatus(local, (status) => status.exists && !status.login_in_progress, "the login to be saved");
  }
  const openProfile = (local, path, extra = {}) => local.runNode("open", { url: `${site.origin}${path}`, profile: PROFILE, ...extra });

  test("login by hand, then a LATER plugin process opens the page logged in, headless", async () => {
    const first = await plugin();
    const started = await first.runNode("login", { profile: PROFILE, url: `${site.origin}/login` });
    assert.deepEqual(started.data, { profile: PROFILE, saved: false, status: "waiting_for_login", timeout_seconds: 300 });
    assert.equal((await first.runNode("session_status", { profile: PROFILE })).data.login_in_progress, true);
    await logInByHand();
    // Still open: nothing saved until the person is done.
    assert.equal((await first.runNode("session_status", { profile: PROFILE })).data.exists, false);
    await (await loginWindow()).close();
    const saved = await untilStatus(first, (status) => status.exists && !status.login_in_progress, "the login to be saved");
    assert.equal(saved.last_login.status, "saved");
    assert.deepEqual(saved.bound_domains, ["127.0.0.1"]);
    assert.deepEqual(saved.domains, ["127.0.0.1"]);
    assert.ok(saved.cookies >= 1);
    assert.equal(saved.looks_logged_in, true);
    assert.equal((await stat(stateDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(stateDirectory, `${PROFILE}.profile`))).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(stateDirectory)).sort(), [`${PROFILE}.profile`], "no lock or temporary file is left");

    const later = await plugin();
    const { data: opened } = await openProfile(later, "/account");
    assert.equal(opened.profile, PROFILE);
    assert.equal(opened.title, "Akun");
    const shown = await later.runNode("extract", { session: opened.session, fields: { greeting: "h1", storage: "#ls" } });
    assert.equal(shown.data.fields.greeting, `Halo, ${FIXTURE_USER}`);
    assert.equal(shown.data.fields.storage, `ls:${FIXTURE_LOCAL_STORAGE}`, "localStorage came back with the cookies");
    assert.deepEqual((await later.runNode("close", { session: opened.session })).data, { session: opened.session, closed: true, was_open: true, profile: PROFILE, profile_saved: true });
  });

  test("login can wait for the person: one call that returns the saved summary", async () => {
    const local = await plugin();
    const pending = local.runNode("login", { profile: PROFILE, url: `${site.origin}/login`, wait_seconds: 30 });
    const page = await logInByHand();
    await page.close();
    const { data } = await pending;
    assert.equal(data.saved, true);
    assert.equal(data.profile, PROFILE);
    assert.deepEqual(data.domains, ["127.0.0.1"]);
    assert.ok(data.cookies >= 1);
    assert.deepEqual(Object.keys(data).sort(), ["cookies", "domains", "profile", "reason", "saved", "status"]);
  });

  test("a window left open is saved when its time is up, and when the plugin stops", async () => {
    const quick = { timers: { setTimeout: (callback, delay, ...rest) => setTimeout(callback, delay >= 30000 ? 4000 : delay, ...rest), clearTimeout } };
    const timed = await plugin({}, quick);
    await timed.runNode("login", { profile: PROFILE, url: `${site.origin}/login`, timeout_seconds: 30 });
    await logInByHand();
    const saved = await untilStatus(timed, (status) => status.exists && !status.login_in_progress, "the time limit to save the login");
    assert.equal(saved.last_login.status, "saved");
    assert.equal(loginBrowsers.at(-1).isConnected(), false, "the window was closed");

    await storeFor().remove(PROFILE);
    const stopping = await plugin();
    await stopping.runNode("login", { profile: "second-one", url: `${site.origin}/login` });
    await logInByHand();
    await harnesses.at(-1).cleanup();
    harnesses.pop();
    const after = await plugin();
    assert.equal((await after.runNode("session_status", { profile: "second-one" })).data.exists, true, "closing the plugin saved the window that was still open");
  });

  test("closing the window before logging in saves nothing and keeps an earlier login", async () => {
    const local = await plugin();
    await local.runNode("login", { profile: "fresh-one", url: `${site.origin}/login` });
    await (await loginWindow()).close();
    const status = await untilStatus({ runNode: (name, args) => local.runNode(name, { ...args, profile: "fresh-one" }) }, (data) => data.last_login !== null, "the window to finish");
    assert.equal(status.exists, false);
    assert.equal(status.last_login.status, "closed_without_login");

    await saveLogin(local);
    const before = (await local.runNode("session_status", { profile: PROFILE })).data.saved_at;
    await local.runNode("login", { profile: "fresh-one", url: `${site.origin}/login` });
    await (await loginWindow()).close();
    await untilStatus({ runNode: (name, args) => local.runNode(name, { ...args, profile: "fresh-one" }) }, (data) => !data.login_in_progress, "the second window to finish");
    assert.equal((await local.runNode("session_status", { profile: PROFILE })).data.saved_at, before, "other profiles are untouched");
  });

  test("only one login window at a time, and the profile is locked while it is open", async () => {
    const local = await plugin();
    await local.runNode("login", { profile: PROFILE, url: `${site.origin}/login` });
    assert.equal((await rejection(local.runNode("login", { profile: "another", url: `${site.origin}/login` }))).kind, "limit_reached");
    const busy = await rejection(local.runNode("logout", { profile: PROFILE }));
    assert.match(busy.message, /in use/);
    const other = await plugin();
    assert.match((await rejection(other.runNode("login", { profile: PROFILE, url: `${site.origin}/login` }))).message, /in use/);
    await (await loginWindow()).close();
    await untilStatus(local, (status) => !status.login_in_progress, "the window to finish");
    assert.deepEqual((await local.runNode("logout", { profile: PROFILE })).data, { profile: PROFILE, deleted: false });
  });

  test("the login window stays on the allowlist: a link off it goes nowhere, and a first page off it is refused", async () => {
    const local = await plugin();
    assert.equal((await rejection(local.runNode("login", { profile: PROFILE, url: `${otherSite.origin}/login` }))).kind, "permission_denied");
    await local.runNode("login", { profile: PROFILE, url: `${site.origin}/links` });
    const page = await loginWindow();
    await page.getByRole("link", { name: "Situs lain" }).click().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(new URL(page.url()).hostname, "127.0.0.1", "the page did not leave the allowlist");
    assert.equal(otherSite.state.hits.length, 0, "the other host never saw a request");
    await page.close();
    await untilStatus(local, (status) => !status.login_in_progress, "the window to finish");
  });

  test("a session with a saved login writes refreshed cookies back; without that the old login dies", async () => {
    const local = await plugin();
    await saveLogin(local);
    const { data: first } = await openProfile(local, "/rotate");
    assert.equal((await local.runNode("close", { session: first.session })).data.profile_saved, true);
    const { data: stillIn } = await openProfile(local, "/account");
    assert.equal(stillIn.title, "Akun", "the rotated cookie was saved, so the login still works");
    await local.runNode("close", { session: stillIn.session, save_profile: false });
    const { data: dropped } = await openProfile(local, "/rotate");
    // Closing with save_profile: false leaves the OLD cookie in the profile, which the server no longer knows.
    // (The page above rotated it again, so the saved one is already stale.)
    const closed = (await local.runNode("close", { session: dropped.session, save_profile: false })).data;
    assert.equal(closed.profile_saved, false);
    assert.match(closed.profile_not_saved_reason, /save_profile is false/);
    assert.equal((await rejection(openProfile(local, "/account"))).kind, "session_expired");
  });

  test("a login the site no longer accepts is session_expired, ends the session, frees the profile and keeps the file", async () => {
    const local = await plugin();
    await saveLogin(local);
    const before = (await local.runNode("session_status", { profile: PROFILE })).data.saved_at;
    site.expireSessions();
    const error = await rejection(openProfile(local, "/account"));
    assert.equal(error.kind, "session_expired");
    assert.equal(error.retryable, false);
    assert.match(error.message, /run the `login` operation again/i);
    assert.equal((await rejection(openProfile(local, "/account"))).kind, "session_expired", "the lock was released: not 'in use'");
    assert.equal((await local.runNode("session_status", { profile: PROFILE })).data.saved_at, before, "an expired state never replaces the saved one");
  });

  test("a visible password field also means the login is gone, even without a redirect", async () => {
    const local = await plugin();
    await saveLogin(local);
    assert.equal((await rejection(openProfile(local, "/form"))).kind, "session_expired");
  });

  test("closing a session whose page shows a login form does not overwrite the saved login", async () => {
    const local = await plugin();
    await saveLogin(local);
    const before = (await local.runNode("session_status", { profile: PROFILE })).data.saved_at;
    const { data: opened } = await openProfile(local, "/account");
    // The person logs out inside the session: the site sends the page to its login form.
    await local.runNode("click", { session: opened.session, target: { role: "link", name: "Keluar" } });
    await local.runNode("wait_for", { session: opened.session, text: "Masuk", timeout_seconds: 5 });
    const closed = (await local.runNode("close", { session: opened.session })).data;
    assert.equal(closed.profile_saved, false);
    assert.match(closed.profile_not_saved_reason, /login form/);
    assert.equal((await local.runNode("session_status", { profile: PROFILE })).data.saved_at, before);
  });

  test("one session per profile: a second open or a logout is refused until the first closes", async () => {
    const local = await plugin();
    await saveLogin(local);
    const { data: opened } = await openProfile(local, "/account");
    assert.match((await rejection(openProfile(local, "/account"))).message, /in use/);
    assert.match((await rejection(local.runNode("logout", { profile: PROFILE }))).message, /in use/);
    await local.runNode("close", { session: opened.session });
    const { data: again } = await openProfile(local, "/account");
    await local.runNode("close", { session: again.session });
    assert.deepEqual((await local.runNode("logout", { profile: PROFILE })).data, { profile: PROFILE, deleted: true });
    assert.equal((await rejection(openProfile(local, "/account"))).kind, "not_found");
  });

  test("a saved login works only on the domains it was saved for, even when the owner lists more now", async () => {
    const local = await plugin();
    await saveLogin(local);
    const wider = await plugin({ BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1, 127.0.0.2" });
    const denied = await rejection(wider.runNode("open", { url: `${otherSite.origin}/account`, profile: PROFILE }));
    assert.equal(denied.kind, "permission_denied");
    assert.match(denied.message, /saved for 127\.0\.0\.1/);
    // Inside a session of the profile the page cannot be sent to the other host either, although the owner lists it.
    const { data: opened } = await openProfile(wider, "/links");
    const refused = await rejection(wider.runNode("click", { session: opened.session, target: { text: "Situs lain", exact: true } }));
    assert.equal(refused.kind, "permission_denied");
    assert.equal(otherSite.state.hits.length, 0);
    await wider.runNode("close", { session: opened.session });
    // Without a profile the same session may go there: the restriction belongs to the saved login, not the site.
    const anonymous = (await wider.runNode("open", { url: `${otherSite.origin}/board` })).data;
    assert.equal(anonymous.title, "Papan tugas");
    await wider.runNode("close", { session: anonymous.session });
  });

  test("robots.txt is checked for anonymous sessions only: a person's own logged-in session is not a crawler", async () => {
    const local = await plugin({ BROWSER_AUTOMATION_RESPECT_ROBOTS: "1" });
    await saveLogin(local);
    const refused = await rejection(local.runNode("open", { url: `${site.origin}/private` }));
    assert.equal(refused.kind, "permission_denied");
    assert.match(refused.message, /robots/i);
    const { data } = await openProfile(local, "/private");
    assert.equal(data.title, "private");
    await local.runNode("close", { session: data.session });
  });

  test("agent policy: an agent opens only the profiles offered to tools", async () => {
    const owner = await plugin();
    await saveLogin(owner);
    const closedOff = await plugin();
    assert.equal((await rejection(closedOff.runTool("open", { url: `${site.origin}/account`, profile: PROFILE }))).kind, "permission_denied");
    assert.equal((await rejection(closedOff.runTool("session_status", { profile: PROFILE }))).kind, "permission_denied");
    const offered = await plugin({ BROWSER_AUTOMATION_TOOL_PROFILES: PROFILE });
    assert.equal((await offered.runTool("session_status", { profile: PROFILE })).data.exists, true);
    const { data: opened } = await offered.runTool("open", { url: `${site.origin}/account`, profile: PROFILE });
    assert.equal(opened.title, "Akun");
    await offered.runTool("close", { session: opened.session });
  });

  test("leak test: the password, cookie and localStorage values appear nowhere the plugin writes or returns", async () => {
    const stderrLines = [];
    const originalError = console.error;
    console.error = (...parts) => stderrLines.push(parts.join(" "));
    let cookieValue;
    try {
      const local = await plugin({ BROWSER_AUTOMATION_AUDIT_FILE: auditFile });
      await saveLogin(local);
      cookieValue = (await storeFor().read(PROFILE, Buffer.from(keyText, "base64"))).storageState.cookies.find((cookie) => cookie.name === "fx_sid").value;
      assert.match(cookieValue, /^sid-[0-9a-f]{16}$/);
      const { data: opened } = await openProfile(local, "/account");
      await local.runNode("snapshot", { session: opened.session });
      await local.runNode("screenshot", { session: opened.session });
      await local.runNode("close", { session: opened.session });
      const failure = await rejection(local.runNode("open", { url: `${site.origin}/account`, profile: "no-such-profile" }));
      assert.equal(failure.kind, "not_found");
      await local.runNode("session_status", { profile: PROFILE });
      await local.runNode("logout", { profile: PROFILE });
      await harnesses.at(-1).cleanup();
      harnesses.pop();
    } finally {
      console.error = originalError;
    }
    const auditText = await readFile(auditFile, "utf8");
    const files = await readdir(scratch, { recursive: true });
    const logText = logSources.flat().join("\n");
    const everything = [...collected, ...stderrLines, logText, auditText, ...files].join("\n");
    for (const secret of [FIXTURE_PASSWORD, "pw-SENTINEL", cookieValue, FIXTURE_LOCAL_STORAGE, keyText]) {
      assert.equal(everything.includes(secret), false, `${secret.slice(0, 6)}… must not appear in results, errors, the log, the audit file or file names`);
    }
    assert.match(auditText, /"op":"login"/, "the audit file recorded the login step, so the search above looked at something");
    assert.match(auditText, /"profile":"dashboard-tugas"/);
    assert.match(logText, /"op":"login_finish"/);
  });

  test("the saved file is ciphertext: no cookie, value or domain is readable in it", async () => {
    const local = await plugin();
    await saveLogin(local);
    const bytes = await readFile(join(stateDirectory, `${PROFILE}.profile`));
    const cookieValue = (await storeFor().read(PROFILE, Buffer.from(keyText, "base64"))).storageState.cookies.find((cookie) => cookie.name === "fx_sid").value;
    for (const secret of [cookieValue, FIXTURE_LOCAL_STORAGE, "fx_sid", "fx_ls", "127.0.0.1", "cookies", "origins", PROFILE]) {
      assert.equal(bytes.includes(Buffer.from(secret)), false, secret);
    }
    const wrongKey = await plugin({ BROWSER_AUTOMATION_SESSION_KEY: randomBytes(32).toString("base64") });
    const error = await rejection(openProfile(wrongKey, "/account"));
    assert.equal(error.kind, "browser_error");
    assert.equal(error.message.includes(cookieValue), false);
  });
});
