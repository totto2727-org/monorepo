#!/usr/bin/env python3
"""Filter Nix closure path-info JSON and copy remaining store paths in batches."""

from __future__ import annotations

import argparse
from collections.abc import Sequence
from dataclasses import dataclass
import json
import os
from pathlib import Path
import subprocess
import sys

STORE_DIR = "/nix/store"
STORE_DIR_PREFIX = "/nix/store/"
NIXOS_CACHE_KEY_PREFIX = "cache.nixos.org-1:"
DEFAULT_BATCH_SIZE = 200


@dataclass(frozen=True)
class ClosureFilterResult:
    total_count: int
    skipped_count: int
    upload_paths: tuple[str, ...]


def _contains_ctl(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def validate_store_path(raw_path: object) -> str:
    if not isinstance(raw_path, str):
        raise ValueError("store path must be a string")
    if not raw_path.startswith(STORE_DIR_PREFIX) or _contains_ctl(raw_path):
        raise ValueError(f"invalid store path: {raw_path!r}")
    basename = raw_path[len(STORE_DIR_PREFIX) :]
    if not basename or "/" in basename or basename in (".", ".."):
        raise ValueError(f"invalid store path: {raw_path!r}")
    return raw_path


def validate_store_basename(raw_name: object) -> str:
    if not isinstance(raw_name, str):
        raise ValueError("store path basename must be a string")
    if not raw_name or "/" in raw_name or raw_name in (".", "..") or _contains_ctl(raw_name):
        raise ValueError(f"invalid store path basename: {raw_name!r}")
    return raw_name


def _extract_signatures(entry: object, store_path: str) -> list[str]:
    if not isinstance(entry, dict):
        raise ValueError(f"path-info entry must be an object for {store_path!r}")
    if "valid" in entry and entry["valid"] is not True:
        raise ValueError(f"invalid store path entry for {store_path!r}")
    if "signatures" not in entry:
        return []
    signatures = entry["signatures"]
    if not isinstance(signatures, list):
        raise ValueError(f"signatures must be a list for {store_path!r}")
    validated: list[str] = []
    for sig in signatures:
        if not isinstance(sig, str):
            raise ValueError(f"signature must be a string for {store_path!r}")
        validated.append(sig)
    return validated


def parse_path_info_entries(payload: object) -> list[tuple[str, list[str]]]:
    entries: list[tuple[str, list[str]]] = []

    if isinstance(payload, list):
        if not payload:
            raise ValueError("path-info closure is empty")
        for item in payload:
            if not isinstance(item, dict) or "path" not in item:
                raise ValueError("format 1 array entry must be an object with a path")
            store_path = validate_store_path(item["path"])
            if "storeDir" in item and item["storeDir"] != STORE_DIR:
                raise ValueError(f"unsupported storeDir: {item['storeDir']!r}")
            signatures = _extract_signatures(item, store_path)
            entries.append((store_path, signatures))
        return entries

    if isinstance(payload, dict):
        if "info" in payload or "storeDir" in payload or "version" in payload:
            if "version" in payload:
                version = payload["version"]
                if type(version) is not int or version != 2:
                    raise ValueError(f"unsupported path-info JSON version: {version!r}")
            store_dir = payload.get("storeDir")
            if store_dir != STORE_DIR:
                raise ValueError(f"unsupported storeDir: {store_dir!r}")
            info = payload.get("info")
            if not isinstance(info, dict) or not info:
                raise ValueError("format 2 path-info must contain a non-empty info object")
            for basename, entry in info.items():
                valid_basename = validate_store_basename(basename)
                store_path = validate_store_path(f"{STORE_DIR}/{valid_basename}")
                signatures = _extract_signatures(entry, store_path)
                entries.append((store_path, signatures))
            return entries

        if not payload:
            raise ValueError("path-info closure is empty")
        for raw_path, entry in payload.items():
            store_path = validate_store_path(raw_path)
            signatures = _extract_signatures(entry, store_path)
            if "path" in entry and entry["path"] != store_path:
                raise ValueError(f"mismatched path field for {store_path!r}")
            if "storeDir" in entry and entry["storeDir"] != STORE_DIR:
                raise ValueError(f"unsupported storeDir: {entry['storeDir']!r}")
            entries.append((store_path, signatures))
        return entries

    raise ValueError("path-info JSON root must be an object or array")


def filter_closure_payload(payload: object) -> ClosureFilterResult:
    entries = parse_path_info_entries(payload)
    all_paths: set[str] = set()
    excluded_paths: set[str] = set()
    for store_path, signatures in entries:
        all_paths.add(store_path)
        if any(sig.startswith(NIXOS_CACHE_KEY_PREFIX) for sig in signatures):
            excluded_paths.add(store_path)
    upload_paths = tuple(sorted(all_paths - excluded_paths))
    return ClosureFilterResult(
        total_count=len(all_paths),
        skipped_count=len(excluded_paths),
        upload_paths=upload_paths,
    )


def filter_closure_json(raw_json: str) -> ClosureFilterResult:
    try:
        payload = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise ValueError("malformed path-info JSON") from exc
    return filter_closure_payload(payload)


def format_filter_summary(result: ClosureFilterResult) -> str:
    if not result.upload_paths:
        if result.total_count == 1:
            return (
                f"publish-nix-cache: 1 closure store path is already signed by "
                f"{NIXOS_CACHE_KEY_PREFIX}; skipping upload."
            )
        return (
            f"publish-nix-cache: all {result.total_count} closure store paths are already signed by "
            f"{NIXOS_CACHE_KEY_PREFIX}; skipping upload."
        )
    noun = "path" if result.total_count == 1 else "paths"
    return (
        f"publish-nix-cache: uploading {len(result.upload_paths)} of {result.total_count} closure store "
        f"{noun} ({result.skipped_count} signed by {NIXOS_CACHE_KEY_PREFIX} skipped)."
    )


def write_nul_paths(output_path: Path, paths: Sequence[str]) -> None:
    data = b"".join(f"{store_path}\x00".encode("utf-8") for store_path in paths)
    output_path.write_bytes(data)


def read_nul_paths(input_path: Path) -> list[str]:
    raw = input_path.read_bytes()
    if not raw:
        return []
    parts = raw.split(b"\x00")
    if parts and parts[-1] == b"":
        parts.pop()
    paths: list[str] = []
    for part in parts:
        try:
            decoded = part.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("paths file contains invalid UTF-8") from exc
        paths.append(validate_store_path(decoded))
    return paths


def chunk_paths(paths: Sequence[str], batch_size: int = DEFAULT_BATCH_SIZE) -> list[list[str]]:
    if isinstance(batch_size, bool) or not isinstance(batch_size, int) or batch_size < 1:
        raise ValueError("batch size must be a positive integer")
    return [list(paths[index : index + batch_size]) for index in range(0, len(paths), batch_size)]


def copy_store_paths(
    paths: Sequence[str],
    target: str,
    *,
    batch_size: int = DEFAULT_BATCH_SIZE,
    nix_bin: str = "nix",
) -> int:
    if not isinstance(target, str) or not target or _contains_ctl(target):
        raise ValueError("invalid copy target")
    if not isinstance(nix_bin, str) or not nix_bin or _contains_ctl(nix_bin):
        raise ValueError("invalid nix binary path")
    validated_paths = [validate_store_path(store_path) for store_path in paths]
    batches = chunk_paths(validated_paths, batch_size)
    if not batches:
        return 0

    child_env = dict(os.environ)
    child_env.pop("CF_ACCESS_CLIENT_ID", None)
    child_env.pop("CF_ACCESS_CLIENT_SECRET", None)

    total_batches = len(batches)
    for index, batch in enumerate(batches, start=1):
        print(
            f"publish-nix-cache: uploading batch {index}/{total_batches} ({len(batch)} store path(s))...",
            flush=True,
        )
        completed = subprocess.run(
            [nix_bin, "copy", "--no-recursive", "--to", target, "--", *batch],
            check=False,
            env=child_env,
        )
        if completed.returncode != 0:
            return completed.returncode
    return 0


def _read_input_text(input_arg: str | None) -> str:
    if input_arg is None or input_arg == "-":
        return sys.stdin.read()
    return Path(input_arg).read_text(encoding="utf-8")


def _cmd_filter(args: argparse.Namespace) -> int:
    try:
        raw_json = _read_input_text(args.input)
        result = filter_closure_json(raw_json)
        summary = format_filter_summary(result)
        if args.output is not None:
            write_nul_paths(args.output, result.upload_paths)
            print(summary, flush=True)
        else:
            sep = b"\x00" if args.null else b"\n"
            payload = b"".join(f"{store_path}".encode("utf-8") + sep for store_path in result.upload_paths)
            sys.stdout.buffer.write(payload)
            sys.stdout.buffer.flush()
            print(summary, file=sys.stderr, flush=True)
        return 0
    except (OSError, ValueError) as exc:
        print(f"::error::publish-nix-cache closure filter failed: {exc}", file=sys.stderr)
        return 1


def _cmd_copy(args: argparse.Namespace) -> int:
    try:
        paths = read_nul_paths(args.paths_file)
        rc = copy_store_paths(
            paths,
            args.to,
            batch_size=args.batch_size,
            nix_bin=args.nix_bin,
        )
    except (OSError, ValueError) as exc:
        print(f"::error::publish-nix-cache copy failed: {exc}", file=sys.stderr)
        return 1
    if rc != 0:
        print(f"::error::publish-nix-cache nix copy failed with exit code {rc}.", file=sys.stderr)
    return rc


def parse_args(argv: Sequence[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Filter Nix closure path-info JSON and copy store paths in batches.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    filter_parser = subparsers.add_parser(
        "filter",
        help="Exclude cache.nixos.org-1:-signed store paths from nix path-info --json output.",
    )
    filter_parser.add_argument(
        "--input",
        default=None,
        help="Path to nix path-info --recursive --json output (defaults to stdin).",
    )
    filter_parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Path to write NUL-delimited filtered store paths.",
    )
    filter_parser.add_argument(
        "--null",
        action="store_true",
        help="Use NUL separators when writing filtered paths to stdout.",
    )
    filter_parser.set_defaults(handler=_cmd_filter)

    copy_parser = subparsers.add_parser(
        "copy",
        help="Upload NUL-delimited store paths with nix copy --no-recursive in batches.",
    )
    copy_parser.add_argument(
        "--paths-file",
        type=Path,
        required=True,
        help="Path to NUL-delimited store paths file produced by filter --output.",
    )
    copy_parser.add_argument(
        "--to",
        required=True,
        help="Destination Nix store URI.",
    )
    copy_parser.add_argument(
        "--batch-size",
        type=int,
        default=DEFAULT_BATCH_SIZE,
        help=f"Maximum number of store paths per nix copy invocation (default: {DEFAULT_BATCH_SIZE}).",
    )
    copy_parser.add_argument(
        "--nix-bin",
        default="nix",
        help="Nix CLI executable to invoke (default: nix).",
    )
    copy_parser.set_defaults(handler=_cmd_copy)

    return parser.parse_args(list(argv))


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    handler = args.handler
    return int(handler(args))


if __name__ == "__main__":
    sys.exit(main())
