/**
 * youtube-api plugin definition: the authenticated YouTube channel, its videos,
 * comments and live chat through the YouTube Data API v3.
 *
 * Agent policy (README "Agent policy"): comments, replies, comment edits and live chat messages need
 * YOUTUBE_TOOL_ALLOW_SEND=1 as tools; update_video_metadata and set_comment_moderation_status need
 * YOUTUBE_TOOL_ALLOW_EDIT=1; delete_video and delete_comment are node only.
 */
import { applyAgentPolicy, makeNodeOnly, requireToolOptIn, wrapEach } from "./lib/agent-send-policy.mjs";
import { createYouTubeClient } from "./lib/client.mjs";
import { resolveYouTubeCredentials } from "./lib/oauth.mjs";
import { createApiRequestOperation } from "./lib/shared/api-request-operation.mjs";
import { commentOperations } from "./operations/comments.mjs";
import { liveChatOperations } from "./operations/live-chat.mjs";
import { videoOperations } from "./operations/videos.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

export const SEND_OPT_IN_ENV = "YOUTUBE_TOOL_ALLOW_SEND";
export const EDIT_OPT_IN_ENV = "YOUTUBE_TOOL_ALLOW_EDIT";
export const TOOL_SEND_OPERATIONS = ["post_comment", "reply_to_comment", "update_comment", "send_live_chat_message"];
export const TOOL_EDIT_OPERATIONS = ["update_video_metadata", "set_comment_moderation_status"];
export const NODE_ONLY_DELETES = ["delete_video", "delete_comment"];

const AGENT_POLICY = {
  ...wrapEach(TOOL_SEND_OPERATIONS, requireToolOptIn(SEND_OPT_IN_ENV)),
  ...wrapEach(TOOL_EDIT_OPERATIONS, requireToolOptIn(EDIT_OPT_IN_ENV)),
  ...wrapEach(NODE_ONLY_DELETES, makeNodeOnly),
};

const basePluginDefinition = {
  name: "youtube-api",
  version: "1.0.0-beta.1",
  description: "YouTube channel, videos, comments and live chat via the official YouTube Data API v3",
  toolUserToken: { credentialEnv: ["YOUTUBE_REFRESH_TOKEN", "YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET"] },
  tokenEnv: "YOUTUBE_ACCESS_TOKEN",
  extraEnv: ["YOUTUBE_REFRESH_TOKEN", "YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET", SEND_OPT_IN_ENV, EDIT_OPT_IN_ENV],
  resolveAccessToken: resolveYouTubeCredentials,
  createClient: createYouTubeClient,
  operations: applyAgentPolicy([
    ...videoOperations,
    ...commentOperations,
    ...liveChatOperations,
    createApiRequestOperation({ apiName: "YouTube Data API", examplePath: "/playlists" }),
  ], AGENT_POLICY),
};

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: [
    "get_my_channel", "list_my_videos", "get_videos", "list_comment_threads", "list_comment_replies",
    "list_live_chat_messages", "api_request",
  ],
  write: ["update_video_metadata", "set_comment_moderation_status"],
  send: ["post_comment", "reply_to_comment", "update_comment", "send_live_chat_message"],
});
