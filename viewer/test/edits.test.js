const test = require("node:test");
const assert = require("node:assert/strict");
const { editsFor } = require("../edits.js");

const sketch = { id: "s1", type: "sketch", plane: "XY", rect: { width: 40, height: 30 } };
const extrude = { id: "e1", type: "extrude", profile: "s1", distance: 10 };
const box = { features: [sketch, extrude], rollbackIndex: 2 };
const topFace = { type: "extrude_face", point: [0, 0, 10], normal: [0, 0, 1], distance: 5 };

test("extrude_face appends a feature based on the newest one, with a fresh id", () => {
  const [insert] = editsFor(box, topFace);
  assert.equal(insert.op, "insert");
  assert.equal(insert.feature.id, "f3");
  assert.equal(insert.feature.base, "e1");
  assert.deepEqual(insert.feature.face.select[1], {
    op: "nearest_to",
    point: [0, 0, 10],
    normal: [0, 0, 1],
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
  assert.equal(edits[1].feature.id, "f2");
});

test("an id already in use is skipped", () => {
  const crowded = { features: [sketch, { ...extrude, id: "f2" }], rollbackIndex: 2 };
  assert.equal(editsFor(crowded, topFace)[0].feature.id, "f3");
  const taken = { features: [sketch, { ...extrude, id: "f3" }], rollbackIndex: 2 };
  assert.equal(editsFor(taken, topFace)[0].feature.id, "f4");
});

test("extrude_sketch fuses into the newest solid, skipping sketches", () => {
  const withSecondSketch = {
    features: [sketch, extrude, { id: "s2", type: "sketch", plane: "XY", polygon: [] }],
    rollbackIndex: 3,
  };
  const [insert] = editsFor(withSecondSketch, {
    type: "extrude_sketch",
    profile: "s2",
    distance: 4,
  });
  assert.equal(insert.feature.base, "e1");
});

test("the first extrude has no base", () => {
  const [insert] = editsFor(
    { features: [sketch], rollbackIndex: 1 },
    { type: "extrude_sketch", profile: "s1", distance: 4 },
  );
  assert.equal("base" in insert.feature, false);
});

test("extrude_sketch refuses a sketch that is not there", () => {
  assert.throws(
    () => editsFor(box, { type: "extrude_sketch", profile: "nope", distance: 4 }),
    /unknown sketch id/,
  );
});

test("extrude_face refuses an empty document", () => {
  assert.throws(() => editsFor({ features: [], rollbackIndex: 0 }, topFace), /no part/);
});

test("dragging a corner turns a rect sketch into a polygon and leaves the input alone", () => {
  const [update] = editsFor(box, {
    type: "update_sketch",
    id: "s1",
    polygon: [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
  });
  assert.equal("rect" in update.feature, false);
  assert.deepEqual(update.feature.polygon, [
    [0, 0],
    [1, 0],
    [1, 1],
  ]);
  assert.ok(sketch.rect, "the state's own feature is not mutated");
});

test("update_sketch refuses a feature that is not a sketch", () => {
  assert.throws(() => editsFor(box, { type: "update_sketch", id: "e1", polygon: [] }), /no sketch/);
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
    editsFor(box, { type: "rename_group", from: "Arm", to: " Leg ", bodies: tree, groups: ["Arm/Empty", "Other"] }),
    [
      { op: "set_body", id: "f2", group: "Leg" },
      { op: "set_body", id: "f4", group: "Leg/Upper" },
      { op: "set_groups", groups: ["Leg/Empty", "Other"] },
    ],
  );
  // An empty saved group renames with set_groups alone.
  assert.deepEqual(editsFor(box, { type: "rename_group", from: "Other", to: "Spare", bodies: tree, groups: ["Other"] }), [
    { op: "set_groups", groups: ["Spare"] },
  ]);
  assert.throws(
    () => editsFor(box, { type: "rename_group", from: "Arm", to: "Leg/ ", bodies: tree, groups: [] }),
    /must not be empty/,
  );
});

test("new_group saves the group and moves the chosen bodies into it", () => {
  assert.deepEqual(editsFor(box, { type: "new_group", path: "Arm / Lower", ids: ["f8"], groups: ["Other"] }), [
    { op: "set_groups", groups: ["Other", "Arm/Lower"] },
    { op: "set_body", id: "f8", group: "Arm/Lower" },
  ]);
  assert.deepEqual(editsFor(box, { type: "new_group", path: "Empty", groups: [] }), [
    { op: "set_groups", groups: ["Empty"] },
  ]);
  assert.throws(() => editsFor(box, { type: "new_group", path: "Other", groups: ["Other"] }), /already exists/);
});

test("delete_group moves its bodies up a level and keeps the group above", () => {
  assert.deepEqual(editsFor(box, { type: "delete_group", path: "Arm/Upper", bodies: tree, groups: ["Arm/Upper"] }), [
    { op: "set_body", id: "f4", group: "Arm" },
    { op: "set_groups", groups: ["Arm"] },
  ]);
  assert.deepEqual(editsFor(box, { type: "delete_group", path: "Arm", bodies: tree, groups: ["Arm/Upper"] }), [
    { op: "set_body", id: "f2", group: null },
    { op: "set_body", id: "f4", group: null },
    { op: "set_groups", groups: [] },
  ]);
});

test("move_to_group moves bodies into a group, or out of one with null, as one batch", () => {
  assert.deepEqual(editsFor(box, { type: "move_to_group", ids: ["f2", "f4"], group: " Plate " }), [
    { op: "set_body", id: "f2", group: "Plate" },
    { op: "set_body", id: "f4", group: "Plate" },
  ]);
  assert.deepEqual(editsFor(box, { type: "move_to_group", ids: ["f2"], group: null }), [
    { op: "set_body", id: "f2", group: null },
  ]);
  assert.throws(() => editsFor(box, { type: "move_to_group", ids: ["f2"], group: "" }), /must not be empty/);
  assert.throws(() => editsFor(box, { type: "move_to_group", ids: [], group: "A" }), /needs the ids/);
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
  assert.throws(
    () => editsFor(box, { type: "set_body", id: "f2" }),
    /needs name, color, material or group/,
  );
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
  assert.throws(() => editsFor(box, { type: "bogus" }), /unknown viewer command/);
});

const drawn = [{ id: "e1", kind: "line", p0: [0, 0], p1: [1, 0] }];

test("add_sketch takes entities and constraints as well as a polygon", () => {
  const [insert] = editsFor(
    { features: [], rollbackIndex: 0 },
    {
      type: "add_sketch",
      plane: "XY",
      entities: drawn,
      constraints: [{ kind: "horizontal", e: "e1" }],
    },
  );
  assert.deepEqual(insert.feature, {
    id: "f1",
    type: "sketch",
    plane: "XY",
    entities: drawn,
    constraints: [{ kind: "horizontal", e: "e1" }],
  });
  assert.throws(() => editsFor(box, { type: "add_sketch", plane: "XY" }), /entities or polygon/);
});

test("extrude_sketch with profiles keeps the region names and checks every sketch exists", () => {
  const profiles = [{ sketch: "s1", bounded_by: ["e1", "e2"], inside: [1, 1] }];
  const [insert] = editsFor(box, { type: "extrude_sketch", profiles, distance: 3 });
  assert.deepEqual(insert.feature.profiles, profiles);
  assert.equal("profile" in insert.feature, false);
  assert.equal(insert.feature.base, "e1");
  assert.throws(
    () =>
      editsFor(box, {
        type: "extrude_sketch",
        profiles: [{ sketch: "e1", bounded_by: [] }],
        distance: 3,
      }),
    /unknown sketch id 'e1'/,
  );
  assert.throws(
    () => editsFor(box, { type: "extrude_sketch", distance: 3 }),
    /profile or profiles/,
  );
});

test("update_sketch_entities redraws a sketch and drops its old single shape", () => {
  const [update] = editsFor(box, { type: "update_sketch_entities", id: "s1", entities: drawn });
  assert.equal("rect" in update.feature, false);
  assert.deepEqual(update.feature.entities, drawn);
  assert.deepEqual(update.feature.constraints, []);
  assert.equal(update.feature.plane, "XY");
  assert.throws(
    () => editsFor(box, { type: "update_sketch_entities", id: "e1", entities: drawn }),
    /no sketch/,
  );
});

test("extrude_face uses the selector the engine made from the pick, when there is one", () => {
  const face = {
    from: "part",
    select: [{ op: "faces" }, { op: "at_end", axis: "Z", end: "max" }],
    expected_count: 1,
  };
  const edits = editsFor(box, { type: "extrude_face", face, distance: 5 });
  assert.deepEqual(edits.at(-1).feature.face, face);
});

test("extrude_face without a selector still needs the point and normal", () => {
  assert.throws(() => editsFor(box, { type: "extrude_face", distance: 5 }), /point/);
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
    /no part/,
  );
  assert.throws(() => editsFor(box, { type: "add_feature", feature: {} }), /type/);
});

test("set_parameter takes a number, a typed number, or an expression with or without its =", () => {
  const one = (value) => editsFor(box, { type: "set_parameter", name: "width", value })[0];
  assert.deepEqual(one(12.5), { op: "set_parameter", name: "width", value: 12.5 });
  assert.equal(one(" 40 ").value, 40);
  assert.equal(one("1e2").value, 100);
  assert.equal(one("depth * 2").value, "=depth * 2");
  assert.equal(one("=depth*2").value, "=depth*2");
  assert.deepEqual(editsFor(box, { type: "set_parameter", name: "width", value: null })[0], {
    op: "set_parameter",
    name: "width",
    value: null,
  });
});

test("set_parameter refuses an empty value and a name that is not an identifier", () => {
  assert.throws(
    () => editsFor(box, { type: "set_parameter", name: "width", value: "  " }),
    /number or an expression/,
  );
  assert.throws(
    () => editsFor(box, { type: "set_parameter", name: "2wide", value: 3 }),
    /does not start with a digit/,
  );
  assert.throws(
    () => editsFor(box, { type: "set_parameter", name: "my width", value: 3 }),
    /letters, digits/,
  );
});

test("a construct feature can be the first feature, and a later extrude does not build on it", () => {
  const { editsFor } = require("../edits.js");
  const plane = { type: "plane", plane: "XY", offset: 5 };
  const [insert] = editsFor(
    { features: [], rollbackIndex: 0 },
    { type: "add_feature", feature: plane },
  );
  assert.equal(insert.feature.id, "f1");
  assert.throws(
    () =>
      editsFor(
        { features: [], rollbackIndex: 0 },
        { type: "add_feature", feature: { type: "fillet" } },
      ),
    /no part yet/,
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
  assert.equal(edits[0].feature.base, "f2");
});

test("a primitive can be the first feature, and a fillet cannot", () => {
  const empty = { features: [], rollback_index: 0 };
  const [insert] = editsFor(empty, {
    type: "add_feature",
    feature: { type: "primitive", shape: "sphere", radius: 2 },
  });
  assert.equal(insert.feature.id, "f1");
  assert.throws(
    () => editsFor(empty, { type: "add_feature", feature: { type: "fillet", radius: 1 } }),
    /no part yet/,
  );
});
