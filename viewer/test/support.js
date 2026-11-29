// Typed reads for the tests. Each fails the test with a message when the value
// is not what the test expects, where a plain read would throw a TypeError or
// quietly read undefined.
const assert = require("node:assert/strict");

/**
 * `value`, which the test expects to be there.
 * @template T
 * @param {T | null | undefined} value
 * @returns {T}
 */
function must(value) {
  if (value === null || value === undefined) {
    return assert.fail(`expected a value, got ${value}`);
  }
  return value;
}

/**
 * The entity `id` of `sketch`, or undefined.
 * @param {Sketch} sketch
 * @param {string | undefined} id
 */
function entityOf(sketch, id) {
  return sketch.entities.find((entity) => entity.id === id);
}

/**
 * @param {Entity | null | undefined} entity
 * @returns {LineEntity}
 */
function asLine(entity) {
  const found = must(entity);
  return found.kind === "line" ? found : assert.fail(`expected a line, got a ${found.kind}`);
}

/**
 * @param {Entity | null | undefined} entity
 * @returns {CircleEntity | ArcEntity}
 */
function asCurve(entity) {
  const found = must(entity);
  return found.kind === "line" ? assert.fail("expected a circle or an arc, got a line") : found;
}

/**
 * @param {Entity | null | undefined} entity
 * @returns {ArcEntity}
 */
function asArc(entity) {
  const found = must(entity);
  return found.kind === "arc" ? found : assert.fail(`expected an arc, got a ${found.kind}`);
}

module.exports = { must, entityOf, asLine, asCurve, asArc };
