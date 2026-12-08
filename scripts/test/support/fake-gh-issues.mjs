/**
 * What `gh issue list` really answers, for the fakes of the tests (measured with gh 2.104.0 on issues that Apps made: github-actions and renovate):
 * - `--author app/<slug>` matches **nothing** (an App's issues are not found by that filter; `--author "<slug>[bot]"` finds them, `--search "author:app/<slug>"` too);
 * - `--label X` lists by label, straight from the database, without the search index.
 * - `--search 'author:app/<slug> "<title>" in:title'` finds the issues of that author whose title holds the words.
 * A fake that matched `--author app/...` literally let a lookup that never finds anything pass the tests (a new issue at every call).
 */

/**
 * @param args - The arguments of one `gh issue list` call (string[])
 * @param issues - `[{number, title, author: {login, is_bot}, state, labels, body}]` (object[])
 * @returns The JSON `gh` prints (string)
 */
export function listIssues(args, issues) {
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
  let found = issues;
  const author = value("--author");
  if (author !== null) {
    if (author.startsWith("app/")) return "[]";
    found = found.filter((issue) => issue.author?.login === author || `${issue.author?.login?.replace(/^app\//, "")}[bot]` === author);
  }
  const label = value("--label");
  if (label !== null) found = found.filter((issue) => (issue.labels ?? []).some((item) => item?.name === label));
  const search = value("--search");
  if (search !== null) {
    const searchAuthor = /(?:^|\s)author:(\S+)/.exec(search)?.[1];
    if (searchAuthor) found = found.filter((issue) => issue.author?.login === searchAuthor);
    const title = /"([^"]*)" in:title/.exec(search)?.[1];
    if (title) found = found.filter((issue) => String(issue.title).toLowerCase().includes(title.toLowerCase()));
  }
  const state = value("--state") ?? "open";
  if (state !== "all") found = found.filter((issue) => String(issue.state).toLowerCase() === state);
  return JSON.stringify(found);
}
