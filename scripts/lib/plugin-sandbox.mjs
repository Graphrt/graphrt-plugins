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
 * - Its folders are the ones its operations name: `multipart.fileDirEnv` and `fileBody.fileDirEnv` to read (uploads),
 *   `download.saveTo.envDir` and `response.binary.envDir` to write. graphrt grants the value of a variable in its own
 *   namespace, `GRAPHRT_PLUGIN_<PLUGIN>__<NAME>` with a double underscore after the plugin name (shared/lib/operations.mjs `folderGrantName`), which the person who runs
 *   the plugin sets on purpose. The plugin still reads the variable it always read, filled from the grant when unset.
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
import { folderEnvNames, folderGrantName } from "../../shared/lib/operations.mjs";

/** The first graphrt release with the permission keys `domains`, `fs`, `exec` (an older one refuses the manifest). */
export const SANDBOX_MIN_GRAPHRT_VERSION = "0.13.0";
/** The first graphrt release with `permissions.display` (a sandboxed plugin may open a window) and `exec` folder patterns such as `${NAME}/chromium*-*`. */
export const DISPLAY_MIN_GRAPHRT_VERSION = "0.18.0";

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
  const fs = foldersOf(pluginDefinition);
  if (fs) declared.fs = fs;
  const domains = domainsOf(restSpec, pluginDefinition.sandboxDomains ?? []);
  if (domains) declared.domains = domains;
  return orderKeys(declared);
}

function fromDefinition(pluginDefinition) {
  const { sandbox } = pluginDefinition;
  const label = `${pluginDefinition.name}: \`sandbox\``;
  if (sandbox === null || typeof sandbox !== "object" || Array.isArray(sandbox)) throw new Error(`${label} must be an object`);
  const unknown = Object.keys(sandbox).filter((key) => !["domains", "fs", "exec", "display"].includes(key));
  if (unknown.length > 0) throw new Error(`${label} has unknown keys: ${unknown.join(", ")}`);
  const declared = { exec: sandbox.exec ?? false };
  if (!(declared.exec === false || declared.exec === true || (Array.isArray(declared.exec) && declared.exec.every((name) => typeof name === "string")))) {
    throw new Error(`${label}.exec must be false, true or a list of program names`);
  }
  if (sandbox.display !== undefined) {
    if (sandbox.display !== true) throw new Error(`${label}.display must be true (leave it out for no window)`);
    declared.display = true;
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
  for (const key of ["domains", "fs", "exec", "display"]) if (declared[key] !== undefined) ordered[key] = declared[key];
  return ordered;
}

/** The folders the operations of a plugin read (uploads) and write (downloads), as the variables of their grants. */
function foldersOf(pluginDefinition) {
  const { read, write } = folderEnvNames(pluginDefinition);
  const grant = (envName) => `\${${folderGrantName(pluginDefinition.name, envName)}}`;
  if (read.length === 0 && write.length === 0) return null;
  return { read: read.map(grant).sort(), write: write.map(grant).sort() };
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
  // `display` and a `*` in an `exec` folder pattern exist only since graphrt 0.18.0; an older one refuses or misreads them.
  const needsNewerGraphrt = declared.display === true || (Array.isArray(declared.exec) && declared.exec.some((entry) => entry.includes("*")));
  const floor = needsNewerGraphrt ? DISPLAY_MIN_GRAPHRT_VERSION : SANDBOX_MIN_GRAPHRT_VERSION;
  const raise = current === undefined || compareVersions(current, floor) < 0;
  const { name, version, description, min_graphrt_version: _unused, license, ...rest } = manifest;
  return {
    name,
    version,
    description,
    min_graphrt_version: raise ? floor : current,
    license,
    ...rest,
    permissions: { ...manifest.permissions, ...declared },
  };
}
