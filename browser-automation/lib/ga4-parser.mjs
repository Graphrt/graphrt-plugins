/**
 * Google Analytics 4 `/g/collect` requests as a list of events.
 *
 * A request carries common parameters in the query (`v`, `tid`, `dl`, `cid`, ...) and the events either in the query
 * (one event: `en=purchase&epn.value=12`) or, in a POST batch, in the body, one event per line, each line itself a query
 * string. Event name `en`, measurement ID `tid`, event parameters `ep.*` (text) and `epn.*` (number), user properties
 * `up.*` and `upn.*`.
 *
 * What is returned is an ALLOWLIST: the protocol fields that tell a person what was sent. Everything else (client id
 * `cid`, user id `uid`, IP `uip`, session `sid`, `_p`, consent and campaign fields, ...) is dropped, and only its NAME is
 * listed in `omitted_params`, so a changed tag shows up without a personal value leaving the plugin.
 */
import { maskValue, stripQuery } from "./network-masking.mjs";

export const MAX_EVENTS_PER_REQUEST = 100;
export const MAX_BODY_CHARS = 100000;
const MAX_PARAMS_PER_EVENT = 50;
const MAX_NAME_CHARS = 100;
const MAX_OMITTED_NAMES = 30;

// Common fields that describe the page and the tag, not the person.
const CONTEXT_KEYS = { v: "protocol_version", gtm: "gtm", ul: "language", sr: "screen", sct: "session_count", seg: "session_engaged", npa: "non_personalized_ads", gcd: "consent_state", tfd: "tag_fire_delay_ms" };
const PAGE_KEYS = { dl: "location", dr: "referrer", dt: "title" };
const EVENT_KEYS = new Set(["en", "_et", "tid"]);

/**
 * Tells whether a path is a Google Analytics 4 collect endpoint (also on a first-party or server-side tagging host).
 *
 * @param pathname - URL path (string)
 * @returns true for `/g/collect` (boolean)
 */
export function isGa4CollectPath(pathname) {
  return /(^|\/)g\/collect\/?$/.test(pathname);
}

/**
 * Parses one `/g/collect` request.
 *
 * @param request - `{url, postData}`: the absolute URL and the POST body, if any (object)
 * @returns `{measurement_id, page, context, events, event_count, omitted_params, truncated}`, or null when the URL is not a collect call (object | null)
 *
 * @example
 * parseGa4Collect({ url: "https://www.google-analytics.com/g/collect?v=2&tid=G-ABC123&cid=1.2&en=page_view&ep.page_title=Home" });
 * // events: [{ name: "page_view", params: { page_title: "Home" }, user_properties: {} }], omitted_params: ["cid"]
 */
export function parseGa4Collect({ url, postData = null }) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  if (!isGa4CollectPath(parsedUrl.pathname)) return null;
  const omitted = new Set();
  const query = parsedUrl.searchParams;
  const context = {};
  const page = {};
  for (const [name, value] of query) {
    if (name in CONTEXT_KEYS) setOwn(context, CONTEXT_KEYS[name], maskValue(name, value));
    else if (name in PAGE_KEYS) setOwn(page, PAGE_KEYS[name], name === "dt" ? maskValue(name, value) : stripQuery(value));
  }
  const lines = splitBody(postData);
  const sources = [];
  if (query.has("en")) sources.push(query);
  for (const line of lines.slice(0, MAX_EVENTS_PER_REQUEST)) sources.push(new URLSearchParams(line));
  // Common fields other than the allowlisted ones, by name only (cid, uid, uip, sid, _p, ...).
  for (const name of query.keys()) if (!isKnownCommon(name) && !isEventName(name) && !EVENT_KEYS.has(name)) omitted.add(name);
  const events = sources.slice(0, MAX_EVENTS_PER_REQUEST).map((source) => parseEvent(source, omitted));
  return {
    measurement_id: String(query.get("tid") ?? sources.map((source) => source.get("tid")).find(Boolean) ?? "").slice(0, 40) || null,
    page,
    context,
    events,
    event_count: events.length,
    omitted_params: [...omitted].slice(0, MAX_OMITTED_NAMES).map((name) => name.slice(0, 40)),
    truncated: sources.length > MAX_EVENTS_PER_REQUEST || lines.length > MAX_EVENTS_PER_REQUEST || String(postData ?? "").length > MAX_BODY_CHARS,
  };
}

function splitBody(postData) {
  if (typeof postData !== "string" || postData === "") return [];
  return postData.slice(0, MAX_BODY_CHARS).split(/\r?\n/).filter((line) => line.trim() !== "");
}

function isKnownCommon(name) {
  return name in CONTEXT_KEYS || name in PAGE_KEYS;
}

function isEventName(name) {
  return /^(ep|epn|up|upn)\./.test(name) || /^pr\d+$/.test(name);
}

function parseEvent(source, omitted) {
  const params = {};
  const userProperties = {};
  let itemCount = 0;
  let engagementMs = null;
  for (const [name, value] of source) {
    if (name === "_et") engagementMs = toNumber(value);
    else if (/^pr\d+$/.test(name)) itemCount += 1;
    else if (name.startsWith("ep.") || name.startsWith("epn.")) addParam(params, name, name.indexOf(".") + 1, name.startsWith("epn."), value);
    else if (name.startsWith("up.") || name.startsWith("upn.")) addParam(userProperties, name, name.indexOf(".") + 1, name.startsWith("upn."), value);
    else if (!EVENT_KEYS.has(name) && !isKnownCommon(name)) omitted.add(name);
  }
  return {
    name: String(source.get("en") ?? "").slice(0, MAX_NAME_CHARS),
    params,
    user_properties: userProperties,
    ...(engagementMs === null ? {} : { engagement_time_ms: engagementMs }),
    ...(itemCount > 0 ? { item_count: itemCount } : {}),
  };
}

function addParam(target, rawName, nameStart, numeric, value) {
  const name = rawName.slice(nameStart, nameStart + MAX_NAME_CHARS);
  if (name === "" || Object.keys(target).length >= MAX_PARAMS_PER_EVENT) return;
  const masked = maskValue(name, value);
  setOwn(target, name, numeric && masked === value && toNumber(value) !== null ? toNumber(value) : masked);
}

function toNumber(value) {
  const trimmed = String(value).trim();
  if (trimmed === "") return null;
  const number = Number(trimmed);
  return Number.isFinite(number) ? number : null;
}

// A page chooses these names; `__proto__` must stay a plain key.
function setOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
