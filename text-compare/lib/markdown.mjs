/**
 * Markdown text of a comparison and of a report. Plain text only: a cell never carries a pipe or a line break.
 */

function cell(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\s*\r?\n\s*/g, " ").trim();
}

function line(item) {
  if (item === null || item === undefined) return "";
  if (typeof item === "string") return item;
  if (typeof item === "number" || typeof item === "boolean") return String(item);
  const message = item.message ?? item.text ?? item.reason;
  if (typeof message === "string") {
    const where = item.section ?? item.entity ?? item.id;
    const level = item.severity ? `${item.severity}: ` : "";
    return `${level}${where ? `${where}: ` : ""}${message}`;
  }
  return JSON.stringify(item);
}

/**
 * @param result - `{entries, summary}` of compareEntries (object)
 * @param title - Heading of the report (string)
 * @returns Markdown with a summary, a table of numbers per entry and the two texts side by side (string)
 */
export function comparisonMarkdown(result, title) {
  const { summary } = result;
  const out = [`# ${cell(title)}`, "", `${summary.entries} entries: ${summary.same_numbers} with the same numbers, ${summary.different_numbers} with different numbers, ${summary.no_reference} with no reference text.`];
  if (summary.only_in_reference.length > 0) out.push("", `Only in the reference: ${summary.only_in_reference.map(cell).join(", ")}.`);
  out.push("", "| Entry | Result | Words (written / reference) | Only in the written text | Only in the reference | Rubric |", "| --- | --- | --- | --- | --- | --- |");
  for (const entry of result.entries) {
    out.push(
      `| ${cell(entry.entry)} | ${entry.status.replace("_", " ")} | ${entry.words_actual} / ${entry.words_reference ?? "-"} | ${cell(entry.numbers_only_actual.join(", ")) || "-"} | ${cell(entry.numbers_only_reference.join(", ")) || "-"} | ${cell(entry.rubric_issues.join("; ")) || "ok"} |`,
    );
  }
  for (const entry of result.entries) {
    out.push("", `## ${cell(entry.entry)}`, "", "Written:", "", entry.text_actual, "", "Reference:", "", entry.text_reference ?? "(none)");
  }
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

/**
 * @param title - Heading (string)
 * @param sections - `[{heading, items?, text?}]`; `items` are texts or objects with a message (object[])
 * @returns Markdown: each section a heading, then its text and a bullet per item, or "none" (string)
 */
export function reportMarkdown(title, sections) {
  const out = [`# ${cell(title)}`];
  for (const section of sections) {
    out.push("", `## ${cell(section.heading)}`, "");
    if (typeof section.text === "string" && section.text.trim() !== "") out.push(section.text.trim(), "");
    const items = Array.isArray(section.items) ? section.items.map(line).filter((text) => text !== "") : [];
    if (items.length > 0) out.push(...items.map((text) => `- ${text.replace(/\r?\n/g, " ")}`));
    else if (!section.text) out.push("None.");
  }
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}
