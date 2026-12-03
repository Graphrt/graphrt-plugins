/**
 * Download statistics of the marketplace (docs/plans/marketplace-service.md, M3 and D11): how often each plugin and
 * skill version was downloaded, per platform and per day. Nothing about who downloaded is read or kept: the only
 * input is the `download_count` GitHub keeps per release asset (a running total), read once a day.
 *
 * - A **snapshot** is the running total of every asset on one day: `{date, counts: {"<kind>/<name>@<version>/<platform>": n}}`.
 * - The **daily history** is the difference between two consecutive snapshots: `{"<date>": {"<key>": n}}`, kept for
 *   HISTORY_DAYS days.
 * - The **summary** the API serves is built from both: per plugin and skill, the total, the last 7 and 30 days, every
 *   version with its platforms, and the daily counts.
 *
 * Counts are unsigned display data: clients never decide anything with them.
 */

export const STATS_SCHEMA = "graphrt.stats/1";
export const HISTORY_DAYS = 90;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

/** `YYYY-MM-DD` of a Date in UTC. */
export function isoDay(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Where a release asset belongs, from its release tag and file name, or null for anything that is not a plugin or
 * skill tarball (the catalog release, signatures, checksums).
 *
 * - `<name>-v<version>` with `<name>-<version>.tar.gz` (platform `any`) or `<name>-<version>-<platform>.tar.gz`;
 * - `community-<name>-v<version>` likewise (a community plugin, counted under its name);
 * - `skill-<name>-v<version>` with `skill-<name>-<version>.tar.gz`.
 *
 * @returns `{kind, name, version, platform}` or null (object|null)
 */
export function classifyAsset(tagName, assetName) {
  const tag = /^(skill-|community-)?([a-z0-9][a-z0-9-]*)-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tagName ?? "");
  if (!tag || !assetName?.endsWith(".tar.gz")) return null;
  const [, prefix, name, version] = tag;
  const kind = prefix === "skill-" ? "skill" : "plugin";
  const base = `${prefix === "skill-" ? "skill-" : ""}${name}-${version}`;
  const stem = assetName.slice(0, -".tar.gz".length);
  if (stem === base) return { kind, name, version, platform: "any" };
  if (stem.startsWith(`${base}-`)) {
    const platform = stem.slice(base.length + 1);
    if (/^[a-z0-9]+-[a-z0-9]+$/.test(platform)) return { kind, name, version, platform };
  }
  return null;
}

/** The snapshot key of an asset. */
export function countKey({ kind, name, version, platform }) {
  return `${kind}/${name}@${version}/${platform}`;
}

/** Parses a snapshot key back. */
export function parseCountKey(key) {
  const match = /^(plugin|skill)\/([a-z0-9][a-z0-9-]*)@([^/]+)\/([a-z0-9-]+)$/.exec(key);
  return match ? { kind: match[1], name: match[2], version: match[3], platform: match[4] } : null;
}

/**
 * The running totals of every plugin and skill asset of these releases.
 *
 * @param releases - `[{tag_name, assets: [{name, download_count}]}]` from the GitHub API (object[])
 * @param date - The day of the snapshot (Date)
 * @returns `{schema, date, counts}` (object)
 */
export function buildSnapshot(releases, date) {
  const counts = {};
  for (const release of releases) {
    for (const asset of release.assets ?? []) {
      const where = classifyAsset(release.tag_name, asset.name);
      if (!where || !Number.isSafeInteger(asset.download_count) || asset.download_count < 0) continue;
      const key = countKey(where);
      counts[key] = (counts[key] ?? 0) + asset.download_count;
    }
  }
  return { schema: STATS_SCHEMA, date: isoDay(date), counts: Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right))) };
}

/**
 * Adds the downloads between `previous` and `current` to the daily history, under the current snapshot's day, and
 * drops days older than HISTORY_DAYS. A total that went down (an asset replaced) counts as 0 that day. The first
 * snapshot adds nothing: before it nothing was counted per day.
 *
 * @returns The new history (object)
 */
export function addDay(history, previous, current) {
  const next = { ...history };
  if (previous && previous.date !== current.date) {
    const day = {};
    for (const [key, total] of Object.entries(current.counts)) {
      const delta = total - (previous.counts[key] ?? 0);
      if (delta > 0) day[key] = delta;
    }
    next[current.date] = day;
  }
  const oldest = isoDay(new Date(Date.parse(`${current.date}T00:00:00Z`) - (HISTORY_DAYS - 1) * DAY_MILLISECONDS));
  for (const day of Object.keys(next)) if (day < oldest) delete next[day];
  return Object.fromEntries(Object.keys(next).sort().map((day) => [day, next[day]]));
}

function sumDays(history, fromDay, filter) {
  let sum = 0;
  for (const [day, counts] of Object.entries(history)) {
    if (day < fromDay) continue;
    for (const [key, count] of Object.entries(counts)) if (filter(key)) sum += count;
  }
  return sum;
}

/**
 * The summary the API serves.
 *
 * @returns `{schema, generated_at, since, plugins: {name: {...}}, skills: {name: {...}}}` (object)
 */
export function buildSummary(snapshot, history, generatedAt) {
  const today = snapshot.date;
  const dayBefore = (days) => isoDay(new Date(Date.parse(`${today}T00:00:00Z`) - (days - 1) * DAY_MILLISECONDS));
  const sections = { plugin: {}, skill: {} };
  for (const [key, total] of Object.entries(snapshot.counts)) {
    const where = parseCountKey(key);
    if (!where) continue;
    const entry = (sections[where.kind][where.name] ??= { total: 0, last_7_days: 0, last_30_days: 0, versions: {}, daily: [] });
    entry.total += total;
    const version = (entry.versions[where.version] ??= { total: 0, platforms: {} });
    version.total += total;
    version.platforms[where.platform] = total;
  }
  for (const [kind, section] of Object.entries(sections)) {
    for (const [name, entry] of Object.entries(section)) {
      const ofName = (key) => key.startsWith(`${kind}/${name}@`);
      entry.last_7_days = sumDays(history, dayBefore(7), ofName);
      entry.last_30_days = sumDays(history, dayBefore(30), ofName);
      entry.daily = Object.entries(history).map(([day, counts]) => ({ date: day, count: Object.entries(counts).filter(([key]) => ofName(key)).reduce((sum, [, count]) => sum + count, 0) }));
    }
  }
  return {
    schema: STATS_SCHEMA,
    generated_at: generatedAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
    since: Object.keys(history)[0] ?? today,
    plugins: sections.plugin,
    skills: sections.skill,
  };
}

/**
 * Downloads of S3-hosted tarballs (`/blobs/tarballs/<name>-<version>.tar.gz`, reviewed third-party plugins) per
 * day, from CloudFront standard access logs. Only the date, the path and the status are read: the client address
 * and every other field are ignored and nothing of them is kept (D11). The logs themselves expire after 7 days.
 *
 * @param logText - One unzipped log file (string)
 * @param knownVersions - `name -> Set(version)` of listed plugins, to split `<name>-<version>` (Map)
 * @returns `{"<day>": {"plugin/<name>@<version>/any": n}}` (object)
 */
export function countTarballDownloads(logText, knownVersions) {
  const days = {};
  let fields = null;
  for (const line of logText.split("\n")) {
    if (line.startsWith("#Fields:")) {
      fields = line.slice("#Fields:".length).trim().split(/\s+/);
      continue;
    }
    if (!fields || line.startsWith("#") || line.trim() === "") continue;
    const values = line.split("\t");
    const value = (name) => values[fields.indexOf(name)];
    const [day, method, path, status] = [value("date"), value("cs-method"), value("cs-uri-stem"), value("sc-status")];
    if (method !== "GET" || status !== "200" || !/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) continue;
    const match = /^\/blobs\/tarballs\/([a-z0-9][a-z0-9.+-]*)\.tar\.gz$/.exec(path ?? "");
    if (!match) continue;
    const where = splitNameVersion(match[1], knownVersions);
    if (!where) continue;
    const key = countKey({ kind: "plugin", ...where, platform: "any" });
    const counts = (days[day] ??= {});
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return days;
}

/** `acme-crm-1.2.0` -> `{name: "acme-crm", version: "1.2.0"}` when that version is listed. */
function splitNameVersion(stem, knownVersions) {
  for (const [name, versions] of knownVersions) {
    if (!stem.startsWith(`${name}-`)) continue;
    const version = stem.slice(name.length + 1);
    if (versions.has(version)) return { name, version };
  }
  return null;
}

/**
 * Adds the CloudFront counts of days not counted yet (before `today`: a day's logs are complete the next day) to the
 * history's `cdn_days` and the running `cdn_totals`. Each day is counted once.
 *
 * @returns The new `{cdn_days, cdn_totals, cdn_counted}` (object)
 */
export function addCdnDays(cdn, logDays, today) {
  const next = { cdn_days: { ...(cdn?.cdn_days ?? {}) }, cdn_totals: { ...(cdn?.cdn_totals ?? {}) }, cdn_counted: [...(cdn?.cdn_counted ?? [])] };
  for (const [day, counts] of Object.entries(logDays).sort(([left], [right]) => left.localeCompare(right))) {
    if (day >= today || next.cdn_counted.includes(day)) continue;
    next.cdn_days[day] = counts;
    for (const [key, count] of Object.entries(counts)) next.cdn_totals[key] = (next.cdn_totals[key] ?? 0) + count;
    next.cdn_counted.push(day);
  }
  next.cdn_counted = next.cdn_counted.sort().slice(-HISTORY_DAYS);
  const oldest = next.cdn_counted[0];
  for (const day of Object.keys(next.cdn_days)) if (oldest && day < oldest) delete next.cdn_days[day];
  return next;
}

/** A snapshot and day history with the CloudFront counts added in. */
export function mergeCdnCounts(snapshot, days, cdn) {
  const counts = { ...snapshot.counts };
  for (const [key, total] of Object.entries(cdn?.cdn_totals ?? {})) counts[key] = (counts[key] ?? 0) + total;
  const merged = Object.fromEntries(Object.entries(days).map(([day, dayCounts]) => [day, { ...dayCounts }]));
  for (const [day, dayCounts] of Object.entries(cdn?.cdn_days ?? {})) {
    const target = (merged[day] ??= {});
    for (const [key, count] of Object.entries(dayCounts)) target[key] = (target[key] ?? 0) + count;
  }
  return { snapshot: { ...snapshot, counts }, days: Object.fromEntries(Object.keys(merged).sort().map((day) => [day, merged[day]])) };
}
