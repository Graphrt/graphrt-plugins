/**
 * notion-api plugin definition: Notion pages, databases (data sources), blocks and comments through the
 * official REST API (Notion-Version 2026-03-11), authenticated with an internal integration secret.
 */
import { createNotionClient } from "./lib/client.mjs";
import { ALLOW_PEOPLE_ENV } from "./lib/people-guard.mjs";
import { createApiRequestOperation } from "./lib/shared/api-request-operation.mjs";
import { ALLOW_COMMENT_ENV, blockOperations } from "./operations/blocks.mjs";
import { databaseOperations } from "./operations/databases.mjs";
import { pageOperations } from "./operations/pages.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

const basePluginDefinition = {
  name: "notion-api",
  // Declared for the plugin sandbox (graphrt plugin-sandbox.md): the one API host this plugin calls, no other program.
  sandbox: { domains: ["api.notion.com"], exec: false },
  version: "1.0.0-beta.1",
  description: "Notion via the official API: search, pages and properties, database (data source) queries, page content and comments",
  toolUserToken: true,
  tokenEnv: "NOTION_TOKEN",
  extraEnv: [ALLOW_PEOPLE_ENV, ALLOW_COMMENT_ENV],
  createClient: createNotionClient,
  operations: [
    ...pageOperations,
    ...databaseOperations,
    ...blockOperations,
    createApiRequestOperation({ apiName: "Notion API", examplePath: "/users/me" }),
  ],
};

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: [
    "search", "get_page", "get_page_property", "get_database", "get_data_source", "query_database",
    "get_block_children", "api_request",
  ],
  write: ["create_page", "update_page_properties", "archive_page", "restore_page", "append_paragraphs"],
  send: ["add_comment"],
});
