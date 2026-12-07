import assert from "node:assert/strict";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { pluginDefinition } from "../definition.mjs";

// Fixtures follow the examples in Zendesk's published OpenAPI description (developer.zendesk.com/zendesk/oas.yaml).
const API = "https://acme.zendesk.com/api/v2";
const ENVIRONMENT = { ZENDESK_SUBDOMAIN: "acme", ZENDESK_EMAIL: "agent@example.com" };
const ticket = { id: 35436, subject: "Help, my printer is on fire!", status: "open", priority: "high", requester_id: 20978392, assignee_id: 235323, tags: ["enterprise"] };
const cursorPage = (key, items) => ({ body: { [key]: items, meta: { has_more: true, after_cursor: "eyJvIjoiaWQiLCJ2IjoiYVFFPSJ9", before_cursor: "xyz" }, links: { next: `${API}/x`, prev: `${API}/y` } } });
const absent = { method: "GET", query: "absent" };

describeRestPluginContract(pluginDefinition, {
  environment: ENVIRONMENT,
  checkAuth: (call, credential) => assert.equal(call.headers.authorization, `Basic ${Buffer.from(`agent@example.com/token:${credential}`).toString("base64")}`),
  operations: {
    get_me: { args: {}, request: { ...absent, url: `${API}/users/me` }, response: { body: { user: { id: 1, role: "admin" } } }, expect: { data: { id: 1, role: "admin" } } },
    list_tickets: {
      args: { sort: "-created_at", include: "users", limit: 50, cursor: "eyJvIjoiaWQiLCJ2IjoiYVFFPSJ9" },
      request: { method: "GET", url: `${API}/tickets`, query: { sort: "-created_at", include: "users", "page[size]": "50", "page[after]": "eyJvIjoiaWQiLCJ2IjoiYVFFPSJ9" } },
      response: cursorPage("tickets", [ticket]),
      expect: { data: [ticket] },
    },
    get_ticket: { args: { ticket_id: "35436" }, request: { ...absent, url: `${API}/tickets/35436` }, response: { body: { ticket } }, expect: { data: ticket } },
    list_ticket_comments: {
      args: { ticket_id: "35436", sort_order: "desc" },
      request: { method: "GET", url: `${API}/tickets/35436/comments`, query: { sort_order: "desc", "page[size]": "25" } },
      response: cursorPage("comments", [{ id: 1, body: "The fire is very colorful.", public: true }]),
      expect: { data: [{ id: 1, body: "The fire is very colorful.", public: true }] },
    },
    search: {
      args: { query: "type:ticket status:open", sort_by: "updated_at", sort_order: "desc" },
      request: { method: "GET", url: `${API}/search`, query: { query: "type:ticket status:open", sort_by: "updated_at", sort_order: "desc", per_page: "25" } },
      response: { body: { results: [{ ...ticket, result_type: "ticket" }], count: 1, next_page: null, previous_page: null } },
      expect: { data: [{ ...ticket, result_type: "ticket" }] },
    },
    list_users: { args: { role: "agent" }, request: { method: "GET", url: `${API}/users`, query: { role: "agent", "page[size]": "25" } }, response: cursorPage("users", [{ id: 235323, name: "Agent" }]), expect: { data: [{ id: 235323, name: "Agent" }] } },
    get_user: { args: { user_id: "20978392" }, request: { ...absent, url: `${API}/users/20978392` }, response: { body: { user: { id: 20978392, name: "Customer" } } }, expect: { data: { id: 20978392, name: "Customer" } } },
    list_organizations: { args: {}, request: { method: "GET", url: `${API}/organizations`, query: { "page[size]": "25" } }, response: cursorPage("organizations", [{ id: 509974, name: "Acme" }]), expect: { data: [{ id: 509974, name: "Acme" }] } },
    create_ticket: {
      args: { subject: "Printer", description: "It is on fire", requester_email: "ada@example.com", requester_name: "Ada", priority: "high", tags: ["fire"] },
      request: { method: "POST", url: `${API}/tickets`, query: "absent", json: { ticket: { subject: "Printer", comment: { body: "It is on fire" }, requester: { email: "ada@example.com", name: "Ada" }, priority: "high", tags: ["fire"] } } },
      response: { body: { ticket } },
    },
    update_ticket: { args: { ticket_id: "35436", status: "pending", add_tags: ["waiting"] }, request: { method: "PUT", url: `${API}/tickets/35436`, query: "absent", json: { ticket: { status: "pending", additional_tags: ["waiting"] } } }, response: { body: { ticket } } },
    add_internal_note: { args: { ticket_id: "35436", body: "Called the customer" }, request: { method: "PUT", url: `${API}/tickets/35436`, query: "absent", json: { ticket: { comment: { body: "Called the customer", public: false } } } }, response: { body: { ticket } } },
    reply_to_customer: { args: { ticket_id: "35436", body: "We are on it", status: "pending" }, request: { method: "PUT", url: `${API}/tickets/35436`, query: "absent", json: { ticket: { comment: { body: "We are on it", public: true }, status: "pending" } } }, response: { body: { ticket } } },
  },
});
