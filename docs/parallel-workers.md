# Running several workers in parallel (web, Android, iOS)

How to run one worker per platform at the same time in a graphrt workflow, and how to limit how many run at once.
Written for the QA analytics-tracking use case (one worker each for web, Android and iOS, then a comparison), but it
holds for any fan-out. Indonesian version: [parallel-workers.id.md](parallel-workers.id.md).

Checked with graphrt 0.18.0 and a throwaway plugin with a 1-second operation (no model calls, no network):

| Setup | Result for 3 items |
|---|---|
| `iteration`, `is_parallel: true`, `parallel_nums: 3` | all three start together, done in about 1.1 s |
| `parallel_nums: 1` | one after another, about 3.1 s |
| `parallel_nums: 3` and the plugin's `limits.max_concurrency: 1` | one after another, about 3.1 s |
| One item fails, `error_handle_mode: continue-on-error` | the other two finish; the failed one is `null` in `output` and listed in `errors` |

## The pattern

One `iteration` over the platforms, one branch per platform inside it, and a `variable-aggregator` that gives the
iteration one result per item:

```yaml
- { id: start, type: start, variables: [ { variable: platforms, type: "array[string]", required: true } ] }
- id: each
  type: iteration
  iterator_selector: [start, platforms]       # --input 'platforms=["web","android","ios"]'
  output_selector: [merge, output]
  is_parallel: true
  parallel_nums: 3                            # how many items at once (1 to 100); 1 runs them one by one
  error_handle_mode: continue-on-error        # one offline device does not stop the other platforms
- { id: each_start, type: iteration-start, parent: each }
- id: pick
  type: if-else
  parent: each
  cases:
    - case_id: web
      logical_operator: and
      conditions: [ { variable_selector: [each, item], comparison_operator: is, value: web } ]
- { id: web_run, type: browser-automation.open, parent: each, ... }           # the web steps (or a `workflow` node)
- { id: mobile_run, type: mobile-automation.<operation>, parent: each, ... }  # Android and iOS
- { id: merge, type: variable-aggregator, parent: each, variables: [[web_run, data], [mobile_run, data]] }
edges:
  - { source: each_start, target: pick }
  - { source: pick, handle: web, target: web_run }
  - { source: pick, handle: "false", target: mobile_run }
  - { source: web_run, target: merge }
  - { source: mobile_run, target: merge }
```

A body with many steps per platform is easier to read as one `workflow` node per platform (`workflow: qa-web`,
`qa-android`, `qa-ios`), see "workflow" in graphrt's [workflow format](https://github.com/Graphrt/graphrt/blob/main/docs/workflow-format.md).
`output` has one entry per item in input order, so the comparison step can zip it with the platform list.
Edges use `handle`, not `sourceHandle`.

## Where concurrency is limited

Several limits stack; the lowest one wins.

| Limit | Set by | Default | What it does |
|---|---|---|---|
| `parallel_nums` on the `iteration` node | the workflow author, a literal number (a template is refused, see below) | 1 item at a time unless `is_parallel` | How many items run together |
| `limits.max_concurrency` of the plugin manifest | the plugin author (`limits` in `definition.mjs`) | 8 unless the plugin says otherwise (browser-automation: 4); graphrt's own default is 16 | Requests a plugin process handles at once; the rest wait their turn |
| `BROWSER_AUTOMATION_MAX_SESSIONS` | whoever runs `browser-automation` | 2 (1 to 4) | Browser sessions alive at once; another `open` is `limit_reached`. The web worker needs one session; a second web item needs a second |
| One saved login profile | `browser-automation` | 1 | A profile is used by one session at a time, so two parallel web items cannot share a `profile` |
| `BROWSER_AUTOMATION_MAX_NAVIGATIONS_PER_MINUTE` | whoever runs `browser-automation` | 20 per host | Politeness limit per host, shared by all sessions |
| Provider rate limits | the provider | Notion about 3 requests per second per integration; Tag Manager API a small default quota per project (see the Cloud console quota page) | `rate_limited`, retried after the wait the provider gives |

To limit concurrency, lower `parallel_nums` (1 means a sequential run, the safe choice for a single emulator or a
single signed-in session). Raise `BROWSER_AUTOMATION_MAX_SESSIONS` only when you really run several web items.
A device-bound plugin (Android emulator, iOS simulator) can serve one run at a time per device: give each item its own
device, or keep `parallel_nums` at the number of devices.

## Notion and files in a parallel run

Writes to different Notion rows are independent, so three workers can each call `notion-api.update_page_properties` on
their own row. Screenshots: `browser-automation` writes them to `BROWSER_AUTOMATION_SCREENSHOT_DIR`; point
`NOTION_API_UPLOAD_DIR` at that folder for `notion-api.upload_file`. Give every worker its own file name
(for example with the platform in it) so that two workers never read the same file.

## Findings about graphrt

- **`parallel_nums` cannot come from an input.** `parallel_nums: "{{#start.workers#}}"` fails when the workflow loads
  (`expected usize`), so the person who runs a workflow cannot pick 1 or 3 without editing the file. Reported as
  [Graphrt/graphrt#407](https://github.com/Graphrt/graphrt/issues/407). Until then keep two copies of the workflow
  (`parallel_nums: 1` and `3`) or lower the plugin's `limits.max_concurrency`.
- Nothing else was missing: parallel items, per-item branches, aggregation, `continue-on-error`, `max_failed_ratio`
  and per-plugin concurrency all behaved as documented.
