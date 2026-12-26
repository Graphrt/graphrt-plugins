# Release catalog

How plugins and skills from this repository are released, and the format of the catalog that the Graphrt CLI
(`graphrt plugin search`, `graphrt plugin install <name>`) and Graphrt Desktop install from. To install a plugin,
see the [README](../README.md#install). Maintainers publish with `npm run publish:plugins`; see
[CONTRIBUTING](../CONTRIBUTING.md#releases).

- [Plugin releases](#plugin-releases)
- [Native plugins](#native-plugins)
- [The catalog release](#the-catalog-release)
- [Installing from the catalog](#installing-from-the-catalog)
- [Desktop only plugins](#desktop-only-plugins)
- [Minimum app version](#minimum-app-version)
- [Minimum graphrt version](#minimum-graphrt-version)

## Plugin releases
Every plugin version is published as a GitHub Release with a ready-to-run tarball, and one `catalog` release
lists them all.

Each release has the tag `<name>-v<version>` (a normal release; a pre-release only when the version has a suffix such as `-beta.1` or `-rc.1`) and the asset
`<name>-<version>.tar.gz`. The tarball holds one directory `<name>/`: the plugin files (tests excluded),
`lib/shared`, production npm dependencies (no `node_modules/.bin`, no browsers) and a `graphrt-plugin.json`
whose `checksums` pin every `.mjs`/`.js`/`.cjs`/`.json` file outside `node_modules`. Graphrt verifies them on
install and before every start. `node_modules` is not pinned: npm checked it against the lockfile integrity
hashes, and hashing all of Playwright before every start would slow every run.

A published release is never changed. To ship a change, bump the plugin's version.

A plugin with a native binding has one tarball per platform instead, see [Native plugins](#native-plugins).

## Native plugins
Some plugins load a native binding through npm: `duckdb` (`@duckdb/node-bindings-<platform>`) and `image-tools`
(`@img/sharp-<platform>`). npm installs the binding as an optional dependency for the machine it runs on, so a
single tarball cannot carry the right one for every user.

A plugin is **native** when its production dependencies in `package-lock.json` need platform-specific packages
(lockfile entries with `os` or `cpu`) that a package it always installs depends on. A binding that is only reached
through an optional dependency does not count: pdf-tools gets `@napi-rs/canvas` that way from pdfjs-dist, does not
use it, and keeps one tarball without it.

A native plugin is packed once per platform, named like Node's `<process.platform>-<process.arch>`:

| Platform | Asset |
|----------|-------|
| `linux-x64` | `<name>-<version>-linux-x64.tar.gz` |
| `linux-arm64` | `<name>-<version>-linux-arm64.tar.gz` |
| `darwin-arm64` | `<name>-<version>-darwin-arm64.tar.gz` |
| `darwin-x64` | `<name>-<version>-darwin-x64.tar.gz` |
| `win32-x64` | `<name>-<version>-win32-x64.tar.gz` |

Each tarball is staged with `npm ci --omit=dev --os=<os> --cpu=<cpu> --ignore-scripts` (plus `--libc=glibc` on
Linux, so the Linux tarballs are for glibc systems, not musl), which keeps the optional binding of that platform.
Packing then checks that the binding is there and that nothing built for another platform is, and the release
verification checks every tarball again. A platform for which the lockfile has no binding gets no tarball (the
packing prints a warning), except `linux-x64`, which every native plugin must have. All tarballs of a version are
assets of its one release `<name>-v<version>`, and all of them are listed in `SHA256SUMS`. A plugin that is not
native keeps its one `<name>-<version>.tar.gz`.

In both indexes a native entry has `platforms`, one object per tarball:

```json
{"name": "duckdb", "version": "0.1.1", "...": "...",
 "tarball_url": "https://github.com/Graphrt/graphrt-plugins/releases/download/duckdb-v0.1.1/duckdb-0.1.1-linux-x64.tar.gz",
 "sha256": "<hex of the linux-x64 tarball>", "size_bytes": 24056380,
 "platforms": {
   "linux-x64": {"tarball_url": ".../duckdb-v0.1.1/duckdb-0.1.1-linux-x64.tar.gz", "sha256": "<hex>", "size_bytes": 24056380},
   "linux-arm64": {"tarball_url": ".../duckdb-v0.1.1/duckdb-0.1.1-linux-arm64.tar.gz", "sha256": "<hex>", "size_bytes": 21798114},
   "darwin-arm64": {"tarball_url": ".../duckdb-v0.1.1/duckdb-0.1.1-darwin-arm64.tar.gz", "sha256": "<hex>", "size_bytes": 36949568},
   "darwin-x64": {"tarball_url": ".../duckdb-v0.1.1/duckdb-0.1.1-darwin-x64.tar.gz", "sha256": "<hex>", "size_bytes": 36948754},
   "win32-x64": {"tarball_url": ".../duckdb-v0.1.1/duckdb-0.1.1-win32-x64.tar.gz", "sha256": "<hex>", "size_bytes": 13819593}},
 "min_graphrt_version": "0.10.0"}
```

A reader that knows `platforms` downloads the entry for its own `<process.platform>-<process.arch>` and checks
its `sha256` and `size_bytes`. When its platform is missing, the plugin cannot be installed there. The top-level
`tarball_url`, `sha256` and `size_bytes` always describe the `linux-x64` tarball, so the fields keep their meaning
for older readers. Those readers would install the `linux-x64` tarball on any machine, so a native plugin also
sets `min_graphrt_version` to `0.10.0`, the first Graphrt that reads `platforms` (see
[Minimum graphrt version](#minimum-graphrt-version)), and older hosts refuse it instead of installing a binding that
cannot load.

## The catalog release
The `catalog` release is rebuilt from the published tarballs on every publish. It holds two indexes (both compact
JSON), their signatures, the icons, the detail files and `SHA256SUMS`, which lists every tarball (each platform
tarball of a native plugin too), icon, detail file and both indexes.

### Signatures
Both indexes are signed with [minisign](https://jedisct1.github.io/minisign/): `index-v2.json.minisig` and
`index.json.minisig` sit next to them (and are listed in `SHA256SUMS`). The public key is
[`catalog-signing.pub`](../catalog-signing.pub) (key id `2379D7AFFD403D09`):

```text
RWQJPUD9r9d5I0fJ4OPxXeRysuSDTA6M8oyTrWyRBTIUdRBLZ5a3tkVN
```

Until the rotation of December 2026 the catalog was signed with key `CB1AEE339F05C2BD`
([`catalog-signing-previous.pub`](../catalog-signing-previous.pub)); its secret key is lost, so it cannot sign any
more. Files it signed (older marketplace statements, heads and search manifests) stay as they are, and the
publish scripts still accept that key when they read them back. A reader verifies each signature against its own
list of trusted keys, so it must have `2379D7AFFD403D09` in that list to accept a catalog published from now on.

Verify with `minisign -V -p catalog-signing.pub -m index-v2.json` (it reads `index-v2.json.minisig`). The signed
trusted comment reads `graphrt-plugins index-v2.json plugins=<count> generated_at=<time>`; a reader should check
that `generated_at` matches the index it verified, and refuse an index older than one it has already seen.

### Key rotation
Readers keep a *list* of accepted public keys and accept a signature made by any of them. To rotate, publish the
new public key in a release of the reader first (old and new key both accepted), then move the old public key to
`catalog-signing-previous.pub` (the publish scripts keep reading what it signed), put the new one in
`catalog-signing.pub`, and switch the `GRAPHRT_CATALOG_SIGNING_KEY` secret (the key itself, see
[CONTRIBUTING: Releases](../CONTRIBUTING.md#releases)) to the new key, and drop the old key from readers once every
supported reader version has the new one. A compromised key is removed from readers at once.

### Upload order
A publish uploads new icons and detail files first, then both signatures, then `index-v2.json` and `index.json`
together, then `SHA256SUMS` last, and checks the uploaded digests. GitHub cannot replace several assets at once,
so for a few seconds a reader may see an old index next to its new signature (verification fails), one index
updated and the other not, or new indexes next to the previous `SHA256SUMS`. On a signature or checksum mismatch,
fetch again after a short delay.

### index-v2.json (current)
`https://github.com/Graphrt/graphrt-plugins/releases/download/catalog/index-v2.json` is a slim index for plugin
lists. Publishing warns above 1 MiB and refuses above 4 MiB.

```json
{"schema": 2, "generated_at": "2026-11-21T10:00:00Z", "plugins": [{
  "name": "meta-api", "display_name": "Facebook & Instagram", "version": "0.1.0", "description": "...",
  "icon_url": "https://github.com/Graphrt/graphrt-plugins/releases/download/catalog/icon-meta-api-<12 hex>.svg",
  "tarball_url": "https://github.com/Graphrt/graphrt-plugins/releases/download/meta-api-v0.1.0/meta-api-0.1.0.tar.gz",
  "sha256": "<hex of the tarball>", "size_bytes": 29257,
  "permissions": {"network": true, "secrets": true, "env": ["META_ACCESS_TOKEN"]},
  "needs_browser": false, "node": ">=20", "warning": null,
  "status": "beta", "status_reason": "...", "tos_risk": "low",
  "source": "official", "publisher": "graphrt",
  "repository_url": "https://github.com/Graphrt/graphrt-plugins/tree/meta-api-v0.1.0/meta-api",
  "operations_count": 25, "tools": ["get_page"], "node_kinds": [{"kind": "meta-api.get_page", "title": "Get page"}],
  "readme_url": "https://github.com/Graphrt/graphrt-plugins/blob/meta-api-v0.1.0/meta-api/README.md",
  "detail_url": "https://github.com/Graphrt/graphrt-plugins/releases/download/catalog/plugin-meta-api-0.1.0.json",
  "detail_sha256": "<hex of the detail file>", "detail_size_bytes": 23849}]}
```

An entry rated `tos_risk` `medium` or `high` also has `"tos_notes"`: the one or two sentences of
[`plugin-status.json`](../plugin-status.json) on what the provider's terms forbid ("unofficial clients get numbers
banned"). A host shows it as the warning before it installs the plugin; `status_reason` says why the plugin is not
stable, which is another thing. Lower ratings leave the field out, and readers that do not know it ignore it.

When the released manifest declares them, `permissions` also has the plugin's sandbox keys, copied as written in
the manifest: `secret_names` (a list of secret names it receives in plain text), `domains` (a list of hosts), `fs`
(`{"read": [...], "write": [...]}`, folders or files) and `exec` (`true`, `false` or a list of programs). For
example `"permissions": {"network": true, "secrets": true, "env": ["NOTION_TOKEN"], "domains": ["api.notion.com"],
"fs": {"read": ["${GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR}"], "write": []}, "exec": false}`. Graphrt Desktop 0.4.6
and newer show them before an install or an update that asks for more, the person approves exactly that list, and
the app refuses a tarball whose manifest asks for more than was approved. It does not stop a running plugin from
doing more. Older readers ignore the keys; an entry of a plugin without them has only `network`, `secrets` and `env`.

A native plugin's entry also has `platforms` (see [Native plugins](#native-plugins)). An entry that needs a newer
app also has `"min_app_version": "0.2.0"` (see
[Minimum app version](#minimum-app-version)); readers that do not know the field ignore it.

### Detail files
Each v2 entry links the **detail file** of its version, `plugin-<name>-<version>.json` (at most 1 MiB):

```json
{"schema": 2, "name": "meta-api", "version": "0.1.0",
 "nodes": [{"kind": "meta-api.get_page", "title": "...", "description": "...",
   "config_schema": {"type": "object", "properties": {"page_id": {"type": "string"}}},
   "outputs": [{"name": "data", "type": "any", "description": "API result"}]}],
 "tools": [{"name": "get_page", "description": "..."}]}
```

A detail file derives only from the released manifest of that version, so it is **immutable**: it is uploaded
once, before either index, and a publish that would give an existing detail file other bytes fails. Readers
verify `detail_sha256` and can cache it forever under `<name>-<version>`.

### index.json (v1, older apps)
`https://github.com/Graphrt/graphrt-plugins/releases/download/catalog/index.json` has `schema: 1` and the same
entries with `nodes` instead of `node_kinds`/`detail_*`:

```json
{"schema": 1, "generated_at": "2026-11-18T10:00:00Z", "plugins": [{
  "name": "meta-api", "version": "0.1.0", "...": "the v2 list fields up to operations_count",
  "nodes": [{"kind": "meta-api.get_page", "title": "...", "description": "...",
    "config_schema": {"type": "object", "properties": {"page_id": {"type": "string"}}},
    "outputs": [{"name": "data", "type": "any", "description": "API result"}]}],
  "tools": ["get_page"],
  "readme_url": "https://github.com/Graphrt/graphrt-plugins/blob/meta-api-v0.1.0/meta-api/README.md"}]}
```

The full v1 must fit the desktop app's 16 MiB limit (`MAX_CATALOG_BYTES`, since Desktop 0.1.1). Desktop 0.1.0
accepts 2 MiB (`LEGACY_MAX_CATALOG_BYTES`), so the published v1 stays within 2 MiB: while it fits it is published
in full; when it would not, it is published without the nodes' `config_schema` and `outputs` (v1 readers treat
both as optional; the v2 detail files carry them) and the publish logs a warning.

### Skills (v2 only)
`index-v2.json` also carries `skills`, the published [agent skills](skills.md), covered by the same signature:

```json
{"schema": 2, "generated_at": "...", "plugins": ["..."], "skills": [{
  "name": "kebijakan-refund", "display_name": "Kebijakan Refund dan Retur", "version": "1.0.0", "description": "...",
  "tarball_url": "https://github.com/Graphrt/graphrt-plugins/releases/download/skill-kebijakan-refund-v1.0.0/skill-kebijakan-refund-1.0.0.tar.gz",
  "sha256": "<hex of the archive>", "size_bytes": 3535, "publisher": "graphrt"}]}
```

Each skill version is its own release `skill-<name>-v<version>`; the archive holds one directory `<name>/` with
`SKILL.md` and its reference files (text only). A reader that does not know `skills` ignores the field;
`index.json` (v1) does not have it.

### Fields
- `config_schema` is the manifest's JSON Schema for the node, verbatim, and `outputs` appears when the manifest
  declares them, so a builder can write correct steps for a plugin that is not installed yet.
- `warning` is the first `> **Warning:**` blockquote of the shipped README as one line (for example the Terms of
  Service warning of `whatsapp-web` and `google-maps-scraper`), else `null`.
- `operations_count` is the number of nodes.
- `icon_url` is the plugin's `icon.svg`, a 24x24 SVG published as an asset of the `catalog` release under a name
  that contains its sha256 prefix, so the URL is immutable (see [icons.md](icons.md)).
- `source` is `"official"` (built from this repo; `publisher` is `"graphrt"` and `repository_url` the plugin's
  directory at its release tag) or `"community"` (a reviewed third-party plugin from
  [community-plugins.json](../community-plugins.json); `publisher` and `repository_url` are its developer's, and its
  tarball is mirrored to a `community-<name>-v<version>` release of this repo, see
  [community-plugins.md](community-plugins.md)). Readers treat a missing `source` as `"official"`.
- Fields added within a schema are optional: readers that do not know them ignore them.

### Asset limit and pruning
A GitHub release holds at most 1000 assets. Old icons and detail files are kept so that older indexes keep
resolving, so the `catalog` release grows with every icon change and plugin version. Publishing warns from 900
assets and refuses above 1000. To prune, delete by hand (`gh release delete-asset catalog <name>`) the
`icon-*.svg` and `plugin-*.json` assets that the live `index.json` and `index-v2.json` no longer reference; never
delete one they reference.

## Installing from the catalog
**Graphrt Desktop** reads `index-v2.json` (falling back to `index.json` when it is missing or has an unknown
`schema`), fetches a plugin's detail file when it needs node schemas, downloads `tarball_url`, checks `sha256` (and
`size_bytes`), extracts it and installs the `<name>/` directory, for example with
`graphrt plugin install <extracted>/<name>`. When `needs_browser` is true it then installs Chromium for the bundled
Playwright by running `node node_modules/playwright/cli.js install chromium` inside the installed plugin directory.
Plugin processes get a clean environment (only `permissions.env` plus `PATH`, `HOME`, `LANG`, `TMPDIR`), so install
Chromium into Playwright's default cache under `HOME`, not a custom `PLAYWRIGHT_BROWSERS_PATH`.

Plugins with `permissions.secrets` need to be trusted (`--trust-plugin <name>`) to receive plaintext secrets.

**By hand**, with the checksum check:

```bash
curl -LO https://github.com/Graphrt/graphrt-plugins/releases/download/open-meteo-v0.1.0/open-meteo-0.1.0.tar.gz
curl -L https://github.com/Graphrt/graphrt-plugins/releases/download/catalog/SHA256SUMS | shasum -a 256 -c --ignore-missing
tar -xzf open-meteo-0.1.0.tar.gz
graphrt plugin install ./open-meteo
```

For a native plugin, download the tarball of your platform, for example `duckdb-0.1.1-darwin-arm64.tar.gz`.

## Desktop only plugins
Graphrt Studio runs agents on a server, so a plugin that needs the user's own computer cannot work there: local
files and folders, the microphone, a browser or phone session linked to the computer, a model server on it. The
catalog marks such a plugin on its entry in `index-v2.json` and `index.json` with `"desktop_only": true` and
`"desktop_only_reason"`, one plain sentence a host can show next to it. A plugin without the field runs on every
host. A host that serves agents from a server (Studio) should hide the plugin or show it as unavailable with the
reason, and the builder there should not choose it. Hosts that do not know the field ignore it.

A plugin is marked when it needs a device or an application on the user's own computer that a server does not
have: the microphone and speakers (`meeting-notes`), the desktop of a Mac (`computer-control`,
`macos-notifications`), a browser session linked to the user's phone (`whatsapp-web`), the user's own folders
and programs (`local-files`, `file-watcher`, `shell-exec`). It is not marked just because it reads
`*_ALLOWED_DIRS` or runs a program: a plugin that drives a headless browser or talks to a service whose address
the user can point at a remote server (`web-browser`, `google-maps-scraper`, `ollama` with `OLLAMA_URL`) can run
on a server, so it is not marked. When in doubt leave a plugin out: a wrong mark hides a plugin that would work.

The marks are written by hand in [`plugin-hosts.json`](../plugin-hosts.json) (plugin name to `desktop_only: true`
and `reason`, at most 160 characters, no semicolons or arrows) and checked by `scripts/check-app-requirements.mjs`
(part of `npm run check`): an unknown plugin, an unknown field or a missing reason fails. Like `min_app_version`,
the mark is a catalog field and not a manifest key, because released Desktops refuse an unknown manifest key.
Community plugins never get the mark from this file.

## Minimum app version
Some plugins need a newer Graphrt Desktop than others: one that starts agents on events needs an app that can
watch for events. The catalog says so with `min_app_version` (for example `"0.2.0"`) on the plugin's entry in
`index-v2.json` and `index.json`. Desktop 0.2.1 and newer read it: such a plugin shows "Needs Graphrt Desktop
0.2.0 or newer" with a way to update, and cannot be installed before that. A plugin without the field runs on
every release.

Nobody types that version per plugin. It is the highest of:

| Source | Example |
|--------|---------|
| What the released manifest uses, from `MANIFEST_FEATURES` in [`scripts/lib/app-requirements.mjs`](../scripts/lib/app-requirements.mjs) | `triggers`, `runtime: mcp` and `templates` need 0.2.0; `services` and `min_graphrt_version` need 0.3.0; `permissions.domains`, `fs`, `exec` and `secret_names` need 0.4.7 |
| A floor in [`plugin-requirements.json`](../plugin-requirements.json), for a need the manifest cannot show | `ui-render`: the app has to draw the cards and charts it returns |

`node scripts/check-app-requirements.mjs --list` prints every plugin that needs a minimum version, with the
reasons. `npm test` fails when a manifest uses a key, runtime, node field or output type that has no first
Desktop version in `MANIFEST_FEATURES`, so a new manifest feature cannot be used here without writing down which
app first reads it.

The field is in the catalog, not in `graphrt-plugin.json`, on purpose: every released Desktop reads the manifest
strictly and refuses a key it does not know, while unknown catalog fields are ignored. Desktop 0.2.0 and older
therefore still read the catalog and install everything they could install before; for a plugin they are too old
for they show their own error, which a catalog field cannot change.

## Minimum graphrt version
A plugin whose tools declare `effects` (see [CONTRIBUTING](../CONTRIBUTING.md#agent-safety-checklist)) has
`"min_graphrt_version": "0.7.0"` in its manifest: Graphrt 0.7.0 is the first release whose agents ask a person
before a `send` or `pay` tool, and an older release would let an agent send without asking. The field is set by
`withToolEffects`, never by hand, and it keeps such a plugin off every older host:

- Graphrt 0.7.0 and newer compare it and refuse a plugin that needs a newer Graphrt, naming both versions.
- Graphrt 0.6 and older do not know the field, so they refuse the manifest as an unknown key (nothing is
  installed). They would otherwise load the plugin and ignore its effects.
- The catalog copies the field into the plugin's entry next to `min_app_version`, which is 0.3.0 for such a
  plugin. Desktop 0.2.1 (whose graphrt does not know the field) shows "Needs Graphrt Desktop 0.3.0" instead of a
  failed install; Desktop 0.2.0 and older read neither field and show graphrt's unknown-field error.

A native plugin has `"min_graphrt_version": "0.10.0"` (set in its `definition.mjs`), because Graphrt 0.10.0 is the
first release that picks the tarball of its platform from the catalog's `platforms` (see
[Native plugins](#native-plugins)).

Every other value is the oldest Graphrt release that really runs the plugin (a plain `x.y.z`). The quality gate
(`npm run check:quality`) refuses `1.0.0` or newer, a pre-release suffix and `0.0.x` as placeholders.

The catalog holds one version per plugin, so a host cannot fall back to an older release. **A version that needs
a Graphrt nobody can install yet is therefore not published:** `scripts/publish-plugins.mjs` reads the newest
Graphrt/graphrt release and holds back every plugin whose `min_graphrt_version` is newer (a notice in the run,
`skipped` in its summary), and the catalog keeps that plugin's newest published release. The held versions go out
with the first publish after that Graphrt release. `GRAPHRT_RELEASED_VERSION=0.7.0` overrides the lookup, for
example in a dry run.

## Marketplace: beta channel, yank, deprecate

Every publish also signs the plugin marketplace at plugins.graphrt.com (plan: `docs/plans/marketplace-service.md`).
It keeps every published version, where the static indexes keep one per plugin.

- **Beta channel.** A pre-release version (`1.3.0-beta.1`, any semver with `-`) is released as usual, but only the
  marketplace lists it, in the `beta` channel. `index.json` and `index-v2.json` keep the plugin's newest stable
  release, so nobody gets a beta without opting in (`graphrt plugin install --channel beta`, the beta switch on
  Desktop's plugin page). A beta that is not newer than the stable version is dropped from the channel.
- **Yank, deprecate, pin** with [`marketplace-state.json`](../marketplace-state.json), changed in a pull request:

  ```json
  {
    "plugins": {
      "duckdb": {
        "yanked": { "0.1.0": "the Windows build cannot load its native binding" },
        "deprecated": "Use duckdb-query instead",
        "stable": "0.1.1"
      }
    },
    "skills": {}
  }
  ```

  `yanked` maps a published version to the reason: clients refuse new installs of it (the CLI only with
  `name@version --allow-yanked`), auto-update never picks it, and installed copies show a warning. A yanked channel
  pointer moves to the newest version of that channel that is not yanked. `deprecated` is shown next to the plugin.
  `stable` / `beta` pin a channel to an earlier version (a rollback). Removing a line undoes it. `npm run check`
  checks the shape; the release workflow refuses a version that is not published.
- When the merge changes only this file, the release workflow rebuilds the static catalog and re-signs the marketplace
  head with it (no plugin is released). The weekly head re-sign applies it too.
- **The static indexes** (`index.json`, `index-v2.json`) have no yank field and older CLI and Desktop releases read
  nothing else, so an official version that is yanked here is **left out of them**: the plugin is not listed (like a
  plugin without a stable release), a copy already installed keeps working, and the marketplace still serves the
  plugin's other channel. `npm run verify:release` checks that no static entry is a yanked version.

## Marketplace: download statistics

`.github/workflows/marketplace-stats.yml` runs daily (`scripts/marketplace-stats.mjs`) and writes
`v1/stats/summary.json` to the marketplace bucket: per plugin and skill, the total downloads, the last 7 and 30 days,
every version with its platforms, and the downloads per day for the last 90 days. plugins.graphrt.com serves it
(`/v1/stats`, `/v1/plugins/<name>/stats`) and Desktop shows the numbers.

The only input is the download count GitHub keeps for each release asset, read once a day; a day's count is the
difference between two days. No IP address, user id or anything else about who downloaded is read or stored (D11).
The counts include downloads by graphrt-plugins' own CI and are display data: no client decides anything with them.
