/**
 * click, type, press, select: the operations that change what a site holds. A workflow node may use them freely;
 * an agent tool needs BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1 (see definition.mjs). Each acts on exactly one element,
 * waits for it to be visible, enabled and stable, and is never retried after an uncertain outcome.
 */
import { invalidInput } from "../lib/errors.mjs";
import { describeSessionPage, FALLBACKS_PROPERTY, FRAME_PROPERTY, performWrite, refuseFileInput, refusePasswordField, resolveSingleElement, runOnSession, SESSION_PROPERTY, TARGET_PROPERTY, TIMEOUT_PROPERTY, withHighlight } from "./common.mjs";

export const MAX_TYPED_CHARS = 5000;
const NAMED_KEYS = new Set([
  "Enter", "Tab", "Escape", "Backspace", "Delete", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
]);
const MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta"]);

const ELEMENT_PROPERTIES = { session: SESSION_PROPERTY, target: TARGET_PROPERTY, fallbacks: FALLBACKS_PROPERTY, frame: FRAME_PROPERTY, timeout_seconds: TIMEOUT_PROPERTY };

/**
 * Validates a key or combination such as `Enter` or `Control+A`.
 *
 * @param key - Key text (string)
 * @returns The key in Playwright's form (string)
 * @throws PluginError kind `invalid_input` - Unknown modifier or key
 */
export function validateKey(key) {
  const parts = String(key).split("+").map((part) => part.trim());
  const mainKey = parts.pop();
  if (!mainKey || parts.length > 3 || parts.some((part) => !MODIFIERS.has(part))) {
    throw invalidInput("`key` must be like Enter, Tab, Escape, ArrowDown or Control+A (modifiers: Control, Shift, Alt, Meta)");
  }
  if (!NAMED_KEYS.has(mainKey) && !/^[A-Za-z0-9]$/.test(mainKey)) {
    throw invalidInput(`\`key\` ${JSON.stringify(mainKey)} is not supported; use a letter, digit, F1-F12, Enter, Tab, Escape, Backspace, Delete, Space, arrows, Home, End, PageUp or PageDown`);
  }
  return [...parts, mainKey].join("+");
}

const clickOperation = {
  name: "click",
  title: "Click element",
  description:
    "Click one element of the page. The target must match exactly one element (zero is `not_found`, several is `ambiguous_target`; narrow with `within`/`nth`). Waits until it is visible, enabled and stable. A click can submit forms, send messages or delete data: as an agent tool it needs BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1. Never retried after an uncertain outcome.",
  parameters: { type: "object", properties: ELEMENT_PROPERTIES, required: ["session", "target"] },
  run: (context) =>
    runElementAction(context, "click", async ({ locator, timeoutMs }) => {
      await refuseFileInput(locator);
      await performWrite("Clicking the element", timeoutMs, () => locator.click({ timeout: timeoutMs }));
    }),
};

const typeOperation = {
  name: "type",
  title: "Type into field",
  description:
    "Fill one text field, search box or text area with `text` (replaces the content unless clear_first is false), optionally pressing Enter afterwards (`submit`). Typed text is never logged. Set `sensitive: true` for codes and the like; the text must then be a non-empty value passed in by the workflow, never written in the YAML. Password fields are refused: this plugin never types a password, so log in yourself in a visible browser. As an agent tool it needs BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1.",
  parameters: {
    type: "object",
    properties: {
      ...ELEMENT_PROPERTIES,
      text: { type: "string", description: `Text to enter (1 to ${MAX_TYPED_CHARS} characters)` },
      clear_first: { type: "boolean", default: true, description: "Replace the field's content (default); false appends at the end" },
      submit: { type: "boolean", default: false, description: "Press Enter after typing" },
      sensitive: { type: "boolean", default: false, description: "Mark the value as secret: masked everywhere and refused when empty" },
    },
    required: ["session", "target", "text"],
  },
  run: (context) => {
    const { text } = context.args;
    if (text.length > MAX_TYPED_CHARS) throw invalidInput(`\`text\` must be at most ${MAX_TYPED_CHARS} characters`);
    if (context.args.sensitive && text.trim() === "") throw invalidInput("`text` is empty but `sensitive` is set: pass the value in from the workflow input");
    return runElementAction(
      context,
      "type",
      async ({ locator, timeoutMs }) => {
        await refuseFileInput(locator);
        await refusePasswordField(locator);
        await performWrite("Typing into the field", timeoutMs, async () => {
          if (context.args.clear_first) await locator.fill(text, { timeout: timeoutMs });
          else {
            await locator.focus({ timeout: timeoutMs });
            await locator.press("End", { timeout: timeoutMs });
            await locator.pressSequentially(text, { timeout: timeoutMs });
          }
          if (context.args.submit) await locator.press("Enter", { timeout: timeoutMs });
        });
      },
      { textLength: text.length },
    );
  },
};

const pressOperation = {
  name: "press",
  title: "Press key",
  description:
    "Press a key or combination (Enter, Tab, Escape, ArrowDown, Control+A, ...) on one element, or on the page when no target is given. As an agent tool it needs BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1.",
  parameters: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      key: { type: "string", description: "Key or combination, e.g. Enter or Control+A" },
      target: { ...TARGET_PROPERTY, description: `${TARGET_PROPERTY.description}. Omit to send the key to the page` },
      fallbacks: FALLBACKS_PROPERTY,
      frame: FRAME_PROPERTY,
      timeout_seconds: TIMEOUT_PROPERTY,
    },
    required: ["session", "key"],
  },
  run: (context) => {
    const key = validateKey(context.args.key);
    return runOnSession(
      { ...context, name: "press", write: true },
      async (session) => {
        const timeoutMs = context.args.timeout_seconds * 1000;
        if (context.args.target === undefined) await performWrite("Pressing the key", timeoutMs, () => session.page.keyboard.press(key));
        else {
          const { locator, usedFallback } = await resolveSingleElement(session, context.args);
          await withHighlight(session, locator, () => performWrite("Pressing the key on the element", timeoutMs, () => locator.press(key, { timeout: timeoutMs })));
          return { ...(await describeSessionPage(session)), key, ...fallbackNote(usedFallback) };
        }
        return { ...(await describeSessionPage(session)), key };
      },
      { target: context.args.target === undefined ? "page" : undefined },
    );
  },
};

const selectOperation = {
  name: "select",
  title: "Select option or check box",
  description:
    "Choose an option of a `<select>` (`option`, matched by label or value) or set a checkbox/radio (`checked`). Give exactly one of them. As an agent tool it needs BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1.",
  parameters: {
    type: "object",
    properties: {
      ...ELEMENT_PROPERTIES,
      option: { type: "string", description: "Option label or value to choose in a `<select>`" },
      checked: { type: "boolean", description: "Check (true) or uncheck (false) a checkbox; radio buttons can only be checked" },
    },
    required: ["session", "target"],
  },
  run: (context) => {
    const { option, checked } = context.args;
    if ((option === undefined) === (checked === undefined)) throw invalidInput("Give exactly one of `option` or `checked`");
    return runElementAction(context, "select", async ({ locator, timeoutMs }) => {
      await refuseFileInput(locator);
      if (option !== undefined) await performWrite("Selecting the option", timeoutMs, () => locator.selectOption(option, { timeout: timeoutMs }));
      else await performWrite("Setting the check box", timeoutMs, () => locator.setChecked(checked, { timeout: timeoutMs }));
    });
  },
};

const gotoOperation = {
  name: "goto",
  title: "Go to page",
  description:
    "Navigate the session to another page of an allowlisted site (the same allowlist, public-host, robots.txt and navigation-rate rules as `open`), for flows that need a second page. A page the site redirects to must be allowlisted too.",
  parameters: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      url: { type: "string", description: "Page to go to: an http:// or https:// URL on an allowlisted public host" },
      wait_until: { type: "string", enum: ["load", "domcontentloaded", "networkidle"], default: "load", description: "When the page counts as loaded" },
      timeout_seconds: { ...TIMEOUT_PROPERTY, minimum: 5, default: 30 },
    },
    required: ["session", "url"],
  },
  run: (context) =>
    runOnSession({ ...context, name: "goto" }, async (session) => {
      await context.client.sessions.navigate(session, { url: context.args.url, waitUntil: context.args.wait_until, timeoutMs: context.args.timeout_seconds * 1000, signal: context.signal });
      return { ...(await describeSessionPage(session)), status: session.openStatus, untrusted_content: true };
    }),
};

const SCROLL_DIRECTIONS = new Set(["down", "up", "top", "bottom"]);
const MAX_SCROLL_PIXELS = 20000;

const scrollOperation = {
  name: "scroll",
  title: "Scroll page",
  description:
    "Scroll the page: an element into view (`target`, e.g. to make an `onElementVisible` event fire), or the page itself by `direction` (`down`, `up`, `top`, `bottom`) and `pixels` (default one screen). Give a `target` or a `direction`, not both. It changes nothing on the site except what the page does when scrolled (lazy loading, scroll and visibility events).",
  parameters: {
    type: "object",
    properties: {
      ...ELEMENT_PROPERTIES,
      target: { ...TARGET_PROPERTY, description: `${TARGET_PROPERTY.description}. The element to bring into view; omit to scroll the page by \`direction\`` },
      direction: { type: "string", enum: [...SCROLL_DIRECTIONS], description: "Scroll the page: down, up, top or bottom" },
      pixels: { type: "integer", minimum: 1, maximum: MAX_SCROLL_PIXELS, description: "How far for down and up (default: one screen, 800)" },
    },
    required: ["session"],
  },
  run: (context) => {
    const { target, direction, pixels } = context.args;
    if ((target === undefined) === (direction === undefined)) throw invalidInput("Give exactly one of `target` (an element to bring into view) or `direction` (down, up, top, bottom)");
    if (direction !== undefined && !SCROLL_DIRECTIONS.has(direction)) throw invalidInput("`direction` must be down, up, top or bottom");
    if (pixels !== undefined && direction === undefined) throw invalidInput("`pixels` goes with `direction`");
    if (target !== undefined) {
      return runElementAction(context, "scroll", async ({ locator, timeoutMs }) => {
        await performWrite("Scrolling to the element", timeoutMs, () => locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }));
      }, {}, false);
    }
    return runOnSession({ ...context, name: "scroll" }, async (session) => {
      const distance = Number(pixels ?? 800);
      await session.page.evaluate(({ direction: where, distance: by }) => {
        if (where === "top") window.scrollTo(0, 0);
        else if (where === "bottom") window.scrollTo(0, document.documentElement.scrollHeight);
        else window.scrollBy(0, where === "down" ? by : -by);
      }, { direction, distance });
      return { ...(await describeSessionPage(session)), direction };
    }, { target: "page" });
  },
};

const dragOperation = {
  name: "drag",
  title: "Drag element",
  description:
    "Drag one element with the mouse: onto another element (`to`) or by an offset in pixels (`offset`, e.g. {x: -300, y: 0} to swipe a carousel left). Give `to` or `offset`, not both. A drag can move or reorder data on the site: as an agent tool it needs BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1. Never retried after an uncertain outcome.",
  parameters: {
    type: "object",
    properties: {
      ...ELEMENT_PROPERTIES,
      to: { ...TARGET_PROPERTY, description: `${TARGET_PROPERTY.description}. The element to drop onto` },
      offset: {
        type: "object",
        description: "Drag by this many pixels from the element's centre (x: right is positive, y: down is positive; each within +-2000)",
        properties: { x: { type: "integer", minimum: -2000, maximum: 2000 }, y: { type: "integer", minimum: -2000, maximum: 2000 } },
      },
    },
    required: ["session", "target"],
  },
  run: (context) => {
    const { to, offset } = context.args;
    if ((to === undefined) === (offset === undefined)) throw invalidInput("Give exactly one of `to` (an element to drop onto) or `offset` ({x, y} in pixels)");
    if (offset !== undefined && (offset.x ?? 0) === 0 && (offset.y ?? 0) === 0) throw invalidInput("`offset` must move the element by at least one pixel");
    return runElementAction(context, "drag", async ({ locator, timeoutMs, session }) => {
      await refuseFileInput(locator);
      if (to !== undefined) {
        const destination = await resolveSingleElement(session, { ...context.args, target: to, fallbacks: undefined });
        await performWrite("Dragging the element", timeoutMs, () => locator.dragTo(destination.locator, { timeout: timeoutMs }));
        return;
      }
      await performWrite("Dragging the element", timeoutMs, async () => {
        // The mouse works in viewport coordinates: bring the element on screen first, as a click does by itself.
        await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs });
        const box = await locator.boundingBox({ timeout: timeoutMs });
        if (!box) throw new Error("Element is not visible");
        const page = locator.page();
        const startX = box.x + box.width / 2;
        const startY = box.y + box.height / 2;
        await page.mouse.move(startX, startY);
        await page.mouse.down();
        await page.mouse.move(startX + (offset.x ?? 0), startY + (offset.y ?? 0), { steps: 12 });
        await page.mouse.up();
      });
    });
  },
};

// Shared shape of click/type/select: resolve one element, act, report where the page is now.
function runElementAction(context, name, act, logDetails = {}, write = true) {
  const timeoutMs = context.args.timeout_seconds * 1000;
  let targetKind = null;
  return runOnSession(
    { ...context, name, write },
    async (session) => {
      const { locator, targetKind: resolvedKind, usedFallback } = await resolveSingleElement(session, context.args);
      targetKind = resolvedKind;
      await withHighlight(session, locator, () => act({ locator, timeoutMs, session }));
      return { ...(await describeSessionPage(session)), ...fallbackNote(usedFallback) };
    },
    { ...logDetails, get target() { return targetKind; } },
  );
}

// Reported in the result when a fallback target matched instead of the main one, so a changed site is noticed.
function fallbackNote(usedFallback) {
  return usedFallback === undefined ? {} : { used_fallback: usedFallback };
}

export const interactOperations = [clickOperation, typeOperation, pressOperation, selectOperation, gotoOperation, scrollOperation, dragOperation];
