# Plan: automatic publishing of a third-party update that only raises the version number (P3)

Status: a plan for the owner to read (2026-12-08), revised after the independent review of the first version (changes A1 to A7, section 10). Nothing in
it is built, deployed or changed in AWS, in the release path or in signing. It is item 267, P3 of [marketplace-publish-security.md](marketplace-publish-security.md).
The owner decided on 2026-12-08 that this path is built (the recommendation was not to) and **all of it** is built, with the switch **off**; an update
that changes code is still read by a person, and that does not change.

Read in Graphrt/graphrt-plugins (main, c4a4474): `scripts/lib/scan-compare.mjs`, `scan-report.mjs`, `marketplace-submissions.mjs` (`writeReviewSource`),
`community-ingest.mjs` (`buildFromReviewedSource`), `community-rebuild.mjs`, `docs/scan-record-compare.md`, `docs/community-plugins.md`,
`.github/workflows/marketplace-submissions.yml`, `release.yml`, the plan of the automatic yank ([marketplace-auto-yank.md](marketplace-auto-yank.md)) and its
reviews. Read in Graphrt/graphrt-marketplace: `docs/scan.md`. The reviewer of the first version also packed a real plugin with dependencies (`mysql`) twice,
with only the version changed, and compared the tarballs (section 2). **Not read by me**: the marketplace's Rust source, the landing-page stack, the
engine's `compare`. Section 9 lists what that leaves unchecked.

## Summary for the owner

**What it does.** A publisher uploads a new version of a plugin a person already approved. If the upload is the **approved source, file for file, except
the `version` field** (in `graphrt-plugin.json`, `package.json` and the root of `package-lock.json`), and the other conditions of section 1 hold, the
update is published without a person. If one fails, nothing changes: the draft pull request for a reviewer opens as it does today.

**What ships is not the upload.** It is the **source a person already approved** (`submissions/<name>/<version>/`), with the version number rewritten and
nothing else. The upload is only a witness: the release proves that it equals that source with the version rewritten, and skips the update when it does not.
So even a scanner that is wrong, or whose role is stolen, can at worst publish **approved code under a higher version number**. It cannot publish new code.
Be clear about what is then different from the approved version: four files in the tarball (the manifest with its checksums, `package.json`,
`package-lock.json` and npm's hidden `node_modules/.package-lock.json`), found by packing a real plugin (section 2).

**How it merges without a person.** Not through `community-plugins.json` or `submissions/`, which stay yours. A **new add-only file,
`community-auto-updates.json`**, outside CODEOWNERS, guarded by a required check. **The check does not read the archive**, and cannot (it must hold no
credential and the upload is private): it proves what the repository can prove (the base is the current human-approved version and not yanked, the
publisher is the same, the version is higher and within the jump limit, the limits hold from the history, the pull request touches only this file and adds
only lines). **The binding to the real upload is made twice, with credentials: by the opener before it opens the pull request, and by the release before it
ships.** The plan says so plainly (section 3) because the first version of it let the check look as if it proved more.

**Honest about users.** The published version is **not** "reviewed by the owner". Its provenance says it was **published automatically from the reviewed
version X**, in the signed statement, the mirror notes and the source link (section 2).

**An accepted risk, written down (section 4).** A plugin whose code **branches on its own version number** passes the identical-bytes rule: its
behaviour can change with the number although no byte of code does. This is accepted. It is limited by: that code was read by a person in the approved
version; the capabilities (network, domains, programs) are the approved ones; the version can only move a bounded step (section 5); and the daily limits.

**Decisions** (section 8): all five are settled by the owner's answers of 2026-12-08, written in section 8. **The path is built whole** with the switch off and
proved end to end by a rehearsal with a test publisher in its own prefix and fixtures, without touching the public catalog, because **no real third-party
publisher exists yet** (`community-plugins.json` on main is `{}`).

## 1. Eligibility: the conditions, in five groups

All of them. One failing means the human path, exactly as today. "Opener" is the workflow that finds candidates and opens the pull request; "check" is the
required `auto-update-verify`; "release" is the job that signs.

| Group | # | Condition | Source of truth | Opener | Check | Release |
|-------|---|-----------|-----------------|:------:|:-----:|:-------:|
| **Scan facts** | 1 | A complete scan record exists for the sha256 of **the archive that is downloaded**, not `block`, not incomplete | `publish/scans/<sha256>.json` (private) | yes | no | yes |
| | 2 | `record.compare` is valid (schema 1), `eligible` true, no `reasons`; `version_only` names the manifest; `changed`, `new_files`, `removed`, `findings_new` and `added` empty (existing `versionBumpOnly`) | the record, read by `scan-compare.mjs` | yes | no | yes |
| | 7 | The record has the **`engine` field** (written from marketplace 0.7.0; a record without it is too old) and its `scanner` version and `ruleset` are not older than the constants of section 5; the feeds were fresh | the record | yes | no | yes |
| | 14 | The record is not older than 72 hours at the time the pull request opens, and not older than 7 days when the release uses it | the record's `scanned_at` | yes | no | yes |
| **Repository state** | 3 | `compare.approved_sha256` equals the `tarball_sha256` of the registry entry of the **last human-approved version**; that version is published (mirror notes name the sha256 once) and **not yanked** | `community-plugins.json`, `marketplace-state.json`, `marketplace-auto-yanks.json`, mirror notes | yes | **yes** (base commit) | yes |
| | 4 | The publisher of that human-approved version is the submission's publisher (`publisher_slug`) | the registry entry | yes | yes | yes |
| | 9 | The new version is a plain stable semver (`X.Y.Z`), strictly greater than **every** version published or pending for the plugin, and within the jump limit (section 5) | manifest, registry, head | yes | yes | yes |
| | 11 | The base entry is a **marketplace submission entry**: it has `submission` and a directory `submissions/<name>/<base version>/` that rebuilds to the mirror that exists. A community entry from GitHub (`tarball_url`, no reviewed source) has nothing to derive from | the repository | yes | yes | yes |
| | 13 | `compare.version.from` is the base version and `to` the new one | the record and the registry | yes | no | yes |
| **Publisher** | 5 | The publisher is **not flagged**: no `security:malware` yank on any of their versions (either yank file); no rejection in the last 30 days, **counted by the opener from the submission records of that publisher with status `rejected` and an `updated_at` inside the window** (the marketplace's publisher record holds only a text status, no history; a rejected record with no readable time counts) | repo files (yanks); the submission records | yes | yes (yank half) | yes (yank half, and the opener's count again) |
| **Content** | 6, 8 | **No permission or capability change**, proved by bytes: the upload equals the approved source file for file, byte for byte, except the allowed `version` values. **Nothing may be in the upload that the approved source does not have**, a dotfile or an empty directory included; the one exception is the contents of `node_modules` (installed again from the lockfile this comparison proves unchanged). The executable bit is compared, other mode bits are not | the upload (quarantine) and the approved source in the repository | yes (pre-filter) | **no** | **yes** |
| **Limits and switch** | 10 | The limits and the variable of section 5 | repository history, variable | yes | yes (history) | yes (variable) |

**The check holds only the "repository state" and "limits" rows (and the yank half of 5).** Everything about the upload is verified by the opener and the
release, with the same code from `main`. The baseline is the last human-approved version, not the last automatic one, so ten updates in a row are each
compared with the same human-approved source and the chain is as strong as one update. It needs a change in the marketplace (M1, section 7) because its API
picks the baseline from the signed catalog's last published version.

## 2. What ships, the data model, and the filter

**The mechanism.** Four options for merging with no person while `community-plugins.json` and `submissions/` need the owner:

| Option | Verdict |
|--------|---------|
| A. CODEOWNERS made to exempt "version-only" diffs | **No.** CODEOWNERS cannot express a kind of diff; the App would have to be an owner |
| B. The App is a bypass actor on the ruleset | **No.** A stolen token becomes a publisher (decision 2 and the P4 plan refuse it) |
| **C. A separate add-only file outside CODEOWNERS, guarded by a required check; the release reads it next to the registry** | **Recommended**, as `marketplace-auto-yanks.json` |
| D. A scheduled workflow commits to `main` with a bypass | **No** |

**The comparison (A1.2, and P2 of the review of PR 210).** `writeReviewSource` creates the approved source and **drops every path with a segment that
starts with a dot, all of `node_modules`, everything that is not a regular file, and folds the mode to the executable bit**. An upload is therefore never
equal to the source as it is, and the comparison must not simply apply that filter to the upload: that would let a `.env` or a `.hidden.mjs` in the new
version go unseen, a difference of intent that never ships. The rule is: **the upload equals the approved source with the version rewritten, file for
file and byte for byte, and holds nothing else**: a file the source does not have is a difference **whether or not the review filter would drop it**, an empty
directory is a difference, and the only thing ignored is the **contents of `node_modules`** (a normal upload carries them; they are never shipped and are
installed again from the lockfile that the comparison proves unchanged; treating them as a difference would turn the path off for nearly every publisher).
A publisher that wants this path therefore uploads no dotfiles (`.npmignore`, `.gitignore`). The filter stays one function shared by `writeReviewSource` and
nothing else. The release's own rebuild comparison (`buildFromReviewedSource`) is one-way and leaves out `node_modules` and the manifest; it is not what
proves this and the plan does not rely on it.

**What the rewrite changes.** One text replacement at the value of `version` in `graphrt-plugin.json`, in `package.json`, and at `version` and
`packages[""].version` in `package-lock.json`, nowhere else; duplicate keys, a BOM, an unexpected shape or a version string anywhere else fail closed. The
tarball that results differs from the base version's in **exactly four files** (measured with a real plugin with 12 dependencies, 417 files on each side):
`graphrt-plugin.json` (`version` and its `checksums`), `package.json`, `package-lock.json` and `node_modules/.package-lock.json` (npm's hidden lockfile
carries the root version and ships). `node_modules` itself is not compared: it is installed again from the lockfile (`npm ci --omit=dev --ignore-scripts`)
and the upload's own is never shipped. Tests and the differential test never compare that hidden lockfile.

**How a version enters the catalog (A5).** The registry keeps **one entry per plugin**. The release builds, for each valid automatic entry, a **derived
entry** from the human entry:

1. The listing fields (`display_name`, `publisher`, `status`, `status_reason`, `tos_risk`, `tos_notes`) are the human entry's, never changed. `tag` is the
   new version's, `tarball_sha256` is the **upload's** sha256 (so the existing mirror check, which matches the notes with the entry, works), `submission` is
   the new submission's. The plugin's **current version in the catalog is the maximum** of the versions, not the order of the file.
2. **Provenance is honest.** The source link points at the **base version's** directory (the derived version has no directory of its own), the mirror
   notes say **"published automatically from the reviewed version X (approval: auto)"** and not "Reviewed by @owner", and the signed statement carries
   `approval: "auto"` and `base_version` (M1: the marketplace reads exactly `entry.approval`, where absent or `human` means a person approved and `auto` means published
   automatically, and `entry.base_version`; P3c writes exactly those two fields; the submission status `auto_published` is known to the marketplace from 0.7.0). Whether the clients show it is not decided here; they must at least ignore the field (section 9).
3. **A new submission status, `auto_published`**, is written by the release (which has the write role of `catalog-release`) once it ships a version
   automatically. The review queue (`moveQueueAlong`) **skips** a submission in that status, and **closes the draft pull request** it had opened for it.
   In `shadow` mode the status is never written and the queue runs as today. A submission whose entry was skipped for a failed proof stays `pending`
   and goes to a person by the old path, so a failure is never silent.
4. **A derived entry expires**: `valid_until` (7 days from the pull request) and the age of the record (condition 14). A merged entry that could not be
   released because the publisher was flagged, a limit held or a yank landed does not publish weeks later when the conditions happen to be true again.
5. **A version that is already published is never dropped from the catalog** when its entry goes void (the registry moved on, the base was replaced by a
   reviewed update); the signed head keeps its statement.
6. **If the base version is yanked as malware, every automatic version derived from it is yanked too** (they share the lockfile). That rule goes into the
   release reader; until it ships, they are void for new publication only and the auto-yank scan still sees them.

## 3. Who does what, and what the check proves

```text
marketplace-autoupdate.yml   (runner, environment marketplace-auto-update; READ-ONLY AWS role; no signing key)
   finds submissions whose scan says auto_eligible, verifies every condition of section 1 itself, including the bytes
   opens ONE pull request per tick that adds lines to community-auto-updates.json      (identity: the autoupdate App)
auto-update-verify           (required check, base's scripts, pull_request and merge_group)
   proves only what the repository proves; touches no credential and no archive
merge queue                  ci-ok + auto-update-verify, no review, no human     (the App is not a bypass actor)
release.yml                  Publish: reads the file, verifies again with credentials (the bytes included), builds from the approved source
alarm                        one issue per automatic publication, updated, never one comment per tick
```

**The statement the plan makes (A1.4).** The required check proves **consistency with the repository**. **The security comes from the derivation (new code
cannot reach the build) and from the release's verification with credentials.** An opener that lied (a stolen token, a lying scanner) can open a pull
request the check lets through, because the check cannot see the upload; what it can buy is an entry that the release then skips (it occupies the key
`(plugin, version)` and uses up the limit: a nuisance, never a publication). The check does not "recompute the evidence of the archive", and no text of this
plan should be read as saying it does.

**The check, step by step** (`scripts/lib/auto-update.mjs`, the code the opener and the release use, so they cannot drift; the check runs the base's copy):

1. A pull request that touches `community-auto-updates.json` may touch **only that file**; and it fails when it also touches `marketplace-auto-yanks.json` (the
   yank check fails when it touches this one), so no mixed pull request passes either. A pull request that touches neither passes at once.
2. **Rename, move, delete, copy, a mode change or a symlink of that file or of any file refuses** (the P2 lesson of the review of PR 204): the check reads the
   compare with `previous_filename` and `status`, and the file mode of the tree at the base and at the head, and compares **content**, not the list of
   file names.
3. The file's diff may only **add** `(plugin, version)` entries. A removal is refused unless it is a person's pull request: an approving review **on the
   head commit** (a stale approval does not count) by a login in `maintainers`, with the matching line in `yank-suppressions.json`. The App can do neither.
4. For each added entry: the fields of the grammar are exactly those (a fixed schema, no free text; the `reason` equals the template's output for exactly
   that evidence); the plugin is in `community-plugins.json` and is a submission entry (11); `base_*` equal the entry's current values (3); the base is not
   yanked in either yank file and its publisher has no `security:malware` yank (5); the publisher is the entry's (4); the version is stable, greater than
   every one in the registry and the file, and within the jump limit (9); `valid_until` is set and not more than 7 days away.
5. The number of automatic updates of the last 24 hours (per plugin, per publisher, in total, consecutive) is read **from the repository** (every pull
   request with the label, open, merged or closed, and the entries the file already has) and the new lines are within the limits (section 5).
6. The check fails closed: a missing file at the base, a malformed JSON, an unreachable GitHub API: it fails and the pull request waits.

**The release reader never throws (P1 of the review of PR 204; the signing job).** An entry that is void, malformed, for a name that is not in the registry,
whose source directory is missing, or whose rebuild fails is **skipped with an error annotation**; it never fails the publish, as no other community
entry does. There is a **property test**: thousands of random combinations of file content × registry × yank files × `applyMarketplaceState` must never make
the signing job throw because of what `community-auto-updates.json` holds. The file is read with null-prototype maps and `Object.hasOwn`, the number of
entries is capped (1000), and a first-party name is ignored.

**CODEOWNERS and the ruleset.** `/.github/workflows/`, `/scripts/` (PR 205) and the constants file `scripts/lib/auto-update-constants.mjs` (under `/scripts/`)
are owned; `community-auto-updates.json` is deliberately not. **The check is a guard only when the ruleset is in place**: a required check from the Actions
integration, the merge queue, stale approvals dismissed, no bypass actor. Until then it must not be made required.

## 4. What can go wrong, and the fence for each

| Attack or failure | Fence |
|-------------------|-------|
| A forged or stale scan record, a record of another archive or an older engine | Conditions 1, 2, 7, 13, 14 are verified by the opener and again by the release; and the content proof (6, 8) is by bytes in both, so a record that lies cannot publish code |
| The scanned, compared and released archive differ (repack, a second upload, a swapped blob) | The released code is **derived from the approved source**; the upload is pinned by `upload_sha256` in the line and checked against the quarantine object by the release |
| The rewrite hides more (a duplicate `version` key, a version string inside another value, unicode lookalikes, `1.10` against `1.9`) | One value at known paths, the result compared byte for byte, versions parsed as `X.Y.Z` with no leading zeros and compared as numbers (the class of bug of Graphrt/graphrt PR 309) |
| A rollback, a downgrade, or a version already published | Condition 9; the key `(plugin, version)` is add-only |
| A grabbed version number (`99.0.0`) from a taken-over publisher account | The jump limit (section 5): at most one major or one minor step, and a small patch step |
| A race with a yank | The check and the release read both yank files; an entry whose **base is yanked is void**; a yank of the new version always wins; a malware yank of any of the publisher's versions fails 5 |
| A race with a reviewed update for the same plugin | The entry is void when its base is no longer the registry's current version; a version already released stays (2.5) |
| Two updates merged in the wrong order | The later version's key wins by maximum; the earlier one fails 9 at release and falls to a person (it stays `pending`) |
| A flood | Section 5 limits, counted from the repository's history, closed pull requests included |
| The App token is stolen and the file is edited | Add-only grammar (3 above); removal needs a person |
| The check is weakened by the pull request that opens it | The workflow and `/scripts/` are owned |
| osv.dev, the GitHub API or a blob is unreachable | The check fails; the pull request waits |
| **Code that branches on its own version number** (reads `manifest.version`, `package.json`, `npm_package_version`) | **Accepted risk**, below |

**The accepted risk.** Identical bytes except the version number is the rule, and it is blind to **what the code does with its own version**. A plugin that
reads its version from its manifest and, for example, fetches a different payload for a different number, behaves differently with no byte of code
changed. No static comparison stops it. It is accepted, because: (1) that code was **read by a person in the approved version**, so a plugin built to
do this had to pass a review as such; (2) the **capabilities are the approved ones** (network, domains, programs, dependencies), so what the version
can unlock is limited to what the plugin could already do, and it is the same trust the design already puts in an approved plugin that fetches data at
run time; (3) the **jump limit** keeps the number close to the last published one; (4) the limits of section 5 and the alarm: every automatic publication
opens an issue the owner sees; (5) the auto-yank signals still apply to what ships. A heuristic that marks "reads its own version" as ineligible is
**not** part of version 1 and is not claimed; it can be added to the scanner later.

## 5. Constants, limits, the switch, shadow mode and the alarm

All numbers are **constants in one file the owner owns**, `scripts/lib/auto-update-constants.mjs` (under `/scripts/`), read by the opener, the check and the
release, so changing one is a reviewed change:

| Constant | Value |
|----------|-------|
| Per plugin, per 24 hours | 1 |
| Per publisher, per 24 hours | 3 |
| In total, per 24 hours | 10 |
| Consecutive automatic updates of one plugin before a person has to review one (a reviewed update resets it) | 5 |
| **Version jump** from the newest published version | exactly one of: the same major and minor with a patch from +1 to +10; or the next minor with a patch from 0 to 10; or the next major with minor 0 and a patch from 0 to 10 |
| **Age of an entry** (`valid_until`) | 7 days |
| Age of the scan record | 72 hours to open, 7 days to release |
| A publisher is flagged by a rejection or suspension in the last | 30 days |
| Minimum `ruleset` and `scanner` | set in this file in the formats of a real record (`plugin-scan/<n>` as the integer `n`, `graphrt-marketplace-scanner/<X.Y.Z>+rules.<hash>` as `X.Y.Z`). **The crate version and the ruleset did not change with PR 309, so the minimum is the scanner's own version: `0.7.0`**, the first that writes `engine`; a record without `engine` is too old. Unset or any other format fails closed |
| Alert at | 70 percent of a limit |

**The switch** is the repository variable `MARKETPLACE_AUTOUPDATE`:

| Value | The opener | The release |
|-------|------------|-------------|
| unset or `0` (**default: off**) | does nothing | ignores every entry of the file |
| `shadow` | verifies every candidate, writes the report and one issue: **what it would have published**; opens no pull request; the review queue runs as today | ignores the file |
| `1` | opens the pull requests | publishes the valid entries |

Setting it to `0` stops the publication of entries that are merged but not released. A person can yank any automatic version in `marketplace-state.json`
(owned) like any other.

**The alarm (D-4).** **One issue per automatic publication**, label `auto-update-published`, that mentions the owner, with the plugin, versions, publisher,
hashes and the link to the check run. The issue carries a **fingerprint** of its content; the workflow **edits it and adds a comment only when the
fingerprint changes** (the lesson of PR 204: no comment per ten-minute tick). A limit alert and every candidate that failed a condition after the opener
thought it eligible (the record and the bytes disagree) open or update an `auto-update-alert` issue the same way. A daily summary replaces the per-publication
issues once there is traffic.

## 6. Prerequisites before the switch is `1` (and the rehearsal)

1. **The marketplace's scanner is built from an engine that has Graphrt/graphrt PR 309** (numbers compared as written), and the constants' minimums are set to that release.
2. **An open attack round** against the scanner, the comparison and the derivation, by someone other than the author, with a written result. The cases
   (they become permanent tests): a dotfile, a non-dotfile extra file, mode `0600` and `0755`, a symlink and a hardlink, a BOM, a duplicate `version` key,
   case-variant and unicode paths, `node_modules/.package-lock.json`, a lockfile `resolved` or `integrity` change, a version jump, `1.10` against `1.9`, a
   version that is not semver, a version string inside another value, **code that reads its own version** (documented as accepted, not a failure).
3. **A rehearsal, end to end, that does not touch the public catalog.** There is no real third-party publisher, so: a **test publisher in its own prefix or
   with fixtures** (a fake marketplace and a fake bucket, as the auto-yank tests use), a real approved plugin source with real dependencies, a version-only
   upload, a lying scanner record, a swapped upload, a yank race, the limits, the stale entry and the status `auto_published`; the opener, the check and the
   release run on that fixture, and the result is a written report. The shadow mode then runs on the real queue as soon as one exists.
4. **The derivation job is off the signing job** (A7): the derivation is `rebuildSubmittedPlugin` (`npm ci --ignore-scripts` and the packer) run for
   every entry; after PR 206 it would run in `publish` next to the community path, which the plan of PR 206 lists as a gap. Either the community and
   derivation work moves to a job without credentials before `1`, or the owner accepts the residual risk in writing: it is now triggered with no person.
5. **The new GitHub App** by the owner (section 7), separate from the review queue's App and the yank App; **`auto-update-verify` is a required check**, the App is not a
   bypass actor, and the ruleset of section 3 is in place.
6. The shadow report and the alarm have been seen working (a real issue opened, a limit alert tested).

## 7. What changes, and the pull requests in order

**What is built (P3b to P3e, all with the switch off).** The library, the release reader and the check (P3b, P3c), the fixes before the switch (a person's
yank and an automatic version never stop the signing, the derived tarball is built in the build job with no credential, the minimums of the 0.7.0 engine),
and the opener, the claim of the review queue, the `auto_published` write and the rehearsal (P3e). **Mode 1 cannot run until the owner makes the things
below**: that is on purpose.

**The hole to close before any App with "Contents: write" exists (found by the review of PR 213; it is already there today).** The environment
`catalog-release`, which holds the signing key, accepts runs from the branch `main` **and from any tag matching `*-v*`**, and the repository has **no ruleset
for tags** (the one ruleset is for `main`). Anyone who can write to the repository, and so any GitHub App with Contents write (the review queue's App today,
this one tomorrow), can push a branch whose `scripts/` are hostile, then push a tag such as `x-v1.0.0` on it: `release.yml` runs **on the tag's commit**, in
`catalog-release`, with the key. The App's narrower rights do not help (Contents write is what pushing a branch needs, and a GitHub App cannot be limited to
some refs). **So the fix is on the side of what a tag can do, not on the App:** step 0 below, done first.

**What the owner does, in this order** (mode `shadow` needs steps 0 to 3 only; mode `1` needs all of them, and the plan's section 6):

0. **Close the tag path to the signing key (before any App with Contents write, and worth doing now for the review queue's App).**
   1. Settings, Environments, `catalog-release`, Deployment branches and tags: **remove the tag rule `*-v*`**, keep `main`. Releases keep coming from a merge to
      `main` and from `workflow_dispatch` on `main` (the two paths the workflow documents as normal); a tag pushed by a person starts a run that stops at the
      environment gate (red, nothing signed). Tags the release job creates itself with its token do not start workflows. Through the API (an administrator):
      `gh api -X DELETE repos/Graphrt/graphrt-plugins/environments/catalog-release/deployment-branch-policies/69172192` (the id of the `*-v*` rule on
      2026-12-08; list them with `gh api repos/Graphrt/graphrt-plugins/environments/catalog-release/deployment-branch-policies`). To undo it, add the rule again.
   2. **A ruleset for the release tags**, so that tags cannot be forged, moved or deleted by anyone with write access (and so that the App could not create one
      even if the environment rule came back). Through the API, an administrator (it is a repository setting, so I did not apply it; the body is
      `docs/plans/ruleset-release-tags.json`):
      `gh api -X POST repos/Graphrt/graphrt-plugins/rulesets --input docs/plans/ruleset-release-tags.json`. It restricts creation, update and deletion of
      `refs/tags/*-v*` and `refs/tags/skill-*`; **bypass: the repository role Admin and the GitHub Actions app** (the release job creates the tags of its releases
      with its token; without that bypass the next release fails at `gh release create`, visibly, and nothing is half published: it resumes). **The GitHub Apps of
      the review queue, the yank path and this path are not bypass actors.** Undo: `gh api -X DELETE repos/Graphrt/graphrt-plugins/rulesets/<id>`.
      Step 1 is what makes the Actions bypass safe: a tag made by a workflow of a branch can no longer start a run that holds the key.
   3. Check: `gh api repos/Graphrt/graphrt-plugins/environments/catalog-release/deployment-branch-policies` lists only `main`; the next release from `main` runs and
      creates its tags.
1. **AWS, the read-only role (landing-page stack, L1).** `gha-autoupdate-graphrt-plugins`, assumable **only** from the environment `marketplace-auto-update` of
   `Graphrt/graphrt-plugins` on `main`: the trust policy requires `sub = repo:Graphrt/graphrt-plugins:environment:marketplace-auto-update` **and**
   `job_workflow_ref = Graphrt/graphrt-plugins/.github/workflows/marketplace-autoupdate.yml@refs/heads/main`, with no wildcard (a `workflow_dispatch` from another
   branch can then not get it). It reads `publish/uploads/`, `publish/scans/`, `publish/submissions/`, `publish/publishers/` and `publish/mirrors/` of the
   marketplace bucket and **writes nothing**: no signing key, no head, no catalog, no delete.
2. **GitHub environment** `marketplace-auto-update` in the repository: deployment branches `main` only (no tags), no reviewers, **not** `catalog-release`.
3. **Set the variable `MARKETPLACE_AUTOUPDATE` to `shadow`** (Settings, Secrets and variables, Actions, Variables). The workflow `marketplace-autoupdate.yml`
   then runs every 15 minutes, reads, and writes **only the job summary** (what it would open, and why it holds back the rest). Look at it for as long as the
   plan's section 6 says. Unset or `0` is off again at any time. The review queue's workflow reads the same variable (it leaves alone, in mode 1, the
   submissions this path holds, for at most 72 hours).
4. **The GitHub App** `graphrt-plugins-autoupdate` (only for mode 1, **and only after step 0**):
   1. GitHub, organisation Graphrt, Settings, Developer settings, GitHub Apps, **New GitHub App**. Name `graphrt-plugins-autoupdate`. Homepage: this repository.
      Webhook: **off**. Where it can be installed: **only on this account**.
   2. Repository permissions: **Contents: Read and write** (it pushes the branch `auto-update/<submission id>`), **Pull requests: Read and write** (opens the
      pull request, closes its own old ones and adds it to the merge queue), **Issues: Read and write** (the issue per publication, the alarm), Metadata: Read
      (automatic). **Everything else: No access** (no Actions, Workflows, Administration, Secrets, Environments, Checks). Organisation permissions: none. Events: none.
      **Because Contents write cannot be narrowed to some refs, what protects the repository is step 0 (a tag cannot reach the key) and the ruleset of
      `main` (a branch cannot merge without the required checks and the merge queue); the App is not a bypass actor of either.**
   3. Install it on **Graphrt/graphrt-plugins only**. Generate a private key.
   4. In the environment `marketplace-auto-update`: the variable `AUTOUPDATE_APP_CLIENT_ID` and the secret `AUTOUPDATE_APP_PRIVATE_KEY`.
   5. Repository settings: allow auto-merge (the App queues its own pull request). In the ruleset of `main`: add `auto-update-verify` to the required checks
      (only after the PR that adds it is merged and the plan's section 6 is met); **do not add the App to the bypass list**; keep the merge queue. **Before
      mode 1, try the check with one pull request of the App and one of a person in the same merge queue group**: a group holds up to three pull requests and
      the check reads the files of the whole group, so it fails closed for a group that mixes them, which would delay the person's pull request.
   6. The labels `auto-update`, `auto-update-published` and `auto-update-alert` (the workflow creates them if they are missing).
5. **Set `MARKETPLACE_AUTOUPDATE` to `1`** only after section 6 of this plan, in a pull request or a note that says so. If the opener cannot queue a pull
   request, or one does not merge within 72 hours, the run is red, an `auto-update-alert` issue names the owner, the opener closes its pull request and the
   submission goes to the review queue of people.

**One App for two paths, or two?** The yank path (P4) will need an App of its own too, with the same permissions. One App for both would be one key to keep,
one installation and one set of secrets, and nothing more. **Two is what I recommend**: (a) a stolen key then reaches one path, each guarded by its own
required check, and revoking one leaves the other working; (b) the limits are counted from the pull requests of the App's author name
(`app/graphrt-plugins-yank`, `app/graphrt-plugins-autoupdate`), so with one App the counts of the two paths would be mixed; (c) the two paths are decided and
reviewed separately and will be switched on at different times. The cost of two is a second App and its two secrets, set up once.

| # | Repo | PR | Owner approval |
|---|------|----|:---:|
| P3a | graphrt-plugins | this plan (docs) | no |
| **P3b** | graphrt-plugins | `scripts/lib/auto-update.mjs`: the pure parts (eligibility, the version parser and jump limit, the shared source filter and byte comparison, the rewrite, the entry grammar, the limits), `auto-update-constants.mjs`, an attack and fuzz suite. No workflow, no release change | yes (`scripts/`) |
| M1 | marketplace | baseline = last **human-approved** published version; `approval` and `base_version` in the signed statement's entry; the record's `scanner`/`ruleset` as the constants read them; a publisher flag (not needed: the opener counts rejections from the submission records) | marketplace review (delivered by marketplace PR 13, 0.7.0: the engine field, the baseline, `approval` and `base_version`, `auto_published`) |
| M0 | marketplace | the engine release with PR 309 | marketplace review |
| P3c | graphrt-plugins | the release reader, `auto_published`, the derived entry and provenance, void rules, the property test, the variable; the queue skips and closes | yes |
| P3d | graphrt-plugins | `auto-update-verify` (workflow and script), not required yet | yes |
| L1 | landing-page | the read-only role | landing-page review |
| P3e | graphrt-plugins | `marketplace-autoupdate.yml`, the opener (`shadow` and `1`), the claim of the review queue, the `auto_published` write after the upload, the report, the issue per publication, the rehearsal on fixtures | yes |
| P3f | graphrt-plugins | (done inside P3e: `auto-update-rehearsal.test.mjs`, the whole path on fixtures) | |
| (owner) | GitHub | App, environment, variable `shadow`, required check, then `1` after section 6 | owner |

Nothing in P3a to P3f turns the path on.

## 8. The decisions, and the owner's answers (2026-12-08)

| # | Decision | Answer |
|---|----------|--------|
| D-1 | The shipped code is **derived from the approved source**, the upload only a witness | **Yes, and required.** Only the version number is rewritten |
| D-2 | A public staging copy so the check can compare bytes | **Rejected.** The check uses the repository's state; the byte comparison is made by the opener and by the release |
| D-3 | The limits | The numbers of section 5, plus the version jump limit and the age of an entry, as constants in one file the owner owns |
| D-4 | The alarm | One issue per automatic publication, mentioning the owner, updated by fingerprint |
| D-5 | Build now or wait for a publisher | **Build all of it** with the switch off, and prove it end to end by the rehearsal of section 6, because there is no real publisher yet |

## 9. What I could not verify

- **M1 is from `docs/scan.md` and from the review of the marketplace code, not read by me**: the API chooses the baseline from the signed catalog's newest published
  version and then looks for the approved submission of that name and version; with an automatic version published, the next update has no baseline until M1.
  The catalog entry carries no approval marker today; M1 adds `approval` and `base_version`, and **whether the clients (CLI, Desktop, the API) ignore an
  unknown field of the entry** is unchecked.
- The record carries `scanner`, `report.ruleset` and the feed state, not a separate crate version (per the review); confirm with the marketplace owner.
- **Whether a `pull_request` check satisfies the ruleset for the merge queue and the pull request number of a queue group**: open since PR 204; verify when
  `auto-update-verify` is made required.
- The role and the stack of the landing page are described, not read.
- Size and time of the derivation of a large plugin (`MAX_REVIEW_SOURCE_BYTES` is 5 MiB for the approved source).
- The code of the review queue (`moveQueueAlong`) is read for the pending status only; the change that skips and closes is designed from that reading and tested in P3c.

## 10. Changes made after the independent review

A1 four claims corrected (`node_modules` is not compared and is installed again; the source is filtered and carries one mode bit; the public staging copy was
not "public code"; the check cannot see the upload) · A2 the four files that differ, measured · A3 the public staging copy and the archive comparison in the
check are removed, the role is read-only · A4 the P1 and P2 lessons of PR 204 (the release reader never throws with a property test, rename, move, delete,
mode and stale approval refused, a mixed pull request refused) · A5 the data model (derived entry, honest provenance, `auto_published`, the queue,
expiry, the derived yank) · A6 the added conditions (11, 13, 14 and the numbers) and the five groups · A7 the derivation job and the signing job, the
alarm with a fingerprint, a failure that always falls to a person · the accepted risk of version-keyed code, written down with what limits it.
