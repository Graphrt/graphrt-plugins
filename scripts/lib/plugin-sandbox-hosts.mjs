/**
 * A static check that a plugin's `permissions.domains` is not too small: every `https://host` that the plugin's own
 * code names as something to call (a token endpoint, an API origin, a live host next to a sandbox one) must be in the
 * manifest's `domains`, or the sandbox answers 403 for it and the plugin breaks only for the people who use that path
 * (OAuth refresh, a live account). Running a plugin once (scripts/check-sandbox-runs.mjs) cannot see those paths,
 * because they need credentials.
 *
 * What is looked at: string literals that start with `https://` in the plugin's own `.mjs` files (not `lib/shared`,
 * `node_modules` or tests), outside comment lines. Not hosts: OAuth scope identifiers (`https://www.googleapis.com/auth/...`,
 * they name a permission, not a server) and the reserved example names (`example.com`, `example.org`, `acme.com`).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SKIPPED = new Set(["node_modules", "shared", "test", ".git"]);
const EXAMPLE_HOSTS = /(^|\.)(example\.(com|org|net)|acme\.com|localhost)$/;

function listSourceFiles(directory, found = []) {
  for (const entry of readdirSync(directory)) {
    if (SKIPPED.has(entry)) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) listSourceFiles(path, found);
    else if (path.endsWith(".mjs")) found.push(path);
  }
  return found;
}

/** Whether `host` is allowed by one entry of `domains` (`host`, `host:port`, `*.suffix`). */
function covered(domains, host) {
  return domains.some((entry) => {
    const name = entry.split(":")[0];
    return name === host || (name.startsWith("*.") && host.endsWith(name.slice(1)));
  });
}

/**
 * The hosts the code of `pluginDirectory` calls that `domains` does not allow.
 *
 * @param pluginDirectory - Absolute plugin directory (string)
 * @param domains - The manifest's `permissions.domains` (string[])
 * @returns `[{host, where}]`, `where` being `file:line` (object[])
 */
export function findUndeclaredHosts(pluginDirectory, domains) {
  const missing = new Map();
  for (const file of listSourceFiles(pluginDirectory)) {
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      const text = line.trim();
      if (text.startsWith("//") || text.startsWith("*") || text.startsWith("/*")) return;
      for (const match of line.matchAll(/["'`]https:\/\/([a-z0-9][a-z0-9.-]*)(\/[^"'`\s]*)?/gi)) {
        const host = match[1].toLowerCase();
        if (EXAMPLE_HOSTS.test(host) || (match[2] ?? "").startsWith("/auth/")) continue;
        if (!covered(domains, host) && !missing.has(host)) missing.set(host, `${relative(pluginDirectory, file).split(sep).join("/")}:${index + 1}`);
      }
    });
  }
  return [...missing].map(([host, where]) => ({ host, where }));
}
