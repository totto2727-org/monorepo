#!/usr/bin/env python3
"""Configure an optional read-only Cloudflare Access binary cache via a loopback proxy."""

from __future__ import annotations

import base64
import binascii
from collections.abc import Mapping
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

STARTUP_TIMEOUT_SECONDS = 10.0
READY_POLL_INTERVAL_SECONDS = 0.02


def _contains_ctl(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def validate_cache_url(raw_url: str) -> str:
    if not raw_url or _contains_ctl(raw_url) or any(ch.isspace() for ch in raw_url):
        raise ValueError("invalid cache URL")
    if "?" in raw_url or "#" in raw_url:
        raise ValueError("cache URL must not include query or fragment")

    parsed = urlsplit(raw_url)
    if parsed.scheme != "https":
        raise ValueError("cache URL must use https")
    if not parsed.hostname:
        raise ValueError("cache URL must include a host")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise ValueError("cache URL must not include userinfo")
    if parsed.query or parsed.fragment:
        raise ValueError("cache URL must not include query or fragment")

    port = parsed.port if parsed.port is not None else 443
    if not (1 <= port <= 65535):
        raise ValueError("cache URL port out of range")
    return raw_url


def validate_public_key(raw_key: str) -> str:
    if not raw_key or _contains_ctl(raw_key) or any(ch.isspace() for ch in raw_key):
        raise ValueError("invalid cache public key")
    name, sep, encoded = raw_key.partition(":")
    if sep != ":" or not name or not encoded or ":" in encoded:
        raise ValueError("cache public key must use name:base64 format")
    if not encoded.isascii():
        raise ValueError("cache public key must be ASCII base64")
    try:
        decoded = base64.b64decode(encoded.encode("ascii"), validate=True)
    except binascii.Error as exc:
        raise ValueError("cache public key is not valid base64") from exc
    if not decoded:
        raise ValueError("cache public key payload is empty")
    return raw_key


def resolve_nix_conf_path(env: Mapping[str, str]) -> Path:
    override = env.get("NIX_USER_CONF_FILES", "")
    if override:
        entries = [entry for entry in override.split(":") if entry]
        if entries:
            return Path(entries[-1])
    xdg_config_home = env.get("XDG_CONFIG_HOME", "")
    if xdg_config_home:
        return Path(xdg_config_home) / "nix" / "nix.conf"
    home = env.get("HOME", "")
    if not home:
        raise ValueError("HOME is required when XDG_CONFIG_HOME and NIX_USER_CONF_FILES are unset")
    return Path(home) / ".config" / "nix" / "nix.conf"


def _wait_for_ready_port(proc: subprocess.Popen[bytes], ready_file: Path, timeout: float) -> int:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError("proxy exited before becoming ready")
        if ready_file.is_file():
            content = ready_file.read_text(encoding="utf-8").strip()
            if content:
                port = int(content)
                if not (1 <= port <= 65535):
                    raise ValueError("proxy reported invalid port")
                if proc.poll() is not None:
                    raise RuntimeError("proxy exited after writing ready file")
                return port
        time.sleep(READY_POLL_INTERVAL_SECONDS)
    raise TimeoutError("timed out waiting for proxy ready file")


def _stop_process(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5.0)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            pass


def configure(env: Mapping[str, str]) -> None:
    client_id = env.get("CF_ACCESS_CLIENT_ID", "")
    client_secret = env.get("CF_ACCESS_CLIENT_SECRET", "")
    if not client_id and not client_secret:
        return
    if bool(client_id) != bool(client_secret):
        raise ValueError("incomplete Cloudflare Access credentials")
    if _contains_ctl(client_id) or _contains_ctl(client_secret):
        raise ValueError("invalid Cloudflare Access credentials")

    validate_cache_url(env.get("CACHE_URL", ""))
    public_key = validate_public_key(env.get("CACHE_PUBLIC_KEY", ""))
    config = resolve_nix_conf_path(env)

    runner_temp = env.get("RUNNER_TEMP", "")
    if not runner_temp or not Path(runner_temp).is_dir():
        raise ValueError("RUNNER_TEMP must point to an existing directory")

    directory = Path(tempfile.mkdtemp(prefix="setup-nix-cache-", dir=runner_temp))
    os.chmod(directory, 0o700)
    ready_file = directory / "port"
    pid_file = directory / "proxy.pid"
    proxy_script = Path(__file__).resolve().with_name("proxy.py")
    proc: subprocess.Popen[bytes] | None = None

    try:
        # Preserve RUNNER_TRACKING_ID so GitHub Actions terminates the proxy during job finalization.
        proc = subprocess.Popen(
            [sys.executable, str(proxy_script), "--ready-file", str(ready_file)],
            env=dict(env),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
        port = _wait_for_ready_port(proc, ready_file, STARTUP_TIMEOUT_SECONDS)

        fd = os.open(pid_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(f"{proc.pid}\n")

        settings = (
            f"\nextra-substituters = http://127.0.0.1:{port}\n"
            f"extra-trusted-public-keys = {public_key}\n"
        )
        config.parent.mkdir(parents=True, exist_ok=True)
        with config.open("a", encoding="utf-8") as stream:
            stream.write(settings)
    except Exception:
        if proc is not None:
            _stop_process(proc)
        shutil.rmtree(directory, ignore_errors=True)
        raise


def main() -> int:
    try:
        configure(os.environ)
    except Exception:
        print(
            "::error::Unable to configure the Nix cache. Check inputs and writable configuration paths.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
