# Owner setup: YouTube, TikTok and Instagram apps

This guide is for the owner of the accounts, done once. Afterwards `bin/connect.mjs` connects each platform and
`check_publishing` verifies it. Checked against the providers' docs in November 2026. The consoles change their
menus often, so look for the named setting if a path has moved.

Keep every secret **outside any repository**, for example in `~/.config/graphrt-secrets/` with `chmod 600`. Put the
variables in a private env file there (for example `social.env`) and give graphrt the same values.

```bash
# ~/.config/graphrt-secrets/social.env  (chmod 600, never committed)
SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE=~/.config/graphrt-secrets/google-oauth-desktop.json
SOCIAL_PUBLISHER_TIKTOK_CLIENT_KEY=<client key>
SOCIAL_PUBLISHER_TIKTOK_CLIENT_SECRET_PATH=~/.config/graphrt-secrets/tiktok-client-secret.txt
SOCIAL_PUBLISHER_META_APP_ID=<app id>
SOCIAL_PUBLISHER_META_APP_SECRET_PATH=~/.config/graphrt-secrets/meta-app-secret.txt
```

## Summary: what to register and what needs a review

| Platform | Redirect URI to register | Private posting | Public posting needs |
|----------|--------------------------|-----------------|----------------------|
| YouTube | Nothing: the Desktop client takes `http://127.0.0.1:<port>/` | Works right away | Nothing extra within the default quota (100 uploads a day). Publish the OAuth consent screen to Production, or the connection ends every 7 days |
| TikTok | `http://127.0.0.1:8766/callback/` (Login Kit, Desktop) | Inbox drafts once the app is approved; `SELF_ONLY` Direct Posts from a **private** account | TikTok's **Content Posting API audit** |
| Instagram | `http://localhost:8767/callback/` (Facebook Login > Valid OAuth Redirect URIs) | Not possible: Instagram has no private Reels | Works for people with a role on the app (Standard Access). For anyone else: **App Review** + **Business Verification** (Advanced Access) |

## 1. YouTube (Google Cloud project you already have)

The Desktop OAuth client (`google-oauth-desktop.json`) already exists. On the same project:

1. **Enable the API.** Google Cloud Console > APIs & Services > Library > search "YouTube Data API v3" > Enable.
2. **Consent screen / Google Auth Platform.**
   - Audience: if the user type is *External* and the status is *Testing*, add the Google account that owns the
     channel as a **test user**.
   - Data access (scopes): add `https://www.googleapis.com/auth/youtube.upload` and
     `https://www.googleapis.com/auth/youtube.readonly`.
3. **Leave Testing when it works.** While the app is in *Testing*, Google ends every connection 7 days after consent.
   The plugin then reports `auth_error: the YouTube connection expired`. Click *Publish app* to move it to
   *In production*. For your own channel you can stay "unverified": Google shows an "unverified app" warning on
   the consent page, which you may click through. Full verification is only needed for other users.
4. **Redirect URI:** nothing to register. A Desktop app client takes the loopback address the connect command
   listens on (`http://127.0.0.1:<free port>/`).
5. Set `SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE` to the client JSON. The file is read only when a token is made or
   refreshed. It is never copied.
6. Connect: `node --env-file=~/.config/graphrt-secrets/social.env bin/connect.mjs youtube`.

**Audits.** None for private or public uploads within the default quota: 100 `videos.insert` calls a day. The docs
say uploads from unverified API projects are not restricted to private. For more quota, submit the *YouTube API
Services - Audit and Quota Extension Form* (support.google.com/youtube/contact/yt_api_form).

## 2. TikTok developer app

1. Sign in at **developers.tiktok.com** with the TikTok account (or an organisation) and create an app (*Manage
   apps > Connect an app*). Fill in the icon, name, category, description, terms of service URL and privacy policy URL.
2. **Products:** add **Login Kit** and **Content Posting API**.
   - Content Posting API: turn on **Direct Post** if you want `self_only` or public posts. Inbox drafts only need
     the upload part.
3. **Scopes:** `user.info.basic`, `video.upload`, `video.publish`.
4. **Login Kit > platform Desktop > Redirect URI:** register exactly `http://127.0.0.1:8766/callback/`. TikTok also
   accepts a wildcard port, `http://127.0.0.1:*/callback/`. With `--port N`, register that port instead.
5. **Submit the app for review** (TikTok reviews every app before Login Kit works for real accounts). Say what it
   does: "posts videos the owner made to the owner's own account, as drafts or private posts". Include a short
   screen recording of the connect flow and a draft arriving in the inbox. While you wait, the *Sandbox* tab lets
   you add your own account as a target user and test.
6. Put the **client key** in `SOCIAL_PUBLISHER_TIKTOK_CLIENT_KEY` and the **client secret** in a file named by
   `SOCIAL_PUBLISHER_TIKTOK_CLIENT_SECRET_PATH`.
7. Connect: `node --env-file=... bin/connect.mjs tiktok`.

**Unaudited apps (before the audit):**
- every post is limited to "only me" (`SELF_ONLY`);
- at most 5 accounts can post in 24 hours;
- the account must be **private** while it posts.

With the default `draft` mode the video goes to your TikTok inbox and you post it from the app. With
`SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE=self_only` it is a Direct Post only you can see. A public request from an
unaudited app is refused before upload, with that reason (`permission_denied`).

**Audit for public posts.** Apply in the developer portal for the Content Posting API audit
(developers.tiktok.com/application/content-posting-api). TikTok checks your posting flow against its Content
Sharing Guidelines:
- show the creator's nickname;
- the creator picks the privacy level, with no default;
- comment, duet and stitch toggles are off by default;
- there is a preview and explicit consent before posting;
- the music usage declaration is shown;
- branded content is disclosed when it applies.

Automated public posting from a workflow may not pass that review. Plan on drafts or `SELF_ONLY` unless TikTok
approves it. Also, about 15 posts per day per creator, and at most 5 drafts pending in the inbox.

## 3. Meta app for Instagram (Business or Creator account + Facebook Page)

1. **Instagram account:** switch it to a professional account (Business or Creator) in the Instagram app, and link
   it to a **Facebook Page** you manage (Instagram > Settings > Accounts Center, or Meta Business Suite > Settings >
   Instagram accounts).
2. **Create the app:** developers.facebook.com > My Apps > Create app. Pick the use case for managing Instagram
   content with Facebook Login (app type **Business**). Connect it to your business portfolio if you have one.
3. **Add Facebook Login (for Business)** to the app. Under its **Settings**:
   - **Valid OAuth Redirect URIs:** add `http://localhost:8767/callback/`. With `--port N`, add that port.
   - If Meta refuses an `http://` address, register `https://www.facebook.com/connect/login_success.html` instead
     and connect with `--paste --redirect-uri https://www.facebook.com/connect/login_success.html`. You then paste
     the address the browser ends up on.
   - Keep *Strict Mode* on. The redirect must match exactly.
   - If you use *Facebook Login for Business* configurations, create one with the permissions below. Put its id in
     `SOCIAL_PUBLISHER_META_LOGIN_CONFIG_ID`; the command then sends `config_id` instead of scopes.
4. **Permissions:** `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`.
   If your role on the Page comes through a business portfolio, Meta may also want `business_management` or
   `ads_read`. Ask for it with `--scopes`.
5. **Roles:** make sure the Facebook user who connects has a role on the app (admin, developer or tester). They also
   need a role on the Page that is allowed to post.
6. App id and secret: App settings > Basic. Put them in `SOCIAL_PUBLISHER_META_APP_ID` and in a file named by
   `SOCIAL_PUBLISHER_META_APP_SECRET_PATH`. Only the connect command uses the secret.
7. Connect: `node --env-file=... bin/connect.mjs instagram`, plus `--page-id <id>` when several Pages have an
   Instagram account. The command keeps two tokens:
   - the long-lived user token (about 60 days);
   - the Page token, which does not expire.

**Reviews.** People with a role on the app get **Standard Access** to every permission without App Review. That
covers posting to your own Instagram account. To post for accounts of people without a role on the app, you need
**Advanced Access**. That means App Review for `instagram_content_publish` (and the others) and **Business
Verification**, then yearly Data Use Checkups. Instagram has no private Reels in the API, so every Reel the plugin
posts is public. Instagram is skipped for private posts. Limit: 50 API posts per account in 24 hours.

## 4. Check, then turn publishing on

1. Run `check_publishing` (for example `graphrt run social-publisher/example.yaml --plugins .`). Every platform
   should say `ready: true`.
2. Post one private video with `SOCIAL_PUBLISHER_DRY_RUN=0`:
   - YouTube: a private video in YouTube Studio;
   - TikTok: an inbox draft;
   - Instagram: skipped.
3. Only then let a workflow post publicly. Agents can never post publicly.

## What the plugin needs from the owner

| Item | Where it goes |
|------|---------------|
| YouTube Data API v3 enabled, consent screen with the two scopes, test user or Production status | Google Cloud Console |
| TikTok app with Login Kit + Content Posting API, redirect `http://127.0.0.1:8766/callback/`, approved (or Sandbox target user) | developers.tiktok.com |
| TikTok client key and secret | `SOCIAL_PUBLISHER_TIKTOK_CLIENT_KEY`, secret file |
| Meta Business app with Facebook Login, redirect `http://localhost:8767/callback/`, the four permissions | developers.facebook.com |
| Instagram professional account linked to a Facebook Page | Instagram app / Meta Business Suite |
| Meta app id and secret | `SOCIAL_PUBLISHER_META_APP_ID`, secret file |
| One run of the connect command per platform | your terminal |
