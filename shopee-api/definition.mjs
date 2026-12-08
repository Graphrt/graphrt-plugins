/**
 * shopee-api plugin definition: the Shopee Open Platform v2 shop APIs (shop, products, orders, logistics,
 * seller chat) and token refresh, every request signed with the app's partner key.
 *
 * Operations receive `client = {shop, public}` (see lib/client.mjs). The access token is resolved without
 * failing, so `refresh_access_token` works when only the refresh token is set.
 *
 * Agent policy (README "Agent policy"): sellerchat_send_message needs SHOPEE_TOOL_ALLOW_SEND=1 as a tool and the
 * buyer user id (`to_id`) in SHOPEE_TOOL_RECIPIENT_ALLOWLIST. Workflow nodes are not limited.
 */
import { applyAgentPolicy, requireToolSend } from "./lib/agent-send-policy.mjs";
import { createShopeeClients, resolveShopeeAccessToken } from "./lib/client.mjs";
import { createApiRequestOperation } from "./lib/shared/api-request-operation.mjs";
import { requireIntegerId } from "./lib/validation.mjs";
import { authOperations } from "./operations/auth.mjs";
import { chatOperations } from "./operations/chat.mjs";
import { orderOperations } from "./operations/orders.mjs";
import { productOperations } from "./operations/products.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

const API_TYPE_PROPERTY = {
  api_type: {
    type: "string",
    enum: ["shop", "public"],
    default: "shop",
    description: "shop = signed with access_token and shop_id (most APIs); public = partner-level APIs signed without them",
  },
};

export const SEND_OPT_IN_ENV = "SHOPEE_TOOL_ALLOW_SEND";
export const RECIPIENT_ALLOWLIST_ENV = "SHOPEE_TOOL_RECIPIENT_ALLOWLIST";

const requireAllowedBuyer = requireToolSend({
  optInEnv: SEND_OPT_IN_ENV,
  recipients: { allowlistEnv: RECIPIENT_ALLOWLIST_ENV, entryKind: "id", of: (args) => [String(requireIntegerId("to_id", args.to_id))] },
});

const basePluginDefinition = {
  name: "shopee-api",
  version: "0.2.1-experimental.1",
  description: "Shopee seller shop via the Shopee Open Platform v2: products, stock and prices, orders, shipping and seller chat",
  tokenEnv: "SHOPEE_ACCESS_TOKEN",
  extraEnv: ["SHOPEE_PARTNER_ID", "SHOPEE_PARTNER_KEY", "SHOPEE_SHOP_ID", "SHOPEE_REFRESH_TOKEN", "SHOPEE_ENV", SEND_OPT_IN_ENV, RECIPIENT_ALLOWLIST_ENV],
  createClient: createShopeeClients,
  resolveAccessToken: resolveShopeeAccessToken,
  operations: [
    ...productOperations,
    ...orderOperations,
    ...applyAgentPolicy(chatOperations, { sellerchat_send_message: requireAllowedBuyer }),
    ...authOperations,
    createApiRequestOperation({
      apiName: "Shopee Open Platform v2",
      examplePath: "/api/v2/product/get_category",
      extraProperties: API_TYPE_PROPERTY,
      selectClient: (client, args) => client[args.api_type],
    }),
  ],
};

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: [
    "get_shop_info", "get_item_list", "get_item_base_info", "get_order_list", "get_order_detail",
    "get_shipping_parameter", "get_tracking_number", "api_request", "sellerchat_get_conversation_list",
    "sellerchat_get_message",
  ],
  send: ["sellerchat_send_message"],
});
