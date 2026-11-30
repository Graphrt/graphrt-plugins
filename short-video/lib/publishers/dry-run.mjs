/**
 * The dry-run publisher: says exactly what the chosen publisher would send, with which text and visibility, and
 * sends none of it. It needs no key, no token and no network. It is used while SHORT_VIDEO_PUBLISH_DRY_RUN is not
 * "0" (the default), so nothing reaches a platform until the owner turns publishing on.
 *
 *   direct    `would_send`: the platform API requests (lib/social-publisher.mjs planDirectPublish)
 *   composio  `would_call`: the Composio tool calls (planToolCalls)
 */
import { planDirectPublish } from "../social-publisher.mjs";
import { planToolCalls } from "./composio.mjs";

const FILE_PLACEHOLDER = Object.freeze({ name: "<the video>", mimetype: "video/mp4", s3key: "<set by the upload>" });
const DRY_RUN_NOTE = "dry run: nothing was uploaded or posted (set SHORT_VIDEO_PUBLISH_DRY_RUN=0 to publish)";

/**
 * Creates the dry-run publisher.
 *
 * @param settings - Plugin settings; `publisher` picks which plan is shown (object)
 * @returns `{name, publish}` (object)
 */
export function createDryRunPublisher(settings) {
  return {
    name: "dry_run",
    publish: async ({ platform, video, post }) => {
      const skipped = (note) => ({ platform, status: "skipped", visibility: post.visibility, id: null, url: null, note });
      const dryRun = { platform, status: "dry_run", visibility: post.visibility, id: null, url: null, note: DRY_RUN_NOTE };
      if (settings.publisher === "composio") {
        const plan = planToolCalls(platform, post, settings, { ...FILE_PLACEHOLDER, name: video.fileName });
        if (plan.skipped) return skipped(plan.skipped);
        return { ...dryRun, would_call: plan.calls.map((call) => ({ tool: call.tool, arguments: call.arguments })) };
      }
      const plan = planDirectPublish(platform, post, video, settings.direct);
      if (plan.skipped) return skipped(plan.skipped);
      return { ...dryRun, would_send: plan.requests };
    },
  };
}
