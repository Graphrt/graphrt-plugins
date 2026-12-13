/**
 * PluginError builders for the error kinds this plugin reports.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

/**
 * Builds an `invalid_input` error (bad URL, scheme, selector or option).
 *
 * @param message - What is wrong with the arguments (string)
 * @returns PluginError kind `invalid_input`
 */
export function invalidInput(message) {
  return new PluginError(message, { kind: "invalid_input" });
}

/**
 * Builds a `permission_denied` error: an internal host, or a robots.txt disallow.
 *
 * @param message - What was refused and why (string)
 * @returns PluginError kind `permission_denied`
 */
export function permissionDenied(message) {
  return new PluginError(message, { kind: "permission_denied" });
}

/**
 * Builds a `not_found` error (host name that does not resolve).
 *
 * @param message - What was not found (string)
 * @returns PluginError kind `not_found`
 */
export function notFound(message) {
  return new PluginError(message, { kind: "not_found" });
}

/**
 * Builds a retryable `network_error` (connection refused, reset, TLS failure).
 *
 * @param message - What failed (string)
 * @returns PluginError kind `network_error`
 */
export function networkError(message) {
  return new PluginError(message, { kind: "network_error", retryable: true });
}

/**
 * Builds a retryable `timeout` error.
 *
 * @param message - What timed out (string)
 * @returns PluginError kind `timeout`
 */
export function timeoutError(message) {
  return new PluginError(message, { kind: "timeout", retryable: true });
}

/**
 * Builds a `browser_error` naming the step that failed.
 *
 * @param stepName - Human name of the step, e.g. "read page" (string)
 * @param cause - Underlying error or message (Error | string)
 * @returns PluginError kind `browser_error`
 */
export function browserError(stepName, cause) {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new PluginError(`Browser step \`${stepName}\` failed: ${detail.split("\n")[0]}`, { kind: "browser_error" });
}

/**
 * Builds a `browser_error` for a folder the plugin cannot write to, saying what to check (permissions, or the folder grant
 * of graphrt's plugin sandbox). The system's own message is not passed on: it can quote the file name.
 *
 * @param what - What was being saved, e.g. "save a screenshot" (string)
 * @param directory - The folder (string)
 * @param cause - The error from the file system (Error)
 * @param grantName - The variable that grants this folder to the sandbox (string)
 * @returns PluginError kind `browser_error`
 */
export function folderWriteFailure(what, directory, cause, grantName) {
  const reason = { EACCES: "permission denied", EPERM: "permission denied", EROFS: "the folder is read-only", ENOSPC: "the disk is full", ENOENT: "the folder cannot be created", EDQUOT: "the quota is used up" }[cause?.code] ?? "the file system refused";
  const hint = cause?.code === "EACCES" || cause?.code === "EPERM" ? ` Check the folder's permissions; under graphrt's plugin sandbox the folder must be granted by setting ${grantName}.` : "";
  return new PluginError(`Could not ${what} in ${directory}: ${reason}.${hint}`, { kind: "browser_error" });
}

/**
 * Builds the `cancelled` error used when the host cancels an operation.
 *
 * @returns PluginError kind `cancelled`
 */
export function cancelled() {
  return new PluginError("Browser automation operation cancelled", { kind: "cancelled" });
}

/**
 * Builds the `setup_required` error for a missing Playwright install or Chromium download.
 *
 * @returns PluginError kind `setup_required`
 */
export function setupRequired() {
  return new PluginError(
    "Playwright or its Chromium is not installed. Installing the plugin from the graphrt catalog downloads Chromium for you (about 150 MB), so that download probably failed or was skipped: run `npx playwright install chromium` in the browser-automation plugin directory (from a source checkout run `npm install` first), then try again.",
    { kind: "setup_required" },
  );
}

/**
 * Classifies a Chromium launch failure.
 *
 * @param launchError - Error from `chromium.launch` or the playwright import (Error)
 * @param options - `{headed}`: true for a visible login window (object, optional)
 * @returns PluginError kind `setup_required` or `browser_error`
 */
export function classifyLaunchError(launchError, { headed = false } = {}) {
  const message = String(launchError?.message ?? launchError);
  if (/Executable doesn't exist|Cannot find (module|package) 'playwright'|ERR_MODULE_NOT_FOUND|playwright install/i.test(message)) {
    return setupRequired();
  }
  if (headed && /Missing X server|\$DISPLAY|no display|headed browser/i.test(message)) {
    return new PluginError("A login window needs a screen, and the machine the plugin runs on has no display. Run `login` in a desktop session of that machine.", { kind: "browser_error" });
  }
  return new PluginError(`Failed to start the browser: ${message.split("\n")[0]}`, { kind: "browser_error" });
}

/**
 * Re-throws plugin errors and wraps anything else as `browser_error` for the step.
 *
 * @param stepName - Human name of the step (string)
 * @param stepAction - Async work for the step (() => Promise<T>)
 * @returns Result of `stepAction` (Promise<T>)
 * @throws PluginError - Unchanged plugin errors, or kind `browser_error`
 */
export async function runStep(stepName, stepAction) {
  try {
    return await stepAction();
  } catch (stepError) {
    if (stepError instanceof PluginError) throw stepError;
    throw browserError(stepName, stepError);
  }
}

/**
 * Builds a `not_found` error for an element no target matched. Same kind as an unresolved host.
 *
 * @param message - What was not found (string)
 * @returns PluginError kind `not_found`
 */
export function elementNotFound(message) {
  return new PluginError(message, { kind: "not_found" });
}

/**
 * Builds an `ambiguous_target` error: the target matched several elements and no `nth` was given.
 *
 * @param message - What matched and how to narrow it (string)
 * @returns PluginError kind `ambiguous_target`
 */
export function ambiguousTarget(message) {
  return new PluginError(message, { kind: "ambiguous_target" });
}

/**
 * Builds a `stale_ref` error: the element behind a snapshot ref changed or disappeared.
 *
 * @param message - Why the ref is stale (string)
 * @returns PluginError kind `stale_ref`
 */
export function staleRef(message) {
  return new PluginError(`${message} Call \`snapshot\` again.`, { kind: "stale_ref" });
}

/**
 * Builds a `session_lost` error: the session is closed, idle-expired, over its time limit or unknown.
 *
 * @param message - Why the session is gone (string)
 * @returns PluginError kind `session_lost`
 */
export function sessionLost(message) {
  return new PluginError(`${message} Start again from \`open\`; sessions are never restored silently.`, { kind: "session_lost" });
}

/**
 * Builds a `limit_reached` error naming the limit that was hit.
 *
 * @param message - Which limit and which setting changes it (string)
 * @returns PluginError kind `limit_reached`
 */
export function limitReached(message) {
  return new PluginError(message, { kind: "limit_reached" });
}

/**
 * Builds a `challenge_detected` error: a CAPTCHA or bot challenge. The plugin never solves or hides from these.
 *
 * @param message - What was detected (string)
 * @returns PluginError kind `challenge_detected`
 */
export function challengeDetected(message) {
  return new PluginError(
    `${message} The plugin does not solve or avoid bot challenges: finish it yourself in a visible browser, or stop automating this site.`,
    { kind: "challenge_detected" },
  );
}

/**
 * Builds a `rate_limited` error: the site answered 429. The session is closed.
 *
 * @param message - What the site said, including Retry-After when present (string)
 * @returns PluginError kind `rate_limited`
 */
export function rateLimited(message) {
  return new PluginError(message, { kind: "rate_limited", retryable: false });
}

/**
 * Builds the error for a write action whose outcome is unknown. Never retryable, and the message says
 * how to check, as the repo's unsafe-write convention requires.
 *
 * @param message - What failed (string)
 * @param kind - Error kind: `timeout` or `browser_error` (string, default `browser_error`)
 * @returns PluginError that is never retryable
 */
export function uncertainWrite(message, kind = "browser_error") {
  return new PluginError(`${message}. The outcome is unknown. To check: take a \`snapshot\` or \`screenshot\` to see whether the action happened before doing it again.`, {
    kind,
    retryable: false,
  });
}

/**
 * Builds a `session_expired` error: a saved login no longer works (the site sent the page to its login form).
 *
 * @param profile - Profile name (string)
 * @returns PluginError kind `session_expired`; never retryable, because only a person can log in again
 */
export function sessionExpired(profile) {
  return new PluginError(
    `The saved login of profile "${profile}" no longer works: the site shows its login page. Run the \`login\` operation again for this profile. The plugin never logs in with a password by itself.`,
    { kind: "session_expired", retryable: false },
  );
}

/**
 * Builds a `setup_required` error for the profile settings (the encryption key is missing or malformed).
 *
 * @param message - What is missing and how to set it up; never contains the key itself (string)
 * @returns PluginError kind `setup_required`
 */
export function profileSetupRequired(message) {
  return new PluginError(message, { kind: "setup_required" });
}
