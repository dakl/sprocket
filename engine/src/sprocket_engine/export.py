"""STEP, STL, 3MF and section (DXF, SVG) export with errors a person can act on.

build123d hides why a write failed. `export_step` raises a bare "Failed to
write STEP file", and `export_stl` returns False on a denied path. So each path
is opened here first, which raises the OS error with its reason, and a False
from build123d becomes an error that names the file.
"""

import copy
import re
from pathlib import Path
from typing import NotRequired, TypedDict, cast

from build123d import (
    Color,
    Compound,
    ExportDXF,
    ExportSVG,
    Face,
    Mesher,
    ShapeList,
    export_step,
    export_stl,
)


class ExportError(Exception):
    pass


class Body(TypedDict):
    """A body as `replay.with_settings` hands it to the exporters."""

    id: str
    shape: object  # a build123d shape; the exporters only pass it on
    reference: bool
    name: NotRequired[str]
    color: NotRequired[str | None]
    group: NotRequired[str | None]


def _check_writable(path: Path, kind: str) -> None:
    if not path.parent.is_dir():
        raise ExportError(
            f"cannot write {kind} file {path}: the directory {path.parent} does not exist"
        )
    try:
        with path.open("ab"):
            pass
    except PermissionError:
        raise ExportError(f"cannot write {kind} file {path}: permission denied") from None
    except OSError as exc:
        raise ExportError(f"cannot write {kind} file {path}: {exc.strerror or exc}") from None


def _made(bodies: list[Body] | None) -> list[Body]:
    """The bodies that are part of what is made: every one but the references."""
    return [body for body in bodies or [] if not body["reference"]]


def _labelled(body: dict):
    """A copy of the body's shape that carries its name and colour.

    A copy of the body's shape carrying its name and colour, which build123d writes into STEP
    and 3MF. A copy, because the original sits in the cache.
    """
    shape = copy.copy(body["shape"])
    shape.label = body.get("name") or body["id"]
    if body.get("color"):
        shape.color = Color(body["color"])
    return shape


def write_step(shape, path, bodies=None) -> None:
    """Writes `shape` as STEP, with labelled solids when the bodies need them.

    With bodies that have names or colours, or more than one body, writes a compound of labelled
    solids so the STEP carries them. So it does when `bodies` was narrowed to one body that is
    not `shape`: that body sits inside the part's compound, and build123d cannot write it bare.
    Otherwise writes `shape` as it is, which keeps a plain one-body document byte-identical.
    """
    path = Path(path)
    _check_writable(path, "STEP")
    made = _made(bodies)
    narrowed = len(made) == 1 and made[0]["shape"] is not shape
    if (
        narrowed
        or len(made) > 1
        or any(body.get("color") or body.get("name", body["id"]) != body["id"] for body in made)
    ):
        shape = Compound(children=[_labelled(body) for body in made])
    try:
        written = export_step(shape, path)
    except Exception as exc:
        raise ExportError(f"cannot write STEP file {path}: {exc}") from exc
    if written is False:
        raise ExportError(f"cannot write STEP file {path}: the STEP writer refused it")


def write_stl(shape, path) -> None:
    path = Path(path)
    _check_writable(path, "STL")
    try:
        written = export_stl(shape, path)
    except Exception as exc:
        raise ExportError(f"cannot write STL file {path}: {exc}") from exc
    if written is False:
        raise ExportError(f"cannot write STL file {path}: the STL writer refused it")


def _file_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("_") or "body"


def _unique_files(names: list[str], directory: Path, extension: str) -> list[Path]:
    """A path in `directory` per name, numbered `_2`, `_3`... where two would clash.

    Names clash after `_file_name` cleans them ("A/B" and "A B" both become
    "A_B"), and without regard to case, because the Mac's file system ignores it.
    """
    used: set[str] = set()
    paths: list[Path] = []
    for name in names:
        stem = _file_name(name)
        candidate, number = stem, 1
        while candidate.lower() in used:
            number += 1
            candidate = f"{stem}_{number}"
        used.add(candidate.lower())
        paths.append(Path(directory) / f"{candidate}.{extension}")
    return paths


def write_stl_dir(bodies: list[Body], directory: str | Path) -> list[Path]:
    """One STL per body, named after the body, in an existing directory."""
    directory = Path(directory)
    if not directory.is_dir():
        raise ExportError(f"cannot write STL files to {directory}: the directory does not exist")
    made = _made(bodies)
    targets = _unique_files([body.get("name") or body["id"] for body in made], directory, "stl")
    written: list[Path] = []
    for body, target in zip(made, targets, strict=True):
        write_stl(body["shape"], target)
        written.append(target)
    return written


def select_bodies(bodies: list[Body], wanted: object) -> list[Body]:
    """The bodies whose id, name or group (or a group above it) is in `wanted`, or all when empty.

    `wanted` comes from JSON, so anything but a list of strings is refused. An
    unknown one is an error, not a silently smaller export.
    """
    if not wanted:
        return bodies
    if not isinstance(wanted, list):
        raise ExportError("'bodies' must be a list of body ids, names or groups")
    items = cast("list[object]", wanted)
    strings = [item for item in items if isinstance(item, str)]
    if len(strings) != len(items):
        raise ExportError("'bodies' must be a list of body ids, names or groups")
    chosen = set(strings)

    def keys(body: Body) -> set[str]:
        # A group also matches the groups it is inside: "Arm" picks "Arm/Upper".
        group = body.get("group") or ""
        parts = group.split("/") if group else []
        above = {"/".join(parts[: index + 1]) for index in range(len(parts))}
        return {key for key in (body["id"], body.get("name"), *above) if key}

    known = {key for body in bodies or [] for key in keys(body)}
    missing = sorted(chosen - known)
    if missing:
        raise ExportError(f"no body with id, name or group {', '.join(map(repr, missing))}")
    return [body for body in bodies if keys(body) & chosen]


def write_3mf_dir(bodies: list[Body], directory: str | Path, split: str = "body") -> list[Path]:
    """One 3MF per body, or per group, in an existing directory.

    With `split="group"` the bodies of one group share a file named after the
    group, one object per body, and a body in no group gets a file of its own.
    """
    if split not in ("body", "group"):
        raise ExportError(f"3MF split must be 'body' or 'group', not {split!r}")
    directory = Path(directory)
    if not directory.is_dir():
        raise ExportError(f"cannot write 3MF files to {directory}: the directory does not exist")
    if split == "group" and not any(body.get("group") for body in _made(bodies)):
        # Otherwise every body would get a file of its own, which reads as if
        # the grouping had worked.
        raise ExportError("no body is in a group: export a 3MF per body instead")
    # Keyed by group, or by body id for a body on its own, so a body named
    # like a group still gets a file of its own.
    files: dict[tuple[str, str], list[Body]] = {}
    for body in _made(bodies):
        group = body.get("group") if split == "group" else None
        files.setdefault(("group", group) if group else ("body", body["id"]), []).append(body)
    names = [
        key[1] if key[0] == "group" else members[0].get("name") or key[1]
        for key, members in files.items()
    ]
    written: list[Path] = []
    for members, target in zip(files.values(), _unique_files(names, directory, "3mf"), strict=True):
        write_3mf(members, target)
        written.append(target)
    return written


def write_3mf(bodies, path) -> None:
    """One 3MF with an object per body, carrying names and colours."""
    path = Path(path)
    _check_writable(path, "3MF")
    mesher = Mesher()
    for body in _made(bodies):
        # One mesh per solid. A body of several solids meshed as one compound
        # fails lib3mf's validity check (the Orange Pi heatsink, whose ears
        # touch the plate only along an edge, did).
        for solid in body["shape"].solids():
            try:
                mesher.add_shape(_labelled({**body, "shape": solid}))
            except Exception as exc:
                raise ExportError(
                    f"cannot write 3MF file {path}: body {body.get('name') or body['id']}: {exc}"
                ) from exc
    try:
        mesher.write(str(path))
    except Exception as exc:
        raise ExportError(f"cannot write 3MF file {path}: {exc}") from exc


def section_of(shape, plane):
    """The faces where `plane` cuts `shape`, in the plane's own 2D frame.

    The faces where `plane` cuts `shape`, moved into the plane's own 2D frame (its x_dir is +X,
    z = 0), or None when the plane misses the part.
    """
    box = shape.bounding_box()
    # A plane's origin can sit far from the part (a face plane's is the world
    # origin projected onto it), so the cutting face reaches past the whole box.
    reach = (box.center() - plane.origin).length + box.diagonal + 1
    cut = shape.intersect(Face.make_rect(2 * reach, 2 * reach, plane))
    faces = (
        []
        if cut is None
        else (cut.faces() if isinstance(cut, ShapeList) or hasattr(cut, "faces") else [])
    )
    return plane.to_local_coords(Compound(list(faces))) if faces else None


def write_section(section, path) -> None:
    """A section from `section_of` as DXF or SVG, chosen by the file's extension."""
    path = Path(path)
    kind = path.suffix.lower().lstrip(".")
    if kind not in ("dxf", "svg"):
        raise ExportError(f"cannot write a section to {path}: the file must end in .dxf or .svg")
    _check_writable(path, kind.upper())
    if kind == "dxf":
        drawing = ExportDXF()
        drawing.add_shape(section)
    else:
        drawing = ExportSVG()
        drawing.add_layer("section", fill_color=0xC8783C)
        drawing.add_shape(section, layer="section")
    drawing.write(str(path))
