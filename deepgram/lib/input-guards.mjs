/**
 * Input checks the declarative REST spec cannot express (max text length, http(s) URLs). They run before the
 * operation's own run, so a bad call never sends a request.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

export const MAX_TTS_CHARACTERS = 2000;

/**
 * Returns a copy of the definition where each guarded operation first runs its check on the call's args.
 *
 * @param pluginDefinition - Definition from defineRestPlugin or an earlier guard (object)
 * @param checksByOperation - Operation name to a function (args) that throws PluginError on bad input (object)
 * @returns The definition with the guarded operations (object)
 * @throws Error - When an operation does not exist
 */
export function withInputChecks(pluginDefinition, checksByOperation) {
  for (const operationName of Object.keys(checksByOperation)) {
    if (!pluginDefinition.operations.some((operation) => operation.name === operationName)) throw new Error(`withInputChecks: unknown operation ${operationName}`);
  }
  const guard = (operation) => {
    const check = checksByOperation[operation.name];
    if (!check) return operation;
    return {
      ...operation,
      run: (context) => {
        check(context.args);
        return operation.run(context);
      },
    };
  };
  return { ...pluginDefinition, operations: pluginDefinition.operations.map(guard) };
}

/** Refuses text over the Aura limit with a clear message instead of a bare 413 from Deepgram. */
export function checkSpeechText(args) {
  const length = [...String(args.text ?? "")].length;
  if (length > MAX_TTS_CHARACTERS) {
    throw new PluginError(`The text has ${length} characters, but text to speech accepts at most ${MAX_TTS_CHARACTERS}. Split it into shorter parts and convert each one.`, { kind: "invalid_input" });
  }
}

/** Refuses a media or text URL that is not http(s), before Deepgram is asked to fetch it. */
export function checkHttpUrl(args) {
  if (args.url === undefined || args.url === "") return;
  let parsed;
  try {
    parsed = new URL(String(args.url));
  } catch {
    throw new PluginError("`url` is not a valid web address. Use a full link that starts with https://", { kind: "invalid_input" });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PluginError("`url` must be an http or https link", { kind: "invalid_input" });
  }
}
