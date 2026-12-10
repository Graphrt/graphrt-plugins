# text-compare

**Status:** stable · **ToS risk:** none. Local and deterministic; `compare` and `render_report` run end to end through graphrt on 2026-12-10 on invented narratives (the one differing figure was found and reported). Not yet run on a client's real narrative. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that checks a written narrative against a reference text
(for example the notes a CRM lead wrote for the same month) and renders Markdown reports. It is deterministic: no
model, no network, no files. Texts go in, numbers and Markdown come out, so the evaluation of a report costs nothing
and gives the same result on every run.

The reference text and the rubric are the project's own files (a Markdown file with a `## heading` per entry, a YAML
rubric), not part of the plugin. Send it narrative and aggregate facts only, never raw rows.

## Features
- **`compare`**: matches the entries of the written narrative with the entries of the reference by name and says, for
  each: whether both state the same numbers, the numbers only the written text has, the numbers only the reference has,
  the word counts, and the issues against a rubric (`require` and `forbid` phrases, `min_words`, `max_words`). Also
  entries only the reference has. Returns `entries`, `summary` and a `markdown` report with the two texts side by side.
  - Entries are a list of objects (`key_field` names the entry, `text_field` holds its text; defaults `title` and
    `status`, the shape a report's narrative step returns) or Markdown with a `## heading` per entry.
  - Numbers are written the same way before they are compared (`53,088` and `53088`; `18.16%` keeps its percent sign).
    Whole numbers up to `ignore_integers_up_to` (default 10) are left out: they are counts like "3 stores".
- **`render_report`**: turns sections (`heading`, `text`, `items`) into one Markdown text. Items are texts or objects
  with a `message` (the flags of a check have `severity`, `section` and `message`). A section with no items says
  "None.". Save the text with a file step (`local-files.write_file`).

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Prerequisites
- Node.js >= 20, graphrt with plugin support. No npm dependencies. No settings.

## Limitations
- It compares what a text says in numbers and length; it does not judge style or truth. A wording difference with
  the same numbers is "same numbers".
- At most 500 entries per text and 20 000 characters per entry.
- Entries are matched by name, ignoring case and spacing. A reference that names an entry another way (a country
  code against a country name) shows up as "only in the reference".

## Changelog
All notable changes to this plugin. Versions match the `text-compare-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [0.1.0] - Unreleased

#### Added
- First release: `compare` (numbers both texts have or only one has, word counts, rubric issues, a Markdown report) and `render_report`.

## License
Apache-2.0
