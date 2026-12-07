"""graphrt plugin `sql-lint`: check SQL without running it, and compare two queries by structure (sqlglot).

Nothing here connects to a database: the SQL is parsed on this machine, so a model's draft can be checked
before anyone runs it, and the check needs no credentials.
"""

import asyncio
import json

from graphrt_plugin import Plugin, PluginError

import lint

plugin = Plugin("sql-lint")


def _text(config, key, required=True):
    value = config.get(key)
    if value is None or value == "":
        if required:
            raise PluginError(f"`{key}` is required", kind="invalid_config")
        return ""
    if not isinstance(value, str):
        raise PluginError(f"`{key}` must be a text, got {type(value).__name__}", kind="invalid_config")
    return value


def _list(config, key):
    """A list of texts. Templates send lists as JSON text, and a comma-separated text also works."""
    value = config.get(key)
    if value is None or value == "":
        return None
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.startswith("["):
            try:
                value = json.loads(stripped)
            except json.JSONDecodeError:
                raise PluginError(f"`{key}` is not a valid JSON list", kind="invalid_config") from None
        else:
            value = [part for part in (p.strip() for p in stripped.split(",")) if part]
    if not isinstance(value, list):
        raise PluginError(f"`{key}` must be a list of texts", kind="invalid_config")
    items = []
    for item in value:
        if isinstance(item, dict) and isinstance(item.get("name"), str):
            item = item["name"]
        if not isinstance(item, str):
            raise PluginError(f"`{key}` must be a list of texts (or of objects with a `name`)",
                              kind="invalid_config")
        if item.strip():
            items.append(item.strip())
    return items


def _bool(config, key, default):
    value = config.get(key, default)
    if value is None or value == "":
        return default
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("true", "1", "yes"):
            return True
        if lowered in ("false", "0", "no"):
            return False
        raise PluginError(f"`{key}` must be true or false, got `{value}`", kind="invalid_config")
    return bool(value)


def _int(config, key, default=None, low=0, high=None):
    value = config.get(key, default)
    if value is None or value == "":
        return default
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise PluginError(f"`{key}` must be a whole number, got `{value}`", kind="invalid_config") from None
    if number < low or (high is not None and number > high):
        limits = f"at least {low}" if high is None else f"between {low} and {high}"
        raise PluginError(f"`{key}` must be {limits}", kind="invalid_config")
    return number


def _weights(config):
    value = config.get("weights")
    if value is None or value == "":
        return None
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            raise PluginError("`weights` is not a valid JSON object", kind="invalid_config") from None
    if not isinstance(value, dict):
        raise PluginError("`weights` must be an object such as {\"tables\": 0.5}", kind="invalid_config")
    return value


def _run(function, *args, **kwargs):
    try:
        return function(*args, **kwargs)
    except lint.LintError as error:
        raise PluginError(error.message, kind=error.kind) from None
    except RecursionError:
        raise PluginError("the SQL is nested too deeply to check", kind="invalid_input") from None


@plugin.node("sql-lint.check")
async def check(ctx, req):
    config = req.config
    rules = lint.Rules(
        known_tables=_list(config, "known_tables"),
        sensitive_tables=_list(config, "sensitive_tables") or [],
        sensitive_columns=_list(config, "sensitive_columns") or [],
        allowed_projects=_list(config, "allowed_projects") or [],
        require_qualified=_bool(config, "require_qualified", False),
        table_case=str(config.get("table_case") or "warning").strip(),
        read_only=_bool(config, "read_only", True),
        max_statements=_int(config, "max_statements", 20, 1, 1000),
    )
    on_fail = str(config.get("on_fail") or "output").strip()
    if on_fail not in ("output", "error"):
        raise PluginError("`on_fail` must be output or error", kind="invalid_config")
    result = await asyncio.to_thread(_run, lint.analyze, _text(config, "sql"),
                                     str(config.get("dialect") or "bigquery"), rules,
                                     _int(config, "block", None, 0, 1000))
    if on_fail == "error" and not result["passed"]:
        raise PluginError(f"the SQL failed {result['errors']} check(s):\n{result['notes']}", kind="sql_check")
    return {"outputs": result}


@plugin.node("sql-lint.compare")
async def compare(ctx, req):
    config = req.config
    result = await asyncio.to_thread(
        _run, lint.compare, _text(config, "sql", required=False), _text(config, "reference"),
        str(config.get("dialect") or "bigquery"), _int(config, "block", None, 0, 1000),
        _int(config, "reference_block", None, 0, 1000), _weights(config))
    return {"outputs": result}


if __name__ == "__main__":
    plugin.run()
