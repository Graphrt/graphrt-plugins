import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSharedPlugins } from "../plugins.mjs";
import { findUndeclaredHosts } from "../lib/plugin-sandbox-hosts.mjs";

function plugin(files) {
  const directory = mkdtempSync(join(tmpdir(), "sandbox-hosts-"));
  mkdirSync(join(directory, "lib"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
  return directory;
}

test("a token endpoint that is not in domains is found, and found no more once it is", () => {
  const directory = plugin({
    "definition.mjs": 'export const base = "https://api.acme.io/v1";\n',
    "lib/token.mjs": 'export const TOKEN_URL = "https://auth.acme.io/token";\n',
  });
  assert.deepEqual(findUndeclaredHosts(directory, ["api.acme.io"]), [{ host: "auth.acme.io", where: "lib/token.mjs:1" }]);
  assert.deepEqual(findUndeclaredHosts(directory, ["api.acme.io", "auth.acme.io"]), []);
  assert.deepEqual(findUndeclaredHosts(directory, ["api.acme.io", "*.acme.io"]), []);
  rmSync(directory, { recursive: true });
});

test("comments, scopes and example hosts are not calls", () => {
  const directory = plugin({
    "definition.mjs": [
      "// see https://docs.acme.io/api",
      " * https://docs.acme.io/other",
      'const scope = "https://www.googleapis.com/auth/documents";',
      'const sample = "https://www.example.com/page";',
    ].join("\n"),
  });
  assert.deepEqual(findUndeclaredHosts(directory, ["api.acme.io"]), []);
  rmSync(directory, { recursive: true });
});

test("every official plugin that declares domains names in its manifest every host its own code calls", () => {
  let checked = 0;
  for (const directory of findSharedPlugins()) {
    const manifest = JSON.parse(readFileSync(join(directory, "graphrt-plugin.json"), "utf8"));
    const domains = manifest.permissions?.domains;
    if (!domains) continue;
    checked += 1;
    assert.deepEqual(findUndeclaredHosts(directory, domains), [], `${manifest.name}: add the host to \`sandboxDomains\` of its spec (or \`sandbox.domains\`)`);
  }
  assert.ok(checked > 30, `only ${checked} plugins checked`);
});
