# Plan: automatic yank of a published plugin found to be malware

Status: stage 1, a plan for the owner to read before any code (2026-12-08), rewritten after the independent review of the first version. Nothing in
it is built, deployed or changed in AWS, in the release path or in signing. It implements P4 of
[marketplace-publish-security.md](marketplace-publish-security.md) (sections 6.1, 6.2, 8.3, 13) under the owner's decision 3 (14.1): a plugin found
to be malware after it was published is yanked at once, with nobody to wait for, and Desktop disables it on its own, for malware only.

Everything about code below was read in Graphrt/graphrt-plugins (main, 502f52b), Graphrt/graphrt-marketplace (main, 0.6.1), Graphrt/graphrt (main,
425dbe1) and Graphrt/graphrt-builder-desktop (main, 054f7d5). What I could not check is in section 12.

## Summary for the owner

**The first version is small on purpose.** One signal, one workflow, no server side. Every 10 minutes a workflow in this repo takes each published
third-party plugin version, reads the package names and versions it ships (from the published tarball, which it checks against the signed head),
and asks osv.dev directly whether any of them is a **`MAL-*` malware advisory** (an npm package that was reported as malware and not withdrawn).
If one is, and the advisory is not brand new, the workflow opens a pull request that adds one line to a **separate add-only file**,
`marketplace-auto-yanks.json`. A **required check that runs the repository's code from `main`, not the pull request's**, recomputes all of it on its
own (the packages from the blob, the live osv.dev answer, the blob against the signed head, the daily count) and refuses the pull request if one
thing differs. The merge queue merges it, and the release workflow that already exists re-signs the head. Desktop and the CLI see a yank whose
reason starts with `security:malware:` and disable the installed copy. **The client work starts now, in parallel**, because without it an auto
yank only stops new installs.

**What this does not do, and why (the table in section 1 has every deviation from the design and from your decision 3):**

- ClamAV signatures, YARA rules and `secret` blocks do **not** yank in the first version. ClamAV's "independent" confirmation reads the same
  official signature base, so it cannot catch a wrong signature; YARA cannot be reproduced on a runner; a `secret` finding needs the scanner. They come
  later, with the conditions in section 11. This is narrower than decision 3, on purpose.
- **First-party plugins are never yanked automatically.** The workflow checks them too and **calls you**, and a person decides (the parent design, line
  489). This means a compromise of one dependency that many official plugins share is decided by a person, which is slower than "no human".
- It sees only what a static look at a published tarball and a public advisory list can see: not a payload downloaded at run time, not a time bomb,
  not malware nobody has reported yet.

**How fast.** From an advisory's publication: it must be 30 minutes old and seen twice (3 hours old, if seen once), then about 10 minutes for the
workflow tick, 5 for the checks, the merge queue, and the release run: **roughly an hour**. Desktop learns of it at its next head refresh (6 hours
while it runs, after the client PR).

**What protects against a wrong yank.** Only a `MAL-*` advisory that osv.dev answers for the exact npm name and version, not withdrawn; the check
recomputes it; a yank reason is built from a fixed template (never from advisory or plugin text); un-yanking is always a person; one switch
(`MARKETPLACE_AUTOYANK=0`) pauses the whole path; the count of yanks is read from the repository's history (closed pull requests included).

**You have two things to decide or do** (section 12): create the GitHub App for this path (exact steps in section 9), and say when the shadow mode
(the workflow only reports, opens nothing) is switched off. The five D-P4 decisions of the first version are settled as you decided.

## 1. Where this differs from the parent design and decision 3

| Parent design or decision | This plan | Why |
|---------------------------|-----------|-----|
| 6.2 and decision 3: auto yank for malware (ClamAV or YARA), `MAL-*` and **secret `block`** | Version 1: **`MAL-*` only** (S1). ClamAV, YARA and secret block do not yank yet (section 11) | The signals that cannot be confirmed from another source (A3, A9 of the review) would let one wrong signature or one forged record yank; secret block needs the scanner and a decider. Narrower than decision 3 by design |
| 6.1: rescans **daily** by `marketplace-rescan.yml` every 30 minutes, in the scanner | A workflow `marketplace-yank.yml` every 10 minutes; **no scanner rescan** | S1 needs the packages (immutable per published blob) and the advisory list (live): recomputing each tick is faster than a daily rescan, and needs nothing in the scanner |
| 8.3 and 6.2: a `bot-diff-guard` that checks the **shape** of the diff of `marketplace-state.json` | A required check **`auto-yank-verify`** that recomputes the **evidence** (section 3) and runs from `main`'s code | A shape check does not stop a stolen token from yanking any version with a well-formed reason |
| Decision 2: CODEOWNERS and a required review for `marketplace-state.json`, plus the App's right to merge automatic pull requests through the queue | `marketplace-state.json` **stays locked**; automatic yanks go to a **separate add-only file** outside CODEOWNERS, guarded by `auto-yank-verify`; the App is **not** a bypass actor | A review the queue cannot skip would make the bot wait for a person, against decision 3 |
| "P4 does not change the release path" (the first version of this plan) | **It does change release code**: `applyMarketplaceState` and its callers read both files, and the static catalog filter changes (section 7). The PR (P4a) goes through the required review | Honest correction: the file has to be read by the job that signs |
| Parent line 489: first-party is not auto-yanked | Same (first version of this plan allowed S1 on first-party; withdrawn) | Consistent with the parent design |
| 8.3: P5 splits build and sign | Not needed for this plan; unchanged | |
| 14.1 decision 3, Desktop disables automatically for the malware class | Same, in parallel with the server side, with automatic recovery and a hard `--allow-yanked` (section 6) | |

## 2. The signal (S1) and how it is derived

For every **published third-party version** (the head's plugins that are marketplace or community entries of `community-plugins.json`, not an
official plugin of this repo), the workflow:

1. Reads the head and the statement of the version from the public API and **verifies them with `catalog-signing.pub`** (the code the Desktop
   and the release use; `readVerifiedEnvelope`). The statement pins the tarball's sha256. The workflow needs **no AWS credentials**: published tarballs
   are served from the marketplace's immutable `blobs/` (the same URL Desktop installs from), and a version mirrored on GitHub (the older community path)
   is read with the workflow's own read-only token.
2. Downloads the tarball and checks its sha256 against the **statement in the signed head** (not against anything a request says).
3. **Derives the package list itself**, with the strict tar reader the release uses (limits on size, entries and depth): `name@version` from the
   `package.json` of every directory under `node_modules/` (nested ones too) and from `package-lock.json`, the union of both. A name has to match the npm
   name grammar (scope included); anything else is ignored and counted.
4. Asks osv.dev: `POST https://api.osv.dev/v1/querybatch`, **ecosystem `npm`, exact name, exact version**, in chunks, and for each id that starts with
   `MAL-` reads `GET /v1/vulns/<id>`: a record with a `withdrawn` field is dropped. A network failure, a non-200 answer or an unreadable answer is
   **"no action"**, never a yank. The answer is kept in the pull request.
5. **Age gate** (the number the owner asked for): the advisory's `published` time is at least **3 hours** ago, **or** at least **30 minutes** ago and
   the query was repeated by the check at least 30 minutes after the first one (the pull request waits in the queue meanwhile). A report that osv.dev
   publishes and withdraws within minutes does not get a yank.

The package lists are cached by blob sha256 (an immutable key), so a tick re-queries osv.dev and downloads only new blobs. The cache is only an
optimization: the check does not use it.

**Why only this one.** An OSV `MAL-*` record says that exactly this package version was reported as malware by the registry or the OpenSSF malicious
packages project; the workflow confirms it live against osv.dev, not against an index someone else produced. It is the one signal that can be
re-derived from public data by anyone, which is what lets a check on the other side of the merge button trust nothing the workflow says.

## 3. Who decides, who does, and what a stolen token can do

```text
marketplace-yank.yml    (GitHub runner, environment marketplace-yank, no signing key, no AWS)
   derives S1 for every published third-party version, and for first-party only to ALERT
   opens ONE pull request per tick that adds lines to marketplace-auto-yanks.json    (identity: the yank App)
auto-yank-verify        (required check, runs the base's scripts on pull_request and merge_group; the label is not consulted)
   recomputes everything for the lines the pull request adds; refuses on any difference
merge queue             ci-ok + auto-yank-verify, no review, no human   (the App is not a bypass actor)
release.yml             unchanged trigger; Publish (catalog-release) reads both files and re-signs the head
```

**One correction made while building P4a.** This repository forbids `pull_request_target` (a test of the workflow policy), so the check runs on `pull_request` and
`merge_group`: the **scripts** it runs are the base's (the job checks out the base commit and reads the pull request's files through the API as data), but the
**workflow file** is the pull request's own. A pull request that edits the check's workflow or scripts could therefore weaken it. The measure is a pair: the check is
made required **together with** CODEOWNERS on `auto-yank-verify.yml`, `scripts/lib/auto-yank*.mjs` and `scripts/check-auto-yank.mjs` (owner decision 2), so such a pull
request needs a person's review, which the merge queue does not skip and the App cannot give. Until both are in place the check must not be made required.

**The check, step by step** (`scripts/lib/auto-yank.mjs`, the same code the workflow uses, so the two cannot drift; the check runs the base's copy):

1. A pull request that touches `marketplace-auto-yanks.json` may touch **only that file**. Any other file: refused. (A pull request that does not
   touch it passes at once.)
2. The file's diff may only **add** `(plugin, version)` entries (section 7). A removal is refused unless it is a human's pull request: an approving
   review by a login in `maintainers` and the matching line in `yank-suppressions.json` in the same pull request. The App can never do either.
3. For each added entry: the plugin is a third-party plugin of `community-plugins.json`; the version is pinned by the signed head and not yanked;
   it is not suppressed; the blob's sha256 equals the **signed statement's**; the packages are re-derived from the blob (not from the pull
   request); osv.dev is asked again, live; the age gate holds (section 2); and the entry's reason **equals the template's output** for exactly that
   evidence, character for character.
4. The count of yanks of the last 24 hours, **read from the repository** (every pull request with the label, open, merged **or closed**, and the
   entries the file already has), plus these, is within the limit (section 4).
5. The check fails closed: osv.dev unreachable, a blob that does not download, a head that does not verify: the check **fails** (the pull request
   waits; the next tick opens nothing new until it passes or is closed).

**A stolen App token** can open a pull request. It cannot merge one that this check refuses, and the check does not read what the pull request says
about itself; the only thing it can get merged is a yank that osv.dev really supports for a blob that really ships that package. It cannot change
`marketplace-state.json`, a workflow, a script (locked by the review), the key, or an AWS resource. The App is **separate** from the review queue's
App (which unpacks untrusted archives), with the narrowest rights (section 9).

**What the check does not stop.** An advisory in osv.dev that is wrong and not withdrawn. That is a risk of one trusted source; the age gate, the template
and a human un-yank are the answer, and it is the same trust the design already puts in OSV for `MAL-*` (3, layer 5).

## 4. Limits, queueing and alarms

- **S1 is confirmed from a source outside our systems, so there is no mass breaker.** A compromised npm package that hundreds of plugins carry
  is the case this path exists for: it must be able to yank them all. Limits are high and exist to catch a bug, not an incident: **at most 50 entries
  in one pull request**, **at most 200 entries per 24 hours**; at 25 entries in 24 hours an **alert** is raised (below) while the yanks go on.
- **Requests over a limit are queued, not dropped.** The workflow derives the candidates again every tick from the blobs and the advisories, so what
  did not fit this tick is a candidate in the next. Nothing is stored that could be lost.
- **The count includes closed pull requests** (section 3, step 4), so "open, close, open" is counted each time.
- **First-party**: no automatic yank, no limit needed. Every S1 hit on an official plugin opens an **alert** (below) with the evidence and the exact
  command for the person to run: a pull request to `marketplace-state.json` with a `security:malware:` reason, by a maintainer.
- **Alert** = a GitHub issue labelled `auto-yank-alert`, opened or updated by the App, that mentions the owner (GitHub's mobile push and email), and a
  red workflow run. It is the channel the first version has: the workflow has no AWS rights, so the SNS topic of the marketplace is not used here. **It is
  not a pager** (a call at three in the morning needs an external service; not decided here).
- **Pause**: the repository variable `MARKETPLACE_AUTOYANK`: unset or `0` = shadow (the workflow reports in its summary and opens nothing); `1` = on.
  The check does not look at it (a pull request that exists is checked on its evidence), so pausing never leaves a pull request unchecked.
- **Concurrency**: the workflow has a `concurrency` group and an idempotent branch name (`auto-yank/<hash of the sorted entries>`), so two ticks never
  open two pull requests for the same set or step over the limit.

## 5. Coverage: what can still slip through

- **The static catalog.** `scripts/publish-plugins.mjs` filters yanked versions out of the static catalog (`withholdYankedFromStaticCatalog`) **before**
  it appends the community entries (`released.push(...community.released)`, lines 678 to 682), and the function itself never withholds `community`.
  So today a yanked **community** version stays in `index.json` and `index-v2.json`, which old clients read: **for the third-party plugins this path is
  for, a yank would not reach the clients that read only the static catalog.** P4a fixes it: community entries whose version carries a `security:malware:`
  yank are withheld too, with a test that builds a catalog with a yanked community version and checks that it is not listed.
- **Inventory and coverage.** Every tick the workflow lists the published versions **by origin** (marketplace submissions with a mirrored blob, the older
  community path with a GitHub mirror release, official) and prints `checked / published` in the job summary. A published third-party version that cannot
  be checked (no blob, no statement, a tarball over the reader's limits, a failed sha256) is an **alert** (one issue, updated, not one per tick) and the
  coverage number goes down; the goal is 100 percent, and a number below it is visible, not silent.
- **A version whose package list cannot be read is not "clean"**: it is reported as unchecked, and a person looks.
- **Consequences for a publisher whose plugin was yanked as malware.** Its other versions are put first in the next ticks (the workflow orders the
  inventory by publisher with a yank, and the alert lists them); the alert asks a person to decide about the publisher; and the publisher loses the
  eligibility of the automatic path (design 4.2: "a version a human merged and that is still published": the yank removes it by itself). A flag on the
  publisher record needs the marketplace and waits for P3; until then this is the alert's job.
- **What this cannot see**, said plainly: code that downloads its payload when it runs; a time bomb; malware nobody reported; a package a registry
  has not yet marked. A static look at what ships, plus the public list of reported packages, is the whole of it. It is a net for the reported, not a
  guarantee.

## 6. Clients (in parallel with the server side, started now)

The signed head carries `yanked: {version: reason}` and nothing else; adding a class field would change the signed format that old clients read.
So the **class is a prefix of the reason**. Old clients show it as an ordinary yank (they refuse new installs and updates and warn about an installed
copy): they are not protected from malware already installed, only warned.

| PR | Repo | What |
|----|------|------|
| G7 | graphrt | `yank_class(reason)` in `graphrt-plugin`: `Malware` only for the **exact** prefix `security:malware: ` at the start (no leading space, no case or Unicode normalisation), else `Ordinary`; callable **only on a yank of a head that verified** (signature, not expired, `seq` not lower than the highest seen). Tests with a forged and an expired head |
| G8 | graphrt | `discover()` skips a directory with `.graphrt-disabled` (JSON: class, source `auto` or `user`, the yanked version, head `seq`, time) and says so; tests |
| G9 | graphrt | `graphrt plugin list/update/install` show a malware yank prominently; `--allow-yanked` does **not** override the malware class: it needs `--allow-malware <name>@<version>` (and a typed confirmation when interactive) |
| D2 | graphrt-builder-desktop | Refresh the head at start and every 6 hours while running (today it is read when the catalog is opened) |
| D1 | graphrt-builder-desktop | When the verified head yanks an installed version as malware: write the marker (source `auto`), disable, tell the user why, offer Remove; enabling again needs an explicit confirmation with the reason in front of the user. **Automatic recovery**: if a later verified head no longer yanks that version and the marker is `auto`, enable it again and say so (a false positive that the owner un-yanked fixes itself); a marker the user made is never lifted |

D2, G7 and G8 first (D2 is the one that makes the response time hours and not days); D1 and G9 follow in the same weeks. The server side can ship before
or after: until the clients do, an auto yank withdraws the version for new installs and updates and shows the warning. A machine that is offline or
holds an expired head keeps what it had.

## 7. The file, the reason and who reads it

`marketplace-auto-yanks.json` (add-only, outside CODEOWNERS, schema 1):

```json
{"schema": 1, "plugins": {"acme-crm": {"1.2.0": "security:malware: osv MAL-2026-1234 in left-padd@1.0.1"}}}
```

- **The reason comes from a template only**: `security:malware: osv <MAL id> in <package>@<version>` (and ` (+N more)` when several), where the id
  matches `MAL-[A-Za-z0-9-]{1,40}` and the package name and version match `[A-Za-z0-9@/_.:+-]{1,128}`. Nothing is copied from the advisory's summary,
  from OSV's text or from a file of the plugin. At most 3 packages are named. The check compares the whole string.
- **Who reads it**: `readMarketplaceState` and `applyMarketplaceState` in `scripts/lib/marketplace-state.mjs`, run by the job that holds the key, merge
  the two files' yanks (a version in both takes the human's reason). **The grammar is enforced in that code**, not only in a check: in
  `marketplace-state.json` a reason that starts with `security:` must be exactly `security:malware: ...` or `security:other: ...` (a typo cannot become, or
  hide, a malware yank); in the auto file only the template's form is accepted. An entry in the auto file that is malformed, or names a version the
  head does not pin, is **ignored with an error annotation** (and the run ends red after the head is signed) instead of throwing: `applyMarketplaceState`
  throws today on an unpinned version, which would stop every head re-sign.
- `namesMovedByState` and the head-versus-index checks include the auto file; the static-catalog filter does (section 5).
- **Un-yank is always a person**: a pull request removes the line (allowed only with the review and the suppression of section 3, step 2). There is no
  un-yank workflow and no bot that removes anything. `yank-suppressions.json` (owner as code owner) names the plugin, the version and the advisory id,
  so a new, different advisory can still yank.

## 8. Cancel, pause, recover

- Before it merges: close the pull request (it still counts toward the limit).
- After it is signed: a person's pull request (a review plus the suppression), about an hour to a re-signed head, then the clients recover by themselves (section 6).
- Pause: `MARKETPLACE_AUTOYANK=0`. Nothing else is needed to stop new pull requests.
- If `release.yml` fails for a reason unrelated to the yank, the yank waits with it. The latency in shadow mode is measured, and if the coupling is a
  problem the state-only re-sign can be separated from the rebuild; that is a measurement now, not a change.

## 9. What changes, and what the owner does on GitHub

> The owner's steps for this path and for the version-only update are one list, in order: [owner-steps-automatic-paths.md](owner-steps-automatic-paths.md). It also records that the tag path to the signing key is closed (2026-12-08). The opener is built (section 13); the list below is its design, and the one-page list is what you follow.

**AWS: nothing.** The workflow and the check read the public API and the public blobs and verify the head with the committed public key. (The read-only
OIDC role of the first version of this plan is not needed; if you want the workflow to read the bucket instead, a read-only role bound to the workflow
file is a small landing-page PR, and nothing else changes.) No Lambda, queue, bucket policy, role of the scanner or reconcile, alarm or feeds change.

**You create a GitHub App, `graphrt-plugins-yank`, once** (the workflow cannot do this, and it must not reuse the review queue's App):

1. GitHub, organisation Graphrt, Settings, Developer settings, GitHub Apps, **New GitHub App**. Name `graphrt-plugins-yank`. Homepage: this repository. Webhook:
   **off**. Where it can be installed: **only on this account**.
2. Repository permissions: **Contents: Read and write** (it pushes the branch), **Pull requests: Read and write** (opens the pull request, adds it to the
   queue), **Issues: Read and write** (the alert), Metadata: Read (automatic). **Everything else: No access** (no Actions, Workflows, Administration,
   Secrets, Environments, Checks). Organisation permissions: none. Events: none.
3. Install it on **Graphrt/graphrt-plugins only**. Generate a private key.
4. In the repository, create the environment **`marketplace-yank`**: deployment branches `main` only, no reviewers, **no signing key** (it must not be
   `catalog-release`). Add its secret `YANK_APP_PRIVATE_KEY` and variable `YANK_APP_CLIENT_ID`.
5. In the ruleset of `main`: add `auto-yank-verify` to the required checks (after P4a is merged); do **not** add the App to the bypass list; keep merge
   queue as it is. Allow auto-merge for the repository if it is off (the App queues its own pull request).
6. Create the label `auto-yank` and `auto-yank-alert`.

CODEOWNERS (decision 2) covers `marketplace-state.json`, `marketplace-yank.yml`, `auto-yank-verify`'s workflow and scripts, `yank-suppressions.json`,
`release.yml` and the scripts of `scripts/lib/` that the release runs; it does **not** cover `marketplace-auto-yanks.json`.

### The pull requests, in order

| # | Repo | PR | Notes |
|---|------|----|-------|
| D2, G7, G8 | graphrt-builder-desktop, graphrt | refresh of the head; `yank_class`; the `.graphrt-disabled` marker | **Start now, in parallel**, no dependency on the server side |
| D1, G9 | desktop, graphrt | disable and recover; CLI output and `--allow-malware` | After G7 and G8, in the same weeks |
| **P4a** | graphrt-plugins | the auto file and its reading in the release code, the grammar, the static-catalog filter for community entries, `scripts/lib/auto-yank.mjs`, the check `auto-yank-verify`, `yank-suppressions.json`, tests | Touches release code (`marketplace-state.mjs`, `publish-plugins.mjs`): **goes through the required review**. No workflow that opens pull requests yet |
| (owner) | GitHub | O-1 and the ruleset line of section 9 | After P4a is merged |
| **P4b** | graphrt-plugins | the opener in `marketplace-yank.yml` (section 13) | Opens nothing until `MARKETPLACE_AUTOYANK=1` and the App exists; coverage, alerts and shadow came with P4a |
| later | marketplace, landing-page | stage 2 of section 11 | Not started |

There is **no IAM change** in version 1, no change to the scanner, feeds, reconcile or the template of the marketplace, and no change to signing, the key or
`catalog-release`.

## 10. Tests, without ever yanking a real plugin

- Unit tests with fixtures built at test time: a tarball with a `node_modules` tree and a lockfile; a fake osv.dev (a `MAL-*` match, a withdrawn
  one, a non-`MAL` advisory, an answer for another ecosystem or version, a network failure, a malformed answer, an advisory 10 minutes old and 4 hours old);
  a directory standing in for the public API and the blobs, with a head signed by a **test key**.
- The check: every refusal (a second file, a removal, a version not pinned, a blob whose sha256 is not the statement's, a reason that is not the template's,
  a package that is not in the blob, osv.dev down, over the limit, suppressed, a closed pull request counted) and the one acceptance; the diff the workflow
  builds passes the check; a hand-made diff does not; `applyMarketplaceState` is run on the result to prove the head still builds, and the static catalog
  without the community version.
- The grammar: every malformed `security:` reason in both files, an entry in the auto file for an unpinned version (ignored, annotated, not thrown).
- The workflow: shadow mode (reports, opens nothing), idempotent branch, `concurrency`, the over-limit queueing, the coverage alert; with a fake `gh`.
- Clients (G7, G8, D1): a head signed by a test key with a `security:malware:` yank for a fake plugin in a temporary directory; an expired and a
  rolled-back head; the recovery; the marker the user made.
- **Live, with nothing real**: shadow mode against the real head and osv.dev for 2 to 4 weeks, with the output compared with what a person would decide.
  A rehearsal of the whole chain with a throwaway plugin is a decision for you (it publishes a test plugin); it is not part of this plan.

## 11. Later stages and their conditions

| Stage | What | Conditions before it can yank |
|-------|------|-------------------------------|
| S2 ClamAV signature | Rescan of published tarballs by the scanner when the feed changes (a scanner rescan profile, rescan records, a decider, a request). Needs the AWS side of the first version of this plan | A ClamAV signature that is wrong is wrong in the runner's database too, so the "independent confirmation" does not protect against it. So: **a longer hold (2 to 6 hours) and an alert that calls someone**; **the effect on clients graded**: a yank on S2 alone is written `security:other:` (a prominent warning, no disabling) unless S1 or a reproducible S3 agrees, or a person raises it to `security:malware:`; the noisy families (`Heuristics.*`, `PUA.*`, test signatures) are never a signal. Needs your decision on the weaker effect |
| S3 YARA | Our own rules marked `auto_yank` | Reproducible on the runner (the rules vendored with a pinned sha256 and run by `yara-x` there) before it may yank; **zero hits in every published third-party version** (the blob corpus), not only the 174 official plugins, because browser automation and password managers carry the same patterns; two reviewers |
| Secret `block` | The scanner's secret finding on a published version | Needs the scanner path; a leaked secret is for the publisher to rotate, so its effect is a yank without disabling; decided with S2 |
| Marketplace publisher flag | The "always review" state after a malware yank | P3 of the parent design |

## 12. Decisions for the owner, and what I did not verify

| # | Decision |
|---|----------|
| O-1 | Create the GitHub App of section 9 (steps are exact) and the environment `marketplace-yank` |
| O-2 | When the shadow mode of the yank path is switched off (`MARKETPLACE_AUTOYANK=1`). Recommendation: after 2 to 4 weeks with no entry that a person would not have yanked, and the coverage at 100 percent |

The five decisions of the first version (first-party, hold, limits, YARA, class as a prefix) are settled: first-party never automatically; no hold for S1 beyond the
age gate; limits as section 4; YARA out of version 1; the class is a prefix of the signed reason.

**Verified while building P4a (2026-12-08), with real queries:**

- **osv.dev `querybatch` and withdrawn advisories.** A withdrawn record is not returned by `querybatch`: `GHSA-q5pp-5q2h-g8rv` (withdrawn 2024-01-03, "introduced 0",
  so it would match every version of `tinymce`) is absent from the answer for `tinymce@5.10.7` and `tinymce@6.0.0`, while the record itself, read with
  `GET /v1/vulns/<id>`, carries `withdrawn`. I found **no withdrawn `MAL-*` record** to try (400 ids of each of 2022 to 2024 sampled), so for `MAL-*` it is the
  GHSA case that is shown; the code reads every `MAL-*` record and drops a `withdrawn` one anyway, and a test covers it. A real `MAL-*`: `flatmap-stream@0.1.1`
  returns `MAL-2025-20690` (published 2025-08-14, npm, not withdrawn) and the code finds exactly that, and nothing for `tinymce@5.10.7`, `lodash@4.17.21`
  or `event-stream@3.3.6` (a GHSA only).
- **osv.dev from the runners.** The workflow runs on a pull request that changes it (path filter), so the runner of that pull request reaches the marketplace and
  osv.dev for real: the result is in the pull request.
- **The public URLs.** `GET https://plugins.graphrt.com/v1/head` is the signed head envelope; `GET /v1/plugins/<name>/<version>` returns `{kind, name, version,
  channel, yanked, statement, signature}`, and `sha256(statement)` equals the sha256 the head pins; third-party tarballs are at `/blobs/tarballs/<name>-<version>.tar.gz`
  (a missing one answers 403), official ones at the GitHub release assets the statement names. **A real run against the live head (seq 21): 402 versions of 174
  plugins, all official, 402 checked (100 percent), no `MAL-*`, in 5 minutes cold.** It found that the statements are signed by **both** keys (the previous one too):
  the reader accepts the active and the previous public key, as the release does (`acceptedPublicKeyPaths`); with the active key alone 212 of the 402 did not verify.
- **`blobs/tarballs/` against the published list.** The marketplace bucket's `blobs/tarballs/` and `publish/mirrors/` are **empty** and `community-plugins.json`
  has no entries: **there is no published third-party version yet**, so the third-party inventory is 0 of 0 today and the path has nothing it could yank. It starts
  to matter with the first marketplace submission that is published.
- **Templates.** The reason names the first advisory and package (sorted) and how many more there are, not three packages as section 7 said.


**Changes made after the independent review of P4a (2026-12-08).**

- **An automatic entry can never stop the signing.** A person's `stable` or `beta` pin on a version that the automatic path yanked as malware is let go (an error annotation) and the
  pointer falls to the newest version of the channel that is not yanked, or to none: the yank wins. A person's own yank on a pinned version is still an error, in that person's pull
  request. A test generates 3000 mixes of names (`constructor`, `__proto__`, first-party), versions, reasons, files that are not JSON and human pins, and the head is always built.
- **The reader refuses what the check refuses**: an entry for a first-party plugin is ignored by the reader the key-holding job runs, at most 1000 entries are taken and what is ignored is
  summarised, a byte order mark is dropped, and names are plain own keys (`constructor` writes nothing on a global object).
- **`auto-yank-verify` reads the file, not only a name.** The compare API's `filename`, `previous_filename` and `status` are all read, so a rename or a move of
  `marketplace-auto-yanks.json` (which would read as "no yanks" after the merge) is a touch of the file and is refused, as are its removal, a copy over it, and a change of its
  mode (read from the root trees of the base and the head: a symlink or an executable); an approval counts only if it is of the pull request's current head commit.
- **Packages**: a lock entry that is `dev`, `optional`, `peer`, `devOptional` or a link is not counted as installed (only the installed tree and the entries `npm ci --omit=dev`
  installs are), so a dev-only package with an advisory cannot yank a plugin that does not ship it; entries that cannot be read (not JSON, not npm's shape) make the version a coverage
  gap ("could not be checked"), not a checked one.
- **Volume and noise**: one batch of distinct packages per run, and a package found clean is not asked about again for 30 minutes (the check never uses the cache); the alert issue is
  commented only when the findings change (a fingerprint in its body), and its label is created when missing; the count of the last 24 hours parses the JSON of each pull request's file.
- **The age gate counts from the later of `published` and `modified`** (an old advisory that was just extended to a package waits as a young one does), and **the shadow run keeps the
  highest `seq` of the head it has seen** with its cache and does nothing with a head that has a lower one (an older head played back). The check keeps no such memory (it has nowhere
  to keep it) and relies on the head being current and unexpired; a replay would need the marketplace's own TLS endpoint, and its only effect would be on the list of versions seen.
- **To verify when the check is made required**: for a merge queue group of several pull requests, the check takes the number from the group's `head_ref` (the last pull request).
  Before the ruleset change, queue two pull requests that touch the file in one group and read what `base_sha`, `head_sha` and `head_ref` are and which approval and creation time
  are read; if the group can hold more than one pull request that touches the file, the check must read every number of the group (the compare of `base_sha...head_sha` already
  lists the files of all of them).

**Still not verified:** whether a `pull_request` check satisfies the ruleset for the pull request's head and whether the merge queue needs its own run of the
same check (the workflow runs on both events; test it with a throwaway pull request before the ruleset change, which is the owner's step); osv.dev's rate limits under
the load of a real third-party inventory (the cold run above made 402 tarball downloads and a few hundred osv requests without a refusal); whether a published
third-party version could have no blob (the coverage metric would show it); and the Desktop and CLI side beyond "no enable or disable switch".

## 13. The opener (P4b), as built

`scripts/lib/auto-yank-opener.mjs`, run by the job `open` of `marketplace-yank.yml` (environment `marketplace-yank`, `main` only) when `MARKETPLACE_AUTOYANK` is `1`.
Without a token of the yank App the run is a shadow run, and that is not a failure.

- **One pull request at a time** (section 3, step 5), on a branch `auto-yank/<hash>`, with at most 50 entries and 200 in 24 hours (section 4). When the count
  cannot be read, nothing is opened.
- **"Seen twice" needs the check to run again.** A pull request opened at 30 minutes of an advisory's age fails `auto-yank-verify` on its first run (the second
  query is not possible yet). The opener then rebuilds the branch from `main`, 30 minutes after the opening at the earliest and at most every 30 minutes, which
  starts the check again and also resolves a conflict.
- **An open pull request only loses entries**, as soon as one is no candidate any more (also while its check is green, or it would hold the one slot): the check counts the second query from the creation of the pull request, so an entry that was not there then is
  never added; it waits for the next one. With nothing left to yank the App closes it.
- **A person's close is a cancel** (section 8): that version is not opened again for that advisory, and the alert says it is held. The App's own close is not one.
- **Queued only when `auto-yank-verify` is a required check of `main`** (read from the branch rules); otherwise auto-merge would not wait for it. The pull
  request is then opened, not queued, and the alert says so.
- **Two corrections to P4a**, without which `1` could not work: `release.yml` now runs on a merge of `marketplace-auto-yanks.json` (it did not, so a merged yank
  would have waited for the weekly run), and the test that required the shipped file to be empty now requires it to be well formed (it would have failed `ci-ok`
  on every pull request of the App).
- Tested on fixtures only (`scripts/test/auto-yank-opener.test.mjs`): no real plugin is yanked, and `gh` and `git` are fakes. **Not verified live**: the App's token
  with `gh pr merge --auto` and the merge queue, until the App exists (owner steps 12 to 14).
