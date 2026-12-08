# social-publisher

**Status:** experimental · **ToS risk:** low. Official YouTube, TikTok and Instagram APIs, unit-tested with fakes; not yet run against live accounts (the owner apps are not created yet). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that posts a video to **YouTube Shorts**, **TikTok** and
**Instagram Reels** through each platform's own official API, with your own developer apps. No third-party
service is in between:

| Platform | API | How a video gets there |
|----------|-----|------------------------|
| YouTube | YouTube Data API v3 `videos.insert` | Resumable upload in 8 MiB chunks; resumes after a dropped connection |
| TikTok | Content Posting API v2 | Inbox draft (`video.upload`) or Direct Post (`video.publish`), file upload in chunks, then the status is polled |
| Instagram | Instagram Graph API with Facebook Login, Graph `v27.0` | Reels container with `upload_type=resumable`, bytes to `rupload.facebook.com` (no public video URL needed), then `media_publish` |

The same publishing code is used by the [short-video](../short-video/) plugin, so a token you connect once works
for both. The code lives once in `shared/optional/lib/social-*.mjs`.

**Private is the default everywhere, and every post is a dry run until you turn publishing on.**

Full operation reference: [OPERATIONS.md](OPERATIONS.md). Owner setup (apps, redirect URIs, reviews):
[docs/owner-setup.md](docs/owner-setup.md).

## Features
- `publish_video`: one MP4 to any of the three platforms, with one outcome per platform. A failure on one platform
  does not stop the others.
- `check_publishing`: checks each connection without posting. It tries the token (and refreshes it), names the
  account, and reports what limits it: TikTok privacy levels, the Instagram 24-hour quota, a connection about to expire.
- A one-time **connect command** per platform (`bin/connect.mjs`). It prints the consent address, catches the
  redirect on a local loopback port (or takes a pasted address), and saves the tokens with mode 0600.
- Token refresh, on its own: Google and TikTok access tokens are refreshed before they expire and after a 401.
  TikTok's rotating refresh token is saved under a lock, so two runs never race. Instagram uses the long-lived user
  token, then the Page token, which never expires.
- Dry run (the default) lists the exact requests, with the text and privacy each platform would get.

## What "private" means on each platform

| Platform | `visibility: private` (default) | `visibility: public` |
|----------|---------------------------------|----------------------|
| YouTube | Private video (only you, in YouTube Studio) | Public video |
| TikTok | Draft in your TikTok inbox: you finish and post it in the app. With `SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE=self_only`, a Direct Post visible only to you (`SELF_ONLY`) | `PUBLIC_TO_EVERYONE`. Needs an app TikTok has **audited** and a public account |
| Instagram | **Skipped.** The API has no private or draft Reels | Public Reel |

Before a TikTok Direct Post, the plugin asks TikTok which privacy levels the account offers (`creator_info`). It
refuses a level that is not offered and says why. An unaudited app is offered `SELF_ONLY` only.

## Prerequisites
- Node.js >= 22, graphrt with plugin support. No npm dependencies.
- Your own developer apps: a Google Cloud project with the YouTube Data API v3 and a Desktop OAuth client, a TikTok
  developer app with Login Kit and the Content Posting API, and a Meta app with Facebook Login, an Instagram
  professional account and its Facebook Page. [docs/owner-setup.md](docs/owner-setup.md) walks through each.

## Installation
```bash
graphrt plugin install ./social-publisher
```

## Connect each platform once
Run the connect command from the plugin folder, with the variables below set, for example from a private env file
outside any repository:

```bash
node --env-file=$HOME/.config/graphrt-secrets/social.env bin/connect.mjs youtube
node --env-file=$HOME/.config/graphrt-secrets/social.env bin/connect.mjs tiktok
node --env-file=$HOME/.config/graphrt-secrets/social.env bin/connect.mjs instagram
```

Each run prints an address. Open it while signed in as the account to connect, allow access, and the browser
returns to the local redirect:

| Platform | Redirect URI the command uses | Register it? |
|----------|-------------------------------|--------------|
| YouTube | `http://127.0.0.1:<free port>/` | No: a Google "Desktop app" client has no redirect list and takes the loopback address |
| TikTok | `http://127.0.0.1:8766/callback/` | Yes, exactly, in Login Kit (or `--port N` and register that) |
| Instagram | `http://localhost:8767/callback/` | Yes, in Facebook Login > Settings > Valid OAuth Redirect URIs |

Options: `--port N`, `--redirect-uri URI`, `--paste` (no local server: paste the address the browser ends up on,
e.g. with `--redirect-uri https://www.facebook.com/connect/login_success.html`), `--scopes a,b`, and `--page-id ID`
(Instagram, when several Pages have an Instagram account). Then run `check_publishing`.

## Configuration
| Env var | Required | Description |
|---------|----------|-------------|
| `SOCIAL_PUBLISHER_INPUT_DIRS` | yes, to publish | Comma-separated folders `publish_video` may read videos from |
| `SOCIAL_PUBLISHER_DRY_RUN` | no (default on) | Anything but `0` keeps `publish_video` a dry run |
| `SOCIAL_PUBLISHER_TOOL_ALLOW_PUBLISH` | no | `1` lets agents (tools) call `publish_video`, private only |
| `SOCIAL_PUBLISHER_TOKEN_DIR` | no | Token folder, default `~/.graphrt/social-publisher` (mode 0700, files 0600) |
| `SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE` | for YouTube | Path to the Google OAuth client JSON (Desktop app), read only when a token is refreshed |
| `SOCIAL_PUBLISHER_TIKTOK_CLIENT_KEY` | for TikTok | The TikTok app's client key |
| `SOCIAL_PUBLISHER_TIKTOK_CLIENT_SECRET` or `..._SECRET_PATH` | for TikTok | The client secret, or a file that holds only it |
| `SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE` | no (`draft`) | `draft` (inbox) or `self_only` (Direct Post, only you) for private TikTok posts |
| `SOCIAL_PUBLISHER_META_GRAPH_VERSION` | no (`v27.0`) | Graph API version |

Read by the **connect command only** (it is not a plugin process, so these are not in the manifest):
`SOCIAL_PUBLISHER_META_APP_ID`, `SOCIAL_PUBLISHER_META_APP_SECRET` or `SOCIAL_PUBLISHER_META_APP_SECRET_PATH`, and
optionally `SOCIAL_PUBLISHER_META_LOGIN_CONFIG_ID` (a Facebook Login for Business configuration, used in place of
scopes). The command also reads the Google and TikTok variables above.

graphrt starts plugins with a clean environment, and only the variables in the manifest are passed through.

## Credentials
- App credentials (Google client file, TikTok key and secret, Meta app id and secret) stay in your own files and
  variables. They are read only when needed and never copied into the token folder.
- Tokens are written only by the connect command and by refreshes. They go to
  `SOCIAL_PUBLISHER_TOKEN_DIR/<platform>.json` with mode 0600, in a folder with mode 0700. On Linux and macOS a token file
  that other users can read is refused until you `chmod 600` it. On Windows the file relies on your user profile's
  permissions. Never put this folder in a repository.
- To disconnect, delete `<platform>.json` and remove the app's access in the platform's account settings.

This differs from most plugins here, which take every credential from an environment variable. TikTok replaces
the refresh token on every refresh, and Google and TikTok access tokens last one to two hours, so the tokens have
to live in a file the plugin can update.

## Scopes
| Platform | Scopes the connect command asks for |
|----------|-------------------------------------|
| YouTube | `youtube.upload` (upload) and `youtube.readonly` (only so `check_publishing` can name the channel) |
| TikTok | `user.info.basic`, `video.upload` (drafts), `video.publish` (Direct Post: `self_only` and public) |
| Instagram | `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement` |

Use `--scopes` to ask for fewer. For example, `--scopes user.info.basic,video.upload` for TikTok drafts only.

## Pricing
Posting is free on all three platforms. The limits:
- **YouTube:** a project's default quota is 100 `videos.insert` calls a day (more needs the YouTube API Services
  audit and quota extension form). The quota error is not retried.
- **TikTok:** about 15 posts a day per creator, at most 5 pending inbox drafts, and 6 init requests a minute.
  Unaudited apps can post from at most 5 accounts a day.
- **Instagram:** 50 API-published posts per account in 24 hours (`check_publishing` shows the usage). Containers
  expire after 24 hours.

## Agent policy
| Operation | Agents (tools) | Why |
|-----------|----------------|-----|
| `check_publishing` | free | Read only. It may refresh a token, but it never returns one |
| `publish_video` | needs `SOCIAL_PUBLISHER_TOOL_ALLOW_PUBLISH=1`, **private only** | Posts to your accounts. Public posts come only from a workflow step the owner set up |

- `publish_video` is a dry run until `SOCIAL_PUBLISHER_DRY_RUN=0`, whoever calls it.
- Videos are read only from `SOCIAL_PUBLISHER_INPUT_DIRS` (realpath check, `.mp4` only, no links out, no devices).
- Tokens go only to their platform's API hosts. Upload addresses the APIs return are checked first: YouTube
  sessions on `www.googleapis.com`, TikTok upload URLs on `*.tiktokapis.com`, Instagram on `rupload.facebook.com`.
  TikTok upload URLs get no token at all. Tokens and secrets are redacted from every error.
- The connect command is not an operation. Agents can never start an OAuth flow or read a token.
- TikTok comments, duets and stitches are off unless `tiktok_interactions` allows them, as TikTok's posting guidelines ask.

## Errors
| Kind | Meaning |
|------|---------|
| `setup_required` | A platform is not connected, an app credential is missing, or a token file is unreadable or too open |
| `auth_error` | The connection expired or was revoked; run the connect command again. Google ends Testing-mode connections after 7 days |
| `permission_denied` | An agent tried to publish without the opt-in or publicly, or a platform refused (e.g. TikTok `unaudited_client_can_only_post_to_private_accounts`, a missing scope) |
| `rate_limited` | A platform limit: YouTube quota, TikTok daily posts or pending drafts, Instagram 24-hour quota. These are not retried |
| `invalid_input` | A bad argument, or a video the platform does not accept |
| `api_error`, `network_error`, `timeout` | Platform or network failures. Messages say whether anything was posted and where to look |

`publish_video` reports a failure per platform (`status: failed` with the reason) and carries on with the others.
An Instagram `media_publish` that did not answer cleanly is never repeated, because it may have posted.

## Limitations
- Not verified against live accounts yet. The requests follow the official docs (checked 2026-11) and are tested
  against fakes. Run `check_publishing` and a private post first.
- Instagram cannot post privately. TikTok public posting needs TikTok's audit. YouTube needs no audit for public
  uploads within the default quota (see [docs/owner-setup.md](docs/owner-setup.md)).
- The Meta docs disagree on whether `media_publish` wants the user or the Page token. The plugin uses the user
  token while it is valid, and the Page token after it or when the user token is refused.

## Changelog
All notable changes to this plugin. Versions match the `social-publisher-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [0.1.2-experimental.1] - Unreleased

#### Changed
- Held back from production: this plugin is `experimental` (unofficial access, scraping or unverified signing), so it is released as a pre-release (beta channel) only. Earlier 0.x versions are withdrawn from the marketplace's stable channel; copies already installed keep working.

### [0.1.1] - Unreleased

#### Changed
- Audit fixes (input limits and safer defaults); the plugin stays `experimental`.

## License
Apache-2.0.
