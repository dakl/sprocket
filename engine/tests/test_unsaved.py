"""Saving by hand: the daemon with autosave off, as the app runs it.

Whether the document has unsaved edits, Save, and the recovery file that covers a crash.
"""

import json
from pathlib import Path

import pytest
from conftest import Client, Listener, Payload, document_file, recovery_file

from sprocket_engine.document import Document
from sprocket_engine.rpc import Daemon, RpcError

TALLER: Payload = {
    "op": "update",
    "feature": {"id": "e1", "type": "extrude", "profile": "s1", "distance": 12},
}


@pytest.fixture
def manual(daemon: Daemon, tmp_path: Path):
    """The daemon as the app starts it: --no-autosave --recovery <file>."""
    daemon.autosave = False
    daemon.recovery_path = tmp_path / "recovery.json"
    return daemon


def last_change(listener: Listener) -> Payload:
    return listener.heard("document_changed")[-1]


def test_an_edit_is_unsaved_and_leaves_the_file_alone(
    manual: Daemon, client: Client, listener: Listener
) -> None:
    before = document_file(manual).read_bytes()
    client.call("apply_edit", edits=[TALLER])
    assert last_change(listener)["unsaved"] is True
    assert client.call("get_file_status")["unsaved"] is True
    assert document_file(manual).read_bytes() == before


def test_undo_back_to_the_saved_state_is_not_unsaved(
    manual: Daemon, client: Client, listener: Listener
) -> None:
    client.call("apply_edit", edits=[TALLER])
    client.call("undo")
    assert last_change(listener)["unsaved"] is False
    assert not recovery_file(manual).exists()


def test_save_writes_the_file_and_clears_unsaved(
    manual: Daemon, client: Client, listener: Listener
) -> None:
    client.call("apply_edit", edits=[TALLER])
    client.call("save")
    assert last_change(listener)["unsaved"] is False
    assert Document.load(document_file(manual)).features[1]["distance"] == 12
    # Undo after a save is a change from what the file now holds.
    client.call("undo")
    assert last_change(listener)["unsaved"] is True


def test_save_refuses_to_overwrite_a_file_changed_on_disk(manual: Daemon, client: Client) -> None:
    client.call("apply_edit", edits=[TALLER])
    path = document_file(manual)
    assert path is not None
    path.write_text(path.read_text() + "\n")
    with pytest.raises(RpcError, match="changed on disk"):
        client.call("save")
    assert client.call("get_file_status")["conflict"] is not None


def test_unsaved_edits_are_copied_to_the_recovery_file_and_deleted_once_saved(
    manual: Daemon, client: Client
) -> None:
    client.call("apply_edit", edits=[TALLER])
    recovered = json.loads(recovery_file(manual).read_text())
    assert recovered["path"] == str(document_file(manual))
    assert recovered["snapshot"]["features"][1]["distance"] == 12
    client.call("save")
    assert not recovery_file(manual).exists()


def test_restore_recovery_puts_the_edits_back_unsaved_and_undoable(
    manual: Daemon, client: Client, listener: Listener, tmp_path: Path
) -> None:
    client.call("apply_edit", edits=[TALLER])
    kept = tmp_path / "kept.json"
    kept.write_text(recovery_file(manual).read_text())
    client.call("undo")
    assert client.call("get_document")["features"][1]["distance"] != 12

    client.call("restore_recovery", file=str(kept))
    assert client.call("get_document")["features"][1]["distance"] == 12
    assert last_change(listener)["unsaved"] is True
    client.call("undo")
    assert client.call("get_document")["features"][1]["distance"] != 12


def test_autosave_still_saves_every_edit(
    daemon: Daemon, client: Client, listener: Listener
) -> None:
    client.call("apply_edit", edits=[TALLER])
    assert last_change(listener)["unsaved"] is False
    assert Document.load(document_file(daemon)).features[1]["distance"] == 12


def test_document_moved_follows_the_file_without_saving(
    manual: Daemon, client: Client, tmp_path: Path
) -> None:
    client.call("apply_edit", edits=[TALLER])
    old = document_file(manual)
    assert old is not None
    new = tmp_path / "renamed.sprocket"
    old.rename(new)  # what NSDocument's Rename does before it tells the engine
    before = new.read_bytes()

    client.call("document_moved", path=str(new))
    status = client.call("get_file_status")
    assert status["path"] == str(new)
    assert status["unsaved"] is True
    assert new.read_bytes() == before

    client.call("save")
    assert Document.load(new).features[1]["distance"] == 12
    assert not old.exists()


def test_document_moved_refuses_a_path_that_does_not_exist(
    manual: Daemon, client: Client, tmp_path: Path
) -> None:
    with pytest.raises(RpcError, match="does not exist"):
        client.call("document_moved", path=str(tmp_path / "missing.sprocket"))
    assert client.call("get_file_status")["path"] == str(document_file(manual))


def test_a_file_reloaded_from_disk_is_not_an_unsaved_edit(
    manual: Daemon, client: Client, listener: Listener
) -> None:
    path = document_file(manual)
    assert path is not None
    rewritten = json.loads(path.read_text())
    rewritten["features"][1]["distance"] = 30
    path.write_text(json.dumps(rewritten))
    assert manual.check_file() == "reloaded"
    assert last_change(listener)["unsaved"] is False
    assert not recovery_file(manual).exists()
    # Undoing the reload puts back what the file no longer holds.
    client.call("undo")
    assert last_change(listener)["unsaved"] is True


@pytest.mark.parametrize("content", [None, "not json", '{"path": null}'])
@pytest.mark.usefixtures("manual")
def test_restore_recovery_refuses_a_missing_or_broken_file(
    client: Client, tmp_path: Path, content
) -> None:
    file = tmp_path / "recovery.bad.json"
    if content is not None:
        file.write_text(content)
    revision = client.call("get_document")["revision"]
    with pytest.raises(RpcError, match="cannot read the recovery file"):
        client.call("restore_recovery", file=str(file))
    assert client.call("get_document")["revision"] == revision
