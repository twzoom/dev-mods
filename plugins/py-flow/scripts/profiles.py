"""Check or explicitly install Codex roles without taking over local profiles."""

import hashlib
import os
import tempfile
import tomllib
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / "agents"
ROLES = ("py_flow_researcher", "py_flow_reviewer")


class ProfileError(Exception):
    """A profile needs manual attention."""


def _managed(body: bytes) -> bytes:
    digest = hashlib.sha256(body).hexdigest()
    return f"# py-flow sha256={digest}\n".encode() + body


def _reject_link(path: Path) -> None:
    if path.is_symlink() or path.is_junction():
        msg = f"conflict at linked path {path}"
        raise ProfileError(msg)


def _read(path: Path) -> dict[str, object]:
    _reject_link(path)
    if not path.is_file():
        msg = f"conflict at non-file {path}"
        raise ProfileError(msg)
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except ValueError as error:
        msg = f"invalid TOML in {path}"
        raise ProfileError(msg) from error


def _scan(home: Path) -> dict[str, Path]:
    folder = home / "agents"
    _reject_link(home)
    _reject_link(folder)
    config = home / "config.toml"
    settings = _read(config).get("agents", {}) if config.exists() else {}
    if isinstance(settings, dict) and (roles := settings.keys() & set(ROLES)):
        msg = f"conflict for {sorted(roles)} in {config}"
        raise ProfileError(msg)
    found: dict[str, Path] = {}
    if not folder.exists():
        return found
    for path in sorted(folder.iterdir()):
        if path.suffix.lower() != ".toml":
            continue
        name = _read(path).get("name")
        for role in ROLES:
            if name == role or path.stem.casefold() == role:
                if role in found or name != role or path.name != f"{role}.toml":
                    msg = f"conflict for {role} at {path}"
                    raise ProfileError(msg)
                found[role] = path
    return found


def _write(path: Path, previous: bytes | None, desired: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if previous is None:
        with path.open("xb") as stream:
            stream.write(desired)
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete_on_close=False) as stream:
        stream.write(desired)
        stream.close()
        _reject_link(path)
        if path.read_bytes() != previous:
            msg = f"profile changed during refresh at {path}"
            raise ProfileError(msg)
        Path(stream.name).replace(path)


def manage(root: Path, scope: str | None = None) -> str:
    """Preflight both scopes before writing. An omitted scope always means check."""
    homes = {
        "project": root / ".codex",
        "user": Path(os.getenv("CODEX_HOME") or Path.home() / ".codex"),
    }
    existing = {key: _scan(home) for key, home in homes.items()}
    if all(existing.values()):
        msg = f"conflict across project and user profiles in {homes}"
        raise ProfileError(msg)
    actions = []
    results = []
    for role in ROLES:
        filename = f"{role}.toml"
        desired = _managed((SOURCE / filename).read_text(encoding="utf-8").encode())
        matches = [items[role] for items in existing.values() if role in items]
        if matches and scope and role not in existing[scope]:
            msg = f"conflict for {role} at {', '.join(map(str, matches))}"
            raise ProfileError(msg)
        path = (
            matches[0] if matches else homes[scope or "project"] / "agents" / filename
        )
        previous = path.read_bytes() if matches else None
        if previous == desired:
            results.append(f"current {path}")
            continue
        if previous is not None and previous != _managed(previous.partition(b"\n")[2]):
            msg = f"edited or unmanaged profile at {path}"
            raise ProfileError(msg)
        actions.append((path, previous, desired))
        results.append(f"stale {path}" if matches else f"missing {role}")
    if actions and scope is None:
        raise ProfileError(", ".join(results))
    for path, previous, desired in actions:
        _write(path, previous, desired)
    if actions:
        return f"installed {len(actions)} profiles in {homes[scope or 'project'] / 'agents'}. Restart Codex."
    return ", ".join(results)
