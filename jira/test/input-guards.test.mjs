import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

const environment = { JIRA_SITE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "ana@acme.test", JIRA_API_TOKEN: "fake-token", JIRA_TOOL_ALLOW_WRITE: "1" };

async function callWithoutRequest(operationName, args) {
  const recordingFetch = createRecordingFetch([{ body: {} }]);
  const run = createOperationRunner(pluginDefinition, environment, { fetchImpl: recordingFetch });
  await assert.rejects(run(operationName, args, { source: "tool" }), (error) => error.kind === "invalid_input");
  assert.equal(recordingFetch.calls.length, 0, `${operationName} sent a request`);
}

test("blank keys, JQL and summaries are refused before any request", async () => {
  await callWithoutRequest("get_issue", { issue_key: "  " });
  await callWithoutRequest("get_project", { project_key: " " });
  await callWithoutRequest("search_issues", { jql: "   " });
  await callWithoutRequest("create_issue", { project_key: "OPS", issue_type: "Task", summary: "  " });
  await callWithoutRequest("transition_issue", { issue_key: "OPS-1", transition_id: " " });
});

test("due_date must be a real YYYY-MM-DD date", async () => {
  await callWithoutRequest("update_issue", { issue_key: "OPS-1", due_date: "tomorrow" });
  await callWithoutRequest("update_issue", { issue_key: "OPS-1", due_date: "2026-02-31" });
  const recordingFetch = createRecordingFetch([{ status: 204 }]);
  await createOperationRunner(pluginDefinition, environment, { fetchImpl: recordingFetch })("update_issue", { issue_key: "OPS-1", due_date: "2026-03-31" }, { source: "tool" });
  assert.deepEqual(recordingFetch.calls[0].json, { fields: { duedate: "2026-03-31" } });
});

test("ADF must be a doc", async () => {
  await callWithoutRequest("add_comment", { issue_key: "OPS-1", body: { foo: 1 } });
  await callWithoutRequest("create_issue", { project_key: "OPS", issue_type: "Task", summary: "x", description: [] });
});

test("find_assignable_users needs a project or an issue", async () => {
  await callWithoutRequest("find_assignable_users", { query: "ana" });
  const recordingFetch = createRecordingFetch([{ body: [] }]);
  await createOperationRunner(pluginDefinition, environment, { fetchImpl: recordingFetch })("find_assignable_users", { issue_key: "OPS-1" }, { source: "tool" });
  assert.equal(recordingFetch.calls[0].query.issueKey, "OPS-1");
});
