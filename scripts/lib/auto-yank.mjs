/**
 * The automatic yank of a published plugin whose package list has an OSV `MAL-*` advisory (docs/plans/marketplace-auto-yank.md, version 1).
 * The workflow `marketplace-yank.yml` and the check `auto-yank-verify` both use this file: the workflow to find candidates, the check to
 * recompute the evidence of a pull request from nothing but public data, so that the check does not have to trust the workflow, the
 * pull request or the App that opened it.
 *
 * Everything is read from public places and verified: the head and the statements with the committed public key (the code the release
 * uses), the tarball against the sha256 of the signed statement, the packages from the tarball itself (the strict tar reader of the
 * release), and the advisories live from osv.dev. A network failure anywhere is "no action", never a yank.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { autoYankReason, parseAutoYankReason } from "./auto-yanks.mjs";
import { acceptedPublicKeyPaths } from "./catalog-signing.mjs";
import { readVerifiedEnvelope } from "./marketplace-publish.mjs";
import { readTarGz } from "./tar-archive.mjs";

export const OSV_QUERYBATCH_URL = "https://api.osv.dev/v1/querybatch";
export const OSV_VULN_URL = "https://api.osv.dev/v1/vulns/";
export const DEFAULT_BASE_URL = "https://plugins.graphrt.com";
/** An advisory this old yanks on its own; one older than MIN_SEEN_TWICE_AGE_MS yanks when a second query, that long after the first, still has it. */
export const MIN_ADVISORY_AGE_MS = 3 * 3_600_000;
export const MIN_SEEN_TWICE_AGE_MS = 30 * 60_000;
export const SECOND_QUERY_AFTER_MS = 30 * 60_000;
/** At most this many entries in one pull request and in 24 hours; an alert from ALERT_AT. S1 is confirmed outside our systems, so these are for a bug, not an incident. */
export const LIMITS = { perPullRequest: 50, perDay: 200, alertAt: 25 };
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const QUERY_CHUNK = 500;
const NPM_NAME = /^(?:@[a-z0-9._~-]{1,100}\/)?[a-z0-9._~-]{1,100}$/i;
const NPM_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** The longest version a yank reason can name (PACKAGE_SPEC of auto-yanks.mjs). */
const MAX_NPM_VERSION_LENGTH = 64;
const SHA256 = /^[0-9a-f]{64}$/;
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Where a tarball may come from: the marketplace's blobs and the releases of this repository (official and the GitHub mirrors). */
const ALLOWED_TARBALL_PREFIXES = [
  "https://plugins.graphrt.com/blobs/tarballs/",
  "https://github.com/Graphrt/graphrt-plugins/releases/download/",
];

export const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A failure to reach or understand a public source: the caller does nothing (it never yanks on it). */
export class SourceUnavailable extends Error {}

async function getBytes(ctx, url, { max = MAX_TARBALL_BYTES } = {}) {
  let response;
  try {
    response = await ctx.fetch(url, { signal: AbortSignal.timeout(ctx.timeoutMs ?? 60_000), redirect: "follow" });
  } catch (error) {
    throw new SourceUnavailable(`${url}: ${error.message}`);
  }
  if (!response.ok) throw new SourceUnavailable(`${url}: status ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > max) throw new SourceUnavailable(`${url}: larger than ${max} bytes`);
  return bytes;
}

/**
 * The context of a run.
 *
 * @param options.fetch - fetch (function, default global fetch; tests give a fake)
 * @param options.now - the time (Date)
 * @param options.workDirectory - scratch directory for the signature checks (string)
 * @param options.verifyEnvelope - the signature check, `readVerifiedEnvelope` of the release (tests give one that needs no minisign) (function)
 */
export function createContext({ fetch: fetchImpl = globalThis.fetch, baseUrl = DEFAULT_BASE_URL, now = new Date(), workDirectory, publicKeyPath = acceptedPublicKeyPaths(), minisignBinary = "minisign", osvQueryUrl = OSV_QUERYBATCH_URL, osvVulnUrl = OSV_VULN_URL, timeoutMs = 60_000, verifyEnvelope = readVerifiedEnvelope }) {
  mkdirSync(workDirectory, { recursive: true });
  return { fetch: fetchImpl, baseUrl, now, workDirectory, publicKeyPath, minisignBinary, osvQueryUrl, osvVulnUrl, timeoutMs, verifyEnvelope };
}

/**
 * The signed head of the marketplace, verified, and not expired. With `minimumSeq` (the highest `seq` seen before, kept by the caller) a head with
 * a lower `seq` is an older head played back: no action (SourceUnavailable), because it would show a list of versions that is not the current one.
 */
export async function readHead(ctx, { minimumSeq = 0 } = {}) {
  const bytes = await getBytes(ctx, `${ctx.baseUrl}/v1/head`, { max: 16 * 1024 * 1024 });
  const { document } = ctx.verifyEnvelope(bytes, "head", { workDirectory: ctx.workDirectory, publicKeyPath: ctx.publicKeyPath, minisignBinary: ctx.minisignBinary, label: "head" });
  if (Date.parse(document.expires_at) <= ctx.now.getTime()) throw new SourceUnavailable("the head has expired");
  if (Number.isInteger(minimumSeq) && Number.isInteger(document.seq) && document.seq < minimumSeq) throw new SourceUnavailable(`the head has seq ${document.seq}, lower than ${minimumSeq} seen before: an older head is not read`);
  return document;
}

/**
 * The statement of one published version, verified with the public key and matched to the sha256 the signed head pins for it.
 *
 * @returns The statement document (object)
 */
export async function readStatement(ctx, head, name, version, kind = "plugin") {
  const pinned = (kind === "skill" ? head.skills : head.plugins)?.[name]?.statements?.[version];
  if (!SHA256.test(pinned ?? "")) throw new Error(`${name}@${version}: the head does not pin a statement`);
  const bytes = await getBytes(ctx, `${ctx.baseUrl}/v1/${kind}s/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, { max: 8 * 1024 * 1024 });
  let answer;
  try {
    answer = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new SourceUnavailable(`${name}@${version}: the statement answer is not JSON`);
  }
  if (typeof answer?.statement !== "string" || typeof answer?.signature !== "string") throw new SourceUnavailable(`${name}@${version}: the statement answer has no statement`);
  if (sha256Of(Buffer.from(answer.statement, "utf8")) !== pinned) throw new Error(`${name}@${version}: the statement is not the one the signed head pins`);
  const { document } = ctx.verifyEnvelope(Buffer.from(JSON.stringify({ statement: answer.statement, signature: answer.signature })), "statement", { workDirectory: ctx.workDirectory, publicKeyPath: ctx.publicKeyPath, minisignBinary: ctx.minisignBinary, label: `${name}@${version}` });
  if (document.kind !== kind || document.name !== name || document.version !== version) throw new Error(`${name}@${version}: the statement is about another version`);
  return document;
}

/**
 * The tarball of a statement: only from an allowed place, and only if its sha256 is the one the signed statement says. A version with
 * one tarball per platform is read from the first platform's.
 *
 * @returns `{bytes, sha256}` (object)
 */
export async function readTarball(ctx, statement) {
  const entry = statement.entry ?? {};
  const url = entry.tarball_url;
  if (typeof url !== "string" || !ALLOWED_TARBALL_PREFIXES.some((prefix) => url.startsWith(prefix))) throw new Error("the statement's tarball is not at a place this reads");
  if (!SHA256.test(entry.sha256 ?? "")) throw new Error("the statement has no tarball sha256");
  const bytes = await getBytes(ctx, url);
  if (sha256Of(bytes) !== entry.sha256) throw new Error("the tarball is not the one the signed statement pins");
  return { bytes, sha256: entry.sha256 };
}

/** JSON with a byte order mark in front is still JSON (npm reads it). */
const parseJson = (buffer) => JSON.parse(buffer.toString("utf8").replace(/^\uFEFF/, ""));

/**
 * The `name@version` of every npm package a tarball ships: from the `package.json` of each directory under `node_modules/` (what is
 * installed) and from the `package-lock.json` entries that `npm ci --omit=dev` installs, the union of both. A lock entry that is
 * `dev`, `optional`, `peer` or a link is not counted as installed: it is installed only if its directory is in the tarball, and then
 * the installed tree has it. A name or version that is not of npm's shape (or a version too long for a reason), or a file that is not JSON, is not
 * asked about and is counted in `skipped`, which the caller reports as "could not be checked" (a package that hides in a file that cannot be read must not look checked).
 *
 * @returns `{packages: string[], skipped: number}` (object)
 */
export function packagesOfTarball(bytes) {
  const entries = readTarGz(bytes, { maxUnpackedBytes: MAX_UNPACKED_BYTES });
  const found = new Set();
  let skipped = 0;
  const add = (name, version) => {
    if (typeof name === "string" && typeof version === "string" && NPM_NAME.test(name) && version.length <= MAX_NPM_VERSION_LENGTH && NPM_VERSION.test(version)) found.add(`${name}@${version}`);
    else skipped += 1;
  };
  for (const entry of entries) {
    if (entry.type !== "file") continue;
    const parts = entry.path.split("/");
    const last = parts.at(-1);
    if (last === "package.json" && parts.includes("node_modules")) {
      const nodeModulesAt = parts.lastIndexOf("node_modules");
      const rest = parts.slice(nodeModulesAt + 1);
      // node_modules/<name>/package.json or node_modules/@scope/<name>/package.json, and nothing deeper (a file inside a package is not one).
      if (!((rest.length === 2 && !rest[0].startsWith("@")) || (rest.length === 3 && rest[0].startsWith("@")))) continue;
      try {
        const manifest = parseJson(entry.content);
        add(manifest.name, manifest.version);
      } catch {
        skipped += 1;
      }
    } else if (last === "package-lock.json" && parts.length === 2) {
      try {
        const lock = parseJson(entry.content);
        for (const [path, info] of Object.entries(lock.packages ?? {})) {
          if (path === "" || !path.includes("node_modules/")) continue;
          if (info?.dev === true || info?.optional === true || info?.peer === true || info?.devOptional === true || info?.link === true) continue;
          add(info.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length), info.version);
        }
      } catch {
        skipped += 1;
      }
    }
  }
  return { packages: [...found].sort(), skipped };
}

async function osvPost(ctx, body) {
  let response;
  try {
    response = await ctx.fetch(ctx.osvQueryUrl, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(ctx.timeoutMs) });
  } catch (error) {
    throw new SourceUnavailable(`osv.dev: ${error.message}`);
  }
  if (!response.ok) throw new SourceUnavailable(`osv.dev: status ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new SourceUnavailable("osv.dev: the answer is not JSON");
  }
}

async function osvVulnerability(ctx, id) {
  let response;
  try {
    response = await ctx.fetch(`${ctx.osvVulnUrl}${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(ctx.timeoutMs) });
  } catch (error) {
    throw new SourceUnavailable(`osv.dev: ${error.message}`);
  }
  if (!response.ok) throw new SourceUnavailable(`osv.dev: status ${response.status} for an advisory`);
  try {
    return await response.json();
  } catch {
    throw new SourceUnavailable("osv.dev: an advisory is not JSON");
  }
}

/** A package that was found clean is not asked about again for this long (the workflow only; the check always asks). */
export const CLEAN_CACHE_MS = 30 * 60_000;

/**
 * The `MAL-*` advisories that osv.dev has for these npm packages now: each one read as a record, not withdrawn, naming that package in the
 * npm ecosystem. Any failure throws SourceUnavailable (no action). With a `cacheDirectory` a package that was found clean less than
 * CLEAN_CACHE_MS ago is not asked about again, so the volume of questions to osv.dev follows the number of distinct packages, not of
 * versions times ticks; a package with an advisory is never cached.
 *
 * @returns `[{id, package, published}]` sorted (object[])
 */
export async function malwareAdvisories(ctx, packages, { cacheDirectory = null } = {}) {
  const cachePath = cacheDirectory ? join(cacheDirectory, "osv-clean.json") : null;
  let clean = {};
  if (cachePath && existsSync(cachePath)) {
    try {
      clean = JSON.parse(readFileSync(cachePath, "utf8"));
    } catch {
      clean = {};
    }
  }
  const now = ctx.now.getTime();
  const toAsk = packages.filter((spec) => !(Number.isFinite(clean[spec]) && now - clean[spec] >= 0 && now - clean[spec] < CLEAN_CACHE_MS));
  const hits = new Map();
  for (let start = 0; start < toAsk.length; start += QUERY_CHUNK) {
    const chunk = toAsk.slice(start, start + QUERY_CHUNK);
    const queries = chunk.map((spec) => ({ package: { name: spec.slice(0, spec.lastIndexOf("@")), ecosystem: "npm" }, version: spec.slice(spec.lastIndexOf("@") + 1) }));
    const answer = await osvPost(ctx, { queries });
    if (!Array.isArray(answer?.results) || answer.results.length !== chunk.length) throw new SourceUnavailable("osv.dev: the answer does not match the question");
    answer.results.forEach((result, index) => {
      const ids = (result?.vulns ?? []).map((vulnerability) => vulnerability?.id).filter((id) => typeof id === "string" && id.startsWith("MAL-"));
      if (ids.length === 0) clean[chunk[index]] = now;
      for (const id of ids) {
        if (!hits.has(id)) hits.set(id, new Set());
        hits.get(id).add(chunk[index]);
      }
    });
  }
  const advisories = [];
  for (const [id, specs] of [...hits].sort((left, right) => (left[0] < right[0] ? -1 : 1))) {
    const record = await osvVulnerability(ctx, id);
    if (record?.id !== id) throw new SourceUnavailable("osv.dev: an advisory answer is about another id");
    // A withdrawn advisory is not evidence: the record says so with a `withdrawn` time.
    if (record.withdrawn) {
      for (const spec of specs) clean[spec] = now;
      continue;
    }
    const published = Date.parse(record.published);
    if (!Number.isFinite(published)) continue;
    for (const spec of [...specs].sort()) {
      const name = spec.slice(0, spec.lastIndexOf("@"));
      const names = (record.affected ?? []).filter((affected) => affected?.package?.ecosystem === "npm").map((affected) => affected.package.name);
      if (names.includes(name)) advisories.push({ id, package: spec, published: record.published, ...(typeof record.modified === "string" ? { modified: record.modified } : {}) });
      else clean[spec] = now;
    }
  }
  if (cachePath) {
    const fresh = Object.fromEntries(Object.entries(clean).filter(([, at]) => Number.isFinite(at) && now - at < CLEAN_CACHE_MS * 4));
    for (const { package: spec } of advisories) delete fresh[spec];
    mkdirSync(cacheDirectory, { recursive: true });
    writeFileSync(cachePath, JSON.stringify(fresh));
  }
  return advisories;
}

/**
 * Whether an advisory is old enough: at least MIN_ADVISORY_AGE_MS, or at least MIN_SEEN_TWICE_AGE_MS and a first query (`firstSeenAt`) at least
 * SECOND_QUERY_AFTER_MS before this one.
 */
export function advisoryIsOldEnough(published, now, firstSeenAt = null, { opening = false, modified = null } = {}) {
  // Age counts from the later of `published` and `modified`: an old advisory that was just extended to a package it did not name before is as young as the extension.
  const since = Math.max(Date.parse(published), modified ? Date.parse(modified) || 0 : 0);
  const age = now.getTime() - since;
  if (age >= MIN_ADVISORY_AGE_MS) return true;
  // The workflow opens a pull request once the advisory is MIN_SEEN_TWICE_AGE_MS old; the check, later, wants the second query (`firstSeenAt`).
  if (opening) return age >= MIN_SEEN_TWICE_AGE_MS;
  return age >= MIN_SEEN_TWICE_AGE_MS && firstSeenAt !== null && now.getTime() - Date.parse(firstSeenAt) >= SECOND_QUERY_AFTER_MS;
}

/** Reads `yank-suppressions.json`: `[{plugin, version, advisory}]`, nothing else is kept. */
export function readSuppressions(filePath) {
  if (!existsSync(filePath)) return [];
  const parsed = JSON.parse(readFileSync(filePath, "utf8"));
  return (Array.isArray(parsed?.suppressions) ? parsed.suppressions : []).filter((item) => item && PLUGIN_NAME.test(item.plugin ?? "") && typeof item.version === "string" && typeof item.advisory === "string");
}

/**
 * The packages one published version ships: the statement verified and matched to the head, the tarball matched to the statement, the list
 * read from the tarball. Kept by tarball sha256 in `cacheDirectory` when one is given (an immutable key): an optimisation of the workflow,
 * never used by the check.
 *
 * @returns `{source, sha256, packages, skipped}` (object)
 * @throws SourceUnavailable - A source did not answer: no action
 * @throws Error - A signature, a hash or a limit that does not hold: the version cannot be checked
 */
export async function packagesOfVersion(ctx, head, name, version, { cacheDirectory = null } = {}) {
  const statement = await readStatement(ctx, head, name, version);
  const entry = statement.entry ?? {};
  const cachePath = cacheDirectory && SHA256.test(entry.sha256 ?? "") ? join(cacheDirectory, `${entry.sha256}.json`) : null;
  let listed = null;
  if (cachePath && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8"));
      if (Array.isArray(cached.packages)) listed = { packages: cached.packages, skipped: Number.isInteger(cached.skipped) ? cached.skipped : 0 };
    } catch {
      listed = null;
    }
  }
  if (!listed) {
    const tarball = await readTarball(ctx, statement);
    listed = packagesOfTarball(tarball.bytes);
    if (cachePath) {
      mkdirSync(cacheDirectory, { recursive: true });
      writeFileSync(cachePath, JSON.stringify(listed));
    }
  }
  return { source: entry.source ?? null, sha256: entry.sha256, packages: listed.packages, skipped: listed.skipped };
}

/**
 * What the advisories of a version's packages make of it: nothing (`clean`), only suppressed advisories (`suppressed`), advisories that are
 * too young (`waiting`), or a `candidate` with its template reason. `partial` says how many entries of the tarball could not be read.
 */
export function judgeVersion(version, advisories, { name, suppressions = [], firstSeenAt = null, opening = false, now }) {
  const base = { source: version.source, sha256: version.sha256, partial: version.skipped };
  const own = new Set(version.packages);
  const mine = advisories.filter((advisory) => own.has(advisory.package));
  if (mine.length === 0) return { state: "clean", ...base, packages: version.packages.length };
  const live = mine.filter((advisory) => !suppressions.some((item) => item.plugin === name && item.version === version.version && item.advisory === advisory.id));
  if (live.length === 0) return { state: "suppressed", ...base };
  const old = live.filter((advisory) => advisoryIsOldEnough(advisory.published, now, firstSeenAt, { opening, modified: advisory.modified }));
  if (old.length === 0) return { state: "waiting", ...base, evidence: live };
  return { state: "candidate", ...base, evidence: old, reason: autoYankReason(old.map(({ id, package: spec }) => ({ id, package: spec }))) };
}

/**
 * The evidence for one published version, recomputed from nothing: the packages from its tarball, the live advisories (always asked, never
 * from a cache), the age gate and the suppressions. This is what the check uses.
 *
 * @returns `{state, ...}` as judgeVersion (object)
 * @throws SourceUnavailable - A source did not answer: no action
 * @throws Error - A signature, a hash or a limit that does not hold
 */
export async function evidenceFor(ctx, head, name, version, { suppressions = [], firstSeenAt = null, opening = false } = {}) {
  const listed = await packagesOfVersion(ctx, head, name, version);
  const advisories = await malwareAdvisories(ctx, listed.packages);
  return judgeVersion({ ...listed, version }, advisories, { name, suppressions, firstSeenAt, opening, now: ctx.now });
}

/**
 * The inventory of the head by origin, and the candidates, in three phases: the packages of every version (statements, tarballs, a cache by
 * sha256), one set of distinct packages asked about at osv.dev (a cache of what was clean a moment ago), then the judgement per version. A
 * version that cannot be checked is listed with its reason (coverage), not skipped silently; one whose tarball has entries that could not
 * be read is listed too, because a package could hide in them.
 *
 * @param options.alreadyYanked - `Set` of `name@version` that is yanked in the head or the state (Set<string>)
 * @returns `{inventory, candidates, alerts}` (object)
 */
export async function scanHead(ctx, head, { suppressions = [], alreadyYanked = new Set(), cacheDirectory = null, official = () => false, log = () => {} } = {}) {
  const inventory = { official: { published: 0, checked: 0 }, thirdParty: { published: 0, checked: 0 }, unchecked: [], notLookedAt: [] };
  const candidates = [];
  const alerts = [];
  const listed = [];
  for (const [name, entry] of Object.entries(head.plugins ?? {}).sort((left, right) => (left[0] < right[0] ? -1 : 1))) {
    for (const version of Object.keys(entry.statements ?? {}).sort()) {
      const key = `${name}@${version}`;
      const isOfficial = official(name);
      (isOfficial ? inventory.official : inventory.thirdParty).published += 1;
      try {
        listed.push({ ...(await packagesOfVersion(ctx, head, name, version, { cacheDirectory })), name, version, key, isOfficial });
      } catch (error) {
        if (error instanceof SourceUnavailable) {
          // A source is down: this version was not looked at this time, and nothing is yanked. It is not "checked" and not a gap either.
          inventory.notLookedAt.push(key);
          log(`${key}: ${error.message}`);
        } else inventory.unchecked.push({ key, origin: isOfficial ? "official" : "third-party", why: error.message.slice(0, 200) });
      }
    }
  }
  let advisories;
  try {
    advisories = await malwareAdvisories(ctx, [...new Set(listed.flatMap((item) => item.packages))].sort(), { cacheDirectory });
  } catch (error) {
    if (!(error instanceof SourceUnavailable)) throw error;
    log(error.message);
    inventory.notLookedAt.push(...listed.map((item) => item.key));
    return { inventory, candidates, alerts };
  }
  for (const item of listed) {
    const bucket = item.isOfficial ? inventory.official : inventory.thirdParty;
    let result;
    try {
      result = judgeVersion(item, advisories, { name: item.name, suppressions, opening: true, now: ctx.now });
    } catch (error) {
      // What one version holds (published by anyone) never ends the run: that version is a gap, the others are judged.
      inventory.unchecked.push({ key: item.key, origin: item.isOfficial ? "official" : "third-party", why: error.message.slice(0, 200) });
      continue;
    }
    if (item.skipped > 0) inventory.unchecked.push({ key: item.key, origin: item.isOfficial ? "official" : "third-party", why: `${item.skipped} entries of the tarball could not be read, so a package could be hidden in them` });
    else bucket.checked += 1;
    if (result.state === "waiting") log(`${item.key}: an advisory is too young to yank on (${result.evidence.map((entry) => entry.id).join(", ")})`);
    if (result.state !== "candidate" || alreadyYanked.has(item.key)) continue;
    if (item.isOfficial || result.source === "official") {
      // First-party plugins are never yanked automatically: a person decides, so this is an alarm.
      alerts.push({ key: item.key, kind: "first-party", reason: result.reason, evidence: result.evidence });
    } else {
      candidates.push({ plugin: item.name, version: item.version, reason: result.reason, evidence: result.evidence, sha256: result.sha256 });
    }
  }
  return { inventory, candidates, alerts };
}

/**
 * What goes into a pull request now and what waits: the limits of one pull request and of 24 hours (counted from the repository, closed
 * pull requests included). What does not fit is a candidate again at the next tick, because candidates are recomputed from the public data.
 *
 * @param usedLast24h - Entries that pull requests of the last 24 hours added or have open (number)
 * @returns `{selected, queued, remainingToday, alert}` (object)
 */
export function planPullRequest(candidates, { usedLast24h = 0, limits = LIMITS } = {}) {
  const remainingToday = Math.max(0, limits.perDay - usedLast24h);
  const room = Math.min(limits.perPullRequest, remainingToday);
  const ordered = [...candidates].sort((left, right) => (`${left.plugin}@${left.version}` < `${right.plugin}@${right.version}` ? -1 : 1));
  const selected = ordered.slice(0, room);
  return { selected, queued: ordered.slice(room), remainingToday, alert: usedLast24h + selected.length >= limits.alertAt || ordered.length > room };
}

/**
 * Checks a pull request that touches `marketplace-auto-yanks.json`: everything is recomputed here from the public data. Returns the list of
 * what is wrong (empty: the pull request may merge).
 *
 * @param input.baseFile - The file on the base (object)
 * @param input.newFile - The file in the pull request (parsed JSON; anything)
 * @param input.changedFiles - Paths the pull request changes (string[])
 * @param input.baseSuppressions - The suppressions of the base: what a person decided before this pull request (object[])
 * @param input.newSuppressions - The suppressions of the pull request (object[])
 * @param input.maintainerApproved - A person with the right approved this pull request (boolean)
 * @param input.usedLast24h - Entries of other pull requests of the last 24 hours (number)
 * @param input.firstSeenAt - When this pull request was opened (ISO string or null)
 * @param input.isYanked - `(name, version)` -> whether the signed head or the human state already yanks it (function)
 * @param input.isOfficial - `(name)` -> whether it is a first-party plugin (function)
 */
export async function verifyAutoYankChange(ctx, input) {
  const problems = [];
  const { baseFile, newFile, changedFiles, baseSuppressions = [], newSuppressions = [], maintainerApproved = false, usedLast24h = 0, firstSeenAt = null, isYanked = () => false, isOfficial = () => false } = input;
  const flat = (file) => Object.entries(file?.plugins ?? {}).flatMap(([name, versions]) => Object.entries(versions ?? {}).map(([version, reason]) => ({ name, version, reason })));
  const before = new Map(flat(baseFile).map((item) => [`${item.name}@${item.version}`, item.reason]));
  const after = new Map(flat(newFile).map((item) => [`${item.name}@${item.version}`, item.reason]));
  const added = [...after].filter(([key, reason]) => before.get(key) !== reason);
  const removed = [...before].filter(([key]) => !after.has(key));
  const edited = added.filter(([key]) => before.has(key));
  if (newFile?.schema !== 1 || typeof newFile?.plugins !== "object") problems.push("the file is not schema 1");
  const allowedFiles = new Set(["marketplace-auto-yanks.json"]);
  if (removed.length > 0) allowedFiles.add("yank-suppressions.json");
  for (const file of changedFiles) if (!allowedFiles.has(file)) problems.push(`the pull request changes ${file.slice(0, 120)}, which this path may not change`);
  if (!changedFiles.includes("marketplace-auto-yanks.json")) problems.push("the pull request does not change marketplace-auto-yanks.json");
  if (edited.length > 0) problems.push(`${edited.length} entries are edited, not added: an entry is never changed`);
  if (removed.length > 0) {
    // Un-yanking is a person's pull request: an approving review of a person with the right, and the matching suppression.
    if (!maintainerApproved) problems.push("an entry is removed without an approving review of a maintainer");
    const suppressed = (name, version) => newSuppressions.some((item) => item.plugin === name && item.version === version) && !baseSuppressions.some((item) => item.plugin === name && item.version === version);
    for (const [key] of removed) {
      const [name, version] = [key.slice(0, key.lastIndexOf("@")), key.slice(key.lastIndexOf("@") + 1)];
      if (!suppressed(name, version)) problems.push(`${key} is removed without a suppression for it in yank-suppressions.json`);
    }
  }
  const newOnly = added.filter(([key]) => !before.has(key));
  if (newOnly.length > LIMITS.perPullRequest) problems.push(`${newOnly.length} entries in one pull request, more than ${LIMITS.perPullRequest}`);
  if (usedLast24h + newOnly.length > LIMITS.perDay) problems.push(`${usedLast24h + newOnly.length} entries in 24 hours, more than ${LIMITS.perDay}`);
  if (problems.length > 0 && newOnly.length === 0) return problems;
  let head;
  try {
    head = await readHead(ctx);
  } catch (error) {
    return [...problems, `the signed head cannot be read: ${error.message.slice(0, 160)}`];
  }
  for (const [key, reason] of newOnly) {
    const name = key.slice(0, key.lastIndexOf("@"));
    const version = key.slice(key.lastIndexOf("@") + 1);
    if (isOfficial(name)) {
      problems.push(`${key} is a first-party plugin: it is never yanked by this path`);
      continue;
    }
    if (!head.plugins?.[name]?.statements?.[version]) {
      problems.push(`${key} is not pinned by the signed head`);
      continue;
    }
    if (isYanked(name, version) || head.plugins?.[name]?.yanked?.[version]) {
      problems.push(`${key} is already yanked`);
      continue;
    }
    try {
      const result = await evidenceFor(ctx, head, name, version, { suppressions: [...baseSuppressions, ...newSuppressions], firstSeenAt });
      const parsed = parseAutoYankReason(reason);
      if (result.state !== "candidate") problems.push(`${key}: the evidence is not there (${result.state})`);
      else if (result.source === "official") problems.push(`${key} is a first-party plugin by its signed statement: it is never yanked by this path`);
      else if (!parsed || autoYankReason([{ id: parsed.id, package: parsed.package }]) !== reason.replace(/ \(\+[0-9]+ more\)$/, "")) problems.push(`${key}: the reason is not the template's`);
      // The advisory the reason names has to be one the recomputation finds, and it cannot claim more others than there are (advisories can appear between the pull request and now).
      else if (!result.evidence.some((item) => item.id === parsed.id && item.package === parsed.package) || parsed.more > result.evidence.length - 1) problems.push(`${key}: the reason names evidence that is not there`);
    } catch (error) {
      problems.push(`${key}: ${error instanceof SourceUnavailable ? "a source did not answer, so the evidence cannot be recomputed" : error.message.slice(0, 160)}`);
    }
  }
  return problems;
}

const AUTO_YANKS_FILE = "marketplace-auto-yanks.json";
const REGULAR_FILE_MODE = "100644";

/**
 * The paths a pull request changes, from the compare API (`[{filename, previous_filename, status}]`): both names of a renamed file.
 *
 * @returns Sorted unique paths (string[])
 */
export function pathsOfChanges(changes) {
  return [...new Set(changes.flatMap((change) => [change.filename, change.previous_filename]).filter((path) => typeof path === "string"))].sort();
}

/**
 * What a pull request may not do to `marketplace-auto-yanks.json` itself, whatever its content: rename it, move it, remove it, copy over it,
 * or change its mode (a symlink, an executable). A file that is renamed or removed reads as "no yanks" after the merge, which would drop every
 * automatic yank without a review, so the compare API's `previous_filename` and `status` are read, not only `filename`. The modes come from the
 * root trees of the base and the head (`null`: the file is not there).
 *
 * @returns Sentences (string[])
 */
export function fileChangeProblems({ changes, baseMode = null, newMode = null, file = AUTO_YANKS_FILE }) {
  const problems = [];
  for (const change of changes) {
    const involved = change.filename === file || change.previous_filename === file;
    if (!involved) continue;
    if (change.status === "renamed") problems.push(`${file} is renamed or moved (${String(change.previous_filename).slice(0, 80)} -> ${String(change.filename).slice(0, 80)}): refused`);
    else if (change.status === "removed") problems.push(`${file} is removed: refused`);
    else if (change.status === "copied") problems.push(`${file} is copied or copied over: refused`);
    else if (change.status !== "added" && change.status !== "modified" && change.status !== "changed") problems.push(`${file} changes in a way this check does not read (${String(change.status).slice(0, 30)}): refused`);
  }
  if (newMode === null && baseMode !== null) problems.push(`${file} is not in the pull request any more: refused`);
  if (newMode !== null && newMode !== REGULAR_FILE_MODE) problems.push(`${file} is not a regular file (mode ${String(newMode).slice(0, 10)}): refused`);
  if (baseMode !== null && newMode !== null && baseMode !== newMode) problems.push(`the mode of ${file} changes (${baseMode} -> ${newMode}): refused`);
  return problems;
}
