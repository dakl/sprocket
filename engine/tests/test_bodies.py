"""Several bodies in one document: see SPEC.md, "M5, bodies"."""

import json
import math
import struct
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np
import pytest
from build123d import Mesher, import_step
from conftest import Client, Payload, running
from mcp import ClientSession

from sprocket_engine.cli import Outputs, _build_document
from sprocket_engine.document import Document, DocumentError
from sprocket_engine.export import (
    ExportError,
    select_bodies,
    write_3mf,
    write_3mf_dir,
    write_step,
    write_stl_dir,
)
from sprocket_engine.mesh import NO_COLOUR, export_mesh
from sprocket_engine.replay import build_shape, replay, with_settings

if TYPE_CHECKING:
    from sprocket_engine.model import JSON

CASE: Payload = [
    {"id": "cs", "type": "sketch", "plane": "XY", "rect": {"width": 20, "height": 20}},
    {"id": "case", "type": "extrude", "profile": "cs", "distance": 10},
    {
        "id": "ls",
        "type": "sketch",
        "plane": "XY",
        "circle": {"radius": 3, "center": [30, 0]},
    },
    {"id": "lid", "type": "extrude", "profile": "ls", "distance": 2},
]
SETTINGS: Payload = {
    "case": {"name": "Case", "color": "#ff0000"},
    "lid": {"name": "Lid", "visible": False},
}


def bodies_of(features, settings=None):
    part, ctx = replay({"features": features}, return_context=True)
    return part, with_settings(ctx.bodies, settings or {})


def test_two_unjoined_extrudes_are_two_bodies_in_one_compound() -> None:
    part, bodies = bodies_of(CASE)
    assert part is not None
    assert [body.id for body in bodies] == ["case", "lid"]
    assert part.volume == pytest.approx(4000 + math.pi * 9 * 2)
    # Face order runs body by body, which the mesh and picking rely on.
    expected = bodies[0].shape.faces() + bodies[1].shape.faces()
    assert all(a.is_same(b) for a, b in zip(part.faces(), expected, strict=True))


def test_a_boolean_ends_its_tools_body() -> None:
    joined = [
        *CASE,
        {
            "id": "u",
            "type": "boolean",
            "operation": "union",
            "base": "case",
            "tool": "lid",
        },
    ]
    _, bodies = bodies_of(joined)
    assert [(body.id, body.tip) for body in bodies] == [("case", "u")]


def test_a_feature_on_an_older_chain_member_replaces_the_body_as_before() -> None:
    fillet = {
        "id": "r",
        "type": "fillet",
        "base": "case",
        "radius": 1,
        "edges": {"select": [{"op": "edges"}, {"op": "filter_by", "axis": "Z"}]},
    }
    chamfer = {
        "id": "c",
        "type": "chamfer",
        "base": "case",
        "length": 1,
        "edges": {"select": [{"op": "edges"}, {"op": "filter_by", "axis": "Z"}]},
    }
    _, bodies = bodies_of([*CASE[:2], fillet, chamfer])
    assert [(body.id, body.tip) for body in bodies] == [("case", "c")]


def read_mesh(path):
    raw = path.read_bytes()
    (length,) = struct.unpack("<I", raw[:4])
    header = json.loads(raw[4 : 4 + length].rstrip(b"\0"))
    entry = header["buffers"].get("face_colors")
    colours = None
    if entry:
        start = 4 + length + entry["offset"]
        colours = np.frombuffer(raw[start : start + 4 * entry["length"]], dtype="<u4")
    return header, colours


def test_the_mesh_lists_bodies_in_face_order_with_colours(tmp_path: Path) -> None:
    part, bodies = bodies_of(CASE, SETTINGS)
    assert part is not None
    lid_top = {
        "color": "#00ff00",
        "select": {
            "select": [
                {"op": "faces"},
                {"op": "within", "box": [27, -3, 1.9, 33, 3, 2.1]},
            ]
        },
    }
    header, colours = read_mesh_after(export_mesh, part, bodies, [lid_top], tmp_path)
    assert colours is not None
    assert [(body["name"], body["faces"], body["visible"]) for body in header["bodies"]] == [
        ("Case", 6, True),
        ("Lid", 3, False),
    ]
    assert [body["tip"] for body in header["bodies"]] == ["case", "lid"]
    assert colours[:6].tolist() == [0xFF0000] * 6
    # The appearance indexes the part's faces, so it must land on the lid's top.
    top = next(
        index
        for index, face in enumerate(part.faces())
        if pytest.approx(2) == face.center().Z and pytest.approx(30) == face.center().X
    )
    assert colours[top] == 0x00FF00
    assert sorted(colours[6:].tolist()) == [0x00FF00, NO_COLOUR, NO_COLOUR]


def read_mesh_after(export, part, bodies, appearances, tmp_path: Path):
    path = tmp_path / "part.mesh"
    export(part, path, appearances, bodies)
    return read_mesh(path)


def test_step_carries_body_names_and_colours(tmp_path: Path) -> None:
    part, bodies = bodies_of(CASE, SETTINGS)
    assert part is not None
    write_step(part, tmp_path / "part.step", bodies)
    children = import_step(tmp_path / "part.step").children
    assert [child.label for child in children] == ["Case", "Lid"]
    assert tuple(children[0].color)[:3] == pytest.approx((1, 0, 0))


def test_a_plain_one_body_step_is_not_relabelled(tmp_path: Path) -> None:
    part, bodies = bodies_of(CASE[:2])
    assert part is not None
    write_step(part, tmp_path / "with.step", bodies)
    write_step(part, tmp_path / "without.step")

    def strip(path):
        return [line for line in path.read_text().splitlines() if not line.startswith("FILE_NAME")]

    assert strip(tmp_path / "with.step") == strip(tmp_path / "without.step")


def test_stl_per_body_and_3mf(tmp_path: Path) -> None:
    _, bodies = bodies_of(CASE, SETTINGS)
    written = write_stl_dir(bodies, tmp_path)
    assert sorted(path.name for path in written) == ["Case.stl", "Lid.stl"]
    write_3mf(bodies, tmp_path / "part.3mf")
    mesher = Mesher()
    mesher.read(str(tmp_path / "part.3mf"))
    assert mesher.mesh_count == 2


def test_3mf_per_body_and_a_chosen_body(tmp_path):
    _, bodies = bodies_of(CASE, SETTINGS)
    written = write_3mf_dir(bodies, tmp_path)
    assert sorted(path.name for path in written) == ["Case.3mf", "Lid.3mf"]
    for path in written:
        mesher = Mesher()
        mesher.read(str(path))
        assert mesher.mesh_count == 1
    assert [body.name for body in select_bodies(bodies, ["Lid"])] == ["Lid"]
    assert [body.id for body in select_bodies(bodies, ["lid"])] == ["lid"]
    with pytest.raises(ExportError, match="'nope'"):
        select_bodies(bodies, ["nope"])


def test_step_of_one_chosen_plain_body_holds_only_that_body(tmp_path):
    _, bodies = bodies_of(CASE)  # no settings, so neither body has a name or colour
    part, _ = bodies_of(CASE)
    assert part is not None
    write_step(part, tmp_path / "lid.step", select_bodies(bodies, ["lid"]))
    write_step(part, tmp_path / "all.step", bodies)
    from build123d import import_step

    lid = next(body for body in bodies if body.id == "lid")
    assert import_step(tmp_path / "lid.step").volume == pytest.approx(lid.shape.volume)
    assert import_step(tmp_path / "all.step").volume == pytest.approx(part.volume)


def test_a_bodies_filter_that_is_not_a_list_of_strings_is_refused():
    _, bodies = bodies_of(CASE, SETTINGS)
    for wanted in ("Lid", ["Lid", 3], {"Lid": 1}):
        with pytest.raises(ExportError, match="must be a list"):
            select_bodies(bodies, wanted)


def test_3mf_per_group(tmp_path):
    third = [
        {"id": "ts", "type": "sketch", "plane": "XY", "circle": {"radius": 2, "center": [-30, 0]}},
        {"id": "knob", "type": "extrude", "profile": "ts", "distance": 4},
    ]
    settings = {**SETTINGS, "case": {**SETTINGS["case"], "group": "Shell"}}
    settings["lid"] = {**SETTINGS["lid"], "group": "Shell"}
    _, bodies = bodies_of(CASE + third, settings)
    written = write_3mf_dir(bodies, tmp_path, "group")
    assert sorted(path.name for path in written) == ["Shell.3mf", "knob.3mf"]
    counts = {}
    for path in written:
        mesher = Mesher()
        mesher.read(str(path))
        counts[path.name] = mesher.mesh_count
    assert counts == {"Shell.3mf": 2, "knob.3mf": 1}
    assert [body.id for body in select_bodies(bodies, ["Shell"])] == ["case", "lid"]
    with pytest.raises(ExportError, match="split"):
        write_3mf_dir(bodies, tmp_path, "colour")
    # A nested group writes one file named by its whole path, and its parent picks it.
    settings["case"]["group"] = "Arm/Upper"
    settings["lid"]["group"] = "Arm"
    _, nested = bodies_of(CASE + third, settings)
    (tmp_path / "nested").mkdir()
    names = sorted(path.name for path in write_3mf_dir(nested, tmp_path / "nested", "group"))
    assert names == ["Arm.3mf", "Arm_Upper.3mf", "knob.3mf"]
    assert [body.id for body in select_bodies(nested, ["Arm"])] == ["case", "lid"]
    assert [body.id for body in select_bodies(nested, ["Arm/Upper"])] == ["case"]
    _, ungrouped = bodies_of(CASE, SETTINGS)
    with pytest.raises(ExportError, match="no body is in a group"):
        write_3mf_dir(ungrouped, tmp_path, "group")


def test_per_body_files_never_share_a_name(tmp_path):
    third = [
        {"id": "ts", "type": "sketch", "plane": "XY", "circle": {"radius": 2, "center": [-30, 0]}},
        {"id": "knob", "type": "extrude", "profile": "ts", "distance": 4},
    ]
    # Two bodies named alike apart from case, and a third named like a group.
    settings = {
        "case": {"name": "Part"},
        "lid": {"name": "part"},
        "knob": {"name": "Shell"},
    }
    _, bodies = bodies_of(CASE + third, settings)
    (tmp_path / "a").mkdir()
    names = [path.name for path in write_3mf_dir(bodies, tmp_path / "a")]
    assert names == ["Part.3mf", "part_2.3mf", "Shell.3mf"]
    names = [path.name for path in write_stl_dir(bodies, tmp_path / "a")]
    assert names == ["Part.stl", "part_2.stl", "Shell.stl"]
    settings["case"]["group"] = "Shell"
    settings["lid"]["group"] = "Shell"
    _, bodies = bodies_of(CASE + third, settings)
    (tmp_path / "b").mkdir()
    names = [path.name for path in write_3mf_dir(bodies, tmp_path / "b", "group")]
    assert names == ["Shell.3mf", "Shell_2.3mf"]


def test_deleting_a_feature_drops_its_body_settings_and_undo_restores_them():
    document = Document(
        CASE, bodies={"lid": {"name": "Lid", "group": "Shell"}, "gone": {"name": "Old"}}
    )
    # An entry that names no feature is dropped on load.
    assert document.bodies == {"lid": {"name": "Lid", "group": "Shell"}}
    before = document.snapshot()
    document.apply_edits([{"op": "delete", "id": "lid"}], None, "test")
    assert document.bodies == {}
    # A new feature with the freed id starts with no settings.
    document.apply_edits(
        [
            {
                "op": "insert",
                "feature": {"id": "lid", "type": "extrude", "profile": "ls", "distance": 3},
            }
        ],
        None,
        "test",
    )
    assert document.bodies == {}
    document.restore(before, "test")
    assert document.bodies == {"lid": {"name": "Lid", "group": "Shell"}}


def test_set_body_sets_and_clears_a_group():
    document = Document(CASE)
    document.apply_edits([{"op": "set_body", "id": "lid", "group": "Shell"}], None, "test")
    assert document.bodies == {"lid": {"group": "Shell"}}
    for bad in ("", "Arm/", "/Arm", "Arm//Upper", 3):
        with pytest.raises(DocumentError, match="body group must be a name"):
            document.apply_edits([{"op": "set_body", "id": "lid", "group": bad}], None, "test")
    document.apply_edits([{"op": "set_body", "id": "lid", "group": "Arm/Upper"}], None, "test")
    assert document.bodies == {"lid": {"group": "Arm/Upper"}}
    document.apply_edits([{"op": "set_body", "id": "lid", "group": None}], None, "test")
    assert document.bodies == {}


def test_saved_groups_last_while_empty_and_undo_restores_them(tmp_path):
    document = Document(CASE)
    path = tmp_path / "plain.sprocket"
    document.save(path)
    # A file with no saved groups keeps its bytes: no empty "groups" key.
    assert "groups" not in json.loads(path.read_text())
    before = document.snapshot()
    document.apply_edits([{"op": "set_groups", "groups": ["Arm", "Arm/Upper"]}], None, "test")
    assert document.groups == ["Arm", "Arm/Upper"]
    assert document.log[-1]["action"] == "set_groups"
    document.save(path)
    assert Document.load(path).groups == ["Arm", "Arm/Upper"]
    bad_groups: list[JSON] = [["Arm", "Arm"], ["Arm/"], "Arm", None]
    for bad in bad_groups:
        with pytest.raises(DocumentError, match=r"groups|group must"):
            document.apply_edits([{"op": "set_groups", "groups": bad}], None, "test")
    document.restore(before, "test")
    assert document.groups == []


def test_set_body_validates_and_undo_restores(tmp_path: Path) -> None:
    document = Document(CASE)
    before = document.snapshot()
    document.apply_edits(
        [{"op": "set_body", "id": "lid", "color": "#00ff00", "name": "Lid"}],
        None,
        "test",
    )
    assert document.bodies == {"lid": {"color": "#00ff00", "name": "Lid"}}
    document.apply_edits([{"op": "set_body", "id": "lid", "color": None}], None, "test")
    assert document.bodies == {"lid": {"name": "Lid"}}
    with pytest.raises(DocumentError, match="#rrggbb"):
        document.apply_edits([{"op": "set_body", "id": "lid", "color": "green"}], None, "test")
    with pytest.raises(DocumentError, match="no feature"):
        document.apply_edits([{"op": "set_body", "id": "nope", "name": "x"}], None, "test")
    document.restore(before, "test")
    assert document.bodies == {}
    path = tmp_path / "d.sprocket"
    document.set_visibility("case", visible=False)
    document.save(path)
    assert Document.load(path).bodies == {"case": {"visible": False}}
    with pytest.raises(DocumentError, match="use set_visibility"):
        document.apply_edits([{"op": "set_body", "id": "case", "visible": True}], None, "test")


def test_hiding_a_body_is_undoable_view_state_with_no_log_entry(tmp_path: Path) -> None:
    with (
        running({"features": CASE}, tmp_path) as daemon,
        Client(daemon.socket_path) as client,
    ):
        log_length = len(daemon.session.document.log)
        timeline = client.call("get_timeline")
        client.call("set_visibility", id="lid", visible=False)
        assert client.call("get_bodies")["bodies"][1]["visible"] is False
        client.call("undo")
        assert client.call("get_bodies")["bodies"][1]["visible"] is True
        client.call("redo")
        assert client.call("get_bodies")["bodies"][1]["visible"] is False
        # set_body with visible goes the same way.
        client.call("set_body", id="lid", visible=True)
        assert client.call("get_bodies")["bodies"][1]["visible"] is True
        assert len(daemon.session.document.log) == log_length
        assert client.call("get_timeline")["timeline"] == timeline["timeline"]


def test_hiding_several_bodies_is_one_undo_step(tmp_path):
    with (
        running({"features": CASE}, tmp_path) as daemon,
        Client(daemon.socket_path) as client,
    ):
        before = daemon.session.document.revision
        reply = client.call("set_visibility", ids=["case", "lid"], visible=False)
        assert reply["revision"] == before + 1
        assert [body["visible"] for body in client.call("get_bodies")["bodies"]] == [False, False]
        client.call("undo")
        assert [body["visible"] for body in client.call("get_bodies")["bodies"]] == [True, True]


def test_hiding_a_body_tells_the_viewer_without_a_rebuild(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The reply carries what a viewer needs to redraw the mesh it holds.

    The mesh has every body in it, so the viewer redraws from the one on
    screen instead of fetching it again, and the engine keeps its build.
    """
    from sprocket_engine import rpc

    with (
        running({"features": CASE}, tmp_path) as daemon,
        Client(daemon.socket_path) as client,
    ):
        before = client.call("get_timeline")["revision"]
        client.call("get_bodies")  # builds the revision on screen
        builds = []
        real = build_shape
        monkeypatch.setattr(rpc, "build_shape", lambda *a, **k: builds.append(1) or real(*a, **k))

        reply = client.call("set_visibility", id="lid", visible=False)

        assert reply["view_only"] is True
        assert reply["base_revision"] == before
        assert reply["revision"] == before + 1
        assert {body["id"]: body["visible"] for body in reply["bodies"]} == {
            "case": True,
            "lid": False,
        }
        assert builds == []
        assert client.call("get_bodies")["bodies"][1]["visible"] is False
        # An edit still rebuilds and says nothing of a view change.
        edit = client.call("set_body", id="lid", name="Lid")
        assert "view_only" not in edit


def test_cli_build_reports_bodies_and_writes_3mf(tmp_path: Path) -> None:
    path = tmp_path / "two.sprocket"
    path.write_text(json.dumps({"features": CASE, "bodies": SETTINGS}))
    ok, output, _ = _build_document(
        path, Outputs(three_mf=tmp_path / "two.3mf"), tmp_path / "cache"
    )
    assert ok, output
    assert "2 bodies: Case, Lid" in output
    assert (tmp_path / "two.3mf").stat().st_size > 0


def test_daemon_get_bodies_and_set_body(tmp_path: Path) -> None:
    with (
        running({"features": CASE}, tmp_path) as daemon,
        Client(daemon.socket_path) as client,
    ):
        listed = client.call("get_bodies")["bodies"]
        assert [(body["id"], body["faces"]) for body in listed] == [
            ("case", 6),
            ("lid", 3),
        ]
        client.call("set_body", id="lid", color="#123456")
        assert client.call("get_bodies")["bodies"][1]["color"] == "#123456"


def test_an_agent_reads_and_sets_bodies_and_resolves_a_plane_through_mcp(tmp_path: Path) -> None:
    from test_mcp import drive

    top = {
        "select": [{"op": "faces"}, {"op": "at_end", "axis": "Z", "end": "max"}],
        "expected_count": 1,
    }

    async def work(session: ClientSession):
        named = await session.call_tool(
            "set_body", {"id": "lid", "name": "Lid", "color": "#00ff00"}
        )
        listed: Payload = await session.call_tool("get_bodies", {})
        plane: Payload = await session.call_tool(
            "resolve_plane", {"plane": {"feature": "case", "face": top}}
        )
        return named, listed, plane

    with running({"features": CASE}, tmp_path) as daemon:
        named, listed, plane = drive(daemon, work)
    assert not named.is_error, named.content
    assert [body["name"] for body in json.loads(listed.content[0].text)["bodies"]] == [
        "case",
        "Lid",
    ]
    assert json.loads(plane.content[0].text)["plane"]["origin"] == [0, 0, 10]


def test_set_appearances_replaces_face_colours_and_undo_brings_them_back(tmp_path: Path) -> None:
    top: Payload = {
        "color": "#00ff00",
        "select": {"select": [{"op": "faces"}, {"op": "at_end", "axis": "Z", "end": "max"}]},
    }
    with (
        running({"features": CASE[:2]}, tmp_path) as daemon,
        Client(daemon.socket_path) as client,
    ):
        client.call("set_appearances", appearances=[top])
        assert client.call("get_document")["appearances"] == [top]
        with pytest.raises(Exception, match="appearances"):
            client.call("set_appearances", appearances=[{"color": "green", "select": {}}])
        client.call("undo")
        assert client.call("get_document")["appearances"] == []


def test_get_face_appearance_names_the_entries_on_a_face_and_a_box_that_picks_it_alone(
    tmp_path: Path,
) -> None:
    everything: Payload = {"color": "#00ff00", "select": {"select": [{"op": "faces"}]}}
    with (
        running({"features": CASE[:2]}, tmp_path) as daemon,
        Client(daemon.socket_path) as client,
    ):
        faces = client.call("describe_geometry")["faces"]
        top = next(item["handle"] for item in faces if item.get("normal") == [0, 0, 1])
        client.call("set_appearances", appearances=[everything])
        info = client.call("get_face_appearance", handle=top)
        assert info["entries"] == [
            {"index": 0, "color": "#00ff00", "material": None, "faces": len(faces)}
        ]
        # Painting with the box colours that face and no other.
        client.call(
            "set_appearances",
            appearances=[everything, {"color": "#ff0000", "select": info["selector"]}],
        )
        again = client.call("get_face_appearance", handle=top)
        assert again["entries"][-1] == {
            "index": 1,
            "color": "#ff0000",
            "material": None,
            "faces": 1,
        }
        with pytest.raises(Exception, match="face handle"):
            client.call("get_face_appearance", handle="e0")
