"""Opt-in private Forgejo rehearsal. Pass a built Rust hub as the only argument."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT)]
import hermetic
if __name__ == "__main__" and (len(sys.argv) != 2 or not Path(sys.argv[1]).is_file() or not __debug__):
    raise SystemExit("Run without -O and supply the Rust executable")

import base64
import hashlib
import json
import os
import secrets
import subprocess
import time
from contextlib import contextmanager
from tempfile import TemporaryDirectory
from urllib.request import Request, urlopen
from uuid import uuid4

from tidetable import access, jsonio, mint

IMAGE = "codeberg.org/forgejo/forgejo:17.0.5"
POOL = "https://pool.example"
PRINCIPAL = hashlib.sha256(json.dumps(["tidepool:" + POOL, "org", "one"],
                                      separators=(",", ":")).encode()).hexdigest()


@contextmanager
def forgejo():
    container = subprocess.check_output([
        "docker", "run", "--pull=never", "-d", "-p", "127.0.0.1::3000",
        "-e", "FORGEJO__security__INSTALL_LOCK=true", "-e", "FORGEJO__database__DB_TYPE=sqlite3",
        "-e", "FORGEJO__server__ROOT_URL=https://forge.example/",
        "-e", "FORGEJO__service__DISABLE_REGISTRATION=true", IMAGE], text=True).strip()
    try:
        port = subprocess.check_output(["docker", "port", container, "3000"], text=True).strip()
        assert port.startswith("127.0.0.1:")
        base = "http://" + port
        for _ in range(30):
            try:
                with urlopen(base + "/api/v1/version", timeout=2):
                    break
            except OSError:
                time.sleep(0.5)
        else:
            raise RuntimeError("Disposable Forgejo did not start")
        password = secrets.token_hex(24) + "A!"
        result = subprocess.run(["docker", "exec", "--user", "git", container, "forgejo",
                                 "admin", "user", "create", "--username", "pilot", "--password",
                                 password, "--email", "pilot@example.org", "--must-change-password=false"],
                                capture_output=True)
        assert result.returncode == 0
        auth = "Basic " + base64.b64encode(("pilot:" + password).encode()).decode()

        def post(path, **data):
            request = Request(base + "/api/v1/" + path, data=json.dumps(data).encode(),
                              headers={"Authorization": auth, "Content-Type": "application/json"})
            with urlopen(request, timeout=10) as response:
                return json.load(response)

        repo = post("user/repos", name="demo", private=True, auto_init=True)
        assert repo["private"]
        post("repos/pilot/demo/issues", title="Private pilot", body="body-marker")
        token = post("users/pilot/tokens", name="fixture",
                     scopes=["read:user", "read:repository", "read:issue"])["sha1"]
        mapping = {"project": "demo", "name": "pilot", "instance": "https://forge.example",
                   "id": str(repo["id"]), "viewers": {PRINCIPAL: {
                       "userId": str(repo["owner"]["id"]), "token": token}}}
        yield base, auth, mapping
    finally:
        subprocess.run(["docker", "rm", "-f", "-v", container], check=True, stdout=subprocess.DEVNULL)


def rehearse(root, rust, forge, auth, mapping):
    from hub import server

    root.mkdir()
    checkout = root / "checkout"
    subprocess.run(["git", "-c", "credential.helper=", "-c", "http.followRedirects=false",
                    "clone", "--quiet", forge + "/pilot/demo.git", str(checkout)], check=True,
                   env=dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_CONFIG_COUNT="1",
                            GIT_CONFIG_KEY_0="http.extraHeader", GIT_CONFIG_VALUE_0="Authorization: " + auth))
    local, hub = checkout / "todo.json", root / "hub.json"
    fixture = jsonio.read_json(ROOT / "examples/simple-project.json")
    a, b = fixture["phases"][0]["tasks"][:2]
    a["status"] = b["status"] = "pending"
    b["prerequisites"] = [a["id"]]
    jsonio.write_json(fixture, local)
    original = local.read_bytes()
    registry = root / "registry.json"
    jsonio.write_json({"projects": [{"slug": "demo", "todo_path": str(hub)}]}, registry)
    config = root / "forge.json"
    jsonio.write_json([mapping], config)
    os.environ.update(TK_BOOTSTRAP_ADMIN=PRINCIPAL, TK_TIDEPOOL_URL=POOL,
                      TK_MULTI_USER="1",
                      TK_DASHBOARD_KEY=secrets.token_hex(32), TIDETABLE_CONFIG_HOME=str(root / "cfg"))
    for change in [dict(action="bootstrap", name="Pilot"),
                   dict(action="grant", target=PRINCIPAL, project="demo", role="Maintainer")]:
        access.change(access.database(registry), PRINCIPAL, change, ["demo"], uuid4().hex)

    token = mint.manage(str(registry), str(root / "tokens.db"), PRINCIPAL,
                        dict(action="issue", slugs=["demo"], scopes=["read"]), uuid4().hex)["token"]

    def cli(*args, denied=False):
        result = subprocess.run(
            [sys.executable, "-B", "-m", "tidetable", *map(str, args)], cwd=checkout, timeout=30,
            capture_output=True, env=dict(os.environ, PYTHONPATH=str(ROOT), TIDETABLE_TOKEN=token))
        if denied:
            assert result.returncode == 1
            return
        assert result.returncode == 0, args
        return json.loads(result.stdout)

    migration = ("migrate", local, hub)
    revision = cli(*migration)["revision"]
    backup = root / "backup"
    assert cli(*migration, "--apply", revision, "--backup", backup)["verified"]
    with server(root, rust) as port:
        url = f"http://127.0.0.1:{port}"
        assert cli("--server", url, "connect", "demo")["source"] == "hub"
        cli("graph", "--cache")
        assert cli("graph", "--offline")["stale"]
        subprocess.run(["node", str(Path(__file__).with_suffix(".mjs"))], check=True, timeout=40,
                       input=json.dumps(dict(forge=forge, hub=url, key=os.environ["TK_DASHBOARD_KEY"],
                                             file=str(config), principal=PRINCIPAL)).encode())
        cli("graph", denied=True)
        cli("graph", "--offline", denied=True)
        assert cli("disconnect")["source"] == "local"
    cli(*migration, "--rollback", backup)
    assert not hub.exists() and local.read_bytes() == original
    print("PASS", root.name, "private clone, seed, connect, offline, disconnect, rollback")


if __name__ == "__main__":
    with forgejo() as fixture, TemporaryDirectory() as temp:
        for rust in (False, True):
            rehearse(Path(temp) / ("rust" if rust else "python"), rust, *fixture)
