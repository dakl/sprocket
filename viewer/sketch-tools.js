// Trim, Extend and Offset: the sketch edits that cut, lengthen and copy curves.
//
// Pure like sketch-model.js: each function takes a sketch ({entities,
// constraints}) and returns a new one, or throws an Error that says why not.
// sketcher.js turns clicks into calls and hands the result to the solver.
//
// A cut end stays on what cut it (a point_on constraint). Anything that held
// the moved end, and any dimension on the shape, is dropped, because it no
// longer says what the shape is.
((root) => {
  const TWO_PI = 2 * Math.PI;
  const EPS = 1e-6;
  const model = () =>
    typeof module !== "undefined" && module.exports
      ? require("./sketch-model.js")
      : root.SketchModel;
  const solver = () =>
    typeof module !== "undefined" && module.exports
      ? require("./sketch-solver.js")
      : root.SketchSolver;
  const copy = (value) => JSON.parse(JSON.stringify(value));
  const distance = ([ax, ay], [bx, by]) => Math.hypot(bx - ax, by - ay);
  const sweep = (from, to) => (((to - from) % TWO_PI) + TWO_PI) % TWO_PI;
  const fail = (message) => {
    throw new Error(message);
  };

  const VALUE_KINDS = ["distance", "distance_x", "distance_y", "radius", "diameter", "angle"];
  // Constraints on a whole shape that still hold for a shorter piece of it.
  const KEEPS = {
    line: ["horizontal", "vertical", "parallel", "perpendicular"],
    arc: ["radius", "diameter", "equal"],
    circle: ["radius", "diameter", "equal"],
  };

  const entityOf = (sketch, id) => sketch.entities.find((entity) => entity.id === id);
  const idOf = (reference) => reference.split(".")[0];
  const pointOf = (sketch, reference) => solver().pointOf(sketch, reference);
  const arcSpan = (arc) => Math.min(TWO_PI, Math.max(0, arc.a1 - arc.a0));
  const angleAt = (centre, point) => Math.atan2(point[1] - centre[1], point[0] - centre[0]);
  const onCircle = (centre, radius, angle) => [
    centre[0] + radius * Math.cos(angle),
    centre[1] + radius * Math.sin(angle),
  ];

  // --- Intersections ------------------------------------------------------

  /// Where the segments [a, b] and [c, d] cross. With `infiniteFirst` the first is endless.
  function lineLine([a, b], [c, d], infiniteFirst) {
    const [rx, ry] = [b[0] - a[0], b[1] - a[1]];
    const [sx, sy] = [d[0] - c[0], d[1] - c[1]];
    const cross = rx * sy - ry * sx;
    if (Math.abs(cross) < 1e-12) {
      return [];
    }
    const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / cross;
    const u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / cross;
    const slack = EPS / Math.max(Math.hypot(sx, sy), EPS);
    if (u < -slack || u > 1 + slack) {
      return [];
    }
    if (
      !infiniteFirst &&
      (t < -EPS / Math.max(Math.hypot(rx, ry), EPS) ||
        t > 1 + EPS / Math.max(Math.hypot(rx, ry), EPS))
    ) {
      return [];
    }
    return [[a[0] + t * rx, a[1] + t * ry]];
  }

  /// The line a-b against the full circle. Points off the segment are dropped unless `infinite`.
  function lineCircle([a, b], { c: centre, r: radius }, infinite) {
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const [fx, fy] = [a[0] - centre[0], a[1] - centre[1]];
    const A = dx * dx + dy * dy;
    if (A < 1e-18) {
      return [];
    }
    const B = 2 * (fx * dx + fy * dy);
    const C = fx * fx + fy * fy - radius * radius;
    const discriminant = B * B - 4 * A * C;
    if (discriminant < -1e-9) {
      return [];
    }
    const spread = Math.sqrt(Math.max(0, discriminant));
    const ts = spread < 1e-7 ? [-B / (2 * A)] : [(-B - spread) / (2 * A), (-B + spread) / (2 * A)];
    const slack = EPS / Math.sqrt(A);
    return ts
      .filter((t) => infinite || (t >= -slack && t <= 1 + slack))
      .map((t) => [a[0] + t * dx, a[1] + t * dy]);
  }

  function circleCircle(c1, r1, c2, r2) {
    const gap = distance(c1, c2);
    if (gap < 1e-9 || gap > r1 + r2 + 1e-9 || gap < Math.abs(r1 - r2) - 1e-9) {
      return [];
    }
    const along = (r1 * r1 - r2 * r2 + gap * gap) / (2 * gap);
    const height = Math.sqrt(Math.max(0, r1 * r1 - along * along));
    const foot = [c1[0] + (along * (c2[0] - c1[0])) / gap, c1[1] + (along * (c2[1] - c1[1])) / gap];
    if (height < 1e-7) {
      return [foot];
    }
    const [ox, oy] = [(-(c2[1] - c1[1]) * height) / gap, ((c2[0] - c1[0]) * height) / gap];
    return [
      [foot[0] + ox, foot[1] + oy],
      [foot[0] - ox, foot[1] - oy],
    ];
  }

  const onArc = (arc, point) =>
    arc.kind !== "arc" ||
    sweep(arc.a0, angleAt(arc.c, point)) <= arcSpan(arc) + EPS / Math.max(arc.r, EPS);

  /// Where `first` meets `second`. With `extendFirst`, a line is taken as endless and an arc as its whole circle.
  function intersections(_sketch, first, second, extendFirst) {
    if (first.kind === "line" && second.kind === "line") {
      return lineLine([first.p0, first.p1], [second.p0, second.p1], extendFirst);
    }
    if (first.kind === "line") {
      return lineCircle([first.p0, first.p1], second, extendFirst).filter((point) =>
        onArc(second, point),
      );
    }
    if (second.kind === "line") {
      return lineCircle([second.p0, second.p1], first, false).filter(
        (point) => extendFirst || onArc(first, point),
      );
    }
    return circleCircle(first.c, first.r, second.c, second.r).filter(
      (point) => onArc(second, point) && (extendFirst || onArc(first, point)),
    );
  }

  // --- Which constraints survive a cut ----------------------------------------

  const mentions = (constraint, id) =>
    ["a", "b", "e"].some((key) => constraint[key] && idOf(constraint[key]) === id);
  const mentionsPoint = (constraint, reference) =>
    ["a", "b", "e"].some((key) => constraint[key] === reference);

  /// The constraints of `sketch` that still make sense once the shape `id` has
  /// lost the points `moved` (references like "e1.p1"): everything that does not
  /// touch the shape, constraints on its other points, and the whole-shape ones
  /// in KEEPS. A dimension that reads the shape's own ends goes.
  function surviving(sketch, id, moved) {
    const { kind } = entityOf(sketch, id);
    return sketch.constraints.filter((constraint) => {
      if (!mentions(constraint, id)) {
        return true;
      }
      if (moved.some((reference) => mentionsPoint(constraint, reference))) {
        return false;
      }
      const wholeShape = ["a", "b", "e"].some((key) => constraint[key] === id);
      if (wholeShape) {
        return KEEPS[kind].includes(constraint.kind);
      }
      const ownPoints = ["a", "b", "e"].filter(
        (key) => constraint[key] && idOf(constraint[key]) === id,
      ).length;
      return !(
        (VALUE_KINDS.includes(constraint.kind) && ownPoints > 1) ||
        (["horizontal", "vertical"].includes(constraint.kind) && ownPoints > 1)
      );
    });
  }

  function tie(sketch, kind, fields) {
    sketch.constraints.push({ kind, ...fields, id: model().nextConstraintId(sketch) });
  }

  // --- Trim ---------------------------------------------------------------------

  /// Where along `target` each of its crossings with the other shapes lies:
  /// [{at, point, cutter}] sorted by `at`, with `at` 0..1 on a line and 0..span
  /// of an arc, or an angle from `a0` round a circle. A crossing that sits on
  /// an end of the shape is not one.
  function crossings(sketch, target) {
    const found = sketch.entities
      .filter((other) => other.id !== target.id)
      .flatMap((other) =>
        intersections(sketch, target, other, false).map((point) => ({
          at: positionOn(target, point),
          point,
          cutter: other.id,
        })),
      );
    found.sort((x, y) => x.at - y.at);
    const length = target.kind === "line" ? distance(target.p0, target.p1) : target.r;
    const slack = EPS / Math.max(length, EPS);
    const top = spanOf(target);
    return found
      .filter((crossing, index) => index === 0 || crossing.at - found[index - 1].at > slack)
      .filter(
        (crossing) =>
          target.kind === "circle" || (crossing.at > slack && crossing.at < top - slack),
      );
  }

  /// Where `point` lies along `target`: 0..1 on a line, an angle from `a0` on
  /// an arc, or from 0 round a circle.
  function positionOn(target, point) {
    if (target.kind === "line") {
      return parameterOnLine(target, point);
    }
    return sweep(target.kind === "arc" ? target.a0 : 0, angleAt(target.c, point));
  }

  /// The top of positionOn's range for `target`.
  function spanOf(target) {
    if (target.kind === "line") {
      return 1;
    }
    return target.kind === "arc" ? arcSpan(target) : TWO_PI;
  }

  function parameterOnLine(line, point) {
    const [dx, dy] = [line.p1[0] - line.p0[0], line.p1[1] - line.p0[1]];
    return ((point[0] - line.p0[0]) * dx + (point[1] - line.p0[1]) * dy) / (dx * dx + dy * dy);
  }

  /// Sets an arc's start to the angle of `point`, keeping `target`'s end.
  function startArcAt(entity, target, point) {
    entity.a0 = angleAt(target.c, point);
    entity.a1 = target.a1;
    while (entity.a1 <= entity.a0) {
      entity.a1 += TWO_PI;
    }
  }

  /// Removes the piece of the line, arc or circle `id` that `uv` is on, between the
  /// shapes that cross it. With no crossing the whole shape goes. A piece in the
  /// middle splits the shape in two. Returns {sketch, ids} with the ids that now
  /// hold what was left, or throws.
  function trimEntity(sketch, id, uv) {
    const target = trimmable(sketch, id);
    const hits = crossings(sketch, target);
    if (hits.length === 0) {
      const gone = model().deleteEntities(sketch, [id]);
      return { sketch: gone, ids: [] };
    }
    const next = copy(sketch);
    const clickAt =
      target.kind === "line"
        ? Math.max(0, Math.min(1, parameterOnLine(target, uv)))
        : positionOn(target, uv);
    const before = [...hits].reverse().find((hit) => hit.at <= clickAt) || null;
    const after = hits.find((hit) => hit.at > clickAt) || null;
    if (target.kind === "circle") {
      return trimCircle(next, target, hits, { before, after });
    }
    if (before && after) {
      return splitAt(next, target, before, after);
    }
    if (!(before || after)) {
      fail("Nothing to trim there");
    }
    return cutBack(next, target, { before, after });
  }

  function trimmable(sketch, id) {
    const target = entityOf(sketch, id);
    if (!target) {
      fail("Nothing to trim there");
    }
    if (target.reference) {
      fail("A projected reference is locked, so it cannot be trimmed");
    }
    return target;
  }

  /// The piece between two neighbouring crossings goes; the rest is an arc from the far end back round.
  function trimCircle(next, target, hits, { before, after }) {
    if (hits.length < 2) {
      fail("A circle needs two crossings before part of it can be trimmed");
    }
    const { id } = target;
    const from = before || hits.at(-1);
    const to = after || hits[0];
    const start = angleAt(target.c, to.point);
    let end = angleAt(target.c, from.point);
    while (end <= start) {
      end += TWO_PI;
    }
    next.constraints = surviving(next, id, []);
    Object.assign(entityOf(next, id), { kind: "arc", a0: start, a1: end });
    tie(next, "point_on", { a: `${id}.p0`, b: to.cutter });
    tie(next, "point_on", { a: `${id}.p1`, b: from.cutter });
    return { sketch: next, ids: [id] };
  }

  /// One end is cut back to a crossing: `after` cuts the start, `before` cuts the end.
  function cutBack(next, target, { before, after }) {
    const { id } = target;
    const entity = entityOf(next, id);
    const end = after ? "p0" : "p1";
    const cut = after || before;
    next.constraints = surviving(next, id, [`${id}.${end}`]);
    if (target.kind === "line") {
      entity[end] = cut.point;
    } else if (end === "p0") {
      startArcAt(entity, target, cut.point);
    } else {
      entity.a1 = target.a0 + cut.at;
    }
    tie(next, "point_on", { a: `${id}.${end}`, b: cut.cutter });
    return { sketch: next, ids: [id] };
  }

  /// Split: this id keeps the part up to `before`, a new shape takes the part from `after`.
  function splitAt(next, target, before, after) {
    const { id } = target;
    const secondId = model().nextId(next);
    const second = secondPiece(target, after, secondId);
    const oldEnd = `${id}.p1`;
    const carried = next.constraints.filter((constraint) => mentionsPoint(constraint, oldEnd));
    const copies = next.constraints.filter(
      (constraint) =>
        target.kind === "line" &&
        KEEPS.line.includes(constraint.kind) &&
        ["a", "b", "e"].some((key) => constraint[key] === id),
    );
    next.constraints = surviving(next, id, [oldEnd]);
    const entity = entityOf(next, id);
    if (target.kind === "line") {
      entity.p1 = before.point;
    } else {
      entity.a1 = target.a0 + before.at;
    }
    next.entities.push(second);
    for (const constraint of carried) {
      // A dimension or a level that read both ends of the shape does not carry over.
      const ownRefs = ["a", "b", "e"].filter(
        (key) => constraint[key] && idOf(constraint[key]) === id,
      ).length;
      if (ownRefs < 2) {
        next.constraints.push(renamed(next, constraint, oldEnd, `${secondId}.p1`));
      }
    }
    for (const constraint of copies) {
      next.constraints.push(renamed(next, constraint, id, secondId));
    }
    if (target.kind === "arc") {
      tie(next, "coincident", { a: `${id}.c`, b: `${secondId}.c` });
      tie(next, "equal", { a: id, b: secondId });
    }
    tie(next, "point_on", { a: `${id}.p1`, b: before.cutter });
    tie(next, "point_on", { a: `${secondId}.p0`, b: after.cutter });
    return { sketch: next, ids: [id, secondId] };
  }

  /// The far piece of a split shape, from the crossing `after` to its old end.
  function secondPiece(target, after, secondId) {
    const second = { id: secondId, kind: target.kind };
    if (target.construction) {
      second.construction = true;
    }
    if (target.kind === "line") {
      return Object.assign(second, { p0: after.point, p1: [...target.p1] });
    }
    Object.assign(second, {
      c: [...target.c],
      r: target.r,
      a0: angleAt(target.c, after.point),
      a1: target.a1,
    });
    while (second.a1 <= second.a0) {
      second.a1 += TWO_PI;
    }
    return second;
  }

  /// A copy of `constraint` with a new id, naming `to` where it named `from`.
  function renamed(sketch, constraint, from, to) {
    const result = { ...constraint, id: model().nextConstraintId(sketch) };
    for (const key of ["a", "b", "e"]) {
      if (result[key] === from) {
        result[key] = to;
      }
    }
    return result;
  }

  // --- Extend -------------------------------------------------------------------

  /// Lengthens the end of the line or arc `id` that is nearer `uv`, to the first
  /// shape in its way. Throws when nothing is there to reach.
  function extendEntity(sketch, id, uv) {
    const target = entityOf(sketch, id);
    if (!target || target.kind === "circle") {
      fail("Click a line or an arc");
    }
    if (target.reference) {
      fail("A projected reference is locked, so it cannot be extended");
    }
    const ends = ["p0", "p1"].map((name) => pointOf(sketch, `${id}.${name}`));
    const end = distance(uv, ends[0]) <= distance(uv, ends[1]) ? "p0" : "p1";
    const best = firstInWay(sketch, target, end);
    if (!best) {
      fail("Nothing in the way: there is no shape for it to reach");
    }
    const next = copy(sketch);
    next.constraints = surviving(next, id, [`${id}.${end}`]);
    moveEnd(entityOf(next, id), target, end, best.point);
    tie(next, "point_on", { a: `${id}.${end}`, b: best.cutter });
    return { sketch: next, id, end };
  }

  /// Moves the end `end` of `entity`, a copy of `target`, out to `point`.
  function moveEnd(entity, target, end, point) {
    if (target.kind === "line") {
      entity[end] = point;
    } else if (end === "p0") {
      startArcAt(entity, target, point);
    } else {
      entity.a1 = angleAt(target.c, point);
      while (entity.a1 <= entity.a0) {
        entity.a1 += TWO_PI;
      }
    }
  }

  /// The nearest crossing past the end `end` of `target`: {gap, point, cutter},
  /// or null when there is none.
  function firstInWay(sketch, target, end) {
    const reached = sketch.entities
      .filter((item) => item.id !== target.id)
      .flatMap((other) =>
        intersections(sketch, target, other, true).map((point) => ({
          gap: reachTo(target, end, point),
          point,
          cutter: other.id,
        })),
      )
      .filter((hit) => hit.gap > EPS && hit.gap < Number.POSITIVE_INFINITY);
    // The first of equal gaps wins, as it did in a scan with a strict "<".
    return reached.reduce((best, hit) => (best && best.gap <= hit.gap ? best : hit), null);
  }

  /// How far the end `end` of `target` has to grow to reach `point`.
  function reachTo(target, end, point) {
    if (target.kind === "line") {
      const t = parameterOnLine(target, point);
      return (end === "p1" ? t - 1 : -t) * distance(target.p0, target.p1);
    }
    const angle = angleAt(target.c, point);
    const gap = (end === "p1" ? sweep(target.a1, angle) : sweep(angle, target.a0)) * target.r;
    // Past the far end of the arc is the arc itself, not an extension.
    return gap > (TWO_PI - arcSpan(target)) * target.r - EPS ? Number.POSITIVE_INFINITY : gap;
  }

  // --- Offset -------------------------------------------------------------------

  function endsOf(entity) {
    if (entity.kind === "line") {
      return [entity.p0, entity.p1];
    }
    if (entity.kind === "arc") {
      return [onCircle(entity.c, entity.r, entity.a0), onCircle(entity.c, entity.r, entity.a1)];
    }
    return [];
  }

  /// The shapes joined end to end with `startId`, in order, each as {id, reversed}
  /// (walked from its p1 to its p0), and whether the chain closes on itself.
  function chainOf(sketch, startId) {
    const start = entityOf(sketch, startId);
    if (!start || start.reference) {
      fail("Click a line, an arc or a circle to offset");
    }
    if (start.kind === "circle") {
      return { links: [{ id: startId, reversed: false }], closed: false };
    }
    const candidates = sketch.entities.filter(
      (entity) =>
        entity.kind !== "circle" &&
        !entity.reference &&
        Boolean(entity.construction) === Boolean(start.construction),
    );
    const used = new Set([startId]);
    const walk = (from) => {
      const links = [];
      let at = from;
      for (;;) {
        const joined = candidates.filter(
          (item) => !used.has(item.id) && endsOf(item).some((end) => distance(end, at) < EPS),
        );
        if (joined.length !== 1) {
          return links;
        }
        const [link] = joined;
        const [first, last] = endsOf(link);
        const reversed = distance(last, at) < EPS && distance(first, at) >= EPS;
        used.add(link.id);
        links.push({ id: link.id, reversed });
        at = reversed ? first : last;
      }
    };
    const [startFirst, startLast] = endsOf(start);
    const forward = walk(startLast);
    const lastLink = forward.at(-1);
    let closed = false;
    if (lastLink) {
      const [first, last] = endsOf(entityOf(sketch, lastLink.id));
      const exit = lastLink.reversed ? first : last;
      closed = distance(exit, startFirst) < EPS;
    }
    const backward = closed ? [] : walk(startFirst);
    const links = [
      ...backward.reverse().map((link) => ({ id: link.id, reversed: !link.reversed })),
      { id: startId, reversed: false },
      ...forward,
    ];
    return { links, closed };
  }

  /// Which side of `startId` the point `uv` is on: 1 for the left of its walk
  /// (inside an arc or a circle), -1 for the right. 0 when it is on the shape.
  function sideOf(sketch, startId, uv) {
    const entity = entityOf(sketch, startId);
    const side =
      entity.kind === "line"
        ? (entity.p1[0] - entity.p0[0]) * (uv[1] - entity.p0[1]) -
          (entity.p1[1] - entity.p0[1]) * (uv[0] - entity.p0[0])
        : entity.r - distance(uv, entity.c);
    return Math.abs(side) < 1e-12 ? 0 : Math.sign(side);
  }

  /// A copy of the chain through `startId`, moved `amount` to the left of its walk
  /// (negative: the right). The corners are where the moved shapes meet, so a
  /// rectangle moves out to a bigger one. Copies are parallel to what they copy
  /// (arcs and circles keep the centre and get a radius), and are not dimensioned
  /// from the originals. Returns {sketch, ids} or throws.
  function offsetChain(sketch, startId, amount) {
    if (!Number.isFinite(amount) || Math.abs(amount) < EPS) {
      fail("The offset must not be zero");
    }
    const { links, closed } = chainOf(sketch, startId);
    const pieces = links.map((link) => {
      const entity = entityOf(sketch, link.id);
      const [first, last] = endsOf(entity);
      const piece = {
        link,
        entity,
        entry: link.reversed ? last : first,
        exit: link.reversed ? first : last,
        curve: offsetCurve(entity, link, amount),
      };
      piece.naturalEntry = naturalEnd(piece, "entry");
      piece.naturalExit = naturalEnd(piece, "exit");
      return piece;
    });
    const count = pieces.length;
    const joints = [];
    for (let index = 0; index < (closed ? count : count - 1); index += 1) {
      joints[index] = cornerOf(pieces[index], pieces[(index + 1) % count], amount);
    }
    const next = copy(sketch);
    const created = pieces.map((piece, index) => {
      const open = !closed;
      const entry = open && index === 0 ? piece.naturalEntry : joints[(index - 1 + count) % count];
      const exit = open && index === count - 1 ? piece.naturalExit : joints[index];
      const made = offsetEntity(piece, model().nextId(next), entry, exit);
      next.entities.push(made.fresh);
      return {
        id: made.fresh.id,
        inName: made.inName,
        outName: made.outName,
        from: piece.entity.id,
      };
    });
    tieOffsets(next, sketch, created, closed);
    return { sketch: next, ids: created.map((item) => item.id) };
  }

  /// The curve a shape moves to: {kind: "line", a, b} or {kind: "circle", c, r}.
  function offsetCurve(entity, link, amount) {
    if (entity.kind === "line") {
      const [a, b] = link.reversed ? [entity.p1, entity.p0] : [entity.p0, entity.p1];
      const length = distance(a, b);
      if (length < EPS) {
        fail("A line with no length cannot be offset");
      }
      const normal = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
      return {
        kind: "line",
        a: [a[0] + normal[0] * amount, a[1] + normal[1] * amount],
        b: [b[0] + normal[0] * amount, b[1] + normal[1] * amount],
      };
    }
    // Walked counter-clockwise the centre is on the left, so a left move shrinks the radius.
    const r = entity.r + (link.reversed ? amount : -amount);
    if (r < EPS) {
      fail("The offset is bigger than the radius of an arc in it");
    }
    return { kind: "circle", c: [...entity.c], r };
  }

  /// The natural end ("entry" or "exit") of a moved curve, where a corner has
  /// no partner or the curves only touch. Null for a circle.
  function naturalEnd(piece, which) {
    const original = piece[which];
    if (!original) {
      return null;
    }
    const { curve } = piece;
    if (curve.kind === "line") {
      return which === "entry" ? curve.a : curve.b;
    }
    return onCircle(curve.c, curve.r, angleAt(piece.entity.c, original));
  }

  const asEntity = (curve, id) =>
    curve.kind === "line"
      ? { id, kind: "line", p0: curve.a, p1: curve.b }
      : { id, kind: "circle", c: curve.c, r: curve.r };

  /// Where the moved curves of `piece` and the one after it meet.
  function cornerOf(piece, following, amount) {
    const [first, second] = [piece.curve, following.curve];
    const guess = [
      (piece.naturalExit[0] + following.naturalEntry[0]) / 2,
      (piece.naturalExit[1] + following.naturalEntry[1]) / 2,
    ];
    if (first.kind === "line" && second.kind === "line") {
      return lineInfinite(first, second) || guess;
    }
    // The endless line goes first, so it is not cut to its length.
    const [line, other] =
      first.kind === "line" || second.kind !== "line" ? [first, second] : [second, first];
    const best = intersections({ entities: [] }, asEntity(line, "x"), asEntity(other, "y"), true)
      // The first of equal distances wins, as it did in a scan with a strict "<".
      .reduce(
        (found, point) =>
          found && distance(found, guess) <= distance(point, guess) ? found : point,
        null,
      );
    // Two curves that only touch, as a line and the arc it is tangent to do, have no crossing to find.
    return best && distance(best, guess) < Math.abs(amount) * 3 + EPS ? best : guess;
  }

  /// The moved copy of one piece, from `entry` to `exit`: {fresh, inName, outName},
  /// the names of its ends where the walk enters and leaves it.
  function offsetEntity({ entity, link, curve }, id, entry, exit) {
    const fresh = { id, kind: entity.kind };
    if (entity.construction) {
      fresh.construction = true;
    }
    if (entity.kind === "line") {
      return { fresh: Object.assign(fresh, { p0: entry, p1: exit }), inName: "p0", outName: "p1" };
    }
    Object.assign(fresh, { c: curve.c, r: curve.r });
    if (entity.kind === "circle") {
      return { fresh, inName: "p0", outName: "p1" };
    }
    const [a, b] = [angleAt(curve.c, entry), angleAt(curve.c, exit)];
    // Walked clockwise, the stored (counter-clockwise) arc starts at the exit.
    Object.assign(fresh, link.reversed ? { a0: b, a1: a } : { a0: a, a1: b });
    while (fresh.a1 <= fresh.a0) {
      fresh.a1 += TWO_PI;
    }
    return link.reversed
      ? { fresh, inName: "p1", outName: "p0" }
      : { fresh, inName: "p0", outName: "p1" };
  }

  /// Ties each copy to its original, and joins neighbouring copies.
  function tieOffsets(next, sketch, created, closed) {
    for (const [index, item] of created.entries()) {
      const entity = entityOf(next, item.id);
      if (entity.kind === "line") {
        tie(next, "parallel", { a: item.from, b: item.id });
      } else {
        tie(next, "coincident", { a: `${item.from}.c`, b: `${item.id}.c` });
        tie(next, "radius", { e: item.id, value: Math.round(entity.r * 1e6) / 1e6 });
      }
      const following = created[index + 1] || (closed ? created[0] : null);
      if (following && created.length > 1) {
        joinOffsets(next, sketch, item, following);
      }
    }
  }

  function joinOffsets(next, sketch, item, following) {
    tie(next, "coincident", {
      a: `${item.id}.${item.outName}`,
      b: `${following.id}.${following.inName}`,
    });
    // A smooth join stays smooth.
    const smooth = sketch.constraints.some(
      (constraint) =>
        constraint.kind === "tangent" &&
        [item.from, following.from].every((id) => [constraint.a, constraint.b].includes(id)),
    );
    if (smooth) {
      tie(next, "tangent", { a: item.id, b: following.id });
    }
  }

  /// Where two endless lines {a, b} meet, or null when they are parallel.
  function lineInfinite(first, second) {
    const [rx, ry] = [first.b[0] - first.a[0], first.b[1] - first.a[1]];
    const [sx, sy] = [second.b[0] - second.a[0], second.b[1] - second.a[1]];
    const cross = rx * sy - ry * sx;
    if (Math.abs(cross) < 1e-9 * Math.hypot(rx, ry) * Math.hypot(sx, sy)) {
      return null;
    }
    const t = ((second.a[0] - first.a[0]) * sy - (second.a[1] - first.a[1]) * sx) / cross;
    return [first.a[0] + t * rx, first.a[1] + t * ry];
  }

  const api = { trimEntity, extendEntity, offsetChain, chainOf, sideOf, intersections };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.SketchTools = api;
  }
})(globalThis);
