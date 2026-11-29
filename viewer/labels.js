// Where the floating labels go (L, or Inspect > Labels).
//
// Each label starts a fixed leader length out from its anchor, pointing away
// from the middle of the view, so the labels fan out around the part instead
// of covering it. Rounds of pushing overlapping pairs apart then keep them
// readable. Each round also clamps every label into the view: a clamp done
// only at the end pushed labels crowded against an edge back on top of each
// other.
//
// Pure functions with no DOM, so viewer/test/labels.test.js runs them under node.
((root) => {
  // How far out from its anchor a label starts, in screen pixels.
  const LEADER = 70;
  // The gap kept between two labels.
  const GAP = 4;
  // The gap kept from the edge of the view.
  const MARGIN = 6;
  const ROUNDS = 100;

  /**
   * @typedef {{ id: string, x: number, y: number, width: number, height: number }} Anchor
   * @typedef {{ left: number, top: number, width: number, height: number }} View
   * @typedef {{ id: string, x: number, y: number, width: number, height: number, anchorX: number, anchorY: number }} Label
   * @typedef {{
   *   id: string, width: number, height: number, anchorX: number, anchorY: number,
   *   cx: number, cy: number, minX: number, maxX: number, minY: number, maxY: number,
   * }} Box
   */

  /// `anchors` is [{id, x, y, width, height}]: the anchor's screen point and
  /// the label's size. `view` is {left, top, width, height}. Returns
  /// [{id, x, y, width, height, anchorX, anchorY}] in the same order, with x
  /// and y the label's top-left corner.
  /**
   * @param {Anchor[]} anchors
   * @param {View} view
   * @returns {Label[]}
   */
  function layoutLabels(anchors, view) {
    const boxes = anchors.map((anchor, index) => startBox(anchor, index, view));
    for (const box of boxes) {
      clampBox(box);
    }
    for (let round = 0; round < ROUNDS; round += 1) {
      const moved = pushRound(boxes);
      for (const box of boxes) {
        clampBox(box);
      }
      if (!moved) {
        break;
      }
    }
    return boxes.map((box) => ({
      id: box.id,
      x: box.cx - box.width / 2,
      y: box.cy - box.height / 2,
      width: box.width,
      height: box.height,
      anchorX: box.anchorX,
      anchorY: box.anchorY,
    }));
  }

  /// A label one leader length out from its anchor, away from the view's centre.
  /**
   * @param {Anchor} anchor
   * @param {number} index
   * @param {View} view
   * @returns {Box}
   */
  function startBox(anchor, index, view) {
    let dx = anchor.x - (view.left + view.width / 2);
    let dy = anchor.y - (view.top + view.height / 2);
    const length = Math.hypot(dx, dy);
    if (length < 1) {
      // An anchor on the centre has no direction of its own: spread such
      // anchors round the circle so they do not start on top of each other.
      const angle = -Math.PI / 4 + index * 2.4;
      dx = Math.cos(angle);
      dy = Math.sin(angle);
    } else {
      dx /= length;
      dy /= length;
    }
    return {
      id: anchor.id,
      width: anchor.width,
      height: anchor.height,
      anchorX: anchor.x,
      anchorY: anchor.y,
      cx: anchor.x + dx * LEADER,
      cy: anchor.y + dy * LEADER,
      // The range the label's centre may take and stay inside the view.
      minX: view.left + MARGIN + anchor.width / 2,
      maxX: view.left + view.width - MARGIN - anchor.width / 2,
      minY: view.top + MARGIN + anchor.height / 2,
      maxY: view.top + view.height - MARGIN - anchor.height / 2,
    };
  }

  /** @param {Box} box */
  function clampBox(box) {
    box.cx = clamp(box.cx, box.minX, box.maxX);
    box.cy = clamp(box.cy, box.minY, box.maxY);
  }

  /// One round of pushing every overlapping pair apart. True if any moved.
  /** @param {Box[]} boxes */
  function pushRound(boxes) {
    let moved = false;
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        moved = pushApart(a, b) || moved;
      }
    }
    return moved;
  }

  /// Moves `a` and `b` apart if they overlap, `a` being the earlier label.
  /// True if they did.
  /**
   * @param {Box} a
   * @param {Box} b
   */
  function pushApart(a, b) {
    const overlapX = (a.width + b.width) / 2 + GAP - Math.abs(a.cx - b.cx);
    const overlapY = (a.height + b.height) / 2 + GAP - Math.abs(a.cy - b.cy);
    if (overlapX <= 0 || overlapY <= 0) {
      return false;
    }
    // Push apart along the axis that needs the shorter move, unless a
    // sideways push would leave the view: then up and down. A tie (two
    // labels at one point) sends the earlier one up, so it is the same
    // every frame.
    const signX = a.cx < b.cx ? -1 : 1;
    const shiftX = (signX * overlapX) / 2;
    const fitsX =
      a.cx + shiftX >= a.minX &&
      a.cx + shiftX <= a.maxX &&
      b.cx - shiftX >= b.minX &&
      b.cx - shiftX <= b.maxX;
    if (overlapY <= overlapX || !fitsX) {
      const shiftY = ((a.cy <= b.cy ? -1 : 1) * overlapY) / 2;
      a.cy += shiftY;
      b.cy -= shiftY;
    } else {
      a.cx += shiftX;
      b.cx -= shiftX;
    }
    return true;
  }

  /// The point on a label's edge nearest its anchor, where the leader line ends.
  /** @param {Omit<Label, "id">} label */
  function leaderEnd(label) {
    return {
      x: clamp(label.anchorX, label.x, label.x + label.width),
      y: clamp(label.anchorY, label.y, label.y + label.height),
    };
  }

  /**
   * @param {number} value
   * @param {number} low
   * @param {number} high
   */
  function clamp(value, low, high) {
    return high < low ? low : Math.min(high, Math.max(low, value));
  }

  const api = { LEADER, MARGIN, layoutLabels, leaderEnd };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.FloatingLabels = api;
  }
})(globalThis);
