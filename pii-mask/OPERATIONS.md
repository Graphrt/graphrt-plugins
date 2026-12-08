# pii-mask operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `pii-mask.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `mask` | Replaces personal data in a text or a record with tokens like [EMAIL_1], on this computer and without a model: emails, phone numbers (Indonesian and international, one token however it is written), NIK, NPWP, card numbers, bank account numbers, person names and street addresses (found from the words around them, no model), plus the fields, words and patterns you list. The same value always gets the same token in one run. The token map stays in memory and is not an output; pass `vault` on to the restore step. Returns `masked`, `vault` and `counts` | text, structured, vault, ttl_minutes, config_file, detect, allow, fields, terms, patterns |
| `unmask` | Puts the original values back where tokens like [EMAIL_1] stand in a text or record (usually a model's answer), using the token map of the mask step. Tokens the map does not know are left as they are and listed in `unknown_tokens`. Its output holds personal data, so use it as the last step before saving or sending. Returns `restored`, `restored_count` and `unknown_tokens` | text, structured, **vault**, strict, forget |
| `guard` | Checks a text or record, with the same local detectors as `mask`, and stops the run when personal data is still in it. Put it right before a model node as a safety net. The message names the types, the count and where (a field path or a line), never the values. With `mode: report` it does not stop but returns `clean` and `findings`, to branch on. Returns `clean`, `total`, `counts` and `findings` | text, structured, mode, config_file, detect, allow, fields, terms, patterns |
