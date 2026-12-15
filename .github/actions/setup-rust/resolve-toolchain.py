#!/usr/bin/env python3
"""Resolve Rust toolchain inputs from action inputs or rust-toolchain(.toml)."""

from __future__ import annotations

from collections.abc import Mapping
import os
from pathlib import Path
import re
import sys

try:
    import tomllib  # type: ignore[import-not-found]
except ModuleNotFoundError:  # Python < 3.11 fallback
    tomllib = None

DEFAULT_TOOLCHAIN = "stable"
BOOLEAN_INPUTS = (
    "INPUT_CACHE",
    "INPUT_CACHE_ON_FAILURE",
    "INPUT_CACHE_TARGETS",
    "INPUT_CACHE_ALL_CRATES",
    "INPUT_CACHE_WORKSPACE_CRATES",
    "INPUT_SAVE_IF",
)


def _validate_single_line(name: str, value: str) -> str:
    if "\n" in value or "\r" in value:
        raise ValueError(f"{name} must not contain line breaks")
    return value


def _parse_string_list(table: Mapping[str, object], key: str, path: Path) -> list[str]:
    raw = table.get(key)
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(item, str) and item.strip() for item in raw):
        raise ValueError(f"{path}: toolchain.{key} must be a list of non-empty strings")
    return [_validate_single_line(f"toolchain.{key}", item.strip()) for item in raw]


def _parse_minimal_toml(text: str, path: Path) -> dict[str, object]:
    """Minimal parser for [toolchain] channel/components/targets on Python < 3.11."""
    section = ""
    toolchain: dict[str, object] = {}
    has_toolchain_section = False
    for raw_line in text.splitlines():
        line = re.sub(r"\s+#.*$", "", raw_line).strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].strip()
            if section == "toolchain":
                has_toolchain_section = True
            continue
        if section != "toolchain" or "=" not in line:
            continue
        key, raw_value = (part.strip() for part in line.split("=", 1))
        if raw_value.startswith(("\"", "'")) and raw_value.endswith(raw_value[0]) and len(raw_value) >= 2:
            toolchain[key] = raw_value[1:-1]
        elif raw_value.startswith("[") and raw_value.endswith("]"):
            inner = raw_value[1:-1].strip()
            if not inner:
                toolchain[key] = []
            else:
                items = []
                for part in inner.split(","):
                    token = part.strip()
                    if not token:
                        continue
                    if token.startswith(("\"", "'")) and token.endswith(token[0]) and len(token) >= 2:
                        items.append(token[1:-1])
                    else:
                        raise ValueError(f"{path}: unsupported list item in toolchain.{key}")
                toolchain[key] = items
    if not has_toolchain_section:
        raise ValueError(f"{path}: missing [toolchain] table")
    return {"toolchain": toolchain}


def parse_toolchain_file(path: Path) -> tuple[str, list[str], list[str]]:
    text = path.read_text(encoding="utf-8")
    parsed: Mapping[str, object]
    if tomllib is not None:
        try:
            parsed = tomllib.loads(text)
        except tomllib.TOMLDecodeError as exc:
            if path.name == "rust-toolchain":
                for line in text.splitlines():
                    stripped = line.strip()
                    if stripped and not stripped.startswith("#"):
                        return _validate_single_line("toolchain", stripped), [], []
                raise ValueError(f"{path}: toolchain file is empty") from exc
            raise ValueError(f"{path}: invalid TOML: {exc}") from exc
    else:
        try:
            parsed = _parse_minimal_toml(text, path)
        except ValueError as exc:
            if path.name == "rust-toolchain":
                for line in text.splitlines():
                    stripped = line.strip()
                    if stripped and not stripped.startswith("#"):
                        return _validate_single_line("toolchain", stripped), [], []
                raise ValueError(f"{path}: toolchain file is empty") from exc
            raise

    toolchain_table = parsed.get("toolchain")
    if not isinstance(toolchain_table, Mapping):
        raise ValueError(f"{path}: missing [toolchain] table")

    raw_channel = toolchain_table.get("channel")
    if raw_channel is None:
        channel = ""
    elif isinstance(raw_channel, str) and raw_channel.strip():
        channel = _validate_single_line("toolchain.channel", raw_channel.strip())
    else:
        raise ValueError(f"{path}: toolchain.channel must be a non-empty string")

    components = _parse_string_list(toolchain_table, "components", path)
    targets = _parse_string_list(toolchain_table, "targets", path)
    return channel, components, targets


def resolve(env: Mapping[str, str], cwd: Path) -> dict[str, str]:
    for key in BOOLEAN_INPUTS:
        value = env.get(key, "").strip()
        if value not in ("true", "false"):
            input_name = key.removeprefix("INPUT_").lower().replace("_", "-")
            raise ValueError(f"The {input_name} input must be 'true' or 'false'.")

    explicit_toolchain = _validate_single_line("toolchain", env.get("INPUT_TOOLCHAIN", "").strip())
    explicit_components = _validate_single_line("components", env.get("INPUT_COMPONENTS", "").strip())
    explicit_targets = _validate_single_line("targets", env.get("INPUT_TARGETS", "").strip())
    toolchain_file_input = _validate_single_line("toolchain-file", env.get("INPUT_TOOLCHAIN_FILE", "").strip())

    file_channel = ""
    file_components: list[str] = []
    file_targets: list[str] = []

    if toolchain_file_input:
        candidate = Path(toolchain_file_input)
        if not candidate.is_absolute():
            candidate = cwd / candidate
        if not candidate.is_file():
            raise ValueError(f"toolchain-file not found: {toolchain_file_input}")
        file_channel, file_components, file_targets = parse_toolchain_file(candidate)
    elif not explicit_toolchain:
        for default_name in ("rust-toolchain.toml", "rust-toolchain"):
            candidate = cwd / default_name
            if candidate.is_file():
                file_channel, file_components, file_targets = parse_toolchain_file(candidate)
                break

    toolchain = explicit_toolchain or file_channel or DEFAULT_TOOLCHAIN
    components = explicit_components or ",".join(file_components)
    targets = explicit_targets or ",".join(file_targets)

    return {
        "toolchain": toolchain,
        "components": components,
        "targets": targets,
    }


def main() -> int:
    try:
        resolved = resolve(os.environ, Path.cwd())
    except ValueError as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1

    output_path = os.environ.get("GITHUB_OUTPUT")
    lines = [f"{key}={value}\n" for key, value in resolved.items()]
    if output_path:
        with open(output_path, "a", encoding="utf-8") as stream:
            stream.writelines(lines)
    else:
        sys.stdout.writelines(lines)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
