/**
 * The sandbox declarations of the official plugins: `permissions.domains`, `fs` and `exec` of graphrt-plugin.json
 * (docs of the runtime: plugin-sandbox.md), worked out from what a plugin definition already says, so that a manifest
 * never claims more than the plugin does and a new plugin gets its declarations without writing them.
 *
 * - A declarative REST plugin (`defineRestPlugin`) reaches one API host, so `domains` is that host (and the host of
 *   its OAuth token URL), unless it can fetch other hosts: a base URL that depends on the person's setup (a shop
 *   domain, a region), an operation with a base URL of its own that is not fixed, downloads of result URLs, file
 *   inputs that may be https URLs. Then `domains` is left out and `network: true` keeps its old meaning (the network
 *   is open), while files and programs are still confined.
 * - Its folders are the ones its operations name: `${ENV}` of `multipart.fileDirEnv` and `fileBody.fileDirEnv` to read
 *   (uploads), of `download.saveTo.envDir` and `response.binary.envDir` to write. graphrt grants the value of that
 *   variable in its own environment, which is the folder the person who runs the plugin chose.
 * - No official plugin starts another program except the ones that say so (`sandbox.exec` in their definition).
 * - `sandboxDomains: ["host"]` on the definition adds hosts the plugin calls besides its API (a token endpoint, the live
 *   host next to a sandbox one). scripts/test/plugin-sandbox-hosts.test.mjs fails when the code names a host that is missing.
 * - A plugin can state its declarations itself with `sandbox: { domains, fs: { read, write }, exec }` in the
 *   definition, which replaces what is worked out. Plugins that read or write files at paths they are given, or run
 *   programs, need that, and have it only when someone checked what they do: a plugin with neither a definition
 *   `sandbox` nor a REST spec that fits declares nothing, so graphrt `warn` still runs it and `enforce` refuses it.
 *
 * A manifest that declares any of these needs a graphrt that knows the keys: `SANDBOX_MIN_GRAPHRT_VERSION`.
 */

/** The first graphrt release with the permission keys `domains`, `fs`, `exec` (an older one refuses the manifest). */
export const SANDBOX_MIN_GRAPHRT_VERSION = "0.13.0";

/**
 * The sandbox declarations of a plugin, or null when nothing can be said about it.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns `{domains?, fs?, exec}` for `permissions`, or null (object | null)
 * @throws Error - When the definition's own `sandbox` is malformed
 */
export function sandboxPermissionsFor(pluginDefinition) {
  if (pluginDefinition.sandbox !== undefined) return fromDefinition(pluginDefinition);
  if (!pluginDefinition.restSpec) return null;
  const restSpec = pluginDefinition.restSpec;
  const declared = { exec: false };
  const fs = foldersOf(restSpec);
  if (fs) declared.fs = fs;
  const domains = domainsOf(restSpec, pluginDefinition.sandboxDomains ?? []);
  if (domains) declared.domains = domains;
  return orderKeys(declared);
}

function fromDefinition(pluginDefinition) {
  const { sandbox } = pluginDefinition;
  const label = `${pluginDefinition.name}: \`sandbox\``;
  if (sandbox === null || typeof sandbox !== "object" || Array.isArray(sandbox)) throw new Error(`${label} must be an object`);
  const unknown = Object.keys(sandbox).filter((key) => !["domains", "fs", "exec"].includes(key));
  if (unknown.length > 0) throw new Error(`${label} has unknown keys: ${unknown.join(", ")}`);
  const declared = { exec: sandbox.exec ?? false };
  if (!(declared.exec === false || declared.exec === true || (Array.isArray(declared.exec) && declared.exec.every((name) => typeof name === "string")))) {
    throw new Error(`${label}.exec must be false, true or a list of program names`);
  }
  if (sandbox.domains !== undefined) declared.domains = stringList(sandbox.domains, `${label}.domains`);
  if (sandbox.fs !== undefined) {
    declared.fs = { read: stringList(sandbox.fs.read ?? [], `${label}.fs.read`), write: stringList(sandbox.fs.write ?? [], `${label}.fs.write`) };
  }
  return orderKeys(declared);
}

function stringList(value, label) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) throw new Error(`${label} must be a list of non-empty strings`);
  return [...new Set(value)];
}

function orderKeys(declared) {
  const ordered = {};
  for (const key of ["domains", "fs", "exec"]) if (declared[key] !== undefined) ordered[key] = declared[key];
  return ordered;
}

/** The folders the operations of a REST spec read (uploads) and write (downloads, binary results), as `${ENV}`. */
function foldersOf(restSpec) {
  const read = new Set();
  const write = new Set();
  for (const operation of restSpec.operations) {
    for (const envName of [operation.multipart?.fileDirEnv, operation.fileBody?.fileDirEnv]) if (envName) read.add(`\${${envName}}`);
    for (const envName of [operation.download?.saveTo?.envDir, operation.response?.binary?.envDir]) if (envName) write.add(`\${${envName}}`);
  }
  if (read.size === 0 && write.size === 0) return null;
  return { read: [...read].sort(), write: [...write].sort() };
}

/** The hosts of a REST plugin when they are all known in advance, else null. */
function domainsOf(restSpec, extraDomains) {
  const hosts = new Set();
  const addUrl = (url) => {
    const entry = hostEntry(url);
    if (!entry) return false;
    hosts.add(entry);
    return true;
  };
  if (!addUrl(restSpec.baseUrl)) return null;
  for (const operation of restSpec.operations) {
    if (operation.baseUrl !== undefined && !addUrl(operation.baseUrl)) return null;
    // A result URL or a file given as an https URL can be any host.
    if (operation.download || operation.multipart || operation.fileBody || operation.response?.binary) return null;
    if (Object.values(operation.params ?? {}).some((param) => param?.file)) return null;
  }
  if (restSpec.auth?.type === "oauth2" && !addUrl(restSpec.auth.tokenUrl)) return null;
  for (const extra of extraDomains) hosts.add(extra);
  return [...hosts].sort();
}

/** `host` (port 443) or `host:port` of a fixed https URL, null for anything that is not one. */
function hostEntry(url) {
  if (typeof url !== "string") return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  return parsed.port && parsed.port !== "443" ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
}

/**
 * `manifest` with the declarations added to its permissions, and `min_graphrt_version` raised to the release that
 * knows them. Returns `manifest` itself when there is nothing to declare.
 *
 * @param manifest - Generated manifest (object)
 * @param pluginDefinition - Plugin definition (object)
 * @param compareVersions - `(left, right) => number` (function)
 * @returns A manifest (object)
 */
export function withSandboxPermissions(manifest, pluginDefinition, compareVersions) {
  const declared = sandboxPermissionsFor(pluginDefinition);
  if (declared === null) return manifest;
  const current = manifest.min_graphrt_version;
  const raise = current === undefined || compareVersions(current, SANDBOX_MIN_GRAPHRT_VERSION) < 0;
  const { name, version, description, min_graphrt_version: _unused, license, ...rest } = manifest;
  return {
    name,
    version,
    description,
    min_graphrt_version: raise ? SANDBOX_MIN_GRAPHRT_VERSION : current,
    license,
    ...rest,
    permissions: { ...manifest.permissions, ...declared },
  };
}
