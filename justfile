set windows-shell := ["powershell.exe", "-NoProfile", "-Command"]

default:
    @just --list

[windows]
[positional-arguments]
[extension(".ps1")]
[script("powershell.exe", "-NoProfile", "-File")]
update *args:
    uv run --no-project --python ">=3.14" setup/update.py @args
    exit $LASTEXITCODE

[windows]
[positional-arguments]
[extension(".ps1")]
[script("powershell.exe", "-NoProfile", "-File")]
bootstrap *args:
    uv run --no-project --python ">=3.14" setup/bootstrap.py @args
    exit $LASTEXITCODE

[unix]
[positional-arguments]
update *args:
    @uv run --no-project --python ">=3.14" setup/update.py "$@"

[unix]
[positional-arguments]
bootstrap *args:
    @uv run --no-project --python ">=3.14" setup/bootstrap.py "$@"

[windows]
[positional-arguments]
[extension(".ps1")]
[script("powershell.exe", "-NoProfile", "-File")]
dash *args:
    node dashboard/server/start.ts @args
    exit $LASTEXITCODE

[unix]
[positional-arguments]
dash *args:
    @node dashboard/server/start.ts "$@"
