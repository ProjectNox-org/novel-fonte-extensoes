#!/usr/bin/env python3
"""
check-consistency.py - Project Nox LNReader consistency, pending-sync & catalog validator.

Exit codes for `--check-pending`:
  0 -> In sync with upstream (no unapplied changes beyond blocked/isolated conflicts).
  2 -> Upstream has pending updates or local sync metadata is out of date.
  1 -> Deterministic configuration/repository error.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import lnreader_units as lu  # noqa: E402

CONFLICT_MARKER_RE = re.compile(r"^(?:<{7} |={7}\r?$|>{7} )", re.M)
EXPECTED_RAW_PREFIX = "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/"


def find_repo_root(start: Path | None = None) -> Path:
    """Resolve the repository root via `git rev-parse --show-toplevel`."""
    res = lu.run_git(["rev-parse", "--show-toplevel"], cwd=start, check=True)
    return Path(res.stdout.strip())


def load_json_file(path: Path, default: Any) -> Any:
    """Load JSON from disk, raising ValueError if malformed."""
    if not path.is_file():
        return default
    raw = path.read_text(encoding="utf-8").strip()
    if not raw:
        return default
    return json.loads(raw)


def resolve_upstream_ref(repo_root: Path, configured_branch: str) -> str | None:
    """Return existing upstream ref (`upstream/<branch>` or `refs/remotes/upstream/...`)."""
    candidates = [
        f"refs/remotes/upstream/{configured_branch}",
        f"upstream/{configured_branch}",
        "refs/remotes/upstream/master",
        "upstream/master",
    ]
    for ref in candidates:
        res = lu.run_git(["rev-parse", "--verify", "--quiet", ref], cwd=repo_root, check=False)
        if res.returncode == 0:
            return res.stdout.strip()
    return None


def scan_conflict_markers(repo_root: Path) -> list[str]:
    """Scan tracked source/config files for unresolved Git merge conflict markers."""
    tracked = lu.run_git(["ls-files"], cwd=repo_root, check=True).stdout.splitlines()
    hits: list[str] = []
    for rel in tracked:
        p = repo_root / rel
        if not p.is_file() or p.suffix in {".png", ".webp", ".jpg", ".jpeg", ".ico", ".woff2"}:
            continue
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        if CONFLICT_MARKER_RE.search(text):
            hits.append(rel)
    return hits


def validate_built_catalog(repo_root: Path) -> list[str]:
    """Validate `.dist/plugins.min.json` and `.dist/plugins.json` if present."""
    errors: list[str] = []
    min_path = repo_root / ".dist" / "plugins.min.json"
    full_path = repo_root / ".dist" / "plugins.json"
    for p in (min_path, full_path):
        if not p.is_file():
            errors.append(f"Missing manifest file: {p.relative_to(repo_root)}")
            return errors

    try:
        entries = json.loads(min_path.read_text(encoding="utf-8"))
        full_entries = json.loads(full_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        errors.append(f"Invalid JSON in manifest: {exc}")
        return errors

    if not isinstance(entries, list) or not entries:
        errors.append("plugins.min.json must be a non-empty JSON array")
        return errors
    if not isinstance(full_entries, list) or len(full_entries) != len(entries):
        errors.append(
            f"Manifest count mismatch: plugins.min.json={len(entries)} vs plugins.json={len(full_entries)}"
        )

    seen_ids: set[str] = set()
    for item in entries:
        pid = item.get("id", "<unknown>")
        if pid in seen_ids:
            errors.append(f"Duplicate plugin id in catalog: {pid}")
        seen_ids.add(pid)

        for key in ("url", "iconUrl", "customJS", "customCSS"):
            val = item.get(key)
            if not val:
                continue
            if not str(val).startswith(EXPECTED_RAW_PREFIX):
                errors.append(f"[{pid}] {key} has non-Nox URL: {val}")
                continue
            rel = str(val)[len(EXPECTED_RAW_PREFIX):]
            if not (repo_root / rel).is_file():
                errors.append(f"[{pid}] missing built artifact on disk: {rel}")
    return errors


def check_pending(repo_root: Path) -> int:
    """Compare `sync-state.json` against `upstream` ref; return 2 if pending changes exist."""
    state_path = repo_root / ".github" / "sync-state.json"
    if not state_path.is_file():
        print("Error: missing .github/sync-state.json", file=sys.stderr)
        return 1

    try:
        state = load_json_file(state_path, {})
    except json.JSONDecodeError as exc:
        print(f"Error: invalid .github/sync-state.json: {exc}", file=sys.stderr)
        return 1

    branch = state.get("upstream_branch", "master")
    last_sha = (state.get("last_synced_upstream") or "").strip()
    upstream_sha = resolve_upstream_ref(repo_root, branch)
    if not upstream_sha:
        print("Error: upstream ref not fetched (expected upstream/master).", file=sys.stderr)
        return 1

    if not last_sha:
        print("Pending sync: last_synced_upstream is empty.")
        return 2

    if last_sha == upstream_sha:
        print(f"Up to date: upstream at {upstream_sha[:12]}.")
        return 0

    diff_res = lu.run_git(["diff", "--name-only", last_sha, upstream_sha], cwd=repo_root, check=False)
    if diff_res.returncode != 0:
        print(f"Pending sync: cannot diff {last_sha}..{upstream_sha}.", file=sys.stderr)
        return 2

    changed_paths = [p.strip() for p in diff_res.stdout.splitlines() if p.strip()]
    relevant = [p for p in changed_paths if not lu.is_infra_path(p)]
    if not relevant:
        print(f"Up to date: only upstream CI/docs changed ({upstream_sha[:12]}).")
        return 0

    print(
        f"Pending upstream changes detected ({last_sha[:12]} -> {upstream_sha[:12]}): "
        f"{len(relevant)} non-infra file(s)."
    )
    return 2


def validate_repo(
    repo_root: Path,
    *,
    require_catalog: bool = False,
    fail_on_conflicts: bool = False,
) -> int:
    """Run structural consistency checks on sync metadata and optional built catalog."""
    errors: list[str] = []
    conflicts_data: Any = {}
    for rel in (".github/sync-state.json", ".github/sync-conflicts.json"):
        p = repo_root / rel
        if not p.is_file():
            errors.append(f"Missing required metadata file: {rel}")
            continue
        try:
            loaded = load_json_file(p, {})
            if rel.endswith("sync-conflicts.json"):
                conflicts_data = loaded
        except json.JSONDecodeError as exc:
            errors.append(f"Invalid JSON in {rel}: {exc}")

    if isinstance(conflicts_data, dict) and conflicts_data:
        msg = f"Unresolved isolated sync conflicts ({len(conflicts_data)}): {', '.join(sorted(conflicts_data))}"
        if fail_on_conflicts:
            errors.append(msg)
        else:
            print(f"[Consistency] WARNING: {msg}", file=sys.stderr)

    marker_files = scan_conflict_markers(repo_root)
    if marker_files:
        errors.append(f"Unresolved git conflict markers found in: {', '.join(marker_files)}")

    if require_catalog or (repo_root / ".dist" / "plugins.min.json").is_file():
        errors.extend(validate_built_catalog(repo_root))
        pb_file = repo_root / "index.pb"
        if pb_file.is_file():
            try:
                import publish_protobuf as pp

                min_entries = load_json_file(repo_root / ".dist" / "plugins.min.json", [])
                repo_cfg = load_json_file(repo_root / "repo.json", {})
                meta = repo_cfg.get("meta") if isinstance(repo_cfg, dict) else None
                pp.verify_protobuf_parity(pb_bytes=pb_file.read_bytes(), json_entries=min_entries, meta=meta, asset_root=repo_root)
            except Exception as exc:
                errors.append(f"Protobuf parity check failed: {exc}")

    if errors:
        for err in errors:
            print(f"[Consistency] ERROR: {err}", file=sys.stderr)
        return 1

    print("[Consistency] OK: sync state, conflict markers, and manifests valid.")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Project Nox LNReader Consistency Checker")
    parser.add_argument("--repo", default=".", help="Path inside git repository")
    parser.add_argument("--check-pending", action="store_true", help="Exit 2 if upstream has pending updates")
    parser.add_argument("--validate-catalog", action="store_true", help="Require and verify compiled catalog")
    parser.add_argument("--fail-on-conflicts", action="store_true", help="Exit 1 if .github/sync-conflicts.json is non-empty")
    args = parser.parse_args()

    repo_root = find_repo_root(Path(args.repo).resolve())
    if args.check_pending:
        rc = validate_repo(repo_root, require_catalog=False, fail_on_conflicts=args.fail_on_conflicts)
        if rc != 0:
            return rc
        return check_pending(repo_root)

    return validate_repo(repo_root, require_catalog=args.validate_catalog, fail_on_conflicts=args.fail_on_conflicts)


if __name__ == "__main__":
    sys.exit(main())
