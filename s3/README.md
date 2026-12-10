# s3

**Status:** stable · **ToS risk:** none. SigV4 matches the AWS test vectors. All eight operations run live against real AWS S3 (ap-southeast-1) on 2026-12-10 in a temporary bucket: put from text and from a file, list, head, get as text and as a file, copy, a presigned URL that downloaded, and delete. A round trip against MinIO passed earlier (PR #37); R2 not tested. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **Amazon S3** and S3-compatible object storage
(Cloudflare R2, MinIO, Backblaze B2, Wasabi, ...). It talks to the S3 REST API directly. Requests are signed with
AWS Signature Version 4, implemented in [`lib/aws-sigv4.mjs`](lib/aws-sigv4.mjs) and checked against the official
AWS SigV4 test suite and the S3 documentation examples. No AWS SDK, no npm dependencies.

## Features
- **`list_buckets`**, **`list_objects`** (ListObjectsV2: prefix, delimiter "folders", `start_after`, pages of up to
  1000 keys with `next_cursor`). Keys are listed with `encoding-type=url` and decoded, so any key survives.
- **`head_object`:** size, content type, ETag, dates, storage class and `x-amz-meta-*` user metadata.
- **`get_object`:** `output: "file"` streams the object into `S3_DOWNLOAD_DIR` (size-capped, never overwrites a
  file); `output: "text"` returns at most `S3_MAX_TEXT_BYTES` as UTF-8 text with `truncated` and `total_bytes`
  (only that many bytes are requested, with a Range header). Optional `range` and `version_id`.
- **`put_object`:** from a file inside `S3_UPLOAD_DIR` or from `text`, with content type, cache control,
  content disposition, storage class, metadata and `only_if_absent` (`If-None-Match: *`).
- **`copy_object`:** server-side copy (up to 5 GB), keeping (`COPY`) or replacing (`REPLACE`) the metadata.
- **`delete_object`** and **`presign_get_url`** (node only, see Safety).
- Every operation is a node `s3.<operation>`; the agent tools are listed under Safety. Full reference:
  [OPERATIONS.md](OPERATIONS.md).

## Prerequisites
- Node.js >= 20
- graphrt with plugin support
- An access key with only the permissions your workflow needs, e.g. `s3:ListAllMyBuckets`, `s3:ListBucket` and
  `s3:GetObject` for read-only use, plus `s3:PutObject` / `s3:DeleteObject` for writes. On R2, create an API token
  with "Object Read only" or "Object Read & Write" for specific buckets.

## Installation
```bash
graphrt plugin install ./s3
```

## Environment variables
| Variable | Default | Meaning |
|----------|---------|---------|
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | (none) | Standard AWS credentials (session token for temporary credentials) |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_SESSION_TOKEN` | (none) | Used instead of the AWS_* ones when set, so R2/MinIO keys can live next to AWS keys |
| `S3_REGION` (or `AWS_REGION`, `AWS_DEFAULT_REGION`) | `us-east-1` | Signing region. `auto` for Cloudflare R2. |
| `S3_ENDPOINT` | `https://s3.<region>.amazonaws.com` | Origin of an S3-compatible service, e.g. `https://<account-id>.r2.cloudflarestorage.com` or `http://localhost:9000`. https only, except http for localhost. |
| `S3_FORCE_PATH_STYLE` | `1` with `S3_ENDPOINT`, else `0` | `1`: `https://endpoint/bucket/key`; `0`: `https://bucket.endpoint/key`. On AWS, buckets with dots always use path style (TLS). |
| `S3_DOWNLOAD_DIR` | (off) | Absolute directory `get_object` may write into. Without it, only `output: "text"` works. |
| `S3_UPLOAD_DIR` | (off) | Absolute directory `put_object` may read files from. Without it, only `text` uploads work. |
| `S3_MAX_DOWNLOAD_BYTES` | `104857600` (100 MiB) | Largest object `get_object` saves |
| `S3_MAX_UPLOAD_BYTES` | `104857600` (100 MiB, at most 1 GiB) | Largest upload (the body is hashed in memory for the signature) |
| `S3_MAX_TEXT_BYTES` | `1048576` (1 MiB) | Most bytes `output: "text"` returns |
| `S3_TIMEOUT_MS` | `30000` | Per-request timeout for listings, HEAD and DELETE |
| `S3_TRANSFER_TIMEOUT_MS` | `300000` | Timeout for downloads, uploads and copies (the plugin's host timeout is 360 s) |
| `S3_TOOL_ALLOW_WRITES` | (off) | `1` lets agent tools call `put_object` and `copy_object` |
| `S3_ALLOWED_BUCKETS` | (any) | Comma-separated buckets agent tools may touch (list, head, get, put, and both sides of a copy); `list_buckets` shows tools only these. Nodes are not limited. |
| `S3_EXPECTED_BUCKET_OWNER` | (off) | 12-digit AWS account id sent as `x-amz-expected-bucket-owner` (and `x-amz-source-expected-bucket-owner` for copies) on every bucket request, so a request to a bucket owned by another account fails with 403 |

**Per-node credentials:** a node's `access_token` replaces the credentials for that node:
`ACCESS_KEY_ID:SECRET_ACCESS_KEY` or `ACCESS_KEY_ID:SECRET_ACCESS_KEY:SESSION_TOKEN`, from a workflow env variable of
type `secret`, with `--trust-plugin s3`. Agent tools never choose credentials.

## Credentials
- **AWS:** create an IAM user (or a role with temporary credentials) for graphrt and an access key for it. Attach a
  policy limited to the buckets the workflow needs (see Scopes). Set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`
  and, for temporary credentials, `AWS_SESSION_TOKEN`, and allow them in the plugin's `permissions.env`.
- **Cloudflare R2:** create an API token (Object Read only or Read & Write, for specific buckets), then set
  `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com` and
  `S3_REGION=auto`.
- **MinIO and others:** an access key from the service's console, plus `S3_ENDPOINT`.
- Never put keys in a workflow file. Per node, use a workflow secret as `access_token` (see above).

## Scopes
IAM actions each operation needs (R2 and MinIO map them to read or write permissions on the bucket):

| Operation | AWS action |
|-----------|------------|
| `list_buckets` | `s3:ListAllMyBuckets` |
| `list_objects` | `s3:ListBucket` |
| `head_object`, `get_object` | `s3:GetObject` (`s3:GetObjectVersion` with `version_id`; `s3:ListBucket` to see 404 instead of 403) |
| `put_object` | `s3:PutObject` |
| `copy_object` | `s3:GetObject` on the source and `s3:PutObject` on the destination |
| `delete_object` | `s3:DeleteObject` (`s3:DeleteObjectVersion` with `version_id`) |
| `presign_get_url` | none to sign; the URL works only if the key could `s3:GetObject` |

## Quick Start
```bash
export AWS_ACCESS_KEY_ID=AKIA... AWS_SECRET_ACCESS_KEY=... AWS_REGION=eu-west-1
graphrt run s3/example.yaml --plugins .
```

## Usage
```yaml
- { id: list, type: s3.list_objects, bucket: invoices, prefix: "2026/11/", limit: 100 }
- { id: fetch, type: s3.get_object, bucket: invoices, key: "{{#list.data.objects.0.key#}}" }   # -> data.path in S3_DOWNLOAD_DIR
- { id: upload, type: s3.put_object, bucket: reports, key: "daily/summary.txt", text: "{{#llm.text#}}" }
- { id: share, type: s3.presign_get_url, bucket: reports, key: "daily/summary.txt", expires_in_seconds: 86400 }
```
Pagination: pass the previous output's `next_cursor` as `cursor` until it is empty.

## Safety
- **Exfiltration limits:** without `S3_ALLOWED_BUCKETS`, an agent with read tools can read any bucket the credentials
  can, and with writes opted in it can copy or upload into any bucket the credentials can write, including a bucket
  in another account that grants them access. Set `S3_ALLOWED_BUCKETS` and `S3_EXPECTED_BUCKET_OWNER` for agents,
  and scope the IAM policy to those buckets. Non-streamed responses (listings, errors) are capped at 8 MiB.
- **Agent tools are read-only by default:** `list_buckets`, `list_objects`, `head_object` and `get_object` are tools.
  `put_object` and `copy_object` are refused for tools unless `S3_TOOL_ALLOW_WRITES=1`.
- **Node only:** `delete_object`, and `presign_get_url` because a presigned URL is a bearer credential (anyone who
  has it can download the object until it expires). It is never offered to an LLM.
- **Local files:** downloads only into `S3_DOWNLOAD_DIR` (single-component file names, exclusive create, size cap,
  partial files removed on failure); uploads only from regular files inside `S3_UPLOAD_DIR` (realpath on both sides,
  so symlinks cannot leave it; FIFOs and devices refused).
- **Secrets:** the secret key and session token are never logged and are redacted from every error. Requests that
  get a redirect (bucket in another region) are not followed; the error names the bucket's region.
- **Keys:** keys with `.` or `..` path segments are refused (HTTP clients normalize them away, so the request would
  not reach that key). MinIO also refuses `//` in keys.
- **Retries:** requests are retried twice (with backoff) after 5xx, `SlowDown` or network errors, except a
  conditional `only_if_absent` upload (a retry could not tell its own earlier success from a conflict) and a
  `delete_object` without `version_id` (on a versioned bucket a repeated delete adds a second delete marker). Those
  fail with `retryable: false` and "outcome unknown": check the object before trying again.

## Pricing
S3 bills requests (LIST/PUT/COPY per 1,000, GET per 10,000), storage and data transfer out; R2 has no egress fees.
See the provider's pricing page.

## Agent policy
| Operation | Agent tool | Needs |
|-----------|------------|-------|
| `list_buckets`, `list_objects`, `head_object`, `get_object` | yes (read) | nothing; limited to `S3_ALLOWED_BUCKETS` when set. `get_object` with `output: "file"` also needs `S3_DOWNLOAD_DIR` |
| `put_object`, `copy_object` | only with `S3_TOOL_ALLOW_WRITES=1` | the opt-in; `put_object` from a file also needs `S3_UPLOAD_DIR`; `S3_ALLOWED_BUCKETS` covers both sides of a copy |
| `delete_object`, `presign_get_url` | never (node only) | a workflow node |

This plugin has no `api_request`, so there is no free-form path for an agent. Set `S3_ALLOWED_BUCKETS` and
`S3_EXPECTED_BUCKET_OWNER` for every agent use (see Safety).

## Errors
| Kind | When | What to do |
|------|------|------------|
| `auth_error` | No or incomplete credentials, `InvalidAccessKeyId`, `SignatureDoesNotMatch`, expired token, or `RequestTimeTooSkewed` | Check the key pair and session token; sync this machine's clock |
| `permission_denied` | `AccessDenied` (or a HEAD 403), or an agent call that the opt-in or `S3_ALLOWED_BUCKETS` refuses | Fix the IAM policy, or set `S3_TOOL_ALLOW_WRITES` / `S3_ALLOWED_BUCKETS` |
| `not_found` | `NoSuchBucket`, `NoSuchKey`, `NoSuchVersion` | Check bucket, key and version |
| `invalid_input` | A bad argument or setting (the message names it), a path outside the allowed directories, an object over the size cap, a failed `only_if_absent` (412), or a wrong-region bucket (the message names the region to set in `S3_REGION`) | Fix the input or setting |
| `rate_limited` | `SlowDown`, 429, 503 (retried twice first; `retryable: true`) | Slow down and try again later |
| `network_error` | Connection failed, timed out or dropped mid-download (`retryable: true`, except for the writes above) | Try again; for a write that says "outcome unknown", check the object first |
| `api_error` | Other 5xx, or a response that is not the XML S3 should send | Try again later; check the endpoint |
| `cancelled` | The run was cancelled or the deadline passed | none |

## Testing
- `npm test` at the repo root runs the SigV4 vectors, XML parsing and request/response tests with a fake fetch.
- `test/integration.test.mjs` is an opt-in round trip against a throwaway S3-compatible server, e.g.
  `docker run --rm -p 127.0.0.1:19000:9000 -e MINIO_ROOT_USER=itadmin -e MINIO_ROOT_PASSWORD=... minio/minio server /data`
  then `S3_INTEGRATION_ENDPOINT=http://127.0.0.1:19000 S3_INTEGRATION_ACCESS_KEY_ID=itadmin S3_INTEGRATION_SECRET_ACCESS_KEY=... node --test test/integration.test.mjs`.

## Changelog
All notable changes to this plugin. Versions match the `s3-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [1.0.0-beta.1] - Unreleased

#### Changed
- Audited for input validation, agent-tool limits and error handling. Released as `1.0.0-beta.1` (beta channel only): the unit tests use fakes and the only live check was an invalid credential, so it is not `stable` yet.
- Verified live on 2026-12-10 and labelled `stable` in `plugin-status.json` (what was run is in the status line at the top); the version is unchanged.

## License
Apache-2.0
