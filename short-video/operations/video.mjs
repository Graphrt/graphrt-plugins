/**
 * render_video: the MP4 (1080x1920, H.264 + AAC, 15-60 s) from a script, with voice, motion graphics and burned-in
 * captions, plus a cover image and a details file. The voice and the caption timing are billed; the render is local.
 */
import { normaliseScript } from "../lib/script.mjs";
import { produceVideo } from "../lib/video.mjs";
import { NICHE_PARAMETER } from "./niches.mjs";

const AUDIO_EXTENSIONS = ["mp3", "m4a", "aac", "wav", "ogg", "flac"];

const renderVideoOperation = {
  name: "render_video",
  title: "Make the video",
  description: "Makes the 1080x1920 MP4 from a script: voice, timed captions, motion graphics (paid, ~US$0.02/min)",
  parameters: {
    type: "object",
    properties: {
      niche: NICHE_PARAMETER,
      script: { type: "object", description: "From generate_script" },
      music: { type: "string", description: "Music file in SHORT_VIDEO_INPUT_DIRS" },
    },
    required: ["niche", "script"],
  },
  run: async ({ client, args, signal }) => {
    const niche = await client.niches.load(args.niche);
    const script = normaliseScript(args.script);
    const music = args.music ? await client.fileAccess.resolveInputFile(args.music, { parameterName: "music", extensions: AUDIO_EXTENSIONS }) : null;
    const result = await produceVideo(client, { niche, script, musicPath: music?.path ?? null, signal });
    return {
      data: {
        niche: niche.id,
        path: result.video.path,
        video: result.video,
        cover: result.cover,
        details: result.details,
        duration_seconds: Math.round(result.durationSeconds * 10) / 10,
        voice_seconds: Math.round(result.voiceSeconds * 10) / 10,
        speed_factor: Math.round(result.speedFactor * 100) / 100,
        caption_lines: result.captionLines.length,
        voice: { provider: result.voice.provider, voice: result.voice.voice, model: result.voice.model },
        title: script.title,
        caption: script.caption,
        hashtags: script.hashtags,
      },
    };
  },
};

export const videoOperations = [renderVideoOperation];
