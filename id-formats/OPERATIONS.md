# id-formats operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `id-formats.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `terbilang` | Write an amount in Indonesian words for invoices and receipts, e.g. 1250000 becomes "satu juta dua ratus lima puluh ribu rupiah" | **amount**, currency_word, include_currency |
| `format_amount` | Format a number as money the way people in a country write it, e.g. 1250000 as "Rp 1.250.000" (id-ID) or "IDR 1,250,000" (en-US) | **amount**, currency, locale, decimals |
| `normalize_phone` | Turn phone numbers written any way (0812-3456-7890, +62 812 3456 7890, 62812...) into one clean +62 form and say whether each looks like a valid Indonesian mobile or landline number; checks the format only, not that the number is in use | phone, phone_list |
| `check_npwp` | Check that an NPWP has the right format (15 digits, or the new 16 digits) and show it in the standard layout; does not ask the tax office whether it is registered | npwp, npwp_list |
| `read_nik` | Read the area codes, birth date and gender that are written inside a 16-digit NIK and check they make sense; personal data, so use it only on numbers you are allowed to process, and it does not prove the NIK is issued | nik, nik_list |
