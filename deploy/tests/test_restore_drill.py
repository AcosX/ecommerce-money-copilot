"""Run restore-drill.sh with real archives and a shell substitute for MariaDB."""

import gzip
import hashlib
import io
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

DRILL = Path(__file__).resolve().parents[1] / "scripts/restore-drill.sh"

RUN_DRILL = r"""
mariadb() {
    case "${!#}" in
        'DROP DATABASE'*) echo drop >> events ;;
        'CREATE DATABASE'*) echo create >> events ;;
        *information_schema.TABLES*) printf 'a\nb\n' ;;
        'SELECT COUNT('*)
            local side=restored
            if [[ ${!#} == *'`live`'* ]]; then side=source; fi
            if [[ ${!#} == *'`a`' && ( $fault == "$side" || $fault == both ) ]]; then
                return 5
            fi
            if [[ $fault == mismatch && $side == source ]]; then echo 2; else echo 1; fi ;;
        *) cat >/dev/null; echo import >> events ;;
    esac
}
. "$0"
"""


class RestoreDrillTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="restore test ")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.backups = self.root / "backup dir"
        self.backups.mkdir()
        self.dump = self.backups / "emc-daily.sql.gz"
        self.uploads = self.backups / "emc-daily.uploads.tar.gz"
        self.sums = self.backups / "emc-daily.sha256"
        self.dump.write_bytes(gzip.compress(b"-- Dump completed\n"))

    def archive(self, payload=b"data"):
        with tarfile.open(self.uploads, "w:gz") as tar:
            directory = tarfile.TarInfo("uploads/")
            directory.type = tarfile.DIRTYPE
            tar.addfile(directory)
            if payload is not None:
                entry = tarfile.TarInfo("uploads/file")
                entry.size = len(payload)
                tar.addfile(entry, io.BytesIO(payload))

    def manifest(self, *paths):
        entries = [
            f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n"
            for path in paths
        ]
        self.sums.write_text("".join(entries))

    def check_drill(self, expected, *, fault="", preflight=False, relative=False):
        dump = self.dump.relative_to(self.root) if relative else self.dump
        result = subprocess.run(
            ["bash", "-c", RUN_DRILL, str(DRILL), str(dump)],
            cwd=self.root,
            capture_output=True,
            text=True,
            timeout=10,
            env={
                "PATH": "/usr/bin:/bin",
                "EMC_BACKUP_DIR": str(self.backups),
                "EMC_DB_NAME": "live",
                "fault": fault,
            },
        )
        self.assertEqual(result.returncode, expected, result.stderr)
        events = self.root / "events"
        if preflight:
            self.assertFalse(events.exists())
        else:
            self.assertEqual(events.read_text().splitlines(), ["drop", "create", "import", "drop"])
        log = self.backups / "restore-drill.log"
        if expected == 1:
            self.assertFalse(log.exists())
            self.assertNotIn("tar-ok", result.stderr)
        else:
            line = log.read_text()
            self.assertIn("result=OK" if expected == 0 else "result=MISMATCH", line)
            return line

    def test_match(self):
        self.archive()
        self.manifest(self.dump, self.uploads)
        self.assertIn("tar-ok files=1", self.check_drill(0))

    def test_mismatch(self):
        self.check_drill(2, fault="mismatch")

    def test_count_error(self):
        for fault in ("source", "restored", "both"):
            with self.subTest(fault=fault):
                self.check_drill(1, fault=fault)
                (self.root / "events").unlink()

    def test_corrupt_archive_with_matching_checksum(self):
        self.uploads.write_bytes(b"not a tar")
        self.manifest(self.dump, self.uploads)
        self.check_drill(1)

    def test_changed_archive(self):
        self.archive()
        self.manifest(self.dump, self.uploads)
        self.archive(b"changed")
        self.check_drill(1, preflight=True)

    def test_missing_declared_archive(self):
        self.archive()
        self.manifest(self.dump, self.uploads)
        self.uploads.unlink()
        self.check_drill(1, preflight=True)

    def test_wrong_dump_checksum(self):
        self.manifest(self.dump)
        self.dump.write_bytes(gzip.compress(b"changed"))
        self.check_drill(1, preflight=True)

    def test_manifest_must_include_dump(self):
        self.archive()
        self.manifest(self.uploads)
        self.check_drill(1, preflight=True)

    def test_empty_upload_directory(self):
        self.archive(None)
        self.manifest(self.dump, self.uploads)
        self.assertIn("tar-ok files=0", self.check_drill(0))

    def test_empty_archive(self):
        with tarfile.open(self.uploads, "w:gz"):
            pass
        self.manifest(self.dump, self.uploads)
        self.assertIn("tar-ok files=0", self.check_drill(0))

    def test_database_only(self):
        self.manifest(self.dump)
        self.assertIn("uploads=none", self.check_drill(0))

    def test_relative_dump_with_manifest(self):
        self.archive()
        self.manifest(self.dump, self.uploads)
        self.assertIn("tar-ok files=1", self.check_drill(0, relative=True))

    def test_without_manifest(self):
        self.assertIn("uploads=none", self.check_drill(0))

    def test_corrupt_archive_without_manifest(self):
        self.uploads.write_bytes(b"bad")
        self.check_drill(1)
