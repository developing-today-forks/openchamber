"""Oracle: Electron's build.files contract, exercised through Nix's real copy commands."""

import json
import os
from pathlib import Path
import re
import runpy
import shlex
import shutil
import subprocess
import tempfile
import textwrap
import unittest


HERE = Path(__file__).resolve().parent
check_desktop_artifacts = runpy.run_path(str(HERE / "check-desktop-artifacts.py"))["check_desktop_artifacts"]
REQUIRED = [
    "dist-bundle/entry.mjs",
    "dist-bundle/main.mjs",
    "dist-bundle/early-startup.mjs",
    "dist-bundle/service.mjs",
    "dist-bundle/agent.mjs",
    "dist-bundle/server-build.json",
    "preload.cjs",
    "browser-panel-preload.cjs",
]


class DesktopArtifactsTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "electron"
        self.source.mkdir()
        self.manifest = self.source / "package.json"
        self.manifest.write_text(json.dumps({
            "type": "module",
            "main": "./dist-bundle/entry.mjs",
            "build": {"files": REQUIRED + ["!**/test/**", "node_modules/**"]},
        }))
        for entry in REQUIRED:
            target = self.source / entry
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text('{"server":"fixture-server-build"}' if entry.endswith(".json") else "// fixture\n")

    def test_complete_artifacts(self):
        self.assertEqual(check_desktop_artifacts(self.manifest, self.source), 9)

    def test_each_missing_artifact_is_rejected(self):
        for entry in REQUIRED:
            with self.subTest(entry=entry):
                target = self.source / entry
                original = target.read_bytes()
                target.unlink()
                with self.assertRaisesRegex(ValueError, re.escape(entry)):
                    check_desktop_artifacts(self.manifest, self.source)
                target.write_bytes(original)

    def test_missing_build_identity_is_rejected(self):
        (self.source / "dist-bundle/server-build.json").write_text('{"server":""}')
        with self.assertRaisesRegex(ValueError, "build identity"):
            check_desktop_artifacts(self.manifest, self.source)

    def test_empty_contract_is_rejected(self):
        self.manifest.write_text('{"build":{"files":["!**/test/**","node_modules/**"]}}')
        with self.assertRaisesRegex(ValueError, "no literal runtime artifacts"):
            check_desktop_artifacts(self.manifest, self.source)

    def test_installed_package_manifest_is_required(self):
        app = self.root / "app"
        shutil.copytree(self.source, app)
        (app / "package.json").unlink()
        with self.assertRaisesRegex(ValueError, "package.json"):
            check_desktop_artifacts(self.manifest, app)

    def test_empty_runtime_file_is_rejected(self):
        (self.source / "dist-bundle/service.mjs").write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "empty.*service.mjs"):
            check_desktop_artifacts(self.manifest, self.source)

    def test_installed_main_entry_must_exist(self):
        app = self.root / "app"
        shutil.copytree(self.source, app)
        manifest = json.loads((app / "package.json").read_text())
        manifest["main"] = "./dist-bundle/absent.mjs"
        (app / "package.json").write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "main entry"):
            check_desktop_artifacts(self.manifest, app)

    def test_nix_copy_installs_declared_runtime_artifacts(self):
        # Execute the production install commands, not a second copy of their logic.
        # The independent oracle is the upstream desktop package's literal file contract.
        manifest = json.loads((HERE.parent / "packages/electron/package.json").read_text())
        declared_files = [entry for entry in manifest["build"]["files"] if not entry.startswith("!")]
        self.assertTrue(declared_files, "the upstream artifact contract must not be empty")
        self.assertTrue(all(not any(char in entry for char in "*?[]{}") for entry in declared_files))
        source = self.root / "upstream-electron"
        source.mkdir()
        source_manifest = source / "package.json"
        source_manifest.write_text(json.dumps(manifest))
        for entry in declared_files:
            target = source / entry
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text('{"server":"fixture-server-build"}' if entry.endswith(".json") else "// fixture\n")
        nix = (HERE / "desktop-darwin.nix").read_text()
        start = nix.index("    mkdir -p $resources/app/dist-bundle\n")
        end = nix.index("    ln -s $libexec/node_modules", start)
        commands = textwrap.dedent(nix[start:end]).replace(
            "${./check-desktop-artifacts.py}", shlex.quote(str(HERE / "check-desktop-artifacts.py"))
        )
        self.assertIn("cp ", commands, "the production copy fixture must not be empty")
        resources = self.root / "Resources"
        subprocess.run(
            ["/bin/sh", "-eu", "-c", commands],
            env={**os.environ, "electronSrc": str(source), "resources": str(resources)},
            check=True,
        )
        self.assertEqual(check_desktop_artifacts(source_manifest, resources / "app"), len(declared_files) + 1)


if __name__ == "__main__":
    unittest.main()
