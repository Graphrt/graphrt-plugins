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
