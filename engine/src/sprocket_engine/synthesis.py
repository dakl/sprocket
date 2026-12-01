"""Pick -> selector: the shortest selector chain that selects exactly what was picked.

A viewer click names a face or edge by position in the built shape, and OCCT
renumbers those whenever anything upstream changes. A selector is a query that
re-resolves on every rebuild, so a fillet saved with one survives a change of
dimension (SPEC.md, "References and topological naming").

The search is small on purpose. It tries, in order of cost, the chains a person
would write by hand: everything a feature made (`new_since`), narrowed by an
axis, and by taking what is level with one end of an axis (`at_end`). A chain
that slices a sorted list by count is left out on purpose: it always returns
the same number of items, so `expected_count` cannot notice it picking the
wrong ones.

Each candidate is run, and only one that selects exactly the picked set is
kept. If none does, it falls back to the nearest item to each picked point,
which works but moves with the geometry. `strategy` says which kind was found.
"""

from dataclasses import dataclass
from typing import TypedDict, final

from build123d import Compound, Face, ShapeList

from sprocket_engine.b3d import is_same
from sprocket_engine.context import Context
from sprocket_engine.model import Selector, SelectorStep
from sprocket_engine.selectors import (
    AXES,
    Item,
    SelectorError,
    Starter,
    items_of,
    resolve_selector,
)

STARTER_OF: dict[str, Starter] = {"f": "faces", "e": "edges"}


@final
class Synthesis(TypedDict):
    """A selector for a pick, and which kind of chain it is."""

    selector: Selector
    strategy: str
    steps: int
    count: int


def parse_handles(handles: list[str], shape: Compound) -> tuple[Starter, ShapeList[Item]]:
    """The starter ("faces" or "edges") and the items for `handles`, all of one kind."""
    if not handles:
        raise SelectorError("resolve_selection needs at least one handle")
    kinds = {handle[0] for handle in handles}
    if not kinds <= set(STARTER_OF) or len(kinds) != 1:
        raise SelectorError(
            "resolve_selection takes faces or edges, not a mix: ['f0', 'f2'] or ['e1', 'e5']"
        )
    starter = STARTER_OF[kinds.pop()]
    universe = items_of(shape, starter)
    for handle in handles:
        if not 0 <= int(handle[1:]) < len(universe):
            raise SelectorError(
                f"handle {handle!r} is out of range, this shape has {len(universe)}"
            )
    return starter, universe


def _index_of(item: Item, universe: ShapeList[Item]) -> int | None:
    for index, other in enumerate(universe):
        if is_same(other, item):
            return index
    return None


def _indices(items: list[Item], universe: ShapeList[Item]) -> set[int]:
    return {index for item in items if (index := _index_of(item, universe)) is not None}


@dataclass(frozen=True)
class _Search:
    """The shape, its items of one kind, and the indices of the items to pick."""

    shape: Compound
    ctx: Context | None
    universe: ShapeList[Item]
    target: set[int]

    def resolved(self, steps: list[SelectorStep]) -> list[Item] | None:
        try:
            return resolve_selector(self.shape, {"select": steps}, self.ctx)
        except Exception:  # noqa: BLE001
            return None

    def exact(self, steps: list[SelectorStep]) -> bool:
        items = self.resolved(steps)
        return (
            items is not None
            and _indices(items, self.universe) == self.target
            and len(items) == len(self.target)
        )


def synthesize(
    shape: Compound, ctx: Context | None, handles: list[str], feature_ids: list[str]
) -> Synthesis:
    """Returns {selector, strategy, steps, count}.

    `feature_ids` are the features `new_since` may name, and `ctx` is the replay
    context they are in.
    """
    starter, universe = parse_handles(handles, shape)
    search = _Search(shape, ctx, universe, {int(handle[1:]) for handle in handles})
    found = _structural(search, starter, feature_ids)
    if found:
        _, strategy, steps = min(found, key=lambda entry: entry[0])
        return _answer(steps, strategy, len(search.target))
    steps = _by_position(search, starter)
    if not search.exact(steps):
        raise SelectorError(
            "no selector picks exactly those, because some of them are the same "
            "distance from each other"
        )
    return _answer(steps, "position", len(search.target))


def _structural(
    search: _Search, starter: Starter, feature_ids: list[str]
) -> list[tuple[tuple[int, int], str, list[SelectorStep]]]:
    """Every chain of structural steps that picks exactly the target, with its rank."""
    found: list[tuple[tuple[int, int], str, list[SelectorStep]]] = []

    def keep(steps: list[SelectorStep], strategy: str) -> None:
        # A chain that starts from what a feature made follows that feature
        # when its dimensions change, so it is preferred, and then the shortest.
        found.append(((0 if strategy == "new_since" else 1, len(steps)), strategy, steps))

    no_steps: list[SelectorStep] = []
    prefixes: list[tuple[list[SelectorStep], str]] = [
        (no_steps, "structure"),
        *(
            ([{"op": "new_since", "feature": feature_id}], "new_since")
            for feature_id in feature_ids
        ),
    ]
    narrowings: list[list[SelectorStep]] = [
        no_steps,
        *([{"op": "filter_by", "axis": axis}] for axis in AXES),
    ]
    for prefix, strategy in prefixes:
        for narrowing in narrowings:
            steps: list[SelectorStep] = [{"op": starter}, *prefix, *narrowing]
            if not search.resolved(steps):
                continue
            if search.exact(steps):
                keep(steps, strategy)
            # Everything level with the highest or lowest item. It follows the
            # geometry: a part that gains an edge up there changes the count,
            # which `expected_count` then catches. A slice by count never would.
            for axis in AXES:
                for end in ("max", "min"):
                    candidate: list[SelectorStep] = [
                        *steps,
                        {"op": "at_end", "axis": axis, "end": end},
                    ]
                    if search.exact(candidate):
                        keep(candidate, strategy)
    return found


def _by_position(search: _Search, starter: Starter) -> list[SelectorStep]:
    """Nothing structural picks exactly this set. Name it by where it is."""
    universe, target = search.universe, search.target
    centres = [
        [
            round(coordinate, 6)
            for coordinate in (
                universe[index].center().X,
                universe[index].center().Y,
                universe[index].center().Z,
            )
        ]
        for index in sorted(target)
    ]
    if len(target) == 1 and starter == "faces":
        # One flat face keeps the normal tie-break nearest_to has, so a pick next
        # to a thin wall cannot land on the other side of it.
        face = universe[next(iter(target))]
        if isinstance(face, Face) and face.geom_type.name == "PLANE":
            normal = face.normal_at(face.center())
            return [
                {"op": starter},
                {
                    "op": "nearest_to",
                    "point": centres[0],
                    "normal": [round(normal.X, 6), round(normal.Y, 6), round(normal.Z, 6)],
                },
            ]
    return [{"op": starter}, {"op": "nearest_each", "points": centres}]


def _answer(steps: list[SelectorStep], strategy: str, count: int) -> Synthesis:
    return {
        "selector": {"from": "part", "select": steps, "expected_count": count},
        "strategy": strategy,
        "steps": len(steps),
        "count": count,
    }
