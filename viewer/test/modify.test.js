const test = require("node:test");
const assert = require("node:assert/strict");
const { defaults, featureFor, parseNumber, visible, TOOLS } = require("../modify.js");
const { must } = require("./support.js");

/**
 * The feature a tool builds, which the test expects to have no error.
 * @param {Parameters<typeof featureFor>} args
 * @returns {NewFeature}
 */
function built(...args) {
  const result = featureFor(...args);
  return "type" in result ? result : assert.fail(`expected a feature, got: ${result.error}`);
}

/**
 * The error a tool reports, which the test expects.
 * @param {Parameters<typeof featureFor>} args
 * @returns {string}
 */
function errorOf(...args) {
  const result = featureFor(...args);
  return typeof result.error === "string" ? result.error : assert.fail("expected an error");
}

const edges = { select: [{ op: "edges" }], expected_count: 4 };
const OFFSET_ERROR = /Offset/;
const THREAD_HEAD_ERROR = /larger than the thread/;

test("parseNumber reads plain numbers and a trailing mm", () => {
  assert.equal(parseNumber("2.5 mm"), 2.5);
  assert.equal(parseNumber(" 3 "), 3);
  assert.ok(Number.isNaN(parseNumber("")));
  assert.ok(Number.isNaN(parseNumber("two")));
});

test("fillet and chamfer take their one number and the selector", () => {
  assert.deepEqual(featureFor("fillet", { radius: "2" }, { base: "f2", edges }), {
    type: "fillet",
    base: "f2",
    edges,
    radius: 2,
  });
  assert.deepEqual(featureFor("chamfer", { length: "1.5" }, { base: "f2", edges }), {
    type: "chamfer",
    base: "f2",
    edges,
    length: 1.5,
  });
});

test("a number that is not above zero is refused with the field's name", () => {
  assert.match(errorOf("fillet", { radius: "0" }, { base: "f2", edges }), RADIUS);
  assert.match(errorOf("chamfer", { length: "abc" }, { base: "f2", edges }), DISTANCE);
});

test("shell opens the picked face unless told to stay closed", () => {
  const open = { select: [{ op: "faces" }] };
  const values = { ...defaults("shell"), thickness: "2" };
  assert.deepEqual(featureFor("shell", values, { base: "f2", open }), {
    type: "shell",
    base: "f2",
    thickness: 2,
    open,
  });
  assert.equal(
    "open" in featureFor("shell", { ...values, closed: true }, { base: "f2", open }),
    false,
  );
  assert.equal("open" in featureFor("shell", values, { base: "f2" }), false);
  assert.equal(built("shell", { ...values, outward: true }, { base: "f2" }).outward, true);
});

test("a hole drills against the face normal, and the head fields follow the kind", () => {
  const target = { base: "f2", point: [1, 2, 10], normal: [0, 0, 1] };
  const simple = featureFor("hole", { ...defaults("hole"), diameter: "4", depth: "6" }, target);
  assert.deepEqual(simple, {
    type: "hole",
    base: "f2",
    points: [[1, 2, 10]],
    direction: [0, 0, -1],
    kind: "simple",
    diameter: 4,
    depth: 6,
  });
  const through = built("hole", { ...defaults("hole"), through: true }, target);
  assert.equal(through.through, true);
  assert.equal("depth" in through, false);
  const bore = built("hole", { ...defaults("hole"), kind: "counterbore" }, target);
  assert.equal(bore.head_diameter, 8);
  assert.equal(bore.head_depth, 3);
  assert.equal("head_angle" in bore, false);
  const sink = built("hole", { ...defaults("hole"), kind: "countersink" }, target);
  assert.equal(sink.head_angle, 90);
  assert.equal("head_depth" in sink, false);
  assert.match(
    errorOf("hole", { ...defaults("hole"), kind: "countersink", head_diameter: "3" }, target),
    LARGER,
  );
});

test("fields show only for the kind and depth they belong to", () => {
  const field = (name) => must(TOOLS.hole.fields.find((item) => item.name === name));
  assert.equal(visible(field("head_depth"), { kind: "simple" }), false);
  assert.equal(visible(field("head_depth"), { kind: "counterbore" }), true);
  assert.equal(visible(field("depth"), { through: true }), false);
});

test("revolve sweeps the sketch about an axis, a full turn by default", () => {
  assert.deepEqual(featureFor("revolve", { axis: "Y", angle: "360" }, { profile: "f1" }), {
    type: "revolve",
    profile: "f1",
    axis: "Y",
  });
  assert.equal(built("revolve", { axis: "X", angle: "90" }, { profile: "f1" }).angle, 90);
  assert.match(errorOf("revolve", { axis: "X", angle: "400" }, { profile: "f1" }), OVER_360);
});

test("starting values scale with the part and fall back to fixed ones", () => {
  const { nice } = require("../modify.js");
  const box = [40, 30, 10];
  assert.equal(defaults("fillet", { box }).radius, 0.5);
  assert.equal(defaults("chamfer", { box }).length, 0.5);
  assert.equal(defaults("shell", { box }).thickness, 0.8);
  assert.equal(defaults("fillet", { box: [400, 300, 200] }).radius, 10);
  assert.equal(defaults("fillet").radius, 1);
  assert.equal(defaults("shell").thickness, 2);
  const hole = defaults("hole", { box, face: [40, 30] });
  assert.deepEqual(
    [hole.diameter, hole.depth, hole.head_diameter, hole.head_depth],
    [4.5, 5.5, 9, 3.5],
  );
  assert.ok(Number(hole.head_diameter) > Number(hole.diameter));
  assert.equal(defaults("hole").diameter, 4);
  // A flat plate keeps a usable radius; a zero side does not collapse it.
  assert.equal(defaults("fillet", { box: [40, 30, 0] }).radius, 1.5);
  assert.equal(nice(0.04, 1), 0.1);
  assert.equal(nice(Number.NaN, 7), 7);
});

const choices = (names) =>
  Object.fromEntries(Object.entries(names).map(([field, map]) => [field, map]));

test("a construct plane starts from the chosen plane and moves by a signed offset", () => {
  const target = { choices: choices({ plane: { XY: "XY", c1: { construct: "f3" } } }) };
  assert.deepEqual(featureFor("plane", { plane: "XY", offset: "12" }, target), {
    type: "plane",
    plane: "XY",
    offset: 12,
  });
  assert.deepEqual(featureFor("plane", { plane: "c1", offset: "-2.5" }, target), {
    type: "plane",
    plane: { construct: "f3" },
    offset: -2.5,
  });
  assert.match(errorOf("plane", { plane: "XY", offset: "0" }, target), NOT_ZERO);
  assert.match(errorOf("plane", { plane: "nope", offset: "1" }, target), PICK_THE_PLANE);
});

test("an axis needs a pick, and a point takes its numbers", () => {
  assert.match(errorOf("axis", {}, {}), PICK);
  const axis = { base: "f2", face: { select: [{ op: "faces" }] } };
  assert.deepEqual(featureFor("axis", {}, { axis }), { type: "axis", axis });
  assert.deepEqual(featureFor("point", { x: "1", y: "-2.00004", z: "0" }, {}), {
    type: "point",
    at: [1, -2, 0],
  });
  assert.match(errorOf("point", { x: "a", y: "0", z: "0" }, {}), MUST_BE_NUMBER);
  assert.deepEqual(defaults("point", { at: [3, 4, 5] }), { x: 3, y: 4, z: 5 });
});

test("mirror joins its own body by default and cuts from another one when asked", () => {
  const target = { tool: "f4", choices: { plane: { YZ: "YZ", wall: { construct: "f7" } } } };
  assert.deepEqual(featureFor("mirror", { plane: "YZ", into: "same", mode: "cut" }, target), {
    type: "mirror",
    tool: "f4",
    base: "f4",
    plane: "YZ",
  });
  assert.deepEqual(featureFor("mirror", { plane: "wall", into: "f2", mode: "cut" }, target), {
    type: "mirror",
    tool: "f4",
    base: "f2",
    plane: { construct: "f7" },
    mode: "cut",
  });
  assert.deepEqual(
    built("mirror", { plane: "wall", into: "f2", mode: "join" }, target).mode,
    undefined,
  );
});

test("linear and circular patterns carry their direction or axis, count and spacing", () => {
  const target = {
    tool: "f4",
    choices: {
      direction: { X: "X", edge: { base: "f2", edge: { select: [{ op: "edges" }] } } },
      axis: { Z: "Z" },
    },
  };
  assert.deepEqual(
    featureFor("linear", { direction: "X", count: "4", spacing: "-8", into: "same" }, target),
    {
      type: "pattern",
      tool: "f4",
      base: "f4",
      linear: { direction: "X", count: 4, spacing: -8 },
    },
  );
  assert.match(
    errorOf("linear", { direction: "X", count: "1", spacing: "8", into: "same" }, target),
    WHOLE_NUMBER_AT_LEAST,
  );
  assert.match(
    errorOf("linear", { direction: "X", count: "2.5", spacing: "8", into: "same" }, target),
    WHOLE_NUMBER,
  );
  assert.match(
    errorOf("linear", { direction: "X", count: "3", spacing: "0", into: "same" }, target),
    NOT_ZERO,
  );
  assert.deepEqual(
    featureFor(
      "circular",
      { axis: "Z", count: "6", angle: "360", into: "f2", mode: "cut" },
      target,
    ),
    {
      type: "pattern",
      tool: "f4",
      base: "f2",
      circular: { axis: "Z", count: 6 },
      mode: "cut",
    },
  );
  assert.deepEqual(
    built("circular", { axis: "Z", count: "3", angle: "90", into: "same" }, target).circular,
    { axis: "Z", count: 3, angle: 90 },
  );
  assert.match(
    errorOf("circular", { axis: "Z", count: "3", angle: "400", into: "same" }, target),
    AT_MOST,
  );
});

test("combine maps its mode to a boolean and refuses one body twice", () => {
  assert.deepEqual(featureFor("combine", { target: "f2", tool: "f4", mode: "join" }, {}), {
    type: "boolean",
    operation: "union",
    base: "f2",
    tool: "f4",
  });
  assert.equal(
    built("combine", { target: "f2", tool: "f4", mode: "cut" }, {}).operation,
    "subtract",
  );
  assert.equal(
    built("combine", { target: "f2", tool: "f4", mode: "intersect" }, {}).operation,
    "intersect",
  );
  assert.match(
    errorOf("combine", { target: "f2", tool: "f2", mode: "join" }, {}),
    DIFFERENT_BODIES,
  );
});

test("a dynamic choice starts on the first one offered", () => {
  const options = {
    plane: [
      { value: "XY", label: "XY" },
      { value: "YZ", label: "YZ" },
    ],
    into: [
      { value: "same", label: "This body" },
      { value: "f2", label: "Body" },
    ],
  };
  const values = defaults("mirror", { options });
  assert.equal(values.plane, "XY");
  assert.equal(values.into, "same");
});

const { threadSize } = require("../modify.js");

const BETWEEN_45 = /-45 and 45/;
const ANOTHER_SKETCH = /another sketch/;
const AT_MOST = /at most 360/;
const DIFFERENT_BODIES = /different bodies/;
const DIFFERENT_SKETCH = /different sketch/;
const DISTANCE = /Distance/;
const DISTANCE_OR_AN_ANGLE = /distance or an angle/;
const LARGER = /larger/;
const MUST_BE_NUMBER = /X must be a number/;
const NOT_ZERO = /not 0/;
const OR_MORE = /0 or more/;
const OVER_360 = /360/;
const PICK = /Pick/;
const PICK_THE_PLANE = /Pick the plane/;
const RADIUS = /Radius/;
const SMALLER_THAN_THE_RING = /smaller than the ring/;
const WHOLE_NUMBER = /whole number/;
const WHOLE_NUMBER_AT_LEAST = /whole number, at least 2/;
const WIDTH = /Width/;

test("draft keeps its angle under 45 degrees either way and names the neutral plane", () => {
  const faces = { select: [{ op: "faces" }] };
  const target = { base: "f2", faces, choices: { neutral: { XY: "XY" } } };
  assert.deepEqual(featureFor("draft", { neutral: "XY", angle: "-3" }, target), {
    type: "draft",
    base: "f2",
    faces,
    neutral: "XY",
    angle: -3,
  });
  assert.match(errorOf("draft", { neutral: "XY", angle: "45" }, target), BETWEEN_45);
  assert.match(errorOf("draft", { neutral: "XY", angle: "0" }, target), NOT_ZERO);
});

test("split leaves out keep when it keeps both pieces", () => {
  const target = { tool: "f2", choices: { plane: { XY: "XY" } } };
  assert.deepEqual(featureFor("split", { plane: "XY", keep: "both" }, target), {
    type: "split",
    base: "f2",
    plane: "XY",
  });
  assert.equal(built("split", { plane: "XY", keep: "above" }, target).keep, "above");
});

test("thread size is the first ISO nominal at or above the diameter", () => {
  assert.equal(threadSize(3), "M3");
  assert.equal(threadSize(2.5), "M2.5");
  assert.equal(threadSize(2.6), "M3"); // an M3 tap-drill hole
  assert.equal(threadSize(30), "M30");
  assert.equal(threadSize(40), "M36");
  assert.equal(threadSize(Number.NaN), "M3");
  assert.equal(defaults("thread", { diameter: 5.9 }).designation, "M6");
});

test("a thread is full length and right hand unless the panel says otherwise", () => {
  const target = { base: "f4", face: { select: [] } };
  const values = defaults("thread", { diameter: 6 });
  assert.deepEqual(featureFor("thread", values, target), {
    type: "thread",
    base: "f4",
    face: { select: [] },
    designation: "M6",
  });
  const partial = featureFor(
    "thread",
    {
      ...values,
      designation: "M8x1",
      full: false,
      length: "6",
      offset: "2",
      from_end: true,
      hand: "left",
    },
    target,
  );
  assert.deepEqual(partial, {
    type: "thread",
    base: "f4",
    face: { select: [] },
    designation: "M8",
    pitch: 1,
    hand: "left",
    length: 6,
    offset: 2,
    from_end: true,
  });
  assert.match(errorOf("thread", { ...values, full: false, offset: "-1" }, target), OFFSET_ERROR);
});

test("clearance and ends go with a modeled thread only", () => {
  const target = { base: "f4", face: { select: [] } };
  const values = { ...defaults("thread"), clearance: "0.3", ends: "chamfer" };
  const cosmetic = featureFor("thread", values, target);
  assert.equal("clearance" in cosmetic || "ends" in cosmetic, false);
  const field = (name) => TOOLS.thread.fields.find((item) => item.name === name);
  assert.equal(visible(field("clearance"), values), false);
  const modeled = built("thread", { ...values, modeled: true }, target);
  assert.deepEqual([modeled.modeled, modeled.clearance, modeled.ends], [true, 0.3, "chamfer"]);
  assert.equal(visible(field("clearance"), { ...values, modeled: true }), true);
  assert.equal(
    "clearance" in featureFor("thread", { ...values, modeled: true, clearance: "0" }, target),
    false,
  );
});

test("a tapped hole sends a thread instead of a diameter", () => {
  const target = { base: "f2", point: [1, 2, 10], normal: [0, 0, 1] };
  const values = { ...defaults("hole"), tapped: true, tap_size: "M5", depth: "8" };
  const field = (name) => must(TOOLS.hole.fields.find((item) => item.name === name));
  assert.equal(visible(field("diameter"), values), false);
  assert.equal(visible(field("tap_size"), values), true);
  assert.equal(visible(field("tap_size"), defaults("hole")), false);
  const hole = built("hole", values, target);
  assert.equal("diameter" in hole, false);
  assert.deepEqual(hole.thread, { designation: "M5" });
  const modeled = built("hole", { ...values, tap_modeled: true, tap_clearance: "0.2" }, target);
  assert.deepEqual(modeled.thread, { designation: "M5", modeled: true, clearance: 0.2 });
  // The head must clear the M5 thread, not just its tap drill.
  const sink = { ...values, kind: "countersink", head_diameter: "4.5" };
  assert.match(errorOf("hole", sink, target), THREAD_HEAD_ERROR);
  assert.equal(defaults("hole", { box: [40, 30, 10], face: [40, 30] }).tap_size, "M5");
});

test("sweep and loft make a new body or combine with the body named in Into", () => {
  assert.deepEqual(
    featureFor("sweep", { path: "f3", into: "new", mode: "join" }, { profile: "f1" }),
    { type: "sweep", profile: "f1", path: { sketch: "f3" } },
  );
  assert.deepEqual(
    featureFor("sweep", { path: "f3", into: "f2", mode: "cut" }, { profile: "f1" }),
    { type: "sweep", profile: "f1", path: { sketch: "f3" }, base: "f2", mode: "cut" },
  );
  assert.match(errorOf("sweep", { path: "f1", into: "new" }, { profile: "f1" }), ANOTHER_SKETCH);
  assert.deepEqual(
    featureFor(
      "loft",
      { first: "f1", second: "f3", third: "none", ruled: true, into: "f2", mode: "join" },
      {},
    ),
    { type: "loft", sections: ["f1", "f3"], ruled: true, base: "f2" },
  );
  assert.match(
    errorOf("loft", { first: "f1", second: "f1", third: "none", into: "new" }, {}),
    DIFFERENT_SKETCH,
  );
});

test("primitive sends only the sizes its shape reads, and drops defaults", () => {
  const target = { choices: { plane: { XY: "XY", XZ: "XZ" }, into: {} } };
  const values = { ...defaults("primitive", {}), shape: "cylinder", radius: "4", height: "9" };
  assert.deepEqual(featureFor("primitive", values, target), {
    type: "primitive",
    shape: "cylinder",
    radius: 4,
    height: 9,
  });
  const placed = { ...values, plane: "XZ", x: "5", y: "-2", into: "f2", mode: "cut" };
  assert.deepEqual(featureFor("primitive", placed, target), {
    type: "primitive",
    shape: "cylinder",
    plane: "XZ",
    at: [5, -2],
    radius: 4,
    height: 9,
    base: "f2",
    mode: "cut",
  });
  const cone = {
    ...defaults("primitive", {}),
    shape: "cone",
    radius: "5",
    top_radius: "2",
    height: "9",
  };
  assert.equal(built("primitive", cone, target).top_radius, 2);
  assert.equal(built("primitive", { ...cone, top_radius: "0" }, target).top_radius, undefined);
  assert.match(errorOf("primitive", { ...cone, top_radius: "-1" }, target), OR_MORE);
  const torus = {
    ...defaults("primitive", {}),
    shape: "torus",
    major_radius: "3",
    minor_radius: "3",
  };
  assert.match(errorOf("primitive", torus, target), SMALLER_THAN_THE_RING);
  // A box's width is checked; a sphere does not read it.
  assert.match(errorOf("primitive", { ...defaults("primitive", {}), width: "0" }, target), WIDTH);
  assert.equal(
    built("primitive", { ...defaults("primitive", {}), shape: "sphere", width: "0" }, target).shape,
    "sphere",
  );
});

test("move moves the body, or a copy with Copy on, and needs a distance or an angle", () => {
  const target = { tool: "f2", choices: { axis: { Z: "Z", ax: { construct: "ax" } } } };
  const values = defaults("move", {});
  assert.match(errorOf("move", values, target), DISTANCE_OR_AN_ANGLE);
  assert.deepEqual(featureFor("move", { ...values, dz: "5" }, target), {
    type: "move",
    base: "f2",
    translate: [0, 0, 5],
  });
  assert.deepEqual(featureFor("move", { ...values, copy: true, axis: "ax", angle: "90" }, target), {
    type: "move",
    tool: "f2",
    rotate: { axis: { construct: "ax" }, angle: 90 },
  });
});
