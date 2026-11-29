#!/usr/bin/env python3
"""
publish_protobuf.py - Deterministic Protobuf generator and strict JSON parity verifier
for Project Nox Novels (`novel-extensoes/index.pb`).

Builds a deterministic gzip-compressed `NovelIndex` (`projectnox.novels.catalog.v1`)
directly from validated `.dist/plugins.min.json` and `.dist/plugins.json`, verifies every
referenced asset on disk, decodes back the generated `index.pb`, and asserts 100% parity
before writing output.
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import novel_index_pb2  # noqa: E402

SCHEMA_NAME = "projectnox.novels.catalog.v1"
SCHEMA_VERSION = "1.0.0"
EXPECTED_RAW_PREFIX = "https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/"
SEMVER_PREFIX_RE = re.compile(r"^v?\d+\.\d+\.\d+")
UNSAFE_SCHEMES = {"javascript", "data", "vbscript", "file"}


def _required_str(val: Any, field: str) -> str:
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"{field} must be a non-empty string")
    return val


def _validate_site(val: Any, plugin_id: str) -> str:
    site = _required_str(val, f"[{plugin_id}].site")
    parsed = urlsplit(site)
    if parsed.scheme:
        if parsed.scheme.lower() in UNSAFE_SCHEMES or parsed.scheme.lower() not in {"http", "https"}:
            raise ValueError(f"[{plugin_id}] unsafe or invalid site scheme: {site!r}")
        if not parsed.netloc:
            raise ValueError(f"[{plugin_id}] site URL missing host: {site!r}")
    return site


def _validate_raw_asset(val: Any, field: str, plugin_id: str, asset_root: Path | None) -> str:
    url = _required_str(val, f"[{plugin_id}].{field}")
    if not url.startswith(EXPECTED_RAW_PREFIX):
        raise ValueError(f"[{plugin_id}] {field} must start with {EXPECTED_RAW_PREFIX}: {url!r}")
    rel = url[len(EXPECTED_RAW_PREFIX):]
    if asset_root is not None and not (asset_root / rel).is_file():
        raise ValueError(f"[{plugin_id}] missing artifact for {field} on disk: {rel}")
    return url


def validate_json_manifests(
    min_entries: Any,
    full_entries: Any,
    *,
    asset_root: Path | None = None,
) -> list[dict[str, Any]]:
    """Ensure `.dist/plugins.min.json` and `.dist/plugins.json` match identically and are valid."""
    if not isinstance(min_entries, list) or not min_entries:
        raise ValueError("plugins.min.json must be a non-empty list")
    if min_entries != full_entries:
        raise ValueError("plugins.min.json and plugins.json diverge")

    seen_ids: set[str] = set()
    for item in min_entries:
        if not isinstance(item, dict):
            raise ValueError("every plugin catalog entry must be a JSON object")
        pid = _required_str(item.get("id"), "id")
        if pid in seen_ids:
            raise ValueError(f"duplicate plugin id detected: {pid!r}")
        seen_ids.add(pid)
        _required_str(item.get("name"), f"[{pid}].name")
        version = _required_str(item.get("version"), f"[{pid}].version")
        if not SEMVER_PREFIX_RE.match(version):
            raise ValueError(f"[{pid}] invalid semantic version: {version!r}")
        _required_str(item.get("lang"), f"[{pid}].lang")
        _validate_site(item.get("site"), pid)
        _validate_raw_asset(item.get("url"), "url", pid, asset_root)
        _validate_raw_asset(item.get("iconUrl"), "iconUrl", pid, asset_root)
        if item.get("customJS") is not None:
            _validate_raw_asset(item.get("customJS"), "customJS", pid, asset_root)
        if item.get("customCSS") is not None:
            _validate_raw_asset(item.get("customCSS"), "customCSS", pid, asset_root)
    return min_entries


def build_novel_protobuf(
    min_entries: list[dict[str, Any]],
    full_entries: list[dict[str, Any]],
    meta: dict[str, Any],
    *,
    source_commit: str | None = None,
    asset_root: Path | None = None,
) -> bytes:
    """Build deterministic gzipped `index.pb` bytes from validated LNReader JSON manifests."""
    entries = validate_json_manifests(min_entries, full_entries, asset_root=asset_root)
    if not isinstance(meta, dict):
        raise ValueError("repo.json meta must be an object")

    name = _required_str(meta.get("name"), "meta.name")
    short_name = _required_str(meta.get("shortName") or "Nox Novels", "meta.shortName")
    website = _required_str(meta.get("website"), "meta.website")
    parsed_web = urlsplit(website)
    if parsed_web.scheme not in {"http", "https"} or not parsed_web.netloc:
        raise ValueError(f"meta.website must be HTTP/HTTPS: {website!r}")

    commit_sha = _required_str(
        source_commit or meta.get("sourceCommit"),
        "sourceCommit",
    )

    msg = novel_index_pb2.NovelIndex(
        name=name,
        short_name=short_name,
        website=website,
        schema_version=SCHEMA_VERSION,
        source_commit=commit_sha,
        plugin_count=len(entries),
    )

    for item in entries:
        plugin = msg.plugins.add(
            id=item["id"],
            name=item["name"],
            version=item["version"],
            lang=item["lang"],
            site=item["site"],
            script_url=item["url"],
            icon_url=item["iconUrl"],
        )
        if item.get("customJS"):
            plugin.custom_js_url = item["customJS"]
        if item.get("customCSS"):
            plugin.custom_css_url = item["customCSS"]

    payload = msg.SerializeToString(deterministic=True)
    compressed = bytearray(gzip.compress(payload, mtime=0))
    compressed[9] = 3  # Fixed UNIX OS byte matching Anime reproducible gzip header
    result = bytes(compressed)

    verify_protobuf_parity(result, entries, meta, expected_source_commit=commit_sha)
    return result


def decode_novel_protobuf(pb_bytes: bytes) -> novel_index_pb2.NovelIndex:
    """Decompress and decode a gzipped `index.pb` payload."""
    if not pb_bytes.startswith(b"\x1f\x8b"):
        raise ValueError("index.pb is not gzip-compressed")
    raw = gzip.decompress(pb_bytes)
    index = novel_index_pb2.NovelIndex()
    index.ParseFromString(raw)
    return index


def verify_protobuf_parity(
    pb_bytes: bytes,
    json_entries: list[dict[str, Any]],
    meta: dict[str, Any] | None = None,
    *,
    expected_source_commit: str | None = None,
    asset_root: Path | None = None,
) -> novel_index_pb2.NovelIndex:
    """Decode `index.pb` and verify 100% parity against `plugins.min.json` and disk assets."""
    index = decode_novel_protobuf(pb_bytes)

    if index.schema_version != SCHEMA_VERSION:
        raise ValueError(
            f"Unexpected schema_version {index.schema_version!r} != {SCHEMA_VERSION!r}"
        )
    if index.plugin_count != len(index.plugins) or len(index.plugins) != len(json_entries):
        raise ValueError(
            f"Plugin count mismatch: header={index.plugin_count}, pb={len(index.plugins)}, json={len(json_entries)}"
        )
    if expected_source_commit and index.source_commit != expected_source_commit:
        raise ValueError(
            f"source_commit mismatch: pb={index.source_commit!r} != expected={expected_source_commit!r}"
        )
    if isinstance(meta, dict):
        if meta.get("name") and index.name != meta["name"]:
            raise ValueError(f"Catalog name mismatch: {index.name!r} != {meta['name']!r}")
        if meta.get("sourceCommit") and index.source_commit != meta["sourceCommit"]:
            raise ValueError(
                f"repo.json sourceCommit mismatch: pb={index.source_commit!r} != repo.json={meta['sourceCommit']!r}"
            )

    seen_ids: set[str] = set()
    for pb_item, js_item in zip(index.plugins, json_entries):
        if pb_item.id in seen_ids:
            raise ValueError(f"Duplicate id in Protobuf: {pb_item.id!r}")
        seen_ids.add(pb_item.id)

        comparisons = (
            ("id", pb_item.id, js_item.get("id")),
            ("name", pb_item.name, js_item.get("name")),
            ("version", pb_item.version, js_item.get("version")),
            ("lang", pb_item.lang, js_item.get("lang")),
            ("site", pb_item.site, js_item.get("site")),
            ("script_url", pb_item.script_url, js_item.get("url")),
            ("icon_url", pb_item.icon_url, js_item.get("iconUrl")),
        )
        for field_name, pb_val, js_val in comparisons:
            if pb_val != js_val:
                raise ValueError(
                    f"Parity mismatch for {js_item.get('id')}.{field_name}: pb={pb_val!r} != json={js_val!r}"
                )

        pb_js = pb_item.custom_js_url if pb_item.HasField("custom_js_url") else None
        pb_css = pb_item.custom_css_url if pb_item.HasField("custom_css_url") else None
        if pb_js != js_item.get("customJS"):
            raise ValueError(f"customJS mismatch for {pb_item.id}: pb={pb_js!r} != json={js_item.get('customJS')!r}")
        if pb_css != js_item.get("customCSS"):
            raise ValueError(f"customCSS mismatch for {pb_item.id}: pb={pb_css!r} != json={js_item.get('customCSS')!r}")

        if asset_root is not None:
            _validate_raw_asset(pb_item.script_url, "script_url", pb_item.id, asset_root)
            _validate_raw_asset(pb_item.icon_url, "icon_url", pb_item.id, asset_root)
            if pb_js:
                _validate_raw_asset(pb_js, "custom_js_url", pb_item.id, asset_root)
            if pb_css:
                _validate_raw_asset(pb_css, "custom_css_url", pb_item.id, asset_root)

    return index


def main() -> int:
    parser = argparse.ArgumentParser(description="Build and verify Project Nox Novel index.pb")
    parser.add_argument("--dist-dir", default=".", help="Distribution directory containing .dist/, repo.json, index.pb")
    parser.add_argument("--src-dir", default=None, help="Optional source root containing built .dist/ and .js/")
    parser.add_argument("--source-commit", default=None, help="Explicit source repository SHA")
    parser.add_argument("--verify-only", action="store_true", help="Decode and verify existing index.pb without writing")
    args = parser.parse_args()

    dist_root = Path(args.dist_dir).resolve()
    manifest_root = Path(args.src_dir).resolve() if args.src_dir else dist_root

    min_entries = json.loads((manifest_root / ".dist" / "plugins.min.json").read_text(encoding="utf-8"))
    full_entries = json.loads((manifest_root / ".dist" / "plugins.json").read_text(encoding="utf-8"))
    repo_cfg = json.loads((dist_root / "repo.json").read_text(encoding="utf-8"))
    meta = repo_cfg.get("meta") or {}
    source_commit = args.source_commit or os.environ.get("SOURCE_SHA") or meta.get("sourceCommit")

    if args.verify_only:
        pb_bytes = (dist_root / "index.pb").read_bytes()
        validate_json_manifests(min_entries, full_entries, asset_root=dist_root)
        decoded = verify_protobuf_parity(
            pb_bytes,
            min_entries,
            meta,
            expected_source_commit=source_commit,
            asset_root=dist_root,
        )
        print(
            f"[Protobuf] VERIFIED: index.pb ({len(pb_bytes)} bytes, {decoded.plugin_count} plugins, "
            f"schema={decoded.schema_version}, commit={decoded.source_commit[:12]}) matches JSON."
        )
        return 0

    pb_bytes = build_novel_protobuf(
        min_entries,
        full_entries,
        meta,
        source_commit=source_commit,
        asset_root=manifest_root,
    )
    out_path = dist_root / "index.pb"
    out_path.write_bytes(pb_bytes)
    print(
        f"[Protobuf] GENERATED & VERIFIED: {out_path} ({len(pb_bytes)} bytes, "
        f"{len(min_entries)} plugins, commit={str(source_commit)[:12]})."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
