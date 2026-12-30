"""Refresh claude-mods plugins through the agent CLIs, adding the required ones."""

import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

MARKET = "claude-mods"
MARKETPLACE = Path(__file__).parents[1] / ".claude-plugin" / "marketplace.json"
# Each tool and its executable, Claude first: Antigravity copies what Claude has.
TOOLS = {"claude": "claude", "codex": "codex", "antigravity": "agy"}
# Installed where missing; every other plugin is only updated.
REQUIRED = ("agent-events",)
HOOKS = Path(__file__).with_name("trust-hooks.ts")
HOOK_PLUGINS = {"agent-events@claude-mods", "py-flow@claude-mods"}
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


def inventory(
    command: list[str], *, codex: bool, hooks: dict[str, str] | None = None
) -> Inventory:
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
        if hooks is not None and plugin in HOOK_PLUGINS and row.get("enabled", True):
            hooks[plugin] = row["version"]
    return versions


def antigravity_inventory(command: list[str]) -> tuple[Inventory, set[str]]:
    """Index marketplace plugins and identify the ones imported from Claude."""
    names = {
        plugin["name"]
        for plugin in json.loads(MARKETPLACE.read_text(encoding="utf-8"))["plugins"]
    }
    rows = json.loads(run(command))
    if not isinstance(rows, list):
        message = "Expected a list of installed plugins"
        raise TypeError(message)
    versions = {
        (row["name"], ""): row["version"] for row in rows if row["name"] in names
    }
    imported = {row["name"] for row in rows if row.get("source") == "claude-code"}
    return versions, names & imported


def refresh_imports(
    base: list[str], before: Inventory, imported: set[str]
) -> Inventory:
    """Replace stale imports individually. A forced bulk import replaces unrelated plugins too."""
    expected = {}
    if not imported or not (claude := shutil.which("claude")):
        return expected
    for row in json.loads(run([claude, "plugin", "list", "--json"])):
        name, _, market = row["id"].partition("@")
        if (
            name not in imported
            or market != MARKET
            or row["scope"] != "user"
            or row.get("installed") is False
        ):
            continue
        key = (name, "")
        # Claude can lag behind when only Antigravity was selected for update.
        current = tuple(map(int, before[key].split(".")))
        if tuple(map(int, row["version"].split("."))) > current:
            run([*base, "install", row["installPath"], "--force"])
            expected[key] = row["version"]
    return expected


def update_antigravity(path: str, *, dry_run: bool) -> None:
    """Copy Claude's plugins into Antigravity, which has no marketplace of its own."""
    base = ["agy" if dry_run else path, "plugin"]
    listing = [*base, "list", "--json"]
    refresh = [*base, "import", "claude"]
    if dry_run:
        say(*listing)
        say(*refresh)
        say("claude plugin list --json (if already imported)")
        say(*base, "install <Claude plugin directory> --force (stale imports only)")
        say(*listing)
        return
    before, imported = antigravity_inventory(listing)
    run(refresh)
    expected = refresh_imports(base, before, imported)
    after, _ = antigravity_inventory(listing)
    failures = [
        f"{key[0]}: expected {version}, found {after.get(key, 'missing')}"
        for key, version in expected.items()
        if after.get(key) != version
    ]
    report("antigravity", before, after, after.keys() - before.keys(), failures)


def preview(
    base: list[str], listing: list[str], refresh: list[str], *, codex: bool
) -> None:
    """Show the update sequence without querying installed plugins."""
    say(*listing)
    say(*refresh)
    if not codex:
        say(*base, "update <installed-plugin>@claude-mods --scope <scope>")
    for name in REQUIRED:
        say(*install(base, f"{name}@{MARKET}", codex=codex), "(if missing)")
    say(*listing)
    if codex:
        say(
            "node", str(HOOKS), "codex", "(installed agent-events and py-flow versions)"
        )


def verify_hooks(path: str, hooks: dict[str, str]) -> None:
    """Require a positive answer from the Codex helper."""
    if not (node := shutil.which("node")):
        message = "Install Node.js 24 or later to review Codex hooks"
        raise RuntimeError(message)
    result = run([node, str(HOOKS), path, json.dumps(hooks)])
    if result.strip() != "verified":
        message = "The Codex helper did not confirm hook trust"
        raise RuntimeError(message)
    say("codex: verified hook trust for", ", ".join(sorted(hooks)))


def update(tool: str, path: str, *, dry_run: bool) -> None:
    """Refresh one marketplace and compare installed versions."""
    if tool == "antigravity":
        update_antigravity(path, dry_run=dry_run)
        return
    codex = tool == "codex"
    base = [tool if dry_run else path, "plugin"]
    listing = [*base, "list", "--json"]
    refresh = [*base, "marketplace", "upgrade" if codex else "update", MARKET]
    if codex:
        listing.extend(["--marketplace", MARKET])
        refresh.append("--json")
    if dry_run:
        preview(base, listing, refresh, codex=codex)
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

    hooks: dict[str, str] = {}
    after = inventory(listing, codex=codex, hooks=hooks if codex else None)
    if hooks:
        verify_hooks(path, hooks)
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
    """Attempt every tool even when one fails."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="Print commands only")
    parser.add_argument(
        "--tool", action="append", choices=TOOLS, help="Only this tool (repeatable)"
    )
    args = parser.parse_args()
    failed = False
    for tool, command in TOOLS.items():
        if args.tool and tool not in args.tool:
            continue
        if not (path := shutil.which(command)):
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
    say("Restart open agent sessions to load the new versions.")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
