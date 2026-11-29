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

  const SNAP_NAMES = { origin: "Origin", p0: "Endpoint", p1: "Endpoint", c: "Centre" };
  const VALUE_KINDS = ["distance", "distance_x", "distance_y", "radius", "diameter", "angle"];
  const FORMAT = {
    distance: (value) => value.toFixed(2),
    distance_x: (value) => `↔ ${value.toFixed(2)}`,
    distance_y: (value) => `↕ ${value.toFixed(2)}`,
    radius: (value) => `R${value.toFixed(2)}`,
    diameter: (value) => `⌀${value.toFixed(2)}`,
    angle: (value) => `${value.toFixed(1)}°`,
  };
  const TOOL_KEYS_INVERSE = [...Object.values(TOOL_KEYS), ...BUTTON_TOOLS];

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

  const HITS_UNDER_POINTER = ["line", "select", "dimension", "fillet", "trim", "extend", "offset"];

  class Sketcher {
    /// For each drawing tool, the shape the next click would finish, from the
    /// first point to the pointer.
    previews = {
      line: (from, to) => [from, to],
      rectangle: (from, to) => [from, [to[0], from[1]], to, [from[0], to[1]], from],
      circle: (from, to) =>
        this.polyline({ kind: "circle", c: from, r: Math.hypot(to[0] - from[0], to[1] - from[1]) }),
      arc: (from, to) => {
        if (this.pending.length === 1) {
          return [from, to];
        }
        const arc = this.model.arcThrough(from, this.pending[1].uv, to);
        return arc ? this.polyline({ kind: "arc", ...arc }) : [from, this.pending[1].uv];
      },
    };

    /// For each button tool, its new curves from the clicked points `uv`, on
    /// `base`, or null when it needs more points.
    shapeBuilders = {
      "center-rectangle": (base, uv) => this.model.addCenterRectangle(base, uv[0], uv[1]),
      polygon: (base, uv) => this.model.addPolygon(base, uv[0], uv[1], this.sides()),
      slot: (base, uv) =>
        uv.length < 3
          ? null
          : this.model.addSlot(base, uv[0], uv[1], this.model.slotRadius(uv[0], uv[1], uv[2])),
      "circle-3": (base, uv) =>
        uv.length < 3 ? null : this.model.addCircleThrough(base, uv[0], uv[1], uv[2]),
      "tangent-arc": (base, uv, points, partial) => this.tangentArcShape(base, uv, points, partial),
    };

    /// For each drawing tool, its shape from the clicked points: {next, added,
    /// joins}, with `next` null when the shape has no size. `joins` pairs each
    /// click with the new point it becomes.
    drawn = {
      line: (points) => {
        const added = this.model.addLine(this.sketch, points[0].uv, points[1].uv);
        const joins = [
          [points[0], `${added.id}.p0`],
          [points[1], `${added.id}.p1`],
        ];
        const next = points[1].align
          ? this.model.withConstraint(added.sketch, { kind: points[1].align, e: added.id })
          : added.sketch;
        return { next, added, joins };
      },
      rectangle: (points) => {
        const added = this.model.addRectangle(this.sketch, points[0].uv, points[1].uv);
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
        const added = r > 1e-6 ? this.model.addCircle(this.sketch, points[0].uv, r) : null;
        return { next: added?.sketch, added, joins: added ? [[points[0], `${added.id}.c`]] : [] };
      },
      arc: (points) => {
        const added = this.model.addArc(this.sketch, points[0].uv, points[1].uv, points[2].uv);
        return { next: added?.sketch, added, joins: added ? this.arcJoins(points, added) : [] };
      },
    };

    /// For the tools a press does more than place a point with, what it does.
    presses = {
      trim: (event) => this.cutClick(this.selectionUnder(event)),
      extend: (event) => this.cutClick(this.selectionUnder(event)),
      offset: (event) => this.cutClick(this.selectionUnder(event)),
      select: (event) => {
        const under = this.selectionUnder(event);
        if (under) {
          this.press = {
            x: event.clientX,
            y: event.clientY,
            hit: under.hit,
            uv: under.uv,
            dragging: false,
            additive: event.shiftKey,
          };
        }
      },
      dimension: (event) => this.dimensionClick(this.selectionUnder(event)?.hit),
      fillet: (event) => {
        const under = this.selectionUnder(event);
        if (under?.hit && under.hit.kind === "point") {
          this.startFillet(under.hit.reference);
        } else {
          this.setMessage("Click a point where two lines meet");
        }
      },
      project: (event) => {
        const pick = this.host.pickProjectable(event);
        if (pick) {
          this.projectPick(pick);
        } else {
          this.setMessage(
            "Nothing to project there. Click an edge of another sketch, or of the part",
          );
        }
      },
    };

    /// The keys of the sketch itself, by the lower case of event.key.
    keys = {
      escape: () => this.stepBack(),
      enter: () => {
        if (this.tool === "line" && this.pending.length > 0) {
          this.endChain();
        } else {
          this.finish();
        }
      },
      x: () => this.toggleConstruction(),
      m: () => this.mirrorSelection(),
      delete: (event) => {
        this.deleteSelection();
        event.preventDefault();
      },
      backspace: (event) => {
        this.deleteSelection();
        event.preventDefault();
      },
    };

    constructor(host) {
      this.host = host;
      this.initState();
      this.THREE = this.host.THREE;
      this.scene = this.host.scene;
      this.camera = this.host.camera;
      this.renderer = this.host.renderer;
      this.model = this.host.model;
      this.solver = this.host.solver;
      this.group = new this.THREE.Group();
      this.scene.add(this.group);
      this.ui = this.host.ui;
      this.sketch = this.model.emptySketch();
      this.snapMarker.className = "sketch-snap";
      this.snapMarker.style.display = "none";
      this.snapMarker.innerHTML = '<span class="glyph"></span><span class="text"></span>';
      this.ui.labels.appendChild(this.snapMarker);

      this.wireUi();
    }

    /// The state a sketcher starts with. Set here, not as class fields, so Biome
    /// does not read each one's first value as its only type.
    initState() {
      this.gcsPromise = null;
      this.gcs = null;

      this.plane = null;
      this.editing = null; // the feature being redrawn, or null for a new sketch
      this.states = {};
      this.dof = null;
      this.tool = "select";
      this.pending = []; // points placed for the shape in progress: {uv, reference}
      this.hover = null; // {uv, hit}
      this.selection = []; // entity ids and point references
      this.press = null; // a pointer that went down in the select tool: {x, y, hit, uv, dragging}
      this.dimension = null; // the open dimension box: {constraint, anchor, index}
      this.message = "";
      this.offsetPreview = null; // polylines of the offset the open box would make
      this.active = false;
      this.dirty = false;
      this.selectedConstraint = null; // id of the glyph or dimension label that is selected
      this.conflicting = []; // ids of the constraints the last refused change ran into
      this.showConstraints = true;
      this.undoStack = [];
      this.redoStack = [];
      // Only for a sketch already in the document: what the document holds as of
      // the last sync, what the sketch was when it opened, and the queue of syncs.
      this.liveSync = false;
      this.synced = null;
      this.original = null;
      this.queue = Promise.resolve();

      this.dots = null;

      // --- The snap marker -----------------------------------------------------------
      this.snapMarker = document.createElement("div");

      // --- Dimension labels -----------------------------------------------------
      this.labels = [];

      // Labels are kept between renders and matched by constraint id and position.
      // Rebuilding them on every render would replace the element under the mouse
      // between the two clicks of a double-click, and the second click would miss.
      this.elements = new Map();
      this.chainStart = null;

      this.projecting = false;
    }

    /// Connects the sketch panel's buttons and fields to the sketcher.
    wireUi() {
      for (const button of this.ui.tools) {
        button.addEventListener("click", () => this.setTool(button.dataset.tool));
      }
      this.ui.dimension.addEventListener("input", () => {
        if (!this.dimension?.offset) {
          return;
        }
        this.dimension.offset.edited = true;
        this.updateOffsetPreview();
      });
      for (const button of this.ui.constraints) {
        button.addEventListener("click", () => this.applyConstraint(button.dataset.constraint));
      }
      this.ui.finish.addEventListener("click", () => this.finish());
      this.ui.cancel.addEventListener("click", () => this.cancel());
      if (this.ui.construction) {
        this.ui.construction.addEventListener("click", () => this.toggleConstruction());
      }
      if (this.ui.mirror) {
        this.ui.mirror.addEventListener("click", () => this.mirrorSelection());
      }
      if (this.ui.toggle) {
        this.ui.toggle.addEventListener("click", () => {
          this.showConstraints = !this.showConstraints;
          this.render();
        });
      }
    }
    ensureSolver() {
      if (!this.gcsPromise) {
        this.gcsPromise = root.Planegcs.createSolver().then((made) => {
          this.gcs = made;
          return made;
        });
      }
      return this.gcsPromise;
    }

    // --- Plane geometry ----------------------------------------------------
    toWorld([u, v]) {
      return this.plane.origin
        .clone()
        .addScaledVector(this.plane.xDir, u)
        .addScaledVector(this.plane.yDir, v);
    }

    pointerUv(event) {
      const ray = this.host.rayFor(event);
      const target = new this.THREE.Vector3();
      const infinite = new this.THREE.Plane().setFromNormalAndCoplanarPoint(
        this.plane.normal,
        this.plane.origin,
      );
      if (!ray.intersectPlane(infinite, target)) {
        return null;
      }
      const local = target.sub(this.plane.origin);
      return [local.dot(this.plane.xDir), local.dot(this.plane.yDir)];
    }

    /// A pick radius of `pixels` on screen, in mm on the plane.
    radius(pixels, uv) {
      return this.host.worldRadius(pixels, this.toWorld(uv || [0, 0]));
    }

    polyline(entity) {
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
    dispose(object) {
      object.geometry.dispose();
      object.material.dispose();
    }

    line(points, colour, dashed) {
      const geometry = new this.THREE.BufferGeometry().setFromPoints(
        points.map((point) => this.toWorld(point)),
      );
      const material = dashed
        ? new this.THREE.LineDashedMaterial({
            color: this.host.srgb(colour),
            depthTest: false,
            dashSize: this.radius(7),
            gapSize: this.radius(4),
          })
        : new this.THREE.LineBasicMaterial({ color: this.host.srgb(colour), depthTest: false });
      const object = new this.THREE.Line(geometry, material);
      if (dashed) {
        object.computeLineDistances();
      }
      object.renderOrder = 1000;
      return object;
    }

    /// Straight pieces in world space, as the pairs of points they run between.
    segments(points, colour) {
      const object = new this.THREE.LineSegments(
        new this.THREE.BufferGeometry().setFromPoints(points),
        new this.THREE.LineBasicMaterial({ color: this.host.srgb(colour), depthTest: false }),
      );
      object.renderOrder = 1002;
      return object;
    }

    isReferenceEntity(id) {
      return this.sketch.entities.some((entity) => entity.id === id && entity.reference);
    }

    chosen() {
      const constraint =
        this.selectedConstraint &&
        this.sketch.constraints.find((item) => item.id === this.selectedConstraint);
      return constraint ? this.model.constraintEntities(this.sketch, constraint) : [];
    }

    colourOf(id) {
      if (this.selection.includes(id) || this.chosen().includes(id)) {
        return COLOURS.selected;
      }
      if (
        this.hover?.hit &&
        this.hover.hit.kind === "entity" &&
        this.hover.hit.reference === id &&
        this.tool !== "line"
      ) {
        return COLOURS.hover;
      }
      if (this.isReferenceEntity(id)) {
        return COLOURS.reference;
      }
      return this.states[id] === "fixed" ? COLOURS.fixed : COLOURS.free;
    }
    render() {
      this.clearGroup();
      // Construction shapes and projected references are dashed: they bound no region.
      for (const entity of this.sketch.entities) {
        this.group.add(
          this.line(
            this.polyline(entity),
            this.colourOf(entity.id),
            entity.construction || entity.reference,
          ),
        );
      }

      this.dots = this.pointDots();
      this.dots.renderOrder = 1001;
      this.group.add(this.dots);

      this.addPreviews();
      this.renderLabels();
      this.renderSnap();
      this.renderPanel();
    }

    clearGroup() {
      while (this.group.children.length > 0) {
        this.dispose(this.group.children.pop());
      }
    }

    /// The shapes the next click would make, and the outline a projection would take.
    addPreviews() {
      const preview = this.previewShape();
      const shapes = [
        ...(preview ? [preview] : []),
        ...this.previewShapes(),
        ...(this.offsetPreview || []),
      ];
      for (const shape of shapes) {
        this.group.add(this.line(shape, COLOURS.preview));
      }
      if (this.hover?.project) {
        this.group.add(this.segments(this.hover.project.segments, COLOURS.hover));
      }
    }

    /// Every point of the sketch as a dot, coloured by selection and hover.
    pointDots() {
      const references = [
        this.model.ORIGIN,
        ...this.sketch.entities.flatMap((entity) =>
          this.solver.POINTS[entity.kind].map((name) => `${entity.id}.${name}`),
        ),
      ];
      const dotColours = references.map(
        (reference) => new this.THREE.Color(this.host.srgb(this.dotColour(reference))),
      );
      const geometry = new this.THREE.BufferGeometry().setFromPoints(
        references.map((reference) => this.toWorld(this.solver.pointOf(this.sketch, reference))),
      );
      geometry.setAttribute(
        "color",
        new this.THREE.Float32BufferAttribute(
          dotColours.flatMap((colour) => [colour.r, colour.g, colour.b]),
          3,
        ),
      );
      return new this.THREE.Points(
        geometry,
        new this.THREE.PointsMaterial({
          size: 7,
          sizeAttenuation: false,
          vertexColors: true,
          depthTest: false,
        }),
      );
    }

    dotColour(reference) {
      if (this.selection.includes(reference)) {
        return COLOURS.selected;
      }
      if (
        this.hover?.hit &&
        this.hover.hit.kind === "point" &&
        this.hover.hit.reference === reference
      ) {
        return COLOURS.hover;
      }
      return reference === this.model.ORIGIN ? COLOURS.origin : 0xff_ff_ff;
    }

    /// What the next click would snap to, in words: "Centre", "On circle".
    snapName(snapped) {
      return snapped.reference ? SNAP_NAMES[snapped.reference.split(".").pop()] : snapped.label;
    }

    renderSnap() {
      const snapped = this.active && this.hover?.snap;
      this.snapMarker.style.display = snapped ? "block" : "none";
      if (!snapped) {
        return;
      }
      this.snapMarker.dataset.kind = snapped.reference ? "point" : "curve";
      this.snapMarker.lastChild.textContent = this.snapName(snapped);
    }

    /// The shape the next click would finish, following the pointer.
    previewShape() {
      if (!(this.hover && this.pending.length > 0 && Object.hasOwn(this.previews, this.tool))) {
        return null;
      }
      return this.previews[this.tool](this.pending[0].uv, this.hover.uv);
    }

    /// For the shapes of several curves: every curve the next click would add.
    previewShapes() {
      if (!(this.hover && this.pending.length > 0 && BUTTON_TOOLS.includes(this.tool))) {
        return [];
      }
      const made = this.buildShape(
        [...this.pending, { uv: this.hover.uv }],
        this.model.emptySketch(),
        true,
      );
      if (made) {
        return made.sketch.entities.map((entity) => this.polyline(entity));
      }
      return this.pending.length > 1
        ? [this.pending.map((point) => point.uv).concat([this.hover.uv])]
        : [[this.pending[0].uv, this.hover.uv]];
    }

    sides() {
      return Number(this.ui.sides ? this.ui.sides.value : 6);
    }

    /// The new curves for a button tool from its clicked points, on `base`.
    /// With `partial` (a preview), a tangent arc is only its curve.
    buildShape(points, base, partial) {
      if (!Object.hasOwn(this.shapeBuilders, this.tool)) {
        return null;
      }
      return this.shapeBuilders[this.tool](
        base,
        points.map((point) => point.uv),
        points,
        partial,
      );
    }

    tangentArcShape(base, uv, points, partial) {
      const start = points[0].reference;
      if (!start) {
        return null;
      }
      const direction = this.model.exitDirection(this.sketch, start);
      const made = direction && this.model.tangentArcThrough(uv[0], direction, uv[1]);
      if (!made) {
        return null;
      }
      if (partial) {
        return {
          sketch: { entities: [{ id: "preview", kind: "arc", ...made.arc }], constraints: [] },
        };
      }
      return this.model.addTangentArc(base, start, uv[1]);
    }

    /// The label element `key`, made on first use, showing `text` for the constraint at `index`.
    labelFor(key, text, className, { constraint, index }) {
      let element = this.elements.get(key);
      if (!element) {
        element = document.createElement("div");
        element.addEventListener("click", (event) => {
          event.stopPropagation();
          this.selectConstraint(element.dataset.constraintId);
        });
        this.ui.labels.appendChild(element);
        this.elements.set(key, element);
      }
      element.className =
        className +
        (constraint.id === this.selectedConstraint ? " selected" : "") +
        (this.conflicting.includes(constraint.id) ? " conflict" : "");
      element.textContent = text;
      element.dataset.constraint = String(index);
      element.dataset.constraintId = constraint.id;
      return element;
    }

    renderLabels() {
      const wanted = new Set();
      this.labels = [];
      const stacked = new Map();
      for (const [index, constraint] of this.sketch.constraints.entries()) {
        if (VALUE_KINDS.includes(constraint.kind)) {
          this.addDimensionLabel(constraint, index, wanted);
        } else if (this.showConstraints) {
          this.addGlyphs(constraint, index, wanted, stacked);
        }
      }
      for (const [key, element] of [...this.elements].filter(([name]) => !wanted.has(name))) {
        element.remove();
        this.elements.delete(key);
      }
    }

    addDimensionLabel(constraint, index, wanted) {
      const anchor = this.model.dimensionAnchor(this.sketch, constraint);
      if (!anchor) {
        return;
      }
      const key = `${constraint.id}:dimension`;
      wanted.add(key);
      const element = this.labelFor(
        key,
        FORMAT[constraint.kind](constraint.value),
        "sketch-dimension-label",
        { constraint, index },
      );
      element.title = `${this.describe(constraint)}. Double-click to change, Delete removes it`;
      element.ondblclick = (event) => {
        event.stopPropagation();
        this.openDimension({ constraint, anchor, index });
      };
      this.labels.push({ element, anchor, index, dx: 6, dy: -22 });
    }

    addGlyphs(constraint, index, wanted, stacked) {
      for (const [position, anchor] of this.model.glyphAnchors(this.sketch, constraint).entries()) {
        // Glyphs that land on one spot sit side by side, not on top of each other.
        const spot = anchor.map((value) => value.toFixed(2)).join(",");
        const beside = stacked.get(spot) || 0;
        stacked.set(spot, beside + 1);
        const key = `${constraint.id}:${position}`;
        wanted.add(key);
        const element = this.labelFor(key, GLYPHS[constraint.kind], "sketch-glyph", {
          constraint,
          index,
        });
        element.title = `${this.describe(constraint)}. Click to select, Delete removes it`;
        this.labels.push({ element, anchor, index, dx: 4 + beside * 18, dy: 4 });
      }
    }

    describe(constraint) {
      return this.model.describeConstraint(constraint);
    }

    selectConstraint(id) {
      this.selectedConstraint = id;
      this.selection = [];
      this.conflicting = [];
      this.setMessage(
        this.describe(this.sketch.constraints.find((constraint) => constraint.id === id)) +
          " is selected. Delete removes it.",
      );
      this.render();
    }

    placeAt(element, anchor, dx, dy) {
      const rect = this.renderer.domElement.getBoundingClientRect();
      const projected = this.toWorld(anchor).project(this.camera);
      element.style.left = `${rect.left + ((projected.x + 1) / 2) * rect.width + dx}px`;
      element.style.top = `${rect.top + ((1 - projected.y) / 2) * rect.height + dy}px`;
    }

    /// Puts each label, and the open box, where its anchor is on screen. Runs
    /// every frame, because the camera can move under them.
    frame() {
      if (!this.active) {
        return;
      }
      for (const label of this.labels) {
        this.placeAt(label.element, label.anchor, label.dx, label.dy);
      }
      if (this.dimension) {
        this.placeAt(this.ui.dimension, this.dimension.anchor, 6, 6);
      }
      if (this.hover?.snap) {
        this.placeAt(this.snapMarker, this.hover.snap.uv, 0, 0);
      }
    }

    openDimension(open) {
      this.dimension = open;
      this.ui.dimension.style.display = "block";
      // Placed now, not on the next frame, so it never shows at the corner first.
      this.placeAt(this.ui.dimension, open.anchor, 6, 6);
      // A new dimension on one pick waits for a second, which may be the shape
      // under the box, so the box lets that click through to the sketch.
      const waitsForSecondPick =
        (open.index === null || open.index === undefined) &&
        open.selection &&
        open.selection.length === 1;
      this.ui.dimension.style.pointerEvents = waitsForSecondPick ? "none" : "";
      this.ui.dimension.value = open.constraint.value.toFixed(
        open.constraint.kind === "angle" ? 1 : 2,
      );
      this.ui.dimension.focus();
      this.ui.dimension.select();
      const orient =
        open.selection &&
        open.selection.length === 2 &&
        open.selection.every(this.model.isPointReference)
          ? ". H across, V up, A straight"
          : "";
      this.setMessage(`${open.constraint.kind}: type a value and press Enter${orient}`);
    }

    closeDimension() {
      this.dimension = null;
      this.offsetPreview = null;
      this.selection = [];
      this.ui.dimension.style.display = "none";
      this.ui.dimension.blur();
      this.render();
    }

    acceptDimension() {
      const value = Number.parseFloat(this.ui.dimension.value);
      if (!Number.isFinite(value) || (value <= 0 && this.dimension.constraint.kind !== "angle")) {
        this.setMessage("Type a number above zero");
        return;
      }
      if (this.dimension.offset) {
        this.attempt(() => this.acceptOffset(value));
        return;
      }
      if (this.dimension.fillet) {
        this.attempt(() => {
          if (this.change(this.model.addFillet(this.sketch, this.dimension.fillet, value).sketch)) {
            this.closeDimension();
          }
        });
        return;
      }
      this.acceptConstraint(value);
    }

    /// A new dimension, or a changed one, with `value`.
    acceptConstraint(value) {
      const constraint = { ...this.dimension.constraint, value };
      const next =
        this.dimension.index === null || this.dimension.index === undefined
          ? this.model.withConstraint(this.sketch, constraint)
          : this.model.replaceConstraint(this.sketch, this.dimension.index, constraint);
      if (this.change(next)) {
        this.closeDimension();
      }
    }

    /// Runs `edit`, showing the message of any Error it throws.
    attempt(edit) {
      try {
        edit();
      } catch (error) {
        this.setMessage(error.message);
      }
    }

    acceptOffset(value) {
      const made = root.SketchTools.offsetChain(
        this.sketch,
        this.dimension.offset.id,
        this.dimension.offset.side * value,
      );
      if (!this.change(made.sketch)) {
        return;
      }
      this.closeDimension();
      this.selection = made.ids;
      const shapes = made.ids.length === 1 ? "shape" : "shapes";
      this.setMessage(`Offset ${made.ids.length} ${shapes} by ${value}`);
      this.render();
    }

    // --- Changing the sketch ---------------------------------------------------
    setMessage(text) {
      this.message = text;
      this.renderPanel();
    }

    /// Solves `next` and adopts it, or refuses and says why. Every edit goes
    /// through here, so a constraint that contradicts the others is turned
    /// away with the sketch untouched.
    change(next, options) {
      if (!this.gcs) {
        return false;
      }
      const solved = this.solver.solve(this.gcs, next, options);
      if (!solved.ok) {
        this.refuse(next, solved);
        return false;
      }
      const dragging = Boolean(options?.drag);
      // A drag is one step in the history, taken when it starts.
      if (!dragging) {
        this.remember();
      }
      ({ sketch: this.sketch } = solved);
      this.dirty = true;
      this.conflicting = [];
      this.refreshStates(options?.drag);
      this.message = "";
      this.render();
      if (!dragging) {
        this.sync();
      }
      return true;
    }

    /// Says which constraints `next` ran into.
    refuse(next, solved) {
      // The solver reports every constraint in the clashing group, which can
      // be most of a rectangle. The dimensions are what a person set on
      // purpose, so name those, and fall back to the group when there are none.
      const named = solved.conflicting.map((index) => next.constraints[index]).filter(Boolean);
      const dimensions = named.filter((constraint) => VALUE_KINDS.includes(constraint.kind));
      const shown = (dimensions.length > 0 ? dimensions : named).slice(0, 3);
      this.conflicting = shown.map((constraint) => constraint.id);
      this.setMessage(
        shown.length > 0
          ? `That conflicts with ${shown.map((constraint) => this.describe(constraint)).join(" and ")}`
          : "That conflicts with the constraints already there",
      );
      this.render();
    }

    // --- Undo and redo ---------------------------------------------------------
    // Local to the sketcher, so Cmd+Z in a sketch steps back through this
    // sketch's own changes and never through the document's.
    remember() {
      this.undoStack.push(copy(this.sketch));
      this.undoStack.splice(0, this.undoStack.length - UNDO_LIMIT);
      this.redoStack = [];
    }

    step(from, to, word) {
      if (from.length === 0) {
        this.setMessage(`Nothing to ${word}`);
        return;
      }
      to.push(copy(this.sketch));
      this.sketch = from.pop();
      this.selection = [];
      this.selectedConstraint = null;
      this.conflicting = [];
      this.dirty = true;
      if (this.gcs) {
        this.refreshStates(false);
      }
      this.setMessage(word === "undo" ? "Undone" : "Redone");
      this.render();
      this.sync();
    }

    undo() {
      return this.step(this.undoStack, this.redoStack, "undo");
    }
    redo() {
      return this.step(this.redoStack, this.undoStack, "redo");
    }

    // --- Keeping a sketch in the document in step -------------------------------
    /// Sends what changed since the last sync. One at a time, in order, so a
    /// slow reply cannot be overtaken by the change after it.
    sync() {
      if (!this.liveSync) {
        return this.queue;
      }
      this.queue = this.queue.then(() => this.pushChanges());
      return this.queue;
    }

    async pushChanges() {
      while (this.active && this.liveSync && !this.model.sameSketch(this.sketch, this.synced)) {
        const sent = copy(this.sketch);
        try {
          // biome-ignore lint/performance/noAwaitInLoops: one update at a time, in order, by design
          await this.host.updateSketch(this.editing.id, sent);
          this.synced = sent;
        } catch (error) {
          if (!(await this.recover(error))) {
            return;
          }
        }
      }
    }

    /// The engine refused an update. A stale revision means something else
    /// edited the document: if that left this sketch alone, send again, and if
    /// not, take theirs and drop the change that lost.
    async recover(error) {
      if (!STALE.test(error.message)) {
        this.setMessage(`Could not save: ${error.message}`);
        return false;
      }
      const remote = await this.host.fetchSketch(this.editing.id);
      if (!remote) {
        this.setMessage("This sketch was removed from the document");
        this.liveSync = false;
        return false;
      }
      if (
        this.model.sameSketch(
          this.model.withConstraintIds(remote),
          this.model.withConstraintIds(this.synced),
        )
      ) {
        return true;
      }
      this.adopt(remote);
      this.setMessage("It was changed elsewhere, so your last change was dropped");
      return true;
    }

    /// Replaces the sketch with the document's, when someone else changed it.
    adopt(remote) {
      this.sketch = this.model.withConstraintIds(remote);
      this.synced = copy(remote);
      this.original = copy(this.sketch);
      this.undoStack = [];
      this.redoStack = [];
      this.selection = [];
      this.selectedConstraint = null;
      this.conflicting = [];
      if (this.gcs) {
        this.refreshStates(false);
      }
      this.render();
    }

    /// The viewer calls this when the document changes. A change that is not
    /// this sketcher's own is adopted. One it made itself matches `synced`.
    async remoteChanged() {
      if (!(this.active && this.liveSync)) {
        return;
      }
      await this.queue;
      const remote = await this.host.fetchSketch(this.editing.id);
      if (!(this.active && remote && this.model.sameSketch(this.sketch, this.synced))) {
        return;
      }
      if (
        this.model.sameSketch(
          this.model.withConstraintIds(remote),
          this.model.withConstraintIds(this.synced),
        )
      ) {
        return;
      }
      this.adopt(remote);
      this.setMessage("Updated from outside");
    }

    /// Which entities are fully constrained, for the colouring. Skipped while
    /// dragging: it costs a solve per point and the colours settle on release.
    refreshStates(dragging) {
      if (dragging) {
        return;
      }
      ({ states: this.states, dof: this.dof } = this.solver.entityStates(this.gcs, this.sketch));
    }

    // --- Tools -------------------------------------------------------------------
    setTool(name) {
      if (!TOOL_KEYS_INVERSE.includes(name)) {
        return;
      }
      this.tool = name;
      this.pending = [];
      this.selection = [];
      this.hover = null;
      if (this.dimension) {
        this.closeDimension();
      }
      this.setMessage("");
      this.render();
    }

    /// The world axes that are shown and lie in the sketch plane, as the sketch
    /// axes a point can be put on. An axis that crosses the plane, or runs
    /// beside it, gives nothing to snap to, so Z on an XY sketch adds nothing
    /// that the origin does not already give.
    shownAxes() {
      const along = {
        axis_u: this.plane.xDir.clone().normalize(),
        axis_v: this.plane.yDir.clone().normalize(),
      };
      return this.host.visibleAxes().flatMap((world) => {
        const offAxis = this.plane.origin
          .clone()
          .addScaledVector(world.direction, -this.plane.origin.dot(world.direction));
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
    target(uv) {
      return this.model.snap(this.sketch, uv, this.radius(SNAP_PIXELS, uv), this.shownAxes());
    }

    place(event) {
      const raw = this.pointerUv(event);
      if (!raw) {
        return;
      }
      const point = this.aligned(this.target(raw));
      if (
        this.tool === "tangent-arc" &&
        this.pending.length === 0 &&
        !(point.reference && this.model.exitDirection(this.sketch, point.reference))
      ) {
        this.setMessage("Start on the end of a line or arc");
        this.render();
        return;
      }
      this.pending.push(point);
      if (this.pending.length < 1 + PLACING[this.tool].length) {
        this.setMessage(PLACING[this.tool][this.pending.length - 1]);
        this.render();
        return;
      }
      this.finishShape();
    }

    /// Drawing a line nearly level or upright makes it exactly so.
    aligned(point) {
      if (!(this.tool === "line" && this.pending.length > 0 && !point.reference && !point.curve)) {
        return point;
      }
      const from = this.pending[0].uv;
      const direction = this.model.alignment(from, point.uv, ALIGN_DEGREES);
      if (direction === "horizontal") {
        return { uv: [point.uv[0], from[1]], reference: null, curve: null, align: direction };
      }
      if (direction === "vertical") {
        return { uv: [from[0], point.uv[1]], reference: null, curve: null, align: direction };
      }
      return point;
    }

    /// The arc may run the other way round, so join each end to whichever of
    /// its own ends is nearer.
    arcJoins(points, added) {
      const ends = ["p0", "p1"].map((name) =>
        this.solver.pointOf(added.sketch, `${added.id}.${name}`),
      );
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
    buttonShape(points) {
      const added = this.buildShape(points, this.sketch, false);
      if (!added) {
        return { next: null, added, joins: [] };
      }
      let next = added.sketch;
      if (this.tool === "center-rectangle" && points[0].reference) {
        next = this.model.centreOn(next, points[0].reference, added.diagonals);
      }
      // The circle has no point of its own where it was clicked, so a clicked sketch point goes on the circle.
      if (this.tool === "circle-3") {
        for (const point of points.filter((item) => item.reference)) {
          next = this.model.withConstraint(next, {
            kind: "point_on",
            a: point.reference,
            b: added.id,
          });
        }
      }
      return { next, added, joins: this.buttonJoins(points, added) };
    }

    finishShape() {
      const points = this.pending;
      const made = this.joinedShape(points);
      if (!made) {
        this.pending = [];
        this.setMessage("That shape has no size");
        this.render();
        return;
      }
      const closedLoop =
        this.tool === "line" && points[1].reference && points[1].reference === this.chainStart;
      const accepted = this.change(made.next);
      if (accepted && this.tool === "line" && !closedLoop) {
        this.continueChain(points[0], made.added);
      } else {
        // A refused shape keeps the chain it was part of; a finished one ends it.
        this.chainStart = accepted ? null : this.chainStart;
        this.pending = [];
      }
      this.render();
    }

    /// The current tool's shape from `points`, joined to what each click
    /// snapped to: {next, added}. Null when it has no size.
    joinedShape(points) {
      const made = BUTTON_TOOLS.includes(this.tool)
        ? this.buttonShape(points)
        : this.drawn[this.tool](points);
      if (!made.next) {
        return null;
      }
      let { next } = made;
      for (const [snapped, fresh] of made.joins) {
        next = this.model.join(next, snapped, fresh);
      }
      return { next, added: made.added };
    }

    /// A line just drawn: the next one starts at its end.
    continueChain(first, added) {
      if (!this.chainStart) {
        this.chainStart = first.reference || `${added.id}.p0`;
      }
      this.pending = [
        { uv: this.solver.pointOf(this.sketch, `${added.id}.p1`), reference: `${added.id}.p1` },
      ];
      this.setMessage(PLACING.line[0]);
    }

    buttonJoins(points, added) {
      return Object.hasOwn(BUTTON_JOINS, this.tool) ? BUTTON_JOINS[this.tool](points, added) : [];
    }

    endChain() {
      this.pending = [];
      this.chainStart = null;
      this.setMessage("");
      this.render();
    }

    // --- Selecting and dragging -----------------------------------------------------
    toggleSelected(reference, additive) {
      if (this.selection.includes(reference)) {
        this.selection = this.selection.filter((item) => item !== reference);
      } else {
        this.selection = additive ? [...this.selection, reference] : [reference];
      }
    }

    dimensionClick(hit) {
      if (!hit) {
        return;
      }
      this.toggleSelected(hit.reference, true);
      // A line or circle alone is enough for a dimension. Points and lines
      // want a second pick, and a second line turns the length into an angle.
      const suggestion = this.model.suggestDimension(this.sketch, this.selection);
      if (suggestion) {
        this.openDimension({
          constraint: suggestion.constraint,
          anchor: suggestion.anchor,
          index: null,
          selection: [...this.selection],
        });
      } else {
        this.render();
      }
    }

    /// A new dimension's box is open on one pick, say a line's length. Clicking
    /// another shape or point then measures between the two instead: two lines
    /// give the gap between them, two points the distance, a line and a circle nothing.
    addSecondPick(event) {
      const isNew = this.dimension.index === null || this.dimension.index === undefined;
      if (this.tool !== "dimension" || !isNew || !this.dimension.selection) {
        return;
      }
      const under = this.selectionUnder(event);
      if (!under?.hit || this.dimension.selection.includes(under.hit.reference)) {
        return;
      }
      const picks = [...this.dimension.selection, under.hit.reference];
      const suggestion = this.model.suggestDimension(this.sketch, picks);
      if (!suggestion) {
        this.setMessage("Those two cannot be dimensioned together");
        return;
      }
      this.selection = picks;
      this.openDimension({
        constraint: suggestion.constraint,
        anchor: suggestion.anchor,
        index: null,
        selection: picks,
      });
      this.render();
    }

    selectionUnder(event) {
      const uv = this.pointerUv(event);
      return uv ? { uv, hit: this.model.hit(this.sketch, uv, this.radius(SNAP_PIXELS, uv)) } : null;
    }

    applyConstraint(kind) {
      try {
        const constraints = this.model.constraintsFor(this.sketch, kind, this.selection);
        if (
          this.change(
            constraints.reduce(
              (next, constraint) => this.model.withConstraint(next, constraint),
              this.sketch,
            ),
          )
        ) {
          this.selection = [];
        }
      } catch (error) {
        this.setMessage(error.message);
      }
      this.render();
    }

    deleteSelection() {
      if (this.selectedConstraint) {
        const id = this.selectedConstraint;
        this.selectedConstraint = null;
        this.change(this.model.removeConstraintById(this.sketch, id));
        return;
      }
      const known = new Set(this.sketch.entities.map((entity) => entity.id));
      const ids = [
        ...new Set(this.selection.map((reference) => this.model.entityIdOf(reference))),
      ].filter((id) => known.has(id));
      if (ids.length === 0) {
        return;
      }
      this.selection = [];
      this.change(this.model.deleteEntities(this.sketch, ids));
    }

    /// The shapes and the line for a mirror: the selection's last pick, if it is
    /// a line, is what to mirror across, and the rest are mirrored. Null when the
    /// selection is not that.
    mirrorPlan() {
      const ids = [
        ...new Set(this.selection.map((reference) => this.model.entityIdOf(reference))),
      ].filter((id) => this.sketch.entities.some((entity) => entity.id === id));
      const last = this.selection.length > 0 ? this.model.entityIdOf(this.selection.at(-1)) : null;
      const across = this.sketch.entities.find(
        (entity) => entity.id === last && entity.kind === "line",
      );
      return across && ids.length > 1 ? { ids: ids.filter((id) => id !== last), line: last } : null;
    }

    /// Copies the selected shapes across the selected line, tied to the originals
    /// by symmetric constraints, so the copy follows when the original moves.
    mirrorSelection() {
      const plan = this.mirrorPlan();
      if (!plan) {
        this.setMessage(
          "Select the shapes, then shift-click the line to mirror across, then Mirror",
        );
        return;
      }
      try {
        const mirrored = this.model.mirrorEntities(this.sketch, plan.ids, plan.line);
        if (this.change(mirrored.sketch)) {
          this.selection = mirrored.ids;
          this.setMessage(
            "Mirrored " +
              mirrored.ids.length +
              (mirrored.ids.length === 1 ? " shape" : " shapes") +
              ", tied to the originals",
          );
        }
      } catch (error) {
        this.setMessage(error.message);
      }
      this.render();
    }

    /// Flips the selected shapes between solid and construction. Construction
    /// shapes are dashed and bound no region, so they guide without being extruded.
    toggleConstruction() {
      const ids = [...new Set(this.selection.map((reference) => this.model.entityIdOf(reference)))];
      const next = this.model.toggleConstruction(this.sketch, ids);
      if (!next) {
        this.setMessage(
          ids.length > 0
            ? "A projected reference is always construction"
            : "Select a shape first, then toggle construction",
        );
        return;
      }
      this.change(next);
      this.setMessage(
        next.entities.some((entity) => ids.includes(entity.id) && entity.construction)
          ? "Now construction: dashed, no region"
          : "Now a solid shape again",
      );
    }

    /// Opens the radius box for rounding the corner at `reference`.
    startFillet(reference) {
      const suggested = this.model.suggestFilletRadius(this.sketch, reference);
      if (suggested === null) {
        this.setMessage("Click a point where exactly two lines meet");
        return;
      }
      this.openDimension({
        constraint: { kind: "radius", value: suggested },
        anchor: this.solver.pointOf(this.sketch, reference),
        index: null,
        fillet: reference,
      });
      this.setMessage("Fillet radius: type a value and press Enter");
    }

    /// A click with Trim, Extend or Offset. Trim and Extend edit at once; Offset
    /// opens the distance box and waits for the side and the number.
    cutClick(under) {
      // The nearest curve, not what is under a point: the origin or a corner is no use here.
      const curve =
        under && this.model.snapToCurve(this.sketch, under.uv, this.radius(SNAP_PIXELS, under.uv));
      const id = curve?.entity;
      if (!id) {
        this.setMessage("Click a line, arc or circle");
        return;
      }
      this.attempt(() =>
        this.tool === "offset" ? this.startOffset(id, under.uv) : this.trimOrExtend(id, under.uv),
      );
    }

    startOffset(id, uv) {
      const side = root.SketchTools.sideOf(this.sketch, id, uv) || 1;
      this.openDimension({
        constraint: { kind: "distance", value: 5 },
        anchor: uv,
        index: null,
        offset: { id, side, edited: false },
      });
      this.setMessage("Move to the side to offset to, type a distance, press Enter");
      this.updateOffsetPreview();
    }

    trimOrExtend(id, uv) {
      const edit =
        this.tool === "trim"
          ? root.SketchTools.trimEntity(this.sketch, id, uv)
          : root.SketchTools.extendEntity(this.sketch, id, uv);
      if (this.change(edit.sketch)) {
        this.selection = [];
        this.setMessage(this.tool === "trim" ? `Trimmed ${id}` : `Extended ${id}`);
      }
    }

    /// The pointer moved with the offset box open: the side it is on, and the
    /// distance to the shape until a number has been typed.
    moveOffset(uv) {
      const open = this.dimension.offset;
      const entity = this.sketch.entities.find((item) => item.id === open.id);
      const side = root.SketchTools.sideOf(this.sketch, open.id, uv);
      if (side) {
        open.side = side;
      }
      if (!open.edited) {
        this.ui.dimension.value = String(
          Math.max(0.1, Math.round(this.model.distanceToEntity(entity, uv) * 10) / 10),
        );
        this.ui.dimension.select(); // the next key replaces it
      }
      this.updateOffsetPreview();
    }

    updateOffsetPreview() {
      const open = this.dimension?.offset;
      this.offsetPreview = null;
      const value = Number.parseFloat(this.ui.dimension.value);
      if (open && value > 0) {
        try {
          const made = root.SketchTools.offsetChain(this.sketch, open.id, open.side * value);
          this.offsetPreview = made.ids.map((id) =>
            this.polyline(made.sketch.entities.find((entity) => entity.id === id)),
          );
        } catch (error) {
          this.setMessage(error.message);
        }
      }
      this.render();
    }

    /// Asks the engine to project what the pointer is over into this sketch,
    /// and adds it as a locked reference.
    async projectPick(pick) {
      if (this.projecting) {
        return;
      }
      this.projecting = true;
      this.setMessage("Projecting...");
      try {
        const found = await this.host.projectReference(this.plane, pick.ref);
        const added = this.model.addReference(this.sketch, found.source, found.entity);
        if (!added) {
          this.setMessage("That edge is already projected here");
        } else if (this.change(added.sketch)) {
          this.selection = [added.id];
          this.setMessage(
            `Projected as ${added.id}, locked. Dimension it with D, or Delete removes it`,
          );
        }
      } catch (error) {
        this.setMessage(`Cannot project that: ${error.message}`);
      } finally {
        this.projecting = false;
        this.render();
      }
    }

    // --- Pointer and key events, called by the viewer ----------------------------------
    pointerMove(event) {
      const uv = this.pointerUv(event);
      if (!uv) {
        return;
      }
      this.startDragPastSlop(event);
      if (this.press?.dragging) {
        const delta = [uv[0] - this.press.uv[0], uv[1] - this.press.uv[1]];
        if (this.change(this.sketch, { drag: { ref: this.press.hit.reference, delta } })) {
          this.press.uv = uv;
        }
        return;
      }
      if (this.dimension?.offset) {
        this.moveOffset(uv);
        return;
      }
      this.hover = this.hoverAt(event, uv);
      this.renderer.domElement.style.cursor = this.cursorFor(this.hover);
      this.render();
    }

    /// A press on a point or a shape becomes a drag once it has moved a few pixels.
    startDragPastSlop(event) {
      if (!this.press || this.press.dragging || !this.press.hit) {
        return;
      }
      const moved =
        Math.hypot(event.clientX - this.press.x, event.clientY - this.press.y) > DRAG_PIXELS;
      const { reference } = this.press.hit;
      if (
        moved &&
        reference !== this.model.ORIGIN &&
        !this.isReferenceEntity(this.model.entityIdOf(reference))
      ) {
        this.press.dragging = true;
        this.remember();
        this.host.setCameraEnabled(false);
      }
    }

    /// What the pointer at `uv` is over and would snap to.
    hoverAt(event, uv) {
      const snapped = DRAWING.includes(this.tool) ? this.target(uv) : { uv };
      const free = !(snapped.reference || snapped.curve);
      return {
        uv: this.hoverUv(uv, snapped, free),
        hit: HITS_UNDER_POINTER.includes(this.tool) ? this.hitAt(uv) : null,
        snap: free ? null : snapped,
        project: this.tool === "project" ? this.host.pickProjectable(event) : undefined,
      };
    }

    /// Where the pointer draws to: a free point on a line in progress keeps it level or upright.
    hoverUv(uv, snapped, free) {
      return this.tool === "line" && this.pending.length > 0 && free
        ? this.alignedPreview(uv, snapped.uv)
        : snapped.uv;
    }

    hitAt(uv) {
      return this.model.hit(this.sketch, uv, this.radius(SNAP_PIXELS, uv));
    }

    /// The pointer for a line in progress, made level or upright when nearly so.
    alignedPreview(uv, fallback) {
      const from = this.pending[0].uv;
      const direction = this.model.alignment(from, uv, ALIGN_DEGREES);
      if (direction === "horizontal") {
        return [uv[0], from[1]];
      }
      if (direction === "vertical") {
        return [from[0], uv[1]];
      }
      return fallback;
    }

    cursorFor(over) {
      if (this.tool === "project") {
        return over.project ? "pointer" : "crosshair";
      }
      return over.hit && this.tool === "select" ? "move" : "crosshair";
    }

    pointerDown(event) {
      if (event.button !== 0) {
        return;
      }
      if (this.dimension?.offset) {
        this.acceptDimension();
      } else if (this.dimension) {
        this.addSecondPick(event);
      } else if (Object.hasOwn(this.presses, this.tool)) {
        this.presses[this.tool](event);
      } else {
        this.place(event);
      }
    }

    pointerUp() {
      const finished = this.press;
      this.press = null;
      if (finished === null) {
        return;
      }
      if (finished.dragging) {
        this.endDrag();
        return;
      }
      this.selectedConstraint = null;
      if (finished.hit) {
        this.toggleSelected(finished.hit.reference, finished.additive);
      } else if (!finished.additive) {
        this.selection = [];
      }
      this.render();
    }

    endDrag() {
      this.host.setCameraEnabled(true);
      this.refreshStates(false);
      // A drag the solver refused throughout is not a step to undo.
      if (this.undoStack.length > 0 && this.model.sameSketch(this.undoStack.at(-1), this.sketch)) {
        this.undoStack.pop();
      }
      this.render();
      this.sync();
    }

    doubleClick() {
      if (this.tool === "line") {
        this.endChain();
      }
    }

    /// True when the sketcher used the key.
    keyDown(event) {
      // The polygon's side count is a number box: its keys are typing.
      if (this.ui.sides && event.target === this.ui.sides) {
        return false;
      }
      if (event.target === this.ui.dimension) {
        return this.dimensionKey(event);
      }
      const key = event.key.toLowerCase();
      return event.metaKey || event.ctrlKey
        ? this.commandKey(event, key)
        : this.plainKey(event, key);
    }

    plainKey(event, key) {
      if (Object.hasOwn(this.keys, key)) {
        this.keys[key](event);
        return true;
      }
      if (TOOL_KEYS[key]) {
        this.setTool(TOOL_KEYS[key]);
        return true;
      }
      return false;
    }

    /// Cmd+Z undoes, Cmd+Shift+Z and Cmd+Y redo. Other command keys are not ours.
    commandKey(event, key) {
      if (key !== "z" && key !== "y") {
        return false;
      }
      if (key === "y" || event.shiftKey) {
        this.redo();
      } else {
        this.undo();
      }
      event.preventDefault();
      return true;
    }

    /// Escape steps back one level: the shape in progress, the selection, the
    /// tool, and last an empty sketch.
    stepBack() {
      if (this.pending.length > 0) {
        this.endChain();
      } else if (this.selection.length > 0 || this.selectedConstraint) {
        this.selection = [];
        this.selectedConstraint = null;
        this.render();
      } else if (this.tool !== "select") {
        this.setTool("select");
      } else if (this.sketch.entities.length === 0) {
        this.cancel();
      }
    }

    /// A key in the dimension box. H, V and A re-measure two points.
    dimensionKey(event) {
      const orientation = ORIENTATIONS[event.key.toLowerCase()];
      if (event.key === "Enter") {
        this.acceptDimension();
      } else if (event.key === "Escape") {
        this.closeDimension();
      } else if (orientation && this.dimension?.selection && this.isNewDimension(this.dimension)) {
        this.reorient(orientation);
      } else {
        return false;
      }
      event.preventDefault();
      return true;
    }

    isNewDimension(open) {
      return open.index === null || open.index === undefined;
    }

    reorient(orientation) {
      const suggestion = this.model.suggestDimension(
        this.sketch,
        this.dimension.selection,
        orientation,
      );
      if (suggestion) {
        this.openDimension({
          constraint: suggestion.constraint,
          anchor: suggestion.anchor,
          index: null,
          selection: this.dimension.selection,
        });
      }
    }

    // --- The panel -----------------------------------------------------------------------
    renderPanel() {
      this.renderButtons();
      this.ui.toggle?.classList.toggle("active", this.showConstraints);
      if (this.ui.mirror) {
        this.ui.mirror.disabled = !this.mirrorPlan();
      }
      if (this.ui.construction) {
        this.renderConstructionButton();
      }
      this.ui.status.textContent =
        this.message || (this.pending.length > 0 ? "" : HINTS[this.tool]);
      this.ui.state.textContent = this.freedom();
    }

    renderButtons() {
      for (const button of this.ui.tools) {
        button.classList.toggle("active", button.dataset.tool === this.tool);
      }
      for (const button of this.ui.constraints) {
        button.disabled = !this.usable(button.dataset.constraint);
      }
    }

    /// Whether the constraint button `kind` can apply to the selection.
    usable(kind) {
      try {
        this.model.constraintsFor(this.sketch, kind, this.selection);
        return true;
      } catch {
        return false;
      }
    }

    renderConstructionButton() {
      const known = new Set(
        this.sketch.entities.filter((entity) => !entity.reference).map((entity) => entity.id),
      );
      const picked = this.selection.filter((reference) =>
        known.has(this.model.entityIdOf(reference)),
      );
      this.ui.construction.disabled = picked.length === 0;
      this.ui.construction.classList.toggle(
        "active",
        picked.some((reference) =>
          this.sketch.entities.some(
            (entity) => entity.id === this.model.entityIdOf(reference) && entity.construction,
          ),
        ),
      );
    }

    /// The freedom the sketch has left, in words.
    freedom() {
      if (this.dof === 0 && this.sketch.entities.length > 0) {
        return "Fully constrained";
      }
      return this.dof === null ? "" : `${this.dof} freedom left`;
    }

    // --- Starting and stopping ---------------------------------------------------------------
    /// Opens the sketcher on `newPlane` ({origin, xDir, yDir, normal} as three.js
    /// vectors). Pass `feature` to redraw an existing entity sketch.
    begin(newPlane, feature) {
      this.plane = newPlane;
      this.editing = feature || null;
      const stored = feature
        ? { entities: copy(feature.entities), constraints: copy(feature.constraints || []) }
        : null;
      this.sketch = stored ? this.model.withConstraintIds(stored) : this.model.emptySketch();
      this.liveSync = Boolean(stored);
      this.synced = stored;
      this.original = copy(this.sketch);
      this.queue = Promise.resolve();
      this.undoStack = [];
      this.redoStack = [];
      this.selectedConstraint = null;
      this.conflicting = [];
      this.states = {};
      this.dof = null;
      this.tool = "select";
      this.pending = [];
      this.chainStart = null;
      this.selection = [];
      this.hover = null;
      this.press = null;
      this.dimension = null;
      this.dirty = false;
      this.active = true;
      this.ui.dimension.style.display = "none";
      this.ensureSolver().then(() => {
        if (!this.active) {
          return;
        }
        if (this.sketch.entities.length > 0) {
          this.refreshStates(false);
        }
        // A new sketch starts on the tool people reach for first.
        this.setTool(this.editing ? "select" : "line");
      });
      this.render();
    }

    end() {
      this.active = false;
      this.liveSync = false;
      this.plane = null;
      this.editing = null;
      this.pending = [];
      this.selection = [];
      this.dimension = null;
      this.press = null;
      this.ui.dimension.style.display = "none";
      for (const element of this.elements.values()) {
        element.remove();
      }
      this.elements.clear();
      this.labels = [];
      this.hover = null;
      this.snapMarker.style.display = "none";
      this.clearGroup();
    }

    async finish() {
      if (this.sketch.entities.length === 0) {
        this.cancel();
        return;
      }
      if (!this.liveSync) {
        this.host.commit({
          type: "add_sketch",
          plane: this.host.planePayload(this.plane),
          entities: this.sketch.entities,
          constraints: this.sketch.constraints,
        });
        return;
      }
      await this.sync();
      // A sync that failed leaves the document behind the sketch. Send the whole sketch instead.
      if (!this.model.sameSketch(this.sketch, this.synced)) {
        this.host.commit({
          type: "update_sketch_entities",
          id: this.editing.id,
          entities: this.sketch.entities,
          constraints: this.sketch.constraints,
        });
        return;
      }
      this.host.close();
    }

    /// Throws the sketch away. One that is in the document has been saved as
    /// it was drawn, so this puts back what it was when the sketcher opened.
    async cancel() {
      if (this.liveSync && this.original && !this.model.sameSketch(this.sketch, this.original)) {
        this.sketch = copy(this.original);
        await this.sync();
      }
      this.host.cancel();
    }

    snapshot() {
      return {
        active: this.active,
        tool: this.tool,
        entities: JSON.parse(JSON.stringify(this.sketch.entities)),
        constraints: JSON.parse(JSON.stringify(this.sketch.constraints)),
        dof: this.dof,
        states: { ...this.states },
        selection: [...this.selection],
        snap: this.hover?.snap
          ? {
              name: this.snapName(this.hover.snap),
              reference: this.hover.snap.reference,
              curve: this.hover.snap.curve,
              uv: this.hover.snap.uv,
            }
          : null,
        message: this.message,
        dirty: this.dirty,
        editing: this.editing ? this.editing.id : null,
        constraintIds: this.sketch.constraints.map((constraint) => constraint.id),
        selectedConstraint: this.selectedConstraint,
        conflicting: [...this.conflicting],
        showConstraints: this.showConstraints,
        glyphs: this.labels.filter((label) => label.element.classList.contains("sketch-glyph"))
          .length,
        undoDepth: this.undoStack.length,
        redoDepth: this.redoStack.length,
        synced: this.liveSync ? this.model.sameSketch(this.sketch, this.synced) : null,
      };
    }

    /// Where [u, v] is on screen, in page pixels, for tests to click.
    screenPointOfUv(uv) {
      this.camera.updateMatrixWorld();
      const projected = this.toWorld(uv).project(this.camera);
      const rect = this.renderer.domElement.getBoundingClientRect();
      return {
        x: rect.left + ((projected.x + 1) / 2) * rect.width,
        y: rect.top + ((1 - projected.y) / 2) * rect.height,
      };
    }
  }

  /// The sketcher as the viewer sees it: the calls it makes, and whether a sketch is open.
  function createSketcher(host) {
    const sketcher = new Sketcher(host);
    return {
      begin: (plane, feature) => sketcher.begin(plane, feature),
      end: () => sketcher.end(),
      frame: () => sketcher.frame(),
      pointerMove: (event) => sketcher.pointerMove(event),
      pointerDown: (event) => sketcher.pointerDown(event),
      pointerUp: () => sketcher.pointerUp(),
      doubleClick: () => sketcher.doubleClick(),
      keyDown: (event) => sketcher.keyDown(event),
      remoteChanged: () => sketcher.remoteChanged(),
      cancel: () => sketcher.cancel(),
      sync: () => sketcher.sync(),
      snapshot: () => sketcher.snapshot(),
      screenPointOfUv: (uv) => sketcher.screenPointOfUv(uv),
      get active() {
        return sketcher.active;
      },
      CONSTRAINTS,
    };
  }

  root.createSketcher = createSketcher;
})(globalThis);
