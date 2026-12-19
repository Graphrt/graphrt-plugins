# Template maps

A template map tells `pptx-template.fill` where the values go in a deck **without** `{{...}}` marks, such as last
month's report used as this month's template. `pptx-template.read` takes the same map and reads the texts back
out of a deck (see [Reading a deck with `read`](#reading-a-deck-with-read)).
It is a YAML (or JSON) file next to the template; a changed template
needs a changed map, not changed code. A template with marks needs no map, except to copy a slide per item.

Every text in a map may hold `{{path}}` references to the values. Unknown keys are errors, so a typo fails before
a deck is made. Numbers (`index`, `label_column`, ...) count from 1.

```yaml
version: 1
qc_prefix: "[QC] "            # optional; written before fields whose path is in `errors`
slides:
  - name: title                # optional, names the rule in flags
    match: {index: 1}
    shapes:
      - find: {pattern: "(January|February|March|April|May|June|July|August|September|October|November|December) \\d{4}"}
        replace: {pattern: "(January|...|December) \\d{4}", with: "{{month_name}}"}
  - for_each: stores           # a list in the values; each item fills its own slide(s)
    label: "{{name}}"          # how flags name the item
    match: {title: "Store report - {{name}}"}
    tables: [...]
    shapes: [...]
    checks: [...]
```

## Slides
| Key | Meaning |
|-----|---------|
| `match` | Which slides: `index` (slide number), `title` (the whole text of a box on the slide), `contains` (a text in a box), `lacks` (a text no box has), `has_table` (true/false). Every slide that matches all of them is filled |
| `for_each` | A list in the values (`stores` or `{{stores}}`). The rule runs once per item, and references read the item first, then the root values |
| `label` | How flags name an item, e.g. `"{{name}}"` (default `stores[1]`, ...) |
| `duplicate` | With `for_each`: copy the matched slide once per item (the first item fills the slide itself, the copies follow it). `match` is then read literally, so `title: "Store {{name}}"` finds the slide whose text is that mark |
| `group` | With `for_each` and `duplicate`: a name shared by several rules over the same list. Their slides are copied together, item by item (store A's slides, then store B's), see [Slide groups](#slide-groups) |
| `when` | With `for_each`: a reference such as `"{{promo}}"`; an item whose value is empty (missing, `false`, `""`, an empty list or mapping) gets no slide from this rule. A `duplicate` rule makes no copy for it; a template slide that no item gets is removed |
| `required` | `true` (default), `false`, or a reference: flag `slide_missing` when no slide matches. `required: "{{campaigns}}"` flags only when that value is not empty |
| `shapes`, `tables`, `checks` | What to fill and check on the slide, below |

## Slide groups
A `duplicate` rule copies its slide once per item, and the copies follow the template slide. With several
per-item slides (figures, notes, promo) that gives all figures slides, then all notes slides. Rules with the same
`group` are copied together instead, item by item:

```yaml
slides:
  - {for_each: stores, duplicate: true, group: store, label: "{{name}}", match: {title: "Store {{name}}: figures"}}
  - {for_each: stores, duplicate: true, group: store, label: "{{name}}", match: {title: "Store {{name}}: notes"}}
  - {for_each: stores, duplicate: true, group: store, label: "{{name}}", match: {title: "Store {{name}}: promo"}, when: "{{promo}}"}
```

With the stores North (with a promo), South (without) and East (with), the deck gets North figures, notes, promo,
South figures, notes, East figures, notes, promo, at the place of the first template slide. Each item's slides
follow the order of the template slides in the deck; keep them next to each other in the template (a slide between
them ends up after the group). The first item that has a slide fills the template slide itself (so it keeps its
speaker notes), and a template slide that no item gets (`when`) is removed and flagged `slide_removed` (info).
Two layouts of one slide (one campaign or two) are two template slides with the same title, told apart by
`contains` and `lacks` and chosen per item by `when`:

```yaml
  - {for_each: stores, duplicate: true, group: store, match: {title: "Store {{name}}: promo", contains: "SECOND PROMO"}, when: "{{two_promos}}"}
  - {for_each: stores, duplicate: true, group: store, match: {title: "Store {{name}}: promo", lacks: "SECOND PROMO"}, when: "{{one_promo}}"}
```

Every rule of a group must list the same `for_each`. An empty list keeps the template slides as they are
(`no_items`).

## Finding a box: `find`
All the keys given must hold: `text` (the box's whole text, trimmed), `starts_with`, `contains`, `pattern` (a
JavaScript regular expression on the trimmed text), `alt_pattern` (a regular expression on the alt text, the
description PowerPoint and Google Slides keep for a box or picture; with it pictures are found too), and `near`: another `find`, whose first match is the anchor;
of the boxes that match the rest, the closest one to the anchor is taken (of boxes stacked on one spot, the
visible top one). `{near: {text: "Summary"}}` alone is the box closest to the box that reads "Summary".

```yaml
find: {pattern: "^(?!Prices).{60,}"}                         # the long sentence that is not the footnote
find: {starts_with: "Campaign Information", near: {starts_with: "MOST PERFORMING"}}
```

## Boxes: `shapes`
| Key | Meaning |
|-----|---------|
| `find` | The box(es), above. Every match is filled |
| `variant` | Of the boxes or pictures `find` matches, keep the one whose alt text is this text and remove the others: one picture per item, such as a flag or logo per store, stacked in the template (`find: {alt_pattern: "^flag "}`, `variant: "flag {{name}}"`). None with that alt text: all are kept and `shape_missing` is flagged |
| `text` | Replace the whole text; the first paragraph's formatting is kept, a line break starts a copy of it |
| `replace` | `{pattern, with}`: in every paragraph whose text matches, replace the match |
| `paragraphs` | Fill single paragraphs, below |
| `anchor` | `top`, `middle` or `bottom`: where the text sits in the box (a template's centred box with a shorter text would float) |
| `inset_top` | Space above the text: EMU, or `"0.25in"`, `"0.6cm"`, `"18pt"` |
| `space_before` | Points of space before the first paragraph |
| `underfill` | Also flag (`text_underfill`, info) a text much shorter than the template's: the box keeps an empty part |
| `flag_if_changed` | A message flagged (`text_changed`) when `text` changes the box, e.g. a picture next to it may now be stale; `{{old}}` and `{{new}}` are the texts |
| `required` | As for slides: flag `shape_missing` when no box matches |
| `optional` | A missing value keeps the template's text without a flag |

### `paragraphs`
Each item picks one paragraph with exactly one of:

| Key | Picks | Writes |
|-----|-------|--------|
| `index` | the paragraph with that number | its whole text |
| `starts_with` | the first paragraph that starts with the text | its whole text |
| `after` | the first paragraph that starts with the label (case-insensitive, any spacing; `Topic:`, or a run such as a bold `Store A`) | the text after the label, in the run that held it, so a bold value stays bold |
| `section` | a labelled section: the label's paragraph and the paragraphs below it up to the next `section` label of the same box | the section's text, inline after the label or one paragraph per line below it, reusing the body paragraphs |

and `text` (what to write), or `expect` with `message` (a list of texts the paragraph must contain; `text_mismatch`
when it does not, e.g. a benchmark the template quotes). `required` and `optional` work as for boxes
(`paragraph_missing`).

## Tables: `tables`
```yaml
tables:
  - find: {contains: "Metric"}       # a text anywhere in the table
    label_column: 1                  # the column whose text names a row
    first_column: 2                  # where the values start
    rows:
      Metric: "{{columns}}"          # the header row can be filled too
      Units: "{{metrics.units}}"     # a list of cells, written from first_column on
      Returns: {values: "{{metrics.returns}}", required: "{{metrics.has_returns}}"}
```
A row label may hold references (`"{{store_code}}"`). A cell value is a number (formatted like the template
cell: `$1,844`, `14.20%`, `7x`; percent values are ratios), a text, `null` (written `-`), or
`{"value": ..., "format": "0.00%"}` (the format is used when the template cell holds no number). A row the table
does not have is flagged `table_row_missing` unless `required` is false or a reference to an empty value.
A cell value `{"value": ..., "fill": "#63BE7B"}` also colours the cell (see below).

### Cell colours: `colors`
A table rule may colour cells by their numbers, as a heat map. `rows` is then optional, so a rule with only `find`
and `colors` colours a table filled by a `{{table:key}}` mark; `label_column` (default 1) and `first_column` are
only needed with `rows`. The colours are set once every text of the deck is written, so they follow the numbers
the cells show.

```yaml
tables:
  - find: {contains: "Segmentation"}
    colors:
      - columns: "2-11"                          # 2, [2, 4, 7] or "2-11"
        skip_rows: ["All"]                       # the total row is neither coloured nor counted
        scale: ["#FFFFFF", "#63BE7B"]            # white (lowest) to green (highest)
      - columns: 12
        scale: ["#F8696B", "#FFEB84", "#63BE7B"] # red, yellow, green
        min: -10                                 # fixed ends: -10% and lower red, 10% and higher green
        mid: 0
        max: 10
```

| Key | Meaning |
|-----|---------|
| `columns` | The columns to colour: a number, a list, or a range `"2-11"` |
| `scale` | Two colours (lowest, highest) or three (lowest, middle, highest), `#RRGGBB` or `RRGGBB`. Numbers between get a blend |
| `per` | `column` (default): each column is its own scale. `table`: one scale over all the columns of the rule |
| `min`, `max` | Fixed ends of the scale, numbers as the cells show them (`14.2` for `14.20%`, `1844` for `$1,844`); a number beyond is the end colour. Default: the lowest and highest number |
| `mid` | With three colours: the number that gets the middle colour (default halfway between the ends) |
| `first_row`, `last_row` | The rows to colour, counted in the filled table (default from 2, after the header, to the last) |
| `skip_rows` | Row labels (the text in `label_column`, any case) neither coloured nor counted, such as a total row |

The number of a cell is read from its text: `$1,844`, `14.20%`, `-7x`, `Rp1,000`. A cell without a number (`-`,
`n/a`, `INPUT MANUAL`, a header such as `Q1`) and a merged-over cell are not coloured. When all the numbers of a
column (of the rule with `per: table`) are the same, or there is only one, its cells are not coloured: they keep
the template's fill. A cell whose value gave its own `fill`
keeps it (its number still counts). A colour sets the cell's solid fill and replaces the template's fill of that
cell; the text keeps its colour. When the table is not on the slide, `table_missing` is flagged once.
`read` skips `colors`.

## Checks: `checks`
```yaml
checks:
  - find: {pattern: "^\\d+%$"}
    code: chart_labels_manual
    message: "{{count}} chart label(s) ({{texts}}) have no data source. Check them by hand."
  - find: {starts_with: "Campaign Information"}
    stacked: true                    # count only boxes lying on top of another one
    severity: info
    message: "{{count}} older box(es) sit under the visible ones."
```
A check flags (`severity` `info`, `warn` (default) or `error`) when boxes match; `{{count}}` and `{{texts}}` are the
matches.

## Reading a deck with `read`
`read` goes through the same slides, boxes, paragraphs and table rows as `fill`, found the same way. Wherever a
write is a lone reference such as `"{{headline}}"`, it reads the text there and puts it at that path in the
result (relative to the item in a `for_each` rule), so the result has the shape of the values `fill` takes:

| Write | What `read` returns at the path |
|-------|---------------------------------|
| `text` of a box | the box's whole text, its paragraphs joined with a line break, trimmed |
| `paragraphs` with `index` or `starts_with` | that paragraph's whole text |
| `paragraphs` with `after` | the text after the label in that paragraph, trimmed |
| `paragraphs` with `section` | the section's text: what follows the label in its own paragraph and the paragraphs below it up to the next `section` label of the box, joined with line breaks, trimmed (the text `fill` replaces) |
| `replace` `{pattern, with}` | the first match of the pattern in the box |
| table `rows` | the list of cell texts of that row from `first_column` on (a cell's paragraphs joined with a space, trimmed) |

The text of a paragraph joins its runs, and a line break inside a paragraph becomes a line break. Where several
boxes or slides match, the first one is read. A `duplicate` rule is matched with the item's values, as a filled
deck has one slide per item.

`read` skips what says nothing about where a value sits: writes whose text is not a lone reference (such as
`"USD 1 = {{rate}}"`), `expect`, `checks`, `flag_if_changed`, `variant`, the table `colors` and the layout keys
(`anchor`, `inset_top`, `space_before`, `underfill`). A rule with nothing to read is skipped too.

`group` changes nothing for `read`: each rule is read per item, its slide matched with the item's values. `when`
skips an item whose value is empty when the values hold that value; when they do not (the read values have only
the names), the slide is read where the deck has it and a missing one is not flagged.

`values` holds only what the map needs to choose slides and items: the lists named by `for_each`, with the fields
used in `match`, `label`, `find` and row labels (`{stores: [{name: "Kemang"}, {name: "Dago"}]}`). The items keep
these fields and get the texts read. A slide, box, paragraph or table row the deck lacks is left out and flagged
(`slide_missing`, `shape_missing`, `paragraph_missing`, `table_missing`, `table_row_missing`), and `required` works
as for `fill`.
