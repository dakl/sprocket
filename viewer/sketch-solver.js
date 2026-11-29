// Runs a sketch's constraints through planegcs, FreeCAD's 2D solver.
//
// A sketch here is what the document stores: {entities, constraints}, with each
// entity a line (p0, p1), an arc (c, r, a0, a1) or a circle (c, r), and each
// constraint naming entities or points as "e1" or "e1.p0". This module turns
// that into planegcs primitives, solves, and reads the moved numbers back. It
// holds no state and knows nothing about the DOM or three.js, so
// viewer/test/sketch-solver.test.js runs it under node against the real solver.
//
// The solver itself comes in as `gcs`, one long-lived instance from
// `Planegcs.createSolver()` (see vendor/planegcs.js). It is expensive to make
// and cheap to reuse.
((root) => {
  const TWO_PI = 2 * Math.PI;
  /** @type {Record<EntityKind, PointName[]>} */
  const POINTS = { line: ["p0", "p1"], arc: ["c", "p0", "p1"], circle: ["c"] };
  // planegcs SolveStatus: Success 0, Converged 1, Failed 2, SuccessfulSolutionInvalid 3.
  const SOLVED = [0, 1];
  // The sketch plane's own origin: a point every sketch has and none can move.
  const ORIGIN = "origin";
  // The sketch's own axes through the origin, as lines a point can be put on.
  // `axis_u` runs along the sketch's x direction and `axis_v` along its y.
  /** @type {Record<string, Uv>} */
  const AXES = { axis_u: [1, 0], axis_v: [0, 1] };

  /**
   * @param {string} message
   * @returns {never}
   */
  function fail(message) {
    throw new Error(message);
  }

  /**
   * @param {Sketch} sketch
   * @param {string | undefined} id
   */
  function entityById(sketch, id) {
    const entity = sketch.entities.find((item) => item.id === id);
    if (!entity) {
      fail(`no entity '${id}'`);
    }
    return entity;
  }

  /// The [u, v] of a point reference such as "e1.p0". An arc's p0 and p1 are
  /// derived from its centre, radius and angles.
  /**
   * @param {Sketch} sketch
   * @param {string | undefined} reference
   * @returns {Uv}
   */
  function pointOf(sketch, reference) {
    if (reference === ORIGIN) {
      return [0, 0];
    }
    if (reference === undefined) {
      return fail("a constraint names no point");
    }
    const [id, name] = reference.split(".");
    return namedPoint(entityById(sketch, id), name) ?? fail(`no point '${reference}'`);
  }

  /**
   * The point `name` of `entity`, or null when it has none by that name. An
   * arc's p0 and p1 are derived from its centre, radius and angles.
   * @param {Entity} entity
   * @param {string | undefined} name
   * @returns {Uv | null}
   */
  function namedPoint(entity, name) {
    if (name === "c") {
      return entity.kind === "line" ? null : entity.c;
    }
    if (entity.kind === "line") {
      return name === "p0" || name === "p1" ? entity[name] : null;
    }
    if (entity.kind === "circle") {
      return null;
    }
    const angle = name === "p0" ? entity.a0 : entity.a1;
    return [entity.c[0] + entity.r * Math.cos(angle), entity.c[1] + entity.r * Math.sin(angle)];
  }

  /** @param {Sketch} sketch */
  function primitivesFor(sketch) {
    /** @type {GcsObject[]} */
    const primitives = [];
    /** @type {(id: string, uv: Uv, fixed?: boolean) => number} */
    const point = (id, [x, y], fixed = false) =>
      primitives.push({ id, type: "point", x, y, fixed });

    point(ORIGIN, [0, 0], true);
    for (const [id, along] of Object.entries(AXES)) {
      point(`${id}_end`, along, true);
    }
    // Points before the shapes that use them: planegcs wants lower ids first.
    for (const entity of sketch.entities) {
      for (const name of POINTS[entity.kind]) {
        point(`${entity.id}.${name}`, pointOf(sketch, `${entity.id}.${name}`));
      }
    }
    for (const id of Object.keys(AXES)) {
      primitives.push({ id, type: "line", p1_id: ORIGIN, p2_id: `${id}_end` });
    }
    for (const entity of sketch.entities) {
      primitives.push(...curvePrimitives(entity));
    }
    return primitives;
  }

  /// The planegcs primitives for one entity's curve, after its points.
  /**
   * @param {Entity} entity
   * @returns {GcsObject[]}
   */
  function curvePrimitives(entity) {
    /** @param {PointName} name */
    const at = (name) => `${entity.id}.${name}`;
    if (entity.kind === "line") {
      return [{ id: entity.id, type: "line", p1_id: at("p0"), p2_id: at("p1") }];
    }
    if (entity.kind === "circle") {
      return [{ id: entity.id, type: "circle", c_id: at("c"), radius: entity.r }];
    }
    // planegcs runs an arc counter-clockwise from start to end and wants
    // end_angle above start_angle.
    let end = entity.a1;
    while (end <= entity.a0) {
      end += TWO_PI;
    }
    return [
      {
        id: entity.id,
        type: "arc",
        c_id: at("c"),
        radius: entity.r,
        start_angle: entity.a0,
        end_angle: end,
        start_id: at("p0"),
        end_id: at("p1"),
      },
      { id: `${entity.id}#rules`, type: "arc_rules", a_id: entity.id },
    ];
  }

  /// A curve reference is an entity id. `kinds` maps the pair of kinds a
  /// constraint joins to the planegcs constraint that joins them.
  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   * @param {Record<string, (first: string, second: string) => GcsObject>} table
   */
  function curvePair(sketch, constraint, table) {
    const a = entityById(sketch, constraint.a);
    const b = entityById(sketch, constraint.b);
    const key = [a.kind, b.kind].join("-");
    const flipped = [b.kind, a.kind].join("-");
    const straight = table[key];
    if (straight) {
      return straight(a.id, b.id);
    }
    const swapped = table[flipped];
    if (swapped) {
      return swapped(b.id, a.id);
    }
    return fail(`${constraint.kind} cannot join a ${a.kind} and a ${b.kind}`);
  }

  /** @type {Record<string, (first: string, second: string) => GcsObject>} */
  const TANGENT = {
    "line-circle": (l, c) => ({ type: "tangent_lc", l_id: l, c_id: c }),
    "line-arc": (l, a) => ({ type: "tangent_la", l_id: l, a_id: a }),
    "circle-circle": (c1, c2) => ({ type: "tangent_cc", c1_id: c1, c2_id: c2 }),
    "circle-arc": (c, a) => ({ type: "tangent_ca", c_id: c, a_id: a }),
    "arc-arc": (a1, a2) => ({ type: "tangent_aa", a1_id: a1, a2_id: a2 }),
  };

  /** @type {Record<string, (first: string, second: string) => GcsObject>} */
  const EQUAL = {
    "line-line": (l1, l2) => ({ type: "equal_length", l1_id: l1, l2_id: l2 }),
    "circle-circle": (c1, c2) => ({ type: "equal_radius_cc", c1_id: c1, c2_id: c2 }),
    // planegcs names the circle's field c1_id here and the arc's a2_id.
    "circle-arc": (c, a) => ({ type: "equal_radius_ca", c1_id: c, a2_id: a }),
    "arc-arc": (a1, a2) => ({ type: "equal_radius_aa", a1_id: a1, a2_id: a2 }),
  };

  /**
   * @param {Sketch} sketch
   * @param {string | undefined} id
   * @param {...EntityKind} kinds
   */
  function requireKind(sketch, id, ...kinds) {
    const entity = entityById(sketch, id);
    if (!kinds.includes(entity.kind)) {
      fail(`expected ${kinds.join(" or ")} but ${id} is a ${entity.kind}`);
    }
    return entity;
  }

  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   */
  function bothLines(sketch, constraint) {
    requireKind(sketch, constraint.a, "line");
    requireKind(sketch, constraint.b, "line");
  }

  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   * @returns {GcsObject[]}
   */
  function pointOn(sketch, constraint) {
    if (constraint.b !== undefined && Object.hasOwn(AXES, constraint.b)) {
      return [{ type: "point_on_line_pl", p_id: constraint.a, l_id: constraint.b }];
    }
    const curve = requireKind(sketch, constraint.b, "line", "circle", "arc");
    const field = { line: "l_id", circle: "c_id", arc: "a_id" }[curve.kind];
    return [
      {
        type: curve.kind === "line" ? "point_on_line_pl" : `point_on_${curve.kind}`,
        p_id: constraint.a,
        [field]: curve.id,
      },
    ];
  }

  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   * @returns {GcsObject[]}
   */
  function orientation(sketch, constraint) {
    if (constraint.e) {
      requireKind(sketch, constraint.e, "line");
      return [{ type: `${constraint.kind}_l`, l_id: constraint.e }];
    }
    return [{ type: `${constraint.kind}_pp`, p1_id: constraint.a, p2_id: constraint.b }];
  }

  /// A point is fixed where it is. A whole entity fixes all its points.
  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   * @returns {GcsObject[]}
   */
  function fix(sketch, constraint) {
    const target = constraint.e ?? fail("fix names no entity or point");
    const references = target.includes(".")
      ? [target]
      : POINTS[entityById(sketch, target).kind].map((name) => `${target}.${name}`);
    /** @type {GcsObject[]} */
    const pins = references.flatMap((reference) => {
      const [x, y] = pointOf(sketch, reference);
      return [
        { type: "coordinate_x", p_id: reference, x },
        { type: "coordinate_y", p_id: reference, y },
      ];
    });
    // Fixing a whole circle holds its size too, as Fusion does. An arc's
    // size follows from its three fixed points.
    const whole = target.includes(".") ? null : entityById(sketch, target);
    if (whole && whole.kind === "circle") {
      pins.push({ type: "circle_radius", c_id: whole.id, radius: whole.r });
    }
    return pins;
  }

  /// b's u (or v) minus a's, which planegcs states as param2 - param1 = difference.
  /**
   * @param {Sketch} _sketch
   * @param {Constraint} constraint
   * @returns {GcsObject[]}
   */
  function distanceAlong(_sketch, constraint) {
    const prop = constraint.kind === "distance_x" ? "x" : "y";
    return [
      {
        type: "difference",
        param1: { o_id: constraint.a, prop },
        param2: { o_id: constraint.b, prop },
        difference: constraint.value,
      },
    ];
  }

  /// Radius or diameter of a circle or an arc.
  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   * @returns {GcsObject[]}
   */
  function size(sketch, constraint) {
    const entity = requireKind(sketch, constraint.e, "circle", "arc");
    return [
      {
        type: `${entity.kind}_${constraint.kind}`,
        [entity.kind === "circle" ? "c_id" : "a_id"]: entity.id,
        [constraint.kind]: constraint.value,
      },
    ];
  }

  /// planegcs constraint(s) for one document constraint, by kind.
  /** @type {Record<ConstraintKind, (sketch: Sketch, constraint: Constraint) => GcsObject[]>} */
  const CONSTRAINT_FOR = {
    coincident: (_sketch, c) => [{ type: "p2p_coincident", p1_id: c.a, p2_id: c.b }],
    point_on: pointOn,
    horizontal: orientation,
    vertical: orientation,
    parallel: (sketch, c) => {
      bothLines(sketch, c);
      return [{ type: "parallel", l1_id: c.a, l2_id: c.b }];
    },
    perpendicular: (sketch, c) => {
      bothLines(sketch, c);
      return [{ type: "perpendicular_ll", l1_id: c.a, l2_id: c.b }];
    },
    tangent: (sketch, c) => [curvePair(sketch, c, TANGENT)],
    equal: (sketch, c) => [curvePair(sketch, c, EQUAL)],
    fix,
    symmetric: (sketch, c) => {
      requireKind(sketch, c.e, "line");
      return [{ type: "p2p_symmetric_ppl", p1_id: c.a, p2_id: c.b, l_id: c.e }];
    },
    distance: (_sketch, c) => [{ type: "p2p_distance", p1_id: c.a, p2_id: c.b, distance: c.value }],
    distance_x: distanceAlong,
    distance_y: distanceAlong,
    radius: size,
    diameter: size,
    angle: (sketch, c) => {
      bothLines(sketch, c);
      return [
        { type: "l2l_angle_ll", l1_id: c.a, l2_id: c.b, angle: ((c.value ?? 0) * Math.PI) / 180 },
      ];
    },
  };

  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   * @returns {GcsObject[]}
   */
  function constraintFor(sketch, constraint) {
    const build = Object.hasOwn(CONSTRAINT_FOR, constraint.kind)
      ? CONSTRAINT_FOR[constraint.kind]
      : null;
    return build ? build(sketch, constraint) : fail(`unknown constraint kind '${constraint.kind}'`);
  }

  /// A projected reference is locked where its source put it: each of its points
  /// is pinned, and a circle keeps its radius. These are constraints rather than
  /// fixed points, so a dimension between two references is reported as the
  /// conflict it is instead of being dropped.
  /**
   * @param {Sketch} sketch
   * @returns {GcsObject[]}
   */
  function lockReferences(sketch) {
    return sketch.entities
      .filter((entity) => entity.reference)
      .flatMap((entity) => {
        /** @type {GcsObject[]} */
        const pins = POINTS[entity.kind].flatMap((name) => {
          const reference = `${entity.id}.${name}`;
          const [x, y] = pointOf(sketch, reference);
          return [
            { type: "coordinate_x", p_id: reference, x },
            { type: "coordinate_y", p_id: reference, y },
          ];
        });
        if (entity.kind === "circle") {
          pins.push({ type: "circle_radius", c_id: entity.id, radius: entity.r });
        }
        return pins;
      });
  }

  /// Pushes the sketch into `gcs`. `extra` is more planegcs constraints, used
  /// by entityStates to probe a single point. `pinned` lists point ids the
  /// solver must not move.
  /**
   * @param {Gcs} gcs
   * @param {Sketch} sketch
   * @param {GcsObject[] | null} [extra]
   * @param {string[] | null} [pinned]
   * @returns {Record<string, number>} the document constraint each planegcs one came from
   */
  function load(gcs, sketch, extra, pinned) {
    gcs.clear_data();
    /** @type {Record<string, number>} */
    const owner = {};
    const constraints = [
      ...sketch.constraints.flatMap((constraint, index) =>
        constraintFor(sketch, constraint).map((planegcs, part) => {
          const id = `#${index}.${part}`;
          owner[id] = index;
          return { id, ...planegcs };
        }),
      ),
      ...lockReferences(sketch).map((planegcs, index) => ({ id: `#lock${index}`, ...planegcs })),
      ...(extra || []).map((planegcs, index) => ({ id: `probe${index}`, ...planegcs })),
    ];
    const primitives = primitivesFor(sketch);
    for (const primitive of primitives) {
      if (primitive.type === "point" && primitive.id && pinned?.includes(primitive.id)) {
        primitive.fixed = true;
      }
    }
    gcs.push_primitives_and_params([...primitives, ...constraints]);
    return owner;
  }

  /**
   * @param {Gcs} gcs
   * @param {Sketch} sketch
   * @returns {Sketch}
   */
  function readBack(gcs, sketch) {
    const byId = new Map(
      gcs.sketch_index.get_primitives().map((primitive) => [primitive.id, primitive]),
    );
    /** @param {string} id */
    const solved = (id) => byId.get(id) ?? fail(`planegcs lost '${id}'`);
    /** @type {Sketch} */
    const moved = JSON.parse(JSON.stringify(sketch));
    for (const entity of moved.entities) {
      /** @type {(name: PointName) => Uv} */
      const at = (name) => {
        const point = solved(`${entity.id}.${name}`);
        return [point.x, point.y];
      };
      if (entity.kind === "line") {
        entity.p0 = at("p0");
        entity.p1 = at("p1");
      } else if (entity.kind === "circle") {
        entity.c = at("c");
        entity.r = solved(entity.id).radius;
      } else {
        const arc = solved(entity.id);
        entity.c = at("c");
        entity.r = arc.radius;
        entity.a0 = arc.start_angle;
        entity.a1 = arc.end_angle;
        while (entity.a1 <= entity.a0) {
          entity.a1 += TWO_PI;
        }
      }
    }
    return moved;
  }

  /**
   * @param {string[]} ids
   * @param {Record<string, number>} owner
   * @returns {number[]}
   */
  function named(ids, owner) {
    return [...new Set(ids.map((id) => owner[id]).filter((index) => index !== undefined))].sort(
      (a, b) => a - b,
    );
  }

  /// Moves a point, or a whole entity, to where the pointer is before solving.
  /// The solver then finds the nearest arrangement that still obeys the
  /// constraints, so a dragged corner of a dimensioned rectangle stays put in
  /// the direction a dimension forbids instead of tearing the sketch.
  /**
   * @param {Sketch} sketch
   * @param {Drag} drag
   * @returns {{ moved: Sketch, held: string[] }}
   */
  function dragged(sketch, drag) {
    /** @type {Sketch} */
    const moved = JSON.parse(JSON.stringify(sketch));
    const [id, name] = drag.ref.split(".");
    const entity = entityById(moved, id);
    const { delta } = drag;
    /** @type {(uv: Uv) => Uv} */
    const shift = (uv) => [uv[0] + delta[0], uv[1] + delta[1]];
    const held =
      name === undefined ? moveWhole(entity, shift) : movePoint(sketch, entity, drag.ref, shift);
    return { moved, held };
  }

  /**
   * Moves the whole of `entity` with `shift`, and returns the points to hold.
   * @param {Entity} entity
   * @param {(uv: Uv) => Uv} shift
   * @returns {string[]}
   */
  function moveWhole(entity, shift) {
    if (entity.kind === "line") {
      entity.p0 = shift(entity.p0);
      entity.p1 = shift(entity.p1);
      return [`${entity.id}.p0`, `${entity.id}.p1`];
    }
    entity.c = shift(entity.c);
    return [`${entity.id}.c`];
  }

  /**
   * Moves the point `reference` of `entity` with `shift`, and returns the points
   * to hold. `sketch` is the sketch before the move.
   * @param {Sketch} sketch
   * @param {Entity} entity
   * @param {string} reference
   * @param {(uv: Uv) => Uv} shift
   * @returns {string[]}
   */
  function movePoint(sketch, entity, reference, shift) {
    const [, name] = reference.split(".");
    if (entity.kind === "line" && (name === "p0" || name === "p1")) {
      entity[name] = shift(entity[name]);
    } else if (entity.kind !== "line" && name === "c") {
      entity.c = shift(entity.c);
    } else if (entity.kind === "arc") {
      // Dragging an arc end swings it round the centre.
      const to = shift(pointOf(sketch, reference));
      entity[name === "p0" ? "a0" : "a1"] = Math.atan2(to[1] - entity.c[1], to[0] - entity.c[0]);
    } else {
      return fail(`cannot drag '${reference}'`);
    }
    return [reference];
  }

  /// Solves `sketch`. Returns {ok, sketch, dof, conflicting, redundant}.
  /// `sketch` is the moved copy when ok, and the input untouched when not, so
  /// a caller that refuses a bad dimension has nothing to undo. `conflicting`
  /// and `redundant` are indices into sketch.constraints.
  /**
   * @param {Gcs} gcs
   * @param {Sketch} sketch
   * @param {{ drag?: Drag | null }} [options]
   * @returns {SolveResult}
   */
  function solve(gcs, sketch, options) {
    const drag = options?.drag ? dragged(sketch, options.drag) : null;
    const start = drag ? drag.moved : sketch;

    // A dragged point is held where the pointer is and everything else gives
    // way. Left free, the solver spreads the move over every point the
    // constraints tie together, and a corner then lags behind the cursor. If
    // holding it makes the sketch unsolvable, the point was dragged somewhere a
    // dimension forbids, so fall back to the nearest solution with it free.
    for (const pinned of drag ? [drag.held, null] : [null]) {
      const result = solveOnce(gcs, start, pinned);
      if (result.ok) {
        return result;
      }
      if (!pinned) {
        return { ...result, sketch };
      }
    }
    return fail("unreachable: the last attempt has nothing pinned");
  }

  /// One solve of `start` with the `pinned` points held. The input sketch
  /// comes back when it fails.
  /**
   * @param {Gcs} gcs
   * @param {Sketch} start
   * @param {string[] | null} pinned
   * @returns {SolveResult}
   */
  function solveOnce(gcs, start, pinned) {
    const owner = load(gcs, start, null, pinned);
    const status = gcs.solve();
    const conflicting = named(gcs.get_gcs_conflicting_constraints(), owner);
    const redundant = named(gcs.get_gcs_redundant_constraints(), owner);
    if (!SOLVED.includes(status) || conflicting.length > 0) {
      return { ok: false, sketch: start, dof: null, conflicting, redundant };
    }
    gcs.apply_solution();
    return { ok: true, sketch: readBack(gcs, start), dof: gcs.gcs.dof(), conflicting, redundant };
  }

  /// Which entities are fully constrained: nothing about them can still move.
  /// A point is determined when pinning it where it sits removes no freedom,
  /// which is to say when the solver calls the pin redundant. Fusion 360 draws
  /// such entities in black and the rest in blue.
  /**
   * @param {Gcs} gcs
   * @param {Sketch} sketch
   * @returns {{ dof: number | null, states: Record<string, "fixed" | "free"> }}
   */
  function entityStates(gcs, sketch) {
    const solved = solve(gcs, sketch);
    if (!solved.ok) {
      return { dof: null, states: {} };
    }
    const base = solved.sketch;
    const baseDof = solved.dof;

    /** @type {(reference: string) => GcsObject[]} */
    const pinned = (reference) => {
      const [x, y] = pointOf(base, reference);
      return [
        { type: "coordinate_x", p_id: reference, x },
        { type: "coordinate_y", p_id: reference, y },
      ];
    };
    /** @param {GcsObject[]} extra */
    const removesNothing = (extra) => {
      load(gcs, base, extra);
      gcs.solve();
      return gcs.gcs.dof() === baseDof;
    };

    /** @type {Record<string, "fixed" | "free">} */
    const states = {};
    for (const entity of base.entities) {
      let determined = POINTS[entity.kind].every((name) =>
        removesNothing(pinned(`${entity.id}.${name}`)),
      );
      if (determined && entity.kind === "circle") {
        determined = removesNothing([{ type: "circle_radius", c_id: entity.id, radius: entity.r }]);
      }
      states[entity.id] = determined ? "fixed" : "free";
    }
    return { dof: baseDof, states };
  }

  const api = { solve, entityStates, pointOf, POINTS, ORIGIN, AXES };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.SketchSolver = api;
  }
})(globalThis);
