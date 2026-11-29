/**
 * Voice providers behind one small interface, so a niche can switch the voice without touching the rest:
 *
 *   provider.synthesize({ text, signal }) -> Promise<{ wav: Buffer, provider, voice, model }>
 *
 * `openai` (default): gpt-4o-mini-tts with the niche's voice and spoken-style instructions.
 * `elevenlabs`: text-to-speech with the niche's voice id, as raw 24 kHz PCM wrapped in a WAV header.
 * Both are billed per character, so neither is retried after an unknown outcome.
 */
import { createApiClient } from "./shared/api-client.mjs";
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { pathSegment } from "./shared/path.mjs";
import { pcm16ToWav, readWavInfo } from "./wav.mjs";

export const ELEVENLABS_BASE_URL = "https://api.elevenlabs.io";
const ELEVENLABS_SAMPLE_RATE = 24000;
const ELEVENLABS_TIMEOUT_MS = 180000;

/**
 * Builds the provider a niche asks for.
 *
 * @param niche - Normalised niche (object)
 * @param context - `{openai, ttsModel, elevenlabsKey, fetchImpl}`: the OpenAI client, the TTS model, and the
 *   ElevenLabs key when the niche uses ElevenLabs (object)
 * @returns `{name, synthesize}` (object)
 */
export function createVoiceProvider(niche, { openai, ttsModel, elevenlabsKey, fetchImpl }) {
  const { voice } = niche;
  if (voice.provider === "elevenlabs") return createElevenLabsProvider(voice, niche.language, { apiKey: elevenlabsKey, fetchImpl });
  return {
    name: "openai",
    synthesize: async ({ text, signal }) => {
      const wav = await openai.synthesizeSpeech({ model: ttsModel, voice: voice.voice, text, instructions: voice.style, speed: voice.speed, signal });
      readWavInfo(wav);
      return { wav, provider: "openai", voice: voice.voice, model: ttsModel };
    },
  };
}

function createElevenLabsProvider(voice, language, { apiKey, fetchImpl }) {
  const api = createApiClient({
    baseUrl: ELEVENLABS_BASE_URL,
    fetchImpl,
    authorize: ({ headers }) => {
      headers["xi-api-key"] = apiKey;
      return [apiKey];
    },
    parseError: (status, body) => {
      const detail = body?.detail;
      const message = typeof detail === "string" ? detail : typeof detail?.message === "string" ? detail.message : null;
      return { message: message ? `ElevenLabs ${status}: ${message.slice(0, 300)}` : `ElevenLabs answered ${status}` };
    },
  });
  return {
    name: "elevenlabs",
    synthesize: async ({ text, signal }) => {
      try {
        const { response } = await api.requestWithHeaders({
          method: "POST",
          path: `/v1/text-to-speech/${pathSegment(voice.elevenlabs_voice_id)}`,
          query: { output_format: `pcm_${ELEVENLABS_SAMPLE_RATE}` },
          signal,
          timeoutMs: ELEVENLABS_TIMEOUT_MS,
          rawResponse: true,
          headers: { accept: "audio/pcm" },
          json: { text, model_id: voice.elevenlabs_model, language_code: language, voice_settings: { stability: 0.45, similarity_boost: 0.8, speed: voice.speed } },
        });
        const pcm = Buffer.from(await response.arrayBuffer());
        if (pcm.length < 2) throw new PluginError("ElevenLabs returned no audio", { kind: "api_error" });
        return { wav: pcm16ToWav(pcm, ELEVENLABS_SAMPLE_RATE), provider: "elevenlabs", voice: voice.elevenlabs_voice_id, model: voice.elevenlabs_model };
      } catch (callError) {
        if (!(callError instanceof PluginError) || ["auth_error", "invalid_input", "cancelled"].includes(callError.kind)) throw callError;
        throw new PluginError(`The ElevenLabs voice request failed: ${callError.message}; it may have used characters, check elevenlabs.io > Usage before running it again`, { kind: callError.kind, retryable: false });
      }
    },
  };
}
