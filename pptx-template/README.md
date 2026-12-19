# pptx-template

**Status:** stable · **ToS risk:** none. Local only; unit-tested on generated decks and run on a real monthly report deck during the build. Run end to end through graphrt 0.16.0 on 2026-12-10: `fill` wrote the store sales example deck (4 slides, a list, a table and a [QC] flag) as a valid .pptx, and `read` read the template back. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that **fills a PowerPoint template (.pptx) with values**,
on your own computer, and keeps the template's look: only the text of existing runs, paragraphs and table cells
changes (or a paragraph, table row or slide is copied), so fonts, sizes, colours, bullets and pictures stay as the
template has them. Decks made in Google Slides work too (File > Download > Microsoft PowerPoint).

The operation `fill` does it in two ways:

- **Marks in the template (the main way).** Write `{{key}}` where a value goes, `{{list:key}}` alone in a
  paragraph for one paragraph (bullet) per item, and `{{table:key}}` in a table row for one row per item.
  Nothing else to configure.
- **A template map for a deck without marks**, such as last month's report that is the template for this
  month's. A small YAML or JSON file says which slide (by a text on it), which box (by a text in it, or by being
  closest to another box), which paragraph (by its label) and which table row (by its label) each value goes to.
  A changed template means a changed map, not changed code. Format: [TEMPLATE-MAP.md](TEMPLATE-MAP.md).

Table cells can also get a **fill colour**: from the data (`{"value": 0.142, "fill": "#63BE7B"}`) or from a
colour scale in the template map (a heat map: the lowest number of a column gets the first colour, the highest
the last). See [Cell colours](#cell-colours).

The second operation, `read`, is the inverse of `fill` with the same template map: it takes the texts back out
of a deck (last month's figures, a deck someone edited by hand) in the shape of the values `fill` takes.

The template is read, never changed; the filled deck is a new file. With the map, a slide can be copied once per
item (one slide per store). Every fill also checks the deck and returns **QC flags**:

- text much longer than the text it replaces, or than its box holds (it may overflow);
- `"[QC] "` before every field whose path is in the `errors` list of the values, with a flag, and a flag for every
  such path that has no place on the deck;
- slides, boxes, paragraphs, table rows and values that were not found;
- every table cell that differs from the template (re-filling a deck with its own numbers gives none).

The deck is unzipped and edited as XML with [pizzip](https://github.com/open-xml-templating/pizzip) and
[@xmldom/xmldom](https://github.com/xmldom/xmldom); no office suite, no network.

## Features
- **`fill`:** `template` (.pptx) + `values` (+ optional `map`) becomes a new .pptx in the output folder.
  `output_name` names it (default: the template's name with `-filled` and a timestamp, never replacing a file);
  `if_exists: overwrite` replaces an earlier deck of that name (workflow nodes only, never the template). The
  result has `deck`, `slides`, `flags` (`code`, `severity`, `slide`, `message`), `errors` (how many flags are
  errors), `table_cells`, `table_cells_changed`, `table_changes` (up to 500) and `report` (the same as Markdown).

- **`read`:** `template` (.pptx) + `map` (+ optional `values`) returns `values`, `flags` and `slides`. Nothing
  is written. See [Reading a deck back](#reading-a-deck-back).

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

### Marks
| Mark | Where | What it does |
|------|-------|--------------|
| `{{store.name}}` | any text, table cell or title | the value at that path (`rows.0.total` or `rows[0].total` for list items). The text takes the formatting of the run the mark starts in, also when PowerPoint split the mark over several runs |
| `{{key}}` alone in a paragraph | text box | a value with line breaks becomes one paragraph per line |
| `{{list:key}}` alone in a paragraph | text box | one copy of the paragraph (its bullet and formatting) per item of a list; an empty list removes the paragraph |
| `{{table:key}}` in a cell | table row | one copy of the row per item, each item a list of cells. The marked row's other cells are examples of the number format: `1,234`, `$1,234.50`, `12.5%`, `7x` |

A mark whose value is missing stays in the deck, so you see it, and is flagged (`value_missing`). Numbers in
tables are formatted like the template cell they replace (or like the example cell of a `{{table:...}}` row);
percent values are ratios (`0.142` is `14.20%`), rounded half up as in spreadsheets. A cell value may also be
`{"value": 0.142, "format": "0.00%"}`: the format is used when the template cell holds no number (`-`).

### Cell colours
A table cell gets a solid fill colour in two ways; nothing else changes (text, borders, other cells), and a cell
nobody colours keeps the template's fill.

- **From the data.** A cell value `{"value": 0.142, "fill": "#63BE7B"}` (in a `{{table:key}}` row, a map `rows`
  entry or a `{{key}}` alone in a cell) writes the value as usual and colours its cell. `fill` is `#RRGGBB` or
  `RRGGBB`; `null` or `""` leaves the cell's fill. A fill that is no colour is flagged (`value_invalid`) and the
  cell keeps its fill.
- **From a colour scale in the template map** (a heat map). A table rule with `colors` (and `rows` or not, so it
  works on a `{{table:key}}` table too) colours the numbers of the given columns, after every text is written:

```yaml
version: 1
slides:
  - match: {contains: "Segmentation"}
    tables:
      - find: {contains: "Segmentation"}
        colors:
          - columns: "2-11"                       # a number, a list [2, 3, 7] or a range
            skip_rows: ["All"]                    # rows by their label (label_column, default 1)
            scale: ["#FFFFFF", "#63BE7B"]         # lowest -> highest; three colours for low, middle, high
```

Each column is its own scale by default (`per: table` shares one over all the columns of the rule), from its
lowest to its highest number (a column whose numbers are all the same is not coloured), or between fixed `min` and `max` (numbers as the cells show them: `14.2` for
`14.20%`). The number is read from the cell's text (`$1,844`, `14.20%`, `7x`); a cell without one (`-`, `n/a`)
is not coloured. A cell the data gave a fill keeps it. The first row (the header) is left out unless
`first_row: 1`. Full keys: [TEMPLATE-MAP.md](TEMPLATE-MAP.md#cell-colours-colors).

### [QC] marks
The values may hold an `errors` list of paths (at the root, and in every item a slide is filled from): fields that
failed a check upstream (a number the narrative check could not find, for example). Such a field is written with
`[QC] ` in front (`qc_prefix` in the map changes it), the fill reports a `field_failed_check` flag, and a path that
no field on the deck uses is reported as `qc_flag_unplaced`, so nothing is dropped silently.

### One slide per item
```yaml
# map.yaml: the store slide is copied once per store; {{name}} and the other marks read that store.
version: 1
slides:
  - for_each: stores
    duplicate: true
    label: "{{name}}"
    match: {title: "Store {{name}}"}   # the template slide's literal text
```
The copies share the slide's layout and pictures; speaker notes are not copied, and a slide with a chart is
flagged (`copy_shares_parts`) because the copies would share it.

Several slides per item (a figures slide and a notes slide per store): give their rules the same `group`, and each
store gets its slides together, store after store, instead of all figures slides and then all notes slides.
`when: "{{promo}}"` leaves out a slide for the items whose `promo` is empty. See
[Slide groups](TEMPLATE-MAP.md#slide-groups). A picture per item (a flag per store): stack the pictures on the
template slide with alt texts such as `flag North`, and a box rule with `variant: "flag {{name}}"` keeps the item's.

### Reading a deck back
`read` takes the same template map as `fill`. Wherever the map would write a value from a lone reference such as
`"{{headline}}"`, it reads the deck's current text there and puts it at that path, relative to the item in a
`for_each` rule. `values` holds only what the map needs to choose slides and items: the lists named by `for_each`,
with the fields used in `match`, `label` and row labels.

```json
{"template": "store-report-2026-10.pptx", "map": "map.yaml", "values": {"stores": [{"name": "Kemang"}, {"name": "Dago"}]}}
```

returns (`data`):

```json
{
  "values": {
    "month_name": "October 2026",
    "stores": [
      {"name": "Kemang", "headline": "Kemang grew 8% on weekend traffic.", "metrics": {"revenue": ["$52,400", "$48,100"]},
       "highlights": "Coffee sales grew.\nTwo new baristas started.", "topic": "Weekend promo"},
      {"name": "Dago", "headline": "Dago held steady through the rainy weeks.", "metrics": {"revenue": ["$31,900", "$32,300"]},
       "highlights": "Pastry sales doubled.", "topic": "Rainy day bundle"}
    ]
  },
  "flags": [],
  "slides": 4
}
```

What each write reads is in [TEMPLATE-MAP.md](TEMPLATE-MAP.md#reading-a-deck-with-read). Texts come back as they
are on the slide (`"$52,400"`, not a number). A slide, box, paragraph or table row the deck lacks is left out of the
values and flagged with the same codes as `fill` (`slide_missing`, `shape_missing`, `paragraph_missing`,
`table_row_missing`). Filling a deck and reading it back with the same map gives the filled values again.

## Prerequisites
- Node.js 20 or newer.
- `npm install` in this directory (`pizzip` 3.3.0, `@xmldom/xmldom` 0.9.12, `yaml` 2.9.1).
- graphrt 0.1.0 or newer: the plugin uses nothing a newer host adds, so its manifest has no
  `min_graphrt_version` (it was run with graphrt 0.1.0, 0.3.0, 0.5.0, 0.6.0 and 0.8.0). Setting the folders in
  `graphrt.yaml` (below) needs a graphrt with `plugin_env`.

## Installation
```bash
cd pptx-template && npm install && cd ..
graphrt plugin install ./pptx-template
```

## Configuration
| Variable | Required | Default | Meaning |
|----------|----------|---------|---------|
| `PPTX_TEMPLATE_INPUT_DIRS` | yes | (none) | Comma-separated folders (absolute or `~/...`) that templates and template maps may be read from, subfolders included. A relative `template` or `map` is read against the first one |
| `PPTX_TEMPLATE_OUTPUT_DIR` | yes | (none) | Existing folder the filled decks are saved to (decks in it can be read too) |
| `PPTX_TEMPLATE_MAX_INPUT_BYTES` | no | 100 MiB | Largest template |
| `PPTX_TEMPLATE_MAX_OUTPUT_BYTES` | no | 200 MiB | Largest deck; nothing is saved above it |
| `PPTX_TEMPLATE_MAX_UNZIPPED_BYTES` | no | 500 MiB | Most bytes a template may unpack to (zip-bomb check) |
| `PPTX_TEMPLATE_MAX_MEMORY_MB` | no | 1024 | Memory budget of the worker process that fills the deck |
| `PPTX_TEMPLATE_TIMEOUT_MS` | no | 90000 | Per call; the worker is killed when it passes |

In a project, set them in `graphrt.yaml`, so `graphrt run` needs nothing exported (graphrt with `plugin_env`;
`./` paths are read against the folder of `graphrt.yaml`):

```yaml
plugin_env:
  pptx-template:
    PPTX_TEMPLATE_INPUT_DIRS: ./templates,./data
    PPTX_TEMPLATE_OUTPUT_DIR: ./out
```

### Credentials, scopes and pricing
None: the plugin is local only. It asks graphrt for no network access and no secrets, and costs nothing.

## Quick Start
```bash
PPTX_TEMPLATE_INPUT_DIRS=$PWD/pptx-template/examples/store-sales PPTX_TEMPLATE_OUTPUT_DIR=/tmp \
  graphrt run pptx-template/example.yaml --plugins .
```
[example.yaml](example.yaml) fills [examples/store-sales](examples/store-sales/) (marks, a list, a table, one
slide per store, a `[QC]` field). [examples/legacy-map](examples/legacy-map/) is a deck without marks (last
month's report) with its template map: the month on the title slide, a table by row labels, labelled sections,
`Label: value` lines, a footnote check and a summary paragraph per store.

## Agent policy
`fill` is available to agents as a tool: it reads only from the allowed folders and writes only new files in the
output folder. `if_exists: overwrite` is for workflow nodes only (`permission_denied` for tools), and never
replaces the template. `read` is a tool too: it reads from the allowed folders and writes nothing.

## Safety
- Files only inside the allowed folders: realpath on both sides, a separator-suffixed prefix match, no symlinks out,
  no hard links, no FIFOs or devices; a file outside and a missing file get the same `not_found`.
- The template's zip directory is checked before unpacking (parts and unpacked size), and the fill (or read) runs
  in a short-lived worker process under a memory budget and a timeout.
- A deck is written to a private staging file and published with `link()` (never replaces a file) or, for
  `if_exists: overwrite`, `rename()` over a plain file.
- The template map is checked before anything is filled: unknown keys, bad patterns and missing parts are errors.

## Errors
| Kind | When |
|------|------|
| `invalid_input` | Not a .pptx, a broken template, a bad template map (the message names the key), an output name that exists or is not a plain file name, `read` without a `map` |
| `not_found` | The template or map is not in the allowed folders |
| `setup_required` | `PPTX_TEMPLATE_INPUT_DIRS` or `PPTX_TEMPLATE_OUTPUT_DIR` is not set or not a folder, or `npm install` was not run |
| `permission_denied` | A tool asked for `if_exists: overwrite` |
| `timeout`, `plugin_error` | The worker passed its time or memory budget |

Problems inside the deck (a slide, box or value not found) are not errors: the deck is saved (or read) and they come
back as flags.

## Changelog
All notable changes to this plugin. Versions match the `pptx-template-v<version>` tags and GitHub Releases, and
dates are the release dates (UTC).

### [1.1.1] - Unreleased

#### Fixed
- A colour scale over a column whose numbers are all the same (or a single number) no longer colours its cells
  with the halfway blend or the middle colour: they keep the template's fill, as in a hand-made heat map.

### [1.1.0] - 2026-12-18

The first stable 1.x release: everything since 0.4.0 (the 1.0.0-beta.1 audit fixes, folder grants as graphrt
variables, the 1.0.0-beta.2 `report_unchanged` fix and the cell colours of 1.1.0-beta.1 below) on the stable
channel. No change since 1.1.0-beta.1.

### [1.1.0-beta.1] - 2026-12-18

#### Added
- Table cell fill colours. A cell value `{"value": ..., "fill": "#63BE7B"}` colours its cell (in a
  `{{table:key}}` row, a map `rows` entry or a lone `{{key}}` in a cell), and a table rule of the template map
  takes `colors`: a two- or three-colour scale over the numbers of some columns (per column or over all of them,
  between their lowest and highest number or fixed `min`, `mid` and `max`, with `first_row`, `last_row` and
  `skip_rows`), applied once every text, also of `{{table:key}}` rows, is written. A table rule may now have
  `colors` without `rows`; `label_column` and `first_column` are only needed with `rows`. `read` skips colours.
  A deck filled without `fill` values or `colors` is the same as before.

#### Fixed
- The rows of a `{{table:key}}` mark are copies of the marked row, not each of the previous copy (the texts were
  the same; a fill one item's data gave no longer carries over to the next item).

### [0.4.0] - Unreleased

#### Added
- `report_unchanged` on `fill` (default off): every paragraph of a box and every table cell that the fill left as
  the template has it and that names a month, a year or figures of three digits or more, decimals or percentages
  comes back as a `warn` flag with the code `unchanged_text` (slide, box, the text), at most 40 and then one line
  with the number left. A "(c)" or copyright line is not flagged. A deck filled from last month's keeps every
  text the map does not reach, and those said "September 2026" over October's numbers with no flag. No
  `min_graphrt_version`: the option is an ordinary config field and an older host passes it through.

### [0.3.0] - Unreleased

#### Added
- `group` in a template map: `duplicate` rules with the same group copy their slides together per item, item by
  item, so every item's slides stay next to each other.
- `when` on `for_each` rules: an item whose value is empty gets no slide from the rule (no copy, nothing filled);
  a template slide that no item gets is removed (`slide_removed`, info). `read` skips such items when the values
  say so.
- `lacks` in a slide `match`: no box on the slide contains the text (two layouts of one slide, told apart).
- `alt_pattern` in `find` (the alt text of a box or picture, so pictures can be found) and `variant` in a box
  rule: of the matches, keep the one whose alt text is the given text and remove the others (a flag or logo per
  item).

#### Fixed
- A `{{table:key}}` row inside a vertically merged column (a row number merged over several rows) keeps the
  merge in step with the rows it becomes: none, one or more. Before, an empty list left a broken merge.

### [0.2.0] - Unreleased

#### Added
- `read`: the inverse of `fill` with the same template map. Returns the deck's texts where the map would write a
  lone `{{path}}` reference (box text, paragraphs by `index`, `starts_with`, `after` and `section`, `replace`
  matches, table rows) in the shape of the values `fill` takes, with flags for what the deck lacks. Read only, in
  the same worker process and limits as `fill`.

### [0.1.0] - Unreleased

#### Added
- First version: `fill` with `{{key}}`, list and table marks or a template map, one slide per item, `[QC]` marks
  and QC flags.

## License
Apache-2.0, see [LICENSE](../LICENSE).
