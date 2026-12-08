/**
 * Runs `git` and `gh` for the opener with a GitHub App token in the environment, **without the token ever being able to reach a log**:
 *
 * - the token is **never in an argument**, in a URL or in a `-c` option (an argument is in `ps`, in a message built from it, and in a log): `git push` gets it
 *   from a credential helper that reads it from an environment variable (`GIT_CONFIG_*` configures the helper, the helper echoes the variable), and `gh`
 *   reads `GH_TOKEN`;
 * - the output of a command is captured and **never printed**; a failure says the command's name, its first argument and the first line of what it said,
 *   and that line is **redacted** of the token in every form it can take (the token, the `x-access-token:` pair, either of them in base64, percent-encoded,
 *   and as the password of a URL).
 */
import { spawnSync } from "node:child_process";

const USERNAME = "x-access-token";

/** Every form a token can appear in; empty or very short secrets are ignored (they would redact ordinary words). */
export function secretForms(token) {
  if (typeof token !== "string" || token.length < 8) return [];
  const forms = new Set();
  for (const value of [token, `${USERNAME}:${token}`, encodeURIComponent(token), `${USERNAME}:${encodeURIComponent(token)}`, `${encodeURIComponent(USERNAME)}:${encodeURIComponent(token)}`]) {
    forms.add(value);
    // base64 and its url-safe and unpadded variants: a header carries `basic <base64(user:token)>`.
    const base64 = Buffer.from(value).toString("base64");
    forms.add(base64);
    forms.add(base64.replace(/=+$/, ""));
    forms.add(base64.replace(/\+/g, "-").replace(/\//g, "_"));
    forms.add(base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
  }
  // The blocks of a base64 text that is shifted by the bytes before the token (a header has `basic ` or the user name in front of it).
  for (const prefix of ["", "x", "xx", `${USERNAME}:`, `${USERNAME}:x`, `${USERNAME}:xx`]) {
    const base64 = Buffer.from(`${prefix}${token}`).toString("base64").replace(/=+$/, "");
    if (base64.length > 16) forms.add(base64.slice(Math.ceil(prefix.length / 3) * 4, -4));
  }
  return [...forms].filter((form) => form.length >= 8);
}

/** The text with every form of every secret replaced. */
export function redactSecrets(text, secrets) {
  let result = String(text ?? "");
  for (const form of secrets.flatMap(secretForms).sort((left, right) => right.length - left.length)) result = result.split(form).join("***");
  return result.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g, "$1***@").replace(/(authorization:\s*(?:basic|bearer|token)\s+)\S+/gi, "$1***");
}

/**
 * The environment that makes `git push` authenticate with the token and nothing else: a credential helper for github.com that echoes an environment
 * variable. Nothing here contains the token except the variable that holds it.
 */
export function gitCredentialEnvironment(token) {
  return {
    GIT_TERMINAL_PROMPT: "0",
    // Two settings, in order: an empty `credential.helper` first (it clears every helper of the machine's system and global configuration, so none of them can
    // answer before ours), then ours for github.com only.
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
    GIT_CONFIG_VALUE_1: `!f() { echo username=${USERNAME}; echo "password=$AUTOUPDATE_PUSH_TOKEN"; }; f`,
    AUTOUPDATE_PUSH_TOKEN: token,
  };
}

/**
 * @param options.secrets - The tokens to keep out of every message (string[])
 * @param options.spawn - `spawnSync` (function, a fake in the tests)
 * @returns `(name, argumentList, {environment, cwd}) => stdout` (function)
 */
export function makeCommand({ secrets = [], spawn = spawnSync, timeoutMs = 2 * 60 * 1000, cwd = process.cwd() } = {}) {
  return (name, argumentList, { environment = {}, directory = cwd } = {}) => {
    const result = spawn(name, argumentList, { cwd: directory, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...environment }, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.status !== 0) {
      const said = redactSecrets(String(result.stderr || result.error?.message || "").trim().split("\n")[0], [...secrets, environment.AUTOUPDATE_PUSH_TOKEN].filter(Boolean));
      throw new Error(`${name} ${redactSecrets(String(argumentList[0] ?? ""), secrets)} failed: ${said.slice(0, 200)}`);
    }
    return result.stdout;
  };
}
