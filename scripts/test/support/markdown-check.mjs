/**
 * A check of what GitHub would render from a report, without a markdown library (the repo's CI installs none at the root): the
 * code spans are taken out the way CommonMark closes them (a fence of n backticks ends at the next run of exactly n), and what
 * is left is the text GitHub would interpret. That text may hold only the report's own skeleton, so nothing from a submission
 * is live: no link, image, autolink, HTML, mention, issue reference, heading or checkbox of its own, and no span or `<details>`
 * is left open.
 */
const HTML_SKELETON = /<\/?(?:details|summary)>/g;

/**
 * What is outside code spans, line by line; throws when a span is not closed on the line it opens. GitHub (cmark-gfm) closes a
 * code span only inside the block it opened in, so a span that opens in one list item or paragraph and "closes" in the next is
 * not a span there: its text is live. The report is built so that every span opens and closes on one line (`inert` writes one
 * line), and this holds it to that, which is stricter than any block rule and so cannot be looser than GitHub.
 */
export function outsideCodeSpans(text) {
  return text.split("\n").map(outsideCodeSpansOfOneLine).join("\n");
}

function outsideCodeSpansOfOneLine(text) {
  let out = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] !== "`") {
      out += text[index];
      index += 1;
      continue;
    }
    let length = 0;
    while (text[index + length] === "`") length += 1;
    let search = index + length;
    let close = -1;
    while (search < text.length) {
      const found = text.indexOf("`", search);
      if (found === -1) break;
      let run = 0;
      while (text[found + run] === "`") run += 1;
      if (run === length) {
        close = found;
        break;
      }
      search = found + run;
    }
    if (close === -1) throw new Error(`a code span of ${length} backticks is not closed (at ${index}: ${JSON.stringify(text.slice(index, index + 60))})`);
    index = close + length;
    out += "\u0000";
  }
  return out;
}

/** Problems found in the rendered result of a report, as a list of sentences (empty when it is inert). */
export function renderProblems(markdown) {
  const problems = [];
  let outside;
  try {
    outside = outsideCodeSpans(markdown);
  } catch (error) {
    return [error.message];
  }
  // A code span can hold `</details>` harmlessly; only the tags outside code spans count.
  const outsideOpens = (outside.match(/<details>/g) ?? []).length;
  const outsideCloses = (outside.match(/<\/details>/g) ?? []).length;
  if (outsideOpens !== outsideCloses) problems.push("details outside the code spans are not balanced");
  const skeleton = outside.replace(HTML_SKELETON, "");
  for (const [name, pattern] of [["a bracket", /[\[\]]/], ["an at sign", /@/], ["a less-than sign", /</], ["an ampersand", /&/], ["a url", /https?:|www\./i], ["a backslash", /\\/], ["a pipe", /\|/]]) {
    if (pattern.test(skeleton)) problems.push(`${name} outside a code span`);
  }
  for (const line of skeleton.split("\n")) {
    if (line.includes("#") && !/^#{2,3} [^#]*$/.test(line)) problems.push(`a # outside a heading: ${JSON.stringify(line.slice(0, 80))}`);
  }
  // Text of the submission is only ever in code spans, so no line outside them starts a block the submission chose.
  for (const line of skeleton.split("\n")) {
    if (/^\s*(?:[-*+] |\d+[.)] |>|\||```|~~~|={3,}|-{3,})/.test(line) && !/^(?:  )?- /.test(line) && !/^> /.test(line)) problems.push(`an unexpected block start: ${JSON.stringify(line.slice(0, 80))}`);
  }
  return [...new Set(problems)];
}
