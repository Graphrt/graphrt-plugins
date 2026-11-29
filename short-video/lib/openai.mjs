/**
 * The three OpenAI calls a video needs: the script (Responses API with a strict JSON schema), the voice
 * (`/audio/speech`, gpt-4o-mini-tts by default) and the word timestamps of the captions (`/audio/transcriptions`
 * with whisper-1, the model that returns word timestamps).
 *
 * Every call is billed, so none is retried after a timeout or a 5xx (the shared client only retries POSTs on 429),
 * and each error says where to check whether it was billed.
 */
import { createApiClient } from "./shared/api-client.mjs";
import { PluginError } from "./shared/graphrt-plugin.mjs";

export const OPENAI_BASE_URL = "https://api.openai.com/v1";
const BILLING_HINT = "it may have been billed; check platform.openai.com/usage before running it again";
const SCRIPT_TIMEOUT_MS = 240000;
const SPEECH_TIMEOUT_MS = 180000;
const TRANSCRIBE_TIMEOUT_MS = 180000;
export const TRANSCRIBE_MODEL = "whisper-1";

/**
 * Creates the OpenAI client.
 *
 * @param options - `{apiKey, fetchImpl}` (object)
 * @returns `{generateJson, synthesizeSpeech, transcribeWords}` (object)
 */
export function createOpenAiClient({ apiKey, fetchImpl }) {
  const api = createApiClient({
    baseUrl: OPENAI_BASE_URL,
    fetchImpl,
    authorize: ({ headers }) => {
      headers.authorization = `Bearer ${apiKey}`;
    },
    parseError: (status, body) => ({ message: describeOpenAiError(status, body) }),
  });
  return {
    generateJson: (request) => withBillingHint("The script request", () => generateJson(api, request)),
    synthesizeSpeech: (request) => withBillingHint("The voice request", () => synthesizeSpeech(api, request)),
    transcribeWords: (request) => withBillingHint("The caption timing request", () => transcribeWords(api, request)),
  };
}

function describeOpenAiError(status, body) {
  const message = body?.error?.message;
  return typeof message === "string" && message ? `OpenAI ${status}: ${message.slice(0, 500)}` : `OpenAI answered ${status}`;
}

async function withBillingHint(what, call) {
  try {
    return await call();
  } catch (callError) {
    if (!(callError instanceof PluginError) || callError.kind === "auth_error" || callError.kind === "invalid_input" || callError.kind === "cancelled") throw callError;
    throw new PluginError(`${what} failed: ${callError.message}; ${BILLING_HINT}`, { kind: callError.kind, retryable: false, retryAfterMs: callError.retryAfterMs });
  }
}

/**
 * One structured answer: the model must fill `schema` (strict).
 *
 * @param api - Shared API client (object)
 * @param request - `{model, instructions, input, schemaName, schema, signal}` (object)
 * @returns `{value, usage}`: the parsed JSON and the token counts (object)
 */
async function generateJson(api, { model, instructions, input, schemaName, schema, signal }) {
  const body = await api.request({
    method: "POST",
    path: "/responses",
    signal,
    timeoutMs: SCRIPT_TIMEOUT_MS,
    json: {
      model,
      instructions,
      input,
      store: false,
      ...(/^(gpt-5|o\d)/.test(model) ? { reasoning: { effort: "low" } } : {}),
      text: { format: { type: "json_schema", name: schemaName, strict: true, schema } },
    },
  });
  const refusal = findContent(body, "refusal");
  if (refusal) throw new PluginError(`The model refused to write this script: ${String(refusal.refusal).slice(0, 300)}`, { kind: "invalid_input" });
  const outputText = findContent(body, "output_text")?.text;
  if (typeof outputText !== "string") throw new PluginError(`The model returned no text (status ${body?.status ?? "unknown"})`, { kind: "api_error" });
  try {
    return { value: JSON.parse(outputText), usage: body.usage ?? null };
  } catch {
    throw new PluginError("The model's answer was not valid JSON", { kind: "api_error" });
  }
}

function findContent(body, type) {
  for (const item of Array.isArray(body?.output) ? body.output : []) {
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    const content = item.content.find((part) => part?.type === type);
    if (content) return content;
  }
  return null;
}

/**
 * Speech as WAV bytes.
 *
 * @param api - Shared API client (object)
 * @param request - `{model, voice, text, instructions, speed, signal}` (object)
 * @returns WAV bytes (Buffer)
 */
async function synthesizeSpeech(api, { model, voice, text, instructions, speed, signal }) {
  const { response } = await api.requestWithHeaders({
    method: "POST",
    path: "/audio/speech",
    signal,
    timeoutMs: SPEECH_TIMEOUT_MS,
    rawResponse: true,
    headers: { accept: "audio/wav" },
    json: { model, voice, input: text, response_format: "wav", ...(instructions ? { instructions } : {}), ...(speed && speed !== 1 ? { speed } : {}) },
  });
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Word timestamps of a WAV file.
 *
 * @param api - Shared API client (object)
 * @param request - `{wav, language, prompt, signal}`; `prompt` (the script) helps the spelling (object)
 * @returns `{text, duration, words: [{word, start, end}]}` (object)
 */
async function transcribeWords(api, { wav, language, prompt, signal }) {
  const form = new FormData();
  form.append("file", new Blob([wav], { type: "audio/wav" }), "voice.wav");
  form.append("model", TRANSCRIBE_MODEL);
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "word");
  if (language) form.append("language", language);
  // whisper-1 reads only the last 224 tokens of the prompt; the start of the script matters most for spelling.
  if (prompt) form.append("prompt", prompt.slice(0, 800));
  const body = await api.request({ method: "POST", path: "/audio/transcriptions", signal, timeoutMs: TRANSCRIBE_TIMEOUT_MS, body: form });
  const words = Array.isArray(body?.words) ? body.words.filter(isTimedWord) : [];
  if (words.length === 0) throw new PluginError("The transcription has no word timestamps", { kind: "api_error" });
  return { text: typeof body.text === "string" ? body.text : "", duration: Number(body.duration) || null, words };
}

function isTimedWord(entry) {
  return typeof entry?.word === "string" && entry.word.trim() !== "" && Number.isFinite(entry.start) && Number.isFinite(entry.end) && entry.end >= entry.start;
}
