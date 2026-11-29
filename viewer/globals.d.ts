// Globals of the viewer's classic scripts. three.js (r128, vendored) sets THREE;
// each viewer script sets its own api object on the page, and node loads the
// same files through require.
import type * as Three from "three";

declare global {
  const THREE: typeof Three;
  /** vendor/planegcs.js: builds the solver the sketcher shares. */
  var Planegcs: { createSolver(): Promise<Gcs> };
  var ViewerColours: typeof import("./colours.js");
  var ViewerEdits: typeof import("./edits.js");
  var ViewerHandles: typeof import("./handles.js");
  var FloatingLabels: typeof import("./labels.js");
  var ViewerLive: typeof import("./live.js");
  var ViewerModify: typeof import("./modify.js");
  var ParamsForm: typeof import("./params-form.js");
  var SketchModel: typeof import("./sketch-model.js");
  var SketchSolver: typeof import("./sketch-solver.js");
  var SketchTools: typeof import("./sketch-tools.js");
  var WheelZoom: typeof import("./wheel-zoom.js");
  /** sketcher.js: index.html calls it, and no checked file reads it. */
  var createSketcher: unknown;
}
