# zendesk operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `zendesk.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
Nodes also accept an optional `access_token`. **Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `get_me` | The agent this login belongs to, with role and account |  |
| `list_tickets` | Tickets, newest first by default, 25 per page (up to 100) | sort, include, cursor, limit |
| `get_ticket` | One ticket with status, priority, requester, assignee and tags | **ticket_id**, include |
| `list_ticket_comments` | The public replies and internal notes of a ticket, oldest first | **ticket_id**, sort_order, cursor, limit |
| `search` | Zendesk search, e.g. "type:ticket status:open priority:high" or "type:user email:ada@example.com"; up to 1000 results in total, 100 per page | **query**, sort_by, sort_order, cursor, limit |
| `list_users` | Customers and agents, 25 per page (up to 100) | role, cursor, limit |
| `get_user` | One customer or agent | **user_id** |
| `list_organizations` | Customer organizations, 25 per page (up to 100) | cursor, limit |
| `create_ticket` | Open a ticket for a customer (the customer may get an email according to your Zendesk triggers) (as an agent tool only when ZENDESK_TOOL_ALLOW_WRITE=1) | **subject**, **description**, requester_email, requester_name, requester_id, tags, status, priority, ticket_type, assignee_id, group_id, add_tags |
| `update_ticket` | Change a ticket's status, priority, type, assignee, group or add tags (no message is sent) (as an agent tool only when ZENDESK_TOOL_ALLOW_WRITE=1) | **ticket_id**, status, priority, ticket_type, assignee_id, group_id, add_tags |
| `add_internal_note` | Add a private note that only agents see; the customer is not told (as an agent tool only when ZENDESK_TOOL_ALLOW_WRITE=1) | **ticket_id**, **body** |
| `reply_to_customer` | Send a public reply on a ticket; Zendesk emails it to the customer (as an agent tool only when ZENDESK_TOOL_ALLOW_REPLY=1) | **ticket_id**, **body**, status |
| `api_request` | Call any Zendesk Support API endpoint that has no dedicated operation, e.g. path "/tickets/1". Only the API's own host is allowed. | method, **path**, query, body |
