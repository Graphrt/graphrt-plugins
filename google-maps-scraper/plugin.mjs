// graphrt plugin `google-maps-scraper`: search Google Maps and extract business phone numbers.
//
// Run it in a workflow with:  graphrt run example.yaml --plugins <parent dir>
// Never console.log (stdout carries the plugin protocol); use console.error.
import { Plugin } from "./graphrt-plugin.mjs";
import { combineSignals, createDeadlineSignal } from "./lib/cancellation.mjs";
import { buildFrameName, resolveLiveViewDirectory } from "./lib/live-view.mjs";
import { collectPhones, validateSearchConfig } from "./lib/parse.mjs";
import { searchPlaces } from "./lib/scraper.mjs";

// Set by a host app that shows the browser live (graphrt desktop); unset = no frames.
const LIVE_VIEW_DIRECTORY = resolveLiveViewDirectory(process.env);

// Slightly under the manifest's `timeout_ms` (300000) so the browser closes first.
const TOOL_DEADLINE_MS = 290000;
const NODE_DEADLINE_MS = 290000;

const TOOL_DESCRIPTION =
  "Search Google Maps and return matching places with phone, address, website and rating. Slow (about 1-2 seconds per place), rate limited and may be blocked by Google; keep max_results small";

const SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: { type: "string", maxLength: 200, description: "What to search on Google Maps, e.g. \"bengkel motor Bandung\" (up to 200 characters)" },
    max_results: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "Maximum places to return" },
    language: { type: "string", default: "id", description: "Google Maps interface language code" },
    headless: { type: "boolean", default: true, description: "Run the browser without a window" },
  },
  required: ["query"],
};

/**
 * Validates config, runs the Maps search and shapes the shared output.
 *
 * @param config - Raw node config or tool arguments (object)
 * @param hooks - `{signal, onProgress, liveView}` forwarded to searchPlaces
 * @returns `{results, phones, count, skipped, warnings}` (Promise<object>)
 * @throws PluginError - From validation or the scraper
 */
async function runSearch(config, hooks) {
  const searchOptions = validateSearchConfig(config);
  const { places, skipped, warnings } = await searchPlaces(searchOptions, hooks);
  return { results: places, phones: collectPhones(places), count: places.length, skipped, warnings };
}

new Plugin("google-maps-scraper")
  .node("google-maps-scraper.search", async (ctx, req) => {
    const searchOutput = await runSearch(req.config, {
      // Own deadline too, so the browser closes before the host's timeout even if the host never cancels.
      signal: combineSignals(ctx.signal, createDeadlineSignal(NODE_DEADLINE_MS)),
      onProgress: (progressInfo) => ctx.progress("place", progressInfo),
      liveView: { directory: LIVE_VIEW_DIRECTORY, frameName: buildFrameName(req.nodeId) },
    });
    return { outputs: searchOutput };
  })
  .tool(
    {
      name: "search_places",
      description: TOOL_DESCRIPTION,
      parameters: SEARCH_PARAMETERS,
    },
    async (toolArguments) => {
      // The SDK gives tools no cancel signal, so stop before the host's 300 s timeout.
      const searchOutput = await runSearch(toolArguments, {
        signal: createDeadlineSignal(TOOL_DEADLINE_MS),
        liveView: { directory: LIVE_VIEW_DIRECTORY, frameName: buildFrameName(null) },
      });
      const resultsText = JSON.stringify(searchOutput.results);
      const notice = searchOutput.warnings.length > 0 ? `\nNote: ${searchOutput.skipped} place(s) left out. ${searchOutput.warnings.join("; ")}` : "";
      return { text: resultsText + notice, data: searchOutput };
    },
  )
  .run();
