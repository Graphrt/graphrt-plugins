# pii-mask

**Status:** beta · **ToS risk:** none. Local and deterministic; unit-tested with invented data and run end to end through graphrt with a scripted model, not yet used on a client's real data. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that keeps personal data away from an AI model. Before the
model, `mask` swaps every email, phone number, NIK, NPWP, card number and bank account number (and any field, word or
pattern you list) for a token such as `[EMAIL_1]`. The model works with the tokens. After it, `unmask` puts the real
values back in its answer. Everything runs **on this computer**: no model, no network, no account, no secrets.

```
raw data ──► mask ──► guard ──► model ──► unmask ──► answer with real values
                │                              ▲
                └── token map (memory only) ───┘
```

## For business users: what you get
- The model never sees the personal values, only tokens. Two mentions of the same person get the same token, so the
  model can still tell that "Budi" in line 1 and line 5 is one person.
- A safety net: the `guard` step stops the run with a clear message if any personal data is still in what is about
  to reach the model.
- The list of what counts as personal data is yours: you add fields, names and patterns in a small YAML file kept next
  to the workflow, with no code.
- Nothing is saved. The link between a token and the real value exists only in memory while the run is going.

What it cannot do: it recognises **shapes** (an email looks like an email, a NIK has 16 digits laid out like a NIK),
not meaning. A person's name or an address in free text has no shape, so list them as `terms` or flag the field in
your data. Always read the first runs on your own data. See [Limits](#limits).

## Features
| Operation | What it does |
|-----------|--------------|
| `mask` | Text or a record/table in, the same with tokens out, plus `vault` (the handle of the token map) and `counts` per type. The token map itself is **not** an output. |
| `unmask` | Puts the real values back where tokens stand, in text or a record. Unknown tokens are left alone and listed; `strict: true` fails on them; `forget: true` deletes the map afterwards. |
| `guard` | Fails the run when personal data is still in the input (`mode: fail`, the default), or reports it (`mode: report`) so a workflow can branch. |

Full reference: [OPERATIONS.md](OPERATIONS.md).

Built-in detectors (`detect` picks a subset): `email`, `phone` (Indonesian mobile and landline, and international with
`+` or `00`), `nik` (16 digits laid out like a NIK), `npwp` (formatted `01.234.567.8-901.000`, 15 digits, or the
number after the word NPWP), `card` (15 to 19 digits that pass the card checksum), `account` (a bank account number
after a word such as *rekening*, *no. rek*, *account no*). Tokens look like `[EMAIL_1]`, `[PHONE_2]`, `[NIK_1]`.

## For workflow authors
```yaml
- { id: mask, type: pii-mask.mask, text: "{{#start.complaint#}}", vault: "{{#sys.run_id#}}", config_file: pii.yaml }
- { id: check, type: pii-mask.guard, text: "{{#mask.data.masked#}}", config_file: pii.yaml }
- id: reply
  type: llm
  model: { provider: openai, name: gpt-4o-mini }
  prompt_template:
    - { role: user, text: "Reply to this customer: {{#mask.data.masked#}}" }
- { id: restore, type: pii-mask.unmask, text: "{{#reply.text#}}", vault: "{{#mask.data.vault#}}", forget: true }
```
Run the whole example, with a scripted model and no key, with `graphrt run pii-mask/example.yaml --plugins . --providers pii-mask/providers/providers.replay.yaml`
(see [Quick start](#quick-start)).

### Settings file
`config_file` is a YAML file next to the workflow. The same keys can be written in the node itself, and the node wins.
```yaml
detect: [email, phone, nik, npwp, card, account]   # default: all of them
allow: ["support@acme.co.id"]                       # exact values that may stay
fields:                                             # structured input: the whole value of these keys is masked
  customer_name: PERSON
  alamat: ADDRESS
terms:                                              # exact words, by type
  PERSON: ["Budi Santoso", "Siti"]
patterns:                                           # your own patterns; name becomes the token type
  - { name: EMPLOYEE_ID, regex: "EMP-\\d{6}" }
  - { name: PLATE, regex: "[A-Z]{1,2} \\d{1,4} [A-Z]{1,3}", flags: "i" }
```
Patterns may not use back-references or lookaround, repeat a group that already repeats (`(a+)+`), or match the
empty text; they are at most 200 characters. Custom rules win over built-in detectors when both match the same text.

### Structured data
Give `structured:` (an object or list, or its JSON text) instead of `text:`. Every text inside is scanned, and keys
named in `fields` are masked whole (numbers too; they come back as text). Keys of an object are not masked.

### Keeping the token map out of records
- The map is an in-memory object of the plugin process. `mask` returns only `vault`, a handle, and counts. Nothing the
  node returns, logs or raises contains a personal value: the `guard` message lists types, counts and places only.
- Use `vault: "{{#sys.run_id#}}"` (at least 16 characters, so another run cannot guess it) when several mask steps or an
  iteration must share tokens. Leave it empty for one random vault per mask step and pass `{{#mask.data.vault#}}` on.
- A vault is forgotten after `ttl_minutes` without use (default 60), when `unmask` runs with `forget: true`, and when the
  plugin process restarts. Then `unmask` fails with `vault_unavailable` rather than guessing.
- **What is still recorded:** the input of the mask step (it is the raw data, so it is in whatever recorded it, such as
  the start input; use `--store-inputs` deliberately) and the output of `unmask` (it holds the real values by purpose).
  Keep `unmask` as the last step before saving or sending, and do not feed its output to a model.
- The guard is a node you put in the workflow, so it protects only the models behind it; put one before every model
  node.

## Limits
- Detection is by shape. Names, addresses and free-form identifiers need `terms`, `fields` or `patterns`.
- A phone number or NIK-like number that is not laid out like one (a typo, a missing digit) is not found.
- A bank account number is found only after a word that says what it is (*rekening*, *account no*, ...).
- A token is exact: `0812-3456-7890` and `+62 812 3456 7890` are two tokens, restored each as written.
- A 16-digit number laid out like a NIK is a `NIK` even when it is a card; one that is not laid out like a NIK and passes
  the card checksum is a `CARD`.
- If the input already contains text shaped like a token (`[EMAIL_1]`), `unmask` cannot tell it from a real one;
  `mask` reports `token_lookalikes_in_input`.
- A model may change a token it was given (`[EMAIL_1]` to `[email_1]` is handled; a changed number is not) or invent one;
  see `unknown_tokens` and `strict`.
- Up to 5 MB of text and 100 000 different values per run; 200 runs at once per plugin process.

## Installation
```bash
graphrt plugin install pii-mask
```
Requires Node.js 20 or newer and graphrt 0.8.0 or newer.

## Environment variables
| Variable | Required | What it does |
|----------|----------|--------------|
| `PII_MASK_CONFIG_DIRS` | No | Comma-separated folders, besides the workflow's own folder, from which `config_file` may be read. Unset: only the workflow's folder. |

## Credentials
None.

## Scopes
None.

## Pricing
Free. Nothing is sent anywhere.

## Quick start
```bash
graphrt run pii-mask/example-offline.yaml --plugins . --input "complaint=Halo, saya Budi Santoso (budi@contoh.test, 0812-3456-7890). Mohon bantu."
graphrt run pii-mask/example.yaml --plugins . --providers pii-mask/providers/providers.replay.yaml
```
The first needs no model: it masks, checks and restores a text. The second sends the masked text to a model that is
replayed from a committed recording, so it needs no key and costs nothing.

## Agent policy
All three operations are **node only**, so an agent (an LLM with tools) can never call them: it could otherwise ask for
the real values with `unmask`, or switch off `guard`. There is no tool, no network access, no `api_request` and no
callback URL. `config_file` is read only from the workflow's folder or `PII_MASK_CONFIG_DIRS`, after resolving links,
and only `.yaml` / `.yml` files up to 64 KiB.

## Errors
| Kind | When | What to do |
|------|------|------------|
| `invalid_input` | Neither or both of `text` and `structured`, a bad setting or pattern, a `config_file` outside the allowed folders, an input over the limits. The message names the field. | Fix what the message names. |
| `pii_detected` | `guard` found personal data in its input. The message gives types, counts and places, never values. | Run `mask` before the model and send its `masked` output; or add the value to `allow` when it may stay. |
| `vault_unavailable` | `unmask` has no token map for the `vault` (expired, forgotten, plugin restarted), or `strict` met a token the run never made, or too many runs at once. | Keep mask and unmask in one run; raise `ttl_minutes`; do not `forget` before the last restore. |

## License
Apache-2.0
