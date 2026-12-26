/**
 * The review queue of marketplace submissions (owner's choice, 2026-12-03): publishers upload plugin versions with
 * `graphrt plugin publish` into the marketplace's quarantine (`v1/publish/submissions/`), and this repo's
 * `.github/workflows/marketplace-submissions.yml` turns each queued one into a draft pull request:
 *
 * - the upload's files (without `node_modules`) are committed under `submissions/<name>/<version>/`, so the
 *   reviewer reads exactly what will ship, and the release rebuilds from that commit (community-ingest.mjs);
 * - `community-plugins.json` gets the entry (`submission`, `publisher_slug`, `tag`, `tarball_sha256`, and the
 *   listing the reviewer completes: `status`, `status_reason`, `tos_risk`, `reviewed_by`, `reviewed_at`);
 * - the submission record says `in_review` with the pull request's URL.
 *
 * A merged pull request makes the submission `approved` (and its publisher, at its first review); a closed one
 * `rejected`. Graphrt signs what ships; a publisher's key is never trusted (D12).
 */
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MANIFEST_FILE_NAME, sha256Hex } from "./plugin-package.mjs";
import { SUBMISSIONS_DIRECTORY_NAME } from "./community-plugins.mjs";
import { inert } from "./scan-report.mjs";
import { entryOutsideDirectory, reviewSourceEntries } from "./review-source.mjs";
import { readTarGz } from "./tar-archive.mjs";

export const SUBMISSION_RECORDS_PREFIX = "publish/submissions/";
export const PUBLISHER_RECORDS_PREFIX = "publish/publishers/";
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
/** Review source above this many bytes is not committed: the reviewer asks the publisher to slim it down. */
export const MAX_REVIEW_SOURCE_BYTES = 5 * 1024 * 1024;

/** The statuses the review queue acts on. The others (uploading, scanning, approved, rejected) are never read twice. */
const ACTIONABLE_STATUSES = ["pending", "in_review"];

function checkedSubmission(key, bytes) {
  let record;
  try {
    record = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { why: "the object is not JSON" };
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) return { why: "the object is not a submission record" };
  if (typeof record.id !== "string" || key !== `${SUBMISSION_RECORDS_PREFIX}${record.id}.json`) return { why: "the key of the object is not its submission id" };
  return { record };
}

/**
 * The submission records the queue acts on (`pending` and `in_review`): `{key, record, etag}`. All the records are fetched with one
 * `sync` (one process, not one `get-object` of about 0.6 seconds per record, which at a few thousand records would use up the job
 * before the first submission), and only the actionable ones are read again for their ETag, because a write has to be conditional.
 * An object that cannot be used (not readable, not JSON, not an object, or its key is not `<prefix><record.id>.json`) is skipped and
 * listed in `unreadable` of the returned array as `{key, why}` with a fixed sentence, so one broken object never stops the others.
 */
export function readSubmissionRecords(store, workDirectory) {
  const downloaded = join(workDirectory, "submission-records");
  rmSync(downloaded, { recursive: true, force: true });
  mkdirSync(downloaded, { recursive: true });
  store.download(SUBMISSION_RECORDS_PREFIX, downloaded, { only: "*.json" });
  const items = [];
  items.unreadable = [];
  for (const entry of readdirSync(downloaded, { withFileTypes: true }).filter((dirent) => dirent.name.endsWith(".json")).sort((left, right) => (left.name < right.name ? -1 : 1))) {
    const key = `${SUBMISSION_RECORDS_PREFIX}${entry.name}`;
    // A key like `x.json/inner.json` makes `x.json` a directory here: it is an object that is not a record, not a reason to stop.
    if (!entry.isFile()) {
      items.unreadable.push({ key, why: "the key has objects below it, it is not a record" });
      continue;
    }
    const first = checkedSubmission(key, readFileSync(join(downloaded, entry.name)));
    if (first.why) {
      items.unreadable.push({ key, why: first.why });
      continue;
    }
    if (!ACTIONABLE_STATUSES.includes(first.record.status)) continue;
    let stored;
    try {
      stored = store.get(key, join(workDirectory, key.replace(/\//g, "_")));
    } catch {
      items.unreadable.push({ key, why: "the object could not be read" });
      continue;
    }
    if (!stored) continue;
    const again = checkedSubmission(key, stored.bytes);
    if (again.why) items.unreadable.push({ key, why: again.why });
    else items.push({ key, record: again.record, etag: stored.etag });
  }
  return items;
}

/** A publisher record (`{slug, display_name, account_id, status}`), or null. */
export function readPublisherRecord(store, slug, workDirectory) {
  const stored = store.get(`${PUBLISHER_RECORDS_PREFIX}${slug}.json`, join(workDirectory, `publisher-${slug}.json`));
  return stored ? { record: JSON.parse(stored.bytes.toString("utf8")), etag: stored.etag } : null;
}

/** Writes a record back, only if nobody changed it since it was read. */
export function writeRecord(store, key, record, etag, workDirectory) {
  const path = join(workDirectory, `out-${key.replace(/\//g, "_")}`);
  writeFileSync(path, `${JSON.stringify(record)}\n`);
  store.put(key, path, { contentType: "application/json", ifMatch: etag });
}

/**
 * Checks an upload against its record and writes its files (not `node_modules`) under
 * `<repositoryRoot>/submissions/<name>/<version>/`, replacing what was there.
 *
 * @returns `{directory, files, manifest, sourceBytes}` (object)
 * @throws Error - With the reason to give the publisher (size, sha256, layout, manifest)
 */
export function writeReviewSource(uploadBytes, record, repositoryRoot) {
  if (uploadBytes.length !== record.size_bytes || uploadBytes.length > MAX_UPLOAD_BYTES) throw new Error(`the upload is ${uploadBytes.length} bytes, the submission said ${record.size_bytes}`);
  if (sha256Hex(uploadBytes) !== record.sha256) throw new Error("the upload's sha256 is not the submission's");
  const entries = readTarGz(uploadBytes, { maxUnpackedBytes: MAX_UNPACKED_BYTES });
  const prefix = `${record.name}/`;
  const outside = entryOutsideDirectory(entries, record.name);
  if (outside) throw new Error(`the tarball must hold one top-level directory \`${record.name}/\`, it also has \`${outside.path}\``);
  // Dotfiles (.npmrc, .env, ...) are never committed: they are not shipped and could change the rebuild (the filter is shared with the automatic path).
  const files = reviewSourceEntries(entries, record.name);
  const manifestEntry = files.find((entry) => entry.path === `${prefix}${MANIFEST_FILE_NAME}`);
  if (!manifestEntry) throw new Error(`the tarball has no \`${record.name}/${MANIFEST_FILE_NAME}\``);
  let manifest;
  try {
    manifest = JSON.parse(manifestEntry.content.toString("utf8"));
  } catch (error) {
    throw new Error(`${MANIFEST_FILE_NAME} is not JSON: ${error.message}`);
  }
  if (manifest.name !== record.name || manifest.version !== record.version) {
    throw new Error(`the manifest is ${manifest.name} ${manifest.version}, the submission ${record.name} ${record.version}`);
  }
  const sourceBytes = files.reduce((total, entry) => total + entry.content.length, 0);
  if (sourceBytes > MAX_REVIEW_SOURCE_BYTES) throw new Error(`the source outside node_modules is ${sourceBytes} bytes; at most ${MAX_REVIEW_SOURCE_BYTES} can be reviewed`);
  const directory = join(repositoryRoot, SUBMISSIONS_DIRECTORY_NAME, record.name, record.version);
  rmSync(directory, { recursive: true, force: true });
  for (const entry of files) {
    const target = join(directory, entry.path.slice(prefix.length));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.content);
    if ((entry.mode & 0o111) !== 0) chmodSync(target, 0o755);
  }
  return { directory, files: files.map((entry) => entry.path.slice(prefix.length)).sort(), manifest, sourceBytes };
}

/** The display name of a submitted plugin: its manifest's, else the name with words capitalised. */
function displayNameOf(manifest, name) {
  if (typeof manifest.display_name === "string" && /^[\x20-\x7e]{1,60}$/.test(manifest.display_name)) return manifest.display_name;
  return name.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/**
 * The `community-plugins.json` entry of a submission. The reviewer completes `status`, `status_reason`, `tos_risk`
 * (and `tos_notes`) and replaces `pending` in `reviewed_by` / `reviewed_at`; until then the checks refuse it.
 */
export function registryEntryForSubmission(record, publisher, manifest) {
  return {
    submission: record.id,
    publisher_slug: record.publisher,
    tag: `v${record.version}`,
    tarball_sha256: record.sha256,
    publisher: publisher.display_name,
    display_name: displayNameOf(manifest, record.name),
    status: "experimental",
    status_reason: "Submitted through the marketplace; set by the reviewer.",
    tos_risk: "none",
    reviewed_by: "pending",
    reviewed_at: "pending",
  };
}

/** GitHub refuses a pull request body longer than 65,536 characters. */
export const MAX_PULL_REQUEST_BODY_CHARS = 65_000;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The permissions line of the manifest, written only through `inert` and only for what has the expected type. */
function permissionsLine(manifest) {
  const permissions = isRecord(manifest?.permissions) ? manifest.permissions : {};
  const env = Array.isArray(permissions.env) ? permissions.env.filter((name) => typeof name === "string") : [];
  const malformed = permissions.env !== undefined && !Array.isArray(permissions.env) ? " (the manifest's env is not a list)" : "";
  return [
    `- Permissions: network ${permissions.network === true}, secrets ${permissions.secrets === true}, env ${shownList(env)}${malformed}`,
    // The sandbox keys go into the signed catalog entry, and Desktop 0.4.6+ shows them and asks the person to approve them.
    ...sandboxPermissionLines(permissions),
  ].join("\n");
}

/** Up to 15 items of a list through `inert`, then how many more; "none" for an empty list. */
function shownList(items) {
  const shown = items.slice(0, 15).map((item) => inert(item, 80));
  if (items.length > shown.length) shown.push(`and ${items.length - shown.length} more`);
  return shown.join(", ") || "none";
}

/** One line per sandbox key the manifest has (`secret_names`, `domains`, `fs`, `exec`); a value of another type is named as such. */
function sandboxPermissionLines(permissions) {
  const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : null);
  const listLine = (label, value) => {
    const items = strings(value);
    return items === null ? `  - ${label}: not a list (refused by the checks)` : `  - ${label}: ${shownList(items)}`;
  };
  const lines = [];
  if (Object.hasOwn(permissions, "secret_names")) lines.push(listLine("secret_names (plain-text secrets)", permissions.secret_names));
  if (Object.hasOwn(permissions, "domains")) lines.push(listLine("domains (hosts)", permissions.domains));
  if (Object.hasOwn(permissions, "fs")) {
    if (isRecord(permissions.fs)) {
      lines.push(listLine("fs.read (folders it reads)", permissions.fs.read ?? []), listLine("fs.write (folders it writes)", permissions.fs.write ?? []));
    } else {
      lines.push("  - fs: not an object (refused by the checks)");
    }
  }
  if (Object.hasOwn(permissions, "exec")) {
    const exec = permissions.exec;
    lines.push(typeof exec === "boolean" ? `  - exec (programs): ${exec ? "any program" : "none"}` : listLine("exec (programs)", exec));
  }
  return lines;
}

/**
 * Title and body of the review pull request. Every value that comes from the submission, the publisher record or the archive goes
 * through `inert` (scan-report.mjs): nothing of it is live markdown. The warning about approving a publisher comes first, above the
 * scan report, so that nothing that follows can cut or fold it away, and the body is checked against GitHub's limit.
 *
 * @param scanReport - The markdown of the scan report (scan-report.mjs, at most MAX_REPORT_CHARS), put right under the warning
 *   so the reviewer reads it first. The review queue always passes one (it does not open a pull request without a scan);
 *   null leaves the body as it was before the scan existed (string|null)
 * @throws Error - When the body would not fit in a pull request
 */
export function reviewPullRequest(record, publisher, written, scanReport = null) {
  const firstReview = publisher.status !== "approved";
  const name = inert(record.name, 64);
  const publisherSlug = inert(record.publisher, 64);
  const publisherName = inert(publisher.display_name, 80);
  const body = [
    `Marketplace submission ${inert(record.id, 30)}: **${name}** ${inert(record.version, 64)} from publisher ${publisherSlug} (${publisherName}).`,
    "",
    firstReview ? `**First submission of this publisher.** Merging also approves the publisher ${publisherSlug} (shown to users as ${publisherName}).` : `Publisher ${publisherSlug} was approved before.`,
    "",
    ...(scanReport ? [scanReport.trimEnd(), ""] : []),
    `- Upload sha256: \`${/^[0-9a-f]{64}$/.test(record.sha256) ? record.sha256 : "(invalid)"}\` (${Number.isSafeInteger(record.size_bytes) ? record.size_bytes : "unknown"} bytes)`,
    `- Source to review: ${inert(`${SUBMISSIONS_DIRECTORY_NAME}/${record.name}/${record.version}/`, 160)} (${written.files.length} files, ${written.sourceBytes} bytes, without node_modules)`,
    permissionsLine(written.manifest),
    "",
    "What ships is this source built again by the release workflow (git-tracked files, `npm ci --omit=dev --ignore-scripts` from its lockfile), re-packed and signed by Graphrt. The publisher signs nothing.",
    "",
    "Review (docs/community-plugins.md, What reviewers check):",
    "- [ ] the code, its dependencies (package-lock.json) and what it does with secrets and the network",
    "- [ ] the manifest: name, permissions, nodes and tools, agent safety",
    "- [ ] `community-plugins.json`: set `status`, `status_reason`, `tos_risk` (and `tos_notes` for medium / high), `reviewed_by`, `reviewed_at`",
    "",
    "Merge to list it (the release workflow publishes it on the merge). Close to reject it; the last comment is shown to the publisher.",
  ].join("\n");
  if (body.length > MAX_PULL_REQUEST_BODY_CHARS) throw new Error(`the pull request body would be ${body.length} characters, more than a pull request can hold`);
  return { title: `community(${record.name}): ${record.version} from ${record.publisher} (marketplace submission)`, body };
}

/**
 * The record after its review pull request changed, or null when nothing changes.
 *
 * @param record - A submission record with `status` `in_review` (object)
 * @param pullRequest - `{state: "OPEN"|"MERGED"|"CLOSED", lastComment}` (object)
 * @param now - Time (Date)
 * @returns The new record or null (object|null)
 */
export function recordAfterReview(record, pullRequest, now) {
  const updatedAt = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  if (pullRequest.state === "MERGED") return { ...record, status: "approved", note: "Reviewed and merged; it is listed after the release run signs it.", updated_at: updatedAt };
  if (pullRequest.state === "CLOSED") {
    const note = (pullRequest.lastComment ?? "").trim().slice(0, 500) || "The reviewer closed the review without merging it.";
    return { ...record, status: "rejected", note, updated_at: updatedAt };
  }
  return null;
}
