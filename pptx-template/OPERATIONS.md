# pptx-template operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `pptx-template.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `fill` | Fills a .pptx template with values and saves a new deck, keeping the template's fonts, colours and layout: {{key}} marks in texts, {{list:key}} for one paragraph per item, {{table:key}} for one table row per item, and an optional template map (YAML/JSON) for decks without marks. Returns QC flags (text that may overflow, [QC] fields, slides or boxes not found) and the table cells that differ from the template. With `report_unchanged`, also the texts left as the template has them that still name a month, a year or figures | **template**, values, map, output_name, report_unchanged, if_exists |
| `read` | Reads the texts of a .pptx deck from the places a template map names, the inverse of fill with the same map: every value fill would write from a lone {{path}} reference (a box's text, a paragraph, the text after a label, a section, a pattern match, a table row) comes back at that path, so the result has the shape of the values fill takes. Nothing is written. Returns the values, flags for slides, boxes, paragraphs and table rows not found, and the slide count | **template**, **map**, values |
