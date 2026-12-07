/**
 * Checks the Markdown of the repository (README, CONTRIBUTING, docs/, skills/ and every plugin's README and
 * guides) for links that go nowhere: a relative file link whose target does not exist, and a `#anchor` that no
 * heading of the target file produces. External links are not fetched (CI must not depend on other sites).
 *
 * Usage: node scripts/check-docs-links.mjs   (exit 1 and the list of broken links when any)
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { REPO_ROOT } from "./plugins.mjs";
import { listFiles } from "./lib/plugin-quality.mjs";

const LINK_PATTERN = /\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/**
 * The anchors GitHub makes for the headings of a Markdown text.
 *
 * @param markdown - File text (string)
 * @returns Anchor ids (Set<string>)
 */
function headingAnchors(markdown) {
  const anchors = new Set();
  const used = new Map();
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const heading = inFence ? null : /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const base = heading[1].toLowerCase().replace(/`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-");
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

const markdownFiles = listFiles(REPO_ROOT).filter((file) => file.endsWith(".md") && !relative(REPO_ROOT, file).startsWith("docs/superpowers"));
const problems = [];
for (const file of markdownFiles) {
  const text = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "");
  for (const [, target] of text.matchAll(LINK_PATTERN)) {
    if (/^(https?:|mailto:)/.test(target)) continue;
    const [pathPart, anchor] = target.split("#");
    const targetFile = pathPart === "" ? file : resolve(dirname(file), decodeURIComponent(pathPart));
    const where = `${relative(REPO_ROOT, file)}: (${target})`;
    if (!targetFile.startsWith(REPO_ROOT) || !existsSync(targetFile)) {
      problems.push(`${where} points at a file that does not exist`);
    } else if (anchor && targetFile.endsWith(".md") && !headingAnchors(readFileSync(targetFile, "utf8")).has(anchor)) {
      problems.push(`${where} has no heading with that anchor`);
    }
  }
}
if (problems.length > 0) {
  console.error(`Broken documentation links:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.error(`${markdownFiles.length} Markdown files: every relative link and anchor resolves.`);
