/**
 * graphrt adds a `<key>_raw` entry next to a templated value inside a nested object: for `{name: "{{#start.x#}}"}` the
 * plugin receives `{name: "<the value>", name_raw: "{{#start.x#}}"}`. They are the host's own bookkeeping, so they must
 * not trip the unknown-key checks of `target`, `feature_flags` and `test_account`.
 */

/**
 * @param raw - An object from the operation arguments (object)
 * @returns The object without `<key>_raw` entries whose `<key>` is present (object)
 */
export function withoutHostRawKeys(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !(key.endsWith("_raw") && key.slice(0, -4) in raw)));
}
