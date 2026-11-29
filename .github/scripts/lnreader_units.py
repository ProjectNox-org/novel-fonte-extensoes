#!/usr/bin/env python3
"""
lnreader_units.py - Shared git, LNReader plugin unit, asset, and SemVer helpers.

Used by sync-upstream.py and check-consistency.py so unit classification,
protected-path matching, and version downgrade checks share one source of truth.
"""

from __future__ import annotations

import json
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

GENERATED_MULTISRC_RE = re.compile(r"^plugins/[^/]+/[^/]*\[[^\]]+\].*\.ts$")
STANDALONE_TS_RE = re.compile(r"^plugins/([^/]+)/([^/]+?)(?:\.broken)?\.ts$")
MULTISRC_RE = re.compile(r"^plugins/multisrc/([^/]+)/")
STATIC_REF_RE = re.compile(r"""['"](?:public/static/|/?src/|multisrc/)([A-Za-z0-9_./+\-]+\.(?:png|webp|jpg|jpeg|svg|js|css))['"]""")

TS_ID_RE = re.compile(r"""^\s*(?:readonly\s+|public\s+|private\s+)?id\s*[:=]\s*['"]([^'"]+)['"]""", re.M)
TS_VERSION_RE = re.compile(r"""^\s*(?:readonly\s+|public\s+|private\s+)?version\s*[:=]\s*['"]([^'"]+)['"]""", re.M)
BASE_VERSION_EXPR_RE = re.compile(r"""this\.version\s*=\s*['"`]([^'"`\n]+)['"`]""")
SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$")

INFRA_PREFIXES = (
    ".github/",
    "README.md",
    "NOTICE",
)

SHARED_CODE_PATHS = (
    "src/",
    "scripts/",
    "docs/",
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.production.json",
    "eslint.config.js",
    ".prettierrc.js",
    ".prettierignore",
    ".gitignore",
    "BLACKLIST.json",
    "plugins/multisrc/generate-multisrc-plugins.js",
)


@dataclass(frozen=True)
class SemVer:
    """Parsed semantic version supporting comparison without external deps."""

    major: int
    minor: int
    patch: int
    prerelease: tuple[tuple[int, int | str], ...] = ()

    @classmethod
    def parse(cls, raw: str) -> SemVer | None:
        """Parse a SemVer string like '1.2.3' or '1.2.3-beta.1'."""
        match = SEMVER_RE.match((raw or "").strip())
        if not match:
            return None
        pre_raw = match.group(4)
        pre_parts: list[tuple[int, int | str]] = []
        if pre_raw:
            for token in pre_raw.split("."):
                if token.isdigit():
                    pre_parts.append((0, int(token)))
                else:
                    pre_parts.append((1, token))
        return cls(
            major=int(match.group(1)),
            minor=int(match.group(2)),
            patch=int(match.group(3)),
            prerelease=tuple(pre_parts),
        )

    def sort_key(self) -> tuple:
        """Return a comparable tuple where release > pre-release."""
        is_release = 1 if not self.prerelease else 0
        return (self.major, self.minor, self.patch, is_release, self.prerelease)

    def __lt__(self, other: object) -> bool:
        if not isinstance(other, SemVer):
            return NotImplemented
        return self.sort_key() < other.sort_key()

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, SemVer):
            return NotImplemented
        return self.sort_key() == other.sort_key()


def run_git(
    args: Iterable[str],
    *,
    cwd: Path | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    """Execute a git command with UTF-8 decoding."""
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=check,
    )


def git_read_file(ref: str, rel_path: str, *, cwd: Path | None = None) -> str | None:
    """Read file contents at a given git ref, returning None if absent."""
    res = run_git(["show", f"{ref}:{rel_path}"], cwd=cwd, check=False)
    if res.returncode != 0:
        return None
    return res.stdout


def git_list_tree(ref: str, prefix: str = "", *, cwd: Path | None = None) -> list[str]:
    """List blob paths under a git ref (optionally filtered by path prefix)."""
    cmd = ["ls-tree", "-r", "--name-only", ref]
    if prefix:
        cmd.extend(["--", prefix])
    res = run_git(cmd, cwd=cwd, check=False)
    if res.returncode != 0:
        return []
    return [line.strip() for line in res.stdout.splitlines() if line.strip()]


def load_protected_patterns(path: Path) -> list[str]:
    """Read `.github/nox-protected.txt`, stripping comments and blank lines."""
    if not path.is_file():
        return list(INFRA_PREFIXES)
    patterns: list[str] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        patterns.append(line.rstrip("/") if not line.endswith("/") else line)
    return patterns


def is_infra_path(rel_path: str) -> bool:
    """Return True if path belongs to Nox infrastructure/branding."""
    return any(
        rel_path == p or (p.endswith("/") and rel_path.startswith(p))
        for p in INFRA_PREFIXES
    )


def is_protected_path(rel_path: str, patterns: Iterable[str]) -> bool:
    """Return True if a file path matches any pattern in nox-protected.txt."""
    for pat in patterns:
        if pat.endswith("/"):
            if rel_path.startswith(pat):
                return True
        elif rel_path == pat or rel_path.startswith(f"{pat}/"):
            return True
    return False


def unit_id_for_path(rel_path: str) -> str | None:
    """
    Map a plugin source path to its logical unit identifier.

    - Standalone plugin: `plugins/<lang>/<name>.ts` or `.broken.ts` -> `plugins/<lang>/<name>`
    - Multisrc theme: `plugins/multisrc/<theme>/...` -> `plugins/multisrc/<theme>`
    - Generated multisrc `[theme].ts`: ignored (returns None).
    """
    if GENERATED_MULTISRC_RE.match(rel_path):
        return None
    m_multi = MULTISRC_RE.match(rel_path)
    if m_multi:
        return f"plugins/multisrc/{m_multi.group(1)}"
    m_single = STANDALONE_TS_RE.match(rel_path)
    if m_single:
        lang, stem = m_single.group(1), m_single.group(2)
        if lang == "multisrc":
            return None
        return f"plugins/{lang}/{stem}"
    return None


def is_unit_protected(unit_id: str, patterns: Iterable[str]) -> bool:
    """Return True if the unit or any of its files matches nox-protected.txt."""
    for pat in patterns:
        norm = pat.removesuffix(".broken.ts").removesuffix(".ts").rstrip("/")
        if norm == unit_id or unit_id.startswith(f"{norm}/"):
            return True
    return False


def discover_units_in_files(paths: Iterable[str]) -> dict[str, list[str]]:
    """Group tracked plugin paths by logical unit identifier."""
    units: dict[str, list[str]] = {}
    for rel_path in sorted(set(paths)):
        uid = unit_id_for_path(rel_path)
        if not uid:
            continue
        units.setdefault(uid, []).append(rel_path)
    return units


def discover_units_at_ref(ref: str, *, cwd: Path | None = None) -> dict[str, list[str]]:
    """Discover all logical plugin units in git tree `ref`."""
    return discover_units_in_files(git_list_tree(ref, "plugins", cwd=cwd))


def discover_units_in_worktree(repo_root: Path) -> dict[str, list[str]]:
    """Discover all logical plugin units currently on disk inside `plugins/`."""
    plugins_dir = repo_root / "plugins"
    if not plugins_dir.is_dir():
        return {}
    rel_paths = [
        p.relative_to(repo_root).as_posix()
        for p in sorted(plugins_dir.rglob("*"))
        if p.is_file()
    ]
    return discover_units_in_files(rel_paths)


def extract_standalone_metadata(ts_text: str) -> tuple[str | None, str | None]:
    """Extract `(id, version)` from a standalone LNReader plugin `.ts` source."""
    m_id = TS_ID_RE.search(ts_text)
    m_ver = TS_VERSION_RE.search(ts_text)
    return (m_id.group(1) if m_id else None, m_ver.group(1) if m_ver else None)


def _extract_multisrc_base_version(template_text: str) -> tuple[str, int] | None:
    """
    Parse base version and patch increment formula from a multisrc `template.ts`.

    Returns `(prefix_major_minor, base_patch)` if deterministic (e.g. `2.4.1`),
    or `(fixed_semver, -1)` for fixed template versions (e.g. `'1.1.4'`).
    """
    m_lit = re.search(r"""this\.version\s*=\s*['"](\d+\.\d+\.\d+)['"]""", template_text)
    if m_lit:
        return (m_lit.group(1), -1)

    m_tpl = re.search(
        r"""this\.version\s*=\s*`([^`]*\$\{[^}]+\}[^`]*)`""",
        template_text,
    )
    if m_tpl:
        expr = m_tpl.group(1)
        m_parts = re.match(r"^(\d+\.\d+)\.\$\{(\d+)\s*\+", expr)
        if m_parts:
            return (m_parts.group(1), int(m_parts.group(2)))
        m_var = re.match(r"^\$\{majorVer\}\.\$\{minorVer\}\.\$\{", expr)
        if m_var:
            m_maj = re.search(r"majorVer\s*=\s*(\d+)", template_text)
            m_min = re.search(r"minorVer\s*=\s*(\d+)", template_text)
            if m_maj and m_min:
                return (f"{m_maj.group(1)}.{m_min.group(1)}", 1)

    m_concat = re.search(
        r"""this\.version\s*=\s*['"](\d+\.\d+)\.['"]\s*\+\s*\((\d+)\s*\+""",
        template_text,
    )
    if m_concat:
        return (m_concat.group(1), int(m_concat.group(2)))
    return None


def extract_unit_versions(
    unit_id: str,
    file_texts: dict[str, str],
) -> dict[str, str]:
    """
    Extract `{plugin_or_source_id: version_string}` for a standalone or multisrc unit.

    Returns an empty dict when version metadata cannot be parsed cleanly.
    """
    versions: dict[str, str] = {}
    if unit_id.startswith("plugins/multisrc/"):
        template_txt = next(
            (v for k, v in file_texts.items() if k.endswith("/template.ts")),
            "",
        )
        sources_txt = next(
            (v for k, v in file_texts.items() if k.endswith("/sources.json")),
            "",
        )
        if not sources_txt:
            return versions
        try:
            sources = json.loads(sources_txt)
        except json.JSONDecodeError:
            return versions
        base_info = _extract_multisrc_base_version(template_txt) if template_txt else None
        for entry in sources if isinstance(sources, list) else []:
            if not isinstance(entry, dict) or not entry.get("id"):
                continue
            sid = str(entry["id"])
            opts = entry.get("options") if isinstance(entry.get("options"), dict) else {}
            inc = (
                opts.get("versionIncrements")
                or opts.get("versionIncrement")
                or entry.get("versionIncrements")
                or 0
            )
            try:
                inc_int = int(inc)
            except (TypeError, ValueError):
                inc_int = 0
            if base_info:
                prefix, base_patch = base_info
                if base_patch < 0:
                    versions[sid] = prefix
                else:
                    versions[sid] = f"{prefix}.{base_patch + inc_int}"
        return versions

    for rel_path, content in file_texts.items():
        if rel_path.endswith(".ts"):
            pid, ver = extract_standalone_metadata(content)
            if pid and ver:
                versions[pid] = ver
    return versions


def find_version_downgrades(
    before_versions: dict[str, str],
    after_versions: dict[str, str],
) -> list[tuple[str, str, str]]:
    """
    Compare version maps and return `(plugin_id, before_ver, after_ver)` downgrades.
    """
    downgrades: list[tuple[str, str, str]] = []
    for pid, before_raw in sorted(before_versions.items()):
        after_raw = after_versions.get(pid)
        if not after_raw:
            continue
        b_sem = SemVer.parse(before_raw)
        a_sem = SemVer.parse(after_raw)
        if b_sem and a_sem and a_sem < b_sem:
            downgrades.append((pid, before_raw, after_raw))
    return downgrades


def extract_static_asset_paths(file_texts: Iterable[str]) -> set[str]:
    """Extract `public/static/...` asset paths referenced by plugin source files."""
    assets: set[str] = set()
    for text in file_texts:
        for match in STATIC_REF_RE.finditer(text):
            raw = match.group(0).strip("'\"")
            if raw.startswith("public/static/"):
                assets.add(raw)
            elif raw.startswith("src/") or raw.startswith("multisrc/"):
                assets.add(f"public/static/{raw}")
            elif raw.startswith("/src/") or raw.startswith("/multisrc/"):
                assets.add(f"public/static{raw}")
    return assets
