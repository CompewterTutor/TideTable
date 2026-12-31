"""Explicit checkout trust. Git contributes no server, token or project identity."""
from __future__ import annotations

from argparse import Namespace
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

from tidetable import agents, offline, remote
from tidetable.jsonio import FileLock, env_get, write_json


def checkout(start: str | Path | None = None) -> Path | None:
    here = Path(start or ".").resolve()
    for folder in (here, *here.parents):
        if (folder / ".git").exists():
            return folder
    return None


def location(root: Path) -> Path:
    path = agents.user_config_dir() / "connections.json"
    if not path.is_absolute() or path.resolve().is_relative_to(root):
        raise ValueError("Use an absolute TIDETABLE_CONFIG_HOME outside this checkout")
    return path


def key(root: Path) -> str:
    return str(root).lower() if os.name == "nt" else str(root)


def read(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"Cannot read checkout connections at {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("Invalid connections.json")
    return data


def validate(server: str, project: str) -> dict[str, str]:
    if not isinstance(project, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+", project) or project in (".", ".."):
        raise ValueError("Invalid project slug")
    if not isinstance(server, str) or any(c in "\\?#@" or not 32 < ord(c) < 127 for c in server):
        raise ValueError("Invalid hub URL")
    url = urlsplit(server)
    if not url.hostname or url.port == 0 or not (
        server.startswith("https://") or
        (server.startswith("http://") and url.hostname in {"localhost", "127.0.0.1", "::1"})
    ):
        raise ValueError("Use an explicit HTTPS hub URL or loopback HTTP")
    return {"server": server, "project": project}


def binding(root: Path, data: dict) -> dict[str, str] | None:
    if key(root) not in data:
        return None
    item = data[key(root)]
    if not isinstance(item, dict):
        raise ValueError("Invalid checkout connection")
    return validate(item.get("server"), item.get("project"))


def manage(args: Namespace) -> int:
    root = checkout()
    if not root or args.local:
        raise ValueError("Run inside a Git checkout without --local")
    path = location(root)
    if args.command == "connection":
        item = binding(root, read(path))
    else:
        item = None
        if args.command == "connect":
            item = validate((args.server or "").rstrip("/"), args.project)
            old = binding(root, read(path))
            if old and old != item:
                raise ValueError("Disconnect before changing the linked project")
            status, result = remote.request(item["server"], "GET", "/api/" + args.project + "/list",
                                            {}, remote.token(args))
            if status != 200 or not isinstance(result.get("phases"), list):
                raise ValueError(f"Cannot verify hub project (HTTP {status})")
            bearer = remote.token(args)
            if bearer and offline.cache(item["server"], args.project, bearer).exists():
                status, graph = remote.request(item["server"], "GET", "/api/" + args.project + "/graph", {}, bearer)
                if status != 200:
                    raise ValueError("Cannot refresh private graph")
                offline.refresh(item["server"], args.project, bearer, graph)
        else:
            data = read(path)
            try:
                previous = binding(root, data)
            except ValueError:
                previous = None  # Still allow disconnecting a malformed entry.
            if previous:
                offline.clear(previous["server"], previous["project"], remote.token(args))
        try:
            save(path, root, item)
        except OSError as exc:
            raise ValueError(f"Cannot update checkout connections at {path}: {exc}") from exc
    print(json.dumps({"checkout": key(root), "source": "hub" if item else "local", **(item or {})}))
    return 0


def save(path: Path, root: Path, item: dict[str, str] | None) -> None:
    path.parent.mkdir(mode=0o700, exist_ok=True, parents=True)
    with FileLock(path):
        data = read(path)
        if item:
            if binding(root, data) not in (None, item):
                raise ValueError("Connection changed during verification")
            data[key(root)] = item
        else:
            data.pop(key(root), None)
        write_json(data, path)


def apply(args: Namespace) -> None:
    """Resolve a trusted default before file discovery, including runner aliases."""
    verb = getattr(args, "tkrun_command", args.command)
    if verb == "tui":
        forwarded = args.tui_args or []
        if "--local" in forwarded or "--server" in forwarded:
            return
        if args.local:
            args.tui_args = ["--local", *forwarded]
            return
        if args.server:
            args.tui_args = ["--server", args.server, *forwarded]
            return
    if args.local or args.server or verb not in remote.ROUTES.keys() | remote.LOCAL_ONLY | {
            "run", "init", "stop", "kill", "adjudicate", "tui"}:
        return
    root = checkout(getattr(args, "repo", None))
    if not root:
        return
    item = binding(root, read(location(root)))
    if not item:
        return
    inherited = env_get("SERVER").strip().rstrip("/")
    if inherited and inherited != item["server"]:
        raise ValueError("Linked hub differs from TIDETABLE_SERVER. Specify --server and project or --local")
    if verb == "tui":
        options = iter(forwarded)
        for arg in options:
            if arg in ("--owner", "--mode", "--palette"):
                next(options, None)
            elif arg not in ("--", "--read-only", "-h", "--help"):
                raise ValueError("Specify --local or --server for custom TUI targets")
        args.tui_args = ["--server", item["server"], item["project"], *forwarded]
        return
    if args.todo_file is not None and args.todo_file != item["project"]:
        raise ValueError("Linked checkout. Use --local for a file or --server for another project")
    args.server, args.todo_file = item["server"], item["project"]
    print(f"Using hub {args.server} ({args.todo_file})", file=sys.stderr)
