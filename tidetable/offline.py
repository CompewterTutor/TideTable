"""Private graph reads and one-way milestone exports. Never a second task writer."""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re

from tidetable import agents
from tidetable.jsonio import FileLock, write_json


def scope(server, slug, token):
    return hashlib.sha256(f"{server}\0{slug}\0{token}".encode()).hexdigest()


def directory():
    return agents.user_config_dir() / "private-graphs"


def private():
    from tidetable.connection import checkout

    folder = directory()
    if not folder.is_absolute() or folder.is_symlink() or checkout(folder):
        raise ValueError("Use private configuration storage outside Git")
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name != "nt" and (folder.stat().st_mode & 0o077 or folder.stat().st_uid != os.getuid()):
        raise ValueError("Graph storage must be owned by you and private (0700)")
    return folder


def cache(server, slug, token):
    return directory() / (scope(server, slug, token) + ".cache")


def clear(server, slug, token):
    path = cache(server, slug, token)
    if token and path.exists():
        private()
        with FileLock(path):
            path.unlink(missing_ok=True)


def denied(server, path, token, status):
    if token and status in (401, 403, 404):
        match = re.fullmatch(r"/api/([A-Za-z0-9_.-]+)/[^?]+(?:[?].*)?", path)
        if match:
            try:
                clear(server, match[1], token)
            except OSError as exc:
                raise ValueError("Cannot clear denied graph cache") from exc


def valid_graph(graph):
    return (isinstance(graph, dict) and type(graph.get("revision")) is int
            and graph["revision"] >= 0 and isinstance(graph.get("phases"), list))


def refresh(server, slug, token, graph, enable=False):
    path = cache(server, slug, token)
    if not valid_graph(graph):
        raise ValueError("Invalid graph response")
    if not enable and (not token or not path.exists()):
        return
    private()
    with FileLock(path):
        if enable or path.exists():
            write_json({"graph": graph, "refreshed_at": datetime.now(timezone.utc).isoformat()}, path)


def export(server, slug, token, graph, name):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):
        raise ValueError("Use a milestone name of letters, digits, dashes or underscores")
    path = private() / (scope(server, slug, token) + "-" + name + ".json")
    if path.is_symlink():
        raise ValueError("Refusing a redirected snapshot")

    def node(item):
        return {k: item[k] for k in ("id", "title", "prerequisites")}

    # Strip live readiness, lease details and any future fields by default.
    phases = [{**node(p), "tasks": [
        {**node(t), "status": "pending" if t["status"] == "in_progress" else t["status"]}
        for t in p["tasks"]]} for p in graph["phases"]]
    report = {"milestone": name, "project": slug, "visibility": "private", "phases": phases}

    def document(data):
        digest = hashlib.sha256(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        return {"sha256": digest, "snapshot": data}

    with FileLock(path):
        if path.exists():
            try:
                old = json.loads(path.read_bytes())
                data = old["snapshot"]
                expected = document(data)
                exact = json.dumps(expected, ensure_ascii=False, indent=2) + "\n"
                if old != expected or path.read_text(encoding="utf8") != exact:
                    raise ValueError
                previous = data["revision"]
            except (ValueError, KeyError, TypeError) as exc:
                raise ValueError("Edited snapshot. Preserve it and use a new milestone name") from exc
            if data == {**report, "revision": previous}:
                return {"path": str(path), "changed": False, "revision": previous}
            if graph["revision"] < previous:
                raise ValueError("Older hub revision. Use a new milestone name after rollback")
        write_json(document({**report, "revision": graph["revision"]}), path)
    return {"path": str(path), "changed": True, "revision": graph["revision"]}


def run(args):
    from tidetable import connection, remote

    server, slug, token = remote.server_url(args), args.todo_file, remote.token(args)
    if args.local or not server or not token:
        raise ValueError("Private graphs require a hub project and a personal bearer token")
    connection.validate(server, slug)
    if (args.snapshot is not None) != bool(args.visibility):
        raise ValueError("Use --snapshot NAME with --visibility private")
    path = cache(server, slug, token)
    try:
        if args.logout:
            clear(server, slug, token)
            result = {"cache_cleared": True}
        elif args.offline:
            private()
            if path.is_symlink() or not path.is_file():
                raise ValueError("No offline graph. Run graph --cache online first")
            data = json.loads(path.read_bytes())
            if not valid_graph(data["graph"]) or not isinstance(data["refreshed_at"], str):
                raise ValueError("Invalid offline graph. Refresh it online")
            result = {**data["graph"], "stale": True, "refreshed_at": data["refreshed_at"]}
        else:
            status, graph = remote.request(server, "GET", f"/api/{slug}/graph", {}, token)
            if status != 200:
                raise ValueError(f"Cannot read graph (HTTP {status})")
            refresh(server, slug, token, graph, args.cache)
            result = export(server, slug, token, graph, args.snapshot) if args.snapshot is not None else graph
    except (OSError, TypeError, KeyError) as exc:
        raise ValueError("Cannot access private graph or invalid response") from exc
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0
