"""MCP over stdio, in front of a running daemon.

This holds no state. Every tool is a JSON-RPC call to the daemon on its
socket, so an agent edits the same document the app has open, and the user
watches the part change while the agent works. A second engine here would put
the agent in a private copy nobody can see, which is the one thing this
milestone exists to avoid.

The per-op tools are generated from the op registry's JSON Schemas. An op
added later is agent-callable the moment it registers, with its own typed
parameters, without anything in this file changing. That is why the schemas
live on the ops rather than in a table here.

`render_view` returns the PNG itself rather than a path. An agent that cannot
see its own work will confidently report a part it has never looked at.
"""

import asyncio
import base64
import json
import tempfile
from pathlib import Path
from typing import Protocol, cast

from mcp import types
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server

from sprocket_engine.materials import PRESETS
from sprocket_engine.model import JSON, JSONObject
from sprocket_engine.ops import REGISTRY
from sprocket_engine.rpc import INTERNAL_ERROR, Client, RpcError


class Caller(Protocol):
    """What a tool needs: one daemon call at a time."""

    def call(self, method: str, **params: JSON) -> JSONObject:
        """Call a daemon method and return its result."""
        ...


type Content = list[types.ContentBlock]

SERVER_NAME = "sprocket"
SERVER_VERSION = "0.1.0"

AUTHOR = "agent:mcp"
# A call tries once, and once more after reconnecting to a restarted app.
ATTEMPTS = 2

INSTRUCTIONS = """Sprocket is a parametric CAD modeller. A document is an ordered list of
features replayed in order, exactly like a Fusion 360 timeline.

Work in this order: get_timeline to see what is there, preview_feature to
check a feature builds, then add_<op> to commit it. After any change, call
render_view and look at the image, then measure to check the numbers.

Every feature is named by an id, and later features reference earlier ones by
that id, never by a face or edge number. Face handles like f3 from
describe_geometry are valid only for the revision you read them at.

Edits are optimistic. Pass the base_revision you last read, and a rejected
edit comes back with the current document so you can rebase."""

# Neither belongs to the op, so they are added to every generated tool.
EDIT_PROPERTIES: dict[str, JSONObject] = {
    "index": {
        "type": "integer",
        "description": ("where in the timeline to insert it (default: at the rollback bar)"),
    },
    "base_revision": {
        "type": "integer",
        "description": ("the revision you last read; omit only when nothing else is editing"),
    },
}


def op_tool_schema(schema: JSONObject) -> JSONObject:
    """An op's schema as tool parameters.

    `type` goes: the tool name already fixes it, and an agent that has to
    restate it gets it wrong. `id` stops being required, because an agent
    inventing unique names across a long session collides with itself and the
    daemon can name a feature perfectly well.
    """
    own = schema.get("properties", {})
    own_properties: JSONObject = own if isinstance(own, dict) else {}
    properties: JSONObject = {
        name: value for name, value in own_properties.items() if name != "type"
    }
    needed = schema.get("required", [])
    required: list[JSON] = [
        name for name in (needed if isinstance(needed, list) else []) if name not in ("type", "id")
    ]
    # `description` goes too: it is already the tool's own description, and an
    # agent pays for every copy of it in the listing.
    dropped = ("properties", "required", "type", "description")
    tool_schema = {key: value for key, value in schema.items() if key not in dropped}
    tool_schema.update(
        {
            "type": "object",
            "properties": {**properties, **EDIT_PROPERTIES},
            "required": required,
        }
    )
    return tool_schema


def _tool(
    name: str,
    description: str,
    properties: JSONObject,
    required: list[str] | None = None,
) -> types.Tool:
    return types.Tool(
        name=name,
        description=description,
        input_schema={
            "type": "object",
            "properties": properties,
            "required": required or [],
        },
    )


HANDLES: JSONObject = {
    "type": "array",
    "items": {"type": "string"},
    "description": "face or edge handles from describe_geometry, e.g. ['f2', 'e7']",
}


def document_tools() -> list[types.Tool]:
    """The tools that read and change the document as a whole."""
    return [
        _tool(
            "get_document",
            "The whole document: features, parameters, rollback index, revision.",
            {},
        ),
        _tool(
            "get_timeline",
            "The feature list in order, with which features are built and who added "
            "each one. Start here.",
            {},
        ),
        _tool(
            "get_profiles",
            "The closed regions of one sketch, each named by the ids of the entities "
            "that bound it. "
            "Copy a region's bounded_by (and inside, if two regions share it) into an "
            "extrude's profiles.",
            {"feature": {"type": "string", "description": "id of a sketch feature"}},
            ["feature"],
        ),
        _tool(
            "resolve_plane",
            "Where a sketch plane lands on the current part, as origin, normal and "
            "x_dir. Takes any form a "
            "sketch's `plane` takes, such as {'feature': 'f2', 'face': <selector>, "
            "'offset': 0}.",
            {"plane": {"description": "a sketch plane reference"}},
            ["plane"],
        ),
        _tool(
            "describe_geometry",
            "Every face and edge of the built part, with a handle and a sentence describing it.",
            {},
        ),
        _tool(
            "get_selection",
            "What the person has selected in the viewer right now: face and edge "
            "handles with a sentence "
            "each, and sketch ids. Read it when they say 'this' or 'these'. If stale "
            "is true the part was "
            "rebuilt since they picked, so ask them to pick again.",
            {},
        ),
        _tool(
            "resolve_selection",
            "Turns face or edge handles into a selector that survives edits, for a "
            "fillet's edges or an "
            "extrude_face's face. With no handles it uses the person's current "
            "selection. The reply's "
            "strategy says how robust it is: new_since and structure follow the "
            "geometry, position only "
            "follows where it is.",
            {"handles": HANDLES},
        ),
        _tool(
            "highlight",
            "Shows faces, edges or sketches in the person's viewer so they can see "
            "what you mean. "
            "An empty list clears it. It does not change their selection.",
            {
                "handles": HANDLES,
                "sketches": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "sketch feature ids",
                },
            },
        ),
        _tool(
            "measure",
            "Volume, area and bounding box of the whole part, with each body's volume "
            "and area; or of one body "
            "(`body`); or of the handles you name. One handle gives a face's area or "
            "an edge's length. Two give "
            "`distance` (the closest they come), `centre_distance`, and `angle` in "
            "degrees when both are flat "
            "faces (between normals, 0 to 180) or straight edges (0 to 90), or one of "
            "each (line to plane, 0 to 90).",
            {
                "handles": HANDLES,
                "body": {
                    "type": "string",
                    "description": "a body id, as get_bodies lists them",
                },
            },
        ),
        _tool(
            "render_view",
            "A picture of the built part. Look at it after every change.",
            {
                "camera": {
                    "type": "string",
                    "description": "iso, front, back, left, right, top or bottom",
                    "default": "iso",
                },
                "highlight": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "face handles to paint orange, e.g. ['f0']",
                },
                "width": {"type": "integer", "default": 640},
                "height": {"type": "integer", "default": 480},
            },
        ),
        _tool(
            "screenshot_app",
            "A picture of the person's viewer as they see it: in the app the whole "
            "window, toolbar, panels and "
            "timeline included; in a browser only the 3D view. Use it with "
            "agent_pointer to drive and check the UI.",
            {},
        ),
        _tool(
            "agent_pointer",
            "Moves a pointer the person can see in their viewer and acts with it: "
            "move, click, double_click, drag, "
            "key or type. Aim with `x` and `y` in the viewer's CSS pixels (a "
            "screenshot_app picture from the app "
            "is in device pixels: divide by its `scale`), or with `target`, a CSS "
            "selector such as '#tool-fillet'. "
            "The answer names the element that took the action.",
            {
                "action": {
                    "type": "string",
                    "enum": ["move", "click", "double_click", "drag", "key", "type"],
                    "default": "click",
                },
                "x": {"type": "number"},
                "y": {"type": "number"},
                "target": {
                    "type": "string",
                    "description": "a CSS selector; its element's centre is the point",
                },
                "to_x": {"type": "number", "description": "where a drag ends"},
                "to_y": {"type": "number", "description": "where a drag ends"},
                "key": {
                    "type": "string",
                    "description": (
                        "for key: a KeyboardEvent.key name, e.g. 'Enter', 'Escape', 'f'"
                    ),
                },
                "text": {
                    "type": "string",
                    "description": "for type: text typed into the focused field",
                },
                "shift": {"type": "boolean"},
                "meta": {"type": "boolean"},
                "alt": {"type": "boolean"},
            },
        ),
        _tool(
            "preview_feature",
            "Builds a feature without committing it, and reports whether it would "
            "work. "
            "Use this before adding anything you are not sure about.",
            {
                "feature": {
                    "type": "object",
                    "description": "a complete feature, including its type",
                },
                "index": EDIT_PROPERTIES["index"],
            },
            ["feature"],
        ),
        _tool(
            "set_rollback",
            "Moves the rollback bar. Features at or after this index stop being built.",
            {
                "index": {"type": "integer"},
                "base_revision": EDIT_PROPERTIES["base_revision"],
            },
            ["index"],
        ),
        _tool(
            "get_bodies",
            "The bodies the document builds, in order: id, name, colour, "
            "visibility, ghost, volume and face count. "
            "A feature with no base starts a body, and the body's id is that "
            "feature's id.",
            {},
        ),
        _tool(
            "set_appearances",
            "Replaces the face colours. Each entry paints the faces its selector "
            "matches, in order, over the "
            "body colours, and a later entry wins. Use set_body for a whole body's "
            "colour; this is for faces.",
            {
                "appearances": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "color": {"type": "string", "description": "#rrggbb"},
                            "select": {"type": "object"},
                            "material": {
                                "enum": list(PRESETS),
                                "description": "optional surface finish",
                            },
                        },
                    },
                },
                "base_revision": EDIT_PROPERTIES["base_revision"],
            },
            ["appearances"],
        ),
        _tool(
            "get_face_appearance",
            "Which appearance entries colour one face (with how many faces each "
            "colours), and a within-box "
            "selector that matches that face alone. Append {color, select: selector} "
            "with set_appearances to colour it.",
            {
                "handle": {
                    "type": "string",
                    "description": "a face handle from describe_geometry, like 'f3'",
                }
            },
            ["handle"],
        ),
        _tool(
            "face_sketch_plane",
            "A sketch plane that follows a face: {feature, face selector} to use as a "
            "new sketch's `plane`, "
            "and where it lands now (origin, normal, x_dir). Sketch coordinates are "
            "in that plane's u, v.",
            {
                "handle": {
                    "type": "string",
                    "description": ("a planar face handle from describe_geometry, like 'f3'"),
                }
            },
            ["handle"],
        ),
        _tool(
            "get_file_status",
            "Whether the document file changed on disk, whether the engine holds "
            "edits the file does not, "
            "and any open conflict between the two.",
            {},
        ),
        _tool(
            "check_clearance",
            "For each part body and each reference body: the smallest distance "
            "between them and the volume "
            "they share. Overlap above 0 means the part collides with the reference.",
            {},
        ),
        _tool(
            "set_body",
            "Names, colours, finishes (material preset), groups, hides, shows or ghosts "
            "one body. Bodies in one group export together with 3mf_split 'group'. "
            "A hidden or ghosted body still exports. Hiding and "
            "ghosting are view state: they can be undone, but add no log entry "
            "and no timeline row. A null name or colour goes back to its default.",
            {
                "id": {"type": "string", "description": "the body id from get_bodies"},
                "name": {"type": ["string", "null"]},
                "color": {"type": ["string", "null"], "description": "#rrggbb"},
                "group": {
                    "type": ["string", "null"],
                    "description": "export group name; 'Arm/Upper' is Upper inside Arm; "
                    "null removes the body from its group",
                },
                "material": {
                    "enum": [*PRESETS, None],
                    "description": ("surface finish preset; null goes back to the default"),
                },
                "visible": {
                    "type": "boolean",
                    "description": ("false hides the body in the viewer; it still exports"),
                },
                "ghost": {
                    "type": "boolean",
                    "description": (
                        "true draws the body translucent with faint edges, false "
                        "solid; a reference body is a ghost by default"
                    ),
                },
                "base_revision": EDIT_PROPERTIES["base_revision"],
            },
            ["id"],
        ),
        _tool(
            "set_parameter",
            "Sets a named parameter. Features refer to it as '=name', and an "
            "expression "
            "like '=width / 2' may reference other parameters. A null value removes "
            "it.",
            {
                "name": {"type": "string"},
                "value": {
                    "description": ("a number, or an expression string starting with '='"),
                    "type": ["number", "string", "null"],
                },
                "base_revision": EDIT_PROPERTIES["base_revision"],
            },
            ["name"],
        ),
        _tool(
            "apply_edit",
            "The general edit path: a list of insert, update, delete, move, "
            "set_rollback, set_parameter, edit_sketch or "
            'set_groups ({"op": "set_groups", "groups": [...]}: the body groups '
            "kept while empty) edits applied as one unit. Prefer the add_* tools for adding "
            "features.",
            {
                "edits": {"type": "array", "items": {"type": "object"}},
                "base_revision": EDIT_PROPERTIES["base_revision"],
            },
            ["edits"],
        ),
        _tool(
            "export",
            "Writes the built part to STEP, STL, 3MF, or the viewer's mesh format. "
            "STEP and 3MF carry body names and colours.",
            {
                "step": {"type": "string", "description": "path to write STEP to"},
                "stl": {
                    "type": "string",
                    "description": "path to write STL to, every body in one file",
                },
                "stl_dir": {
                    "type": "string",
                    "description": "existing directory to write one STL per body into",
                },
                "3mf": {
                    "type": "string",
                    "description": "path to write a 3MF with one object per body",
                },
                "3mf_dir": {
                    "type": "string",
                    "description": "existing directory to write one 3MF per body (or group) into",
                },
                "3mf_split": {
                    "enum": ["body", "group"],
                    "description": "with 3mf_dir: one file per body (default), or one per "
                    "group with a body outside any group in a file of its own",
                },
                "bodies": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "body ids, names or groups to limit step, stl_dir, 3mf "
                    "and 3mf_dir to; default every body",
                },
                "mesh": {
                    "type": "string",
                    "description": "path to write the viewer mesh to",
                },
            },
        ),
        _tool(
            "section",
            "Cuts the part with a plane and reports the cut: its area, face count and "
            "2D extent in the plane's own "
            "frame. Give `path` ending .dxf or .svg to write the section as a "
            "drawing. The plane takes any form a "
            "sketch's `plane` takes, such as {'name': 'XZ', 'offset': 5}.",
            {
                "plane": {"description": "a sketch plane reference"},
                "path": {
                    "type": "string",
                    "description": "a .dxf or .svg file to write the section to",
                },
            },
            ["plane"],
        ),
    ]


SKETCH_TOOL_PROPERTIES: JSONObject = {
    "feature": {
        "type": "string",
        "description": "id of a sketch feature made of lines, arcs and circles",
    },
    "base_revision": EDIT_PROPERTIES["base_revision"],
}
CONSTRAINT_ID: JSONObject = {
    "type": "string",
    "description": "a constraint id from the sketch, such as 'c3'",
}
ENTITY_ID: JSONObject = {
    "type": "string",
    "description": "an entity id from the sketch, such as 'e2'",
}
CHANGES: JSONObject = {
    "type": "object",
    "description": "the fields to set. The id and the kind cannot change.",
}


def sketch_tools() -> list[types.Tool]:
    """Edits inside one sketch.

    Each one solves the sketch and returns the solved geometry.
    """
    # Prefixed `sketch_` because every tool that starts with `add_` is an op.
    common = (
        "The sketch is solved after the edit, and the reply holds the solved sketch and its "
        "degrees of freedom (dof). "
    )
    return [
        _tool(
            "sketch_add_constraint",
            common + "A constraint with no solution is refused, and the reply names the ones that "
            "conflict.",
            {
                **SKETCH_TOOL_PROPERTIES,
                "constraint": {
                    "type": "object",
                    "description": (
                        "{kind, and a, b or e, and value for a dimension}. distance_x "
                        "and distance_y measure from a to b along the sketch's u or v "
                        "axis, signed"
                    ),
                },
            },
            ["feature", "constraint"],
        ),
        _tool(
            "sketch_update_constraint",
            common + "Use it to change a dimension's value.",
            {
                **SKETCH_TOOL_PROPERTIES,
                "constraint_id": CONSTRAINT_ID,
                "changes": CHANGES,
            },
            ["feature", "constraint_id", "changes"],
        ),
        _tool(
            "sketch_remove_constraint",
            common,
            {**SKETCH_TOOL_PROPERTIES, "constraint_id": CONSTRAINT_ID},
            ["feature", "constraint_id"],
        ),
        _tool(
            "sketch_add_entity",
            common + "Join it to the rest with sketch_add_constraint.",
            {
                **SKETCH_TOOL_PROPERTIES,
                "entity": {
                    "type": "object",
                    "description": (
                        "a line {p0, p1}, an arc {c, r, a0, a1} or a circle {c, r}, with kind"
                    ),
                },
            },
            ["feature", "entity"],
        ),
        _tool(
            "sketch_add_reference",
            common + "Projects an edge of an earlier sketch or body into this sketch as a locked "
            "reference entity, "
            "drawn dashed and left out of profiles. A constraint or dimension may "
            "then name it, such as "
            "distance_x between its end and a point of this sketch. It is projected "
            "again on every rebuild, so the "
            "dimension holds when the source changes. A source is {sketch, entity} "
            "for an entity of an earlier sketch, "
            "or {feature, edge} with a selector for one straight or circular edge of "
            "a body.",
            {
                **SKETCH_TOOL_PROPERTIES,
                "source": {
                    "type": "object",
                    "description": (
                        "{'sketch': 'f1', 'entity': 'e3'} or {'feature': 'f2', 'edge': <selector>}"
                    ),
                },
            },
            ["feature", "source"],
        ),
        _tool(
            "sketch_update_entity",
            common + "The solver moves the entity to the nearest place that obeys the constraints.",
            {**SKETCH_TOOL_PROPERTIES, "entity_id": ENTITY_ID, "changes": CHANGES},
            ["feature", "entity_id", "changes"],
        ),
        _tool(
            "sketch_remove_entity",
            common + "Constraints that mention the entity go with it.",
            {**SKETCH_TOOL_PROPERTIES, "entity_id": ENTITY_ID},
            ["feature", "entity_id"],
        ),
    ]


def op_tools() -> list[types.Tool]:
    """One tool per registered op, described by its own schema.

    The description comes from the schema rather than the apply function's
    docstring. A docstring is written for whoever maintains the op, and the
    first one I generated a tool from opened "Operands are feature ids,
    because ...", which tells an agent nothing about what a boolean does.
    """
    return [
        types.Tool(
            name=f"add_{name}",
            description=_description(op.schema, name),
            input_schema=op_tool_schema(op.schema),
        )
        for name, op in sorted(REGISTRY.items())
    ]


def _description(schema: JSONObject, name: str) -> str:
    description = schema.get("description")
    if isinstance(description, str):
        return description
    return f"Adds a {name} feature to the timeline."


def _next_id(client: Caller, op_name: str) -> str:
    """A short id the agent did not have to invent, unique in this document."""
    features = client.call("get_document").get("features")
    existing = {
        feature_id
        for feature in (features if isinstance(features, list) else [])
        if isinstance(feature, dict) and isinstance(feature_id := feature.get("id"), str)
    }
    index = 1
    while f"{op_name}{index}" in existing:
        index += 1
    return f"{op_name}{index}"


SKETCH_TOOL_NAMES = {tool.name for tool in sketch_tools()}


# Tools that change the document, so the daemon records who made the change.
AUTHORED_TOOLS = frozenset(
    {"apply_edit", "set_rollback", "set_parameter", "set_body", "set_appearances"}
)
# Tools that pass straight through to the daemon method of the same name.
PLAIN_TOOLS = frozenset(
    {
        "agent_pointer",
        "get_document",
        "get_timeline",
        "get_profiles",
        "describe_geometry",
        "get_selection",
        "resolve_selection",
        "highlight",
        "measure",
        "preview_feature",
        "export",
        "resolve_plane",
        "get_bodies",
        "check_clearance",
        "get_face_appearance",
        "get_file_status",
        "face_sketch_plane",
        "section",
    }
)


def call(client: Caller, name: str, arguments: JSONObject) -> Content:
    """Runs one tool against the daemon and returns MCP content."""
    if name in SKETCH_TOOL_NAMES:
        return _json_content(client.call(name[len("sketch_") :], author=AUTHOR, **arguments))
    if name.startswith("add_"):
        return _json_content(_add_feature(client, name[len("add_") :], arguments))
    if name in ("render_view", "screenshot_app"):
        return _render(client, arguments, method=name)
    if name in AUTHORED_TOOLS:
        return _json_content(client.call(name, author=AUTHOR, **arguments))
    if name in PLAIN_TOOLS:
        return _json_content(client.call(name, **arguments))
    raise ValueError(f"no tool named {name!r}")


def _add_feature(client: Caller, op_name: str, arguments: JSONObject) -> JSONObject:
    """Inserts one feature of `op_name` built from the tool's arguments."""
    if op_name not in REGISTRY:
        raise ValueError(f"no op named {op_name!r}")
    feature: JSONObject = {
        key: value for key, value in arguments.items() if key not in EDIT_PROPERTIES
    }
    feature["type"] = op_name
    _ = feature.setdefault("id", _next_id(client, op_name))
    edit: JSONObject = {"op": "insert", "feature": feature}
    if "index" in arguments:
        edit["index"] = arguments["index"]
    return client.call(
        "apply_edit",
        edits=[edit],
        base_revision=arguments.get("base_revision"),
        author=AUTHOR,
    )


def _render(client: Caller, arguments: JSONObject, method: str = "render_view") -> Content:
    """Renders to a temporary file, then hands back the bytes.

    The daemon writes PNGs to a path because the Swift app wants a file on
    disk. An agent wants pixels in the reply, and a path it would have to read
    back is a tool call it may not have a tool for.
    """
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "view.png"
        info = client.call(method, path=str(path), **arguments)
        data = base64.b64encode(path.read_bytes()).decode()
    summary = dict(info)
    _ = summary.pop("path", None)
    return [
        types.ImageContent(type="image", data=data, mime_type="image/png"),
        types.TextContent(type="text", text=json.dumps(summary)),
    ]


def _json_content(result: JSONObject) -> Content:
    return [types.TextContent(type="text", text=json.dumps(result, indent=1, default=str))]


def build_server(client: Caller) -> Server[object]:
    """The MCP server whose tools call `client`."""

    async def on_list_tools(
        _ctx: ServerRequestContext[object], _params: types.PaginatedRequestParams | None
    ) -> types.ListToolsResult:
        return types.ListToolsResult(tools=document_tools() + sketch_tools() + op_tools())

    async def on_call_tool(
        _ctx: ServerRequestContext[object], params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        try:
            # The client is blocking, and blocking the event loop would stall
            # the stdio transport for the whole of a replay.
            # MCP tool arguments are JSON, which the SDK types as Any.
            arguments = cast("JSONObject", params.arguments or {})
            content = await asyncio.to_thread(call, client, params.name, arguments)
            return types.CallToolResult(content=content)
        except RpcError as exc:
            # A refused edit is the agent's to fix, not a transport failure, so
            # it comes back as tool content with the daemon's own message and
            # whatever state the daemon attached.
            payload: JSONObject = {"error": str(exc), "code": exc.code}
            if exc.data:
                payload["data"] = exc.data
            return types.CallToolResult(
                content=[
                    types.TextContent(type="text", text=json.dumps(payload, indent=1, default=str))
                ],
                is_error=True,
            )
        except Exception as exc:  # noqa: BLE001
            return types.CallToolResult(
                content=[types.TextContent(type="text", text=f"{type(exc).__name__}: {exc}")],
                is_error=True,
            )

    return Server(
        SERVER_NAME,
        version=SERVER_VERSION,
        instructions=INSTRUCTIONS,
        on_list_tools=on_list_tools,
        on_call_tool=on_call_tool,
    )


def find_socket(extra_folder: Path | None = None) -> Path:
    """The newest socket of a running Sprocket app.

    The app names its socket after its process id, so the path changes on every
    launch. A sandboxed session can have a different temp directory from the
    app's, so the macOS per-user temp folders are searched as well. A dead app
    leaves its file behind; only a socket that accepts a connection counts.
    """
    if extra_folder:
        candidates = list(extra_folder.glob("sprocket-*.sock"))
    else:
        folders = {Path(tempfile.gettempdir()), Path("/tmp")}  # noqa: S108
        candidates = [path for folder in folders for path in folder.glob("sprocket-*.sock")]
        candidates += Path("/var/folders").glob("*/*/T/sprocket-*.sock")
    for path in sorted(candidates, key=lambda candidate: candidate.stat().st_mtime, reverse=True):
        try:
            Client(path).close()
        except OSError:
            continue
        return path
    raise RpcError(INTERNAL_ERROR, "no running Sprocket app found: open the app, or pass --socket")


class LazyClient:
    """Connects on the first call, so the MCP can start before the app does.

    A dropped connection means the app quit or restarted. The next call looks
    for the socket again, which is the new app's.
    """

    def __init__(self, socket_path: Path | None = None, search_folder: Path | None = None) -> None:
        """Connect to `socket_path`, or to the newest running app, on first use."""
        self._socket_path: Path | None = socket_path
        self._search_folder: Path | None = search_folder
        self._client: Client | None = None

    def call(self, method: str, **params: JSON) -> JSONObject:
        """Call a daemon method, reconnecting once if the app restarted."""
        for attempt in range(ATTEMPTS):
            if self._client is None:
                self._client = Client(self._socket_path or find_socket(self._search_folder))
            try:
                return self._client.call(method, **params)
            except (OSError, RpcError) as error:
                if isinstance(error, RpcError) and "closed the connection" not in str(error):
                    raise
                self.close()
                if attempt == ATTEMPTS - 1:
                    raise
        raise RpcError(INTERNAL_ERROR, "the daemon could not be reached")

    def close(self) -> None:
        """Close the connection, if there is one."""
        if self._client is not None:
            self._client.close()
            self._client = None


def run(socket_path: Path | None = None) -> int:
    """Serve MCP over stdio until the agent closes it."""
    client = LazyClient(socket_path)
    server = build_server(client)

    async def main() -> None:
        async with stdio_server() as (read_stream, write_stream):
            await server.run(read_stream, write_stream, server.create_initialization_options())

    try:
        asyncio.run(main())
    finally:
        client.close()
    return 0
