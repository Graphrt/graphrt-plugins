# freshdesk operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `freshdesk.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `get_me` | The agent this API key belongs to |  |
| `list_tickets` | Tickets of the last 30 days (use updated_since for older), newest first, 30 per page (up to 100) | filter, requester_id, email, company_id, updated_since, order_by, order_type, include, cursor, limit |
| `get_ticket` | One ticket, optionally with its conversations, requester, company or stats | **ticket_id**, include |
| `list_conversations` | The replies and notes of a ticket, oldest first, 30 per page (up to 100) | **ticket_id**, cursor, limit |
| `search_tickets` | Search tickets with Freshdesk's query language, e.g. "status:2 AND priority:4" or "tag:'refund'"; 30 per page, at most 10 pages | **query**, cursor |
| `list_contacts` | Customers, 30 per page (up to 100) | email, company_id, updated_since, cursor, limit |
| `get_contact` | One customer | **contact_id** |
| `list_companies` | Customer companies, 30 per page (up to 100) | cursor, limit |
| `list_agents` | Support agents (ids for assigning tickets), 30 per page (up to 100) | email, cursor, limit |
| `create_ticket` | Open a ticket for a customer (Freshdesk may email the customer according to your automations) (as an agent tool only when FRESHDESK_TOOL_ALLOW_WRITE=1) | **subject**, **description**, email, requester_id, name, source, status, priority, ticket_type, responder_id, group_id, tags, custom_fields |
| `update_ticket` | Change a ticket's status, priority, type, assignee, group, tags or custom fields (no message is sent) (as an agent tool only when FRESHDESK_TOOL_ALLOW_WRITE=1) | **ticket_id**, status, priority, ticket_type, responder_id, group_id, tags, custom_fields |
| `add_private_note` | Add a note that only agents see; the customer is not told (as an agent tool only when FRESHDESK_TOOL_ALLOW_WRITE=1) | **ticket_id**, **body** |
| `reply_to_customer` | Send a reply on a ticket; Freshdesk emails it to the customer who opened the ticket (as an agent tool only when FRESHDESK_TOOL_ALLOW_REPLY=1) | **ticket_id**, **body** |
| `api_request` | Call any Freshdesk API v2 endpoint that has no dedicated operation, e.g. path "/tickets/1". Only the API's own host is allowed. | method, **path**, query, body |
