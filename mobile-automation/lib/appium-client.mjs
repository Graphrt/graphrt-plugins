/**
 * A small W3C WebDriver client for the Appium server on this machine (UiAutomator2 for Android, XCUITest for iOS).
 * Only the calls the operations need; every request has a timeout and the URL base is fixed by the settings.
 */
import { cancelled, deviceUnavailable, notFound, operationFailed, sessionExpired, setupRequired, timedOut } from "./errors.mjs";

const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const SESSION_CREATE_TIMEOUT_MS = 180000;
const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;

/**
 * Creates the client.
 *
 * @param options - `{baseUrl, fetchImpl, requestTimeoutMs}`; the last two are test overrides (object)
 * @returns Client (object)
 */
export function createAppiumClient({ baseUrl, fetchImpl = globalThis.fetch, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
  async function request(method, path, body, { timeoutMs = requestTimeoutMs, signal } = {}) {
    if (signal?.aborted) throw cancelled("The Appium request");
    const timeoutController = new AbortController();
    let hasTimedOut = false;
    const timer = setTimeout(() => {
      hasTimedOut = true;
      timeoutController.abort();
    }, timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
    let response;
    let text;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json; charset=utf-8" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: combined,
        redirect: "error",
      });
      text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
    } catch (fetchError) {
      if (signal?.aborted) throw cancelled("The Appium request");
      if (hasTimedOut) throw timedOut(`Appium ${method} ${path.replace(/\/session\/[^/]+/, "/session/…")}`, timeoutMs);
      throw setupRequired(`The Appium server at ${baseUrl} cannot be reached (${fetchError.cause?.code ?? fetchError.message}). Start it with \`appium\`, or set MOBILE_AUTOMATION_APPIUM_AUTOSTART=1 and let the plugin start it.`);
    } finally {
      clearTimeout(timer);
    }
    let parsed = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!response.ok) throw mapWebDriverError(response.status, parsed);
    return parsed?.value ?? null;
  }

  return {
    /** @returns Server status `{ready, build}` (Promise<object>) */
    status: (options) => request("GET", "/status", undefined, { timeoutMs: Math.min(5000, requestTimeoutMs), ...options }),
    /**
     * @param capabilities - W3C `alwaysMatch` capabilities (object)
     * @param options - `{signal}` (object)
     * @returns `{sessionId, capabilities}` (Promise<object>)
     */
    createSession: (capabilities, options) => request("POST", "/session", { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } }, { timeoutMs: SESSION_CREATE_TIMEOUT_MS, ...options }),
    /** @param sessionId - Appium session id (string) @returns Nothing (Promise<null>) */
    deleteSession: (sessionId, options) => request("DELETE", `/session/${encodeURIComponent(sessionId)}`, undefined, { timeoutMs: 15000, ...options }),
    /**
     * @param sessionId - Appium session id (string)
     * @param using - Locator strategy (string)
     * @param value - Locator value (string)
     * @returns Element id of the first match (Promise<string>)
     * @throws PluginError kind `not_found` - When nothing matches
     */
    async findElement(sessionId, using, value, options) {
      const element = await request("POST", `/session/${encodeURIComponent(sessionId)}/element`, { using, value }, options);
      const elementId = element?.["element-6066-11e4-a52e-4f735466cecf"] ?? element?.ELEMENT;
      if (typeof elementId !== "string") throw notFound("The element was not found");
      return elementId;
    },
    /** @returns Nothing (Promise<null>) */
    click: (sessionId, elementId, options) => request("POST", `/session/${encodeURIComponent(sessionId)}/element/${encodeURIComponent(elementId)}/click`, {}, options),
    /** @returns Nothing (Promise<null>) */
    clear: (sessionId, elementId, options) => request("POST", `/session/${encodeURIComponent(sessionId)}/element/${encodeURIComponent(elementId)}/clear`, {}, options),
    /** @param text - Text to type (string) @returns Nothing (Promise<null>) */
    type: (sessionId, elementId, text, options) => request("POST", `/session/${encodeURIComponent(sessionId)}/element/${encodeURIComponent(elementId)}/value`, { text, value: [...text] }, options),
    /** @returns `{x, y, width, height}` of the screen (Promise<object>) */
    windowRect: (sessionId, options) => request("GET", `/session/${encodeURIComponent(sessionId)}/window/rect`, undefined, options),
    /**
     * @param sessionId - Appium session id (string)
     * @param script - Command such as `mobile: swipeGesture` (string)
     * @param args - One object of arguments (object)
     * @returns The command's result (Promise<unknown>)
     */
    executeScript: (sessionId, script, args, options) => request("POST", `/session/${encodeURIComponent(sessionId)}/execute/sync`, { script, args: [args] }, options),
    /** @returns PNG as base64 text (Promise<string>) */
    screenshot: (sessionId, options) => request("GET", `/session/${encodeURIComponent(sessionId)}/screenshot`, undefined, { timeoutMs: 60000, ...options }),
  };
}

/**
 * Turns a WebDriver error response into a PluginError.
 *
 * @param status - HTTP status (number)
 * @param payload - Parsed body (object | null)
 * @returns PluginError (PluginError)
 */
export function mapWebDriverError(status, payload) {
  const code = payload?.value?.error ?? "";
  const message = String(payload?.value?.message ?? `HTTP ${status}`).split("\n")[0].slice(0, 300);
  if (code === "no such element" || code === "stale element reference") return notFound("The element was not found");
  if (code === "invalid session id" || code === "no such window") return sessionExpired(`The Appium session ended on the server: ${message}`);
  if (code === "session not created") return deviceUnavailable(`Appium could not start a session: ${message}`);
  if (code === "timeout" || code === "script timeout") return operationFailed(`Appium timed out: ${message}`);
  return operationFailed(`Appium ${code || `HTTP ${status}`}: ${message}`);
}
