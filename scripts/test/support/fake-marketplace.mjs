/**
 * A marketplace and an osv.dev for the automatic yank tests: a signed head (with a signature that only the test's verifier accepts, so the
 * tests need no minisign), statements, tarballs with a node_modules tree, and an OSV with `MAL-*` advisories. Network failures are switches.
 */
import { createTarGz } from "../../lib/tar-archive.mjs";
import { sha256Of } from "../../lib/auto-yank.mjs";

export const NOW = new Date("2026-12-08T12:00:00Z");
export const BASE = "https://plugins.graphrt.com";
const SIGNATURE = "test-signature";

/** A tarball of a plugin with the given installed packages (`name@version`) and a lockfile of them. */
export function tarballWith(pluginName, packages) {
  const entries = [{ path: pluginName, type: "directory" }, { path: `${pluginName}/graphrt-plugin.json`, type: "file", content: Buffer.from(JSON.stringify({ name: pluginName })) }];
  const lock = { name: pluginName, lockfileVersion: 3, packages: { "": { name: pluginName } } };
  for (const spec of packages) {
    const at = spec.lastIndexOf("@");
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    entries.push({ path: `${pluginName}/node_modules/${name}/package.json`, type: "file", content: Buffer.from(JSON.stringify({ name, version })) });
    lock.packages[`node_modules/${name}`] = { version };
  }
  entries.push({ path: `${pluginName}/package-lock.json`, type: "file", content: Buffer.from(JSON.stringify(lock)) });
  return createTarGz(entries, { mtimeSeconds: 1_700_000_000 });
}

/** The verifier of the tests: what readVerifiedEnvelope does, with a fixed signature text instead of minisign. */
export function testVerifier(bytes, field) {
  const envelope = JSON.parse(bytes.toString("utf8"));
  if (envelope.signature !== SIGNATURE) throw new Error("the signature does not verify");
  return { document: JSON.parse(envelope[field]), bytes: Buffer.from(envelope[field]), signatureText: envelope.signature };
}

/**
 * @param options.plugins - `{name: {versions: {version: {packages: [...], source: "official"|"community", tarballUrl?}}, yanked?: {}}}`
 * @param options.advisories - `{id: {published, withdrawn?, affected: [{name}]}}`
 * @param options.osv - `{down: false, vulnsFor: {"name@version": [ids]}}` the packages OSV says have advisories
 */
export function fakeMarketplace({ plugins, advisories = {}, osvMatches = {}, down = {} }) {
  const blobs = new Map();
  const statements = new Map();
  const head = { schema: "graphrt.head/1", seq: 7, generated_at: NOW.toISOString(), expires_at: new Date(NOW.getTime() + 14 * 86_400_000).toISOString(), plugins: {}, skills: {} };
  for (const [name, plugin] of Object.entries(plugins)) {
    head.plugins[name] = { stable: null, beta: null, statements: {}, yanked: plugin.yanked ?? {}, deprecated: null };
    for (const [version, info] of Object.entries(plugin.versions)) {
      const bytes = info.bytes ?? tarballWith(name, info.packages ?? []);
      const url = info.tarballUrl ?? (info.source === "community" ? `${BASE}/blobs/tarballs/${name}-${version}.tar.gz` : `https://github.com/Graphrt/graphrt-plugins/releases/download/${name}-v${version}/${name}-${version}.tar.gz`);
      blobs.set(url, bytes);
      const statementText = JSON.stringify({ schema: "graphrt.release/1", kind: "plugin", name, version, entry: { name, version, tarball_url: url, sha256: info.sha256 ?? sha256Of(bytes), source: info.source ?? "official" } });
      statements.set(`${name}/${version}`, { kind: "plugin", name, version, statement: info.statementText ?? statementText, signature: info.signature ?? SIGNATURE });
      head.plugins[name].statements[version] = info.pin ?? sha256Of(Buffer.from(statementText));
    }
  }
  const headEnvelope = JSON.stringify({ head: JSON.stringify(head), signature: down.unsignedHead ? "forged" : SIGNATURE });
  const calls = [];
  const json = (value, status = 200) => ({ ok: status < 400, status, json: async () => value, arrayBuffer: async () => Buffer.from(JSON.stringify(value)) });
  const bytes = (value) => ({ ok: true, status: 200, arrayBuffer: async () => value.buffer.slice(value.byteOffset, value.byteOffset + value.length), json: async () => JSON.parse(value.toString("utf8")) });
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (url === `${BASE}/v1/head`) return down.marketplace ? json({}, 503) : bytes(Buffer.from(headEnvelope));
    const plugin = /^https:\/\/plugins\.graphrt\.com\/v1\/plugins\/([^/]+)\/([^/]+)$/.exec(url);
    if (plugin) {
      if (down.marketplace) return json({}, 503);
      const found = statements.get(`${decodeURIComponent(plugin[1])}/${decodeURIComponent(plugin[2])}`);
      return found ? json(found) : json({}, 404);
    }
    if (blobs.has(url)) return down.blobs ? json({}, 503) : bytes(blobs.get(url));
    if (url === "https://api.osv.dev/v1/querybatch") {
      if (down.osv) throw new Error("connect ETIMEDOUT");
      if (down.osvStatus) return json({}, 500);
      const { queries } = JSON.parse(init.body);
      return json({ results: queries.map((query) => ({ vulns: (osvMatches[`${query.package.name}@${query.version}`] ?? []).map((id) => ({ id, modified: "x" })) })) });
    }
    const vuln = /^https:\/\/api\.osv\.dev\/v1\/vulns\/(.+)$/.exec(url);
    if (vuln) {
      if (down.osv) throw new Error("connect ETIMEDOUT");
      const id = decodeURIComponent(vuln[1]);
      const advisory = advisories[id];
      return advisory ? json({ id, published: advisory.published, ...(advisory.withdrawn ? { withdrawn: advisory.withdrawn } : {}), affected: advisory.affected.map((item) => ({ package: { ecosystem: item.ecosystem ?? "npm", name: item.name } })) }) : json({}, 404);
    }
    return json({}, 404);
  };
  return { fetch, calls, head };
}

export const MINUTES = (count) => new Date(NOW.getTime() - count * 60_000).toISOString();
