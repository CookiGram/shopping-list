"""Stage or verify the exact tracked CookiList Pages payload, without rebuilding."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess


ROOT_FILES = {"index.html", "manifest.webmanifest", "sw.js"}
SITE_DIRS = {
    "css": {".css"},
    "js": {".js"},
    "data": {".json"},
    "icons": {".svg", ".png"},
    "assets": {".svg", ".png", ".webp", ".jpg", ".jpeg"},
}
REQUIRED = ROOT_FILES | {
    "css/app.css", "css/tokens.css", "js/app.js",
    "data/cookigram-catalog.json", "icons/icon.svg",
    "icons/icon-192.png", "icons/icon-512.png",
}


def git(*args):
    return subprocess.check_output(["git", *args])


def tracked_payload(sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Invalid content SHA")
    if git("rev-parse", "HEAD").decode().strip() != sha:
        raise ValueError("Checkout does not match qualified SHA")
    payload = {}
    paths = sorted(ROOT_FILES | set(SITE_DIRS))
    entries = git("ls-tree", "-r", "-z", "--full-tree", sha, "--", *paths)
    for record in entries.split(b"\0"):
        if not record:
            continue
        attributes, raw_path = record.split(b"\t", 1)
        mode, kind, oid = attributes.decode("ascii").split()
        path = raw_path.decode("utf-8")
        p = PurePosixPath(path)
        # Reject rather than silently omit anything new inside a public directory.
        if not (
            all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", part) for part in p.parts)
            and not p.is_absolute()
            and (path in ROOT_FILES or (
                len(p.parts) > 1 and p.parts[0] in SITE_DIRS
                and (p.suffix in SITE_DIRS[p.parts[0]] or (
                    len(p.parts) == 3 and p.parts[:2] == ("assets", "licenses")
                    and p.suffix == ".txt"
                ))
            ))
            and mode == "100644" and kind == "blob"
        ):
            raise ValueError(f"Unexpected Pages file: {path}")
        payload[path] = git("cat-file", "blob", oid)
    if not REQUIRED <= set(payload):
        raise ValueError("Missing essential Pages files")
    return payload


def receipt(sha, run_id, attempt, payload):
    if not re.fullmatch(r"[1-9][0-9]*", run_id) or not re.fullmatch(r"[1-9][0-9]*", attempt):
        raise ValueError("Invalid CI identity")
    return {
        "schema": 1,
        "content_sha": sha,
        "qualifying_ci_run_id": run_id,
        "qualifying_ci_run_attempt": attempt,
        "artifact": f"cookilist-pages-{sha}-{attempt}",
        "files": {path: hashlib.sha256(data).hexdigest() for path, data in payload.items()},
    }


def stage(bundle, sha, run_id, attempt):
    payload = tracked_payload(sha)
    expected = receipt(sha, run_id, attempt, payload)
    bundle.mkdir(parents=True, exist_ok=False)
    for path, data in payload.items():
        dest = bundle / "site" / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
    (bundle / "receipt.json").write_text(json.dumps(expected, sort_keys=True) + "\n", encoding="utf-8")


def verify(bundle, sha, run_id, attempt):
    payload = tracked_payload(sha)
    expected = receipt(sha, run_id, attempt, payload)
    if bundle.is_symlink() or set(p.name for p in bundle.iterdir()) != {"site", "receipt.json"}:
        raise ValueError("Unexpected qualification bundle")
    metadata = bundle / "receipt.json"
    site = bundle / "site"
    if metadata.is_symlink() or not metadata.is_file() or site.is_symlink() or not site.is_dir():
        raise ValueError("Invalid bundle structure")
    if metadata.read_text(encoding="utf-8") != json.dumps(expected, sort_keys=True) + "\n":
        raise ValueError("Qualification receipt mismatch")
    found = set()
    for path in site.rglob("*"):
        if path.is_symlink():
            raise ValueError("Symlink in qualification bundle")
        if path.is_dir():
            continue
        relative = path.relative_to(site).as_posix()
        if not path.is_file() or relative not in payload or path.read_bytes() != payload[relative]:
            raise ValueError(f"Unexpected or modified artifact file: {relative}")
        found.add(relative)
    if found != set(payload):
        raise ValueError("Missing artifact files")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["stage", "verify"])
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--attempt", required=True)
    args = parser.parse_args()
    action = stage if args.command == "stage" else verify
    action(args.bundle, args.sha, args.run_id, args.attempt)


if __name__ == "__main__":
    main()
