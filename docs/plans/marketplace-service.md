# Plan: the plugin marketplace as a service

Status: approved by the owner on 2026-12-02 with the decisions in [section 8](#8-decisions-final). Phases 1 to 3
are implemented and live at plugins.graphrt.com (see [section 9](#9-where-it-stands)); the static indexes are still
published unchanged.

Goal: replace the static catalog files (`index.json`, `index-v2.json` on the `catalog` GitHub release) with a
marketplace service in the `graphrt` AWS account, so the catalog can grow (search, versions, channels,
statistics, third-party publishers) without one ever-growing signed file, and without making the server a
place where a plugin can be injected.

## 1. Where we are

### Who reads the catalog

| Reader | What it reads | Verification |
|--------|---------------|--------------|
| Graphrt Desktop (current) | `index-v2.json`, falls back to `index.json` when v2 is missing / unknown schema. Never goes back to v1 once v2 was seen on the machine. Details, icons, tarballs, skills via the URLs in the index. Auto-updates installed plugins. | minisign signature of the index against built-in keys (`TRUSTED_CATALOG_PUBLIC_KEYS`, one key `CB1AEE339F05C2BD` when this was written; since the rotation to the backup key `2379D7AFFD403D09`, Desktop v0.3.2+ and graphrt v0.12.1+ trust both), checked before parsing; no unsigned grace mode. Every tarball, detail file, icon and skill archive is checked against the sha256 / size in the signed index. All asset URLs must sit under the catalog's `/releases/download/` prefix (`restrict_asset_urls`). Since #247 the downloader accepts a fake-IP / DNS-filter answer only for `github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com`. **No rollback check**: an older signed index is accepted. |
| Graphrt Desktop 0.1.0 | `index.json` only, max 2 MiB (`LEGACY_MAX_CATALOG_BYTES`) | as above (signature required from 0.1.x on) |
| `graphrt plugin install <name>[@version]`, `graphrt plugin search` (CLI, graphrt#117, #263) | `index.json` (v1) for plugins, `index-v2.json` for skills. Default URL is hard-coded (`DEFAULT_INDEX_URL`), overridable with `--index` / `$GRAPHRT_PLUGIN_INDEX`. | Signature checked before parsing (shared code in `graphrt_plugin::catalog_signature`, also linked by Desktop through the `graphrt-plugin` crate). Rollback check: remembers the newest `generated_at` per location and key in `~/.graphrt/plugin-catalog-state.json`. Picks the running platform's build from `platforms`, never falls back to another platform. |

### How it is published

- `scripts/publish-plugins.mjs` (run by `.github/workflows/release.yml` on a merge to `main` that leaves a version without a
  release, a manual dispatch on `main`, or the weekly run; **a pushed tag no longer publishes**: since 2026-12-08 the `catalog-release`
  environment accepts only `main`, so a tag run stops at its gate) tests, packs and verifies plugins, creates
  `<name>-v<version>` releases, then **rebuilds the whole catalog** from what is published and re-uploads it:
  icons and detail files first (immutable, content addressed), then both `.minisig`, then both indexes, then
  `SHA256SUMS`.
- Signing: `scripts/lib/catalog-signing.mjs` signs both indexes with minisign (prehashed Ed25519). The key is
  the `GRAPHRT_CATALOG_SIGNING_KEY` **repository** secret (no GitHub environment protects it today). The
  signature is verified against the committed `catalog-signing.pub` before upload (the backup key `2379D7AFFD403D09` since the rotation; the old key lives on as `catalog-signing-previous.pub`, only for reading what it signed).
- (At the time of writing) recent releases were mostly `workflow_dispatch` runs by hand, plus tag pushes; there was no publish on a
  version bump merged to `main` yet. Both changed since: a merge publishes, and a tag no longer does.

### Limits we are hitting

- **v1 size.** The full v1 (every node's `config_schema`) is about 2.06 MB, at Desktop 0.1.0's 2 MiB limit.
  The publish already falls back to a stripped v1 (no `config_schema` / `outputs`): the live `index.json` is
  571,761 bytes for 153 plugins (~3.7 KB each), so the stripped v1 has room for roughly 550 plugins. The v2
  index is 384,272 bytes.
- **One version per plugin.** The catalog lists only the newest version: no `name@version` from the catalog
  (the CLI parses it but there is only one entry), no rollback to an earlier version, no beta channel. A
  version that needs an unreleased graphrt is held back for everyone.
- **Every publish re-signs and re-uploads everything.** Two indexes plus `SHA256SUMS` are replaced asset by
  asset; GitHub cannot swap them atomically, so readers can see a new index next to an old signature for a
  few seconds.
- **1000 assets per GitHub release.** The `catalog` release has 349 assets and grows with every icon and
  detail file; pruning is manual.
- **Yank / deprecate** is "remove the entry and republish". There is no signed statement that a version is
  bad, so a client that already has the version is not told, and a stale index keeps offering it.
- **No statistics** (only GitHub's per-asset `download_count`), no search on the server, no publisher accounts.

## 2. What "dynamic" should mean

| Capability | Phase |
|------------|-------|
| Search, filter (status, source, ToS risk, permissions, platform, min app version), sort, pagination on the server | 1 (API), used by clients in 2 |
| Publish one plugin version without rebuilding / re-signing the whole catalog | 1 |
| Every version stays installable: `graphrt plugin install name@1.2.0`, Desktop "install an earlier version" | 1 (data), 2 (clients) |
| Yank a version (refuse new installs and auto-updates, warn on installed copies) and deprecate a plugin, as signed state | 2 |
| Channels: `stable` and `beta` (a pre-release semver like `1.3.0-beta.1` goes to `beta`; clients opt in) | 2 |
| Download statistics (per plugin / version / platform, daily) shown in Desktop | 3 |
| Publisher accounts, teams, publisher pages, self-serve submission into a review queue (third parties) | 3, tied to Graphrt Studio identity |
| Ratings / reviews, paid plugins | not planned |

Phase 1 is deliberately read-only for users and write-only for CI: no user accounts, no write endpoint on the
public API.

## 3. AWS architecture (account `389831884942`, profile `graphrt`, `ap-southeast-1`)

### What is there today (read-only check, 2026-12-02)

- No Lambda functions, no DynamoDB tables, no API Gateway APIs, no Cognito user pools in ap-southeast-1.
- CloudFormation stacks `graphrt-landing` (S3 + CloudFront for graphrt.com), `catalyst-labs`,
  `ais-helicopter`, and `github-deploy-roles`: the GitHub OIDC provider plus one IAM role per repository,
  each assumable only from that repo's `main`, scoped to that repo's stack, bucket and distribution. The
  template lives in Graphrt/graphrt-landing-page `deploy/aws/ci/github-deploy-roles.yaml`.
- DNS for every name is on Cloudflare (no Route 53 zones). CloudFront certificates come from ACM in us-east-1.
- No Graphrt Studio resources yet. The Studio plan (kept outside the repos) uses one CloudFormation stack per
  team, `<team>.studio.graphrt.com` through a Cloudflare Worker, GitHub OIDC deploys, and **login through
  graphrt collab** (Google), not Cognito. The marketplace stays a separate stack (D1); publisher login in phase 3
  uses the collab identity.

### Chosen: CloudFront + HTTP API + Lambda + S3 (DynamoDB later)

```text
                          plugins.graphrt.com (CloudFront, ACM us-east-1, CNAME on Cloudflare)
                            |                                   |
              /v1/* (short TTL cache)                /blobs/* (immutable, long TTL)
                            |                                   |
              API Gateway HTTP API                      S3 bucket (private, OAC)
                            |                            statements/, details/, icons/,
              Lambda (Rust, arm64, read-only IAM)  -->  s3://graphrt-marketplace-<account>/v1/
                                                          head.json, statements/<sha256>.json,
                                                          blobs/icons/*, blobs/details/*

GitHub Actions (graphrt-plugins release.yml, OIDC role) --> S3 PutObject on v1/* only
                                                         (signed statements, blobs, then the signed head)
```

- **CloudFront** is the only public origin. `/blobs/*` serves immutable signed files from S3 (cache forever);
  `/v1/*` forwards to the HTTP API with a short cache (`/v1/head`: 60 s, lists: 5 min), so most catalog
  opens never reach Lambda.
- **HTTP API + one Lambda** answers queries: list / search / filter / paginate, versions of a plugin, one
  version's statement, skills. Search is in memory over the current listings (a few hundred to a few
  thousand entries), loaded from S3 (the head, then every statement it pins, by sha256) and kept warm for the life of the execution environment. No
  OpenSearch: OpenSearch Serverless has a fixed minimum cost and does not scale to zero.
- **The Lambda's role is read-only.** Writes come only from the release workflow's OIDC role (S3 PutObject
  on `v1/*`). A compromised API cannot even write.
- **Phase 1 keeps everything in S3**, no DynamoDB: `v1/head.json` and `v1/statements/<sha256>.json` each hold
  `{"<head|statement>": "<exact signed text>", "signature": "<minisign>"}` in one object, so a reader never
  sees a document next to another document's signature, and statements are content addressed (immutable).
  The head is uploaded last. DynamoDB comes with counters (phase 3) or when the in-memory index gets too big.
- **Language: Rust** (cargo-lambda, `provided.al2023`, arm64). Cold start in the tens of ms, and the
  statement / head types and verification live in the `graphrt-plugin` crate that Desktop and the CLI already
  use, so server-side sanity checks and clients share one parser.

### Alternatives considered

| Option | Verdict |
|--------|---------|
| **Static only: S3 + CloudFront, sharded signed files** (head + one file per plugin version, client-side search on the head) | Cheapest and simplest, no code on the server. No server-side search, no statistics, no publisher flows. Keep it as the fallback layer (the blobs are exactly this), not as the end state. |
| **Lambda Function URL behind CloudFront (OAC)** instead of HTTP API | Saves ~$1 per million requests. Loses per-route throttling, JWT authorizers (needed for publishers in phase 3) and usage metrics per route. Acceptable for phase 1, but switching later changes the origin; start with HTTP API. |
| **App Runner / ECS Fargate** | Does not scale to zero; minimum ~$10-30/month idle. Rejected. |
| **Aurora Serverless v2 / RDS** for the catalog | Relational model is nice for publishers / teams, but adds a VPC, resume latency after auto-pause and cost. Only worth it if Studio already runs Postgres; even then the catalog itself stays in DynamoDB. |
| **Cloudflare Workers + R2** | Strong fit (DNS is already on Cloudflare, R2 has no egress fees), but the owner wants the AWS account and Studio is on AWS. Not pursued. |
| **Full TUF (The Update Framework, e.g. AWS's `tough` crate)** for signing | The model below is a reduced TUF (signed targets + a signed, expiring head). Full TUF (root / targets / snapshot / timestamp roles, threshold keys) is more than we need now; the formats leave room to move to it. |

### Monthly cost, small traffic

Assumptions: 1,000 Desktop / CLI sessions a day opening the catalog, ~1.5 M API requests a month before
CloudFront caching, 100 GB of tarballs a month if tarballs move to S3, 5 GB stored, 1 GB of logs.

| Item | Estimate |
|------|----------|
| CloudFront | $0 (always-free tier: 1 TB out, 10 M requests a month) |
| API Gateway HTTP API (~$1 per million, most requests served from cache) | $0.5-2 |
| Lambda (well under the always-free 1 M requests / 400k GB-s) | $0 |
| DynamoDB on-demand + storage (free 25 GB) | < $0.5 |
| S3 storage + requests | < $0.5 |
| CloudWatch Logs (14-day retention) + a few alarms | $1-2 |
| ACM certificate, Cloudflare DNS | $0 |
| **Total** | **about $2-5 a month; under $1 with no traffic** |
| Optional AWS WAF (web ACL + managed rate rule) | + ~$6-10 fixed; not in phase 1, API Gateway throttling is free |

Everything except WAF is pay per use, so the stack scales to zero. Above the free tier CloudFront costs
roughly $0.12-0.14 per GB in Asia; at that point keeping tarballs on GitHub Releases (free) matters, see D4.

## 4. Supply-chain security: signatures stay end to end

Principle: **clients trust keys, not servers.** The API, S3 and CloudFront are untrusted storage.
Anything that decides what gets installed is signed in CI and verified by the client.

### What is signed

1. **Release statement**, one per plugin or skill version, made by CI at publish time. It wraps that version's
   `index-v2.json` entry unchanged (artifacts with `tarball_url` / `sha256` / `size_bytes`, `platforms`,
   permissions, status, `min_app_version`, ...), with `icon_url` and `detail_url` moved to the marketplace blobs,
   so clients reuse the entry parser they already have:

   ```json
   {"schema": "graphrt.release/1", "kind": "plugin", "name": "duckdb", "version": "0.1.1",
    "channel": "stable", "published_at": "2026-12-02T05:00:00Z",
    "entry": {"name": "duckdb", "version": "0.1.1", "display_name": "DuckDB", "description": "...",
              "tarball_url": "https://github.com/Graphrt/graphrt-plugins/releases/download/...", "sha256": "<hex>",
              "size_bytes": 24056375, "platforms": {"linux-x64": {"tarball_url": "...", "sha256": "<hex>"}},
              "icon_url": "https://plugins.graphrt.com/blobs/icons/icon-duckdb-<hash>.svg",
              "detail_url": "https://plugins.graphrt.com/blobs/details/plugin-duckdb-0.1.1.json",
              "detail_sha256": "<hex>", "permissions": {}, "status": "beta", "min_app_version": "0.3.0"}}
   ```

   `published_at` is kept from the first statement of that version, and the tarball sha256 of a published
   version can never change (the publish refuses). The statement has its own detached
   minisign signature; the trusted comment is
   `graphrt release plugin duckdb@0.1.1 sha256=<sha256 of the statement bytes>`, so a signature cannot be
   replayed for another name or version. The API returns the statement **as the exact signed bytes** (a
   string), never re-serialized, so there is no JSON canonicalization problem.

2. **Head**, one small document for the whole marketplace, re-signed on every publish:

   ```json
   {"schema": "graphrt.head/1", "seq": 1042, "generated_at": "...", "expires_at": "...",
    "plugins": {"duckdb": {"stable": "0.1.1", "beta": null,
                           "statements": {"0.1.1": "<sha256>", "0.1.0": "<sha256>"},
                           "yanked": {"0.1.0": "native binding missing"}, "deprecated": null}},
    "skills": {"...": {}}}
   ```

   About 200 bytes a plugin plus 70 per version: 1,000 plugins with 5 versions each is ~550 KB, so it is
   small enough to fetch on every catalog open and to cache. It pins every valid statement by hash, which
   version each channel points at, and what is yanked or deprecated. `seq` only grows. Trusted comment:
   `graphrt head seq=<seq> sha256=<sha256 of the head bytes>`.

The current v1 / v2 indexes keep being signed exactly as today during the transition.

### What a new client verifies (Desktop and CLI, same code in `graphrt-plugin`)

1. `GET /v1/head` + signature: signed by a built-in key, `seq` not lower than the highest seen for this
   marketplace (stored like the CLI's `plugin-catalog-state.json`), `expires_at` in the future.
2. List / search responses carry statements + signatures. Each one is verified, and its sha256 must be in the
   head's `statements` for that name. Entries that fail are dropped (logged), never shown as installable.
   Fields outside the statement (download counts, ranking) are shown as unverified data and never decide
   anything.
3. Install / update: version = pinned version, else the head's channel pointer. A yanked version is refused
   for new installs and never chosen by auto-update (an explicit `name@version --allow-yanked` may override,
   with a warning). Statement verified as in step 2.
4. Download the artifact for the running platform from the URL in the statement (host allow-list, https,
   size cap), check `size_bytes` and `sha256`.
5. Unchanged after that: extraction rules, `graphrt-plugin.json` checksums, manifest validation, permissions.

### What a compromised server can and cannot do

- **Cannot**: add a plugin, change a tarball, detail file or icon, change permissions or descriptions, point a
  channel at another version, un-yank a version. All of these need the signing key.
- **Can**: hide entries, reorder search, fake download counts, refuse service, and serve an old head. An old
  head is bounded by `seq` (never go back) and `expires_at` (a frozen head stops working). Without an expiry
  a frozen server could keep offering a version we yanked; hence D6.

### Keys

- **Release key** (online, CI): signs statements and the head. Decided: reuse the current catalog key
  `CB1AEE339F05C2BD` in phase 1 (its secret was later lost, so the release key became the former backup key
  `2379D7AFFD403D09`; statements and heads signed by the old key stay valid and are read with
  `catalog-signing-previous.pub`), with the trusted-comment prefixes above as domain separation, so old and new
  formats share one trust root and no client needs a new key to start. Move the secret from a repository
  secret to a GitHub **environment** secret (`catalog-release`, deployable only from `main`; it also accepted release tags until 2026-12-08, when that rule was removed so that no tag can start a run that holds the key).
- **Backup key** (offline, owner only): generated now, its public key added to `TRUSTED_CATALOG_PUBLIC_KEYS`
  in Desktop and in `graphrt_plugin::catalog_signature` in the next releases, secret key kept offline (paper /
  hardware). Used only to rotate after a compromise of the release key, so a rotation does not wait for every
  user to install a new app first.
- **Rotation** (as `docs/catalog.md#key-rotation` describes): ship the new public key in client releases,
  switch the CI secret, drop the old key once supported clients have the new one. A compromised key is
  removed from clients at once; clients that still trust it are protected only by `seq` and expiry.
- **Head re-signing**: a scheduled workflow re-signs the head (new `expires_at`, `seq` + 1) weekly, plus on
  every publish, yank or deprecation. An alarm fires if the head is within 3 days of expiry.
- **The server never holds a signing key.** It may verify signatures on write (defense in depth), nothing more.
- Later, third-party publishers (phase 3): a publisher's own key signs their upload as provenance, but what
  clients trust stays the Graphrt release key after review (same as today's community flow, where Graphrt
  reviews and re-packs). Delegating trust to publisher keys would be a TUF-style delegation and is a separate
  decision.

## 5. Compatibility and transition

- **The static catalog stays.** The release workflow keeps publishing `index.json` and `index-v2.json` (and
  their signatures) to the `catalog` GitHub release exactly as today, from the same data, for as long as a
  supported Desktop or CLI reads them. Desktop 0.1.0 and every CLI before the API client keep working with no
  change.
- **v1 budget.** The stripped v1 fits ~550 plugins. When it gets close, freeze v1 (it keeps listing what it
  lists, new plugins go only to v2 and the API) rather than breaking Desktop 0.1.0. Same for v2 later. Both
  stay one-version-per-plugin.
- **New clients use the API first**, with fallbacks that never weaken verification:
  - API unreachable (network error, 5xx, timeout) -> the static `index-v2.json` on GitHub, verified as today.
    This also covers corporate networks that block a new domain.
  - API answers but a signature or the head fails verification -> no fallback; use the saved copy and report
    the error (same rule Desktop applies to v2 today).
  - Once a machine has seen a valid head, it does not go back to static indexes for anything newer than the
    head's `generated_at` (no downgrade through the static path).
- **Desktop network rules (#247)**: `plugins.graphrt.com` is added to `OFFICIAL_CATALOG_HOSTS` and the asset
  prefix check becomes a list (`https://github.com/Graphrt/graphrt-plugins/releases/download/`,
  `https://plugins.graphrt.com/blobs/`). Other hosts keep the public-address rule.
- **CLI**: `--index` / `$GRAPHRT_PLUGIN_INDEX` keep meaning "a static index". A new `--marketplace <url>` /
  `$GRAPHRT_MARKETPLACE` points at another API (with `--index-key` semantics for its key).
- **Data stays in one place.** The API's data and both static indexes are produced by the same publish run
  from the same released tarballs, so they cannot disagree. A CI check compares the API's latest-per-channel
  with `index-v2.json` after every publish.

## 6. Deploy from CI, IaC

Owner rule: every release and deploy runs from CI when a version is bumped, never from a laptop script.

- **Marketplace service** (code + IaC, Graphrt/graphrt-marketplace): a merge to `main` that bumps the
  `Cargo.toml` version deploys stack `graphrt-marketplace`, smoke tests it (health, a real head read, one list
  page) and tags `v<version>`. A merge without a bump only runs checks. Rollback is a workflow run with an
  earlier tag. One stack, no staging: the deploy role is scoped to that one stack; contract tests with fixtures
  run in CI before every deploy. AWS access through the OIDC role `gha-deploy-graphrt-marketplace`; change sets
  run as `graphrt-marketplace-cfn-exec`, the Lambda as `graphrt-marketplace-api` (all in the
  `github-deploy-roles` stack, so the marketplace stack creates no IAM role).
- **Catalog data** (graphrt-plugins `release.yml`): at the time of writing a tag push or a manual dispatch (a tag push no longer publishes, see above). Add a trigger on
  push to `main` that publishes every plugin / skill version without a release (the dispatch mode already
  does this), so a merged version bump is released with no manual step. The same run writes statements, blobs
  and the head to the marketplace through a second, narrow OIDC role `gha-publish-graphrt-plugins`
  (`s3:GetObject` / `PutObject` on `v1/*` of the bucket, assumable only from the `catalog-release` environment).
- **Yank / deprecate as code**: a `marketplace-state.json` in graphrt-plugins (yanked versions with reasons,
  deprecated plugins, channel overrides). A merged PR that changes it re-signs and uploads the head. History
  and review come from git.

**IaC: AWS SAM (CloudFormation).** Reasons:
- Every stack in the account today is plain CloudFormation, and the deploy roles are scoped to named stacks,
  buckets and distributions. SAM deploys as a normal stack and fits that scoping as is.
- SAM covers HTTP API, Lambda (including `cargo-lambda` builds), S3 and CloudFront (and DynamoDB later) in one
  template, with no bootstrap stack.
- CDK needs `cdk bootstrap` (an extra stack, bucket and `cdk-*` roles that the CI role must assume), which
  breaks the one-role-one-stack model. SST v3 runs on Pulumi with its own state. Terraform needs a state
  bucket and lock table. None of that buys anything for a 6-resource service.
- Studio also deploys plain CloudFormation from CI, so both stay on one tool.

## 7. PRs, in order

At most 3-4 open per repo at a time. `->` = must merge first.

### graphrt-plugins

1. `docs: plan for the plugin marketplace service` (this document; merged together with 2).
2. `feat(catalog): build and sign release statements and the head` (`scripts/lib/marketplace.mjs`): built from
   the same published-tarball data as `index-v2.json`, signed with the release key, verified against
   `catalog-signing.pub`, written to `dist/marketplace/`. Dry-run only, tests with a throwaway key. No upload.
3. `ci(release): publish on a version bump merged to main; protect the signing key with an environment`.
   Independent of the service; can go first.
4. `feat(release): upload statements, blobs and the head to the marketplace` (after infra PR M1 and roles
   PR L1): behind a repository variable `MARKETPLACE_PUBLISH=1`, after the GitHub publish, plus the
   API-vs-`index-v2.json` comparison and the weekly head re-sign (a `schedule` trigger of the same workflow,
   so it queues behind publishes and never overwrites a newer head). Then later:
5. `feat(release): yank, deprecate and channels from marketplace-state.json`.
6. `feat(catalog): freeze index.json at its last listing` (when v1 nears its budget or Desktop 0.1.0 is
   retired).

### graphrt-landing-page (holds the account's `github-deploy-roles` stack)

- L1. `feat(ci): deploy roles for the marketplace` -> new roles `gha-deploy-graphrt-marketplace` (its stack,
  bucket, distribution) and `gha-publish-graphrt-plugins` (write blobs + table only). Applied by hand once
  with `deploy-roles.sh`, as that README describes; everything after it runs in CI.

### graphrt-marketplace (new repo, or the Studio repo, see D2)

- M1. `feat: SAM stack (S3, CloudFront + OAC, HTTP API, Lambda) and CI deploy on version bump`
  (needs L1, the ACM certificate and the Cloudflare CNAME). Serves `/v1/head` and blobs only.
- M2. `feat(api): list, search, filter, paginate, versions, skills` with contract tests against fixtures
  signed by a throwaway key.
- M3 (phase 3). `feat(stats): daily download counts` from CloudFront logs and GitHub asset `download_count`,
  aggregated by a scheduled Lambda into DynamoDB counters.
- M4 (phase 3). `feat(publishers): publisher accounts on the Studio identity provider` (JWT authorizer on
  the HTTP API, submission queue into the review flow).

### graphrt (CLI and shared crates)

- G1. `feat(graphrt-plugin): release statement and head types and verification` (no I/O, next to
  `catalog_signature`; adds the backup public key).
- G2. `feat(cli): install and search through the marketplace API, static index as fallback` -> G1, M2:
  `name@version` across all versions, channel pointers, yank refusal, head `seq` / expiry in
  `plugin-catalog-state.json`, `--marketplace` / `$GRAPHRT_MARKETPLACE`.
- G3. `feat(cli): --channel beta and skills through the API` -> G2.

### graphrt-builder-desktop

- D1. `fix(plugins): refuse an older signed catalog index (rollback)` (store the newest `generated_at` per
  index, as the CLI does). Independent, worth doing now.
- D2. `feat(plugins): read the catalog from the marketplace API` -> graphrt tag with G1, M2: verification
  through `graphrt-plugin`, `plugins.graphrt.com` in `OFFICIAL_CATALOG_HOSTS`, asset prefix list, fallback to
  static v2, auto-update skips yanked versions.
- D3. `feat(plugins): server search and paging, earlier versions, yank and deprecation notices, beta
  channel` -> D2.
- D4 (phase 3). Download counts and publisher pages.

### Order across repos

```text
Phase 0 (no AWS):    plugins#2, plugins#3, desktop D1, graphrt G1
Phase 1 (infra):     landing L1 -> marketplace M1 -> plugins#4 (shadow publish) -> marketplace M2
Phase 2 (clients):   graphrt G2 -> G3; graphrt release -> desktop D2 -> D3; plugins#5
Phase 3 (dynamic+):  marketplace M3, M4 (after Studio auth exists), desktop D4
Phase 4 (sunset):    plugins#6 when the v1 budget or Desktop 0.1.0 support ends
```

## 8. Decisions (final)

Decided by the owner on 2026-12-02.

| # | Decision | Decided |
|---|----------|----------------|
| D1 | How the marketplace relates to Graphrt Studio | Separate stack and domain, same account, same CI / OIDC pattern (Studio also deploys CloudFormation from CI). Publisher login in phase 3 goes through graphrt collab, as Studio's does; nothing of it in phase 1. |
| D2 | Where the service code and IaC live | New public repo `Graphrt/graphrt-marketplace` (Apache-2.0), own deploy lifecycle and OIDC role. |
| D3 | Domain | `plugins.graphrt.com` (CNAME on Cloudflare to CloudFront, ACM DNS validation record in Cloudflare). |
| D4 | Where tarballs live | Phase 1-2: stay on GitHub Releases (free egress, nothing changes for old clients, the signed statement pins sha256 so the host does not matter). Icons, detail files, statements and the head go to S3, which ends the 1000-asset problem. Move tarballs to S3 only for third-party uploads (phase 3) or if GitHub becomes a problem. |
| D5 | Signing key for statements and head | Reuse the current release key with domain-separated trusted comments; add an offline backup key to clients now; move the secret into a protected GitHub environment. |
| D6 | Head expiry | `expires_at` = 14 days, re-signed weekly by a scheduled workflow, alarm at 3 days left. If CI is broken for two weeks, new installs from the API stop (installed plugins keep running, the static index still works). |
| D7 | Lambda language | Rust (shared types and verification with Desktop / CLI via `graphrt-plugin`). |
| D8 | IaC | AWS SAM / CloudFormation (fits the current stacks and per-stack roles). |
| D9 | Release trigger in graphrt-plugins | Publish on a version bump merged to `main` (tags were also accepted; they no longer reach the signing key), so no manual dispatch is needed, matching the CI-only rule. |
| D10 | Support window for static indexes | Keep publishing v1 and v2 unchanged until the API client has been in Desktop and CLI releases for 3 months; then freeze v1 (keep the file, stop adding); keep v2 as the API fallback indefinitely. |
| D11 | Statistics privacy | Count downloads only (per plugin / version / platform / day), no IP or user id stored; CloudFront logs kept 7 days. Say so in the docs. |
| D12 | Third-party publishers | Keep "Graphrt reviews and Graphrt signs" (as for community plugins today) when self-serve submission arrives; do not let publisher keys be trusted directly until there is a reason. |

### Phase 3 choices (owner, 2026-12-03)

| # | Question | Decided |
|---|----------|---------|
| D13 | How publishers submit | `graphrt plugin publish <folder>` with a graphrt collab sign in (collab.graphrt.com, in the browser); no new web app, no new Desktop menu. |
| D14 | Who may publish | Any collab account. The publisher slug is claimed by the first submission and approved by Graphrt at that submission's review; plugin names go to the first publisher that submits them. |
| D15 | Review queue | Uploads wait in an S3 quarantine; every 15 minutes graphrt-plugins opens a draft pull request with the source under `submissions/<name>/<version>/` and the `community-plugins.json` entry; Graphrt reviews and merges (approved) or closes (rejected, with the reviewer's comment); the release builds the reviewed source again and signs it. No GitHub token is kept in AWS. |
| D16 | Hosting of reviewed third-party tarballs | S3 behind CloudFront (`/blobs/tarballs/`), counted from CloudFront access logs kept 7 days (date, path and status only). |

## 9. Where it stands

| Step | PRs | State |
|------|-----|-------|
| plugins#2-#4 (statements, release on main, upload, weekly re-sign) | graphrt-plugins #139, #140, #141 | live |
| plugins#5 (beta channel, yank, deprecate, pins) | graphrt-plugins #144 | live |
| L1 (roles) | graphrt-landing-page #45, #47, #56 | applied |
| M1, M2 (stack, API) | graphrt-marketplace #1-#3 | live |
| M3 (download statistics) | graphrt-plugins #148, #150; graphrt-marketplace #4 | live (GitHub release counts daily, CloudFront logs for S3 tarballs) |
| M4 (publishers) | graphrt-marketplace #5; graphrt-plugins #150; graphrt #291 | live; end-to-end test with a real collab account waits for the owner |
| G1-G3 (CLI) | graphrt #279, #284, #291 | merged (next graphrt release) |
| D1-D4 (Desktop) | graphrt-builder-desktop #257, #264, #266, #268, #271, #275 | merged (next Desktop release; pinned to graphrt main until the next graphrt tag) |
| plugins#6 (freeze v1) | | later (D10) |

Left to the owner: move the signing key into the `catalog-release` environment secret and delete the repository
secret; keep the offline backup key offline.
