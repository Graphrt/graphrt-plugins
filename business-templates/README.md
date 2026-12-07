# business-templates

**Status:** stable · **ToS risk:** none. Starter prompts only: no operations, no network, no credentials. Prompts and manifest are checked by tests; promoted to stable with the 1.0.0 audit. See [plugin status](../README.md#plugin-status).

## Overview
Starter prompts in Indonesian for business people. Installing the plugin adds six cards to the **New agent** screen
of graphrt Desktop and Studio. Picking a card puts its prompt in the "describe the job" box, and the builder turns it
into an agent that asks its questions at the start of every run, shows a draft, and saves or adds something only
after the person agrees.

| Card | What it prepares | Plugins it uses |
|------|------------------|-----------------|
| Laporan bulanan | Monthly report from Google Sheets or Excel, saved as a document | Google Sheets or Excel & CSV, Google Docs |
| Rekap kampanye iklan | One recap of Meta, Google and TikTok ad results, read only | Meta Ads, Google Ads, TikTok Ads, Google Sheets |
| Cek kualitas data | List of empty, duplicate and odd entries in a table, data unchanged | Google Sheets or Excel & CSV |
| Rangkuman umpan balik pelanggan | Themes with real quotes from interview transcripts and issues | Local Files, Google Drive or Google Docs, GitHub, Linear or Jira |
| Catatan perubahan dan posting dari rilis | Draft release notes and draft posts from a GitHub release, nothing is posted | GitHub, Google Docs |
| Kalender konten mingguan | One week of social media content in a table | Google Sheets, Libur Nasional |

The plugin has **no operations, no network access and no credentials**. It is a manifest (`templates`) plus a tiny
`plugin.mjs` that only answers the handshake. The plugins a card uses must be installed and set up separately: the
card names them in its prompt, and the builder says so when one is missing.

## Where the cards show up
- Graphrt Desktop 0.2.0 or newer (the first release that reads `templates`). Desktop and Studio read the same
  manifest, so the cards appear in both once the plugin is installed, with no new Desktop release.
- The cards appear **only while this plugin is installed**. Desktop lists the starter prompts of installed plugins,
  so a person has to install Template Bisnis from the Plugins page first.
- Desktop shows these cards in every app language. A manifest template has no language field: Desktop filters by
  language only for ready-made agents (`graphrt-agents.json`). That is why the cards are Indonesian only. The English
  versions live in `templates.yaml` (`en`) and are not in the manifest yet.
- The card's "needs" line shows this plugin only. The plugins behind a card are named in its prompt.

## Files
| File | What it is |
|------|------------|
| `templates.yaml` | The one source of every card: Indonesian text, plugins used (`needs`) and the English version (`en`). |
| `graphrt-plugin.json` | The manifest. Its `templates` list is generated from `templates.yaml`. Do not edit it by hand. |
| `sync-templates.mjs` | `npm run sync` writes the manifest from the YAML. `npm run check` fails when they differ. |
| `plugin.mjs` | Answers the plugin handshake. There is nothing else to run. |
| `test/templates.test.mjs` | Checks the manifest, graphrt's limits, the writing rules and the plugin names. |

## Adding or changing a template
1. Open `templates.yaml` and add an item under `templates` (copy an existing one). Give it an `id` (lowercase letters,
   digits and `-`), a short `title`, a one sentence `description` of what gets prepared, the plugins it uses in
   `needs` (each item is a list where any one plugin will do), the Indonesian `prompt`, and the English `en`.
2. Write the prompt in this order: what the agent makes, what it asks at the start of each run, which plugins it
   reads with and that it only reads, the shape of the result, then "show me first, and only after I agree save it".
   End with what it must never invent. Name each plugin in the prompt by its display name from
   `plugin-names.json`.
3. Keep the writing plain: simple words, no technical terms, no arrows, semicolons, dashes, hyphenated compound words
   or sales language. `npm test` checks this.
4. Run `npm install` once in this folder, then `npm run sync` to rewrite the manifest, and `npm test`.
5. Raise `version` in `package.json` and `graphrt-plugin.json` (a release is made when a version bump reaches `main`).
   Graphrt accepts at most 20 templates per plugin, titles up to 120 characters, descriptions up to 400 and prompts
   up to 4,000. This plugin keeps titles to 40 and descriptions to 200.

## Environment variables
None.

## Credentials
None. The plugins a card uses have their own setup.

## Scopes
None.

## Pricing
Free. Running an agent made from a card uses your AI model and the plugins it calls, under their own pricing.

## Agent policy
There are no tools or nodes, so nothing is node only or opt in. The prompts themselves never write, send or post
without the person's approval, and they use the other plugins to read only unless the card says otherwise.

## Errors
Nothing here can fail at run time. If the manifest is refused, the error comes from graphrt's manifest check.

## Prerequisites
- Graphrt Desktop 0.2.0 or newer, or Studio.

## Installation
Install **Template Bisnis** from the Plugins page. For development: `graphrt plugin install ./business-templates`.

## Changelog
All notable changes to this plugin. Versions match the `business-templates-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [1.0.0] - Unreleased

#### Changed
- First production release (stable). Audited: no operations, network or credentials; template cards checked by tests.

## License
Apache-2.0, like the rest of the repository.
