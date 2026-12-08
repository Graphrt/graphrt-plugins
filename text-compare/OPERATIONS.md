# text-compare operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `text-compare.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `compare` | Compares the entries of a written narrative with a reference text (a person's own writing), entry by entry and with no model: which numbers both have, which only one has, the word counts and the issues against a rubric. Returns `entries`, a `summary` and a `markdown` report with the two texts side by side. Send narrative and aggregate facts only, never raw rows | **actual**, **reference**, key_field, text_field, rubric, ignore_integers_up_to, report_title |
| `render_report` | Turns sections (a heading, a text and a list of items such as the flags of a check) into one Markdown text, so a run can save its checks as a file with a file step. Items may be texts or objects with a `message` (and `severity`, `section`). Returns `markdown` | **report_title**, **sections** |
