#!/usr/bin/env python3
"""Local loopback HTTP-to-HTTPS proxy injecting Cloudflare Access service token headers."""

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

ALLOWED_METHODS = frozenset({"GET", "HEAD", "PUT"})
CHUNK_SIZE = 65536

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
    "content-length",
    "expect",
    "host",
})

STRIPPED_RESPONSE_HEADERS = HOP_BY_HOP_HEADERS | frozenset({
    "authorization",
    "cf-access-client-id",
    "cf-access-client-secret",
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
    base_path = parsed.path.rstrip("/")
    return parsed.hostname, port, base_path


def load_config(env: Mapping[str, str]) -> ProxyConfig:
    host, port, base_path = validate_cache_url(env.get("NIX_CACHE_URL", ""))
    client_id = env.get("CF_ACCESS_CLIENT_ID", "")
    client_secret = env.get("CF_ACCESS_CLIENT_SECRET", "")
    if not client_id or not client_secret:
        raise ValueError("missing Cloudflare Access credentials")
    if _contains_ctl(client_id) or _contains_ctl(client_secret):
        raise ValueError("invalid Cloudflare Access credentials")
    cafile = env.get("SSL_CERT_FILE") or None
    return ProxyConfig(
        host=host,
        port=port,
        base_path=base_path,
        client_id=client_id,
        client_secret=client_secret,
        ssl_context=ssl.create_default_context(cafile=cafile),
    )


def _connection_header_tokens(headers: Mapping[str, str]) -> set[str]:
    tokens: set[str] = set()
    raw = headers.get("Connection", "")
    for item in raw.split(","):
        token = item.strip().lower()
        if token:
            tokens.add(token)
    return tokens


class _BadRequestError(Exception):
    """Raised when the client sends a malformed request body."""


class ProxyServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], config: ProxyConfig) -> None:
        self.config = config
        super().__init__(server_address, ProxyHandler)

    def server_bind(self) -> None:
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
            extra_headers=[("Allow", "GET, HEAD, PUT")],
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

    def do_PUT(self) -> None:
        self._forward("PUT")

    def _build_upstream_path(self) -> str:
        if not self.path.startswith("/") or _contains_ctl(self.path):
            raise ValueError("invalid request path")
        return f"{self.server.config.base_path}{self.path}"

    def _collect_upstream_headers(self) -> list[tuple[str, str]]:
        connection_tokens = _connection_header_tokens(self.headers)
        blocked = STRIPPED_REQUEST_HEADERS | connection_tokens
        forwarded: list[tuple[str, str]] = []
        for key, value in self.headers.items():
            if key.lower() in blocked:
                continue
            forwarded.append((key, value))
        forwarded.append(("CF-Access-Client-Id", self.server.config.client_id))
        forwarded.append(("CF-Access-Client-Secret", self.server.config.client_secret))
        return forwarded

    def _stream_fixed_body(self, conn: http.client.HTTPSConnection, content_length: int) -> None:
        remaining = content_length
        while remaining > 0:
            chunk = self.rfile.read(min(CHUNK_SIZE, remaining))
            if not chunk:
                raise EOFError("unexpected EOF while reading request body")
            conn.send(chunk)
            remaining -= len(chunk)

    def _stream_chunked_body(self, conn: http.client.HTTPSConnection) -> None:
        while True:
            size_line = self.rfile.readline(65537)
            if not size_line:
                raise EOFError("unexpected EOF while reading chunk size")
            size_token = size_line.split(b";", 1)[0].strip()
            try:
                chunk_size = int(size_token, 16)
            except ValueError as exc:
                raise _BadRequestError("invalid chunk size") from exc
            if chunk_size < 0:
                raise _BadRequestError("negative chunk size")
            if chunk_size == 0:
                while True:
                    trailer = self.rfile.readline(65537)
                    if not trailer or trailer in (b"\r\n", b"\n"):
                        break
                conn.send(b"0\r\n\r\n")
                return

            remaining = chunk_size
            while remaining > 0:
                data = self.rfile.read(min(CHUNK_SIZE, remaining))
                if not data:
                    raise EOFError("unexpected EOF while reading chunk data")
                conn.send(f"{len(data):x}\r\n".encode("ascii"))
                conn.send(data)
                conn.send(b"\r\n")
                remaining -= len(data)

            crlf = self.rfile.read(2)
            if crlf != b"\r\n":
                raise _BadRequestError("missing CRLF after chunk")

    def _forward(self, method: str) -> None:
        try:
            upstream_path = self._build_upstream_path()
        except ValueError:
            self._send_empty_response(400, close=True)
            return

        content_length: int | None = None
        is_chunked = False
        if method == "PUT":
            transfer_encoding = self.headers.get("Transfer-Encoding", "")
            if transfer_encoding:
                encodings = [part.strip().lower() for part in transfer_encoding.split(",") if part.strip()]
                if encodings == ["chunked"]:
                    is_chunked = True
                else:
                    self._send_empty_response(501, close=True)
                    return
            elif "Content-Length" in self.headers:
                try:
                    content_length = int(self.headers["Content-Length"])
                except ValueError:
                    self._send_empty_response(400, close=True)
                    return
                if content_length < 0:
                    self._send_empty_response(400, close=True)
                    return
            else:
                content_length = 0

        config = self.server.config
        conn = http.client.HTTPSConnection(
            config.host,
            config.port,
            context=config.ssl_context,
        )
        try:
            conn.putrequest(method, upstream_path, skip_accept_encoding=True)
            for key, value in self._collect_upstream_headers():
                conn.putheader(key, value)
            if method == "PUT":
                if is_chunked:
                    conn.putheader("Transfer-Encoding", "chunked")
                else:
                    conn.putheader("Content-Length", str(content_length or 0))
            conn.endheaders()

            if method == "PUT":
                if is_chunked:
                    self._stream_chunked_body(conn)
                elif content_length:
                    self._stream_fixed_body(conn, content_length)

            response = conn.getresponse()
            self._relay_response(method, response)
        except _BadRequestError:
            self._send_empty_response(400, close=True)
        except (OSError, http.client.HTTPException, EOFError, ssl.CertificateError) as exc:
            print(
                f"publish-nix-cache: upstream request failed ({type(exc).__name__})",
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
                if key.lower() not in blocked
            ]
            self._send_empty_response(status, extra_headers=safe_headers)
            return

        blocked = STRIPPED_RESPONSE_HEADERS | connection_tokens
        headers_to_send: list[tuple[str, str]] = []
        has_content_length = False
        for key, value in response.getheaders():
            lower = key.lower()
            if lower in blocked:
                continue
            if lower == "content-length":
                has_content_length = True
            headers_to_send.append((key, value))

        no_body = method == "HEAD" or status in (204, 304)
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
    parser = argparse.ArgumentParser(description="Run local Nix cache auth proxy.")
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
    except ValueError as exc:
        print(f"::error::publish-nix-cache proxy configuration error: {exc}", file=sys.stderr)
        return 1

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
