"""Static checks and structural comparison of SQL with sqlglot. No database is contacted.

`analyze` parses a SQL text (or the SQL code blocks of a Markdown text) and reports what it reads and how:
the tables (CTE names left out), the columns, the filters with a literal value, the join keys, the
aggregates and the output columns of the last query, plus issues against rules the caller sets: tables
that must be known, fully qualified names, allowed projects, read only statements, `SELECT *` over tables
with personal data and personal columns in a row-level output.

`compare` puts the structure of two SQL texts side by side (a generated query and a reference written by
an analyst): tables, filters, join keys and aggregates, each scored by how much of the reference the SQL
covers. Two queries that read the same tables with the same filters score high whatever their style.
"""

from __future__ import annotations

import fnmatch
import re
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

import sqlglot
from sqlglot import exp
from sqlglot.errors import ParseError, TokenError

SEVERITIES = ("error", "warning", "info")
CASE_MODES = ("ignore", "warning", "error")
READ_ONLY_STATEMENTS = ("Select", "Union", "Intersect", "Except", "Declare", "Set", "Semicolon")
DEFAULT_WEIGHTS = {"tables": 0.35, "filters": 0.3, "join_keys": 0.15, "aggregates": 0.2}
# Wrappers that do not change which column a filter or join key is about.
TRANSPARENT_FUNCTIONS = (exp.Lower, exp.Upper, exp.Trim, exp.Cast, exp.TryCast, exp.Date, exp.Paren)
COMPARISONS = {
    exp.EQ: "=",
    exp.NEQ: "!=",
    exp.GT: ">",
    exp.GTE: ">=",
    exp.LT: "<",
    exp.LTE: "<=",
    exp.Like: "like",
    exp.ILike: "ilike",
}
MIRRORED = {">": "<", ">=": "<=", "<": ">", "<=": ">=", "=": "=", "!=": "!="}
FENCE = re.compile(r"```[ \t]*([A-Za-z0-9_+-]*)[^\n]*\n(.*?)```", re.S)
MAX_ISSUES = 200
MAX_SQL_CHARS = 500_000


class LintError(Exception):
    """A problem with the request itself (not with the SQL), with a graphrt error kind."""

    def __init__(self, message: str, kind: str = "invalid_config") -> None:
        super().__init__(message)
        self.message = message
        self.kind = kind


@dataclass
class Rules:
    known_tables: Optional[List[str]] = None
    sensitive_tables: List[str] = field(default_factory=list)
    sensitive_columns: List[str] = field(default_factory=list)
    allowed_projects: List[str] = field(default_factory=list)
    require_qualified: bool = False
    table_case: str = "warning"
    read_only: bool = True
    max_statements: int = 20


# ---------------------------------------------------------------------------
# Text and parsing
# ---------------------------------------------------------------------------


def extract_sql(text: str, block: Optional[int] = None) -> str:
    """The SQL of a text. Markdown with fenced code blocks gives its SQL blocks (```sql, or unlabeled
    ones); `block` picks one by position (0 = first), otherwise they are joined. Plain text is SQL."""
    if not isinstance(text, str):
        raise LintError("`sql` must be a text", kind="invalid_input")
    if len(text) > MAX_SQL_CHARS:
        raise LintError(f"the text is too long to check ({len(text)} characters, at most {MAX_SQL_CHARS})",
                        kind="invalid_input")
    blocks = [
        body.strip()
        for label, body in FENCE.findall(text)
        if label.lower() in ("", "sql", "googlesql", "bigquery", "postgresql", "mysql", "duckdb", "sqlite", "tsql")
    ]
    if not blocks:
        if block not in (None, 0):
            raise LintError(f"`block` {block} asked for, but the text has no SQL code block", kind="invalid_input")
        return text.strip()
    if block is None:
        return ";\n".join(b.rstrip().rstrip(";") for b in blocks if b)
    if not 0 <= block < len(blocks):
        raise LintError(f"`block` {block} is out of range: the text has {len(blocks)} SQL code block(s)",
                        kind="invalid_input")
    return blocks[block]


def check_dialect(dialect: str) -> str:
    name = (dialect or "bigquery").strip().lower()
    try:
        sqlglot.Dialect.get_or_raise(name)
    except ValueError:
        raise LintError(f"unknown dialect `{name}` (sqlglot dialects such as bigquery, duckdb, postgres, "
                        "snowflake, mysql, tsql)") from None
    return name


def parse(sql: str, dialect: str) -> Tuple[List[exp.Expression], Optional[str]]:
    """The statements of the SQL, or a parse error worded for a reader (with line and column)."""
    if not sql.strip():
        return [], "the SQL is empty"
    try:
        statements = [s for s in sqlglot.parse(sql, read=dialect) if s is not None]
    except ParseError as error:
        details = error.errors[0] if error.errors else {}
        where = ""
        if details.get("line"):
            where = f" at line {details['line']}, column {details.get('col')}"
        description = details.get("description") or str(error).splitlines()[0]
        return [], f"{description}{where}"
    except TokenError as error:
        return [], f"the SQL could not be tokenized: {error}"
    except RecursionError:
        return [], "the SQL is nested too deeply to check"
    if not statements:
        return [], "the SQL holds no statement"
    return statements, None


# ---------------------------------------------------------------------------
# Structure
# ---------------------------------------------------------------------------


def table_name(table: exp.Table) -> str:
    return ".".join(part for part in (table.catalog, table.db, table.name) if part)


def short_table(name: str) -> str:
    """`dataset.table` of a name (the project dropped), lowercase, for matching across styles."""
    parts = name.lower().split(".")
    return ".".join(parts[-2:])


def declared_variables(statements: Sequence[exp.Expression]) -> Dict[str, exp.Expression]:
    """DECLARE name ... DEFAULT value: the default value of each variable, by lowercase name."""
    variables: Dict[str, exp.Expression] = {}
    for statement in statements:
        if type(statement).__name__ != "Declare":
            continue
        for item in statement.expressions:
            names = item.this if isinstance(item.this, list) else [item.this]
            default = item.args.get("default")
            for name in names:
                if default is not None:
                    variables[name.name.lower()] = default
    return variables


def cte_names(statement: exp.Expression) -> Set[str]:
    return {cte.alias_or_name.lower() for cte in statement.find_all(exp.CTE)}


def physical_tables(statement: exp.Expression) -> List[exp.Table]:
    ctes = cte_names(statement)
    tables = []
    for table in statement.find_all(exp.Table):
        if not table.name:
            continue
        if not table.db and table.name.lower() in ctes:
            continue
        tables.append(table)
    return tables


def source_aliases(statement: exp.Expression) -> Set[str]:
    """Names a column may be qualified with: table names, their aliases and CTE names."""
    names = set(cte_names(statement))
    for table in statement.find_all(exp.Table):
        if table.name:
            names.add(table.name.lower())
        if table.alias:
            names.add(table.alias.lower())
    for alias in statement.find_all(exp.TableAlias):
        if alias.name:
            names.add(alias.name.lower())
    return names


def column_key(column: exp.Column, aliases: Set[str]) -> str:
    """A column without its table qualifier: `s.email_marketing_consent.state` is
    `email_marketing_consent.state` when `s` names a table."""
    parts = [part.name.lower() for part in column.parts if part.name]
    while len(parts) > 1 and parts[0] in aliases:
        parts = parts[1:]
    return ".".join(parts)


def unwrap(node: exp.Expression) -> exp.Expression:
    while isinstance(node, TRANSPARENT_FUNCTIONS):
        node = node.this
    return node


def subject(node: exp.Expression, aliases: Set[str], variables: Dict[str, exp.Expression]) -> Optional[str]:
    """The column a side of a comparison is about, or None when it is not a (wrapped) column."""
    inner = unwrap(node)
    if isinstance(inner, exp.Dot):
        inner_column = inner.find(exp.Column)
        if inner_column is None:
            return None
        return ".".join([column_key(inner_column, aliases), inner.name.lower()])
    if isinstance(inner, exp.Column):
        key = column_key(inner, aliases)
        if key in variables and not inner.table:
            return None
        return key
    return None


def literal_text(node: exp.Expression, variables: Dict[str, exp.Expression]) -> Optional[str]:
    """A literal written the same way whatever its spelling (`DATE '2026-01-01'`, `'Store North'`,
    a DECLAREd variable), lowercase; None for anything that is not a constant."""
    inner = node
    if isinstance(inner, exp.Column) and not inner.table and inner.name.lower() in variables:
        inner = variables[inner.name.lower()]
    cast_to = None
    while isinstance(inner, (exp.Cast, exp.TryCast, exp.Paren, exp.Lower, exp.Upper, exp.Trim)):
        if isinstance(inner, (exp.Cast, exp.TryCast)):
            cast_to = inner.to.sql().lower()
        inner = inner.this
    if isinstance(inner, exp.Literal):
        value = f"'{inner.this.lower()}'" if inner.is_string else inner.this.lower()
        return f"{cast_to} {value}" if cast_to in ("date", "timestamp", "datetime") else value
    if isinstance(inner, exp.Boolean):
        return "true" if inner.this else "false"
    if isinstance(inner, exp.Null):
        return "null"
    if isinstance(inner, exp.Neg):
        value = literal_text(inner.this, variables)
        return f"-{value}" if value is not None else None
    return None


def predicates(statement: exp.Expression, aliases: Set[str], variables: Dict[str, exp.Expression]) -> Set[str]:
    """Every comparison of a column with constants, anywhere in the statement (WHERE, JOIN ON, HAVING,
    QUALIFY, IF and CASE conditions): `store = 'store north'`, `paid = 1`."""
    found: Set[str] = set()
    for node_type, op in COMPARISONS.items():
        for node in statement.find_all(node_type):
            left, right = node.this, node.expression
            left_subject, right_subject = subject(left, aliases, variables), subject(right, aliases, variables)
            left_value, right_value = literal_text(left, variables), literal_text(right, variables)
            if left_subject and right_value is not None:
                found.add(f"{left_subject} {op} {right_value}")
            elif right_subject and left_value is not None:
                found.add(f"{right_subject} {MIRRORED.get(op, op)} {left_value}")
    for node in statement.find_all(exp.In):
        column = subject(node.this, aliases, variables)
        values = [literal_text(v, variables) for v in node.expressions]
        if column and values and all(v is not None for v in values):
            found.add(f"{column} in ({', '.join(sorted(values))})")
    for node in statement.find_all(exp.Is):
        column = subject(node.this, aliases, variables)
        value = literal_text(node.expression, variables)
        if column and value is not None:
            negated = isinstance(node.parent, exp.Not)
            found.add(f"{column} is {'not ' if negated else ''}{value}")
    for node in statement.find_all(exp.Between):
        column = subject(node.this, aliases, variables)
        low, high = literal_text(node.args["low"], variables), literal_text(node.args["high"], variables)
        if column and low is not None and high is not None:
            found.add(f"{column} between {low} and {high}")
    return found


def join_keys(statement: exp.Expression, aliases: Set[str]) -> Set[str]:
    """Column pairs that join two sources (`customer_email = email`), each side without its wrappers."""
    found: Set[str] = set()
    for join in statement.find_all(exp.Join):
        on = join.args.get("on")
        if on is not None:
            for eq in on.find_all(exp.EQ):
                left = unwrap(eq.this)
                right = unwrap(eq.expression)
                if isinstance(left, exp.Column) and isinstance(right, exp.Column):
                    pair = sorted((column_key(left, aliases), column_key(right, aliases)))
                    found.add(f"{pair[0]} = {pair[1]}")
        for using in join.args.get("using") or []:
            name = using.name.lower()
            found.add(f"{name} = {name}")
    return found


def aggregate_text(node: exp.AggFunc, aliases: Set[str], variables: Dict[str, exp.Expression]) -> str:
    name = node.sql_name().lower() if hasattr(node, "sql_name") else type(node).__name__.lower()
    distinct = node.find(exp.Distinct) is not None
    columns = sorted({column_key(c, aliases) for c in node.find_all(exp.Column)
                      if not (not c.table and c.name.lower() in variables)})
    if not columns and node.find(exp.Star) is not None:
        columns = ["*"]
    return f"{name}({'distinct ' if distinct else ''}{', '.join(columns)})"


def aggregates(statement: exp.Expression, aliases: Set[str], variables: Dict[str, exp.Expression]) -> Set[str]:
    return {aggregate_text(node, aliases, variables) for node in statement.find_all(exp.AggFunc)}


def last_query(statements: Sequence[exp.Expression]) -> Optional[exp.Query]:
    for statement in reversed(statements):
        if isinstance(statement, exp.Query):
            return statement
    return None


def outer_select(query: exp.Query) -> Optional[exp.Select]:
    """The SELECT that gives the output columns (the left side of a set operation)."""
    node: Optional[exp.Expression] = query
    while isinstance(node, exp.SetOperation):
        node = node.this
    if isinstance(node, exp.Subquery):
        node = node.this
    return node if isinstance(node, exp.Select) else None


def has_aggregate(node: exp.Expression) -> bool:
    return any(isinstance(n, exp.AggFunc) and n.find_ancestor(exp.Window) is None for n in node.walk())


def output_columns(select: Optional[exp.Select]) -> List[str]:
    if select is None:
        return []
    names = []
    for projection in select.expressions:
        if isinstance(projection, exp.Star) or (isinstance(projection, exp.Column)
                                                and isinstance(projection.this, exp.Star)):
            names.append("*")
        else:
            names.append(projection.alias_or_name.lower() or projection.sql().lower())
    return names


def is_aggregated(select: Optional[exp.Select]) -> bool:
    """One row per group: a GROUP BY, or aggregates and nothing else in the projection."""
    if select is None:
        return False
    if select.args.get("group"):
        return True
    projections = select.expressions
    if any(p.find(exp.Star) is not None and not has_aggregate(p) for p in projections):
        return False
    return bool(projections) and all(has_aggregate(p) or p.find(exp.Column) is None for p in projections)


def matches(name: str, patterns: Iterable[str]) -> bool:
    lowered = name.lower()
    return any(fnmatch.fnmatchcase(lowered, p.lower()) for p in patterns)


def table_matches(name: str, pattern: str) -> bool:
    """`project.dataset.table` against a known name, which may leave out the project and use `*`."""
    parts, wanted = name.lower().split("."), pattern.lower().split(".")
    if len(wanted) > len(parts):
        return False
    return fnmatch.fnmatchcase(".".join(parts[-len(wanted):]), ".".join(wanted))


def exact_case_match(name: str, pattern: str) -> bool:
    parts, wanted = name.split("."), pattern.split(".")
    if len(wanted) > len(parts):
        return False
    return fnmatch.fnmatchcase(".".join(parts[-len(wanted):]), ".".join(wanted))


@dataclass
class Structure:
    statement_types: List[str]
    tables: List[str]
    columns: List[str]
    filters: List[str]
    join_keys: List[str]
    aggregates: List[str]
    group_by: List[str]
    output_columns: List[str]
    aggregated: bool
    star_sources: List[Dict[str, Any]]

    def as_dict(self) -> Dict[str, Any]:
        return {
            "tables": self.tables,
            "filters": self.filters,
            "join_keys": self.join_keys,
            "aggregates": self.aggregates,
            "group_by": self.group_by,
            "output_columns": self.output_columns,
        }


def structure(statements: Sequence[exp.Expression]) -> Structure:
    variables = declared_variables(statements)
    tables: Dict[str, None] = {}
    columns: Set[str] = set()
    filters: Set[str] = set()
    keys: Set[str] = set()
    aggs: Set[str] = set()
    stars: List[Dict[str, Any]] = []
    for statement in statements:
        if not isinstance(statement, exp.Query):
            continue
        aliases = source_aliases(statement)
        for table in physical_tables(statement):
            tables.setdefault(table_name(table), None)
        for column in statement.find_all(exp.Column):
            if isinstance(column.this, exp.Star):
                continue
            key = column_key(column, aliases)
            if key and not (key in variables and not column.table):
                columns.add(key)
        filters |= predicates(statement, aliases, variables)
        keys |= join_keys(statement, aliases)
        aggs |= aggregates(statement, aliases, variables)
        ctes = cte_names(statement)
        for select in statement.find_all(exp.Select):
            if not any(isinstance(p, exp.Star) or (isinstance(p, exp.Column) and isinstance(p.this, exp.Star))
                       for p in select.expressions):
                continue
            sources = []
            from_ = select.args.get("from_") or select.args.get("from")
            joins = select.args.get("joins") or []
            for holder in ([from_] if from_ is not None else []) + list(joins):
                target = holder.this
                if isinstance(target, exp.Table) and target.name and not (
                        not target.db and target.name.lower() in ctes):
                    sources.append(table_name(target))
            stars.append({"tables": sources, "aggregated": is_aggregated(select)})
    final = last_query(statements)
    final_select = outer_select(final) if final is not None else None
    group_by: List[str] = []
    if final_select is not None and final_select.args.get("group"):
        aliases = source_aliases(final)
        for node in final_select.args["group"].expressions:
            inner = unwrap(node)
            group_by.append(column_key(inner, aliases) if isinstance(inner, exp.Column) else inner.sql().lower())
    return Structure(
        statement_types=[type(s).__name__ for s in statements],
        tables=list(tables),
        columns=sorted(columns),
        filters=sorted(filters),
        join_keys=sorted(keys),
        aggregates=sorted(aggs),
        group_by=group_by,
        output_columns=output_columns(final_select),
        aggregated=is_aggregated(final_select),
        star_sources=stars,
    )


def sensitive_output(statements: Sequence[exp.Expression], patterns: Sequence[str]) -> List[str]:
    """Columns matching `patterns` that the output shows row by row (outside an aggregate)."""
    final = last_query(statements)
    select = outer_select(final) if final is not None else None
    if select is None or not patterns:
        return []
    aliases = source_aliases(final)
    found: Dict[str, None] = {}
    for projection in select.expressions:
        for column in projection.find_all(exp.Column):
            if isinstance(column.this, exp.Star):
                continue
            if column.find_ancestor(exp.AggFunc) is not None:
                continue
            key = column_key(column, aliases)
            if matches(key.split(".")[-1], patterns) or matches(key, patterns):
                found.setdefault(key, None)
    return list(found)


# ---------------------------------------------------------------------------
# Check
# ---------------------------------------------------------------------------


def issue(rule: str, severity: str, message: str, found: Optional[str] = None) -> Dict[str, Any]:
    item = {"field": "sql", "rule": rule, "severity": severity, "message": message}
    if found is not None:
        item["found"] = found
    return item


def analyze(text: str, dialect: str = "bigquery", rules: Optional[Rules] = None,
            block: Optional[int] = None) -> Dict[str, Any]:
    rules = rules or Rules()
    dialect = check_dialect(dialect)
    if rules.table_case not in CASE_MODES:
        raise LintError(f"`table_case` must be one of {', '.join(CASE_MODES)}")
    sql = extract_sql(text, block)
    statements, error = parse(sql, dialect)
    issues: List[Dict[str, Any]] = []
    if error is not None:
        issues.append(issue("parse_error", "error", f"The SQL does not parse as {dialect}: {error}"))
        return result(sql, dialect, None, issues)

    found = structure(statements)
    if len(statements) > rules.max_statements:
        issues.append(issue("too_many_statements", "error",
                            f"{len(statements)} statements, at most {rules.max_statements} are allowed"))
    if rules.read_only:
        for kind in found.statement_types:
            if kind not in READ_ONLY_STATEMENTS:
                issues.append(issue("statement_not_allowed", "error",
                                    f"Only queries are allowed, the SQL has a {kind} statement", kind))
    if last_query(statements) is None:
        issues.append(issue("no_query", "error", "The SQL has no query (SELECT) statement"))

    for name in found.tables:
        parts = name.split(".")
        if rules.require_qualified and len(parts) < 3:
            issues.append(issue("unqualified_table", "error",
                                f"Write the table as project.dataset.table: `{name}`", name))
        if rules.allowed_projects and len(parts) >= 3 and not matches(parts[0], rules.allowed_projects):
            issues.append(issue("project_not_allowed", "error",
                                f"`{name}` is in project `{parts[0]}`, allowed: "
                                f"{', '.join(rules.allowed_projects)}", name))
        if rules.known_tables is not None:
            known = [k for k in rules.known_tables if table_matches(name, k)]
            if not known:
                issues.append(issue("unknown_table", "error",
                                    f"`{name}` is not a documented table: use one of the documented tables",
                                    name))
            elif rules.table_case != "ignore" and not any(exact_case_match(name, k) for k in known):
                issues.append(issue("table_case", rules.table_case,
                                    f"`{name}` is documented as `{known[0]}` (names are case sensitive)", name))

    if not found.aggregated:
        for star in found.star_sources:
            if star["aggregated"]:
                continue
            sensitive = [t for t in star["tables"] if any(table_matches(t, p) for p in rules.sensitive_tables)]
            if sensitive:
                issues.append(issue("select_star_sensitive", "error",
                                    "SELECT * over a table with personal data in a row-level output: "
                                    f"name the columns ({', '.join(sensitive)})", ", ".join(sensitive)))
        shown = sensitive_output(statements, rules.sensitive_columns)
        if shown:
            issues.append(issue("sensitive_output", "warning",
                                "The output lists personal data row by row: "
                                f"{', '.join(shown)}. Aggregate, or keep it only if the request needs it",
                                ", ".join(shown)))
    return result(sql, dialect, found, issues)


def notes(issues: Sequence[Dict[str, Any]]) -> str:
    return "\n".join(f"- [{i['severity']}] {i['message']} ({i['rule']})" for i in issues)


def result(sql: str, dialect: str, found: Optional[Structure], issues: List[Dict[str, Any]]) -> Dict[str, Any]:
    errors = sum(1 for i in issues if i["severity"] == "error")
    warnings = sum(1 for i in issues if i["severity"] == "warning")
    shown = issues[:MAX_ISSUES]
    return {
        "passed": errors == 0,
        "valid": found is not None,
        "sql": sql,
        "dialect": dialect,
        "issues": shown,
        "errors": errors,
        "warnings": warnings,
        "notes": notes(shown),
        "statement_types": found.statement_types if found else [],
        "tables": found.tables if found else [],
        "columns": found.columns if found else [],
        "aggregated": found.aggregated if found else False,
        "structure": found.as_dict() if found else {},
    }


# ---------------------------------------------------------------------------
# Compare
# ---------------------------------------------------------------------------


def filter_column(predicate: str) -> str:
    return predicate.split(" ", 1)[0]


def score_dimension(candidate: Sequence[str], reference: Sequence[str], partial: bool = False) -> Dict[str, Any]:
    cand, ref = set(candidate), set(reference)
    both = sorted(cand & ref)
    only_reference = sorted(ref - cand)
    only_sql = sorted(cand - ref)
    # A filter on the same column with another value or operator counts half.
    near: List[str] = []
    if partial:
        columns = {filter_column(c) for c in only_sql}
        near = [r for r in only_reference if filter_column(r) in columns]
    credit = len(both) + 0.5 * len(near)
    recall = credit / len(ref) if ref else None
    precision = len(both) / len(cand) if cand else None
    item = {
        "score": round(recall, 4) if recall is not None else None,
        "precision": round(precision, 4) if precision is not None else None,
        "both": both,
        "only_reference": only_reference,
        "only_sql": only_sql,
    }
    if partial:
        item["same_column_other_value"] = near
    return item


def compare(text: str, reference: str, dialect: str = "bigquery", block: Optional[int] = None,
            reference_block: Optional[int] = None, weights: Optional[Dict[str, float]] = None) -> Dict[str, Any]:
    dialect = check_dialect(dialect)
    weights = dict(DEFAULT_WEIGHTS if weights is None else weights)
    for key, value in weights.items():
        if key not in DEFAULT_WEIGHTS:
            raise LintError(f"unknown weight `{key}` (use {', '.join(DEFAULT_WEIGHTS)})")
        if not isinstance(value, (int, float)) or value < 0:
            raise LintError(f"weight `{key}` must be a number of at least 0")
    sql = extract_sql(text, block)
    ref_sql = extract_sql(reference, reference_block)
    statements, error = parse(sql, dialect)
    ref_statements, ref_error = parse(ref_sql, dialect)
    if ref_error is not None:
        raise LintError(f"the reference SQL does not parse as {dialect}: {ref_error}", kind="invalid_input")
    ref = structure(ref_statements)
    if error is not None:
        return {
            "score": 0.0,
            "valid": False,
            "error": error,
            "dimensions": {},
            "reference": ref.as_dict(),
            "structure": {},
            "notes": f"- the SQL does not parse: {error}",
        }
    found = structure(statements)
    dimensions = {
        "tables": score_dimension([short_table(t) for t in found.tables], [short_table(t) for t in ref.tables]),
        "filters": score_dimension(found.filters, ref.filters, partial=True),
        "join_keys": score_dimension(found.join_keys, ref.join_keys),
        "aggregates": score_dimension(found.aggregates, ref.aggregates),
    }
    dimensions["output_columns"] = score_dimension(found.output_columns, ref.output_columns)
    weighted = [(weights.get(k, 0.0), d["score"]) for k, d in dimensions.items()
                if k in DEFAULT_WEIGHTS and d["score"] is not None and weights.get(k, 0.0) > 0]
    total = sum(w for w, _ in weighted)
    score = sum(w * s for w, s in weighted) / total if total else 0.0
    lines = []
    for key, d in dimensions.items():
        if d["score"] is None:
            continue
        line = f"- {key}: {d['score']:.2f}"
        if d["only_reference"]:
            line += f"; missing {', '.join(d['only_reference'])}"
        if d["only_sql"]:
            line += f"; extra {', '.join(d['only_sql'])}"
        lines.append(line)
    return {
        "score": round(score, 4),
        "valid": True,
        "error": "",
        "dimensions": dimensions,
        "reference": ref.as_dict(),
        "structure": found.as_dict(),
        "notes": "\n".join(lines),
    }
