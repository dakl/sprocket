// M2's definition of done, driven through the real viewer against a real
// engine: open a document, scrub the timeline, edit a feature's parameters by
// form. Assertions read `window.__tcad`, and clicks land where
// `__tcad.screenPointOf` says a face is, so a camera change does not break them.
const { test, expect } = require("@playwright/test");
const fixture = require("../fixtures/box.json");

const { rpc, resetDocument, settled, cameraStill, screenPoint } = require("./helpers.js");

const BAD = /bad/;
const PART_MESH = /part\.mesh/;
const BLANK = /^\s*$/;
const TIMELINE_CHIP_CHANGED = /timeline-chip-changed/;
const DROP_TARGET = /drop-target/;
const SELECTED = /selected/;

test.beforeEach(async ({ page, request }) => {
  await resetDocument(request, fixture);
  await page.goto("/index.html");
  await page.waitForFunction(() => globalThis.__tcad && globalThis.__tcad.mesh !== null);
  await settled(page);
});

const chip = (page, id) => page.locator(`.timeline-chip[data-feature-id="${id}"]`);

test("opens the document: the timeline lists its features and the part is built", async ({
  page,
}) => {
  const state = await page.evaluate(() => ({
    timeline: globalThis.__tcad.timeline,
    mesh: globalThis.__tcad.mesh,
  }));
  expect(state.timeline.map((entry) => [entry.id, entry.type, entry.active])).toEqual([
    ["f1", "sketch", true],
    ["f2", "extrude", true],
  ]);
  expect(state.mesh.faces).toBe(6);
});

test("scrubbing the timeline rolls the part back and forward", async ({ page }) => {
  // A live chip rolls back to just before it. Before the extrude there is
  // only a sketch, which builds no solid.
  await chip(page, "f2").click();
  await page.waitForFunction(() => globalThis.__tcad.mesh === null);
  // The mesh and the timeline arrive in separate messages, so poll.
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.timeline.map((entry) => entry.active)))
    .toEqual([true, false]);

  // A greyed-out chip rolls forward to just past it.
  await chip(page, "f2").click();
  await page.waitForFunction(() => globalThis.__tcad.mesh !== null);
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.timeline.map((entry) => entry.active)))
    .toEqual([true, true]);
});

test("clicking a visible side wall selects the wall, not the sketch behind it", async ({
  page,
  request,
}) => {
  // The sketch sits on the underside at z=0, and its outline projects behind
  // the walls. Every visible face has to win the click.
  const { faces } = await rpc(request, "describe_geometry");
  const visible = await page.evaluate(
    (count) =>
      Array.from({ length: count }, (_, face) => face).flatMap((face) => {
        const point = globalThis.__tcad.screenPointOf({ face });
        return point?.visible ? [{ face, ...point }] : [];
      }),
    faces.length,
  );
  expect(visible.length).toBeGreaterThanOrEqual(3);
  for (const target of visible) {
    await page.mouse.click(target.x, target.y);
    await expect
      .poll(() => page.evaluate(() => globalThis.__tcad.selection))
      .toEqual({ face: target.face, edge: null, sketch: null, regions: [] });
    await page.keyboard.press("Escape");
  }
});

test("a selected face is extruded from the toolbar, with no floating panel", async ({
  page,
  request,
}) => {
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex((face) => face.normal[2] === 1);
  const point = await screenPoint(page, { face: top });
  await page.mouse.click(point.x, point.y);
  await expect(page.locator("#tool-extrude")).toBeEnabled();
  await expect(page.locator("#selection-panel")).toHaveCount(0);
});

test("clicking an edge selects the B-rep edge the engine numbers the same way", async ({
  page,
  request,
}) => {
  // The mesh's edge ID map has to agree with shape.edges(), because that order
  // is what every later edge-based op will name. Only a top edge that faces
  // the camera is clickable, so take the first of those.
  const { edges } = await rpc(request, "describe_geometry");
  const target = await page.evaluate(
    (candidates) => {
      for (const edge of candidates) {
        const point = globalThis.__tcad.screenPointOf({ edge });
        if (point?.visible) {
          return { edge, x: point.x, y: point.y };
        }
      }
      return null;
    },
    edges.flatMap((edge, index) => (edge.centre[2] === 10 ? [index] : [])),
  );
  if (!target) {
    throw new Error("no top edge is on screen");
  }
  await page.mouse.click(target.x, target.y);
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.selection.edge)).toBe(target.edge);
});

test("editing a feature's parameter by form rebuilds the part", async ({ page, request }) => {
  await chip(page, "f2").locator(".timeline-edit").click();
  const distance = page.getByTestId("field-distance");
  await expect(distance).toHaveValue("10");

  await distance.fill("25");
  await distance.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.features[1].distance === 25);
  await settled(page);

  // The engine's own measurement, not the form's: 40 x 30 x 25.
  const geometry = await rpc(request, "measure");
  expect(geometry.volume).toBeCloseTo(30_000, 3);
  // The form stays open on the edited feature, showing the new value.
  await expect(page.getByTestId("field-distance")).toHaveValue("25");
});

test("a value the engine refuses stays in the form with the reason, and the part is untouched", async ({
  page,
  request,
}) => {
  await chip(page, "f2").locator(".timeline-edit").click();
  const distance = page.getByTestId("field-distance");
  await distance.fill("0");
  await distance.press("Enter");

  await expect(page.getByTestId("properties-error")).toContainText("f2");
  expect((await rpc(request, "get_document")).features[1].distance).toBe(10);
});

test("a number field takes a parameter expression", async ({ page, request }) => {
  await rpc(request, "set_parameter", { name: "height", value: 12 });
  await chip(page, "f2").locator(".timeline-edit").click();
  const distance = page.getByTestId("field-distance");
  await distance.fill("=height * 2");
  await distance.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.features[1].distance === "=height * 2");
  await settled(page);
  expect((await rpc(request, "measure")).volume).toBeCloseTo(40 * 30 * 24, 3);
});

test("an edit made by another client, such as an agent, reaches the open viewer", async ({
  page,
  request,
}) => {
  const feature = { ...fixture.features[1], distance: 7 };
  await rpc(request, "apply_edit", { edits: [{ op: "update", id: "f2", feature }] });
  await page.waitForFunction(() => globalThis.__tcad.features[1].distance === 7);
});

test("undo puts back the value before the last form edit", async ({ page }) => {
  await chip(page, "f2").locator(".timeline-edit").click();
  const distance = page.getByTestId("field-distance");
  await distance.fill("18");
  await distance.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.features[1].distance === 18);

  // Focus leaves the form, as it does when the user clicks the viewport.
  await page.mouse.click(640, 700);
  await page.keyboard.press("Meta+z");
  await page.waitForFunction(() => globalThis.__tcad.features[1].distance === 10);
});

test("a mesh the engine could not write is shown, and clears with the next good build", async ({
  page,
}) => {
  const banner = page.locator("#mesh-error");
  await expect(banner).toBeHidden();

  await page.evaluate(() =>
    globalThis.reloadPart(
      globalThis.__tcad.revision || 0,
      false,
      "ValueError: tessellation disagrees",
    ),
  );
  await expect(banner).toBeVisible();
  await expect(banner).toHaveText("Could not draw the part: ValueError: tessellation disagrees");

  await page.evaluate(() => globalThis.reloadPart(globalThis.__tcad.revision || 0, false, null));
  await expect(banner).toBeHidden();
});

test("every op in the timeline has an icon, a boolean included", async ({ page, request }) => {
  const circle = { id: "f3", type: "sketch", plane: "XY", circle: { radius: 3, center: [0, 0] } };
  const tool = { id: "f4", type: "extrude", profile: "f3", distance: 10 };
  const union = { id: "f5", type: "boolean", operation: "union", base: "f2", tool: "f4" };
  await rpc(request, "apply_edit", {
    edits: [circle, tool, union].map((feature) => ({ op: "insert", feature })),
  });
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 5);
  await expect(chip(page, "f5").locator(".timeline-icon svg")).toHaveCount(1);
  for (const id of ["f1", "f2", "f3", "f4", "f5"]) {
    await expect(chip(page, id).locator(".timeline-icon")).not.toHaveText("?");
  }

  // A boolean and a fillet both showed "?". An op registered tomorrow fails here
  // until its icon is added, which is cheaper than finding out from a screenshot.
  const ops = Object.keys(await (await request.get("/schemas.json")).json());
  // biome-ignore lint/correctness/noUndeclaredVariables: a top-level const of the page's own script
  const icons = await page.evaluate(() => Object.keys(FEATURE_ICONS));
  expect(icons).toEqual(expect.arrayContaining(ops));
});

test("the timeline shows icons only, with the id in the tooltip", async ({ page }) => {
  await expect(chip(page, "f2")).toHaveText(BLANK);
  await expect(chip(page, "f2")).toHaveAttribute("title", "f2 (extrude)");
});

test("dragging the playhead rolls the part back and forward", async ({ page }) => {
  const playhead = page.locator("#playhead");
  const box = async (locator) => locator.boundingBox();

  // It starts after the last chip: everything is built.
  const last = await box(chip(page, "f2"));
  const start = await box(playhead);
  expect(start.x + start.width / 2).toBeGreaterThan(last.x + last.width - 1);

  // Drag it into the gap between the sketch and the extrude. A sketch alone
  // builds no solid, so the part disappears.
  const first = await box(chip(page, "f1"));
  const grab = { x: start.x + start.width / 2, y: start.y + start.height / 2 };
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(first.x + first.width + 2, grab.y, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => globalThis.__tcad.mesh === null);
  // The mesh and the timeline arrive in separate messages, so poll.
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.timeline.map((entry) => entry.active)))
    .toEqual([true, false]);

  // The playhead now sits between the two chips.
  const moved = await box(playhead);
  const centre = moved.x + moved.width / 2;
  expect(centre).toBeGreaterThan(first.x + first.width);
  expect(centre).toBeLessThan(last.x);

  // And back to the end: the part is built again.
  await page.mouse.move(centre, grab.y);
  await page.mouse.down();
  await page.mouse.move(last.x + last.width + 20, grab.y, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => globalThis.__tcad.mesh !== null);
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.timeline.map((entry) => entry.active)))
    .toEqual([true, true]);
});

// --- M4.5: selection as conversation -----------------------------------------

test("a face picked in the viewer is the selection an agent reads, with a sentence for it", async ({
  page,
  request,
}) => {
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex((face) => face.normal && face.normal[2] === 1);
  const point = await screenPoint(page, { face: top });
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await rpc(request, "get_selection")).handles).toEqual([`f${top}`]);
  const selection = await rpc(request, "get_selection");
  expect(selection.stale).toBe(false);
  expect(selection.descriptions[0].description).toContain("normal +Z");
  // Escape clears it, and the agent sees that too.
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await rpc(request, "get_selection")).handles).toEqual([]);
});

test("a highlight from an agent shows in the viewer and does not touch the selection", async ({
  page,
  request,
}) => {
  await rpc(request, "highlight", { handles: ["f0", "e0"] });
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.highlighted))
    .toEqual({ handles: ["f0", "e0"], sketches: [] });
  expect(await page.evaluate(() => globalThis.__tcad.selection)).toMatchObject({
    face: null,
    edge: null,
  });
  await rpc(request, "highlight", { handles: [] });
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.highlighted.handles)).toEqual([]);
});

// --- M4: a picked face becomes a selector, not a position ----------------------

test("push/pull saves the picked face as a selector, and the feature survives a change of dimension", async ({
  page,
  request,
}) => {
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex((face) => face.normal && face.normal[2] === 1);
  const point = await screenPoint(page, { face: top });
  await page.mouse.click(point.x, point.y);
  await expect(page.locator("#tool-extrude")).toBeEnabled();
  await page.locator("#tool-extrude").click();
  await expect(page.locator("#extrude-panel")).toBeVisible();
  await page.keyboard.type("5");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !globalThis.__tcad.extruding);
  await settled(page);

  const { features } = await rpc(request, "get_document");
  const pushed = features.at(-1);
  expect(pushed.type).toBe("extrude_face");
  expect(pushed.face.expected_count).toBe(1);
  expect(JSON.stringify(pushed.face.select)).toContain("new_since");

  // Widen the sketch. A selector made from a click position could land on another face.
  const polygon = [
    [-30, -15],
    [30, -15],
    [30, 15],
    [-30, 15],
  ];
  const wider = await rpc(request, "apply_edit", {
    edits: [
      { op: "update", id: "f1", feature: { id: "f1", type: "sketch", plane: "XY", polygon } },
    ],
  });
  expect(wider.built.ok).toBe(true);
  expect((await rpc(request, "measure")).volume).toBeCloseTo(60 * 30 * 15, 3);
});

// --- Live updates: another client or the file on disk moves the open page ------

const fs = require("node:fs");
const path = require("node:path");

const TOP = {
  select: [{ op: "faces" }, { op: "at_end", axis: "Z", end: "max" }],
  expected_count: 1,
};

/// Another client colours, hides and shows the body f2; the bodies list follows each step.
async function bodyChangesShowLive(page, request) {
  await rpc(request, "set_body", { id: "f2", color: "#123456", author: "agent:test" });
  await page.waitForFunction(
    () => globalThis.__tcad.bodies[0] && globalThis.__tcad.bodies[0].color === "#123456",
  );
  await expect(page.locator(".browser-swatch").first()).toHaveValue("#123456");
  await rpc(request, "set_visibility", { id: "f2", visible: false });
  await page.waitForFunction(() => globalThis.__tcad.bodies[0].visible === false);
  await rpc(request, "set_visibility", { id: "f2", visible: true });
  await page.waitForFunction(() => globalThis.__tcad.bodies[0].visible !== false);
}

/// The camera is where `camera` says it was.
async function expectCameraAt(page, camera) {
  const after = await page.evaluate(() => globalThis.__tcad.camera);
  const before = [...camera.position, ...camera.target];
  for (const [k, value] of [...after.position, ...after.target].entries()) {
    expect(value).toBeCloseTo(before[k], 6);
  }
}

test("a second client's edits update the open page live, keeping camera and selection", async ({
  page,
  request,
}) => {
  await page.evaluate(() => {
    globalThis.__sameLoad = true;
  });
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex((face) => face.normal && face.normal[2] === 1);
  const point = await screenPoint(page, { face: top });
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await rpc(request, "get_selection")).handles).toEqual([`f${top}`]);
  const camera = await page.evaluate(() => globalThis.__tcad.camera);

  // Face colour.
  await rpc(request, "set_appearances", {
    appearances: [{ color: "#2f9e44", select: TOP }],
    author: "agent:test",
  });
  await page.waitForFunction((face) => globalThis.__tcad.faceColour(face) === "#2f9e44", top);
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.status))
    .toBe("Updated by agent:test");
  // The top face did not move, so it is still selected, here and for an agent.
  await settled(page);
  expect((await page.evaluate(() => globalThis.__tcad.selection)).face).toBe(top);
  expect((await rpc(request, "get_selection")).stale).toBe(false);

  // Geometry, and the changed row glows.
  await rpc(request, "apply_edit", {
    edits: [{ op: "update", id: "f2", feature: { ...fixture.features[1], distance: 7 } }],
    author: "agent:test",
  });
  await page.waitForFunction(() => globalThis.__tcad.features[1].distance === 7);
  await expect(chip(page, "f2")).toHaveClass(TIMELINE_CHIP_CHANGED);

  // Body colour and visibility, in the bodies list.
  await bodyChangesShowLive(page, request);

  // A parameter change.
  await rpc(request, "set_parameter", { name: "h", value: 9, author: "agent:test" });
  const { revision } = await rpc(request, "get_document");
  await page.waitForFunction((expected) => globalThis.__tcad.revision === expected, revision);

  // All of it without a page load, and the camera never moved.
  await settled(page);
  expect(await page.evaluate(() => globalThis.__sameLoad)).toBe(true);
  await expectCameraAt(page, camera);
  await rpc(request, "set_appearances", { appearances: [] });
  await rpc(request, "set_body", { id: "f2", color: null });
});

/// What `sprocket build`, git or a generator script does to the open file.
function rewriteOnDisk(file, change) {
  const document = JSON.parse(fs.readFileSync(file, "utf8"));
  change(document);
  const temporary = path.join(path.dirname(file), "rewrite.tmp");
  fs.writeFileSync(temporary, JSON.stringify(document));
  fs.renameSync(temporary, file);
}

test("the document rewritten on disk reloads in the open page", async ({ page, request }) => {
  await page.evaluate(() => {
    globalThis.__sameLoad = true;
  });
  const { path: file } = await rpc(request, "get_document");
  rewriteOnDisk(file, (document) => {
    document.features[1].distance = 13;
  });
  await page.waitForFunction(() => globalThis.__tcad.features[1].distance === 13, null, {
    timeout: 3000,
  });
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.status)).toBe("Reloaded from disk");
  expect(await page.evaluate(() => globalThis.__sameLoad)).toBe(true);
});

test("an edit that races a rewrite on disk is a conflict the person settles", async ({
  page,
  request,
}) => {
  const { path: file } = await rpc(request, "get_document");
  rewriteOnDisk(file, (document) => {
    document.features[1].distance = 21;
  });
  // Before the watcher has looked: the engine must not save over the file.
  await rpc(request, "apply_edit", {
    edits: [{ op: "update", id: "f2", feature: { ...fixture.features[1], distance: 4 } }],
    author: "viewer",
  });
  await expect(page.locator("#conflict")).toBeVisible();
  expect(JSON.parse(fs.readFileSync(file, "utf8")).features[1].distance).toBe(21);
  await page.locator("#conflict-file").click();
  await page.waitForFunction(() => globalThis.__tcad.features[1].distance === 21);
  await expect(page.locator("#conflict")).toBeHidden();
  expect((await rpc(request, "get_file_status")).conflict).toBe(null);
});

// --- Colour picker and right-click menu ----------------------------------------

/// Drags with the right button from `point`, 40 px across and 30 down.
async function rightDrag(page, point) {
  await page.mouse.move(point.x, point.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(point.x + 40, point.y + 30, { steps: 5 });
  await page.mouse.up({ button: "right" });
}

/// Right-clicks the face `face` where the viewer draws it now.
async function rightClickFace(page, face) {
  const point = await page.evaluate(
    (index) => globalThis.__tcad.screenPointOf({ face: index }),
    face,
  );
  await page.mouse.click(point.x, point.y, { button: "right" });
}

const appearanceColours = async (request) =>
  (await rpc(request, "get_document")).appearances.map((entry) => entry.color);

test("right-click a face, pick a colour: the face is coloured in the document and on screen", async ({
  page,
  request,
}) => {
  await rpc(request, "set_appearances", { appearances: [] });
  await settled(page);
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex((face) => face.normal && face.normal[2] === 1);
  const point = await screenPoint(page, { face: top });

  // A right-drag pans and opens nothing.
  await rightDrag(page, point);
  expect(await page.evaluate(() => globalThis.__tcad.contextMenu)).toBe(null);
  await settled(page);

  await rightClickFace(page, top);
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.contextMenu))
    .toEqual(["Colour…", "Body colour…", "Hide body", "Draw body as ghost"]);
  await page.getByRole("menuitem", { name: "Colour…", exact: true }).click();
  await expect(page.locator("#colour-popover")).toBeVisible();
  await page.locator('#colour-popover .palette .swatch[data-hex="#2f9e44"]').click();

  await expect.poll(() => appearanceColours(request)).toEqual(["#2f9e44"]);
  await page.waitForFunction((face) => globalThis.__tcad.faceColour(face) === "#2f9e44", top);
  // Only that face: the box the engine gave picks it out alone.
  const coloured = await page.evaluate(
    (count) => Array.from({ length: count }, (_, k) => globalThis.__tcad.faceColour(k)),
    faces.length,
  );
  expect(coloured.filter((hex) => hex === "#2f9e44")).toHaveLength(1);

  // The hex box, and the recent list remembers the green.
  await rightClickFace(page, top);
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.contextMenu))
    .toContain("Clear face colour");
  await page.getByRole("menuitem", { name: "Colour…", exact: true }).click();
  await expect(page.locator('#colour-popover .recent .swatch[data-hex="#2f9e44"]')).toHaveCount(1);
  await page.locator("#colour-hex").fill("#d4af37");
  await page.locator("#colour-hex").press("Enter");
  await expect.poll(() => appearanceColours(request)).toEqual(["#d4af37"]);

  // Undo puts the green back: it is an ordinary edit.
  await page.mouse.click(640, 790);
  await page.keyboard.press("Meta+z");
  await expect.poll(() => appearanceColours(request)).toEqual(["#2f9e44"]);

  // Clear.
  await settled(page);
  await rightClickFace(page, top);
  await page.getByRole("menuitem", { name: "Clear face colour" }).click();
  await expect.poll(async () => (await rpc(request, "get_document")).appearances).toEqual([]);
});

test("a body row's right-click menu colours and hides the body; the swatch still works", async ({
  page,
  request,
}) => {
  const row = page
    .locator(".browser-row")
    .filter({ has: page.locator(".browser-swatch") })
    .first();
  await row.click({ button: "right" });
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.contextMenu))
    .toEqual(["Colour…", "Hide", "Draw as ghost", "Group…"]);
  await page.getByRole("menuitem", { name: "Colour…", exact: true }).click();
  await page.locator('#colour-popover .palette .swatch[data-hex="#d83a2e"]').click();
  await expect.poll(async () => (await rpc(request, "get_bodies")).bodies[0].color).toBe("#d83a2e");

  await page
    .locator(".browser-row")
    .filter({ has: page.locator(".browser-swatch") })
    .first()
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Hide" }).click();
  await expect.poll(async () => (await rpc(request, "get_bodies")).bodies[0].visible).toBe(false);
  await rpc(request, "set_visibility", { id: "f2", visible: true });

  // The swatch in the row still sends set_body by itself.
  await page.waitForFunction(() => globalThis.__tcad.bodies[0].visible !== false);
  await page
    .locator(".browser-swatch")
    .first()
    .evaluate((/** @type {HTMLInputElement} */ input) => {
      input.value = "#1f6b3a";
      input.dispatchEvent(new Event("change"));
    });
  await expect.poll(async () => (await rpc(request, "get_bodies")).bodies[0].color).toBe("#1f6b3a");
  await rpc(request, "set_body", { id: "f2", color: null });
});

// Helpers for the body group tests.

const bodiesOf = async (request) => (await rpc(request, "get_bodies")).bodies;
const bodyGroups = async (request) => (await bodiesOf(request)).map((body) => body.group);
const firstBody = async (request) => (await bodiesOf(request))[0];

/** The browser row whose label is exactly `label`. */
const rowLabelled = (page, label) =>
  page
    .locator(".browser-row")
    .filter({ has: page.locator(".browser-label", { hasText: new RegExp(`^${label}$`) }) });

/** Clicks the empty viewport, so the key goes to the viewer, and undoes once. */
async function undoInViewer(page) {
  await page.mouse.click(640, 790);
  await page.keyboard.press("Meta+z");
}

/** Types `name` into the open group popover and confirms it. */
async function nameGroup(page, name) {
  await page.locator("#group-name").fill(name);
  await page.locator("#group-name").press("Enter");
}

/** A second body, e9, beside the box's f2. */
async function addSecondBody(request) {
  await rpc(request, "apply_edit", {
    edits: [
      {
        op: "insert",
        feature: { id: "s9", type: "sketch", plane: "XY", circle: { radius: 3, center: [40, 0] } },
      },
      { op: "insert", feature: { id: "e9", type: "extrude", profile: "s9", distance: 5 } },
    ],
  });
}

/** The group row's eye hides its bodies, and one undo shows them again. */
async function groupEyeHidesItsBodies(page, request, groupRow) {
  await groupRow.locator(".browser-eye").click();
  await expect.poll(async () => (await firstBody(request)).visible, SLOW).toBe(false);
  await expect(groupRow.locator(".browser-eye")).toHaveAttribute("data-display", "hidden", SLOW);
  await undoInViewer(page);
  await expect.poll(async () => (await firstBody(request)).visible, SLOW).toBe(true);
}

/** The group row's menu renames Shell to Outer, and undo names it Shell again. */
async function groupMenuRenames(page, request, groupRow) {
  await groupRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename group…" }).click();
  await expect(page.locator("#group-name")).toHaveValue("Shell");
  await nameGroup(page, "Outer");
  await expect.poll(async () => (await firstBody(request)).group, SLOW).toBe("Outer");
  await expect(rowLabelled(page, "Outer")).toHaveCount(1, SLOW);
  await undoInViewer(page);
  await expect.poll(async () => (await firstBody(request)).group, SLOW).toBe("Shell");
}

test("a body row's menu puts the body in a new group, the tree nests it, and export offers a file per group", async ({
  page,
  request,
}) => {
  const bodyRow = () =>
    page
      .locator(".browser-row")
      .filter({ has: page.locator(".browser-swatch") })
      .first();
  await bodyRow().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Group…" }).click();
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.contextMenu))
    .toEqual(["New group…"]);
  await page.getByRole("menuitem", { name: "New group…" }).click();
  await nameGroup(page, "Shell");
  await expect.poll(async () => (await firstBody(request)).group, SLOW).toBe("Shell");

  // The group is a row of its own, and the body sits one level under it.
  const groupRow = rowLabelled(page, "Shell");
  await expect(groupRow).toHaveCount(1, SLOW);
  const indent = async (locator) =>
    Number.parseFloat(await locator.evaluate((row) => row.style.paddingLeft));
  expect(await indent(bodyRow())).toBeGreaterThan(await indent(groupRow));

  await page.locator("#tool-export").click();
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.contextMenu))
    .toEqual(["STL", "3MF", "STEP", "3MF, a file per body", "3MF, a file per group"]);
  await page.keyboard.press("Escape");

  await groupEyeHidesItsBodies(page, request, groupRow);
  await groupMenuRenames(page, request, groupRow);

  // Undo takes it out again: it is an ordinary edit.
  await undoInViewer(page);
  await expect.poll(async () => (await firstBody(request)).group, SLOW).toBe(null);
  await expect(groupRow).toHaveCount(0, SLOW);
});

/** Drags the row labelled `from` onto the row labelled `to`, in small steps. */
async function dragRow(page, from, to, { cancel = false } = {}) {
  // Rows are rebuilt when a new part arrives, so measure only once the viewer is idle.
  await settled(page);
  const start = await rowLabelled(page, from).locator(".browser-label").boundingBox();
  const end = await rowLabelled(page, to).locator(".browser-label").boundingBox();
  if (!(start && end)) {
    throw new Error(`no row labelled ${start ? to : from}`);
  }
  await page.mouse.move(start.x + 10, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + 10, start.y + start.height / 2 + 8, { steps: 3 });
  await page.mouse.move(end.x + 10, end.y + end.height / 2, { steps: 8 });
  await expect(rowLabelled(page, to)).toHaveClass(DROP_TARGET, SLOW);
  if (cancel) {
    await page.keyboard.press("Escape");
  }
  await page.mouse.up();
  // A drag selects no text on the way.
  expect(await page.evaluate(() => String(globalThis.getSelection()))).toBe("");
}

/** Escape cancels a drag: the release then drops nothing. */
async function escapeCancelsDrag(page, request) {
  await dragRow(page, "e9", "Bodies", { cancel: true });
  await expect(page.locator("#drag-label")).toBeHidden();
  await expect(rowLabelled(page, "Bodies")).not.toHaveClass(DROP_TARGET);
  await expect(page.locator(".drag-source")).toHaveCount(0);
  await settled(page);
  expect(await bodyGroups(request)).toEqual(["Plate", "Plate"]);
}

test("dragging body rows makes a group, moves a body out of it, and each drop is one undo step", async ({
  page,
  request,
}) => {
  await addSecondBody(request);
  const row = (/** @type {string} */ label) => rowLabelled(page, label);
  await expect(row("e9")).toHaveCount(1, SLOW);
  const groups = () => bodyGroups(request);
  /** Waits until the tree has redrawn e9 at `depth`, then the rows are where they will stay. */
  const e9At = (depth) => expect(row("e9")).toHaveCSS("padding-left", `${6 + depth * 14}px`, SLOW);

  await expect.poll(groups, SLOW).toEqual([null, null]);
  await e9At(2);

  // A body dropped on a lone body: both go into a new group, named in the popover.
  await dragRow(page, "f2", "e9");
  await nameGroup(page, "Plate");
  await expect.poll(groups, SLOW).toEqual(["Plate", "Plate"]);
  await expect(row("Plate")).toHaveCount(1, SLOW);
  await e9At(3);

  // A body dropped on the Bodies row leaves its group.
  await dragRow(page, "e9", "Bodies");
  await expect.poll(groups, SLOW).toEqual(["Plate", null]);
  await e9At(2);

  // A body dropped on a group row joins it.
  await dragRow(page, "e9", "Plate");
  await expect.poll(groups, SLOW).toEqual(["Plate", "Plate"]);

  await escapeCancelsDrag(page, request);

  // Each drop is one undo step.
  await undoInViewer(page);
  await expect.poll(groups, SLOW).toEqual(["Plate", null]);
  await page.keyboard.press("Meta+z");
  await expect.poll(groups, SLOW).toEqual(["Plate", "Plate"]);
  await page.keyboard.press("Meta+z");
  await expect.poll(groups, SLOW).toEqual([null, null]);

  // A press without a drag still selects the body.
  await row("f2").locator(".browser-label").click();
  await expect(row("f2")).toHaveClass(SELECTED, SLOW);
});

/** Opens the box fixture with a reference to a 10 x 10 board written beside it. */
async function openWithReference(page, request) {
  const { path: file } = await rpc(request, "get_document");
  const board = {
    features: [
      {
        id: "s",
        type: "sketch",
        plane: { name: "XY", offset: 20 },
        rect: { width: 10, height: 10 },
      },
      { id: "b", type: "extrude", profile: "s", distance: 2 },
    ],
  };
  fs.writeFileSync(path.join(path.dirname(file), "board.sprocket"), JSON.stringify(board));
  await resetDocument(request, {
    features: [...fixture.features, { id: "ref", type: "reference", file: "board.sprocket" }],
    rollback_index: 3,
  });
  await page.waitForFunction(() => globalThis.__tcad.bodies.some((body) => body.reference));
  return (await bodiesOf(request)).find((body) => body.reference);
}

/** The row of a reference body, labelled with its name and "(reference)". */
const referenceRowOf = (page, reference) =>
  page
    .locator(".browser-row")
    .filter({ has: page.locator(".browser-label", { hasText: `${reference.name} (reference)` }) });

/** The reference's row sits one level under Board, beside f2, right after the group row. */
async function referenceSitsInBoard(page, reference) {
  const groupRow = rowLabelled(page, "Board");
  const referenceRow = referenceRowOf(page, reference);
  const indent = async (locator) =>
    Number.parseFloat(await locator.evaluate((row) => row.style.paddingLeft));
  await expect(groupRow).toHaveCount(1, SLOW);
  await expect(referenceRow).toHaveCSS("padding-left", `${6 + 3 * 14}px`, SLOW);
  expect(await indent(referenceRow)).toBe(await indent(rowLabelled(page, "f2")));
  expect(await indent(referenceRow)).toBeGreaterThan(await indent(groupRow));
  const labels = await page.locator(".browser-row .browser-label").allTextContents();
  const at = labels.indexOf("Board");
  expect(labels.slice(at, at + 3).sort()).toEqual(
    ["Board", "f2", `${reference.name} (reference)`].sort(),
  );
  // A click on it still selects nothing.
  await referenceRow.locator(".browser-label").click();
  await expect(referenceRow).not.toHaveClass(SELECTED);
}

/** Board's eye hides the reference with the part, and one undo shows both. */
async function boardEyeCoversReference(page, request, reference) {
  const visibleOf = async (id) => (await bodiesOf(request)).find((body) => body.id === id).visible;
  await settled(page);
  await rowLabelled(page, "Board").locator(".browser-eye").click();
  await expect.poll(() => visibleOf(reference.id), SLOW).toBe(false);
  await expect.poll(() => visibleOf("f2"), SLOW).toBe(false);
  await undoInViewer(page);
  await expect.poll(() => visibleOf(reference.id), SLOW).toBe(true);
  await expect.poll(() => visibleOf("f2"), SLOW).toBe(true);
}

/** Drags the reference's row onto the Bodies row. */
async function dragReferenceOut(page, reference) {
  await settled(page);
  const start = await referenceRowOf(page, reference).locator(".browser-label").boundingBox();
  const end = await rowLabelled(page, "Bodies").locator(".browser-label").boundingBox();
  await page.mouse.move(start.x + 10, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + 10, start.y + start.height / 2 + 8, { steps: 3 });
  await page.mouse.move(end.x + 10, end.y + end.height / 2, { steps: 8 });
  await expect(rowLabelled(page, "Bodies")).toHaveClass(DROP_TARGET, SLOW);
  await page.mouse.up();
}

test("a grouped reference body sits in its group, the group's eye covers it, and it drags out", async ({
  page,
  request,
}) => {
  const reference = await openWithReference(page, request);
  const groupOf = async () =>
    (await bodiesOf(request)).find((body) => body.id === reference.id).group;
  await rpc(request, "apply_edit", {
    edits: [
      { op: "set_body", id: "f2", group: "Board" },
      { op: "set_body", id: reference.id, group: "Board" },
    ],
  });
  await referenceSitsInBoard(page, reference);
  await boardEyeCoversReference(page, request, reference);

  // A reference dragged to the Bodies row leaves its group, like a part body.
  await dragReferenceOut(page, reference);
  await expect.poll(groupOf, SLOW).toBe(null);
  await expect(referenceRowOf(page, reference)).toHaveCSS("padding-left", `${6 + 2 * 14}px`, SLOW);

  // Its row menu puts it back in Board.
  await referenceRowOf(page, reference).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Group…" }).click();
  await page.getByRole("menuitem", { name: "Move to Board" }).click();
  await expect.poll(groupOf, SLOW).toBe("Board");

  // A group that holds only references has nothing to export.
  await rpc(request, "set_body", { id: "f2", group: null });
  await settled(page);
  await page.locator("#tool-export").click();
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.contextMenu))
    .toEqual(["STL", "3MF", "STEP", "3MF, a file per body"]);
  await page.keyboard.press("Escape");
});

/**
 * Presses New, checks the prefilled parent, and names the group.
 * @param {import("@playwright/test").Page} page
 * @param {string} name
 * @param {{ parent: string, move?: boolean }} options
 */
async function makeGroup(page, name, { parent, move = true }) {
  await settled(page);
  await rowLabelled(page, "Bodies").locator(".browser-button", { hasText: "New" }).click();
  await expect(page.locator("#group-parent")).toHaveValue(parent);
  // A press inside the dialog keeps it open.
  if (!move) {
    await page.locator("#group-move").uncheck();
  }
  await page.locator("#group-name").click();
  await nameGroup(page, name);
}

/** Renaming Arm renames Upper inside it too; deleting Upper moves f2 up, and undo puts it back. */
async function renameArmThenDeleteUpper(page, request) {
  const groups = () => bodyGroups(request);
  const saved = async () => (await rpc(request, "get_document")).groups;
  await rowLabelled(page, "Arm").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename group…" }).click();
  await expect(page.locator("#group-name")).toHaveValue("Arm");
  await nameGroup(page, "Leg");
  await expect.poll(groups, SLOW).toEqual(["Leg/Upper", null]);
  await expect.poll(saved, SLOW).toEqual(["Leg", "Leg/Upper", "Spare"]);

  await settled(page);
  await rowLabelled(page, "Upper").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete group" }).click();
  await expect.poll(groups, SLOW).toEqual(["Leg", null]);
  await expect(rowLabelled(page, "Upper")).toHaveCount(0, SLOW);
  await undoInViewer(page);
  await expect.poll(groups, SLOW).toEqual(["Leg/Upper", null]);
  await expect(rowLabelled(page, "Upper")).toHaveCount(1, SLOW);
}

test("New makes nested groups inside the selected body's group, empty ones too, and they rename and delete", async ({
  page,
  request,
}) => {
  await addSecondBody(request);
  const row = (/** @type {string} */ label) => rowLabelled(page, label);
  const indent = async (/** @type {string} */ label) =>
    Number.parseFloat(await row(label).evaluate((element) => element.style.paddingLeft));
  const groups = () => bodyGroups(request);
  const saved = async () => (await rpc(request, "get_document")).groups;
  await expect(row("e9")).toHaveCount(1, SLOW);

  // f2 is in no group, so the new group goes at the top, and f2 moves into it.
  await row("f2").locator(".browser-label").click();
  await makeGroup(page, "Arm", { parent: "" });
  await expect.poll(groups, SLOW).toEqual(["Arm", null]);
  await expect.poll(saved, SLOW).toEqual(["Arm"]);

  // f2 is now in Arm, so the next new group goes inside Arm.
  await expect(row("f2")).toHaveClass(SELECTED, SLOW);
  await makeGroup(page, "Upper", { parent: "Arm" });
  await expect.poll(groups, SLOW).toEqual(["Arm/Upper", null]);
  await expect(row("Upper")).toHaveCount(1, SLOW);
  expect(await indent("Upper")).toBeGreaterThan(await indent("Arm"));
  expect(await indent("f2")).toBeGreaterThan(await indent("Upper"));

  // Unticking the box makes an empty group, which lasts.
  await row("e9").locator(".browser-label").click();
  await expect(row("e9")).toHaveClass(SELECTED, SLOW);
  await makeGroup(page, "Spare", { parent: "", move: false });
  await expect.poll(saved, SLOW).toEqual(["Arm", "Arm/Upper", "Spare"]);
  await expect(row("Spare")).toHaveCount(1, SLOW);
  expect(await groups()).toEqual(["Arm/Upper", null]);

  await renameArmThenDeleteUpper(page, request);
});

test("the Sketches folder's eye hides every sketch, and a second click shows them", async ({
  page,
  request,
}) => {
  const plane = { origin: [0, 0, 20], normal: [0, 0, 1], x_dir: [1, 0, 0] };
  await rpc(request, "apply_edit", {
    edits: [
      { op: "insert", feature: { id: "s2", type: "sketch", plane, rect: { width: 5, height: 5 } } },
      { op: "insert", feature: { id: "s3", type: "sketch", plane, circle: { radius: 3 } } },
    ],
  });
  const row = (/** @type {string} */ label) =>
    page
      .locator(".browser-row")
      .filter({ has: page.locator(".browser-label", { hasText: new RegExp(`^${label}$`) }) });
  await expect(row("s3")).toHaveCount(1);
  const sketchEyes = () =>
    Promise.all(
      ["f1", "s2", "s3"].map((id) => row(id).locator(".browser-eye").getAttribute("data-display")),
    );

  await row("Sketches").locator(".browser-eye").click();
  await expect.poll(sketchEyes).toEqual(["hidden", "hidden", "hidden"]);
  await expect(row("Sketches").locator(".browser-eye")).toHaveAttribute("data-display", "hidden");

  await row("Sketches").locator(".browser-eye").click();
  await expect.poll(sketchEyes).toEqual(["shown", "shown", "shown"]);
});

test("the viewer opens with sketches hidden when the Sketches folder was left hidden", async ({
  page,
  request,
}) => {
  const row = (/** @type {string} */ label) =>
    page
      .locator(".browser-row")
      .filter({ has: page.locator(".browser-label", { hasText: new RegExp(`^${label}$`) }) });
  const open = async () => {
    await page.reload();
    await page.waitForFunction(() => globalThis.__tcad && globalThis.__tcad.mesh !== null);
    await settled(page);
  };
  await row("Sketches").locator(".browser-eye").click();
  await expect(row("f1").locator(".browser-eye")).toHaveAttribute("data-display", "hidden");

  await open();
  await expect(row("f1").locator(".browser-eye")).toHaveAttribute("data-display", "hidden");

  // Only the first load hides: a sketch added after it stays visible.
  const plane = { origin: [0, 0, 20], normal: [0, 0, 1], x_dir: [1, 0, 0] };
  await rpc(request, "apply_edit", {
    edits: [
      { op: "insert", feature: { id: "s2", type: "sketch", plane, rect: { width: 5, height: 5 } } },
    ],
  });
  await expect(row("s2").locator(".browser-eye")).toHaveAttribute("data-display", "shown", SLOW);
  await expect(row("f1").locator(".browser-eye")).toHaveAttribute("data-display", "hidden");

  // Showing them again is remembered too. s2 is shown, so the folder reads
  // shown and its first click hides all; the second shows all.
  await row("Sketches").locator(".browser-eye").click();
  await expect(row("s2").locator(".browser-eye")).toHaveAttribute("data-display", "hidden");
  await row("Sketches").locator(".browser-eye").click();
  await expect(row("f1").locator(".browser-eye")).toHaveAttribute("data-display", "shown");
  await open();
  await expect(row("f1").locator(".browser-eye")).toHaveAttribute("data-display", "shown");
  await expect(row("s2").locator(".browser-eye")).toHaveAttribute("data-display", "shown");
});

test("a body's eye shows, ghosts and hides it, and a hidden ghost is not drawn", async ({
  page,
  request,
}) => {
  const eye = page
    .locator(".browser-row")
    .filter({ has: page.locator(".browser-swatch") })
    .first()
    .locator(".browser-eye");
  const drawn = () => page.evaluate(() => /** @type {any} */ (globalThis).__tcad.bodies[0].drawn);
  await expect(eye).toHaveAttribute("data-display", "shown");

  // Option-click draws it as a ghost, which cannot be picked.
  await eye.click({ modifiers: ["Alt"] });
  await expect.poll(async () => (await rpc(request, "get_bodies")).bodies[0].ghost).toBe(true);
  await expect.poll(drawn).toBe("ghost");
  await expect(eye).toHaveAttribute("data-display", "ghost");
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex(
    (/** @type {{ normal?: number[] }} */ face) => face.normal && face.normal[2] === 1,
  );
  const point = await page.evaluate(
    (face) => /** @type {any} */ (globalThis).__tcad.screenPointOf({ face }),
    top,
  );
  await page.mouse.click(point.x, point.y);
  await settled(page);
  expect(
    (await page.evaluate(() => /** @type {any} */ (globalThis).__tcad.selection)).face,
  ).not.toBe(top);

  // A plain click hides the ghost. Before, a translucent body ignored hiding.
  await eye.click();
  await expect.poll(drawn).toBe("hidden");
  await expect(eye).toHaveAttribute("data-display", "hidden");
  // Showing it again brings back the ghost, and the menu turns it solid.
  await eye.click();
  await expect.poll(drawn).toBe("ghost");
  await eye.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Draw solid" }).click();
  await expect.poll(drawn).toBe("shown");
  expect((await rpc(request, "get_bodies")).bodies[0].ghost).toBe(false);
});

test("dragging the browser panel's right edge makes it wider, and the width survives a reload", async ({
  page,
}) => {
  const width = () =>
    page.locator("#browser").evaluate((element) => element.getBoundingClientRect().width);
  const before = await width();
  const handle = await page.locator("#browser-resize").boundingBox();
  if (!handle) {
    throw new Error("no resize handle");
  }
  const y = handle.y + 20;
  await page.mouse.move(handle.x + handle.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 120, y, { steps: 5 });
  await page.mouse.up();
  expect(await width()).toBeCloseTo(before + 120, -1);

  await page.reload();
  await page.waitForFunction(
    () =>
      /** @type {any} */ (globalThis).__tcad &&
      /** @type {any} */ (globalThis).__tcad.mesh !== null,
  );
  expect(await width()).toBeCloseTo(before + 120, -1);
  await page.evaluate(() => localStorage.removeItem("sprocket.browserWidth"));
});

// --- Material presets ------------------------------------------------------------

test("a finish picked for a face and for a body reaches the document, the mesh and the materials drawn", async ({
  page,
  request,
}) => {
  await rpc(request, "set_appearances", { appearances: [] });
  await settled(page);
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex((face) => face.normal && face.normal[2] === 1);
  const point = await screenPoint(page, { face: top });
  await page.mouse.click(point.x, point.y, { button: "right" });
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.contextMenu)).toContain("Colour…");
  await page.getByRole("menuitem", { name: "Colour…", exact: true }).click();
  await page.locator('#colour-popover .finishes button[data-material="bare_metal"]').click();

  await expect
    .poll(async () =>
      (await rpc(request, "get_document")).appearances.map((entry) => entry.material),
    )
    .toEqual(["bare_metal"]);
  await page.waitForFunction((face) => globalThis.__tcad.faceFinish(face) !== null, top);
  const finish = await page.evaluate((face) => globalThis.__tcad.faceFinish(face), top);
  expect(finish?.[0]).toBeCloseTo(0.2, 5);
  expect(finish?.[1]).toBeCloseTo(1, 5);
  expect(await page.evaluate(() => globalThis.__tcad.finishMaterials)).toEqual([
    { roughness: expect.any(Number), metalness: 1, hasEnvironment: true },
  ]);

  // The body: anodised aluminium from the tree row's menu.
  await page
    .locator(".browser-row")
    .filter({ has: page.locator(".browser-swatch") })
    .first()
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Colour…", exact: true }).click();
  await page
    .locator('#colour-popover .finishes button[data-material="anodised_aluminium"]')
    .click();
  await expect
    .poll(async () => (await rpc(request, "get_bodies")).bodies[0].material)
    .toBe("anodised_aluminium");
  await page.waitForFunction(() => globalThis.__tcad.finishMaterials.length === 2);

  await rpc(request, "set_appearances", { appearances: [] });
  await rpc(request, "set_body", { id: "f2", material: null });
});

test("a referenced file rewritten on disk rebuilds the open document live", async ({
  page,
  request,
}) => {
  const { path: file } = await rpc(request, "get_document");
  const boardPath = path.join(path.dirname(file), "board.sprocket");
  const board = (extra) => ({
    features: [
      {
        id: "s",
        type: "sketch",
        plane: { name: "XY", offset: 20 },
        rect: { width: 10, height: 10 },
      },
      { id: "b", type: "extrude", profile: "s", distance: 2 },
      ...extra,
    ],
  });
  fs.writeFileSync(boardPath, JSON.stringify(board([])));
  await resetDocument(request, {
    features: [...fixture.features, { id: "ref", type: "reference", file: "board.sprocket" }],
    rollback_index: 3,
  });
  await page.evaluate(() => {
    globalThis.__sameLoad = true;
  });
  await page.waitForFunction(() =>
    globalThis.__tcad.bodies.some((body) => body.reference && body.faces === 6),
  );
  const { revision } = await rpc(request, "get_document");

  rewriteOnDisk(boardPath, (document) => {
    document.features.push(
      { id: "cs", type: "sketch", plane: { name: "XY", offset: 22 }, circle: { radius: 2 } },
      { id: "c", type: "extrude", profile: "cs", base: "b", mode: "join", distance: 3 },
    );
  });
  await page.waitForFunction(
    () => globalThis.__tcad.bodies.some((body) => body.reference && body.faces === 8),
    null,
    { timeout: 15_000 },
  );
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.status))
    .toBe("Rebuilt: board.sprocket changed");
  expect((await rpc(request, "get_document")).revision).toBe(revision);
  expect(await page.evaluate(() => globalThis.__sameLoad)).toBe(true);
});

test("a cosmetic thread is drawn as a helix over its hole, one turn per pitch", async ({
  page,
  request,
}) => {
  const threaded = require("../../engine/tests/golden/thread_cosmetic_m3/document.json");
  await resetDocument(request, {
    features: threaded.features,
    rollback_index: threaded.features.length,
  });
  await settled(page);
  // 4 mm of M3 at 0.5 mm pitch is 8 turns of 24 steps: 193 points.
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.threads))
    .toEqual([{ designation: "M3", points: 193 }]);
  await rpc(request, "set_rollback", { index: threaded.features.length - 1 });
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.threads)).toEqual([]);
});

test("Measure shows the volume, then a picked face's area, and hides again", async ({
  page,
  request,
}) => {
  expect(await page.evaluate(() => globalThis.__tcad.measure)).toBe("");
  await page.locator("#tool-measure").click();
  // The box fixture: 40 x 30 x 10.
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.measure)).toBe("Volume 12000 mm³");
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex((face) => face.normal && face.normal[2] === 1);
  const point = await screenPoint(page, { face: top });
  await page.mouse.click(point.x, point.y);
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.measure)).toBe("Area 1200 mm²");
  await page.keyboard.press("i");
  expect(await page.evaluate(() => globalThis.__tcad.measure)).toBe("");
});

test("Section view clips the part across an axis, flips, and turns off", async ({ page }) => {
  await page.locator("#tool-section").click();
  // The box fixture is 10 tall, so Z starts at the middle.
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.section))
    .toMatchObject({ axis: "Z", offset: 5, flip: false, cap: true });
  expect((await page.evaluate(() => globalThis.__tcad.section)).clipped).toBeGreaterThan(0);
  await page.locator('#section-panel button[data-axis="X"]').click();
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.section))
    .toMatchObject({ axis: "X", offset: 0 });
  await page.locator("#section-flip").click();
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.section.flip)).toBe(true);
  await page.locator("#tool-section").click();
  expect(await page.evaluate(() => globalThis.__tcad.section)).toBeNull();
  await expect(page.locator("#section-panel")).toBeHidden();
});

// ---- Modify tools: fillet, chamfer, shell, hole ---------------------------
// The preview and the rebuild are engine calls, so these wait up to 15 s: the
// CI runner is slow.

const SLOW = { timeout: 15_000 };

/// Screen points of `count` edges that sit at the top of the box and face the camera.
async function topEdgePoints(page, request, count) {
  const { edges } = await rpc(request, "describe_geometry");
  const points = await page.evaluate(
    ([candidates, wanted]) => {
      const found = [];
      for (const edge of candidates) {
        const point = globalThis.__tcad.screenPointOf({ edge });
        if (point?.visible) {
          found.push({ edge, x: point.x, y: point.y });
        }
      }
      return found.slice(0, wanted);
    },
    [edges.flatMap((edge, index) => (edge.centre[2] === 10 ? [index] : [])), count],
  );
  expect(points).toHaveLength(count);
  return points;
}

async function clickTopFace(page, request) {
  const { faces } = await rpc(request, "describe_geometry");
  const top = faces.findIndex((face) => face.normal[2] === 1);
  const point = await screenPoint(page, { face: top });
  await page.mouse.click(point.x, point.y);
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.selection.face)).toBe(top);
}

const modifying = (page) => page.evaluate(() => globalThis.__tcad.modifying);
const previewReady = (page) =>
  page.waitForFunction(
    () => globalThis.__tcad.modifying?.ok && globalThis.__tcad.modifying.preview,
    null,
    SLOW,
  );
const timelineTypes = (page) =>
  page.evaluate(() => globalThis.__tcad.timeline.map((entry) => entry.type));

async function undoOnce(page) {
  await page.keyboard.press("Meta+z");
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 2, null, SLOW);
  await settled(page);
}

test("fillet: Shift-click two edges, set a radius, see the preview, Enter applies, undo removes it", async ({
  page,
  request,
}) => {
  const [first, second] = await topEdgePoints(page, request, 2);
  await page.mouse.click(first.x, first.y);
  await page.keyboard.down("Shift");
  await page.mouse.click(second.x, second.y);
  await page.keyboard.up("Shift");
  await expect
    .poll(() => page.evaluate(() => globalThis.__tcad.selectedEdges))
    .toEqual([first.edge, second.edge]);
  await expect(page.locator("#tool-fillet")).toBeEnabled();

  await page.locator("#tool-fillet").click();
  await expect(page.locator("#modify-panel")).toBeVisible();
  await previewReady(page);
  await page.locator("#modify-radius").fill("2");
  await page.waitForFunction(
    () =>
      globalThis.__tcad.modifying.feature &&
      globalThis.__tcad.modifying.feature.radius === 2 &&
      globalThis.__tcad.modifying.ok,
    null,
    SLOW,
  );
  await expect(page.locator("#modify-info")).toContainText("Preview");
  // Nothing is committed yet.
  expect(await timelineTypes(page)).toEqual(["sketch", "extrude"]);

  await page.keyboard.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 3, null, SLOW);
  await settled(page);
  expect(await timelineTypes(page)).toEqual(["sketch", "extrude", "fillet"]);
  const feature = (await rpc(request, "get_document")).features.at(2);
  expect(feature.radius).toBe(2);
  expect(feature.edges.expected_count).toBe(2);
  expect((await rpc(request, "measure")).volume).toBeLessThan(12_000 - 1);
  await expect(page.locator("#modify-panel")).toBeHidden();

  await undoOnce(page);
  expect((await rpc(request, "measure")).volume).toBeCloseTo(12_000, 3);
});

test("fillet: a radius the part cannot take shows the reason and cannot be applied", async ({
  page,
  request,
}) => {
  const [edge] = await topEdgePoints(page, request, 1);
  await page.mouse.click(edge.x, edge.y);
  await page.keyboard.press("f");
  await previewReady(page);
  await page.locator("#modify-radius").fill("999");
  await expect(page.locator("#modify-info")).toHaveClass(BAD, SLOW);
  await expect(page.locator("#modify-ok")).toBeDisabled();
  await page.locator("#modify-radius").fill("abc");
  await expect(page.locator("#modify-info")).toContainText("Radius must be");
  await page.keyboard.press("Escape");
  await expect(page.locator("#modify-panel")).toBeHidden();
  expect(await timelineTypes(page)).toEqual(["sketch", "extrude"]);
});

test("fillet: a selected face is not an input, so F asks for an edge", async ({
  page,
  request,
}) => {
  await clickTopFace(page, request);
  await page.keyboard.press("f");
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.picking)).toBe("fillet");
  expect(await page.evaluate(() => globalThis.__tcad.selection.face)).toBeNull();
  await expect(page.locator("#modify-panel")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.picking)).toBeNull();
});

test("chamfer: C on a selected edge previews and applies a distance", async ({ page, request }) => {
  const [edge] = await topEdgePoints(page, request, 1);
  await page.mouse.click(edge.x, edge.y);
  await page.keyboard.press("c");
  await expect(page.locator("#modify-panel")).toBeVisible();
  await previewReady(page);
  await page.locator("#modify-length").fill("1.5");
  await page.waitForFunction(
    () =>
      globalThis.__tcad.modifying.feature &&
      globalThis.__tcad.modifying.feature.length === 1.5 &&
      globalThis.__tcad.modifying.ok,
    null,
    SLOW,
  );
  await page.locator("#modify-ok").click();
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 3, null, SLOW);
  await settled(page);
  expect(await timelineTypes(page)).toEqual(["sketch", "extrude", "chamfer"]);
  // A 1.5 mm bevel along a 40 mm or 30 mm edge removes 1.5 * 1.5 / 2 of cross section.
  const removed = 12_000 - (await rpc(request, "measure")).volume;
  expect([1.125 * 40, 1.125 * 30]).toContainEqual(expect.closeTo(removed, 2));
  await undoOnce(page);
});

test("Shell and Hole enable when the part arrives after the timeline", async ({ page }) => {
  // The mesh file is the slow one here, so the timeline lands first. The
  // toolbar has to follow the mesh, not just the timeline and the selection.
  await page.route(PART_MESH, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await page.goto("/index.html");
  await page.waitForFunction(() => globalThis.__tcad && globalThis.__tcad.timeline.length > 0);
  await page.waitForFunction(() => globalThis.__tcad.mesh !== null);
  await settled(page);
  await expect(page.locator("#tool-shell")).toBeEnabled({ timeout: 2000 });
});

test("shell: the picked face is left open, and with none the part becomes a closed hollow", async ({
  page,
  request,
}) => {
  // No selection: Shell is live and hollows the part with no opening.
  await expect(page.locator("#tool-shell")).toBeEnabled();
  await page.locator("#tool-shell").click();
  await expect(page.locator("#modify-closed")).toHaveCount(0);
  await page.locator("#modify-thickness").fill("2");
  await page.waitForFunction(
    () =>
      globalThis.__tcad.modifying.feature &&
      globalThis.__tcad.modifying.feature.thickness === 2 &&
      globalThis.__tcad.modifying.ok,
    null,
    SLOW,
  );
  await page.locator("#modify-ok").click();
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 3, null, SLOW);
  await settled(page);
  const closed = (await rpc(request, "get_document")).features.at(2);
  expect(closed.open).toBeUndefined();
  expect((await rpc(request, "measure")).volume).toBeCloseTo(12_000 - 36 * 26 * 6, 2);
  await undoOnce(page);

  // A picked face is the opening.
  await clickTopFace(page, request);
  await page.locator("#tool-shell").click();
  await expect(page.locator("#modify-closed")).toBeVisible();
  await previewReady(page);
  await page.locator("#modify-thickness").fill("2");
  await page.waitForFunction(
    () =>
      globalThis.__tcad.modifying.feature &&
      globalThis.__tcad.modifying.feature.thickness === 2 &&
      globalThis.__tcad.modifying.ok,
    null,
    SLOW,
  );
  expect((await modifying(page)).feature.open).toBeDefined();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 3, null, SLOW);
  await settled(page);
  expect((await rpc(request, "measure")).volume).toBeCloseTo(12_000 - 36 * 26 * 8, 2);
  await undoOnce(page);
});

/// Fills each modify field in `values` and waits for a good preview that uses them all.
async function fillUntilPreviewed(page, values) {
  for (const [name, value] of Object.entries(values)) {
    await page.locator(`#modify-${name}`).fill(String(value));
  }
  await page.waitForFunction(
    (wanted) => {
      const { feature, ok } = globalThis.__tcad.modifying;
      return (
        ok && feature && Object.entries(wanted).every(([name, value]) => feature[name] === value)
      );
    },
    values,
    SLOW,
  );
}

test("hole: a picked face, diameter and depth, then a counterbore", async ({ page, request }) => {
  await clickTopFace(page, request);
  await expect(page.locator("#tool-hole")).toBeEnabled();
  await page.keyboard.press("h");
  await expect(page.locator("#modify-panel")).toBeVisible();
  await expect(page.locator("#modify-head_diameter")).toHaveCount(0);
  await previewReady(page);
  await fillUntilPreviewed(page, { diameter: 6, depth: 4 });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 3, null, SLOW);
  await settled(page);
  expect(await timelineTypes(page)).toEqual(["sketch", "extrude", "hole"]);
  expect((await rpc(request, "measure")).volume).toBeCloseTo(12_000 - Math.PI * 9 * 4, 2);
  await undoOnce(page);

  // A counterbore asks for its head too.
  await clickTopFace(page, request);
  await page.locator("#tool-hole").click();
  await page.locator("#modify-kind").selectOption("counterbore");
  await expect(page.locator("#modify-head_diameter")).toBeVisible();
  await expect(page.locator("#modify-head_depth")).toBeVisible();
  await fillUntilPreviewed(page, { diameter: 4, head_diameter: 8, head_depth: 2, depth: 5 });
  await page.locator("#modify-ok").click();
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 3, null, SLOW);
  await settled(page);
  const bored = 12_000 - (await rpc(request, "measure")).volume;
  expect(bored).toBeCloseTo(Math.PI * 16 * 2 + Math.PI * 4 * 3, 2);
  await undoOnce(page);

  // And a countersink asks for an angle instead.
  await clickTopFace(page, request);
  await page.locator("#tool-hole").click();
  await page.locator("#modify-kind").selectOption("countersink");
  await expect(page.locator("#modify-head_angle")).toBeVisible();
  await expect(page.locator("#modify-head_depth")).toHaveCount(0);
  await previewReady(page);
  await page.keyboard.press("Escape");
  expect(await timelineTypes(page)).toEqual(["sketch", "extrude"]);
});

// Two separate boxes: f2 (x -20..20) and f4 (x 50..90), both 30 deep and 10 tall.
const TWO_BODIES = {
  features: [
    {
      id: "f1",
      type: "sketch",
      plane: "XY",
      polygon: [
        [-20, -15],
        [20, -15],
        [20, 15],
        [-20, 15],
      ],
    },
    { id: "f2", type: "extrude", profile: "f1", distance: 10 },
    {
      id: "f3",
      type: "sketch",
      plane: "XY",
      polygon: [
        [50, -15],
        [90, -15],
        [90, 15],
        [50, 15],
      ],
    },
    { id: "f4", type: "extrude", profile: "f3", distance: 10 },
  ],
  rollback_index: 4,
};

async function openTwoBodies(page, request) {
  await resetDocument(request, TWO_BODIES);
  await page.goto("/index.html");
  await page.waitForFunction(() => globalThis.__tcad && globalThis.__tcad.bodies.length === 2);
  await settled(page);
}

/// A screen point on the top edge or top face of one body: `first` is the box left of x = 30.
async function pointOnBody(page, request, { first, what }) {
  const geometry = await rpc(request, "describe_geometry");
  const wanted = (centre) => centre[2] === 10 && centre[0] < 30 === first;
  const candidates =
    what === "edge"
      ? geometry.edges.flatMap((edge, index) => (wanted(edge.centre) ? [index] : []))
      : geometry.faces.flatMap((face, index) =>
          face.normal && face.normal[2] === 1 && wanted(face.centre) ? [index] : [],
        );
  const found = await page.evaluate(
    ([list, kind]) => {
      for (const index of list) {
        const point = globalThis.__tcad.screenPointOf({ [kind]: index });
        if (point?.visible) {
          return { index, x: point.x, y: point.y };
        }
      }
      return null;
    },
    [candidates, what],
  );
  expect(found).not.toBeNull();
  return found;
}

/// Clicks a point from `pointOnBody` and waits until the viewer has selected it.
async function pickOnBody(page, request, which) {
  const found = await pointOnBody(page, request, which);
  await page.mouse.click(found.x, found.y);
  await expect
    .poll(() => page.evaluate((kind) => globalThis.__tcad.selection[kind], which.what))
    .toBe(found.index);
  return found;
}

test("modify tools build on the body that was picked, not the newest one", async ({
  page,
  request,
}) => {
  await openTwoBodies(page, request);

  // Fillet an edge of the first body: the base is f2, though f4 is the newest solid.
  await pickOnBody(page, request, { first: true, what: "edge" });
  await page.keyboard.press("f");
  await previewReady(page);
  expect((await modifying(page)).feature.base).toBe("f2");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 5, null, SLOW);
  await settled(page);
  const fillet = (await rpc(request, "get_document")).features.at(4);
  expect([fillet.type, fillet.base]).toEqual(["fillet", "f2"]);
  const { bodies } = await rpc(request, "get_bodies");
  expect(bodies.map((body) => body.id)).toEqual(["f2", "f4"]);
  expect(bodies[0].volume).toBeLessThan(12_000 - 0.5);
  expect(bodies[1].volume).toBeCloseTo(12_000, 3);

  // The same on the second body: a fillet of its edge builds on f4 and leaves the first alone.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await pickOnBody(page, request, { first: false, what: "edge" });
  await page.keyboard.press("f");
  await previewReady(page);
  expect((await modifying(page)).feature.base).toBe("f4");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 6, null, SLOW);
  await settled(page);
  const after = (await rpc(request, "get_bodies")).bodies;
  expect(after.map((body) => body.tip)).toEqual(["f5", "f6"]);
  expect(after[1].volume).toBeLessThan(12_000 - 0.5);

  // A hole in the second body names its tip, the new fillet f6.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await pickOnBody(page, request, { first: false, what: "face" });
  await page.keyboard.press("h");
  await previewReady(page);
  expect((await modifying(page)).feature.base).toBe("f6");
  await page.keyboard.press("Escape");

  // Shell with a face of the first body picked: its base is the fillet, the first body's tip.
  await pickOnBody(page, request, { first: true, what: "face" });
  await page.locator("#tool-shell").click();
  await previewReady(page);
  expect((await modifying(page)).feature.base).toBe(fillet.id);
  await page.keyboard.press("Escape");
});

test("Shell with several bodies and nothing picked asks for a face", async ({ page, request }) => {
  await openTwoBodies(page, request);
  await page.locator("#tool-shell").click();
  await expect(page.locator("#modify-panel")).toBeHidden();
  await expect(page.locator("#status")).toContainText("Pick a face");
});

test("starting values scale with the part: fillet, chamfer, shell and hole", async ({
  page,
  request,
}) => {
  // The box is 40 x 30 x 10: 5% of 10, 8% of 10, and 15% of the top face's 30.
  const [edge] = await topEdgePoints(page, request, 1);
  await page.mouse.click(edge.x, edge.y);
  await page.keyboard.press("f");
  await expect(page.locator("#modify-radius")).toHaveValue("0.5");
  await page.keyboard.press("Escape");
  await page.keyboard.press("c");
  await expect(page.locator("#modify-length")).toHaveValue("0.5");
  await page.keyboard.press("Escape");
  await clickTopFace(page, request);
  await page.keyboard.press("h");
  await expect(page.locator("#modify-diameter")).toHaveValue("4.5");
  await page.keyboard.press("Escape");
  await page.locator("#tool-shell").click();
  await expect(page.locator("#modify-thickness")).toHaveValue("0.8");
  await page.keyboard.press("Escape");
});

test("revolve: a selected sketch turns about an axis, previews, applies, and undo removes it", async ({
  page,
  request,
}) => {
  // A rectangle off the Y axis, with no extrude: the sketch is all there is.
  await resetDocument(request, {
    features: [
      {
        id: "f1",
        type: "sketch",
        plane: "XY",
        polygon: [
          [10, 0],
          [20, 0],
          [20, 10],
          [10, 10],
        ],
      },
    ],
    rollback_index: 1,
  });
  await page.goto("/index.html");
  await page.waitForFunction(() => globalThis.__tcad && globalThis.__tcad.timeline.length === 1);
  await settled(page);
  await expect(page.locator("#tool-revolve")).toBeDisabled();
  // A sketch alone leaves the camera unframed, so pick it from its timeline chip.
  await chip(page, "f1").click();
  await expect.poll(() => page.evaluate(() => globalThis.__tcad.selection.sketch)).toBe("f1");
  await expect(page.locator("#tool-revolve")).toBeEnabled();

  await page.locator("#tool-revolve").click();
  await previewReady(page);
  expect((await modifying(page)).feature).toEqual({ type: "revolve", profile: "f1", axis: "Y" });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 2, null, SLOW);
  await settled(page);
  expect(await timelineTypes(page)).toEqual(["sketch", "revolve"]);
  // A ring of 10 x 10 mm section between radius 10 and 20: pi * (20^2 - 10^2) * 10.
  expect((await rpc(request, "measure")).volume).toBeCloseTo(Math.PI * 300 * 10, 1);
  await page.keyboard.press("Meta+z");
  await page.waitForFunction(() => globalThis.__tcad.timeline.length === 1, null, SLOW);
});

test("wheel zoom follows the distance scrolled, and the zoom setting scales it", async ({
  page,
}) => {
  await cameraStill(page);
  const distance = () =>
    page.evaluate(() => {
      const { position, target } = globalThis.__tcad.camera;
      return Math.hypot(...position.map((value, i) => value - (target[i] ?? Number.NaN)));
    });
  // Away from the timeline and the toolbar, so the wheel lands on the canvas.
  await page.mouse.move(640, 300);
  const zoomBy = async (deltas) => {
    const before = await distance();
    for (const delta of deltas) {
      await page.mouse.wheel(0, delta);
    }
    await expect.poll(async () => (await distance()) !== before).toBe(true);
    return Math.log((await distance()) / before);
  };

  // One 100 px event, then twenty of 5 px: the same zoom. OrbitControls' own
  // fixed step made the twenty zoom twenty times as far.
  const one = await zoomBy([100]);
  const twenty = await zoomBy(new Array(20).fill(5));
  expect(twenty).toBeCloseTo(one, 3);
  expect(one).toBeCloseTo(0.05, 3);

  // What the app's Settings window sends.
  await page.evaluate(() => globalThis.__applySettings({ zoomSensitivity: 2 }));
  expect(await page.evaluate(() => globalThis.__tcad.zoomSensitivity)).toBe(2);
  expect(await zoomBy([-100])).toBeCloseTo(-0.1, 3);
});
