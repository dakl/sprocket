// The test hook the viewer sets on the page (window.__tcad in viewer/index.html),
// as the specs read it inside page.evaluate.
//
// Document-shaped values (features, the sketch, the open Modify tool's feature)
// are Payload: the specs index them several levels deep, as the engine's tests
// do with daemon replies, and narrowing each step in plain JS would need a cast
// per line that tests nothing. Points, flags and counts are typed.
// Daniel's call for tests, 2026-11-29.

/** A document, feature or reply a spec reads. */
// biome-ignore lint/suspicious/noExplicitAny: see the comment at the top of this file.
type Payload = any;

interface ScreenPoint {
  x: number;
  y: number;
}

interface VisiblePoint extends ScreenPoint {
  visible: boolean;
}

interface Tcad {
  readonly axes: Record<string, boolean>;
  readonly section: Payload;
  readonly labels: Payload[];
  readonly measure: string;
  readonly threads: { designation: string; points: number }[];
  readonly idle: boolean;
  readonly highlighted: { handles: string[]; sketches: string[] };
  readonly revision: number;
  readonly timeline: { id: string; type: string; active: boolean; failed: boolean }[];
  readonly features: Payload[];
  readonly selection: {
    face: number | null;
    edge: number | null;
    sketch: string | null;
    regions: number[];
  };
  readonly sketch: Payload;
  readonly regions: Payload[];
  readonly modifying: Payload;
  readonly constructs: { id: string; kind: string; visible: boolean; info: Payload }[];
  readonly selectedBody: string | null;
  readonly selectedEdges: number[];
  readonly extruding: { distance: number; regions: number } | null;
  readonly picking: string | null;
  readonly hovered: Payload;
  readonly handle: {
    kind: string;
    value: number;
    grab: ScreenPoint;
    toward: ScreenPoint;
    box: string;
  } | null;
  sketchPoint(uv: [number, number] | number[]): ScreenPoint;
  regionPoint(sketchId: string, index: number): ScreenPoint | null;
  readonly editing: string | null;
  readonly cameraMoving: boolean;
  readonly camera: { position: number[]; target: number[] };
  readonly zoomSensitivity: number;
  /** Counts of what the mesh holds (faces, edges, ...), or null before one loads. */
  readonly mesh: Payload;
  readonly bodies: Payload[];
  faceColour(face: number): string | null;
  readonly contextMenu: string[] | null;
  faceFinish(face: number): [number, number] | null;
  readonly finishMaterials: { roughness: number; metalness: number; hasEnvironment: boolean }[];
  readonly status: string | null;
  screenPointOf(target: { face?: number; edge?: number }): VisiblePoint | null;
}

declare var __tcad: Tcad;
/** The toolbar's icon for each op, a top-level const of the page's own script. */
declare const FEATURE_ICONS: Record<string, string>;
/** Set by a spec to tell a live update from a page load. */
declare var __sameLoad: boolean | undefined;
