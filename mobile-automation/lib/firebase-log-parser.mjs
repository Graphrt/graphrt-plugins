/**
 * Firebase Analytics (GA4 for apps) debug logging turned into events.
 *
 * Android (`adb logcat -v threadtime`, tags FA and FA-SVC):
 *   `12-16 10:00:01.123  4242  4242 V FA-SVC : Logging event: origin=app,name=select_content,params=Bundle[{item_id=SKU-1, content_type=product, firebase_event_origin(_o)=app}]`
 * Keys may carry a short alias in brackets (`firebase_screen_class(_sc)`); the alias is dropped. Event names may carry one too.
 *
 * iOS (`log stream --style ndjson`, FirebaseAnalytics with -FIRAnalyticsDebugEnabled): each JSON line has an `eventMessage` like
 *   `[FirebaseAnalytics][I-ACS023051] Logging event: origin, name, parameters: app, select_content, {\n    item_id = "SKU-1";\n    value = 12.5;\n}`
 *
 * Values stay text (a Bundle does not say whether `12` is an int or a string); long values are cut and values of
 * keys that look personal or secret are masked. Everything a log line says is untrusted data.
 */

const MAX_PARAMS = 50;
const MAX_VALUE_CHARS = 500;
const MAX_NAME_CHARS = 100;
const SENSITIVE_KEY = /(pass(word)?|secret|token|auth|e-?mail|phone|card|ssn|otp|credential|session_?id)/i;
export const MASKED_VALUE = "[masked]";

const ANDROID_LINE = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+(FA|FA-SVC)\s*:\s*(.*)$/;
const ANDROID_EVENT = /Logging event(?:\s*\([A-Z]+\))?:\s*origin=([^,]*),\s*name=([^,]+?),\s*params=(.*)$/;
const IOS_EVENT = /Logging event(?:\s*\([A-Za-z]+\))?:\s*origin,\s*name,\s*(?:parameters|params):\s*([A-Za-z0-9_-]+),\s*([A-Za-z0-9_]+)\s*(?:,\s*(\{[\s\S]*\}))?\s*$/;

/**
 * Parses one `adb logcat -v threadtime` line.
 *
 * @param line - A logcat line (string)
 * @returns `{time_text, pid, tag, event}` for a Firebase "Logging event" line, else null (object | null)
 *
 * @example
 * parseAndroidLogLine("12-16 10:00:01.123  4242  4242 V FA-SVC : Logging event: origin=app,name=add_to_cart,params=Bundle[{item_id=SKU-1, value=12.5}]");
 * // event: { name: "add_to_cart", origin: "app", params: { item_id: "SKU-1", value: "12.5" }, ... }
 */
export function parseAndroidLogLine(line) {
  const lineMatch = ANDROID_LINE.exec(line);
  if (!lineMatch) return null;
  const [, timeText, pid, , , tag, message] = lineMatch;
  const eventMatch = ANDROID_EVENT.exec(message);
  if (!eventMatch) return null;
  const [, origin, rawName, rawParams] = eventMatch;
  const name = stripAlias(rawName.trim());
  if (!isEventName(name)) return null;
  return { time_text: timeText, pid: Number(pid), tag, event: { name, origin: origin.trim(), ...parseBundle(rawParams) } };
}

/**
 * Parses the `params=Bundle[{...}]` text of a logcat line.
 *
 * @param text - Text after `params=` (string)
 * @returns `{params, truncated}` (object)
 */
export function parseBundle(text) {
  const open = text.indexOf("Bundle[{");
  const close = text.lastIndexOf("}]");
  if (open === -1 || close < open) return { params: {}, truncated: false };
  const body = text.slice(open + "Bundle[{".length, close);
  const params = {};
  let count = 0;
  for (const entry of splitTopLevel(body, ",")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    const key = stripAlias(entry.slice(0, separator).trim());
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    count += 1;
    if (count > MAX_PARAMS) return { params, truncated: true };
    setParam(params, key, entry.slice(separator + 1).trim());
  }
  return { params, truncated: false };
}

/**
 * Parses the message of one iOS log entry.
 *
 * @param message - `eventMessage` text (string)
 * @returns `{name, origin, params, truncated}` for a Firebase "Logging event" message, else null (object | null)
 */
export function parseIosEventMessage(message) {
  const eventMatch = IOS_EVENT.exec(message.trim());
  if (!eventMatch) return null;
  const [, origin, name, rawParams] = eventMatch;
  if (!isEventName(name)) return null;
  const params = {};
  let count = 0;
  for (const entry of splitTopLevel(rawParams ? rawParams.slice(1, -1) : "", ";")) {
    const separator = findOutsideQuotes(entry, "=");
    if (separator <= 0) continue;
    const key = unquote(entry.slice(0, separator).trim());
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    count += 1;
    if (count > MAX_PARAMS) return { name, origin, params, truncated: true };
    setParam(params, key, unquote(entry.slice(separator + 1).trim().replace(/\s*\n\s*/g, " ")));
  }
  return { name, origin, params, truncated: false };
}

/**
 * Parses one line of `log stream --style ndjson`; a plain text line that holds a one-line message works too.
 *
 * @param line - A line of the stream (string)
 * @returns `{time_text, pid, tag, event}` or null (object | null)
 */
export function parseIosLogLine(line) {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  let message = trimmed;
  let timeText = null;
  let pid = null;
  if (trimmed.startsWith("{")) {
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (typeof entry?.eventMessage !== "string") return null;
    message = entry.eventMessage;
    timeText = typeof entry.timestamp === "string" ? entry.timestamp : null;
    pid = Number.isInteger(entry.processID) ? entry.processID : null;
  }
  const event = parseIosEventMessage(message);
  return event ? { time_text: timeText, pid, tag: "FirebaseAnalytics", event } : null;
}

function isEventName(name) {
  return name.length > 0 && name.length <= MAX_NAME_CHARS && /^[A-Za-z][A-Za-z0-9_]*$/.test(name);
}

function setParam(params, key, rawValue) {
  const cut = rawValue.length > MAX_VALUE_CHARS ? `${rawValue.slice(0, MAX_VALUE_CHARS)}…` : rawValue;
  Object.defineProperty(params, key, { value: SENSITIVE_KEY.test(key) ? MASKED_VALUE : cut, enumerable: true, writable: true, configurable: true });
}

function stripAlias(text) {
  return text.replace(/\([^)]*\)$/, "");
}

function unquote(text) {
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return text;
}

function findOutsideQuotes(text, character) {
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const current = text[index];
    if (current === "\\") index += 1;
    else if (current === '"') inQuotes = !inQuotes;
    else if (current === character && !inQuotes) return index;
  }
  return -1;
}

/**
 * Splits at a separator that is outside quotes and brackets. For commas a split also needs the next entry to look like
 * `key=` (or `key(alias)=`), because Bundle text does not escape commas inside values.
 */
function splitTopLevel(text, separator) {
  const entries = [];
  let depth = 0;
  let inQuotes = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const current = text[index];
    if (current === "\\" && inQuotes) index += 1;
    else if (current === '"' && separator === ";") inQuotes = !inQuotes;
    else if (!inQuotes && "[{(".includes(current)) depth += 1;
    else if (!inQuotes && "]})".includes(current)) depth = Math.max(0, depth - 1);
    else if (!inQuotes && depth === 0 && current === separator && startsNewEntry(text, index, separator)) {
      entries.push(text.slice(start, index));
      start = index + 1;
    }
  }
  entries.push(text.slice(start));
  return entries.map((entry) => entry.trim()).filter(Boolean);
}

function startsNewEntry(text, index, separator) {
  if (separator !== ",") return true;
  return /^\s*[A-Za-z_][A-Za-z0-9_]*(\([^)]*\))?=/.test(text.slice(index + 1, index + 200));
}
