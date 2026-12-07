/**
 * zendesk plugin definition: the Zendesk Support API v2 (https://developer.zendesk.com/api-reference/ticketing/introduction/)
 * for tickets, comments, search, users and organizations. Built with the declarative REST layer
 * (docs/declarative-plugins.md).
 *
 * Auth: an API token (ZENDESK_EMAIL + ZENDESK_API_TOKEN, sent as Basic `<email>/token:<token>`), or a node's
 * `access_token` as an OAuth bearer token. The account is ZENDESK_SUBDOMAIN (`<subdomain>.zendesk.com`).
 *
 * Agent policy: reads are tools. Changing a ticket (create, update, internal note) needs ZENDESK_TOOL_ALLOW_WRITE=1, and
 * a public reply to the customer (an email to them) needs ZENDESK_TOOL_ALLOW_REPLY=1 and has the `send` effect.
 * Deleting, merging, user changes and anything with side-conversations are not offered.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { PluginError } from "./lib/shared/graphrt-plugin.mjs";

const TOKEN_ENV = "ZENDESK_API_TOKEN";
const WRITE_OPT_IN = "optIn:ZENDESK_TOOL_ALLOW_WRITE";
const REPLY_OPT_IN = "optIn:ZENDESK_TOOL_ALLOW_REPLY";

/** `<subdomain>.zendesk.com`; the subdomain is checked so the credential can only go to Zendesk. */
export function resolveBaseUrl(environment) {
  const subdomain = (environment.ZENDESK_SUBDOMAIN ?? "").trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) throw new Error("Set ZENDESK_SUBDOMAIN to your Zendesk subdomain, the part before .zendesk.com (letters, digits and dashes)");
  return `https://${subdomain}.zendesk.com/api/v2`;
}

/** Basic `<email>/token:<api token>`; a node's own OAuth `access_token` (any other credential) is sent as a bearer token. */
async function authorize({ headers, credential, environment }) {
  const apiToken = typeof environment?.[TOKEN_ENV] === "string" ? environment[TOKEN_ENV].trim() : "";
  if (credential && credential !== apiToken) {
    headers.authorization = `Bearer ${credential}`;
    return [credential];
  }
  const email = (environment?.ZENDESK_EMAIL ?? "").trim();
  if (!email || !apiToken) throw new PluginError(`No credential: set ZENDESK_EMAIL and ${TOKEN_ENV} (an API token from Admin Center > Apps and integrations > APIs)`, { kind: "auth_error" });
  const encoded = Buffer.from(`${email}/token:${apiToken}`).toString("base64");
  headers.authorization = `Basic ${encoded}`;
  return [encoded, apiToken];
}

const ticketId = { in: "path", type: "string", required: true, description: "Ticket number" };
const cursorPage = (dataPath) => ({ dataPath, cursorPath: "meta.after_cursor", cursorParam: "page[after]", limitParam: "page[size]", hasMorePath: "meta.has_more", maxLimit: 100, defaultLimit: 25 });
const include = { in: "query", type: "string", description: "Also load related records, comma separated, e.g. users,groups,organizations" };
const STATUSES = ["new", "open", "pending", "hold", "solved"];
const PRIORITIES = ["urgent", "high", "normal", "low"];
const ticketFields = {
  status: { in: "body", type: "string", enum: STATUSES, wireName: "ticket.status", description: "new, open, pending, hold or solved" },
  priority: { in: "body", type: "string", enum: PRIORITIES, wireName: "ticket.priority", description: "urgent, high, normal or low" },
  ticket_type: { in: "body", type: "string", enum: ["problem", "incident", "question", "task"], wireName: "ticket.type", description: "Ticket type" },
  assignee_id: { in: "body", type: "integer", wireName: "ticket.assignee_id", description: "Agent id to assign to" },
  group_id: { in: "body", type: "integer", wireName: "ticket.group_id", description: "Group id to assign to" },
  add_tags: { in: "body", type: "array", items: { type: "string" }, maxItems: 50, wireName: "ticket.additional_tags", description: "Tags to add (existing tags stay)" },
};

const operations = [
  { name: "get_me", title: "Who am I", description: "The agent this login belongs to, with role and account", path: "/users/me", response: { dataPath: "user" } },
  {
    name: "list_tickets",
    title: "List tickets",
    description: "Tickets, newest first by default, 25 per page (up to 100)",
    path: "/tickets",
    params: {
      sort: { in: "query", type: "string", description: "Sort field, prefix - for descending, e.g. -created_at" },
      include,
    },
    response: cursorPage("tickets"),
  },
  { name: "get_ticket", title: "Get ticket", description: "One ticket with status, priority, requester, assignee and tags", path: "/tickets/{ticket_id}", params: { ticket_id: ticketId, include }, response: { dataPath: "ticket" } },
  {
    name: "list_ticket_comments",
    title: "Read a ticket's conversation",
    description: "The public replies and internal notes of a ticket, oldest first",
    path: "/tickets/{ticket_id}/comments",
    params: { ticket_id: ticketId, sort_order: { in: "query", type: "string", enum: ["asc", "desc"], description: "asc (default) or desc" } },
    response: cursorPage("comments"),
  },
  {
    name: "search",
    title: "Search tickets, users and organizations",
    description: 'Zendesk search, e.g. "type:ticket status:open priority:high" or "type:user email:ada@example.com"; up to 1000 results in total, 100 per page',
    path: "/search",
    params: {
      query: { in: "query", type: "string", required: true, minLength: 2, description: "Search text with Zendesk operators, e.g. type:ticket status<solved created>2026-12-01" },
      sort_by: { in: "query", type: "string", enum: ["updated_at", "created_at", "priority", "status", "ticket_type"], description: "Sort field (default: relevance)" },
      sort_order: { in: "query", type: "string", enum: ["asc", "desc"], description: "asc or desc" },
    },
    response: { dataPath: "results", nextUrlPath: "next_page", limitParam: "per_page", maxLimit: 100, defaultLimit: 25 },
  },
  { name: "list_users", title: "List users", description: "Customers and agents, 25 per page (up to 100)", path: "/users", params: { role: { in: "query", type: "string", enum: ["end-user", "agent", "admin"], description: "Only this role" } }, response: cursorPage("users") },
  { name: "get_user", title: "Get user", description: "One customer or agent", path: "/users/{user_id}", params: { user_id: { in: "path", type: "string", required: true, description: "User id" } }, response: { dataPath: "user" } },
  { name: "list_organizations", title: "List organizations", description: "Customer organizations, 25 per page (up to 100)", path: "/organizations", response: cursorPage("organizations") },
  {
    name: "create_ticket",
    title: "Create ticket",
    description: "Open a ticket for a customer (the customer may get an email according to your Zendesk triggers)",
    method: "POST",
    path: "/tickets",
    write: "unsafe",
    toolPolicy: WRITE_OPT_IN,
    checkHint: "search for the subject with query type:ticket and look at the newest result",
    params: {
      subject: { in: "body", type: "string", required: true, minLength: 1, wireName: "ticket.subject", description: "Subject line" },
      description: { in: "body", type: "string", required: true, minLength: 1, wireName: "ticket.comment.body", description: "First message of the ticket" },
      requester_email: { in: "body", type: "string", wireName: "ticket.requester.email", description: "Customer email (created as a user if new)" },
      requester_name: { in: "body", type: "string", wireName: "ticket.requester.name", description: "Customer name" },
      requester_id: { in: "body", type: "integer", wireName: "ticket.requester_id", description: "Existing customer id, instead of the email" },
      tags: { in: "body", type: "array", items: { type: "string" }, maxItems: 50, wireName: "ticket.tags", description: "Tags" },
      ...ticketFields,
    },
    response: { dataPath: "ticket" },
  },
  {
    name: "update_ticket",
    title: "Update ticket",
    description: "Change a ticket's status, priority, type, assignee, group or add tags (no message is sent)",
    method: "PUT",
    path: "/tickets/{ticket_id}",
    write: "idempotent",
    toolPolicy: WRITE_OPT_IN,
    params: { ticket_id: ticketId, ...ticketFields },
    response: { dataPath: "ticket" },
  },
  {
    name: "add_internal_note",
    title: "Add an internal note",
    description: "Add a private note that only agents see; the customer is not told",
    method: "PUT",
    path: "/tickets/{ticket_id}",
    write: "unsafe",
    toolPolicy: WRITE_OPT_IN,
    checkHint: "list_ticket_comments and look for the note (the request is not repeated automatically)",
    params: { ticket_id: ticketId, body: { in: "body", type: "string", required: true, minLength: 1, wireName: "ticket.comment.body", description: "Note text" } },
    constants: { body: { "ticket.comment.public": false } },
    response: { dataPath: "ticket" },
  },
  {
    name: "reply_to_customer",
    title: "Reply to the customer",
    description: "Send a public reply on a ticket; Zendesk emails it to the customer",
    method: "PUT",
    path: "/tickets/{ticket_id}",
    write: "unsafe",
    toolPolicy: REPLY_OPT_IN,
    checkHint: "list_ticket_comments and look for the reply (the request is not repeated automatically)",
    params: {
      ticket_id: ticketId,
      body: { in: "body", type: "string", required: true, minLength: 1, wireName: "ticket.comment.body", description: "Reply text" },
      status: { in: "body", type: "string", enum: STATUSES, wireName: "ticket.status", description: "Set the status with the reply, e.g. pending or solved" },
    },
    constants: { body: { "ticket.comment.public": true } },
    response: { dataPath: "ticket" },
  },
];

export const restDefinition = defineRestPlugin({
  name: "zendesk",
  version: "1.0.0-beta.1",
  description: "Zendesk Support: tickets, conversations, search, users and organizations; create and update tickets and internal notes need an opt-in for agents, and a public reply to the customer needs its own opt-in",
  apiName: "Zendesk Support API",
  baseUrl: resolveBaseUrl,
  allowedHostSuffix: ".zendesk.com",
  extraEnv: ["ZENDESK_SUBDOMAIN", "ZENDESK_EMAIL", "ZENDESK_TOOL_ALLOW_WRITE", "ZENDESK_TOOL_ALLOW_REPLY"],
  auth: { type: "custom", env: TOKEN_ENV, authorize },
  defaultHeaders: { accept: "application/json" },
  // Errors: {"error": "RecordInvalid", "description": "Record validation errors", "details": {...}} or {"error": "message"}.
  errors: { messagePath: ["description", "error.message", "error", "message"], codePath: "error" },
  apiRequest: { examplePath: "/tickets/1" },
  limits: { timeout_ms: 60000, max_concurrency: 4 },
  operations,
});

const sendOperations = ["reply_to_customer"];
const writeOperations = ["create_ticket", "update_ticket", "add_internal_note", "reply_to_customer"];
const readOperations = operations.filter((operation) => !writeOperations.includes(operation.name)).map((operation) => operation.name);
export const pluginDefinition = withToolEffects(restDefinition, { read: [...readOperations, "api_request"], write: writeOperations, send: sendOperations });
