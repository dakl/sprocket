"""Resolves the JSON selector chains into build123d shape lists.

Resolve the JSON selector chains from SPEC.md's "References and topological naming" section into
build123d shape lists.

Never reference geometry by index - OCCT renumbers faces/edges whenever
anything upstream changes. A selector is a query that re-resolves on every
replay instead of a stored position.
"""

import math
from collections.abc import Callable, Sequence
from typing import Literal

from build123d import Axis, Compound, Edge, Face, GeomType, ShapeList, Vector, Vertex

from sprocket_engine.b3d import is_same
from sprocket_engine.context import Context
from sprocket_engine.model import JSON, JSONObject, Selector, SelectorStep

type Item = Face | Edge | Vertex
type Starter = Literal["faces", "edges", "vertices"]
# An item's geometry type, centre and size: see `_signature`.
type Signature = tuple[GeomType, float, float, float, float]

AXES = {"X": Axis.X, "Y": Axis.Y, "Z": Axis.Z}

STARTERS = {"faces", "edges", "vertices"}

# The grammar, in one string, because both the op schemas and the agent-facing
# `get_schemas` reply need it and "see selectors.py" is no help to a caller
# that cannot read the file.
SELECTOR_DESCRIPTION = (
    "A query re-resolved on every rebuild, so it survives edits that renumber faces. "
    'Form: {"select": [<step>, ...]}. The first step starts the set and is one of '
    '{"op": "faces"}, {"op": "edges"} or {"op": "vertices"}. Later steps narrow it: '
    '{"op": "filter_by", "axis": "Z"} keeps items aligned with that axis, '
    '{"op": "sort_by", "axis": "Z"} orders them low to high, '
    '{"op": "slice", "start": 0, "stop": 4} takes a range, '
    '{"op": "first"} and {"op": "last"} take one end, and '
    '{"op": "nearest_to", "point": [x, y, z]} takes the one closest to a point, with an '
    'optional "normal" to break a tie across a thin wall, '
    '{"op": "at_end", "axis": "Z", "end": "max"} keeps everything level with the highest item '
    'along that axis ("min" for the lowest), which is how to say "the top edges" so a part '
    "that gains an edge there is noticed, "
    '{"op": "new_since", "feature": "f2"} keeps only what feature f2 made or changed, which '
    'is the most robust way to say "the edges of that extrude", and '
    '{"op": "nearest_each", "points": [[x, y, z], ...]} takes the item nearest each point, and '
    '{"op": "within", "box": [x0, y0, z0, x1, y1, z1]} keeps the items whose centre lies '
    "inside the box. "
    'Add "expected_count": n beside "select" and a rebuild that finds a different number fails '
    "the feature instead of rounding the wrong edges. "
    'Every edge is {"select": [{"op": "edges"}]}. '
    "resolve_selection turns picked handles into a selector."
)


class SelectorError(Exception):
    """A selector that does not resolve, or resolves to the wrong count."""


def _nearest(
    candidates: Sequence[Item],
    point: Sequence[float],
    normal: Sequence[float] | None = None,
) -> Item:
    """Pick the item whose centre is closest to `point`.

    `normal` is a tie-breaker: an item whose normal points away from the given one
    is penalised, so a face pick near a shared edge doesn't jump to the wrong side
    of a thin part.
    """

    def score(item: Item) -> float:
        center = item.center()
        dist = math.sqrt(
            (center.X - point[0]) ** 2 + (center.Y - point[1]) ** 2 + (center.Z - point[2]) ** 2
        )
        if normal is not None:
            if not isinstance(item, Face):
                msg = "a nearest_to normal only applies to faces"
                raise SelectorError(msg)
            n = item.normal_at(center)
            dot = n.X * normal[0] + n.Y * normal[1] + n.Z * normal[2]
            if dot < FACING:
                dist += 1e6
        return dist

    return min(candidates, key=score)


# How close two shapes' centres and sizes must be to count as the same one.
SAME_GEOMETRY = 1e-5
# How level two items must be along an axis for `at_end` to keep both.
LEVEL = 1e-6
# A `within` box is x0, y0, z0, x1, y1, z1.
BOX_NUMBERS = 6
# A face whose normal is within about 25 degrees of the wanted one faces that way.
FACING = 0.9


def _size(item: Item) -> float:
    if isinstance(item, Face):
        return item.area
    if isinstance(item, Edge):
        return item.length
    return 0.0


def _signature(item: Item) -> Signature:
    centre = item.center()
    return (item.geom_type, centre.X, centre.Y, centre.Z, _size(item))


def _unchanged(item: Item, old_signatures: list[Signature]) -> bool:
    """Whether `old_signatures` (from `_signature`) holds the same face or edge as `item`.

    By geometry, not identity. Each feature's result is cached on its own, so a
    shape that came from the cache shares no OCCT identity with one built in
    the same run, and an identity test would call everything new. The old
    side is measured once per `new_since`, not once per comparison: on the
    Orange Pi case that was 90,000 centre calls and most of a 4 s selector search.
    """
    kind, x, y, z, size = _signature(item)
    for old_kind, ox, oy, oz, old_size in old_signatures:
        if old_kind != kind or abs(old_size - size) > SAME_GEOMETRY:
            continue
        if ((ox - x) ** 2 + (oy - y) ** 2 + (oz - z) ** 2) ** 0.5 > SAME_GEOMETRY:
            continue
        return True
    return False


def _at_end(current: ShapeList[Item], axis: str, end: str) -> ShapeList[Item]:
    """Everything level with the highest ("max") or lowest ("min") item along `axis`, by centre."""
    if end not in ("max", "min"):
        raise SelectorError(f"at_end 'end' must be 'max' or 'min', not {end!r}")
    if not current:
        return ShapeList(current)
    values = [coordinate(item.center(), axis) for item in current]
    edge = max(values) if end == "max" else min(values)
    return ShapeList(
        [item for item, value in zip(current, values, strict=True) if abs(value - edge) <= LEVEL]
    )


def coordinate(point: Vector, axis: str) -> float:
    """The point's X, Y or Z, named by `axis`."""
    if axis not in AXES:
        raise SelectorError(f"an axis must be X, Y or Z, not {axis!r}")
    return {"X": point.X, "Y": point.Y, "Z": point.Z}[axis]


def _within(current: ShapeList[Item], box: list[float]) -> ShapeList[Item]:
    """Items whose centre lies in the axis-aligned box [x0, y0, z0, x1, y1, z1].

    The edges are padded by LEVEL, so a face centred exactly on a box wall
    counts as inside. A face on the boundary between two boxes can match both.
    """
    if len(box) != BOX_NUMBERS:
        raise SelectorError("within needs a box of six numbers: x0, y0, z0, x1, y1, z1")
    low, high = box[:3], box[3:]

    def inside(item: Item) -> bool:
        centre = item.center()
        return all(
            low[i] - LEVEL <= value <= high[i] + LEVEL
            for i, value in enumerate((centre.X, centre.Y, centre.Z))
        )

    return ShapeList([item for item in current if inside(item)])


def _new_since(
    current: ShapeList[Item], starter: Starter, feature_id: str, ctx: Context | None
) -> ShapeList[Item]:
    """What feature `feature_id` made or changed.

    What feature `feature_id` made or changed: items of `current` that were not in the shape it
    was applied to. A feature with no base starts from nothing, so all of it is new.
    """
    feature = ctx.features.get(feature_id) if ctx is not None else None
    if feature is None:
        raise SelectorError(
            f"new_since names {feature_id!r}, which is not a feature before this one"
        )
    base_id = feature.get("base")
    if not isinstance(base_id, str) or not base_id:
        return ShapeList(current)
    before = ctx.results.get(base_id) if ctx is not None else None
    if before is None:
        raise SelectorError(f"new_since {feature_id!r}: its base {base_id!r} has no result")
    olds = [_signature(old) for old in items_of(before, starter)]
    # A ShapeList, so the steps after this one can still sort and filter.
    return ShapeList([item for item in current if not _unchanged(item, olds)])


def _text(step: SelectorStep, name: Literal["axis", "end", "feature"]) -> str:
    """The step's `name` field, which its op needs."""
    if name == "axis":
        value = step.get("axis")
    elif name == "end":
        value = step.get("end")
    else:
        value = step.get("feature")
    if value is None:
        msg = f"selector step {step['op']!r} needs {name!r}"
        raise SelectorError(msg)
    return value


def _numbers(step: SelectorStep, name: Literal["point", "box"]) -> list[float]:
    """The step's `name` field, which its op needs."""
    value = step.get("point") if name == "point" else step.get("box")
    if value is None:
        msg = f"selector step {step['op']!r} needs {name!r}"
        raise SelectorError(msg)
    return value


def items_of(shape: Compound, starter: Starter) -> ShapeList[Item]:
    """Every face, edge or vertex of `shape`."""
    if starter == "faces":
        return ShapeList[Item](shape.faces())
    if starter == "edges":
        return ShapeList[Item](shape.edges())
    return ShapeList[Item](shape.vertices())


def _starter(op: str) -> Starter:
    if op == "faces":
        return "faces"
    if op == "edges":
        return "edges"
    if op == "vertices":
        return "vertices"
    msg = f"selector must start with one of {STARTERS}"
    raise SelectorError(msg)


def _nearest_each(current: ShapeList[Item], step: SelectorStep) -> ShapeList[Item]:
    picked: list[Item] = []
    for point in step.get("points", []):
        found = _nearest(current, point)
        if not any(is_same(found, other) for other in picked):
            picked.append(found)
    return ShapeList[Item](picked)


# One selector step: the items so far, the step, what the selector started from
# and the replay context, to the items it keeps.
type Step = Callable[[ShapeList[Item], SelectorStep, Starter, Context | None], ShapeList[Item]]

STEPS: dict[str, Step] = {
    "filter_by": lambda current, step, _s, _c: current.filter_by(AXES[_text(step, "axis")]),
    "sort_by": lambda current, step, _s, _c: current.sort_by(AXES[_text(step, "axis")]),
    "slice": lambda current, step, _s, _c: ShapeList[Item](
        current[step.get("start") : step.get("stop")]
    ),
    "first": lambda current, _step, _s, _c: ShapeList[Item]([current[0]]),
    "last": lambda current, _step, _s, _c: ShapeList[Item]([current[-1]]),
    "nearest_to": lambda current, step, _s, _c: ShapeList[Item](
        [_nearest(current, _numbers(step, "point"), step.get("normal"))]
    ),
    "at_end": lambda current, step, _s, _c: _at_end(
        current, _text(step, "axis"), _text(step, "end")
    ),
    "new_since": lambda current, step, starter, ctx: _new_since(
        current, starter, _text(step, "feature"), ctx
    ),
    "within": lambda current, step, _s, _c: _within(current, _numbers(step, "box")),
    "nearest_each": lambda current, step, _s, _c: _nearest_each(current, step),
}


def resolve_selector(shape: Compound, selector: Selector, ctx: Context | None = None) -> list[Item]:
    """The items of `shape` that `selector` picks.

    A selector is {"from": "part", "select": [{"op": ..., ...}, ...], "expected_count": n}.

    `ctx` is the replay context, which `new_since` needs to see earlier features.
    """
    steps = selector["select"]
    if not steps:
        msg = f"selector must start with one of {STARTERS}"
        raise SelectorError(msg)

    starter = _starter(steps[0]["op"])
    current = items_of(shape, starter)
    for step in steps[1:]:
        apply = STEPS.get(step["op"])
        if apply is None:
            msg = f"unknown selector op: {step['op']}"
            raise SelectorError(msg)
        current = apply(current, step, starter, ctx)

    expected = selector.get("expected_count")
    if expected is not None and len(current) != expected:
        raise SelectorError(
            f"selector matched {len(current)}, expected {expected}: the geometry it "
            "named has changed"
        )
    return list(current)


def resolve_edges(shape: Compound, selector: Selector, ctx: Context | None = None) -> list[Edge]:
    """Resolve a selector that has to land on edges, for fillet and chamfer.

    A selector that matches nothing is the topological-naming failure SPEC.md
    warns about: the op would quietly do nothing, and the part on screen looks
    like the edit was never made rather than like it broke. Fail here so the
    timeline can show the feature as failed.
    """
    matched = resolve_selector(shape, selector, ctx)
    if not matched:
        raise SelectorError("edge selector matched no edges")
    other_kinds = {type(item).__name__ for item in matched if not isinstance(item, Edge)}
    if other_kinds:
        raise SelectorError(f"edge selector matched {sorted(other_kinds)}, expected edges")
    return [item for item in matched if isinstance(item, Edge)]


def _numbers_of(value: JSON, what: str) -> list[float]:
    if not isinstance(value, list) or not all(
        isinstance(item, int | float) and not isinstance(item, bool) for item in value
    ):
        raise SelectorError(f"{what} must be a list of numbers")
    return [float(item) for item in value if isinstance(item, int | float)]


def parse_selector(value: JSON) -> Selector:
    """A selector from JSON that no schema has checked, such as an edit's argument."""
    if not isinstance(value, dict):
        raise SelectorError("a selector must be an object")
    steps = value.get("select")
    if not isinstance(steps, list):
        raise SelectorError("a selector needs a 'select' list")
    selector: Selector = {"select": [_parse_step(step) for step in steps]}
    count = value.get("expected_count")
    if isinstance(count, int) and not isinstance(count, bool):
        selector["expected_count"] = count
    return selector


def _parse_step(value: JSON) -> SelectorStep:
    if not isinstance(value, dict) or not isinstance(op := value.get("op"), str):
        raise SelectorError("every selector step is an object with an 'op'")
    step: SelectorStep = {"op": op}
    for key in ("axis", "end", "feature"):
        text = value.get(key)
        if isinstance(text, str):
            step[key] = text
    for key in ("start", "stop"):
        index = value.get(key)
        if isinstance(index, int) and not isinstance(index, bool):
            step[key] = index
    for key in ("point", "normal", "box"):
        if key in value:
            step[key] = _numbers_of(value[key], f"{op} {key!r}")
    points = value.get("points")
    if isinstance(points, list):
        step["points"] = [_numbers_of(point, f"{op} 'points'") for point in points]
    return step


def selector_json(selector: Selector) -> JSONObject:
    """A selector as the plain JSON object a feature stores."""
    steps: list[JSON] = [_step_json(step) for step in selector["select"]]
    result: JSONObject = {"select": steps}
    if "expected_count" in selector:
        result["expected_count"] = selector["expected_count"]
    if "from" in selector:
        result["from"] = selector["from"]
    return result


def _step_json(step: SelectorStep) -> JSONObject:
    found: JSONObject = {"op": step["op"]}
    for key in ("axis", "end", "feature"):
        if (text := step.get(key)) is not None:
            found[key] = text
    for key in ("start", "stop"):
        if (index := step.get(key)) is not None:
            found[key] = index
    for key in ("point", "normal", "box"):
        if (numbers := step.get(key)) is not None:
            found[key] = [*numbers]
    if (points := step.get("points")) is not None:
        found["points"] = [[*point] for point in points]
    return found
