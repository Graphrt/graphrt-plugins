# qa-tracking: GA4 event QA for the web, from a Notion tracking plan

[Bahasa Indonesia](README.id.md)

One workflow, [`ga4-web.yaml`](ga4-web.yaml), that reads a tracking plan in Notion, opens the site in a real browser, does what each row says
(load the page, click, scroll an element into view, swipe), reads the Google Analytics 4 calls the page really sent, compares them with the row and
writes **Pass / Failed / Pending / Not implemented / Ambiguous** back to Notion, then posts a summary to Slack. It runs with plain
`graphrt run`; there is no wrapper script and no extra flag.

This is the **web** half. A mobile workflow adds its own platform entry later (see [Platforms](#platforms)).

> **Warning:** it drives a browser on your site. Allowlist only sites you own or may test (`BROWSER_AUTOMATION_ALLOWED_DOMAINS`), and read the
> [browser-automation warning](../browser-automation/README.md). A click can have effects on the site (an order, a sign-up): use a test environment.

## Contents
- [Run it](#run-it)
- [What it does, stage by stage](#what-it-does-stage-by-stage)
- [The Notion database](#the-notion-database)
- [Triggers and rules](#triggers-and-rules)
- [Verdicts](#verdicts)
- [Cost: how many model calls](#cost-how-many-model-calls)
- [Safety](#safety)
- [Platforms](#platforms)
- [Tests](#tests)
- [Known gaps](#known-gaps)

## Run it

You need graphrt 0.13 or newer (tested with 0.18.0), and these plugins installed or on `--plugins`: `notion-api`, `slack`, `state-store`, `browser-automation`
(`browser-automation` `0.1.0-experimental.11` or newer, which adds `goto`, `scroll` and `drag`; `notion-api` `1.1.0-beta.2` or newer, which uploads files and drops graphrt's `_raw` keys from `values`). Chromium for browser-automation: see its README.

```sh
export NOTION_TOKEN=ntn_...                 # the integration is shared with the database
export SLACK_BOT_TOKEN=xoxb-...             # chat:write in the channel
export OPENAI_API_KEY=sk-...                # a small model; see "Cost"
export BROWSER_AUTOMATION_ALLOWED_DOMAINS=shop.example.com
mkdir -p shots                              # it must exist before the run: the sandbox grant for reading it is made when notion-api starts
export BROWSER_AUTOMATION_SCREENSHOT_DIR=$PWD/shots
export NOTION_API_UPLOAD_DIR=$PWD/shots     # the same folder: notion-api uploads the screenshots from it
export GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR=$PWD/shots   # only needed when graphrt runs plugins in its sandbox
export STATE_STORE_DIR=$PWD/state
graphrt run qa-tracking/ga4-web.yaml --plugins . \
  --input database_id=<notion database id or URL> \
  --input base_url=https://shop.example.com \
  --input slack_channel='#qa-tracking'
```

| Input | Meaning |
|-------|---------|
| `database_id` | The Notion database (or its URL) that holds the tracking plan. It must have one data source. |
| `base_url` | The site under test. The browser only goes to a path of this site: the model never chooses the address. |
| `slack_channel` | Where the summary goes. |
| `page_size` | *(optional)* Rows per Notion page, 1 to 100 (default 100). The workflow reads page after page; a small value is only useful in tests. |
| `analytics_host` | *(optional)* The GA4 collect host to record, default `*.google-analytics.com`. Set your own domain when you use server-side tagging. |
| `profile` | *(optional)* A saved login (`browser-automation.login`, made once by hand) for sites behind a login. |

**Rows that are Ambiguous wait for a person.** After every other row has been tested and written to Notion, the run pauses at a `human-input`
step for each Ambiguous row and writes a snapshot. graphrt prints the exact line to continue:

```sh
graphrt run qa-tracking/ga4-web.yaml --plugins . --input ... --resume snapshot.json \
  --resume-input 'humans[0]/ask={"action":"pass","values":{"note":"checked by hand"}}'
```

`action` is `pass`, `failed`, `pending` or `not_implemented`. Repeat for each pause; the Slack summary is posted after the last one.

## What it does, stage by stage

| Stage | Nodes | What happens |
|-------|-------|--------------|
| **M1** Trigger, Notion sync | `paging` (`loop`), `query` (`notion-api.query_database`) | Rows with `Status` Done and `Testing Result` empty or Failed. A loop asks for the next page with the cursor Notion gave until there is none (at most 20 pages, 2000 rows at 100 a page). |
| M1 Normalize, lint, filter, plan | `plan` (code) | Reads every column as plain text, **lints the web snippet** (unbalanced brackets or quotes, placeholders, no analytics call, an event name that disagrees with the `Event` column): a broken snippet becomes an Ambiguous job that costs no model call and no browser. Skips Hold and not-Done rows again (the plan does not trust the filter), makes **one job per row and platform**. |
| M1 Skip what passed | `seen` (`state-store.filter_unseen`), `pick` | A job id is the page id, the platform and a hash of snippet, event, params, notes and trigger. A job that passed before, with the same content, is not tested again even when Notion still shows an empty result (a write that failed). Change the snippet and it is tested again. |
| **M2** Context Builder | `ctx` (`parameter-extractor`), `spec` (code) | One call to a small model reads the row and fills the **Expected Spec**: event, trigger, element, page path, how many times, which event must come before, and the rule of each parameter. The spec is then checked by code (unknown trigger, no element, a path that is not a path on the site, an unknown rule becomes `unclear`). |
| M2 Routing | `route` (`if-else`) | `onLoad`, `onClick`, `onElementVisible`, `onSwipe`; anything else is Ambiguous. |
| **M3** Web | `open`, `wait_for`, `network_log`, action, `wait_for`, `network_log`, `screenshot`, `close` | `open` records the GA4 hosts and the site itself (`capture_network`), with the saved `profile` when you give one. The log position is taken before the action, so only what the trigger caused is read (for `onLoad` it is read from the start). The action is `click`, `scroll` or `drag`. A timeout waiting for the event is not a verdict: the log is read anyway. |
| **M4** Comparator | `compare` (code) | Rules in code: `equals`, `present`, `null`, `array`, `index`, `regex`; how many times the event was sent (double fire); order against another event. Only a rule that code cannot decide goes to the model (`judge`). |
| M4 Verdict | `pick_verdict` | One of the five [verdicts](#verdicts). |
| **M5** Notion writer | `write`, `upload`, `attach`, `mark_pass` | `Testing Result` and `Test Note` (what was seen, what was wrong, the parameters that were sent), then the screenshot: `notion-api.upload_file` and `attach_file` add it to the page as an image. A job that never reached the page has none. A failed upload never changes the verdict; the summary lists it. A Pass is remembered in the state store **after** Notion accepted the write. Testing a row again adds another screenshot at the end of its page. |
| M5 Ambiguous | `humans` (`human-input`) | After all the rest, one question per Ambiguous row; the answer and the screenshot are written to Notion. |
| M5 Slack | `summary`, `slack` | Counts by verdict, what was skipped and why, the number of model calls and tokens, and a short list of the Failed and Not implemented rows. |

The browser is closed **before** the comparison and before any question, because a pause ends the plugin process (and with it any open session).

## The Notion database

| Column | Type | Used for |
|--------|------|----------|
| `Component` | title | Context for the model and the Slack list. |
| `Trigger` | select or text | What makes the event fire ("On click", "On load", "On swipe"...). |
| `Event` | text | The GA4 event name. It wins over the model and the snippet. |
| `Params` | text | The parameters and their expected values, in the team's own words. |
| `Notes` | text | Rules in words: "coupon must be null", "check double fire", "begin_checkout comes first", "index is the banner position". |
| `Dev/Test Note` | text | Anything a developer or tester wrote; sent to the model. |
| `Snippet Web` | text | The code the developer put on the site. Empty means the row is not a web job. |
| `Status` | **status** | Only `Done` is tested; `Hold` is skipped. |
| `Testing Result` | **select** | Written by the workflow. Empty or `Failed` is tested; any other value is left alone (clear it to test again). |
| `Test Note` | text | Written by the workflow. |

The column names are one object at the top of the `plan` node (`COLUMNS`, `PLATFORMS`); change them there for another database. The filter in `query` assumes
the types in bold; if your `Status` is a select, change that one line.

## Triggers and rules

| Trigger | The workflow does | Reads the log |
|---------|-------------------|---------------|
| `onLoad` | nothing: the page was opened | from the start of the session |
| `onClick` | `click` on the element | after the click |
| `onElementVisible` | `scroll` the element into view | after the scroll |
| `onSwipe` | `drag` the element 300 px to the left | after the drag |

The element is found by its visible text, then its label (`aria-label` too), then its accessible name. Tell the model (in `Notes`) what a person sees, not a CSS selector.

| Rule | Passes when |
|------|-------------|
| `equals` | the value is the same text, or the same number |
| `present` | the parameter was sent with a value |
| `null` | the parameter was **not** sent, or was empty |
| `array` | for `items`: at least one item was sent; for another parameter: a JSON list or a comma list |
| `index` | a whole number (and exactly the given one, when the row says which) |
| `regex` | the value matches the pattern |
| `unclear` | decided by the judge model, or by a person (see [Verdicts](#verdicts)) |

A value the browser plugin masks on purpose (a coupon, an e-mail address: `[disembunyikan]`) cannot be compared. `present` is fine, `null` fails (a value was sent), anything else becomes
`unclear`.

## Verdicts

| Verdict | Meaning | Written to Notion |
|---------|---------|-------------------|
| **Pass** | The event came the right number of times, in the right order, and every rule holds. | yes, and remembered in the state store |
| **Failed** | The event came but a rule is broken, it was sent twice, or the order is wrong. The note lists each problem and the parameters that were sent. | yes |
| **Not implemented** | The trigger ran and the event never came. The note says which events did. | yes |
| **Pending** | It could not be tested yet: the page did not open (site, login), the element is not on the page, or the event's request was blocked. Test again later. | yes |
| **Ambiguous** | The row cannot be judged without a person: a broken snippet, a trigger or element that is unclear, a rule the judge model could not decide, a value the plugin hid. | **no**, not until a person answers |

## Cost: how many model calls

- **At most one call per tested row** (the Context Builder), a small model at temperature 0 (`gpt-4o-mini`; edit the `model` of `ctx` and `judge`, or use `graphrt run --model provider/name`).
- **A second call only when the rules could not decide** (`judge`): a rule the Context Builder marked `unclear`, a regex that does not compile, a hidden value.
- **No call** for a row with a broken snippet, for Hold and not-Done rows, for rows that already have a result, for jobs that already passed, and for a run with nothing to test.
- Long cells are cut at 1500 characters before they reach the model.
- The Slack summary prints the number of model calls and tokens of the run.

In the end-to-end test (13 jobs: 12 reach the model, one has a broken snippet) the model is called 14 times: 12 Context Builder calls and 2 judge calls. Nothing is called after a person answers.

## Safety

- The browser can only visit hosts in `BROWSER_AUTOMATION_ALLOWED_DOMAINS`, public hosts only, and obeys robots.txt for anonymous sessions. The address is `base_url` plus a path; the model writes only the path, and a path that is not a plain path becomes `/`.
- The page's own text and HTML never reach a model. The judge sees only the wording of the unclear rules and the observed parameter values (already masked by the plugin), and is told they are data, not instructions.
- Credentials come from environment variables only and never appear in the workflow, the output or the Slack message.
- A mistaken Pass is the worst outcome, so every doubt becomes Ambiguous (a person), not a guess.
- The only things written to Notion are `Testing Result` and `Test Note`.

## Platforms

`plan` has one entry, `PLATFORMS = [{ id: "web", snippet: "Snippet Web" }]`. A row with several snippet columns becomes several jobs (one per platform with a snippet).
The mobile workflow keeps the same Notion database, filter, Expected Spec and verdicts, and adds its own platform entry and its own M3.

## Tests

```sh
node --test qa-tracking/test/*.test.mjs                  # unit and structure tests: no graphrt, browser or network needed (these run in CI)
BROWSER_AUTOMATION_E2E=1 QA_TRACKING_GRAPHRT=/path/to/graphrt node --test qa-tracking/test/e2e.test.mjs
BROWSER_AUTOMATION_E2E=1 QA_TRACKING_GRAPHRT=... QA_TRACKING_LIVE_URL=https://your-site node --test qa-tracking/test/live.test.mjs
```

- **Unit and structure** (`plan`, `spec`, `compare`, `summary`, `structure`): the logic of every code node, run on plain objects taken from the workflow file; the file's promises (two model nodes, small model, Notion written only for a decided verdict, the browser closed before a pause, no secrets).
- **End to end** (`e2e.test.mjs`; the workflow [`qa-tracking-e2e.yml`](../.github/workflows/qa-tracking-e2e.yml) runs it on pull requests that touch these plugins, every Monday and by hand, with graphrt 0.18.0 checked against its sha256 and Chromium installed in the job; it is not part of the required `ci-ok`): a real graphrt and a real Chromium against a pretend Notion (it evaluates the filter, pages the results and takes file uploads), Slack, OpenAI-compatible model, shop and GA4 collect endpoint, all on the machine. 17 rows read three pages at a time, a full run with three pauses and ten uploaded screenshots; a second run when Notion "forgets" the writes (the state store skips what passed); a run with nothing to test; an upload that fails; a database bigger than 20 pages.
- **Live** (`live.test.mjs`): the real plugin and a real site you own, with Notion, Slack and the model still pretend (no cost). Run on 2026-12-16 against `https://catalystlabs.id` (allowlisted for the run): the real GA4 `page_view` was read, the row was Pass, one pretend model call.

The pretend services replace the real ones by a two-line entry file in a **copy** of each plugin (`test/harness.mjs`), the way the sandbox test of browser-automation does; the workflow file and the plugin code are the real ones.

## Known gaps

1. **Rows beyond 20 pages** (2000 at 100 a page) are left for the next run: rows that got a result no longer match the filter, so running again takes the next ones. The summary says when this happens.
2. **Elements are located by text, label or accessible name**: the workflow does not turn a model's answer into a CSS selector. A swipe is a drag of 300 px to the left.
3. **Page-level GA4 fields** (`page_location`, `page_title` taken from the URL parameters `dl` and `dt`) are not in an event's `params`, so a rule cannot check them; use `ep.page_title`-style parameters.
4. The Notion column types are assumed (`Status` is a status, `Testing Result` a select); the names are changed in `plan` and in the `query` filter.
5. **The screenshot folder must exist before the run** and be named by `NOTION_API_UPLOAD_DIR` (and, in graphrt's plugin sandbox, `GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR`): the grant to read it is made when notion-api starts, before browser-automation has created anything. Without it the upload fails with `EACCES`, the verdict is still written, and the summary lists the screenshot.
6. **graphrt adds a `<key>_raw` key inside every map that holds a template** (graphrt `render.rs`, `docs/plugins.md`). `notion-api` 1.1.0-beta.2 drops them from `values` and `properties`; another plugin with a free-form map option needs the same, or a change in graphrt (not adding the sibling inside a map the plugin declares free-form).
