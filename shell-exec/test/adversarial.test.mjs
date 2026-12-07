/**
 * Bypass attempts against run_command: command and argument smuggling, environment injection, symlink and
 * writable-directory tricks, agent rules, stdin, resource caps and process cleanup. Real child processes.
 * Skipped on Windows (macOS and Linux only, see the README).
 */
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";

const POSIX_ONLY = process.platform === "win32" ? "shell-exec supports macOS and Linux only" : false;
const test = (name, testBody) => nodeTest(name, { skip: POSIX_ONLY }, testBody);
const RUNNING_AS_ROOT = process.getuid?.() === 0 ? "running as root: every program counts as replaceable" : false;
const testAsNonRoot = (name, testBody) => nodeTest(name, { skip: POSIX_ONLY || RUNNING_AS_ROOT }, testBody);

const AS_NODE = { source: "node" };
const AS_TOOL = { source: "tool" };
const COMMANDS = "/bin/echo,/bin/sh,/bin/cat,/bin/pwd";

async function withShellExec(environment, work) {
  const baseDirectory = await realpath(await mkdtemp(join(tmpdir(), "graphrt-shell-exec-adversarial-")));
  const workspace = join(baseDirectory, "workspace");
  await mkdir(workspace);
  const runOperation = createOperationRunner(pluginDefinition, { SHELL_EXEC_COMMANDS: COMMANDS, SHELL_EXEC_ALLOWED_DIRS: workspace, ...environment });
  try {
    return await work({ runOperation, workspace, baseDirectory });
  } finally {
    await rm(baseDirectory, { recursive: true, force: true });
  }
}

const rulesFor = (...rules) => JSON.stringify(rules);

test("command names cannot be smuggled past the allowlist", async () => {
  await withShellExec({}, async ({ runOperation }) => {
    const attempts = ["", " echo", "echo ", "ECHO", "echo\n", "ec*", "e?ho", "~/echo", "-", "--", "../bin/echo", "/bin//echo", "/bin/./echo", "/bin/echo/", "/bin/echo/../sh", "//bin/echo", "echo;id", "echo|cat", "$(echo)", "`echo`", "bin/echo"];
    for (const command of attempts) {
      await assert.rejects(runOperation("run_command", { command, args: ["x"] }, AS_NODE), (error) => ["permission_denied", "invalid_input"].includes(error.kind), JSON.stringify(command));
    }
    await assert.rejects(runOperation("run_command", { command: "echo\0.sh" }, AS_NODE), { kind: "invalid_input" });
  });
});

test("two allowlisted programs with the same base name must be named by absolute path", async () => {
  await withShellExec({}, async ({ runOperation, baseDirectory }) => {
    const second = join(baseDirectory, "echo");
    await writeFile(second, "#!/bin/sh\necho second\n", { mode: 0o755 });
    const environment = { SHELL_EXEC_COMMANDS: `${COMMANDS},${second}` };
    await withShellExec(environment, async ({ runOperation: ambiguousRunner }) => {
      await assert.rejects(ambiguousRunner("run_command", { command: "echo" }, AS_NODE), { kind: "invalid_input", message: /absolute path/ });
      assert.equal((await ambiguousRunner("run_command", { command: "/bin/echo", args: ["first"] }, AS_NODE)).data.stdout, "first\n");
      assert.equal((await ambiguousRunner("run_command", { command: second }, AS_NODE)).data.stdout, "second\n");
    });
    assert.ok(runOperation);
  });
});

test("arguments that look like options, paths, variables or shell syntax are data", async () => {
  await withShellExec({}, async ({ runOperation, workspace }) => {
    const payload = ["-e", "--help", "-n", "$HOME", "${IFS}", "~", "*", "../../etc/passwd", "a\nb", "'; touch pwned; '", "\"; touch pwned; \"", "&", "||", ">out", "<in", "‮", ""];
    const { data } = await runOperation("run_command", { command: "/bin/sh", args: ["-c", 'for argument in "$@"; do printf "[%s]" "$argument"; done', "sh", ...payload] }, AS_NODE);
    assert.equal(data.stdout, `${payload.map((argument) => `[${argument}]`).join("")}`);
    await assert.rejects(realpath(join(workspace, "pwned")));
    await assert.rejects(realpath(join(workspace, "out")));
  });
});

test("limits on argument count, argument length and stdin size", async () => {
  await withShellExec({}, async ({ runOperation }) => {
    await assert.rejects(runOperation("run_command", { command: "echo", args: Array.from({ length: 257 }, () => "a") }, AS_NODE), { kind: "invalid_input" });
    await assert.rejects(runOperation("run_command", { command: "echo", args: ["a".repeat(32769)] }, AS_NODE), { kind: "invalid_input" });
    await assert.rejects(runOperation("run_command", { command: "cat", stdin: "a".repeat(1024 * 1024 + 1) }, AS_NODE), { kind: "invalid_input" });
    await assert.rejects(runOperation("run_command", { command: "cat", stdin: "é".repeat(600000) }, AS_NODE), { kind: "invalid_input" }, "stdin is measured in bytes, not characters");
    await assert.rejects(async () => runOperation("run_command", { command: "echo", args: [{ nested: true }] }, AS_NODE), { kind: "invalid_input" });
    await assert.rejects(async () => runOperation("run_command", { command: "echo", env: ["A=b"] }, AS_NODE), { kind: "invalid_input" });
  });
});

test("node env: loader, shell, interpreter and helper-program variables, PATH and HOME are refused in any case", async () => {
  await withShellExec({}, async ({ runOperation }) => {
    const refused = ["PATH", "HOME", "path", "Home", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "ENV", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_COUNT", "GIT_PAGER", "GIT_EXTERNAL_DIFF", "GIT_PROXY_COMMAND", "EDITOR", "PAGER", "LESSOPEN", "ld_preload", "LD_LIBRARY_PATH", "LD_AUDIT", "DYLD_LIBRARY_PATH", "node_options", "NODE_EXTRA_CA_CERTS", "PYTHONINSPECT", "PYTHONUSERBASE", "PERL5DB", "RUBYOPT", "CLASSPATH", "JAVA_TOOL_OPTIONS", "XDG_CONFIG_HOME", "MALLOC_PERTURB_", "GCONV_PATH", "TERMINFO"];
    for (const name of refused) {
      await assert.rejects(runOperation("run_command", { command: "echo", env: { [name]: "/tmp/x" } }, AS_NODE), { kind: "invalid_input", message: new RegExp(name, "i") }, name);
    }
  });
});

test("node env: malformed names and values are refused; ordinary variables pass", async () => {
  await withShellExec({}, async ({ runOperation }) => {
    for (const env of [{ "A=B": "x" }, { "A B": "x" }, { "": "x" }, { "1A": "x" }, { "A\nB": "x" }, { "A-B": "x" }, { A: "x\0y" }, { A: 1 }, { A: null }, { A: ["x"] }, { ["A".repeat(129)]: "x" }]) {
      await assert.rejects(runOperation("run_command", { command: "echo", env }, AS_NODE), { kind: "invalid_input" }, JSON.stringify(env).slice(0, 60));
    }
    const { data } = await runOperation("run_command", { command: "sh", args: ["-c", 'printf "%s|%s" "$REPORT_MONTH" "$MULTI"'], env: { REPORT_MONTH: "2026-11", MULTI: "a\nb" } }, AS_NODE);
    assert.equal(data.stdout, "2026-11|a\nb");
  });
});

test("the child never sees the plugin's own environment, whatever the variable is called", async () => {
  await withShellExec({ AWS_SECRET_ACCESS_KEY: "aws-secret-example-1", GITHUB_TOKEN: "ghp-test-token-1", SHELL_EXEC_TOOL_RULES: "[]", NODE_OPTIONS: "--inspect" }, async ({ runOperation }) => {
    const { data } = await runOperation("run_command", { command: "sh", args: ["-c", "env | sort"] }, AS_NODE);
    assert.deepEqual(data.stdout.trim().split("\n").map((line) => line.split("=")[0]).filter((name) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(name)), ["HOME", "LANG", "PATH"]);
    assert.ok(data.stdout.includes("PATH=/usr/bin:/bin:/usr/sbin:/sbin"));
  });
});

test("secrets are redacted from arguments, output and fail_on_error messages", async () => {
  await withShellExec({ DEPLOY_PASSWORD: "plugin-password-example" }, async ({ runOperation }) => {
    const result = await runOperation("run_command", { command: "sh", args: ["-c", 'echo "$MY_TOKEN" "plugin-password-example"; echo "$MY_TOKEN" >&2', "plugin-password-example"], env: { MY_TOKEN: "node-token-example-1" } }, AS_NODE);
    assert.equal(result.data.stdout, "[redacted] [redacted]\n");
    assert.equal(result.data.stderr, "[redacted]\n");
    assert.ok(result.data.args.includes("[redacted]"));
    await assert.rejects(runOperation("run_command", { command: "sh", args: ["-c", 'echo "$MY_TOKEN" >&2; exit 2'], env: { MY_TOKEN: "node-token-example-1" }, fail_on_error: true }, AS_NODE), (error) => error.kind === "plugin_error" && !error.message.includes("node-token-example-1") && /exit code 2/.test(error.message));
  });
});

test("cwd: NUL, files, home shortcuts, symlinks that stay inside and parent hops are handled", async () => {
  await withShellExec({}, async ({ runOperation, workspace, baseDirectory }) => {
    await mkdir(join(workspace, "real"));
    await writeFile(join(workspace, "a-file"), "x");
    await symlink(join(workspace, "real"), join(workspace, "link-inside"));
    await symlink(baseDirectory, join(workspace, "link-up"));
    assert.equal((await runOperation("run_command", { command: "pwd", cwd: "link-inside" }, AS_NODE)).data.stdout.trim(), join(workspace, "real"));
    assert.equal((await runOperation("run_command", { command: "pwd", cwd: "real/../real" }, AS_NODE)).data.stdout.trim(), join(workspace, "real"));
    for (const cwd of ["a-file", "~", "..", "../..", "/", "/etc", "link-up", "real/../..", "missing"]) {
      await assert.rejects(runOperation("run_command", { command: "pwd", cwd }, AS_NODE), { kind: "not_found" }, cwd);
    }
    await assert.rejects(runOperation("run_command", { command: "pwd", cwd: "a\0b" }, AS_NODE), { kind: "invalid_input" });
  });
});

test("agents: unknown call sources are treated as agents, never as workflow nodes", async () => {
  await withShellExec({}, async ({ runOperation }) => {
    for (const source of ["tool", "webhook", "", "NODE", "node "]) {
      await assert.rejects(runOperation("run_command", { command: "echo", args: ["x"] }, { source }), { kind: "permission_denied" }, JSON.stringify(source));
    }
  });
});

testAsNonRoot("agents: stdin is data the rule must approve (allowStdin), env is never allowed", async () => {
  const noStdin = rulesFor({ command: "/bin/cat" });
  await withShellExec({ SHELL_EXEC_TOOL_RULES: noStdin }, async ({ runOperation }) => {
    assert.equal((await runOperation("run_command", { command: "cat" }, AS_TOOL)).data.exit_code, 0);
    await assert.rejects(runOperation("run_command", { command: "cat", stdin: "payload" }, AS_TOOL), { kind: "permission_denied", message: /stdin/ });
  });
  await withShellExec({ SHELL_EXEC_TOOL_RULES: rulesFor({ command: "/bin/cat", allowStdin: true }) }, async ({ runOperation }) => {
    assert.equal((await runOperation("run_command", { command: "cat", stdin: "payload" }, AS_TOOL)).data.stdout, "payload");
    await assert.rejects(runOperation("run_command", { command: "cat", stdin: "payload", env: {} }, AS_TOOL), { kind: "permission_denied" }, "even an empty env object is refused");
  });
  await withShellExec({ SHELL_EXEC_TOOL_RULES: rulesFor({ command: "/bin/cat", allowStdin: "yes" }) }, async ({ runOperation }) => {
    await assert.rejects(runOperation("run_command", { command: "cat" }, AS_TOOL), { kind: "invalid_input" });
  });
});

testAsNonRoot("agents: argPattern bypass attempts (newline, alternation, prefix reuse, path tricks, empty arguments)", async () => {
  const rules = rulesFor({ command: "/bin/echo", argsPrefix: ["-n"], argPattern: "report-[0-9]{4}\\.txt|summary\\.txt", maxExtraArgs: 2 });
  await withShellExec({ SHELL_EXEC_TOOL_RULES: rules }, async ({ runOperation }) => {
    assert.equal((await runOperation("run_command", { command: "/bin/echo", args: ["-n", "report-2026.txt", "summary.txt"] }, AS_TOOL)).data.stdout, "report-2026.txt summary.txt");
    const attempts = [
      ["-n", "report-2026.txt\n"], ["-n", "\nreport-2026.txt"], ["-n", "report-2026.txt\nrm"], ["-n", "xreport-2026.txt"], ["-n", "report-2026.txtx"], ["-n", "summary.txt/../../x"],
      ["-n", "../summary.txt"], ["-n", "report-2026.txt", "summary.txt", "summary.txt"], ["-n", ""], ["-n", "-e"], ["-e", "report-2026.txt"], ["-n", "report-2026.txt\u0000"],
      [], ["report-2026.txt"], ["-n", "-n", "summary.txt"], ["-n", "report-２０２６.txt"], ["-n", `${"a".repeat(5000)}`],
    ];
    for (const args of attempts) {
      await assert.rejects(runOperation("run_command", { command: "/bin/echo", args }, AS_TOOL), (error) => ["permission_denied", "invalid_input"].includes(error.kind), JSON.stringify(args).slice(0, 80));
    }
  });
});

testAsNonRoot("agents: rules are matched on the exact path, not the base name or another allowlisted program", async () => {
  await withShellExec({ SHELL_EXEC_TOOL_RULES: rulesFor({ command: "/bin/echo", argsPrefix: ["ok"] }) }, async ({ runOperation }) => {
    await assert.rejects(runOperation("run_command", { command: "sh", args: ["ok"] }, AS_TOOL), { kind: "permission_denied" });
    await assert.rejects(runOperation("run_command", { command: "/bin/sh", args: ["-c", "echo ok"] }, AS_TOOL), { kind: "permission_denied" });
    await assert.rejects(runOperation("run_command", { command: "cat", args: ["ok"] }, AS_TOOL), { kind: "permission_denied" });
    assert.equal((await runOperation("run_command", { command: "echo", args: ["ok"] }, AS_TOOL)).data.stdout, "ok\n");
  });
});

test("tool rules: unbalanced patterns that only compile once wrapped, bad types and oversized limits are refused", async () => {
  const bad = [
    { command: "/bin/echo", argPattern: "a)|(b" },
    { command: "/bin/echo", argPattern: "(?<n>a" },
    { command: "/bin/echo", argPattern: "x".repeat(1001) },
    { command: "/bin/echo", argPattern: 5 },
    { command: "/bin/echo", argPattern: "a", maxExtraArgs: 65 },
    { command: "/bin/echo", argPattern: "a", maxExtraArgs: -1 },
    { command: "/bin/echo", argPattern: "a", maxExtraArgs: 1.5 },
    { command: "/bin/echo", maxExtraArgs: 2 },
    { command: "/bin/echo", argsPrefix: [1] },
    { command: "/bin/../bin/echo" },
    { command: "/bin/echo/" },
    { command: "/bin/cat" , allowStdin: 1 },
  ];
  for (const rule of bad) {
    await withShellExec({ SHELL_EXEC_COMMANDS: COMMANDS, SHELL_EXEC_TOOL_RULES: rulesFor(rule) }, async ({ runOperation }) => {
      await assert.rejects(runOperation("run_command", { command: "echo", args: ["a"] }, AS_TOOL), (error) => ["invalid_input", "setup_required"].includes(error.kind), JSON.stringify(rule).slice(0, 60));
    });
  }
  await withShellExec({ SHELL_EXEC_TOOL_RULES: "not json" }, async ({ runOperation }) => {
    assert.equal((await runOperation("run_command", { command: "echo", args: ["still fine for nodes"] }, AS_NODE)).data.exit_code, 0);
  });
});

testAsNonRoot("agents may not run a program that a writable directory on its path lets anyone swap, even through a symlink", async () => {
  const baseDirectory = await realpath(await mkdtemp(join(tmpdir(), "graphrt-shell-exec-symlink-")));
  try {
    const link = join(baseDirectory, "tool-link");
    const nested = join(baseDirectory, "a", "b");
    await mkdir(nested, { recursive: true });
    const script = join(nested, "tool.sh");
    await writeFile(script, "#!/bin/sh\necho hi\n", { mode: 0o755 });
    await symlink(script, link);
    await chmod(script, 0o555);
    await chmod(nested, 0o555);
    for (const executable of [link, script]) {
      await withShellExec({ SHELL_EXEC_COMMANDS: `${COMMANDS},${executable}`, SHELL_EXEC_TOOL_RULES: rulesFor({ command: executable }) }, async ({ runOperation }) => {
        await assert.rejects(runOperation("run_command", { command: executable }, AS_TOOL), { kind: "permission_denied", message: /writable/ }, executable);
        assert.equal((await runOperation("run_command", { command: executable }, AS_NODE)).data.exit_code, 0);
      });
    }
  } finally {
    await chmod(join(baseDirectory, "a", "b"), 0o755).catch(() => {});
    await rm(baseDirectory, { recursive: true, force: true });
  }
});

test("a program that stops being executable after configuration is refused, not run", async () => {
  const baseDirectory = await realpath(await mkdtemp(join(tmpdir(), "graphrt-shell-exec-mode-")));
  try {
    const script = join(baseDirectory, "job.sh");
    await writeFile(script, "#!/bin/sh\necho ran\n", { mode: 0o644 });
    await withShellExec({ SHELL_EXEC_COMMANDS: `${COMMANDS},${script}` }, async ({ runOperation }) => {
      await assert.rejects(runOperation("run_command", { command: script }, AS_NODE), { kind: "setup_required", message: /not an executable/ });
    });
    await withShellExec({ SHELL_EXEC_COMMANDS: `${COMMANDS},${baseDirectory}` }, async ({ runOperation }) => {
      await assert.rejects(runOperation("run_command", { command: baseDirectory }, AS_NODE), { kind: "setup_required" }, "a directory is not an executable");
    });
  } finally {
    await rm(baseDirectory, { recursive: true, force: true });
  }
});

test("settings: relative, non-normalised and out-of-range values are refused", async () => {
  for (const [name, value] of [["SHELL_EXEC_COMMANDS", "/bin/../bin/echo"], ["SHELL_EXEC_COMMANDS", "./echo"], ["SHELL_EXEC_COMMANDS", "/bin/echo\n/bin/sh"], ["SHELL_EXEC_TIMEOUT_MS", "99"], ["SHELL_EXEC_TIMEOUT_MS", "600001"], ["SHELL_EXEC_TIMEOUT_MS", "abc"], ["SHELL_EXEC_MAX_OUTPUT_BYTES", "1023"], ["SHELL_EXEC_MAX_OUTPUT_BYTES", "-1"], ["SHELL_EXEC_ALLOWED_DIRS", "relative/dir"]]) {
    await withShellExec({ [name]: value }, async ({ runOperation }) => {
      await assert.rejects(runOperation("run_command", { command: "echo" }, AS_NODE), { kind: "invalid_input" }, `${name}=${JSON.stringify(value)}`);
    });
  }
});

test("a node cannot raise the timeout above SHELL_EXEC_TIMEOUT_MS", async () => {
  await withShellExec({ SHELL_EXEC_TIMEOUT_MS: "300" }, async ({ runOperation }) => {
    const started = Date.now();
    await assert.rejects(runOperation("run_command", { command: "sh", args: ["-c", "sleep 30"], command_timeout_ms: 600000 }, AS_NODE), { kind: "timeout" });
    assert.ok(Date.now() - started < 5000);
  });
});

test("a program that ignores SIGTERM and SIGHUP is still killed at the timeout", async () => {
  await withShellExec({}, async ({ runOperation }) => {
    const started = Date.now();
    await assert.rejects(runOperation("run_command", { command: "sh", args: ["-c", "trap '' TERM HUP INT; while :; do sleep 1; done"], command_timeout_ms: 400 }, AS_NODE), { kind: "timeout" });
    assert.ok(Date.now() - started < 5000);
  });
});

test("stderr has its own cap, and one huge write is cut at the cap", async () => {
  await withShellExec({ SHELL_EXEC_MAX_OUTPUT_BYTES: "2048" }, async ({ runOperation }) => {
    const { data } = await runOperation("run_command", { command: "sh", args: ["-c", "while :; do printf '%0100d' 0 >&2; done"], command_timeout_ms: 10000 }, AS_NODE);
    assert.equal(data.stderr_truncated, true);
    assert.equal(data.stdout_truncated, false);
    assert.equal(Buffer.byteLength(data.stderr), 2048);
    assert.equal(data.signal, "SIGKILL");
    const small = await runOperation("run_command", { command: "echo", args: ["a".repeat(30000)] }, AS_NODE);
    assert.equal(small.data.stdout_truncated, true);
    assert.equal(Buffer.byteLength(small.data.stdout), 2048);
  });
});

test("background processes a program leaves behind are killed when it exits", async () => {
  await withShellExec({}, async ({ runOperation, workspace }) => {
    const marker = join(workspace, "orphan-survived");
    const started = Date.now();
    const { data } = await runOperation("run_command", { command: "sh", args: ["-c", `(sleep 2; touch ${marker}) & exit 0`], command_timeout_ms: 10000 }, AS_NODE);
    assert.equal(data.exit_code, 0);
    assert.ok(Date.now() - started < 1500, "the call must not wait for the orphan");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2500));
    await assert.rejects(realpath(marker));
  });
});

test("an already-cancelled call never starts the program", async () => {
  await withShellExec({}, async ({ runOperation, workspace }) => {
    const marker = join(workspace, "started");
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runOperation("run_command", { command: "sh", args: ["-c", `touch ${marker}`] }, { source: "node", signal: controller.signal }), { kind: "cancelled" });
    await assert.rejects(realpath(marker));
  });
});

test("a program that closes stdin early or reads none does not break the call", async () => {
  await withShellExec({}, async ({ runOperation }) => {
    const { data } = await runOperation("run_command", { command: "sh", args: ["-c", "exit 0"], stdin: "x".repeat(900000) }, AS_NODE);
    assert.equal(data.exit_code, 0);
  });
});
