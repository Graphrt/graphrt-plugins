/**
 * Google Maps scraper built on Playwright (Chromium).
 *
 * Flow: open the search URL → accept the consent screen if shown → either read
 * the single place Google jumped to, or scroll the result feed, collect place
 * links and visit each one to read its details.
 *
 * Selectors follow the Maps UI as of late 2026 and will need updating when
 * Google changes it. Logs go to stderr only (stdout carries the plugin protocol).
 */
import { chromium } from "playwright";
import { PluginError } from "../graphrt-plugin.mjs";
import { bindAbortToBrowser, toCancelledIfAborted } from "./cancellation.mjs";
import {
  buildSearchUrl,
  classifyLaunchError,
  extractPlaceDetails,
  isAllowedNavigationUrl,
  isBlockedPage,
  isMapsPlaceUrl,
  parseRating,
} from "./parse.mjs";
import { createRateGuard } from "./rate-guard.mjs";
import { startLiveView } from "./live-view.mjs";
import { FEED_SELECTOR, probeSearchPage, waitForSearchOutcome } from "./search-outcome.mjs";

const NAVIGATION_TIMEOUT_MS = 30000;
const BROWSER_LAUNCH_TIMEOUT_MS = 30000;
// Pause between two place pages, so one search is not a burst of requests.
const PLACE_PAUSE_MS = 700;
const MAX_WARNINGS = 20;
// Shared by every search in this process (see rate-guard.mjs).
const rateGuard = createRateGuard();
const PLACE_READY_TIMEOUT_MS = 10000;
const SCROLL_PAUSE_MS = 1200;
const MAX_IDLE_SCROLLS = 3;
const PLACE_LINK_SELECTOR = 'a[href*="/maps/place/"]';
const CONSENT_BUTTON_SELECTOR = [
  'button:has-text("Accept all")',
  'button:has-text("Terima semua")',
  'form[action*="consent"] button[aria-label*="Accept" i]',
].join(", ");

/**
 * Searches Google Maps and returns details for up to `maxResults` places.
 *
 * @param options - Validated search options (see validateSearchConfig)
 * @param options.query - Search text (string)
 * @param options.maxResults - Maximum places to return (number)
 * @param options.language - Interface language code (string)
 * @param options.headless - Run the browser without a window (boolean)
 * @param hooks - Optional runtime hooks
 * @param hooks.signal - Cancels the search when aborted (AbortSignal)
 * @param hooks.onProgress - Called after each place with `{index, total, name}`
 * @param hooks.liveView - `{directory, frameName}` for startLiveView; omitted or null directory = off (object)
 * @returns `{places, skipped, warnings}`: places as `{name, phone, address, website, website_label, rating, maps_url}`
 *   (empty when Maps finds nothing), the number of places that could not be read, and short messages
 *   explaining what was skipped (Promise<object>)
 * @throws PluginError kinds `blocked`, `timeout`, `setup_required`, `browser_error`, `cancelled`
 */
export async function searchPlaces(options, hooks = {}) {
  throwIfCancelled(hooks.signal);
  await rateGuard.acquire(hooks.signal);
  const browser = await launchBrowser(options.headless);
  const unbindAbort = bindAbortToBrowser(hooks.signal, browser);
  try {
    return await runSearchInBrowser(browser, options, hooks);
  } catch (searchError) {
    if (searchError instanceof PluginError && searchError.kind === "blocked") rateGuard.reportBlocked();
    throw toCancelledIfAborted(searchError, hooks.signal);
  } finally {
    unbindAbort();
    await browser.close().catch((closeError) => console.error(`[google-maps-scraper] browser close failed: ${closeError.message}`));
  }
}

async function runSearchInBrowser(browser, options, hooks) {
  const context = await browser.newContext({ locale: options.language, acceptDownloads: false, serviceWorkers: "block" });
  await restrictNavigationToGoogle(context);
  const page = await context.newPage();
  page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
  const liveView = await startLiveView(page, { ...hooks.liveView, logPrefix: "[google-maps-scraper]" });
  try {
    return await searchOnPage(page, options, hooks);
  } finally {
    await liveView.stop();
  }
}

// The browser only ever talks to Google: a main-frame navigation (a link, a redirect) to any other host
// is aborted, so a tampered page cannot send it to an internal address or another site.
async function restrictNavigationToGoogle(context) {
  await context.route("**/*", (route) => {
    const request = route.request();
    const isMainFrameNavigation = request.isNavigationRequest() && request.frame().parentFrame() === null;
    if (isMainFrameNavigation && !isAllowedNavigationUrl(request.url())) {
      console.error("[google-maps-scraper] blocked a navigation outside Google");
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });
}

async function searchOnPage(page, options, hooks) {
  await openSearch(page, options);
  const outcome = await waitForSearchOutcome(page, { timeoutMs: NAVIGATION_TIMEOUT_MS, signal: hooks.signal });
  if (outcome === "blocked") throw blockedError();
  if (outcome === "single_place") return readSinglePlace(page, hooks);
  if (outcome === "no_results") {
    console.error(`[google-maps-scraper] Google Maps found no results for "${options.query}"`);
    return { places: [], skipped: 0, warnings: [] };
  }
  if (outcome !== "results") {
    throw new PluginError("Google Maps did not finish loading the results in time (slow connection or a changed page). Try again later.", {
      kind: "timeout",
      retryable: true,
    });
  }
  const placeUrls = await collectPlaceUrls(page, options.maxResults, hooks.signal);
  return readPlaces(page, placeUrls, hooks);
}

async function launchBrowser(headless) {
  try {
    return await chromium.launch({ headless, timeout: BROWSER_LAUNCH_TIMEOUT_MS });
  } catch (launchError) {
    throw classifyLaunchError(launchError);
  }
}

async function openSearch(page, options) {
  await page.goto(buildSearchUrl(options.query, options.language), { waitUntil: "domcontentloaded" });
  await acceptConsentIfShown(page);
}

async function acceptConsentIfShown(page) {
  if (!page.url().includes("consent.google.")) return;
  const consentButton = await page.$(CONSENT_BUTTON_SELECTOR);
  if (!consentButton) return;
  await Promise.all([page.waitForURL(/google\.[^/]+\/maps/, { timeout: NAVIGATION_TIMEOUT_MS }), consentButton.click()]);
}

async function assertNotBlocked(page) {
  const searchProbe = await probeSearchPage(page);
  if (isBlockedPage(page.url(), searchProbe?.hasCaptcha === true)) throw blockedError();
}

function blockedError() {
  return new PluginError("Google Maps is showing a CAPTCHA / unusual traffic page. Try again later or with fewer results.", {
    kind: "blocked",
    retryable: true,
    retryAfterMs: 600000,
  });
}

async function collectPlaceUrls(page, maxResults, signal) {
  let placeUrls = [];
  let idleScrolls = 0;
  while (placeUrls.length < maxResults && idleScrolls < MAX_IDLE_SCROLLS) {
    throwIfCancelled(signal);
    const previousCount = placeUrls.length;
    placeUrls = await readFeedLinks(page);
    idleScrolls = placeUrls.length > previousCount ? 0 : idleScrolls + 1;
    if (placeUrls.length >= maxResults || (await isFeedExhausted(page))) break;
    await page.$eval(FEED_SELECTOR, (feed) => feed.scrollBy(0, feed.scrollHeight));
    await page.waitForTimeout(SCROLL_PAUSE_MS);
  }
  return placeUrls.slice(0, maxResults);
}

async function readFeedLinks(page) {
  const hrefs = await page.$$eval(`${FEED_SELECTOR} ${PLACE_LINK_SELECTOR}`, (anchors) => anchors.map((anchor) => anchor.href));
  // Only Google Maps place pages are visited; any other link in the page is ignored.
  return [...new Set(hrefs.filter(isMapsPlaceUrl))];
}

async function isFeedExhausted(page) {
  // Maps renders a "You've reached the end of the list." marker in the feed.
  return page.$eval(FEED_SELECTOR, (feed) => Boolean(feed.querySelector("span.HlvSq"))).catch(() => false);
}

async function readPlaces(page, placeUrls, hooks) {
  const places = [];
  const warnings = [];
  let skipped = 0;
  for (const [index, placeUrl] of placeUrls.entries()) {
    throwIfCancelled(hooks.signal);
    if (index > 0) await page.waitForTimeout(PLACE_PAUSE_MS);
    const placeResult = await readPlaceAt(page, placeUrl, hooks.signal);
    if (placeResult) {
      places.push(placeResult);
    } else {
      skipped += 1;
      if (warnings.length < MAX_WARNINGS) warnings.push(`Place ${index + 1} of ${placeUrls.length} could not be read and was left out`);
    }
    hooks.onProgress?.({ index: index + 1, total: placeUrls.length, name: placeResult?.name ?? null });
  }
  return { places, skipped, warnings };
}

async function readPlaceAt(page, placeUrl, signal) {
  try {
    await page.goto(placeUrl, { waitUntil: "domcontentloaded" });
    await assertNotBlocked(page);
    return await readPlaceDetails(page);
  } catch (placeError) {
    // A closed browser after cancel must abort the search, not skip one place.
    if (placeError instanceof PluginError || signal?.aborted) throw placeError;
    console.error(`[google-maps-scraper] skipping place ${placeUrl}: ${placeError.message}`);
    return null;
  }
}

async function readSinglePlace(page, hooks) {
  const placeResult = await readPlaceDetails(page).catch((placeError) => {
    if (hooks.signal?.aborted) throw placeError;
    console.error(`[google-maps-scraper] no place found on ${page.url()}: ${placeError.message}`);
    return null;
  });
  if (!placeResult) {
    return { places: [], skipped: 1, warnings: ["Google Maps opened a place page but its details could not be read"] };
  }
  hooks.onProgress?.({ index: 1, total: 1, name: placeResult.name });
  return { places: [placeResult], skipped: 0, warnings: [] };
}

async function readPlaceDetails(page) {
  await page.waitForSelector("h1", { timeout: PLACE_READY_TIMEOUT_MS });
  // Detail buttons render a moment after the header.
  await page.waitForSelector("[data-item-id]", { timeout: PLACE_READY_TIMEOUT_MS }).catch(() => {});
  const name = (await page.locator("h1").first().innerText()).trim();
  const ratingText = await page
    .locator('div.F7nice span[aria-hidden="true"]')
    .first()
    .innerText({ timeout: 2000 })
    .catch(() => null);
  const placeItems = await page.$$eval("[data-item-id]", (elements) =>
    elements.map((element) => ({
      itemId: element.getAttribute("data-item-id") ?? "",
      label: element.getAttribute("aria-label") ?? element.innerText ?? "",
      // The authority item is an anchor; its resolved href is the full website URL.
      href: typeof element.href === "string" ? element.href : null,
    })),
  );
  return { name, ...extractPlaceDetails(placeItems), rating: parseRating(ratingText), maps_url: page.url() };
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new PluginError("Search cancelled", { kind: "cancelled" });
}
