# dropbox-sign

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested against Dropbox Sign's published OpenAPI description and its example responses. Not yet run against a real Dropbox Sign account (needs a free account in test mode). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **Dropbox Sign** (formerly HelloSign), an electronic signature service. Workflows and agents can send a file or a saved template to people for signature, check who has signed, list requests and templates, download the signed document, and cancel a request that is not complete. Nothing is deleted or removed, and no reminders or embedded signing links are created.

Built with the [declarative REST layer](../docs/declarative-plugins.md) (`definition.mjs`), targeting the [Dropbox Sign API v3](https://developers.hellosign.com/api/reference/) (OpenAPI description: github.com/hellosign/hellosign-openapi).

## Features
- **Send:** `send_for_signature` (one file from an approved folder, signers in order or all at once), `send_with_template` (people for the template's signer roles, optional cc roles)
- **Follow:** `list_signature_requests` (search by title, email or `complete:true`), `get_signature_request` (each signer's status)
- **Get the result:** `download_files` saves the documents as one PDF or a zip
- **Templates:** `list_templates`, `get_template` (role names)
- **Other:** `get_account` (who you are and how many API requests are left), `cancel_signature_request`
- Lists return `next_cursor` (the next page number); `limit` is the page size (default 20, up to 100). Use `test_mode: true` while trying it out: a test request is free and not legally binding (a free account can only send test requests).

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install dropbox-sign
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer. This is a beta release (`1.0.0-beta.1`): see [To become stable](#to-become-stable).

## Environment variables
| Variable | Required | What it is |
|---|---|---|
| `DROPBOX_SIGN_API_KEY` | one of these | Your API key (Settings > API) |
| `DROPBOX_SIGN_ACCESS_TOKEN` | one of these | An OAuth access token of your app (or a node's `access_token`) |
| `DROPBOX_SIGN_UPLOAD_DIR` | for `send_for_signature` | Folder the file to sign is read from (nothing outside it) |
| `DROPBOX_SIGN_DOWNLOAD_DIR` | for `download_files` | Folder signed documents are saved in |
| `DROPBOX_SIGN_TOOL_ALLOW_SEND` | no | `1` lets agents send documents for signature |
| `DROPBOX_SIGN_TOOL_RECIPIENT_ALLOWLIST` | for agent sends | Addresses (`jack@example.com`) or domains (`@example.com`) agents may send to; `*` allows any; unset refuses every agent send |
| `DROPBOX_SIGN_TOOL_ALLOW_CANCEL` | no | `1` lets agents cancel requests |

A workflow node may pass `access_token` instead (needs `--trust-plugin dropbox-sign`). Agent tools never accept a credential as an argument.

## Credentials
1. Create an account at [sign.dropbox.com](https://sign.dropbox.com/) (the free plan works with `test_mode`).
2. Open **Settings > API** and generate an API key, then set `DROPBOX_SIGN_API_KEY`. For an OAuth app use its access token as `DROPBOX_SIGN_ACCESS_TOKEN` instead.
3. Set the folders you want to use for files to send and signed documents.

## Scopes
An API key can do everything its account can. For OAuth tokens, the app needs the scopes `signature_request_access`, `template_access` and `basic_account_info`.

## Pricing
The API needs a Dropbox Sign API plan for real (non test) requests; test mode is free. Rate limits are about 25 requests per minute for the standard plan on some endpoints; a 429 is `rate_limited` and is retried after `Retry-After`.

## Quick start
```bash
DROPBOX_SIGN_API_KEY=... graphrt run dropbox-sign/example.yaml --plugins .
```

## Agent policy
- Reads are tools. `download_files` writes only into `DROPBOX_SIGN_DOWNLOAD_DIR`, and nothing is saved when it is unset.
- Sending (`send_for_signature`, `send_with_template`) reaches other people, so agents need `DROPBOX_SIGN_TOOL_ALLOW_SEND=1` **and** approved recipients in `DROPBOX_SIGN_TOOL_RECIPIENT_ALLOWLIST` (signers and cc roles); these tools carry the `send` effect, so a host asks a person first. The file is read only from `DROPBOX_SIGN_UPLOAD_DIR` (symlinks and other folders are refused). Signers take only a name, an email, an order and a role: no PIN or phone number.
- `cancel_signature_request` tells the signers the request was cancelled and cannot be undone, so agents need `DROPBOX_SIGN_TOOL_ALLOW_CANCEL=1`.
- A send is never retried after an unknown outcome (there is no idempotency key): check with `list_signature_requests` before repeating.
- `api_request` is turned off. Not offered at all: reminders, removing a request, embedded signing and bulk send.

## Errors
| Kind | When | What to do |
|---|---|---|
| `auth_error` | No credential, or a wrong or revoked key or token | Check the key or token |
| `invalid_input` | A signer has no name or a bad email, a role is missing, the file is not allowed, or Dropbox Sign rejected the data (its message and field are shown) | Fix the field named in the message |
| `not_found` | No such request or template | Check the id |
| `permission_denied` | An agent send to a recipient that is not approved, an opt-in is missing, or the plan does not allow it | Ask your admin, or check your plan |
| `rate_limited` | Too many calls | Wait; the call is retried automatically |

## To become stable
This plugin is **beta** because it is tested only against fixtures taken from Dropbox Sign's published OpenAPI description and its example responses and has not been run against a real account. To mark it stable, someone must run it once against:

- a free **Dropbox Sign account** with an API key (test mode), and a second inbox to receive and complete a test request; a template with one signer role

Check: `get_account`, then `send_for_signature` and `send_with_template` in `test_mode` to a test inbox, the signature completed, `get_signature_request`, `list_signature_requests`, `download_files` (the signed PDF) and a `cancel_signature_request` of a second test request all work. Then change its status in `plugin-status.json` and release `1.0.0`.

## License
Apache-2.0
