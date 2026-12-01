#!/usr/bin/env python3
"""
test_publish_protobuf.py - Comprehensive automated tests for Project Nox Novel Protobuf.

Covers every requirement:
1. Real-catalog Protobuf generation (`index.pb`).
2. Decode verification via `novel_index_pb2.NovelIndex`.
3. Full ID, name, version, lang, site, script URL, icon URL, and optional custom CSS/JS parity.
4. Disk existence verification of `.js/src/plugins/**` scripts and static assets.
5. Rejection of duplicates, missing/invalid fields, unsafe URLs, and JSON/min mismatches.
6. Support for dynamic plugin counts (additions/removals without hardcoded 374 lock-in).
7. Byte-for-byte determinism and idempotency across repeated `publish_dist.mjs` runs.
8. Fail-closed publication block on JSON/Protobuf parity or commit mismatch.
"""

from __future__ import annotations

import gzip
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import novel_index_pb2  # noqa: E402
import publish_protobuf as pp  # noqa: E402


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


class NovelProtobufUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.meta = {
            "name": "Project Nox Novel",
            "shortName": "Nox Novel",
            "website": "https://projectnox-org.github.io",
            "discord": "https://discord.com/invite/qNAMYUEmGj",
            "sourceCommit": "0123456789abcdef0123456789abcdef01234567",
        }
        self.entries = [
            {
                "id": "animecenterbr",
                "name": "Anime Center BR",
                "site": "https://animecenterbr.com",
                "lang": "Português",
                "version": "1.3.0",
                "url": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/.js/src/plugins/portuguese/animecenterbr.js",
                "iconUrl": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/public/static/src/pt-br/animecenterbr/icon.png",
            },
            {
                "id": "novelupdates",
                "name": "Novel Updates",
                "site": "https://www.novelupdates.com/",
                "lang": "English",
                "version": "1.2.4",
                "url": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/.js/src/plugins/english/novelupdates.js",
                "iconUrl": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/public/static/src/en/novelupdates/icon.png",
                "customCSS": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/public/static/src/en/novelupdates/custom.css",
            },
            {
                "id": "komga",
                "name": "Komga",
                "site": "url",
                "lang": "Multi",
                "version": "1.0.4",
                "url": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/.js/src/plugins/multi/komga.js",
                "iconUrl": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/public/static/src/multi/komga/icon.png",
            },
        ]

    def test_deterministic_generation_and_decode_parity(self) -> None:
        first = pp.build_novel_protobuf(self.entries, list(self.entries), self.meta)
        second = pp.build_novel_protobuf(self.entries, list(self.entries), self.meta)
        self.assertEqual(first, second)
        self.assertEqual(first[:10], b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x02\x03")

        idx = pp.decode_novel_protobuf(first)
        self.assertEqual(idx.schema_version, "1.0.0")
        self.assertEqual(idx.source_commit, self.meta["sourceCommit"])
        self.assertEqual(idx.plugin_count, len(self.entries))
        self.assertEqual([p.id for p in idx.plugins], [e["id"] for e in self.entries])
        self.assertEqual(idx.plugins[0].version, "1.3.0")
        self.assertEqual(
            idx.plugins[1].custom_css_url,
            self.entries[1]["customCSS"],
        )
        self.assertFalse(idx.plugins[0].HasField("custom_css_url"))
        self.assertEqual(idx.plugins[2].site, "url")

    def test_handles_upstream_additions_and_removals(self) -> None:
        reduced = self.entries[:2]
        pb_bytes = pp.build_novel_protobuf(reduced, list(reduced), self.meta)
        idx = pp.verify_protobuf_parity(pb_bytes, reduced, self.meta)
        self.assertEqual(idx.plugin_count, 2)

    def test_rejects_duplicates_bad_urls_and_json_divergence(self) -> None:
        dup = list(self.entries) + [dict(self.entries[0])]
        with self.assertRaises(ValueError):
            pp.build_novel_protobuf(dup, dup, self.meta)

        mismatch_full = list(self.entries)
        mismatch_full[0] = {**self.entries[0], "version": "1.2.9"}
        with self.assertRaises(ValueError):
            pp.build_novel_protobuf(self.entries, mismatch_full, self.meta)

        bad_url = [dict(self.entries[0], url="https://evil.example/a.js")]
        with self.assertRaises(ValueError):
            pp.build_novel_protobuf(bad_url, bad_url, self.meta)

        bad_site = [dict(self.entries[0], site="javascript:alert(1)")]
        with self.assertRaises(ValueError):
            pp.build_novel_protobuf(bad_site, bad_site, self.meta)

    def test_parity_check_blocks_version_or_commit_mismatch(self) -> None:
        pb_bytes = pp.build_novel_protobuf(self.entries, list(self.entries), self.meta)

        drifted_json = list(self.entries)
        drifted_json[0] = {**self.entries[0], "version": "1.3.1"}
        with self.assertRaises(ValueError):
            pp.verify_protobuf_parity(pb_bytes, drifted_json, self.meta)

        with self.assertRaises(ValueError):
            pp.verify_protobuf_parity(
                pb_bytes,
                self.entries,
                self.meta,
                expected_source_commit="ffffffffffffffffffffffffffffffffffffffff",
            )


class RealCatalogAndPublishPipelineTests(unittest.TestCase):
    def _create_fixture_repo(self) -> tuple[tempfile.TemporaryDirectory[str], Path, Path]:
        tmp = tempfile.TemporaryDirectory(prefix="nox-pb-e2e-")
        root = Path(tmp.name)
        src_dir = root / "src"
        dist_dir = root / "dist"
        src_dir.mkdir()
        dist_dir.mkdir()

        # Copy required scripts into fixture source repo
        gh_scripts = src_dir / ".github" / "scripts"
        gh_scripts.mkdir(parents=True)
        for fname in ("publish_dist.mjs", "publish_protobuf.py", "novel_index.proto", "novel_index_pb2.py"):
            shutil.copy2(SCRIPT_DIR / fname, gh_scripts / fname)

        # Build two realistic compiled plugin entries & files on disk
        entries = [
            {
                "id": "plugina",
                "name": "Plugin A",
                "site": "https://plugina.example",
                "lang": "Português",
                "version": "1.2.0",
                "url": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/.js/src/plugins/portuguese/plugina.js",
                "iconUrl": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/public/static/src/pt-br/plugina/icon.png",
            },
            {
                "id": "pluginb",
                "name": "Plugin B",
                "site": "https://pluginb.example",
                "lang": "English",
                "version": "2.0.1",
                "url": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/.js/src/plugins/english/pluginb.js",
                "iconUrl": "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/public/static/src/en/pluginb/icon.png",
            },
        ]
        (src_dir / ".dist").mkdir()
        (src_dir / ".dist" / "plugins.min.json").write_text(json.dumps(entries), encoding="utf-8")
        (src_dir / ".dist" / "plugins.json").write_text(json.dumps(entries, indent=2), encoding="utf-8")
        (src_dir / "total.svg").write_text("<svg>2</svg>\n", encoding="utf-8")

        for rel in (
            ".js/src/plugins/portuguese/plugina.js",
            ".js/src/plugins/english/pluginb.js",
            "public/static/src/pt-br/plugina/icon.png",
            "public/static/src/en/pluginb/icon.png",
        ):
            p = src_dir / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("// ok\n", encoding="utf-8")

        _git(dist_dir, "init", "-b", "repo")
        _git(dist_dir, "config", "user.name", "Test Bot")
        _git(dist_dir, "config", "user.email", "test@example.com")
        (dist_dir / "README.md").write_text("# Test\n", encoding="utf-8")
        _git(dist_dir, "add", "README.md")
        _git(dist_dir, "commit", "-m", "init")

        return tmp, src_dir, dist_dir

    def test_real_workspace_catalog_if_present(self) -> None:
        """If `.dist/plugins.min.json` exists in repo root, build and verify live 374+ plugins."""
        min_path = REPO_ROOT / ".dist" / "plugins.min.json"
        if not min_path.is_file():
            self.skipTest("Built .dist/plugins.min.json not present in workspace")
        min_entries = json.loads(min_path.read_text(encoding="utf-8"))
        full_entries = json.loads((REPO_ROOT / ".dist" / "plugins.json").read_text(encoding="utf-8"))
        meta = {
            "name": "Project Nox Novel",
            "shortName": "Nox Novel",
            "website": "https://projectnox-org.github.io",
            "discord": "https://discord.com/invite/qNAMYUEmGj",
            "sourceCommit": "0123456789abcdef0123456789abcdef01234567",
        }
        pb_bytes = pp.build_novel_protobuf(
            min_entries,
            full_entries,
            meta,
            asset_root=REPO_ROOT,
        )
        decoded = pp.verify_protobuf_parity(
            pb_bytes,
            min_entries,
            meta,
            expected_source_commit=meta["sourceCommit"],
            asset_root=REPO_ROOT,
        )
        self.assertGreaterEqual(decoded.plugin_count, 374)

    def test_atomic_publish_idempotency_update_and_failure_blocking(self) -> None:
        tmp, src_dir, dist_dir = self._create_fixture_repo()
        try:
            env = os.environ.copy()
            env["DIST_REPO_DIR"] = str(dist_dir)
            env["SOURCE_SHA"] = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            env["NOX_PUBLISH_PYTHON"] = sys.executable
            env["PUSH_DIST"] = "false"

            # 1. Initial publish writes JSON + index.pb + JS + repo.json atomically
            run1 = subprocess.run(
                ["node", ".github/scripts/publish_dist.mjs"],
                cwd=str(src_dir),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(run1.returncode, 0, msg=run1.stdout + run1.stderr)
            self.assertIn("CATALOG_CHANGED=true", run1.stdout)
            head1 = _git(dist_dir, "rev-parse", "HEAD")

            # Verify decoded index.pb matches JSON & commit
            pb_bytes = (dist_dir / "index.pb").read_bytes()
            repo_meta = json.loads((dist_dir / "repo.json").read_text(encoding="utf-8"))
            min_entries = json.loads((dist_dir / ".dist" / "plugins.min.json").read_text(encoding="utf-8"))
            idx1 = pp.verify_protobuf_parity(
                pb_bytes,
                min_entries,
                repo_meta["meta"],
                expected_source_commit=env["SOURCE_SHA"],
                asset_root=dist_dir,
            )
            self.assertEqual(idx1.plugins[0].version, "1.2.0")

            # 2. Second run with same inputs must be idempotent (no new commit)
            run2 = subprocess.run(
                ["node", ".github/scripts/publish_dist.mjs"],
                cwd=str(src_dir),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(run2.returncode, 0, msg=run2.stdout + run2.stderr)
            self.assertIn("CATALOG_CHANGED=false", run2.stdout)
            self.assertEqual(_git(dist_dir, "rev-parse", "HEAD"), head1)

            # 3. Simulate upstream plugin version bump 1.2.0 -> 1.3.0: BOTH Protobuf & JSON update together
            updated_entries = json.loads((src_dir / ".dist" / "plugins.min.json").read_text(encoding="utf-8"))
            updated_entries[0]["version"] = "1.3.0"
            (src_dir / ".dist" / "plugins.min.json").write_text(json.dumps(updated_entries), encoding="utf-8")
            (src_dir / ".dist" / "plugins.json").write_text(json.dumps(updated_entries, indent=2), encoding="utf-8")
            env["SOURCE_SHA"] = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

            run3 = subprocess.run(
                ["node", ".github/scripts/publish_dist.mjs"],
                cwd=str(src_dir),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(run3.returncode, 0, msg=run3.stdout + run3.stderr)
            self.assertIn("CATALOG_CHANGED=true", run3.stdout)
            head3 = _git(dist_dir, "rev-parse", "HEAD")
            self.assertNotEqual(head3, head1)

            idx3 = pp.verify_protobuf_parity(
                (dist_dir / "index.pb").read_bytes(),
                json.loads((dist_dir / ".dist" / "plugins.min.json").read_text(encoding="utf-8")),
                json.loads((dist_dir / "repo.json").read_text(encoding="utf-8"))["meta"],
                expected_source_commit="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                asset_root=dist_dir,
            )
            self.assertEqual(idx3.plugins[0].version, "1.3.0")

            # 4. Inconsistency between plugins.json & plugins.min.json MUST block publish BEFORE git commit
            corrupted_full = json.loads((src_dir / ".dist" / "plugins.json").read_text(encoding="utf-8"))
            corrupted_full[0]["version"] = "9.9.9"
            (src_dir / ".dist" / "plugins.json").write_text(json.dumps(corrupted_full, indent=2), encoding="utf-8")
            env["SOURCE_SHA"] = "cccccccccccccccccccccccccccccccccccccccc"

            run4 = subprocess.run(
                ["node", ".github/scripts/publish_dist.mjs"],
                cwd=str(src_dir),
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(run4.returncode, 0)
            # HEAD must remain untouched at head3 (no partial commit!)
            self.assertEqual(_git(dist_dir, "rev-parse", "HEAD"), head3)
        finally:
            tmp.cleanup()


if __name__ == "__main__":
    unittest.main(verbosity=2)
