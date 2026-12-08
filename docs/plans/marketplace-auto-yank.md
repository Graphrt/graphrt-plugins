# Plan: automatic yank of a published plugin found to be malware

Status: stage 1, a plan for the owner to read before any code (2026-12-08). Nothing in it is built, deployed or changed in AWS, in the
release path or in signing. It implements P4 of [marketplace-publish-security.md](marketplace-publish-security.md) (sections 6.1, 6.2,
8.3, 13) under the owner's decision 3 (14.1): a plugin found to be malware after it was published is yanked at once, with nobody to wait
for, and Desktop disables it on its own, for malware only.

Read with [marketplace-service.md](marketplace-service.md) (the head, yanks), [../scan-record-compare.md](../scan-record-compare.md) and the
marketplace's `docs/scan.md`. Everything about code below was read in Graphrt/graphrt-plugins (main, 502f52b), Graphrt/graphrt-marketplace
(main, 0.6.1), Graphrt/graphrt (main, 425dbe1) and Graphrt/graphrt-builder-desktop (main, 054f7d5). What I could not check is marked
"not verified".

## Summary for the owner

**What happens.** A signal that is almost never wrong (an OSV `MAL-*` advisory for a package a published plugin ships, a ClamAV
signature, a malware YARA rule) turns up for a published version. The marketplace writes a **yank request** (write-once, audited). A
workflow in this repo, which holds no signing key, **checks the request again on its own** (its own OSV query and its own ClamAV
database), and if the request stands opens a pull request that adds one line to `marketplace-state.json`. A guard check accepts that
pull request only if it adds `security:malware:` yanks and nothing else, the merge queue merges it, and the release workflow that
already exists re-signs the head. Clients see a yank whose reason starts with `security:malware:` and Desktop disables the installed copy.

**Who decides, who does.** The marketplace decides that something looks like malware and asks (it can write nothing but the request). The
workflow checks and asks the repo to change (it can write nothing in AWS and holds no key). Only the existing release job signs. Nobody
can yank by writing one object: it takes a request, an independent confirmation, a guard check and a merge, and each can say no.

**How long.** Detection within the 12 hours of the feeds function (sooner when a feed changes: a rescan starts at once), then about
25 to 40 minutes from request to a signed head (workflow tick 10 minutes, pull request checks about 5, merge queue, release run). Desktop
learns of it the next time it loads the head. Today it does that when the catalog is opened, not in the background: a PR for Desktop fixes that.

**What protects against a wrong yank.**

- Only objective signals (a list below). Review findings and code heuristics never yank; they go to a person, as before.
- Two sources must agree: the marketplace's finding and the workflow's own re-check from other sources. A poisoned or wrong feed on one
  side is not enough.
- A **hold of 60 minutes** for a signal that stands alone (ClamAV or YARA with no second source), so that the owner has time to cancel.
- **Limits**: at most 3 yanks per run and 10 per day; if one signature or advisory hits three plugins at once, that is a feed incident, and
  everything stops and the owner is alarmed, nobody is yanked.
- **Cancel in minutes**: one manual workflow (`marketplace-unyank`) opens and queues the pull request that removes the line and adds a
  suppression, so the next rescan does not yank it again. A pause switch (`MARKETPLACE_AUTOYANK`) stops the path without a merge.
- First-party plugins (the ones this repo builds): OSV `MAL-*` on a locked dependency yanks (a compromised dependency of our own release is
  a real incident); a ClamAV or YARA hit on first-party code does **not** yank, it alarms the owner (we build those from reviewed source,
  so a hit is far more likely to be wrong). **This is a decision for you (D-P4-1).**

**What changes in AWS**: three narrow additions (a scanner prefix, a decider prefix, a read-only OIDC role for the workflow), listed in
section 6. **What does not change**: signing, `release.yml`, the key, `catalog-release`, the scanner's isolation.

**Decisions for you**: D-P4-1 (first party), D-P4-2 (hold of 60 minutes for a signal that stands alone), D-P4-3 (limits 3 per run, 10 per day),
D-P4-4 (YARA rules may yank only the ones a person marked `auto_yank`). Recommendations are in section 8.

## 1. Signals after publication

### What exists today (checked)

- The marketplace scans an **upload** once, at submission (`publish/scans/<sha256>.json`). There is **no rescan** of published versions
  (marketplace `docs/scan.md`: "Not in this PR: ... rescans and auto yank"). The scanner already has the pieces: ClamAV 1.4 with
  `--detect-pua=no`, `yara-x` with `rules/plugin-malware.yar` (rules carry `class = block|review`), an OSV npm index built by the feeds
  function every 12 hours (floors, canaries, refusal to shrink by more than 20 percent, versioned keys), and `scan-feeds/manifest.json`
  that names the files the scanner trusts.
- Published third-party tarballs (the canonical repack, with `node_modules`) are mirrored at `blobs/tarballs/<name>-<version>.tar.gz`,
  written once, never changed, and the scanner's role may read that prefix. Uploads are kept at `publish/uploads/` and nothing deletes them.
- **Official (first-party) tarballs are not in the marketplace bucket**: their statements point at GitHub release assets (not verified in the
  bucket; the mirror is written for submissions only). The scanner has no egress, so first-party rescans cannot happen there. They run in
  GitHub Actions (section 2.5), where `graphrt plugin check` and the lockfile scan are planned anyway (design section 9).

### The signals that may yank (all three must be objective and reproducible)

| # | Signal | Why it is high confidence | Needs |
|---|--------|---------------------------|-------|
| S1 | **OSV `MAL-*` advisory** for a `name@version` that the published tarball ships: the installed `node_modules` tree is read (name and version of each `package.json`), not only the lockfile, because what ships is what counts | The malicious-package set of OSV is curated (OpenSSF and registry takedowns); a match is "this exact package version was reported as malware". The scanner already matches it offline with a canary and floors | The OSV index the feeds function built |
| S2 | **ClamAV signature**: any `FOUND` that is not `Heuristics.*`, `PUA.*`, `*.Test.*` (EICAR is for tests) or `Legacy.*` | A signature is a reviewed pattern; the filtered families are the noisy ones. ClamAV has been wrong on JavaScript before, so S2 alone gets the hold (below) | ClamAV databases of the feeds function |
| S3 | **YARA rule of ours marked `auto_yank = true`** in `rules/plugin-malware.yar` (a new meta key; today `class = block` rejects a submission, which is a lower bar than a yank). A rule gets the key only by a pull request that shows it has no hit in the 174 first-party plugins and in the test corpus, and a second reviewer | Our own narrow rules (stealers reading browser stores, `eval` of a downloaded payload), written and tested by us | The rules in the scanner image |

**What may never yank** (goes to a person, as the design says): findings of class `review`, `info`; any code heuristic (`code.*`,
obfuscation, new domain, new program); `deps.vuln_*` (almost every package has an advisory); `deps.typosquat`; `archive.*`;
a YARA rule without `auto_yank`; ClamAV `Heuristics.*`, `PUA.*`; a feed that is stale or failed. A rescan that is incomplete says nothing.

### What else triggers a rescan (the "when", not a new signal)

1. **A feed changes**: the feeds function, after it stores a new ClamAV or OSV file and updates the manifest, sends one rescan job
   (`{kind: "rescan", feeds: <manifest fingerprint>}`) instead of waiting for the weekly one. Rescans of a version are written once per
   `(tarball sha256, feed fingerprint)`, so the same feed never scans the same bytes twice.
2. **Weekly full rescan** (design 6.1), to catch a rule change.
3. **A new rule** in the scanner image (a new scanner version is a new fingerprint).
4. Not a trigger but an input: a **report from outside** (a user, a publisher, security mail). It goes to a person, who yanks by hand with
   the same `security:malware:` reason (section 4); the path below is for what the system finds, not for every yank.

The size of a rescan: third-party versions only (hundreds at the design's volume), within the free tier of Lambda as in design section 11.
Cost: nothing new beyond what section 11 already counts; a feed change is at most two rescans a day.

## 2. Who decides and who executes

```text
feeds (internet, no upload access)  --new feed-->  rescan job (SQS)
scanner (VPC, no egress)            reads blobs/tarballs/*  -->  writes publish/rescans/<tarball sha>/<feed fingerprint>.json   (write once)
decider (the reconcile function)    reads rescans, applies the policy of section 3
                                    -->  writes publish/yank-requests/<id>.json   (write once)  +  audit event  +  alarm
marketplace-yank.yml (GitHub, OIDC read-only role, no key)
                                    reads requests, VERIFIES them again, rate limits, opens a pull request (GitHub App)
bot-diff-guard + ci-ok + merge queue   merge only a pull request that adds `security:malware:` yanks and nothing else
release.yml (existing, job Publish, environment catalog-release)   re-signs the head: the state-only merge path, unchanged
```

### 2.1 The scanner decides nothing

It writes what it found (a rescan record, the same shape as a scan record, write once under a new prefix). It has no queue to the
decider, no GitHub, no catalog. A scanner that is taken over can write false findings, which is why a finding alone never yanks (2.3).

### 2.2 The decider (in the reconcile function) decides that a request is made

Reasons to put it in the existing reconcile function and not in a new one: its role already reads scans, appends to the audit bucket and
writes submissions, so the new rights are one prefix to write. It applies the policy of section 3 (signal class, hold, breakers, suppressions)
and writes `publish/yank-requests/<id>.json`:

```json
{"schema": "graphrt.yank-request/1", "id": "...", "requested_at": "...", "plugin": "acme-crm", "version": "1.2.0",
 "published_sha256": "<tarball at blobs/tarballs>", "upload_sha256": "<registry tarball_sha256>",
 "signals": [{"class": "osv-mal", "id": "MAL-2026-1234", "package": "left-padd@1.0.1", "feed": "..."},
             {"class": "clamav", "id": "Js.Trojan.Agent-1", "file": "node_modules/x/index.js"}],
 "hold_until": "2026-12-09T03:00:00Z", "rescan": "publish/rescans/<sha256>/<fingerprint>.json", "reason": "security:malware: ..."}
```

The request is write-once (`If-None-Match: *`) in a prefix only the decider may write (bucket policy, like `ScanRecordsOnlyScanner`), and
an audit event `yank.requested` goes to the Object-Lock bucket. The request carries the text of the reason; the workflow rebuilds the reason
itself and refuses a request whose text it would not have written (2.3).

### 2.3 The workflow verifies, then asks the repository to change

`.github/workflows/marketplace-yank.yml`, every 10 minutes and by hand; a role that can **read** `publish/yank-requests/*`,
`publish/rescans/*`, `blobs/tarballs/*` and `publish/mirrors/*` and write nothing; a GitHub App token for the pull request (the one the
review queue already uses; contents and pull requests). No `catalog-release` environment, no secret of the key. For each request that has no
yank in `marketplace-state.json` yet and no open pull request:

1. **Shape and bounds**: schema, ids, `plugin`/`version` look like names and versions, reason text rebuilt from the signals by this repo's
   own code (never the request's text; its text is only compared).
2. **Is it published and is it that file**: the entry of `main` in `community-plugins.json` and the mirror notes name this version and
   `upload_sha256` (exactly once, as the review queue already proves), the blob's sha256 equals `published_sha256`, the version is not
   yanked and not suppressed (`yank-suppressions.json`).
3. **Independent confirmation, from sources the scanner did not use**: for S1, `POST https://api.osv.dev/v1/query` for each package of the
   request must return a `MAL-*` id (a poisoned or wrong offline index does not agree with the live service); for S2, ClamAV installed on the
   runner with its own `freshclam` scans the blob and must report a signature of the same family; S3 cannot be reproduced on the runner (the
   rules live in the marketplace repo), so a YARA-only request is a "stands alone" request (hold) and is never confirmed by this step.
   A request that is not confirmed is not executed: it stays, an alarm says "unconfirmed" and a person looks.
4. **The hold** (section 3): a request with only one source class, or only S2/S3, waits until `hold_until`; any time before that a person
   can cancel (section 5). Confirmed S1, and any two classes that agree, have no hold.
5. **Limits** (section 3): counted from the repository itself (merged and open `auto-yank` pull requests in the last 24 hours), so they hold
   even if the marketplace is wrong.
6. **The change**: one pull request per request (or one for the requests of one tick), branch `auto-yank/<plugin>-<version>`, label
   `auto-yank`, which adds `plugins.<name>.yanked["<version>"] = "security:malware: ..."` to `marketplace-state.json` and nothing else, and
   puts the evidence (signal ids, the rescan record key, the confirmation) in the body, with every value from the request inside code spans
   (the same rule as the review reports). The pull request is queued (the owner approved the App's right to do that, 14.1 decision 2).

`bot-diff-guard` is a new required check (design 6.2, 8.3): for a pull request with the label `auto-yank` it fails unless the diff of
`marketplace-state.json` only **adds** `yanked` entries whose reason matches `^security:malware: ` and whose version the head pins
and is not already yanked, and no other file changes. It is the same check that stops a bot pull request from un-yanking anything.

### 2.4 Signing: nothing changes

The merge touches `marketplace-state.json`, which already triggers `release.yml`: the state-changed path rebuilds the static catalog (the
yanked version is left out of `index.json`/`index-v2.json`) and re-signs the head in the `Publish` job of `catalog-release`. P4 does not
edit `release.yml`, the key, or the environment. One failure mode matters: `applyMarketplaceState` **throws** when the state names a
version the head does not pin, which would stop *every* head re-sign. Step 2.3.2 and `bot-diff-guard` both check that the version is pinned,
and the release job's failure already notifies the owner.

### 2.5 First-party plugins

The same workflow has a second job, nightly: for each published first-party version in the head, download the release asset (GitHub, with
egress), check it against the statement's sha256, and run S1 (osv.dev with the packages of its installed tree) and, for the weekly run,
`clamscan` with a fresh database. S1 produces the same request path (confirmed by the live query itself). S2/S3 findings on first-party
code are a **message to the owner**, not a yank (D-P4-1). A yank of an official version also removes it from the static catalog that old
clients read (`withholdYankedFromStaticCatalog`), so the breaker for first-party is 1 per day, not 10.

## 3. Wrong yanks and abuse

| Risk | Defence |
|------|---------|
| ClamAV or YARA false positive (a feed or a rule that is wrong) | S2/S3 alone wait 60 minutes (D-P4-2), the owner is alarmed the moment the request exists, and the pause and the cancel are one click (section 5). The noisy ClamAV families are never a signal. A rule gets `auto_yank` only after it has no hit in the first-party corpus |
| A feed poisoned (the OSV dump or a ClamAV database) | The scanner's own defences stay (canary, floors, no shrinking, versioned keys); on top, the workflow confirms S1 against the live osv.dev and S2 against the runner's own database, so the poison would have to be in both. A request that is not confirmed does nothing |
| The scanner or the decider is taken over and writes requests | They can only write requests, and a request is only a request: shape, publication, sha256, confirmation, limits and the guard are checked in this repo by code the owner reviews. The worst case is the limits: at most 10 yanks a day, each cancellable |
| A flood of requests (a feed with a bad signature that matches many plugins) | **Per run: at most 3** pull requests; **per day: at most 10** (first-party: 1). **Mass-hit breaker**: if one signal id (a signature, an advisory) is on 3 or more plugins in one tick, none of them is executed, the path **pauses itself** (the workflow sets the run red and the decider stops writing requests for that signal) and the owner is alarmed: three plugins hit by one signature is a feed incident far more often than three malware plugins |
| A publisher or attacker making a good plugin look bad | A published version is an immutable blob; a request has to be about that exact blob. A new malicious dependency needs a new version (a new review). OSV `MAL-*` reports about a package a publisher does not control are exactly the signal. Suppressions are only added by the owner's pull request |
| Re-yanking after a cancel | The cancel adds the plugin, version and signal id to `yank-suppressions.json` (reviewed file, owner as code owner). A suppression names the signal, so a new, different signal can still yank |
| A yank loop or an un-yank by the bot | `bot-diff-guard`: add only, only `security:malware:`. Un-yank is a person, always |
| The head cannot be re-signed because the state is wrong | Section 2.4: pinned-version checks twice, and the release job's own failure notification |
| Alarms that nobody sees | The decider writes metrics; alarms use the **existing** SNS topic of github-deploy-roles (`graphrt-marketplace-alarm-topic-arn`, which the review of the scan PR made a requirement of every alarm). Alarm names: `yank-requested` (every request, the owner sees it before the hold ends), `yank-unconfirmed`, `yank-limit-reached`, `yank-breaker-tripped`, `yank-stale-request` (a request older than 24 hours with no pull request). The workflow's own failures turn the run red, which emails the repository watchers. The topic's email subscription must be confirmed by a person (already noted in the scan docs) |
| Publisher not told | The yank reason is public in the signed head and on the plugin page. The decider also writes a note to the plugin's latest submission record (status unchanged), which `graphrt plugin publish --status` shows. The email of a publisher is **not verified to exist** (design 7.3 item 6); no mail is promised |

## 4. How a client knows the yank is malware

The signed head carries `yanked: {version: reason}`, a string of 1 to 500 characters and one line (`findStateShapeProblems`,
`graphrt-plugin` `yanked: BTreeMap<String, String>`, Desktop `installed_version_yanked: Option<String>`). There is no class field and
adding one would change the signed head format that old clients read. So the **class is a prefix of the reason**, and the format is
fixed:

```text
security:malware: <signal ids>; <one sentence>          the only class that disables an installed copy
security:other: <text>                                  shown prominently, never disables
(anything else)                                         an ordinary yank, as today
```

- **Writers.** `findStateShapeProblems` (this repo, section 7) rejects a reason that starts with `security:` and is not one of the two
  forms, so a typo cannot become a malware yank or hide one. A person may write `security:malware:` by hand (a report from outside);
  that is a pull request by a maintainer, like any change to the file.
- **Readers.** One function in `graphrt-plugin` (`yank_class(reason) -> Malware | Other | Ordinary`, exact prefix match) is the only place
  that reads the prefix; the CLI and Desktop call it. Because it is a prefix of a **signed** string, a mirror or a server cannot add or remove
  it; only the signature holder can (the existing trust model).
- **What Desktop does** (not built today: Desktop only shows a "withdrawn" badge for an installed yanked version and never disables it; there
  is no enable or disable switch for plugins at all; verified in the code, no `enabled` state in `src-tauri/src/plugins/mod.rs`):
  when a verified, unexpired head shows the installed version with `security:malware:`, it disables that plugin, tells the user why and
  offers to remove it; **enabling it again needs an explicit confirmation with the reason in front of the user**. A yank of another
  class changes nothing but the warning.
- **What the runtime does.** `discover()` in `graphrt-plugin` skips a plugin directory that has a marker file (`.graphrt-disabled`, JSON
  with the reason, the time and the head's `seq`) and says so in its log. The marker is how Desktop disables without deleting, and how
  `graphrt plugin` can do the same on a server.
- **When it happens.** Desktop reads the head when the catalog is opened, not in the background. The Desktop PR adds a refresh at start
  and every 6 hours while it runs. A machine that is offline, or whose head is expired, keeps what it had: this is a tripwire for machines
  that reach the service, not a remote kill (Studio's agents are not in scope; Studio runs first-party plugins by default).

## 5. Cancelling a wrong yank, and pausing

- **Cancel before it is signed**: close the `auto-yank` pull request, or cancel during the hold (a `cancel` label on the pull request, which
  the workflow honors, and the request stays in the audit).
- **Un-yank after it is signed**: a workflow `marketplace-unyank.yml` (`workflow_dispatch`, plugin and version, only for the owner through an
  environment with a required reviewer that holds **no** secret) opens the pull request that removes the line **and** adds the suppression, and
  queues it. The same path as the yank: about 25 to 40 minutes to a re-signed head. A person can also do it by hand with an ordinary pull request.
- **Pause**: the repository variable `MARKETPLACE_AUTOYANK` (`0`, absent: the workflow only verifies and prints, opens nothing) and a marketplace
  parameter that stops the decider writing requests. The mass-hit breaker uses the same switch.
- **Faster than 25 minutes** (not planned, mentioned so it is a choice): a signed "tombstone" fast path that skips the pull request would give
  a head in about 10 minutes, but it needs a second writer of the state, which is exactly what the review path avoids. Not recommended.

## 6. What changes in AWS and GitHub

| Where | Change | Who applies it |
|-------|--------|----------------|
| marketplace bucket policy (`template.yaml`) | `publish/rescans/*` written only by the scanner role (write once); `publish/yank-requests/*` written only by the reconcile role (write once); nobody may delete or overwrite either | Marketplace PR, deploy as today |
| `graphrt-marketplace-scanner` role | + `PutObject` on `publish/rescans/*` with `If-None-Match`; read of `blobs/tarballs/*` already in the design (5.2); nothing else | landing-page PR (github-deploy-roles) |
| `graphrt-marketplace-reconcile` role | + read `publish/rescans/*`; + write-once `publish/yank-requests/*`; audit append already there | landing-page PR |
| New role for the workflow (`gha-yank-graphrt-plugins`) | **read only**: `publish/yank-requests/*`, `publish/rescans/*`, `blobs/tarballs/*`, `publish/mirrors/*`. Trust: GitHub OIDC from this repository, `refs/heads/main`, and the workflow file `marketplace-yank.yml` (a `job_workflow_ref` condition), **not** the `catalog-release` environment, so it cannot be reached from the job that holds the key and the key cannot be reached from it | landing-page PR, applied once by hand like L1 |
| EventBridge | one weekly rule for the full rescan; the feed-change rescan is sent by the feeds function (it gets `sqs:SendMessage` on the rescan queue only; it still sees no upload) | Marketplace PR + landing-page PR |
| Alarms | five alarms (section 3) on the existing SNS topic | Marketplace PR |
| GitHub | label `auto-yank`; required check `bot-diff-guard`; the App may enable the merge queue for `auto-yank` pull requests (14.1 decision 2, owner-approved); code owners for `marketplace-state.json`, `yank-suppressions.json`, `marketplace-yank.yml` | Owner, with P4b |
| Not changed | `release.yml`, the signing key, `catalog-release`, the scanner's VPC and DNS firewall, the API role | |

## 7. The pull requests, in order

Small, one repo each, each mergeable on its own and off by default until the last.

| # | Repo | PR | Depends on |
|---|------|----|------------|
| **P4a** | graphrt-plugins | `feat(state): security yank reasons and the auto-yank guard`: the grammar of `security:` reasons in `findStateShapeProblems`, `bot-diff-guard`, `yank-suppressions.json`, `marketplace-unyank.yml` (works for human yanks too), docs | none |
| **L3** | graphrt-landing-page | `feat(ci): roles for rescan and the yank workflow` (section 6) | none |
| **M7** | graphrt-marketplace | `feat(rescan): rescan of published tarballs when a feed changes and weekly` (scanner rescan profile, rescan records, template, feeds sends the job). Writes records only; nothing else reads them yet | L3 |
| **M8** | graphrt-marketplace | `feat(yank): decider, yank requests, audit, alarms, breakers`; a `drill` mode (section 8); shadow only | M7 |
| **P4b** | graphrt-plugins | `feat(yank): marketplace-yank.yml`: verify, confirm, limits, pull request; first-party job; **dry-run only** (variable absent) | P4a, M8 |
| G7 | graphrt | `feat(plugin): yank_class(reason)`, parse and tests | none (can go first) |
| G8 | graphrt | `feat(plugin): discover() skips a directory with a .graphrt-disabled marker` | G7 |
| G9 | graphrt | `feat(cli): plugin list/update show a malware yank prominently; plugin quarantine <name>` | G7, G8 |
| D1 | graphrt-builder-desktop | `feat(plugins): disable an installed plugin whose version is yanked as malware`; banner, remove, confirmed re-enable | G7, G8 |
| D2 | graphrt-builder-desktop | `feat(plugins): refresh the marketplace head at start and every 6 hours` | none |

Rollout: M7, M8 and P4b run in **shadow** for 2 to 4 weeks (requests are written and verified, nothing is opened), as the scan did, and the
log is compared with what a person would have decided; then `MARKETPLACE_AUTOYANK=1`. The clients (G, D) can ship before or after; until
they do, an auto yank still withdraws the version for new installs and updates (the existing yank behaviour) and shows the warning.

## 8. Proving it without yanking a real plugin

- **Marketplace (M7, M8)**: unit tests with fixtures built at test time: a tarball with the EICAR string (split in two literals and joined
  in the test, as design 12.1 says), an OSV index fixture with a `MAL-*` for a package name in a fixture lockfile, a ClamAV-noise signature
  (`Heuristics.*`) that must **not** produce a request, a `review` finding that must not, a rescan that is incomplete, the same feed twice
  (one record), the mass-hit breaker, the daily limit, the suppression, the hold. The decider is a pure function over records, so these run
  with no AWS.
- **The workflow (P4b)**: tests with a fake `gh`, a fake osv.dev and a fake `clamscan`, a directory standing in for the bucket
  (`createDirectoryStore`, as the review queue's tests do), and a fixture `marketplace-state.json`/head: every refusal (not published, wrong
  sha256, unconfirmed, suppressed, limit, paused, request text that does not match the rebuilt reason, a diff that is more than one line)
  and the one acceptance; a test that the produced diff passes `bot-diff-guard` and that a hand-made diff that adds a channel pin or removes a yank
  fails it. `applyMarketplaceState` is run on the result to prove the head still builds.
- **Live, with no real plugin**: a **drill**. The decider can write a request for a fake plugin `zz-drill` under `publish/yank-drills/` (a
  different prefix, so the real path never reads it); the workflow, started by hand with `drill=true`, runs the full verification against
  fixtures of a fake head and prints the pull request it would open, and checks that the limits and the pause work. It never opens a pull request
  and never touches `marketplace-state.json` of the repo. Lesson from the scan's live tests: test records written under real prefixes with
  invalid ids made the review queue red until someone removed them, so drills use their own prefix and are never listed by the queue.
- **Clients**: tests with a head signed by a **test key** that contains a `security:malware:` yank for a fake plugin installed into a temp
  directory (G7, G8, D1); the signature verification is the production code with the test key injected.
- **Before the switch**: one end-to-end rehearsal on a throwaway plugin that is published by a test publisher to the real marketplace as an
  ordinary submission, **yanked by hand** with a `security:malware:` reason through the unyank/yank pull request path, and un-yanked, with the owner
  watching: it exercises the release re-sign and the clients on the real service with a plugin nobody has installed. (This does publish a test
  plugin; it is a decision for the owner, not part of the plan above.)

## 9. Decisions and what I did not verify

| # | Decision | Recommendation |
|---|----------|----------------|
| D-P4-1 | First-party plugins: auto yank on S1 (OSV `MAL-*` of a locked dependency) yes; on S2/S3 (ClamAV, YARA) no, alarm only | Yes to both. It follows your 14.1 decision for what is certain, and keeps our own signed releases from being withdrawn by a signature that is likely wrong |
| D-P4-2 | A signal that stands alone (ClamAV or YARA with no second source) waits 60 minutes before the pull request | Yes. S1 and agreeing classes do not wait |
| D-P4-3 | Limits: 3 per run, 10 per day, 1 per day for first-party; 3 plugins on one signal pauses everything | Yes; the numbers are settable in the workflow and tuned in shadow |
| D-P4-4 | A YARA rule yanks only if a person gave it `auto_yank = true` | Yes. Until then YARA is a message to a person |
| D-P4-5 | Yank reason class is a prefix of the signed string (`security:malware:`), not a new field of the head | Yes: no head format change for old clients |

Not verified: whether the first-party tarballs are also mirrored in the bucket (I found them only as GitHub release assets); that osv.dev is
reachable from the runners with no key (public API, no key in the plan); the exact retention of the Object-Lock audit bucket for requests
(the scan docs say one year); whether the merge queue can be enabled by the App for a label (the owner approved the right; the setting itself I
cannot read); the email of a publisher; how many machines run Desktop in the background and so how soon a head reaches them. Desktop's code
was read for yanks and the plugin state only (no `enabled` switch found); the plan for D1 assumes the marker file is the smallest way to disable.
