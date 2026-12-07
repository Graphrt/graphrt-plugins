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

## Held until the owner decides
- **Beta plugins (about 55)** that the audit passed: their live check so far is an invalid credential only. Proposal: 1.0.0 and `stable` for those with a live check (openai, telegram-bot), `1.0.0-beta.1` (beta channel) for the rest until a real account runs them. Not part of this PR.
- **Experimental, not production:** whatsapp-web, wablas (unofficial, ban risk), qontak, shopee-api, tiktok-shop-api (signing never accepted live), tiktok-api (unofficial Business endpoints, unattended posting conflicts with guidelines), social-publisher (no live pass), short-video, three-render (`gl` is a release candidate). They stay `0.x` and `experimental`.

## Release notes (behaviour changes from the audit batches)
notion-api and todoist `add_comment`, zoom `create_meeting` and `update_meeting`, salesforce and zoho-crm record writes now need an opt-in env when called by an agent (nodes unchanged). shell-exec: agent `stdin` needs `allowStdin: true`, and the node `env` denylist is wider. onedrive, microsoft-graph, microsoft-teams and sentry limit what an agent `api_request` can read.
