import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

async function runDrive(operationName, args, responses = [{ body: { id: "a", files: [] } }], source = "tool") {
  const recordingFetch = createRecordingFetch(responses);
  const run = createOperationRunner(pluginDefinition, { GOOGLE_ACCESS_TOKEN: "fake-token", GOOGLE_DRIVE_TOOL_FOLDER_ALLOWLIST: "*" }, { fetchImpl: recordingFetch, resolveHostAddresses: async () => ["93.184.216.34"] });
  const outcome = await run(operationName, args, { source }).then((output) => ({ output }), (error) => ({ error }));
  return { ...outcome, calls: recordingFetch.calls };
}

test("blank names are refused before any request", async () => {
  for (const [operationName, args] of [["create_folder", { name: "  " }], ["copy_file", { file_id: "a", name: "   " }], ["update_file", { file_id: "a", name: " " }]]) {
    const { error, calls } = await runDrive(operationName, args);
    assert.equal(error?.kind, "invalid_input", operationName);
    assert.match(error.message, /blank/);
    assert.equal(calls.length, 0);
  }
});

test("update_file with nothing to change is refused (empty strings count as not given)", async () => {
  const nothing = await runDrive("update_file", { file_id: "a" });
  assert.equal(nothing.error?.kind, "invalid_input");
  assert.match(nothing.error.message, /Nothing to change/);
  assert.equal(nothing.calls.length, 0);
  const emptyOnly = await runDrive("update_file", { file_id: "a", description: "" });
  assert.equal(emptyOnly.error?.kind, "invalid_input");
  const starred = await runDrive("update_file", { file_id: "a", starred: false });
  if (starred.error) throw starred.error;
});

test("a file id cannot add path segments", async () => {
  const { calls } = await runDrive("get_file", { file_id: "a/../drives" });
  assert.equal(new URL(calls[0].url).pathname, "/drive/v3/files/a%2F..%2Fdrives");
});

test("list_files and search_files still page with a cursor", async () => {
  const { output, calls } = await runDrive("list_files", { limit: 5, cursor: "tok1" }, [{ body: { files: [], nextPageToken: "tok2" } }]);
  assert.equal(output.next_cursor, "tok2");
  assert.equal(calls[0].query.pageToken, "tok1");
  assert.equal(calls[0].query.pageSize, "5");
});

test("a numeric limit sent as a string works, junk and 0 are refused", async () => {
  const text = await runDrive("search_files", { limit: "10" });
  assert.equal(text.calls[0].query.pageSize, "10");
  for (const limit of ["abc", 0]) assert.equal((await runDrive("list_files", { limit })).error?.kind, "invalid_input");
});

test("tools carry effects: reads and writes only, nothing sends or pays", () => {
  const tools = buildManifest(pluginDefinition).tools;
  const effectsByName = Object.fromEntries(tools.map((tool) => [tool.name, tool.effects]));
  for (const readName of ["get_about", "list_files", "search_files", "get_file", "export_file", "download_file", "list_permissions", "list_drives", "api_request"]) assert.deepEqual(effectsByName[readName], ["read"], readName);
  for (const writeName of ["create_folder", "copy_file", "update_file", "upload_file"]) assert.deepEqual(effectsByName[writeName], ["write"], writeName);
  assert.equal(tools.some((tool) => tool.effects?.some((effect) => effect === "send" || effect === "pay")), false);
});

test("api_request as a tool is GET-only", async () => {
  const { error, calls } = await runDrive("api_request", { method: "POST", path: "/files", body: { name: "x" } });
  assert.equal(error?.kind, "permission_denied");
  assert.equal(calls.length, 0);
});

test("401 maps to auth_error and 404 to not_found without a retry", async () => {
  const unauthorized = await runDrive("get_file", { file_id: "a" }, [{ status: 401, body: { error: { code: 401, message: "Invalid Credentials", errors: [{ reason: "authError" }] } } }]);
  assert.equal(unauthorized.error.kind, "auth_error");
  assert.equal(unauthorized.calls.length, 1);
  const missing = await runDrive("get_file", { file_id: "a" }, [{ status: 404, body: { error: { code: 404, message: "File not found: a.", errors: [{ reason: "notFound" }] } } }]);
  assert.equal(missing.error.kind, "not_found");
});

test("write calls are not retried after a 5xx (create_folder, copy_file)", async () => {
  for (const [operationName, args] of [["create_folder", { name: "x" }], ["copy_file", { file_id: "a" }]]) {
    const { error, calls } = await runDrive(operationName, args, [{ status: 503, headers: { "retry-after": "0" }, body: { error: { code: 503, message: "Backend Error" } } }, { body: { id: "x" } }]);
    assert.equal(calls.length, 1, operationName);
    assert.equal(error.retryable, false);
    assert.match(error.message, /outcome unknown/);
  }
});
