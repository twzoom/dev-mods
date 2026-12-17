# Starter code

A fresh `uv init --package` fails the checks: its generated `main` breaks the ruff rules, and pytest fails without
tests. `<package>` is the folder under `src`.

- Only when the `__init__.py` of `<package>` still holds nothing but the generated `main` that prints a greeting: ask
  the owner, then replace it, keeping the greeting's text:

  ```python
  """The <package> package."""

  import sys


  def main() -> None:
      """Greet."""
      sys.stdout.write("<greeting>\n")
  ```

- Only when the project has no tests: add `tests/__init__.py`, holding `"""Tests."""`, and
  `tests/test_<package>.py`, a smoke test of something the package really defines. For the generated `main`:

  ```python
  """Smoke test of the package."""

  import <package>


  def test_main() -> None:
      assert callable(<package>.main)
  ```

Then, if either was done, run `py-check --full` and report what still fails.
