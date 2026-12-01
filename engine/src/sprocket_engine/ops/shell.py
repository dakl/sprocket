"""The shell op: hollows a solid to a wall thickness, with chosen faces open."""

from build123d import Compound, Face, Kind, Part, offset

from sprocket_engine.b3d import cut
from sprocket_engine.context import Context
from sprocket_engine.model import JSONObject, ShellFeature
from sprocket_engine.ops.registry import register
from sprocket_engine.selectors import (
    SELECTOR_DESCRIPTION,
    SelectorError,
    resolve_selector,
)

SCHEMA: JSONObject = {
    "type": "object",
    "description": (
        "Hollows a solid into walls of one thickness. The faces in `open` are "
        "removed, which is how a box "
        "becomes a tray. With no `open` the part becomes a closed hollow solid."
    ),
    "required": ["id", "type", "base", "thickness"],
    "properties": {
        "id": {"type": "string"},
        "type": {"const": "shell"},
        "base": {"type": "string", "description": "id of the feature being hollowed"},
        "thickness": {
            "type": "number",
            "exclusiveMinimum": 0,
            "description": "mm, wall thickness",
        },
        "open": {
            "type": "object",
            "description": f"The faces to remove. {SELECTOR_DESCRIPTION}",
        },
        "outward": {
            "type": "boolean",
            "description": (
                "Grow the walls outside the original surface instead of inside, so "
                "the inside keeps its size."
            ),
        },
    },
}


@register("shell", SCHEMA)
def apply(feature: ShellFeature, ctx: Context) -> Compound:
    """Hollow the base into walls, leaving the `open` faces open."""
    base = ctx.results[feature["base"]]
    openings: list[Face] = []
    if "open" in feature:
        found = resolve_selector(base, feature["open"], ctx)
        if not found:
            raise SelectorError("the shell's `open` selector matched no faces")
        openings = [item for item in found if isinstance(item, Face)]
        if len(openings) != len(found):
            raise SelectorError("the shell's `open` selector must match faces")
    amount = feature["thickness"] if feature.get("outward") else -feature["thickness"]
    # INTERSECTION keeps corners sharp. The default, ARC, rounds the outside
    # corners of an outward shell.
    result = offset(base, amount=amount, openings=openings, kind=Kind.INTERSECTION)
    if not openings:
        # With nothing to open, offset returns the offset solid itself, not a
        # wall. The hollow is the space between it and the original.
        result = cut(result, base) if feature.get("outward") else cut(base, result)
    part = Part(result.solids())
    if not part.solids() or part.volume <= 0:
        raise ValueError(
            f"shell of {feature['base']} by {feature['thickness']} mm left no solid: "
            "the walls may be thicker than the part"
        )
    return part
