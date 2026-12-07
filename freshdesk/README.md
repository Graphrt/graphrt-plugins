# freshdesk

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested against fixtures shaped as in the Freshdesk API reference. Not yet run against a real Freshdesk account (needs a free trial account). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **Freshdesk**, the helpdesk of Freshworks popular with small and mid-size teams. Workflows and agents can find and read tickets and their conversations, search tickets, look up contacts, companies and agents, open tickets, change their status, priority, assignee, tags or custom fields, add private notes, and (with a separate opt-in) reply to the customer. Nothing is ever deleted or merged.

Built with the [declarative REST layer](../docs/declarative-plugins.md) (`definition.mjs`), targeting the [Freshdesk API v2](https://developers.freshdesk.com/api/).

## Features
- **Tickets:** `list_tickets` (30 per page, up to 100), `get_ticket` (optionally with conversations), `list_conversations`, `search_tickets` (Freshdesk query language, at most 10 pages)
- **People:** `get_me`, `list_contacts`, `get_contact`, `list_companies`, `list_agents`
- **Change:** `create_ticket`, `update_ticket`, `add_private_note`
- **Talk to the customer:** `reply_to_customer` sends a reply to the ticket's requester
- **`api_request`:** any other read endpoint (GET only)
- Status codes: 2 open, 3 pending, 4 resolved, 5 closed; priority 1 low, 2 medium, 3 high, 4 urgent.

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install freshdesk
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer. This is a beta release (`1.0.0-beta.1`): see [To become stable](#to-become-stable).

## Environment variables
| Variable | Required | What it is |
|---|---|---|
| `FRESHDESK_DOMAIN` | yes | Your domain, the part before `.freshdesk.com` |
| `FRESHDESK_API_KEY` | yes | Your API key (redacted everywhere) |
| `FRESHDESK_TOOL_ALLOW_WRITE` | no | `1` lets agents create and update tickets and add private notes |
| `FRESHDESK_TOOL_ALLOW_REPLY` | no | `1` lets agents send replies to customers |

A workflow node may pass `access_token` instead (needs `--trust-plugin freshdesk`). Agent tools never accept a credential as an argument.

## Credentials
1. In Freshdesk click your profile picture, then **Profile settings**.
2. Under **Your API Key** copy the key (you may need to solve a captcha).
3. Set `FRESHDESK_DOMAIN` and `FRESHDESK_API_KEY`. The key acts as that agent, so use a dedicated agent with the least role that works.

## Scopes
The key has the permissions of the agent's role.

## Pricing
The API is included in Freshdesk plans. Rate limits depend on the plan (from 50 to 700 calls per minute, with lower limits for some endpoints such as ticket creation); a 429 is `rate_limited` and is retried after `Retry-After`.

## Quick start
```bash
FRESHDESK_DOMAIN=... FRESHDESK_API_KEY=... graphrt run freshdesk/example.yaml --plugins .
```

## Agent policy
- Reads are tools. `create_ticket`, `update_ticket` and `add_private_note` change your helpdesk, so agents need `FRESHDESK_TOOL_ALLOW_WRITE=1`. Creating a ticket can email the customer through your own Freshdesk automations.
- `reply_to_customer` writes to a customer: it needs its own `FRESHDESK_TOOL_ALLOW_REPLY=1` and carries the `send` effect, so a host asks a person first. It has no cc or bcc fields, so it only goes to the ticket's own requester.
- Notes and replies are never retried after an unknown outcome; read the ticket's conversations before repeating.
- Not offered at all: deleting or merging tickets, and changing contacts or agents.
- `api_request` as a tool may only GET; writes go through the operations above or a workflow node.

## Errors
| Kind | When | What to do |
|---|---|---|
| `auth_error` | Wrong domain or API key | Check the two variables |
| `invalid_input` | Freshdesk rejected the data (the message carries the field and reason) | Fix the field named in the message |
| `rate_limited` | Too many calls for your plan | Wait; the call is retried automatically |
| `not_found` | No such ticket or contact | Check the id |

## To become stable
This plugin is **beta** because it is tested only against fixtures taken from the request and response examples of the Freshdesk API v2 reference and has not been run against a real account. To mark it stable, someone must run it once against:

- a Freshdesk **free trial account** with an API key and a few test tickets

Check: `get_me`, `list_tickets` (two pages), `search_tickets`, `list_conversations`, then `create_ticket`, `add_private_note` and `update_ticket` on a test ticket all work, and `reply_to_customer` reaches a test requester. Then change its status in `plugin-status.json` and release `1.0.0`.

## License
Apache-2.0
