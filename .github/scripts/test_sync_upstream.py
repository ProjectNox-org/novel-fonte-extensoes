#!/usr/bin/env python3
"""
test_sync_upstream.py - Unit & real temporary git repository integration tests
for Project Nox LNReader sync, consistency, and pulse guard scripts.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import lnreader_units as lu  # noqa: E402
import pulse_guard as pg  # noqa: E402

SYNC_SCRIPT = SCRIPT_DIR / "sync-upstream.py"
CONSISTENCY_SCRIPT = SCRIPT_DIR / "check-consistency.py"


def git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


def commit_all(cwd: Path, message: str) -> str:
    git(cwd, "add", "-A")
    git(cwd, "commit", "-m", message)
    return git(cwd, "rev-parse", "HEAD")


class LnReaderUnitsTests(unittest.TestCase):
    def test_semver_comparison_and_downgrade_detection(self) -> None:
        self.assertLess(lu.SemVer.parse("1.2.3-rc.1"), lu.SemVer.parse("1.2.3"))
        self.assertLess(lu.SemVer.parse("1.9.9"), lu.SemVer.parse("2.0.0"))
        downgrades = lu.find_version_downgrades(
            {"alpha": "1.5.0", "beta": "2.0.0"},
            {"alpha": "1.4.9", "beta": "2.1.0"},
        )
        self.assertEqual(downgrades, [("alpha", "1.5.0", "1.4.9")])

    def test_unit_mapping_ignores_generated_multisrc(self) -> None:
        self.assertEqual(
            lu.unit_id_for_path("plugins/portuguese/animecenterbr.ts"),
            "plugins/portuguese/animecenterbr",
        )
        self.assertEqual(
            lu.unit_id_for_path("plugins/portuguese/animecenterbr.broken.ts"),
            "plugins/portuguese/animecenterbr",
        )
        self.assertIsNone(
            lu.unit_id_for_path("plugins/portuguese/CentralNovel[lightnovelwp].ts")
        )
        self.assertEqual(
            lu.unit_id_for_path("plugins/multisrc/madara/sources.json"),
            "plugins/multisrc/madara",
        )

    def test_multisrc_version_extraction(self) -> None:
        versions = lu.extract_unit_versions(
            "plugins/multisrc/madara",
            {
                "plugins/multisrc/madara/template.ts": "this.version = `2.4.${1 + versionIncrements}`;",
                "plugins/multisrc/madara/sources.json": json.dumps(
                    [{"id": "site_a"}, {"id": "site_b", "options": {"versionIncrements": 3}}]
                ),
            },
        )
        self.assertEqual(versions, {"site_a": "2.4.1", "site_b": "2.4.4"})


class PulseGuardTests(unittest.TestCase):
    def test_watchdog_skips_when_other_run_active(self) -> None:
        fake_runs = pg.ActiveRunsResult(status="OK", runs=[12345], attempts=1)
        ns = mock.MagicMock(
            workflow="sync_upstream.yml",
            repo="ProjectNox-org/novel-fonte-extensoes",
            event_name="schedule",
            trigger_source="watchdog",
            no_backoff=True,
            defer_transient=True,
        )
        with (
            mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": "schedule", "GITHUB_RUN_ID": "999"}, clear=False),
            mock.patch.object(pg, "get_active_runs", return_value=fake_runs),
        ):
            rc = pg.cmd_watchdog_check(ns)
        self.assertEqual(rc, 0)

    def test_pulse_only_on_changes_skips_idle(self) -> None:
        ns = mock.MagicMock(
            workflow="sync_upstream.yml",
            ref="main",
            repo="ProjectNox-org/novel-fonte-extensoes",
            event_name="schedule",
            trigger_source="watchdog",
            sleep_seconds=0,
            only_on_changes=True,
            no_backoff=True,
            defer_transient=True,
        )
        with (
            mock.patch.dict(os.environ, {"HAS_CHANGES": "false", "SHOULD_PULSE": "false"}, clear=False),
            mock.patch.object(pg, "get_active_runs") as mocked_runs,
        ):
            rc = pg.cmd_pulse_dispatch(ns)
        self.assertEqual(rc, 0)
        mocked_runs.assert_not_called()

    def test_watchdog_fails_closed_on_unknown_or_auth_error(self) -> None:
        fake_err = pg.ActiveRunsResult(
            status="FAILED",
            runs=[],
            attempts=1,
            error="failed to determine base repo: not a git repository",
            error_type="UNKNOWN",
        )
        ns = mock.MagicMock(
            workflow="sync_upstream.yml",
            repo=None,
            event_name="schedule",
            trigger_source="watchdog",
            no_backoff=True,
            defer_transient=True,
        )
        with (
            mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": "schedule", "GITHUB_RUN_ID": "999", "GITHUB_REPOSITORY": "ProjectNox-org/novel-fonte-extensoes"}, clear=False),
            mock.patch.object(pg, "get_active_runs", return_value=fake_err) as mocked_runs,
        ):
            rc = pg.cmd_watchdog_check(ns)
        self.assertEqual(rc, 1)
        mocked_runs.assert_called_once_with(
            "sync_upstream.yml",
            "999",
            repo="ProjectNox-org/novel-fonte-extensoes",
            allow_jitter=False,
        )

    def test_pulse_dispatch_uses_explicit_repo_and_fails_on_auth_error(self) -> None:
        fake_ok = pg.ActiveRunsResult(status="OK", runs=[], attempts=1)
        ns = mock.MagicMock(
            workflow="sync_upstream.yml",
            ref="main",
            repo="ProjectNox-org/novel-fonte-extensoes",
            event_name="workflow_dispatch",
            trigger_source="heartbeat",
            sleep_seconds=0,
            idle_sleep_seconds=None,
            only_on_changes=False,
            no_backoff=True,
            defer_transient=True,
        )
        auth_fail = subprocess.CompletedProcess(
            args=["gh"],
            returncode=1,
            stdout="",
            stderr="HTTP 401: Bad credentials",
        )
        with (
            mock.patch.dict(os.environ, {"HAS_CHANGES": "false", "SHOULD_PULSE": "false"}, clear=False),
            mock.patch.object(pg, "get_active_runs", return_value=fake_ok),
            mock.patch.object(pg.subprocess, "run", return_value=auth_fail) as mocked_sub,
        ):
            rc = pg.cmd_pulse_dispatch(ns)
        self.assertEqual(rc, 1)
        called_cmd = mocked_sub.call_args[0][0]
        self.assertIn("-R", called_cmd)
        self.assertIn("ProjectNox-org/novel-fonte-extensoes", called_cmd)


class SyncUpstreamIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="nox-sync-test-")
        self.root = Path(self.tmp.name)
        self.upstream_repo = self.root / "upstream"
        self.local_repo = self.root / "local"
        self.upstream_repo.mkdir()

        git(self.upstream_repo, "init", "-b", "master")
        git(self.upstream_repo, "config", "user.name", "Upstream Bot")
        git(self.upstream_repo, "config", "user.email", "upstream@example.com")

        # Seed initial plugins at shared base commit
        (self.upstream_repo / "plugins" / "english").mkdir(parents=True)
        (self.upstream_repo / "plugins" / "portuguese").mkdir(parents=True)
        (self.upstream_repo / "public" / "static" / "src" / "en" / "clean").mkdir(parents=True)
        (self.upstream_repo / "public" / "static" / "src" / "en" / "clean" / "icon.png").write_bytes(b"PNG0")
        (self.upstream_repo / "README.md").write_text("Upstream README\n", encoding="utf-8")

        (self.upstream_repo / "plugins" / "english" / "clean.ts").write_text(
            "class Clean {\n  id = 'clean';\n  version = '1.0.0';\n  icon = 'src/en/clean/icon.png';\n  site = 'https://clean.example';\n}\n",
            encoding="utf-8",
        )
        (self.upstream_repo / "plugins" / "english" / "mergeable.ts").write_text(
            "\n".join(
                [
                    "class Mergeable {",
                    "  id = 'mergeable';",
                    "  version = '1.0.0';",
                    "  lang = 'English';",
                    "  site = 'https://merge.example';",
                    "",
                    "  helper() {",
                    "    return 1;",
                    "  }",
                    "",
                    "  normalize() {",
                    "    return 'base';",
                    "  }",
                    "",
                    "  footer() {",
                    "    return 'ok';",
                    "  }",
                    "}",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        (self.upstream_repo / "plugins" / "portuguese" / "conflicted.ts").write_text(
            "class Conflicted {\n  id = 'conflicted';\n  version = '1.2.0';\n  site = 'https://old.example';\n}\n",
            encoding="utf-8",
        )
        (self.upstream_repo / "plugins" / "english" / "downgraded.ts").write_text(
            "class Downgraded {\n  id = 'downgraded';\n  version = '2.0.0';\n}\n",
            encoding="utf-8",
        )
        (self.upstream_repo / "plugins" / "english" / "obsolete.ts").write_text(
            "class Obsolete {\n  id = 'obsolete';\n  version = '1.0.0';\n}\n",
            encoding="utf-8",
        )
        (self.upstream_repo / "plugins" / "portuguese" / "kept_deleted.ts").write_text(
            "class KeptDeleted {\n  id = 'kept_deleted';\n  version = '1.0.0';\n}\n",
            encoding="utf-8",
        )
        self.base_sha = commit_all(self.upstream_repo, "upstream base")

        # Fork/clone locally onto `main`
        git(self.root, "clone", "--branch", "master", str(self.upstream_repo), str(self.local_repo))
        git(self.local_repo, "checkout", "-b", "main")
        git(self.local_repo, "remote", "add", "upstream", str(self.upstream_repo))
        git(self.local_repo, "config", "user.name", "Project Nox Bot")
        git(self.local_repo, "config", "user.email", "nox@example.com")

        # Install Nox infra + custom Nox modifications
        gh_dir = self.local_repo / ".github"
        gh_dir.mkdir(exist_ok=True)
        (gh_dir / "nox-protected.txt").write_text(
            ".github/\nREADME.md\nNOTICE\nplugins/portuguese/kept_deleted.ts\n",
            encoding="utf-8",
        )
        (gh_dir / "sync-state.json").write_text(
            json.dumps(
                {
                    "upstream_repo": "LNReader/lnreader-plugins",
                    "upstream_branch": "master",
                    "last_synced_upstream": self.base_sha,
                    "deferred_conflicts": {},
                    "protected_sync_status": {},
                }
            ),
            encoding="utf-8",
        )
        (gh_dir / "sync-conflicts.json").write_text("{}\n", encoding="utf-8")
        (self.local_repo / "README.md").write_text("Project Nox README\n", encoding="utf-8")
        (self.local_repo / "NOTICE").write_text("Project Nox NOTICE\n", encoding="utf-8")

        # Local Nox edits:
        # 1) compatible fix at helper() line on mergeable.ts
        (self.local_repo / "plugins" / "english" / "mergeable.ts").write_text(
            "\n".join(
                [
                    "class Mergeable {",
                    "  id = 'mergeable';",
                    "  version = '1.0.0';",
                    "  lang = 'English';",
                    "  site = 'https://merge.example';",
                    "",
                    "  helper() {",
                    "    return 42;",
                    "  }",
                    "",
                    "  normalize() {",
                    "    return 'base';",
                    "  }",
                    "",
                    "  footer() {",
                    "    return 'ok';",
                    "  }",
                    "}",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        # 2) conflicting edit at site line on conflicted.ts
        (self.local_repo / "plugins" / "portuguese" / "conflicted.ts").write_text(
            "class Conflicted {\n  id = 'conflicted';\n  version = '1.2.1';\n  site = 'https://nox-fix.example.br';\n}\n",
            encoding="utf-8",
        )
        # 3) Nox-exclusive plugin
        (self.local_repo / "plugins" / "portuguese" / "noxexclusive.ts").write_text(
            "class NoxExclusive {\n  id = 'noxexclusive';\n  version = '1.0.0';\n}\n",
            encoding="utf-8",
        )
        commit_all(self.local_repo, "chore: initialize Project Nox customizations")

        # Advance upstream with all test cases in one or more commits:
        (self.upstream_repo / "README.md").write_text("CHANGED UPSTREAM README SHOULD BE IGNORED\n", encoding="utf-8")
        (self.upstream_repo / "plugins" / "english" / "clean.ts").write_text(
            "class Clean {\n  id = 'clean';\n  version = '1.1.0';\n  icon = 'src/en/clean/icon.png';\n  site = 'https://clean-v2.example';\n}\n",
            encoding="utf-8",
        )
        (self.upstream_repo / "public" / "static" / "src" / "en" / "clean" / "icon.png").write_bytes(b"PNG1")
        (self.upstream_repo / "plugins" / "english" / "mergeable.ts").write_text(
            "\n".join(
                [
                    "class Mergeable {",
                    "  id = 'mergeable';",
                    "  version = '1.0.5';",
                    "  lang = 'English';",
                    "  site = 'https://merge.example';",
                    "",
                    "  helper() {",
                    "    return 1;",
                    "  }",
                    "",
                    "  normalize() {",
                    "    return 'base';",
                    "  }",
                    "",
                    "  footer() {",
                    "    return 'updated';",
                    "  }",
                    "}",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        (self.upstream_repo / "plugins" / "portuguese" / "conflicted.ts").write_text(
            "class Conflicted {\n  id = 'conflicted';\n  version = '1.3.0';\n  site = 'https://upstream-other.example';\n}\n",
            encoding="utf-8",
        )
        (self.upstream_repo / "plugins" / "english" / "downgraded.ts").write_text(
            "class Downgraded {\n  id = 'downgraded';\n  version = '1.9.0';\n}\n",
            encoding="utf-8",
        )
        (self.upstream_repo / "plugins" / "english" / "obsolete.ts").unlink()
        (self.upstream_repo / "plugins" / "portuguese" / "kept_deleted.ts").unlink()
        (self.upstream_repo / "plugins" / "english" / "brandnew.ts").write_text(
            "class BrandNew {\n  id = 'brandnew';\n  version = '1.0.0';\n}\n",
            encoding="utf-8",
        )
        self.upstream_head = commit_all(self.upstream_repo, "upstream updates")

        git(self.local_repo, "fetch", "upstream", "master")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_consistency_detects_pending_and_sync_preserves_nox_fixes(self) -> None:
        # 1. check-consistency --check-pending must exit 2 before sync
        pending = subprocess.run(
            [sys.executable, str(CONSISTENCY_SCRIPT), "--repo", str(self.local_repo), "--check-pending"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(pending.returncode, 2, msg=pending.stdout + pending.stderr)

        # 2. Run sync-upstream.py --apply-no-push --skip-tsc
        sync_res = subprocess.run(
            [sys.executable, str(SYNC_SCRIPT), "--repo", str(self.local_repo), "--apply-no-push", "--skip-tsc"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(sync_res.returncode, 0, msg=sync_res.stdout + sync_res.stderr)

        # Unmodified plugin auto-updated & icon updated
        self.assertIn("1.1.0", (self.local_repo / "plugins/english/clean.ts").read_text(encoding="utf-8"))
        self.assertEqual(
            (self.local_repo / "public/static/src/en/clean/icon.png").read_bytes(), b"PNG1"
        )
        # New upstream plugin added
        self.assertTrue((self.local_repo / "plugins/english/brandnew.ts").is_file())
        # Unmodified upstream deletion honored
        self.assertFalse((self.local_repo / "plugins/english/obsolete.ts").exists())
        # Protected upstream deletion blocked
        self.assertTrue((self.local_repo / "plugins/portuguese/kept_deleted.ts").is_file())
        # Nox-exclusive plugin preserved
        self.assertTrue((self.local_repo / "plugins/portuguese/noxexclusive.ts").is_file())
        # Nox README untouched
        self.assertEqual((self.local_repo / "README.md").read_text(encoding="utf-8"), "Project Nox README\n")
        # Compatible 3-way merge preserved helper() = 42 AND took footer() = 'updated' & version 1.0.5
        merged_txt = (self.local_repo / "plugins/english/mergeable.ts").read_text(encoding="utf-8")
        self.assertIn("return 42", merged_txt)
        self.assertIn("return 'updated'", merged_txt)
        self.assertIn("1.0.5", merged_txt)

        # Conflict isolated cleanly on conflicted.ts (kept Nox version 1.2.1, no markers)
        conf_txt = (self.local_repo / "plugins/portuguese/conflicted.ts").read_text(encoding="utf-8")
        self.assertIn("https://nox-fix.example.br", conf_txt)
        self.assertNotIn("<<<<<<<", conf_txt)

        # Downgrade blocked cleanly on downgraded.ts (kept 2.0.0, no artificial bump)
        down_txt = (self.local_repo / "plugins/english/downgraded.ts").read_text(encoding="utf-8")
        self.assertIn("'2.0.0'", down_txt)

        conflicts = json.loads((self.local_repo / ".github/sync-conflicts.json").read_text(encoding="utf-8"))
        self.assertEqual(conflicts["plugins/portuguese/conflicted"]["kind"], "merge_conflict")
        self.assertEqual(conflicts["plugins/english/downgraded"]["kind"], "version_downgrade_blocked")

        # Consistency after sync returns 0 (both general validate and --check-pending)
        after_check = subprocess.run(
            [sys.executable, str(CONSISTENCY_SCRIPT), "--repo", str(self.local_repo), "--check-pending"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(after_check.returncode, 0, msg=after_check.stdout + after_check.stderr)
        self.assertIn("Unresolved isolated sync conflicts (2)", after_check.stderr)

        # --fail-on-conflicts must exit 1 while conflicts remain in sync-conflicts.json
        strict_check = subprocess.run(
            [sys.executable, str(CONSISTENCY_SCRIPT), "--repo", str(self.local_repo), "--fail-on-conflicts"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(strict_check.returncode, 1, msg=strict_check.stdout + strict_check.stderr)
        self.assertIn("Unresolved isolated sync conflicts (2)", strict_check.stderr)

        # Reconciling sync-conflicts.json clears the warning and makes --fail-on-conflicts pass
        (self.local_repo / ".github/sync-conflicts.json").write_text("{}\n", encoding="utf-8")
        clean_strict = subprocess.run(
            [sys.executable, str(CONSISTENCY_SCRIPT), "--repo", str(self.local_repo), "--fail-on-conflicts"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(clean_strict.returncode, 0, msg=clean_strict.stdout + clean_strict.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
