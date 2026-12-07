import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  CATALOG_PUBLIC_KEY_PATH, DEFAULT_SIGNING_KEY_PATH, PREVIOUS_CATALOG_PUBLIC_KEY_PATH, acceptedPublicKeyPaths, buildTrustedComment, signCatalogIndexes, signFile, verifyFileSignature, withSigningKeyFile,
} from "../lib/catalog-signing.mjs";
import { buildCatalogEntry, sha256Hex } from "../lib/plugin-package.mjs";
import { planCatalogUploadBatches } from "../lib/release-plan.mjs";
import { writeCatalogFiles } from "../pack-plugins.mjs";
import { REPO_ROOT } from "../plugins.mjs";

const minisignAvailable = spawnSync("minisign", ["-v"], { encoding: "utf8" }).status === 0;
const skipWithoutMinisign = minisignAvailable ? false : "minisign is not installed";

/** A throwaway, unencrypted key pair in a temp directory (never the real catalog key). */
function createThrowawayKeyPair(directory, name = "throwaway") {
  const keyPath = join(directory, `${name}.key`);
  const publicKeyPath = join(directory, `${name}.pub`);
  const result = spawnSync("minisign", ["-G", "-W", "-p", publicKeyPath, "-s", keyPath], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(result.status, 0, result.stderr);
  return { keyPath, publicKeyPath };
}

function releasedOfficialPlugin(pluginName) {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, pluginName, "graphrt-plugin.json"), "utf8"));
  const released = { tarballName: `${pluginName}-${manifest.version}.tar.gz`, sha256: "a".repeat(64), sizeBytes: 1, manifest };
  return { ...released, catalogEntry: buildCatalogEntry(manifest, released) };
}

function withScratchDirectory(action) {
  const scratchDirectory = mkdtempSync(join(tmpdir(), "catalog-signing-test-"));
  try {
    return action(scratchDirectory);
  } finally {
    rmSync(scratchDirectory, { recursive: true, force: true });
  }
}

test("the committed public key is the backup catalog key; the key used before the rotation is kept for reading", () => {
  assert.equal(readFileSync(CATALOG_PUBLIC_KEY_PATH, "utf8"), "untrusted comment: minisign public key 2379D7AFFD403D09\nRWQJPUD9r9d5I0fJ4OPxXeRysuSDTA6M8oyTrWyRBTIUdRBLZ5a3tkVN\n");
  assert.equal(readFileSync(PREVIOUS_CATALOG_PUBLIC_KEY_PATH, "utf8"), "untrusted comment: minisign public key CB1AEE339F05C2BD\nRWS9wgWfM+4ayykVUw9LH3DOjwa+g/JFaREz3FWd/U8GJaa6q4WrNd9c\n");
});

test("reading accepts the previous key next to the active one; a key given on purpose is the only one", () => {
  assert.deepEqual(acceptedPublicKeyPaths(), [CATALOG_PUBLIC_KEY_PATH, PREVIOUS_CATALOG_PUBLIC_KEY_PATH]);
  assert.deepEqual(acceptedPublicKeyPaths("/keys/throwaway.pub"), ["/keys/throwaway.pub"]);
});

test("a signature verifies with any key of a list, and fails when none of them match", { skip: skipWithoutMinisign }, () => {
  withScratchDirectory((scratchDirectory) => {
    const signer = createThrowawayKeyPair(scratchDirectory, "signer");
    const other = createThrowawayKeyPair(scratchDirectory, "other");
    const filePath = join(scratchDirectory, "statement.json");
    writeFileSync(filePath, "{}\n");
    signFile(filePath, { keyPath: signer.keyPath, trustedComment: "graphrt test" });
    assert.doesNotThrow(() => verifyFileSignature(filePath, { publicKeyPath: [other.publicKeyPath, signer.publicKeyPath] }));
    assert.throws(() => verifyFileSignature(filePath, { publicKeyPath: [other.publicKeyPath] }), /verifying .* failed/);
    assert.throws(() => verifyFileSignature(filePath, { publicKeyPath: [other.publicKeyPath, join(scratchDirectory, "missing.pub")] }), /other\.pub failed[^]*; verifying .*missing\.pub failed/);
  });
});

test("without variables the key is the file under ~/.graphrt/keys; GRAPHRT_CATALOG_SIGNING_KEY_PATH points elsewhere", () => {
  assert.ok(DEFAULT_SIGNING_KEY_PATH.endsWith(join(".graphrt", "keys", "catalog-minisign.key")), DEFAULT_SIGNING_KEY_PATH);
  assert.deepEqual(withSigningKeyFile({}, (keyPath) => keyPath), DEFAULT_SIGNING_KEY_PATH);
  assert.equal(withSigningKeyFile({ GRAPHRT_CATALOG_SIGNING_KEY_PATH: "/run/key" }, (keyPath) => keyPath), "/run/key");
});

test("GRAPHRT_CATALOG_SIGNING_KEY holds the key itself (raw or base64) and wins over the path; the temp copy is removed", { skip: skipWithoutMinisign }, () => {
  withScratchDirectory((scratchDirectory) => {
    const { keyPath, publicKeyPath } = createThrowawayKeyPair(scratchDirectory);
    const keyText = readFileSync(keyPath, "utf8");
    for (const variableValue of [keyText, keyText.trimEnd(), Buffer.from(keyText).toString("base64")]) {
      const environment = { GRAPHRT_CATALOG_SIGNING_KEY: variableValue, GRAPHRT_CATALOG_SIGNING_KEY_PATH: "/does/not/exist" };
      let temporaryKeyPath = null;
      const signaturePaths = withSigningKeyFile(environment, (resolvedKeyPath) => {
        temporaryKeyPath = resolvedKeyPath;
        assert.notEqual(resolvedKeyPath, keyPath);
        assert.equal(statSync(resolvedKeyPath).mode & 0o777, 0o600);
        const indexPath = join(scratchDirectory, "index.json");
        writeFileSync(indexPath, JSON.stringify({ plugins: [], generated_at: "x" }));
        return signCatalogIndexes([{ path: indexPath, name: "index.json", catalog: { plugins: [], generated_at: "x" } }], { keyPath: resolvedKeyPath, publicKeyPath, log: () => {} });
      });
      assert.equal(signaturePaths.length, 1);
      assert.equal(existsSync(temporaryKeyPath), false, "the temporary key file is removed");
    }
  });
});

test("a GRAPHRT_CATALOG_SIGNING_KEY that is not a minisign secret key is refused without echoing it", () => {
  assert.throws(
    () => withSigningKeyFile({ GRAPHRT_CATALOG_SIGNING_KEY: "not-a-key-value-123" }, () => {}),
    (error) => /GRAPHRT_CATALOG_SIGNING_KEY is not a minisign secret key/.test(error.message) && !error.message.includes("not-a-key-value-123"),
  );
});

test("signs both indexes, verifies them, and lists the signatures in SHA256SUMS", { skip: skipWithoutMinisign }, () => {
  withScratchDirectory((scratchDirectory) => {
    const { keyPath, publicKeyPath } = createThrowawayKeyPair(scratchDirectory);
    const catalogDirectory = join(scratchDirectory, "catalog");
    const signIndexes = (indexes) => signCatalogIndexes(indexes, { keyPath, publicKeyPath, log: () => {} });
    const catalogFiles = writeCatalogFiles(catalogDirectory, ["currency-rates", "open-meteo"].map(releasedOfficialPlugin), { signIndexes });
    assert.deepEqual(catalogFiles.signaturePaths.map((signaturePath) => basename(signaturePath)), ["index-v2.json.minisig", "index.json.minisig"]);
    for (const indexPath of [catalogFiles.indexV2Path, catalogFiles.indexPath]) {
      assert.doesNotThrow(() => verifyFileSignature(indexPath, { publicKeyPath }));
      const catalog = JSON.parse(readFileSync(indexPath, "utf8"));
      assert.match(readFileSync(`${indexPath}.minisig`, "utf8"), new RegExp(`trusted comment: ${buildTrustedComment(basename(indexPath), catalog)}\n`));
      assert.match(buildTrustedComment(basename(indexPath), catalog), new RegExp(`plugins=2 generated_at=${catalog.generated_at}$`));
    }
    const sums = readFileSync(catalogFiles.sumsPath, "utf8");
    for (const signaturePath of catalogFiles.signaturePaths) assert.ok(sums.includes(`${sha256Hex(readFileSync(signaturePath))}  ${basename(signaturePath)}\n`));
    appendFileSync(catalogFiles.indexPath, " ");
    assert.throws(() => verifyFileSignature(catalogFiles.indexPath, { publicKeyPath }), /verifying .*index.json.minisig .* failed/);
  });
});

test("refuses signatures that the committed public key does not verify, before anything is uploaded", { skip: skipWithoutMinisign }, () => {
  withScratchDirectory((scratchDirectory) => {
    const { keyPath } = createThrowawayKeyPair(scratchDirectory, "signer");
    const { publicKeyPath: otherPublicKeyPath } = createThrowawayKeyPair(scratchDirectory, "other");
    const catalogDirectory = join(scratchDirectory, "catalog");
    const signIndexes = (indexes) => signCatalogIndexes(indexes, { keyPath, publicKeyPath: otherPublicKeyPath, log: () => {} });
    assert.throws(() => writeCatalogFiles(catalogDirectory, [releasedOfficialPlugin("currency-rates")], { signIndexes }), /verifying .* failed/);
  });
});

test("a real publish refuses an unsigned catalog without a key; a dry run warns", () => {
  withScratchDirectory((scratchDirectory) => {
    const missingKeyPath = join(scratchDirectory, "missing.key");
    const indexes = [{ path: join(scratchDirectory, "index.json"), name: "index.json", catalog: { plugins: [], generated_at: "x" } }];
    assert.throws(() => signCatalogIndexes(indexes, { keyPath: missingKeyPath, log: () => {} }), /no catalog signing key at .*missing.key \(set GRAPHRT_CATALOG_SIGNING_KEY or GRAPHRT_CATALOG_SIGNING_KEY_PATH\); refusing to publish an unsigned catalog/);
    const logLines = [];
    assert.deepEqual(signCatalogIndexes(indexes, { keyPath: missingKeyPath, dryRun: true, log: (line) => logLines.push(line) }), []);
    assert.match(logLines.join("\n"), /warning: no catalog signing key .* unsigned catalog/);
  });
});

test("uploads the signatures in the batch right before their indexes, and SHA256SUMS last", () => {
  const catalogFiles = {
    indexPath: "/c/index.json", indexV2Path: "/c/index-v2.json", sumsPath: "/c/SHA256SUMS", signaturePaths: ["/c/index-v2.json.minisig", "/c/index.json.minisig"],
  };
  assert.deepEqual(planCatalogUploadBatches(catalogFiles, ["/c/icons/a.svg"]), [
    ["/c/icons/a.svg"],
    ["/c/index-v2.json.minisig", "/c/index.json.minisig"],
    ["/c/index-v2.json", "/c/index.json"],
    ["/c/SHA256SUMS"],
  ]);
  assert.ok(!existsSync("/c"), "plain paths only");
});
