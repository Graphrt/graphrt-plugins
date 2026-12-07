# Audit M-Z, batch 3: communication, CRM, email, productivity and DevOps plugins

Plugins: mailchimp, meeting-notes, meta-ads, meta-api, microsoft-graph, microsoft-teams, notion-api, pipedrive, resend, salesforce, sendgrid, sentry, slack, telegram-bot, todoist, trello, twilio, typeform, vercel, vonage, whatsapp-api, zerobounce, zoho-crm, zoom. (zoom, vercel, sentry included; 24 plugins.)
Fixtures and fakes only: 0 real model or network calls. Versions are not bumped here.

| Plugin | Finding | Fix |
|---|---|---|
| microsoft-graph, microsoft-teams | High: agent `api_request` could GET any Graph path the `.default` token covers (mail, files, other users, chats) | Path allowlist via `lib/tool-path-policy.mjs` (same as onedrive), extra-paths env per plugin; +6 tests; README |
| sentry | Medium: agent `api_request` could read project keys (DSN secret), auth tokens, app client secrets | Blocked paths extended; +5 tests; README pricing |
| telegram-bot | Medium: `api_request` allowed any `get*` method (some return credentials); no size cap on tool results (`get_updates` could flood context) | Explicit read-method allowlist; tool output truncation; `get_updates` returns only what fits and keeps the cursor after it; +3 tests; README |
| salesforce, zoho-crm | Medium: record writes open to agents (flows and workflows can send email); no tool effects | `*_TOOL_ALLOW_WRITE` opt-in, `withToolEffects`; +4 tests; README |
| zoom | Medium: `create_meeting` and `update_meeting` open to agents | `ZOOM_TOOL_ALLOW_WRITE` opt-in; +2 tests |
| notion-api | Medium: `add_comment` (sends notifications) open to agents | `NOTION_TOOL_ALLOW_COMMENT` opt-in (behaviour change: needs a release note); +1 test; README |
| todoist | Medium: `add_comment` open to agents | `TODOIST_TOOL_ALLOW_COMMENT` opt-in; +1 test; README |
| mailchimp | Medium: member writes can email people (confirmation, automations) but had no effects | `withToolEffects` (`write` + `send`); +2 tests |
| twilio, vonage | Medium: billed lookups (`lookup_phone_number_data`, `number_insight`) were `read` only | `pay` effect; +8 tests; README |
| meeting-notes | Medium: recordings and transcripts world-readable; titles could inject Markdown lines; whole WAV read with no cap; real error hidden when saving failed state threw | Modes 700/600; single-line labels capped at 200 chars; 512 MB track cap; error chaining; clear `not_found`; +5 tests |
| slack | Low: ten documented Slack error codes unmapped | Mapped; +3 tests; README scopes table |
| pipedrive | Low: error mapping, retry and redaction untested | +5 tests; README |
| trello, vercel, whatsapp-api, meta-api | Low: README sections (scopes, pricing) | README only |
| meta-ads, resend, sendgrid, typeform, zerobounce | No findings | none |

## Not done, and why
- microsoft-teams: no target allowlist for sends (an opted-in agent can post to any team or chat the user can write to, including shared channels with guests). Documented; a `MICROSOFT_TEAMS_TOOL_TARGET_ALLOWLIST` would be a feature. Owner decision.
- pipedrive: creates and updates stay open to agents (documented); watch Pipedrive's v1 to v2 endpoint migration (`/v1/notes`).
- vonage: Number Insight is sunset on 2027-02-04; replacement (Identity Insights) is JWT-only. The `pay` effect applies at every level, including free `basic`.
- meeting-notes: `recording-supervisor.mjs` runs on import and is only covered through a fake; Linux/PipeWire only; recording consent is the user's duty (warned in README).
- meta-api: an orphan Instagram container is possible after a timeout (harmless). Default Graph version differs between meta-api (v26) and meta-ads (v27).
- Version fields that disagree and are aligned in the bump pass: resend, meta-api, slack, mysql (package.json vs definition).
- Optional Lane 1: a default opt-in for any `write` tool in the declarative layer.
