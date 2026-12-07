/**
 * google-sheets plugin definition: read and write Google Sheets through the
 * Sheets API v4, with OAuth (refresh token) or service account credentials.
 */
import { createSheetsClient } from "./lib/client.mjs";
import { GOOGLE_AUTH_ENV, resolveGoogleCredentials } from "./lib/google-auth.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { createApiRequestOperation } from "./lib/shared/api-request-operation.mjs";
import { OVERWRITE_OPT_IN_ENV, requireToolOptIn } from "./lib/tool-policy.mjs";
import { recordOperations } from "./operations/records.mjs";
import { spreadsheetOperations } from "./operations/spreadsheets.mjs";
import { valueOperations } from "./operations/values.mjs";

// Agent policy: reads, appends, upserts and creating sheets are tools. `update_range` and `clear_range` overwrite
// or erase existing cells, so as tools they need GOOGLE_SHEETS_TOOL_ALLOW_OVERWRITE=1 (workflow nodes are unaffected).
const OVERWRITING_OPERATIONS = new Set(["update_range", "clear_range"]);

const basePluginDefinition = {
  name: "google-sheets",
  version: "1.0.0-beta.1",
  description: "Google Sheets via the official Sheets API v4: spreadsheets, ranges, appends and header-based records",
  toolUserToken: { credentialEnv: GOOGLE_AUTH_ENV },
  tokenEnv: "GOOGLE_ACCESS_TOKEN",
  extraEnv: [...GOOGLE_AUTH_ENV, OVERWRITE_OPT_IN_ENV],
  resolveAccessToken: resolveGoogleCredentials,
  createClient: createSheetsClient,
  operations: [
    ...spreadsheetOperations,
    ...valueOperations.map((operation) => (OVERWRITING_OPERATIONS.has(operation.name) ? requireToolOptIn(operation, OVERWRITE_OPT_IN_ENV) : operation)),
    ...recordOperations,
    createApiRequestOperation({ apiName: "Google Sheets API", examplePath: "/spreadsheets/{spreadsheet_id}/values/Sheet1!A1:B2" }),
  ],
};

// What each tool does besides answering (manifest `effects`). Sheets keeps the data, nothing is sent to people.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: ["get_spreadsheet", "read_range", "batch_read", "find_rows", "api_request"],
  write: ["create_spreadsheet", "add_sheet", "append_rows", "update_range", "clear_range", "upsert_row"],
});
