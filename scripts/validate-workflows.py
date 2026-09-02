#!/usr/bin/env python3
"""Validate every workflow in this repo and the scripts embedded in it.

A reusable workflow only fails when a consumer dispatches it, so a syntax error
in an embedded `run:` block or `github-script` body is invisible here until it
breaks somebody else's PR. This checks all three languages up front:

  - the workflow file parses as YAML (a raw control character does not)
  - every `run:` block parses as bash
  - every `<<'PY'` heredoc inside a `run:` block parses as Python
  - every `actions/github-script` body parses as JavaScript

Requires: bash, python3, node. Run from the repo root.
"""

from __future__ import annotations

import re
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

WORKFLOWS = Path(".github/workflows")
# A NUL or other C0 control character parses fine as JavaScript but makes the
# surrounding YAML unloadable, which is how this check earned its place.
CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
PY_HEREDOC = re.compile(r"<<'PY'\n(.*?)\n\s*PY(?:\n|$)", re.S)

failures: list[str] = []


def fail(where: str, detail: str) -> None:
    failures.append(f"{where}: {detail}")
    print(f"FAIL {where}: {detail}")


def check_syntax(where: str, source: str, argv: list[str], suffix: str) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=suffix, delete=False) as handle:
        handle.write(source)
        temp = handle.name
    result = subprocess.run([*argv, temp], capture_output=True, text=True)
    if result.returncode != 0:
        fail(where, (result.stderr or result.stdout).strip().splitlines()[0] if (result.stderr or result.stdout).strip() else "syntax error")
    Path(temp).unlink(missing_ok=True)


def check_python(where: str, source: str) -> None:
    try:
        compile(source, where, "exec")
    except SyntaxError as exc:
        fail(where, f"line {exc.lineno}: {exc.msg}")


def main() -> int:
    files = sorted(WORKFLOWS.glob("*.yml")) + sorted(WORKFLOWS.glob("*.yaml"))
    if not files:
        print(f"No workflows found under {WORKFLOWS}", file=sys.stderr)
        return 1

    for path in files:
        raw = path.read_text(encoding="utf-8")
        found = CONTROL_CHARS.search(raw)
        if found:
            fail(str(path), f"control character {found.group(0)!r} at offset {found.start()}")
            continue

        try:
            document = yaml.safe_load(raw)
        except yaml.YAMLError as exc:
            fail(str(path), f"invalid YAML: {exc}")
            continue

        jobs = (document or {}).get("jobs") or {}
        for job_name, job in jobs.items():
            for index, step in enumerate(job.get("steps") or []):
                label = step.get("name") or f"step {index}"
                where = f"{path}:{job_name}:{label}"

                run = step.get("run")
                if isinstance(run, str):
                    check_syntax(f"{where} (bash)", run, ["bash", "-n"], ".sh")
                    for n, block in enumerate(PY_HEREDOC.findall(run)):
                        check_python(f"{where} (python block {n})", block)

                uses = step.get("uses") or ""
                if uses.startswith("actions/github-script"):
                    body = (step.get("with") or {}).get("script")
                    if isinstance(body, str):
                        # github-script runs the body inside an async wrapper, so
                        # top-level await is legal there and must be here too.
                        check_syntax(
                            f"{where} (javascript)",
                            "(async () => {\n" + body + "\n})();\n",
                            ["node", "--check"],
                            ".js",
                        )

        print(f"OK   {path}")

    if failures:
        print(f"\n{len(failures)} failure(s).")
        return 1
    print(f"\nAll {len(files)} workflow(s) valid.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
