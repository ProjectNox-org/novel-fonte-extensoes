#!/usr/bin/env python3
"""
ci_guard.py - 3-layer CI resilience guard for Project Nox extension repos.

Layers:
  1. Build isolation: distinguish isolated extension build failures from fatal
     infrastructure / shared-library failures so healthy extensions still publish.
  2. Circuit breaker: abort publication when failed extensions exceed thresholds
     (default: > 5 modules OR > 5% of catalog) or when 0 new artifacts were built
     while changes were expected.
  3. Visibility: maintain ONE deduplicated GitHub Issue (label: ci-broken-extension)
     listing broken modules, error snippets, recent shared-lib commits, and the
     Actions run URL; auto-close the issue once failed_count returns to 0.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

DEFAULT_MAX_FAILED_ABS = 5
DEFAULT_MAX_FAILED_PCT = 5.0
ISSUE_LABEL = "ci-broken-extension"
ISSUE_LABEL_COLOR = "d93f0b"
ISSUE_TITLE = "[CI] Extensões com falha de build (mantidas na versão anterior)"

# Any match here means infrastructure / signing / network / daemon / root Gradle
# broke — MUST fail loudly and NEVER be masked as an isolated extension failure.
GRADLE_FATAL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("disk_full", re.compile(r"No space left on device", re.I)),
    (
        "oom",
        re.compile(
            r"OutOfMemoryError|Java heap space|Metaspace|GC overhead limit exceeded|Cannot allocate memory",
            re.I,
        ),
    ),
    (
        "daemon_crash",
        re.compile(
            r"Gradle build daemon disappeared|Daemon has been stopped|Unable to start the daemon process",
            re.I,
        ),
    ),
    (
        "signing_or_keystore",
        re.compile(
            r"Keystore was tampered with|Password verification failed|signingkey\.jks.*(?:No such file|not found|cannot be read)|Failed to read key|Invalid keystore format|KeystoreException|UnrecoverableKeyException",
            re.I,
        ),
    ),
    (
        "network_or_dependency_download",
        re.compile(
            r"Received status code (?:429|500|502|503|504)|Too Many Requests|Connection reset|Read timed out|UnknownHostException|Could not HEAD 'https?://|Could not get resource 'https?://",
            re.I,
        ),
    ),
    (
        "shared_module_resolution",
        re.compile(r"Could not resolve all files for configuration ':(?:core|common|compiler|lib|lib-multisrc)\b", re.I),
    ),
    (
        "root_gradle_failure",
        re.compile(r"Project with path ':src:[^']+' could not be found|Settings file .* line:", re.I),
    ),
]

TASK_FAILED_RE = re.compile(
    r"^>\s*Task\s+:([A-Za-z0-9_.\-:]+)\s+FAILED\b",
    re.MULTILINE,
)
EXECUTION_FAILED_RE = re.compile(
    r"Execution failed for task\s+':([A-Za-z0-9_.\-:]+)'",
)
SRC_TASK_RE = re.compile(r"^src:([^:\s]+):([^:\s]+):([^:\s]+)$")
SHARED_TASK_RE = re.compile(r"^(?:lib|lib-multisrc|core|common|compiler|extensions-lib|stub):")
KOTLIN_ERR_RE = re.compile(
    r"^(?:e:\s+file://|.*error:|.*Execution failed|.*FAILURE:|.*Violation|.*Spotless|.*Lint found|.*R8:|.*Missing class)",
    re.I,
)

NOVEL_FATAL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("disk_full", re.compile(r"No space left on device|ENOSPC", re.I)),
    (
        "oom",
        re.compile(r"JavaScript heap out of memory|ENOMEM|Allocation failed|OutOfMemoryError", re.I),
    ),
    (
        "missing_toolchain_or_deps",
        re.compile(r"Cannot find module '(?!\./|\.\./|@plugins/)|command not found|ENOENT:.*node_modules", re.I),
    ),
    (
        "shared_lib_error",
        re.compile(r"(?:^|\s)(?:src/libs|plugins/multisrc)/[^\s:(]+.*(?:error TS\d+|SyntaxError)", re.I),
    ),
]
NOVEL_TSC_PLUGIN_ERR_RE = re.compile(r"plugins/([^/\s]+)/([^/\s:(]+\.ts)\b[^\n]*error\s+TS\d+:\s*([^\n]+)")
NOVEL_JS_PLUGIN_ERR_RE = re.compile(r"\.js/plugins/([^/\s]+)/([^/\s:(]+\.js)\b")


def _truncate(text: str, limit: int = 480) -> str:
    clean = " | ".join(line.strip() for line in text.splitlines() if line.strip())
    if len(clean) <= limit:
        return clean
    return clean[: limit - 3] + "..."


def _append_output(path: str | None, key: str, value: str) -> None:
    if not path:
        return
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(f"{key}={value}\n")


def _write_summary(markdown: str) -> None:
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary_path:
        return
    with open(summary_path, "a", encoding="utf-8") as fh:
        fh.write(markdown + "\n")


def _extract_module_error_snippet(log_text: str, lang: str, ext: str, task: str) -> str:
    needle = f"src/{lang}/{ext}"
    hits: list[str] = []
    for line in log_text.splitlines():
        if needle in line and (KOTLIN_ERR_RE.search(line) or "e: " in line):
            hits.append(line.strip())
        elif f":{lang}:{ext}:" in line and ("FAILED" in line or "error" in line.lower()):
            hits.append(line.strip())
        if len(hits) >= 4:
            break
    if not hits:
        hits = [f"Task {task} failed"]
    return _truncate("\n".join(hits))


def analyze_gradle_log(
    log_text: str,
    chunk: str,
    exit_code: int,
    requested_modules: list[str] | None = None,
) -> dict[str, Any]:
    """Classify a Gradle run log into healthy, isolated extension failures, or fatal infra failures."""
    result: dict[str, Any] = {
        "chunk": str(chunk),
        "exit_code": int(exit_code),
        "fatal": False,
        "fatal_reasons": [],
        "failures": [],
        "requested_modules": requested_modules or [],
    }
    if exit_code == 0:
        return result

    fatal_reasons: list[str] = []
    for name, pattern in GRADLE_FATAL_PATTERNS:
        m = pattern.search(log_text)
        if m:
            fatal_reasons.append(f"{name}: {m.group(0)[:160]}")

    failed_tasks = list(dict.fromkeys(TASK_FAILED_RE.findall(log_text) + EXECUTION_FAILED_RE.findall(log_text)))
    failures_by_mod: dict[str, dict[str, Any]] = {}
    shared_failed: list[str] = []
    unknown_failed: list[str] = []

    for task_path in failed_tasks:
        m_src = SRC_TASK_RE.match(task_path)
        if m_src:
            lang, ext, task_name = m_src.group(1), m_src.group(2), m_src.group(3)
            mod = f"{lang}.{ext}"
            if mod not in failures_by_mod:
                failures_by_mod[mod] = {
                    "module": mod,
                    "unit": f"src/{lang}/{ext}",
                    "lang": lang,
                    "ext": ext,
                    "chunk": str(chunk),
                    "task": f":src:{lang}:{ext}:{task_name}",
                    "error_summary": _extract_module_error_snippet(log_text, lang, ext, task_name),
                }
            elif task_name not in failures_by_mod[mod]["task"]:
                failures_by_mod[mod]["task"] += f", :{task_name}"
        elif SHARED_TASK_RE.match(task_path):
            shared_failed.append(f":{task_path}")
        else:
            unknown_failed.append(f":{task_path}")

    if shared_failed:
        fatal_reasons.append(f"shared_module_failed: {', '.join(shared_failed[:10])}")
    if unknown_failed:
        fatal_reasons.append(f"non_extension_task_failed: {', '.join(unknown_failed[:10])}")
    if not failures_by_mod and not fatal_reasons:
        fatal_reasons.append(f"unclassified_gradle_failure (exit={exit_code})")

    result["failures"] = sorted(failures_by_mod.values(), key=lambda x: x["module"])
    result["fatal_reasons"] = fatal_reasons
    result["fatal"] = bool(fatal_reasons)
    return result


def evaluate_circuit_breaker(
    report_files: list[Path],
    total_catalog_count: int,
    expected_built_count: int = 0,
    actual_built_count: int = 0,
    max_failed_abs: int = DEFAULT_MAX_FAILED_ABS,
    max_failed_pct: float = DEFAULT_MAX_FAILED_PCT,
) -> dict[str, Any]:
    """Aggregate chunk reports and decide whether partial publication is safe."""
    fatal_reasons: list[str] = []
    failures_by_mod: dict[str, dict[str, Any]] = {}

    for rf in report_files:
        try:
            data = json.loads(rf.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            fatal_reasons.append(f"invalid_report_file {rf.name}: {exc}")
            continue
        if data.get("fatal"):
            reasons = data.get("fatal_reasons") or ["unknown fatal error"]
            for r in reasons:
                fatal_reasons.append(f"chunk {data.get('chunk', '?')}: {r}")
        for f in data.get("failures", []):
            mod = f.get("module")
            if isinstance(mod, str) and mod:
                failures_by_mod[mod] = f

    failures = sorted(failures_by_mod.values(), key=lambda x: x["module"])
    failed_count = len(failures)
    denom = max(int(total_catalog_count), 1)
    failed_pct = round((failed_count * 100.0) / denom, 2) if failed_count else 0.0

    breaker_reasons: list[str] = []
    if fatal_reasons:
        breaker_reasons.append("fatal_infra_failure")
    if failed_count > 0:
        if failed_count > max_failed_abs:
            breaker_reasons.append(f"failed_count={failed_count} > max_failed_abs={max_failed_abs}")
        if failed_pct > max_failed_pct:
            breaker_reasons.append(f"failed_pct={failed_pct}% > max_failed_pct={max_failed_pct}%")
    if expected_built_count > 0 and actual_built_count == 0:
        breaker_reasons.append(
            f"zero_artifacts_built (expected_built={expected_built_count}, actual_built={actual_built_count})"
        )

    allow_publish = not breaker_reasons
    return {
        "allow_publish": allow_publish,
        "failed_count": failed_count,
        "failed_modules": [f["module"] for f in failures],
        "failures": failures,
        "total_catalog_count": int(total_catalog_count),
        "failed_pct": failed_pct,
        "expected_built_count": int(expected_built_count),
        "actual_built_count": int(actual_built_count),
        "max_failed_abs": int(max_failed_abs),
        "max_failed_pct": float(max_failed_pct),
        "fatal_reasons": fatal_reasons,
        "breaker_reasons": breaker_reasons,
    }


def detect_recent_shared_lib_commits(
    repo_root: Path,
    shared_paths: list[str],
    limit: int = 5,
) -> list[str]:
    existing = [p for p in shared_paths if (repo_root / p).exists()]
    if not existing:
        return []
    try:
        out = subprocess.check_output(
            ["git", "log", f"-n{limit}", "--stat=90", "--pretty=format:COMMIT %h %s", "--", *existing],
            cwd=str(repo_root),
            text=True,
            stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.CalledProcessError):
        return []
    commits: list[str] = []
    cur: list[str] = []
    for line in out.splitlines():
        if line.startswith("COMMIT "):
            if cur:
                commits.append(" — ".join(cur))
            cur = [line.removeprefix("COMMIT ").strip()]
        elif "|" in line and len(cur) < 4:
            cur.append(line.split("|", 1)[0].strip())
    if cur:
        commits.append(" — ".join(cur))
    return commits


def build_issue_body(
    report: dict[str, Any],
    repo_name: str,
    run_url: str,
    shared_commits: list[str],
) -> str:
    failures = report.get("failures", [])
    total = report.get("total_catalog_count", 0)
    pct = report.get("failed_pct", 0.0)
    lines = [
        f"O CI de `{repo_name}` isolou **{len(failures)}** extensão(ões) com falha de build ({pct}% de {total}) e **manteve a última versão válida no catálogo** para não congelar as demais.",
        "",
        f"- **Run do Actions:** {run_url}",
        f"- **Circuit Breaker:** `max_failed_abs={report.get('max_failed_abs')}`, `max_failed_pct={report.get('max_failed_pct')}%`",
        "",
        "### Extensões afetadas",
        "",
        "| Extensão | Chunk / Task | Resumo do erro |",
        "|---|---|---|",
    ]
    for f in failures:
        mod = str(f.get("unit") or f.get("module") or "?")
        chunk_task = f"chunk `{f.get('chunk', '?')}` · `{f.get('task', '?')}`"
        err = str(f.get("error_summary", "")).replace("|", "\\|").replace("\n", " ")
        lines.append(f"| `{mod}` | {chunk_task} | {err[:280]} |")

    if shared_commits:
        lines.extend(["", "### Commits recentes em libs compartilhadas (possível causa)"])
        for c in shared_commits:
            lines.append(f"- `{c}`")

    lines.extend([
        "",
        "_Esta issue é atualizada automaticamente em um único lugar e será fechada assim que um run voltar a ter `failed_count == 0`._",
    ])
    return "\n".join(lines)


def _gh_request(method: str, url: str, token: str, payload: dict[str, Any] | None = None) -> tuple[int, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "project-nox-ci-guard",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="ignore")
        return exc.code, body


def sync_issue(
    report: dict[str, Any],
    repo_name: str,
    run_url: str,
    token: str,
    shared_paths: list[str],
    repo_root: Path,
) -> str:
    """Create/update the single deduplicated CI issue, or close it when failed_count == 0."""
    api_base = f"https://api.github.com/repos/{repo_name}"
    label_q = urllib.parse.quote(ISSUE_LABEL, safe="")
    status, issues = _gh_request("GET", f"{api_base}/issues?state=open&labels={label_q}&per_page=20", token)
    if status != 200 or not isinstance(issues, list):
        print(f"::warning::Failed to query GitHub issues (HTTP {status}): {str(issues)[:200]}")
        return "error_query"

    open_issue = next((i for i in issues if "pull_request" not in i), None)
    failed_count = int(report.get("failed_count", 0))

    if failed_count == 0:
        if open_issue is None:
            print("ISSUE_SYNC=NO_OPEN_ISSUE")
            return "noop"
        num = open_issue["number"]
        _gh_request(
            "POST",
            f"{api_base}/issues/{num}/comments",
            token,
            {"body": f"Todas as extensões voltaram a compilar sem falhas (`failed_count = 0`) no run {run_url}. Fechando automaticamente."},
        )
        c_status, c_body = _gh_request(
            "PATCH",
            f"{api_base}/issues/{num}",
            token,
            {"state": "closed", "state_reason": "completed"},
        )
        if c_status == 200:
            print(f"ISSUE_SYNC=CLOSED #{num}")
            return f"closed:#{num}"
        print(f"::warning::Failed to close issue #{num} (HTTP {c_status}): {str(c_body)[:200]}")
        return "error_close"

    # Ensure label exists (422 = already exists)
    _gh_request(
        "POST",
        f"{api_base}/labels",
        token,
        {
            "name": ISSUE_LABEL,
            "color": ISSUE_LABEL_COLOR,
            "description": "Extensões isoladas pelo CI com falha de build (mantidas na versão anterior)",
        },
    )

    shared_commits = detect_recent_shared_lib_commits(repo_root, shared_paths)
    body = build_issue_body(report, repo_name, run_url, shared_commits)

    if open_issue is not None:
        num = open_issue["number"]
        u_status, u_body = _gh_request(
            "PATCH",
            f"{api_base}/issues/{num}",
            token,
            {"title": ISSUE_TITLE, "body": body, "labels": [ISSUE_LABEL]},
        )
        if u_status == 200:
            print(f"ISSUE_SYNC=UPDATED #{num}")
            return f"updated:#{num}"
        print(f"::warning::Failed to update issue #{num} (HTTP {u_status}): {str(u_body)[:200]}")
        return "error_update"

    c_status, c_body = _gh_request(
        "POST",
        f"{api_base}/issues",
        token,
        {"title": ISSUE_TITLE, "body": body, "labels": [ISSUE_LABEL]},
    )
    if c_status in (200, 201) and isinstance(c_body, dict):
        num = c_body.get("number")
        print(f"ISSUE_SYNC=CREATED #{num}")
        return f"created:#{num}"
    print(f"::warning::Failed to create issue (HTTP {c_status}): {str(c_body)[:200]}")
    return "error_create"


def _run_cmd_capture(cmd: list[str], cwd: Path) -> tuple[int, str]:
    proc = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True)
    combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
    return proc.returncode, combined


def _check_novel_fatal(log_text: str) -> list[str]:
    reasons: list[str] = []
    for name, pat in NOVEL_FATAL_PATTERNS:
        m = pat.search(log_text)
        if m:
            reasons.append(f"{name}: {m.group(0)[:160]}")
    return reasons


def build_novel_isolated(repo_root: Path, out_path: Path) -> int:
    """Run LNReader plugin build with per-plugin quarantine fallback on isolated plugin errors."""
    report: dict[str, Any] = {
        "chunk": "novel-all",
        "exit_code": 0,
        "fatal": False,
        "fatal_reasons": [],
        "failures": [],
    }

    rc, out = _run_cmd_capture(["npm", "run", "build:full"], repo_root)
    if rc == 0:
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print("NOVEL_BUILD=OK (0 failures)")
        return 0

    print(out[-4000:])
    fatal = _check_novel_fatal(out)
    if fatal:
        report.update({"exit_code": rc, "fatal": True, "fatal_reasons": fatal})
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"::error::Novel build failed with fatal infra error: {fatal}")
        return 1

    # Attempt isolated quarantine ONLY for plugins/<lang>/<file>.ts errors
    failures: dict[str, dict[str, Any]] = {}
    quarantine_dir = Path(tempfile.mkdtemp(prefix="novel-quarantine-"))
    moved: list[tuple[Path, Path]] = []
    try:
        # 1) Compile step
        for _attempt in range(1, 12):
            c_rc, c_out = _run_cmd_capture(["npm", "run", "build:compile"], repo_root)
            if c_rc == 0:
                break
            c_fatal = _check_novel_fatal(c_out)
            if c_fatal:
                report.update({"exit_code": c_rc, "fatal": True, "fatal_reasons": c_fatal})
                out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
                return 1
            matches = NOVEL_TSC_PLUGIN_ERR_RE.findall(c_out)
            if not matches:
                report.update({"exit_code": c_rc, "fatal": True, "fatal_reasons": ["unclassified_tsc_failure"]})
                out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
                return 1
            newly_moved = 0
            for lang, fname, msg in matches:
                src = repo_root / "plugins" / lang / fname
                if src.is_file():
                    dst = quarantine_dir / f"{lang}__{fname}"
                    shutil.move(str(src), str(dst))
                    moved.append((src, dst))
                    mod = f"{lang}/{fname}"
                    failures[mod] = {
                        "module": mod,
                        "unit": f"plugins/{lang}/{fname}",
                        "lang": lang,
                        "ext": fname.removesuffix(".ts"),
                        "chunk": "novel-tsc",
                        "task": "build:compile",
                        "error_summary": _truncate(msg),
                    }
                    # Also remove any stale compiled JS so manifest doesn't read it
                    stale_js = repo_root / ".js" / "plugins" / lang / fname.replace(".ts", ".js")
                    stale_js.unlink(missing_ok=True)
                    newly_moved += 1
            if newly_moved == 0:
                report.update({"exit_code": c_rc, "fatal": True, "fatal_reasons": ["tsc_retry_stalled"]})
                out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
                return 1
        else:
            report.update({"exit_code": 1, "fatal": True, "fatal_reasons": ["tsc_quarantine_limit_exceeded"]})
            out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
            return 1

        # 2) Manifest step
        for _attempt in range(1, 12):
            m_rc, m_out = _run_cmd_capture(["npm", "run", "build:manifest"], repo_root)
            if m_rc == 0:
                break
            m_fatal = _check_novel_fatal(m_out)
            if m_fatal:
                report.update({"exit_code": m_rc, "fatal": True, "fatal_reasons": m_fatal})
                out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
                return 1
            js_hits = NOVEL_JS_PLUGIN_ERR_RE.findall(m_out)
            if not js_hits:
                report.update({"exit_code": m_rc, "fatal": True, "fatal_reasons": ["unclassified_manifest_failure"]})
                out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
                return 1
            lang, js_name = js_hits[-1]
            js_path = repo_root / ".js" / "plugins" / lang / js_name
            if not js_path.is_file():
                report.update({"exit_code": m_rc, "fatal": True, "fatal_reasons": [f"manifest_retry_stalled:{lang}/{js_name}"]})
                out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
                return 1
            js_path.unlink()
            mod = f"{lang}/{js_name.removesuffix('.js')}.ts"
            failures[mod] = {
                "module": mod,
                "unit": f"plugins/{mod}",
                "lang": lang,
                "ext": js_name.removesuffix(".js"),
                "chunk": "novel-manifest",
                "task": "build:manifest",
                "error_summary": _truncate(m_out[-500:]),
            }
        else:
            report.update({"exit_code": 1, "fatal": True, "fatal_reasons": ["manifest_quarantine_limit_exceeded"]})
            out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
            return 1

        report["failures"] = sorted(failures.values(), key=lambda x: x["module"])
        for f in report["failures"]:
            print(f"::warning::Isolated novel plugin failure ({f['unit']}): {f['error_summary']}")
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        return 0
    finally:
        for src, dst in moved:
            if dst.exists() and not src.exists():
                shutil.move(str(dst), str(src))
        shutil.rmtree(quarantine_dir, ignore_errors=True)


def cmd_parse_gradle(args: argparse.Namespace) -> int:
    log_text = Path(args.log).read_text(encoding="utf-8", errors="replace")
    requested = args.modules.split() if args.modules else []
    report = analyze_gradle_log(log_text, args.chunk, args.exit_code, requested)
    Path(args.out).write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    if report["fatal"]:
        for reason in report["fatal_reasons"]:
            print(f"::error::[CI Guard] Fatal failure in chunk {args.chunk}: {reason}")
        return args.exit_code if args.exit_code != 0 else 1

    if report["failures"]:
        for f in report["failures"]:
            print(f"::warning::[CI Guard] Isolated failure in {f['unit']} (will preserve previous APK): {f['error_summary']}")
    else:
        print(f"CI_GUARD_CHUNK_{args.chunk}=OK (0 failures)")
    return 0


def cmd_aggregate(args: argparse.Namespace) -> int:
    root = Path(args.reports_dir)
    report_files = sorted(root.glob(args.pattern)) if root.is_dir() else []
    report = evaluate_circuit_breaker(
        report_files=report_files,
        total_catalog_count=args.total_count,
        expected_built_count=args.expected_built,
        actual_built_count=args.actual_built,
        max_failed_abs=args.max_abs,
        max_failed_pct=args.max_pct,
    )
    Path(args.out).write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    gh_out = os.environ.get("GITHUB_OUTPUT")
    _append_output(gh_out, "allow_publish", "true" if report["allow_publish"] else "false")
    _append_output(gh_out, "failed_count", str(report["failed_count"]))
    _append_output(gh_out, "failed_modules", json.dumps(report["failed_modules"]))

    summary = [
        "### CI Guard — Resultado da Blindagem",
        f"- **Extensões com falha isolada:** `{report['failed_count']}` ({report['failed_pct']}% de `{report['total_catalog_count']}`)",
        f"- **Limite do Circuit Breaker:** `<= {report['max_failed_abs']}` e `<= {report['max_failed_pct']}%`",
        f"- **Artefatos novos gerados:** `{report['actual_built_count']}` (esperados: `{report['expected_built_count']}`)",
        f"- **Publicação liberada:** `{'SIM' if report['allow_publish'] else 'BLOQUEADA'}`",
    ]
    if report["failures"]:
        summary.append("")
        summary.append("Extensões mantidas na versão anterior:")
        for f in report["failures"]:
            summary.append(f"- `{f['unit']}` — {f['error_summary'][:180]}")
    if report["breaker_reasons"] or report["fatal_reasons"]:
        summary.append("")
        summary.append("Motivos de bloqueio:")
        for r in report["fatal_reasons"] + report["breaker_reasons"]:
            summary.append(f"- `{r}`")
    _write_summary("\n".join(summary))

    if not report["allow_publish"]:
        print(f"::error::[CI Guard] CIRCUIT BREAKER TRIPPED: {report['breaker_reasons']} | fatal={report['fatal_reasons']}")
        return 1
    if report["failed_count"] > 0:
        print(
            f"::warning::[CI Guard] Publishing healthy extensions while preserving {report['failed_count']} failed module(s): "
            f"{', '.join(report['failed_modules'])}"
        )
    else:
        print("CI_GUARD_AGGREGATE=OK (0 failures)")
    return 0


def cmd_sync_issue(args: argparse.Namespace) -> int:
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    repo_name = os.environ.get("GITHUB_REPOSITORY") or args.repo
    if not token or not repo_name:
        print("::warning::[CI Guard] Missing GH_TOKEN or GITHUB_REPOSITORY; skipping issue sync.")
        return 0
    report = json.loads(Path(args.report).read_text(encoding="utf-8"))
    server = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
    run_id = os.environ.get("GITHUB_RUN_ID", "")
    run_url = f"{server}/{repo_name}/actions/runs/{run_id}" if run_id else f"{server}/{repo_name}/actions"
    shared_paths = [p for p in args.shared_paths.split(",") if p.strip()]
    sync_issue(report, repo_name, run_url, token, shared_paths, Path(args.repo_root))
    return 0


def cmd_build_novel(args: argparse.Namespace) -> int:
    return build_novel_isolated(Path(args.repo_root), Path(args.out))


def main() -> int:
    parser = argparse.ArgumentParser(description="Project Nox 3-layer CI resilience guard")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_gradle = sub.add_parser("parse-gradle")
    p_gradle.add_argument("--log", required=True)
    p_gradle.add_argument("--chunk", required=True)
    p_gradle.add_argument("--exit-code", type=int, required=True)
    p_gradle.add_argument("--modules", default="")
    p_gradle.add_argument("--out", required=True)
    p_gradle.set_defaults(func=cmd_parse_gradle)

    p_novel = sub.add_parser("build-novel-isolated")
    p_novel.add_argument("--repo-root", default=".")
    p_novel.add_argument("--out", required=True)
    p_novel.set_defaults(func=cmd_build_novel)

    p_agg = sub.add_parser("aggregate-and-check")
    p_agg.add_argument("--reports-dir", required=True)
    p_agg.add_argument("--pattern", default="failed-modules*.json")
    p_agg.add_argument("--total-count", type=int, required=True)
    p_agg.add_argument("--expected-built", type=int, default=0)
    p_agg.add_argument("--actual-built", type=int, default=0)
    p_agg.add_argument("--max-abs", type=int, default=int(os.environ.get("CI_GUARD_MAX_FAILED_ABS", DEFAULT_MAX_FAILED_ABS)))
    p_agg.add_argument("--max-pct", type=float, default=float(os.environ.get("CI_GUARD_MAX_FAILED_PCT", DEFAULT_MAX_FAILED_PCT)))
    p_agg.add_argument("--out", required=True)
    p_agg.set_defaults(func=cmd_aggregate)

    p_issue = sub.add_parser("sync-issue")
    p_issue.add_argument("--report", required=True)
    p_issue.add_argument("--repo", default="")
    p_issue.add_argument("--repo-root", default=".")
    p_issue.add_argument("--shared-paths", default="lib,lib-multisrc,core")
    p_issue.set_defaults(func=cmd_sync_issue)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
