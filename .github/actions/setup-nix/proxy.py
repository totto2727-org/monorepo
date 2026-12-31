#!/usr/bin/env python3
"""Read-only loopback HTTP-to-HTTPS proxy injecting Cloudflare Access service token headers."""

from __future__ import annotations

import argparse
from collections.abc import Mapping
from dataclasses import dataclass
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import signal
import socketserver
import ssl
import sys
import tempfile
import threading
from urllib.parse import urlsplit

ALLOWED_METHODS = frozenset({"GET", "HEAD"})
CHUNK_SIZE = 65536
DEFAULT_UPSTREAM_TIMEOUT_SECONDS = 60.0
FALLBACK_CA_BUNDLE = Path("/etc/ssl/cert.pem")

HOP_BY_HOP_HEADERS = frozenset({
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
})

STRIPPED_REQUEST_HEADERS = HOP_BY_HOP_HEADERS | frozenset({
    "authorization",
    "cf-access-client-id",
    "cf-access-client-secret",
    "cf-access-jwt-assertion",
    "content-length",
    "expect",
    "host",
})

STRIPPED_RESPONSE_HEADERS = HOP_BY_HOP_HEADERS | frozenset({
    "authorization",
    "cf-access-client-id",
    "cf-access-client-secret",
    "cf-access-jwt-assertion",
    "set-cookie",
})

STRIPPED_ERROR_RESPONSE_HEADERS = STRIPPED_RESPONSE_HEADERS | frozenset({
    "content-encoding",
    "content-length",
    "content-type",
})


@dataclass(frozen=True)
class ProxyConfig:
    host: str
    port: int
    base_path: str
    client_id: str
    client_secret: str
    ssl_context: ssl.SSLContext
    timeout: float = DEFAULT_UPSTREAM_TIMEOUT_SECONDS


def _contains_ctl(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def validate_cache_url(raw_url: str) -> tuple[str, int, str]:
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
    base_path = parsed.path.rstrip("/")
    return parsed.hostname, port, base_path


def build_ssl_context(env: Mapping[str, str]) -> ssl.SSLContext:
    cafile = env.get("SSL_CERT_FILE") or env.get("NIX_SSL_CERT_FILE") or None
    if cafile is not None:
        return ssl.create_default_context(cafile=cafile)

    context = ssl.create_default_context()
    if context.cert_store_stats().get("x509_ca", 0) == 0 and FALLBACK_CA_BUNDLE.is_file():
        context.load_verify_locations(cafile=str(FALLBACK_CA_BUNDLE))
    return context


def load_config(env: Mapping[str, str]) -> ProxyConfig:
    host, port, base_path = validate_cache_url(env.get("CACHE_URL", ""))
    client_id = env.get("CF_ACCESS_CLIENT_ID", "")
    client_secret = env.get("CF_ACCESS_CLIENT_SECRET", "")
    if not client_id or not client_secret:
        raise ValueError("missing Cloudflare Access credentials")
    if _contains_ctl(client_id) or _contains_ctl(client_secret):
        raise ValueError("invalid Cloudflare Access credentials")
    return ProxyConfig(
        host=host,
        port=port,
        base_path=base_path,
        client_id=client_id,
        client_secret=client_secret,
        ssl_context=build_ssl_context(env),
    )


def _is_stripped_header(lower_name: str, blocked: frozenset[str] | set[str]) -> bool:
    return lower_name in blocked or lower_name.startswith("cf-access-")


def _connection_header_tokens(headers: object) -> set[str]:
    tokens: set[str] = set()
    get_all = getattr(headers, "get_all", None)
    if callable(get_all):
        values = get_all("Connection", [])
    else:
        raw = headers.get("Connection", "") if hasattr(headers, "get") else ""
        values = [raw] if raw else []
    for raw_value in values:
        for item in str(raw_value).split(","):
            token = item.strip().lower()
            if token:
                tokens.add(token)
    return tokens


class ProxyServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 128

    def __init__(self, server_address: tuple[str, int], config: ProxyConfig) -> None:
        self.config = config
        super().__init__(server_address, ProxyHandler)

    def server_bind(self) -> None:
        # Skip HTTPServer.server_bind's socket.getfqdn("127.0.0.1") reverse DNS lookup.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = str(host)
        self.server_port = int(port)


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: ProxyServer

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def __getattr__(self, name: str) -> object:
        if name.startswith("do_"):
            return self._handle_method_not_allowed
        raise AttributeError(name)

    def _send_empty_response(
        self,
        status: int,
        *,
        extra_headers: list[tuple[str, str]] | None = None,
        close: bool = False,
    ) -> None:
        self.send_response(status)
        if extra_headers:
            for key, value in extra_headers:
                self.send_header(key, value)
        self.send_header("Content-Length", "0")
        if close:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()

    def _handle_method_not_allowed(self) -> None:
        self._send_empty_response(
            405,
            extra_headers=[("Allow", "GET, HEAD")],
            close=True,
        )

    def handle_expect_100(self) -> bool:
        if self.command not in ALLOWED_METHODS:
            self._handle_method_not_allowed()
            return False
        self.send_response_only(100)
        self.end_headers()
        return True

    def do_GET(self) -> None:
        self._forward("GET")

    def do_HEAD(self) -> None:
        self._forward("HEAD")

    def _build_upstream_path(self) -> str:
        if not self.path.startswith("/") or _contains_ctl(self.path):
            raise ValueError("invalid request path")
        return f"{self.server.config.base_path}{self.path}"

    def _collect_upstream_headers(self) -> list[tuple[str, str]]:
        connection_tokens = _connection_header_tokens(self.headers)
        blocked = STRIPPED_REQUEST_HEADERS | connection_tokens
        forwarded: list[tuple[str, str]] = []
        for key, value in self.headers.items():
            if _is_stripped_header(key.lower(), blocked):
                continue
            forwarded.append((key, value))
        forwarded.append(("CF-Access-Client-Id", self.server.config.client_id))
        forwarded.append(("CF-Access-Client-Secret", self.server.config.client_secret))
        return forwarded

    def _has_unexpected_request_body(self) -> bool:
        if self.headers.get("Transfer-Encoding"):
            return True
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            return False
        try:
            return int(raw_length) != 0
        except ValueError:
            return True

    def _forward(self, method: str) -> None:
        try:
            upstream_path = self._build_upstream_path()
        except ValueError:
            self._send_empty_response(400, close=True)
            return

        if self._has_unexpected_request_body():
            self.close_connection = True

        config = self.server.config
        conn = http.client.HTTPSConnection(
            config.host,
            config.port,
            timeout=config.timeout,
            context=config.ssl_context,
        )
        self._response_started = False
        try:
            conn.putrequest(method, upstream_path, skip_accept_encoding=True)
            for key, value in self._collect_upstream_headers():
                conn.putheader(key, value)
            conn.endheaders()

            response = conn.getresponse()
            self._relay_response(method, response)
        except (OSError, http.client.HTTPException, EOFError, ssl.CertificateError) as exc:
            if self._response_started:
                self.close_connection = True
                return
            print(
                f"setup-nix: upstream request failed ({type(exc).__name__})",
                file=sys.stderr,
            )
            self._send_empty_response(502, close=True)
        finally:
            conn.close()

    def _relay_response(self, method: str, response: http.client.HTTPResponse) -> None:
        status = response.status
        connection_tokens = _connection_header_tokens(response.headers)

        if status >= 400:
            # Drain upstream error body without logging or forwarding it to avoid reflecting headers.
            if method != "HEAD":
                while response.read(CHUNK_SIZE):
                    pass
            blocked = STRIPPED_ERROR_RESPONSE_HEADERS | connection_tokens
            safe_headers = [
                (key, value)
                for key, value in response.getheaders()
                if not _is_stripped_header(key.lower(), blocked)
            ]
            self._response_started = True
            self._send_empty_response(status, extra_headers=safe_headers)
            return

        blocked = STRIPPED_RESPONSE_HEADERS | connection_tokens
        headers_to_send: list[tuple[str, str]] = []
        has_content_length = False
        for key, value in response.getheaders():
            lower = key.lower()
            if _is_stripped_header(lower, blocked):
                continue
            if lower == "content-length":
                has_content_length = True
            headers_to_send.append((key, value))

        no_body = method == "HEAD" or status in (204, 304)
        self._response_started = True
        self.send_response(status)
        for key, value in headers_to_send:
            self.send_header(key, value)
        if not no_body and not has_content_length:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()

        if no_body:
            return

        while True:
            chunk = response.read(CHUNK_SIZE)
            if not chunk:
                break
            self.wfile.write(chunk)
        self.wfile.flush()


def write_ready_file(path: Path, port: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ready-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(f"{port}\n")
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run local read-only Nix cache auth proxy.")
    parser.add_argument(
        "--ready-file",
        type=Path,
        default=None,
        help="Path to write the bound loopback port once listening.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        config = load_config(os.environ)
    except (ValueError, OSError):
        print("::error::setup-nix proxy configuration error.", file=sys.stderr)
        return 1

    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, signal.SIG_IGN)

    server = ProxyServer(("127.0.0.1", 0), config)
    port = server.server_address[1]

    stop_event = threading.Event()

    def _handle_signal(_signum: int, _frame: object) -> None:
        stop_event.set()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    server_thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.1},
        daemon=True,
    )
    server_thread.start()

    try:
        if args.ready_file is not None:
            write_ready_file(args.ready_file, port)
        else:
            print(port, flush=True)

        while not stop_event.is_set() and server_thread.is_alive():
            stop_event.wait(timeout=0.5)
    finally:
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=5.0)

    return 0


if __name__ == "__main__":
    sys.exit(main())
