#!/usr/bin/env python3
"""Check the custom Nix app against Electron's declared runtime artifacts."""

import json
from pathlib import Path
import sys


def check_desktop_artifacts(manifest_path, app_directory):
    manifest = json.loads(Path(manifest_path).read_text())
    required = [
        entry
        for entry in manifest["build"]["files"]
        if not entry.startswith("!") and not any(char in entry for char in "*?[]{}")
    ]
    if not required:
        raise ValueError("Electron declares no literal runtime artifacts")
    # electron-builder includes package.json implicitly, outside build.files.
    required = list(dict.fromkeys(["package.json", *required]))
    app = Path(app_directory)
    for entry in required:
        try:
            with (app / entry).open("rb") as artifact:
                if not artifact.read(1):
                    raise ValueError(f"empty desktop runtime artifact: {entry}")
        except OSError as error:
            raise ValueError(f"missing or unreadable desktop runtime artifact: {entry}") from error
    packaged_manifest = json.loads((app / "package.json").read_text())
    main_entry = packaged_manifest.get("main") if isinstance(packaged_manifest, dict) else None
    if not isinstance(main_entry, str) or not main_entry or not (app / main_entry).is_file():
        raise ValueError("desktop package.json has no existing main entry")
    build = json.loads((app / "dist-bundle/server-build.json").read_text())
    if not isinstance(build.get("server"), str) or not build["server"].strip():
        raise ValueError("desktop server-build.json has no server build identity")
    return len(required)


def main():
    if len(sys.argv) != 3:
        print("usage: check-desktop-artifacts.py PACKAGE_JSON APP_DIRECTORY", file=sys.stderr)
        return 2
    try:
        count = check_desktop_artifacts(sys.argv[1], sys.argv[2])
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"desktop runtime artifacts: {error}", file=sys.stderr)
        return 1
    print(f"desktop runtime artifacts: {count} required files and server build identity verified")
    return 0


if __name__ == "__main__":
    sys.exit(main())
