# Release job separation: plugin code never runs where the signing key is

Status: implemented in the pull request that adds this file. It touches `.github/workflows/release.yml`, so it waits for the owner's approval.

## The problem

Until now `release.yml` had one job, `publish`, in the `catalog-release` environment, with `id-token: write`, `contents: write` and the secret
`GRAPHRT_CATALOG_SIGNING_KEY` available to it. In that same job, code from the plugin folders ran. Plugin folders are not code-owned (a plugin
change only needs a normal review), so anyone who can get a plugin change merged could run code next to the signing key, the
OIDC token for the bucket (`gha-publish-graphrt-plugins`) and a write token for the repository.

Being the same job is what matters, not whether a step names the secret in its `env:`:

- The OIDC request variables (`ACTIONS_ID_TOKEN_REQUEST_URL`/`_TOKEN`) exist in every step of a job that has `id-token: write`; any code can ask for a token.
- `actions/checkout` left the job's `GITHUB_TOKEN` (`contents: write`) in `.git/config` for every later step.
- `aws-actions/configure-aws-credentials` exports the AWS keys to every later step.
- The environment of a child process can be isolated (`buildIsolatedEnvironment`), but a process of the same user can read `/proc/<parent>/environ`, so isolating the child does not protect a secret in the parent's environment.

## Steps of the old `publish` job that ran plugin code while credentials were present

All in the single job `publish` of the old `release.yml` (credentials present: the job's `GITHUB_TOKEN` with `contents: write` in `.git/config`, the OIDC
request token; after `Marketplace credentials` also the AWS keys; the signing key in the `Publish` step's environment):

| Old step | Plugin code it ran | Credentials in reach |
|---|---|---|
| `Install plugin dependencies` (`scripts/install-plugin-dependencies.sh`) | `npm ci` **with install scripts** in every plugin folder that has dependencies: lifecycle scripts of every dependency in every plugin lockfile | write token in `.git/config`, OIDC request token |
| `Check generated files` (`npm run check:release`) | the checks that read ready-made agent workflows with the plugin's own `yaml` from the plugin's `node_modules` | same |
| `Test release tooling` (`node --test scripts/test/*.test.mjs`) | the repository tests, including the agent tests that load plugin files and the plugins' `node_modules` | same |
| `Publish` (`node scripts/publish-plugins.mjs`) | `runTestSuite` on every plugin: `node --test test/*.test.mjs` inside each plugin folder (the plugin's own test code); then packing (`npm ci --ignore-scripts`: no install scripts, but a package manager run in the keyholder) | everything above, the AWS keys, **and `GRAPHRT_CATALOG_SIGNING_KEY` in the parent process's environment** |

`Publish to the marketplace`, `Check the marketplace API`, `Re-sign the marketplace head` and `Build the plugin search index` only read the files the earlier step wrote; they run no plugin code.

## The change

Four jobs. Only the last one has credentials.

```
plan ──> verify ──> build ──> publish
 (read)   (read)     (read)    (environment catalog-release, OIDC, signing key)
```

- **`plan`** (no secret, no OIDC, `contents: read`): the decision that was inline in the old `Publish` step: what the event releases (`release`, `skills`, `refresh`, `nothing`), which plugins, whether `marketplace-state.json` changed. It only runs `find-unreleased.mjs`, `read-manifest-version.mjs`, `read-skill-version.mjs` (they read versions as data) and `git diff`.
- **`verify`** (no secret, no OIDC, no environment, `contents: read`, no token kept in `.git`): `install-plugin-dependencies.sh` (with scripts), `check:release`, the release tooling tests, and `publish-plugins.mjs --test-only`, which runs each plugin's tests and writes `tested.json` (the names that passed, the ones held back and why). This is where the plugin code runs.
- **`build`** (same restrictions, **a fresh runner**: nothing `verify` installed or ran is there): `publish-plugins.mjs --pack-only --tested tested.json` reads `tested.json` as data (the schema, this commit, and only names that are plugins of this repository), packs the plugins that passed (`npm ci --omit=dev --ignore-scripts` of a staging copy), runs the tarball checks, writes `packed.json` (every tarball with its sha256 and size) and gives the job an output: the sha256 of `packed.json` itself. The tarballs and `packed.json` are uploaded as the artifact `plugin-packed`.
- **`publish`** (environment `catalog-release`, OIDC, `contents: write`): checks out the repository (no token kept in `.git`), downloads `plugin-packed` into `dist/` and runs `publish-plugins.mjs --from-packed dist --packed-sha256 <output of build>`. That does not test, does not pack, does not install:
  1. the sha256 of `packed.json` must be the one `build` passed as a job output (the artifact is not trusted for its own digest),
  2. `packed.json` must be for this commit and name only plugins of this repository,
  3. every path in it must stay inside `dist/`,
  4. every tarball's sha256 and size are recomputed from the bytes and must match,
  5. the top-level tarball of each plugin must be one of its artifacts.
  Then the existing release, catalog, signing and marketplace steps run as before.

`publish-plugins.mjs` with no new flag still does all of it in one process (local use and the existing dry runs).

`publish` needs `plan`, `verify` and `build`, and its `if:` is explicit per mode (`scripts/test/release-job-separation.test.mjs` evaluates it for every combination):

| mode | `plan` | `verify` | `build` | `publish` |
|---|---|---|---|---|
| `release` | success | success | success | runs |
| `release` | success | anything else (failure, skipped, cancelled) | anything | does not run |
| `release` | success | success | anything else | does not run |
| `skills` (skill tag), `refresh` (weekly) | success | skipped | skipped | runs (nothing to test or pack) |
| `skills`, `refresh` | success | not skipped | not skipped | does not run |
| `nothing`, unknown | any | any | any | does not run |

A skipped `build` after a failed `verify` therefore never lets `publish` (environment, OIDC, key) start.

The digest handed to `publish` is the sha256 of `dist/packed.json` computed by `sha256sum` in the `build` job, never parsed from the script's output. The step fails when it is empty or not 64 hex characters, and when it differs from the one the script reports. The stdout of `publish-plugins.mjs --pack-only` goes to a file; `npm ci` output is sent to stderr (npm prints `added N packages` to stdout even with `--loglevel=error`).

### What a plugin can still reach

- In `verify`: a read-only `GITHUB_TOKEN` (`contents: read`, no token in `.git`). The same token can read this repository, which is public. `GH_TOKEN` is set in the `Test the plugins` step, because the graphrt-version hold reads the newest graphrt release.
- In `build`: same, plus the tarball checks (`verifyTarball`) which parse the tarball and, only when `GRAPHRT_BIN` is set (it is not in this workflow), start the graphrt binary in an isolated environment.
- Whatever `verify` or `build` produce is data to `publish`: `tested.json` (only names that are known plugins are used) and tarballs whose digest comes from the job output. A plugin whose tests are compromised can fail or pass its own tests and can ship its own tarball: that is what a plugin release is. It cannot reach the key.

## Gaps this pull request does not close

- **Community plugins are still processed in `publish`** (`collectCommunityPlugins` in `publish-plugins.mjs`: it downloads, repacks with `npm ci --ignore-scripts` and runs `verifyTarball` on third-party tarballs). No install script and no plugin test is run there, but a package manager and a tarball parser still run in the keyholder on untrusted data. Moving it needs a second artifact (`packed-community.json`) and is the next step; it is smaller than this change but the community path also has the submissions workflow in front of it.
- **`manifest`, `readmeText` and `settingsText` in `packed.json` are data the build job wrote.** `publish` checks the tarball bytes against their sha256 but does not re-derive the manifest from the tarball. They are plugin-supplied either way; a later change can read them from the tarball in `publish`.
- **The plugin folders, their lockfiles and `scripts/install-plugin-dependencies.sh`'s inputs are still not code-owned.** After this change that is not a path to the key (no plugin code runs in a job that has it), but a malicious plugin change can still make the `verify`/`build` jobs misbehave (for example fail them: the release stops, nothing is signed). Code owners for `/.github/workflows/` and `/scripts/` (PR 205) are what protect `publish`, and now they protect all of it.
- **The job-level split is only as good as the ruleset and the environment.** `catalog-release` must keep restricting the branches and tags that deploy, and `release.yml` must stay code-owned.
- A `workflow_dispatch` run from a tag or branch other than `main` is stopped by the environment rule before `publish`; `verify` and `build` do run there (they have nothing to steal), so a manual dispatch from a branch now tests and packs and then waits at the environment. That is the intended behavior.

## Rollback and re-runs

- **Rollback:** `git revert` of this pull request restores the single job. A release is idempotent (existing releases are never modified and a half-created one resumes with the missing assets), so a failed run can be run again with `workflow_dispatch` on `main` after the revert or the fix.
- **Re-run:** use "Re-run failed jobs": the outputs of `build` and the artifact are reused. "Re-run all jobs" fails at the upload of `plugin-packed` because that name already exists for the run.
- **First release after this change:** pick a small plugin with npm dependencies so the packing step is exercised, and check that `packed_sha256` is filled in the `build` log.
- **Tags:** `catalog-release` accepts the tag pattern `*-v*` and only a branch ruleset exists. Anyone with write access can create a tag such as `x-v1` on any commit and run that commit's workflow in the environment. That is the case before and after this change; a tag ruleset for `*-v*` and a narrower environment tag pattern close it. It is an owner step, not part of this pull request.
- `plan.plugins` comes from the free `workflow_dispatch` input and is written to the job output unsanitized (a newline can add another output); only someone who can already dispatch can do that.
- A skill tag or the weekly run no longer runs `check:release` and the release tooling tests (only `mode=release` runs `verify`); `--skills-only` checks the skills itself.

## Owner steps

None for the change to work. After merging, check once that the first release run shows four jobs, `verify` and `build` without an environment, and that the `publish` job's log has no `npm ci`.

## Tests

- `scripts/test/release-split.test.mjs`: `packed.json` and `tested.json` round trips; a tampered tarball, a swapped `packed.json`, a missing or malformed expected digest, a wrong commit, an unknown plugin, a path out of the directory; a fuzz changing one byte anywhere in `packed.json` or a tarball.
- `scripts/test/release-job-separation.test.mjs`: the workflow shape: four jobs in a chain; only `publish` has an environment, OIDC, a write permission, AWS credentials or the signing key; no job but `publish` keeps a token in `.git`; `publish` runs no `npm`, no `node --test`, no `check:release`, no `--test-only` or `--pack-only`, and takes its digest from the `build` output.
- `scripts/test/ci-workflow.test.mjs`: the existing release workflow tests, moved to the `plan` and `publish` jobs.
