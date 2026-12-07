# Audit M-Z, batch 2: AI, model, search and reference plugins

Plugins: mistral, ollama, openai, openai-audio, openai-images, stability-ai, stable-audio, replicate, replicate-video, runway, minimax-video, web-search, news-api, open-meteo, wikipedia, youtube-transcript.
Fixtures and fakes only: 0 real model or network calls. Versions are not bumped here.

| Plugin | Finding | Fix |
|---|---|---|
| replicate-video | High: output downloads fetched any public https URL a model returned (the plugin fetched arbitrary hosts). Medium: 402 (no credit) was a generic error | Downloads restricted to `replicate.delivery` plus `REPLICATE_EXTRA_DOWNLOAD_HOSTS` (same guard as replicate); 402 is `permission_denied`; +4 tests; README |
| runway | Medium: paid generation tools had no `pay` effect, so an agent could spend credits unasked | `withToolEffects` (5 `pay`, 4 `read`); +2 tests; README credentials and agent policy |
| minimax-video | Medium: same missing `pay` effect | `withToolEffects` (`generate_video`, `generate_hailuo_video` are `pay`); +2 tests; README |
| openai-audio | Medium: `insufficient_quota` mapped to `rate_limited` (a billing error treated as a waiting problem) | `permission_denied`, same as openai; +1 test; README |
| stability-ai | Medium: `upscale_creative` could run 480 s against a 360 s manifest limit, losing the job id after credits were spent | Creative poll cap 150 s (worst case about 330 s); README says to use `wait: false` and `get_result`; Credentials and Scopes |
| ollama | Medium: 600 s timeout with 2 retries equals the whole 1800 s host timeout | `maxRetries: 1`; +2 tests; README |
| mistral | Low: README gaps; no tests for 429 on a paid call, redaction, local upload refusal, bad input | +3 tests; README |
| web-search | Low: no tests for key redaction in errors, argument validation, Brave news cap | +3 tests; README |
| news-api | Low: no tests for 3 error mappings and redaction | +2 tests; README (production needs a paid NewsAPI plan; the free plan terms forbid it) |
| youtube-transcript | Low: caption size cap and argument validation untested. Official API only; works only for videos the signed-in account can edit | +2 tests; README Scopes, Pricing, Agent policy |
| openai, replicate | No findings | none |
| openai-images, stable-audio, open-meteo, wikipedia | Low: README sections | README only |

## Not done, and why
- `query_usage` (runway) cannot validate its date format locally: `shared/lib` params have no `pattern` or `format` support (Lane 1, optional). Runway returns 400.
- openai-images and mistral allow paid generation for agents by default (README states the catalog policy); no per-call cost cap.
- open-meteo free tier is non-commercial; commercial use needs a paid plan the plugin does not support (CC BY 4.0 credit required).
- youtube-transcript is not a "transcript of any public video" tool (YouTube only allows download for owned videos); beta is the honest label.
- Pricing tables in AI plugin READMEs go stale quickly; review periodically.
