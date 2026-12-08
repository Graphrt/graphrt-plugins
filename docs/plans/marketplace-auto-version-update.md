# Plan: automatic publishing of a third-party update that only raises the version number (P3)

Status: stage 1, a plan for the owner to read before any code (2026-12-08). Nothing in it is built, deployed or changed in AWS, in the release path or in
signing. It is item 267, P3 of [marketplace-publish-security.md](marketplace-publish-security.md). The owner decided on 2026-12-08 that this path is built
(the recommendation was not to); an update that changes code is still read by a person, and that does not change.

Read in Graphrt/graphrt-plugins (main, c4a4474): `scripts/lib/scan-compare.mjs`, `scan-report.mjs`, `marketplace-submissions.mjs`, `community-ingest.mjs`,
`docs/scan-record-compare.md`, `docs/community-plugins.md`, `.github/workflows/marketplace-submissions.yml`, `release.yml`, the plan of the automatic yank
([marketplace-auto-yank.md](marketplace-auto-yank.md)) and its two reviews. Read in Graphrt/graphrt-marketplace (main): `docs/scan.md`. **Not read**:
the marketplace's Rust source, the landing-page stack that defines the roles, the engine's `compare` code (Graphrt/graphrt PR 305, 309). What that
leaves unchecked is in section 8.

## Summary for the owner

**What it does.** A publisher uploads a new version of a plugin a person already approved. If the new archive is **the same as the approved one in every
file, byte for byte, except the `version` field** (in the plugin manifest, in `package.json`, in the root of `package-lock.json`), and a list of other
conditions holds (section 1), the update is published without a person, after one more required check and a pause. If one condition fails, nothing
changes: the draft pull request for a reviewer opens as it does today.

**The design choice that makes it safe.** The code that ships is **not** the publisher's new upload. It is the **source a person already approved**
(`submissions/<name>/<version>/`, committed in the review pull request), with the version rewritten. The upload is only a witness: the check proves
that it equals that source with the version rewritten, and the release refuses to publish when it does not. So even a scanner that is wrong, or whose
role is stolen, can at worst publish **the approved code under a higher version number**. It cannot publish new code, because new code never reaches
the build.

**How it merges without a person.** Not through `community-plugins.json` or `submissions/` (you own them, and that is what you want). The bot adds a
line to a **new add-only file, `community-auto-updates.json`**, outside CODEOWNERS, guarded by a required check that **recomputes the evidence from
the archives** and from the repository's own state, never from the scan record alone. The release workflow reads the file next to the registry. The
switch is a repository variable, **off by default**; then a **shadow mode** that only records what would be published; then on.

**What I need you to decide** (section 9): the three limits, whether the check may read a public staging copy of the archive (the least-rights
way I found), and who is alarmed. **What you do on GitHub and AWS** is in section 7, and none of it is needed before the shadow mode.

**One thing to know first: there is nothing to practise on yet.** `community-plugins.json` on main is `{}` and there is no `submissions/` directory: **no
third-party plugin has been published**. The shadow mode will have no real update to look at until publishers exist. The plan therefore rehearses on
synthetic plugins (section 6) and the owner may decide to wait for real traffic before the switch is turned on. The path does not need to be built
before there is one publisher with one approved version.

## 1. Eligibility: every condition, where it is checked, and what it is checked against

All of them. One failing means the human path, exactly as today. "Opener" is the workflow that finds candidates and opens the pull request (section 3);
"check" is the required `auto-update-verify`; "release" is the job that signs. The point of the table is the last column: the check, which is the gate
that nobody can skip, depends on **nothing that only the scanner says**.

| # | Condition | Source of truth | Opener | Check | Release |
|---|-----------|-----------------|:------:|:-----:|:-------:|
| 1 | A complete scan record exists for the sha256 of **the archive that is downloaded**, and it is not `block`; `incomplete` is false | `publish/scans/<sha256>.json` (private) | yes | no (cannot read it) | yes |
| 2 | `record.compare` is valid (`checkComparison`, schema 1), `eligible` is true, `reasons` is empty, `version_only` names the manifest, `changed`, `new_files`, `removed`, `findings_new` and `added` are empty (the existing `versionBumpOnly`) | the record, read by `scan-compare.mjs` | yes | no | yes |
| 3 | `compare.approved_sha256` equals the `tarball_sha256` of the registry entry of the **last human-approved version** of this plugin and publisher, that version is published (mirror notes name the same sha256 once) and **not yanked** | `community-plugins.json` and `marketplace-state.json` on main, mirror notes (existing `publishedBaseline`) | yes | **yes** (repo state at the base commit) | yes |
| 4 | The publisher has **at least one version approved by a person** that is still published. This is the same fact as 3: the baseline is a human-approved version of the same publisher (`publisher_slug` of the entry equals the submission's) | the registry entry | yes | yes | yes |
| 5 | The publisher is **not flagged**: no `security:malware` yank on any of their versions (in `marketplace-state.json` or `marketplace-auto-yanks.json`), no rejection or suspension recorded for them in the last N days | repo files (yanks); the marketplace's publisher record (rejections, suspension) | yes | yes for the yank half | yes |
| 6 | **No permission or capability change** | `compare.added` and `report.permissions_added` empty (as 2) **and, independent of the scanner**: every file equal to the approved one except the version fields (condition 8) | yes | **yes, by bytes** | yes |
| 7 | The scan's **engine and ruleset are not older than the minimum pinned in this repository** (`auto-update-minimums.json`, owned), and the advisory feeds were fresh | the record's `report.ruleset`, engine and feed fields (see 8 for what the record carries today) | yes | no | yes |
| 8 | **Content**: the new archive, without `node_modules`, has exactly the approved source's set of files, with the same bytes and the same modes, except the allowed `version` fields | the two archives, downloaded and compared by the check (section 4) | yes | **yes** | yes |
| 9 | The new version is a plain stable semver (`MAJOR.MINOR.PATCH`, no pre-release, no build metadata) strictly **greater** than the newest version published or pending for the plugin; the string is the one in the manifest, the registry tag and the submission | manifest, registry, head | yes | yes | yes |
| 10 | Limits and the switch (section 5) | repo history, repo variable | yes | yes (history) | yes (variable) |

Conditions 1, 2, 5 (the marketplace half) and 7 are the only ones that need something the repository cannot see; they are verified twice with
credentials (the opener, then the release, with the same code from `main`) and **not** by the required check. Section 3 says why that is enough.

**The baseline is the last version a person approved, not the last auto-published one.** A chain of automatic updates is compared each time with the
same human-approved source, so a chain of ten updates is exactly as strong as one. This is a reading of "the last published version of the plugin and
publisher": for the compare it means the human base. It needs a change in the marketplace (M1, section 8) because its API picks the baseline from the
signed catalog's last published version.

## 2. The mechanism: a separate, add-only file, and where the shipped bytes come from

Options for merging with no person while `community-plugins.json` and `submissions/` need the owner:

| Option | What changes | Rights needed | Verdict |
|--------|--------------|---------------|---------|
| **A. Remove `community-plugins.json` from CODEOWNERS for version-only changes** | CODEOWNERS cannot express "only this kind of diff" | The App would need to be a bypass actor or an owner | **No.** Any pull request the App opens could then change anything in the registry |
| **B. The App is a bypass actor on the ruleset** | The App merges what it opens | A bypass that skips all of the review | **No.** This is the situation decision 2 and the P4 plan refuse: a stolen token becomes a publisher |
| **C. A separate add-only file, `community-auto-updates.json`, outside CODEOWNERS, with a required check that recomputes the evidence; the release reads it next to the registry** (as `marketplace-auto-yanks.json`) | One new file, one reader in the release code (owned), one check | Contents and pull requests write for one App; the check runs the repo's code | **Recommended.** The file cannot change who the publisher is, what the listing says, or what the code is |
| **D. A scheduled workflow with `github.token` commits straight to `main`** | Needs a bypass of the pull request rule | Contents write on `main` | **No** |

**The file.** Add-only, one entry per automatic update, keyed by plugin and version:

```json
{ "schema": 1, "updates": {
  "<plugin>": { "<new version>": {
    "submission": "<id>", "upload_sha256": "<64 hex>",
    "base_version": "<last human-approved version>", "base_upload_sha256": "<its tarball_sha256>",
    "publisher_slug": "<slug>", "scan_sha256": "<the scan record's sha256>", "reason": "<fixed template>" } } } }
```

**What the release does with it** (code in the owned `scripts/lib/`, run in `catalog-release`):

1. An entry is **void** unless its `base_*` fields equal the **current** registry entry of the plugin (a person who later merges a reviewed change
   moves the base, and older automatic entries stop counting), the base is not yanked, the publisher is the same, and the switch variable is `1`.
2. The **shipped source is derived**, not downloaded: the approved `submissions/<name>/<base_version>/` from the repository, with the version fields
   rewritten at the exact JSON value positions (the same rewrite the check proves). That is built, repacked and signed by the existing path
   (`buildFromReviewedSource`), so the artefacts keep the properties they have today.
3. The upload is fetched from the quarantine **only as a witness**: its sha256 must equal `upload_sha256`, and the derived source must equal it in every
   file except the version fields. Any difference: the entry is skipped with its reason (an error annotation), the catalog still publishes.
4. The listing (name, status, risk labels, `tos_*`, `reviewed_by`) comes from the human entry. **An automatic update cannot change a listing field.**
5. A yank in either yank file wins over an entry (as in P4a).

**Where the equality is proven (the check, section 4):** the new archive and the approved source are compared **file by file**, not by the scanner's
`version_only` list. Allowed difference: the old version string replaced by the new one at the value of a `version` key in `graphrt-plugin.json`,
in `package.json` and at `version` and `packages[""].version` in `package-lock.json`, and nowhere else. Everything is compared as bytes, so
whitespace, key order, a duplicate key, a BOM, a line ending, a file mode, a symlink, a hard link, a case-variant path, an extra or a missing
file are all differences (the tar reader is the strict one `community-ingest.mjs` already uses).

## 3. Who does what, and what a stolen token can do

```text
marketplace-autoupdate.yml   (runner, environment marketplace-auto-update; read-only AWS role; no signing key)
   finds submissions whose scan says auto_eligible, verifies 1 to 10 itself, stages the archive publicly by sha256 (below),
   opens ONE pull request per tick that adds lines to community-auto-updates.json      (identity: the autoupdate App)
auto-update-verify           (required check, base's scripts, pull_request and merge_group)
   downloads the staged archive, checks its sha256, compares it with the approved source in the base commit, recomputes 3, 4, 5 (yank half), 8, 9, 10
merge queue                  ci-ok + auto-update-verify, no review, no human     (the App is not a bypass actor)
release.yml                  Publish reads the file, re-verifies with credentials (1, 2, 5, 7), builds from the approved source
alarm                        every automatic publication opens an issue that names the owner (section 5)
```

**The required check cannot hold a credential.** It runs on `pull_request` and `merge_group` (this repository forbids `pull_request_target`), so the
workflow file it runs is the pull request's own. An AWS role the check could assume would be assumable by any pull request that rewrites the workflow.
The P4a answer applies unchanged: the **scripts** are the base's, and `/.github/workflows/` and `/scripts/` are CODEOWNERS paths (PR 205), so a pull
request that weakens the check needs the owner. The check therefore reads **only public data and the repository**.

**How the check gets the archive.** Options:

| Option | How | Cost | Verdict |
|--------|-----|------|---------|
| **S1. The opener stages the verified archive at a public, unguessable-by-name URL: `blobs/auto-candidates/<sha256>.tar.gz`** | The opener has already proved (condition 8) that the archive equals the approved source except the version; it copies exactly that to the public blob prefix; the check downloads it and verifies the sha256 from the pull request line. A lifecycle rule expires it after 14 days | One IAM write on one prefix, one lifecycle rule | **Recommended.** What is exposed is, by construction, public code with a different version number |
| S2. Commit the archive to the pull request | The check reads it from the diff | Binary blobs in git history for ever (limit 64 MiB each) | Not recommended |
| S3. A `workflow_run` workflow from `main` with a read-only role bound to the workflow file on `main` | The check has the private upload | The queue's `merge_group` group does not trigger `workflow_run` the way a required check needs (not verified) | Not recommended |

If the opener staged something other than the proven archive, the sha256 of the line would not match the bytes, or the bytes would not equal the
approved source, and the check refuses. **The check trusts nothing the opener says.**

**A stolen autoupdate App token** (contents and pull requests write on this repository) can open a pull request. It cannot merge one the check
refuses. The only thing it can get merged is a line for which the check, from the bytes alone, proves "approved source with a higher version
number". It cannot touch `community-plugins.json`, `submissions/`, `marketplace-state.json`, a workflow, a script, the key or an AWS resource. The App
is **new and separate**: not the review queue's App (which unpacks untrusted archives) and not the yank App.

**A stolen or lying scanner** (the scanner's role writes the records) can mark a version-only-looking record eligible. Effect: the opener opens a
pull request; the check recomputes by bytes; it fails unless the archive really is the approved source with a new version. What the lie can buy is
therefore: the approved code, republished under a higher version. It cannot ship new code. (It could also make the opener spend its daily limit; the
limits of section 5 bound that.)

## 4. What can go wrong, and the fence for each

| Attack or failure | Fence |
|-------------------|-------|
| **A forged or stale scan record**; a record of another archive, another baseline or an older engine | Conditions 1, 2 and 7 are re-verified at release with credentials; the **check does not use the record** and proves the same facts by bytes (8). The record is tied to the archive's sha256 and to `approved_sha256` (existing `readComparison`) |
| **The scanned, the compared and the released archive differ** (repack, a second upload, a swapped blob) | The released code is **derived from the approved source**, not from any upload. The upload is pinned by `upload_sha256` in the line, checked by the opener (against the record), by the check (against the staged bytes) and by the release (against the quarantine object). A mismatch at any step skips the entry |
| **The version rewrite hides more** (a `version` key duplicated, a version string inside another value, unicode lookalikes, `1.10` against `1.9`) | The rewrite replaces **one value at a known path** and the result is compared **byte for byte**; duplicate keys, a BOM or an unknown shape fail closed; versions are compared as numbers by a parser that refuses leading zeros and anything but `X.Y.Z` (the class of bug fixed in Graphrt/graphrt PR 309, numbers compared as written) |
| **A rollback or a downgrade**: a lower version, or an already-published version again | Condition 9: strictly greater than every version published or pending; the entry key is `(plugin, version)` and add-only, so a second entry for the same version is refused |
| **A race with a yank**: the base or the plugin is yanked between the pull request and the release | The check reads yank state at the base commit of the queue's group, the release reads it again, and an entry whose **base is yanked is void**; a yank of the new version always wins (as in P4a); a `security:malware` yank of any of the publisher's versions fails condition 5 |
| **A race with a human review**: a person merges a reviewed update for the same plugin while an automatic one is in the queue | The entry is void when its base is no longer the registry's current version (point 1 of section 2); the queue serialises the file |
| **Version-keyed behaviour**: code that reads its own version and fetches something keyed by it | Not stoppable by any static comparison. It is the same risk as an approved plugin that fetches data at run time, and the capabilities (network, domains) are the approved ones. Written here so it is not discovered later |
| **A flood**: one publisher, or the bot, publishing many updates | Section 5 limits; the check counts from the repository's history (closed pull requests too), as in P4a |
| **The App token is stolen and the file is edited** | Add-only grammar is checked; a removal needs a person's review and the matching suppression line, as in P4a |
| **The check is weakened by the pull request that opens it** | `/.github/workflows/` and `/scripts/` are owned; the check is made required only together with that (it is, with PR 205) |
| **osv.dev, the signed head or a staged blob is unreachable** | The check fails (the pull request waits); the opener opens nothing new until it passes or is closed |

## 5. Limits, the switch, shadow mode and the alarm

**Limits** (the check counts them from the repository's history, closed pull requests included; the opener counts the same way; numbers are my
proposal, decision D-3 is yours): at most **1 automatic update per plugin per 24 hours**, **3 per publisher per 24 hours**, **10 for all publishers per
24 hours**; at most **5 consecutive automatic updates of one plugin** before a person has to look (a reviewer merges a reviewed update or
approves a reset line); an alert at 70 percent of a limit.

**The switch** is the repository variable `MARKETPLACE_AUTOUPDATE`:

| Value | The opener | The release |
|-------|------------|-------------|
| unset or `0` (**default: off**) | does nothing | ignores every entry of the file |
| `shadow` | verifies every candidate and writes the report and an issue comment: **what it would have published**; opens no pull request | ignores the file |
| `1` | opens the pull requests | publishes the valid entries |

Setting it back to `0` stops publication of entries that are merged but not yet released. A person can also yank any automatically published
version in `marketplace-state.json` (owned) as for any version.

**Shadow mode** records, for each candidate, the verdict of every condition and what a person decided for the same submission (the draft pull request is
still opened by the review queue and a person still decides). The comparison "would have published, a person merged without a code change" against
"would have published, a person asked for a change" is the evidence for turning the switch on (section 6).

**The alarm.** Every automatic publication opens an issue (label `auto-update-published`) that mentions the owner, with the plugin, the versions,
the publisher, the hashes and the link to the check run, and closes itself when the owner reacts; a limit alert and every candidate that failed a
condition after the opener thought it eligible (a disagreement between the record and the bytes) open an `auto-update-alert` issue. Decision D-4: who
is mentioned.

## 6. Prerequisites before the switch is turned on

A list; each must be true and written down in the pull request that turns it on:

1. **The marketplace's engine contains the number-comparison fix** (Graphrt/graphrt PR 309, merged) **in a release the scanner is built from**, and the
   scanner's engine and ruleset are at or above `auto-update-minimums.json`.
2. **An open attack round against the scanner and the comparison**, by someone other than the author, with a written result: archives that look
   version-only and are not (hidden files, other `version` keys, lockfile `resolved` and `integrity` changes, case and unicode paths, modes and
   links, duplicate JSON keys, BOM and line endings, `1.10` against `1.9`, a version that is not semver, a manifest that changes through an include).
   Every case ends in the human path. The cases become permanent tests.
3. **A shadow period.** At least 30 days and at least 20 candidates with **no disagreement** between what the opener would have published and the
   bytes, and none that a person would have refused. **Today there are no third-party plugins** (see the summary), so the period will not start by itself:
   either synthetic rehearsal with real uploads on a staging account, or the owner decides to wait for publishers.
4. **The new GitHub App**, created by the owner (section 7), separate from the review queue's App and the yank App.
5. **`auto-update-verify` is a required check** of the ruleset of `main`, and the App is not a bypass actor.
6. The shadow report and the alarm have been seen working (a real issue opened, a limit alert tested).

## 7. What changes, and what the owner does

**AWS (one change, by the landing-page stack, after the shadow starts):**

- A role `gha-autoupdate-graphrt-plugins`, assumable from the environment `marketplace-auto-update` of this repository on `main` only. It reads
  `publish/uploads/`, `publish/scans/`, `publish/submissions/` and `publish/publishers/`, and it writes **only** `blobs/auto-candidates/*`.
  No signing key, no catalog or head write, no delete.
- A lifecycle rule that expires `blobs/auto-candidates/` after 14 days.

**GitHub, by the owner:** a GitHub App `graphrt-plugins-autoupdate` (Contents and Pull requests read and write on this repository only, Issues read and
write for the alarm, nothing else, webhook off), the environment `marketplace-auto-update` (branch `main` only, no reviewers, **not**
`catalog-release`) with the App's key as a secret, the variable `MARKETPLACE_AUTOUPDATE`, the labels, and the required check in the ruleset. Exact
steps are written in the pull request that adds the workflow, as they were for the yank App.

**CODEOWNERS (PR 205)** covers everything new except the data: the workflows and `/scripts/` already, plus `/auto-update-minimums.json` to add.
`community-auto-updates.json` is deliberately not owned; the check is what guards it. The codeowners test lists it as a free data file.

### The pull requests, in order

| # | Repo | PR | Waits for the owner? |
|---|------|----|----------------------|
| P3a | graphrt-plugins | **this plan** (docs only) | No |
| M1 | graphrt-marketplace | baseline = last **human-approved** published version; an auto-published version is recorded as `approved_by: auto`, never as approved; the record carries the engine version and ruleset; a publisher flag field | Marketplace review |
| M0 | graphrt-marketplace | bump the engine to the release that has PR 309; set the minimums | Marketplace review |
| P3b | graphrt-plugins | `scripts/lib/auto-update.mjs`: the pure parts (eligibility, version parsing, the byte comparison, the rewrite, the limits) and a fuzz and attack-fixture suite. No workflow, no release change | Normal review |
| P3c | graphrt-plugins | the release reader (the file next to the registry, void rules, derived source, the variable) and the CODEOWNERS and codeowners-test lines | **Yes** (release code) |
| P3d | graphrt-plugins | `auto-update-verify` (workflow and script), not required yet | **Yes** (workflow) |
| L1 | graphrt-landing-page | the role and the lifecycle rule (section 7) | Landing-page review |
| P3e | graphrt-plugins | `marketplace-autoupdate.yml`: the opener, `shadow` mode only, the report, the alarm | **Yes** (workflow) |
| (owner) | GitHub | App, environment, variable `shadow`, required check | After P3d and P3e |
| later | all | after section 6: `MARKETPLACE_AUTOUPDATE=1` | Owner |

Nothing in P3a to P3e turns the path on. No IAM, scanner or release change is needed for P3b.

## 8. What I could not verify, and the changes that depend on it

- **M1 is a claim from `docs/scan.md`**, not from the code: that the API chooses the baseline from the signed catalog's last published version and then looks
  for "the approved submission of that name and version". If it does, an automatically published version leaves the next update without a baseline
  (it is reviewed by a person: safe, but the path would stop after the first automatic update). The marketplace owner must confirm.
- **What the scan record carries about the engine.** `report.ruleset` is read by the review report today; I did not find the engine's version in the
  record. If it is not there, condition 7 needs M1 to add it; until then 7 can only check the ruleset.
- **That the archive's `node_modules` is rebuilt equal.** `buildFromReviewedSource` requires the upload's `node_modules` to equal what `npm ci --omit=dev
  --ignore-scripts` makes from the reviewed lockfile. With a lockfile that differs only in its root `version` this should hold; npm's hidden lockfile in
  `node_modules` may carry the root version. P3b tests it with real packages before anything else is written.
- **Whether a `pull_request` check satisfies the ruleset for the merge queue, and the pull request number of a queue group.** Open since P4a; the same
  verification is needed when `auto-update-verify` is made required.
- **The IAM role and lifecycle rule** are described, not written; the landing-page stack was not read.
- **The sizes.** A public staging copy of an archive of up to 64 MiB is the worst case; the limit on uploaded size and the staged copy's expiry should
  be set with the marketplace.

## 9. Decisions for the owner

| # | Decision | My recommendation |
|---|----------|-------------------|
| D-1 | Is the shipped code **derived from the approved source**, with the upload only as a witness (section 2)? | Yes. It is what makes a scanner mistake harmless, and it costs one rewrite function |
| D-2 | May the check download a **public staging copy** (S1) instead of holding a credential? | Yes. The alternative (a credential in the check) is the weaker one |
| D-3 | The limits of section 5: 1 per plugin, 3 per publisher, 10 in total per day; 5 in a row per plugin | Start there; they are constants in one file the owner owns |
| D-4 | Who is mentioned by the alarm, and is one issue per publication too much? | You; one per publication while the path is new, a daily digest later |
| D-5 | Wait for the first real publisher before building P3c to P3e, or build now and rehearse on staging? | P3b and the marketplace changes now (small, testable); the rest when a publisher exists, unless you want the path ready |
