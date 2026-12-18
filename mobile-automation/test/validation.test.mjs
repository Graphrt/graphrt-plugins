import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { ENV, resolveSettings, listEnvironmentVariables } from "../lib/settings.mjs";
import { buildCapabilities, buildLocator, normalizeTarget } from "../lib/locators.mjs";
import { isAppId, isDeviceId, validateDeeplink, validateFeatureFlags, validateTestAccount } from "../lib/validation.mjs";

describe("validation", () => {
  test("app ids and device ids", () => {
    for (const id of ["com.example.shop", "id.co.app_x.debug", "com.example.my-app"]) assert.equal(isAppId(id), true, id);
    for (const id of ["shop", "com..x", "com.example.shop; reboot", "-com.example", "com.example.shop\n", 5]) assert.equal(isAppId(id), false, String(id));
    for (const id of ["emulator-5554", "192.168.1.20:5555", "R58M123ABC", "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB", "00008110-001A2B3C4D5E801E"]) assert.equal(isDeviceId(id), true, id);
    for (const id of ["", "-s", "a b", "x;y"]) assert.equal(isDeviceId(id), false, id);
  });

  test("feature flags are plain words; anything that could be read as an option or a command is refused", () => {
    assert.deepEqual(validateFeatureFlags({ new_checkout: true, retries: 3, variant: "b" }), [["new_checkout", "true"], ["retries", "3"], ["variant", "b"]]);
    assert.deepEqual(validateFeatureFlags(undefined), []);
    for (const flags of [{ "-x": "1" }, { "a b": "1" }, { a: "x y" }, { a: "x;y" }, { a: "$(id)" }, { a: { nested: 1 } }, ["a"], { a: "x".repeat(300) }]) assert.throws(() => validateFeatureFlags(flags), (error) => error.kind === "invalid_input", JSON.stringify(flags));
    assert.throws(() => validateFeatureFlags(Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`f${index}`, "1"]))), /at most 20/);
  });

  test("a test account is a pair of plain strings; the message never repeats a value", () => {
    assert.deepEqual(validateTestAccount({ username: "qa@example.com", password: "Pa55.word" }), { username: "qa@example.com", password: "Pa55.word" });
    for (const account of [null, "x", { username: "a" }, { username: "a b", password: "Zq9Pass" }, { username: "u", password: "Zq9'Pass" }, { username: "u", password: "Zq9$Pass" }, { username: "u", password: "Zq9\\Pass" }]) {
      const error = (() => { try { validateTestAccount(account); } catch (caught) { return caught; } return null; })();
      assert.equal(error?.kind, "invalid_input", JSON.stringify(account));
      if (account && account.password) assert.equal(error.message.includes(account.password), false);
    }
  });

  test("a password that graphrt masked (asterisks, because the plugin is not trusted) is refused, not used", () => {
    assert.throws(() => validateTestAccount({ username: "qa@example.com", password: "******" }), /--trust-plugin mobile-automation/);
    assert.deepEqual(validateTestAccount({ username: "qa", password: "a*b*c" }), { username: "qa", password: "a*b*c" });
  });

  test("keys the host adds next to a templated value (name_raw) are ignored", () => {
    assert.deepEqual(validateTestAccount({ username: "qa", username_raw: "{{#env.U#}}", password: "pw123", password_raw: "{{#env.P#}}" }), { username: "qa", password: "pw123" });
    assert.deepEqual(validateFeatureFlags({ v: "b", v_raw: "{{#start.v#}}" }), [["v", "b"]]);
    assert.deepEqual(normalizeTarget({ text: "Buy", text_raw: "{{#start.b#}}" }), { kind: "text", value: "Buy", match: "exact" });
  });

  test("deep links", () => {
    for (const url of ["myapp://product/1", "https://shop.example.com/p/1?a=b&c=d#top", "com.example.shop://open?x=%20y"]) assert.equal(validateDeeplink(url), url);
    for (const url of ["", "product/1", "myapp://a b", "myapp://a'b", 'myapp://a"b', "myapp://a`b", "JavaScript:alert(1)", "file:///x", "data:text/html,x", "content://x", "intent://x", "myapp://a\\b", 5]) assert.throws(() => validateDeeplink(url), (error) => error.kind === "invalid_input", String(url));
  });
});

describe("settings", () => {
  test("defaults: nothing allowed, local Appium, plain limits", () => {
    const settings = resolveSettings({});
    assert.deepEqual(settings.allowedApps, []);
    assert.equal(settings.appiumUrl, "http://127.0.0.1:4723");
    assert.deepEqual(settings.appDirectories, []);
    assert.equal(settings.appiumAutostart, false);
    assert.equal(settings.toolAllowInput, false);
    assert.deepEqual(settings.executables, { adb: "adb", appium: "appium", xcrun: "xcrun" });
  });

  test("the Appium URL must be local, the program paths absolute, the lists valid", () => {
    assert.equal(resolveSettings({ [ENV.appiumUrl]: "http://localhost:4725/" }).appiumUrl, "http://localhost:4725");
    for (const url of ["https://127.0.0.1:4723", "http://example.com:4723", "http://user:pw@127.0.0.1:4723", "not a url", "http://169.254.169.254"]) assert.throws(() => resolveSettings({ [ENV.appiumUrl]: url }), (error) => error.kind === "invalid_input", url);
    assert.throws(() => resolveSettings({ [ENV.adbBinary]: "adb" }), /absolute/);
    assert.equal(resolveSettings({ [ENV.adbBinary]: "/sdk/platform-tools/adb" }).executables.adb, resolve("/sdk/platform-tools/adb"));
    assert.deepEqual(resolveSettings({ [ENV.allowedApps]: " com.a.b , com.c.d,com.a.b" }).allowedApps, ["com.a.b", "com.c.d"]);
    assert.throws(() => resolveSettings({ [ENV.allowedApps]: "com.a.b;rm" }), /not an app id/);
    assert.throws(() => resolveSettings({ [ENV.appDirs]: "relative/dir" }), /absolute|path/);
    assert.throws(() => resolveSettings({ [ENV.maxSessions]: "0" }), /integer/);
  });

  test("every variable the plugin reads is declared for the manifest", () => {
    const declared = listEnvironmentVariables();
    for (const name of Object.values(ENV)) assert.ok(declared.includes(name), name);
  });
});

describe("targets and capabilities", () => {
  test("a target has exactly one locator", () => {
    assert.deepEqual(normalizeTarget({ text: "Buy", match: "contains" }), { kind: "text", value: "Buy", match: "contains" });
    for (const target of [{}, { id: "a", text: "b" }, { xpath: "//x" }, { id: "a", match: "contains" }, { text: "a", match: "regex" }, { text: "" }, { text: "a\nb" }, { text: "x".repeat(201) }]) assert.throws(() => normalizeTarget(target), (error) => error.kind === "invalid_input", JSON.stringify(target));
  });

  test("locators per platform; quotes and backslashes in the text are escaped", () => {
    assert.deepEqual(buildLocator("android", normalizeTarget({ id: "add" })), { using: "id", value: "add" });
    assert.deepEqual(buildLocator("ios", normalizeTarget({ id: "add" })), { using: "accessibility id", value: "add" });
    assert.deepEqual(buildLocator("android", normalizeTarget({ accessibility_id: "Cart" })), { using: "accessibility id", value: "Cart" });
    assert.equal(buildLocator("android", normalizeTarget({ text: 'a"b\\c' })).value, 'new UiSelector().text("a\\"b\\\\c")');
    assert.equal(buildLocator("android", normalizeTarget({ text: "Buy", match: "contains" })).value, 'new UiSelector().textContains("Buy")');
    assert.equal(buildLocator("ios", normalizeTarget({ text: 'Say "hi"' })).value, 'label == "Say \\"hi\\"" OR name == "Say \\"hi\\"" OR value == "Say \\"hi\\""');
    assert.match(buildLocator("ios", normalizeTarget({ text: "Buy", match: "contains" })).value, /^label CONTAINS "Buy" OR /);
  });

  test("Android without an activity starts the app after the session; with one it sends intent extras; iOS gets process arguments", () => {
    const base = { device: "emulator-5554", appId: "com.example.shop", firebaseDebug: true, flags: [], account: null };
    const noActivity = buildCapabilities({ platform: "android", ...base });
    assert.equal(noActivity.activateAfterStart, true);
    assert.equal(noActivity.capabilities["appium:autoLaunch"], false);
    const withActivity = buildCapabilities({ platform: "android", ...base, activity: ".Main", flags: [["a", "1"]] });
    assert.equal(withActivity.capabilities["appium:optionalIntentArguments"], "--es a 1");
    assert.equal(withActivity.activateAfterStart, false);
    assert.throws(() => buildCapabilities({ platform: "android", ...base, flags: [["a", "1"]] }), /activity/);
    const ios = buildCapabilities({ platform: "ios", ...base, device: "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB", firebaseDebug: false, buildPath: "/b/app.app" });
    assert.equal(ios.capabilities["appium:app"], "/b/app.app");
    assert.equal(ios.capabilities["appium:processArguments"], undefined);
  });
});
