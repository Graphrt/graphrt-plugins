/**
 * google-calendar plugin definition: calendars, free/busy and free-slot search, and events through
 * the Google Calendar API v3, with OAuth (refresh token) or service account credentials.
 */
import { createCalendarClient } from "./lib/client.mjs";
import { GOOGLE_AUTH_ENV, resolveGoogleCredentials } from "./lib/google-auth.mjs";
import { TOOL_ALLOWED_IDS_ENV, TOOL_SEND_UPDATES_ENV } from "./lib/tool-policy.mjs";
import { apiRequestOperation } from "./operations/api-request.mjs";
import { calendarOperations } from "./operations/calendars.mjs";
import { eventOperations } from "./operations/events.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

const basePluginDefinition = {
  name: "google-calendar",
  version: "1.0.0-beta.1",
  description: "Google Calendar via the official Calendar API v3: calendars, free/busy, free-slot search and events with Google Meet",
  toolUserToken: { credentialEnv: GOOGLE_AUTH_ENV },
  tokenEnv: "GOOGLE_ACCESS_TOKEN",
  extraEnv: [...GOOGLE_AUTH_ENV, TOOL_ALLOWED_IDS_ENV, TOOL_SEND_UPDATES_ENV],
  resolveAccessToken: resolveGoogleCredentials,
  createClient: createCalendarClient,
  operations: [...calendarOperations, ...eventOperations, apiRequestOperation],
};

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: ["list_calendars", "query_free_busy", "find_free_slots", "list_events", "get_event", "api_request"],
  write: ["quick_add", "create_event", "update_event", "delete_event"],
  send: ["create_event", "update_event", "delete_event"],
});
