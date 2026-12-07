import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { isAllowedReadPath, normalizeApiPath } from "../lib/api-request-policy.mjs";
import { pluginDefinition } from "../definition.mjs";

const TOKEN = "pk_test_0001";

async function runOperation(operationName, args, { responses = [{ body: {} }], source = "tool", environment = {} } = {}) {
  const recordingFetch = createRecordingFetch(responses);
  const run = createOperationRunner(pluginDefinition, { CLICKUP_API_TOKEN: TOKEN, ...environment }, { fetchImpl: recordingFetch });
  const outcome = await run(operationName, args, { source }).then((output) => ({ output }), (error) => ({ error }));
  return { ...outcome, calls: recordingFetch.calls };
}

test("the personal token is sent in Authorization without a Bearer prefix", async () => {
  const { calls } = await runOperation("get_user", {}, { responses: [{ body: { user: { id: 1 } } }] });
  assert.equal(calls[0].headers.authorization, TOKEN);
});

test("ClickUp {err, ECODE} errors map to auth_error and permission_denied", async () => {
  const revoked = await runOperation("list_teams", {}, { responses: [{ status: 401, body: { err: "Token invalid", ECODE: "OAUTH_025" } }] });
  assert.equal(revoked.error.kind, "auth_error");
  assert.match(revoked.error.message, /Token invalid/);
  const teamDenied = await runOperation("list_teams", {}, { responses: [{ status: 401, body: { err: "Team not authorized", ECODE: "OAUTH_027" } }] });
  assert.equal(teamDenied.error.kind, "permission_denied");
});

test("list_tasks pages start at 0 and an empty page ends the listing", async () => {
  const first = await runOperation("list_tasks", { list_id: "l1" }, { responses: [{ body: { tasks: [{ id: "t1" }], last_page: false } }] });
  assert.equal(new URL(first.calls[0].url).searchParams.get("page"), null);
  assert.equal(first.output.next_cursor, "1");
  const second = await runOperation("list_tasks", { list_id: "l1", cursor: "1" }, { responses: [{ body: { tasks: [], last_page: true } }] });
  assert.equal(new URL(second.calls[0].url).searchParams.get("page"), "1");
  assert.equal(second.output.next_cursor, null);
});

test("delete_task is not offered to agent tools", async () => {
  const { error, calls } = await runOperation("delete_task", { task_id: "t1" });
  assert.equal(error.kind, "invalid_input");
  assert.equal(calls.length, 0);
});

test("api_request as a tool reaches allowed reads only", async () => {
  const allowed = await runOperation("api_request", { path: "/list/l1/member" }, { responses: [{ body: { members: [] } }] });
  assert.equal(allowed.error, undefined);
  for (const refusedPath of ["/team/9001/webhook", "/Team/9001/Webhook.json", "/task/t1/../../team/1/webhook", "/team/9001/customroles", "/team/9001/user/5"]) {
    const refused = await runOperation("api_request", { path: refusedPath });
    assert.equal(refused.error?.kind, "permission_denied", refusedPath);
    assert.equal(refused.calls.length, 0);
  }
});

test("api_request from a workflow node is not limited by the read allowlist", async () => {
  const { error } = await runOperation("api_request", { path: "/team/9001/webhook" }, { source: "node", responses: [{ body: { webhooks: [] } }] });
  assert.equal(error, undefined);
});

test("normalizeApiPath strips queries, case, trailing slashes and .json, and refuses dot segments", () => {
  assert.equal(normalizeApiPath("/Task/9hz/Comment.json?start=1"), "/task/9hz/comment");
  assert.equal(normalizeApiPath("/task/9hz/"), "/task/9hz");
  assert.equal(normalizeApiPath("/task/%2E%2E/x"), null);
  assert.equal(normalizeApiPath("/task/%E0%A4%A"), null);
  assert.equal(isAllowedReadPath("/team"), true);
  assert.equal(isAllowedReadPath("/team/1/time_entries"), true);
  assert.equal(isAllowedReadPath("/team/1/webhook"), false);
});

test("create_task, update_task and add_comment are refused for tools without CLICKUP_TOOL_ALLOW_WRITE=1", async () => {
  const calls = {
    create_task: { list_id: "l1", name: "Ship" },
    update_task: { task_id: "t1", status: "complete" },
    add_comment: { task_id: "t1", comment_text: "Done" },
  };
  for (const [operationName, args] of Object.entries(calls)) {
    const refused = await runOperation(operationName, args);
    assert.notEqual(refused.error, undefined, operationName);
    assert.match(refused.error.message, /CLICKUP_TOOL_ALLOW_WRITE/, operationName);
    assert.equal(refused.calls.length, 0, operationName);
    const allowed = await runOperation(operationName, args, { environment: { CLICKUP_TOOL_ALLOW_WRITE: "1" } });
    assert.equal(allowed.error, undefined, operationName);
    assert.equal(allowed.calls.length, 1, operationName);
    const fromNode = await runOperation(operationName, args, { source: "node" });
    assert.equal(fromNode.error, undefined, operationName);
  }
});

test("api_request as a tool cannot POST a task or comment around the write opt-in", async () => {
  const { error, calls } = await runOperation("api_request", { method: "POST", path: "/list/l1/task", body: { name: "x" } });
  assert.notEqual(error, undefined);
  assert.equal(calls.length, 0);
});

test("a create that fails with 500 is not retried", async () => {
  const { error, calls } = await runOperation("create_task", { list_id: "l1", name: "Ship" }, {
    source: "node",
    responses: [{ status: 500, body: { err: "boom", ECODE: "X" } }, { body: { id: "t1" } }],
  });
  assert.notEqual(error, undefined);
  assert.equal(calls.length, 1);
});
