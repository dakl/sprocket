"""The hole op: simple, counterbore, countersink and tapped holes."""

import math

from build123d import Align, Compound, Cone, Cylinder, Face, Part, Plane, Vector, Wire

from sprocket_engine.b3d import cut, to_world
from sprocket_engine.context import Context
from sprocket_engine.model import HoleFeature, JSONObject, entity_point
from sprocket_engine.ops.registry import register
from sprocket_engine.ops.sketch import resolve_plane, sketch_entities
from sprocket_engine.ops.thread import (
    THREAD_PROPERTIES,
    ThreadJson,
    ThreadSpec,
    bore,
    checked,
    face_thread,
    modeled,
)

# How close, in mm and as a cosine, a bore must sit to the hole it came from.
ON_AXIS = 1e-6
# How far, mm, a bore may run past the reach of its hole's tool.
IN_REACH = 1e-3

VECTOR3: JSONObject = {
    "type": "array",
    "items": {"type": "number"},
    "minItems": 3,
    "maxItems": 3,
}
DOWN = (Align.CENTER, Align.CENTER, Align.MAX)

SCHEMA: JSONObject = {
    "type": "object",
    "description": (
        "Drills holes into a solid: simple, counterbore or countersink. Place them at "
        "`points` along "
        "`direction`, or at the centres of the circles in a `sketch`, drilled into "
        "the face the sketch sits "
        "on (against the sketch normal). Give `depth`, or `through: true` to cut "
        "through the whole part. `thread` taps each hole: its bore gets the same "
        "thread a thread op would give it, starting at the hole's mouth."
    ),
    "required": ["id", "type", "base"],
    "oneOf": [{"required": ["points"]}, {"required": ["sketch"]}],
    "anyOf": [{"required": ["diameter"]}, {"required": ["thread"]}],
    "properties": {
        "id": {"type": "string"},
        "type": {"const": "hole"},
        "base": {"type": "string", "description": "id of the feature being drilled"},
        "sketch": {
            "type": "string",
            "description": "id of a sketch feature whose circle centres place the holes",
        },
        "entities": {
            "type": "array",
            "items": {"type": "string"},
            "description": (
                "Only the circles with these ids. Default: every circle in the sketch "
                "that is not construction."
            ),
        },
        "points": {
            "type": "array",
            "items": VECTOR3,
            "minItems": 1,
            "description": "hole centres on the surface, world mm",
        },
        "direction": {
            **VECTOR3,
            "description": "drilling direction for `points`, default [0, 0, -1] (down)",
        },
        "kind": {
            "enum": ["simple", "counterbore", "countersink"],
            "description": "default simple",
        },
        "diameter": {
            "type": "number",
            "exclusiveMinimum": 0,
            "description": "mm, the drilled bore. A tapped hole defaults to the tap drill.",
        },
        "depth": {
            "type": "number",
            "exclusiveMinimum": 0,
            "description": "mm, from the surface to the bottom of the bore",
        },
        "through": {
            "type": "boolean",
            "description": "cut through the whole part, ignoring depth",
        },
        "head_diameter": {
            "type": "number",
            "exclusiveMinimum": 0,
            "description": "mm, counterbore or countersink diameter",
        },
        "head_depth": {
            "type": "number",
            "exclusiveMinimum": 0,
            "description": "mm, counterbore depth",
        },
        "head_angle": {
            "type": "number",
            "exclusiveMinimum": 0,
            "exclusiveMaximum": 180,
            "description": "degrees, countersink included angle, default 90",
        },
        "thread": {
            "type": "object",
            "description": (
                "Taps the holes. The bore defaults to the tap drill, the nominal less "
                "one pitch, and `length` defaults to the whole bore."
            ),
            "required": ["designation"],
            "additionalProperties": False,
            "properties": THREAD_PROPERTIES,
        },
    },
}


def _vector(values: list[float]) -> Vector:
    return Vector(values[0], values[1], values[2])


def _centres(feature: HoleFeature, ctx: Context) -> list[tuple[Vector, Vector]]:
    """Each hole as (centre, drilling direction) in world space."""
    if "points" in feature:
        direction = _vector(feature.get("direction", [0, 0, -1])).normalized()
        return [(_vector(point), direction) for point in feature["points"]]
    sketch_id = feature.get("sketch", "")
    sketch = ctx.sketch(sketch_id)
    if sketch is None:
        raise ValueError(f"hole sketch {sketch_id!r} is not a sketch earlier in the document")
    plane = resolve_plane(sketch["plane"], ctx)
    if "entities" in sketch:
        wanted = feature.get("entities")
        uvs = [
            entity_point(entity, "c")
            for entity in sketch_entities(sketch)
            if entity["kind"] == "circle"
            and (entity["id"] in wanted if wanted is not None else not entity.get("construction"))
        ]
    elif "circle" in sketch:
        uvs = [sketch["circle"].get("center", [0, 0])]
    else:
        uvs = []
    if not uvs:
        raise ValueError(f"sketch {sketch_id!r} has no circles to place holes at")
    direction = -plane.z_dir
    return [(to_world(plane, u, v), direction) for u, v in uvs]


def _solid(shape: Compound | Wire) -> Compound:
    # A fuse of two solids is a solid; build123d's `+` is typed for wires too.
    if not isinstance(shape, Compound):
        msg = "a hole tool came out as a wire"
        raise TypeError(msg)
    return shape


def _tap_spec(feature: HoleFeature) -> ThreadSpec | None:
    if "thread" not in feature:
        return None
    return ThreadSpec.parse(f"hole {feature['id']}", feature["thread"])


def _diameter(feature: HoleFeature) -> float:
    spec = _tap_spec(feature)
    diameter = feature.get("diameter")
    if diameter is not None:
        return diameter
    if spec is None:
        raise ValueError("a hole needs a diameter, or a thread to size its tap drill")
    return round(spec.major - spec.pitch, 6)


def _tool(feature: HoleFeature, depth: float) -> Compound:
    """One hole in its own frame: the surface at z = 0, drilled toward -Z."""
    radius = _diameter(feature) / 2
    tool = Cylinder(radius, depth, align=DOWN)
    kind = feature.get("kind", "simple")
    if kind == "simple":
        return tool
    if "head_diameter" not in feature:
        msg = f"a {kind} hole needs head_diameter"
        raise ValueError(msg)
    head_radius = feature["head_diameter"] / 2
    if head_radius <= radius:
        raise ValueError("head_diameter must be larger than diameter")
    if kind == "counterbore":
        if "head_depth" not in feature:
            raise ValueError("a counterbore hole needs head_depth")
        return _solid(tool + Cylinder(head_radius, feature["head_depth"], align=DOWN))
    half_angle = math.radians(feature.get("head_angle", 90)) / 2
    height = (head_radius - radius) / math.tan(half_angle)
    return _solid(tool + Cone(radius, head_radius, height, align=DOWN))


@register("hole", SCHEMA)
def apply(feature: HoleFeature, ctx: Context) -> Part:
    """Drill the holes, and tap them when the feature has a `thread`."""
    base = ctx.results[feature["base"]]
    depth = _depth(feature, base)
    shape = _tool(feature, depth)
    centres = _centres(feature, ctx)
    tools = [Plane(origin=centre, z_dir=-direction) * shape for centre, direction in centres]
    result = Part(cut(base, *tools).solids())
    spec = _tap_spec(feature)
    if spec is None:
        return result
    # Found even for a cosmetic thread, so a bore the wrong size fails here.
    bores = _bore_threads(feature, result, centres, depth, spec)
    if not spec.modeled:
        return result
    return checked(modeled(result, bores, spec), result, spec.label)


def _depth(feature: HoleFeature, base: Compound) -> float:
    """How far each hole's tool reaches from its centre, mm."""
    if feature.get("through"):
        return 2 * base.bounding_box().diagonal
    if "depth" in feature:
        return feature["depth"]
    raise ValueError("a hole needs depth, or through: true")


def _bore_threads(
    feature: HoleFeature,
    drilled: Compound,
    centres: list[tuple[Vector, Vector]],
    depth: float,
    spec: ThreadSpec,
) -> list[ThreadJson]:
    """The thread geometry of each hole's bore in the drilled part.

    A bore is an internal cylinder face of the drilled radius, on the hole's
    axis and inside the reach of its tool, so a coaxial bore past it is left alone.
    """
    radius = _diameter(feature) / 2
    found: list[ThreadJson] = []
    for centre, direction in centres:
        mine = [
            face for face in drilled.faces() if _is_bore(face, radius, centre, direction, depth)
        ]
        if len(mine) != 1:
            where = ", ".join(f"{value:g}" for value in centre)
            raise ValueError(
                f"{spec.label}: the hole at ({where}) has {len(mine)} bore faces to tap, "
                "not one. A slot or pocket across it splits the bore: tap each piece "
                "with a thread op"
            )
        found.append(face_thread(mine[0], spec, entry=centre))
    return found


def _is_bore(face: Face, radius: float, centre: Vector, direction: Vector, depth: float) -> bool:
    axis = bore(face)
    if axis is None or not axis.internal or abs(axis.radius - radius) > ON_AXIS:
        return False
    offset = centre - axis.origin
    off_axis = offset - axis.direction * offset.dot(axis.direction)
    if abs(abs(axis.direction.dot(direction)) - 1) > ON_AXIS or off_axis.length > ON_AXIS:
        return False
    reach = [
        (axis.origin + axis.direction * v - centre).dot(direction) for v in (axis.v_min, axis.v_max)
    ]
    return min(reach) > -IN_REACH and max(reach) < depth + IN_REACH


def hole_threads(feature: HoleFeature, ctx: Context) -> list[ThreadJson]:
    """The cosmetic threads of a tapped hole, for the viewer, read from its result."""
    spec = _tap_spec(feature)
    if spec is None or spec.modeled:
        return []
    centres = _centres(feature, ctx)
    depth = _depth(feature, ctx.results[feature["base"]])
    return _bore_threads(feature, ctx.results[feature["id"]], centres, depth, spec)
