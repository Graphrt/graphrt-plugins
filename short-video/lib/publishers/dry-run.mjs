/**
 * The dry-run publisher: says exactly which tool calls would be made, with which text and visibility, and makes
 * none. It needs no key and no network. It is used while SHORT_VIDEO_PUBLISH_DRY_RUN is not "0" (the default), so
 * nothing reaches a platform until the owner turns publishing on.
 */
import { planToolCalls } from "./composio.mjs";

const FILE_PLACEHOLDER = Object.freeze({ name: "<the video>", mimetype: "video/mp4", s3key: "<set by the upload>" });

/**
 * Creates the dry-run publisher.
 *
 * @param settings - Plugin settings (object)
 * @returns `{name, publish}` (object)
 */
export function createDryRunPublisher(settings) {
  return {
    name: "dry_run",
    publish: async ({ platform, video, post }) => {
      const plan = planToolCalls(platform, post, settings, { ...FILE_PLACEHOLDER, name: video.fileName });
      if (plan.skipped) return { platform, status: "skipped", visibility: post.visibility, id: null, url: null, note: plan.skipped };
      return {
        platform, status: "dry_run", visibility: post.visibility, id: null, url: null,
        note: "dry run: nothing was uploaded or posted (set SHORT_VIDEO_PUBLISH_DRY_RUN=0 to publish)",
        would_call: plan.calls.map((call) => ({ tool: call.tool, arguments: call.arguments })),
      };
    },
  };
}
