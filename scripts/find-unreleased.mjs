/**
 * Lists the plugin and skill versions on this commit that have no release tag yet, for the release workflow: a push
 * to `main` publishes only when a merged change bumped a version (D9 in docs/plans/marketplace-service.md), so a
 * merge that bumps nothing does not rebuild and re-sign the catalog.
 *
 * Tags are read from the local clone (`git tag`), so the workflow checks out with `fetch-depth: 0`.
 *
 * Usage: node scripts/find-unreleased.mjs
 *   prints one `<plugin>-v<version>` / `skill-<name>-v<version>` tag per line (nothing when everything is released)
 *   exit 1 and an error on stderr when a version cannot be read
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { listPluginNames, releaseTagFor } from "./lib/plugin-package.mjs";
import { listSkillNames, skillReleaseTagFor } from "./lib/skill-package.mjs";
import { readSkillVersion } from "./lib/skill-release.mjs";

/**
 * The release tags this commit's plugins and skills need that do not exist yet.
 *
 * @param options - Inputs
 * @param options.plugins - `{name, version}` of every plugin (object[])
 * @param options.skills - `{name, version}` of every skill (object[])
 * @param options.existingTags - Tags that exist (Set<string>)
 * @returns Missing tags, plugins first, each list sorted (string[])
 */
export function findUnreleasedTags({ plugins, skills, existingTags }) {
  const pluginTags = plugins.map(({ name, version }) => releaseTagFor(name, version)).filter((tag) => !existingTags.has(tag)).sort();
  const skillTags = skills.map(({ name, version }) => skillReleaseTagFor(name, version)).filter((tag) => !existingTags.has(tag)).sort();
  return [...pluginTags, ...skillTags];
}

function readLocalTags(repositoryRoot) {
  const result = spawnSync("git", ["tag", "--list"], { cwd: repositoryRoot, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git tag failed: ${result.stderr.trim()}`);
  return new Set(result.stdout.split("\n").map((tag) => tag.trim()).filter(Boolean));
}

function readPluginVersion(pluginName, repositoryRoot) {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, pluginName, "graphrt-plugin.json"), "utf8"));
  if (typeof manifest.version !== "string" || manifest.version === "") throw new Error(`${pluginName}/graphrt-plugin.json has no version`);
  return manifest.version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const plugins = listPluginNames().map((name) => ({ name, version: readPluginVersion(name, REPO_ROOT) }));
    const skills = listSkillNames(REPO_ROOT).map((name) => ({ name, version: readSkillVersion(name, REPO_ROOT) }));
    for (const tag of findUnreleasedTags({ plugins, skills, existingTags: readLocalTags(REPO_ROOT) })) console.log(tag);
  } catch (error) {
    console.error(`find-unreleased: ${error.message}`);
    process.exit(1);
  }
}
