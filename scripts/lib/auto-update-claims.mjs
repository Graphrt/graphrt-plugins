/**
 * Which submissions the automatic update path holds back from the review queue of people, and for how long. The rule that keeps both halves of the
 * principle: **an eligible submission is never lost, and one that is not eligible cannot keep itself from a person.**
 *
 * - A claim is **only** (a) an entry of `community-auto-updates.json` on `main` that has not expired (7 days), or (b) an open pull request that the
 *   path's own GitHub App made **in this repository** (not a fork), whose branch is `auto-update/<submission id>`, and that is **younger than
 *   `claimMaxAgeMs`** (72 hours). Anything else with such a branch name (a pull request from a fork, from another author) holds nothing.
 * - When the time is up the submission is back with the review queue of people; the opener closes its own old pull request, and says so (an issue).
 */
import { AUTO_UPDATE_LIMITS } from "./auto-update-constants.mjs";

export const CLAIM_APP_SEARCH_AUTHOR = "app/graphrt-plugins-autoupdate";
/**
 * How `gh` shows that App's pull requests in `--json author`: `{is_bot: true, login: "app/<slug>"}` (it gives no id for an App). The identity is the
 * **exact** `app/` login **and** `is_bot`: a `/` cannot be in a user name, so `app/...` is an App and nothing else; a user account called like the slug, or a
 * bot flag that is missing, is not the App. (A numeric id of the App cannot be read from `gh pr list`; the slug of the App is what the owner fixes when
 * creating it, see docs/plans/owner-steps-automatic-paths.md.)
 */
const APP_LOGIN = "app/graphrt-plugins-autoupdate";
const isAppAuthor = (author) => author?.is_bot === true && author?.login === APP_LOGIN;
export const CLAIM_BRANCH_PREFIX = "auto-update/";
const BRANCH = /^auto-update\/([0-9]{8}-[0-9a-f]{12})$/;
export const PULL_REQUEST_FIELDS = "number,url,headRefName,author,isCrossRepository,createdAt,state,mergedAt";

/** The arguments of `gh pr list` that find the open pull requests of the path (the author filter is the search; the checks below do not rely on it). */
export function claimListArguments({ state = "open" } = {}) {
  return ["pr", "list", "--state", state, "--author", CLAIM_APP_SEARCH_AUTHOR, "--search", `head:${CLAIM_BRANCH_PREFIX}`, "--json", PULL_REQUEST_FIELDS, "--limit", "200"];
}

/**
 * @param listed - The parsed JSON of `gh pr list --json ...` (anything) (unknown)
 * @returns `{claimed, stale}`: submission ids that hold, and `[{number, url, id, ageMs}]` of the App's own pull requests that are older than the limit (object)
 */
export function claimsFromPullRequests(listed, { now, maxAgeMs = AUTO_UPDATE_LIMITS.claimMaxAgeMs }) {
  const claimed = new Set();
  const stale = [];
  for (const item of Array.isArray(listed) ? listed : []) {
    const id = BRANCH.exec(typeof item?.headRefName === "string" ? item.headRefName : "")?.[1];
    const created = Date.parse(item?.createdAt ?? "");
    // The App's own pull request in this repository, and nobody else's: a fork can use any branch name.
    if (!id || item.isCrossRepository !== false || !isAppAuthor(item?.author) || !Number.isFinite(created)) continue;
    const ageMs = now - created;
    if (ageMs <= maxAgeMs && ageMs >= -5 * 60_000) claimed.add(id);
    else if (ageMs > maxAgeMs) stale.push({ number: item.number, url: item.url, id, ageMs });
  }
  return { claimed, stale };
}

/** Submission ids of the entries of the file (as parsed from `main`) that have not expired. */
export function claimsFromEntries(parsed, { now }) {
  const claimed = new Set();
  const updates = parsed !== null && typeof parsed === "object" && parsed.updates !== null && typeof parsed.updates === "object" ? parsed.updates : {};
  for (const versions of Object.values(updates)) {
    for (const entry of Object.values(versions !== null && typeof versions === "object" ? versions : {})) {
      if (typeof entry?.submission === "string" && Date.parse(entry.valid_until) > now) claimed.add(entry.submission);
    }
  }
  return claimed;
}

/**
 * The submissions whose pull request of the path was **closed without merging** (by a person, or by the opener when it timed out): they are not opened
 * again, and the review queue of people takes them. A pull request that is not the App's own in this repository says nothing.
 */
export function declinedFromPullRequests(listed) {
  const declined = new Set();
  for (const item of Array.isArray(listed) ? listed : []) {
    const id = BRANCH.exec(typeof item?.headRefName === "string" ? item.headRefName : "")?.[1];
    if (id && item.isCrossRepository === false && isAppAuthor(item?.author) && item.state === "CLOSED" && !item.mergedAt) declined.add(id);
  }
  return declined;
}
