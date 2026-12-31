"""Create a verified online SQLite snapshot without copying live WAL files."""
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile


def checksum(path):
    digest = sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def backup(source, directory, keep=96):
    if keep < 1:
        raise ValueError("Must retain at least one verified backup")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.stat().st_mode & 0o077:
        raise PermissionError("Use a private backup directory")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    destination = directory / ("outline-" + stamp)
    with tempfile.TemporaryDirectory(dir=directory) as scratch:
        path = Path(scratch) / "snapshot.sqlite"
        with closing(sqlite3.connect(source.resolve(strict=True).as_uri() + "?mode=ro", uri=True)) as src, \
                closing(sqlite3.connect(path)) as dest:
            if not src.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes'").fetchone():
                raise ValueError("Not an OpenOutliner database")
            src.backup(dest, pages=256)
            if dest.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                raise ValueError("Snapshot still depends on WAL")
            if dest.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or dest.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("Snapshot integrity check failed")
        # macOS SQLite can leave an unused shared memory index after closing.
        Path(str(path) + "-shm").unlink(missing_ok=True)
        path.chmod(0o600)
        manifest = path.with_suffix(".sha256")
        manifest.write_text(checksum(path) + "  snapshot.sqlite\n")
        manifest.chmod(0o600)
        for item in (manifest, path, Path(scratch)):
            fd = os.open(item, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        Path(scratch).rename(destination)
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    # Never prune manual backups, incomplete copies or unrelated files.
    snapshots = sorted(p for p in directory.iterdir()
                       if re.fullmatch(r"outline-\d{8}T\d{12}Z", p.name) and p.is_dir()
                       and not p.is_symlink() and {f.name for f in p.iterdir()} == {"snapshot.sqlite", "snapshot.sha256"})
    for old in snapshots[:-keep]:
        if old == destination:
            continue
        (old / "snapshot.sha256").unlink()
        (old / "snapshot.sqlite").unlink()
        old.rmdir()
    return destination


if __name__ == "__main__":
    os.umask(0o077)
    print(backup(Path(sys.argv[1]), Path(sys.argv[2])))
