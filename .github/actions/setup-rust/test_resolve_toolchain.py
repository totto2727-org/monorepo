#!/usr/bin/env python3
"""Unit tests for resolve-toolchain.py."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import tempfile
import unittest

MODULE_PATH = Path(__file__).with_name("resolve-toolchain.py")
SPEC = importlib.util.spec_from_file_location("resolve_toolchain", MODULE_PATH)
assert SPEC is not None and SPEC.loader is not None
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def base_env(**overrides: str) -> dict[str, str]:
    env = {
        "INPUT_TOOLCHAIN": "",
        "INPUT_COMPONENTS": "",
        "INPUT_TARGETS": "",
        "INPUT_TOOLCHAIN_FILE": "",
        "INPUT_CACHE": "true",
        "INPUT_CACHE_ON_FAILURE": "false",
        "INPUT_CACHE_TARGETS": "true",
        "INPUT_CACHE_ALL_CRATES": "false",
        "INPUT_CACHE_WORKSPACE_CRATES": "false",
        "INPUT_SAVE_IF": "true",
    }
    env.update(overrides)
    return env


class ResolveToolchainTests(unittest.TestCase):
    def test_defaults_to_stable_without_toolchain_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            resolved = MODULE.resolve(base_env(), Path(tmp))
            self.assertEqual(resolved, {"toolchain": "stable", "components": "", "targets": ""})

    def test_reads_root_rust_toolchain_toml(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "rust-toolchain.toml").write_text(
                '[toolchain]\nchannel = "1.88.0"\ncomponents = ["clippy", "rustfmt"]\ntargets = ["wasm32-unknown-unknown"]\n',
                encoding="utf-8",
            )
            resolved = MODULE.resolve(base_env(), root)
            self.assertEqual(
                resolved,
                {
                    "toolchain": "1.88.0",
                    "components": "clippy,rustfmt",
                    "targets": "wasm32-unknown-unknown",
                },
            )

    def test_reads_legacy_plain_rust_toolchain_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "rust-toolchain").write_text("nightly-2026-01-15\n", encoding="utf-8")
            resolved = MODULE.resolve(base_env(), root)
            self.assertEqual(resolved, {"toolchain": "nightly-2026-01-15", "components": "", "targets": ""})

    def test_explicit_toolchain_ignores_root_file_unless_toolchain_file_set(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "rust-toolchain.toml").write_text(
                '[toolchain]\nchannel = "1.88.0"\ncomponents = ["clippy"]\n',
                encoding="utf-8",
            )
            resolved = MODULE.resolve(base_env(INPUT_TOOLCHAIN="nightly"), root)
            self.assertEqual(resolved, {"toolchain": "nightly", "components": "", "targets": ""})

    def test_explicit_toolchain_file_in_subdirectory_with_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subdir = root / "unkernel"
            subdir.mkdir()
            (subdir / "rust-toolchain.toml").write_text(
                '[toolchain]\nchannel = "stable"\ncomponents = ["clippy", "rustfmt"]\nprofile = "minimal"\n',
                encoding="utf-8",
            )
            resolved = MODULE.resolve(
                base_env(
                    INPUT_TOOLCHAIN_FILE="unkernel/rust-toolchain.toml",
                    INPUT_TARGETS="x86_64-unknown-linux-gnu",
                ),
                root,
            )
            self.assertEqual(
                resolved,
                {
                    "toolchain": "stable",
                    "components": "clippy,rustfmt",
                    "targets": "x86_64-unknown-linux-gnu",
                },
            )

    def test_missing_explicit_toolchain_file_raises(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, "toolchain-file not found"):
                MODULE.resolve(base_env(INPUT_TOOLCHAIN_FILE="missing/rust-toolchain.toml"), Path(tmp))

    def test_invalid_boolean_input_raises(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, "The cache input must be 'true' or 'false'."):
                MODULE.resolve(base_env(INPUT_CACHE="yes"), Path(tmp))


if __name__ == "__main__":
    unittest.main()
