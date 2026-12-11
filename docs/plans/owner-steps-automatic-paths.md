# Owner steps for the two automatic paths (version-only update, malware yank)

Status: 2026-12-08. One short list, in order, for the owner. The designs are in [marketplace-auto-version-update.md](marketplace-auto-version-update.md) and
[marketplace-auto-yank.md](marketplace-auto-yank.md); this page is only what you do. Nothing below is needed while the switches are off or in `shadow`,
except what is marked.

## Where each path stands

| | Version-only update (`MARKETPLACE_AUTOUPDATE`) | Malware yank (`MARKETPLACE_AUTOYANK`) |
|---|---|---|
| Built | the reader, the check, the opener, the rehearsal (PR 210 to 213); the role L1 is live (landing-page PR 74) | the reader, the check `auto-yank-verify`, the shadow report (PR 204), the opener (P4b) |
| Today | **`shadow` since 2026-12-09** (role, environment and variable are in place; the first run, 48235493924 at 05:22 UTC, succeeded and found 0 submissions) | **shadow** (variable unset): it reads public data every 10 minutes and writes a summary and an alert issue |
| Needs an App | only for `1` | only for `1`; with `1` and no App it stays shadow, without failing |
| Needs AWS | a read-only role, for `shadow` and `1` | nothing |
| Environment | `marketplace-auto-update` | `marketplace-yank`, only for `1` |

## What stays from the review of the tag path

**Done on 2026-12-08 (step 0.1):** the `*-v*` tag rule was removed from the environment `catalog-release`, which now accepts only `main`. A tag made by anyone
or by any App can no longer start a run that holds the signing key. Releases come from a merge to `main`, from `workflow_dispatch` on `main`, and from the weekly
run; a tag pushed by a person starts a run that stops at the environment gate (red, nothing signed).

**Step 0.2 (a ruleset for release tags) is dropped.** GitHub refused it (422: *Actor GitHub Actions integration must be part of the ruleset source or owner
organization*): the GitHub Actions app cannot be a bypass actor here, and without that bypass the release job could not create the tags of its own releases.
After 0.1 a ruleset on tags would only protect tag *integrity*, and the one remaining risk is not about tags but about **releases** (next section), which a tag
ruleset does not close anyway. Nothing was applied; there is no new ruleset in the repository.

## The risk that remains, and the fix (F1)

A GitHub App (or anyone) with **Contents: write** can create a GitHub release. The release job used to **list in the signed catalog a release that already exists,
from the bytes of that release**, even when they differed from its local build. So a release `acme-v1.2.0` with a hostile tarball, made **before** the version
bump of `acme` merges, would be signed into the catalog by the next run, with the key. **This is a risk today, with every switch off and without any new App**: the
review queue's App (it unpacks untrusted archives) and every person with write access (apart from the admin account) have the right now. Step 0.1 does not stop it
(no tag run is involved), and each new App would add one more identity that has it.

**F1 is merged (PR 217):** the release job lists an existing release only if its tarball's sha256 **equals the local build's, or equals the sha256 that the signed
catalog already lists for that name and version** (the signed `index-v2.json`, and the signed marketplace head and statements, which also list every beta and
every older version; both are read and verified with the committed keys; a reference that cannot be read stops the run). Anything else is refused for that plugin
(an error annotation, the plugin keeps its last signed version, the other plugins are released, the run ends red). A half-created release that is resumed equals the
local build, so it still works. Clients check the sha256 of the signed statement when they download, so an asset replaced *after* signing fails at the client; F1 closes
the window *before* signing.

**PR 218, PR 219 and the third follow-up (N-4, N-3, the skills of the signed head; PR 220) are prerequisites for setting either switch to `1`.**
- PR 218 (merged): the catalog is never signed or uploaded when it would lose a plugin or skill that the signed catalog lists (a replaced asset, a deleted release), a yank
  of the same run still reaches the head, and a platform tarball is signed by the name of its asset.
- PR 219: a skill or community plugin whose release was refused or dropped is a loss too (the check is on the final index, right before it is signed), the version a refused
  plugin falls back to follows the head's `stable` pointer (a static catalog can be replayed), and the tag listing is paginated.
- PR 220: **N-4** a plugin or skill is never listed **below** the version the signed catalog and the signed head have (deleting the newest release used to make the run fall
  back to an older signed one, with exit 0), except by a yank of the signed version or a pin of the stable channel in `marketplace-state.json`; **N-3** what the size rule
  leaves out (the largest community entries, from sizes that are signed) does not freeze the release, it is shown as an error annotation; the skills of the signed head
  are read like the plugins' (their `stable` pointer, their statements), so a skill has no residue left.

**Until all three are merged, do not create an App with Contents write for these paths.** (The alternative, a dedicated release App as the only bypass actor of a tag
ruleset, moves a Contents-write App into the key job; not recommended.)

**What stays accepted, in writing:** (1) **S-3:** every release run reads the signed head and all of its statements; when the marketplace does not answer, the run stops
(fail closed) and a release waits for it. (2) **S-4:** the previous public key is accepted when reading signed files, and the head is read without a minimum `seq`; this
matters only if the old key leaked (note it in the key rotation plan). (3) A plugin whose tests fail (`tested.json`) and a plugin removed from the repository are left out of
the catalog on purpose: both are decisions made by a commit in `main`.

## A publish that stops is the symptom of a tampered release

This is what the release job does since PR 218 (merged). The `Publish` step of `release.yml` ends with exit code **3** (a release was refused: its tarball was never signed and is not this run's build) or **4** (the catalog would
have lost a plugin or skill that the signed catalog lists). The run is **red** on purpose, with an error annotation that names the plugin. What happens meanwhile:

- Exit 3: everything else was released; the marketplace is told; the plugin stays at its last signed version.
- Exit 4: the static catalog is **not signed and not uploaded** (the live one stays as it is), nothing is published to the marketplace from this run, but a yank or
  deprecation of the same run is still applied to the head (`Re-sign the marketplace head`), so a tampered release never holds a yank back. Plugin releases made by the
  run are on GitHub already; the next good run lists them.
- If the run stops with an error before this (exit 1: "the signed marketplace head cannot be read", "does not verify with the committed public keys"), a reference was not
  available; nothing was listed from an existing release. Retry when the marketplace answers; a signature that does not verify is a reason to look, not to retry.

**Treat a red publish with these messages as a tampered release until shown otherwise.** To recover:
1. Read the annotation: it names the plugin (and version) and says whether the release was refused or is missing from the signed catalog.
2. Open `https://github.com/Graphrt/graphrt-plugins/releases/tag/<plugin>-v<version>`. A release made by someone you do not know, or a tarball that is not the one
   signed, is the incident: note who made it (the repository audit log, Settings, Audit log), and revoke what that identity can write.
3. **Delete the hostile release and its tag** (`gh release delete <plugin>-v<version> --cleanup-tag`) when it is for a version that was never signed. For a signed version whose
   asset was replaced, upload the signed tarball back (its sha256 is in the signed `index-v2.json` or in the statement
   `https://plugins.graphrt.com/v1/plugins/<plugin>/<version>`; an installed copy or an earlier `dist` has the file) and check its sha256. Or delete the release and let the
   next run build it again, **only if the new build has the same sha256 as the signed one** (build it first and compare: a statement of a published name and version
   cannot change its sha256, and the next publish would refuse a build that differs).
4. Run `release.yml` again with `workflow_dispatch` on `main`. It must end green; if the same plugin is named again, the release is still not the signed one.

## The steps

**1. Now (nothing to create):** `MARKETPLACE_AUTOYANK` stays unset (the yank shadow runs). Step 5 switches it on. **Two things do not wait for step 5: do them
right after the opener is merged, App or no App.**
1. **Make `auto-yank-verify` a required check of `main`**: Settings, Rules, the ruleset of `main`, Require status checks, add `auto-yank-verify` with the source
   **GitHub Actions**, next to `ci-ok`. Until then anyone with write access can merge an entry into `marketplace-auto-yanks.json` that nothing recomputed, and
   a merged entry re-signs the head at once. Check that this prints `ci-ok 15368` and `auto-yank-verify 15368` (15368 is GitHub Actions):
   `gh api repos/Graphrt/graphrt-plugins/rules/branches/main --jq '.[] | select(.type=="required_status_checks") | .parameters.required_status_checks[] | "\(.context) \(.integration_id)"'`.
2. **Try the merge queue without yanking anything**: open a pull request that changes only the text of `$comment` in `marketplace-auto-yanks.json` (the check
   passes it: no entry is added or removed) and queue it together with a pull request of another file. Both must merge. This answers the open question of the
   plan (section 12) about a queue group. If the other pull request is refused by `auto-yank-verify`, remove the required check again and report it. The merge
   re-signs the head, with the same content.

**2. Version-only update, `shadow`** (reads only, writes a job summary, opens nothing):
1. **AWS, the read-only role: done** (role L1, a change of the landing-page repository, `Graphrt/graphrt-landing-page` PR 74, live). To check it:
   `aws iam get-role --role-name gha-autoupdate-graphrt-plugins` and compare its trust policy with the next lines. The role `gha-autoupdate-graphrt-plugins` trusts the
   workflow only through **both** of these claims, no wildcard:
   - `sub = repo:Graphrt@361351958/graphrt-plugins@1462507085:environment:marketplace-auto-update`. This is the **immutable** form, with the numeric ids of the owner and of the
     repository: this repository has `use_immutable_subject` on, so GitHub puts that form in the token and **the plain form `repo:Graphrt/graphrt-plugins:environment:...`
     never matches** (a role written with it rejects every run). A new role for this repository, or a rebuilt one, must use the immutable form; the ids do not change when
     the repository or the organisation is renamed, which is the point of it.
   - `job_workflow_ref = Graphrt/graphrt-plugins/.github/workflows/marketplace-autoupdate.yml@refs/heads/main`, the name form (it is not affected by that setting);
     proven to match in run 48235493924.

   It reads `publish/uploads/`, `publish/scans/`, `publish/submissions/`, `publish/publishers/` and `publish/mirrors/` and **writes nothing** (no signing key, head, catalog
   or delete). **Its permission to list is limited to `v1/publish/submissions/`**, so a listing or a read of an object that does not exist is answered with **403, not 404**,
   and the opener reports it as "could not be checked". That is how the role is built, not a fault of it: do not widen it to make the message go away.
2. **GitHub environment** `marketplace-auto-update` (**done**: it exists and accepts only `main`): deployment branches `main` only (no tags), no reviewers, not `catalog-release`. Check:
   `gh api repos/Graphrt/graphrt-plugins/environments/marketplace-auto-update/deployment-branch-policies --jq '.branch_policies[].name'` must print `main` and nothing else.
   **Create the environment before the variable, always.** The job uses the environment as soon as the variable lets it start, and an environment that does not exist yet
   is created by GitHub with no branch restriction.
3. **Set the variable `MARKETPLACE_AUTOUPDATE` to `shadow`** (**done on 2026-12-09**). Read the job summary of `marketplace-autoupdate.yml` for as long as the plan's section 6 says.
   Unset or `0` turns it off again.

**3. Before any App** (both paths): F1 (PR 217), PR 218, PR 219 and PR 220 (N-4, N-3, skills) are **all merged** (done). The first real release with the four-job flow (plan, verify, build, publish) has run on that code: run 48209743156, marketplace `seq` 25. Check that they are in `main` before step 4.

**4. Version-only update, `1`** (after step 3 and the plan's section 6):
1. **The GitHub App `graphrt-plugins-autoupdate`** (the exact name: the opener recognises its pull requests and its issues by the login `app/graphrt-plugins-autoupdate`,
   and counts the daily limit and sweeps the stale pull requests by it). **Create the App first, with exactly that name, before anything else of this step: the
   name is a global slug that anyone can register while nobody has.** Create it (Settings, Developer settings, GitHub Apps, New), then check the slug, and do not rename the
   App afterwards. The App is installable only on this account, so it is **private** and `gh api apps/graphrt-plugins-autoupdate` answers 404 even when everything is right:
   do not use it. Check instead that the page of your App opens: `https://github.com/settings/apps/graphrt-plugins-autoupdate` when the App is owned by your **personal account**,
   `https://github.com/organizations/Graphrt/settings/apps/graphrt-plugins-autoupdate` when it is owned by the **organisation Graphrt** (it is a 404 for anyone else's App,
   and for the wrong owner: try the other URL before you conclude that the slug is taken; the slug is the last part of the URL), and, once the App has opened its first pull request, `gh pr view <number> --json author --jq .author.login` must print
   `app/graphrt-plugins-autoupdate`. A different login means the name was taken or changed, and then every limit, sweep and issue lookup would silently stop applying.
   Settings of the App: webhook off, installable only on this account. Repository permissions: **Contents: Read and write**,
   **Pull requests: Read and write**, **Issues: Read and write**, Metadata: Read; **everything else No access** (no Workflows, Actions, Administration,
   Secrets, Environments, Checks); no organisation permissions, no events. Install on `Graphrt/graphrt-plugins` only; generate a private key.
2. In the environment `marketplace-auto-update`: the variable `AUTOUPDATE_APP_CLIENT_ID` and the secret `AUTOUPDATE_APP_PRIVATE_KEY`.
3. Repository: allow auto-merge. In the ruleset of `main`: add `auto-update-verify` to the required checks; **the App is not a bypass actor**; keep the merge queue.
4. **Try the merge queue with a mixed group** (one pull request of the App and one of a person, up to three in a group): the check reads the files of the whole
   group and fails closed for a mixed one, which would delay the person's pull request. Look at it before `1`.
5. **Set `MARKETPLACE_AUTOUPDATE` to `1`, last** (after the environment, the secrets and the App exist; see the note on the environment in step 2). If the opener cannot queue a pull request, or one does not merge in 72 hours, the run is red, an
   `auto-update-alert` issue names you, the opener closes its pull request and the submission goes to the review queue of people.

**5. Malware yank, `1`** (after the shadow has run long enough: the plan recommends 2 to 4 weeks with no candidate a person would not have yanked, and
100 percent coverage). One step at a time, in this order:

1. **Create the GitHub App `graphrt-plugins-yank`**, with exactly that name (the code recognises its pull requests by the login `app/graphrt-plugins-yank`,
   counts the daily limit and finds a cancelled one by it; the name is a global slug that anyone can register while nobody has). Organisation Graphrt, Settings,
   Developer settings, GitHub Apps, New GitHub App. Homepage: this repository. Webhook: **off**. Installable **only on this account**.
2. In the same form, repository permissions: **Contents: Read and write**, **Pull requests: Read and write**, **Issues: Read and write**, Metadata: Read.
   **Everything else No access** (no Actions, Workflows, Administration, Secrets, Environments, Checks). No organisation permissions, no events.
3. Install the App on **`Graphrt/graphrt-plugins` only**.
4. Generate a private key and keep the file until step 7.
5. **Create the environment `marketplace-yank`**: Settings, Environments, New environment. Deployment branches: **Selected branches, `main` only** (no tags),
   no reviewers. It is not `catalog-release` and holds no signing key and no AWS role. Check that this prints `main` and nothing else:
   `gh api repos/Graphrt/graphrt-plugins/environments/marketplace-yank/deployment-branch-policies --jq '.branch_policies[].name'`.
   **The environment comes before the variable, always**: a job that names an environment that does not exist creates it without a branch rule.
6. In that environment add the **variable** `YANK_APP_CLIENT_ID` (the App's client id).
7. In that environment add the **secret** `YANK_APP_PRIVATE_KEY` (the whole content of the key file), then delete the file.
8. Create the label for the pull requests: `gh label create auto-yank -R Graphrt/graphrt-plugins --description "An automatic malware yank" --color B60205`.
9. Create the label for the alert: `gh label create auto-yank-alert -R Graphrt/graphrt-plugins --description "The automatic yank found something to look at" --color B60205`
   (the shadow run creates it itself when it first raises an alert; "already exists" is fine).
10. Allow auto-merge for the repository (it is on today). Check: `gh api repos/Graphrt/graphrt-plugins --jq .allow_auto_merge` prints `true`.
11. Check that `auto-yank-verify` is still a required check (step 1 above, the same command) and that **the App is not on the bypass list** of the ruleset; keep
    the merge queue and the code owner review as they are. Without the required check the opener opens its pull request and **does not queue it**, and says so in
    the alert.
12. Check that the trial of the merge queue (step 1 above) passed.
13. **Set the variable, last**: `gh variable set MARKETPLACE_AUTOYANK -R Graphrt/graphrt-plugins --body 1` (a repository variable, not one of the environment).
14. Run it once: `gh workflow run marketplace-yank.yml -R Graphrt/graphrt-plugins`. The job **Automatic yank (on)** runs, the job (shadow) is skipped, and with no
    candidate it is green. The first time it opens a pull request, check that `gh pr view <number> --json author --jq .author.login` prints `app/graphrt-plugins-yank`.

**After it is on:**

- **Pause:** `gh variable set MARKETPLACE_AUTOYANK -R Graphrt/graphrt-plugins --body 0`. Nothing new is opened. **A pull request that is already open can still merge:
  close it too.**
- **Cancel one yank:** close its pull request. The same version is not opened again for the same advisory, and every run says so in the alert (red) until you
  either reopen it, or add the suppression to `yank-suppressions.json` in a reviewed pull request.
- **A suppression is for one advisory**: `{"plugin": "<name>", "version": "<version>", "advisory": "MAL-..."}`. A reason with `(+N more)` stands for several, so add
  **one line for each of them**, or the version is yanked again for the next one. The reason names only the first: the ids are in `candidates[].evidence` of the
  artifact `auto-yank-candidates` of the run that found it (kept 14 days), or ask osv.dev for the packages the plugin ships.
- **Un-yank** is always a person: one pull request that removes the line from `marketplace-auto-yanks.json` and adds those suppressions, and changes nothing else.
  No bot removes anything. `auto-yank-verify` accepts it only with:
  - an approval, of the pull request's **current head**, by an **admin** who is not its author. The only admin is `bima-catalystlabs`, so **another account opens
    the pull request** and `bima-catalystlabs` approves it. (A `maintain` role does not count: the API the check reads reports it as `write`.) A new push
    dismisses the approval;
  - **a re-run of the check after the approval**, by hand, because a review does not start it:
    `gh run rerun "$(gh run list -R Graphrt/graphrt-plugins --workflow auto-yank-verify.yml --branch <branch> --limit 1 --json databaseId --jq '.[0].databaseId')" -R Graphrt/graphrt-plugins`.
  A known limit: a version that already has a suppression on `main` (it was un-yanked once, then yanked for another advisory) cannot be un-yanked this way; the
  check refuses the removal. Report it if it happens.
- **A first-party plugin** is never yanked by this path: the alert names it and you decide (a reviewed pull request to `marketplace-state.json`).
- **The alert** is one issue labelled `auto-yank-alert` that mentions you, and a red run. It says when a pull request is over an hour old, when its check failed,
  when it could not be queued, when 25 or more yanks happened in 24 hours, and when the App is configured but gives no token. It is not a pager.

## One App for the two paths, or two?

Two. One App would be one key and one installation to keep, and nothing else. With two: (a) a stolen key reaches one path, each guarded by its own required
check, and revoking one leaves the other working; (b) the limits are counted from the pull requests by the App's author name, so with one App the counts of
the two paths would mix; (c) the paths are decided and switched on at different times. The cost is a second App and its two secrets, made once. Neither App is
a bypass actor of the ruleset of `main`, and after step 0.1 and F1 neither can reach the signing key. **What stays:** a key with Contents and Pull requests write can open a pull request on any path
that CODEOWNERS does not own, the plugin folders included, and merge it once the required checks pass; what is merged there is released. Keep the key only in its
environment, and revoke it at the first doubt.

## The order, in one line

0.1 (done) → F1 (merged), PR 218, 219 and 220 merged → role and environment → `shadow` (version update) → read the summaries → App and the mixed merge queue test → `1`; the yank path
follows after its shadow period, with step 5.
