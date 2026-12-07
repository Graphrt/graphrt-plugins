import assert from "node:assert/strict";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { pluginDefinition } from "../definition.mjs";

// Fixtures follow the request and response examples in the Freshdesk API v2 reference (developers.freshdesk.com/api).
const API = "https://acme.freshdesk.com/api/v2";
const ticket = { id: 1, subject: "Support needed", status: 2, priority: 1, requester_id: 1000000001, responder_id: null, tags: [], custom_fields: {} };
const absent = { method: "GET", query: "absent" };
const page = { per_page: "30" };

describeRestPluginContract(pluginDefinition, {
  environment: { FRESHDESK_DOMAIN: "acme" },
  checkAuth: (call, credential) => assert.equal(call.headers.authorization, `Basic ${Buffer.from(`${credential}:X`).toString("base64")}`),
  operations: {
    get_me: { args: {}, request: { ...absent, url: `${API}/agents/me` }, response: { body: { id: 5, contact: { name: "Agent" } } }, expect: { data: { id: 5, contact: { name: "Agent" } } } },
    list_tickets: {
      args: { filter: "new_and_my_open", email: "ada@example.com", updated_since: "2026-12-01T00:00:00Z", order_by: "updated_at", order_type: "desc", include: "stats", limit: 100, cursor: "2" },
      request: { method: "GET", url: `${API}/tickets`, query: { filter: "new_and_my_open", email: "ada@example.com", updated_since: "2026-12-01T00:00:00Z", order_by: "updated_at", order_type: "desc", include: "stats", per_page: "100", page: "2" } },
      response: { body: [ticket] },
      expect: { data: [ticket] },
    },
    get_ticket: { args: { ticket_id: 1, include: "conversations" }, request: { method: "GET", url: `${API}/tickets/1`, query: { include: "conversations" } }, response: { body: ticket }, expect: { data: ticket } },
    list_conversations: { args: { ticket_id: 1 }, request: { method: "GET", url: `${API}/tickets/1/conversations`, query: page }, response: { body: [{ id: 9, body_text: "Hi", incoming: true, private: false }] }, expect: { data: [{ id: 9, body_text: "Hi", incoming: true, private: false }] } },
    search_tickets: {
      args: { query: '"status:2 AND priority:4"' },
      request: { method: "GET", url: `${API}/search/tickets`, query: { query: '"status:2 AND priority:4"' } },
      response: { body: { total: 1, results: [ticket] } },
      expect: { data: [ticket] },
    },
    list_contacts: { args: { email: "ada@example.com" }, request: { method: "GET", url: `${API}/contacts`, query: { email: "ada@example.com", ...page } }, response: { body: [{ id: 1000000001, name: "Ada" }] }, expect: { data: [{ id: 1000000001, name: "Ada" }] } },
    get_contact: { args: { contact_id: 1000000001 }, request: { ...absent, url: `${API}/contacts/1000000001` }, response: { body: { id: 1000000001, name: "Ada" } }, expect: { data: { id: 1000000001, name: "Ada" } } },
    list_companies: { args: {}, request: { method: "GET", url: `${API}/companies`, query: page }, response: { body: [{ id: 3, name: "Acme" }] }, expect: { data: [{ id: 3, name: "Acme" }] } },
    list_agents: { args: {}, request: { method: "GET", url: `${API}/agents`, query: page }, response: { body: [{ id: 5 }] }, expect: { data: [{ id: 5 }] } },
    create_ticket: {
      args: { subject: "Support needed", description: "Details", email: "ada@example.com", priority: 2, tags: ["vip"], custom_fields: { cf_order: "A-1" } },
      request: { method: "POST", url: `${API}/tickets`, query: "absent", json: { subject: "Support needed", description: "Details", email: "ada@example.com", status: 2, priority: 2, tags: ["vip"], custom_fields: { cf_order: "A-1" } } },
      response: { body: ticket },
    },
    update_ticket: { args: { ticket_id: 1, status: 4, responder_id: 5 }, request: { method: "PUT", url: `${API}/tickets/1`, query: "absent", json: { status: 4, responder_id: 5 } }, response: { body: ticket } },
    add_private_note: { args: { ticket_id: 1, body: "Called the customer" }, request: { method: "POST", url: `${API}/tickets/1/notes`, query: "absent", json: { body: "Called the customer", private: true } }, response: { body: { id: 10, private: true } } },
    reply_to_customer: { args: { ticket_id: 1, body: "We are on it" }, request: { method: "POST", url: `${API}/tickets/1/reply`, query: "absent", json: { body: "We are on it" } }, response: { body: { id: 11, incoming: false } } },
  },
});
