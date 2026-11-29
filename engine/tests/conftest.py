"""A daemon on a real socket, shared by the RPC and MCP suites."""

import contextlib
import json
import shutil
import tempfile
from collections.abc import Generator
from pathlib import Path
from typing import Any, override

import pytest

from sprocket_engine import rpc
from sprocket_engine.document import Document
from sprocket_engine.model import JSON
from sprocket_engine.rpc import Daemon, Session

# A document, feature or reply a test builds or reads. Tests index these
# several levels deep and splice them into each other, which a JSON union
# refuses at every step, so they are Any (see the tests environment in
# pyproject.toml).
type Payload = Any

SKETCH: Payload = {
    "id": "s1",
    "type": "sketch",
    "plane": "XY",
    "rect": {"width": 40, "height": 30},
}
EXTRUDE: Payload = {"id": "e1", "type": "extrude", "profile": "s1", "distance": 10}
ALL_EDGES: Payload = {"select": [{"op": "edges"}]}
BOX_DOCUMENT: Payload = {"features": [SKETCH, EXTRUDE], "rollback_index": 2}


class Client(rpc.Client):
    """The daemon's client, with replies typed as Payload for reading in a test."""

    @override
    def call(self, method: str, **params: JSON) -> Payload:
        return super().call(method, **params)


class Listener(Client):
    """A second client that keeps every notification the daemon sends it."""

    def __init__(self, socket_path: Path) -> None:
        self.seen: list[tuple[str, Payload]] = []
        super().__init__(
            socket_path, on_notification=lambda method, params: self.seen.append((method, params))
        )

    def heard(self, method: str) -> list[Payload]:
        """The params of every `method` notification so far.

        The ping first: the daemon answers in order, so every notification
        sent before the reply has arrived by the time it returns.
        """
        _ = self.call("ping")
        return [params for name, params in self.seen if name == method]


def document_file(daemon: Daemon) -> Path:
    """The file the daemon's document was opened from."""
    path = daemon.session.document.path
    assert path is not None, "the daemon's document has no file"
    return path


def recovery_file(daemon: Daemon) -> Path:
    """Where the daemon writes unsaved work."""
    path = daemon.recovery_path
    assert path is not None, "the daemon has no recovery file"
    return path


@pytest.fixture(autouse=True)
def _cache_in_tmp(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A test that names no cache directory must not fill the user's own."""
    monkeypatch.setenv("SPROCKET_CACHE_DIR", str(tmp_path_factory.mktemp("default-cache")))


@contextlib.contextmanager
def running(document: Payload, tmp_path: Path) -> Generator[Daemon]:
    """A daemon on a socket short enough for the kernel to bind.

    `sun_path` is 104 bytes on macOS and pytest's own tmp_path is most of that
    on its own, so the socket cannot live beside the document here.
    """
    path = tmp_path / "part.sprocket"
    path.write_text(json.dumps(document))
    socket_dir = Path(tempfile.mkdtemp())
    daemon = Daemon(
        Session(Document.load(path), cache_dir=tmp_path / "cache"),
        socket_dir / "d.sock",
    )
    daemon.start_in_background()
    try:
        yield daemon
    finally:
        daemon.shutdown()
        shutil.rmtree(socket_dir, ignore_errors=True)


@pytest.fixture
def daemon(tmp_path: Path) -> Generator[Daemon]:
    with running(BOX_DOCUMENT, tmp_path) as started:
        yield started


@pytest.fixture
def client(daemon: Daemon) -> Generator[Client]:
    with Client(daemon.socket_path) as connected:
        yield connected


@pytest.fixture
def listener(daemon: Daemon) -> Generator[Listener]:
    with Listener(daemon.socket_path) as connected:
        # The daemon registers a connection on its own thread, after connect()
        # returns. A reply proves it has, so nothing sent next is missed.
        _ = connected.call("ping")
        yield connected
