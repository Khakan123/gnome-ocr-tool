#!/usr/bin/env python3
"""One-time cross-platform setup helper for Chrome's ScreenAI component.

Copies the ScreenAI library + models from Chrome/Chromium/Brave/Edge into
ScreenLens's own data directory and (on Linux) compiles ``_chromium_stubs.so``.
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

from .screen_ai import (
    LIB_NAME,
    candidate_component_bases,
    default_data_dir,
    ensure_chromium_stubs,
    find_c_compiler,
    find_screen_ai_dir,
)


def copy_screen_ai_from_browser(source_dir: Path | None = None) -> Path:
    """Copy the ScreenAI component directory into ScreenLens's data dir."""
    src = find_screen_ai_dir(source_dir)
    dest_root = default_data_dir()
    dest = dest_root / src.name

    if src.resolve() != dest.resolve():
        dest_root.mkdir(parents=True, exist_ok=True)
        shutil.copytree(src, dest, dirs_exist_ok=True)
        print(f"Copied ScreenAI ({src.name}) from {src} -> {dest}")
    else:
        print(f"ScreenAI already installed at {dest}")

    stubs = ensure_chromium_stubs(dest)
    if stubs is not None:
        print(f"Chromium stubs ready at {stubs}")
    return dest


def print_status() -> int:
    """Print diagnostic status for ScreenAI discovery and OS prerequisites."""
    print(f"Platform: {sys.platform}")
    if sys.platform == "linux":
        compiler = find_c_compiler()
        print(f"C compiler: {compiler or 'NOT FOUND (install gcc or clang)'}")
    try:
        found = find_screen_ai_dir()
        print(f"ScreenAI dir: {found}")
        print(f"Library: {found / LIB_NAME}")
        return 0
    except FileNotFoundError:
        print("ScreenAI dir: NOT FOUND")
        print("Checked locations:")
        for base in candidate_component_bases():
            print(f"  - {base}")
        print(
            "\nTo download ScreenAI:\n"
            "  1. Open Google Chrome or Chromium\n"
            "  2. Visit chrome://components\n"
            "  3. Find 'Screen AI' and click 'Check for update'\n"
            "  4. Re-run: python3 -m core.setup_screen_ai"
        )
        return 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Set up Chrome ScreenAI for ScreenLens.")
    parser.add_argument("--source", type=Path, help="Explicit path to a ScreenAI component directory")
    parser.add_argument("--status", action="store_true", help="Only check installation status")
    args = parser.parse_args(argv)

    if args.status:
        return print_status()

    try:
        copy_screen_ai_from_browser(args.source)
        return 0
    except Exception as exc:
        print(f"Setup failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
