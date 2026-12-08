/**
 * social-publisher plugin definition: posts a video to YouTube Shorts, TikTok and Instagram Reels through the
 * platforms' own official APIs (YouTube Data API v3, TikTok Content Posting API, Instagram Graph API), with OAuth
 * tokens the owner saves once per platform with the connect command (bin/connect.mjs).
 *
 *   publish_video     private/draft by default, a dry run until SOCIAL_PUBLISHER_DRY_RUN=0; agents opt in and post
 *                     privately only
 *   check_publishing  verifies each connection (token, refresh, account, posting limits) without posting
 *
 * The same publishing code (shared/optional/lib/social-*.mjs) is used by the short-video plugin.
 */
import { createSocialPublisherClient } from "./lib/client.mjs";
import { ALL_VARIABLES, CALL_TIMEOUT_MS } from "./lib/settings.mjs";
import { publishOperations } from "./operations/publish.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - `{fetchImpl, sleep, now, readFile, fileSystem, platform, fileAccessDependencies}` overrides (object, optional)
 * @returns Plugin definition (object)
 */
export function createPluginDefinition(dependencies = {}) {
  return {
    name: "social-publisher",
    version: "0.1.2-experimental.1",
    description: "Posts videos to YouTube Shorts, TikTok and Instagram Reels through their official APIs; private/draft by default",
    extraEnv: ALL_VARIABLES,
    // Tokens come from the owner's local token folder (written by the connect command), not from a node token.
    noCredentials: true,
    limits: { timeout_ms: CALL_TIMEOUT_MS, max_concurrency: 2 },
    createClient: ({ environment, fetchImpl }) => createSocialPublisherClient(environment, { ...dependencies, fetchImpl: dependencies.fetchImpl ?? fetchImpl }),
    operations: publishOperations,
  };
}

const basePluginDefinition = createPluginDefinition();

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: ["check_publishing"],
  send: ["publish_video"],
});
