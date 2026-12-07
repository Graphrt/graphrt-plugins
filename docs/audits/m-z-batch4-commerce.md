# Audit M-Z, batch 4: commerce, payments, shipping, social and WhatsApp plugins

Plugins: midtrans, xendit, paypal, stripe, rajaongkir, shipper, shopee-api, shopify, woocommerce, wilayah-indonesia, tiktok-ads, tiktok-api, tiktok-shop-api, threads-api, x-api, youtube-api, qontak, wablas, whatsapp-web, social-publisher.
Fixtures and fakes only: 0 real model or network calls. Versions are not bumped here.

| Plugin | Finding | Fix |
|---|---|---|
| whatsapp-web | High: `send_file` URL download followed redirects to localhost, private networks and cloud metadata. Medium: playwright not pinned (quality gate) | Download uses the shared public-https fetch (every hop checked); playwright pinned to 1.65.1; README credentials/scopes/pricing; +2 tests; baseline line removed |
| shopify | High (likely, unverified live): list queries could exceed Shopify's 1000-point query cost (nested connections with `first` up to 250) | Page sizes capped (10 default, 20 max for products and orders; orders embed 10 line items); README sections; +4 tests |
| midtrans | Medium: `create_snap_transaction` never checked that `gross_amount` equals the sum of items | Local amount check before the request (whole numbers, quantity at least 1, total must match); +4 tests |
| xendit | Medium: `create_refund` could carry no payment reference and amount 0; `create_payout` amounts not checked positive | Both refused before the request, `create_refund.amount` min 0.01; +3 tests |
| wablas | Medium: media URLs accepted any scheme (Wablas fetches them); no text length caps | https only, no credentials in URL, length caps; +1 test |
| tiktok-ads | Medium: no tool effects on status and budget changes that spend money | `withToolEffects` (`write` + `pay`); +1 test; README scopes |
| tiktok-shop-api | Medium: `ship_package` took inconsistent shipment choices; signing verified against TikTok's worked examples | `checkShipmentChoice`; +3 tests; README production note |
| threads-api | Low: a failed container did not name its `container_id` | Error names it, not retryable; +1 test |
| social-publisher | Low: whitespace-only title passed the schema | Clear `invalid_input`; +1 assertion |
| paypal, stripe | Low: README sections; stripe README table broken; opt-in, idempotency, effects and node-only untested | README; +4 tests |
| woocommerce, wilayah-indonesia | Low: input guards untested; README sections | +6 tests; README |
| tiktok-api, qontak, x-api, youtube-api, rajaongkir, shipper | No code findings | none |

## Production verdicts (owner to decide)
- **whatsapp-web: not production.** Unofficial client of a personal account; WhatsApp terms forbid it and accounts get banned. Use whatsapp-api. Stays experimental.
- **wablas: not production.** QR-linked device mode is against WhatsApp terms; no idempotency key. Stays experimental, `tos_risk: high`.
- **qontak: keep experimental** until HMAC signing is accepted once by a real Mekari app.
- **shopee-api, tiktok-shop-api: keep experimental** until a real partner app or shop has run reads and one low-risk write (signing matches the documented examples, never accepted live).
- **tiktok-api: keep experimental.** Business API comment and DM endpoints come from a third-party client; unaudited apps can only post as `SELF_ONLY`; unattended agent posting conflicts with TikTok guidelines.
- **social-publisher: not yet.** Needs one live pass on the three platforms.
- **x-api:** every call is billed (pay-per-use); fair `medium` ToS rating.
- rajaongkir and shipper target current APIs (Komerce, Shipper v3); shipper `search_locations` parameter placement is unverified live.

## Not done, and why
- shopify cost caps and tiktok-shop-api endpoint versions need one real read on a store.
- `package.json` versus `definition.mjs` version mismatch: woocommerce (0.1.0 vs 0.2.0); fixed in the bump pass.
- Declarative params have no `pattern` or `format` (dates, phones): optional Lane 1.
