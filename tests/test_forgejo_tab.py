"""Forgejo custom template management."""

try:
    from . import hermetic
except ImportError:
    import hermetic

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from integrations.forgejo.tasks_tab import install, render


class TasksTabTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "templates/custom/extra_tabs.tmpl"
        self.origin = "https://dashboard.example"

    def test_mapping_upgrade_and_removal(self):
        data = render(self.origin, ["7=demo", "9=pilot"])
        self.assertIn(b"$.Repository.ID 7", data)
        self.assertIn(b"/p/pilot/graph", data)
        self.assertEqual(install(self.root, data), "Installed")
        self.assertEqual(install(self.root, data), "Unchanged")
        install(self.root, render(self.origin, ["9=pilot"]))
        self.assertNotIn(b"demo", self.path.read_bytes())
        self.assertEqual(install(self.root, None), "Removed")
        self.assertFalse(self.path.exists())
        self.assertEqual(install(self.root, None), "Absent")

    def test_preserve_local_work(self):
        data = render(self.origin, ["7=demo"])
        install(self.root, data)
        for content in (b"custom", data + b"my edits"):
            self.path.write_bytes(content)
            for change in (None, data):
                with self.assertRaises(ValueError):
                    install(self.root, change)
                self.assertEqual(self.path.read_bytes(), content)

    def test_reject_credentials_and_template_injection(self):
        for url in ("http://example.org", "https://a:b@example.org", self.origin + "?token=x"):
            with self.assertRaises(ValueError):
                render(url, ["1=demo"])
        for mappings in ([], ["1=demo", "1=b"], ["1=.."], ["1={{.}}"], ["1=demo/x"], ["0=a"]):
            with self.assertRaises(ValueError):
                render(self.origin, mappings)

    def test_unsupported_version(self):
        result = subprocess.run(
            [sys.executable, "-m", "integrations.forgejo.tasks_tab", "install",
             "--custom", str(self.root), "--dashboard", self.origin,
             "--version", "18.0.0", "--map", "7=demo"],
            cwd=Path(__file__).resolve().parents[1], capture_output=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn(b"17.0.x", result.stderr)
        self.assertFalse(self.path.exists())
