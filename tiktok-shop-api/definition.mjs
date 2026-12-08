/**
 * tiktok-shop-api plugin definition: the TikTok Shop Partner API (202309+ versioned endpoints) for one shop:
 * authorized shops, products, inventory and prices, orders, fulfilment, returns and customer service, plus
 * token refresh. Every Open API request is signed with the app secret.
 *
 * Operations receive `client = {shop, auth}` (see lib/client.mjs). The access token is resolved without failing,
 * so `refresh_access_token` works when only the refresh token is set.
 *
 * Agent policy (README "Agent policy"): send_message needs TIKTOK_SHOP_TOOL_ALLOW_SEND=1 as a tool and the
 * conversation id (`conversation_id`) in TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST. Workflow nodes are not limited.
 */
import { applyAgentPolicy, requireToolSend } from "./lib/agent-send-policy.mjs";
import { createTiktokShopClients, resolveTiktokShopAccessToken } from "./lib/client.mjs";
import { createApiRequestOperation } from "./lib/shared/api-request-operation.mjs";
import { requireNumericId } from "./lib/validation.mjs";
import { authOperations } from "./operations/auth.mjs";
import { customerServiceOperations } from "./operations/customer-service.mjs";
import { orderOperations } from "./operations/orders.mjs";
import { productOperations } from "./operations/products.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

const SHOP_CIPHER_SELECTOR = {
  include_shop_cipher: {
    type: "boolean",
    default: true,
    description: "Add shop_cipher (TIKTOK_SHOP_CIPHER) to the query; set false for app-level endpoints such as /authorization/202309/shops",
  },
};

export const SEND_OPT_IN_ENV = "TIKTOK_SHOP_TOOL_ALLOW_SEND";
export const RECIPIENT_ALLOWLIST_ENV = "TIKTOK_SHOP_TOOL_RECIPIENT_ALLOWLIST";

const requireAllowedConversation = requireToolSend({
  optInEnv: SEND_OPT_IN_ENV,
  recipients: { allowlistEnv: RECIPIENT_ALLOWLIST_ENV, entryKind: "id", of: (args) => [String(requireNumericId("conversation_id", args.conversation_id))] },
});

const basePluginDefinition = {
  name: "tiktok-shop-api",
  version: "0.2.2-experimental.1",
  description: "TikTok Shop seller API (Partner API 202309+): products, inventory and prices, orders, shipping, returns and buyer messages",
  tokenEnv: "TIKTOK_SHOP_ACCESS_TOKEN",
  extraEnv: ["TIKTOK_SHOP_APP_KEY", "TIKTOK_SHOP_APP_SECRET", "TIKTOK_SHOP_REFRESH_TOKEN", "TIKTOK_SHOP_CIPHER", SEND_OPT_IN_ENV, RECIPIENT_ALLOWLIST_ENV],
  createClient: createTiktokShopClients,
  resolveAccessToken: resolveTiktokShopAccessToken,
  operations: [
    ...productOperations,
    ...orderOperations,
    ...applyAgentPolicy(customerServiceOperations, { send_message: requireAllowedConversation }),
    ...authOperations,
    createApiRequestOperation({
      apiName: "TikTok Shop API",
      examplePath: "/logistics/202309/warehouses",
      extraProperties: SHOP_CIPHER_SELECTOR,
      selectClient: (client, args) => ({
        request: (requestOptions) => client.shop.request({ ...requestOptions, includeShopCipher: args.include_shop_cipher }),
      }),
    }),
  ],
};

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: [
    "get_authorized_shops", "search_products", "get_product", "search_orders", "get_order_detail",
    "get_package_shipping_document", "search_returns", "get_conversations", "get_conversation_messages",
    "api_request",
  ],
  send: ["send_message"],
});
