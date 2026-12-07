# M-Z release 1.0.0: what is released, what is held

Audit reports: `m-z-batch1-data.md` to `m-z-batch5-local.md`.

## Released in this PR
**1.0.0 (status stays `stable`, verified with real use before):** macos-notifications, mongodb, mysql, ocr-tesseract, open-meteo, pdf-tools, postgres, qr-code, redis, rss-reader, shell-exec, sqlite, state-store, web-browser, wikipedia, wilayah-indonesia.
(mysql had `package.json` 0.1.0 and `definition.mjs` 0.1.1; both are 1.0.0 now.)

**upwork 1.0.1-beta.1:** it was `1.0.0` with status beta (not tested with a real account). `1.0.1-beta.1` is above `1.0.0` in SemVer, so installs of `1.0.0` still get the update; it goes to the beta channel. No `min_graphrt_version` key: the catalog derives the minimum app version (0.2.0, `runtime: mcp`) from the manifest, and the key itself would raise it to 0.3.0.

## Live checks (read-only, real accounts, no secret printed)
| Plugin | Operation | Result |
|---|---|---|
| openai | `list_models` (free) | OK, 100 models returned |
| telegram-bot | `get_me` (free) | OK, the bot answered |

Supabase was not checked: the only credential in the secrets folder is a client project's, and no known table to read. Total real model calls: 0 (both calls are free listings).

## Owner decision and final release (2026-12-08)
- **Stable 1.0.0:** only plugins verified live with a real credential: **openai** (`list_models`) and **telegram-bot** (`get_me`). Both are `stable` in `plugin-status.json`.
- **Beta 1.0.0-beta.1 (beta channel, status stays `beta`):** every other M-Z plugin with an official API that the audit passed and that was still `0.x` (60 plugins, including resend and sendgrid). Their README says what is needed to reach stable: a real-account run of the reads, and of the writes where a test account makes that safe, reported in the promoting PR. `1.0.0-beta.1` is above every `0.x` and `0.x-beta` version, so nobody on an older version is stuck. Already-`1.x` betas from other work (quickbooks, xero, zendesk, upwork `1.0.1-beta.1`) are unchanged.
- **Experimental, kept on 0.x:** whatsapp-web 0.3.2, wablas 0.2.1, tiktok-shop-api 0.2.1, social-publisher 0.1.1, short-video 0.3.1, three-render 0.2.1 (patch bumps because their code changed in the audit), and qontak 0.2.0, shopee-api 0.2.0, tiktok-api 0.4.0 (no code change, no bump). Reasons: unofficial access and ban risk (whatsapp-web, wablas, tiktok-api), request signing never accepted live (shopee-api, tiktok-shop-api), no live pass (qontak, social-publisher), unattended posting and `gl` release candidate (short-video, three-render).
- The `web-search` WebAssembly module was rebuilt for the new version.

## Release notes (behaviour changes from the audit batches)
notion-api and todoist `add_comment`, zoom `create_meeting` and `update_meeting`, salesforce and zoho-crm record writes now need an opt-in env when called by an agent (nodes unchanged). shell-exec: agent `stdin` needs `allowStdin: true`, and the node `env` denylist is wider. onedrive, microsoft-graph, microsoft-teams and sentry limit what an agent `api_request` can read.

## Behaviour change: email sends by agents need an approved recipient list (resend 0.3.0, sendgrid 0.3.0)
Before, `RESEND_TOOL_ALLOW_SEND=1` or `SENDGRID_TOOL_ALLOW_SEND=1` alone let an agent email any address. Now an agent send is refused unless `RESEND_TOOL_RECIPIENT_ALLOWLIST` / `SENDGRID_TOOL_RECIPIENT_ALLOWLIST` is set to the allowed addresses or `@domain`s, or to `*` to allow any recipient on purpose (same env name and refusal as gmail-api; `*` is the convention the folder allowlists already use). The refusal says, in plain words, who to ask and what to set: "Agents cannot send email yet: no recipients are approved. Ask your admin to set ... to the addresses or domains agents may email (for example ada@example.com, @example.com), or to * to allow any recipient. A workflow step can still send email." Workflow nodes are unchanged; plain-ASCII address checks stay on even with `*`.
brevo (Lane 2) has the same optional allowlist today and the same policy file; it should get the same change so the three copies stay identical.
