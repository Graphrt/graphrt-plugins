/**
 * The network summary of one session (`open` with `capture_network`): method, URL (secrets masked), resource type,
 * status, timing and frame of the requests to the hosts the caller listed, in a bounded buffer. Nothing else is kept:
 * no response body, no header, no cookie, no request body (a Google Analytics body is parsed into events and dropped).
 *
 * The recorder works from Playwright's network events and from the guards' refusals, outside the page: a page cannot
 * see it, switch it off or change what it says. It never lets a request through or stops one; a request the plugin's
 * own guards refuse is recorded as `blocked` with the guard's reason, so an owner can see why an event never left.
 *
 * Host lists use the allowlist grammar (exact host, or `*.example.com` for subdomains only).
 */
import { hasAllowedDomains, isHostAllowed, parseAllowedDomains } from "./allowlist.mjs";
import { invalidInput } from "./errors.mjs";
import { isGa4CollectPath, parseGa4Collect } from "./ga4-parser.mjs";
import { describeUrl, stripQuery } from "./network-masking.mjs";
import { withoutHostRawKeys } from "./target.mjs";

export const MAX_BUFFERED_ENTRIES = 500;
export const MAX_CAPTURE_HOSTS = 10;
const MAX_REASON_CHARS = 200;
const MAX_REFUSED_HOSTS = 100;
const GUARD_REFUSAL = "refused by the plugin (request cap, public-host rule or robots.txt)";
const MAX_EVENTS_PER_READ = 500;

/**
 * Validates the `capture_network` argument of `open`.
 *
 * @param raw - `{hosts: ["*.google-analytics.com", ...]}` (a comma separated string also works for `hosts`) (unknown)
 * @returns `{hosts, allowlist}`, or null when capture is not asked for (object | null)
 * @throws PluginError kind `invalid_input` - Not an object, no hosts, too many, or a host that is `*` or a bare top-level domain
 */
export function parseCaptureNetwork(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === false) return null;
  const options = withoutHostRawKeys(raw);
  if (typeof options !== "object" || Array.isArray(options)) throw invalidInput("`capture_network` must be an object such as {\"hosts\": [\"*.google-analytics.com\"]}");
  for (const key of Object.keys(options)) if (key !== "hosts") throw invalidInput(`\`capture_network.${key}\` is not a known key; the only key is \`hosts\``);
  const hosts = normalizeHostList(options.hosts, "capture_network.hosts");
  if (hosts.length === 0) throw invalidInput("`capture_network.hosts` must list at least one host, e.g. \"*.google-analytics.com\"");
  if (hosts.length > MAX_CAPTURE_HOSTS) throw invalidInput(`\`capture_network.hosts\` may list at most ${MAX_CAPTURE_HOSTS} hosts`);
  return { hosts, allowlist: parseAllowlist(hosts, "capture_network.hosts") };
}

/**
 * Validates the `host` filter of `network_log`: one entry, and inside what `open` agreed to record.
 *
 * @param rawHost - Exact host or `*.example.com` (unknown)
 * @param capture - From parseCaptureNetwork (object)
 * @returns The filter as an allowlist, or null when no filter is given (object | null)
 * @throws PluginError kind `invalid_input` - Malformed, or not covered by the hosts listed at `open`
 */
export function parseHostFilter(rawHost, capture) {
  if (rawHost === undefined || rawHost === null || rawHost === "") return null;
  const hosts = normalizeHostList(rawHost, "host");
  if (hosts.length !== 1) throw invalidInput("`host` must be one host: an exact name or *.example.com");
  const filter = parseAllowlist(hosts, "host");
  const covered = filter.exact.every((host) => isHostAllowed(capture.allowlist, host)) && filter.wildcardSuffixes.every((suffix) => capture.allowlist.wildcardSuffixes.some((own) => suffix === own || suffix.endsWith(`.${own}`)));
  if (!covered) throw invalidInput(`\`host\` ${JSON.stringify(hosts[0])} is outside the hosts this session records (${capture.hosts.join(", ")}); \`open\` decides what is recorded`);
  return filter;
}

function normalizeHostList(value, label) {
  if (typeof value === "string") return value.split(/[\s,]+/).filter(Boolean);
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value.map((entry) => entry.trim()).filter(Boolean);
  throw invalidInput(`\`${label}\` must be a list of host names`);
}

function parseAllowlist(hosts, label) {
  try {
    const parsed = parseAllowedDomains(hosts.join(","));
    if (!hasAllowedDomains(parsed)) throw invalidInput(`\`${label}\` is empty`);
    return parsed;
  } catch (listError) {
    throw invalidInput(String(listError.message).replace(/^BROWSER_AUTOMATION_ALLOWED_DOMAINS:/, `\`${label}\`:`));
  }
}

/**
 * Creates the recorder of one session.
 *
 * @param options - `{capture, maxEntries, now}`: from parseCaptureNetwork; buffer size; clock (object)
 * @returns `{hosts, allowlist, attach(context), noteRefusal(host, reason), noteBlocked(request, {url, reason}), read(query), inFlight()}` (object)
 */
export function createNetworkRecorder({ capture, maxEntries = MAX_BUFFERED_ENTRIES, now = Date.now }) {
  const buffer = [];
  const known = new WeakMap();
  const inFlight = new Set();
  const refusals = new Map();
  let lastSeq = 0;

  const startEntry = (request, rawUrl) => {
    const described = describeUrl(rawUrl);
    if (!described || !isHostAllowed(capture.allowlist, described.host)) return null;
    const entry = { started: now(), method: request.method(), ...described, resource_type: safeCall(() => request.resourceType(), "other"), frame: describeFrame(request) };
    if (isGa4CollectPath(described.path)) {
      const ga4 = parseGa4Collect({ url: rawUrl, postData: safeCall(() => request.postData(), null) });
      if (ga4) {
        entry.url = stripQuery(rawUrl);
        entry.ga4 = ga4;
      }
    }
    inFlight.add(entry);
    // A request that never ends (the page went away) must not pile up.
    if (inFlight.size > maxEntries) inFlight.delete(inFlight.values().next().value);
    return entry;
  };
  const entryFor = (request) => {
    if (known.has(request)) return known.get(request);
    const entry = startEntry(request, request.url());
    known.set(request, entry);
    return entry;
  };
  const finish = (entry, result) => {
    if (!entry || entry.seq !== undefined) return;
    inFlight.delete(entry);
    lastSeq += 1;
    Object.assign(entry, { seq: lastSeq, duration_ms: Math.max(0, now() - entry.started), ...result });
    buffer.push(entry);
    if (buffer.length > maxEntries) buffer.shift();
  };

  return {
    hosts: capture.hosts,
    allowlist: capture.allowlist,
    /** Starts listening on a browser context (every page of it). */
    attach(context) {
      context.on("request", (request) => void entryFor(request));
      context.on("response", (response) => {
        const entry = entryFor(response.request());
        if (entry && entry.seq === undefined) entry.status = response.status();
      });
      context.on("requestfinished", (request) => finish(entryFor(request), { outcome: "completed" }));
      context.on("requestfailed", (request) => {
        const entry = entryFor(request);
        const errorText = cleanReason(safeCall(() => request.failure()?.errorText, "failed"));
        // The plugin's guards abort what they refuse with this error; the reason is the guard's, not the browser's.
        if (entry && errorText.includes("ERR_BLOCKED_BY_CLIENT")) finish(entry, { outcome: "blocked", reason: refusals.get(entry.host) ?? GUARD_REFUSAL });
        else finish(entry, { outcome: "failed", reason: errorText });
      });
    },
    /** The request guard refused a host (public-host rule); remembered per host for the abort that follows. */
    noteRefusal(host, reason) {
      refusals.set(String(host).toLowerCase(), cleanReason(reason));
      if (refusals.size > MAX_REFUSED_HOSTS) refusals.delete(refusals.keys().next().value);
    },
    /** Called by the plugin's own routes when they refuse a request; `url` is what was refused (a redirect hop differs from the request). */
    noteBlocked(request, { url, reason }) {
      try {
        const entry = url === request.url() ? entryFor(request) : startEntry(request, url);
        finish(entry, { outcome: "blocked", reason: cleanReason(reason) });
      } catch {
        // Recording must never get in the way of a refusal.
      }
    },
    inFlight: () => inFlight.size,
    /**
     * Reads the buffer, oldest first.
     *
     * @param query - `{cursor, since, hostFilter, pathMatches, max}` (object)
     * @returns `{entries, events, events_truncated, matched, truncated, lost, nextCursor, cursor}`; `lost` counts entries that left the buffer after `cursor` (object)
     */
    read({ cursor = 0, since = null, hostFilter = null, pathMatches = null, max }) {
      const oldest = buffer.length > 0 ? buffer[0].seq : lastSeq + 1;
      const lost = Math.max(0, oldest - 1 - cursor);
      const matching = buffer.filter((entry) => entry.seq > cursor && (since === null || entry.started >= since) && (hostFilter === null || isHostAllowed(hostFilter, entry.host)) && (pathMatches === null || pathMatches(entry.path)));
      const shown = matching.slice(0, max);
      const truncated = matching.length > shown.length;
      const events = flattenEvents(shown);
      return {
        entries: shown.map(publicEntry),
        events: events.slice(0, MAX_EVENTS_PER_READ),
        events_truncated: events.length > MAX_EVENTS_PER_READ,
        matched: matching.length,
        truncated,
        lost,
        nextCursor: truncated ? String(shown[shown.length - 1].seq) : null,
        cursor: String(lastSeq),
      };
    },
  };
}

function publicEntry(entry) {
  const { ga4 } = entry;
  const result = { seq: entry.seq, at: new Date(entry.started).toISOString(), method: entry.method, url: entry.url, host: entry.host, path: entry.path, resource_type: entry.resource_type, outcome: entry.outcome, status: entry.status ?? null, duration_ms: entry.duration_ms, frame: entry.frame };
  if (entry.reason) result.reason = entry.reason;
  if (ga4) {
    const { events, ...summary } = ga4;
    result.ga4 = { ...summary, event_names: events.map((event) => event.name) };
  }
  return result;
}

// One row per Google Analytics event, with what a person checks first: did the request leave, and what did the site answer.
function flattenEvents(entries) {
  return entries.flatMap((entry) => (entry.ga4 ? entry.ga4.events.map((event) => ({ name: event.name, measurement_id: entry.ga4.measurement_id, seq: entry.seq, outcome: entry.outcome, status: entry.status ?? null, ...(entry.reason ? { reason: entry.reason } : {}), params: event.params, user_properties: event.user_properties, ...(event.item_count ? { item_count: event.item_count } : {}), ...(event.engagement_time_ms === undefined ? {} : { engagement_time_ms: event.engagement_time_ms }) })) : []));
}

function describeFrame(request) {
  try {
    const frame = request.frame();
    return frame.parentFrame() ? stripQuery(frame.url()) || "subframe" : "main";
  } catch {
    return "main";
  }
}

function cleanReason(reason) {
  return String(reason ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_REASON_CHARS);
}

function safeCall(read, fallback) {
  try {
    return read() ?? fallback;
  } catch {
    return fallback;
  }
}
