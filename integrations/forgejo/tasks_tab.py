"""Manage Forgejo's custom/extra_tabs.tmpl without replacing local customizations."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit


def render(origin, mappings):
    url = urlsplit(origin)
    if (not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?", origin)
            or not url.hostname or url.port == 0):
        raise ValueError("Expected an HTTPS dashboard origin without a path or credentials")
    seen = set()
    lines = []
    for pair in mappings:
        repo, _, slug = pair.partition("=")
        if (not re.fullmatch("[1-9][0-9]{0,18}", repo) or int(repo) >= 2**63
                or repo in seen or not re.fullmatch("[a-zA-Z0-9_-][a-zA-Z0-9._-]*", slug)):
            raise ValueError("Expected a unique numeric repository ID and project slug")
        seen.add(repo)
        lines.extend([
            "{{if eq $.Repository.ID " + repo + "}}",
            f'<a class="item" href="{origin}/p/{slug}/graph" rel="noreferrer">'
            '{{svg "octicon-checklist"}} Tasks</a>',
            "{{end}}",
        ])
    if not lines:
        raise ValueError("Supply at least one --map ID=slug")
    body = ("\n".join(lines) + "\n").encode()
    return marker(body) + body


def marker(body):
    return b"{{/* TideTable v1 " + hashlib.sha256(body).hexdigest().encode() + b" */}}\n"


def install(custom, content):
    path = custom / "templates" / "custom" / "extra_tabs.tmpl"
    if path.is_symlink() or not path.resolve().is_relative_to(custom.resolve()):
        raise ValueError("Refusing a redirected template")
    if path.exists():
        data = path.read_bytes()
        head, _, body = data.partition(b"\n")
        if head + b"\n" != marker(body):
            raise ValueError("Existing or edited template. Merge manually or use the README link")
        if content is None:
            path.unlink()
            return "Removed"
        if content == data:
            return "Unchanged"
    elif content is None:
        return "Absent"
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temp = Path(out.name)
        out.write(content)
    try:
        temp.chmod(0o644)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)
    return "Installed"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["install", "remove"])
    parser.add_argument("--custom", required=True, type=Path)
    parser.add_argument("--version", help="Installed Forgejo release, e.g. 17.0.5")
    parser.add_argument("--dashboard")
    parser.add_argument("--map", action="append", default=[])
    args = parser.parse_args()
    if not args.custom.is_dir():
        parser.error("Choose an existing Forgejo custom directory")
    content = None
    try:
        if args.action == "install":
            if not re.fullmatch(r"17[.]0[.][0-9]+", args.version or ""):
                parser.error("Only Forgejo 17.0.x is supported. Use the README link instead")
            content = render(args.dashboard or "", args.map)
        print(install(args.custom, content))
    except (OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
