import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";

/**
 * Reads the path patterns of the `wasm` filter in ci.yml: the list under the `filters` of the step with `id: wasm`.
 * Pull requests run the WebAssembly job only when they touch one of them.
 *
 * @returns The quoted patterns, in file order (string[])
 */
function readWasmFilterPatterns() {
  const workflowText = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const stepStart = workflowText.indexOf("id: wasm\n");
  assert.notEqual(stepStart, -1, "ci.yml has no step with `id: wasm`");
  const patterns = [];
  let inWasmFilter = false;
  for (const line of workflowText.slice(stepStart).split("\n").slice(1)) {
    if (/^\s+wasm:\s*$/.test(line)) {
      inWasmFilter = true;
      continue;
    }
    if (!inWasmFilter) continue;
    const patternMatch = /^\s+- '([^']+)'\s*$/.exec(line);
    if (!patternMatch) break;
    patterns.push(patternMatch[1]);
  }
  return patterns;
}

test("the ci.yml wasm path filter covers every plugin with a WebAssembly build", () => {
  const patterns = readWasmFilterPatterns();
  const builtPlugins = Object.keys(JSON.parse(readFileSync(join(REPO_ROOT, "wasm", "builds.json"), "utf8")));
  assert.ok(builtPlugins.length > 0, "wasm/builds.json lists no plugins");
  for (const required of ["wasm/**", "shared/**", ".github/workflows/ci.yml", ...builtPlugins.map((pluginName) => `${pluginName}/**`)]) {
    assert.ok(patterns.includes(required), `ci.yml wasm filter is missing '${required}'`);
  }
});

test("the ci.yml gate job `ci-ok` waits for every other job and always reports", () => {
  const workflowText = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const jobsStart = workflowText.indexOf("\njobs:\n");
  assert.notEqual(jobsStart, -1, "ci.yml has no `jobs:` section");
  const jobsText = workflowText.slice(jobsStart);
  const jobIds = [...jobsText.matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)].map((jobMatch) => jobMatch[1]);
  assert.ok(jobIds.includes("ci-ok"), "ci.yml has no `ci-ok` job");

  const gateText = jobsText.slice(jobsText.indexOf("\n  ci-ok:\n"));
  // The ruleset requires the check by this name, so it must not change.
  assert.match(gateText, /^ {4}name: ci-ok$/m);
  assert.match(gateText, /^ {4}if: \$\{\{ always\(\) \}\}$/m);
  const needsMatch = /^ {4}needs: \[([^\]]*)\]$/m.exec(gateText);
  assert.ok(needsMatch, "`ci-ok` has no inline `needs` list");
  const neededJobIds = needsMatch[1].split(",").map((jobId) => jobId.trim());
  assert.deepEqual(
    [...neededJobIds].sort(),
    jobIds.filter((jobId) => jobId !== "ci-ok").sort(),
    "`ci-ok` must need every other job in ci.yml",
  );
  assert.match(workflowText, /^ {2}merge_group:\s*$/m, "ci.yml must run for merge queue entries");
});

test("the release workflow tells skill tags from plugin tags and never treats a skill as a plugin", () => {
  const workflowText = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  const skillBranchStart = workflowText.indexOf('elif [ "$EVENT_NAME" = "push" ] && [[ "$REF_NAME" == skill-* ]]; then');
  const pluginBranchStart = workflowText.indexOf('elif [ "$EVENT_NAME" = "push" ]; then');
  assert.ok(skillBranchStart !== -1 && pluginBranchStart > skillBranchStart, "a skill-<name>-v<version> tag is handled before the plugin branch");
  const skillBranch = workflowText.slice(skillBranchStart, pluginBranchStart);
  assert.match(skillBranch, /node scripts\/read-skill-version\.mjs "\$skill_name"/);
  assert.match(skillBranch, /mode=skills/);
  assert.match(workflowText, /if \[ "\$MODE" = "skills" \]; then\n\s+publish_args\+=\(--skills-only\)/);
  assert.doesNotMatch(skillBranch, /read-manifest-version/);
  // The tag text only ever reaches scripts as a quoted argument, never as code.
  assert.doesNotMatch(workflowText, /node -e/);
});

test("a merge to main publishes only unreleased versions, and the publish job holds the signing key environment", () => {
  const workflowText = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(workflowText, /^ {4}branches: \[main\]$/m, "a push to main triggers the release");
  assert.match(workflowText, /^ {4}environment: catalog-release$/m, "the publish job runs in the catalog-release environment");
  assert.equal(workflowText.match(/^ {4}environment:/gm).length, 1, "only the publish job has an environment");
  const branchStart = workflowText.indexOf('if [ "$EVENT_NAME" = "push" ] && [ "$REF_TYPE" = "branch" ]; then');
  const skillBranchStart = workflowText.indexOf('elif [ "$EVENT_NAME" = "push" ] && [[ "$REF_NAME" == skill-* ]]; then');
  assert.ok(branchStart !== -1 && skillBranchStart > branchStart, "a branch push is handled before the tag branches");
  const branchBlock = workflowText.slice(branchStart, skillBranchStart);
  assert.match(branchBlock, /node scripts\/find-unreleased\.mjs/);
  assert.match(branchBlock, /mode=nothing/, "a push that bumps nothing releases nothing");
});

test("the marketplace upload sits behind MARKETPLACE_PUBLISH, after the static catalog, and the weekly run only re-signs", () => {
  const workflowText = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  const publishAt = workflowText.indexOf('node scripts/publish-plugins.mjs "${publish_args[@]}"');
  const uploadAt = workflowText.indexOf("node scripts/marketplace-publish.mjs publish");
  assert.ok(publishAt !== -1 && uploadAt > publishAt, "the marketplace upload runs after the static catalog publish");
  assert.match(workflowText, /if: vars\.MARKETPLACE_PUBLISH == '1' && steps\.publish\.outputs\.published == 'true'/);
  assert.match(workflowText, /node scripts\/marketplace-publish\.mjs compare --seq "\$SEQ"/);
  assert.match(workflowText, /if: vars\.MARKETPLACE_PUBLISH == '1' && \(github\.event_name == 'schedule' \|\| steps\.publish\.outputs\.state_changed == 'true'\)\n\s+env:[\s\S]*?marketplace-publish\.mjs refresh/);
  assert.match(workflowText, /git diff --quiet "\$BEFORE_SHA" HEAD -- marketplace-state\.json marketplace-auto-yanks\.json community-auto-updates\.json/, "a merged state change, or a merged automatic version, re-signs the head");
  assert.match(workflowText, /- "community-auto-updates\.json"/, "a merge of the file triggers the release");
  assert.match(workflowText, /if \[ "\$STATE_CHANGED" = "true" \]; then\n\s+echo "state_changed=true" >> "\$GITHUB_OUTPUT"/, "a state-only run does not publish to the marketplace, it only re-signs");
  assert.match(workflowText, /- "marketplace-state\.json"/);
  const publishStep = workflowText.slice(workflowText.indexOf("      - name: Publish\n"), workflowText.indexOf("      - name: Publish to the marketplace"));
  assert.match(publishStep, /if: github\.event_name != 'schedule'/);
});

test("an existing release that was refused (exit code 3) does not stop the marketplace, and the last step fails the run so that it is seen (F1)", () => {
  const workflowText = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  const publishStep = workflowText.slice(workflowText.indexOf("      - name: Publish\n"), workflowText.indexOf("      - name: Publish to the marketplace"));
  assert.match(publishStep, /node scripts\/publish-plugins\.mjs "\$\{publish_args\[@\]\}" \|\| status=\$\?/);
  assert.match(publishStep, /if \[ "\$status" = "3" \] \|\| \[ "\$status" = "4" \]; then\n\s+echo "refused=true" >> "\$GITHUB_OUTPUT"\n\s+elif \[ "\$status" != "0" \]; then\n\s+exit "\$status"/, "only exit codes 3 and 4 are let through; any other failure fails the step");
  assert.match(publishStep, /if \[ "\$AUTO_CHANGED" = "true" \] && \[ "\$status" != "4" \]; then echo "published=true"/, "after exit code 4 nothing is published to the marketplace from the catalog that was not built");
  assert.match(publishStep, /elif \[ "\$status" != "4" \]; then\n\s+echo "published=true"/);
  assert.match(workflowText, /name: Re-sign the marketplace head\n\s+if: vars\.MARKETPLACE_PUBLISH == '1' && \(github\.event_name == 'schedule' \|\| steps\.publish\.outputs\.state_changed == 'true'\)/, "a yank still reaches the head after exit code 4");
  const lastStep = workflowText.slice(workflowText.lastIndexOf("      - name: "));
  assert.match(lastStep, /^ {6}- name: Fail the run when a release was refused\n\s+if: always\(\) && steps\.publish\.outputs\.refused == 'true'\n[^]*exit 1/);
  const publishScript = readFileSync(join(REPO_ROOT, "scripts", "publish-plugins.mjs"), "utf8");
  assert.match(publishScript, /const REFUSED_RELEASE_EXIT_CODE = 3;/);
  assert.match(publishScript, /const CATALOG_LOSS_EXIT_CODE = 4;/);
});

test("the tag listing that tells a first run from a deleted catalog reads every page of tags (F1 follow-up)", () => {
  const publishScript = readFileSync(join(REPO_ROOT, "scripts", "publish-plugins.mjs"), "utf8");
  assert.match(publishScript, /matching-refs\/tags\/`, "--paginate", "--jq"/);
});

test("R-4: a community plugin left out because the catalog is full does not stop the release, but the run is red (the exit code of a refused release)", () => {
  const publishScript = readFileSync(join(REPO_ROOT, "scripts", "publish-plugins.mjs"), "utf8");
  assert.match(publishScript, /if \(sizeLeftOut\.length > 0\) \{[^]*?process\.exitCode = REFUSED_RELEASE_EXIT_CODE;/);
});
