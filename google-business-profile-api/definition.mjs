/**
 * google-business-profile-api plugin definition: accounts, locations, reviews,
 * posts and performance metrics of Google Business Profile listings.
 *
 * Operations receive `client = {account_management, business_information, my_business_v4, performance}`,
 * one shared-library client per Google host (see lib/client.mjs).
 *
 * Agent policy (README "Agent policy"): reply_to_review and create_local_post need GOOGLE_BUSINESS_PROFILE_TOOL_ALLOW_SEND=1
 * as tools, update_location GOOGLE_BUSINESS_PROFILE_TOOL_ALLOW_EDIT=1; the deletes are node only.
 */
import { applyAgentPolicy, makeNodeOnly, requireToolOptIn, wrapEach } from "./lib/agent-send-policy.mjs";
import { BUSINESS_PROFILE_BASE_URLS, createBusinessProfileClients } from "./lib/client.mjs";
import { GOOGLE_AUTH_ENV, resolveGoogleCredentials } from "./lib/google-auth.mjs";
import { createApiRequestOperation } from "./lib/shared/api-request-operation.mjs";
import { accountLocationOperations } from "./operations/accounts-locations.mjs";
import { localPostOperations } from "./operations/local-posts.mjs";
import { performanceOperations } from "./operations/performance.mjs";
import { reviewOperations } from "./operations/reviews.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

const HOST_SELECTOR_PROPERTY = {
  host: {
    type: "string",
    enum: Object.keys(BUSINESS_PROFILE_BASE_URLS),
    default: "my_business_v4",
    description: Object.entries(BUSINESS_PROFILE_BASE_URLS)
      .map(([hostKey, baseUrl]) => `${hostKey} = ${baseUrl.replace("https://", "")}`)
      .join("; "),
  },
};

export const SEND_OPT_IN_ENV = "GOOGLE_BUSINESS_PROFILE_TOOL_ALLOW_SEND";
export const EDIT_OPT_IN_ENV = "GOOGLE_BUSINESS_PROFILE_TOOL_ALLOW_EDIT";
export const TOOL_SEND_OPERATIONS = ["reply_to_review", "create_local_post"];
export const TOOL_EDIT_OPERATIONS = ["update_location"];
export const NODE_ONLY_DELETES = ["delete_review_reply", "delete_local_post"];

const AGENT_POLICY = {
  ...wrapEach(TOOL_SEND_OPERATIONS, requireToolOptIn(SEND_OPT_IN_ENV)),
  ...wrapEach(TOOL_EDIT_OPERATIONS, requireToolOptIn(EDIT_OPT_IN_ENV)),
  ...wrapEach(NODE_ONLY_DELETES, makeNodeOnly),
};

const basePluginDefinition = {
  name: "google-business-profile-api",
  version: "1.0.0-beta.1",
  description: "Google Business Profile accounts, locations, reviews, posts and performance metrics via the official Business Profile APIs",
  toolUserToken: { credentialEnv: GOOGLE_AUTH_ENV },
  tokenEnv: "GOOGLE_ACCESS_TOKEN",
  extraEnv: [...GOOGLE_AUTH_ENV, SEND_OPT_IN_ENV, EDIT_OPT_IN_ENV],
  resolveAccessToken: resolveGoogleCredentials,
  createClient: createBusinessProfileClients,
  operations: applyAgentPolicy([
    ...accountLocationOperations,
    ...reviewOperations,
    ...localPostOperations,
    ...performanceOperations,
    createApiRequestOperation({
      apiName: "Google Business Profile API",
      examplePath: "/accounts/{account_id}/locations/{location_id}/media",
      extraProperties: HOST_SELECTOR_PROPERTY,
      selectClient: (client, args) => client[args.host],
    }),
  ], AGENT_POLICY),
};

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: [
    "list_accounts", "list_locations", "get_location", "list_reviews", "get_review", "list_local_posts",
    "get_daily_metrics", "api_request",
  ],
  write: ["update_location"],
  send: ["reply_to_review", "create_local_post"],
});
