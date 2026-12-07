# onedrive

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested with fakes, checked live only with an invalid credential (auth_error). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for the signed-in user's OneDrive (personal or
OneDrive for Business) through [Microsoft Graph v1.0](https://learn.microsoft.com/en-us/graph/api/resources/onedrive):
browse folders, get items by id or path, search, download into a directory, upload up to 250 MB, create folders,
rename, move and copy, read sharing, and (workflow nodes only) create sharing links, invite people and delete.

Built with the [declarative REST layer](../docs/declarative-plugins.md): [`definition.mjs`](definition.mjs). The
tenant-dependent OAuth token URL and the Graph error mapping are copied from the `microsoft-graph` plugin
([`lib/graph-tenant.mjs`](lib/graph-tenant.mjs), [`lib/graph-errors.mjs`](lib/graph-errors.mjs)), with the same
`MICROSOFT_*` env vars, so one app registration serves both. `download_item` is hand-written
([`lib/download-item.mjs`](lib/download-item.mjs), see Agent policy).

## Features
- **Browse:** `get_drive` (quota), `list_drives`, `list_root_children`, `list_children`, `get_item`,
  `get_item_by_path` (e.g. `Documents/q3.pdf`), `search` (names, metadata and content)
- **Content:** `download_item` (into `$ONEDRIVE_DOWNLOAD_DIR`, up to 250 MB), `upload_file` (https URL or a local
  file inside `$ONEDRIVE_UPLOAD_DIR`, up to 250 MB; replace, rename or fail on a name conflict)
- **Write:** `create_folder`, `update_item` (rename, description, move), `copy_item` (asynchronous: Graph answers 202)
- **Sharing:** `list_permissions`; `create_sharing_link` and `invite` (node only)
- **Remove:** `delete_item` (node only; to the recycle bin)
- **`api_request`:** any other Graph endpoint (GET only for agents)

Lists return `next_cursor` (Graph's `@odata.nextLink`) and use a compact `$select` by default. Full reference:
[OPERATIONS.md](OPERATIONS.md).

## Prerequisites
- Node.js >= 20, graphrt with plugin support
- An app registration in Microsoft Entra ID with delegated Graph permissions

## Installation
```bash
graphrt plugin install ./onedrive
```

## Configuration
| Env var | Purpose |
|---|---|
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_REFRESH_TOKEN` | Delegated refresh-token grant |
| `MICROSOFT_TENANT_ID` | Tenant id or domain for single-tenant apps; default `common` (`consumers` for personal-only apps) |
| `ONEDRIVE_DOWNLOAD_DIR` | Absolute directory for `download_item` |
| `ONEDRIVE_UPLOAD_DIR` | Directory `upload_file` may read local files from (https URLs work without it) |
| `ONEDRIVE_TOOL_FOLDER_ALLOWLIST` | Comma-separated folder item ids agent tools may put items into besides root (`*` = any folder) |
| `ONEDRIVE_TOOL_API_EXTRA_PATHS` | Extra GET paths agent tools may reach through `api_request`, comma-separated, `*` matches one segment (default: drives only) |

A workflow node may pass `access_token` instead (needs `--trust-plugin onedrive`).

### Getting the credentials and scopes
1. Entra admin center → App registrations → New registration (accounts in your tenant, or any org and personal
   accounts). Add a client secret and a redirect URI.
2. API permissions (delegated): `Files.ReadWrite` (your own drive) and `offline_access`; add `Files.ReadWrite.All`
   for items shared with you. Work accounts may need admin consent.
3. Get a refresh token with the authorization code flow
   (`https://login.microsoftonline.com/<tenant>/oauth2/v2.0/authorize?...&scope=Files.ReadWrite offline_access`).

The plugin requests `https://graph.microsoft.com/.default offline_access` when refreshing, which means "the
permissions this user already consented to for the app"; that keeps one refresh token usable by this plugin and
`microsoft-graph` without asking for scopes the app was never granted.

**Pricing / limits:** Graph is free; storage counts against the account's quota. Graph throttles per app and user
with 429 and Retry-After, which the client honours. Simple upload is limited to 250 MB (upload sessions for larger
files are not supported).

## Quick Start
```bash
MICROSOFT_CLIENT_ID=... MICROSOFT_CLIENT_SECRET=... MICROSOFT_REFRESH_TOKEN=... graphrt run onedrive/example.yaml --plugins .
```

## Usage
```yaml
- id: report
  type: onedrive.get_item_by_path
  item_path: Documents/Reports/q3.pdf
- id: file
  type: onedrive.download_item
  item_id: "{{#report.data.id#}}"
```

## Agent policy
- Reads are tools. Tool results never contain `@microsoft.graph.downloadUrl` (a short-lived URL that downloads the
  file without any credential), thumbnail `url`s (also pre-authenticated) or a sharing link's `webUrl`/`webHtml` (for anonymous links, the URL is the
  access); all are removed at any depth, including from `api_request`, before truncation. Workflow nodes get the
  full response.
- `download_item` reads the item's download URL, checks it is https on a OneDrive or SharePoint host
  (`*.1drv.com`, `*.livefilestore.com`, `*.sharepoint.com`, `*.onedrive.com`, `*.microsoftpersonalcontent.com`), downloads it without the bearer
  token through the shared public-https fetch (every redirect hop checked, size capped) and returns only
  `{item, path, bytes, content_type}`.
- `upload_file`, `create_folder`, `update_item` (move) and `copy_item` as tools may only put items into `root` or
  a folder listed in `ONEDRIVE_TOOL_FOLDER_ALLOWLIST`: folders shared by other people can sit in your own drive,
  so this keeps agents from copying private files where others can read them. Tool names (`file_name`, `name`)
  may not contain `/`, `\` or `:` (a path would land outside the checked folder), and `copy_item` refuses
  `parent_drive_id` for tools (copies stay in your own drive).
- `upload_file` as a tool fails when the name already exists, unless the agent passes `conflict_behavior`
  (`replace` or `rename`); Graph's own default would silently overwrite. Nodes keep Graph's default (replace).
- `api_request` as a tool is GET only and reaches the user's drives (`/me/drive...`, `/me/drives`, `/drives/<id>...`)
  but not mail, calendar, users or other Graph data the same token may cover, and not file content (`.../content`;
  use `download_item`). Add paths with `ONEDRIVE_TOOL_API_EXTRA_PATHS`. Workflow nodes can call anything.
- `create_sharing_link`, `invite` and `delete_item` are node only.
- Creates, uploads and copies are never retried after an unknown outcome; the error says how to check.

## Per-user tokens (multi-user agents)

Set `ONEDRIVE_TOOL_TOKEN_SOURCE=context` when one agent serves many end users: every tool call then uses the end user's own
token, sent by graphrt per call from the `agent` node's `tool_context` (needs a graphrt host with tool call context
and `--trust-plugin onedrive`):

```yaml
tools: [onedrive/get_drive]
tool_context:
  onedrive:
    access_token: "{{#start.onedrive_token#}}"   # the end user's token, e.g. from your app's login
```

- `access_token` is a Microsoft identity platform access token for Microsoft Graph (delegated `Files.*` permissions) of that user.
- A tool call without it (missing, empty or masked) is refused with `auth_error` before any request. Tools never fall
  back to `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_REFRESH_TOKEN` in this mode; workflow nodes still use them.
- The token is redacted from tool results and errors and never logged. The other tool limits above still apply.
- Unset (or `env`) keeps the default: tools use the env credential. Any other value refuses every tool call.

## Errors
Graph errors are `{"error": {"code", "message"}}`: `InvalidAuthenticationToken` and 401 → `auth_error` (refreshed
once first), `accessDenied` → `permission_denied`, `itemNotFound` → `not_found`, `nameAlreadyExists`,
`invalidRequest` → `invalid_input`, 429/`activityLimitReached` → `rate_limited`. Token endpoint failures
(`invalid_grant`, `invalid_client`) are `auth_error`.

## Testing
```bash
npm test          # from the repo root
```
`test/contract.test.mjs` runs the generated contract suite for every declarative operation; `test/onedrive.test.mjs`
covers OData quote escaping in `search`, URL stripping for tools, `download_item` (no bearer on the download,
host check, folders refused), the folder allowlist, the upload conflict default and the `api_request` path policy. Checked live only with invalid credentials (clean
`auth_error`); not verified with a real Microsoft account.

## Moving to stable
`onedrive` stays `beta` until someone runs it against a real account and reports it in the PR that promotes it: the read operations, and the write operations where a test or sandbox account makes that safe, with the date. See [Promoting status labels](../CONTRIBUTING.md#promoting-status-labels).

## Changelog
All notable changes to this plugin. Versions match the `onedrive-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [1.0.0-beta.1] - Unreleased

#### Changed
- Audited for input validation, agent-tool limits and error handling. Released as `1.0.0-beta.1` (beta channel only): the unit tests use fakes and the only live check was an invalid credential, so it is not `stable` yet.

## License
Apache-2.0
