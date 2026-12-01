"""The primitive op: a box, cylinder, cone, sphere or torus on a sketch plane."""

from typing import Literal

from build123d import Align, Box, Compound, Cone, Cylinder, Part, Pos, Sphere, Torus

from sprocket_engine.context import Context
from sprocket_engine.model import JSONObject, PrimitiveFeature, PrimitiveShape
from sprocket_engine.ops.extrude import combine
from sprocket_engine.ops.registry import register
from sprocket_engine.ops.sketch import PLANE_SCHEMA, POINT2, resolve_plane

type Size = Literal[
    "width", "depth", "height", "radius", "top_radius", "major_radius", "minor_radius"
]

LENGTH: JSONObject = {"type": "number", "exclusiveMinimum": 0, "description": "mm"}
ON_PLANE = (Align.CENTER, Align.CENTER, Align.MIN)

# The sizes each shape needs, and the ones it may take.
SIZES: dict[PrimitiveShape, tuple[tuple[Size, ...], tuple[Size, ...]]] = {
    "box": (("width", "depth", "height"), ()),
    "cylinder": (("radius", "height"), ()),
    "cone": (("radius", "height"), ("top_radius",)),
    "sphere": (("radius",), ()),
    "torus": (("major_radius", "minor_radius"), ()),
}

SCHEMA: JSONObject = {
    "type": "object",
    "description": (
        "A solid of a standard shape on a sketch plane, centred at `at` ([u, v] on "
        "the plane, default [0, 0]). "
        "A box, cylinder or cone stands on the plane and rises along its normal: box "
        "width runs along the plane's u, "
        "depth along v. A sphere or torus is centred on the plane, the torus ring "
        "lying in it. Without a base it makes "
        "a new body; with one, `mode` joins (default), cuts or intersects."
    ),
    "required": ["id", "type", "shape"],
    "properties": {
        "id": {"type": "string"},
        "type": {"const": "primitive"},
        "shape": {"enum": [*SIZES]},
        "plane": {**PLANE_SCHEMA, "description": "any sketch plane form, default XY"},
        "at": {**POINT2, "description": "[u, v] mm on the plane, default [0, 0]"},
        "width": LENGTH,
        "depth": LENGTH,
        "height": LENGTH,
        "radius": LENGTH,
        "top_radius": {
            "type": "number",
            "minimum": 0,
            "description": "mm, a cone's top. Default 0, a point",
        },
        "major_radius": {
            **LENGTH,
            "description": "mm, a torus's ring, centre to tube centre",
        },
        "minor_radius": {**LENGTH, "description": "mm, a torus's tube"},
        "base": {
            "type": "string",
            "description": "id of a solid feature to combine with, if any",
        },
        "mode": {
            "enum": ["join", "cut", "intersect"],
            "description": "How it combines with `base`. Default join.",
        },
    },
}


def _size(feature: PrimitiveFeature, name: Size) -> float:
    sizes: dict[str, float] = {
        key: value for key, value in feature.items() if isinstance(value, int | float)
    }
    value = sizes.get(name)
    if value is None:
        raise ValueError(f"a {feature['shape']} needs {name}")
    return value


def solid_of(feature: PrimitiveFeature) -> Part:
    """The shape in its own frame: standing on z = 0, or centred there."""
    shape = feature["shape"]
    required, _ = SIZES[shape]
    missing = [name for name in required if name not in feature]
    if missing:
        raise ValueError(f"a {shape} needs {', '.join(missing)}")
    if shape == "box":
        width, depth = _size(feature, "width"), _size(feature, "depth")
        return Box(width, depth, _size(feature, "height"), align=ON_PLANE)
    if shape == "cylinder":
        return Cylinder(_size(feature, "radius"), _size(feature, "height"), align=ON_PLANE)
    if shape == "cone":
        return Cone(
            _size(feature, "radius"),
            feature.get("top_radius", 0),
            _size(feature, "height"),
            align=ON_PLANE,
        )
    if shape == "sphere":
        return Sphere(_size(feature, "radius"))
    major, minor = _size(feature, "major_radius"), _size(feature, "minor_radius")
    if minor >= major:
        raise ValueError("a torus's minor_radius must be smaller than its major_radius")
    return Torus(major, minor)


@register("primitive", SCHEMA)
def apply(feature: PrimitiveFeature, ctx: Context) -> Compound:
    """Place the shape on its plane, and combine it with the base."""
    plane = resolve_plane(feature.get("plane", "XY"), ctx)
    at = feature.get("at", [0, 0])
    tool = plane.location * Pos(at[0], at[1], 0) * solid_of(feature)
    return combine(feature, tool, ctx)
