"""Refresh claude-mods plugins through the two CLIs, adding the required ones."""

import argparse
import json
import re
import shutil
import subprocess
import sys

MARKET = "claude-mods"
# Installed where missing; every other plugin is only updated.
REQUIRED = ("agent-events",)
type Inventory = dict[tuple[str, str], str]


def say(*words: str) -> None:
    """Write a line of progress."""
    sys.stdout.write(" ".join(words) + "\n")


def run(command: list[str]) -> str:
    """Capture CLI output and surface diagnostics on failure."""
    result = subprocess.run(command, capture_output=True, encoding="utf-8", check=False)
    if result.returncode:
        detail = result.stderr.strip() or result.stdout.strip()
        message = f"{' '.join(command[1:])} exited {result.returncode} {detail}"
        raise RuntimeError(message)
    return result.stdout


def inventory(command: list[str], *, codex: bool) -> Inventory:
    """Index installed versions by qualified ID and Claude installation scope."""
    data = json.loads(run(command))
    rows = data["installed"] if codex else data
    if not isinstance(rows, list):
        message = "Expected a list of installed plugins"
        raise TypeError(message)
    versions = {}
    for row in rows:
        plugin = row["pluginId" if codex else "id"]
        if not plugin.endswith(f"@{MARKET}") or row.get("installed") is False:
            continue
        scope = "" if codex else row["scope"]
        if not re.fullmatch(r"[\w][\w.-]*@claude-mods", plugin) or scope not in {
            "",
            "user",
            "local",
            "project",
            "managed",
        }:
            message = f"Unexpected plugin ID or scope: {plugin!r} {scope!r}"
            raise ValueError(message)
        versions[plugin, scope] = row["version"]
    return versions


def update(tool: str, path: str, *, dry_run: bool) -> None:
    """Refresh one marketplace and compare installed versions."""
    codex = tool == "codex"
    base = [tool if dry_run else path, "plugin"]
    listing = [*base, "list", "--json"]
    refresh = [*base, "marketplace", "upgrade" if codex else "update", MARKET]
    if codex:
        listing.extend(["--marketplace", MARKET])
        refresh.append("--json")
    if dry_run:
        say(*listing)
        say(*refresh)
        if not codex:
            say(*base, "update <installed-plugin>@claude-mods --scope <scope>")
        for name in REQUIRED:
            say(*install(base, f"{name}@{MARKET}", codex=codex), "(if missing)")
        say(*listing)
        return

    before = inventory(listing, codex=codex)
    output = run(refresh)
    failures = []
    if codex:
        # Marketplace upgrade also refreshes installed caches, even when disabled.
        result = json.loads(output)
        if result["errors"] or MARKET not in result["selectedMarketplaces"]:
            message = f"Marketplace upgrade failed: {output}"
            raise RuntimeError(message)
    else:
        for plugin, scope in before:
            try:
                run([*base, "update", plugin, "--scope", scope])
            except (OSError, RuntimeError, UnicodeError) as exc:
                failures.append(f"{plugin} ({scope}): {exc}")

    added = add_required(base, before, failures, codex=codex)

    after = inventory(listing, codex=codex)
    report(tool, before, after, added, failures)


def install(base: list[str], plugin: str, *, codex: bool) -> list[str]:
    """Build the command that adds a plugin for this user."""
    if codex:
        return [*base, "add", plugin]
    return [*base, "install", plugin, "--scope", "user"]


def add_required(
    base: list[str], before: Inventory, failures: list[str], *, codex: bool
) -> set[tuple[str, str]]:
    """Install the required plugins that have no installation yet."""
    added = set()
    installed = {plugin for plugin, _ in before}
    for name in REQUIRED:
        plugin = f"{name}@{MARKET}"
        if plugin in installed:
            continue
        try:
            run(install(base, plugin, codex=codex))
            added.add((plugin, "" if codex else "user"))
        except (OSError, RuntimeError, UnicodeError) as exc:
            failures.append(f"{plugin}: {exc}")
    return added


def report(
    tool: str,
    before: Inventory,
    after: Inventory,
    added: set[tuple[str, str]],
    failures: list[str],
) -> None:
    """Show partial successes before surfacing failures."""
    for key in [*before, *sorted(added)]:
        plugin, scope = key
        label = f"{plugin} ({scope})" if scope else plugin
        say(
            f"{tool} {label}: {before.get(key, 'missing')} -> {after.get(key, 'missing')}"
        )
    if before == after:
        say(f"{tool}: nothing changed")
    elif before.keys() | added != after.keys():
        failures.append("The set of installed plugins changed during the update")
    if failures:
        message = "\n".join(failures)
        raise RuntimeError(message)


def main() -> int:
    """Attempt both tools even when one fails."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="Print commands only")
    args = parser.parse_args()
    failed = False
    for tool in ("claude", "codex"):
        if not (path := shutil.which(tool)):
            say(f"{tool}: skipped (not installed on PATH)")
            continue
        try:
            update(tool, path, dry_run=args.dry_run)
        except (
            OSError,
            RuntimeError,
            ValueError,
            KeyError,
            TypeError,
            AttributeError,
        ) as exc:
            sys.stderr.write(f"{tool}: {exc}\n")
            failed = True
    say("Restart open Claude Code and Codex sessions to load the new versions.")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
