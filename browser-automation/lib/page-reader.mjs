/**
 * Runs the plugin's fixed in-page scripts (page-scripts.mjs) in a fresh ISOLATED WORLD of the main frame through a
 * CDP session: the DOM is shared, but the page's replacements of built-ins (`Math.max`, `String.prototype.slice`,
 * `getComputedStyle`, ...) are not, so a page cannot bend a reader. Every read is bounded in time.
 */
import { browserError, timeoutError } from "./errors.mjs";

export const READ_TIMEOUT_MS = 8000;
const ISOLATED_WORLD_NAME = "graphrt-browser-automation-reader";

/**
 * Evaluates a fixed page function with one JSON argument in an isolated world.
 *
 * @param page - Playwright Page (object)
 * @param pageFunction - A self-contained function from page-scripts.mjs (function)
 * @param argument - JSON-serialisable argument (unknown)
 * @param options - `{timeoutMs}` (object, optional)
 * @returns The function's return value, as JSON (Promise<unknown>)
 * @throws PluginError kind `timeout` - The page did not answer within `timeoutMs`
 * @throws PluginError kind `browser_error` - The function threw inside the page
 */
export async function evaluateInIsolatedWorld(page, pageFunction, argument, { timeoutMs = READ_TIMEOUT_MS } = {}) {
  const session = await page.context().newCDPSession(page);
  let timeoutHandle;
  const deadline = new Promise((resolve, reject) => {
    timeoutHandle = setTimeout(() => reject(timeoutError(`Reading the page took longer than ${timeoutMs / 1000} s; the page may be busy`)), timeoutMs);
  });
  try {
    return await Promise.race([evaluateWithSession(session, pageFunction, argument, timeoutMs), deadline]);
  } finally {
    clearTimeout(timeoutHandle);
    session.detach().catch(() => {});
  }
}

async function evaluateWithSession(session, pageFunction, argument, timeoutMs) {
  const { frameTree } = await session.send("Page.getFrameTree");
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: ISOLATED_WORLD_NAME,
    grantUniveralAccess: false,
  });
  const evaluation = await session.send("Runtime.evaluate", {
    expression: `(${pageFunction.toString()})(\n${argument === undefined ? "" : JSON.stringify(argument)}\n)`,
    contextId: executionContextId,
    returnByValue: true,
    awaitPromise: false,
    timeout: timeoutMs,
  });
  if (evaluation.exceptionDetails) {
    const details = evaluation.exceptionDetails;
    const description = String(details.exception?.description ?? details.text ?? "the page function threw");
    if (/terminated/i.test(description)) throw timeoutError(`Reading the page took longer than ${timeoutMs / 1000} s; the page is too large or busy`);
    throw browserError("read page", description);
  }
  return evaluation.result?.value;
}
