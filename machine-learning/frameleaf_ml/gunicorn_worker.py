"""Unix container Gunicorn/Uvicorn worker lifecycle; excluded from native desktop runtime."""

from __future__ import annotations

import sys
from socket import socket

from gunicorn.arbiter import Arbiter
from uvicorn import Server
from uvicorn.workers import UvicornWorker


class CustomUvicornServer(Server):
    """Uvicorn server variant that explicitly closes bound sockets before shutdown completes."""

    async def shutdown(self, sockets: list[socket] | None = None) -> None:
        for sock in sockets or ():
            sock.close()
        await super().shutdown()


class CustomUvicornWorker(UvicornWorker):
    """Gunicorn ASGI worker wrapping the application with model download-key handling."""

    async def _serve(self) -> None:
        from .download_key import ModelDownloadKeyMiddleware

        self.config.app = ModelDownloadKeyMiddleware(self.wsgi)
        server = CustomUvicornServer(config=self.config)
        self._install_sigquit_handler()
        await server.serve(sockets=self.sockets)
        if not server.started:
            sys.exit(Arbiter.WORKER_BOOT_ERROR)
