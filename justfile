set windows-shell := ["powershell.exe", "-NoProfile", "-Command"]

default:
    @just --list

update *args:
    @uv run --no-project --python ">=3.14" setup/update.py {{args}}

bootstrap *args:
    @uv run --no-project --python ">=3.14" setup/bootstrap.py {{args}}
