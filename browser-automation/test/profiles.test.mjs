/**
 * The saved-login operations that never need a browser: validation, the key, the agent policy, status and logout.
 * (The flows with a real Chromium are in e2e.test.mjs.)
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parseAllowedDomains } from "../lib/allowlist.mjs";
import { createProfileStore } from "../lib/profile-store.mjs";
import { createHarness, rejection } from "./harness.mjs";

const key = randomBytes(32);
const keyText = key.toString("base64");
const storageState = {
  cookies: [{ name: "sid", value: "cookie-SENTINEL-4", domain: "tugas.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
  origins: [],
};

describe("saved-login operations without a browser", () => {
  let harness;
  let stateRoot;
  let stateDirectory;
  let store;
  const withEnvironment = async (environment = {}) => {
    await harness?.cleanup();
    harness = await createHarness({ environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "tugas.example.com", BROWSER_AUTOMATION_STATE_DIR: stateDirectory, BROWSER_AUTOMATION_SESSION_KEY: keyText, ...environment } });
  };
  const saveProfile = (name = "dashboard-tugas") => store.write(name, key, { allowedDomains: parseAllowedDomains("tugas.example.com"), loginUrl: { host: "tugas.example.com", path: "/masuk" }, storageState });
  beforeEach(async () => {
    stateRoot = await mkdtemp(join(tmpdir(), "ba-profiles-"));
    stateDirectory = join(stateRoot, "profiles");
    store = createProfileStore({ directory: stateDirectory });
    await withEnvironment();
  });
  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
    await rm(stateRoot, { recursive: true, force: true });
  });

  test("login and logout are node only: an agent cannot call them", async () => {
    for (const [name, args] of [["login", { profile: "dashboard-tugas", url: "https://tugas.example.com/masuk" }], ["logout", { profile: "dashboard-tugas" }]]) {
      const error = await rejection(harness.runTool(name, args));
      assert.notEqual(error.kind, "setup_required", name);
      assert.match(error.message, /unknown|not found|no tool|node/i, name);
    }
  });

  test("profile names are validated everywhere", async () => {
    for (const profile of ["", "Dashboard", "a b", "../x", "x".repeat(41)]) {
      for (const [name, args] of [["open", { url: "https://tugas.example.com/" }], ["session_status", {}], ["logout", {}], ["login", { url: "https://tugas.example.com/masuk" }]]) {
        const error = await rejection(harness.runNode(name, { ...args, profile }));
        if (name === "open" && profile === "") continue; // an empty profile means "no profile"
        assert.equal(error.kind, "invalid_input", `${name} ${JSON.stringify(profile)}`);
      }
    }
  });

  test("a saved login needs the encryption key: without one, open and login say how to make it, and the status of a profile that exists does too", async () => {
    await saveProfile();
    await withEnvironment({ BROWSER_AUTOMATION_SESSION_KEY: undefined });
    for (const [name, args] of [["open", { url: "https://tugas.example.com/", profile: "dashboard-tugas" }], ["login", { url: "https://tugas.example.com/masuk", profile: "dashboard-tugas" }], ["session_status", { profile: "dashboard-tugas" }]]) {
      const error = await rejection(harness.runNode(name, args));
      assert.equal(error.kind, "setup_required", name);
      assert.match(error.message, /openssl rand -base64 32/, name);
    }
    assert.deepEqual((await harness.runNode("session_status", { profile: "unknown-one" })).data.exists, false, "a profile that does not exist needs no key to say so");
  });

  test("a malformed key is refused without echoing it", async () => {
    await withEnvironment({ BROWSER_AUTOMATION_SESSION_KEY: "short-SENTINEL-KEY" });
    const error = await rejection(harness.runNode("open", { url: "https://tugas.example.com/", profile: "x" }));
    assert.equal(error.kind, "setup_required");
    assert.equal(error.message.includes("SENTINEL"), false);
  });

  test("open with a profile that does not exist is not_found and starts no browser", async () => {
    let launched = 0;
    await harness.cleanup();
    harness = await createHarness({
      environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "tugas.example.com", BROWSER_AUTOMATION_SESSION_KEY: keyText },
      dependencies: { launchBrowser: async () => { launched += 1; throw new Error("must not launch"); } },
    });
    const error = await rejection(harness.runNode("open", { url: "https://tugas.example.com/", profile: "never-saved" }));
    assert.equal(error.kind, "not_found");
    assert.match(error.message, /run the `login` operation/);
    assert.equal(launched, 0);
  });

  test("an agent may open only the profiles the owner offered to tools; a node may open any", async () => {
    await withEnvironment({ BROWSER_AUTOMATION_TOOL_PROFILES: "kas" });
    for (const [name, args] of [["open", { url: "https://tugas.example.com/", profile: "dashboard-tugas" }], ["session_status", { profile: "dashboard-tugas" }]]) {
      const error = await rejection(harness.runTool(name, args));
      assert.equal(error.kind, "permission_denied", name);
      assert.match(error.message, /BROWSER_AUTOMATION_TOOL_PROFILES/);
      const nodeOutcome = await harness.runNode(name, args).then(() => "ok", (error) => error.kind);
      assert.notEqual(nodeOutcome, "permission_denied", `${name} as a node passes the policy`);
    }
    await withEnvironment();
    assert.equal((await rejection(harness.runTool("open", { url: "https://tugas.example.com/", profile: "kas" }))).kind, "permission_denied", "nothing is offered by default");
    const withoutProfile = await rejection(harness.runTool("open", { url: "https://tugas.example.com/", profile: "" }));
    assert.notEqual(withoutProfile.kind, "permission_denied", "without a profile the tool needs no offer (it fails only because there is no browser here)");
  });

  test("login refuses a host that is not on the allowlist before any window opens", async () => {
    const error = await rejection(harness.runNode("login", { profile: "dashboard-tugas", url: "https://evil.example/masuk" }));
    assert.equal(error.kind, "permission_denied");
    assert.match(error.message, /evil\.example/);
  });

  test("session_status reports presence, domains and dates but never a value", async () => {
    assert.deepEqual((await harness.runNode("session_status", { profile: "dashboard-tugas" })).data, {
      profile: "dashboard-tugas", exists: false, login_in_progress: false, last_login: null, saved_at: null, bound_domains: [], cookies: 0, domains: [], looks_logged_in: false,
    });
    await saveProfile();
    const { data } = await harness.runNode("session_status", { profile: "dashboard-tugas" });
    assert.equal(data.exists, true);
    assert.deepEqual([data.cookies, data.domains, data.bound_domains, data.looks_logged_in], [1, ["tugas.example.com"], ["tugas.example.com"], true]);
    assert.match(data.saved_at, /^\d{4}-\d\d-\d\dT/);
    assert.equal(JSON.stringify(data).includes("SENTINEL"), false);
    await withEnvironment({ BROWSER_AUTOMATION_SESSION_KEY: randomBytes(32).toString("base64") });
    const wrongKey = await rejection(harness.runNode("session_status", { profile: "dashboard-tugas" }));
    assert.equal(wrongKey.kind, "browser_error");
    assert.match(wrongKey.message, /Run `login` again/);
  });

  test("logout deletes the file, is not an error when there is none, and refuses while the profile is in use", async () => {
    await saveProfile();
    assert.deepEqual((await harness.runNode("logout", { profile: "dashboard-tugas" })).data, { profile: "dashboard-tugas", deleted: true });
    assert.equal((await store.describe("dashboard-tugas")).exists, false);
    assert.deepEqual((await harness.runNode("logout", { profile: "dashboard-tugas" })).data, { profile: "dashboard-tugas", deleted: false });
    await saveProfile();
    const release = await store.lock("dashboard-tugas");
    const busy = await rejection(harness.runNode("logout", { profile: "dashboard-tugas" }));
    assert.equal(busy.kind, "browser_error");
    assert.match(busy.message, /in use/);
    assert.equal((await store.describe("dashboard-tugas")).exists, true, "nothing was deleted");
    await release();
  });

  test("the action log names the profile and nothing sensitive", async () => {
    await saveProfile();
    await harness.runNode("session_status", { profile: "dashboard-tugas" });
    await harness.runNode("logout", { profile: "dashboard-tugas" });
    const lines = harness.logLines.map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => [line.op, line.profile, line.result]), [["session_status", "dashboard-tugas", "ok"], ["logout", "dashboard-tugas", "ok"]]);
    assert.equal(harness.logLines.join("").includes("SENTINEL"), false);
    assert.equal(harness.logLines.join("").includes(keyText), false);
  });
});
