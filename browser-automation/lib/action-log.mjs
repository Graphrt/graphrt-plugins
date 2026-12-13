/**
 * One JSON line per action on stderr (stdout is the plugin protocol), optionally mirrored to an audit file.
 *
 * The line is built from a fixed list of fields, so nothing else can reach a log by accident. It never holds typed
 * text (only its length), field names, accessible names, query strings, cookies or headers: a host and a path
 * without query or fragment say where, the target kind says how, and the outcome says what happened.
 */
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

export const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;

/**
 * Reduces a URL to `{host, path}`: no scheme, credentials, query string or fragment.
 *
 * @param url - Absolute URL (string)
 * @returns `{host, path}`, both null when the URL cannot be parsed (object)
 */
export function describeUrlForLog(url) {
  try {
    const parsed = new URL(url);
    return { host: parsed.host, path: parsed.pathname };
  } catch {
    return { host: null, path: null };
  }
}

/**
 * Creates the action logger.
 *
 * @param options - `{auditFile, now, writeLine}`; `writeLine` replaces stderr in tests (object, optional)
 * @returns `{record(entry), flush()}`; `record` never throws (object)
 *
 * @example
 * log.record({ op: "type", session: "a1b2c3d4", url: "https://x.example/board?q=1", target: "label", result: "ok", durationMs: 12, textLength: 8 });
 */
export function createActionLog({ auditFile = null, now = () => new Date(), writeLine = (line) => console.error(line) } = {}) {
  let pendingWrite = Promise.resolve();
  return {
    record(entry) {
      const line = JSON.stringify(buildLogRecord(entry, now()));
      try {
        writeLine(line);
      } catch {
        // A broken stderr must not fail the action.
      }
      if (auditFile) pendingWrite = pendingWrite.then(() => appendAuditLine(auditFile, line)).catch((auditError) => console.error(`[browser-automation] audit write failed: ${auditError?.message ?? auditError}`));
    },
    flush: () => pendingWrite,
  };
}

/**
 * Builds the logged object from an entry, keeping only the known fields.
 *
 * @param entry - `{op, session, profile, url, target, result, durationMs, textLength, headed, highlight}` (object)
 * @param timestamp - Date for `ts` (Date)
 * @returns Plain object ready for JSON.stringify (object)
 */
export function buildLogRecord(entry, timestamp) {
  const { host, path } = entry.url ? describeUrlForLog(entry.url) : { host: null, path: null };
  const record = {
    ts: timestamp.toISOString(),
    op: String(entry.op ?? ""),
    session: entry.session ? String(entry.session).slice(0, 8) : null,
    profile: typeof entry.profile === "string" && /^[a-z0-9-]{1,40}$/.test(entry.profile) ? entry.profile : null,
    host,
    path,
    target: entry.target ?? null,
    result: String(entry.result ?? ""),
    duration_ms: Number.isFinite(entry.durationMs) ? Math.round(entry.durationMs) : null,
  };
  if (Number.isInteger(entry.textLength)) record.text_length = entry.textLength;
  // Only when on: a visible window and a highlighted element are worth seeing in the log.
  if (entry.headed === true) record.headed = true;
  if (entry.highlight === true) record.highlight = true;
  return record;
}

async function appendAuditLine(auditFile, line) {
  await mkdir(dirname(auditFile), { recursive: true, mode: 0o700 });
  const existing = await stat(auditFile).catch(() => null);
  if (existing && existing.size >= AUDIT_ROTATE_BYTES) await rename(auditFile, `${auditFile}.1`);
  await appendFile(auditFile, `${line}\n`, { mode: 0o600 });
}
