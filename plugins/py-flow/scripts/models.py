"""Which model and effort each role runs on, per host (stdlib only).

A project's `[models]` table in `workflow.toml` maps roles to tiers. py-flow ships one tier table per host, and
`~/.py-flow/models.toml`, outside the plugin, changes the tiers it names.
"""

import tomllib
from pathlib import Path
from typing import NoReturn

import workflow_config

# Tier to model and effort; a None effort is left to the host. Claude names are the aliases its subagent tool takes.
HOSTS: dict[str, dict[str, tuple[str, str | None]]] = {
    "claude": {
        "strongest": ("opus", None),
        "balanced": ("sonnet", None),
        "fast": ("haiku", None),
    },
    "codex": {
        "strongest": ("gpt-6.3-astra", "high"),
        "balanced": ("gpt-6.2-sol", "medium"),
        "fast": ("gpt-6-luna", "high"),
    },
}
USER = Path(".py-flow") / "models.toml"


class ModelError(Exception):
    """The user's model file is not valid; the message names the file and key."""


def _fail(path: Path, key: str, why: str) -> NoReturn:
    message = f"{path.as_posix()}: {key}: {why}"
    raise ModelError(message)


def _entry(
    path: Path, key: str, host: str, value: object
) -> tuple[str | None, str | None]:
    """Read one tier of the user file: a model name, or `{ model, effort }`."""
    table = value if isinstance(value, dict) else {"model": value}
    if unknown := sorted(set(table) - {"model", "effort"}):
        _fail(path, f"{key}.{unknown[0]}", "unknown key")
    for name, word in table.items():
        if not isinstance(word, str) or not word.strip():
            _fail(path, f"{key}.{name}", "must be a non-empty string")
    model = table.get("model")
    if host == "claude" and model and model.startswith("claude-"):
        _fail(path, key, f"{model!r}: use an alias (opus, sonnet, haiku)")
    return model, table.get("effort")


def user_tiers(path: Path) -> dict[str, dict[str, tuple[str | None, str | None]]]:
    """Read the whole user file; empty when there is none."""
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeError, tomllib.TOMLDecodeError) as error:
        message = f"{path.as_posix()}: {' '.join(str(error).split())}"
        raise ModelError(message) from error
    hosts = {}
    for host, tiers in data.items():
        if host not in HOSTS:
            _fail(path, host, "unknown host")
        if not isinstance(tiers, dict):
            _fail(path, host, "must be a table")
        for tier in tiers:
            if tier not in workflow_config.TIERS:
                _fail(path, f"{host}.{tier}", "unknown tier")
        hosts[host] = {
            tier: _entry(path, f"{host}.{tier}", host, value)
            for tier, value in tiers.items()
        }
    return hosts


def resolve(
    config: workflow_config.Config,
    role: str,
    host: str | None,
    user: Path,
    *,
    recommendation: str | None = None,
) -> dict[str, str | None]:
    """Return a role's tier, model and effort; None means the host's default.

    The effort is the project's for the role, else the tier's. A host without a table gets neither model nor effort.
    """
    chosen = config.models.get(role)
    tier = chosen.tier if chosen else recommendation or workflow_config.ROLES[role]
    model, effort = None, None
    if host in HOSTS:
        model, effort = HOSTS[host][tier]
        override = user_tiers(user).get(host, {}).get(tier, (None, None))
        model, effort = override[0] or model, override[1] or effort
        if chosen and chosen.effort:
            effort = chosen.effort
        if host == "claude" and role == "code" and not effort:
            effort = {"balanced": "medium", "strongest": "high"}.get(tier)
    return {"role": role, "tier": tier, "model": model, "effort": effort}
