/**
 * threads-api plugin definition: profile, posts, publishing and reply
 * moderation through the official Threads API.
 *
 * Agent policy (README "Agent policy"): publishing (posts, replies, quotes) and reposts need
 * THREADS_TOOL_ALLOW_POST=1 as tools, hiding and approving replies need THREADS_TOOL_ALLOW_ENGAGE=1, and
 * delete_thread and token refresh are node only. Reads are free tools; workflow nodes are never limited.
 */
import { applyAgentPolicy, makeNodeOnly, requireToolOptIn, wrapEach } from "./lib/agent-send-policy.mjs";
import { createThreadsClient } from "./lib/client.mjs";
import { createApiRequestOperation } from "./lib/shared/api-request-operation.mjs";
import { postOperations } from "./operations/posts.mjs";
import { profileOperations } from "./operations/profile.mjs";
import { publishOperations } from "./operations/publish.mjs";
import { replyOperations } from "./operations/replies.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

export const POST_OPT_IN_ENV = "THREADS_TOOL_ALLOW_POST";
export const ENGAGE_OPT_IN_ENV = "THREADS_TOOL_ALLOW_ENGAGE";

const AGENT_POLICY = {
  ...wrapEach(["publish_thread", "repost_thread"], requireToolOptIn(POST_OPT_IN_ENV)),
  ...wrapEach(["hide_reply", "approve_pending_reply"], requireToolOptIn(ENGAGE_OPT_IN_ENV)),
  delete_thread: makeNodeOnly,
};

const basePluginDefinition = {
  name: "threads-api",
  // Declared for the plugin sandbox (graphrt plugin-sandbox.md): the one API host this plugin calls, no other program.
  sandbox: { domains: ["graph.threads.net"], exec: false },
  version: "1.0.0-beta.1",
  description: "Threads profiles, posts, publishing, replies, mentions and search via the official Threads API",
  toolUserToken: true,
  tokenEnv: "THREADS_ACCESS_TOKEN",
  extraEnv: [POST_OPT_IN_ENV, ENGAGE_OPT_IN_ENV],
  // Publishing can wait up to 5 minutes per container, plus carousel children.
  limits: { timeout_ms: 420000 },
  createClient: createThreadsClient,
  operations: applyAgentPolicy(
    [
      ...profileOperations,
      ...postOperations,
      ...publishOperations,
      ...replyOperations,
      createApiRequestOperation({ apiName: "Threads API", examplePath: "/me/threads_insights" }),
    ],
    AGENT_POLICY,
  ),
};

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: [
    "get_profile", "lookup_profile", "get_publishing_limit", "list_threads", "list_my_replies", "list_mentions",
    "list_replies", "list_pending_replies", "api_request", "keyword_search",
  ],
  write: ["hide_reply", "approve_pending_reply"],
  send: ["repost_thread", "publish_thread"],
});
