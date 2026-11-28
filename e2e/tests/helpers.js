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
///
/// Body settings (name, colour, finish, group, shown, ghost) are keyed by body
/// id and outlive a deleted feature, so a body with the same id in the next
/// test would inherit them. They are cleared first, while their features exist.
async function resetDocument(request, document) {
  const current = await rpc(request, "get_document");
  const types = new Map(current.features.map((feature) => [feature.id, feature.type]));
  const settled = Object.keys(current.bodies || {}).filter((id) => types.has(id));
  for (const reference of [false, true]) {
    const ids = settled.filter((id) => (types.get(id) === "reference") === reference);
    if (ids.length) await rpc(request, "set_visibility", { ids, visible: true, ghost: reference });
  }
  const edits = [
    ...settled.map((id) => ({ op: "set_body", id, name: null, color: null, material: null, group: null })),
    ...current.features.map((feature) => ({ op: "delete", id: feature.id })).reverse(),
    ...document.features.map((feature) => ({ op: "insert", feature })),
    { op: "set_rollback", index: document.rollback_index },
  ];
  await rpc(request, "apply_edit", { edits });
  // Newest first: a parameter defined later may be an expression over an earlier one.
  for (const name of Object.keys(current.parameters).reverse()) {
    await rpc(request, "set_parameter", { name, value: null });
  }
}

async function settled(page) {
  await page.waitForFunction(() => window.__tcad?.idle);
}

/// Waits for the camera to stop easing into a sketch plane. A click made while
/// it moves lands somewhere the test did not aim. The viewer says when it is
/// still, so this does not guess from two readings that a slow machine can
/// make equal before the move has begun.
async function cameraStill(page) {
  await page.waitForFunction(() => !window.__tcad.cameraMoving);
}

module.exports = { rpc, resetDocument, settled, cameraStill };
