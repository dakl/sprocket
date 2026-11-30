"""The sprocket command line: build, serve, daemon and web.

sprocket build doc.sprocket --step out.step --stl out.stl --mesh out.mesh sprocket serve sprocket
web doc.sprocket.

`build` is the one-shot CLI: write a document as JSON, run this command,
read the exported files back. `serve` is the same replay() call kept behind
a warm process: importing build123d (OCP's OpenCascade bindings) costs
2-3s, so a fresh subprocess per edit made the app's "rebuilding" step
sluggish. The Swift app now launches `serve` once and sends it one build
request per line instead of re-launching `build` on every op edit.
"""

import argparse
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, cast

from build123d import Compound

from sprocket_engine.cache import default_cache_dir
from sprocket_engine.context import Body
from sprocket_engine.document import Document, DocumentError
from sprocket_engine.export import (
    ExportError,
    select_bodies,
    write_3mf,
    write_3mf_dir,
    write_step,
    write_stl,
    write_stl_dir,
)
from sprocket_engine.mesh import MeshHeader, export_mesh
from sprocket_engine.model import JSON, JSONObject, parse_json
from sprocket_engine.ops import REGISTRY
from sprocket_engine.replay import build_shape, failed_feature, with_settings

if TYPE_CHECKING:
    from collections.abc import Callable


def _out(text: str) -> None:
    """A line of the command's own output, on stdout."""
    _ = sys.stdout.write(f"{text}\n")
    _ = sys.stdout.flush()


def _err(text: str) -> None:
    """A line about a failure, on stderr."""
    _ = sys.stderr.write(f"{text}\n")


# argparse gives every argument as Any. These read one, and say what it is.


def _path(args: argparse.Namespace, name: str) -> Path | None:
    value: object = getattr(args, name, None)
    if value is None or isinstance(value, Path):
        return value
    raise TypeError(f"--{name} is not a path")


def _required_path(args: argparse.Namespace, name: str) -> Path:
    value = _path(args, name)
    if value is None:
        raise TypeError(f"{name} is required")
    return value


def _flag(args: argparse.Namespace, name: str) -> bool:
    value: object = getattr(args, name, False)
    return bool(value)


def _choice(args: argparse.Namespace, name: str) -> str:
    value: object = getattr(args, name, None)
    if not isinstance(value, str):
        raise TypeError(f"--{name} is not a choice")
    return value


def _names(args: argparse.Namespace, name: str) -> list[str] | None:
    value: object = getattr(args, name, None)
    if value is None:
        return None
    if not isinstance(value, list):
        raise TypeError(f"--{name} is not a list")
    items = cast("list[object]", value)
    return [str(item) for item in items]


def _number(args: argparse.Namespace, name: str) -> int:
    value: object = getattr(args, name, None)
    if not isinstance(value, int):
        raise TypeError(f"--{name} is not a number")
    return value


def main(argv: list[str] | None = None) -> int:
    """Run one `sprocket` command and return its exit code."""
    parser = argparse.ArgumentParser(
        prog="sprocket", description="Replay a Sprocket document and export the result."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    build = sub.add_parser("build", help="replay a document and export STEP/STL")
    _ = build.add_argument("document", type=Path, help="path to a document JSON file")
    _ = build.add_argument("--step", type=Path, help="write STEP to this path")
    _ = build.add_argument(
        "--stl", type=Path, help="write STL to this path, every body in one file"
    )
    _ = build.add_argument(
        "--stl-dir",
        type=Path,
        help="write one STL per body into this existing directory",
    )
    _ = build.add_argument(
        "--3mf", dest="three_mf", type=Path, help="write a 3MF with one object per body"
    )
    _ = build.add_argument(
        "--3mf-dir",
        dest="three_mf_dir",
        type=Path,
        help="write one 3MF per body (or per group, see --3mf-split) into this existing directory",
    )
    _ = build.add_argument(
        "--3mf-split",
        dest="three_mf_split",
        choices=("body", "group"),
        default="body",
        help="with --3mf-dir: one file per body (default), or one per body group",
    )
    _ = build.add_argument(
        "--body",
        dest="only_bodies",
        action="append",
        help="limit --step, --stl-dir, --3mf and --3mf-dir to this body id, name or group "
        "(repeatable)",
    )
    _ = build.add_argument(
        "--mesh",
        type=Path,
        help="write the viewer's tessellated mesh file to this path",
    )
    _ = build.add_argument(
        "--cache-dir",
        type=Path,
        default=None,
        help=("BREP cache directory (default: the user cache folder, see cache.default_cache_dir)"),
    )

    _ = sub.add_parser(
        "serve",
        help=(
            "read one JSON build request per line from stdin, keep build123d warm between builds"
        ),
    )

    daemon = sub.add_parser(
        "daemon",
        help="serve one document over a Unix socket, for the app, the viewer and agents",
    )
    _ = daemon.add_argument("document", type=Path, help="path to a document JSON file")
    _ = daemon.add_argument(
        "--socket",
        type=Path,
        default=None,
        help="socket path (default: <document>.sock)",
    )
    _ = daemon.add_argument("--cache-dir", type=Path, default=None, help="BREP cache directory")
    _ = daemon.add_argument(
        "--viewer-dir",
        type=Path,
        default=None,
        help=(
            "write part.mesh, features.json and schemas.json here after every change, "
            "for a viewer opened from disk"
        ),
    )
    _ = daemon.add_argument(
        "--no-autosave",
        action="store_true",
        help="keep edits in memory instead of writing the document after each one",
    )
    _ = daemon.add_argument(
        "--recovery",
        type=Path,
        default=None,
        help=(
            "with --no-autosave, copy unsaved edits here after every change, and "
            "delete the file once they are saved"
        ),
    )

    web = sub.add_parser(
        "web",
        help=(
            "serve one document to the viewer in a plain browser, and to agents over "
            "the daemon socket"
        ),
    )
    _ = web.add_argument("document", type=Path, help="path to a document JSON file")
    _ = web.add_argument(
        "--port",
        type=int,
        default=8765,
        help="HTTP port on 127.0.0.1 (0 picks a free one)",
    )
    _ = web.add_argument(
        "--socket",
        type=Path,
        default=None,
        help="daemon socket path (default: <document>.sock)",
    )
    _ = web.add_argument("--cache-dir", type=Path, default=None, help="BREP cache directory")
    _ = web.add_argument(
        "--viewer-dir",
        type=Path,
        default=None,
        help="the viewer's static files (default: the repo's viewer/)",
    )
    _ = web.add_argument(
        "--no-autosave",
        action="store_true",
        help="keep edits in memory instead of writing the document after each one",
    )

    _ = sub.add_parser(
        "schemas",
        help="print every op's JSON Schema, which the viewer builds its parameter forms from",
    )

    mcp = sub.add_parser("mcp", help="expose a running daemon's document as MCP tools over stdio")
    _ = mcp.add_argument(
        "--socket",
        type=Path,
        help="socket path of a running daemon (default: the newest running app)",
    )

    args = parser.parse_args(argv)
    commands: dict[str, Callable[[argparse.Namespace], int]] = {
        "build": _build,
        "serve": lambda _args: _serve(),
        "daemon": _daemon,
        "web": _web,
        "schemas": lambda _args: _schemas(),
        "mcp": _mcp,
    }
    command: object = getattr(args, "command", None)
    handler = commands.get(command) if isinstance(command, str) else None
    return handler(args) if handler else 1


@dataclass(frozen=True)
class Outputs:
    """The files one build writes. Any of them may be left out."""

    step: Path | None = None
    stl: Path | None = None
    mesh: Path | None = None
    stl_dir: Path | None = None
    three_mf: Path | None = None
    three_mf_dir: Path | None = None
    # One 3MF per "body" or per "group", in three_mf_dir.
    three_mf_split: str = "body"
    # Limits the per-body files (STEP, stl_dir, 3MF, 3mf_dir) to these bodies.
    only_bodies: list[str] | None = None

    def any(self) -> bool:
        """Whether the build writes anything at all."""
        return any((self.step, self.stl, self.mesh, self.stl_dir, self.three_mf, self.three_mf_dir))

    def clear(self) -> None:
        """Deletes the single-file exports, so none is left from before a rollback."""
        for path in (self.step, self.stl, self.mesh):
            if path and path.exists():
                path.unlink()


def _build_document(
    document_path: Path, outputs: Outputs, cache_dir: Path | None
) -> tuple[bool, str, str | None]:
    """Replays one document and exports it.

    Shared by `build` and `serve` so the daemon path can't silently drift from the
    one-shot CLI path.

    Returns (success, message, failed_feature_id). A feature that no longer
    builds is not a failed build: editing a sketch can break a later op, and
    the user still needs to see the part up to that point. So the export falls
    back to the prefix before the broken feature, and its id comes back so the
    app can mark it.

    The reading and checking is `Document.load`'s, not a second copy here. The
    daemon and this path have to agree on what counts as a document, and going
    through the same loader also means `build` resolves parameters the way the
    daemon does.
    """
    try:
        document = Document.load(document_path)
    except DocumentError as exc:
        return False, f"error: {exc}", None
    resolved_cache_dir = Path(cache_dir) if cache_dir else default_cache_dir()

    features = document.for_replay()["features"]
    rollback_index = document.rollback_index

    try:
        result, failed_id, context = build_shape(features, rollback_index, resolved_cache_dir)
    except Exception as exc:  # noqa: BLE001
        failed = failed_feature(exc)
        return False, f"error: {exc}", failed.feature_id if failed else None

    if result is None:
        # rollback_index=0: a valid empty document, not a failure. Clear any
        # stale export from before the rollback instead of leaving it behind.
        outputs.clear()
        return True, "replayed ok: empty document", failed_id

    bodies = with_settings(context.bodies, {**document.bodies})
    messages: list[str] = []
    if failed_id:
        messages.append(f"feature {failed_id!r} no longer builds, showing the part before it")
    try:
        messages.extend(
            _export(
                result, select_bodies(bodies, outputs.only_bodies), document.appearances, outputs
            )
        )
    except ExportError as exc:
        return False, f"error: {exc}", failed_id
    except OSError as exc:
        filename: object = getattr(exc, "filename", None)
        return False, f"error: cannot write {filename}: {exc.strerror}", failed_id
    if len(bodies) > 1:
        messages.append(f"{len(bodies)} bodies: {', '.join(body.name for body in bodies)}")
    if not outputs.any():
        messages.append(f"replayed ok: volume={result.volume:.3f} mm^3")
    return True, "\n".join(messages), failed_id


def _export(
    result: Compound, bodies: list[Body], appearances: list[JSONObject], outputs: Outputs
) -> list[str]:
    """Writes each file `outputs` names and says what it wrote, one line each."""
    messages: list[str] = []
    if outputs.step:
        write_step(result, outputs.step, bodies)
        messages.append(f"wrote {outputs.step}")
    if outputs.stl:
        write_stl(result, outputs.stl)
        messages.append(f"wrote {outputs.stl}")
    if outputs.stl_dir:
        messages.extend(f"wrote {path}" for path in write_stl_dir(bodies, outputs.stl_dir))
    if outputs.three_mf:
        write_3mf(bodies, outputs.three_mf)
        messages.append(f"wrote {outputs.three_mf}")
    if outputs.three_mf_dir:
        written = write_3mf_dir(bodies, outputs.three_mf_dir, outputs.three_mf_split)
        messages.extend(f"wrote {path}" for path in written)
    if outputs.mesh:
        header: MeshHeader = export_mesh(result, outputs.mesh, appearances, bodies)
        counts = header["counts"]
        messages.append(
            f"wrote {outputs.mesh} ({counts['faces']} faces, {counts['triangles']} triangles, "
            f"{counts['edges']} edges)"
        )
    return messages


def _build(args: argparse.Namespace) -> int:
    outputs = Outputs(
        step=_path(args, "step"),
        stl=_path(args, "stl"),
        mesh=_path(args, "mesh"),
        stl_dir=_path(args, "stl_dir"),
        three_mf=_path(args, "three_mf"),
        three_mf_dir=_path(args, "three_mf_dir"),
        three_mf_split=_choice(args, "three_mf_split"),
        only_bodies=_names(args, "only_bodies"),
    )
    success, output, _ = _build_document(
        _required_path(args, "document"), outputs, _path(args, "cache_dir")
    )
    if not success:
        _err(output)
        return 1
    _out(output)
    return 0


def _document_path(request: JSON) -> Path:
    document = _request_path(request, "document")
    if document is None:
        raise TypeError("'document' must be a path")
    return document


def _request_path(request: JSON, key: str) -> Path | None:
    if not isinstance(request, dict):
        raise TypeError("a build request must be a JSON object")
    value = request[key] if key == "document" else request.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise TypeError(f"{key!r} must be a path")
    return Path(value)


def _serve() -> int:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            request = parse_json(line)
            outputs = Outputs(
                step=_request_path(request, "step"),
                stl=_request_path(request, "stl"),
                mesh=_request_path(request, "mesh"),
            )
            success, output, failed_id = _build_document(
                _document_path(request), outputs, _request_path(request, "cache_dir")
            )
        except Exception as exc:  # noqa: BLE001
            success, output, failed_id = False, f"error: {exc}", None
        _out(json.dumps({"success": success, "output": output, "failed_feature": failed_id}))
    return 0


def _daemon(args: argparse.Namespace) -> int:
    # Imported here, not at module scope, so `sprocket build` keeps starting
    # without paying for the socket machinery it never uses.
    from sprocket_engine.rpc import Daemon, Session  # noqa: PLC0415 -- `sprocket build` must start without the daemon's socket machinery

    document_path = _required_path(args, "document")
    try:
        document = Document.load(document_path)
    except DocumentError as exc:
        _err(f"error: {exc}")
        return 1

    socket_path = _path(args, "socket") or Path(str(document_path) + ".sock")
    session = Session(document, _path(args, "cache_dir"))
    server = Daemon(
        session,
        socket_path,
        autosave=not _flag(args, "no_autosave"),
        viewer_dir=_path(args, "viewer_dir"),
        recovery_path=_path(args, "recovery"),
    )
    _ = server.publish_viewer_files()
    # A script, `sprocket build`, git or another editor can rewrite the file
    # while the app has it open. See Daemon.check_file for the rule.
    server.start_watching()
    _out(f"listening on {socket_path} (revision {document.revision})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()
    return 0


def _schemas() -> int:
    _out(json.dumps({name: op.schema for name, op in sorted(REGISTRY.items())}, indent=2))
    return 0


def _web(args: argparse.Namespace) -> int:
    from sprocket_engine.rpc import Daemon, Session  # noqa: PLC0415 -- `sprocket build` must start without the daemon's socket machinery
    from sprocket_engine.web import WebApp, make_server  # noqa: PLC0415 -- only `sprocket web` needs the HTTP server

    document_path = _required_path(args, "document")
    try:
        document = Document.load(document_path)
    except DocumentError as exc:
        _err(f"error: {exc}")
        return 1

    viewer_dir = _path(args, "viewer_dir") or Path(__file__).resolve().parents[3] / "viewer"
    if not (viewer_dir / "index.html").exists():
        _err(f"error: no viewer at {viewer_dir}: pass --viewer-dir")
        return 1

    socket_path = _path(args, "socket") or Path(str(document_path) + ".sock")
    daemon = Daemon(
        Session(document, _path(args, "cache_dir")),
        socket_path,
        autosave=not _flag(args, "no_autosave"),
    )
    daemon.start_in_background()
    daemon.start_watching()
    server = make_server(WebApp(daemon, viewer_dir), _number(args, "port"))
    _out(f"serving http://127.0.0.1:{server.server_address[1]}/ (agents attach at {socket_path})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        daemon.shutdown()
    return 0


def _mcp(args: argparse.Namespace) -> int:
    from sprocket_engine.mcp_server import run  # noqa: PLC0415 -- the mcp extra is optional

    return run(_path(args, "socket"))


if __name__ == "__main__":
    raise SystemExit(main())
