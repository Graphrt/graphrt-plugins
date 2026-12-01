/**
 * Splits SQL text into statements at the semicolons outside strings, quoted names, dollar-quoted
 * strings and comments. DuckDB checks each statement again when it is prepared; this only finds where
 * one ends, so the last statement's text can become `CREATE TEMP TABLE <name> AS <text>`.
 */

/**
 * Splits SQL text into statements.
 *
 * @param sqlText - One or more statements (string)
 * @returns The statements' texts, trimmed, without empty ones (string[])
 *
 * @example
 * splitStatements("CREATE MACRO pct(x) AS x * 100; SELECT 'a;b' AS t;"); // ["CREATE MACRO pct(x) AS x * 100", "SELECT 'a;b' AS t"]
 */
export function splitStatements(sqlText) {
  const statements = [];
  let start = 0;
  let index = 0;
  while (index < sqlText.length) {
    const character = sqlText[index];
    const next = sqlText[index + 1];
    if (character === "'" || character === '"') {
      index = skipQuoted(sqlText, index, character);
    } else if (character === "-" && next === "-") {
      index = skipTo(sqlText, index + 2, "\n");
    } else if (character === "/" && next === "*") {
      index = skipTo(sqlText, index + 2, "*/");
    } else if (character === "$") {
      index = skipDollarQuoted(sqlText, index);
    } else if (character === ";") {
      pushStatement(statements, sqlText.slice(start, index));
      start = index + 1;
      index += 1;
    } else {
      index += 1;
    }
  }
  pushStatement(statements, sqlText.slice(start));
  return statements;
}

function pushStatement(statements, text) {
  if (withoutComments(text).trim() !== "") statements.push(text.trim());
}

// A quote inside is written twice ('it''s').
function skipQuoted(text, index, quote) {
  let position = index + 1;
  while (position < text.length) {
    if (text[position] === quote) {
      if (text[position + 1] === quote) {
        position += 2;
        continue;
      }
      return position + 1;
    }
    position += 1;
  }
  return text.length;
}

function skipTo(text, index, terminator) {
  const found = text.indexOf(terminator, index);
  return found === -1 ? text.length : found + terminator.length;
}

// `$tag$ ... $tag$` (tag may be empty); a `$` that opens no such string (a `$name` parameter) is plain text.
function skipDollarQuoted(text, index) {
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(index));
  if (!match) return index + 1;
  return skipTo(text, index + match[0].length, match[0]);
}

function withoutComments(text) {
  return text.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}
