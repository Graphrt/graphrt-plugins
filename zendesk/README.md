# zendesk

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested against fixtures from Zendesk's published OpenAPI description. Not yet run against a real Zendesk account (needs a trial or sandbox account). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **Zendesk Support**, the helpdesk many companies use for customer service. Workflows and agents can find and read tickets and their conversations, search tickets, users and organizations, open tickets, update their status, priority, assignee or tags, add internal notes, and (with a separate opt-in) reply to the customer. Nothing is ever deleted or merged.

Built with the [declarative REST layer](../docs/declarative-plugins.md) (`definition.mjs`), targeting the [Zendesk Support API v2](https://developer.zendesk.com/api-reference/ticketing/introduction/).

## Features
- **Tickets:** `list_tickets` (cursor pages of 25, up to 100), `get_ticket`, `list_ticket_comments` (public replies and internal notes), `search` (Zendesk search syntax, e.g. `type:ticket status:open priority:high`)
- **People:** `get_me`, `list_users`, `get_user`, `list_organizations`
- **Change:** `create_ticket`, `update_ticket` (status, priority, type, assignee, group, additional tags), `add_internal_note`
- **Talk to the customer:** `reply_to_customer` sends a public reply (Zendesk emails it)
- **`api_request`:** any other read endpoint (GET only)

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install zendesk
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer. This is a beta release (`1.0.0-beta.1`): see [To become stable](#to-become-stable).

## Environment variables
| Variable | Required | What it is |
|---|---|---|
| `ZENDESK_SUBDOMAIN` | yes | Your subdomain, the part before `.zendesk.com` |
| `ZENDESK_EMAIL` | yes | Email of the agent the token belongs to |
| `ZENDESK_API_TOKEN` | yes | An API token (redacted everywhere) |
| `ZENDESK_TOOL_ALLOW_WRITE` | no | `1` lets agents create and update tickets and add internal notes |
| `ZENDESK_TOOL_ALLOW_REPLY` | no | `1` lets agents send public replies to customers |

A workflow node may pass `access_token` instead (needs `--trust-plugin zendesk`). Agent tools never accept a credential as an argument.

## Credentials
1. In Zendesk go to **Admin Center > Apps and integrations > APIs > API tokens** and turn on token access.
2. Add an API token and copy it (Zendesk shows it once).
3. Set `ZENDESK_SUBDOMAIN`, `ZENDESK_EMAIL` and `ZENDESK_API_TOKEN`. The token acts as that agent, so use a dedicated agent with the least role that works. A workflow node may pass an OAuth `access_token` instead.

## Scopes
The token has the permissions of the agent. For OAuth tokens: `read` for the read operations and `write` for the others.

## Pricing
The API is included in Zendesk Support plans. Rate limits depend on the plan (from 100 to 700 requests per minute); the search endpoint has its own lower limit and returns at most 1000 results. A 429 is `rate_limited` and is retried after `Retry-After`.

## Quick start
```bash
ZENDESK_SUBDOMAIN=... ZENDESK_EMAIL=... ZENDESK_API_TOKEN=... graphrt run zendesk/example.yaml --plugins .
```

## Agent policy
- Reads are tools. `create_ticket`, `update_ticket` and `add_internal_note` change your helpdesk, so agents need `ZENDESK_TOOL_ALLOW_WRITE=1`. Creating a ticket can email the customer through your own Zendesk triggers.
- `reply_to_customer` writes to a customer: it needs its own `ZENDESK_TOOL_ALLOW_REPLY=1` and carries the `send` effect, so a host asks a person first. It only replies on an existing ticket and takes no recipients.
- Notes and replies are never retried after an unknown outcome; read the ticket's comments before repeating.
- Not offered at all: deleting or merging tickets, changing users, and side conversations.
- `api_request` as a tool may only GET; writes go through the operations above or a workflow node.

## Errors
| Kind | When | What to do |
|---|---|---|
| `auth_error` | Wrong subdomain, email or token, or API token access is off | Check the three variables and that token access is enabled |
| `invalid_input` | Zendesk rejected the data (RecordInvalid lists each field) | Fix the field named in the message |
| `rate_limited` | Too many calls for your plan | Wait; the call is retried automatically |
| `not_found` | No such ticket or user | Check the id |

## To become stable
This plugin is **beta** because it is tested only against fixtures taken from the examples in Zendesk's published OpenAPI description and has not been run against a real account. To mark it stable, someone must run it once against:

- a Zendesk **trial or sandbox account** with API token access, one agent and a few test tickets

Check: `get_me`, `list_tickets` (two cursor pages), `search`, `list_ticket_comments`, then `create_ticket`, `add_internal_note` and `update_ticket` on a test ticket all work, and `reply_to_customer` reaches a test requester. Then change its status in `plugin-status.json` and release `1.0.0`.

## License
Apache-2.0
