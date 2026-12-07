# telegram-bot

**Status:** stable · **ToS risk:** low. Official API; a real read-only call ran against a live account on 2026-12-08 (get_me), plus review and tests with fakes. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for the official **Telegram Bot API**. It reads a
bot's updates by long polling, sends and edits messages, sends photos and documents, answers inline-keyboard
button presses and manages the webhook. Every operation is a workflow node; all except the webhook operations
are also agent tools.

## Features
- **Updates:** `get_updates` with a cursor (`next_cursor` = last `update_id` + 1), long polling up to 25 s
- **Sending:** text (MarkdownV2/HTML/Markdown, replies, silent, keyboards, forum topics), photos and documents by
  URL or `file_id`, chat actions ("typing…")
- **Messages:** edit text, delete, forward; answer callback queries
- **Info:** the bot itself, a chat, a chat's member count
- **Webhook (node only):** set, delete, get info
- **`api_request`:** any other Bot API method, by method name only. Agents (tool calls) may only use an allowlist of read methods (`getChat`, `getChatMember`, `getFile`, `getMyCommands` and similar; not every `get*` name, since some return credentials); anything that sends, pays or deletes must be a dedicated operation or a workflow node. `getUpdates`, the webhook methods, `logOut` and `close` are refused
- The bot token never appears in errors or responses (it is redacted everywhere, including `api_request`)

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Prerequisites
- Node.js >= 20, graphrt with plugin support
- A bot token from [@BotFather](https://t.me/BotFather) (`/newbot`)

## Installation
```bash
graphrt plugin install ./telegram-bot
```
No `npm install` needed: the plugin has no dependencies.

## Configuration
| Env var | Required | Description |
|---------|----------|-------------|
| `TELEGRAM_BOT_TOKEN` | yes | Bot token `"<bot id>:<secret>"` from @BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | no | Sent by `set_webhook` as `secret_token`: Telegram puts it in the `X-Telegram-Bot-Api-Secret-Token` header of every webhook call (1-256 of `A-Z a-z 0-9 _ -`) |
| `TELEGRAM_TOOL_ALLOW_SEND` | no | `1` lets **agent tools** send, forward and edit messages (see [Agent policy](#agent-policy)). Workflow nodes don't need it |
| `TELEGRAM_TOOL_RECIPIENT_ALLOWLIST` | with `TELEGRAM_TOOL_ALLOW_SEND` | Comma-separated chats agent tools may write to: numeric chat ids (`123456789`, `-1001234567890`) or `@channelusername`, matched exactly. Unset refuses every agent send |

graphrt starts plugins with a clean environment, and only these variables are passed through. A node can take
`access_token` to use another bot's token. Pass it from a secret and trust the plugin (`--trust-plugin telegram-bot`).

### Credentials
Open [@BotFather](https://t.me/BotFather), send `/newbot` and copy the token it returns into `TELEGRAM_BOT_TOKEN`.
The bot must be added to a group or channel (as admin for channels) before it can write there; a user must
have started the bot before it can message them.

### Scopes
The Bot API has no OAuth scopes. What a bot may do depends on its chat rights: channels need it as an admin with
"Post messages", `delete_message` needs "Delete messages" for other people's messages, and group privacy mode
decides which group messages `get_updates` sees (change it with `/setprivacy` in @BotFather).

### Pricing
The Bot API is free. Limits: about 1 message per second per chat, 20 messages per minute per group, and about 30
messages per second overall; exceeding them gives a 429 with `retry_after`. Paid broadcast is a separate Telegram feature that this plugin does not use.

## Quick Start
```bash
export TELEGRAM_BOT_TOKEN=123456:ABC...
graphrt run telegram-bot/example.yaml --plugins .
```
The example only calls `get_me`; it sends nothing.

## Usage
```yaml
- id: updates
  type: telegram-bot.get_updates
  cursor: "{{#state.value#}}"      # e.g. from state-store; empty on the first run
  long_poll_seconds: 20
  allowed_updates: '["message","callback_query"]'
- id: reply
  type: telegram-bot.send_message
  chat_id: "{{#start.chat_id#}}"
  text: "Pesanan *{{#start.order_id#}}* sudah dikirim"
  parse_mode: MarkdownV2
  reply_markup: '{"inline_keyboard":[[{"text":"Lacak","callback_data":"track"}]]}'
```

### Reading updates
- Telegram keeps updates for 24 hours. A call with `offset` (`cursor`) confirms, and drops, every update below it.
- Pass `next_cursor` back as `cursor`, or store it (for example with the `state-store` plugin). Calling without a
  cursor returns the unconfirmed updates again, so you would see the same updates twice.
- `next_cursor` is null when no updates came back. Calling again without a cursor is then safe.
- `long_poll_seconds` (0-25 s) is the long-poll wait (sent to Telegram as `timeout`). The request gets its own
  timeout of `long_poll_seconds` + 10 s, which fits in the plugin's call limit.
- `get_updates` fails with a 409 conflict while a webhook is set, or while another process polls the same bot.

### Sending
- **No automatic resend.** Sends are POSTs. A send that fails with an unknown outcome (a timeout, network error or
  5xx) is not retried, so the message is never sent twice. Check the chat before sending again. A 429 (flood
  control) means nothing was sent: it is retried after Telegram's `retry_after` when that is 60 s or less.
- `chat_id` is a numeric id (`"123456789"`, `"-1001234567890"` for supergroups and channels) or `"@channelusername"`.
- **Photos and documents** are sent by http(s) URL (Telegram downloads them: photos up to 5 MB, other files up to
  20 MB, and documents by URL only work for PDF and ZIP) or by `file_id` of a file already on Telegram. Local file
  upload is not supported in this version.
- `reply_to_message_id` is sent as `reply_parameters.message_id`.

### Agent policy
- Reads (`get_updates`, `get_me`, `get_chat`, `get_chat_member_count`), `send_chat_action` and
  `answer_callback_query` are tools. `api_request` is limited to an allowlist of read methods for tools. Tool results are truncated at 100,000 characters; `get_updates` as a tool returns only as many updates as fit and leaves the rest unconfirmed, so the next call (with `next_cursor`) delivers them.
- `send_message`, `send_photo`, `send_document`, `forward_message` and `edit_message_text` are tools only with
  `TELEGRAM_TOOL_ALLOW_SEND=1` **and** the target `chat_id` in `TELEGRAM_TOOL_RECIPIENT_ALLOWLIST`. An empty or unset
  allowlist refuses every agent send, so the opt-in alone never lets an agent write to any chat the bot is in.
  For `forward_message` the target is `chat_id`, not `from_chat_id`. Tools cannot edit inline messages
  (`inline_message_id`), which name no chat to check.
- A refused call fails with `permission_denied` and reaches no API.
- `delete_message` and the webhook operations are node only.

### Webhooks
`set_webhook`, `delete_webhook` and `get_webhook_info` are node only, because they change where the bot's updates
go. graphrt plugins can't receive webhooks, so use them only when your own receiver handles the updates.

## Errors
| Kind | When |
|------|------|
| `invalid_input` | Bad arguments (chat id, lengths, local file paths, `api_request` paths); Telegram 400; group migrated to a supergroup (the new chat id is in the message) |
| `auth_error` | Missing, malformed or revoked token (401) |
| `permission_denied` | 403: the bot was blocked by the user, kicked, or lacks rights in the chat |
| `not_found` | 404 (unknown method); 400 "chat not found", "message to edit not found" |
| `rate_limited` | 429 flood control, with `retry_after` |
| `api_error` | 409 conflict (webhook set, or another getUpdates poller), 5xx |
| `network_error`, `timeout`, `cancelled` | As named |

## Development
From the repo root: `npm run sync` after changing `definition.mjs`, `operations/` or `shared/`, then `npm test`.
`lib/shared/` is a generated copy of `/shared/lib`. Don't edit it.

## Changelog
All notable changes to this plugin. Versions match the `telegram-bot-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [1.0.0] - Unreleased

#### Changed
- First production release (stable). Audited for input validation, agent-tool limits and error handling; a real read-only call ran against a live account on 2026-12-08. Audit notes: [docs/audits/m-z-release.md](../docs/audits/m-z-release.md).

### [Unreleased]
Manifest version 0.2.0, not released yet.

#### Added
- The manifest declares tool effects: on Graphrt 0.7.0 and newer an agent asks before it runs the send tools (`send_message`, `send_photo`, `send_document`, `edit_message_text`, `forward_message`). Add `telegram-bot/<tool>` to `auto_approve` to skip the question (#120).

#### Changed
- **Breaking for agents:** sending, forwarding and editing messages as an agent tool now needs `TELEGRAM_TOOL_ALLOW_SEND=1` and the chat in `TELEGRAM_TOOL_RECIPIENT_ALLOWLIST` (refused by default), and `delete_message` is node only. Workflow nodes are unchanged (#109).
- **Breaking:** needs Graphrt 0.7.0 or newer (`min_graphrt_version`); Graphrt 0.6 and older refuse to load this version (#123, #124).

### [0.1.0] - 2026-11-19

#### Added
- First release.

#### Changed
- **Breaking:** `get_updates` parameter `timeout` is now `long_poll_seconds` (still sent to Telegram as `timeout`). Graphrt takes `timeout` from every workflow node, so the old name was silently dropped on nodes (every node poll returned at once); tool calls that passed `timeout` must use `long_poll_seconds` (#35).

## License
Apache-2.0
