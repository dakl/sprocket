"""The live document: features, parameters, rollback index, edit log.

M0's document was a JSON file that `replay()` read. M1 makes it a thing that
several clients edit at once - the Swift app, the browser viewer, an MCP agent
and the test harness - so it needs three things a plain dict does not have.

**A revision.** Every mutation bumps it, and every edit names the revision it
was based on. An edit based on a stale revision is rejected with the current
state rather than silently applied on top of somebody else's work. That is the
whole concurrency story: no locks, no leases, the loser re-reads and retries.

**An edit log.** Who changed what, in order. The timeline shows it, and a
crashed engine replays from it.

**Parameters.** A feature field may hold `"=width * 2"` instead of a number.
Parameters resolve to a plain document before replay, so `replay()` and every
op schema still only ever see numbers.
"""

import ast
import copy
import hashlib
import json
import operator
import re
import time
from pathlib import Path

import jsonschema

from .materials import PRESETS
from .ops import REGISTRY
from .sketch_edit import assign_constraint_ids, edit_sketch
from .sketch_reference import has_references, projector, with_references_updated

FORMAT_VERSION = 2

# A feature field or a parameter holding a string that starts with this is an
# expression over the parameters, not a literal. A prefix rather than "try to
# parse every string as an expression", because a plane name like "XY" is a
# valid Python expression and would resolve to an undefined-name error.
EXPRESSION_PREFIX = "="

_BINARY = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
_UNARY = {ast.UAdd: operator.pos, ast.USub: operator.neg}


class DocumentError(Exception):
    """A document, an edit or an expression the engine will not accept.

    Every raise carries a sentence meant for a human or an agent to read. The
    app puts this straight into its failure status, so a traceback here would
    be shown to the user.
    """


class StaleRevision(DocumentError):
    """An edit based on a revision that is no longer current.

    Carries the current revision so the caller can re-read and retry without a
    second round trip.
    """

    def __init__(self, based_on: int, current: int):
        super().__init__(
            f"edit was based on revision {based_on}, but the document is at revision {current}"
        )
        self.based_on = based_on
        self.current = current


def evaluate(expression: str, parameters: dict[str, float]) -> float:
    """Evaluates one arithmetic expression over already-resolved parameters.

    Parsed with `ast` and walked node by node rather than handed to `eval`.
    A document is a file the app opens, and an agent writes parameters into it,
    so an expression is untrusted input on both paths.

    Arithmetic and parameter names only. No function calls: `min`/`max`/`sqrt`
    are the obvious next ask, and they are deliberately absent until something
    needs them.
    """
    try:
        tree = ast.parse(expression, mode="eval")
    except SyntaxError as exc:
        raise DocumentError(f"cannot parse expression {expression!r}: {exc.msg}") from None

    def walk(node):
        if isinstance(node, ast.Expression):
            return walk(node.body)
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
                raise DocumentError(f"expression {expression!r} holds a non-numeric constant")
            return node.value
        if isinstance(node, ast.Name):
            if node.id not in parameters:
                known = ", ".join(sorted(parameters)) or "none"
                raise DocumentError(
                    f"expression {expression!r} uses unknown parameter {node.id!r} (known: {known})"
                )
            return parameters[node.id]
        if isinstance(node, ast.BinOp) and type(node.op) in _BINARY:
            return _BINARY[type(node.op)](walk(node.left), walk(node.right))
        if isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY:
            return _UNARY[type(node.op)](walk(node.operand))
        raise DocumentError(
            f"expression {expression!r} uses {type(node).__name__}, which is not allowed here"
        )

    try:
        value = walk(tree)
    except ZeroDivisionError:
        raise DocumentError(f"expression {expression!r} divides by zero") from None
    return float(value)


def resolve_parameters(parameters: dict) -> dict[str, float]:
    """Turns a parameter table into plain numbers, resolving references between them.

    Raises on a cycle rather than recursing until the stack dies.
    """
    resolved: dict[str, float] = {}
    resolving: list[str] = []

    def resolve(name: str) -> float:
        if name in resolved:
            return resolved[name]
        if name in resolving:
            cycle = " -> ".join([*resolving[resolving.index(name) :], name])
            raise DocumentError(f"parameters form a cycle: {cycle}")

        raw = parameters[name]
        if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
            raise DocumentError(f"parameter {name!r} must be a number or an expression string")
        if not isinstance(raw, str):
            resolved[name] = float(raw)
            return resolved[name]
        if not raw.startswith(EXPRESSION_PREFIX):
            raise DocumentError(
                f"parameter {name!r} is a string, so it must start with {EXPRESSION_PREFIX!r}"
            )

        resolving.append(name)
        # Resolve every name this expression mentions before evaluating it, so
        # `evaluate` only ever sees numbers and the cycle check sits here.
        expression = raw[len(EXPRESSION_PREFIX) :]
        for node in ast.walk(_parse(expression)):
            if isinstance(node, ast.Name):
                if node.id not in parameters:
                    raise DocumentError(
                        f"parameter {name!r} references unknown parameter {node.id!r}"
                    )
                resolve(node.id)
        resolving.pop()

        resolved[name] = evaluate(expression, resolved)
        return resolved[name]

    for name in parameters:
        resolve(name)
    return resolved


def _parse(expression: str) -> ast.Expression:
    try:
        return ast.parse(expression, mode="eval")
    except SyntaxError as exc:
        raise DocumentError(f"cannot parse expression {expression!r}: {exc.msg}") from None


def resolve_value(value, parameters: dict[str, float]):
    """Replaces expression strings with numbers, anywhere in a feature."""
    if isinstance(value, str) and value.startswith(EXPRESSION_PREFIX):
        return evaluate(value[len(EXPRESSION_PREFIX) :], parameters)
    if isinstance(value, dict):
        return {key: resolve_value(item, parameters) for key, item in value.items()}
    if isinstance(value, list):
        return [resolve_value(item, parameters) for item in value]
    return value


def keep_expressions(old, new, parameters: dict[str, float], unlinked: list, path: str = ""):
    """`new` with the `"=param"` strings of `old` put back wherever the value did not change.

    The viewer and the engine's sketch solver work in numbers, so a sketch
    comes back from either with every expression evaluated. Writing that over
    the stored feature would cut every field loose from its parameter, when the
    person moved one point. So a number that still equals its old expression's
    value keeps the expression. A field whose value did change takes the number,
    and its path goes into `unlinked` so the caller can say the link was replaced.
    Entities and constraints are matched by id, so a reordered list is fine.
    """
    if (
        isinstance(old, str)
        and old.startswith(EXPRESSION_PREFIX)
        and isinstance(new, (int, float))
        and not isinstance(new, bool)
    ):
        try:
            value = evaluate(old[len(EXPRESSION_PREFIX) :], parameters)
        except DocumentError:
            return new
        if abs(value - new) <= 1e-6 * max(1.0, abs(value)):
            return old
        unlinked.append({"field": path, "was": old, "now": new})
        return new
    if isinstance(old, dict) and isinstance(new, dict):
        return {
            key: keep_expressions(
                old[key], value, parameters, unlinked, f"{path}.{key}" if path else key
            )
            if key in old
            else value
            for key, value in new.items()
        }
    if isinstance(old, list) and isinstance(new, list):
        if all(isinstance(item, dict) and "id" in item for item in old + new):
            by_id = {item["id"]: item for item in old}
            return [
                keep_expressions(
                    by_id[item["id"]],
                    item,
                    parameters,
                    unlinked,
                    f"{path}[{item['id']}]",
                )
                if item["id"] in by_id
                else item
                for item in new
            ]
        if len(old) == len(new):
            return [
                keep_expressions(a, b, parameters, unlinked, f"{path}[{i}]")
                for i, (a, b) in enumerate(zip(old, new, strict=False))
            ]
    return new


def validate_feature(feature, parameters: dict[str, float]) -> dict:
    """Checks one feature against its op's JSON Schema and returns it resolved.

    Validation runs on the resolved feature, never the raw one: the schemas say
    `distance` is a number, and a parameterised distance is the string
    `"=height"` until parameters are applied.
    """
    if not isinstance(feature, dict):
        raise DocumentError("a feature must be a JSON object")
    feature_id = feature.get("id")
    if not isinstance(feature_id, str) or not feature_id:
        raise DocumentError("a feature needs a non-empty string 'id'")
    op = REGISTRY.get(feature.get("type"))
    if op is None:
        known = ", ".join(sorted(REGISTRY))
        raise DocumentError(f"unknown op type {feature.get('type')!r} (known: {known})")

    resolved = resolve_value(feature, parameters)
    try:
        op.validate(resolved)
    except jsonschema.ValidationError as exc:
        raise DocumentError(f"feature {feature_id!r} failed validation: {exc.message}") from None
    return resolved


class Document:
    """One editable document, plus its revision, log and parameters.

    Not thread-safe on its own. The daemon serialises every call through one
    lock, because OCCT is not thread-safe either and a second replay running
    beside the first is a crash, not a race.
    """

    def __init__(
        self,
        features: list[dict] | None = None,
        rollback_index: int | None = None,
        parameters: dict | None = None,
        revision: int = 0,
        log: list[dict] | None = None,
        path: Path | None = None,
        appearances: list[dict] | None = None,
        bodies: dict | None = None,
        groups: list | None = None,
    ):
        self.features = list(features or [])
        self.rollback_index = len(self.features) if rollback_index is None else rollback_index
        self.parameters = dict(parameters or {})
        # Colours by region, applied at mesh export: [{"color": "#rrggbb",
        # "select": <selector>}].
        self.appearances = list(appearances or [])
        # Settings per body, keyed by body id:
        # {"name", "color", "visible", "ghost", "material", "group"}.
        # An entry with no feature of that id is left over from a delete made
        # before deletes dropped it, so it is dropped here.
        ids = {feature.get("id") for feature in self.features}
        self.bodies = {key: value for key, value in (bodies or {}).items() if key in ids}
        # Body groups made on their own, so they last while empty. A group a body
        # names is there anyway, and so is every group above one: "Arm/Upper" is
        # inside "Arm".
        self.groups = list(groups or [])
        self.revision = revision
        self.log = list(log or [])
        self.path = Path(path) if path else None
        # The hash of the bytes last read from or written to `path`. The daemon
        # compares the file against it to tell its own save from someone else's.
        self.saved_sha256: str | None = None
        # The editable state as the file holds it, for `has_unsaved_changes`. The
        # file's bytes cannot tell: they carry the revision and the log, so an
        # undo back to the saved state still writes different bytes.
        self.saved_snapshot: dict | None = None

    # ---- loading and saving ------------------------------------------------

    @classmethod
    def load(cls, path: Path) -> "Document":
        """Reads a document file, checking what replay and the daemon rely on.

        A document that is missing, truncated or the wrong shape has to come
        back as a readable sentence. `ContentView.swift` puts a failed build's
        output straight into the user's status line, so an uncaught
        `JSONDecodeError` here is a Python traceback in the app window.

        M0 documents carry only `features` and `rollback_index`. They load as
        revision 0 with no parameters and an empty log.
        """
        path = Path(path)
        try:
            raw_bytes = path.read_bytes()
            raw = raw_bytes.decode()
        except OSError as exc:
            raise DocumentError(f"cannot read document {path}: {exc.strerror}") from None
        except UnicodeDecodeError:
            # A ValueError, not an OSError, so the clause above does not catch
            # it. Pointing at an .stl or .step instead of the .sprocket file lands here.
            raise DocumentError(f"{path} is not UTF-8 text, so it is not a document") from None
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise DocumentError(f"{path} is not valid JSON: {exc}") from None
        if not isinstance(data, dict):
            raise DocumentError(f"{path}: a document must be a JSON object")

        # Present, not merely well formed. A file with no `features` at all is
        # a typo or the wrong file far more often than it is an empty part,
        # and defaulting it to [] builds nothing and reports success.
        features = data.get("features")
        if not isinstance(features, list) or not all(isinstance(item, dict) for item in features):
            raise DocumentError(f"{path}: 'features' must be a list of objects")

        rollback_index = data.get("rollback_index", len(features))
        if isinstance(rollback_index, bool) or not isinstance(rollback_index, int):
            raise DocumentError(f"{path}: 'rollback_index' must be an integer")
        if not 0 <= rollback_index <= len(features):
            raise DocumentError(
                f"{path}: 'rollback_index' is {rollback_index}, outside 0..{len(features)}"
            )

        parameters = data.get("parameters", {})
        if not isinstance(parameters, dict):
            raise DocumentError(f"{path}: 'parameters' must be a JSON object")

        revision = data.get("revision", 0)
        if isinstance(revision, bool) or not isinstance(revision, int) or revision < 0:
            raise DocumentError(f"{path}: 'revision' must be a non-negative integer")

        log = data.get("log", [])
        if not isinstance(log, list):
            raise DocumentError(f"{path}: 'log' must be a list")

        appearances = data.get("appearances", [])
        try:
            _check_appearances(appearances)
        except DocumentError as exc:
            raise DocumentError(f"{path}: {exc}") from None

        bodies = data.get("bodies", {})
        if not isinstance(bodies, dict):
            raise DocumentError(f"{path}: 'bodies' must be a JSON object keyed by body id")
        for body_id, settings in bodies.items():
            try:
                _check_body_settings(settings)
            except DocumentError as exc:
                raise DocumentError(f"{path}: body {body_id!r}: {exc}") from None

        groups = data.get("groups", [])
        try:
            _check_groups(groups)
        except DocumentError as exc:
            raise DocumentError(f"{path}: {exc}") from None

        for feature in features:
            assign_constraint_ids(feature)
        document = cls(
            features,
            rollback_index,
            parameters,
            revision,
            log,
            path,
            appearances,
            bodies,
            groups,
        )
        resolve_parameters(document.parameters)  # fail at open, not at first build
        document.saved_sha256 = hashlib.sha256(raw_bytes).hexdigest()
        document.saved_snapshot = document.snapshot()
        return document

    def to_json(self) -> dict:
        return {
            "format_version": FORMAT_VERSION,
            "features": self.features,
            "rollback_index": self.rollback_index,
            "parameters": self.parameters,
            "appearances": self.appearances,
            "bodies": self.bodies,
            # Only when set, so a file with no saved groups keeps its bytes.
            **({"groups": self.groups} if self.groups else {}),
            "revision": self.revision,
            "log": self.log,
        }

    def save(self, path: Path | None = None) -> Path:
        """Writes through a temporary file in the same directory, then renames.

        A half-written document is the one failure this file cannot survive:
        the app reopens it on launch, and the edit log is the only record of
        what the user did. `os.replace` under the hood is atomic within a
        filesystem, so a crash mid-write leaves the previous version intact.
        """
        target = Path(path) if path else self.path
        if target is None:
            raise DocumentError("this document has no path, so it cannot be saved")
        temporary = target.with_name(target.name + ".tmp")
        data = (json.dumps(self.to_json(), indent=2) + "\n").encode()
        temporary.write_bytes(data)
        temporary.replace(target)
        self.path = target
        self.saved_sha256 = hashlib.sha256(data).hexdigest()
        self.saved_snapshot = self.snapshot()
        return target

    def has_unsaved_changes(self) -> bool:
        """Whether the editable state differs from what was last loaded or saved."""
        return self.snapshot() != self.saved_snapshot

    def file_sha256(self) -> str | None:
        """The hash of what is on disk at `path` now, or None if nothing is."""
        try:
            return hashlib.sha256(self.path.read_bytes()).hexdigest() if self.path else None
        except OSError:
            return None

    # ---- reading -----------------------------------------------------------

    def resolved_parameters(self) -> dict[str, float]:
        return resolve_parameters(self.parameters)

    def for_replay(self) -> dict:
        """The plain document `replay()` takes: numbers only, no log.

        A reference's `file` becomes absolute, against this document's folder,
        and gains the file's hash. The hash is part of the feature, so the
        BREP cache key changes when the referenced file does.
        """
        parameters = self.resolved_parameters()
        features = [resolve_value(feature, parameters) for feature in self.features]
        sources = dict(self.reference_sources())
        for index, feature in enumerate(features):
            if feature.get("id") in sources:
                path = sources[feature["id"]]
                features[index] = {
                    **feature,
                    "file": str(path),
                    "source_sha256": reference_digest(path),
                }
        return {"features": features, "rollback_index": self.rollback_index}

    def reference_sources(self) -> list[tuple[str, Path]]:
        """(feature id, absolute path) for each `reference` feature with a file."""
        folder = self.path.parent if self.path else Path.cwd()
        return [
            (feature.get("id"), (folder / feature["file"]).resolve())
            for feature in self.features
            if feature.get("type") == "reference" and isinstance(feature.get("file"), str)
        ]

    def referenced_files(self) -> list[Path]:
        """Every file this document's build reads, references of references included.

        Every file this document's build reads besides itself: its references, and theirs,
        and so on. A cycle is cut where it closes.
        """
        found: list[Path] = []
        pending = [path for _, path in self.reference_sources()]
        while pending:
            path = pending.pop()
            if path in found or path == self.path:
                continue
            found.append(path)
            pending.extend(_nested_references(path))
        return found

    def index_of(self, feature_id: str) -> int:
        for index, feature in enumerate(self.features):
            if feature.get("id") == feature_id:
                return index
        raise DocumentError(f"no feature with id {feature_id!r}")

    def timeline(self) -> list[dict]:
        """The feature list as the timeline sidebar and an agent read it.

        `built` says whether the rollback bar includes the feature, which is
        the one thing neither the feature list nor the log carries.
        """
        authors = self._authors()
        return [
            {
                "index": index,
                "id": feature.get("id"),
                "type": feature.get("type"),
                "built": index < self.rollback_index,
                "author": authors.get(feature.get("id")),
            }
            for index, feature in enumerate(self.features)
        ]

    def _authors(self) -> dict:
        """Who added each feature, read back off the log in one pass.

        Newest insert wins, because a deleted-then-reinserted id belongs to
        whoever put it back. One pass, not one scan of the log per feature:
        a 931-feature document with a 1000-entry log spent 0.3 s per change
        in the old per-feature scan.
        """
        authors = {}
        for entry in self.log:
            if entry.get("action") == "insert":
                authors[entry.get("feature_id")] = entry.get("author")
        return authors

    # ---- editing -----------------------------------------------------------

    def apply_edits(self, edits: list[dict], base_revision: int | None, author: str) -> int:
        """Applies a list of edits as one unit and returns the new revision.

        All or nothing. The edits run against a copy, and the copy replaces the
        real state only once every edit has been accepted. A three-edit batch
        that fails on the third must not leave the first two applied, because
        the caller's retry would then apply them twice.

        `base_revision=None` means "I am not racing anyone", which is what the
        CLI and the tests use. Every networked client passes a real revision.
        """
        if base_revision is not None and base_revision != self.revision:
            raise StaleRevision(base_revision, self.revision)
        if not isinstance(edits, list) or not edits:
            raise DocumentError("apply_edits needs a non-empty list of edits")

        trial = Document(
            self.features,
            self.rollback_index,
            self.parameters,
            self.revision,
            [],
            appearances=copy.deepcopy(self.appearances),
            bodies=copy.deepcopy(self.bodies),
            groups=list(self.groups),
        )
        entries = [trial._apply_one(edit, author) for edit in edits]

        self.features = trial.features
        self.rollback_index = trial.rollback_index
        self.parameters = trial.parameters
        self.appearances = trial.appearances
        self.bodies = trial.bodies
        self.groups = trial.groups
        self.revision += 1
        for entry in entries:
            entry["revision"] = self.revision
            self.log.append(entry)
        return self.revision

    def snapshot(self) -> dict:
        """The editable state, deep-copied, for undo.

        The log is not part of it: undoing an edit is itself an entry in the
        log, not an erasure.
        """
        return copy.deepcopy(
            {
                "features": self.features,
                "rollback_index": self.rollback_index,
                "parameters": self.parameters,
                "appearances": self.appearances,
                "bodies": self.bodies,
                "groups": self.groups,
            }
        )

    def restore(
        self, snapshot: dict, author: str, log: bool = True, action: str = "restore"
    ) -> int:
        """Puts back a state taken with `snapshot()` and returns the new revision.

        Undoing a view change (`log=False`) leaves no entry in the log. A reload
        from disk logs `action="reload"`.
        """
        self.features = copy.deepcopy(snapshot["features"])
        self.rollback_index = snapshot["rollback_index"]
        self.parameters = copy.deepcopy(snapshot["parameters"])
        self.appearances = copy.deepcopy(snapshot.get("appearances", []))
        self.bodies = copy.deepcopy(snapshot.get("bodies", {}))
        self.groups = list(snapshot.get("groups", []))
        self.revision += 1
        if log:
            self.log.append(
                {
                    "author": author,
                    "action": action,
                    "at": _now(),
                    "revision": self.revision,
                }
            )
        return self.revision

    def set_visibility(self, body_id, visible: object = None, ghost: object = None) -> int:
        """Shows, hides or ghosts one body, or a list of them as one change.

        A ghost draws translucent, with faint edges. This is view state, saved
        with the document but not an edit, so it adds nothing to the log. The
        daemon still puts it on the undo stack. A hidden or ghosted body still
        exports. A reference body is a ghost unless set otherwise, so `ghost`
        is stored only where it differs from that default. The flags come from
        JSON, so they are checked here.
        """
        body_ids = body_id if isinstance(body_id, list) else [body_id]
        if not body_ids:
            raise DocumentError("set_visibility needs at least one body id")
        indices = [self.index_of(item) for item in body_ids]
        if visible is None and ghost is None:
            message = "set_visibility needs 'visible' or 'ghost'"
            raise DocumentError(message)
        for name, value in (("visible", visible), ("ghost", ghost)):
            if value is not None and not isinstance(value, bool):
                message = f"'{name}' must be true or false"
                raise DocumentError(message)
        for body_id, index in zip(body_ids, indices):
            settings = dict(self.bodies.get(body_id, {}))
            if visible is not None:
                settings.pop("visible", None)
                if not visible:
                    settings["visible"] = False
            if ghost is not None:
                settings.pop("ghost", None)
                if ghost != (self.features[index].get("type") == "reference"):
                    settings["ghost"] = ghost
            if settings:
                self.bodies[body_id] = settings
            else:
                self.bodies.pop(body_id, None)
        self.revision += 1
        return self.revision

    def _apply_one(self, edit: dict, author: str) -> dict:
        if not isinstance(edit, dict):
            raise DocumentError("an edit must be a JSON object")
        kind = edit.get("op")
        handler = {
            "insert": self._insert,
            "update": self._update,
            "delete": self._delete,
            "move": self._move,
            "set_rollback": self._set_rollback,
            "set_parameter": self._set_parameter,
            "edit_sketch": self._edit_sketch,
            "set_body": self._set_body,
            "set_appearances": self._set_appearances,
            "set_groups": self._set_groups,
        }.get(kind)
        if handler is None:
            raise DocumentError(
                f"unknown edit op {kind!r} (known: insert, update, delete, move, "
                "set_rollback, set_parameter, edit_sketch, set_body, set_appearances, set_groups)"
            )
        detail = handler(edit)
        return {"author": author, "action": kind, "at": _now(), **detail}

    def _insert(self, edit: dict) -> dict:
        feature = edit.get("feature")
        validate_feature(feature, self.resolved_parameters())
        assign_constraint_ids(feature)
        feature_id = feature["id"]
        if any(existing.get("id") == feature_id for existing in self.features):
            raise DocumentError(f"a feature with id {feature_id!r} already exists")

        index = edit.get("index", len(self.features))
        if isinstance(index, bool) or not isinstance(index, int):
            raise DocumentError("'index' must be an integer")
        if not 0 <= index <= len(self.features):
            raise DocumentError(f"index {index} is outside 0..{len(self.features)}")
        self._check_references(feature, available=self.features[:index])

        self.features.insert(index, feature)
        # An op appended at the bar is meant to be seen, so the bar moves with
        # it. An op inserted behind the bar keeps the same features built.
        if index <= self.rollback_index:
            self.rollback_index += 1
        return {"feature_id": feature_id, "index": index}

    def _update(self, edit: dict) -> dict:
        feature = edit.get("feature")
        parameters = self.resolved_parameters()
        validate_feature(feature, parameters)
        assign_constraint_ids(feature)
        feature_id = edit.get("id", feature.get("id"))
        index = self.index_of(feature_id)
        if feature["id"] != feature_id:
            raise DocumentError("an update cannot change a feature's id")
        self._check_references(feature, available=self.features[:index])
        unlinked = []
        self.features[index] = keep_expressions(self.features[index], feature, parameters, unlinked)
        detail = {"feature_id": feature_id, "index": index}
        if unlinked:
            detail["unlinked"] = unlinked
        return detail

    def _delete(self, edit: dict) -> dict:
        feature_id = edit.get("id")
        index = self.index_of(feature_id)
        dependants = [
            later.get("id")
            for later in self.features[index + 1 :]
            if feature_id in _referenced_ids(later)
        ]
        if dependants:
            raise DocumentError(
                f"cannot delete {feature_id!r}: {', '.join(repr(d) for d in dependants)} "
                "still reference it"
            )
        del self.features[index]
        # A body's settings are keyed by the id of the feature that starts it. Left
        # behind, they would dress the next feature to get that id. Undo brings
        # them back, since the snapshot holds the bodies table.
        self.bodies.pop(feature_id, None)
        if index < self.rollback_index:
            self.rollback_index -= 1
        return {"feature_id": feature_id, "index": index}

    def _move(self, edit: dict) -> dict:
        feature_id = edit.get("id")
        index = self.index_of(feature_id)
        target = edit.get("index")
        if isinstance(target, bool) or not isinstance(target, int):
            raise DocumentError("'index' must be an integer")
        if not 0 <= target < len(self.features):
            raise DocumentError(f"index {target} is outside 0..{len(self.features) - 1}")

        moved = self.features.pop(index)
        self.features.insert(target, moved)
        # Reordering is the one edit that can put a feature in front of what it
        # references, so check the whole list rather than just the moved one.
        self._check_order()
        return {"feature_id": feature_id, "index": target, "from_index": index}

    def _set_rollback(self, edit: dict) -> dict:
        index = edit.get("index")
        if isinstance(index, bool) or not isinstance(index, int):
            raise DocumentError("'index' must be an integer")
        if not 0 <= index <= len(self.features):
            raise DocumentError(f"rollback index {index} is outside 0..{len(self.features)}")
        self.rollback_index = index
        return {"index": index}

    def _set_parameter(self, edit: dict) -> dict:
        name = edit.get("name")
        if not isinstance(name, str) or not name.isidentifier():
            raise DocumentError(f"parameter name {name!r} must be a valid identifier")
        value = edit.get("value")
        if value is None:
            if name not in self.parameters:
                raise DocumentError(f"no parameter named {name!r} to remove")
            candidate = {key: item for key, item in self.parameters.items() if key != name}
        else:
            candidate = {**self.parameters, name: value}

        # Resolve the whole table, not just this entry: a new value can break
        # another parameter that references it, and every feature expression
        # has to still evaluate afterwards.
        before = self.resolved_parameters()
        resolved = resolve_parameters(candidate)
        self.parameters = candidate
        for feature in self.features:
            validate_feature(feature, resolved)
        detail = {"name": name, "value": value}
        detail.update(self._resolve_sketches(before, resolved))
        return detail

    def _resolve_sketches(self, before: dict, after: dict) -> dict:
        """Solves again each sketch whose numbers a parameter change moved.

        Replay trusts the stored entities and does not solve, so a dimension
        written as `"=width"` would otherwise move nothing but its own number.
        A sketch counts when its constraints or entities, with the expressions
        worked out, differ between the old parameters and the new. Its solved
        entities go back into the feature, `"=param"` strings kept where their
        value held. The sketches that project from it are brought up to date
        when the part is built, as for any edit to their source.

        A sketch the new numbers make unsolvable refuses the whole edit, naming
        the conflicting constraints. Without the solver nothing can move: the
        reply lists such sketches as `unsolved`, so nobody trusts stale geometry.
        """
        unsolved, unlinked = [], []
        solver = False  # not imported until a sketch needs it: planegcs is slow to load
        for index, stored in enumerate(self.features):
            if stored.get("type") != "sketch" or "entities" not in stored:
                continue
            old, new = resolve_value(stored, before), resolve_value(stored, after)
            if old["entities"] == new["entities"] and old.get("constraints") == new.get(
                "constraints"
            ):
                continue
            if solver is False:
                try:
                    from . import solver
                except ImportError:
                    solver = None
            if solver is None:
                unsolved.append(stored["id"])
                continue
            if has_references(new):
                try:
                    new = with_references_updated(new, self._projector(index, after))
                except Exception:  # noqa: BLE001
                    # A reference that does not resolve is that
                    # feature's own failure to report, not this
                    # edit's.
                    unsolved.append(stored["id"])
                    continue
            constraints = new.get("constraints", [])
            result = solver.solve({"entities": new["entities"], "constraints": constraints})
            if not result["ok"]:
                names = ", ".join(
                    f"{constraints[i].get('id', i)} ({constraints[i]['kind']})"
                    for i in result["conflicting"]
                )
                raise DocumentError(
                    f"that value leaves sketch {stored['id']!r} with no solution"
                    + (f". These constraints conflict: {names}" if names else "")
                )
            self.features[index] = keep_expressions(
                stored,
                {**stored, "entities": result["sketch"]["entities"]},
                after,
                unlinked,
            )
        detail = {}
        if unsolved:
            detail["unsolved"] = unsolved
        if unlinked:
            detail["unlinked"] = unlinked
        return detail

    def _edit_sketch(self, edit: dict) -> dict:
        feature_id = edit.get("id")
        index = self.index_of(feature_id)
        feature = copy.deepcopy(self.features[index])
        if feature.get("type") != "sketch" or "entities" not in feature:
            raise DocumentError(f"{feature_id!r} is not a sketch of lines, arcs and circles")
        parameters = self.resolved_parameters()
        try:
            detail = edit_sketch(
                feature,
                edit,
                lambda draft: resolve_value(draft, parameters),
                self._projector(index, parameters),
            )
        except ValueError as exc:
            raise DocumentError(str(exc)) from None
        validate_feature(feature, parameters)
        unlinked = []
        self.features[index] = keep_expressions(self.features[index], feature, parameters, unlinked)
        if unlinked:
            detail["unlinked"] = unlinked
        return {"feature_id": feature_id, "index": index, **detail}

    def _projector(self, index: int, parameters: dict):
        """Turns a reference's source into the entity it projects to, for the sketch at `index`.

        The features before the sketch are built on the first call, because a
        sketch on a face finds its plane in them. Only an edit that projects
        or re-projects pays for that.
        """
        built = []

        def project(source):
            if not built:
                from .replay import replay

                earlier = self.for_replay()["features"][:index]
                _, ctx = replay(
                    {"features": earlier, "rollback_index": len(earlier)},
                    return_context=True,
                )
                plane = resolve_value(self.features[index], parameters)["plane"]
                built.append(projector(plane, ctx))
            return built[0](source)

        return project

    def sync_references(self, built: dict) -> None:
        """Copies solved reference entities back into the stored sketches.

        Copies the solved entities of sketches with projected references back into the
        stored features. `built` maps a sketch id to its feature as replay left it. The
        numbers are derived from the sources, so this is a cache refresh, not an edit: no
        revision, no log entry, no undo step.
        """
        parameters = self.resolved_parameters()
        for index, stored in enumerate(self.features):
            fresh = built.get(stored.get("id"))
            if stored.get("type") != "sketch" or fresh is None or not has_references(fresh):
                continue
            if not _same_numbers(resolve_value(stored, parameters)["entities"], fresh["entities"]):
                self.features[index] = keep_expressions(
                    stored, {**stored, "entities": fresh["entities"]}, parameters, []
                )

    def _set_body(self, edit: dict) -> dict:
        """Changes one body's name, colour, material or group.

        A field set to None goes back to its default. The body id is the id of
        the feature that started the body, which need not be built yet.
        Visibility is not an edit: see `set_visibility`.
        """
        body_id = edit.get("id")
        self.index_of(body_id)
        if "visible" in edit or "ghost" in edit:
            raise DocumentError("visibility is view state, not an edit: use set_visibility")
        settings = dict(self.bodies.get(body_id, {}))
        for name in BODY_EDIT_FIELDS:
            if name not in edit:
                continue
            if edit[name] is None:
                settings.pop(name, None)
            else:
                settings[name] = edit[name]
        _check_body_settings(settings)
        if settings:
            self.bodies[body_id] = settings
        else:
            self.bodies.pop(body_id, None)
        return {
            "body": body_id,
            **{name: edit[name] for name in BODY_EDIT_FIELDS if name in edit},
        }

    def _set_groups(self, edit: dict) -> dict:
        """Replaces the saved body groups, the ones that last while empty."""
        groups = edit.get("groups")
        _check_groups(groups)
        self.groups = list(groups)
        return {"groups": self.groups}

    def _set_appearances(self, edit: dict) -> dict:
        """Replaces the face colours with `edit["appearances"]`.

        Each is [{"color": "#rrggbb", "select": <selector>}], applied in order over the
        body colours, later ones winning.
        """
        appearances = edit.get("appearances")
        _check_appearances(appearances)
        self.appearances = copy.deepcopy(appearances)
        return {"count": len(appearances)}

    def _check_references(self, feature: dict, available: list[dict]) -> None:
        """A feature may only reference features that come before it.

        Replay walks the list once and looks each reference up in what it has
        already built, so a forward reference is a `KeyError` deep inside an
        op. Caught here it names both features instead.
        """
        earlier = {item.get("id") for item in available}
        for referenced in _referenced_ids(feature):
            if referenced not in earlier:
                raise DocumentError(
                    f"feature {feature['id']!r} references {referenced!r}, "
                    "which does not come before it"
                )

    def _check_order(self) -> None:
        seen: set = set()
        for feature in self.features:
            for referenced in _referenced_ids(feature):
                if referenced not in seen:
                    raise DocumentError(
                        f"feature {feature.get('id')!r} references {referenced!r}, "
                        "which does not come before it"
                    )
            seen.add(feature.get("id"))


# The fields an op uses to name another feature. One list rather than a
# per-op declaration, because a second place to keep in step with the op
# registry is exactly what broke the BREP cache's op-type map. I wrote this
# tuple with two entries and grep found a third, `tool` on boolean, so the
# coverage check in test_document.py reads the schemas rather than trusting
# this line. Add a field here when an op grows a new reference.
REFERENCE_FIELDS = ("base", "profile", "tool", "sketch")


def _nested_references(path: Path) -> list[Path]:
    """The files a referenced .sprocket references itself.

    Read as plain JSON, because a file that does not load is the reference op's
    error to report.
    """
    if path.suffix != ".sprocket" or not path.is_file():
        return []
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return []
    features = data.get("features") if isinstance(data, dict) else None
    return [
        (path.parent / feature["file"]).resolve()
        for feature in features or []
        if isinstance(feature, dict)
        and feature.get("type") == "reference"
        and isinstance(feature.get("file"), str)
    ]


def reference_digest(path: Path, seen: frozenset = frozenset()) -> str | None:
    """SHA-256 of a referenced file and, for a .sprocket, of everything it references in turn.

    It goes in the BREP cache key, so an edit two references deep rebuilds this document too.
    """
    if not path.is_file():
        return None
    digest = hashlib.sha256(path.read_bytes())
    if path not in seen:
        for nested in _nested_references(path):
            digest.update((reference_digest(nested, seen | {path}) or "missing").encode())
    return digest.hexdigest()


def _check_appearances(appearances) -> None:
    if not isinstance(appearances, list) or not all(
        isinstance(item, dict)
        and re.fullmatch(r"#[0-9a-fA-F]{6}", str(item.get("color", "")))
        and isinstance(item.get("select"), dict)
        and set(item) <= {"color", "select", "material"}
        for item in appearances
    ):
        raise DocumentError(
            "'appearances' must be a list of "
            '{"color": "#rrggbb", "select": <selector>, "material": <optional preset>}'
        )
    for item in appearances:
        if "material" in item and item["material"] not in PRESETS:
            raise DocumentError(
                f"unknown material {item['material']!r} (known: {', '.join(PRESETS)})"
            )


# The body settings `set_body` changes as a logged edit. A group names the
# bodies that export together, as one 3MF per group. A group is a path:
# "Arm/Upper" is the group Upper inside the group Arm.
BODY_EDIT_FIELDS = ("name", "color", "material", "group")


def _check_body_settings(settings) -> None:
    if not isinstance(settings, dict):
        raise DocumentError("body settings must be a JSON object")
    unknown = set(settings) - {"name", "color", "visible", "ghost", "material", "group"}
    if unknown:
        raise DocumentError(
            f"unknown body settings {sorted(unknown)} (known: name, color, visible, "
            "ghost, material, group)"
        )
    if "material" in settings and settings["material"] not in PRESETS:
        raise DocumentError(
            f"unknown material {settings['material']!r} (known: {', '.join(PRESETS)})"
        )
    if "name" in settings and not (isinstance(settings["name"], str) and settings["name"]):
        raise DocumentError("a body name must be a non-empty string")
    if "group" in settings:
        _check_group_path(settings["group"])
    if "color" in settings and not re.fullmatch(r"#[0-9a-fA-F]{6}", str(settings["color"])):
        raise DocumentError(f"a body color must be #rrggbb, not {settings['color']!r}")
    for name in ("visible", "ghost"):
        if name in settings and not isinstance(settings[name], bool):
            raise DocumentError(f"a body's {name} must be true or false")


def _check_group_path(group) -> None:
    """A group is "Name" or "Parent/Name": non-empty parts joined by "/"."""
    if not isinstance(group, str) or not all(part.strip() for part in group.split("/")):
        raise DocumentError(
            f"a body group must be a name, or names joined by '/' such as 'Arm/Upper', "
            f"not {group!r}"
        )


def _check_groups(groups) -> None:
    if not isinstance(groups, list):
        raise DocumentError("'groups' must be a list of group names")
    for group in groups:
        _check_group_path(group)
    if len(set(groups)) != len(groups):
        raise DocumentError("'groups' names a group twice")


def _referenced_ids(feature: dict) -> list[str]:
    referenced = [
        feature[field] for field in REFERENCE_FIELDS if isinstance(feature.get(field), str)
    ]
    # A sketch on a face names the feature that holds the face.
    plane = feature.get("plane")
    if isinstance(plane, dict) and isinstance(plane.get("feature"), str):
        referenced.append(plane["feature"])
    # A plane, an axis or a pattern direction may name a construct feature, or the
    # body an axis is found on.
    named = [plane, feature.get("axis"), (feature.get("circular") or {}).get("axis")]
    named += [(feature.get(key) or {}).get("direction") for key in ("linear", "linear2")]
    for item in named:
        if isinstance(item, dict):
            referenced.extend(
                item[key] for key in ("construct", "base") if isinstance(item.get(key), str)
            )
    # A projected reference names the sketch or body it was projected from.
    for entity in feature.get("entities") or []:
        source = entity.get("reference") if isinstance(entity, dict) else None
        if isinstance(source, dict):
            referenced.extend(
                source[key] for key in ("sketch", "feature") if isinstance(source.get(key), str)
            )
    # A sweep path and picked regions name their sketches one level down.
    path = feature.get("path")
    if isinstance(path, dict) and isinstance(path.get("sketch"), str):
        referenced.append(path["sketch"])
    for profile in feature.get("profiles") or []:
        if isinstance(profile, dict) and isinstance(profile.get("sketch"), str):
            referenced.append(profile["sketch"])
    # A loft names its sections as a list of ids.
    referenced.extend(
        section for section in feature.get("sections") or [] if isinstance(section, str)
    )
    return referenced


def _same_numbers(a, b) -> bool:
    """Whether two JSON values are equal, numbers to within what a solver leaves over."""
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same_numbers(a[key], b[key]) for key in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same_numbers(x, y) for x, y in zip(a, b, strict=False))
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool):
        return abs(a - b) < 1e-9
    return a == b


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
