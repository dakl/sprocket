// The shapes the viewer's scripts pass between them, for JSDoc. A sketch is the
// one the document stores (ENTITY_SCHEMA and CONSTRAINT_SCHEMA in
// engine/src/sprocket_engine/ops/sketch.py). No import or export, so every name
// here is global to the viewer's classic scripts.

/** A point on the sketch plane: [u, v] in mm. */
type Uv = [number, number];

/** An edge of another sketch, or of a feature's body, projected into this one. */
type EntityReference = { sketch: string; entity: string } | { feature: string; edge: unknown };

interface EntityBase {
  id: string;
  /** Reference geometry: it bounds no region. */
  construction?: boolean;
  /** Set on a projected edge, which is locked where its source puts it. */
  reference?: EntityReference;
}

interface LineEntity extends EntityBase {
  kind: "line";
  p0: Uv;
  p1: Uv;
}

interface CircleEntity extends EntityBase {
  kind: "circle";
  c: Uv;
  r: number;
}

/** Runs counter-clockwise from angle a0 to a1, in radians. */
interface ArcEntity extends EntityBase {
  kind: "arc";
  c: Uv;
  r: number;
  a0: number;
  a1: number;
}

type Entity = LineEntity | CircleEntity | ArcEntity;
type EntityKind = Entity["kind"];
/** The named points of an entity: a line's ends, an arc's ends and centre, a circle's centre. */
type PointName = "p0" | "p1" | "c";

type ConstraintKind =
  | "coincident"
  | "point_on"
  | "horizontal"
  | "vertical"
  | "parallel"
  | "perpendicular"
  | "tangent"
  | "equal"
  | "fix"
  | "symmetric"
  | "distance"
  | "distance_x"
  | "distance_y"
  | "radius"
  | "diameter"
  | "angle";

/**
 * A constraint names entities ("e1") or points ("e1.p0", "origin"). Which of
 * a, b and e a kind uses is CONSTRAINT_FIELDS in ops/sketch.py; a dimension
 * also has a value, mm or degrees.
 */
interface Constraint {
  id?: string;
  kind: ConstraintKind;
  a?: string;
  b?: string;
  e?: string;
  value?: number;
}

interface Sketch {
  entities: Entity[];
  constraints: Constraint[];
}

/**
 * A planegcs primitive or constraint as the viewer builds it: an id, a type
 * such as "point" or "p2p_distance", and that type's own fields.
 */
interface GcsObject {
  id?: string;
  type: string;
  [field: string]: unknown;
}

/** A primitive as planegcs hands it back after a solve. */
interface GcsSolved {
  id: string;
  x: number;
  y: number;
  radius: number;
  start_angle: number;
  end_angle: number;
}

/** The part of planegcs's solver wrapper (vendor/planegcs.js) the viewer uses. */
interface Gcs {
  clear_data(): void;
  push_primitives_and_params(objects: GcsObject[]): void;
  solve(): number;
  apply_solution(): void;
  get_gcs_conflicting_constraints(): string[];
  get_gcs_redundant_constraints(): string[];
  sketch_index: { get_primitives(): GcsSolved[] };
  gcs: { dof(): number };
}

/** What a solve gives back; `conflicting` and `redundant` index sketch.constraints. */
interface SolveResult {
  ok: boolean;
  sketch: Sketch;
  dof: number | null;
  conflicting: number[];
  redundant: number[];
}

/** A drag: the entity or point moved, and by how much on the plane. */
interface Drag {
  ref: string;
  delta: Uv;
}

/** A point or direction in model space: [x, y, z] in mm. */
type Vec3 = [number, number, number];

/** A feature before it has an id: its op's type and that op's own fields. */
interface NewFeature {
  type: string;
  [field: string]: unknown;
}

/** A feature of the document: its id, its op's type, and that op's own fields. */
interface Feature extends NewFeature {
  id: string;
}

/** The part of an op's JSON Schema the viewer reads to build a form. */
interface OpSchema {
  const?: unknown;
  enum?: unknown[];
  type?: string;
  required?: string[];
  properties?: Record<string, OpSchema>;
  description?: string;
  /** Sent by the engine but not read: a field it shapes is edited as JSON. */
  oneOf?: OpSchema[];
  not?: OpSchema;
}

/** An arc's shape, before it is an entity of a sketch. */
interface ArcShape {
  c: Uv;
  r: number;
  a0: number;
  a1: number;
}

/** A reflection across a mirror line, and that line's doubled angle. */
interface Mirror {
  reflect(point: Uv): Uv;
  angle: number;
}

/** A world axis that lies in the sketch plane: "axis_u" or "axis_v", and its name. */
interface SketchAxis {
  ref: string;
  name: string;
}

/** Where a pointer snaps: a point it lands on, or a curve or axis it lies on. */
interface Snapped {
  uv: Uv;
  reference: string | null;
  curve: string | null;
  label?: string;
}

/** What is under the pointer. */
type Hit = { kind: "point"; reference: string } | { kind: "entity"; reference: string; gap: number };

/** A dimension a selection suggests, and where its label goes. */
interface Dimension {
  constraint: Constraint;
  anchor: Uv;
}
