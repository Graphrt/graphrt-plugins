/**
 * Parameter schemas and helpers shared by the browser-automation operations: running an action on a session with
 * logging, resolving a target to exactly one live element, and shaping page-level results.
 */
import { evaluateInIsolatedWorld } from "../lib/page-reader.mjs";
import { SENSITIVE_PATTERN_SOURCE, LIMITS, snapshotInPage } from "../lib/page-scripts.mjs";
import { ambiguousTarget, elementNotFound, invalidInput, permissionDenied, staleRef, timeoutError, uncertainWrite } from "../lib/errors.mjs";
import { isHostAllowed } from "../lib/allowlist.mjs";
import { describeTargetKind, locatorFor, normalizeTarget, validateCssSelector, withoutHostRawKeys } from "../lib/target.mjs";
import { hostnameOf } from "../lib/url-policy.mjs";
import { PluginError } from "../lib/shared/graphrt-plugin.mjs";

export const MAX_CANDIDATES_SHOWN = 5;
// How long the frame of a highlighted element stays before the action: a fixed time for a person to see it, not a disguise.
export const HIGHLIGHT_MS = 400;
const POLL_INTERVAL_MS = 100;
const MAX_FALLBACKS = 2;
const FALLBACK_WAIT_SECONDS = 1;

export const SESSION_PROPERTY = {
  type: "string",
  description: "Session id from `open` (use `{{#<open step>.data.session#}}` in a workflow)",
};

export const TIMEOUT_PROPERTY = {
  type: "integer",
  minimum: 1,
  maximum: 60,
  default: 15,
  description: "Longest wait for this action in seconds (element to appear, become visible, enabled and stable)",
};

export const TARGET_PROPERTY = {
  type: "object",
  description:
    "The element, with exactly one of: {ref} from `snapshot`, {role, name?}, {text, exact?}, {label}, {css}. Optional: `nth` (0-based, only when several match on purpose) and `within` (another target that scopes it, e.g. a table row)",
};

export const FALLBACKS_PROPERTY = {
  type: "array",
  maxItems: 2,
  items: { type: "object" },
  description:
    "Up to two alternative targets, tried in order ONLY when `target` matches no element at all (never when it is ambiguous). A fallback that is used is reported as `used_fallback` in the result, so a changed site shows up instead of being quietly patched. Written by the recorder",
};

export const FRAME_PROPERTY = {
  type: "object",
  description: "Optional iframe to work inside: {css: \"iframe#app\"}. The frame's host must be in BROWSER_AUTOMATION_ALLOWED_DOMAINS",
};

/**
 * Drops the query string and fragment from a URL for results and logs.
 *
 * @param url - Absolute URL (string)
 * @returns `origin + path`, or the input when it cannot be parsed (string)
 */
export function publicUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url);
  }
}

/**
 * Runs `action(session)` through the session manager with an action-log line around it.
 *
 * @param context - Operation context `{client, args, signal}` plus `name` and `write` (object)
 * @param action - `async (session) => data` (function)
 * @param logDetails - `{target, textLength}` that may go to the log (object, optional)
 * @returns The operation result `{data}` (Promise<object>)
 */
export async function runOnSession({ client, args, signal, name, write = false }, action, logDetails = {}) {
  const startedAt = Date.now();
  let session = null;
  let outcome = "ok";
  try {
    session = client.sessions.find(args.session);
    return { data: await client.sessions.run(session, { write, signal }, action) };
  } catch (failure) {
    outcome = failure instanceof PluginError ? failure.kind : "browser_error";
    throw failure;
  } finally {
    client.log.record({
      op: name,
      session: session?.id ?? String(args.session ?? ""),
      profile: session?.profile?.name ?? null,
      url: session && !session.ended ? safePageUrl(session) : null,
      target: logDetails.target ?? null,
      result: outcome,
      durationMs: Date.now() - startedAt,
      textLength: logDetails.textLength,
      highlight: session?.highlight === true,
      headed: session?.headed === true,
    });
  }
}

function safePageUrl(session) {
  try {
    return session.page.url();
  } catch {
    return null;
  }
}

/**
 * The result fields every session operation returns: where the page is now.
 *
 * @param session - Session record (object)
 * @returns `{session, url, title}`; the URL has no query string (Promise<object>)
 */
export async function describeSessionPage(session) {
  const title = await session.page.title().catch(() => "");
  return { session: session.id, url: publicUrl(session.page.url()), title: String(title).slice(0, 200) };
}

/**
 * Resolves the arguments' target to exactly ONE live element.
 *
 * Zero matches after the timeout is `not_found`; several matches without `nth` is `ambiguous_target`; a `ref` whose
 * element changed is `stale_ref`. The first match is never taken silently.
 *
 * @param session - Session record (object)
 * @param args - Operation arguments with `target`, optional `frame` and `timeout_seconds` (object)
 * @returns `{locator, targetKind, usedFallback?}` where `locator` points at one element; `usedFallback` (1 or 2) says a fallback target matched instead of `target` (Promise<object>)
 */
export async function resolveSingleElement(session, args) {
  const fallbacks = normalizeFallbacks(args.fallbacks);
  try {
    return await resolveOneTarget(session, args, args.target);
  } catch (failure) {
    const targetIsRef = typeof args.target === "object" && args.target !== null && args.target.ref !== undefined;
    // Only "no element at all" falls back: an ambiguous or stale target is a problem to see, not to patch over.
    if (!(failure instanceof PluginError) || failure.kind !== "not_found" || fallbacks.length === 0 || targetIsRef) throw failure;
    for (const [index, fallback] of fallbacks.entries()) {
      try {
        return { ...(await resolveOneTarget(session, { ...args, timeout_seconds: FALLBACK_WAIT_SECONDS }, fallback)), usedFallback: index + 1 };
      } catch (fallbackFailure) {
        if (!(fallbackFailure instanceof PluginError) || !["not_found", "ambiguous_target"].includes(fallbackFailure.kind)) throw fallbackFailure;
      }
    }
    throw failure;
  }
}

/**
 * Frames the element an action is about to act on, when the session was opened with `highlight`, and removes the frame
 * again once `act` is over. The frame is drawn by Playwright over the page; failing to draw it never fails the action.
 *
 * @param session - Session record (object)
 * @param locator - Locator of the one element (object)
 * @param act - `async () => value` (function)
 * @returns What `act` returns (Promise)
 */
export async function withHighlight(session, locator, act) {
  if (!session.highlight) return act();
  let shown = false;
  try {
    await locator.highlight();
    shown = true;
    await new Promise((resolve) => setTimeout(resolve, HIGHLIGHT_MS));
  } catch {
    // The element can vanish between the lookup and the frame; the action reports what is really wrong.
  }
  try {
    return await act();
  } finally {
    if (shown) await session.page.hideHighlight().catch(() => {});
  }
}

/**
 * Validates the `fallbacks` argument: absent, or a list of at most two targets (none of them a `ref`).
 *
 * @param fallbacks - The argument (unknown)
 * @returns The targets (object[])
 * @throws PluginError kind `invalid_input` - Not a short list of valid targets
 */
export function normalizeFallbacks(fallbacks) {
  if (fallbacks === undefined || fallbacks === null || fallbacks === "") return [];
  if (!Array.isArray(fallbacks) || fallbacks.length > MAX_FALLBACKS) throw invalidInput(`\`fallbacks\` must be a list of at most ${MAX_FALLBACKS} targets`);
  fallbacks.forEach((fallback, index) => normalizeTarget(fallback, { label: `fallbacks[${index}]`, allowRef: false }));
  return fallbacks;
}

async function resolveOneTarget(session, args, rawTarget) {
  const target = normalizeTarget(rawTarget, { label: "target" });
  const timeoutMs = (args.timeout_seconds ?? 15) * 1000;
  if (target.kind === "ref") {
    if (args.frame) throw invalidInput("`frame` cannot be combined with a `ref`; refs belong to the main frame");
    return { locator: await resolveRef(session, target.value), targetKind: "ref" };
  }
  const root = await resolveRoot(session, args.frame, timeoutMs);
  const scope = target.within ? await requireSingle(locatorFor(root, target.within), null, timeoutMs, "`target.within`") : root;
  const locator = await requireSingle(locatorFor(scope, target), target.nth, timeoutMs, "`target`");
  return { locator, targetKind: describeTargetKind(target) };
}

/**
 * Builds the page or frame a target is searched in. A `frame` must resolve to one iframe whose host is allowlisted.
 *
 * @param session - Session record (object)
 * @param frame - The `frame` argument, `{css}` (object | undefined)
 * @param timeoutMs - Wait for the iframe element (number)
 * @returns Playwright Page or Frame (Promise<object>)
 */
export async function resolveRoot(session, rawFrame, timeoutMs) {
  if (rawFrame === undefined) return session.page;
  const frame = withoutHostRawKeys(rawFrame);
  if (typeof frame !== "object" || frame === null || Array.isArray(frame) || Object.keys(frame).some((key) => key !== "css")) {
    throw invalidInput("`frame` must be {\"css\": \"iframe#app\"}");
  }
  const css = validateCssSelector(frame.css, "frame.css");
  const frameElement = await requireSingle(session.page.locator(`css=${css}`), null, timeoutMs, "`frame`");
  const handle = await frameElement.elementHandle({ timeout: timeoutMs });
  const contentFrame = await handle?.contentFrame();
  if (!contentFrame) throw elementNotFound("`frame` does not point at an iframe with content");
  const frameHost = hostnameOf(contentFrame.url());
  // about:blank and srcdoc frames have no host of their own: they belong to the page that holds them.
  if (frameHost !== null && !isHostAllowed(session.allowlist, frameHost)) {
    throw permissionDenied(`The iframe's host ${frameHost} is not in BROWSER_AUTOMATION_ALLOWED_DOMAINS`);
  }
  return contentFrame;
}

async function resolveRef(session, ref) {
  const entry = session.refs.get(ref);
  if (!entry) throw staleRef(`Ref ${ref} is not from the latest snapshot of this page.`);
  const check = await evaluateInIsolatedWorld(session.page, snapshotInPage, {
    limits: LIMITS,
    sensitivePattern: SENSITIVE_PATTERN_SOURCE,
    verify: { path: entry.path, fingerprint: entry.fingerprint },
  });
  if (!check?.found) throw staleRef(`The element behind ${ref} is gone.`);
  if (!check.matches) throw staleRef(`The element behind ${ref} changed (its role, name or place is different now).`);
  return session.page.locator(`css=${entry.path}`);
}

/**
 * Waits until `locator` matches exactly one element (or the one chosen by `nth`).
 *
 * @param locator - Playwright Locator (object)
 * @param nth - 0-based index or null (number | null)
 * @param timeoutMs - How long to wait for the element to appear (number)
 * @param label - Parameter name for messages (string)
 * @returns A Locator for one element (Promise<object>)
 * @throws PluginError kind `not_found` / `ambiguous_target`
 */
export async function requireSingle(locator, nth, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const count = await locator.count();
    if (nth !== null && count > nth) return locator.nth(nth);
    if (nth === null && count === 1) return locator;
    if (nth === null && count > 1) throw ambiguousTarget(await describeAmbiguity(locator, count, label));
    if (Date.now() >= deadline) {
      throw elementNotFound(
        nth !== null && count > 0 ? `${label} matched ${count} element(s), so \`nth: ${nth}\` does not exist` : `${label} matched no element within ${Math.round(timeoutMs / 1000)} s`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

async function describeAmbiguity(locator, count, label) {
  const shown = Math.min(count, MAX_CANDIDATES_SHOWN);
  const candidates = [];
  // Only tag, id and visible text: a field's value is never read here (it could be a password or a code).
  for (let index = 0; index < shown; index += 1) {
    const summary = await locator
      .nth(index)
      .evaluate((element) => `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""} "${(element.innerText || "").replace(/\s+/g, " ").trim().slice(0, 30)}"`)
      .catch(() => "(gone)");
    candidates.push(`${index}: ${summary}`);
  }
  return `${label} matched ${count} elements; narrow it with \`within\`, a more specific name, or \`nth\` (0-based). Candidates: ${candidates.join(", ")}${count > shown ? ", ..." : ""}`;
}

/**
 * Runs a Playwright write action and turns its failures into errors that say the outcome is unknown.
 *
 * @param description - What was attempted, e.g. "Clicking the element" (string)
 * @param timeoutMs - The action's timeout (number)
 * @param act - `async () => void` (function)
 * @returns Nothing
 * @throws PluginError - `permission_denied`/`invalid_input` pass through; the rest become non-retryable timeout or browser_error
 */
export async function performWrite(description, timeoutMs, act) {
  try {
    await act();
  } catch (writeError) {
    if (writeError instanceof PluginError) throw writeError;
    const message = String(writeError?.message ?? writeError);
    if (/strict mode violation/i.test(message)) throw ambiguousTarget(`${description} failed: the target matched more than one element; narrow it`);
    if (writeError?.name === "TimeoutError" || /Timeout \d+ms exceeded/i.test(message)) {
      throw uncertainWrite(`${description} did not finish within ${Math.round(timeoutMs / 1000)} s (the element may be hidden, disabled, covered or still moving)`, "timeout");
    }
    if (/not an? (input|textarea|select)|not editable|Element is not|cannot be filled|is not a checkbox/i.test(message)) {
      throw invalidInput(`${description} is not possible on this element: ${message.split("\n")[0]}`);
    }
    throw uncertainWrite(`${description} failed: ${message.split("\n")[0]}`);
  }
}

/**
 * Refuses file inputs: the plugin has no upload.
 *
 * @param locator - Locator for one element (object)
 * @returns Nothing
 * @throws PluginError kind `permission_denied` - The element is `input[type=file]`
 */
export async function refuseFileInput(locator) {
  const isFileInput = await locator.evaluate((element) => element.matches("input[type=file]")).catch(() => false);
  if (isFileInput) throw permissionDenied("File inputs are not supported: browser-automation never uploads files");
}

/**
 * Refuses password fields: this plugin never types a password, whatever a workflow says. Logging in is done by a
 * person in a visible browser.
 *
 * @param locator - Locator for one element (object)
 * @returns Nothing
 * @throws PluginError kind `permission_denied` - The element is `input[type=password]`
 */
export async function refusePasswordField(locator) {
  const isPassword = await locator.evaluate((element) => element.matches("input[type=password]")).catch(() => false);
  if (isPassword) throw permissionDenied("Password fields are never filled by browser-automation: log in yourself in a visible browser");
}

/**
 * Runs a read against the page and maps Playwright timeouts to the `timeout` kind.
 *
 * @param description - What is being read (string)
 * @param timeoutMs - Limit used in the message (number)
 * @param read - `async () => value` (function)
 * @returns The read's value (Promise)
 */
export async function performRead(description, timeoutMs, read) {
  try {
    return await read();
  } catch (readError) {
    if (readError instanceof PluginError) throw readError;
    const message = String(readError?.message ?? readError);
    if (/strict mode violation/i.test(message)) throw ambiguousTarget(`${description} failed: the target matched more than one element; narrow it`);
    if (readError?.name === "TimeoutError" || /Timeout \d+ms exceeded/i.test(message)) throw timeoutError(`${description} did not finish within ${Math.round(timeoutMs / 1000)} s`);
    throw readError;
  }
}

