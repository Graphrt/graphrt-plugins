# The `compare` section of a scan record

The marketplace scanner (Graphrt/graphrt-marketplace) writes, into the scan record of an update, how the new version compares
with the last version that was published. The review queue of this repo (`scripts/marketplace-submissions.mjs`) reads it for the
scan report in the review pull request and for the `version-bump-only` label. This page is the contract: the marketplace writes
exactly this, and the reader (`scripts/lib/scan-compare.mjs`) treats anything else as **invalid**: no per-file section, no label,
and a line at the top of the report saying the comparison data is not valid.

It follows `Comparison` schema 1 of the `graphrt-plugin-scan` crate (Graphrt/graphrt PR 305, `crates/graphrt-plugin-scan/src/compare.rs`,
`COMPARISON_SCHEMA = 1`). The scanner calls `compare(approved, approved_sha256, new)` and writes its answer unchanged.

## Where

In the scan record `publish/scans/<sha256>.json` (or `publish/scans/submissions/<id>.json`), next to `report`:

```json
{
  "schema": "graphrt.scan/1",
  "sha256": "<archive of this submission>",
  "report": { "...": "..." },
  "compare": {
    "approved_sha256": "<64 hex: tarball_sha256 of the registry entry of the last published version>",
    "comparison": { "schema": 1, "eligible": false, "...": "..." }
  }
}
```

A first submission has no `compare`. The scan record's own `permissions_added` is an array of `{group, item}` strings, or absent. An update whose scanner could not compare (the published tarball cannot be read, the
approved scan is not usable) has no `compare` either. The comparison is never half written: a record has all of it or none.

## `compare`

| Field | Type | Meaning |
|-------|------|---------|
| `approved_sha256` | string, 64 lowercase hex | the `tarball_sha256` of the registry entry (`community-plugins.json`) of the last published version of the plugin: the sha256 of the **reviewed upload**, which the comparison's approved report is about (see below) |
| `comparison` | object | the engine's `Comparison`, unchanged |

## `comparison` (schema 1)

Every field is required unless it says otherwise. A missing field, a field of another type, an unknown `schema` or an element of
the wrong type in a list makes the whole comparison invalid. Unknown extra fields are ignored (a field is only ever added).

| Field | Type | Meaning |
|-------|------|---------|
| `schema` | integer, `1` | `COMPARISON_SCHEMA` |
| `eligible` | boolean | the update only raises the version number and both reports could be trusted |
| `reasons` | string[] | why not, one sentence each; empty when `eligible` |
| `inherited` | string[] | paths identical in both versions |
| `version_only` | string[] | paths that differ only in the field `version` (the manifest, a `package.json`, the root package of a lockfile) |
| `changed` | string[] | paths that differ in anything else |
| `new_files` | string[] | paths the published version does not have |
| `removed` | string[] | paths the published version has and this one does not |
| `findings_new` | `[{path, findings}]` | findings above `info` that this version has and the published one did not; `path` is a string or `null` (a finding about no file); `findings` is a list of findings. **No finding may be class `block`** (a block is rejected before a pull request exists) |
| `findings_inherited` | `[{path, findings}]` | findings above `info` the published version had too (what a person saw) |
| `added` | `[{group, item}]` | capabilities this version has that the published one did not; `group` is `manifest`, `exec`, `observed`, `domain`, `command` or `dependency`; both strings |
| `version` | `{from, to}`, optional | the manifest's `version` in both, when it differs; each a string or `null` |

A finding is `{code: string, class: "info"|"review"|"block", message: string, file?: string, line?: integer}`, the same as in
`report.findings`.

## What the reader checks besides the shape

- `compare.approved_sha256` is the sha256 of the last **published** version, proved by the queue, not taken from the record
  (below). Otherwise the comparison is invalid.
- An eligible comparison has `version` with both `from` and `to` (the engine always says which version change it is about); one without is invalid.
- When `comparison.version` is there: `from` is the version of that published version, and `to` is `report.version` of this record.

## The label `version-bump-only`

Set only when all of these hold (`versionBumpOnly` in `scripts/lib/scan-report.mjs`): the comparison is valid and tied to the
published version; `eligible` is true with no `reasons`; `version_only` contains `graphrt-plugin.json`; `changed`, `new_files`
and `removed` are empty; `findings_new` holds no finding; `added` and `report.permissions_added` are empty; the scan is complete
(no banner) and its verdict is not a rejection. It marks a draft pull request for a person; nothing publishes it by itself
(owner decision of 2026-12-08: an update that changes code is read by a person).

## Which sha256, and why

The registry entry of a marketplace plugin (`community-plugins.json`) has `tarball_sha256`: the sha256 of the publisher's **upload**, which
the review pinned. What is shipped is the **reviewed source built again and packed** (mirrored at `blobs/tarballs/<name>-<version>.tar.gz`): it
rewrites the manifest's checksums and drops the tests, so an update that only raises its version number is never made of "the same files"
as what is shipped, but it is as the upload. The comparison therefore is with the upload of the last published version: the scanner scans that
archive (the baseline of its comparison) and `approved_sha256` is its sha256, the same value as `tarball_sha256` of the registry entry.
The scan record of that upload is `publish/scans/<sha256>.json`.

The queue does not believe the record on this: the entry it compares with is the one `main` has for the plugin, before the submission's own
entry replaces it. The version counts as published only when it is not yanked in `marketplace-state.json` and the release has run for it,
which the release notes at `publish/mirrors/community-<name>-v<version>.md` show (they name the same upload sha256, exactly once; zero or
more than one line means no proof, and so no label). A registry entry that was merged but not released yet is not a published version.

## Updates published automatically are never a baseline

An update that only raises the version number may be published without a person (docs/plans/marketplace-auto-version-update.md). What ships then is
**the source a person approved, with the version rewritten**, not the publisher's new upload, and the signed statement says so (`approval: "auto"`
and `base_version`). Such a version is **not** a baseline: `approved_sha256` and `compare.version.from` are always the last version that **a person
approved**, so a chain of automatic updates is compared each time with the same reviewed source. A reader treats an entry whose `approval` is empty or
`human` as approved by a person, and `auto` as published automatically.

