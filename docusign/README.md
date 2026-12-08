# docusign

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested against DocuSign's published OpenAPI description. Not yet run against a real DocuSign account (needs a free developer sandbox account). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **DocuSign**, the electronic signature service. Workflows and agents can send a file or a saved template to people for signature, check who has signed, list envelopes (documents sent for signature) and templates, download the signed document and the certificate of completion, and cancel (void) an envelope that is not finished. Nothing is ever deleted.

Built with the [declarative REST layer](../docs/declarative-plugins.md) (`definition.mjs`), targeting the [DocuSign eSignature REST API v2.1](https://developers.docusign.com/docs/esign-rest-api/reference/) (OpenAPI description: github.com/docusign/OpenAPI-Specifications).

## Features
- **Send:** `send_envelope_from_template` (the people who fill the template's roles), `send_envelope_from_file` (files from an approved folder, signers in order, optional copies); `status: created` saves a draft in DocuSign instead of emailing
- **Follow:** `list_envelopes` (by date, status, text), `get_envelope`, `list_envelope_recipients` (who has signed), `list_envelope_documents`, `get_envelope_audit_events`
- **Get the result:** `download_document` saves a document, `combined` (all in one PDF), `archive` or `certificate` as a file
- **Templates:** `list_templates`, `get_template` (role names)
- **Cancel:** `void_envelope` (the signers are told)
- Lists return `next_cursor` (the next start position); `limit` is the page size (default 25, up to 100).

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install docusign
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer. This is a beta release (`1.0.0-beta.1`): see [To become stable](#to-become-stable).

## Environment variables
| Variable | Required | What it is |
|---|---|---|
| `DOCUSIGN_BASE_URI` | yes | `https://demo.docusign.net` for the developer sandbox, or the `base_uri` of your account (for example `https://na3.docusign.net`) |
| `DOCUSIGN_ACCOUNT_ID` | yes | Your API Account ID (DocuSign Settings > Apps and Keys) |
| `DOCUSIGN_ACCESS_TOKEN` | one of these | An OAuth access token (lasts 1 hour), or |
| `DOCUSIGN_INTEGRATION_KEY`, `DOCUSIGN_USER_ID`, `DOCUSIGN_PRIVATE_KEY` | one of these | JWT Grant: the plugin gets and renews tokens itself. The private key is the RSA key in PEM form (or its base64); the user id is the GUID of the user the integration acts as |
| `DOCUSIGN_AUTH_SERVER` | no | `account-d.docusign.com` (sandbox) or `account.docusign.com`; by default it follows the base address |
| `DOCUSIGN_UPLOAD_DIR` | for `send_envelope_from_file` | Folder the files to sign are read from (nothing outside it) |
| `DOCUSIGN_DOWNLOAD_DIR` | for `download_document` | Folder signed documents are saved in |
| `DOCUSIGN_TOOL_ALLOW_SEND` | no | `1` lets agents send documents for signature |
| `DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST` | for agent sends | Addresses (`ada@example.com`) or domains (`@example.com`) agents may send to; `*` allows any; unset refuses every agent send |
| `DOCUSIGN_TOOL_ALLOW_VOID` | no | `1` lets agents cancel envelopes |

A workflow node may pass `access_token` instead (needs `--trust-plugin docusign`). Agent tools never accept a credential as an argument.

## Credentials
1. Create a free developer account at [developers.docusign.com](https://developers.docusign.com/) (the sandbox, `demo.docusign.net`).
2. In **Settings > Apps and Keys** create an app: note the **Integration Key**, add an **RSA keypair** and copy the private key once, and add a redirect URI. Note the **API Account ID** and your **User ID** (GUID).
3. Give consent once for the JWT login: open `https://account-d.docusign.com/oauth/auth?response_type=code&scope=signature%20impersonation&client_id=<integration key>&redirect_uri=<your redirect URI>` signed in as the user and accept. (The plugin's error message repeats this link when consent is missing.)
4. Set the variables above. For production, go through DocuSign's go-live review, then use `account.docusign.com` and your account's `base_uri`.

## Scopes
JWT Grant uses `signature` and `impersonation`. With your own access token, `signature` covers every operation here.

## Pricing
The sandbox is free. In production API use needs a DocuSign plan with API access (envelope and API call limits depend on the plan); a 429 is `rate_limited` and is retried after `Retry-After`. Sending an envelope uses one of your plan's envelopes.

## Quick start
```bash
DOCUSIGN_BASE_URI=https://demo.docusign.net DOCUSIGN_ACCOUNT_ID=... DOCUSIGN_ACCESS_TOKEN=... graphrt run docusign/example.yaml --plugins .
```

## Agent policy
- Reads are tools. `download_document` writes only into `DOCUSIGN_DOWNLOAD_DIR`, and nothing is saved when it is unset.
- Sending (`send_envelope_from_template`, `send_envelope_from_file`) reaches other people, so agents need `DOCUSIGN_TOOL_ALLOW_SEND=1` **and** approved recipients in `DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST`; these tools carry the `send` effect, so a host asks a person first. Files come only from `DOCUSIGN_UPLOAD_DIR` (symlinks, other folders and web addresses are refused).
- `void_envelope` tells the signers the envelope was cancelled and cannot be undone, so agents need `DOCUSIGN_TOOL_ALLOW_VOID=1`.
- A send is never retried after an unknown outcome (DocuSign has no idempotency key): check with `list_envelopes` before repeating.
- `api_request` is turned off, so an agent cannot reach other endpoints (signing links, recipient changes, accounts). Not offered at all: deleting, correcting recipients and embedded signing.

## Errors
| Kind | When | What to do |
|---|---|---|
| `auth_error` | No credential, the token expired, or JWT consent or keys are wrong (the message says which) | Renew the token, or check the key, user id and consent |
| `invalid_input` | A signer has no name or a bad email, a role name is missing, a file is not allowed, or DocuSign rejected the data (its message is shown) | Fix the field named in the message |
| `not_found` | No such envelope or template | Check the id and the account |
| `permission_denied` | An agent send to a recipient that is not approved, or an opt-in is missing | Ask your admin to approve the recipient or enable the opt-in |
| `rate_limited` | Too many calls | Wait; the call is retried automatically |

## To become stable
This plugin is **beta** because it is tested only against fixtures taken from the models of DocuSign's published OpenAPI description and has not been run against a real account. To mark it stable, someone must run it once against:

- a free DocuSign **developer sandbox account** with an integration key (RSA keypair), user consent and a template with one signer role

Check: `list_envelopes`, then `send_envelope_from_file` and `send_envelope_from_template` to a test inbox, the signature completed in the sandbox, `list_envelope_recipients`, `download_document` (`combined`) and a `void_envelope` of a second test envelope all work, and the JWT login is accepted and renewed. Then change its status in `plugin-status.json` and release `1.0.0`.

## License
Apache-2.0
