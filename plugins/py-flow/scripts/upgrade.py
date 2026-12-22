"""Preview and approve in-place updates to py-flow project templates."""

import difflib
import hashlib
import json
import re
from pathlib import Path

import workflow_config
import workflow_paths

PLUGIN = Path(__file__).resolve().parents[1]
MARK = "# py-flow version: "
# SHA-256 of LF-normalized released templates, newest first. Add the outgoing
# digest when changing a template. Never infer ownership from a filename.
OLD = {
    "workflow.starter.toml": {
        "c427e457239831c6167d578adffcccc6ae346c19ccdff7514de2d9fd6ad517c1",
        "4b39f32588a7682fc976e4e6b77bc2a1055107a18e16300c892c302072179fe3",
        "3c62091beca61f4b2e5166ecd978a324f591d57e07f78c350311c2a9f08e0c90",
        "88163276715ee2438c309cf953fe7181864ab4dd21ddd7c58404386f96c71a1b",
        "fc09e386149ba7919bd8f9bcc7e319b09c14faf092f117bf1ff5651e319117d7",
        "a0619b89311e6a81d6c801b51485e618da59cccd61a3e38248073c2f6474d32f",
        "c0f02393ac02147ea7da4a7a5138946c28281d1f165c8262b34d2647cdeeccca",
    },
    "workflow.md": {
        "c7eaeaaa3d5076c4abc57800f34f13135e1099dfda8ec304e9c0abfd7ed19888",
        "aa5bd2327e7536044404a05c49ee12fc68a913cc718cd05e1ea4a36a448852e2",
        "584a60816a5f1323f75ce6c23275218e722adbfc9123c9e9a3943bab553c02d9",
        "c7c090cd47bd582c3cefb941fe5d630d3bc083e2719c59511fcaf77ec151be2e",
        "a0ded4ca2b3186bdc26548d9cc7f925206d1cc212ac052f1eb8c3e593e97ffa0",
        "31a58aa9ccb5ef6dbee279a9eb3ea45ea765fd98713b1a2e3f3b2353895aadc3",
    },
    "ci.yml": {
        "dbec791cb4a2a44af2ae670848978bc7030f865adfa8f206daa730300b959f05",
        "e13c1b78dd8c3e78f44145d0eceb52a9f643b382ad317878edadb1be8962b94f",
    },
    "prek.toml": {
        "da1809c8dd62d15a37b1803a5e2b1a319a27f8713db5a8d83eef350ef4568d6a",
        "81d3e37d26dbbdb368780339855adc231594ba652cbee97d564bb4b0ab57549c",
    },
    "merge.yml": {"e575fc862c1d13a9b1aa325c929989cc2356749fb98d4bdd1e538f95b181e555"},
    "_typos.toml": {"28c190a5ea4819d962065f7480bc6841e9a174bc322de14dc1d5709adcea67d4"},
}


def read(root: Path, path: Path) -> bytes | None:
    """Reject links, including linked parents, before reading project content."""
    for parent in path.relative_to(root).parents:
        workflow_paths.check_directory(root / parent)
    if not path.exists(follow_symlinks=False):
        return None
    if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
        message = f"expected a regular unlinked file: {path}"
        raise workflow_paths.ConflictError(message)
    return path.read_bytes()


def targets(root: Path) -> dict[Path, Path]:
    """Check issue collisions without moving or visiting worktree contents."""
    paths = workflow_paths.paths(root)
    for base in workflow_paths.BASES:
        for folder, pattern in workflow_paths.ARTIFACTS.items():
            directory = root / base / folder
            workflow_paths.check_directory(directory.parent)
            workflow_paths.check_directory(directory)
            for item in directory.glob("*"):
                if re.fullmatch(pattern, item.name):
                    workflow_paths.existing(root, f"{folder}/{item.name}")
                if folder == "worktrees" and item.stem.isdecimal():
                    workflow_paths.worktree(root, int(item.stem))
    templates = PLUGIN / "templates"
    return {
        paths["rules"]: templates / "workflow.md",
        root / "AGENTS.md": templates / "AGENTS.template.md",
        root / "CLAUDE.md": templates / "CLAUDE.template.md",
        root / ".github/workflows/ci.yml": templates / "ci.yml",
        root / ".github/workflows/merge.yml": templates / "merge.yml",
        root / "prek.toml": templates / "prek.toml",
        root / "_typos.toml": templates / "_typos.toml",
        paths["config"]: PLUGIN / "scripts/workflow.starter.toml",
    }


def compare(name: str, before: str, after: str) -> str:
    """Show a unified diff, including the last line of unterminated files."""
    return "\n".join(
        difflib.unified_diff(
            before.splitlines(),
            after.splitlines(),
            fromfile=name,
            tofile=name,
            lineterm="",
        )
    )


def proposal(
    path: Path, data: bytes | None, source: Path, version: str
) -> tuple[bytes, str]:
    """Return proposed bytes and any comparison for manual review only."""
    text = (data or b"").decode("utf-8")
    newline = "\r\n" if "\r\n" in text else "\n"
    template = source.read_text(encoding="utf-8").replace("\n", newline)
    config = path.name == "workflow.toml"
    original = text.partition("\n")[2] if config and text.startswith(MARK) else text
    digest = hashlib.sha256(original.replace("\r\n", "\n").encode()).hexdigest()
    manual = ""
    if data is None and config:
        result = ""  # Keep implicit defaults in a rules-only project.
    elif data is None or digest in OLD.get(source.name, set()):
        result = template
    else:
        result = original
        if original != template:
            manual = compare(path.name, original, template)
        if path.name == "CLAUDE.md" and not any(
            line.strip() in {"@AGENTS.md", "@./AGENTS.md"}
            for line in original.removeprefix("\ufeff").splitlines()
        ):
            if original and not original.endswith("\n"):
                result += newline
            result += "@AGENTS.md" + newline
    if config:
        result = MARK + version + newline + result
    return result.encode(), manual


def run(root: Path, apply: str | None = None, *, skip_ci: bool = False) -> str:
    """Bind approval to all inputs, including files kept for manual review."""
    files = targets(root)
    if skip_ci:
        del files[root / ".github/workflows/ci.yml"]
        del files[root / ".github/workflows/merge.yml"]
    snapshot = {path: read(root, path) for path in files}
    config = workflow_paths.paths(root)["config"]
    if (
        snapshot[config] is None
        and snapshot[workflow_paths.paths(root)["rules"]] is None
    ):
        message = "no workflow found; use pr-flow init"
        raise workflow_paths.ConflictError(message)
    try:
        workflow_config.load(root)
        return plan(root, files, snapshot, apply)
    except (UnicodeError, workflow_config.ConfigError) as error:
        raise workflow_paths.ConflictError(str(error)) from error


def project_version(config: Path, text: str, version: str) -> str:
    """Refuse ambiguous markers and downgrades."""
    markers = [line for line in text.splitlines() if line.startswith(MARK)]
    previous = "unversioned"
    if markers:
        previous = markers[0].removeprefix(MARK)
        if (
            len(markers) != 1
            or not text.startswith(MARK)
            or not re.fullmatch(r"[0-9]{1,9}(\.[0-9]{1,9}){2}", previous)
            or tuple(map(int, previous.split(".")))
            > tuple(map(int, version.split(".")))
        ):
            message = f"conflicting or newer version in {config}"
            raise workflow_paths.ConflictError(message)
    return previous


def merges_after(ci: bytes | None, *, no_ci: bool) -> bool:
    """Return whether the merge workflow would follow the project's CI: `CI`, on pull requests."""
    if no_ci or ci is None:
        return False
    text = ci.decode("utf-8", errors="replace")
    named = re.search(r"""(?m)^name:[ \t]*["']?CI["']?[ \t]*\r?$""", text)
    triggered = re.search(r"(?m)^(on:.*|[ \t]+-?[ \t]*)\bpull_request\b", text)
    return bool(named and triggered)


BY_HAND = (
    "Not proposed: .github/workflows/merge.yml (no CI named `CI` on pull_request, or no_ci). To have "
    "`merge:auto` PRs merge by themselves, copy the plugin's templates/merge.yml there and list your CI "
    "workflow in its `workflows:`."
)


def write(
    root: Path, changes: dict[Path, bytes], snapshot: dict[Path, bytes | None]
) -> None:
    """Write the approved files, unless one changed since the preview."""
    for path, content in changes.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        if read(root, path) != snapshot[path]:
            message = f"{path} changed during upgrade; restore your checkpoint"
            raise workflow_paths.ConflictError(message)
        with path.open("xb" if snapshot[path] is None else "wb") as stream:
            stream.write(content)


def left_out(source: str, data: bytes | None, *, merging: bool) -> bool:
    """Return whether an absent file stays absent: projects add these themselves."""
    if data is not None:
        return False
    if source == "merge.yml":
        return not merging
    return source in {"ci.yml", "prek.toml", "_typos.toml"}


def plan(
    root: Path,
    files: dict[Path, Path],
    snapshot: dict[Path, bytes | None],
    apply: str | None,
) -> str:
    """Preview all files before writing any, recording completion last."""
    version = json.loads(
        (PLUGIN / ".claude-plugin/plugin.json").read_text(encoding="utf-8")
    )["version"]
    config = workflow_paths.paths(root)["config"]
    previous = project_version(config, (snapshot[config] or b"").decode(), version)
    lines = [f"py-flow {previous} -> {version} ({config.relative_to(root)})"]
    changes = {}
    flag = "" if root / ".github/workflows/ci.yml" in files else " --skip-ci"
    digest = hashlib.sha256(repr((root.as_posix(), flag)).encode())
    note = []
    merging = merges_after(
        snapshot.get(root / ".github/workflows/ci.yml"),
        no_ci=workflow_config.load(root).no_ci,
    )
    for path, source in files.items():
        data = snapshot[path]
        if left_out(source.name, data, merging=merging):
            if source.name == "merge.yml":
                note = [BY_HAND]
            continue
        after, manual = proposal(path, data, source, version)
        name = path.relative_to(root).as_posix()
        digest.update(repr((name, data, after, manual)).encode())
        if manual and previous != version:
            lines.extend(
                [f"Manual comparison only: {name} (keep custom content)", manual]
            )
        if data != after:
            changes[path] = after
            lines.extend(
                [
                    f"Proposed: {name}",
                    compare(name, (data or b"").decode(), after.decode()),
                ]
            )
    token = digest.hexdigest()
    if apply is not None and apply != token:
        message = "preview changed or invalid approval; rerun pr-flow upgrade"
        raise workflow_paths.ConflictError(message)
    if not changes:
        return "\n".join([f"py-flow {version}: already current", *note])
    guidance = (
        "Check placeholders, shared instructions and settings manually.\n"
        "`ship` no longer runs the full suite: CI must run it, slow tests included, plus pyrefly and unref (the "
        "hooks no longer do) and every `[[check.commands]]`, with the `[test] env` set; deselect `local_only` "
        'tests with -m "not local_only". Merges by the merge workflow start no `on: push` workflow.\n'
        f"Verify with pr-flow paths, pr-flow upgrade{flag} and py-check --full. Recover by restoring changed files from your checkpoint and removing newly created files."
    )
    if apply is None:
        return "\n".join(
            [
                *lines,
                *note,
                guidance,
                f"Checkpoint your files first. To approve: pr-flow upgrade{flag} --apply {token}",
            ]
        )
    write(root, changes, snapshot)
    return f"Applied py-flow {version} to {len(changes)} files.\n{guidance}"
