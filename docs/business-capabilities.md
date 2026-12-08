# Business capabilities: gap analysis and priorities

Lane 4 research (2026-12-07). Question: which capabilities would business people, from a small shop (UMKM) to an
enterprise, in Indonesia and elsewhere, want from Graphrt plugins that the catalog does not give them yet?

## 1. What the catalog covers today (160 plugins)

| Area | Plugins |
|------|---------|
| Payments and billing | `midtrans`, `xendit`, `stripe`, `paypal`, `document-templates` (invoice and other documents, local) |
| Marketplaces and commerce | `shopee-api`, `lazada`, `tiktok-shop-api`, `shopify`, `woocommerce` |
| Logistics | `biteship`, `rajaongkir`, `shipper` |
| CRM and sales | `hubspot`, `salesforce`, `pipedrive`, `zoho-crm`, `apollo`, `hunter`, `zerobounce`, `qontak` |
| Messaging and email | `whatsapp-api`, `fonnte`, `wablas`, `line-messaging`, `telegram-bot`, `slack`, `discord`, `microsoft-teams`, `email`, `gmail-api`, `microsoft-graph`, `resend`, `sendgrid`, `brevo`, `mailchimp`, `twilio`, `vonage` |
| Work management | `asana`, `clickup`, `jira`, `linear`, `trello`, `todoist`, `notion-api`, `airtable-api` |
| Files, sheets, docs | `google-sheets`, `google-docs`, `google-drive`, `onedrive`, `dropbox`, `excel-csv`, `pdf-tools`, `pptx-template`, `ocr-tesseract`, `business-templates` (prompts) |
| Marketing and analytics | `google-ads`, `meta-ads`, `tiktok-ads`, `google-analytics`, `google-search-console`, `google-business-profile-api`, social plugins |
| Data and SQL | `postgres`, `mysql`, `sqlite`, `duckdb`, `bigquery`, `snowflake`, `clickhouse`, `mongodb`, `redis` and others |
| Indonesia reference data | `libur-nasional`, `wilayah-indonesia`, `bps`, `bmkg`, `currency-rates` |
| AI | `openai`, `anthropic`, `gemini`, `mistral`, `groq`, `deepl`, speech, image and video plugins |

## 2. Gaps

A business person asks for outcomes ("what do I owe in tax this month", "which payments in my bank statement
have no invoice", "what will sales be next quarter"), not for API calls. The catalog has the pipes (sheets, SQL,
CRM) but almost nothing that **computes** the business answer, and no connector to accounting, HR, e-signature
or helpdesk software.

| # | Gap | Examples a user would name |
|---|-----|----------------------------|
| G1 | Money maths: loans, installments, margin, break-even, NPV/IRR, runway | "cicilan 36 bulan", "harga jual supaya margin 30%" |
| G2 | Indonesian tax calculators | PPN, PPh 23, final UMKM 0.5%, invoice totals with tax |
| G3 | Forecasting and KPI reporting | next 3 months sales, MoM/YoY, target vs actual, outliers |
| G4 | Bank / ledger reconciliation | match bank mutations to invoices |
| G5 | Indonesian data formats | +62 phone numbers, NPWP/NIK format, terbilang, Rupiah formatting |
| G6 | Accounting connectors | Accurate, Jurnal, Xero, QuickBooks, Zahir |
| G7 | HR and payroll connectors | Talenta, Gadjian, BambooHR |
| G8 | E-signature | Privy, VIDA, DocuSign, Mekari Sign |
| G9 | Helpdesk and customer support | Zendesk, Freshdesk, Intercom |
| G10 | POS | Moka, Pawoon, Square |
| G11 | Marketplaces | Blibli (Tokopedia now runs on TikTok Shop, already covered) |
| G12 | Approval workflow | "ask a manager before paying" |
| G13 | e-Faktur / Coretax | tax invoices |
| G14 | Missing actions in existing plugins | see section 5 |

## 3. Scoring

Impact (1-5: how many business users, how often) x Effort (5 = small) x API availability (5 = official, open,
documented, testable without a paid account). A plugin we cannot test end to end cannot honestly be `stable`
(see `plugin-status.json`: stable means "verified end to end with real use").

| Gap | Impact | Effort | API / testability | Score | Decision |
|-----|-------:|-------:|-------------------|------:|----------|
| G3 forecasting + KPI | 5 | 4 | 5 (local, deterministic) | 100 | **Build** `forecast`, `kpi-analytics` |
| G1 money maths | 5 | 5 | 5 (local) | 125 | **Build** `finance-calc` |
| G2 tax calculators | 5 | 4 | 5 (local; rates are data) | 100 | **Build** `id-tax` (see limits) |
| G4 reconciliation | 5 | 3 | 5 (local) | 75 | **Build** `reconcile` |
| G5 data formats | 4 | 5 | 5 (local) | 100 | **Build** `id-formats` |
| G9 helpdesk | 4 | 4 | 4 (official REST, trial accounts) | 64 | Next batch, `beta` until a live account check |
| G6 Xero / QuickBooks | 4 | 3 | 4 (official OAuth2, sandboxes) | 48 | Next batch, `beta` |
| G6 Accurate / Jurnal | 5 | 2 | 3 (official; Accurate OAuth 2.0 or API token, Jurnal/Talenta use Mekari HMAC-SHA256; paid accounts) | 30 | Later, needs a test account |
| G7 Talenta / Gadjian | 4 | 2 | 2 (partner approval, HMAC) | 16 | Later |
| G8 e-signature | 4 | 3 | 2 (Privy/VIDA partner contracts; DocuSign JWT consent) | 24 | Later |
| G10 POS | 3 | 3 | 2 (partner programs) | 18 | Later |
| G11 Blibli | 3 | 2 | 2 (seller API on request) | 12 | Later |
| G12 approvals | 3 | 2 | 5 | 30 | Needs a host feature (human-in-the-loop node); not a plugin |
| G13 e-Faktur / Coretax | 5 | 1 | 1 (no public API for taxpayers; only PJAP vendors) | 5 | Not now |

The five local capabilities rank highest on the product of impact, effort and availability. They also need no
credentials, no network, and no paid account, so they can be tested end to end and released as `stable`.

### Why the API connectors are not first
- A connector marked `stable` without a live check against a real account would be a claim nobody verified. Per
  the repo's own definition, such plugins ship as `beta` until someone runs them against a sandbox. Release
  scheme question for the owner: do new credentialed plugins go out as `1.0.0` with status `beta`, or wait?
- Several Indonesian vendors (Accurate, Jurnal, Talenta, Privy) gate their API behind paid plans or partner
  approval, so we cannot even run an invalid-credential check against realistic responses.

## 4. Limits we chose on purpose
- **PPh 21 (TER) is not included.** The monthly effective-rate tables (PMK 168/2023, categories A, B, C, 40 to 44
  brackets each) must match the official annex exactly, and I could not confirm every bracket from an official
  source in this research. A wrong payroll tax is worse than no calculator. Revisit with the annex checked in.
- `id-tax` only ships rules that are stable and short, always reports the rate and the legal basis it used, accepts
  a `rate_percent` override, and says it is a calculator, not tax advice.
- No `e-Faktur`: there is no public taxpayer API.

## 5. Missing actions in existing plugins (candidates, not done here)
Plugin owners (Lanes 2 and 3) decide; listed so they are not lost.
- `google-sheets`: a typed "append rows from objects" that matches by header exists; a pivot/summary is better served
  by `kpi-analytics` over the rows.
- `midtrans`, `xendit`: a reconciliation-friendly "list settlements" read (feeds `reconcile`).
- `shopee-api`, `lazada`, `tiktok-shop-api`: income / settlement reports (feeds `reconcile`, `kpi-analytics`).
- `biteship`, `shipper`: bulk tracking of many waybills in one call.

## 6. Implementation plan
Batch 1 (this lane, in order, one open PR at a time): `finance-calc`, `id-tax`, `id-formats`; batch 2: `forecast`,
`kpi-analytics`, `reconcile`. All are `localOnly` (no network, no secrets), hand-written, version `1.0.0`, status
`stable`, with table-driven tests against hand-checked numbers. Generic: nothing client-specific, currency and
locale are parameters.

## 7. Connectors (beta), in the order of the plan
The owner decided the business-app connectors are built now as **beta** (`1.0.0-beta.N`, status `beta`). Each README
ends with "To become stable": the test account someone must run it against once. Tests use fixtures from the
vendor's published API description or reference.

| Plugin | Status | Needed to reach stable |
|--------|--------|------------------------|
| `xero` | beta | a free Xero Demo Company with a Custom Connection or an access token |
| `quickbooks` | beta | a free QuickBooks sandbox company with an app and refresh token |
| `zendesk` | beta | a Zendesk trial or sandbox account with API token access |
| `freshdesk` | beta | a Freshdesk free trial account with an API key |
| `accurate` | beta | an ACCURATE Online trial database with a developer app and OAuth tokens |
| `talenta` | beta | a Talenta sandbox company with a sandbox Mekari Developer application |
| `docusign` | beta | a free DocuSign developer sandbox account with an integration key (RSA keypair), user consent and a test template |
| `dropbox-sign` | beta | a free Dropbox Sign account with an API key (test mode) |

### E-signature
The owner chose DocuSign first, then Dropbox Sign. Both are built from their published OpenAPI descriptions; sending and
cancelling are opt-ins for agents, and agent sends also need approved recipients.

### Jurnal (Mekari): postponed
- **Status:** not built. The owner will obtain the specification.
- **Why:** on 2026-12-08 `developers.mekari.com` answered 403 even from the owner's Chrome, `api-doc.jurnal.id` showed
  "Under Maintenance", and the only public Jurnal page found (the help center) names the docs site but not the endpoints.
  Writing endpoints from memory would give a connector nobody can verify.
- **How to continue:** get the Jurnal Postman export or OpenAPI document (from the Mekari Developer Center once signed in,
  or from Jurnal support), then build `jurnal` the way `talenta` was: the Mekari HMAC signing helper already exists in
  `talenta/lib/mekari-hmac.mjs` (Jurnal uses the same Authorization header and `date request-line` signature), the base
  URL and scopes come from the export, and fixtures come from its examples.
- **Planned operations (read first):** list and get sales invoices, purchase invoices, customers, vendors, products,
  accounts and payments; trial balance and profit and loss reports. Writes later, behind an opt-in: create a customer and
  create a sales invoice. API limits per the Jurnal help center: 2,000 calls a month and 40 a minute on every plan.
