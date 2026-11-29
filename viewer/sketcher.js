const SKETCHER_BASED_ON_REVISION = /based on revision/;

// The sketch editor: drawing tools, dimensions, constraints and dragging, on a
// plane in the 3D view.
//
// The rules live elsewhere. sketch-model.js decides what a click adds and
// what a selection can be constrained to, and sketch-solver.js moves the
// geometry to obey the constraints. This file turns pointer and key events
// into calls to those two, and draws the result. It reaches the rest of the
// viewer only through the `host` object it is created with.
//
// A new sketch lives in memory until Finish, and one edit goes to the engine at
// the end. A sketch that is already in the document is synced as you work: each
// change goes to the engine as one update, and a change made somewhere else, by
// an agent, is adopted here. Undo and redo are local to the sketcher either way.
((root) => {
  const TWO_PI = 2 * Math.PI;
  const SNAP_PIXELS = 10;
  const ALIGN_DEGREES = 4;
  const DRAG_PIXELS = 4;
  const COLOURS = {
    free: 0x4d_a3_ff,
    fixed: 0xe8_e8_e8,
    selected: 0xff_aa_00,
    hover: 0xff_dd_55,
    preview: 0x5b_e0_a0,
    origin: 0xff_6b_6b,
    reference: 0xc7_7d_ff,
  };
  const TOOL_KEYS = {
    s: "select",
    l: "line",
    r: "rectangle",
    c: "circle",
    a: "arc",
    d: "dimension",
    p: "project",
    f: "fillet",
    t: "trim",
    e: "extend",
    o: "offset",
  };
  const HINTS = {
    select: "Click to select, drag to move. Delete removes.",
    line: "Click to start a line, click again to place its end. Esc ends the chain.",
    rectangle: "Click a corner, then the opposite one",
    circle: "Click the centre, then a point on the circle",
    arc: "Click the start, the end, then a point the arc passes through",
    dimension: "Click a line, a circle, two points or two lines",
    fillet: "Click a corner where two lines meet, then type the radius",
    project:
      "Click an edge of another sketch or of the part to project it here as a locked reference",
    trim: "Click the piece of a line, arc or circle to remove, between the shapes that cross it",
    extend: "Click near the end of a line or arc to run it on to the next shape",
    offset: "Click a line, arc or circle, move to the side, then type a distance and press Enter",
    "center-rectangle": "Click the centre, then a corner",
    polygon: "Click the centre, then a corner. Set the number of sides first",
    slot: "Click one end's centre, the other end's centre, then the width",
    "circle-3": "Click three points the circle passes through",
    "tangent-arc": "Click the end of a line or arc, then where the arc ends",
  };
  // In the dimension box, between two points: which way to measure.
  const ORIENTATIONS = { a: "aligned", h: "horizontal", v: "vertical" };
  const PLACING = {
    line: ["Click the line's end"],
    rectangle: ["Click the opposite corner"],
    circle: ["Click a point on the circle"],
    arc: ["Click the arc's end", "Click a point the arc passes through"],
    "center-rectangle": ["Click a corner"],
    polygon: ["Click a corner"],
    slot: ["Click the other end's centre", "Click to set the width"],
    "circle-3": ["Click a second point", "Click a third point"],
    "tangent-arc": ["Click where the arc ends"],
  };
  // Tools with no key of their own, only a button.
  const BUTTON_TOOLS = ["center-rectangle", "polygon", "slot", "circle-3", "tangent-arc"];
  // Tools that place points, so a click snaps to points and curves.
  const DRAWING = ["line", "rectangle", "circle", "arc", ...BUTTON_TOOLS];
  const GLYPHS = {
    coincident: "•",
    point_on: "∘",
    horizontal: "—",
    vertical: "|",
    parallel: "∥",
    perpendicular: "⟂",
    tangent: "◠",
    equal: "=",
    fix: "▣",
    symmetric: "⇋",
  };
  const UNDO_LIMIT = 100;
  const STALE = SKETCHER_BASED_ON_REVISION;
  const copy = (value) => JSON.parse(JSON.stringify(value));
  const CONSTRAINTS = [
    "coincident",
    "point_on",
    "horizontal",
    "vertical",
    "parallel",
    "perpendicular",
    "tangent",
    "equal",
    "fix",
    "symmetric",
  ];

  function createSketcher(host) {
    const { THREE, scene, camera, renderer, model, solver } = host;
    const group = new THREE.Group();
    scene.add(group);
    const { ui } = host;

    let gcsPromise = null;
    let gcs = null;
    const ensureSolver = () => {
      if (!gcsPromise) {
        gcsPromise = root.Planegcs.createSolver().then((made) => {
          gcs = made;
          return made;
        });
      }
      return gcsPromise;
    };

    let plane = null;
    let editing = null; // the feature being redrawn, or null for a new sketch
    let sketch = model.emptySketch();
    let states = {};
    let dof = null;
    let tool = "select";
    let pending = []; // points placed for the shape in progress: {uv, reference}
    let hover = null; // {uv, hit}
    let selection = []; // entity ids and point references
    let press = null; // a pointer that went down in the select tool: {x, y, hit, uv, dragging}
    let dimension = null; // the open dimension box: {constraint, anchor, index}
    let message = "";
    let offsetPreview = null; // polylines of the offset the open box would make
    let active = false;
    let dirty = false;
    let selectedConstraint = null; // id of the glyph or dimension label that is selected
    let conflicting = []; // ids of the constraints the last refused change ran into
    let showConstraints = true;
    let undoStack = [];
    let redoStack = [];
    // Only for a sketch already in the document: what the document holds as of
    // the last sync, what the sketch was when it opened, and the queue of syncs.
    let liveSync = false;
    let synced = null;
    let original = null;
    let queue = Promise.resolve();

    // --- Plane geometry ----------------------------------------------------

    const toWorld = ([u, v]) =>
      plane.origin.clone().addScaledVector(plane.xDir, u).addScaledVector(plane.yDir, v);

    function pointerUv(event) {
      const ray = host.rayFor(event);
      const target = new THREE.Vector3();
      const infinite = new THREE.Plane().setFromNormalAndCoplanarPoint(plane.normal, plane.origin);
      if (!ray.intersectPlane(infinite, target)) {
        return null;
      }
      const local = target.sub(plane.origin);
      return [local.dot(plane.xDir), local.dot(plane.yDir)];
    }

    /// A pick radius of `pixels` on screen, in mm on the plane.
    const radius = (pixels, uv) => host.worldRadius(pixels, toWorld(uv || [0, 0]));

    function polyline(entity) {
      if (entity.kind === "line") {
        return [entity.p0, entity.p1];
      }
      const steps = entity.kind === "circle" ? 72 : 48;
      const [from, to] = entity.kind === "circle" ? [0, TWO_PI] : [entity.a0, entity.a1];
      return Array.from({ length: steps + 1 }, (_, index) => {
        const angle = from + ((to - from) * index) / steps;
        return [entity.c[0] + entity.r * Math.cos(angle), entity.c[1] + entity.r * Math.sin(angle)];
      });
    }

    // --- Drawing the sketch --------------------------------------------------

    function dispose(object) {
      object.geometry.dispose();
      object.material.dispose();
    }

    function line(points, colour, dashed) {
      const geometry = new THREE.BufferGeometry().setFromPoints(points.map(toWorld));
      const material = dashed
        ? new THREE.LineDashedMaterial({
            color: host.srgb(colour),
            depthTest: false,
            dashSize: radius(7),
            gapSize: radius(4),
          })
        : new THREE.LineBasicMaterial({ color: host.srgb(colour), depthTest: false });
      const object = new THREE.Line(geometry, material);
      if (dashed) {
        object.computeLineDistances();
      }
      object.renderOrder = 1000;
      return object;
    }

    /// Straight pieces in world space, as the pairs of points they run between.
    function segments(points, colour) {
      const object = new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints(points),
        new THREE.LineBasicMaterial({ color: host.srgb(colour), depthTest: false }),
      );
      object.renderOrder = 1002;
      return object;
    }

    const isReferenceEntity = (id) =>
      sketch.entities.some((entity) => entity.id === id && entity.reference);

    const chosen = () => {
      const constraint =
        selectedConstraint && sketch.constraints.find((item) => item.id === selectedConstraint);
      return constraint ? model.constraintEntities(sketch, constraint) : [];
    };

    function colourOf(id) {
      if (selection.includes(id) || chosen().includes(id)) {
        return COLOURS.selected;
      }
      if (
        hover?.hit &&
        hover.hit.kind === "entity" &&
        hover.hit.reference === id &&
        tool !== "line"
      ) {
        return COLOURS.hover;
      }
      if (isReferenceEntity(id)) {
        return COLOURS.reference;
      }
      return states[id] === "fixed" ? COLOURS.fixed : COLOURS.free;
    }

    let dots = null;
    function render() {
      clearGroup();
      // Construction shapes and projected references are dashed: they bound no region.
      for (const entity of sketch.entities) {
        group.add(
          line(polyline(entity), colourOf(entity.id), entity.construction || entity.reference),
        );
      }

      dots = pointDots();
      dots.renderOrder = 1001;
      group.add(dots);

      addPreviews();
      renderLabels();
      renderSnap();
      renderPanel();
    }

    function clearGroup() {
      while (group.children.length > 0) {
        dispose(group.children.pop());
      }
    }

    /// The shapes the next click would make, and the outline a projection would take.
    function addPreviews() {
      const preview = previewShape();
      const shapes = [...(preview ? [preview] : []), ...previewShapes(), ...(offsetPreview || [])];
      for (const shape of shapes) {
        group.add(line(shape, COLOURS.preview));
      }
      if (hover?.project) {
        group.add(segments(hover.project.segments, COLOURS.hover));
      }
    }

    /// Every point of the sketch as a dot, coloured by selection and hover.
    function pointDots() {
      const references = [
        model.ORIGIN,
        ...sketch.entities.flatMap((entity) =>
          solver.POINTS[entity.kind].map((name) => `${entity.id}.${name}`),
        ),
      ];
      const dotColours = references.map(
        (reference) => new THREE.Color(host.srgb(dotColour(reference))),
      );
      const geometry = new THREE.BufferGeometry().setFromPoints(
        references.map((reference) => toWorld(solver.pointOf(sketch, reference))),
      );
      geometry.setAttribute(
        "color",
        new THREE.Float32BufferAttribute(
          dotColours.flatMap((colour) => [colour.r, colour.g, colour.b]),
          3,
        ),
      );
      return new THREE.Points(
        geometry,
        new THREE.PointsMaterial({
          size: 7,
          sizeAttenuation: false,
          vertexColors: true,
          depthTest: false,
        }),
      );
    }

    function dotColour(reference) {
      if (selection.includes(reference)) {
        return COLOURS.selected;
      }
      if (hover?.hit && hover.hit.kind === "point" && hover.hit.reference === reference) {
        return COLOURS.hover;
      }
      return reference === model.ORIGIN ? COLOURS.origin : 0xff_ff_ff;
    }

    // --- The snap marker -----------------------------------------------------------

    const snapMarker = document.createElement("div");
    snapMarker.className = "sketch-snap";
    snapMarker.style.display = "none";
    snapMarker.innerHTML = '<span class="glyph"></span><span class="text"></span>';
    ui.labels.appendChild(snapMarker);

    const SNAP_NAMES = { origin: "Origin", p0: "Endpoint", p1: "Endpoint", c: "Centre" };

    /// What the next click would snap to, in words: "Centre", "On circle".
    const snapName = (snapped) =>
      snapped.reference ? SNAP_NAMES[snapped.reference.split(".").pop()] : snapped.label;

    function renderSnap() {
      const snapped = active && hover?.snap;
      snapMarker.style.display = snapped ? "block" : "none";
      if (!snapped) {
        return;
      }
      snapMarker.dataset.kind = snapped.reference ? "point" : "curve";
      snapMarker.lastChild.textContent = snapName(snapped);
    }

    /// For each drawing tool, the shape the next click would finish, from the
    /// first point to the pointer.
    const PREVIEWS = {
      line: (from, to) => [from, to],
      rectangle: (from, to) => [from, [to[0], from[1]], to, [from[0], to[1]], from],
      circle: (from, to) =>
        polyline({ kind: "circle", c: from, r: Math.hypot(to[0] - from[0], to[1] - from[1]) }),
      arc: (from, to) => {
        if (pending.length === 1) {
          return [from, to];
        }
        const arc = model.arcThrough(from, pending[1].uv, to);
        return arc ? polyline({ kind: "arc", ...arc }) : [from, pending[1].uv];
      },
    };

    /// The shape the next click would finish, following the pointer.
    function previewShape() {
      if (!(hover && pending.length > 0 && Object.hasOwn(PREVIEWS, tool))) {
        return null;
      }
      return PREVIEWS[tool](pending[0].uv, hover.uv);
    }

    /// For the shapes of several curves: every curve the next click would add.
    function previewShapes() {
      if (!(hover && pending.length > 0 && BUTTON_TOOLS.includes(tool))) {
        return [];
      }
      const made = buildShape([...pending, { uv: hover.uv }], model.emptySketch(), true);
      if (made) {
        return made.sketch.entities.map(polyline);
      }
      return pending.length > 1
        ? [pending.map((point) => point.uv).concat([hover.uv])]
        : [[pending[0].uv, hover.uv]];
    }

    const sides = () => Number(ui.sides ? ui.sides.value : 6);

    /// For each button tool, its new curves from the clicked points `uv`, on
    /// `base`, or null when it needs more points.
    const SHAPE_BUILDERS = {
      "center-rectangle": (base, uv) => model.addCenterRectangle(base, uv[0], uv[1]),
      polygon: (base, uv) => model.addPolygon(base, uv[0], uv[1], sides()),
      slot: (base, uv) =>
        uv.length < 3
          ? null
          : model.addSlot(base, uv[0], uv[1], model.slotRadius(uv[0], uv[1], uv[2])),
      "circle-3": (base, uv) =>
        uv.length < 3 ? null : model.addCircleThrough(base, uv[0], uv[1], uv[2]),
      "tangent-arc": (base, uv, points, partial) => tangentArcShape(base, uv, points, partial),
    };

    /// The new curves for a button tool from its clicked points, on `base`.
    /// With `partial` (a preview), a tangent arc is only its curve.
    function buildShape(points, base, partial) {
      if (!Object.hasOwn(SHAPE_BUILDERS, tool)) {
        return null;
      }
      return SHAPE_BUILDERS[tool](
        base,
        points.map((point) => point.uv),
        points,
        partial,
      );
    }

    function tangentArcShape(base, uv, points, partial) {
      const start = points[0].reference;
      if (!start) {
        return null;
      }
      const direction = model.exitDirection(sketch, start);
      const made = direction && model.tangentArcThrough(uv[0], direction, uv[1]);
      if (!made) {
        return null;
      }
      if (partial) {
        return {
          sketch: { entities: [{ id: "preview", kind: "arc", ...made.arc }], constraints: [] },
        };
      }
      return model.addTangentArc(base, start, uv[1]);
    }

    // --- Dimension labels -----------------------------------------------------

    let labels = [];
    const VALUE_KINDS = ["distance", "distance_x", "distance_y", "radius", "diameter", "angle"];
    const FORMAT = {
      distance: (value) => value.toFixed(2),
      distance_x: (value) => `↔ ${value.toFixed(2)}`,
      distance_y: (value) => `↕ ${value.toFixed(2)}`,
      radius: (value) => `R${value.toFixed(2)}`,
      diameter: (value) => `⌀${value.toFixed(2)}`,
      angle: (value) => `${value.toFixed(1)}°`,
    };

    // Labels are kept between renders and matched by constraint id and position.
    // Rebuilding them on every render would replace the element under the mouse
    // between the two clicks of a double-click, and the second click would miss.
    const elements = new Map();

    /// The label element `key`, made on first use, showing `text` for the constraint at `index`.
    function labelFor(key, text, className, { constraint, index }) {
      let element = elements.get(key);
      if (!element) {
        element = document.createElement("div");
        element.addEventListener("click", (event) => {
          event.stopPropagation();
          selectConstraint(element.dataset.constraintId);
        });
        ui.labels.appendChild(element);
        elements.set(key, element);
      }
      element.className =
        className +
        (constraint.id === selectedConstraint ? " selected" : "") +
        (conflicting.includes(constraint.id) ? " conflict" : "");
      element.textContent = text;
      element.dataset.constraint = String(index);
      element.dataset.constraintId = constraint.id;
      return element;
    }

    function renderLabels() {
      const wanted = new Set();
      labels = [];
      const stacked = new Map();
      for (const [index, constraint] of sketch.constraints.entries()) {
        if (VALUE_KINDS.includes(constraint.kind)) {
          addDimensionLabel(constraint, index, wanted);
        } else if (showConstraints) {
          addGlyphs(constraint, index, wanted, stacked);
        }
      }
      for (const [key, element] of [...elements].filter(([name]) => !wanted.has(name))) {
        element.remove();
        elements.delete(key);
      }
    }

    function addDimensionLabel(constraint, index, wanted) {
      const anchor = model.dimensionAnchor(sketch, constraint);
      if (!anchor) {
        return;
      }
      const key = `${constraint.id}:dimension`;
      wanted.add(key);
      const element = labelFor(
        key,
        FORMAT[constraint.kind](constraint.value),
        "sketch-dimension-label",
        { constraint, index },
      );
      element.title = `${describe(constraint)}. Double-click to change, Delete removes it`;
      element.ondblclick = (event) => {
        event.stopPropagation();
        openDimension({ constraint, anchor, index });
      };
      labels.push({ element, anchor, index, dx: 6, dy: -22 });
    }

    function addGlyphs(constraint, index, wanted, stacked) {
      for (const [position, anchor] of model.glyphAnchors(sketch, constraint).entries()) {
        // Glyphs that land on one spot sit side by side, not on top of each other.
        const spot = anchor.map((value) => value.toFixed(2)).join(",");
        const beside = stacked.get(spot) || 0;
        stacked.set(spot, beside + 1);
        const key = `${constraint.id}:${position}`;
        wanted.add(key);
        const element = labelFor(key, GLYPHS[constraint.kind], "sketch-glyph", {
          constraint,
          index,
        });
        element.title = `${describe(constraint)}. Click to select, Delete removes it`;
        labels.push({ element, anchor, index, dx: 4 + beside * 18, dy: 4 });
      }
    }

    const describe = (constraint) => model.describeConstraint(constraint);

    function selectConstraint(id) {
      selectedConstraint = id;
      selection = [];
      conflicting = [];
      setMessage(
        describe(sketch.constraints.find((constraint) => constraint.id === id)) +
          " is selected. Delete removes it.",
      );
      render();
    }

    function placeAt(element, anchor, dx, dy) {
      const rect = renderer.domElement.getBoundingClientRect();
      const projected = toWorld(anchor).project(camera);
      element.style.left = `${rect.left + ((projected.x + 1) / 2) * rect.width + dx}px`;
      element.style.top = `${rect.top + ((1 - projected.y) / 2) * rect.height + dy}px`;
    }

    /// Puts each label, and the open box, where its anchor is on screen. Runs
    /// every frame, because the camera can move under them.
    function frame() {
      if (!active) {
        return;
      }
      for (const label of labels) {
        placeAt(label.element, label.anchor, label.dx, label.dy);
      }
      if (dimension) {
        placeAt(ui.dimension, dimension.anchor, 6, 6);
      }
      if (hover?.snap) {
        placeAt(snapMarker, hover.snap.uv, 0, 0);
      }
    }

    function openDimension(open) {
      dimension = open;
      ui.dimension.style.display = "block";
      // Placed now, not on the next frame, so it never shows at the corner first.
      placeAt(ui.dimension, open.anchor, 6, 6);
      // A new dimension on one pick waits for a second, which may be the shape
      // under the box, so the box lets that click through to the sketch.
      const waitsForSecondPick =
        (open.index === null || open.index === undefined) &&
        open.selection &&
        open.selection.length === 1;
      ui.dimension.style.pointerEvents = waitsForSecondPick ? "none" : "";
      ui.dimension.value = open.constraint.value.toFixed(open.constraint.kind === "angle" ? 1 : 2);
      ui.dimension.focus();
      ui.dimension.select();
      const orient =
        open.selection &&
        open.selection.length === 2 &&
        open.selection.every(model.isPointReference)
          ? ". H across, V up, A straight"
          : "";
      setMessage(`${open.constraint.kind}: type a value and press Enter${orient}`);
    }

    function closeDimension() {
      dimension = null;
      offsetPreview = null;
      selection = [];
      ui.dimension.style.display = "none";
      ui.dimension.blur();
      render();
    }

    function acceptDimension() {
      const value = Number.parseFloat(ui.dimension.value);
      if (!Number.isFinite(value) || (value <= 0 && dimension.constraint.kind !== "angle")) {
        setMessage("Type a number above zero");
        return;
      }
      if (dimension.offset) {
        attempt(() => acceptOffset(value));
        return;
      }
      if (dimension.fillet) {
        attempt(() => {
          if (change(model.addFillet(sketch, dimension.fillet, value).sketch)) {
            closeDimension();
          }
        });
        return;
      }
      acceptConstraint(value);
    }

    /// A new dimension, or a changed one, with `value`.
    function acceptConstraint(value) {
      const constraint = { ...dimension.constraint, value };
      const next =
        dimension.index === null || dimension.index === undefined
          ? model.withConstraint(sketch, constraint)
          : model.replaceConstraint(sketch, dimension.index, constraint);
      if (change(next)) {
        closeDimension();
      }
    }

    /// Runs `edit`, showing the message of any Error it throws.
    function attempt(edit) {
      try {
        edit();
      } catch (error) {
        setMessage(error.message);
      }
    }

    function acceptOffset(value) {
      const made = root.SketchTools.offsetChain(
        sketch,
        dimension.offset.id,
        dimension.offset.side * value,
      );
      if (!change(made.sketch)) {
        return;
      }
      closeDimension();
      selection = made.ids;
      const shapes = made.ids.length === 1 ? "shape" : "shapes";
      setMessage(`Offset ${made.ids.length} ${shapes} by ${value}`);
      render();
    }

    // --- Changing the sketch ---------------------------------------------------

    function setMessage(text) {
      message = text;
      renderPanel();
    }

    /// Solves `next` and adopts it, or refuses and says why. Every edit goes
    /// through here, so a constraint that contradicts the others is turned
    /// away with the sketch untouched.
    function change(next, options) {
      if (!gcs) {
        return false;
      }
      const solved = solver.solve(gcs, next, options);
      if (!solved.ok) {
        refuse(next, solved);
        return false;
      }
      const dragging = Boolean(options?.drag);
      // A drag is one step in the history, taken when it starts.
      if (!dragging) {
        remember();
      }
      ({ sketch } = solved);
      dirty = true;
      conflicting = [];
      refreshStates(options?.drag);
      message = "";
      render();
      if (!dragging) {
        sync();
      }
      return true;
    }

    /// Says which constraints `next` ran into.
    function refuse(next, solved) {
      // The solver reports every constraint in the clashing group, which can
      // be most of a rectangle. The dimensions are what a person set on
      // purpose, so name those, and fall back to the group when there are none.
      const named = solved.conflicting.map((index) => next.constraints[index]).filter(Boolean);
      const dimensions = named.filter((constraint) => VALUE_KINDS.includes(constraint.kind));
      const shown = (dimensions.length > 0 ? dimensions : named).slice(0, 3);
      conflicting = shown.map((constraint) => constraint.id);
      setMessage(
        shown.length > 0
          ? `That conflicts with ${shown.map(describe).join(" and ")}`
          : "That conflicts with the constraints already there",
      );
      render();
    }

    // --- Undo and redo ---------------------------------------------------------
    // Local to the sketcher, so Cmd+Z in a sketch steps back through this
    // sketch's own changes and never through the document's.

    function remember() {
      undoStack.push(copy(sketch));
      undoStack.splice(0, undoStack.length - UNDO_LIMIT);
      redoStack = [];
    }

    function step(from, to, word) {
      if (from.length === 0) {
        setMessage(`Nothing to ${word}`);
        return;
      }
      to.push(copy(sketch));
      sketch = from.pop();
      selection = [];
      selectedConstraint = null;
      conflicting = [];
      dirty = true;
      if (gcs) {
        refreshStates(false);
      }
      setMessage(word === "undo" ? "Undone" : "Redone");
      render();
      sync();
    }

    const undo = () => step(undoStack, redoStack, "undo");
    const redo = () => step(redoStack, undoStack, "redo");

    // --- Keeping a sketch in the document in step -------------------------------

    /// Sends what changed since the last sync. One at a time, in order, so a
    /// slow reply cannot be overtaken by the change after it.
    function sync() {
      if (!liveSync) {
        return queue;
      }
      queue = queue.then(pushChanges);
      return queue;
    }

    async function pushChanges() {
      while (active && liveSync && !model.sameSketch(sketch, synced)) {
        const sent = copy(sketch);
        try {
          // biome-ignore lint/performance/noAwaitInLoops: one update at a time, in order, by design
          await host.updateSketch(editing.id, sent);
          synced = sent;
        } catch (error) {
          if (!(await recover(error))) {
            return;
          }
        }
      }
    }

    /// The engine refused an update. A stale revision means something else
    /// edited the document: if that left this sketch alone, send again, and if
    /// not, take theirs and drop the change that lost.
    async function recover(error) {
      if (!STALE.test(error.message)) {
        setMessage(`Could not save: ${error.message}`);
        return false;
      }
      const remote = await host.fetchSketch(editing.id);
      if (!remote) {
        setMessage("This sketch was removed from the document");
        liveSync = false;
        return false;
      }
      if (model.sameSketch(model.withConstraintIds(remote), model.withConstraintIds(synced))) {
        return true;
      }
      adopt(remote);
      setMessage("It was changed elsewhere, so your last change was dropped");
      return true;
    }

    /// Replaces the sketch with the document's, when someone else changed it.
    function adopt(remote) {
      sketch = model.withConstraintIds(remote);
      synced = copy(remote);
      original = copy(sketch);
      undoStack = [];
      redoStack = [];
      selection = [];
      selectedConstraint = null;
      conflicting = [];
      if (gcs) {
        refreshStates(false);
      }
      render();
    }

    /// The viewer calls this when the document changes. A change that is not
    /// this sketcher's own is adopted. One it made itself matches `synced`.
    async function remoteChanged() {
      if (!(active && liveSync)) {
        return;
      }
      await queue;
      const remote = await host.fetchSketch(editing.id);
      if (!(active && remote && model.sameSketch(sketch, synced))) {
        return;
      }
      if (model.sameSketch(model.withConstraintIds(remote), model.withConstraintIds(synced))) {
        return;
      }
      adopt(remote);
      setMessage("Updated from outside");
    }

    /// Which entities are fully constrained, for the colouring. Skipped while
    /// dragging: it costs a solve per point and the colours settle on release.
    function refreshStates(dragging) {
      if (dragging) {
        return;
      }
      ({ states, dof } = solver.entityStates(gcs, sketch));
    }

    // --- Tools -------------------------------------------------------------------

    function setTool(name) {
      if (!TOOL_KEYS_INVERSE.includes(name)) {
        return;
      }
      tool = name;
      pending = [];
      selection = [];
      hover = null;
      if (dimension) {
        closeDimension();
      }
      setMessage("");
      render();
    }
    const TOOL_KEYS_INVERSE = [...Object.values(TOOL_KEYS), ...BUTTON_TOOLS];

    /// The world axes that are shown and lie in the sketch plane, as the sketch
    /// axes a point can be put on. An axis that crosses the plane, or runs
    /// beside it, gives nothing to snap to, so Z on an XY sketch adds nothing
    /// that the origin does not already give.
    function shownAxes() {
      const along = {
        axis_u: plane.xDir.clone().normalize(),
        axis_v: plane.yDir.clone().normalize(),
      };
      return host.visibleAxes().flatMap((world) => {
        const offAxis = plane.origin
          .clone()
          .addScaledVector(world.direction, -plane.origin.dot(world.direction));
        if (offAxis.length() > 1e-6) {
          return [];
        }
        return Object.entries(along)
          .filter(([, direction]) => Math.abs(direction.dot(world.direction)) > 1 - 1e-6)
          .map(([ref]) => ({ ref, name: `${world.name} axis` }));
      });
    }

    /// Where a click means: a point if one is near, else a spot on a curve or
    /// a shown axis, else the raw position.
    const target = (uv) => model.snap(sketch, uv, radius(SNAP_PIXELS, uv), shownAxes());

    function place(event) {
      const raw = pointerUv(event);
      if (!raw) {
        return;
      }
      const point = aligned(target(raw));
      if (
        tool === "tangent-arc" &&
        pending.length === 0 &&
        !(point.reference && model.exitDirection(sketch, point.reference))
      ) {
        setMessage("Start on the end of a line or arc");
        render();
        return;
      }
      pending.push(point);
      if (pending.length < 1 + PLACING[tool].length) {
        setMessage(PLACING[tool][pending.length - 1]);
        render();
        return;
      }
      finishShape();
    }

    /// Drawing a line nearly level or upright makes it exactly so.
    function aligned(point) {
      if (!(tool === "line" && pending.length > 0 && !point.reference && !point.curve)) {
        return point;
      }
      const from = pending[0].uv;
      const direction = model.alignment(from, point.uv, ALIGN_DEGREES);
      if (direction === "horizontal") {
        return { uv: [point.uv[0], from[1]], reference: null, curve: null, align: direction };
      }
      if (direction === "vertical") {
        return { uv: [from[0], point.uv[1]], reference: null, curve: null, align: direction };
      }
      return point;
    }

    /// For each drawing tool, its shape from the clicked points: {next, added,
    /// joins}, with `next` null when the shape has no size. `joins` pairs each
    /// click with the new point it becomes.
    const DRAWN = {
      line: (points) => {
        const added = model.addLine(sketch, points[0].uv, points[1].uv);
        const joins = [
          [points[0], `${added.id}.p0`],
          [points[1], `${added.id}.p1`],
        ];
        const next = points[1].align
          ? model.withConstraint(added.sketch, { kind: points[1].align, e: added.id })
          : added.sketch;
        return { next, added, joins };
      },
      rectangle: (points) => {
        const added = model.addRectangle(sketch, points[0].uv, points[1].uv);
        const joins = added
          ? [
              [points[0], `${added.ids[0]}.p0`],
              [points[1], `${added.ids[2]}.p0`],
            ]
          : [];
        return { next: added?.sketch, added, joins };
      },
      circle: (points) => {
        const r = Math.hypot(points[1].uv[0] - points[0].uv[0], points[1].uv[1] - points[0].uv[1]);
        const added = r > 1e-6 ? model.addCircle(sketch, points[0].uv, r) : null;
        return { next: added?.sketch, added, joins: added ? [[points[0], `${added.id}.c`]] : [] };
      },
      arc: (points) => {
        const added = model.addArc(sketch, points[0].uv, points[1].uv, points[2].uv);
        return { next: added?.sketch, added, joins: added ? arcJoins(points, added) : [] };
      },
    };

    /// The arc may run the other way round, so join each end to whichever of
    /// its own ends is nearer.
    function arcJoins(points, added) {
      const ends = ["p0", "p1"].map((name) => solver.pointOf(added.sketch, `${added.id}.${name}`));
      return points.slice(0, 2).map((point) => {
        const nearer =
          Math.hypot(ends[0][0] - point.uv[0], ends[0][1] - point.uv[1]) <=
          Math.hypot(ends[1][0] - point.uv[0], ends[1][1] - point.uv[1])
            ? "p0"
            : "p1";
        return [point, `${added.id}.${nearer}`];
      });
    }

    /// The shape of a button tool, as DRAWN gives one.
    function buttonShape(points) {
      const added = buildShape(points, sketch, false);
      if (!added) {
        return { next: null, added, joins: [] };
      }
      let next = added.sketch;
      if (tool === "center-rectangle" && points[0].reference) {
        next = model.centreOn(next, points[0].reference, added.diagonals);
      }
      // The circle has no point of its own where it was clicked, so a clicked sketch point goes on the circle.
      if (tool === "circle-3") {
        for (const point of points.filter((item) => item.reference)) {
          next = model.withConstraint(next, { kind: "point_on", a: point.reference, b: added.id });
        }
      }
      return { next, added, joins: buttonJoins(points, added) };
    }

    function finishShape() {
      const points = pending;
      const made = joinedShape(points);
      if (!made) {
        pending = [];
        setMessage("That shape has no size");
        render();
        return;
      }
      const closedLoop =
        tool === "line" && points[1].reference && points[1].reference === chainStart;
      const accepted = change(made.next);
      if (accepted && tool === "line" && !closedLoop) {
        continueChain(points[0], made.added);
      } else {
        // A refused shape keeps the chain it was part of; a finished one ends it.
        chainStart = accepted ? null : chainStart;
        pending = [];
      }
      render();
    }

    /// The current tool's shape from `points`, joined to what each click
    /// snapped to: {next, added}. Null when it has no size.
    function joinedShape(points) {
      const made = BUTTON_TOOLS.includes(tool) ? buttonShape(points) : DRAWN[tool](points);
      if (!made.next) {
        return null;
      }
      let { next } = made;
      for (const [snapped, fresh] of made.joins) {
        next = model.join(next, snapped, fresh);
      }
      return { next, added: made.added };
    }
    let chainStart = null;

    /// A line just drawn: the next one starts at its end.
    function continueChain(first, added) {
      if (!chainStart) {
        chainStart = first.reference || `${added.id}.p0`;
      }
      pending = [{ uv: solver.pointOf(sketch, `${added.id}.p1`), reference: `${added.id}.p1` }];
      setMessage(PLACING.line[0]);
    }

    /// For each button tool, which new point each click joins: [[snapped, fresh]].
    /// A point clicked on an existing point or curve stays on it.
    const BUTTON_JOINS = {
      "center-rectangle": (points, added) => [[points[1], `${added.ids[2]}.p0`]],
      polygon: (points, added) => [
        [points[0], `${added.circle}.c`],
        [points[1], `${added.ids[0]}.p0`],
      ],
      slot: (points, added) => [
        [points[0], `${added.arcs[0]}.c`],
        [points[1], `${added.arcs[1]}.c`],
      ],
      "tangent-arc": (points, added) => [
        [points[1], `${added.id}.${added.startEnd === "p0" ? "p1" : "p0"}`],
      ],
    };

    function buttonJoins(points, added) {
      return Object.hasOwn(BUTTON_JOINS, tool) ? BUTTON_JOINS[tool](points, added) : [];
    }

    function endChain() {
      pending = [];
      chainStart = null;
      setMessage("");
      render();
    }

    // --- Selecting and dragging -----------------------------------------------------

    function toggleSelected(reference, additive) {
      if (selection.includes(reference)) {
        selection = selection.filter((item) => item !== reference);
      } else {
        selection = additive ? [...selection, reference] : [reference];
      }
    }

    function dimensionClick(hit) {
      if (!hit) {
        return;
      }
      toggleSelected(hit.reference, true);
      // A line or circle alone is enough for a dimension. Points and lines
      // want a second pick, and a second line turns the length into an angle.
      const suggestion = model.suggestDimension(sketch, selection);
      if (suggestion) {
        openDimension({
          constraint: suggestion.constraint,
          anchor: suggestion.anchor,
          index: null,
          selection: [...selection],
        });
      } else {
        render();
      }
    }

    /// A new dimension's box is open on one pick, say a line's length. Clicking
    /// another shape or point then measures between the two instead: two lines
    /// give the gap between them, two points the distance, a line and a circle nothing.
    function addSecondPick(event) {
      const isNew = dimension.index === null || dimension.index === undefined;
      if (tool !== "dimension" || !isNew || !dimension.selection) {
        return;
      }
      const under = selectionUnder(event);
      if (!under?.hit || dimension.selection.includes(under.hit.reference)) {
        return;
      }
      const picks = [...dimension.selection, under.hit.reference];
      const suggestion = model.suggestDimension(sketch, picks);
      if (!suggestion) {
        setMessage("Those two cannot be dimensioned together");
        return;
      }
      selection = picks;
      openDimension({
        constraint: suggestion.constraint,
        anchor: suggestion.anchor,
        index: null,
        selection: picks,
      });
      render();
    }

    function selectionUnder(event) {
      const uv = pointerUv(event);
      return uv ? { uv, hit: model.hit(sketch, uv, radius(SNAP_PIXELS, uv)) } : null;
    }

    function applyConstraint(kind) {
      try {
        const constraints = model.constraintsFor(sketch, kind, selection);
        if (
          change(
            constraints.reduce(
              (next, constraint) => model.withConstraint(next, constraint),
              sketch,
            ),
          )
        ) {
          selection = [];
        }
      } catch (error) {
        setMessage(error.message);
      }
      render();
    }

    function deleteSelection() {
      if (selectedConstraint) {
        const id = selectedConstraint;
        selectedConstraint = null;
        change(model.removeConstraintById(sketch, id));
        return;
      }
      const known = new Set(sketch.entities.map((entity) => entity.id));
      const ids = [...new Set(selection.map((reference) => model.entityIdOf(reference)))].filter(
        (id) => known.has(id),
      );
      if (ids.length === 0) {
        return;
      }
      selection = [];
      change(model.deleteEntities(sketch, ids));
    }

    /// The shapes and the line for a mirror: the selection's last pick, if it is
    /// a line, is what to mirror across, and the rest are mirrored. Null when the
    /// selection is not that.
    function mirrorPlan() {
      const ids = [...new Set(selection.map((reference) => model.entityIdOf(reference)))].filter(
        (id) => sketch.entities.some((entity) => entity.id === id),
      );
      const last = selection.length > 0 ? model.entityIdOf(selection.at(-1)) : null;
      const across = sketch.entities.find((entity) => entity.id === last && entity.kind === "line");
      return across && ids.length > 1 ? { ids: ids.filter((id) => id !== last), line: last } : null;
    }

    /// Copies the selected shapes across the selected line, tied to the originals
    /// by symmetric constraints, so the copy follows when the original moves.
    function mirrorSelection() {
      const plan = mirrorPlan();
      if (!plan) {
        setMessage("Select the shapes, then shift-click the line to mirror across, then Mirror");
        return;
      }
      try {
        const mirrored = model.mirrorEntities(sketch, plan.ids, plan.line);
        if (change(mirrored.sketch)) {
          selection = mirrored.ids;
          setMessage(
            "Mirrored " +
              mirrored.ids.length +
              (mirrored.ids.length === 1 ? " shape" : " shapes") +
              ", tied to the originals",
          );
        }
      } catch (error) {
        setMessage(error.message);
      }
      render();
    }

    /// Flips the selected shapes between solid and construction. Construction
    /// shapes are dashed and bound no region, so they guide without being extruded.
    function toggleConstruction() {
      const ids = [...new Set(selection.map((reference) => model.entityIdOf(reference)))];
      const next = model.toggleConstruction(sketch, ids);
      if (!next) {
        setMessage(
          ids.length > 0
            ? "A projected reference is always construction"
            : "Select a shape first, then toggle construction",
        );
        return;
      }
      change(next);
      setMessage(
        next.entities.some((entity) => ids.includes(entity.id) && entity.construction)
          ? "Now construction: dashed, no region"
          : "Now a solid shape again",
      );
    }

    /// Opens the radius box for rounding the corner at `reference`.
    function startFillet(reference) {
      const suggested = model.suggestFilletRadius(sketch, reference);
      if (suggested === null) {
        setMessage("Click a point where exactly two lines meet");
        return;
      }
      openDimension({
        constraint: { kind: "radius", value: suggested },
        anchor: solver.pointOf(sketch, reference),
        index: null,
        fillet: reference,
      });
      setMessage("Fillet radius: type a value and press Enter");
    }

    /// A click with Trim, Extend or Offset. Trim and Extend edit at once; Offset
    /// opens the distance box and waits for the side and the number.
    function cutClick(under) {
      // The nearest curve, not what is under a point: the origin or a corner is no use here.
      const curve = under && model.snapToCurve(sketch, under.uv, radius(SNAP_PIXELS, under.uv));
      const id = curve?.entity;
      if (!id) {
        setMessage("Click a line, arc or circle");
        return;
      }
      attempt(() => (tool === "offset" ? startOffset(id, under.uv) : trimOrExtend(id, under.uv)));
    }

    function startOffset(id, uv) {
      const side = root.SketchTools.sideOf(sketch, id, uv) || 1;
      openDimension({
        constraint: { kind: "distance", value: 5 },
        anchor: uv,
        index: null,
        offset: { id, side, edited: false },
      });
      setMessage("Move to the side to offset to, type a distance, press Enter");
      updateOffsetPreview();
    }

    function trimOrExtend(id, uv) {
      const edit =
        tool === "trim"
          ? root.SketchTools.trimEntity(sketch, id, uv)
          : root.SketchTools.extendEntity(sketch, id, uv);
      if (change(edit.sketch)) {
        selection = [];
        setMessage(tool === "trim" ? `Trimmed ${id}` : `Extended ${id}`);
      }
    }

    /// The pointer moved with the offset box open: the side it is on, and the
    /// distance to the shape until a number has been typed.
    function moveOffset(uv) {
      const open = dimension.offset;
      const entity = sketch.entities.find((item) => item.id === open.id);
      const side = root.SketchTools.sideOf(sketch, open.id, uv);
      if (side) {
        open.side = side;
      }
      if (!open.edited) {
        ui.dimension.value = String(
          Math.max(0.1, Math.round(model.distanceToEntity(entity, uv) * 10) / 10),
        );
        ui.dimension.select(); // the next key replaces it
      }
      updateOffsetPreview();
    }

    function updateOffsetPreview() {
      const open = dimension?.offset;
      offsetPreview = null;
      const value = Number.parseFloat(ui.dimension.value);
      if (open && value > 0) {
        try {
          const made = root.SketchTools.offsetChain(sketch, open.id, open.side * value);
          offsetPreview = made.ids.map((id) =>
            polyline(made.sketch.entities.find((entity) => entity.id === id)),
          );
        } catch (error) {
          setMessage(error.message);
        }
      }
      render();
    }

    let projecting = false;

    /// Asks the engine to project what the pointer is over into this sketch,
    /// and adds it as a locked reference.
    async function projectPick(pick) {
      if (projecting) {
        return;
      }
      projecting = true;
      setMessage("Projecting...");
      try {
        const found = await host.projectReference(plane, pick.ref);
        const added = model.addReference(sketch, found.source, found.entity);
        if (!added) {
          setMessage("That edge is already projected here");
        } else if (change(added.sketch)) {
          selection = [added.id];
          setMessage(`Projected as ${added.id}, locked. Dimension it with D, or Delete removes it`);
        }
      } catch (error) {
        setMessage(`Cannot project that: ${error.message}`);
      } finally {
        projecting = false;
        render();
      }
    }

    // --- Pointer and key events, called by the viewer ----------------------------------

    function pointerMove(event) {
      const uv = pointerUv(event);
      if (!uv) {
        return;
      }
      startDragPastSlop(event);
      if (press?.dragging) {
        const delta = [uv[0] - press.uv[0], uv[1] - press.uv[1]];
        if (change(sketch, { drag: { ref: press.hit.reference, delta } })) {
          press.uv = uv;
        }
        return;
      }
      if (dimension?.offset) {
        moveOffset(uv);
        return;
      }
      hover = hoverAt(event, uv);
      renderer.domElement.style.cursor = cursorFor(hover);
      render();
    }

    /// A press on a point or a shape becomes a drag once it has moved a few pixels.
    function startDragPastSlop(event) {
      if (!press || press.dragging || !press.hit) {
        return;
      }
      const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y) > DRAG_PIXELS;
      const { reference } = press.hit;
      if (moved && reference !== model.ORIGIN && !isReferenceEntity(model.entityIdOf(reference))) {
        press.dragging = true;
        remember();
        host.setCameraEnabled(false);
      }
    }

    const HITS_UNDER_POINTER = [
      "line",
      "select",
      "dimension",
      "fillet",
      "trim",
      "extend",
      "offset",
    ];

    /// What the pointer at `uv` is over and would snap to.
    function hoverAt(event, uv) {
      const snapped = DRAWING.includes(tool) ? target(uv) : { uv };
      const free = !(snapped.reference || snapped.curve);
      return {
        uv: hoverUv(uv, snapped, free),
        hit: HITS_UNDER_POINTER.includes(tool) ? hitAt(uv) : null,
        snap: free ? null : snapped,
        project: tool === "project" ? host.pickProjectable(event) : undefined,
      };
    }

    /// Where the pointer draws to: a free point on a line in progress keeps it level or upright.
    function hoverUv(uv, snapped, free) {
      return tool === "line" && pending.length > 0 && free
        ? alignedPreview(uv, snapped.uv)
        : snapped.uv;
    }

    const hitAt = (uv) => model.hit(sketch, uv, radius(SNAP_PIXELS, uv));

    /// The pointer for a line in progress, made level or upright when nearly so.
    function alignedPreview(uv, fallback) {
      const from = pending[0].uv;
      const direction = model.alignment(from, uv, ALIGN_DEGREES);
      if (direction === "horizontal") {
        return [uv[0], from[1]];
      }
      if (direction === "vertical") {
        return [from[0], uv[1]];
      }
      return fallback;
    }

    function cursorFor(over) {
      if (tool === "project") {
        return over.project ? "pointer" : "crosshair";
      }
      return over.hit && tool === "select" ? "move" : "crosshair";
    }

    /// For the tools a press does more than place a point with, what it does.
    const PRESSES = {
      trim: (event) => cutClick(selectionUnder(event)),
      extend: (event) => cutClick(selectionUnder(event)),
      offset: (event) => cutClick(selectionUnder(event)),
      select: (event) => {
        const under = selectionUnder(event);
        if (under) {
          press = {
            x: event.clientX,
            y: event.clientY,
            hit: under.hit,
            uv: under.uv,
            dragging: false,
            additive: event.shiftKey,
          };
        }
      },
      dimension: (event) => dimensionClick(selectionUnder(event)?.hit),
      fillet: (event) => {
        const under = selectionUnder(event);
        if (under?.hit && under.hit.kind === "point") {
          startFillet(under.hit.reference);
        } else {
          setMessage("Click a point where two lines meet");
        }
      },
      project: (event) => {
        const pick = host.pickProjectable(event);
        if (pick) {
          projectPick(pick);
        } else {
          setMessage("Nothing to project there. Click an edge of another sketch, or of the part");
        }
      },
    };

    function pointerDown(event) {
      if (event.button !== 0) {
        return;
      }
      if (dimension?.offset) {
        acceptDimension();
      } else if (dimension) {
        addSecondPick(event);
      } else if (Object.hasOwn(PRESSES, tool)) {
        PRESSES[tool](event);
      } else {
        place(event);
      }
    }

    function pointerUp() {
      const finished = press;
      press = null;
      if (finished === null) {
        return;
      }
      // biome-ignore lint/suspicious/noUnnecessaryConditions: startDragPastSlop sets dragging, which Biome's inference does not follow
      if (finished.dragging) {
        endDrag();
        return;
      }
      selectedConstraint = null;
      if (finished.hit) {
        toggleSelected(finished.hit.reference, finished.additive);
      } else if (!finished.additive) {
        selection = [];
      }
      render();
    }

    function endDrag() {
      host.setCameraEnabled(true);
      refreshStates(false);
      // A drag the solver refused throughout is not a step to undo.
      if (undoStack.length > 0 && model.sameSketch(undoStack.at(-1), sketch)) {
        undoStack.pop();
      }
      render();
      sync();
    }

    function doubleClick() {
      if (tool === "line") {
        endChain();
      }
    }

    /// True when the sketcher used the key.
    function keyDown(event) {
      // The polygon's side count is a number box: its keys are typing.
      if (ui.sides && event.target === ui.sides) {
        return false;
      }
      if (event.target === ui.dimension) {
        return dimensionKey(event);
      }
      const key = event.key.toLowerCase();
      return event.metaKey || event.ctrlKey ? commandKey(event, key) : plainKey(event, key);
    }

    function plainKey(event, key) {
      if (Object.hasOwn(KEYS, key)) {
        KEYS[key](event);
        return true;
      }
      if (TOOL_KEYS[key]) {
        setTool(TOOL_KEYS[key]);
        return true;
      }
      return false;
    }

    /// Cmd+Z undoes, Cmd+Shift+Z and Cmd+Y redo. Other command keys are not ours.
    function commandKey(event, key) {
      if (key !== "z" && key !== "y") {
        return false;
      }
      if (key === "y" || event.shiftKey) {
        redo();
      } else {
        undo();
      }
      event.preventDefault();
      return true;
    }

    /// The keys of the sketch itself, by the lower case of event.key.
    const KEYS = {
      escape: () => stepBack(),
      enter: () => {
        if (tool === "line" && pending.length > 0) {
          endChain();
        } else {
          finish();
        }
      },
      x: () => toggleConstruction(),
      m: () => mirrorSelection(),
      delete: (event) => {
        deleteSelection();
        event.preventDefault();
      },
      backspace: (event) => {
        deleteSelection();
        event.preventDefault();
      },
    };

    /// Escape steps back one level: the shape in progress, the selection, the
    /// tool, and last an empty sketch.
    function stepBack() {
      if (pending.length > 0) {
        endChain();
      } else if (selection.length > 0 || selectedConstraint) {
        selection = [];
        selectedConstraint = null;
        render();
      } else if (tool !== "select") {
        setTool("select");
      } else if (sketch.entities.length === 0) {
        cancel();
      }
    }

    /// A key in the dimension box. H, V and A re-measure two points.
    function dimensionKey(event) {
      const orientation = ORIENTATIONS[event.key.toLowerCase()];
      if (event.key === "Enter") {
        acceptDimension();
      } else if (event.key === "Escape") {
        closeDimension();
      } else if (orientation && dimension?.selection && isNewDimension(dimension)) {
        reorient(orientation);
      } else {
        return false;
      }
      event.preventDefault();
      return true;
    }

    const isNewDimension = (open) => open.index === null || open.index === undefined;

    function reorient(orientation) {
      const suggestion = model.suggestDimension(sketch, dimension.selection, orientation);
      if (suggestion) {
        openDimension({
          constraint: suggestion.constraint,
          anchor: suggestion.anchor,
          index: null,
          selection: dimension.selection,
        });
      }
    }

    // --- The panel -----------------------------------------------------------------------

    function renderPanel() {
      renderButtons();
      ui.toggle?.classList.toggle("active", showConstraints);
      if (ui.mirror) {
        ui.mirror.disabled = !mirrorPlan();
      }
      if (ui.construction) {
        renderConstructionButton();
      }
      ui.status.textContent = message || (pending.length > 0 ? "" : HINTS[tool]);
      ui.state.textContent = freedom();
    }

    function renderButtons() {
      for (const button of ui.tools) {
        button.classList.toggle("active", button.dataset.tool === tool);
      }
      for (const button of ui.constraints) {
        button.disabled = !usable(button.dataset.constraint);
      }
    }

    /// Whether the constraint button `kind` can apply to the selection.
    function usable(kind) {
      try {
        model.constraintsFor(sketch, kind, selection);
        return true;
      } catch {
        return false;
      }
    }

    function renderConstructionButton() {
      const known = new Set(
        sketch.entities.filter((entity) => !entity.reference).map((entity) => entity.id),
      );
      const picked = selection.filter((reference) => known.has(model.entityIdOf(reference)));
      ui.construction.disabled = picked.length === 0;
      ui.construction.classList.toggle(
        "active",
        picked.some((reference) =>
          sketch.entities.some(
            (entity) => entity.id === model.entityIdOf(reference) && entity.construction,
          ),
        ),
      );
    }

    /// The freedom the sketch has left, in words.
    function freedom() {
      if (dof === 0 && sketch.entities.length > 0) {
        return "Fully constrained";
      }
      return dof === null ? "" : `${dof} freedom left`;
    }

    // --- Starting and stopping ---------------------------------------------------------------

    /// Opens the sketcher on `newPlane` ({origin, xDir, yDir, normal} as three.js
    /// vectors). Pass `feature` to redraw an existing entity sketch.
    function begin(newPlane, feature) {
      plane = newPlane;
      editing = feature || null;
      const stored = feature
        ? { entities: copy(feature.entities), constraints: copy(feature.constraints || []) }
        : null;
      sketch = stored ? model.withConstraintIds(stored) : model.emptySketch();
      liveSync = Boolean(stored);
      synced = stored;
      original = copy(sketch);
      queue = Promise.resolve();
      undoStack = [];
      redoStack = [];
      selectedConstraint = null;
      conflicting = [];
      states = {};
      dof = null;
      tool = "select";
      pending = [];
      chainStart = null;
      selection = [];
      hover = null;
      press = null;
      dimension = null;
      dirty = false;
      active = true;
      ui.dimension.style.display = "none";
      ensureSolver().then(() => {
        if (!active) {
          return;
        }
        if (sketch.entities.length > 0) {
          refreshStates(false);
        }
        // A new sketch starts on the tool people reach for first.
        setTool(editing ? "select" : "line");
      });
      render();
    }

    function end() {
      active = false;
      liveSync = false;
      plane = null;
      editing = null;
      pending = [];
      selection = [];
      dimension = null;
      press = null;
      ui.dimension.style.display = "none";
      for (const element of elements.values()) {
        element.remove();
      }
      elements.clear();
      labels = [];
      hover = null;
      snapMarker.style.display = "none";
      clearGroup();
    }

    async function finish() {
      if (sketch.entities.length === 0) {
        cancel();
        return;
      }
      if (!liveSync) {
        host.commit({
          type: "add_sketch",
          plane: host.planePayload(plane),
          entities: sketch.entities,
          constraints: sketch.constraints,
        });
        return;
      }
      await sync();
      // A sync that failed leaves the document behind the sketch. Send the whole sketch instead.
      if (!model.sameSketch(sketch, synced)) {
        host.commit({
          type: "update_sketch_entities",
          id: editing.id,
          entities: sketch.entities,
          constraints: sketch.constraints,
        });
        return;
      }
      host.close();
    }

    /// Throws the sketch away. One that is in the document has been saved as
    /// it was drawn, so this puts back what it was when the sketcher opened.
    async function cancel() {
      if (liveSync && original && !model.sameSketch(sketch, original)) {
        sketch = copy(original);
        await sync();
      }
      host.cancel();
    }

    function snapshot() {
      return {
        active,
        tool,
        entities: JSON.parse(JSON.stringify(sketch.entities)),
        constraints: JSON.parse(JSON.stringify(sketch.constraints)),
        dof,
        states: { ...states },
        selection: [...selection],
        snap: hover?.snap
          ? {
              name: snapName(hover.snap),
              reference: hover.snap.reference,
              curve: hover.snap.curve,
              uv: hover.snap.uv,
            }
          : null,
        message,
        dirty,
        editing: editing ? editing.id : null,
        constraintIds: sketch.constraints.map((constraint) => constraint.id),
        selectedConstraint,
        conflicting: [...conflicting],
        showConstraints,
        glyphs: labels.filter((label) => label.element.classList.contains("sketch-glyph")).length,
        undoDepth: undoStack.length,
        redoDepth: redoStack.length,
        synced: liveSync ? model.sameSketch(sketch, synced) : null,
      };
    }

    /// Where [u, v] is on screen, in page pixels, for tests to click.
    function screenPointOfUv(uv) {
      camera.updateMatrixWorld();
      const projected = toWorld(uv).project(camera);
      const rect = renderer.domElement.getBoundingClientRect();
      return {
        x: rect.left + ((projected.x + 1) / 2) * rect.width,
        y: rect.top + ((1 - projected.y) / 2) * rect.height,
      };
    }

    for (const button of ui.tools) {
      button.addEventListener("click", () => setTool(button.dataset.tool));
    }
    ui.dimension.addEventListener("input", () => {
      if (!dimension?.offset) {
        return;
      }
      dimension.offset.edited = true;
      updateOffsetPreview();
    });
    for (const button of ui.constraints) {
      button.addEventListener("click", () => applyConstraint(button.dataset.constraint));
    }
    ui.finish.addEventListener("click", finish);
    ui.cancel.addEventListener("click", cancel);
    if (ui.construction) {
      ui.construction.addEventListener("click", toggleConstruction);
    }
    if (ui.mirror) {
      ui.mirror.addEventListener("click", mirrorSelection);
    }
    if (ui.toggle) {
      ui.toggle.addEventListener("click", () => {
        showConstraints = !showConstraints;
        render();
      });
    }

    return {
      begin,
      end,
      frame,
      pointerMove,
      pointerDown,
      pointerUp,
      doubleClick,
      keyDown,
      remoteChanged,
      cancel,
      sync,
      snapshot,
      screenPointOfUv,
      get active() {
        return active;
      },
      CONSTRAINTS,
    };
  }

  root.createSketcher = createSketcher;
})(globalThis);
