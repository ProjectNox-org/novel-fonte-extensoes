#!/usr/bin/env python3
"""
sync-upstream.py - Project Nox Automated Upstream Sync Engine (Nox-wins) for LNReader.

Architecture aligned with Project Nox manga/anime sync engines:
- Unmodified upstream plugins sync automatically.
- Nox-modified and protected plugins preserve Nox fixes (3-way merge when compatible).
- Conflicting or failing units are isolated in `.github/sync-conflicts.json` without
  blocking synchronization of healthy plugins.
- Semantic version downgrades are blocked without artificial version bumps.
- Nox-exclusive plugins and `.github/` / branding docs are never deleted or overwritten.
- Optional TypeScript compile verification isolates upstream breakage per unit.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import lnreader_units as lu  # noqa: E402

EXIT_PUSH_RACE = 75
TSC_ERROR_PATH_RE = re.compile(r"^(plugins/[^\s(:]+\.ts)\(", re.M)


def now_iso() -> str:
    """Return current UTC ISO-8601 timestamp."""
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def set_github_output(name: str, value: str) -> None:
    """Append key=value to GITHUB_OUTPUT if set."""
    out_file = os.environ.get("GITHUB_OUTPUT")
    if not out_file:
        return
    with open(out_file, "a", encoding="utf-8") as handle:
        handle.write(f"{name}={value}\n")


def resolve_upstream_ref(repo_root: Path, branch: str) -> str:
    """Resolve upstream ref commit SHA."""
    for ref in (f"refs/remotes/upstream/{branch}", f"upstream/{branch}", "upstream/master"):
        res = lu.run_git(["rev-parse", "--verify", "--quiet", ref], cwd=repo_root, check=False)
        if res.returncode == 0:
            return res.stdout.strip()
    raise RuntimeError(f"Could not find upstream ref for branch '{branch}'. Run git fetch upstream first.")


def write_file_from_ref(repo_root: Path, ref: str, rel_path: str) -> bool:
    """Write exact blob bytes from `ref:rel_path` onto disk inside `repo_root`."""
    proc = subprocess.run(
        ["git", "show", f"{ref}:{rel_path}"],
        cwd=str(repo_root),
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        return False
    target = repo_root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(proc.stdout)
    return True


def merge_text_3way(ours_text: str, base_text: str, theirs_text: str) -> tuple[bool, str]:
    """Run `git merge-file` on three in-memory strings. Returns `(clean, merged_text)`."""
    if ours_text == base_text:
        return (True, theirs_text)
    if theirs_text == base_text or ours_text == theirs_text:
        return (True, ours_text)

    with tempfile.TemporaryDirectory(prefix="nox-merge-") as tmpdir:
        tmp = Path(tmpdir)
        p_ours = tmp / "ours"
        p_base = tmp / "base"
        p_theirs = tmp / "theirs"
        p_ours.write_text(ours_text, encoding="utf-8")
        p_base.write_text(base_text, encoding="utf-8")
        p_theirs.write_text(theirs_text, encoding="utf-8")

        res = subprocess.run(
            ["git", "merge-file", "-p", str(p_ours), str(p_base), str(p_theirs)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        return (res.returncode == 0, res.stdout)


def diff_paths_between(repo_root: Path, ref_a: str, ref_b: str) -> list[str]:
    """Return sorted list of files differing between `ref_a` and `ref_b`."""
    res = lu.run_git(["diff", "--name-only", ref_a, ref_b], cwd=repo_root, check=True)
    return sorted({line.strip() for line in res.stdout.splitlines() if line.strip()})


def unit_locally_modified(repo_root: Path, base_ref: str, files: list[str]) -> bool:
    """Return True if any file in `files` differs between `base_ref` and `HEAD`."""
    if not files:
        return False
    res = lu.run_git(["diff", "--quiet", base_ref, "HEAD", "--", *files], cwd=repo_root, check=False)
    return res.returncode != 0


def read_unit_texts_from_ref(repo_root: Path, ref: str, files: list[str]) -> dict[str, str]:
    """Load `{rel_path: text}` for all files in a unit at git `ref`."""
    texts: dict[str, str] = {}
    for rel in files:
        content = lu.git_read_file(ref, rel, cwd=repo_root)
        if content is not None:
            texts[rel] = content
    return texts


def read_unit_texts_from_disk(repo_root: Path, files: list[str]) -> dict[str, str]:
    """Load `{rel_path: text}` for unit files currently on disk."""
    texts: dict[str, str] = {}
    for rel in files:
        p = repo_root / rel
        if p.is_file():
            texts[rel] = p.read_text(encoding="utf-8", errors="replace")
    return texts


def restore_unit_to_head(repo_root: Path, files_head: list[str], files_touched: list[str]) -> None:
    """Restore a unit's files on disk back to exact `HEAD` state."""
    head_set = set(files_head)
    for rel in set(files_touched) - head_set:
        p = repo_root / rel
        if p.exists():
            p.unlink()
    for rel in files_head:
        write_file_from_ref(repo_root, "HEAD", rel)


def prune_empty_parents(path: Path, stop_at: Path) -> None:
    """Remove empty parent directories up to (excluding) `stop_at`."""
    cur = path.parent
    while cur != stop_at and cur.is_dir():
        try:
            cur.rmdir()
        except OSError:
            break
        cur = cur.parent


def sync_static_assets(
    repo_root: Path,
    base_ref: str,
    upstream_ref: str,
    changed_static: list[str],
    protected_patterns: list[str],
) -> None:
    """
    Synchronize changed `public/static/` assets (Nox-wins).

    Assets modified locally relative to `base_ref` or listed in `nox-protected.txt`
    are preserved. Upstream deletions only remove assets no longer referenced on disk.
    """
    all_worktree_texts: list[str] = []
    for p in (repo_root / "plugins").rglob("*"):
        if p.is_file() and p.suffix in {".ts", ".json", ".js"}:
            all_worktree_texts.append(p.read_text(encoding="utf-8", errors="ignore"))
    referenced_assets = lu.extract_static_asset_paths(all_worktree_texts)

    for rel in changed_static:
        if lu.is_protected_path(rel, protected_patterns):
            continue
        local_changed = lu.run_git(
            ["diff", "--quiet", base_ref, "HEAD", "--", rel], cwd=repo_root, check=False
        ).returncode != 0
        if local_changed:
            continue

        exists_upstream = lu.run_git(
            ["cat-file", "-e", f"{upstream_ref}:{rel}"], cwd=repo_root, check=False
        ).returncode == 0
        disk_path = repo_root / rel
        if exists_upstream:
            write_file_from_ref(repo_root, upstream_ref, rel)
        elif disk_path.is_file() and rel not in referenced_assets:
            disk_path.unlink()
            prune_empty_parents(disk_path, repo_root)


def sync_shared_code(
    repo_root: Path,
    base_ref: str,
    upstream_ref: str,
    changed_shared: list[str],
    protected_patterns: list[str],
    conflicts: dict[str, Any],
) -> list[str]:
    """Merge shared infra/runtime files (`src/`, `scripts/`, `package*.json`). Returns updated paths."""
    updated: list[str] = []
    for rel in changed_shared:
        if lu.is_infra_path(rel) or lu.is_protected_path(rel, protected_patterns):
            continue
        local_changed = lu.run_git(
            ["diff", "--quiet", base_ref, "HEAD", "--", rel], cwd=repo_root, check=False
        ).returncode != 0
        base_txt = lu.git_read_file(base_ref, rel, cwd=repo_root)
        ours_txt = lu.git_read_file("HEAD", rel, cwd=repo_root)
        theirs_txt = lu.git_read_file(upstream_ref, rel, cwd=repo_root)

        if not local_changed:
            if theirs_txt is not None:
                write_file_from_ref(repo_root, upstream_ref, rel)
                updated.append(rel)
            elif (repo_root / rel).is_file():
                (repo_root / rel).unlink()
                updated.append(rel)
            continue

        if base_txt is not None and ours_txt is not None and theirs_txt is not None:
            clean, merged = merge_text_3way(ours_txt, base_txt, theirs_txt)
            if clean:
                (repo_root / rel).write_text(merged, encoding="utf-8")
                updated.append(rel)
                conflicts.pop(rel, None)
                continue

        conflicts[rel] = {
            "kind": "shared_file_conflict",
            "upstream_sha": upstream_ref,
            "reason": "Compatible automatic merge failed; preserved Project Nox version",
            "detected_at": now_iso(),
        }
    return updated


def sync_single_unit(
    repo_root: Path,
    unit_id: str,
    base_ref: str,
    upstream_ref: str,
    base_files: list[str],
    head_files: list[str],
    upstream_files: list[str],
    protected_patterns: list[str],
    conflicts: dict[str, Any],
    protected_status: dict[str, str],
) -> str:
    """
    Synchronize a single standalone or multisrc unit with Nox-wins & downgrade protection.

    Returns one of: `UPDATED`, `MERGED_NOX_SAFE`, `REMOVED`, `UNCHANGED`,
    `PRESERVED_DELETION_BLOCKED`, `CONFLICT_ISOLATED`, `DOWNGRADE_BLOCKED`.
    """
    explicitly_protected = lu.is_unit_protected(unit_id, protected_patterns)
    check_files = sorted(set(base_files) | set(head_files))
    local_modified = unit_locally_modified(repo_root, base_ref, check_files)

    # 1. Deletion upstream
    if not upstream_files:
        if explicitly_protected or local_modified:
            if head_files:
                protected_status[unit_id] = "PRESERVED_LOCAL_DELETION_BLOCKED"
                return "PRESERVED_DELETION_BLOCKED"
            return "UNCHANGED"
        for rel in head_files:
            p = repo_root / rel
            if p.is_file():
                p.unlink()
                prune_empty_parents(p, repo_root)
        conflicts.pop(unit_id, None)
        return "REMOVED"

    head_texts = read_unit_texts_from_ref(repo_root, "HEAD", head_files)
    before_versions = lu.extract_unit_versions(unit_id, head_texts)

    # 2. Unmodified & unprotected unit -> take upstream directly
    if not local_modified and not explicitly_protected:
        for rel in set(head_files) - set(upstream_files):
            p = repo_root / rel
            if p.is_file():
                p.unlink()
        for rel in upstream_files:
            write_file_from_ref(repo_root, upstream_ref, rel)
        candidate_files = upstream_files
        outcome = "UPDATED"
    else:
        # 3. Protected or Nox-modified -> safe 3-way merge file by file
        all_rel = sorted(set(base_files) | set(head_files) | set(upstream_files))
        conflict_files: list[str] = []
        written_files: list[str] = []

        for rel in all_rel:
            base_txt = lu.git_read_file(base_ref, rel, cwd=repo_root)
            ours_txt = lu.git_read_file("HEAD", rel, cwd=repo_root)
            theirs_txt = lu.git_read_file(upstream_ref, rel, cwd=repo_root)

            # Upstream renamed e.g. foo.ts <-> foo.broken.ts while untouched locally
            if ours_txt is not None and theirs_txt is not None and base_txt is not None:
                clean, merged = merge_text_3way(ours_txt, base_txt, theirs_txt)
                if not clean:
                    conflict_files.append(rel)
                    break
                target = repo_root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(merged, encoding="utf-8")
                written_files.append(rel)
            elif ours_txt is not None and theirs_txt is None:
                # Upstream removed this file (or renamed); keep ours if modified or protected
                if rel in head_files and not (ours_txt == base_txt and not explicitly_protected):
                    written_files.append(rel)
                elif (repo_root / rel).is_file():
                    (repo_root / rel).unlink()
            elif ours_txt is None and theirs_txt is not None:
                # Upstream added new file inside existing unit (e.g. helper in multisrc)
                write_file_from_ref(repo_root, upstream_ref, rel)
                written_files.append(rel)

        if conflict_files:
            restore_unit_to_head(repo_root, head_files, written_files)
            up_texts = read_unit_texts_from_ref(repo_root, upstream_ref, upstream_files)
            conflicts[unit_id] = {
                "kind": "merge_conflict",
                "upstream_sha": upstream_ref,
                "conflicted_files": conflict_files,
                "local_versions": before_versions,
                "upstream_versions": lu.extract_unit_versions(unit_id, up_texts),
                "reason": "3-way merge conflict; preserved Project Nox implementation",
                "detected_at": now_iso(),
            }
            protected_status[unit_id] = "CONFLICT_ISOLATED_NOX_WINS"
            return "CONFLICT_ISOLATED"

        candidate_files = written_files
        outcome = "MERGED_NOX_SAFE"
        protected_status[unit_id] = "MERGED_COMPATIBLE_UPSTREAM"

    # 4. Downgrade guard (both standalone and multisrc)
    after_texts = read_unit_texts_from_disk(repo_root, candidate_files)
    after_versions = lu.extract_unit_versions(unit_id, after_texts)
    downgrades = lu.find_version_downgrades(before_versions, after_versions)
    if downgrades:
        restore_unit_to_head(repo_root, head_files, candidate_files)
        conflicts[unit_id] = {
            "kind": "version_downgrade_blocked",
            "upstream_sha": upstream_ref,
            "downgrades": [
                {"id": pid, "local_version": bver, "upstream_version": aver}
                for pid, bver, aver in downgrades
            ],
            "reason": "Blocked semantic version downgrade; preserved local Project Nox version",
            "detected_at": now_iso(),
        }
        protected_status[unit_id] = "DOWNGRADE_BLOCKED"
        return "DOWNGRADE_BLOCKED"

    conflicts.pop(unit_id, None)
    return outcome


def run_tsc_check(repo_root: Path) -> tuple[bool, str]:
    """Generate multisrc outputs and run `tsc -p tsconfig.production.json --noEmit`."""
    gen = subprocess.run(
        ["node", "./plugins/multisrc/generate-multisrc-plugins.js"],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
        check=False,
    )
    if gen.returncode != 0:
        return (False, gen.stdout + "\n" + gen.stderr)

    tsc_bin = repo_root / "node_modules" / ".bin" / "tsc"
    cmd = [str(tsc_bin), "-p", "tsconfig.production.json", "--noEmit"]
    res = subprocess.run(cmd, cwd=str(repo_root), capture_output=True, text=True, check=False)
    return (res.returncode == 0, res.stdout + "\n" + res.stderr)


def isolate_tsc_failures(
    repo_root: Path,
    head_units: dict[str, list[str]],
    synced_units: dict[str, list[str]],
    conflicts: dict[str, Any],
    upstream_sha: str,
) -> list[str]:
    """
    Verify TypeScript build cleanly passes; isolate any failing newly-synced unit.
    """
    isolated: list[str] = []
    for _ in range(len(synced_units) + 1):
        ok, output = run_tsc_check(repo_root)
        if ok:
            return isolated
        bad_paths = TSC_ERROR_PATH_RE.findall(output)
        offending_units = {
            uid for p in bad_paths if (uid := lu.unit_id_for_path(p)) and uid in synced_units
        }
        if not offending_units:
            raise RuntimeError(f"TypeScript compilation failed with non-unit error:\n{output}")
        for uid in sorted(offending_units):
            restore_unit_to_head(repo_root, head_units.get(uid, []), synced_units[uid])
            synced_units.pop(uid, None)
            conflicts[uid] = {
                "kind": "compile_error",
                "upstream_sha": upstream_sha,
                "reason": "Upstream update caused TypeScript compilation failure; reverted unit cleanly",
                "detected_at": now_iso(),
            }
            isolated.append(uid)
    raise RuntimeError("Exceeded TypeScript isolation retry budget.")


def write_summary(
    repo_root: Path,
    *,
    base_sha: str,
    upstream_sha: str,
    results: dict[str, str],
    conflicts: dict[str, Any],
    shared_updated: list[str],
    dry_run: bool,
) -> None:
    """Write human-readable Markdown report to GITHUB_STEP_SUMMARY when present."""
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary_path:
        return

    counts: dict[str, int] = {}
    for status in results.values():
        counts[status] = counts.get(status, 0) + 1

    lines = [
        "\n## Project Nox · LNReader Upstream Sync\n\n",
        f"- **Range:** `{base_sha[:12]}` → `{upstream_sha[:12]}`\n",
        f"- **Mode:** `{'dry-run' if dry_run else 'apply'}`\n",
        f"- **Shared infra/runtime files synced:** `{len(shared_updated)}`\n",
        f"- **Active isolated conflicts:** `{len(conflicts)}`\n\n",
    ]
    if counts:
        lines.append("### Unit Outcomes\n\n| Status | Count |\n|---|---|\n")
        for status, cnt in sorted(counts.items()):
            lines.append(f"| `{status}` | {cnt} |\n")

    if conflicts:
        lines.append("\n### Isolated Conflicts (Preserved Project Nox)\n\n")
        lines.append("| Unit / Path | Kind | Reason |\n|---|---|---|\n")
        for key, info in sorted(conflicts.items()):
            lines.append(
                f"| `{key}` | `{info.get('kind', 'unknown')}` | {info.get('reason', '')} |\n"
            )

    with open(summary_path, "a", encoding="utf-8") as handle:
        handle.writelines(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Project Nox LNReader Upstream Sync (Nox-wins)")
    parser.add_argument("--repo", default=".", help="Path inside novel-fonte-extensoes git repo")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--apply-no-push", action="store_true")
    parser.add_argument("--push", action="store_true")
    parser.add_argument("--force", action="store_true", help="Proceed even if base SHA == upstream SHA")
    parser.add_argument("--skip-tsc", action="store_true", help="Skip TypeScript compile validation")
    args = parser.parse_args()

    mode_count = sum((args.dry_run, args.apply_no_push, args.push))
    if mode_count > 1:
        print("Error: choose at most one of --dry-run, --apply-no-push, --push", file=sys.stderr)
        return 1

    repo_root = Path(lu.run_git(["rev-parse", "--show-toplevel"], cwd=Path(args.repo)).stdout.strip())
    state_path = repo_root / ".github" / "sync-state.json"
    conflicts_path = repo_root / ".github" / "sync-conflicts.json"
    protected_path = repo_root / ".github" / "nox-protected.txt"

    state = json.loads(state_path.read_text(encoding="utf-8"))
    conflicts: dict[str, Any] = json.loads(conflicts_path.read_text(encoding="utf-8"))
    protected_patterns = lu.load_protected_patterns(protected_path)

    branch = state.get("upstream_branch", "master")
    base_sha = state["last_synced_upstream"]
    upstream_sha = resolve_upstream_ref(repo_root, branch)

    print("==================================================")
    print("PROJECT NOX — LNREADER UPSTREAM SYNC")
    print("==================================================")
    print(f"LAST_SYNCED_UPSTREAM={base_sha}")
    print(f"UPSTREAM_HEAD={upstream_sha}")
    print(f"FORCE={str(args.force).lower()}")

    if base_sha == upstream_sha and not args.force:
        print("NO_CHANGES=true")
        print("SYNC_RESULT=UP_TO_DATE")
        set_github_output("synced", "false")
        set_github_output("has_conflicts", str(bool(conflicts)).lower())
        set_github_output("conflict_count", str(len(conflicts)))
        set_github_output("should_pulse", "false")
        return 0

    changed_paths = diff_paths_between(repo_root, base_sha, upstream_sha)
    base_units = lu.discover_units_at_ref(base_sha, cwd=repo_root)
    head_units = lu.discover_units_at_ref("HEAD", cwd=repo_root)
    upstream_units = lu.discover_units_at_ref(upstream_sha, cwd=repo_root)

    touched_units: set[str] = set()
    changed_static: list[str] = []
    changed_shared: list[str] = []

    for rel in changed_paths:
        if lu.is_infra_path(rel):
            continue
        uid = lu.unit_id_for_path(rel)
        if uid:
            touched_units.add(uid)
        elif rel.startswith("public/static/"):
            changed_static.append(rel)
        elif any(rel == s or rel.startswith(s) for s in lu.SHARED_CODE_PATHS):
            changed_shared.append(rel)

    print(f"TOUCHED_UNITS={len(touched_units)}")
    print(f"CHANGED_STATIC={len(changed_static)}")
    print(f"CHANGED_SHARED={len(changed_shared)}")

    if args.dry_run:
        print(f"DRY_RUN_UNITS={sorted(touched_units)}")
        return 0

    protected_status: dict[str, str] = dict(state.get("protected_sync_status") or {})
    results: dict[str, str] = {}
    synced_unit_files: dict[str, list[str]] = {}

    shared_updated = sync_shared_code(
        repo_root, base_sha, upstream_sha, changed_shared, protected_patterns, conflicts
    )

    for uid in sorted(touched_units):
        status = sync_single_unit(
            repo_root=repo_root,
            unit_id=uid,
            base_ref=base_sha,
            upstream_ref=upstream_sha,
            base_files=base_units.get(uid, []),
            head_files=head_units.get(uid, []),
            upstream_files=upstream_units.get(uid, []),
            protected_patterns=protected_patterns,
            conflicts=conflicts,
            protected_status=protected_status,
        )
        results[uid] = status
        if status in {"UPDATED", "MERGED_NOX_SAFE"}:
            synced_unit_files[uid] = upstream_units.get(uid, head_units.get(uid, []))

    if changed_static:
        sync_static_assets(repo_root, base_sha, upstream_sha, changed_static, protected_patterns)

    if not args.skip_tsc and (repo_root / "node_modules" / ".bin" / "tsc").is_file():
        isolated_tsc = isolate_tsc_failures(
            repo_root, head_units, synced_unit_files, conflicts, upstream_sha
        )
        for uid in isolated_tsc:
            results[uid] = "COMPILE_ERROR_ISOLATED"

    state["last_synced_upstream"] = upstream_sha
    state["deferred_conflicts"] = conflicts
    state["protected_sync_status"] = protected_status
    state_path.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    conflicts_path.write_text(json.dumps(conflicts, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    status_out = lu.run_git(["status", "--porcelain"], cwd=repo_root, check=True).stdout.strip()
    if not status_out:
        print("SYNC_RESULT=NO_CHANGES_AFTER_FILTER")
        set_github_output("synced", "false")
        set_github_output("has_conflicts", str(bool(conflicts)).lower())
        set_github_output("conflict_count", str(len(conflicts)))
        set_github_output("should_pulse", "false")
        return 0

    lu.run_git(["add", "-A"], cwd=repo_root, check=True)
    # Never commit generated multisrc TS files in plugins/*/*[*]*.ts (should stay gitignored)
    commit_msg = f"chore(sync): sync LNReader upstream ({upstream_sha[:12]})"
    lu.run_git(["commit", "-m", commit_msg], cwd=repo_root, check=True)
    print(f"COMMITTED={commit_msg}")

    if args.push:
        push_res = lu.run_git(["push", "origin", "HEAD:main"], cwd=repo_root, check=False)
        if push_res.returncode != 0:
            err = push_res.stderr.lower()
            if "non-fast-forward" in err or "fetch first" in err or "rejected" in err:
                print("Push race detected; retrying upstream sync.", file=sys.stderr)
                return EXIT_PUSH_RACE
            print(f"Push failed: {push_res.stderr}", file=sys.stderr)
            return 1
        print("PUSH_RESULT=PASS")

    write_summary(
        repo_root,
        base_sha=base_sha,
        upstream_sha=upstream_sha,
        results=results,
        conflicts=conflicts,
        shared_updated=shared_updated,
        dry_run=False,
    )

    if conflicts:
        print(f"::warning::Isolated {len(conflicts)} conflict(s) in .github/sync-conflicts.json")

    set_github_output("synced", "true")
    set_github_output("has_conflicts", str(bool(conflicts)).lower())
    set_github_output("conflict_count", str(len(conflicts)))
    set_github_output("should_pulse", "true")
    print(f"SYNC_RESULT=SYNCED ({len(results)} units processed)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
