"""Offline migration and live verification across hub implementations."""
from __future__ import annotations

import hermetic

import http.client
import io
import json
import os
import threading
import unittest
from contextlib import closing, contextmanager, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from tidetable import cli, jsonio, migrate, serve


class MigrationTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.local = self.root / "checkout.json"
        self.hub = self.root / "hub.json"
        self.backup = self.root / "backup"
        self.doc = jsonio.read_json(Path(__file__).resolve().parents[2] / "examples/simple-project.json")
        jsonio.write_json(self.doc, self.local)
        jsonio.events_path(self.local).write_bytes(b'{"event":"start","task":"1.0.2","owner":"old"}\r\n')
        jsonio.conflicts_path(self.local).write_bytes(b'{"task":"1.0.1","base":0}\n')
        self.registry = self.root / "registry.json"
        jsonio.write_json({"projects": [{"slug": "demo", "todo_path": str(self.hub)}]}, self.registry)

    def command(self, *args, error=None):
        out = io.StringIO()
        with redirect_stdout(out):
            rc = cli.main(["migrate", str(self.local), str(self.hub), *map(str, args)])
        self.assertEqual(rc, int(error is not None), out.getvalue())
        if error:
            self.assertIn(error, out.getvalue())
        else:
            return json.loads(out.getvalue())

    def apply(self, revision, *args, **kwargs):
        return self.command("--apply", revision, "--backup", self.backup, *args, **kwargs)

    def test_lock_names_cannot_be_roadmap_paths(self):
        for suffix in (".lock", ".lock.guard"):
            self.hub = Path(str(self.local) + suffix)
            with patch.object(jsonio, "FileLock", side_effect=AssertionError("lock taken")):
                self.command(error="separate physical")
            self.assertFalse(self.hub.exists())

    def test_preview_and_stale_history(self):
        preview = self.command()
        self.assertFalse(self.hub.exists())
        self.assertFalse(preview["seed_blockers"])
        self.assertTrue(preview["changes"]["prerequisites"])
        self.assertEqual(preview["local"]["events"], 1)
        self.assertEqual(preview["local"]["conflicts"], 1)
        jsonio.events_path(self.local).write_bytes(b'{"event":"different"}\n')
        self.apply(preview["revision"], error="Stale preview")
        self.assertFalse(self.backup.exists())
        orphan = jsonio.events_path(self.hub)
        orphan.write_bytes(b'{"event":"old"}\n')
        self.apply(self.command()["revision"], error="history")
        self.assertFalse(self.hub.exists())
        self.assertTrue(orphan.exists())

    def test_validation_and_claims(self):
        task = self.doc["phases"][0]["tasks"][1]
        cli.claim_task(task, "active", 60)
        jsonio.write_json(self.doc, self.local)
        report = self.command()
        self.assertEqual(report["local"]["claims"][0]["claimed_by"], "active")
        self.apply(report["revision"], error="active claims")
        task["prerequisites"] = ["nonexistent"]
        jsonio.write_json(self.doc, self.local)
        self.command(error="nonexistent")
        jsonio.write_json({}, self.hub)
        task["prerequisites"] = []
        jsonio.write_json(self.doc, self.local)
        self.command(error="Invalid roadmap")
        jsonio.events_path(self.local).write_bytes(b'{"event":')
        self.command(error="Incomplete")

    def test_populated_hub_and_keep_both_backups(self):
        self.doc["phases"][0]["tasks"][1]["prerequisites"] = []
        jsonio.write_json(self.doc, self.hub)
        before = migrate.snapshot(self.hub)
        report = self.command()
        self.assertIn("1.0.2", report["changes"]["prerequisites"])
        self.apply(report["revision"], error="already has")
        self.apply(report["revision"], "--keep-hub")
        for side, path in (("local", self.local), ("hub", self.hub)):
            self.assertEqual(migrate.snapshot(path), migrate.snapshot(self.backup / side / "roadmap.json"))
        self.command("--rollback", self.backup, error="invalid")
        self.assertEqual(migrate.snapshot(self.hub), before)

    def test_failure_restores_original_bytes(self):
        jsonio.write_json(dict(self.doc, phases=[]), self.hub)
        before = migrate.snapshot(self.hub)
        revision = self.command()["revision"]
        publish = migrate.publish

        def fail(path, data):
            if path == self.hub:
                raise OSError("simulated write failure")
            publish(path, data)

        with patch.object(migrate, "publish", side_effect=fail):
            self.apply(revision, error="simulated write failure")
        self.assertEqual(migrate.snapshot(self.hub), before)
        self.assertEqual(migrate.snapshot(self.local), migrate.snapshot(self.backup / "local/roadmap.json"))
        self.apply(revision, error="Migration failed")

    def test_interrupted_install_and_reused_backup(self):
        initial = migrate.snapshot(self.local)
        with patch.object(migrate, "install", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.apply(self.command()["revision"])
        jsonio.events_path(self.hub).write_bytes(initial["events"])
        self.command("--rollback", self.backup)
        self.assertEqual(migrate.snapshot(self.local), initial)
        self.assertFalse(any(migrate.snapshot(self.hub).values()))
        self.apply(self.command()["revision"], error="Migration failed")
        self.assertFalse(self.hub.exists())

    def test_rollback_guards(self):
        self.apply(self.command()["revision"])
        seeded = migrate.snapshot(self.hub)
        self.apply(self.command()["revision"], error="already has")
        history = jsonio.events_path(self.hub)
        history.write_bytes(history.read_bytes() + b'{"event":"new"}\n')
        self.command("--rollback", self.backup, error="changed")
        self.assertIn(b"new", history.read_bytes())
        history.write_bytes(seeded["events"])
        (self.backup / "local/roadmap.json").write_bytes(b"corrupt")
        self.command("--rollback", self.backup, error="invalid")
        self.assertEqual(migrate.snapshot(self.hub), seeded)

    @contextmanager
    def server(self):
        with serve.ThreadingHTTPServer(("127.0.0.1", 0), serve._Handler) as httpd:
            httpd.registry = str(self.registry)
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                yield httpd.server_port
            finally:
                httpd.shutdown()
                thread.join()

    def test_seed_restart_and_rollback(self):
        self.doc["phases"][0]["tasks"][1].update(
            claimed_by="old", lease_expires_at="2000-01-01T00:00:00Z")
        jsonio.write_json(self.doc, self.local)
        before = migrate.snapshot(self.local)
        revision = self.command()["revision"]
        self.assertTrue(self.apply(revision)["verified"])
        self.assertEqual(migrate.snapshot(self.hub), before)
        with patch.dict(os.environ, TK_API_TOKEN="fixture", TK_MULTI_USER="0"), self.server() as port:
            for verb, field, expected in [("base", "base", 1), ("history", "events", [{"event": "start",
                                          "task": "1.0.2", "owner": "old"}]), ("list", "phases", None)]:
                with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as conn:
                    conn.request("GET", "/api/demo/" + verb, headers={"Authorization": "Bearer fixture"})
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, 200)
                        value = json.load(response)[field]
                        if expected is None:
                            self.assertEqual(value[0]["id"], "1.0")
                        else:
                            self.assertEqual(value, expected)
        self.command("--rollback", self.backup)
        self.assertEqual(migrate.snapshot(self.local), before)
        self.assertFalse(any(migrate.snapshot(self.hub).values()))
        self.assertFalse(self.hub.exists())
