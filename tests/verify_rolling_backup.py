"""Run with python3 tests/verify_rolling_backup.py."""
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
from rolling_backup import backup, checksum


class BackupTest(unittest.TestCase):
    def test_wal_retention_and_failed_verification(self):
        with TemporaryDirectory() as root:
            source = Path(root) / "live.sqlite"
            copies = Path(root) / "copies"
            with closing(sqlite3.connect(source)) as live:
                live.executescript("PRAGMA journal_mode=WAL; CREATE TABLE nodes(id INTEGER PRIMARY KEY, parent REFERENCES nodes(id));")
                first = backup(source, copies, keep=2)
                manual = copies / "manual.sqlite"
                manual.write_text("untouched")
                live.execute("INSERT INTO nodes VALUES (1,NULL)")
                live.commit()
                second = backup(source, copies, keep=2)
                third = backup(source, copies, keep=2)
                self.assertFalse(first.exists())
                for version in (second, third):
                    image = version / "snapshot.sqlite"
                    self.assertEqual(image.stat().st_mode & 0o777, 0o600)
                    self.assertEqual(checksum(image), (version / "snapshot.sha256").read_text().split()[0])
                    with closing(sqlite3.connect(image)) as copy:
                        self.assertEqual(copy.execute("SELECT * FROM nodes").fetchall(), [(1, None)])
                live.execute("INSERT INTO nodes VALUES (2,99)")
                live.commit()
                with self.assertRaises(ValueError):
                    backup(source, copies, keep=2)
                self.assertEqual(set(copies.iterdir()), {second, third, manual})
                self.assertEqual(manual.read_text(), "untouched")


if __name__ == "__main__":
    unittest.main()
