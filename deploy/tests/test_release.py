"""Exercise the real release switch paths without root, a service manager or network."""

import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"

# A healthy old process can still answer after a failed restart. The probe
# deliberately succeeds unless testing a probe failure itself.
SETUP = r"""
set -Eeuo pipefail
EMC_BASE=$PWD
. "$1/lib.sh"
shift
systemctl() {
    local operation=$1 unit=${!#} target
    if [[ $unit != "$EMC_SERVICE" ]]; then
        case $operation in is-active|is-enabled) return 3 ;; esac
        return 0
    fi
    target=$(readlink current)
    echo "$target $operation" >> calls
    if [[ $target == releases/new && $operation == "$fault" ]]; then
        return 1
    fi
    return 0
}
emc_wait_url() {
    local target
    target=$(readlink current)
    echo "$target probe" >> calls
    [[ $fault != both && ( $fault != probe || $target != releases/new ) ]]
}
journalctl() { :; }
"""


class ReleaseTest(unittest.TestCase):
    def switch(self, action, fault="", *, static=False, first=False):
        with tempfile.TemporaryDirectory(prefix="release test ") as directory:
            root = Path(directory)
            for name in ("old", "new", "prior"):
                release = root / "releases" / name
                release.mkdir(parents=True)
                (release / ".release").write_text(f"commit={name}\n")
                if name != "new" or not static:
                    (release / "backend").mkdir()
                    (release / "backend/pyproject.toml").touch()
            if not first:
                (root / "current").symlink_to("releases/old")
                previous = "releases/new" if action == "rollback" else "releases/prior"
                (root / "previous").symlink_to(previous)

            # Start at the host-independent phase, with prebuilt releases and
            # no host lock. Use the scripts' own activation and history logic.
            script = (SCRIPTS / f"{action}.sh").read_text()
            if action == "deploy":
                body = 'TAG=new COMMIT=new REL_DIR="$PWD/releases"\n'
                body += script[script.index("# ---- 4. switch + health ----"):]
            else:
                body = script[script.index("\n", script.index("flock -n 9")):]
            result = subprocess.run(
                ["bash", "-c", SETUP + body, action, str(SCRIPTS)],
                cwd=root,
                env={"PATH": "/usr/bin:/bin", "fault": fault},
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(result.returncode, int(bool(fault)), result.stderr)
            records = (root / "deploy-history.log").read_text().splitlines()
            self.assertEqual(len(records), 1)
            _, command, tag, commit, status = records[0].split("\t")
            self.assertEqual((command, tag, commit), (action, "new", "new"))
            calls = (root / "calls").read_text().splitlines()
            current = (root / "current").readlink()
            if first:
                self.assertFalse((root / "previous").is_symlink())
            else:
                expected = previous if fault else "releases/old"
                self.assertEqual((root / "previous").readlink(), Path(expected))
            expected = "releases/old" if fault and not first else "releases/new"
            self.assertEqual(current, Path(expected))
            return status, calls

    def test_api_failure_restores_previous_service(self):
        for action in ("deploy", "rollback"):
            for fault in ("enable", "restart", "stop", "disable"):
                with self.subTest(action=action, fault=fault):
                    status, calls = self.switch(action, fault, static=fault in ("stop", "disable"))
                    expected = "failed" if action == "rollback" else "failed-rolled-back-to-old"
                    self.assertEqual(status, expected)
                    self.assertIn(f"releases/new {fault}", calls)
                    self.assertNotIn("releases/new probe", calls)
                    self.assertIn("releases/old restart", calls)
                    self.assertIn("releases/old probe", calls)

    def test_probe_failure(self):
        self.assertEqual(self.switch("deploy", "probe")[0], "failed-rolled-back-to-old")
        self.assertEqual(self.switch("rollback", "probe")[0], "failed")
        self.assertEqual(self.switch("deploy", "both")[0], "failed-rollback-unhealthy")

    def test_first_deploy_failure(self):
        self.assertEqual(self.switch("deploy", "restart", first=True)[0], "failed-no-previous")

    def test_success(self):
        for action in ("deploy", "rollback"):
            for static in (False, True):
                with self.subTest(action=action, static=static):
                    status, calls = self.switch(action, static=static)
                    self.assertEqual(status, "ok")
                    self.assertIn("releases/new " + ("disable" if static else "restart"), calls)
                    self.assertIn("releases/new probe", calls)
