# github

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested with fakes, checked live only with an invalid credential (auth_error). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for the [GitHub REST API](https://docs.github.com/en/rest)
(API version `2026-03-10`). It reads repositories, issues, pull requests, file contents, search results, releases,
Actions runs and notifications, and writes issues, comments and pull requests. It is built with the declarative
REST layer: the whole plugin is the data in [`definition.mjs`](definition.mjs).

## Features
- **Repositories:** `get_authenticated_user`, `list_my_repos`, `list_org_repos`, `get_repo`, `get_contents`
  (file or directory at any path, e.g. `src/lib/main.js`), `create_or_update_file` (node only)
- **Issues:** `list_issues`, `get_issue`, `create_issue`, `update_issue`, `list_issue_comments`, `create_issue_comment`
- **Pull requests:** `list_pulls`, `get_pull`, `list_pull_files`, `create_pull`, `list_pull_review_comments`,
  `create_pull_review_comment`, `merge_pull` (node only)
- **Search:** `search_code`, `search_issues` (issues and pull requests, optional advanced syntax)
- **Releases:** `list_releases`, `get_latest_release`, `get_release`, `create_release` and `delete_release` (node only)
- **Actions:** `list_workflow_runs`, `get_workflow_run`, `rerun_workflow_run`, `rerun_failed_jobs`
- **Notifications:** `list_notifications`, `mark_notification_read`
- **Trigger:** `release_published` ("When a new release is published"), watched by the node-only `wait_for_release`
  (see [Trigger: new release](#trigger-new-release))
- **`api_request`:** any other endpoint on `api.github.com` (GET only for agents)

All lists use GitHub's `Link` header: pass `next_cursor` back as `cursor` for the next page, `limit` sets `per_page`
(max 100). Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Prerequisites
- Node.js >= 20, graphrt with plugin support
- Network access to `api.github.com`

## Installation
```bash
graphrt plugin install ./github
```
No `npm install` needed: the plugin has no dependencies.

## Configuration
| Variable | Required | Description |
|---|---|---|
| `GITHUB_TOKEN` | yes, except for the trigger on public repositories | Fine-grained or classic personal access token, or a GitHub App installation token. Every operation except the new-release trigger needs it; the trigger works without it for public repositories (see [Trigger: new release](#trigger-new-release)) |
| `GITHUB_TOOL_ALLOW_WRITE` | no | `1` lets agent tools create/update issues, comment, open pull requests and mark notifications read |
| `GITHUB_TOOL_ALLOW_CI` | no | `1` lets agent tools re-run workflow runs |
| `GITHUB_TOOL_ALLOWED_REPOS` | for tool writes | Comma-separated `owner/name` repositories agent tools may write to (`*` = any) |
| `GITHUB_WATCH_REPOS` | for the trigger | The repositories the `release_published` trigger watches, written `owner/name` (for example `octocat/Hello-World`), separated by commas, at most 10. Public repositories need no token |
| `GITHUB_WATCH_TAG_PREFIX` | no | Only releases whose tag starts with this (e.g. `app-v`), for a repository with several products |
| `GITHUB_WATCH_PRERELEASES` | no | `true` also reports prereleases (default: skipped) |

**Getting a token:** GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens. Choose
the repositories and grant only what you use:
- Contents: read (contents, releases); Contents: write only for `create_or_update_file` and `create_release`
- Issues: read/write; Pull requests: read/write (`merge_pull` also needs Contents: write)
- Actions: read/write (`rerun_*` needs write); Metadata: read (always)
- Notifications are only available to classic tokens with the `notifications` scope.

A node may pass `access_token` to use another token for that call.

**Rate limits:** 5,000 requests an hour per user token (15,000 for Enterprise Cloud apps), code search 10 requests a
minute. GitHub reports an exhausted limit as 403 or 429 (with `x-ratelimit-remaining: 0`, a `retry-after` header or a
"rate limit" message); the plugin reports all of these as `rate_limited` with the wait from `retry-after` or
`x-ratelimit-reset`, and retries by itself only when the wait is under a minute.

## Quick Start
```bash
GITHUB_TOKEN=... graphrt run github/example.yaml --plugins .
```
The example reads `octocat/Hello-World` and its latest open issues.

## Usage
```yaml
- id: failing
  type: github.list_workflow_runs
  owner: acme
  repo: api
  branch: main
  status: failure
  limit: 5
- id: file
  type: github.get_contents
  owner: acme
  repo: api
  file_path: config/app.yaml
  ref: main
```
- `get_contents` returns GitHub's object; a file's text is base64 in `data.content`.
- `list_issues` also returns pull requests (they have a `pull_request` key); use `list_pulls` for PRs only.
- Labels and assignees given to `update_issue` replace the current ones.

## Trigger: new release
`release_published` starts a workflow for every new release of the watched repositories, one run per release. A host
such as graphrt Desktop (0.3.0 or newer) calls the node-only `wait_for_release` again and again outside any run and
stores its cursor; each event carries the inputs `repo`, `tag`, `name`, `notes` (the release notes, Markdown, cut at
50,000 characters, with `notes_truncated`), `url`, `prerelease`, `author`, `published_at` and `release_id`.

- **Which repositories:** Desktop gives a trigger only the fixed config from the manifest, so set
  `GITHUB_WATCH_REPOS` (and, if needed, `GITHUB_WATCH_TAG_PREFIX`, `GITHUB_WATCH_PRERELEASES`) in the plugin's
  settings. A workflow node can pass `repos`, `tag_prefix` and `include_prereleases` instead, which win over the env.
- **Nothing is replayed:** the first call only notes the releases that already exist. A repository added to the list
  later is noted the same way, and changing the tag prefix or the prerelease setting starts over silently.
- **What counts:** published releases only; drafts are skipped, prereleases only when asked for. A draft that is
  published later fires then. Several new releases come oldest first. The 50 newest releases of a repository are
  looked at, so more than 50 releases between two checks would lose the oldest of them.
- **Token optional for public repositories:** without `GITHUB_TOKEN` the trigger reads public repositories anonymously
  (no `Authorization` header is sent); with a token it is used, which gives far more room. A private repository, or a
  name that does not exist, ends the call with `not_found` saying the repository "is private or was not found" and
  pointing to the token setting. Every other operation still needs a token.
- **How often, with a token:** about every 30 seconds while the host is running (`poll_interval_seconds`), three
  requests per 60-second call, per repository. That is far under the 5,000 requests an hour of a token; a repository
  the token cannot see ends the call with `not_found` naming it, and a rate limit with `rate_limited`.
- **How often, without a token:** GitHub allows 60 anonymous requests an hour per IP address, so the plugin keeps to
  40 of them. One look costs one request per repository, so the pause between two looks is at least 90 seconds times
  the number of repositories (1 repository: 90 s, 2: 3 min, 10: 15 min), whatever `poll_interval_seconds` says. The
  time of the last look travels in the cursor, so the pause also holds from one call to the next. When the limit is
  used up anyway (for example another program on the same IP), the call ends with `rate_limited` naming the
  repository and advising to add a GitHub token. Add a token when releases must show up within seconds or many
  repositories are watched.
- **Only while the host runs:** a release published while Desktop is closed fires when it starts again (it is newer
  than the stored cursor), as long as it is still among the 50 newest.

```yaml
# Test it without Desktop: the first call notes the releases, so publish one, then call again with the cursor.
- id: watch
  type: github.wait_for_release
  repos: [octocat/Hello-World]
  timeout_seconds: 60
```

## Agent policy
- **Reads** are agent tools.
- **`wait_for_release`** is node only (it is the trigger's watch step, read-only, and never an agent tool).
- **Opt-in writes** (`GITHUB_TOOL_ALLOW_WRITE=1`): `create_issue`, `update_issue`, `create_issue_comment`, `create_pull`,
  `create_pull_review_comment`, `mark_notification_read`.
- **Opt-in CI** (`GITHUB_TOOL_ALLOW_CI=1`, separate from writes): `rerun_workflow_run`, `rerun_failed_jobs`. Agents
  can never set `enable_debug_logging` (debug logs can print secrets); workflow nodes can.
- **Repository allowlist:** every opt-in tool write on a repository (all of the above except `mark_notification_read`)
  must also target a repository listed in `GITHUB_TOOL_ALLOWED_REPOS` (`owner/name`, case-insensitive; `*` = any).
  This limits exfiltration: an agent that can read a private repository could otherwise paste its code into an issue
  or comment on a public repository the same token can write to. Prefer a fine-grained token limited to the same
  repositories.
- Without the opt-in, tool calls are refused with `permission_denied`; workflow nodes are unaffected by all of this.
- **Node only** (never offered to an LLM): `merge_pull`, `create_or_update_file` (pushes a commit), `create_release`
  (creates tags, may trigger deployments), `delete_release`.
- `api_request` is GET-only for agents and refuses paths with a `variables` or `hooks` segment (Actions, environment
  and organization variables; webhook configurations), after decoding and resolving `.`/`..`.
- **Tool effects** (graphrt 0.7+): reads are `read`; `create_issue_comment` and `create_pull_review_comment` are `send` (a
  person is asked before an agent posts them, unless the workflow lists the tool in `auto_approve`); the other opt-in
  writes are `write`.
- Creates and comments are never retried after an unknown outcome; the error says how to check.

## Per-user tokens (multi-user agents)

Set `GITHUB_TOOL_TOKEN_SOURCE=context` when one agent serves many end users: every tool call then uses the end user's own
token, sent by graphrt per call from the `agent` node's `tool_context` (needs a graphrt host with tool call context
and `--trust-plugin github`):

```yaml
tools: [github/get_authenticated_user]
tool_context:
  github:
    access_token: "{{#start.github_token#}}"   # the end user's token, e.g. from your app's login
```

- `access_token` is a GitHub OAuth app / GitHub App user access token (or a fine-grained PAT) of that user.
- A tool call without it (missing, empty or masked) is refused with `auth_error` before any request. Tools never fall
  back to `GITHUB_TOKEN` in this mode; workflow nodes still use them.
- The token is redacted from tool results and errors and never logged. The other tool limits above still apply.
- Unset (or `env`) keeps the default: tools use the env credential. Any other value refuses every tool call.

## Errors
GitHub's `{"message": ...}` is shown in the error. 401 is `auth_error`, 403 `permission_denied`, a rate limit
`rate_limited` (see above), 404 `not_found` (also for private repositories the token cannot see), 422
`invalid_input`.

## Testing
```bash
npm test          # from the repo root
```
`test/contract.test.mjs` runs the generated contract suite (every operation's exact request) plus GitHub-specific
cases: API version header, Link pagination, node-only and opt-in policy, the repository allowlist, the CI opt-in and
debug-logging refusal, the `api_request` path guard and rate-limit detection. Live check: the example with an invalid token
gives `auth_error: API error 401: Bad credentials`.

## Changelog
All notable changes to this plugin. Versions match the `github-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [1.0.0-beta.1] - Unreleased

#### Changed
- Beta release after a full audit (input validation, error handling, agent-safety policy, tests for every operation). Not yet stable: see *To reach stable* below.

#### To reach stable
A maintainer must run this plugin's read operations (for example `get_authenticated_user`, `list_my_repos`, `list_org_repos`) against a real account of the service, and its write or paid operations on a test account, and record the result and date in the pull request that sets `plugin-status.json` to `stable`. Until then it has only been checked with fixtures and, live, with an invalid credential.

## License
Apache-2.0
