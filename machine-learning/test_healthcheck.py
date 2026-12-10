import ast
import importlib.util
import os
import socket
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

HEALTHCHECK_SCRIPT = Path(__file__).parent / "scripts" / "healthcheck.py"


def _load_healthcheck_module() -> Any:
    spec = importlib.util.spec_from_file_location("frameleaf_ml_healthcheck", HEALTHCHECK_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _start_ping_server(status_code: int) -> tuple[ThreadingHTTPServer, threading.Thread]:
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            code = status_code if self.path == "/ping" else 404
            self.send_response(code)
            self.end_headers()
            if code == 200:
                self.wfile.write(b"pong")

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def test_healthcheck_uses_only_stdlib_imports() -> None:
    tree = ast.parse(HEALTHCHECK_SCRIPT.read_text(encoding="utf-8"))
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            assert node.level == 0, "healthcheck.py must not use relative imports"
            if node.module is not None:
                imported.add(node.module.split(".")[0])

    non_stdlib = imported - sys.stdlib_module_names
    assert non_stdlib == set(), f"healthcheck.py must not depend on third-party packages: {sorted(non_stdlib)}"


def test_build_ping_url_env_aliases_and_ipv6() -> None:
    healthcheck = _load_healthcheck_module()
    assert healthcheck.build_ping_url({}) == "http://localhost:3003/ping"
    assert healthcheck.build_ping_url({"FRAMELEAF_HOST": "0.0.0.0", "FRAMELEAF_PORT": "3010"}) == (
        "http://localhost:3010/ping"
    )
    assert healthcheck.build_ping_url({"IMMICH_HOST": "127.0.0.1", "IMMICH_PORT": "3004"}) == (
        "http://127.0.0.1:3004/ping"
    )
    assert healthcheck.build_ping_url(
        {"FRAMELEAF_HOST": "::1", "IMMICH_HOST": "127.0.0.1", "FRAMELEAF_PORT": "3005", "IMMICH_PORT": "3004"}
    ) == "http://[::1]:3005/ping"


def test_healthcheck_succeeds_without_site_packages_and_ignores_proxy() -> None:
    server, thread = _start_ping_server(200)
    try:
        env = {
            **os.environ,
            "FRAMELEAF_HOST": "127.0.0.1",
            "FRAMELEAF_PORT": str(server.server_port),
            "HTTP_PROXY": "http://127.0.0.1:1",
            "http_proxy": "http://127.0.0.1:1",
        }
        result = subprocess.run(
            [sys.executable, "-S", str(HEALTHCHECK_SCRIPT)],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stderr
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_healthcheck_supports_deprecated_immich_env_aliases() -> None:
    server, thread = _start_ping_server(200)
    try:
        env = {
            k: v
            for k, v in os.environ.items()
            if k not in {"FRAMELEAF_HOST", "FRAMELEAF_PORT", "IMMICH_HOST", "IMMICH_PORT"}
        }
        env["IMMICH_HOST"] = "127.0.0.1"
        env["IMMICH_PORT"] = str(server.server_port)
        result = subprocess.run(
            [sys.executable, "-S", str(HEALTHCHECK_SCRIPT)],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stderr
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_healthcheck_fails_on_non_200_status() -> None:
    server, thread = _start_ping_server(503)
    try:
        env = {
            **os.environ,
            "FRAMELEAF_HOST": "127.0.0.1",
            "FRAMELEAF_PORT": str(server.server_port),
        }
        result = subprocess.run(
            [sys.executable, "-S", str(HEALTHCHECK_SCRIPT)],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 1
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_healthcheck_fails_when_unreachable() -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        closed_port = sock.getsockname()[1]

    env = {
        **os.environ,
        "FRAMELEAF_HOST": "127.0.0.1",
        "FRAMELEAF_PORT": str(closed_port),
    }
    result = subprocess.run(
        [sys.executable, "-S", str(HEALTHCHECK_SCRIPT)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
