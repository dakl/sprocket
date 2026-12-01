const test = require("node:test");
const assert = require("node:assert/strict");
const { editsFor } = require("../edits.js");
const { must } = require("./support.js");

/**
 * The feature the edit at `index` inserts or updates.
 * @param {ReturnType<typeof editsFor>} edits
 * @param {number} [index]
 * @returns {Feature}
 */
function featureOf(edits, index = 0) {
  const edit = must(edits.at(index));
  return edit.op === "insert" || edit.op === "update"
    ? edit.feature
    : assert.fail(`expected an insert or an update, got a ${edit.op}`);
}

const DOES_NOT_START_WITH = /does not start with a digit/;
const ENTITIES_OR_POLYGON = /entities or polygon/;
const LETTERS_DIGITS = /letters, digits/;
const NEEDS_NAME_COLOR_OR = /needs name, color, material or group/;
const NO_PART = /no part/;
const NO_PART_YET = /no part yet/;
const NO_SKETCH = /no sketch/;
const NUMBER_OR_AN_EXPRESSION = /number or an expression/;
const POINT = /point/;
const PROFILE_OR_PROFILES = /profile or profiles/;
const TYPE = /type/;
const UNKNOWN_SKETCH_ID = /unknown sketch id 'e1'/;
const UNKNOWN_SKETCH_ID_2 = /unknown sketch id/;
const UNKNOWN_VIEWER_COMMAND = /unknown viewer command/;
const MUST_NOT_BE_EMPTY = /must not be empty/;
const ALREADY_EXISTS = /already exists/;
const NEEDS_THE_IDS = /needs the ids/;

const sketch = { id: "s1", type: "sketch", plane: "XY", rect: { width: 40, height: 30 } };
const extrude = { id: "e1", type: "extrude", profile: "s1", distance: 10 };
const box = { features: [sketch, extrude], rollbackIndex: 2 };
const topFace = { type: "extrude_face", point: [0, 0, 10], normal: [0, 0, 1], distance: 5 };

test("extrude_face appends a feature based on the newest one, with a fresh id", () => {
  const edits = editsFor(box, topFace);
  assert.equal(must(edits[0]).op, "insert");
  const insert = featureOf(edits);
  assert.equal(insert.id, "f3");
  assert.equal(insert.base, "e1");
  assert.deepEqual(insert.face, {
    from: "part",
    select: [{ op: "faces" }, { op: "nearest_to", point: [0, 0, 10], normal: [0, 0, 1] }],
  });
});

test("building after a rollback deletes the tail from the end, then inserts", () => {
  const edits = editsFor(
    { ...box, rollbackIndex: 1 },
    {
      type: "add_sketch",
      plane: "XY",
      polygon: [
        [0, 0],
        [5, 0],
        [5, 5],
      ],
    },
  );
  assert.deepEqual(edits.slice(0, 1), [{ op: "delete", id: "e1" }]);
  assert.equal(featureOf(edits, 1).id, "f2");
});

test("an id already in use is skipped", () => {
  const crowded = { features: [sketch, { ...extrude, id: "f2" }], rollbackIndex: 2 };
  assert.equal(featureOf(editsFor(crowded, topFace)).id, "f3");
  const taken = { features: [sketch, { ...extrude, id: "f3" }], rollbackIndex: 2 };
  assert.equal(featureOf(editsFor(taken, topFace)).id, "f4");
});

test("extrude_sketch fuses into the newest solid, skipping sketches", () => {
  const withSecondSketch = {
    features: [sketch, extrude, { id: "s2", type: "sketch", plane: "XY", polygon: [] }],
    rollbackIndex: 3,
  };
  const insert = featureOf(
    editsFor(withSecondSketch, {
      type: "extrude_sketch",
      profile: "s2",
      distance: 4,
    }),
  );
  assert.equal(insert.base, "e1");
});

test("the first extrude has no base", () => {
  const insert = featureOf(
    editsFor(
      { features: [sketch], rollbackIndex: 1 },
      { type: "extrude_sketch", profile: "s1", distance: 4 },
    ),
  );
  assert.equal("base" in insert, false);
});

test("extrude_sketch refuses a sketch that is not there", () => {
  assert.throws(
    () => editsFor(box, { type: "extrude_sketch", profile: "nope", distance: 4 }),
    UNKNOWN_SKETCH_ID_2,
  );
});

test("extrude_face refuses an empty document", () => {
  assert.throws(() => editsFor({ features: [], rollbackIndex: 0 }, topFace), NO_PART);
});

test("dragging a corner turns a rect sketch into a polygon and leaves the input alone", () => {
  const update = featureOf(
    editsFor(box, {
      type: "update_sketch",
      id: "s1",
      polygon: [
        [0, 0],
        [1, 0],
        [1, 1],
      ],
    }),
  );
  assert.equal("rect" in update, false);
  assert.deepEqual(update.polygon, [
    [0, 0],
    [1, 0],
    [1, 1],
  ]);
  assert.ok(sketch.rect, "the state's own feature is not mutated");
});

test("update_sketch refuses a feature that is not a sketch", () => {
  assert.throws(() => editsFor(box, { type: "update_sketch", id: "e1", polygon: [] }), NO_SKETCH);
});

test("set_body passes a group, and null takes the body out of it", () => {
  assert.deepEqual(editsFor(box, { type: "set_body", id: "f2", group: "Shell" }), [
    { op: "set_body", id: "f2", group: "Shell" },
  ]);
  assert.deepEqual(editsFor(box, { type: "set_body", id: "f2", group: null }), [
    { op: "set_body", id: "f2", group: null },
  ]);
});

const tree = [
  { id: "f2", group: "Arm" },
  { id: "f4", group: "Arm/Upper" },
  { id: "f6", group: "Armour" },
  { id: "f8", group: null },
];

test("rename_group renames a group and its subgroups, saved ones too, as one batch", () => {
  assert.deepEqual(
    editsFor(box, {
      type: "rename_group",
      from: "Arm",
      to: " Leg ",
      bodies: tree,
      groups: ["Arm/Empty", "Other"],
    }),
    [
      { op: "set_body", id: "f2", group: "Leg" },
      { op: "set_body", id: "f4", group: "Leg/Upper" },
      { op: "set_groups", groups: ["Leg/Empty", "Other"] },
    ],
  );
  // An empty saved group renames with set_groups alone.
  assert.deepEqual(
    editsFor(box, {
      type: "rename_group",
      from: "Other",
      to: "Spare",
      bodies: tree,
      groups: ["Other"],
    }),
    [{ op: "set_groups", groups: ["Spare"] }],
  );
  assert.throws(
    () =>
      editsFor(box, { type: "rename_group", from: "Arm", to: "Leg/ ", bodies: tree, groups: [] }),
    MUST_NOT_BE_EMPTY,
  );
});

test("new_group saves the group and moves the chosen bodies into it", () => {
  assert.deepEqual(
    editsFor(box, { type: "new_group", path: "Arm / Lower", ids: ["f8"], groups: ["Other"] }),
    [
      { op: "set_groups", groups: ["Other", "Arm/Lower"] },
      { op: "set_body", id: "f8", group: "Arm/Lower" },
    ],
  );
  assert.deepEqual(editsFor(box, { type: "new_group", path: "Empty", groups: [] }), [
    { op: "set_groups", groups: ["Empty"] },
  ]);
  assert.throws(
    () => editsFor(box, { type: "new_group", path: "Other", groups: ["Other"] }),
    ALREADY_EXISTS,
  );
});

test("delete_group moves its bodies up a level and keeps the group above", () => {
  assert.deepEqual(
    editsFor(box, { type: "delete_group", path: "Arm/Upper", bodies: tree, groups: ["Arm/Upper"] }),
    [
      { op: "set_body", id: "f4", group: "Arm" },
      { op: "set_groups", groups: ["Arm"] },
    ],
  );
  assert.deepEqual(
    editsFor(box, { type: "delete_group", path: "Arm", bodies: tree, groups: ["Arm/Upper"] }),
    [
      { op: "set_body", id: "f2", group: null },
      { op: "set_body", id: "f4", group: null },
      { op: "set_groups", groups: [] },
    ],
  );
});

test("move_to_group moves bodies into a group, or out of one with null, as one batch", () => {
  assert.deepEqual(editsFor(box, { type: "move_to_group", ids: ["f2", "f4"], group: " Plate " }), [
    { op: "set_body", id: "f2", group: "Plate" },
    { op: "set_body", id: "f4", group: "Plate" },
  ]);
  assert.deepEqual(editsFor(box, { type: "move_to_group", ids: ["f2"], group: null }), [
    { op: "set_body", id: "f2", group: null },
  ]);
  assert.throws(
    () => editsFor(box, { type: "move_to_group", ids: ["f2"], group: "" }),
    MUST_NOT_BE_EMPTY,
  );
  assert.throws(() => editsFor(box, { type: "move_to_group", ids: [], group: "A" }), NEEDS_THE_IDS);
});

test("set_body passes only the fields given", () => {
  assert.deepEqual(editsFor(box, { type: "set_body", id: "f2", color: "#ff0000" }), [
    { op: "set_body", id: "f2", color: "#ff0000" },
  ]);
  // Visibility is view state, so it never becomes an edit.
  assert.deepEqual(
    editsFor(box, { type: "set_body", id: "f2", color: "#ff0000", visible: false }),
    [{ op: "set_body", id: "f2", color: "#ff0000" }],
  );
  assert.throws(() => editsFor(box, { type: "set_body", id: "f2" }), NEEDS_NAME_COLOR_OR);
  assert.deepEqual(editsFor(box, { type: "set_body", id: "f2", material: "bare_metal" }), [
    { op: "set_body", id: "f2", material: "bare_metal" },
  ]);
});

test("set_rollback clamps to the feature count", () => {
  assert.deepEqual(editsFor(box, { type: "set_rollback", index: 99 }), [
    { op: "set_rollback", index: 2 },
  ]);
  assert.deepEqual(editsFor(box, { type: "set_rollback", index: -3 }), [
    { op: "set_rollback", index: 0 },
  ]);
});

test("new_document deletes every feature newest first, then rolls back to zero", () => {
  assert.deepEqual(editsFor(box, { type: "new_document" }), [
    { op: "delete", id: "e1" },
    { op: "delete", id: "s1" },
    { op: "set_rollback", index: 0 },
  ]);
});

test("an unknown gesture is an error, not a silent no-op", () => {
  assert.throws(() => editsFor(box, { type: "bogus" }), UNKNOWN_VIEWER_COMMAND);
});

const drawn = [{ id: "e1", kind: "line", p0: [0, 0], p1: [1, 0] }];

test("add_sketch takes entities and constraints as well as a polygon", () => {
  const insert = featureOf(
    editsFor(
      { features: [], rollbackIndex: 0 },
      {
        type: "add_sketch",
        plane: "XY",
        entities: drawn,
        constraints: [{ kind: "horizontal", e: "e1" }],
      },
    ),
  );
  assert.deepEqual(insert, {
    id: "f1",
    type: "sketch",
    plane: "XY",
    entities: drawn,
    constraints: [{ kind: "horizontal", e: "e1" }],
  });
  assert.throws(() => editsFor(box, { type: "add_sketch", plane: "XY" }), ENTITIES_OR_POLYGON);
});

test("extrude_sketch with profiles keeps the region names and checks every sketch exists", () => {
  const profiles = [{ sketch: "s1", bounded_by: ["e1", "e2"], inside: [1, 1] }];
  const insert = featureOf(editsFor(box, { type: "extrude_sketch", profiles, distance: 3 }));
  assert.deepEqual(insert.profiles, profiles);
  assert.equal("profile" in insert, false);
  assert.equal(insert.base, "e1");
  assert.throws(
    () =>
      editsFor(box, {
        type: "extrude_sketch",
        profiles: [{ sketch: "e1", bounded_by: [] }],
        distance: 3,
      }),
    UNKNOWN_SKETCH_ID,
  );
  assert.throws(() => editsFor(box, { type: "extrude_sketch", distance: 3 }), PROFILE_OR_PROFILES);
});

test("update_sketch_entities redraws a sketch and drops its old single shape", () => {
  const update = featureOf(
    editsFor(box, { type: "update_sketch_entities", id: "s1", entities: drawn }),
  );
  assert.equal("rect" in update, false);
  assert.deepEqual(update.entities, drawn);
  assert.deepEqual(update.constraints, []);
  assert.equal(update.plane, "XY");
  assert.throws(
    () => editsFor(box, { type: "update_sketch_entities", id: "e1", entities: drawn }),
    NO_SKETCH,
  );
});

test("extrude_face uses the selector the engine made from the pick, when there is one", () => {
  const face = {
    from: "part",
    select: [{ op: "faces" }, { op: "at_end", axis: "Z", end: "max" }],
    expected_count: 1,
  };
  const edits = editsFor(box, { type: "extrude_face", face, distance: 5 });
  assert.deepEqual(featureOf(edits, -1).face, face);
});

test("extrude_face without a selector still needs the point and normal", () => {
  assert.throws(() => editsFor(box, { type: "extrude_face", distance: 5 }), POINT);
});

test("add_feature inserts a tool panel's feature with a fresh id", () => {
  const fillet = { type: "fillet", base: "e1", radius: 2, edges: { select: [{ op: "edges" }] } };
  const [insert] = editsFor(box, { type: "add_feature", feature: fillet });
  assert.deepEqual(insert, { op: "insert", feature: { ...fillet, id: "f3" } });
  const rolledBack = editsFor(
    { ...box, rollbackIndex: 1 },
    { type: "add_feature", feature: fillet },
  );
  assert.deepEqual(rolledBack[0], { op: "delete", id: "e1" });
  assert.throws(
    () =>
      editsFor({ features: [sketch], rollbackIndex: 0 }, { type: "add_feature", feature: fillet }),
    NO_PART,
  );
  assert.throws(() => editsFor(box, { type: "add_feature", feature: {} }), TYPE);
});

test("set_parameter takes a number, a typed number, or an expression with or without its =", () => {
  const one = (value) => editsFor(box, { type: "set_parameter", name: "width", value })[0];
  const stored = (value) => {
    const edit = must(one(value));
    return edit.op === "set_parameter" ? edit.value : assert.fail(`got a ${edit.op}`);
  };
  assert.deepEqual(one(12.5), { op: "set_parameter", name: "width", value: 12.5 });
  assert.equal(stored(" 40 "), 40);
  assert.equal(stored("1e2"), 100);
  assert.equal(stored("depth * 2"), "=depth * 2");
  assert.equal(stored("=depth*2"), "=depth*2");
  assert.deepEqual(editsFor(box, { type: "set_parameter", name: "width", value: null })[0], {
    op: "set_parameter",
    name: "width",
    value: null,
  });
});

test("set_parameter refuses an empty value and a name that is not an identifier", () => {
  assert.throws(
    () => editsFor(box, { type: "set_parameter", name: "width", value: "  " }),
    NUMBER_OR_AN_EXPRESSION,
  );
  assert.throws(
    () => editsFor(box, { type: "set_parameter", name: "2wide", value: 3 }),
    DOES_NOT_START_WITH,
  );
  assert.throws(
    () => editsFor(box, { type: "set_parameter", name: "my width", value: 3 }),
    LETTERS_DIGITS,
  );
});

test("a construct feature can be the first feature, and a later extrude does not build on it", () => {
  const plane = { type: "plane", plane: "XY", offset: 5 };
  const insert = featureOf(
    editsFor({ features: [], rollbackIndex: 0 }, { type: "add_feature", feature: plane }),
  );
  assert.equal(insert.id, "f1");
  assert.throws(
    () =>
      editsFor(
        { features: [], rollbackIndex: 0 },
        { type: "add_feature", feature: { type: "fillet" } },
      ),
    NO_PART_YET,
  );
  const features = [
    {
      id: "f1",
      type: "sketch",
      plane: "XY",
      polygon: [
        [0, 0],
        [1, 0],
        [1, 1],
      ],
    },
    { id: "f2", type: "extrude", profile: "f1", distance: 1 },
    { id: "f3", type: "plane", plane: "XY" },
    {
      id: "f4",
      type: "sketch",
      plane: { construct: "f3" },
      polygon: [
        [0, 0],
        [1, 0],
        [1, 1],
      ],
    },
  ];
  const edits = editsFor(
    { features, rollbackIndex: 4 },
    { type: "extrude_sketch", profile: "f4", distance: 2 },
  );
  assert.equal(featureOf(edits).base, "f2");
});

test("a primitive can be the first feature, and a fillet cannot", () => {
  const empty = { features: [], rollbackIndex: 0 };
  const insert = featureOf(
    editsFor(empty, {
      type: "add_feature",
      feature: { type: "primitive", shape: "sphere", radius: 2 },
    }),
  );
  assert.equal(insert.id, "f1");
  assert.throws(
    () => editsFor(empty, { type: "add_feature", feature: { type: "fillet", radius: 1 } }),
    NO_PART_YET,
  );
});
