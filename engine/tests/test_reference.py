"""Reference bodies: another document or a STEP file shown for design, never exported."""

import json
from pathlib import Path

import numpy as np
import pytest
from build123d import Box, Face, Location, export_step, import_step
from conftest import Client, Payload, running

from sprocket_engine.document import Document, DocumentError
from sprocket_engine.export import write_step
from sprocket_engine.mesh import export_mesh, tessellate
from sprocket_engine.replay import replay, with_settings

BOARD: Payload = {
    "features": [
        {
            "id": "s",
            "type": "sketch",
            "plane": "XY",
            "rect": {"width": 10, "height": 10},
        },
        {"id": "b", "type": "extrude", "profile": "s", "distance": 2},
    ]
}
TRAY: Payload = [
    {
        "id": "ts",
        "type": "sketch",
        "plane": {"name": "XY", "offset": -3},
        "rect": {"width": 20, "height": 20},
    },
    {"id": "tray", "type": "extrude", "profile": "ts", "distance": 4},
]


def write(tmp_path: Path, name, document):
    path = tmp_path / name
    path.write_text(json.dumps(document))
    return path


def build(tmp_path: Path, features):
    document = Document.load(write(tmp_path, "case.sprocket", {"features": features}))
    part, ctx = replay(document.for_replay(), return_context=True)
    return document, part, ctx


def test_a_referenced_document_is_a_reference_body_left_out_of_the_part(tmp_path: Path) -> None:
    write(tmp_path, "board.sprocket", BOARD)
    _, part, ctx = build(
        tmp_path, [{"id": "ref", "type": "reference", "file": "board.sprocket"}, *TRAY]
    )
    assert part is not None
    assert [(body.id, body.reference) for body in ctx.bodies] == [
        ("ref", True),
        ("tray", False),
    ]
    assert part.volume == pytest.approx(20 * 20 * 4)
    assert ctx.bodies[0].shape.volume == pytest.approx(200)


def test_the_mesh_puts_reference_bodies_after_the_part_and_step_leaves_them_out(
    tmp_path: Path,
) -> None:
    write(tmp_path, "board.sprocket", BOARD)
    _, part, ctx = build(
        tmp_path, [{"id": "ref", "type": "reference", "file": "board.sprocket"}, *TRAY]
    )
    assert part is not None
    bodies = with_settings(ctx.bodies, {})
    header: Payload = export_mesh(part, tmp_path / "part.mesh", None, bodies)
    assert [(body["id"], body["reference"]) for body in header["bodies"]] == [
        ("tray", False),
        ("ref", True),
    ]
    assert header["counts"]["faces"] == 12
    write_step(part, tmp_path / "part.step", bodies)
    assert import_step(tmp_path / "part.step").volume == pytest.approx(1600)


REFERENCED_TRAY: Payload = [
    {"id": "ref", "type": "reference", "file": "board.sprocket"},
    *TRAY,
]


def ghosts(header: dict[str, list[dict[str, object]]]) -> list[tuple[object, object]]:
    return [(body["id"], body.get("ghost")) for body in header["bodies"]]


def test_a_reference_is_a_ghost_by_default_and_any_body_can_be_set_either_way(
    tmp_path: Path,
) -> None:
    _ = write(tmp_path, "board.sprocket", BOARD)
    document, part, ctx = build(tmp_path, REFERENCED_TRAY)
    mesh_path = tmp_path / "part.mesh"
    bodies: Payload = document.bodies
    settings = with_settings(ctx.bodies, bodies)
    header: Payload = export_mesh(part, mesh_path, None, settings)
    # The default writes no key, so an older document's mesh keeps its bytes.
    assert ghosts(header) == [("tray", None), ("ref", None)]

    _ = document.set_visibility("ref", ghost=False)
    _ = document.set_visibility("tray", ghost=True)
    assert document.bodies == {"ref": {"ghost": False}, "tray": {"ghost": True}}
    bodies = document.bodies
    settings = with_settings(ctx.bodies, bodies)
    header = export_mesh(part, mesh_path, None, settings)
    assert ghosts(header) == [("tray", True), ("ref", False)]

    # Back to the default stores nothing, and ghost and visible are kept apart.
    _ = document.set_visibility("ref", ghost=True)
    _ = document.set_visibility("tray", visible=False)
    _ = document.set_visibility("tray", ghost=False)
    assert document.bodies == {"tray": {"visible": False}}
    with pytest.raises(DocumentError, match="needs 'visible' or 'ghost'"):
        _ = document.set_visibility("tray")
    with pytest.raises(DocumentError, match="'ghost' must be true or false"):
        _ = document.set_visibility("tray", ghost="yes")


def test_ghosting_a_body_is_undoable_view_state(tmp_path: Path) -> None:
    _ = write(tmp_path, "board.sprocket", BOARD)
    with (
        running({"features": REFERENCED_TRAY}, tmp_path) as daemon,
        Client(daemon.socket_path) as client,
    ):
        log_length = len(daemon.session.document.log)
        assert ghosts(client.call("get_bodies")) == [("ref", True), ("tray", False)]
        _ = client.call("set_body", id="ref", ghost=False)
        assert ghosts(client.call("get_bodies"))[0] == ("ref", False)
        _ = client.call("undo")
        assert ghosts(client.call("get_bodies"))[0] == ("ref", True)
        assert len(daemon.session.document.log) == log_length
        edit: Payload = {"op": "set_body", "id": "tray", "ghost": True}
        with pytest.raises(Exception, match="use set_visibility"):
            _ = client.call("apply_edit", edits=[edit], author="test")


def test_a_step_reference_moves_by_translate(tmp_path: Path) -> None:
    export_step(Box(2, 2, 2), tmp_path / "cube.step")
    _, _, ctx = build(
        tmp_path,
        [
            {
                "id": "ref",
                "type": "reference",
                "file": "cube.step",
                "translate": [5, 0, 0],
            }
        ],
    )
    assert pytest.approx(5) == ctx.bodies[0].shape.center().X


def test_cutting_with_a_reference_keeps_it_on_screen(tmp_path: Path) -> None:
    write(tmp_path, "board.sprocket", BOARD)
    cut = {
        "id": "fit",
        "type": "boolean",
        "operation": "subtract",
        "base": "tray",
        "tool": "ref",
    }
    _, part, ctx = build(
        tmp_path,
        [{"id": "ref", "type": "reference", "file": "board.sprocket"}, *TRAY, cut],
    )
    assert part is not None
    assert [body.id for body in ctx.bodies] == ["ref", "tray"]
    assert part.volume == pytest.approx(
        1600 - 10 * 10 * 1
    )  # the board's lower 1 mm is inside the tray


def test_a_document_that_references_itself_fails_with_a_message(tmp_path: Path) -> None:
    path = write(
        tmp_path,
        "loop.sprocket",
        {"features": [{"id": "ref", "type": "reference", "file": "loop.sprocket"}]},
    )
    with pytest.raises(ValueError, match="includes itself"):
        replay(Document.load(path).for_replay())


def test_the_cache_key_follows_the_referenced_file(tmp_path: Path) -> None:
    board = write(tmp_path, "board.sprocket", BOARD)
    document = Document.load(
        write(
            tmp_path,
            "case.sprocket",
            {"features": [{"id": "ref", "type": "reference", "file": "board.sprocket"}]},
        )
    )
    before = document.for_replay()["features"][0]["source_sha256"]
    board.write_text(json.dumps(BOARD).replace('"distance": 2', '"distance": 3'))
    assert document.for_replay()["features"][0]["source_sha256"] != before


def test_check_clearance_reports_distance_and_overlap(tmp_path: Path) -> None:
    write(tmp_path, "board.sprocket", BOARD)
    features = [
        {"id": "ref", "type": "reference", "file": str(tmp_path / "board.sprocket")},
        *TRAY,
    ]
    with (
        running({"features": features}, tmp_path) as daemon,
        Client(daemon.socket_path) as client,
    ):
        (pair,) = client.call("check_clearance")["pairs"]
    assert pair["body"] == "tray"
    assert pair["reference"] == "ref"
    assert pair["distance"] == 0
    assert pair["overlap_volume"] == pytest.approx(100)


def test_the_orange_pi_case_example_wraps_the_board_without_touching_it_inside() -> None:
    """The Orange Pi case wraps the board without touching it.

    examples/orangepi-case.sprocket: the board is a reference body, the base and the lid are the
    exported bodies, one solid each, and neither shares volume with the board. The base touches
    it only from below (the posts), so lifting the board opens a gap, and the lid's groove
    clears the base's lip.
    """
    from pathlib import Path

    from build123d import Align, Box, Pos, ShapeList

    def volume(shared):
        pieces = (
            list(shared)
            if isinstance(shared, ShapeList)
            else [shared]
            if shared is not None
            else []
        )
        return sum(piece.volume for piece in pieces)

    document = Document.load(Path(__file__).parents[2] / "examples" / "orangepi-case.sprocket")
    part, ctx = replay(document.for_replay(), return_context=True)
    assert part is not None
    assert [(body.id, body.reference) for body in ctx.bodies] == [
        ("board", True),
        ("block", False),
        ("lid_block", False),
    ]
    board, base, lid = (body.shape for body in ctx.bodies)
    assert part.volume == pytest.approx(base.volume + lid.volume)
    for case in (base, lid):
        assert len(case.solids()) == 1
        assert case.is_valid
        assert volume(case.intersect(board)) == pytest.approx(0, abs=1e-6)
    assert base.distance_to(Pos(0, 0, 0.05) * board) == pytest.approx(0.05, abs=1e-6)
    assert volume(base.intersect(lid)) == pytest.approx(0, abs=1e-6)
    above = base.intersect(
        Pos(32.5, 16, 7.001) * Box(200, 200, 10, align=(Align.CENTER, Align.CENTER, Align.MIN))
    )
    assert above is not None
    (lip,) = above.solids()
    assert lip.distance_to(lid) == pytest.approx(document.parameters["lip_fit"], abs=1e-6)
    box = base.bounding_box()
    assert pytest.approx((-3, -3, 68, 35)) == (
        box.min.X,
        box.min.Y,
        box.max.X,
        box.max.Y,
    )


def test_the_orange_pi_green_face_entry_selects_exactly_the_picked_face() -> None:
    """The last appearance in the Orange Pi example colours one face.

    The last appearance in examples/orangepi-zero-3w.sprocket colours the one face Daniel
    picked: pin 28's cell, -Y side, area 2.24 x 2.5.
    """
    from pathlib import Path

    from sprocket_engine.selectors import resolve_selector

    document = Document.load(Path(__file__).parents[2] / "examples" / "orangepi-zero-3w.sprocket")
    shape, ctx = replay(document.for_replay(), return_context=True)
    assert shape is not None
    entry: Payload = document.appearances[-1]
    assert entry["color"] == "#2f9e44"
    (face,) = resolve_selector(shape, entry["select"], ctx)
    assert isinstance(face, Face)
    assert tuple(face.center()) == pytest.approx((23.61, 0.15, 2.45), abs=0.01)
    assert tuple(face.normal_at()) == pytest.approx((0, -1, 0))
    assert face.area == pytest.approx(5.6)


def test_the_mesh_draws_a_reference_where_rotate_and_translate_put_it(tmp_path: Path) -> None:
    # The op places a reference by giving it a location, and ocp-tessellate
    # returns a mesh in the shape's own frame plus that location. A mesh that
    # drops the location draws every reference at its file position, so a
    # moved part looks misplaced while its geometry is right.
    from test_mesh import read_mesh

    write(tmp_path, "board.sprocket", BOARD)
    reference = {
        "id": "ref",
        "type": "reference",
        "file": "board.sprocket",
        "rotate": [90, 0, 30],
        "translate": [40, -10, 25],
    }
    _, part, ctx = build(tmp_path, [reference, *TRAY])
    bodies = with_settings(ctx.bodies, {})
    export_mesh(part, tmp_path / "part.mesh", None, bodies)
    header, buffers = read_mesh(tmp_path / "part.mesh")

    faces_before = sum(body["faces"] for body in header["bodies"] if not body["reference"])
    per_face = buffers["triangles_per_face"].astype(int)
    first = per_face[:faces_before].sum()
    triangles = buffers["indices"].reshape(-1, 3)[first:]
    used = np.unique(triangles)
    vertices = buffers["vertices"].reshape(-1, 3)[used]
    normals = buffers["normals"].reshape(-1, 3)[used]

    box = ctx.bodies[0].shape.bounding_box()
    assert vertices.min(axis=0) == pytest.approx([box.min.X, box.min.Y, box.min.Z], abs=1e-3)
    assert vertices.max(axis=0) == pytest.approx([box.max.X, box.max.Y, box.max.Z], abs=1e-3)
    # Normals turn with the part: each one is the normal of a face of the moved board.
    face_normals = np.array([tuple(face.normal_at()) for face in ctx.bodies[0].shape.faces()])
    nearest = np.abs(normals @ face_normals.T).max(axis=1)
    assert nearest == pytest.approx(np.ones(len(normals)), abs=1e-4)


def test_a_moved_shape_meshes_in_the_same_place_every_time() -> None:
    # ocp-tessellate caches its result per shape and returns the same dict.
    # Placing that dict in place moved a reference once more on each rebuild
    # that hit the cache, so toggling any body's visibility made references
    # jump: a box at x 95..105 came back at 190..200 on the third call.
    box = Box(10, 10, 10).moved(Location((100, 0, 0)))
    for _ in range(4):
        vertices = tessellate(box).vertices.reshape(-1, 3)
        assert vertices[:, 0].min() == pytest.approx(95)
        assert vertices[:, 0].max() == pytest.approx(105)
