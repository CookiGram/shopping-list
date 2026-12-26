"""Offline P0 tests for the actual Pages gates and immutable artifact CLI."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/pages_artifact.py"
PAGES = yaml.load((ROOT / ".github/workflows/pages.yml").read_text(), Loader=yaml.BaseLoader)
CI = yaml.load((ROOT / ".github/workflows/ci.yml").read_text(), Loader=yaml.BaseLoader)


class PagesArtifactTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.bundle = self.root / "bundle"
        self.files = {
            "index.html": b"<html>fixture</html>", "manifest.webmanifest": b"{}",
            "sw.js": b"// worker", "css/app.css": b"body {}", "css/tokens.css": b"",
            "js/app.js": b"// app", "data/cookigram-catalog.json": b"{}",
            "icons/icon.svg": b"<svg/>", "icons/icon-192.png": b"192",
            "icons/icon-512.png": b"512", "assets/icons/fruit.svg": b"<svg/>",
            "assets/licenses/LICENSE.txt": b"License",
            "docs/private.txt": b"excluded", "tests/local.js": b"excluded",
            ".github/workflows/internal.yml": b"excluded",
        }
        for path, data in self.files.items():
            dest = self.repo / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
        self.git("init", "-q")
        self.commit()
        self.sha = self.git("rev-parse", "HEAD").stdout.strip()

    def git(self, *args):
        return subprocess.run(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *args],
            cwd=self.repo, capture_output=True, text=True, check=True,
        )

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "Synthetic fixture")

    def cli(self, command, **overrides):
        opts = {"sha": self.sha, "run-id": "123", "attempt": "2", "bundle": str(self.bundle)}
        opts.update(overrides)
        args = [sys.executable, "-B", str(SCRIPT), command]
        for k, v in opts.items():
            args.extend(["--" + k, v])
        return subprocess.run(args, cwd=self.repo, capture_output=True, text=True, timeout=30)

    def test_exact_tracked_artifact(self):
        # Even dirty working copy and untracked files cannot enter the payload.
        (self.repo / "index.html").write_text("dirty")
        (self.repo / "js/untracked.js").write_text("not tracked")
        result = self.cli("stage")
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.cli("verify")
        self.assertEqual(result.returncode, 0, result.stderr)
        for path, data in self.files.items():
            if path.startswith(("docs/", "tests/", ".github/")):
                self.assertFalse((self.bundle / "site" / path).exists())
            else:
                self.assertEqual((self.bundle / "site" / path).read_bytes(), data)
        self.assertFalse((self.bundle / "site/js/untracked.js").exists())
        self.assertEqual(json.loads((self.bundle / "receipt.json").read_text())["artifact"],
                         f"cookilist-pages-{self.sha}-2")

    def test_receipt_identity_rejects_mismatch(self):
        self.assertEqual(self.cli("stage").returncode, 0)
        for change in ({"sha": "a" * 40}, {"run-id": "124"}, {"attempt": "1"}, {"run-id": "0"}):
            with self.subTest(change=change):
                self.assertNotEqual(self.cli("verify", **change).returncode, 0)

    def test_artifact_tampering(self):
        for kind in ("missing", "extra", "modified", "symlink", "receipt", "extra-root"):
            with self.subTest(kind=kind):
                if self.bundle.exists():
                    shutil.rmtree(self.bundle)
                self.assertEqual(self.cli("stage").returncode, 0)
                site = self.bundle / "site"
                if kind == "missing":
                    (site / "js/app.js").unlink()
                elif kind == "extra":
                    (site / "js/extra.js").write_text("external")
                elif kind == "modified":
                    (site / "index.html").write_text("modified")
                elif kind == "symlink":
                    (site / "index.html").unlink()
                    (site / "index.html").symlink_to(self.repo / "index.html")
                elif kind == "receipt":
                    receipt = self.bundle / "receipt.json"
                    receipt.write_text(receipt.read_text() + "\n")
                else:
                    (self.bundle / "unexpected.json").write_text("{}")
                self.assertNotEqual(self.cli("verify").returncode, 0)

    def test_unexpected_tracked_entry_fails_closed(self):
        for path, kind in (("data/private.txt", "file"), ("assets/private.txt", "file"),
                           ("js/.hidden.js", "file"), ("js/link.js", "symlink")):
            with self.subTest(path=path):
                dest = self.repo / path
                if kind == "symlink":
                    dest.symlink_to(self.repo / "js/app.js")
                else:
                    dest.write_text("fixture")
                self.commit()
                self.sha = self.git("rev-parse", "HEAD").stdout.strip()
                self.assertNotEqual(self.cli("stage").returncode, 0)
                self.assertFalse(self.bundle.exists())
                dest.unlink()
                self.commit()


class PagesRunGateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        gh = self.root / "gh"
        gh.write_text("""#!/usr/bin/env python3
import os, sys
assert sys.argv[1] == "api"
p = sys.argv[2]
if p == "repos/CookiGram/shopping-list/commits/main":
    print(os.environ["GH_MAIN"])
elif p == "repos/CookiGram/shopping-list/actions/runs/123":
    print(os.environ["GH_RUN"])
else:
    raise RuntimeError("unexpected external action")
""")
        gh.chmod(0o700)
        self.sha = "a" * 40
        self.run = {
            "id": 123, "path": ".github/workflows/ci.yml", "head_branch": "main",
            "head_sha": self.sha, "status": "completed", "conclusion": "success",
            "event": "push", "run_attempt": 2,
        }
        self.env = {
            **os.environ, "PATH": f"{self.root}:{os.environ['PATH']}",
            "GITHUB_REPOSITORY": "CookiGram/shopping-list",
            "GITHUB_OUTPUT": str(self.root / "output"),
            "RUNNER_TEMP": str(self.root), "CONTENT_SHA": self.sha, "CI_RUN_ID": "123",
            "EXPECTED_CI_EVENT": "push", "EXPECTED_CI_ATTEMPT": "2",
            "GH_MAIN": self.sha, "GH_RUN": json.dumps(self.run),
        }

    def bash(self, script, env):
        return subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True, timeout=15)

    def test_actual_run_gate(self):
        script = PAGES["jobs"]["build"]["steps"][0]["run"]
        good = self.bash(script, self.env)
        self.assertEqual(good.returncode, 0, good.stderr)
        self.assertEqual((self.root / "output").read_text(), f"content_sha={self.sha}\nattempt=2\n")
        for changed in (
            {"id": 999}, {"head_sha": "b" * 40}, {"head_branch": "dev"},
            {"path": ".github/workflows/other.yml"}, {"status": "queued"},
            {"conclusion": "failure"}, {"event": "pull_request"}, {"event": "workflow_dispatch"},
            {"run_attempt": 0}, {"run_attempt": 3},
        ):
            with self.subTest(change=changed):
                (self.root / "output").unlink(missing_ok=True)
                bad = self.bash(script, {**self.env, "GH_RUN": json.dumps({**self.run, **changed})})
                self.assertNotEqual(bad.returncode, 0)
                self.assertFalse((self.root / "output").exists())
        for changed in ({"GH_MAIN": "b" * 40}, {"CONTENT_SHA": "main"}, {"CI_RUN_ID": "0"}, {"GH_RUN": "{}"}):
            with self.subTest(change=changed):
                self.assertNotEqual(self.bash(script, {**self.env, **changed}).returncode, 0)
        # Manual dispatch may identify a qualifying push or dispatch, still exact main/run.
        for event in ("push", "workflow_dispatch"):
            manual = {**self.env, "EXPECTED_CI_EVENT": "", "EXPECTED_CI_ATTEMPT": "",
                      "GH_RUN": json.dumps({**self.run, "event": event})}
            self.assertEqual(self.bash(script, manual).returncode, 0)

    def test_deploy_rejects_stale_main(self):
        script = PAGES["jobs"]["deploy"]["steps"][0]["run"]
        self.assertEqual(self.bash(script, self.env).returncode, 0)
        self.assertNotEqual(self.bash(script, {**self.env, "GH_MAIN": "b" * 40}).returncode, 0)

    def test_topology_exact_artifact_not_rebuild(self):
        self.assertEqual(set(PAGES["on"]), {"workflow_run", "workflow_dispatch"})
        self.assertEqual(set(PAGES["on"]["workflow_dispatch"]["inputs"]), {"content_sha", "ci_run_id"})
        self.assertEqual(PAGES["on"]["workflow_run"]["workflows"], ["CI"])
        self.assertEqual(PAGES["on"]["workflow_run"]["branches"], ["main"])
        steps = PAGES["jobs"]["build"]["steps"]
        self.assertEqual(steps[0]["id"], "qualification")
        self.assertEqual(steps[1]["with"]["ref"], "${{ env.CONTENT_SHA }}")
        self.assertEqual(steps[2]["with"]["run-id"], "${{ env.CI_RUN_ID }}")
        self.assertEqual(steps[2]["with"]["name"],
                         "cookilist-pages-${{ env.CONTENT_SHA }}-${{ steps.qualification.outputs.attempt }}")
        self.assertIn("pages_artifact.py verify", steps[3]["run"])
        self.assertEqual(steps[-1]["with"]["path"], "${{ runner.temp }}/cookilist-qualified/site")
        self.assertEqual(PAGES["jobs"]["deploy"]["needs"], "build")
        ci = CI["jobs"]["test"]["steps"]
        self.assertIn("Test service-worker catalog refresh and offline isolation", ci[-3]["name"])
        self.assertIn("pages_artifact.py stage", ci[-2]["run"])
        self.assertEqual(ci[-1]["with"]["name"], "cookilist-pages-${{ github.sha }}-${{ github.run_attempt }}")
        self.assertIn("refs/heads/main", ci[-1]["if"])


if __name__ == "__main__":
    unittest.main()
