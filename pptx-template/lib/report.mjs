/**
 * The QC report of a filled deck as Markdown: counts, flags, and the table cells that differ from the
 * template.
 */

/**
 * Builds the report.
 *
 * @param result - `{output, template, slides, flags, tableCells, tableCellsChanged, tableChanges}` (object)
 * @returns Markdown (string)
 */
export function buildReport({ output, template, slides, flags, tableCells, tableCellsChanged, tableChanges }) {
  const lines = [
    `# Deck QC: ${output.file_name}`,
    "",
    `Template: \`${template.split(/[\\/]/).pop()}\`. Slides: ${slides}. Table cells: ${tableCells}, different from the template: ${tableCellsChanged}.`,
    "",
    "## Flags",
    "",
    ...(flags.length > 0 ? flags.map((flag) => `- [${flag.severity}] slide ${flag.slide} / ${flag.code}: ${flag.message}`) : ["- none"]),
  ];
  if (tableChanges.length > 0) {
    lines.push("", "## Table cells changed vs template", "", "| Slide | Table | Row | Column | Template | Filled |", "| --- | --- | --- | --- | --- | --- |");
    for (const change of tableChanges) lines.push(`| ${change.slide} | ${change.table} | ${change.row} | ${change.column} | ${cell(change.template)} | ${cell(change.filled)} |`);
    if (tableCellsChanged > tableChanges.length) lines.push("", `(${tableCellsChanged - tableChanges.length} more not listed)`);
  }
  return `${lines.join("\n")}\n`;
}

function cell(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\n/g, " ");
}
