# pptx-template operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `pptx-template.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `fill` | Fills a .pptx template with values and saves a new deck, keeping the template's fonts, colours and layout: {{key}} marks in texts, {{list:key}} for one paragraph per item, {{table:key}} for one table row per item, and an optional template map (YAML/JSON) for decks without marks. Returns QC flags (text that may overflow, [QC] fields, slides or boxes not found) and the table cells that differ from the template | **template**, values, map, output_name, if_exists |
