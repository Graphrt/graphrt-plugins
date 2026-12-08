/**
 * Downloads the graphrt CLI that plugin-scan-cli.json pins (an official release asset of Graphrt/graphrt), checks its sha256
 * against the pin before it reads a byte of it, and unpacks it. Nothing is built from source.
 *
 * Usage: node scripts/install-graphrt-cli.mjs <directory>      prints the path of the binary
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./plugins.mjs";
import { readCliPin } from "./lib/first-party-scan.mjs";

const pin = readCliPin(REPO_ROOT);
const directory = process.argv[2];
if (!directory) throw new Error("usage: install-graphrt-cli.mjs <directory>");
if (pin.version === null) throw new Error("plugin-scan-cli.json has no version to install");
const url = `https://github.com/Graphrt/graphrt/releases/download/v${pin.version}/${pin.asset}`;
const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
if (!response.ok) throw new Error(`${url}: ${response.status}`);
const bytes = Buffer.from(await response.arrayBuffer());
const actual = createHash("sha256").update(bytes).digest("hex");
if (actual !== pin.sha256) throw new Error(`${pin.asset} has sha256 ${actual}, the pin says ${pin.sha256}`);
mkdirSync(directory, { recursive: true });
const archivePath = join(directory, pin.asset);
writeFileSync(archivePath, bytes);
const unpacked = spawnSync("tar", ["-xzf", archivePath, "-C", directory], { encoding: "utf8" });
if (unpacked.status !== 0) throw new Error(`tar failed: ${unpacked.stderr}`);
// The release archive holds one directory named like the asset, with the binary in it.
console.log(join(directory, pin.asset.replace(/\.tar\.gz$/, ""), "graphrt"));
