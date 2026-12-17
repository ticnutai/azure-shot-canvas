const test = require('node:test');
const assert = require('node:assert/strict');
const { areaAt, boundsOf, handleAt, handlesOf, markAt, moveShape, resizeShape, shapeAt } = require('../src/region-shape-edit.js');
const { strokeOf } = require('../src/smart-erase.js');

const box = (x, y, right, bottom, type = 'rect') => ({ type, color: '#f13c50', from: { x, y }, to: { x: right, y: bottom } });
const AREA = { x: 0, y: 0, width: 1000, height: 800 };

test('a box and a blur have a handle on every side and corner, an arrow on each end, text and numbers none', () => {
  assert.deepEqual(handlesOf(box(100, 100, 200, 300)).map(({ name }) => name), ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']);
  assert.equal(handlesOf(box(1, 1, 50, 50, 'blur')).length, 8);
  assert.equal(handlesOf({ type: 'pen', points: [{ x: 0, y: 0 }, { x: 20, y: 30 }] }).length, 8);
  assert.deepEqual(handlesOf(box(1, 2, 30, 40, 'arrow')).map(({ name }) => name), ['from', 'to']);
  assert.equal(handlesOf({ type: 'number', from: { x: 5, y: 5 } }).length, 0);
  assert.equal(handlesOf({ type: 'text', from: { x: 5, y: 5 }, text: 'א' }).length, 0);
});

test('a handle is found near the pointer, also for a box drawn from its far corner', () => {
  const drawnBackward = box(200, 300, 100, 100);
  assert.equal(handleAt(drawnBackward, { x: 103, y: 97 }), 'nw');
  assert.equal(handleAt(drawnBackward, { x: 200, y: 200 }), 'e');
  assert.equal(handleAt(drawnBackward, { x: 150, y: 200 }), null);
});

test('a side changes one direction only, a corner both', () => {
  const base = box(100, 100, 200, 300);
  assert.deepEqual(boundsOf({ ...base, ...resizeShape(base, 'e', { x: 260, y: 999 }) }), { x: 100, y: 100, width: 160, height: 200 });
  assert.deepEqual(boundsOf({ ...base, ...resizeShape(base, 'n', { x: 999, y: 150 }) }), { x: 100, y: 150, width: 100, height: 150 });
  assert.deepEqual(boundsOf({ ...base, ...resizeShape(base, 'w', { x: 50, y: 0 }) }), { x: 50, y: 100, width: 150, height: 200 });
  assert.deepEqual(boundsOf({ ...base, ...resizeShape(base, 'sw', { x: 120, y: 200 }) }), { x: 120, y: 100, width: 80, height: 100 });
});

test('a mark does not turn over past its opposite side', () => {
  const base = box(100, 100, 200, 300);
  const size = boundsOf({ ...base, ...resizeShape(base, 'e', { x: 10, y: 0 }) });
  assert.equal(size.x, 100);
  assert.equal(size.width, 6);
});

test('a drawn line keeps its form when resized, and one with no height does not break', () => {
  const pen = { type: 'pen', points: [{ x: 100, y: 100 }, { x: 150, y: 120 }, { x: 200, y: 200 }] };
  const wide = resizeShape(pen, 'e', { x: 300, y: 0 }).points;
  assert.deepEqual(wide, [{ x: 100, y: 100 }, { x: 200, y: 120 }, { x: 300, y: 200 }]);
  const flat = { type: 'pen', points: [{ x: 0, y: 50 }, { x: 40, y: 50 }] };
  for (const { x, y } of resizeShape(flat, 'e', { x: 80, y: 50 }).points) assert.ok(Number.isFinite(x) && Number.isFinite(y));
});

test('an arrow end moves by itself', () => {
  const arrow = box(10, 10, 100, 100, 'arrow');
  assert.deepEqual(resizeShape(arrow, 'to', { x: 300, y: 40 }), { to: { x: 300, y: 40 } });
  assert.deepEqual(resizeShape(arrow, 'from', { x: 5, y: 6 }), { from: { x: 5, y: 6 } });
});

test('a click finds the mark: inside a box, on a line, the small one inside the big one', () => {
  const big = box(0, 0, 500, 500);
  const small = box(100, 100, 150, 150);
  const arrow = box(600, 100, 800, 100, 'arrow');
  const shapes = [small, big, arrow];
  assert.equal(shapeAt(shapes, { x: 300, y: 300 }), big);
  assert.equal(shapeAt(shapes, { x: 120, y: 120 }), small);
  assert.equal(shapeAt(shapes, { x: 700, y: 105 }), arrow);
  assert.equal(shapeAt(shapes, { x: 700, y: 200 }), null);
  const pen = { type: 'pen', points: [{ x: 10, y: 600 }, { x: 200, y: 600 }] };
  assert.equal(shapeAt([pen], { x: 100, y: 604 }), pen);
  assert.equal(shapeAt([{ type: 'pen', points: [{ x: 10, y: 600 }] }], { x: 12, y: 602 })?.type, 'pen');
});

test('text is found to the left of its point, where Hebrew runs', () => {
  const text = { type: 'text', from: { x: 300, y: 100 }, text: 'שלום', width: 80, height: 26 };
  assert.equal(shapeAt([text], { x: 250, y: 110 }), text);
  assert.equal(shapeAt([text], { x: 400, y: 110 }), null);
});

test('a mark moves, and stays inside the area', () => {
  const base = box(100, 100, 200, 200);
  assert.deepEqual(moveShape(base, 50, 20, AREA), { from: { x: 150, y: 120 }, to: { x: 250, y: 220 } });
  assert.deepEqual(boundsOf({ ...base, ...moveShape(base, -500, -500, AREA) }), { x: 0, y: 0, width: 100, height: 100 });
  assert.deepEqual(boundsOf({ ...base, ...moveShape(base, 5000, 5000, AREA) }), { x: 900, y: 700, width: 100, height: 100 });
  assert.deepEqual(moveShape({ type: 'number', from: { x: 100, y: 100 } }, 10, 10, AREA), { from: { x: 110, y: 110 } });
  assert.deepEqual(moveShape({ type: 'pen', points: [{ x: 100, y: 100 }] }, 10, 0, AREA), { points: [{ x: 110, y: 100 }] });
});

// A press of a drawing tool finds a mark only on its painted line: half the line's thickness, and 4 points more.
const found = (shape, x, y) => markAt([shape], { x, y }) === shape;
for (const width of [2, 4, 7]) {
  const room = width / 2 + 4;
  test(`a line ${width} points thick is found on its paint and 4 points beyond it, and not further: every kind of mark`, () => {
    const frame = { ...box(100, 100, 400, 300), width };
    // Each side from outside and from inside.
    for (const [x, y, dx, dy] of [[250, 100, 0, -1], [250, 100, 0, 1], [250, 300, 0, 1], [250, 300, 0, -1], [100, 200, -1, 0], [100, 200, 1, 0], [400, 200, 1, 0], [400, 200, -1, 0]]) {
      assert.equal(found(frame, x + dx * (room - 0.2), y + dy * (room - 0.2)), true, `box, ${x},${y} ${dx},${dy}`);
      assert.equal(found(frame, x + dx * (room + 0.2), y + dy * (room + 0.2)), false, `beyond the box's line, ${x},${y} ${dx},${dy}`);
    }
    assert.equal(found(frame, 250, 200), false, 'inside a box');

    // A long ellipse too: near its pointed ends the distance is the real one.
    const ring = { ...box(500, 100, 900, 180, 'ellipse'), width };
    for (const [x, y, dx, dy] of [[500, 140, -1, 0], [500, 140, 1, 0], [900, 140, 1, 0], [700, 100, 0, -1], [700, 180, 0, -1], [700, 180, 0, 1]]) {
      assert.equal(found(ring, x + dx * (room - 0.5), y + dy * (room - 0.5)), true, `ellipse, ${x},${y} ${dx},${dy}`);
      assert.equal(found(ring, x + dx * (room + 0.5), y + dy * (room + 0.5)), false, `beyond the ellipse's line, ${x},${y} ${dx},${dy}`);
    }
    assert.equal(found(ring, 700, 140), false, 'inside an ellipse');

    for (const type of ['line', 'arrow', 'darrow']) {
      const line = { ...box(100, 400, 400, 400, type), width };
      assert.equal(found(line, 250, 400 - room + 0.2), true, type);
      assert.equal(found(line, 250, 400 + room - 0.2), true, type);
      assert.equal(found(line, 250, 400 + room + 0.2), false, type);
      assert.equal(found(line, 400 + room + 0.2, 400), false, `${type}, past its end`);
    }

    const pen = { type: 'pen', width, points: [{ x: 100, y: 500 }, { x: 200, y: 500 }, { x: 200, y: 600 }] };
    assert.equal(found(pen, 150, 500 + room - 0.2), true);
    assert.equal(found(pen, 200 + room - 0.2, 560), true);
    assert.equal(found(pen, 150, 500 + room + 0.2), false);
    assert.equal(found(pen, 130, 570), false, 'between the parts of a drawn line');
  });
}

test('the head of an arrow is part of it; a line has none; an arrow with two heads has one at each end', () => {
  const arrow = { ...box(100, 100, 300, 100, 'arrow'), width: 4 };
  // The head is 18 long and 7.8 to each side at its back; with the margin a point 11 beside the line is still on it.
  assert.equal(found(arrow, 284, 110.5), true);
  assert.equal(found(arrow, 284, 113), false);
  assert.equal(found(arrow, 116, 110.5), false, 'no head at its start');
  assert.equal(found({ ...arrow, type: 'line' }, 284, 110.5), false);
  assert.equal(found({ ...arrow, type: 'darrow' }, 116, 110.5), true);
  assert.equal(found({ ...arrow, type: 'darrow' }, 284, 110.5), true);
});

test('a number is found on its circle and a text in its own box; areas are never found this way', () => {
  const number = { type: 'number', from: { x: 40, y: 40 }, number: 1 };
  assert.equal(found(number, 45, 38), true);
  assert.equal(found(number, 40 + 18.8, 40), true);
  assert.equal(found(number, 40 + 19.2, 40), false);
  const text = { type: 'text', from: { x: 300, y: 100 }, text: 'שלום', width: 80, height: 26 };
  assert.equal(found(text, 221, 113), true);
  assert.equal(found(text, 219, 113), true);
  assert.equal(found(text, 217, 113), false);
  assert.equal(found(text, 303, 113), false);
  for (const type of ['blur', 'highlight', 'erase']) assert.equal(found(box(0, 0, 100, 100, type), 0, 50), false, type);
});

test('of several marks under a press the smallest is found, and of equal ones the newest', () => {
  const big = box(100, 100, 500, 500);
  const small = box(100, 200, 200, 300);
  assert.equal(markAt([small, big], { x: 100, y: 250 }), small);
  assert.equal(markAt([big, small], { x: 100, y: 250 }), small);
  assert.equal(markAt([big, small], { x: 100, y: 400 }), big);
  const twin = box(100, 100, 500, 500);
  assert.equal(markAt([big, twin], { x: 100, y: 400 }), twin);
  assert.equal(markAt([big, small], { x: 300, y: 300 }), null);
});

test('areas: a highlighter and a blur are found anywhere inside, an erased place only when asked for', () => {
  const highlight = box(100, 100, 300, 140, 'highlight');
  const blur = box(250, 100, 500, 300, 'blur');
  const erased = box(600, 100, 700, 200, 'erase');
  const shapes = [highlight, blur, erased, box(0, 0, 900, 900)];
  assert.equal(areaAt(shapes, { x: 150, y: 120 }), highlight);
  assert.equal(areaAt(shapes, { x: 270, y: 120 }), highlight, 'the smaller of the two');
  assert.equal(areaAt(shapes, { x: 400, y: 200 }), blur);
  assert.equal(areaAt(shapes, { x: 99, y: 120 }), null, 'no margin around an area');
  assert.equal(areaAt(shapes, { x: 650, y: 150 }), null);
  assert.equal(areaAt(shapes, { x: 650, y: 150 }, { erase: true }), erased);
  assert.equal(areaAt(shapes, { x: 800, y: 800 }, { erase: true }), null, 'a box is not an area');
});

test('a place erased with the brush is the stroke itself, also after it was moved or stretched', () => {
  const { box: place, stroke } = strokeOf([{ x: 100, y: 100 }, { x: 300, y: 300 }], 20);
  const brushed = { type: 'erase', from: { x: place.x, y: place.y }, to: { x: place.x + place.width, y: place.y + place.height }, stroke };
  const on = (shape, x, y) => areaAt([shape], { x, y }, { erase: true }) === shape;
  assert.equal(on(brushed, 200, 200), true);
  assert.equal(on(brushed, 200, 212), true);
  assert.equal(on(brushed, 290, 110), false, 'the empty corner of its box');
  const moved = { ...brushed, ...moveShape(brushed, 100, 50, AREA) };
  assert.equal(on(moved, 300, 250), true);
  assert.equal(on(moved, 200, 200), false);
  // Twice as wide: the stroke follows its box.
  const wide = { ...brushed, ...resizeShape(brushed, 'e', { x: place.x + place.width * 2, y: 0 }) };
  assert.equal(on(wide, place.x + place.width, 200), true);
  assert.equal(on(wide, 200, 200), false);
});
