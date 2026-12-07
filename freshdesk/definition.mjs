/**
 * freshdesk plugin definition: the Freshdesk API v2 (https://developers.freshdesk.com/api/) for tickets, conversations,
 * contacts, companies and agents. Built with the declarative REST layer (docs/declarative-plugins.md).
 *
 * Auth: an API key (FRESHDESK_API_KEY) sent as Basic `<key>:X`; the account is FRESHDESK_DOMAIN (`<domain>.freshdesk.com`).
 *
 * Agent policy: reads are tools. Creating or updating a ticket and adding a private note need FRESHDESK_TOOL_ALLOW_WRITE=1;
 * a reply to the customer (an email to them) needs FRESHDESK_TOOL_ALLOW_REPLY=1 and has the `send` effect. Replies take
 * no cc or bcc fields, so they only go to the ticket's own requester. Deleting and merging are not offered.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

const WRITE_OPT_IN = "optIn:FRESHDESK_TOOL_ALLOW_WRITE";
const REPLY_OPT_IN = "optIn:FRESHDESK_TOOL_ALLOW_REPLY";

/** `<domain>.freshdesk.com`; the domain is checked so the API key can only go to Freshdesk. */
export function resolveBaseUrl(environment) {
  const domain = (environment.FRESHDESK_DOMAIN ?? "").trim().toLowerCase().replace(/\.freshdesk\.com$/, "");
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)) throw new Error("Set FRESHDESK_DOMAIN to your Freshdesk domain, the part before .freshdesk.com (letters, digits and dashes)");
  return `https://${domain}.freshdesk.com/api/v2`;
}

const ticketId = { in: "path", type: "integer", required: true, description: "Ticket number" };
const page = { pagePagination: { pageParam: "page", sizeParam: "per_page", firstPage: 1 }, maxLimit: 100, defaultLimit: 30 };
// Freshdesk codes: status 2 open, 3 pending, 4 resolved, 5 closed; priority 1 low ... 4 urgent.
const ticketFields = {
  status: { in: "body", type: "integer", enum: [2, 3, 4, 5], description: "2 open, 3 pending, 4 resolved, 5 closed" },
  priority: { in: "body", type: "integer", enum: [1, 2, 3, 4], description: "1 low, 2 medium, 3 high, 4 urgent" },
  ticket_type: { in: "body", type: "string", wireName: "type", description: "Ticket type as set up in your account, e.g. Question, Incident" },
  responder_id: { in: "body", type: "integer", description: "Agent id to assign to" },
  group_id: { in: "body", type: "integer", description: "Group id to assign to" },
  tags: { in: "body", type: "array", items: { type: "string" }, maxItems: 50, description: "Tags (replaces the existing ones on update)" },
  custom_fields: { in: "body", type: "object", description: 'Your own ticket fields, e.g. {"cf_order_number": "A-100"}' },
};

const operations = [
  { name: "get_me", title: "Who am I", description: "The agent this API key belongs to", path: "/agents/me" },
  {
    name: "list_tickets",
    title: "List tickets",
    description: "Tickets of the last 30 days (use updated_since for older), newest first, 30 per page (up to 100)",
    path: "/tickets",
    params: {
      filter: { in: "query", type: "string", enum: ["new_and_my_open", "watching", "spam", "deleted"], description: "A built-in view" },
      requester_id: { in: "query", type: "integer", description: "Only tickets of this contact" },
      email: { in: "query", type: "string", description: "Only tickets of this requester email" },
      company_id: { in: "query", type: "integer", description: "Only tickets of this company" },
      updated_since: { in: "query", type: "string", description: "Only tickets updated after this time, ISO 8601, e.g. 2026-12-01T00:00:00Z" },
      order_by: { in: "query", type: "string", enum: ["created_at", "due_by", "updated_at", "status"], description: "Sort field (default created_at)" },
      order_type: { in: "query", type: "string", enum: ["asc", "desc"], description: "asc or desc (default desc)" },
      include: { in: "query", type: "string", enum: ["requester", "company", "stats", "description"], description: "Also load this for every ticket" },
    },
    response: page,
  },
  {
    name: "get_ticket",
    title: "Get ticket",
    description: "One ticket, optionally with its conversations, requester, company or stats",
    path: "/tickets/{ticket_id}",
    params: { ticket_id: ticketId, include: { in: "query", type: "string", description: "Comma separated: conversations, requester, company, stats" } },
  },
  {
    name: "list_conversations",
    title: "Read a ticket's conversation",
    description: "The replies and notes of a ticket, oldest first, 30 per page (up to 100)",
    path: "/tickets/{ticket_id}/conversations",
    params: { ticket_id: ticketId },
    response: page,
  },
  {
    name: "search_tickets",
    title: "Search tickets",
    description: "Search tickets with Freshdesk's query language, e.g. \"status:2 AND priority:4\" or \"tag:'refund'\"; 30 per page, at most 10 pages",
    path: "/search/tickets",
    params: { query: { in: "query", type: "string", required: true, minLength: 3, description: "Query in Freshdesk syntax, in double quotes, field:value joined by AND / OR, e.g. \"status:2 AND priority:4\"" } },
    response: { dataPath: "results", pagePagination: { pageParam: "page", firstPage: 1 } },
  },
  {
    name: "list_contacts",
    title: "List contacts",
    description: "Customers, 30 per page (up to 100)",
    path: "/contacts",
    params: {
      email: { in: "query", type: "string", description: "Only this email" },
      company_id: { in: "query", type: "integer", description: "Only contacts of this company" },
      updated_since: { in: "query", type: "string", description: "Only contacts updated after this time, ISO 8601" },
    },
    response: page,
  },
  { name: "get_contact", title: "Get contact", description: "One customer", path: "/contacts/{contact_id}", params: { contact_id: { in: "path", type: "integer", required: true, description: "Contact id" } } },
  { name: "list_companies", title: "List companies", description: "Customer companies, 30 per page (up to 100)", path: "/companies", response: page },
  { name: "list_agents", title: "List agents", description: "Support agents (ids for assigning tickets), 30 per page (up to 100)", path: "/agents", params: { email: { in: "query", type: "string", description: "Only this email" } }, response: page },
  {
    name: "create_ticket",
    title: "Create ticket",
    description: "Open a ticket for a customer (Freshdesk may email the customer according to your automations)",
    method: "POST",
    path: "/tickets",
    write: "unsafe",
    toolPolicy: WRITE_OPT_IN,
    checkHint: "search_tickets for the subject or list_tickets with the requester's email and look at the newest ticket",
    params: {
      subject: { in: "body", type: "string", required: true, minLength: 1, description: "Subject line" },
      description: { in: "body", type: "string", required: true, minLength: 1, description: "First message (HTML allowed)" },
      email: { in: "body", type: "string", description: "Customer email (a contact is created if new); give this or requester_id" },
      requester_id: { in: "body", type: "integer", description: "Existing contact id, instead of the email" },
      name: { in: "body", type: "string", description: "Customer name for a new contact" },
      source: { in: "body", type: "integer", enum: [1, 2, 3, 7, 9, 10], description: "1 email, 2 portal, 3 phone, 7 chat, 9 feedback widget, 10 outbound email" },
      ...ticketFields,
      status: { ...ticketFields.status, default: 2 },
      priority: { ...ticketFields.priority, default: 1 },
    },
  },
  {
    name: "update_ticket",
    title: "Update ticket",
    description: "Change a ticket's status, priority, type, assignee, group, tags or custom fields (no message is sent)",
    method: "PUT",
    path: "/tickets/{ticket_id}",
    write: "idempotent",
    toolPolicy: WRITE_OPT_IN,
    params: { ticket_id: ticketId, ...ticketFields },
  },
  {
    name: "add_private_note",
    title: "Add a private note",
    description: "Add a note that only agents see; the customer is not told",
    method: "POST",
    path: "/tickets/{ticket_id}/notes",
    write: "unsafe",
    toolPolicy: WRITE_OPT_IN,
    checkHint: "list_conversations and look for the note (the request is not repeated automatically)",
    params: { ticket_id: ticketId, body: { in: "body", type: "string", required: true, minLength: 1, description: "Note text (HTML allowed)" } },
    constants: { body: { private: true } },
  },
  {
    name: "reply_to_customer",
    title: "Reply to the customer",
    description: "Send a reply on a ticket; Freshdesk emails it to the customer who opened the ticket",
    method: "POST",
    path: "/tickets/{ticket_id}/reply",
    write: "unsafe",
    toolPolicy: REPLY_OPT_IN,
    checkHint: "list_conversations and look for the reply (the request is not repeated automatically)",
    params: { ticket_id: ticketId, body: { in: "body", type: "string", required: true, minLength: 1, description: "Reply text (HTML allowed)" } },
  },
];

export const restDefinition = defineRestPlugin({
  name: "freshdesk",
  version: "1.0.0-beta.1",
  description: "Freshdesk: tickets, conversations, search, contacts, companies and agents; create and update tickets and private notes need an opt-in for agents, and a reply to the customer needs its own opt-in",
  apiName: "Freshdesk API v2",
  baseUrl: resolveBaseUrl,
  allowedHostSuffix: ".freshdesk.com",
  extraEnv: ["FRESHDESK_DOMAIN", "FRESHDESK_TOOL_ALLOW_WRITE", "FRESHDESK_TOOL_ALLOW_REPLY"],
  auth: { type: "basic", tokenEnv: "FRESHDESK_API_KEY", password: "X" },
  defaultHeaders: { accept: "application/json" },
  // Errors: {"description": "Validation failed", "errors": [{"field": "email", "message": "...", "code": "invalid_value"}]}
  errors: { messagePath: ["errors.0.message", "description", "message"], codePath: "code" },
  apiRequest: { examplePath: "/tickets/1" },
  limits: { timeout_ms: 60000, max_concurrency: 4 },
  operations,
});

const writeOperations = ["create_ticket", "update_ticket", "add_private_note", "reply_to_customer"];
const readOperations = operations.filter((operation) => !writeOperations.includes(operation.name)).map((operation) => operation.name);
export const pluginDefinition = withToolEffects(restDefinition, { read: [...readOperations, "api_request"], write: writeOperations, send: ["reply_to_customer"] });
