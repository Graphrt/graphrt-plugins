# Owner steps for the two automatic paths (version-only update, malware yank)

Status: 2026-12-08. One short list, in order, for the owner. The designs are in [marketplace-auto-version-update.md](marketplace-auto-version-update.md) and
[marketplace-auto-yank.md](marketplace-auto-yank.md); this page is only what you do. Nothing below is needed while the switches are off or in `shadow`,
except what is marked.

## Where each path stands

| | Version-only update (`MARKETPLACE_AUTOUPDATE`) | Malware yank (`MARKETPLACE_AUTOYANK`) |
|---|---|---|
| Built | the reader, the check, the opener, the rehearsal (PR 210 to 213) | the reader, the check `auto-yank-verify`, the shadow report (PR 204) |
| Today | **off** (variable unset): the job does not start | **shadow** (variable unset): it reads public data every 10 minutes and writes a summary and an alert issue |
| Needs an App | only for `1` | only for `1`, **and `1` is not built yet** (the opener of the yank path is a later pull request; `1` behaves as shadow) |
| Needs AWS | a read-only role, for `shadow` and `1` | nothing |
| Environment | `marketplace-auto-update` | none (it reads public data) |

## What stays from the review of the tag path

**Done on 2026-12-08 (step 0.1):** the `*-v*` tag rule was removed from the environment `catalog-release`, which now accepts only `main`. A tag made by anyone
or by any App can no longer start a run that holds the signing key. Releases come from a merge to `main`, from `workflow_dispatch` on `main`, and from the weekly
run; a tag pushed by a person starts a run that stops at the environment gate (red, nothing signed).

**Step 0.2 (a ruleset for release tags) is dropped.** GitHub refused it (422: *Actor GitHub Actions integration must be part of the ruleset source or owner
organization*): the GitHub Actions app cannot be a bypass actor here, and without that bypass the release job could not create the tags of its own releases.
After 0.1 a ruleset on tags would only protect tag *integrity*, and the one remaining risk is not about tags but about **releases** (next section), which a tag
ruleset does not close anyway. Nothing was applied; there is no new ruleset in the repository.

## The risk that remains, and the fix that can be installed (F1)

A GitHub App (or anyone) with **Contents: write** can create a GitHub release. The release job **lists in the signed catalog a release that already exists, from
the bytes of that release**, even when they differ from its local build (`publishPluginReleases`, the `exists` branch of `scripts/publish-plugins.mjs` only logs
"differs from the local build"; `collectOtherPublishedPlugins` takes the newest `<plugin>-v<version>` tag it finds). So a release `acme-v1.2.0` with a hostile
tarball, made **before** the version bump of `acme` merges, would be signed into the catalog by the next run, with the key. Step 0.1 does not stop this (no tag
run is involved), the review queue's App has the right today, and each new App adds one more identity that has it. It is not a risk of the switches being off.

**F1, a pull request I propose next (it changes the release code, so it goes through the review of the code owner):** the release job lists an existing
release only if its tarball's sha256 **equals the local build's, or equals the sha256 that the live, signed catalog already lists for that tag** (the signed
`index-v2.json` is already downloaded and verified with the committed key by `--catalog-only`); anything else is refused for that plugin (an error annotation;
the plugin keeps its last signed version). A half-created release that is resumed is equal to the local build, so it still works. **F1 is a prerequisite for
setting either switch to `1`**: until it is merged, do not create an App with Contents write for these paths. (The alternative, a dedicated release App as the
only bypass actor of a tag ruleset, moves a Contents-write App into the key job; I do not recommend it.)

## The steps

**1. Now (nothing to create):** `MARKETPLACE_AUTOYANK` stays unset (the yank shadow runs). Nothing else is needed for it until its opener exists.

**2. Version-only update, `shadow`** (reads only, writes a job summary, opens nothing):
1. **AWS, the read-only role** (a landing-page change, L1): `gha-autoupdate-graphrt-plugins`; trust policy requires
   `sub = repo:Graphrt/graphrt-plugins:environment:marketplace-auto-update` **and**
   `job_workflow_ref = Graphrt/graphrt-plugins/.github/workflows/marketplace-autoupdate.yml@refs/heads/main`, no wildcard. It reads `publish/uploads/`,
   `publish/scans/`, `publish/submissions/`, `publish/publishers/` and `publish/mirrors/` and **writes nothing** (no signing key, head, catalog or delete).
2. **GitHub environment** `marketplace-auto-update`: deployment branches `main` only (no tags), no reviewers, not `catalog-release`.
3. **Set the variable `MARKETPLACE_AUTOUPDATE` to `shadow`.** Read the job summary of `marketplace-autoupdate.yml` for as long as the plan's section 6 says.
   Unset or `0` turns it off again.

**3. Before any App** (both paths): F1 above merged.

**4. Version-only update, `1`** (after step 3 and the plan's section 6):
1. **The GitHub App `graphrt-plugins-autoupdate`** (the exact name: the opener recognises its pull requests by the login `app/graphrt-plugins-autoupdate`):
   Settings, Developer settings, GitHub Apps, New. Webhook off, installable only on this account. Repository permissions: **Contents: Read and write**,
   **Pull requests: Read and write**, **Issues: Read and write**, Metadata: Read; **everything else No access** (no Workflows, Actions, Administration,
   Secrets, Environments, Checks); no organisation permissions, no events. Install on `Graphrt/graphrt-plugins` only; generate a private key.
2. In the environment `marketplace-auto-update`: the variable `AUTOUPDATE_APP_CLIENT_ID` and the secret `AUTOUPDATE_APP_PRIVATE_KEY`.
3. Repository: allow auto-merge. In the ruleset of `main`: add `auto-update-verify` to the required checks; **the App is not a bypass actor**; keep the merge queue.
4. **Try the merge queue with a mixed group** (one pull request of the App and one of a person, up to three in a group): the check reads the files of the whole
   group and fails closed for a mixed one, which would delay the person's pull request. Look at it before `1`.
5. **Set `MARKETPLACE_AUTOUPDATE` to `1`.** If the opener cannot queue a pull request, or one does not merge in 72 hours, the run is red, an
   `auto-update-alert` issue names you, the opener closes its pull request and the submission goes to the review queue of people.

**5. Malware yank, `1`** (**later, when its opener exists**; this is the list that will apply, not something to do now): the GitHub App
`graphrt-plugins-yank` with the same permissions as above (Contents, Pull requests, Issues read and write, nothing else); the environment `marketplace-yank`
(`main` only, no reviewers, no signing key, no AWS) with the variable `YANK_APP_CLIENT_ID` and the secret `YANK_APP_PRIVATE_KEY`; allow auto-merge;
`auto-yank-verify` as a required check, the App not a bypass actor; the labels `auto-yank` and `auto-yank-alert`; then `MARKETPLACE_AUTOYANK=1`.

## One App for the two paths, or two?

Two. One App would be one key and one installation to keep, and nothing else. With two: (a) a stolen key reaches one path, each guarded by its own required
check, and revoking one leaves the other working; (b) the limits are counted from the pull requests by the App's author name, so with one App the counts of
the two paths would mix; (c) the paths are decided and switched on at different times. The cost is a second App and its two secrets, made once. Neither App is
a bypass actor of the ruleset of `main`, and after step 0.1 and F1 neither can reach the signing key or put an unverified release into the catalog.

## The order, in one line

0.1 (done) → F1 merged → role and environment → `shadow` (version update) → read the summaries → App and the mixed merge queue test → `1`; the yank path
follows when its opener exists.
