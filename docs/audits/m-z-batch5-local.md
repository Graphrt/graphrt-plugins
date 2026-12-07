# Audit M-Z, batch 5: local, media, document and browser plugins

Plugins: macos-notifications, ocr-tesseract, pdf-tools, pptx-template, qr-code, rss-reader, shell-exec, short-video, three-render, ui-render, web-browser, sql-lint (tests only), upwork (docs only).
No model or network calls. Versions are not bumped here.

| Plugin | Finding | Fix |
|---|---|---|
| shell-exec | High: node `env` denylist too narrow (`PATH`, `SHELLOPTS`+`PS4`, `GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`, `LD_*`, `EDITOR`, ...). High: the "agents may not run a replaceable program" check looked only at the file and its parent directory. Medium: agent `stdin` reached any allowed program. Low: `argPattern` with alternation compiled to a wrong regex | Wider env denylist (case-insensitive, prefixes); every ancestor directory checked; agent `stdin` needs `allowStdin: true` (behaviour change for existing agent rules); pattern validated alone; +22 adversarial tests |
| short-video | High: music file given to ffmpeg without protocol or demuxer whitelist (an HLS playlist renamed `.mp3` could read other local files). Medium: no total size cap on PNG-sequence overlays | `-protocol_whitelist file` and audio `-format_whitelist`; total byte cap; +2 tests |
| three-render | Medium: temp folders could leak when `mkdir` failed; PNG sequences were size-checked only after rendering (disk fill) | Cleanup always runs; refuses over 900 frames or 2e9 total pixels before rendering; `gl` pinned to `10.0.0-rc.1` (audit clean, 71 tests pass); +1 test |
| pdf-tools | Medium: `images_to_pdf` had no pixel cap (small PNG declaring a huge size) | Header check, 40 000 000 pixel cap before decoding; +1 test |
| ocr-tesseract | Low: password-protected PDF gave `plugin_error` | `invalid_input` with a clear message |
| rss-reader | Medium: URL with credentials gave a retryable `network_error` | Refused as `invalid_input` (password not echoed), URL length cap; +8 tests; README |
| ui-render | Medium: extremely deep nesting overflowed the stack with a technical error | `invalid_input` with a clear message; +1 test |
| pptx-template | No bugs. XXE, entity bombs and zip limits are sound; `report_unchanged` (0.4.0) untouched | +5 hostile-file tests |
| web-browser | Dependency not pinned | playwright pinned to 1.65.1 (lockfile consistent); README |
| sql-lint | Capability tests named only in Python | +7 Node protocol tests naming `sql-lint.check` and `sql-lint.compare` |
| macos-notifications, qr-code | README gaps (qr-code README had the wrong zxing-wasm version) | README |
| upwork | Version `1.0.0` with beta status (not tested with a real account); no `min_graphrt_version` | README; version question below |

`quality-baseline.json` is now empty (all four exceptions fixed).

## Not done, and why
- three-render: `gl@10.0.0-rc.1` is a release candidate. Move to the final 10.x when it ships. Plugin stays experimental (Linux only).
- shell-exec: `argPattern` is an admin-set regex, a catastrophic pattern can stall the event loop (input capped at 4096 characters).
- rss-reader needs Lane 1 in `shared/public-https-fetch.mjs`: DNS rebinding between check and request, feed URLs in HTTP error messages (can leak query tokens), `Retry-After` on 429.
- web-browser manifest has `permissions.secrets: true` with no secrets in use (generated manifest, to check).
- upwork: `1.0.0` conflicts with beta status; owner decision (use `1.0.0-beta.1` or promote after a live test).
