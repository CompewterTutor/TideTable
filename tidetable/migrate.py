"""Stopped-hub cutover for the shared Python and Rust storage format."""
from __future__ import annotations

from argparse import Namespace
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import tempfile

from tidetable import cli, jsonio

Bundle = dict[str, bytes | None]


def add_parser(sub) -> None:
    command = sub.add_parser("migrate", help="Compare local and hub files with both writers stopped")
    command.add_argument("source", type=Path, help="Local roadmap path")
    command.add_argument("destination", type=Path, help="Registered hub todo_path on disk")
    action = command.add_mutually_exclusive_group()
    action.add_argument("--apply", metavar="REVISION", help="Seed an empty hub from a reviewed preview")
    action.add_argument("--rollback", type=Path, metavar="BACKUP", help="Undo an unchanged seed")
    command.add_argument("--backup", type=Path, help="New private backup directory for --apply")
    command.add_argument("--keep-hub", action="store_true", help="Back up both sides and retain hub data")
    command.set_defaults(func=run)


def files(path: Path) -> dict[str, Path]:
    # Publish the roadmap last, after both logs are in place.
    return {"events": jsonio.events_path(path), "conflicts": jsonio.conflicts_path(path), "todo": path}


def snapshot(path: Path) -> Bundle:
    result = {}
    for name, target in files(path).items():
        if target.is_symlink():
            raise ValueError(f"Use physical files for migration: {target}")
        try:
            result[name] = target.read_bytes()
        except FileNotFoundError:
            result[name] = None
    return result


def hashes(bundle: Bundle) -> dict:
    return {name: hashlib.sha256(data).hexdigest() if data is not None else None
            for name, data in bundle.items()}


def inspect(bundle: Bundle) -> tuple[dict, dict]:
    doc = {}
    if bundle["todo"] is not None:
        doc = json.loads(bundle["todo"].decode("utf-8"))
        if not cli.HAS_JSONSCHEMA:
            raise ValueError("Install jsonschema before migrating")
        try:
            cli._jsonschema_validate(doc, jsonio.read_json(cli.SCHEMA_PATH))
        except cli.ValidationError as exc:
            raise ValueError(f"Invalid roadmap at {list(exc.path)}: {exc.message}") from None
        errors, _ = cli.semantic_errors(doc)
        if errors:
            raise ValueError("; ".join(errors))
    counts = {}
    for name in ("events", "conflicts"):
        raw = bundle[name] or b""
        if raw and not raw.endswith(b"\n"):
            raise ValueError(f"Incomplete {name} log. Repair it before migration.")
        rows = raw.decode("utf-8").split("\n")[:-1]
        if any(not isinstance(json.loads(row), dict) for row in rows):
            raise ValueError(f"Invalid {name} log")
        counts[name] = len(rows)
    claims = []
    for task in cli.all_tasks(doc):
        claim = cli.claim_summary(task)
        if claim:
            claims.append({"task": task["id"], **claim})
    return doc, {"project": doc.get("project", {}).get("name"), "hashes": hashes(bundle),
                 "claims": claims, **counts}


def differences(left: dict, right: dict) -> dict:
    def nodes(doc: dict) -> dict:
        return {node["id"]: node for node in [*doc.get("phases", []), *cli.all_tasks(doc)]}

    a, b = nodes(left), nodes(right)
    return {
        "only_local": sorted(a.keys() - b.keys()),
        "only_hub": sorted(b.keys() - a.keys()),
        "changed": sorted(k for k in a.keys() & b.keys() if a[k] != b[k]),
        "prerequisites": {k: [a.get(k, {}).get("prerequisites", []),
                              b.get(k, {}).get("prerequisites", [])]
                          for k in sorted(a.keys() | b.keys())
                          if a.get(k, {}).get("prerequisites", []) != b.get(k, {}).get("prerequisites", [])},
    }


def revision(paths: list[Path], local: Bundle, hub: Bundle) -> str:
    data = [list(map(str, paths)), hashes(local), hashes(hub)]
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def plan(paths: list[Path], local: Bundle, hub: Bundle) -> dict:
    if local["todo"] is None:
        raise ValueError("Local roadmap does not exist")
    left, a = inspect(local)
    right, b = inspect(hub)
    blockers = []
    if not left["phases"]:
        blockers.append("No local phases to migrate")
    if right.get("phases") or hub["events"] or hub["conflicts"]:
        blockers.append("Hub already has phases or history")
    if right and right != dict(left, phases=[]):
        blockers.append("Hub content differs from the matching empty project")
    if any(not c["lease_expired"] for c in a["claims"] + b["claims"]):
        blockers.append("Drain active claims first")
    return {"source": str(paths[0]), "destination": str(paths[1]), "local": a, "hub": b,
            "changes": differences(left, right), "seed_blockers": blockers,
            "revision": revision(paths, local, hub)}


def backup(directory: Path, report: dict, local: Bundle, hub: Bundle) -> None:
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    for side, bundle in (("local", local), ("hub", hub)):
        path = directory / side / "roadmap.json"
        path.parent.mkdir()
        for name, target in files(path).items():
            if bundle[name] is not None:
                with target.open("xb") as f:
                    f.write(bundle[name])
                    f.flush()
                    os.fsync(f.fileno())
        if snapshot(path) != bundle:
            raise ValueError("Backup verification failed")
    jsonio.write_json(report, directory / "manifest.json")


def publish(path: Path, data: bytes | None) -> None:
    if data is None:
        path.unlink(missing_ok=True)
        return
    # Preserve original line endings, unknown fields and every history byte.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        except BaseException:
            f.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def install(path: Path, before: Bundle, after: Bundle) -> None:
    for name, target in files(path).items():
        if before[name] != after[name]:
            publish(target, after[name])
    if snapshot(path) != after:
        raise ValueError("Cutover verification failed")


def restore(paths: list[Path], directory: Path) -> dict:
    manifest = jsonio.read_json(directory / "manifest.json")
    local = snapshot(directory / "local" / "roadmap.json")
    hub = snapshot(directory / "hub" / "roadmap.json")
    if (not isinstance(manifest, dict) or manifest.get("action") != "seed"
            or manifest.get("revision") != revision(paths, local, hub)):
        raise ValueError("Backup is invalid or belongs to a different cutover")
    current = snapshot(paths[1])
    if any(current[k] not in (local[k], hub[k]) for k in current):
        raise ValueError("Hub changed since migration. Preserve the new work and reconcile manually.")
    install(paths[1], current, hub)
    return {"action": "restored", "destination": str(paths[1])}


def migrate(args: Namespace) -> dict:
    if args.server or args.token:
        raise ValueError("Migration takes two filesystem paths. Stop writers on both sides first.")
    if (args.apply is None) != (args.backup is None) or (args.keep_hub and not args.apply):
        raise ValueError("Use --apply REVISION with --backup NEW_DIR, optionally --keep-hub")
    paths = [p.parent.resolve() / p.name for p in (args.source, args.destination)]
    targets = [target for path in paths for target in files(path).values()]
    # A lock or its deletion guard must never double as roadmap data. Check
    # before taking either lock, since acquisition may reclaim stale files.
    targets.extend(Path(str(path) + suffix) for path in paths for suffix in (".lock", ".lock.guard"))
    identities = [p.stat() for p in targets if p.exists()]
    if (len(set(targets)) != len(targets) or any(p.is_symlink() for p in targets)
            or len({(s.st_dev, s.st_ino) for s in identities}) != len(identities)):
        raise ValueError("Use separate physical local and hub files")
    if args.backup and any(args.backup.resolve().is_relative_to(p) for p in targets):
        raise ValueError("Keep backups separate from the roadmap files")
    with ExitStack() as stack:
        for path in sorted(paths):
            stack.enter_context(jsonio.FileLock(path))
        if args.rollback:
            return restore(paths, args.rollback)
        local, hub = map(snapshot, paths)
        report = plan(paths, local, hub)
        if args.apply is None:
            return report
        if args.apply != report["revision"]:
            raise ValueError("Stale preview. Compare the roadmaps again.")
        if args.keep_hub:
            if hub["todo"] is None:
                raise ValueError("No hub roadmap to keep")
        elif report["seed_blockers"]:
            raise ValueError("; ".join(report["seed_blockers"]))
        report["action"] = "keep-hub" if args.keep_hub else "seed"
        backup(args.backup, report, local, hub)
        if snapshot(paths[0]) != local or snapshot(paths[1]) != hub:
            raise ValueError("Files changed during backup")
        if not args.keep_hub:
            try:
                install(paths[1], hub, local)
            except (OSError, ValueError):
                restore(paths, args.backup)
                raise
        return {"action": report["action"], "backup": str(args.backup), "verified": True}


def run(args: Namespace) -> int:
    try:
        cli.emit_json(migrate(args))
    except (OSError, ValueError) as exc:
        raise ValueError(f"Migration failed: {exc}") from exc
    return 0
