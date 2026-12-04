/**
 * A stand-in for the `aws` CLI over a local directory (`FAKE_AWS_ROOT` is the bucket), for tests of code that uses
 * createS3Store. It keeps the behaviour of the real CLI that a directory store hides, so tests cannot pass by accident:
 *
 * - `s3api get-object ... <outfile>` writes the file but never creates its directory (the real CLI fails with
 *   "[Errno 2] No such file or directory", which is what hid behind a green dry run in CI).
 * - A missing key is `NoSuchKey`; `put-object` honours `--if-none-match *`.
 * - `s3 sync s3://... <dir>` creates the destination directory, as the real one does.
 *
 * Usage in a test: `createS3Store("bucket", { run: (binary, args, options) => spawnSync(process.execPath, [FAKE_AWS, ...args], { ...options, env: { ...process.env, FAKE_AWS_ROOT: root } }) })`.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const root = process.env.FAKE_AWS_ROOT;
const [service, command, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const index = rest.indexOf(name);
  return index === -1 ? undefined : rest[index + 1];
};
const fail = (message) => {
  process.stderr.write(`\n${message}\n`);
  process.exit(254);
};

if (service === "s3api" && command === "get-object") {
  const key = flag("--key");
  const source = join(root, key);
  if (!existsSync(source)) fail("An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist.");
  const outfile = rest.at(-1);
  if (!existsSync(dirname(outfile))) fail(`aws: [ERROR]: [Errno 2] No such file or directory: '${outfile}'`);
  copyFileSync(source, outfile);
  process.stdout.write(JSON.stringify({ ETag: `"${statSync(source).size}-${statSync(source).mtimeMs}"` }));
} else if (service === "s3api" && command === "put-object") {
  const target = join(root, flag("--key"));
  if (flag("--if-none-match") === "*" && existsSync(target)) fail("An error occurred (PreconditionFailed) when calling the PutObject operation");
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(flag("--body"), target);
  process.stdout.write("{}");
} else if (service === "s3" && command === "sync") {
  const [from, to] = rest;
  if (!from.startsWith("s3://")) fail("fake aws: only downloads are supported");
  const source = join(root, from.replace(/^s3:\/\/[^/]+\//, ""));
  mkdirSync(to, { recursive: true });
  if (existsSync(source)) cpSync(source, to, { recursive: true });
} else if (service === "s3api" && command === "list-objects-v2") {
  const prefix = flag("--prefix");
  const keys = [];
  const walk = (directory, relative) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(directory, entry.name), `${relative}${entry.name}/`);
      else keys.push(`${relative}${entry.name}`);
    }
  };
  walk(root, "");
  process.stdout.write(JSON.stringify(keys.filter((key) => key.startsWith(prefix))));
} else {
  fail(`fake aws: unsupported ${service} ${command}`);
}
