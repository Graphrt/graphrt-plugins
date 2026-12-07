# Audit M-Z, batch 1: data, storage and vector plugins

Plugins: mongodb, mysql, neo4j, onedrive, pinecone, postgres, qdrant, redis, s3, sftp, snowflake, sql-lint, sqlite, state-store, supabase, weaviate.
No real model or network calls were made (fixtures and fakes only: 0 model calls). Versions are not bumped here; that happens in the last M-Z batch.

| Plugin | Finding | Fix |
|---|---|---|
| mongodb | Medium: a failed write after a network loss or timeout was `retryable: true`, so a node retry could repeat an insert or delete | Writes (and `$out`/`$merge` aggregates) now fail with `retryable: false` and "may or may not have been applied"; +2 tests; README credentials, pricing, agent policy |
| mysql | Low: `explain` formats and `describe_table` untested; README gaps; timeout above 110 s ends as `cancelled` | +3 tests; README; manifest/definition version mismatch (0.1.0 vs 0.1.1) left for the bump pass |
| neo4j | Medium: tools carried no `effects` | `withToolEffects` (read / write); README scopes; +1 test |
| onedrive | High: agent `api_request` could GET any Graph path the token covers (mail, calendar, shares, file content). Medium: agent `upload_file` replaced existing files by default | Agent `api_request` limited to drive paths (`ONEDRIVE_TOOL_API_EXTRA_PATHS` to extend), `.../content` blocked; agent uploads default to `fail` on conflict; +2 tests; README |
| pinecone | Medium: no tool `effects` | `withToolEffects`; README scopes; +1 test |
| postgres | Medium: no tool `effects`; `execute` did not declare its opt-in env in the manifest | `withToolEffects`, `toolOptInEnv`; README credentials/scopes/agent policy; +1 test |
| qdrant | Medium: no tool `effects` | `withToolEffects`; README; +1 test |
| redis | Medium: `mget` read every value before applying the result cap (memory); collection reads cut oversized values silently; `zadd` accepted a blank score as 0; `command` name allowed `\|` | Streaming cap with `omitted_keys`; `values_truncated` flag; score validation (`+inf`/`-inf` accepted); name check; `maintNotifications: "disabled"` for ioredis 6.1; +8 tests; README |
| s3 | Medium: `delete_object` without `version_id` was retried after an unknown outcome (extra delete markers); `range` accepted `bytes=-` | Non-idempotent, `retryable: false`; strict range pattern; +10 tests; README (IAM actions per operation) |
| sftp | Medium: a connection lost during upload, make_directory or delete_path was retryable | Writes after connect are `retryable: false` with a "list the path first" hint; +4 tests; README agent policy |
| snowflake | No code defects (allowlist lexer guard, host pinning, handle ownership) | README credentials, agent policy, errors, pricing |
| sql-lint | Medium: deeply nested SQL crashed with an uncaught `RecursionError`; no input size cap | 500 000 character cap (`invalid_input`), `RecursionError` becomes a `parse_error` issue; +3 tests; README |
| sqlite | Low: README gaps; two statements on one line | README (credentials, pricing, agent policy, timeout cap) |
| state-store | No code defects | README credentials, pricing, agent policy |
| supabase | Low: a malformed `SUPABASE_URL` gave a bare "Invalid URL" | Clear message that names the expected shape; test extended |
| weaviate | Medium: `count_objects` / `search_objects` returned `0` / `[]` when the server answered 200 without data. Low: empty `near_*` gave invalid GraphQL | `api_error` with a plain message; `invalid_input` for empty vectors/text; +5 tests; README scopes |

## Not done, and why
- `withToolEffects` is not added to mysql, sqlite, sftp, snowflake, supabase, weaviate, redis, state-store: nothing there sends or pays, the opt-in gates already exist, and the effects raise `min_graphrt_version` to 0.7.0. Decision for the owner.
- sftp: remote paths have a symlink race inside `SFTP_ROOT`; a chrooted account is the real boundary (documented).
- s3: uploads are buffered (cap 100 MiB) because SigV4 needs the body hash; only tested live against MinIO.
- weaviate: Weaviate Cloud switches GraphQL off on 2027-05-01; `search_objects` and `count_objects` must move to the REST Search API before then.
- postgres/mysql/neo4j: a statement guard is a backstop; the least-privilege database account is the real boundary (documented).

## Needs Lane 1
- Move `tool-path-policy.mjs` (now copied in weaviate and onedrive) to `shared/optional` or `shared/lib`; other plugins with broad `.default` tokens should use it.
- `validateArguments` in `shared/lib/params.mjs` ignores `minItems`.
- Catalog `node` requirement for sqlite is `>=20`, the plugin needs 22.13.
