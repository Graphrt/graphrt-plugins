import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { AUDIT_ROTATE_BYTES, buildLogRecord, createActionLog, describeUrlForLog } from "../lib/action-log.mjs";

const NOW = new Date("2026-12-13T10:00:00.000Z");

describe("buildLogRecord", () => {
  test("keeps a fixed set of fields and drops the query string, fragment and credentials", () => {
    const record = buildLogRecord(
      { op: "type", session: "0123456789abcdef0123456789abcdef", profile: "dashboard-tugas", url: "https://user:pw@tasks.example.com:8443/board/1?token=SECRET#frag", target: "label", result: "ok", durationMs: 12.6, textLength: 8, secret: "SENTINEL", text: "SENTINEL", name: "SENTINEL" },
      NOW,
    );
    assert.deepEqual(record, { ts: "2026-12-13T10:00:00.000Z", op: "type", session: "01234567", profile: "dashboard-tugas", host: "tasks.example.com:8443", path: "/board/1", target: "label", result: "ok", duration_ms: 13, text_length: 8 });
    assert.equal(JSON.stringify(record).includes("SECRET"), false);
    assert.equal(JSON.stringify(record).includes("SENTINEL"), false);
  });

  test("tolerates missing parts", () => {
    assert.deepEqual(buildLogRecord({ op: "close", result: "session_lost" }, NOW), { ts: NOW.toISOString(), op: "close", session: null, profile: null, host: null, path: null, target: null, result: "session_lost", duration_ms: null });
    assert.deepEqual(describeUrlForLog("nonsense"), { host: null, path: null });
  });
});

/** Windows keeps no owner, group and other bits: a file there is private through the ACL of the profile folder it is in. */
const POSIX_MODES = process.platform !== "win32";

describe("createActionLog", () => {
  test("writes one JSON line per record and never throws when the sink fails", () => {
    const lines = [];
    const log = createActionLog({ writeLine: (line) => lines.push(line), now: () => NOW });
    log.record({ op: "click", result: "ok" });
    assert.equal(JSON.parse(lines[0]).op, "click");
    const broken = createActionLog({ writeLine: () => { throw new Error("stderr closed"); } });
    assert.doesNotThrow(() => broken.record({ op: "click", result: "ok" }));
  });

  test("mirrors lines to an audit file with mode 600 and rotates it at 5 MB", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ba-audit-"));
    try {
      const auditFile = join(directory, "nested", "audit.jsonl");
      const log = createActionLog({ auditFile, writeLine: () => {}, now: () => NOW });
      log.record({ op: "open", url: "https://a.example/x?q=1", result: "ok" });
      await log.flush();
      if (POSIX_MODES) assert.equal((await stat(auditFile)).mode & 0o777, 0o600);
      assert.equal(JSON.parse((await readFile(auditFile, "utf8")).trim()).path, "/x");
      await writeFile(auditFile, "x".repeat(AUDIT_ROTATE_BYTES));
      log.record({ op: "close", result: "ok" });
      await log.flush();
      assert.equal((await stat(`${auditFile}.1`)).size, AUDIT_ROTATE_BYTES);
      assert.equal(JSON.parse((await readFile(auditFile, "utf8")).trim()).op, "close");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
