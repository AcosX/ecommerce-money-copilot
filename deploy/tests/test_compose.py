"""Check the local stack's public model files without starting containers."""

import re
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]


class ComposeTest(unittest.TestCase):
    def test_model_mounts_match_apache(self):
        vhost = (DEPLOY / "apache/money-acosx.conf.template").read_text()
        rules = re.findall(r'<LocationMatch "([^"]+)">\s*Require all granted', vhost)
        model_rule, = [re.compile(rule) for rule in rules if "/tools/" in rule]
        public = [
            path.name for path in (DEPLOY.parent / "tools").iterdir()
            if path.is_file() and model_rule.fullmatch("/tools/" + path.name)
        ]
        self.assertEqual(len(public), 12)

        # Only read the web service's short bind mounts. No Compose runtime needed.
        compose = (DEPLOY / "compose.yaml").read_text()
        web = re.search(r"^  web:\n((?:    .*\n)+)", compose, re.MULTILINE)[1]
        volumes = re.search(r"^    volumes:\n((?:      .*\n)+)", web, re.MULTILINE)[1]
        actual = [
            line.strip().removeprefix("- ") for line in volumes.splitlines()
            if line.lstrip().startswith("- ") and "/tools" in line
        ]
        expected = [f"../tools/{name}:/usr/share/nginx/html/tools/{name}:ro" for name in public]
        self.assertCountEqual(actual, expected)
