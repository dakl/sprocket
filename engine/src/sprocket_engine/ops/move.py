"""The move op: turn and shift a body, or a copy of it."""

import copy

from build123d import Compound, Part

from sprocket_engine.context import Context
from sprocket_engine.model import JSONObject, MoveFeature
from sprocket_engine.ops.construct import AXIS_SCHEMA, resolve_axis
from sprocket_engine.ops.pattern import VECTOR3
from sprocket_engine.ops.registry import register

SCHEMA: JSONObject = {
    "type": "object",
    "description": (
        "Moves a body: turns it `rotate.angle` degrees about `rotate.axis`, then "
        "shifts it by `translate`. "
        "With `base` the body itself moves and later features see it there. With "
        "`tool` a moved copy becomes "
        "a new body, and the original stays."
    ),
    "required": ["id", "type"],
    "oneOf": [{"required": ["base"]}, {"required": ["tool"]}],
    "anyOf": [{"required": ["translate"]}, {"required": ["rotate"]}],
    "properties": {
        "id": {"type": "string"},
        "type": {"const": "move"},
        "base": {"type": "string", "description": "id of the feature whose body moves"},
        "tool": {
            "type": "string",
            "description": "id of the feature whose solid is copied to a new body",
        },
        "translate": {**VECTOR3, "description": "[x, y, z] mm"},
        "rotate": {
            "type": "object",
            "required": ["axis", "angle"],
            "properties": {
                "axis": AXIS_SCHEMA,
                "angle": {
                    "type": "number",
                    "description": "degrees, right-handed about the axis",
                },
            },
        },
    },
}


@register("move", SCHEMA)
def apply(feature: MoveFeature, ctx: Context) -> Compound:
    """Turn the source body about the axis, then shift it."""
    source = feature.get("base") or feature.get("tool")
    shape = ctx.results.get(source) if source is not None else None
    if shape is None or not shape.solids():
        raise ValueError(f"move {feature['id']}: {source!r} is not a solid built before it")
    moved = copy.deepcopy(shape)
    rotate = feature.get("rotate")
    if rotate is not None:
        moved = moved.rotate(resolve_axis(rotate["axis"], ctx), rotate["angle"])
    translate = feature.get("translate")
    if translate is not None:
        moved = moved.translate((translate[0], translate[1], translate[2]))
    return Part(moved.solids())
