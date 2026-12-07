import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

async function run(operationName, args, { source = "tool", environment = {}, responses = [{ status: 201, body: { id: 1 } }] } = {}) {
  const recordingFetch = createRecordingFetch(responses);
  const runner = createOperationRunner(pluginDefinition, { GITHUB_TOKEN: "ghp_test", ...environment }, { fetchImpl: recordingFetch });
  return { result: await runner(operationName, args, { source }), calls: recordingFetch.calls };
}

const commentArgs = { owner: "acme", repo: "api", issue_number: 7, body: "hi" };
const writeAllowed = { GITHUB_TOOL_ALLOW_WRITE: "1" };

test("tool writes need the repository in GITHUB_TOOL_ALLOWED_REPOS", async () => {
  await assert.rejects(run("create_issue_comment", commentArgs, { environment: writeAllowed }), (error) => error.kind === "permission_denied" && error.message.includes("GITHUB_TOOL_ALLOWED_REPOS"));
  await assert.rejects(
    run("create_issue_comment", { ...commentArgs, repo: "public-site" }, { environment: { ...writeAllowed, GITHUB_TOOL_ALLOWED_REPOS: "acme/api" } }),
    (error) => error.kind === "permission_denied" && error.message.includes("acme/public-site"),
  );
  const listed = await run("create_issue_comment", { ...commentArgs, owner: "ACME" }, { environment: { ...writeAllowed, GITHUB_TOOL_ALLOWED_REPOS: "acme/web, acme/api" } });
  assert.equal(listed.calls.length, 1);
  const anyRepo = await run("create_pull", { owner: "o", repo: "r", pr_title: "x", head: "h", base: "main" }, { environment: { ...writeAllowed, GITHUB_TOOL_ALLOWED_REPOS: "*" } });
  assert.equal(anyRepo.calls.length, 1);
});

test("workflow nodes write to any repository without the allowlist", async () => {
  const { calls } = await run("create_issue_comment", commentArgs, { source: "node" });
  assert.equal(calls.length, 1);
});

test("workflow re-runs need GITHUB_TOOL_ALLOW_CI (not the write opt-in) and a listed repository", async () => {
  const rerunArgs = { owner: "acme", repo: "api", run_id: 5 };
  await assert.rejects(run("rerun_workflow_run", rerunArgs, { environment: { ...writeAllowed, GITHUB_TOOL_ALLOWED_REPOS: "*" } }), (error) => error.message.includes("GITHUB_TOOL_ALLOW_CI"));
  await assert.rejects(run("rerun_failed_jobs", rerunArgs, { environment: { GITHUB_TOOL_ALLOW_CI: "1" } }), (error) => error.message.includes("GITHUB_TOOL_ALLOWED_REPOS"));
  const { calls } = await run("rerun_failed_jobs", rerunArgs, { environment: { GITHUB_TOOL_ALLOW_CI: "1", GITHUB_TOOL_ALLOWED_REPOS: "acme/api" } });
  assert.equal(calls.length, 1);
});

test("tools may not enable debug logging on re-runs (debug logs can print secrets)", async () => {
  const environment = { GITHUB_TOOL_ALLOW_CI: "1", GITHUB_TOOL_ALLOWED_REPOS: "*" };
  for (const operationName of ["rerun_workflow_run", "rerun_failed_jobs"]) {
    await assert.rejects(run(operationName, { owner: "acme", repo: "api", run_id: 5, enable_debug_logging: true }, { environment }), (error) => error.kind === "permission_denied" && error.message.includes("enable_debug_logging"));
  }
  const { calls } = await run("rerun_workflow_run", { owner: "acme", repo: "api", run_id: 5, enable_debug_logging: true }, { source: "node" });
  assert.deepEqual(calls[0].json, { enable_debug_logging: true });
});

for (const blockedPath of [
  "/repos/o/r/actions/variables",
  "/repos/o/r/actions/variables/API_URL",
  "/repos/o/r/environments/prod/variables",
  "/orgs/acme/actions/variables",
  "/repos/o/r/hooks",
  "/repos/o/r/hooks/1/config",
  "/orgs/acme/hooks",
  "/repos/o/r/actions/%2576ariables",
  "/repos/o/r/x/../hooks",
  "/repos/o/r/HOOKS",
]) {
  test(`tools cannot reach ${blockedPath} through api_request`, async () => {
    await assert.rejects(run("api_request", { path: blockedPath }), (error) => error.kind === "permission_denied");
  });
}

test("other GET paths stay open to tools through api_request", async () => {
  const { calls } = await run("api_request", { path: "/repos/o/r/branches" }, { responses: [{ body: [] }] });
  assert.equal(calls.length, 1);
});

test("manifest effects: reads are read, comments are send, other tool writes are write, and every tool has one", async () => {
  const { buildManifest } = await import("../lib/shared/operations.mjs");
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.min_graphrt_version, "0.7.0");
  const effectsByName = Object.fromEntries(manifest.tools.map((tool) => [tool.name, tool.effects]));
  for (const tool of manifest.tools) assert.ok(Array.isArray(tool.effects) && tool.effects.length > 0, tool.name);
  assert.deepEqual(effectsByName.create_issue_comment, ["send"]);
  assert.deepEqual(effectsByName.create_pull_review_comment, ["send"]);
  for (const name of ["create_issue", "update_issue", "create_pull", "rerun_workflow_run", "rerun_failed_jobs", "mark_notification_read"]) assert.deepEqual(effectsByName[name], ["write"], name);
  for (const name of ["get_repo", "get_contents", "search_code", "api_request", "list_notifications"]) assert.deepEqual(effectsByName[name], ["read"], name);
  for (const nodeOnlyName of ["merge_pull", "create_or_update_file", "create_release", "delete_release", "wait_for_release"]) assert.equal(nodeOnlyName in effectsByName, false, nodeOnlyName);
});

test("an owner or repository that is a dot segment is refused, and an encoded slash stays inside one path segment", async () => {
  await assert.rejects(run("get_repo", { owner: "..", repo: "x" }), (error) => error.kind === "invalid_input");
  const { calls } = await run("get_repo", { owner: "acme", repo: "api/../../orgs" }, { responses: [{ body: {} }] });
  assert.equal(calls[0].url, "https://api.github.com/repos/acme/api%2F..%2F..%2Forgs");
});

test("an agent cannot write to a repository that only matches the allowlist after trimming or case changes of a different name", async () => {
  const environment = { GITHUB_TOOL_ALLOW_WRITE: "1", GITHUB_TOOL_ALLOWED_REPOS: "acme/api" };
  await assert.rejects(run("create_issue", { owner: "acme", repo: "api-private", issue_title: "x" }, { environment }), (error) => error.kind === "permission_denied");
  await assert.rejects(run("create_issue", { owner: "acme-corp", repo: "api", issue_title: "x" }, { environment }), (error) => error.kind === "permission_denied");
  await assert.rejects(run("create_issue", { owner: "acme/api", repo: "x", issue_title: "x" }, { environment }), (error) => error.kind === "permission_denied");
});

test("an allowlist of only * or only blanks: blank refuses, * allows", async () => {
  const base = { GITHUB_TOOL_ALLOW_WRITE: "1" };
  await assert.rejects(run("create_issue", { owner: "a", repo: "b", issue_title: "x" }, { environment: { ...base, GITHUB_TOOL_ALLOWED_REPOS: " , " } }), (error) => error.kind === "permission_denied");
  const { calls } = await run("create_issue", { owner: "a", repo: "b", issue_title: "x" }, { environment: { ...base, GITHUB_TOOL_ALLOWED_REPOS: "*" } });
  assert.equal(calls.length, 1);
});
