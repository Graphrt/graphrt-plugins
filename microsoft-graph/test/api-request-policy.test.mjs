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

test("tool api_request reaches the user's profile, mail, calendar and directory", async () => {
  for (const path of ["/me", "/me/messages?$top=5", "/me/mailFolders/inbox/messages", "/me/calendarView?startDateTime=a&endDateTime=b", "/me/events/e1", "/users", "/users/ada@example.com", "/%4De/messages"]) {
    const { error, calls } = await runApiRequest({ path });
    assert.equal(error, undefined, path);
    assert.equal(calls.length, 1, path);
  }
});

test("tool api_request refuses files, Teams, other mailboxes and path tricks, with no request sent", async () => {
  for (const path of ["/me/drive/root/children", "/me/chats", "/me/joinedTeams", "/me/memberOf", "/users/ada@example.com/messages", "/users/ada@example.com/drive", "/teams/t1/channels", "/chats", "/me/messagesX", "/me/messages/../drive", "/me/%2e%2e/drive", "/me\\\\drive"]) {
    const { error, calls } = await runApiRequest({ path });
    assert.equal(error?.kind, "permission_denied", path);
    assert.equal(calls.length, 0, path);
  }
});

test("tool api_request: MICROSOFT_GRAPH_TOOL_API_EXTRA_PATHS adds paths, nodes are not limited, writes stay refused", async () => {
  const extra = await runApiRequest({ path: "/me/people" }, { environment: { MICROSOFT_GRAPH_TOOL_API_EXTRA_PATHS: "/me/people" } });
  assert.equal(extra.error, undefined);
  assert.equal(extra.calls.length, 1);
  const node = await runApiRequest({ path: "/me/drive/root" }, { source: "node" });
  assert.equal(node.error, undefined);
  assert.equal(node.calls.length, 1);
  const write = await runApiRequest({ path: "/me/messages", method: "POST", body: { a: 1 } });
  assert.equal(write.error?.kind, "permission_denied");
  assert.equal(write.calls.length, 0);
});
