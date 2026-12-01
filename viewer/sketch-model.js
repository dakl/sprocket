// What a sketch is and how it is edited: the pure half of the sketcher.
//
// A sketch is {entities, constraints}, the shape the document stores (see
// engine/src/sprocket_engine/ops/sketch.py). Every function here takes one and
// returns a new one, and none touches the DOM, three.js or the solver, so
// viewer/test/sketch-model.test.js runs them under node. sketcher.js turns
// pointer events into calls to these, then hands the result to the solver.
((root) => {
  const TWO_PI = 2 * Math.PI;

  const solver = () =>
    typeof module !== "undefined" && module.exports
      ? require("./sketch-solver.js")
      : root.SketchSolver;
  /** @type {(sketch: Sketch, reference: string | undefined) => Uv} */
  const pointOf = (sketch, reference) => solver().pointOf(sketch, reference);
  /**
   * A deep copy, through JSON: sketches hold only numbers, strings and arrays.
   * @template T
   * @param {T} value
   * @returns {T}
   */
  const copy = (value) => JSON.parse(JSON.stringify(value));
  /** @type {(a: Uv, b: Uv) => number} */
  const distance = ([ax, ay], [bx, by]) => Math.hypot(bx - ax, by - ay);

  /**
   * @param {string} message
   * @returns {never}
   */
  function fail(message) {
    throw new Error(message);
  }

  /** @returns {Sketch} */
  function emptySketch() {
    return { entities: [], constraints: [] };
  }

  /// `e<n>`, one past the highest in use. Ids never change and never repeat
  /// within a sketch, because profiles and constraints refer to them: a
  /// deleted entity's id must not come back on a different shape.
  /** @param {Sketch} sketch */
  function nextId(sketch) {
    const used = sketch.entities
      .map((entity) => Number(entity.id.slice(1)))
      .filter(Number.isFinite);
    return `e${Math.max(0, ...used) + 1}`;
  }

  /// `c<n>`, one past the highest in use. Same rule as entities: a constraint's
  /// id is its address for an agent, so a deleted one's id never comes back.
  /** @param {Sketch} sketch */
  function nextConstraintId(sketch) {
    const used = sketch.constraints
      .map((constraint) => Number((constraint.id || "").slice(1)))
      .filter(Number.isFinite);
    return `c${Math.max(0, ...used) + 1}`;
  }

  /// A sketch whose constraints all have ids. Documents from before M3.8 have none.
  /** @param {Sketch} sketch */
  function withConstraintIds(sketch) {
    const next = copy(sketch);
    for (const constraint of next.constraints) {
      if (!constraint.id) {
        constraint.id = nextConstraintId(next);
      }
    }
    return next;
  }

  const ORIGIN = "origin";
  /** @param {string} reference */
  const isPointReference = (reference) => reference === ORIGIN || reference.includes(".");
  /** @type {(reference: string) => string} */
  const entityIdOf = (reference) => reference.split(".")[0] ?? reference;

  /** The fields a constraint names entities or points in. */
  /** @type {("a" | "b" | "e")[]} */
  const KEYS = ["a", "b", "e"];

  /**
   * The item `index` places on from `index` in `items`, wrapping round.
   * @template T
   * @param {T[]} items
   * @param {number} index
   * @returns {T}
   */
  function ring(items, index) {
    return items[index % items.length] ?? fail("an empty ring");
  }

  /**
   * A constraint of `kind` between the two references of `selection`.
   * @param {ConstraintKind} kind
   * @param {string[]} selection
   * @returns {Constraint}
   */
  function pair(kind, selection) {
    const [a, b] = selection;
    return a !== undefined && b !== undefined ? { kind, a, b } : fail(`${kind} needs two picks`);
  }

  /**
   * The entity `id` of `sketch`. Throws when there is none: the callers hold
   * an id the sketch gave them.
   * @param {Sketch} sketch
   * @param {string | undefined} id
   * @returns {Entity}
   */
  function entityOf(sketch, id) {
    return sketch.entities.find((entity) => entity.id === id) ?? fail(`no entity '${id}'`);
  }

  /**
   * The line `id` of `sketch`. Throws when it is not a line.
   * @param {Sketch} sketch
   * @param {string | undefined} id
   * @returns {LineEntity}
   */
  function lineOf(sketch, id) {
    const entity = entityOf(sketch, id);
    return entity.kind === "line" ? entity : fail(`'${id}' is not a line`);
  }

  /**
   * @param {Sketch} sketch
   * @param {Entity} entity
   */
  function withEntity(sketch, entity) {
    const next = copy(sketch);
    next.entities.push(entity);
    return next;
  }

  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   */
  function withConstraint(sketch, constraint) {
    const next = copy(sketch);
    /** @param {Constraint} other */
    const same = (other) =>
      other.kind === constraint.kind &&
      KEYS.every((key) => other[key] === constraint[key]) &&
      // Two dimensions on one thing are a conflict for the solver to report, not a duplicate to drop.
      other.value === constraint.value;
    if (!next.constraints.some(same)) {
      next.constraints.push({ ...constraint, id: constraint.id || nextConstraintId(next) });
    }
    return next;
  }

  /// An edge of another sketch or a body, projected into this one and locked.
  /// `fields` is the entity's kind and geometry as the engine projected it, and
  /// `source` names what it came from. Null when that edge is already here.
  /**
   * @param {Sketch} sketch
   * @param {EntityReference} source
   * @param {Omit<LineEntity, "id"> | Omit<CircleEntity, "id"> | Omit<ArcEntity, "id">} fields
   * @returns {{ sketch: Sketch, id: string } | null}
   */
  function addReference(sketch, source, fields) {
    if (
      sketch.entities.some(
        (entity) => entity.reference && JSON.stringify(entity.reference) === JSON.stringify(source),
      )
    ) {
      return null;
    }
    const id = nextId(sketch);
    return {
      sketch: withEntity(sketch, {
        id,
        ...copy(fields),
        construction: true,
        reference: copy(source),
      }),
      id,
    };
  }

  /// Copies of the entities `ids`, mirrored across the line `lineId`, each tied
  /// to its original by `symmetric` constraints so the copy follows when the
  /// original moves. A circle's copy also has an equal radius, and an arc's follows from its three points. An arc runs the
  /// other way round once mirrored, so its copy's start is the mirror of the
  /// original's end. The mirror line itself is not copied. Returns
  /// {sketch, ids} with the new entity ids, or throws an Error.
  /**
   * @param {Sketch} sketch
   * @param {string[]} ids
   * @param {string} lineId
   */
  function mirrorEntities(sketch, ids, lineId) {
    const mirror = mirrorAcross(sketch, lineId);
    const sources = sketch.entities.filter(
      (entity) => ids.includes(entity.id) && entity.id !== lineId,
    );
    if (sources.length === 0) {
      fail("Select the shapes to mirror, then the line to mirror across");
    }
    const next = copy(sketch);
    const created = sources.map((source) => addMirrored(next, source, lineId, mirror));
    return { sketch: next, ids: created };
  }

  /// The line `lineId` as a mirror: {reflect(point), angle}, where an angle a
  /// mirrors to angle - a.
  /**
   * @param {Sketch} sketch
   * @param {string} lineId
   * @returns {Mirror}
   */
  function mirrorAcross(sketch, lineId) {
    const axis = sketch.entities.find((entity) => entity.id === lineId);
    if (axis?.kind !== "line") {
      return fail("Mirror across a line");
    }
    const [ax, ay] = axis.p0;
    const [dx, dy] = [axis.p1[0] - ax, axis.p1[1] - ay];
    const length = Math.hypot(dx, dy);
    if (length < 1e-9) {
      fail("The mirror line has no length");
    }
    const [ux, uy] = [dx / length, dy / length];
    /** @type {(point: Uv) => Uv} */
    const reflect = ([x, y]) => {
      const along = (x - ax) * ux + (y - ay) * uy;
      return [2 * (ax + along * ux) - x, 2 * (ay + along * uy) - y];
    };
    return { reflect, angle: 2 * Math.atan2(uy, ux) };
  }

  /// Adds the mirror copy of `source` to `next`, tied to it. Returns its id.
  /**
   * @param {Sketch} next
   * @param {Entity} source
   * @param {string} lineId
   * @param {Mirror} mirror
   */
  function addMirrored(next, source, lineId, { reflect, angle }) {
    const id = nextId(next);
    const construction = source.construction ? { construction: true } : {};
    /** @type {(from: PointName, to: PointName) => number} */
    const tie = (from, to) =>
      next.constraints.push({
        kind: "symmetric",
        a: `${source.id}.${from}`,
        b: `${id}.${to}`,
        e: lineId,
        id: nextConstraintId(next),
      });
    if (source.kind === "line") {
      next.entities.push({
        id,
        kind: "line",
        ...construction,
        p0: reflect(source.p0),
        p1: reflect(source.p1),
      });
      tie("p0", "p0");
      tie("p1", "p1");
      return id;
    }
    if (source.kind === "arc") {
      const a0 = angle - source.a1;
      let a1 = angle - source.a0;
      while (a1 <= a0) {
        a1 += TWO_PI;
      }
      next.entities.push({
        id,
        kind: "arc",
        ...construction,
        c: reflect(source.c),
        r: source.r,
        a0,
        a1,
      });
    } else {
      next.entities.push({
        id,
        kind: "circle",
        ...construction,
        c: reflect(source.c),
        r: source.r,
      });
    }
    tie("c", "c");
    if (source.kind === "arc") {
      tie("p0", "p1");
      tie("p1", "p0");
    } else {
      next.constraints.push({ kind: "equal", a: source.id, b: id, id: nextConstraintId(next) });
    }
    return id;
  }

  /// The sketch with the construction flag flipped on the entities `ids` name:
  /// all of them become construction, or if they all were, none do. A projected
  /// reference is always construction and is skipped. Null when nothing is left to flip.
  /**
   * @param {Sketch} sketch
   * @param {string[]} ids
   */
  function toggleConstruction(sketch, ids) {
    const targets = new Set(
      sketch.entities
        .filter((entity) => ids.includes(entity.id) && !entity.reference)
        .map((entity) => entity.id),
    );
    if (targets.size === 0) {
      return null;
    }
    const make = !sketch.entities
      .filter((entity) => targets.has(entity.id))
      .every((entity) => entity.construction);
    const next = copy(sketch);
    next.entities = next.entities.map((entity) =>
      targets.has(entity.id) ? withConstruction(entity, make) : entity,
    );
    return next;
  }

  /**
   * @param {Entity} entity
   * @param {boolean} construction
   * @returns {Entity}
   */
  function withConstruction(entity, construction) {
    if (construction) {
      return { ...entity, construction: true };
    }
    const { construction: _was, ...rest } = entity;
    return rest;
  }

  /**
   * @param {Sketch} sketch
   * @param {Uv} p0
   * @param {Uv} p1
   */
  function addLine(sketch, p0, p1) {
    const id = nextId(sketch);
    return { sketch: withEntity(sketch, { id, kind: "line", p0, p1 }), id };
  }

  /**
   * @param {Sketch} sketch
   * @param {Uv} centre
   * @param {number} radius
   */
  function addCircle(sketch, centre, radius) {
    const id = nextId(sketch);
    return { sketch: withEntity(sketch, { id, kind: "circle", c: centre, r: radius }), id };
  }

  /// The circle through three points, or null when they are in a line.
  /**
   * @param {Uv} a
   * @param {Uv} b
   * @param {Uv} c
   * @returns {{ c: Uv, r: number } | null}
   */
  function circumcircle(a, b, c) {
    const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
    if (Math.abs(d) < 1e-9) {
      return null;
    }
    const a2 = a[0] ** 2 + a[1] ** 2;
    const b2 = b[0] ** 2 + b[1] ** 2;
    const c2 = c[0] ** 2 + c[1] ** 2;
    /** @type {Uv} */
    const centre = [
      (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d,
      (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d,
    ];
    return { c: centre, r: distance(centre, a) };
  }

  /// A counter-clockwise arc from `start` to `end` that passes through `through`.
  /// If going counter-clockwise from start reaches `through` before `end`, the
  /// arc starts at `start`. Otherwise the same three points describe the arc
  /// that runs from `end` back round to `start`.
  /**
   * @param {Uv} start
   * @param {Uv} end
   * @param {Uv} through
   * @returns {ArcShape | null}
   */
  function arcThrough(start, end, through) {
    const circle = circumcircle(start, through, end);
    if (!circle) {
      return null;
    }
    /** @param {Uv} point */
    const angleOf = (point) => Math.atan2(point[1] - circle.c[1], point[0] - circle.c[0]);
    const aStart = angleOf(start);
    const aEnd = angleOf(end);
    const startsAtStart = sweep(aStart, angleOf(through)) < sweep(aStart, aEnd);
    const [a0, a1] = startsAtStart ? [aStart, aEnd] : [aEnd, aStart];
    return { c: circle.c, r: circle.r, a0, a1: a1 <= a0 ? a1 + TWO_PI : a1 };
  }

  /**
   * @param {Sketch} sketch
   * @param {Uv} start
   * @param {Uv} end
   * @param {Uv} through
   */
  function addArc(sketch, start, end, through) {
    const arc = arcThrough(start, end, through);
    if (!arc) {
      return null;
    }
    const id = nextId(sketch);
    return { sketch: withEntity(sketch, { id, kind: "arc", ...arc }), id };
  }

  /// Four lines joined at the corners and held horizontal and vertical, the
  /// constraints Fusion 360 gives a rectangle. Returns null for a flat one.
  /**
   * @param {Sketch} sketch
   * @param {Uv} a
   * @param {Uv} b
   */
  function addRectangle(sketch, a, b) {
    if (Math.abs(a[0] - b[0]) < 1e-9 || Math.abs(a[1] - b[1]) < 1e-9) {
      return null;
    }
    /** @type {Uv[]} */
    const corners = [a, [b[0], a[1]], b, [a[0], b[1]]];
    let next = sketch;
    const ids = corners.map((corner, index) => {
      const added = addLine(next, corner, ring(corners, index + 1));
      next = added.sketch;
      return added.id;
    });
    for (const [index, id] of ids.entries()) {
      next = withConstraint(next, {
        kind: "coincident",
        a: `${id}.p1`,
        b: `${ring(ids, index + 1)}.p0`,
      });
      next = withConstraint(next, { kind: index % 2 === 0 ? "horizontal" : "vertical", e: id });
    }
    return { sketch: next, ids };
  }

  /// A rectangle drawn from its centre out to a corner, with two construction
  /// diagonals between opposite corners. The diagonals cross at the centre, so a
  /// point put on both of them holds the rectangle centred there (see
  /// centreOn). Returns null for a flat one.
  /**
   * @param {Sketch} sketch
   * @param {Uv} centre
   * @param {Uv} corner
   */
  function addCenterRectangle(sketch, centre, corner) {
    /** @type {Uv} */
    const opposite = [2 * centre[0] - corner[0], 2 * centre[1] - corner[1]];
    const rectangle = addRectangle(sketch, opposite, corner);
    if (!rectangle) {
      return null;
    }
    let next = rectangle.sketch;
    const { ids } = rectangle;
    const [first, second, third, fourth] = ids;
    const diagonals = [
      [first, third],
      [second, fourth],
    ].map(([from, to]) => {
      const start = lineOf(next, from).p0;
      const end = lineOf(next, to).p0;
      const id = nextId(next);
      next = withEntity(next, {
        id,
        kind: "line",
        p0: [...start],
        p1: [...end],
        construction: true,
      });
      next = withConstraint(next, { kind: "coincident", a: `${id}.p0`, b: `${from}.p0` });
      next = withConstraint(next, { kind: "coincident", a: `${id}.p1`, b: `${to}.p0` });
      return id;
    });
    return { sketch: next, ids, diagonals };
  }

  /// Holds the point `reference` where the lines `lines` cross.
  /**
   * @param {Sketch} sketch
   * @param {string} reference
   * @param {string[]} lines
   */
  function centreOn(sketch, reference, lines) {
    return lines.reduce(
      (next, line) => withConstraint(next, { kind: "point_on", a: reference, b: line }),
      sketch,
    );
  }

  /// A regular polygon of `sides` sides inside a construction circle: one corner
  /// at `vertex`, the circle centred on `centre`. Every corner lies on the circle
  /// and every side equals the first, so the shape stays regular however it is
  /// dragged or dimensioned. Returns {sketch, ids, circle} or null.
  /**
   * @param {Sketch} sketch
   * @param {Uv} centre
   * @param {Uv} vertex
   * @param {number} sides
   */
  function addPolygon(sketch, centre, vertex, sides) {
    const count = Math.round(sides);
    if (!Number.isFinite(count) || count < 3 || count > 64) {
      return null;
    }
    const r = distance(centre, vertex);
    if (r < 1e-9) {
      return null;
    }
    const circle = nextId(sketch);
    let next = withEntity(sketch, {
      id: circle,
      kind: "circle",
      c: [...centre],
      r,
      construction: true,
    });
    const start = Math.atan2(vertex[1] - centre[1], vertex[0] - centre[0]);
    /** @type {Uv[]} */
    const corners = Array.from({ length: count }, (_, index) => {
      if (index === 0) {
        return [...vertex];
      }
      const angle = start + (TWO_PI * index) / count;
      return [centre[0] + r * Math.cos(angle), centre[1] + r * Math.sin(angle)];
    });
    const ids = corners.map((corner, index) => {
      const added = addLine(next, corner, [...ring(corners, index + 1)]);
      next = added.sketch;
      return added.id;
    });
    const firstSide = ring(ids, 0);
    for (const [index, id] of ids.entries()) {
      next = withConstraint(next, {
        kind: "coincident",
        a: `${id}.p1`,
        b: `${ring(ids, index + 1)}.p0`,
      });
      next = withConstraint(next, { kind: "point_on", a: `${id}.p0`, b: circle });
      if (index > 0) {
        next = withConstraint(next, { kind: "equal", a: firstSide, b: id });
      }
    }
    return { sketch: next, ids, circle };
  }

  /// A slot: two half circles of radius `r` round the centres `a` and `b`, joined
  /// by two straight sides. Each cap has a construction diameter, through its
  /// centre and square to the sides, which the sides are parallel to each other:
  /// that makes the caps tangent to the sides and equal. Tangent constraints
  /// would say the same, but planegcs finds a tangent at a joined end
  /// degenerate, and such a slot fails to drag or take a dimension.
  /// Returns {sketch, ids: [side, side], arcs: [at a, at b], diameters} or null.
  /**
   * @param {Sketch} sketch
   * @param {Uv} a
   * @param {Uv} b
   * @param {number} r
   */
  function addSlot(sketch, a, b, r) {
    const length = distance(a, b);
    if (length < 1e-9 || !(r > 1e-9)) {
      return null;
    }
    /** @type {Uv} */
    const normal = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
    /** @type {(point: Uv, sign: number) => Uv} */
    const at = (point, sign) => [point[0] + sign * normal[0] * r, point[1] + sign * normal[1] * r];
    const across = Math.atan2(normal[1], normal[0]);
    let next = sketch;
    /** @param {Omit<LineEntity, "id"> | Omit<ArcEntity, "id">} entity */
    const add = (entity) => {
      const id = nextId(next);
      next = withEntity(next, { id, ...entity });
      return id;
    };
    /** @type {(kind: ConstraintKind, fields: Omit<Constraint, "kind">) => void} */
    const tie = (kind, fields) => {
      next = withConstraint(next, { kind, ...fields });
    };
    const left = add({ kind: "line", p0: at(a, 1), p1: at(b, 1) });
    const right = add({ kind: "line", p0: at(b, -1), p1: at(a, -1) });
    // Each end cap runs counter-clockwise from one side to the other, round the outside.
    const capA = add({ kind: "arc", c: [...a], r, a0: across, a1: across + Math.PI });
    const capB = add({ kind: "arc", c: [...b], r, a0: across + Math.PI, a1: across + TWO_PI });
    const diameters = [capA, capB].map((cap) => {
      const arc = entityOf(next, cap);
      const id = add({
        kind: "line",
        p0: pointOf(next, `${arc.id}.p0`),
        p1: pointOf(next, `${arc.id}.p1`),
        construction: true,
      });
      tie("coincident", { a: `${id}.p0`, b: `${cap}.p0` });
      tie("coincident", { a: `${id}.p1`, b: `${cap}.p1` });
      tie("point_on", { a: `${cap}.c`, b: id });
      tie("perpendicular", { a: left, b: id });
      return id;
    });
    tie("coincident", { a: `${left}.p0`, b: `${capA}.p0` });
    tie("coincident", { a: `${right}.p1`, b: `${capA}.p1` });
    tie("coincident", { a: `${right}.p0`, b: `${capB}.p0` });
    tie("coincident", { a: `${left}.p1`, b: `${capB}.p1` });
    tie("parallel", { a: left, b: right });
    return { sketch: next, ids: [left, right], arcs: [capA, capB], diameters };
  }

  /// The half width a slot from `a` to `b` gets when the pointer is at `point`:
  /// the point's distance from the line through the centres.
  /**
   * @param {Uv} a
   * @param {Uv} b
   * @param {Uv} point
   */
  function slotRadius(a, b, point) {
    const length = distance(a, b);
    if (length < 1e-9) {
      return 0;
    }
    return Math.abs((b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0])) / length;
  }

  /**
   * @param {Sketch} sketch
   * @param {string} reference
   * @returns {Uv}
   */
  function pointOnSketch(sketch, reference) {
    return pointOf(sketch, reference);
  }

  /// The direction a curve leaves its end `reference` ("e1.p1"), pointing out of
  /// the curve, as a unit [du, dv]. Null when the reference is not the end of a
  /// line or arc.
  /**
   * @param {Sketch} sketch
   * @param {string} reference
   * @returns {Uv | null}
   */
  function exitDirection(sketch, reference) {
    const [id, name] = reference.split(".");
    const entity = sketch.entities.find((item) => item.id === id);
    if (!(entity && (name === "p0" || name === "p1"))) {
      return null;
    }
    const direction = exitVector(entity, name);
    if (!direction) {
      return null;
    }
    const size = Math.hypot(direction[0], direction[1]);
    return size < 1e-12 ? null : [direction[0] / size, direction[1] / size];
  }

  /// The direction a line or an arc leaves its end `name`, not yet unit
  /// length. Null for a circle.
  /**
   * @param {Entity} entity
   * @param {"p0" | "p1"} name
   * @returns {Uv | null}
   */
  function exitVector(entity, name) {
    if (entity.kind === "line") {
      const [from, to] = name === "p1" ? [entity.p0, entity.p1] : [entity.p1, entity.p0];
      return [to[0] - from[0], to[1] - from[1]];
    }
    if (entity.kind === "arc") {
      // Counter-clockwise the arc leaves p1 at +90° from its radius, and p0 the other way.
      const angle = name === "p1" ? entity.a1 : entity.a0;
      const sign = name === "p1" ? 1 : -1;
      return [-Math.sin(angle) * sign, Math.cos(angle) * sign];
    }
    return null;
  }

  /// The arc that leaves `start` along `direction` and ends at `end`, in the
  /// stored counter-clockwise form, with `startEnd` naming which of its ends is
  /// `start`. Null when `end` lies on the tangent line, where no arc fits.
  /**
   * @param {Uv} start
   * @param {Uv} direction
   * @param {Uv} end
   * @returns {{ arc: ArcShape, startEnd: "p0" | "p1" } | null}
   */
  function tangentArcThrough(start, direction, end) {
    /** @type {Uv} */
    const normal = [-direction[1], direction[0]];
    /** @type {Uv} */
    const gap = [start[0] - end[0], start[1] - end[1]];
    const across = normal[0] * gap[0] + normal[1] * gap[1];
    const squared = gap[0] ** 2 + gap[1] ** 2;
    if (squared < 1e-18 || Math.abs(across) < 1e-6 * Math.sqrt(squared)) {
      return null;
    }
    // The centre is on the normal through `start`, as far from `end` as from `start`.
    const k = -squared / (2 * across);
    /** @type {Uv} */
    const c = [start[0] + normal[0] * k, start[1] + normal[1] * k];
    /** @param {Uv} point */
    const angleOf = (point) => Math.atan2(point[1] - c[1], point[0] - c[0]);
    // Centre on the left: the arc turns counter-clockwise from start, as stored.
    /** @type {[Uv, Uv, "p0" | "p1"]} */
    const [first, second, startEnd] = k > 0 ? [start, end, "p0"] : [end, start, "p1"];
    const a0 = angleOf(first);
    let a1 = angleOf(second);
    while (a1 <= a0) {
      a1 += TWO_PI;
    }
    return { arc: { c, r: Math.abs(k), a0, a1 }, startEnd };
  }

  /// An arc that carries on smoothly from the end of a line or arc (`reference`)
  /// to `end`. A construction radius runs from the arc's centre to the joint:
  /// square to a line, or through the other arc's centre, which is what tangent
  /// means there. (A tangent constraint at a joined end is degenerate in planegcs.)
  /// Returns {sketch, id, startEnd, radius} or null.
  /**
   * @param {Sketch} sketch
   * @param {string} reference
   * @param {Uv} end
   */
  function addTangentArc(sketch, reference, end) {
    const direction = exitDirection(sketch, reference);
    if (!direction) {
      return null;
    }
    const start = pointOnSketch(sketch, reference);
    const made = tangentArcThrough(start, direction, end);
    if (!made) {
      return null;
    }
    const id = nextId(sketch);
    let next = withEntity(sketch, { id, kind: "arc", ...made.arc });
    const radius = nextId(next);
    next = withEntity(next, {
      id: radius,
      kind: "line",
      p0: [...made.arc.c],
      p1: [...start],
      construction: true,
    });
    const from = entityOf(sketch, entityIdOf(reference));
    /** @type {Constraint[]} */
    const ties = [
      { kind: "coincident", a: `${id}.${made.startEnd}`, b: reference },
      { kind: "coincident", a: `${radius}.p0`, b: `${id}.c` },
      { kind: "coincident", a: `${radius}.p1`, b: reference },
      from.kind === "line"
        ? { kind: "perpendicular", a: radius, b: from.id }
        : { kind: "point_on", a: `${from.id}.c`, b: radius },
    ];
    for (const constraint of ties) {
      next = withConstraint(next, constraint);
    }
    return { sketch: next, id, startEnd: made.startEnd, radius };
  }

  /// The circle through three clicked points. Returns {sketch, id} or null when they are in a line.
  /**
   * @param {Sketch} sketch
   * @param {Uv} a
   * @param {Uv} b
   * @param {Uv} c
   */
  function addCircleThrough(sketch, a, b, c) {
    const circle = circumcircle(a, b, c);
    return circle ? addCircle(sketch, circle.c, circle.r) : null;
  }

  /**
   * @param {Sketch} sketch
   * @param {string} first
   * @param {string} second
   */
  function connect(sketch, first, second) {
    return first === second
      ? sketch
      : withConstraint(sketch, { kind: "coincident", a: first, b: second });
  }

  /// Joins the new point `fresh` to what a click snapped to: coincident with a
  /// point, on a curve, or nothing when it snapped to neither.
  /**
   * @param {Sketch} sketch
   * @param {{ reference?: string | null, curve?: string | null }} snapped
   * @param {string} fresh
   */
  function join(sketch, snapped, fresh) {
    if (snapped.reference) {
      return connect(sketch, snapped.reference, fresh);
    }
    if (snapped.curve) {
      return withConstraint(sketch, { kind: "point_on", a: fresh, b: snapped.curve });
    }
    return sketch;
  }

  /// The lines that end at the point `reference`, counting every point joined to
  /// it by coincident constraints: [{id, end}] with `end` "p0" or "p1". A corner
  /// of two lines gives two.
  /**
   * @param {Sketch} sketch
   * @param {string} reference
   * @returns {{ id: string, end: "p0" | "p1", reference: string }[]}
   */
  function lineEndsAt(sketch, reference) {
    const joined = new Set([reference]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const { a, b } of sketch.constraints.filter((item) => item.kind === "coincident")) {
        if (a !== undefined && b !== undefined && joined.has(a) !== joined.has(b)) {
          joined.add(a);
          joined.add(b);
          grew = true;
        }
      }
    }
    return [...joined]
      .filter((point) => point !== ORIGIN)
      .flatMap((point) => {
        const [id = "", end] = point.split(".");
        return (end === "p0" || end === "p1") &&
          sketch.entities.some((entity) => entity.id === id && entity.kind === "line")
          ? [{ id, end, reference: point }]
          : [];
      });
  }

  /// Rounds the corner of two lines at `reference` with an arc of `radius`: each
  /// line is cut back to where the arc touches it, and the arc is tangent to
  /// both with that radius. Every coincident constraint on the two line ends is replaced by
  /// the arc's own. Returns {sketch, id} for the arc, or throws an Error that
  /// says why the corner cannot be rounded.
  /**
   * @param {Sketch} sketch
   * @param {string} reference
   * @param {number} radius
   */
  function addFillet(sketch, reference, radius) {
    const ends = lineEndsAt(sketch, reference);
    const [one, two] = ends;
    if (!(one && two) || ends.length !== 2 || one.id === two.id) {
      return fail("Click a point where exactly two lines meet");
    }
    if (!(radius > 0)) {
      fail("The radius must be above zero");
    }
    const corner = pointOf(sketch, reference);
    /** @type {(end: { id: string, end: "p0" | "p1" }) => Uv} */
    const farEnd = (end) => lineOf(sketch, end.id)[end.end === "p0" ? "p1" : "p0"];
    const arc = filletArc(corner, [farEnd(one), farEnd(two)], radius);

    const next = copy(sketch);
    const id = nextId(next);
    lineOf(next, one.id)[one.end] = arc.touch[0];
    lineOf(next, two.id)[two.end] = arc.touch[1];
    next.entities.push({ id, kind: "arc", c: arc.centre, r: radius, a0: arc.a0, a1: arc.a1 });
    // What joined the corner now joins each line to its end of the arc.
    /** @type {Set<string | undefined>} */
    const cornerPoints = new Set(ends.map((end) => end.reference));
    // That includes a joint to the origin or to another shape's point: the line's end is no longer at the corner.
    next.constraints = next.constraints.filter(
      (constraint) =>
        !(
          constraint.kind === "coincident" &&
          (cornerPoints.has(constraint.a) || cornerPoints.has(constraint.b))
        ),
    );
    for (const [index, end] of ends.entries()) {
      const arcEnd = (index === 0) === arc.startsAtFirst ? "p0" : "p1";
      next.constraints.push({
        kind: "coincident",
        a: end.reference,
        b: `${id}.${arcEnd}`,
        id: nextConstraintId(next),
      });
      next.constraints.push({ kind: "tangent", a: end.id, b: id, id: nextConstraintId(next) });
    }
    next.constraints.push({ kind: "radius", e: id, value: radius, id: nextConstraintId(next) });
    return { sketch: next, id, reach: arc.reach };
  }

  /// The arc of `radius` tangent to the two lines from `corner` to the points
  /// `far`: {touch, centre, a0, a1, startsAtFirst, reach}. `touch` is where it
  /// meets each line, `reach` how far that is from the corner. Throws when the
  /// lines cannot take it.
  /**
   * @param {Uv} corner
   * @param {[Uv, Uv]} far
   * @param {number} radius
   * @returns {{ touch: [Uv, Uv], centre: Uv, a0: number, a1: number, startsAtFirst: boolean, reach: number }}
   */
  function filletArc(corner, far, radius) {
    const lengths = far.map((point) => distance(point, corner));
    if (lengths.some((length) => length < 1e-9)) {
      fail("A line there has no length");
    }
    /** @type {(point: Uv) => Uv} */
    const unit = (point) => {
      const length = distance(point, corner);
      return [(point[0] - corner[0]) / length, (point[1] - corner[1]) / length];
    };
    const [d1, d2] = [unit(far[0]), unit(far[1])];
    const cosine = Math.max(-1, Math.min(1, d1[0] * d2[0] + d1[1] * d2[1]));
    const angle = Math.acos(cosine);
    if (angle < 1e-3 || angle > Math.PI - 1e-3) {
      fail("Those two lines run along each other, so there is no corner to round");
    }
    const reach = radius / Math.tan(angle / 2);
    if (reach > 0.999 * Math.min(...lengths)) {
      fail("The radius is too big for these lines: the arc would start past the end of one");
    }
    /** @type {(direction: Uv) => Uv} */
    const along = (direction) => [
      corner[0] + direction[0] * reach,
      corner[1] + direction[1] * reach,
    ];
    /** @type {[Uv, Uv]} */
    const touch = [along(d1), along(d2)];
    /** @type {Uv} */
    const bisector = [d1[0] + d2[0], d1[1] + d2[1]];
    const bisectorLength = Math.hypot(d1[0] + d2[0], d1[1] + d2[1]);
    /** @type {Uv} */
    const centre = [
      corner[0] + (bisector[0] / bisectorLength) * (radius / Math.sin(angle / 2)),
      corner[1] + (bisector[1] / bisectorLength) * (radius / Math.sin(angle / 2)),
    ];
    /** @param {Uv} point */
    const angleOf = (point) => Math.atan2(point[1] - centre[1], point[0] - centre[0]);
    // The arc runs counter-clockwise, and the short way round: from whichever
    // touch point is clockwise of the other one.
    const turn =
      (touch[0][0] - centre[0]) * (touch[1][1] - centre[1]) -
      (touch[0][1] - centre[1]) * (touch[1][0] - centre[0]);
    const startsAtFirst = turn > 0;
    const a0 = angleOf(touch[startsAtFirst ? 0 : 1]);
    let a1 = angleOf(touch[startsAtFirst ? 1 : 0]);
    while (a1 <= a0) {
      a1 += TWO_PI;
    }
    return { touch, centre, a0, a1, startsAtFirst, reach };
  }

  /// A radius to offer for rounding the corner at `reference`: a quarter of the
  /// shorter line, to two places. Null when it is not a corner of two lines.
  /**
   * @param {Sketch} sketch
   * @param {string} reference
   */
  function suggestFilletRadius(sketch, reference) {
    const ends = lineEndsAt(sketch, reference);
    if (ends.length !== 2 || ends[0]?.id === ends[1]?.id) {
      return null;
    }
    const lengths = ends.map((end) => {
      const line = lineOf(sketch, end.id);
      return distance(line.p0, line.p1);
    });
    return Math.round((Math.min(...lengths) / 4) * 100) / 100;
  }

  /// Removes entities, and every constraint that mentions one.
  /**
   * @param {Sketch} sketch
   * @param {string[]} ids
   * @returns {Sketch}
   */
  function deleteEntities(sketch, ids) {
    const gone = new Set(ids);
    /** @param {Constraint} constraint */
    const mentions = (constraint) =>
      referencesOf(constraint).some((reference) => gone.has(entityIdOf(reference)));
    return {
      entities: sketch.entities.filter((entity) => !gone.has(entity.id)),
      constraints: sketch.constraints.filter((constraint) => !mentions(constraint)),
    };
  }

  /** @type {(sketch: Sketch, id: string) => number} */
  const indexOfConstraint = (sketch, id) =>
    sketch.constraints.findIndex((constraint) => constraint.id === id);

  /// The constraint at `index` replaced, keeping its id.
  /**
   * @param {Sketch} sketch
   * @param {number} index
   * @param {Constraint} constraint
   */
  function replaceConstraint(sketch, index, constraint) {
    const next = copy(sketch);
    const id = constraint.id || next.constraints[index]?.id;
    next.constraints[index] = id === undefined ? { ...constraint } : { ...constraint, id };
    return next;
  }

  /**
   * @param {Sketch} sketch
   * @param {number} index
   */
  function removeConstraint(sketch, index) {
    const next = copy(sketch);
    next.constraints.splice(index, 1);
    return next;
  }

  /**
   * @param {Sketch} sketch
   * @param {string} id
   */
  function removeConstraintById(sketch, id) {
    const index = indexOfConstraint(sketch, id);
    return index < 0 ? sketch : removeConstraint(sketch, index);
  }

  /** @type {(constraint: Constraint) => string[]} */
  const referencesOf = (constraint) =>
    KEYS.flatMap((key) => (constraint[key] ? [constraint[key]] : []));

  /// The entities a constraint acts on, for highlighting them. The origin and
  /// the sketch axes are not entities.
  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   */
  function constraintEntities(sketch, constraint) {
    const known = new Set(sketch.entities.map((entity) => entity.id));
    return [...new Set(referencesOf(constraint).map(entityIdOf))].filter((id) => known.has(id));
  }

  /// "horizontal c3", or "distance 40.00 c9" for a dimension. Names a constraint in a message.
  /** @param {Constraint} constraint */
  function describeConstraint(constraint) {
    const value = typeof constraint.value === "number" ? ` ${constraint.value.toFixed(2)}` : "";
    return constraint.kind + value + (constraint.id ? ` ${constraint.id}` : "");
  }

  // --- Hit testing, in the sketch's own [u, v] ---------------------------

  /**
   * @param {Sketch} sketch
   * @returns {{ reference: string, uv: Uv }[]}
   */
  function allPoints(sketch) {
    const own = sketch.entities.flatMap((entity) =>
      solver().POINTS[entity.kind].map((name) => ({
        reference: `${entity.id}.${name}`,
        uv: pointOf(sketch, `${entity.id}.${name}`),
      })),
    );
    // Last, so a shape drawn from the origin snaps to its own point on a tie.
    return [...own, { reference: ORIGIN, uv: [0, 0] }];
  }

  /// The nearest point within `radius`, skipping `exclude`, or null.
  /**
   * @param {Sketch} sketch
   * @param {Uv} uv
   * @param {number} radius
   * @param {string[]} [exclude]
   */
  function snapTarget(sketch, uv, radius, exclude) {
    /** @type {{ reference: string, uv: Uv, gap: number } | null} */
    let best = null;
    for (const point of allPoints(sketch).filter((item) => !exclude?.includes(item.reference))) {
      const gap = distance(point.uv, uv);
      if (gap <= radius && (!best || gap < best.gap)) {
        best = { reference: point.reference, uv: point.uv, gap };
      }
    }
    return best;
  }

  /** @type {(from: number, to: number) => number} */
  const sweep = (from, to) => (((to - from) % TWO_PI) + TWO_PI) % TWO_PI;

  /// The point of `entity` closest to `uv`.
  /**
   * @param {Entity} entity
   * @param {Uv} uv
   * @returns {Uv}
   */
  function nearestOnEntity(entity, uv) {
    if (entity.kind === "line") {
      const [ax, ay] = entity.p0;
      const [bx, by] = entity.p1;
      const lengthSquared = (bx - ax) ** 2 + (by - ay) ** 2;
      const t = lengthSquared
        ? Math.max(
            0,
            Math.min(1, ((uv[0] - ax) * (bx - ax) + (uv[1] - ay) * (by - ay)) / lengthSquared),
          )
        : 0;
      return [ax + t * (bx - ax), ay + t * (by - ay)];
    }
    const fromCentre = distance(uv, entity.c);
    const angle = fromCentre ? Math.atan2(uv[1] - entity.c[1], uv[0] - entity.c[0]) : 0;
    /** @type {Uv} */
    const onCircle = [
      entity.c[0] + entity.r * Math.cos(angle),
      entity.c[1] + entity.r * Math.sin(angle),
    ];
    if (entity.kind === "circle" || sweep(entity.a0, angle) <= sweep(entity.a0, entity.a1)) {
      return onCircle;
    }
    // Off the end of the arc: the nearer endpoint is the nearest part of it.
    const alone = { entities: [entity], constraints: [] };
    const start = pointOf(alone, `${entity.id}.p0`);
    const end = pointOf(alone, `${entity.id}.p1`);
    return distance(uv, start) <= distance(uv, end) ? start : end;
  }

  /** @type {(entity: Entity, uv: Uv) => number} */
  const distanceToEntity = (entity, uv) => distance(uv, nearestOnEntity(entity, uv));

  /// A point on a line, circle or arc within `radius` of `uv`: {entity, uv}.
  /**
   * @param {Sketch} sketch
   * @param {Uv} uv
   * @param {number} radius
   */
  function snapToCurve(sketch, uv, radius) {
    /** @type {{ entity: string, kind: EntityKind, uv: Uv, gap: number } | null} */
    let best = null;
    for (const entity of sketch.entities) {
      const onIt = nearestOnEntity(entity, uv);
      const gap = distance(onIt, uv);
      if (gap <= radius && (!best || gap < best.gap)) {
        best = { entity: entity.id, kind: entity.kind, uv: onIt, gap };
      }
    }
    return best;
  }

  /// A shown sketch axis within `radius` of `uv`. `axes` is a list of
  /// {ref, name}, `ref` being "axis_u" (the sketch's x) or "axis_v" (its y).
  /**
   * @param {SketchAxis[]} axes
   * @param {Uv} uv
   * @param {number} radius
   */
  function snapToAxis(axes, uv, radius) {
    /** @type {{ ref: string, name: string, uv: Uv, gap: number } | null} */
    let best = null;
    for (const axis of axes) {
      /** @type {Uv} */
      const onIt = axis.ref === "axis_u" ? [uv[0], 0] : [0, uv[1]];
      const gap = distance(onIt, uv);
      if (gap <= radius && (!best || gap < best.gap)) {
        best = { ref: axis.ref, name: axis.name, uv: onIt, gap };
      }
    }
    return best;
  }

  /// Where a click lands: a point if one is near, else the nearer of a curve
  /// and a shown axis, else the raw position. `reference` or `curve` says what
  /// it snapped to, and joining a new shape to it adds the matching constraint.
  /**
   * @param {Sketch} sketch
   * @param {Uv} uv
   * @param {number} radius
   * @param {SketchAxis[]} [axes]
   * @returns {Snapped}
   */
  function snap(sketch, uv, radius, axes = []) {
    const point = snapTarget(sketch, uv, radius);
    if (point) {
      return { uv: point.uv, reference: point.reference, curve: null };
    }
    const curve = snapToCurve(sketch, uv, radius);
    const axis = snapToAxis(axes, uv, radius);
    if (axis && (!curve || axis.gap < curve.gap)) {
      return { uv: axis.uv, reference: null, curve: axis.ref, label: `On ${axis.name}` };
    }
    if (curve) {
      return { uv: curve.uv, reference: null, curve: curve.entity, label: `On ${curve.kind}` };
    }
    return { uv, reference: null, curve: null };
  }

  /// What is under `uv`: a point if one is within `radius`, else the nearest
  /// entity within it, else null.
  /**
   * @param {Sketch} sketch
   * @param {Uv} uv
   * @param {number} radius
   * @returns {Hit | null}
   */
  function hit(sketch, uv, radius) {
    const point = snapTarget(sketch, uv, radius);
    if (point) {
      return { kind: "point", reference: point.reference };
    }
    /** @type {{ kind: "entity", reference: string, gap: number } | null} */
    let best = null;
    for (const entity of sketch.entities) {
      const gap = distanceToEntity(entity, uv);
      if (gap <= radius && (!best || gap < best.gap)) {
        best = { kind: "entity", reference: entity.id, gap };
      }
    }
    return best;
  }

  /// "horizontal" or "vertical" when `to` is within `toleranceDegrees` of that
  /// direction from `from`, else null. Drawing a line nearly level makes it level.
  /**
   * @param {Uv} from
   * @param {Uv} to
   * @param {number} toleranceDegrees
   */
  function alignment(from, to, toleranceDegrees) {
    const dx = Math.abs(to[0] - from[0]);
    const dy = Math.abs(to[1] - from[1]);
    if (dx + dy < 1e-9) {
      return null;
    }
    const tolerance = Math.tan((toleranceDegrees * Math.PI) / 180);
    if (dy <= dx * tolerance) {
      return "horizontal";
    }
    if (dx <= dy * tolerance) {
      return "vertical";
    }
    return null;
  }

  // --- Constraints and dimensions from a selection ------------------------

  /** @type {(sketch: Sketch, reference: string) => EntityKind} */
  const kindOf = (sketch, reference) => entityOf(sketch, entityIdOf(reference)).kind;
  /** @type {(sketch: Sketch, reference: string) => boolean} */
  const isLine = (sketch, reference) =>
    !isPointReference(reference) && kindOf(sketch, reference) === "line";
  /** @type {(sketch: Sketch, reference: string) => boolean} */
  const isCurve = (sketch, reference) =>
    !isPointReference(reference) && kindOf(sketch, reference) !== "line";

  /** @param {string[]} selection */
  const bothPoints = (selection) => selection.length === 2 && selection.every(isPointReference);
  /** @param {string[]} selection */
  const twoCurvesOrLines = (selection) =>
    selection.length === 2 && selection.every((reference) => !isPointReference(reference));

  /// For each constraint button, the constraint it makes of the selection, or
  /// an Error that says what to select instead.
  /** @type {Record<string, (sketch: Sketch, kind: ConstraintKind, selection: string[]) => Constraint>} */
  const CONSTRAINT_RULES = {
    coincident: (_sketch, kind, selection) =>
      bothPoints(selection)
        ? pair(kind, selection)
        : fail("Select two points to make them coincident"),
    horizontal: orientationRule,
    vertical: orientationRule,
    parallel: lineRule,
    perpendicular: lineRule,
    equal: (sketch, kind, selection) => {
      if (twoCurvesOrLines(selection)) {
        const kinds = selection.map((reference) => kindOf(sketch, reference));
        if ((kinds[0] === "line") === (kinds[1] === "line")) {
          return pair(kind, selection);
        }
      }
      return fail("Select two lines, or two circles or arcs, to make them equal");
    },
    tangent: (sketch, kind, selection) =>
      twoCurvesOrLines(selection) && selection.some((reference) => isCurve(sketch, reference))
        ? pair(kind, selection)
        : fail("Select a circle or arc and a line, circle or arc to make them tangent"),
    point_on: (_sketch, kind, selection) => {
      const [first = "", second = ""] = selection;
      const [point, curve] =
        selection.length === 2 && isPointReference(first) ? [first, second] : [second, first];
      if (
        selection.length === 2 &&
        isPointReference(point) &&
        !isPointReference(curve) &&
        curve !== entityIdOf(point)
      ) {
        return { kind, a: point, b: curve };
      }
      return fail("Select a point and a line, circle or arc to put it on");
    },
    symmetric: (sketch, kind, selection) => {
      const points = selection.filter(isPointReference);
      const lines = selection.filter((reference) => isLine(sketch, reference));
      const [a, b] = points;
      const [e] = lines;
      if (selection.length === 3 && a && b && e && points.length === 2 && lines.length === 1) {
        return { kind, a, b, e };
      }
      return fail("Select two points and a line to make the points mirror images across it");
    },
    fix: (_sketch, kind, selection) => {
      const [e] = selection;
      if (selection.length !== 1 || e === undefined) {
        return fail("Select one point or shape to fix");
      }
      return e === ORIGIN ? fail("The origin is already fixed") : { kind, e };
    },
  };

  /**
   * @param {Sketch} sketch
   * @param {ConstraintKind} kind
   * @param {string[]} selection
   * @returns {Constraint}
   */
  function orientationRule(sketch, kind, selection) {
    const [a] = selection;
    if (selection.length === 1 && a !== undefined && isLine(sketch, a)) {
      return { kind, e: a };
    }
    if (bothPoints(selection)) {
      return pair(kind, selection);
    }
    return fail(
      `Select a line, or two points, to make ${kind === "horizontal" ? "level" : "upright"}`,
    );
  }

  /**
   * @param {Sketch} sketch
   * @param {ConstraintKind} kind
   * @param {string[]} selection
   * @returns {Constraint}
   */
  function lineRule(sketch, kind, selection) {
    if (selection.length === 2 && selection.every((reference) => isLine(sketch, reference))) {
      return pair(kind, selection);
    }
    return fail(`Select two lines to make them ${kind}`);
  }

  /// The constraint `kind` applied to the selected references, or an Error
  /// that says what to select instead.
  /**
   * @param {Sketch} sketch
   * @param {string} kind
   * @param {string[]} selection
   * @returns {Constraint}
   */
  function constraintFor(sketch, kind, selection) {
    const rule = Object.hasOwn(CONSTRAINT_RULES, kind) ? CONSTRAINT_RULES[kind] : null;
    return rule
      ? rule(sketch, /** @type {ConstraintKind} */ (kind), selection)
      : fail(`unknown constraint '${kind}'`);
  }

  /// The constraints the button `kind` adds for the selection. Concentric and
  /// collinear are shorthands for constraints the solver already has: centres
  /// coincident, and both ends of one line on the other.
  /**
   * @param {Sketch} sketch
   * @param {string} kind
   * @param {string[]} selection
   * @returns {Constraint[]}
   */
  function constraintsFor(sketch, kind, selection) {
    const [first = "", second = ""] = selection;
    if (kind === "concentric") {
      if (selection.length === 2 && selection.every((reference) => isCurve(sketch, reference))) {
        return [{ kind: "coincident", a: `${first}.c`, b: `${second}.c` }];
      }
      return fail("Select two circles or arcs to give them one centre");
    }
    if (kind === "collinear") {
      if (selection.length === 2 && selection.every((reference) => isLine(sketch, reference))) {
        return [
          { kind: "point_on", a: `${second}.p0`, b: first },
          { kind: "point_on", a: `${second}.p1`, b: first },
        ];
      }
      return fail("Select two lines to put them on one line");
    }
    return [constraintFor(sketch, kind, selection)];
  }

  /// The dimension a selection can carry, with its current value so that
  /// accepting it unchanged moves nothing, and where to put its label. Null
  /// when the selection has none. Two points can be measured "aligned" (the
  /// straight distance, the default), "horizontal" or "vertical". Two lines
  /// that are both upright, or both level, are measured across: the gap
  /// between the edges. Any other two lines give their angle.
  /**
   * @param {Sketch} sketch
   * @param {string[]} selection
   * @param {string} [orientation]
   * @returns {Dimension | null}
   */
  function suggestDimension(sketch, selection, orientation = "aligned") {
    const [only] = selection;
    if (selection.length === 1 && only !== undefined && !isPointReference(only)) {
      return entityDimension(entityOf(sketch, only));
    }
    if (bothPoints(selection)) {
      return pointsDimension(sketch, selection, orientation);
    }
    if (selection.length === 2 && selection.every((reference) => isLine(sketch, reference))) {
      const [one, two] = selection;
      return linesDimension(lineOf(sketch, one), lineOf(sketch, two));
    }
    return null;
  }

  /** @type {(a: Uv, b: Uv) => Uv} */
  const midpoint = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

  /// A distance along one axis from the lower of the two points to the higher,
  /// so its value is positive. `references` name the points `at` holds.
  /**
   * @param {"distance_x" | "distance_y"} kind
   * @param {string[]} references
   * @param {[Uv, Uv]} at
   * @returns {Dimension}
   */
  function axisDistance(kind, references, at) {
    const axis = kind === "distance_x" ? 0 : 1;
    const [a, b] = at;
    const [first, second] = a[axis] <= b[axis] ? references : [references[1], references[0]];
    if (first === undefined || second === undefined) {
      return fail("a distance needs two points");
    }
    return {
      constraint: { kind, a: first, b: second, value: Math.abs(b[axis] - a[axis]) },
      anchor: midpoint(a, b),
    };
  }

  /// A line's length, a circle's diameter or an arc's radius.
  /**
   * @param {Entity} entity
   * @returns {Dimension}
   */
  function entityDimension(entity) {
    if (entity.kind === "line") {
      return {
        constraint: {
          kind: "distance",
          a: `${entity.id}.p0`,
          b: `${entity.id}.p1`,
          value: distance(entity.p0, entity.p1),
        },
        anchor: midpoint(entity.p0, entity.p1),
      };
    }
    if (entity.kind === "circle") {
      return {
        constraint: { kind: "diameter", e: entity.id, value: entity.r * 2 },
        anchor: entity.c,
      };
    }
    return { constraint: { kind: "radius", e: entity.id, value: entity.r }, anchor: entity.c };
  }

  /**
   * @param {Sketch} sketch
   * @param {string[]} selection
   * @param {string} orientation
   * @returns {Dimension}
   */
  function pointsDimension(sketch, selection, orientation) {
    const [a, b] = selection;
    /** @type {[Uv, Uv]} */
    const at = [pointOf(sketch, a), pointOf(sketch, b)];
    if (orientation === "horizontal") {
      return axisDistance("distance_x", selection, at);
    }
    if (orientation === "vertical") {
      return axisDistance("distance_y", selection, at);
    }
    return {
      constraint: { kind: "distance", ...(a && b ? { a, b } : {}), value: distance(at[0], at[1]) },
      anchor: midpoint(at[0], at[1]),
    };
  }

  /// The gap between two upright or two level lines, or else their angle.
  /**
   * @param {LineEntity} one
   * @param {LineEntity} two
   * @returns {Dimension}
   */
  function linesDimension(one, two) {
    /** @type {Uv} */
    const d1 = [one.p1[0] - one.p0[0], one.p1[1] - one.p0[1]];
    /** @type {Uv} */
    const d2 = [two.p1[0] - two.p0[0], two.p1[1] - two.p0[1]];
    /** @param {Uv} d */
    const upright = (d) => Math.abs(d[0]) < 1e-6 * Math.max(1, Math.abs(d[1]));
    /** @param {Uv} d */
    const level = (d) => Math.abs(d[1]) < 1e-6 * Math.max(1, Math.abs(d[0]));
    const ends = [`${one.id}.p0`, `${two.id}.p0`];
    if (upright(d1) && upright(d2)) {
      return axisDistance("distance_x", ends, [one.p0, two.p0]);
    }
    if (level(d1) && level(d2)) {
      return axisDistance("distance_y", ends, [one.p0, two.p0]);
    }
    // planegcs measures the angle counter-clockwise from the first line to the second.
    const degrees =
      (Math.atan2(d1[0] * d2[1] - d1[1] * d2[0], d1[0] * d2[0] + d1[1] * d2[1]) * 180) / Math.PI;
    return {
      constraint: { kind: "angle", a: one.id, b: two.id, value: degrees },
      anchor: midpoint(one.p1, two.p1),
    };
  }

  /// The references a dimension constraint measures, for suggestDimension.
  /**
   * @param {Constraint} constraint
   * @returns {string[]}
   */
  function dimensionReferences(constraint) {
    if (["distance", "distance_x", "distance_y", "angle"].includes(constraint.kind)) {
      return [constraint.a, constraint.b].filter((reference) => reference !== undefined);
    }
    return constraint.e ? [constraint.e] : [];
  }

  /// Where a dimension constraint's label sits, in [u, v]. Null for constraints without one.
  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   */
  function dimensionAnchor(sketch, constraint) {
    const suggestion = suggestDimension(sketch, dimensionReferences(constraint));
    // A distance between a line's own two ends is drawn on the line.
    return suggestion ? suggestion.anchor : null;
  }

  /// A point on `reference` to hang a glyph on: a point is itself, a line is its
  /// middle, a circle or arc is a spot on its curve.
  /**
   * @param {Sketch} sketch
   * @param {string | undefined} reference
   * @returns {Uv}
   */
  function referenceAnchor(sketch, reference) {
    if (
      reference === undefined ||
      reference === ORIGIN ||
      !(reference.includes(".") || sketch.entities.some((item) => item.id === reference))
    ) {
      return [0, 0];
    }
    if (isPointReference(reference)) {
      return pointOf(sketch, reference);
    }
    const entity = entityOf(sketch, reference);
    if (entity.kind === "line") {
      return [(entity.p0[0] + entity.p1[0]) / 2, (entity.p0[1] + entity.p1[1]) / 2];
    }
    const angle =
      entity.kind === "arc"
        ? (entity.a0 + (entity.a1 > entity.a0 ? entity.a1 : entity.a1 + TWO_PI)) / 2
        : Math.PI / 4;
    return [entity.c[0] + entity.r * Math.cos(angle), entity.c[1] + entity.r * Math.sin(angle)];
  }

  /// Where the glyphs of a constraint that has no value sit, in [u, v]: one
  /// beside each shape it ties together, or one for a constraint on a single
  /// thing. Dimensions have a label instead (see `dimensionAnchor`).
  /**
   * @param {Sketch} sketch
   * @param {Constraint} constraint
   * @returns {Uv[]}
   */
  function glyphAnchors(sketch, constraint) {
    /** @param {string | undefined} reference */
    const anchor = (reference) => referenceAnchor(sketch, reference);
    switch (constraint.kind) {
      case "coincident":
      case "point_on":
        return [anchor(constraint.a)];
      case "horizontal":
      case "vertical":
        if (constraint.e) {
          return [anchor(constraint.e)];
        }
        return [
          [
            (anchor(constraint.a)[0] + anchor(constraint.b)[0]) / 2,
            (anchor(constraint.a)[1] + anchor(constraint.b)[1]) / 2,
          ],
        ];
      case "fix":
        return [anchor(constraint.e)];
      default:
        return referencesOf(constraint).map(anchor);
    }
  }

  /** @type {(a: Sketch, b: Sketch) => boolean} */
  const sameSketch = (a, b) =>
    JSON.stringify([a.entities, a.constraints]) === JSON.stringify([b.entities, b.constraints]);

  /// A feature the document accepts: `plane` as the viewer holds it (a name or
  /// {origin, normal, x_dir}) plus the sketch.
  /**
   * @param {unknown} plane
   * @param {Sketch} sketch
   */
  function toFeature(plane, sketch) {
    return { plane, entities: copy(sketch.entities), constraints: copy(sketch.constraints) };
  }

  const api = {
    emptySketch,
    nextId,
    addReference,
    mirrorEntities,
    addFillet,
    lineEndsAt,
    suggestFilletRadius,
    toggleConstruction,
    addLine,
    addCircle,
    addArc,
    addRectangle,
    addCenterRectangle,
    centreOn,
    addPolygon,
    addSlot,
    slotRadius,
    exitDirection,
    tangentArcThrough,
    addTangentArc,
    addCircleThrough,
    pointOnSketch,
    arcThrough,
    circumcircle,
    connect,
    join,
    snap,
    nextConstraintId,
    withConstraintIds,
    withConstraint,
    replaceConstraint,
    removeConstraint,
    removeConstraintById,
    indexOfConstraint,
    constraintEntities,
    describeConstraint,
    glyphAnchors,
    sameSketch,
    deleteEntities,
    snapTarget,
    snapToCurve,
    distanceToEntity,
    hit,
    alignment,
    constraintFor,
    constraintsFor,
    suggestDimension,
    dimensionAnchor,
    toFeature,
    isPointReference,
    entityIdOf,
    ORIGIN,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.SketchModel = api;
  }
})(globalThis);
