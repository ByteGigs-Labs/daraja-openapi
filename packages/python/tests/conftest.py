"""Starts @bytegigs/daraja-mock for the tests, and checks bodies against the spec."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

ROOT = Path(__file__).resolve().parents[3]
MOCK_CLI = ROOT / "packages" / "mock" / "dist" / "cli.js"
SPEC = yaml.safe_load((ROOT / "spec" / "daraja.openapi.yaml").read_text())
PASSKEY = "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919"

_registry = Registry().with_resource("spec", Resource(contents=SPEC, specification=DRAFT202012))


def conforms(schema: str, value: Any) -> list[str]:
    """Problems with ``value`` against components.schemas[schema]; empty if it matches."""
    validator = Draft202012Validator({"$ref": f"spec#/components/schemas/{schema}"}, registry=_registry)
    return [f"{'/'.join(map(str, e.path)) or '(root)'}: {e.message}" for e in validator.iter_errors(value)]


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="session")
def mock_url() -> Iterator[str]:
    url = os.environ.get("DARAJA_MOCK_URL")
    if url:
        yield url.rstrip("/")
        return
    if not MOCK_CLI.exists():
        pytest.skip("Build the mock first: npm run build -w packages/mock")
    port = _free_port()
    process = subprocess.Popen(  # noqa: S603
        ["node", str(MOCK_CLI), "--port", str(port), "--delay", "50", "--quiet"],  # noqa: S607
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    url = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
            break
        except OSError:
            time.sleep(0.05)
    yield url
    process.terminate()
    process.wait(timeout=5)


class Receiver:
    """Collects the callbacks the mock sends."""

    def __init__(self) -> None:
        self.received: list[tuple[str, Any]] = []
        self._event = threading.Condition()
        receiver = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("content-length", 0))
                body = json.loads(self.rfile.read(length) or b"null")
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ResultCode":"0","ResultDesc":"Accepted"}')
                with receiver._event:
                    receiver.received.append((self.path, body))
                    receiver._event.notify_all()

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def at(self, path: str) -> str:
        return self.url + path

    def next(self, timeout: float = 5.0) -> tuple[str, Any]:
        with self._event:
            seen = len(self.received)
            if not self._event.wait_for(lambda: len(self.received) > getattr(self, "_taken", 0), timeout):
                raise TimeoutError(f"no callback within {timeout}s (had {seen})")
            index = getattr(self, "_taken", 0)
            self._taken = index + 1
            return self.received[index]


@pytest.fixture
def receiver() -> Iterator[Receiver]:
    r = Receiver()
    yield r
    r.server.shutdown()


@pytest.fixture
def reset(mock_url: str) -> None:
    import httpx

    httpx.post(f"{mock_url}/__mock/reset")
