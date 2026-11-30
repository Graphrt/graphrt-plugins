/**
 * The one HTTP helper the direct social publishers use (YouTube, TikTok, Instagram and their OAuth endpoints).
 *
 * It sends one request with a timeout and the caller's cancel signal, reads the body (JSON when it parses), and
 * never retries: each publisher decides what is safe to repeat, because an upload or a publish call that failed
 * after it left may still have posted. Tokens and client secrets are redacted from every message it builds, and
 * request URLs never appear in messages (they can hold upload session ids).
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const DEFAULT_TIMEOUT_MS = 30000;
const STATUS_KINDS = Object.freeze({ 400: "invalid_input", 401: "auth_error", 403: "permission_denied", 404: "not_found", 409: "invalid_input", 413: "invalid_input", 422: "invalid_input", 429: "rate_limited" });

/**
 * Sends one request.
 *
 * @param options - `{fetchImpl, url, method, headers, body, signal, timeoutMs, secrets, service, redirect}`; `service`
 *   names the API in messages ("YouTube"), `secrets` are strings to redact, `redirect` is fetch's redirect mode:
 *   "error" (default) refuses every 3xx answer, "manual" hands it back, e.g. YouTube's 308 Resume Incomplete (object)
 * @returns `{status, ok, headers, text, json}`; json is null when the body is not JSON (Promise<object>)
 * @throws PluginError kind `cancelled` - When the caller's signal fired
 * @throws PluginError kind `network_error` (retryable) - When no answer came (including the timeout)
 */
export async function sendHttp({ fetchImpl, url, method = "GET", headers = {}, body, signal, timeoutMs = DEFAULT_TIMEOUT_MS, secrets = [], service, redirect = "error" }) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let response;
  let text;
  try {
    response = await fetchImpl(url, { method, headers, body, redirect, signal: combinedSignal });
    text = await response.text();
  } catch (fetchError) {
    if (signal?.aborted) throw new PluginError(`The ${service} request was cancelled`, { kind: "cancelled" });
    const reason = timeoutSignal.aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : String(fetchError?.cause?.code ?? fetchError?.cause?.message ?? fetchError?.message ?? fetchError);
    throw new PluginError(redactSecrets(`${service} could not be reached: ${reason}`, secrets), { kind: "network_error", retryable: true });
  }
  return { status: response.status, ok: response.ok, headers: response.headers, text, json: parseJson(text) };
}

/**
 * Builds the error for a refused or failed answer.
 *
 * @param options - `{service, status, detail, secrets, kind, retryable, retryAfterMs}`; kind defaults from the status (object)
 * @returns PluginError
 */
export function httpError({ service, status, detail, secrets = [], kind, retryable, retryAfterMs }) {
  const resolvedKind = kind ?? kindForStatus(status);
  const text = detail ? `${service} answered ${status}: ${String(detail).slice(0, 500)}` : `${service} answered ${status}`;
  const isRetryable = retryable ?? (resolvedKind === "rate_limited" || status >= 500);
  return new PluginError(redactSecrets(text, secrets), { kind: resolvedKind, retryable: isRetryable, ...(retryAfterMs ? { retryAfterMs } : {}) });
}

/**
 * The error kind for an HTTP status.
 *
 * @param status - HTTP status (number)
 * @returns Kind (string)
 */
export function kindForStatus(status) {
  return STATUS_KINDS[status] ?? "api_error";
}

/**
 * Removes secrets (4 characters or longer) from a text.
 *
 * @param text - Text (string)
 * @param secrets - Values to remove (string[])
 * @returns Redacted text (string)
 */
export function redactSecrets(text, secrets) {
  return secrets
    .filter((secret) => typeof secret === "string" && secret.length >= 4)
    .reduce((redacted, secret) => redacted.split(secret).join("[redacted]"), String(text));
}

/**
 * Checks that a URL an API handed back (an upload session) is https on one of the expected hosts.
 *
 * @param rawUrl - The URL (string)
 * @param hostSuffixes - Allowed hosts: exact names, or ".example.com" for subdomains (string[])
 * @param what - What the URL is for, for the message (string)
 * @returns The parsed URL (URL)
 * @throws PluginError kind `api_error` - When it is not
 */
export function assertHttpsHost(rawUrl, hostSuffixes, what) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PluginError(`The ${what} is not a URL`, { kind: "api_error" });
  }
  const host = parsed.hostname.toLowerCase();
  const isAllowed = hostSuffixes.some((suffix) => (suffix.startsWith(".") ? host.endsWith(suffix) && host.length > suffix.length : host === suffix));
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !isAllowed) {
    throw new PluginError(`Refusing the ${what} on ${parsed.protocol}//${host}: not one of ${hostSuffixes.join(", ")}`, { kind: "api_error" });
  }
  return parsed;
}

/**
 * Milliseconds from a Retry-After header (seconds or an HTTP date), capped.
 *
 * @param headers - Response headers (Headers)
 * @param maxMs - Cap (number)
 * @returns Milliseconds, or 0 (number)
 */
export function retryAfterMs(headers, maxMs = 60000) {
  const value = headers?.get?.("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.min(milliseconds, maxMs) : 0;
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
