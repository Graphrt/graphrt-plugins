/**
 * The owner's domain allowlist (BROWSER_AUTOMATION_ALLOWED_DOMAINS): the first and strictest gate.
 *
 * Entries are comma- or space-separated: an exact host (`tasks.example.com`) or `*.example.com`, which matches
 * subdomains only, never the apex. `*` on its own and wildcards over a bare TLD (`*.com`) are refused when the
 * list is read, so a typo cannot open the whole web. Matching is on the host name after URL parsing, so
 * internationalised names are compared in their punycode form: a look-alike character never equals the ASCII one.
 */
import { normalizeHostname } from "./address-policy.mjs";
import { invalidInput, permissionDenied } from "./errors.mjs";

export const ALLOWED_DOMAINS_ENV = "BROWSER_AUTOMATION_ALLOWED_DOMAINS";
const MAX_ENTRIES = 50;
const HOST_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Parses the allowlist variable.
 *
 * @param rawValue - Raw environment value, may be empty or undefined (string | undefined)
 * @returns `{exact: string[], wildcardSuffixes: string[]}`; both empty when nothing is configured (object)
 * @throws PluginError kind `invalid_input` - An entry is malformed, `*`, a TLD wildcard, or there are too many
 *
 * @example
 * parseAllowedDomains("tasks.example.com, *.corp.example");
 * // { exact: ["tasks.example.com"], wildcardSuffixes: ["corp.example"] }
 */
export function parseAllowedDomains(rawValue) {
  const entries = String(rawValue ?? "").split(/[\s,]+/).filter(Boolean);
  if (entries.length > MAX_ENTRIES) throw invalidInput(`${ALLOWED_DOMAINS_ENV} may list at most ${MAX_ENTRIES} entries`);
  const allowlist = { exact: [], wildcardSuffixes: [] };
  for (const entry of entries) {
    if (entry.startsWith("*.")) allowlist.wildcardSuffixes.push(parseSuffix(entry));
    else allowlist.exact.push(parseHost(entry, entry));
  }
  allowlist.exact = [...new Set(allowlist.exact)];
  allowlist.wildcardSuffixes = [...new Set(allowlist.wildcardSuffixes)];
  return allowlist;
}

function parseSuffix(entry) {
  const suffix = parseHost(entry.slice(2), entry);
  if (!suffix.includes(".")) throw invalidInput(`${ALLOWED_DOMAINS_ENV}: ${JSON.stringify(entry)} would allow a whole top-level domain; list a registered domain such as *.example.com`);
  return suffix;
}

function parseHost(candidate, entry) {
  if (candidate === "*" || candidate.includes("*")) throw invalidInput(`${ALLOWED_DOMAINS_ENV}: ${JSON.stringify(entry)} is not allowed; use an exact host or *.example.com`);
  if (/[/:@?#\\]/.test(candidate)) throw invalidInput(`${ALLOWED_DOMAINS_ENV}: ${JSON.stringify(entry)} must be a bare host name (no scheme, port, path or user)`);
  let hostname;
  try {
    hostname = normalizeHostname(new URL(`http://${candidate}`).hostname);
  } catch {
    throw invalidInput(`${ALLOWED_DOMAINS_ENV}: ${JSON.stringify(entry)} is not a valid host name`);
  }
  if (!hostname || (!HOST_PATTERN.test(hostname) && !/^[0-9a-f:.]+$/.test(hostname))) {
    throw invalidInput(`${ALLOWED_DOMAINS_ENV}: ${JSON.stringify(entry)} is not a valid host name`);
  }
  return hostname;
}

/**
 * Tells whether a host name is on the allowlist.
 *
 * @param allowlist - From parseAllowedDomains (object)
 * @param hostname - Host name from a parsed URL (string)
 * @returns true when the host equals an exact entry or is a subdomain of a wildcard entry (boolean)
 */
export function isHostAllowed(allowlist, hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  // A profiled session is narrowed to the domains its profile was saved for (see restrictAllowlist).
  if (allowlist.restrictedTo && !isHostAllowed(allowlist.restrictedTo, host)) return false;
  if (allowlist.exact.includes(host)) return true;
  return allowlist.wildcardSuffixes.some((suffix) => host.length > suffix.length + 1 && host.endsWith(`.${suffix}`));
}

/**
 * Tells whether the allowlist has at least one entry.
 *
 * @param allowlist - From parseAllowedDomains (object)
 * @returns true when something is configured (boolean)
 */
export function hasAllowedDomains(allowlist) {
  return allowlist.exact.length + allowlist.wildcardSuffixes.length > 0;
}

/**
 * Fails closed: refuses when nothing is configured or the host is not listed.
 *
 * @param allowlist - From parseAllowedDomains (object)
 * @param url - Absolute URL to check (string)
 * @returns Nothing
 * @throws PluginError kind `permission_denied` - Empty allowlist, or the host is not on it
 */
export function assertUrlAllowed(allowlist, url) {
  if (!hasAllowedDomains(allowlist)) {
    throw permissionDenied(`${ALLOWED_DOMAINS_ENV} is not set: browser-automation refuses every site until you list the domains it may act on, e.g. tasks.example.com or *.example.com`);
  }
  let hostname;
  try {
    hostname = new URL(url).hostname;
  } catch {
    throw permissionDenied("The URL cannot be parsed, so its host cannot be checked against the allowlist");
  }
  if (!isHostAllowed(allowlist, hostname)) {
    throw permissionDenied(`Host ${normalizeHostname(hostname)} is not in ${ALLOWED_DOMAINS_ENV}; browser-automation only acts on domains the owner lists`);
  }
}

/**
 * Narrows an allowlist to what a second allowlist also allows: a host passes only when both list it.
 *
 * Used for sessions that carry a saved login: the owner's current list AND the domains the profile was saved for.
 *
 * @param allowlist - The owner's current allowlist (object)
 * @param boundAllowlist - The profile's allowlist from login time (object)
 * @returns A new allowlist object; the inputs are not changed (object)
 */
export function restrictAllowlist(allowlist, boundAllowlist) {
  return { exact: allowlist.exact, wildcardSuffixes: allowlist.wildcardSuffixes, restrictedTo: boundAllowlist };
}

/**
 * Checks that a stored allowlist (read back from a profile file) has the expected shape.
 *
 * @param value - Parsed JSON (unknown)
 * @returns The allowlist `{exact, wildcardSuffixes}` or null when malformed (object | null)
 */
export function readStoredAllowlist(value) {
  const isHostList = (list) => Array.isArray(list) && list.length <= MAX_ENTRIES && list.every((entry) => typeof entry === "string" && (HOST_PATTERN.test(entry) || /^[0-9a-f:.]+$/.test(entry)));
  if (!value || typeof value !== "object" || !isHostList(value.exact) || !isHostList(value.wildcardSuffixes)) return null;
  return { exact: [...value.exact], wildcardSuffixes: [...value.wildcardSuffixes] };
}
