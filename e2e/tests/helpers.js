// Shared by the Playwright specs: talking to the engine directly, and waiting
// for the viewer to settle.
async function rpc(request, method, params = {}) {
  const response = await request.post("/rpc", { data: { jsonrpc: "2.0", id: 1, method, params } });
  const body = await response.json();
  if (body.error) {
    throw new Error(body.error.message);
  }
  return body.result;
}

/// Puts the shared document to `document` ({features, rollback_index}), through
/// the same edit API an agent uses. The server outlives the tests, so each one
/// starts from here.
/// Deleting a feature also drops its body settings, so none carry over.
async function resetDocument(request, document) {
  const current = await rpc(request, "get_document");
  const edits = [
    ...current.features.map((feature) => ({ op: "delete", id: feature.id })).reverse(),
    ...document.features.map((feature) => ({ op: "insert", feature })),
    { op: "set_rollback", index: document.rollback_index },
    // Saved body groups outlive their bodies, so they are cleared too.
    ...(current.groups?.length ? [{ op: "set_groups", groups: [] }] : []),
  ];
  await rpc(request, "apply_edit", { edits });
  // Newest first: a parameter defined later may be an expression over an earlier one.
  for (const name of Object.keys(current.parameters).reverse()) {
    await rpc(request, "set_parameter", { name, value: null });
  }
}

async function settled(page) {
  await page.waitForFunction(() => globalThis.__tcad?.idle);
}

/// Waits for the camera to stop easing into a sketch plane. A click made while
/// it moves lands somewhere the test did not aim. The viewer says when it is
/// still, so this does not guess from two readings that a slow machine can
/// make equal before the move has begun.
async function cameraStill(page) {
  await page.waitForFunction(() => !globalThis.__tcad.cameraMoving);
}

/// Where face or edge `target` is on screen, and whether a click there lands on
/// it. Fails the test when the viewer has no such face or edge.
/// @param {import("@playwright/test").Page} page
/// @param {{ face?: number, edge?: number }} target
async function screenPoint(page, target) {
  const point = await page.evaluate((which) => globalThis.__tcad.screenPointOf(which), target);
  if (!point) {
    throw new Error(`the viewer draws nothing for ${JSON.stringify(target)}`);
  }
  return point;
}

/// Where region `index` of sketch `sketchId` is on screen. Fails the test when there is none.
/// @param {import("@playwright/test").Page} page
/// @param {string} sketchId
/// @param {number} index
async function regionPoint(page, sketchId, index) {
  const point = await page.evaluate(
    ([id, at]) => globalThis.__tcad.regionPoint(id, at),
    /** @type {[string, number]} */ ([sketchId, index]),
  );
  if (!point) {
    throw new Error(`sketch ${sketchId} has no region ${index} on screen`);
  }
  return point;
}

module.exports = { rpc, resetDocument, settled, cameraStill, screenPoint, regionPoint };
