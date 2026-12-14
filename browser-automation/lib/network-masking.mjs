/**
 * Masking for the request summaries `network_log` returns. Same policy as the rest of the plugin (a sensitive name hides
 * its value as `[disembunyikan]`), widened for what travels in URLs: keys, codes, e-mail addresses, sessions.
 *
 * Nothing here ever sees a header or a cookie: the recorder never reads them.
 */
import { MASKED_VALUE, SENSITIVE_PATTERN_SOURCE } from "./page-scripts.mjs";

export { MASKED_VALUE };
export const MAX_VALUE_CHARS = 200;
const MAX_URL_CHARS = 600;
const MAX_QUERY_PARAMS = 40;

// The page-field pattern (password, token, otp, card, ...) plus what shows up in URLs: key, code, mail, session, auth, signature.
const SENSITIVE_NAME = new RegExp(`${SENSITIVE_PATTERN_SOURCE}|key|code|mail|sess|auth|signature|(^|[^a-z])(sig|sid)([^a-z]|$)|credential|jwt|bearer|cookie|phone`, "i");
const EMAIL_VALUE = /[^\s@/:]+@[^\s@/:]+\.[a-z]{2,}/i;
const JWT_VALUE = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
// A long run of URL-safe characters without a space is an opaque token (a session, an API key), not a word.
const OPAQUE_VALUE = /^[A-Za-z0-9_\-+/=.]{32,}$/;
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_SEGMENT = /^[A-Za-z0-9_-]{32,}$/;

/** Tells whether a parameter or field name looks like it carries a secret. */
export function isSensitiveName(name) {
  return SENSITIVE_NAME.test(String(name));
}

/**
 * Masks one value: by its name, or by what the value itself looks like (an e-mail address, a JWT, a long opaque token).
 *
 * @param name - Parameter name (string)
 * @param value - Parameter value (string)
 * @returns The value cut at 200 characters, or `[disembunyikan]` (string)
 */
export function maskValue(name, value) {
  const text = String(value ?? "");
  if (text === "") return "";
  if (isSensitiveName(name) || EMAIL_VALUE.test(text) || JWT_VALUE.test(text) || (OPAQUE_VALUE.test(text) && !UUID_VALUE.test(text))) return MASKED_VALUE;
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS - 1)}…` : text;
}

/**
 * Drops the query string and the fragment from a URL (`dl`, `dr` of Google Analytics: they can hold anything).
 *
 * @param value - URL text (string)
 * @returns `origin + path`, or the text cut at 200 characters when it is not a URL (string)
 */
export function stripQuery(value) {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${maskPath(parsed.pathname)}`.slice(0, MAX_URL_CHARS);
  } catch {
    return String(value).split(/[?#]/)[0].slice(0, MAX_VALUE_CHARS);
  }
}

// The marker stays readable; every other value is encoded again, so the URL stays one URL.
function encodeMasked(value) {
  return value === MASKED_VALUE ? value : encodeURIComponent(value);
}

function maskPath(pathname) {
  return pathname
    .split("/")
    .map((segment) => ((OPAQUE_SEGMENT.test(segment) && !UUID_VALUE.test(segment)) || EMAIL_VALUE.test(decodeSegment(segment)) ? MASKED_VALUE : segment))
    .join("/");
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Describes a request URL without its secrets: no fragment, no user:password, masked query values, masked path tokens.
 *
 * @param rawUrl - The request URL (string)
 * @returns `{url, host, path}`, or null when it is not an http(s) URL (object | null)
 *
 * @example
 * describeUrl("https://x.example/a?token=abc&page=2#top");
 * // { url: "https://x.example/a?token=[disembunyikan]&page=2", host: "x.example", path: "/a" }
 */
export function describeUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const path = maskPath(parsed.pathname);
  const pairs = [...parsed.searchParams].slice(0, MAX_QUERY_PARAMS).map(([name, value]) => `${encodeURIComponent(name)}=${encodeMasked(maskValue(name, value))}`);
  const more = [...parsed.searchParams].length > MAX_QUERY_PARAMS ? "&…" : "";
  const query = pairs.length === 0 ? "" : `?${pairs.join("&")}${more}`;
  const url = `${parsed.protocol}//${parsed.host}${path}${query}`;
  return { url: url.length > MAX_URL_CHARS ? `${url.slice(0, MAX_URL_CHARS - 1)}…` : url, host: parsed.hostname.toLowerCase(), path };
}
