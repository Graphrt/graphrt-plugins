/**
 * Reading niches: get_niche (free, no key needed) reports a broken or missing niche as `problem` instead of failing,
 * so a workflow can say what to fix in plain words; without a niche it lists them all.
 */
import { describeSlot, nextSlot } from "../lib/schedule.mjs";
import { PRIVATE_MEANS } from "../lib/publishers/platforms.mjs";

export const NICHE_PARAMETER = { type: "string", maxLength: 64 };
/** Rough cost of one video with the default models, in US dollars (script + 60 s of voice + 60 s of transcription). */
export const ESTIMATED_COST_USD = 0.03;

/**
 * Describes a niche for people and workflows.
 *
 * @param niche - Normalised niche (object)
 * @param nowMs - Current time (number)
 * @returns Description (object)
 */
export function describeNiche(niche, nowMs) {
  const next = niche.schedule ? nextSlot(niche.schedule, nowMs) : null;
  return {
    id: niche.id,
    name: niche.name,
    origin: niche.origin,
    language: niche.language,
    topic: niche.topic,
    duration_seconds: niche.duration_seconds,
    visual_style: niche.visual.style,
    palette: niche.visual.palette,
    voice: niche.voice.provider === "elevenlabs" ? `elevenlabs ${niche.voice.elevenlabs_voice_id}` : `openai ${niche.voice.voice}`,
    platforms: niche.publish.platforms,
    visibility: niche.publish.visibility,
    schedule: niche.schedule ? niche.schedule.slots.map((slot) => slot.text) : [],
    schedule_timezone: niche.schedule?.timezone ?? null,
    next_post_at: next ? new Date(next).toISOString() : null,
    next_post_text: next ? describeSlot(next, niche.schedule.timezone) : null,
  };
}

const getNicheOperation = {
  name: "get_niche",
  title: "Get a niche",
  description: "Checks a niche (faults in `problem`); without one, lists all",
  parameters: { type: "object", properties: { niche: NICHE_PARAMETER } },
  run: async ({ client, args }) => {
    if (!args.niche?.trim()) return { data: { problem: "", niche: null, niches: await listNiches(client) } };
    let niche;
    try {
      niche = await client.niches.load(args.niche);
    } catch (loadError) {
      if (loadError.kind !== "invalid_input" && loadError.kind !== "not_found") throw loadError;
      return { data: { problem: loadError.message, niche: null } };
    }
    const description = describeNiche(niche, client.now());
    const privateMeans = Object.fromEntries(niche.publish.platforms.map((platform) => [platform, PRIVATE_MEANS[platform]]));
    return {
      data: {
        problem: "",
        niche: description,
        platforms_text: niche.publish.platforms.join(", "),
        private_means: privateMeans,
        estimated_cost_usd: ESTIMATED_COST_USD,
        publish_dry_run: client.settings.publishDryRun,
      },
    };
  },
};

// Every niche there is; a file that cannot be read shows its problem instead of its settings.
async function listNiches(client) {
  const nowMs = client.now();
  return (await client.niches.list()).map((niche) => (niche.problem && !niche.name
    ? { id: niche.id, origin: niche.origin, problem: niche.problem }
    : { ...describeNiche(niche, nowMs), problem: niche.problem ?? null }));
}

export const nicheOperations = [getNicheOperation];
