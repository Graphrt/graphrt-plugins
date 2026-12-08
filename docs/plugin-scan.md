# Scanning the official plugins

CI job **Plugin scan** (`.github/workflows/ci.yml`, part of `ci-ok`) runs `graphrt plugin check --profile first-party` over every
plugin of this repository and compares each with its entry in [`plugin-capabilities.json`](../plugin-capabilities.json). It is the
first-party half of `docs/plans/marketplace-publish-security.md` (section 9): the same rule engine that scans marketplace
submissions, so a change that makes an official plugin do more is seen in a pull request and not after a release.

It fails when:

- a plugin has a **block** finding (malware, a secret, a binary, a download that is run, an archive that escapes its folder, and the
  other codes of the engine). The log names the file, the line and the rule;
- a plugin **can do more than its baseline says**: a new capability (network, file or process access, `eval`), a new domain named in
  its code, a new program it starts, or a new direct dependency. The baseline is the capabilities the engine saw when the file was last
  written, so the growth shows up as a diff of `plugin-capabilities.json` in the same pull request, which is where a reviewer reads it;
- a plugin has no entry in the baseline, or the baseline has an entry of a plugin that is gone.

Findings of class **review** are counted in the log and do not fail. The scan reads files and never runs a plugin, so a clean scan
is not a guarantee.

## When a pull request makes a plugin do more

If the growth is intended, rewrite the baseline in the same pull request and look at its diff:

```sh
node scripts/check-first-party-scan.mjs --graphrt /path/to/graphrt --write-baseline
git diff plugin-capabilities.json
```

It refuses to write while a plugin has a block finding: a baseline only comes from a plugin that passes. `--only name,name` checks
some plugins without writing.

## The graphrt CLI the job uses

The job runs an **official release** of the graphrt CLI, pinned in [`plugin-scan-cli.json`](../plugin-scan-cli.json) with the sha256 of
its Linux asset (`scripts/install-graphrt-cli.mjs` downloads it and checks the hash before it reads a byte). Nothing is built from source
in a run.

`graphrt plugin check` is in **no release yet**: v0.12.1 (2026-12-02) is older than the command (Graphrt/graphrt#302, #304, #305, merged
2026-12-07). The minimum is the first release after 0.12.1. Until the pin has a `version` the job is skipped with a notice (and a pin
with a version but no binary fails). To turn it on, in one pull request:

1. set `version` and `sha256` in `plugin-scan-cli.json` (the release's `SHA256SUMS` has the hash of `graphrt-x86_64-unknown-linux-musl.tar.gz`);
2. rewrite `plugin-capabilities.json` with that release's binary (command above), because the committed baseline was written by the
   engine of main at the time and a later release may see a little more or less;
3. read the diff of the baseline and the log of the job: that is the first review of what every official plugin can do.

## What holds the pin and the baseline

- Once `main` pins a graphrt release, a pull request cannot take the pin back: removing it (which would make the job skip itself), lowering
  it to an older release (which scans less), or changing the hash or asset of the same version fails the job. Only a newer release passes,
  and its pull request rewrites the baseline. The job compares with the files of the pull request's base (the merge queue's base for a queue
  entry).
- A pull request that changes `plugin-capabilities.json` or `plugin-scan-cli.json` is marked: a warning on the job, and a job summary that
  lists, per plugin, what it can do now that it could not (capabilities, domains, programs, dependencies, permissions, how it starts). The
  baseline is a long file; read the summary instead of the diff, then the diff of the plugins that grew. The job has no right to label or
  comment on a pull request, so the summary is the mark.
