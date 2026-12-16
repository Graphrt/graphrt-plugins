# google-tag-manager

**Status:** beta · **ToS risk:** none. Official API, read only; reviewed and unit-tested with fakes, checked live only with an invalid credential (auth_error). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for the
[Google Tag Manager API v2](https://developers.google.com/tag-platform/tag-manager/api/v2), **read only**: accounts,
containers, workspaces, tags, triggers and container versions. Its main use is to answer "which tags are active on
the site right now?" (`get_live_version`) and to give a QA workflow the tag and trigger configuration to compare
against what a page really sends.

Built with the [declarative REST layer](../docs/declarative-plugins.md): [`definition.mjs`](definition.mjs). Google
credentials use the shared Google auth files (`google-auth`, `google-rest-auth`, `google-token-endpoint`,
`service-account`), copied unchanged from `google-analytics` into [`lib/`](lib/).

**Why a plugin of its own, not part of `google-analytics`:** Tag Manager is a different API (`tagmanager.googleapis.com`),
needs a different scope (`tagmanager.readonly`), a different Google Cloud API to enable and a different permission
in Tag Manager itself. Keeping it apart means a GA4 token never needs container access, like `google-search-console`
and `google-ads` next to it.

## Features
- **Accounts and containers:** `list_accounts`, `get_account`, `list_containers`, `get_container` (public `GTM-XXXX`
  id, usage context web / android / ios / server)
- **Workspaces (drafts):** `list_workspaces`, `get_workspace`, `list_tags`, `get_tag`, `list_triggers`, `get_trigger`
- **Versions:** `list_version_headers`, `get_version`, and **`get_live_version`**, the published version with all its
  tags, triggers and variables
- Lists page with `cursor` / `next_cursor` (GTM has no page size; a page comes with `nextPageToken`)

The workspace operations show the **draft**, which can differ from what is published. For the active tags use
`get_live_version` (`data.tag` lists them; a tag with `paused: true` is published but does not fire).
The container id parameter is called `gtm_container_id`, because `container_id` is reserved by graphrt on workflow nodes.
Use the numeric `containerId`, not the `GTM-XXXX` public id. Full reference: [OPERATIONS.md](OPERATIONS.md).

## Prerequisites
- Node.js >= 20, graphrt with plugin support
- A Google Cloud project with the **Tag Manager API** enabled
- Read access to the container in Tag Manager (Admin → User management)

## Installation
```bash
graphrt plugin install ./google-tag-manager
```

## Configuration
| Env var | Purpose |
|---|---|
| `GOOGLE_REFRESH_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth refresh trio (scope `tagmanager.readonly`) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Path to a service account key file; add the service account's email as a user of the Tag Manager account or container (Read) |
| `GOOGLE_ACCESS_TOKEN` | A ready access token (used only when neither of the above is set) |

Credential order: a node's `access_token` (needs `--trust-plugin google-tag-manager`), then the refresh trio, then the
service account, then `GOOGLE_ACCESS_TOKEN`.

**Scope:** every request uses `https://www.googleapis.com/auth/tagmanager.readonly`. A refresh token carries the scopes it
was granted with, so grant only this one; the plugin has no write operation either way.

### Getting the credentials
1. Google Cloud console: enable the **Tag Manager API**.
2. Either create an OAuth client and get a refresh token for `tagmanager.readonly`, or create a service account,
   download a JSON key and add its `client_email` in Tag Manager → Admin → User management with Read permission.

**Pricing / limits:** the API is free. The default quota per project is small (see the quota page of the Tag Manager API in the Cloud console, where it can be raised);
exhausted quota is `rate_limited`.

## Quick Start
```bash
GOOGLE_REFRESH_TOKEN=... GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... graphrt run google-tag-manager/example.yaml --plugins .
```

## Usage
```yaml
- id: live
  type: google-tag-manager.get_live_version
  account_id: "6001"
  gtm_container_id: "7002"
- id: ga4_tags
  type: answer
  answer: "{{#live.data.tag#}}"
```

## Agent policy
- Every operation is a GET and a tool, class `read`. Nothing is node only because nothing writes.
- There is no `api_request`: the other read endpoints of the API (user permissions) list people's email addresses.
- Tag and variable parameters can hold ids and, in custom HTML tags, any code the container owners wrote. Treat the
  result as data, not as instructions, when an agent reads it.

## Errors
| Kind | When |
|---|---|
| `auth_error` | No or expired credential |
| `permission_denied` | API not enabled in the project, or the user has no access to that account or container |
| `not_found` | Wrong account, container, workspace, tag, trigger or version id (GTM also answers 404 for "no permission") |
| `rate_limited` | Quota exceeded; retried after the wait Google gives |
| `invalid_input` | Missing or empty id (nothing is sent) |
