#!/usr/bin/env python3
"""
pulse_guard.py - Project Nox Watchdog & Anti-Duplication Pulse Guard (Fail-Closed).

Coordinates the 15-minute cron watchdog and optional recursive pulse triggers:
1. Mode detection: `heartbeat`, `watchdog` (schedule cron), or `manual`.
2. Watchdog liveness guard: if scheduled watchdog fires while another sync run is
   queued/in_progress, skips immediately (WATCHDOG_ALREADY_ALIVE=true).
   FAIL-CLOSED: if querying active runs fails and `--defer-transient` handles
   rate limits/5xx, avoids blind concurrent runs.
3. Optional `--only-on-changes` pulse dispatch: avoids burning CI minutes when
   upstream had zero changes (15-min watchdog cron continues polling safely).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
import random
import re
import subprocess
import sys
import time
from typing import List, Optional, Tuple

# GitHub can leave a run stuck in "queued" with no jobs; after this long it
# is treated as a zombie instead of an active sync that blocks every pulse.
STALE_QUEUED_SECONDS = 30 * 60
# Runs stuck longer than this are ignored so a single hung run cannot kill the chain.
STALE_ACTIVE_SECONDS = 100 * 60


@dataclass
class ActiveRunsResult:
    """Outcome of querying GitHub Actions for active workflow runs."""

    status: str  # "OK" or "FAILED"
    runs: List[int]
    attempts: int
    error: Optional[str] = None
    error_type: Optional[str] = None
    retry_after: Optional[int] = None


def set_github_output(name: str, value: str) -> None:
    """Write a key=value pair to GITHUB_OUTPUT when running inside GitHub Actions."""
    out_file = os.environ.get("GITHUB_OUTPUT")
    if not out_file:
        return
    with open(out_file, "a", encoding="utf-8") as handle:
        handle.write(f"{name}={value}\n")


def classify_github_error(error_msg: str, returncode: int = 1) -> Tuple[str, Optional[int]]:
    """Classify GitHub CLI/API error and extract optional Retry-After seconds."""
    msg = (error_msg or "").lower()
    retry_after: Optional[int] = None

    retry_match = re.search(
        r"(?:retry-after[:=\s]+|retry after\s+|wait\s+)(\d+)",
        error_msg or "",
        re.IGNORECASE,
    )
    if retry_match:
        retry_after = int(retry_match.group(1))

    reset_match = re.search(r"x-ratelimit-reset[:=\s]+(\d+)", error_msg or "", re.IGNORECASE)
    if reset_match:
        delta = int(reset_match.group(1)) - int(time.time())
        if delta > 0:
            retry_after = delta

    if any(
        k in msg
        for k in ("401", "bad credentials", "requires authentication", "authentication failed")
    ) and "rate limit" not in msg:
        return ("AUTH_ERROR", retry_after)

    if any(k in msg for k in ("rate limit", "secondary rate", "429", "too many requests")):
        return ("RATE_LIMIT", retry_after)

    if any(
        k in msg
        for k in ("http 500", "http 502", "http 503", "http 504", "bad gateway", "service unavailable")
    ):
        return ("SERVER_ERROR", retry_after)

    if "could not resolve" in msg or "connection timed out" in msg or "network is unreachable" in msg:
        return ("NETWORK_ERROR", retry_after)

    return ("UNKNOWN" if returncode != 0 else "NONE", retry_after)


def _created_age_seconds(created_at: str) -> Optional[float]:
    """Seconds elapsed since an ISO-8601 timestamp, or None if unparseable."""
    raw = (created_at or "").strip()
    if not raw:
        return None
    try:
        created = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return max(0.0, (datetime.now(timezone.utc) - created).total_seconds())


def get_active_runs(
    workflow_file: str,
    current_run_id: str,
    repo: Optional[str] = None,
    max_retries: int = 3,
    backoff_delays: Optional[List[int]] = None,
    allow_jitter: bool = True,
) -> ActiveRunsResult:
    """Query `gh run list` for queued/in-progress runs other than `current_run_id`."""
    delays = backoff_delays if backoff_delays is not None else [2, 4, 6]
    cmd = [
        "gh", "run", "list",
        "--workflow", workflow_file,
        "--json", "databaseId,status,createdAt",
        "-L", "25",
    ]
    if repo:
        cmd.extend(["-R", repo])

    last_error = ""
    err_type = "UNKNOWN"
    retry_after = None

    for attempt in range(1, max_retries + 1):
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, check=False)
            if res.returncode == 0:
                data = json.loads(res.stdout or "[]")
                active: List[int] = []
                for run in data:
                    rid = str(run.get("databaseId"))
                    status = str(run.get("status", "")).lower()
                    if rid == str(current_run_id):
                        continue
                    # Successor-only: runs created before this one cannot continue the chain.
                    try:
                        if 0 < int(rid) <= int(current_run_id):
                            continue
                    except (TypeError, ValueError):
                        pass
                    if status == "queued":
                        age = _created_age_seconds(str(run.get("createdAt", "")))
                        if age is not None and age > STALE_QUEUED_SECONDS:
                            print(
                                f"[Pulse Guard] IGNORED_STALE_QUEUED run={rid} age={int(age)}s",
                                file=sys.stderr,
                            )
                            continue
                    if status in {
                        "in_progress", "waiting", "requested", "pending",
                    }:
                        age = _created_age_seconds(str(run.get("createdAt", "")))
                        if age is not None and age > STALE_ACTIVE_SECONDS:
                            print(
                                f"[Pulse Guard] IGNORED_STALE_ACTIVE run={rid} age={int(age)}s",
                                file=sys.stderr,
                            )
                            continue
                    if status in {
                        "queued", "in_progress", "waiting", "requested", "pending",
                    }:
                        try:
                            active.append(int(rid))
                        except ValueError:
                            pass
                return ActiveRunsResult(status="OK", runs=active, attempts=attempt)
            last_error = res.stderr.strip() or f"exit code {res.returncode}"
            err_type, retry_after = classify_github_error(last_error, res.returncode)
        except Exception as exc:
            last_error = str(exc)
            err_type, retry_after = classify_github_error(last_error)

        if err_type == "AUTH_ERROR":
            break
        if err_type == "RATE_LIMIT" and retry_after is not None and retry_after > 15:
            break
        if attempt < max_retries:
            delay = float(retry_after) if (retry_after and 0 < retry_after <= 15) else float(
                delays[min(attempt - 1, len(delays) - 1)]
            )
            if allow_jitter and delay > 0:
                delay += random.uniform(0.1, 1.0)
            time.sleep(delay)

    return ActiveRunsResult(
        status="FAILED",
        runs=[],
        attempts=attempt,
        error=last_error or "Unknown failure querying gh run list",
        error_type=err_type,
        retry_after=retry_after,
    )


def determine_pulse_mode(event_name: str, trigger_source: str) -> str:
    """Resolve current execution mode (`watchdog`, `heartbeat`, or `manual`)."""
    if event_name == "schedule":
        return "watchdog"
    src = (trigger_source or "").strip().lower()
    if src in {"heartbeat", "watchdog", "manual"}:
        return src
    return "manual"


def _log_status(**fields: object) -> None:
    print("==================================================")
    print("PROJECT NOX — PULSE STATUS")
    print("==================================================")
    for key, val in fields.items():
        print(f"{key.upper()}={val}")
    print("==================================================")
    sys.stdout.flush()


def cmd_watchdog_check(args: argparse.Namespace) -> int:
    """Verify whether another run is active before running sync."""
    event_name = os.environ.get("GITHUB_EVENT_NAME", args.event_name or "")
    trigger_source = os.environ.get("TRIGGER_SOURCE", args.trigger_source or "manual")
    current_run_id = os.environ.get("CURRENT_RUN_ID", os.environ.get("GITHUB_RUN_ID", "0"))
    pulse_mode = determine_pulse_mode(event_name, trigger_source)

    if pulse_mode not in {"watchdog", "heartbeat"}:
        set_github_output("should_run_sync", "true")
        set_github_output("pulse_mode", pulse_mode)
        set_github_output("watchdog_restart", "false")
        set_github_output("watchdog_already_alive", "false")
        _log_status(pulse_mode=pulse_mode, current_run_id=current_run_id, active_run_check="SKIPPED")
        return 0

    repo = args.repo or os.environ.get("GH_REPO") or os.environ.get("GITHUB_REPOSITORY")
    res = get_active_runs(
        args.workflow,
        current_run_id,
        repo=repo,
        allow_jitter=not args.no_backoff,
    )
    if res.status != "OK":
        set_github_output("should_run_sync", "false")
        set_github_output("pulse_mode", "watchdog")
        set_github_output("watchdog_active_state_unknown", "true")
        _log_status(
            pulse_mode="watchdog",
            current_run_id=current_run_id,
            active_run_check="FAILED",
            error=res.error,
        )
        if res.error_type in ("RATE_LIMIT", "SERVER_ERROR") and args.defer_transient:
            return 0
        return 1

    if res.runs:
        set_github_output("should_run_sync", "false")
        set_github_output("pulse_mode", "watchdog")
        set_github_output("watchdog_already_alive", "true")
        _log_status(
            pulse_mode="watchdog",
            current_run_id=current_run_id,
            active_run_check="OK",
            other_active_runs=len(res.runs),
            trigger_result="SKIPPED_ALREADY_ACTIVE",
        )
        return 0

    set_github_output("should_run_sync", "true")
    set_github_output("pulse_mode", "watchdog")
    set_github_output("watchdog_restart", "true")
    set_github_output("watchdog_already_alive", "false")
    _log_status(
        pulse_mode="watchdog",
        current_run_id=current_run_id,
        active_run_check="OK",
        other_active_runs=0,
        trigger_result="WATCHDOG_RESTART",
    )
    return 0


def cmd_pulse_dispatch(args: argparse.Namespace) -> int:
    """Optionally dispatch a follow-up pulse run if changes were detected."""
    event_name = os.environ.get("GITHUB_EVENT_NAME", args.event_name or "")
    trigger_source = os.environ.get("TRIGGER_SOURCE", args.trigger_source or "manual")
    current_run_id = os.environ.get("CURRENT_RUN_ID", os.environ.get("GITHUB_RUN_ID", "0"))
    pulse_mode = determine_pulse_mode(event_name, trigger_source)

    has_changes = os.environ.get("HAS_CHANGES", "false").lower() == "true"
    should_pulse = os.environ.get("SHOULD_PULSE", "false").lower() == "true"
    active_change = has_changes and should_pulse

    if args.only_on_changes and not active_change:
        set_github_output("dispatch_result", "SKIPPED_IDLE")
        _log_status(
            pulse_mode=pulse_mode,
            current_run_id=current_run_id,
            next_pulse_required="false",
            trigger_result="SKIPPED_IDLE",
        )
        return 0

    sleep_sec = args.sleep_seconds if active_change or args.idle_sleep_seconds is None else args.idle_sleep_seconds
    if not args.no_backoff and sleep_sec > 0:
        time.sleep(sleep_sec)

    repo = args.repo or os.environ.get("GH_REPO") or os.environ.get("GITHUB_REPOSITORY")
    check_res = get_active_runs(
        args.workflow,
        current_run_id,
        repo=repo,
        allow_jitter=not args.no_backoff,
    )
    if check_res.status != "OK":
        transient = check_res.error_type in ("RATE_LIMIT", "SERVER_ERROR", "NETWORK_ERROR")
        if args.defer_transient and transient:
            # Fail-open: concurrency serializes duplicate pulses; exiting without a
            # successor is what silently kills the chain.
            check_res = ActiveRunsResult(status="OK", runs=[], attempts=check_res.attempts,
                                         error=None, error_type=None, retry_after=None)
        else:
            set_github_output("dispatch_result", "FAILED")
            return 1
    if check_res.runs:
        set_github_output("dispatch_result", "SKIPPED_ALREADY_ACTIVE")
        return 0

    cmd = [
        "gh", "workflow", "run", args.workflow,
        "--ref", args.ref,
        "-f", "trigger_source=heartbeat",
    ]
    if repo:
        cmd.extend(["-R", repo])

    env = os.environ.copy()
    token = os.environ.get("DISPATCH_TOKEN") or os.environ.get("GH_TOKEN")
    if token:
        env["GH_TOKEN"] = token

    last_err = ""
    err_type = "UNKNOWN"
    delays = [10, 20, 40, 60, 120, 180]
    for attempt in range(1, len(delays) + 1):
        res = subprocess.run(cmd, capture_output=True, text=True, check=False, env=env)
        if res.returncode == 0:
            set_github_output("dispatch_result", "DISPATCHED")
            return 0

        last_err = (res.stderr or res.stdout or f"exit code {res.returncode}").strip()
        err_type, retry_after = classify_github_error(last_err, res.returncode)
        if err_type == "AUTH_ERROR":
            break
        if attempt < len(delays) and not args.no_backoff:
            delay = float(retry_after) if (retry_after and 0 < retry_after <= 15) else float(delays[attempt - 1])
            time.sleep(delay + random.uniform(0.1, 1.0))

    # Never exit 0 without a successor: a green run with no next pulse is a stall.
    print(f"[Pulse Guard] Dispatch failed ({err_type}): {last_err}", file=sys.stderr)
    set_github_output("dispatch_result", "FAILED")
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Project Nox Pulse Guard (Fail-Closed)")
    parser.add_argument("--workflow", default="sync_upstream.yml")
    parser.add_argument("--ref", default="main")
    parser.add_argument("--repo", default=None)
    parser.add_argument("--event-name", default=None)
    parser.add_argument("--trigger-source", default=None)
    parser.add_argument("--no-backoff", action="store_true")
    parser.add_argument("--defer-transient", action="store_true")

    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("watchdog-check")
    dp = sub.add_parser("pulse-dispatch")
    dp.add_argument("--sleep-seconds", type=int, default=300)
    dp.add_argument("--idle-sleep-seconds", type=int, default=None)
    dp.add_argument("--only-on-changes", action="store_true")

    args = parser.parse_args()
    if args.command == "watchdog-check":
        return cmd_watchdog_check(args)
    return cmd_pulse_dispatch(args)


if __name__ == "__main__":
    sys.exit(main())
