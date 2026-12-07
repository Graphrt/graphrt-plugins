import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { clearOAuthTokenCache } from "../lib/shared/rest-oauth.mjs";
import { pluginDefinition } from "../definition.mjs";

const BASE_ENVIRONMENT = { MICROSOFT_CLIENT_ID: "client-1", MICROSOFT_CLIENT_SECRET: "client-secret-1", MICROSOFT_REFRESH_TOKEN: "refresh-token-1" };

async function runApiRequest(args, { source = "tool", environment = {} } = {}) {
  clearOAuthTokenCache();
  const tokenResponses = source === "tool" ? [{ body: { access_token: "graph-access-1", expires_in: 3600 } }] : [];
  const recordingFetch = createRecordingFetch([...tokenResponses, { body: { value: [] } }]);
  const run = createOperationRunner(pluginDefinition, { ...BASE_ENVIRONMENT, ...environment }, { fetchImpl: recordingFetch });
  const callArgs = source === "node" ? { ...args, access_token: "graph-node-token-1" } : args;
  const outcome = await run("api_request", callArgs, { source }).then((output) => ({ output }), (error) => ({ error }));
  return { ...outcome, calls: recordingFetch.calls.filter((call) => call.url.startsWith("https://graph.microsoft.com")) };
}

test("tool api_request reaches teams, channels and chats", async () => {
  for (const path of ["/me", "/me/joinedTeams", "/me/chats", "/me/chats/getAllMessages", "/teams/t1/channels", "/teams/t1/channels/19%3Aabc%40thread.tacv2/messages", "/chats/19%3Axyz%40unq.gbl.spaces/messages", "/%54eams/t1"]) {
    const { error, calls } = await runApiRequest({ path });
    assert.equal(error, undefined, path);
    assert.equal(calls.length, 1, path);
  }
});

test("tool api_request refuses mail, calendar, files and path tricks, with no request sent", async () => {
  for (const path of ["/me/messages", "/me/mailFolders/inbox", "/me/calendar/events", "/me/drive/root", "/teams/t1/drive/root/children", "/teams/t1/channels/c1/filesFolder", "/teams/t1/channels/c1/filesFolder/content", "/users/ada@example.com", "/teams", "/me/joinedTeamsX", "/teams/t1/../../me/messages"]) {
    const { error, calls } = await runApiRequest({ path });
    assert.equal(error?.kind, "permission_denied", path);
    assert.equal(calls.length, 0, path);
  }
});

test("tool api_request: MICROSOFT_TEAMS_TOOL_API_EXTRA_PATHS adds paths, nodes are not limited, writes stay refused", async () => {
  const extra = await runApiRequest({ path: "/me/presence" }, { environment: { MICROSOFT_TEAMS_TOOL_API_EXTRA_PATHS: "/me/presence" } });
  assert.equal(extra.error, undefined);
  assert.equal(extra.calls.length, 1);
  const node = await runApiRequest({ path: "/me/messages" }, { source: "node" });
  assert.equal(node.error, undefined);
  assert.equal(node.calls.length, 1);
  const write = await runApiRequest({ path: "/teams/t1/channels/c1/messages", method: "POST", body: { a: 1 } });
  assert.equal(write.error?.kind, "permission_denied");
  assert.equal(write.calls.length, 0);
});
