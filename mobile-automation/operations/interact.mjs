/**
 * deeplink, tap, type, scroll_to, swipe and screenshot on an open session.
 */
import { adbDeeplinkCommand, assertAllowedCommand, simctlOpenUrlCommand } from "../lib/commands.mjs";
import { invalidInput, operationFailed } from "../lib/errors.mjs";
import { normalizeTarget } from "../lib/locators.mjs";
import { saveScreenshot, scrollToElement, swipeScreen, tapElement, typeIntoElement } from "../lib/session-actions.mjs";
import { validateDeeplink } from "../lib/validation.mjs";
import { DIRECTION_PROPERTY, SESSION_PROPERTY, TARGET_PROPERTY, TIMEOUT_PROPERTY } from "./common.mjs";

export const MAX_TYPED_CHARS = 500;
const DEEPLINK_TIMEOUT_MS = 30000;

const deeplinkOperation = {
  name: "deeplink",
  title: "Open deep link",
  description:
    "Open a deep link (myapp://product/1 or an https app link) in the app of the session. Android: adb shell am start -W -a VIEW -d <link> <package>; iOS simulator: xcrun simctl openurl. The link must be a plain URL (no spaces or quotes; not javascript:, file:, data:, content: or intent:). A deep link can start any action the app offers: as an agent tool it needs MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1.",
  parameters: {
    type: "object",
    properties: { session: SESSION_PROPERTY, url: { type: "string", description: "The link, e.g. myapp://product/SKU-1?utm_source=qa" } },
    required: ["session", "url"],
  },
  run: async ({ client, args, signal }) => {
    const url = validateDeeplink(args.url);
    return client.sessions.run(args.session, "deeplink", async (session) => {
      const command = session.platform === "android" ? adbDeeplinkCommand(session.device, url, session.appId) : simctlOpenUrlCommand(session.device, url);
      assertAllowedCommand(command);
      const done = await client.runner.run(command.program, command.args, { timeoutMs: DEEPLINK_TIMEOUT_MS, signal });
      // `am start` prints "Error:" and still exits 0 when no activity handles the link.
      if (done.exitCode !== 0 || /^Error/m.test(done.stdout)) throw operationFailed(`The link was not opened: ${(done.stdout + done.stderr).trim().slice(0, 300)}`);
      return { data: { session: session.id, opened: true } };
    });
  },
};

const tapOperation = {
  name: "tap",
  title: "Tap element",
  description:
    "Tap one element, found by `target` (id, text or accessibility id). Waits until it appears (timeout_seconds) and taps the first match, so make the target specific. A tap can buy, send or delete in the app: as an agent tool it needs MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1. Never retried after an uncertain outcome.",
  parameters: {
    type: "object",
    properties: { session: SESSION_PROPERTY, target: TARGET_PROPERTY, timeout_seconds: TIMEOUT_PROPERTY },
    required: ["session", "target"],
  },
  run: async ({ client, args, signal }) => {
    const target = normalizeTarget(args.target);
    return client.sessions.run(args.session, "tap", async (session) => {
      await tapElement(client.appium, session, { target: args.target, timeoutMs: (args.timeout_seconds ?? 15) * 1000, signal });
      return { data: { session: session.id, tapped: { [target.kind]: target.value } } };
    });
  },
};

const typeOperation = {
  name: "type",
  title: "Type text",
  description:
    "Type `text` into one field, found by `target`; replaces the content unless clear_first is false. The text is never logged or returned (only its length). Use a workflow secret for a password: this plugin does not store or generate one. As an agent tool it needs MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1.",
  parameters: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      target: TARGET_PROPERTY,
      text: { type: "string", maxLength: MAX_TYPED_CHARS, description: "Text to type" },
      clear_first: { type: "boolean", default: true, description: "Clear the field first" },
      timeout_seconds: TIMEOUT_PROPERTY,
    },
    required: ["session", "target", "text"],
  },
  run: async ({ client, args, signal }) => {
    const target = normalizeTarget(args.target);
    if (typeof args.text !== "string" || args.text.length === 0 || args.text.length > MAX_TYPED_CHARS) throw invalidInput(`\`text\` must be 1-${MAX_TYPED_CHARS} characters`);
    return client.sessions.run(args.session, "type", async (session) => {
      await typeIntoElement(client.appium, session, { target: args.target, text: args.text, clearFirst: args.clear_first !== false, timeoutMs: (args.timeout_seconds ?? 15) * 1000, signal });
      return { data: { session: session.id, typed_into: { [target.kind]: target.value }, length: args.text.length } };
    });
  },
};

const scrollToOperation = {
  name: "scroll_to",
  title: "Scroll to element",
  description:
    "Swipe the screen until `target` is visible, looking for it after every swipe (at most max_swipes). Returns how many swipes it took, or `not_found` when it never appeared. Moves the screen, taps nothing: as an agent tool it still needs MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1.",
  parameters: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      target: TARGET_PROPERTY,
      direction: { ...DIRECTION_PROPERTY, default: "up", description: "Finger direction for each swipe; `up` (default) scrolls a list down" },
      max_swipes: { type: "integer", minimum: 1, maximum: 30, default: 8, description: "Most swipes before giving up" },
    },
    required: ["session", "target"],
  },
  run: async ({ client, args, signal }) => {
    const target = normalizeTarget(args.target);
    return client.sessions.run(args.session, "scroll_to", async (session) => {
      const { swipes } = await scrollToElement(client.appium, session, { target: args.target, direction: args.direction ?? "up", maxSwipes: args.max_swipes ?? 8, signal });
      return { data: { session: session.id, found: { [target.kind]: target.value }, swipes } };
    });
  },
};

const swipeOperation = {
  name: "swipe",
  title: "Swipe",
  description: "Swipe the whole screen once in `direction` (the way the finger moves: `up` scrolls a list down). `percent` is how far (0.1-1 of the swipe area). As an agent tool it needs MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1.",
  parameters: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      direction: DIRECTION_PROPERTY,
      percent: { type: "number", minimum: 0.1, maximum: 1, default: 0.6, description: "How far to swipe, as a share of the swipe area (Android; iOS swipes a fixed distance)" },
    },
    required: ["session", "direction"],
  },
  run: async ({ client, args, signal }) =>
    client.sessions.run(args.session, "swipe", async (session) => {
      await swipeScreen(client.appium, session, { direction: args.direction, percent: args.percent ?? 0.6, signal });
      return { data: { session: session.id, swiped: args.direction } };
    }),
};

const screenshotOperation = {
  name: "screenshot",
  title: "Screenshot",
  description:
    "Save a PNG of the screen in MOBILE_AUTOMATION_SCREENSHOT_DIR under a generated name (mode 600, deleted after 24 hours) and return its path. The picture shows whatever the app shows, including personal data and the test account.",
  parameters: { type: "object", properties: { session: SESSION_PROPERTY }, required: ["session"] },
  run: async ({ client, args, signal }) =>
    client.sessions.run(args.session, "screenshot", async (session) => {
      const saved = await saveScreenshot(client.appium, session, { directory: client.settings.screenshotDirectory, signal });
      return { data: { session: session.id, ...saved } };
    }),
};

export const interactOperations = [deeplinkOperation, tapOperation, typeOperation, scrollToOperation, swipeOperation, screenshotOperation];
