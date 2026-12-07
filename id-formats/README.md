# id-formats

**Status:** stable · **ToS risk:** none. Local only and deterministic; checked against hand-written cases and the example ran live on 2026-12-07. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for the **Indonesian data formats** every business meets in
invoices, receipts and customer lists: amounts in words (terbilang), Rupiah formatting, phone numbers written ten
different ways, NPWP and NIK. It runs **fully offline**: no account, no network, no secrets. It checks the **shape**
of a value only; it never asks a government service whether a number exists.

## Features
| Operation | What it does |
|-----------|--------------|
| `terbilang` | An amount in Indonesian words: `1250000` becomes "satu juta dua ratus lima puluh ribu rupiah". Up to 2 decimals ("koma"), negative as "minus". |
| `format_amount` | Money the way a country writes it: "Rp 1.250.000" (`id-ID`) or "IDR 1,250,000" (`en-US`), any currency code. |
| `normalize_phone` | Phone numbers in any writing to one `+62` form, with `valid`, `type` (mobile, landline, foreign) and a plain-words reason when not valid. Up to 1000 at once. |
| `check_npwp` | NPWP of 15 digits (shown as `01.234.567.8-901.000`) or the new 16 digits. Up to 1000 at once. |
| `read_nik` | The area codes, birth date and gender written inside a 16-digit NIK, and whether they make sense. Up to 1000 at once. |

Full reference: [OPERATIONS.md](OPERATIONS.md). To turn area codes into names, use the `wilayah-indonesia` plugin.

## Privacy
NIK and phone numbers are personal data (UU PDP 27/2022). Everything is computed in memory on this computer and
nothing is stored, logged or sent anywhere. Use `read_nik` only on numbers you are allowed to process.

## Limits
- Phone checks use length and prefix rules only (a mobile number starts with 8 after the country code and has 9 to 12
  digits); a "valid" number may still not be in service. Foreign `+` numbers are kept as written, `valid: null`.
- A NIK's year has two digits, so it is read as 20xx unless that would be in the future, then 19xx. A person born
  before 1925 may be read wrongly.
- `terbilang` works up to just under one quadrillion.

## Installation
```bash
graphrt plugin install id-formats
```
Requires Node.js 20 or newer (with full ICU, the default) and graphrt 0.7.0 or newer.

## Environment variables
None. No network access and no secrets are requested.

## Credentials
None.

## Scopes
None.

## Pricing
Free. Nothing is sent anywhere.

## Quick start
```bash
graphrt run id-formats/example.yaml --plugins .
```

## Agent policy
All five operations are tools with effect `read`; none needs an opt-in or an allowlist. There is no `api_request`,
file access or callback URL.

## Errors
| Kind | When | What to do |
|------|------|------------|
| `invalid_input` | No value given, more than 1000 values, an amount that is not a plain number or is too large, a bad currency code or locale. The message names the field. | Fix the value in the message. A value that is merely wrong (a bad NIK) is not an error: it comes back with `valid: false` and a reason. |

## License
Apache-2.0
