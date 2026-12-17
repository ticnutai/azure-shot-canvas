const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, elementAt, elementWindow, erase, growMask, rectMask, strokeMask, strokeOf, toHex, METHODS, METHOD_NAMES, MODES } = require('../src/smart-erase.js');

// A picture as plain pixels, painted by a function of (x, y) → [r, g, b].
function picture(width, height, paint) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data.set([...paint(x, y), 255], (y * width + x) * 4);
  return { width, height, data };
}
const at = (image, x, y) => [...image.data.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)];
const close = (a, b, tolerance) => a.every((value, index) => Math.abs(value - b[index]) <= tolerance);
const WHITE = [246, 247, 249];

test('a word on a plain background: found as plain, erased to exactly that colour, nothing outside touched', () => {
  const image = picture(120, 60, (x, y) => (x >= 40 && x < 80 && y >= 20 && y < 34 && (x + y) % 3 ? [20, 20, 20] : WHITE));
  const before = at(image, 10, 10);
  const mask = rectMask(120, 60, { x: 38, y: 18, width: 44, height: 18 });
  const done = erase(image, mask);
  assert.equal(done.method, 'solid');
  assert.equal(done.hex, toHex(WHITE));
  for (let y = 18; y < 36; y += 1) for (let x = 38; x < 82; x += 1) assert.deepEqual(at(image, x, y), WHITE);
  assert.deepEqual(at(image, 10, 10), before);
});

test('a frame line crossing the place goes on through it when something else in it is erased; a gradient stays a gradient', () => {
  // A white panel with a grey line at y = 30, a blue band below it, and a word just above the line.
  const image = picture(100, 60, (x, y) => (y === 30 ? [150, 150, 150] : y > 40 ? [40, 90, 200] : x >= 44 && x < 56 && y >= 25 && y < 29 && (x + y) % 2 ? [20, 20, 20] : WHITE));
  const mask = rectMask(100, 60, { x: 40, y: 24, width: 20, height: 24 });
  const done = erase(image, mask);
  assert.equal(done.method, 'lines');
  assert.ok(close(at(image, 50, 30), [150, 150, 150], 40), `line: ${at(image, 50, 30)}`);
  for (let x = 44; x < 56; x += 1) assert.ok(close(at(image, x, 26), WHITE, 30), `word left at ${x}: ${at(image, x, 26)}`);
  assert.ok(close(at(image, 50, 26), WHITE, 30), `above: ${at(image, 50, 26)}`);
  assert.ok(close(at(image, 50, 46), [40, 90, 200], 30), `below: ${at(image, 50, 46)}`);

  const ramp = picture(100, 40, (x) => [x * 2, 100, 255 - x * 2]);
  const done2 = erase(ramp, rectMask(100, 40, { x: 40, y: 10, width: 20, height: 20 }), { method: 'lines' });
  assert.equal(done2.method, 'lines');
  assert.ok(close(at(ramp, 50, 20), [100, 100, 155], 6), `gradient: ${at(ramp, 50, 20)}`);
});

test('what is marked goes with the lines that cross it: only a line, or wires over a sky, leave no trace', () => {
  // Only a line of the panel in the place: it goes. Asked for ("table lines"), it goes on.
  const panel = () => picture(100, 60, (x, y) => (y === 30 ? [150, 150, 150] : WHITE));
  const alone = panel();
  erase(alone, rectMask(100, 60, { x: 40, y: 24, width: 20, height: 14 }));
  for (let x = 40; x < 60; x += 1) assert.ok(close(at(alone, x, 30), WHITE, 12), `line left at ${x}: ${at(alone, x, 30)}`);
  const asked = panel();
  erase(asked, rectMask(100, 60, { x: 40, y: 24, width: 20, height: 14 }), { method: 'lines' });
  assert.ok(close(at(asked, 50, 30), [150, 150, 150], 40), `asked: ${at(asked, 50, 30)}`);

  // A sky (a gradient with a little noise) with two dark wires across all of it: a box over the wires gives sky, with no
  // dark smear where the wires come in, and the wires outside the box stay as they were.
  const wireAt = (x, y) => Math.abs(y - (40 + (x - 80) ** 2 * 0.002)) < 1.2 || Math.abs(y - (60 + (x - 80) ** 2 * 0.002)) < 1.2;
  const sky = () => picture(160, 100, (x, y) => {
    const n = ((x * 7 + y * 13) % 5) - 2;
    return wireAt(x, y) ? [45, 45, 50] : [80 + y + n, 140 + Math.round(y * 0.6) + n, 220 + n];
  });
  for (const method of ['auto', 'smooth']) {
    const image = sky();
    erase(image, rectMask(160, 100, { x: 50, y: 30, width: 60, height: 40 }), { method });
    let darkest = 255;
    for (let y = 30; y < 70; y += 1) for (let x = 50; x < 110; x += 1) darkest = Math.min(darkest, at(image, x, y)[2]);
    assert.ok(darkest > 190, `${method}: the darkest blue in the box is ${darkest}`);
    assert.deepEqual(at(image, 20, 40 + Math.round(60 ** 2 * 0.002)), [45, 45, 50]);
  }
});

test('a busy photo-like background is filled smoothly from its surroundings, with no hole and no wild colour', () => {
  const image = picture(80, 80, (x, y) => [128 + Math.round(60 * Math.sin(x / 3)), 128 + Math.round(60 * Math.cos(y / 4)), (x * 7 + y * 13) % 256]);
  const mask = rectMask(80, 80, { x: 30, y: 30, width: 16, height: 16 });
  for (let y = 30; y < 46; y += 1) for (let x = 30; x < 46; x += 1) image.data.set([255, 0, 255, 255], (y * 80 + x) * 4);
  const found = analyze(image, mask);
  assert.equal(found.method, 'smooth');
  erase(image, mask);
  for (let y = 30; y < 46; y += 1) {
    for (let x = 30; x < 46; x += 1) {
      const [r, g, b] = at(image, x, y);
      assert.ok(!(r > 240 && g < 15 && b > 240), `left over at ${x},${y}`);
      assert.ok(r >= 60 && r <= 196 && g >= 60 && g <= 196, `out of range at ${x},${y}: ${r},${g},${b}`);
    }
  }
});

test('the user may choose the way and the colour', () => {
  const image = picture(40, 40, () => WHITE);
  const done = erase(image, rectMask(40, 40, { x: 10, y: 10, width: 10, height: 10 }), { method: 'solid', color: [255, 0, 0, 255] });
  assert.equal(done.hex, '#FF0000');
  assert.deepEqual(at(image, 15, 15), [255, 0, 0]);
  assert.ok(METHOD_NAMES.smooth && METHOD_NAMES.lines && METHOD_NAMES.solid);
});

test('masks: a rectangle grows and stays inside the picture; an empty mask does nothing', () => {
  const mask = rectMask(20, 20, { x: -5, y: 15, width: 10, height: 10 }, 2);
  assert.equal(mask[0], 0);
  assert.equal(mask[19 * 20 + 0], 1);
  const grown = growMask(rectMask(10, 10, { x: 4, y: 4, width: 1, height: 1 }), 10, 10, 2);
  assert.equal(grown.reduce((a, b) => a + b, 0), 13);
  assert.equal(erase(picture(10, 10, () => WHITE), new Uint8Array(100)), null);
});

test('a large place is filled quickly', () => {
  const image = picture(1600, 900, (x, y) => [(x + y) % 256, 120, 90]);
  const started = Date.now();
  erase(image, rectMask(1600, 900, { x: 200, y: 100, width: 1000, height: 600 }));
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
});

test('a very large place with lines is filled quickly too', () => {
  const image = picture(2200, 1300, (x, y) => (y % 90 < 2 ? [150, 150, 150] : WHITE));
  const started = Date.now();
  assert.equal(erase(image, rectMask(2200, 1300, { x: 60, y: 60, width: 2000, height: 1100 })).method, 'lines');
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
});

test('a thin line across a plain panel keeps its colour through the place, and the panel stays plain', () => {
  const image = picture(200, 80, (x, y) => (y >= 40 && y <= 42 ? [154, 160, 168] : y >= 30 && y <= 50 && x >= 90 && x <= 110 ? [10, 10, 10] : WHITE));
  const done = erase(image, rectMask(200, 80, { x: 80, y: 25, width: 40, height: 30 }));
  assert.equal(done.method, 'lines');
  assert.ok(close(at(image, 100, 41), [154, 160, 168], 12), `line: ${at(image, 100, 41)}`);
  assert.ok(close(at(image, 100, 32), WHITE, 6), `panel: ${at(image, 100, 32)}`);
});

// ---- The item under a click ----
const INK = [26, 26, 26];
const within = (box, x, y, right, bottom, slack = 3) => Boolean(box) && box.x <= x && box.x >= x - slack && box.y <= y && box.y >= y - slack
  && box.x + box.width >= right && box.x + box.width <= right + slack && box.y + box.height >= bottom && box.y + box.height <= bottom + slack;
// A word: upright strokes 3 wide with 2 free columns between them, 10 high.
const wordAt = (x, y, left, top, letters) => y >= top && y < top + 10 && x >= left && x < left + letters * 5 - 2 && (x - left) % 5 < 3;

test('a click on an icon finds just the icon, not the caption under it; a click on the plain background finds nothing', () => {
  const image = picture(200, 120, (x, y) => (x >= 40 && x <= 70 && y >= 30 && y <= 60 ? INK : x >= 40 && x <= 90 && y >= 70 && y <= 78 ? [51, 85, 170] : [242, 244, 247]));
  assert.ok(within(elementAt(image, 55, 45), 40, 30, 71, 61), JSON.stringify(elementAt(image, 55, 45)));
  assert.equal(elementAt(image, 150, 100), null);
});

test('a click on a letter finds its whole word and not the next one; with "line" the whole line', () => {
  const image = picture(300, 100, (x, y) => (wordAt(x, y, 60, 40, 6) || wordAt(x, y, 94, 40, 5) || wordAt(x, y, 60, 60, 12) ? INK : WHITE));
  const word = elementAt(image, 61, 45);
  assert.ok(within(word, 60, 40, 88, 50), JSON.stringify(word));
  assert.equal(word.hex, toHex(WHITE));
  const line = elementAt(image, 61, 45, { line: true });
  assert.ok(within(line, 60, 40, 117, 50), JSON.stringify(line));
  // Two points beside the word: the same word.
  assert.deepEqual(elementAt(image, 58, 45), word);
});

test('inside a button: a letter finds the label, the button\'s colour finds the whole button', () => {
  const image = picture(320, 160, (x, y) => (wordAt(x, y, 130, 68, 8) ? [255, 255, 255] : x >= 100 && x < 220 && y >= 56 && y < 90 ? [37, 99, 235] : WHITE));
  assert.ok(within(elementAt(image, 131, 72), 130, 68, 168, 78), JSON.stringify(elementAt(image, 131, 72)));
  assert.ok(within(elementAt(image, 108, 73), 100, 56, 220, 90), JSON.stringify(elementAt(image, 108, 73)));
});

test('white letters on a coloured button on a white page: the label, however wide it is', () => {
  for (const letters of [7, 12, 20]) {
    const left = 160 - letters * 4;
    const image = picture(420, 160, (x, y) => (y >= 70 && y < 84 && x >= left && x < left + letters * 8 - 2 && (x - left) % 8 < 6 ? [255, 255, 255] : x >= left - 20 && x < left + letters * 8 + 18 && y >= 60 && y < 94 ? [37, 99, 235] : [250, 250, 252]));
    const label = elementAt(image, left + 3, 77);
    assert.ok(within(label, left, 70, left + letters * 8 - 2, 84), `${letters}: ${JSON.stringify(label)}`);
  }
});

test('a tool bar, a white button with an outline, a faint grid and a large panel', () => {
  // An icon on a tool bar over a page: the icon, not the bar.
  const bar = picture(400, 200, (x, y) => (x >= 200 && x < 216 && y >= 12 && y < 28 && (x + y) % 4 < 2 ? INK : y < 40 ? [225, 228, 232] : [255, 255, 255]));
  assert.ok(within(elementAt(bar, 202, 20), 200, 12, 216, 28), JSON.stringify(elementAt(bar, 202, 20)));
  // White on white with a thin outline: a click on the white part takes the button with its outline.
  const outlined = picture(300, 140, (x, y) => (x >= 80 && x < 200 && y >= 50 && y < 84 && !(x > 80 && x < 199 && y > 50 && y < 83) ? [199, 205, 214] : [255, 255, 255]));
  assert.ok(within(elementAt(outlined, 140, 66), 80, 50, 200, 84), JSON.stringify(elementAt(outlined, 140, 66)));
  // A grid that can hardly be seen behind everything is not an item.
  const grid = picture(300, 200, (x, y) => (x % 22 === 0 || y % 22 === 0 ? [20, 20, 20] : [13, 13, 13]));
  assert.equal(elementAt(grid, 120, 100), null);
  // An empty part of a large panel: nothing (the panel itself is far larger than a button).
  const panel = picture(900, 600, (x, y) => (x >= 60 && x < 800 && y >= 60 && y < 500 ? [255, 255, 255] : [120, 130, 140]));
  assert.equal(elementAt(panel, 300, 300), null);
  // Nor near its side, where half of what is around the click is the page.
  for (const [x, y] of [[64, 300], [70, 300], [75, 70], [430, 495], [796, 80]]) assert.equal(elementAt(panel, x, y), null, `${x},${y}`);
  // A picture on the page is an item, however large.
  const photo = picture(900, 600, (x, y) => (x >= 100 && x < 640 && y >= 100 && y < 400 ? [60 + (x * 7 + y * 3) % 150, 40 + (x * 5 + y * 11) % 170, 30 + (x * 3 + y * 13) % 190] : [255, 255, 255]));
  assert.ok(within(elementAt(photo, 300, 250), 100, 100, 640, 400), JSON.stringify(elementAt(photo, 300, 250)));
});

test('a soft shadow goes with its button, a neighbour stays', () => {
  const shade = (x, y) => { const dx = Math.max(100 - x, x - 219, 0); const dy = Math.max(60 - y, y - 93, 0); const far = Math.hypot(dx, dy); return far && far < 8 ? 255 - Math.round(16 * (1 - far / 8)) : 255; };
  const image = picture(400, 180, (x, y) => (x >= 100 && x < 220 && y >= 60 && y < 94 ? [37, 99, 235] : x >= 260 && x < 280 && y >= 60 && y < 94 ? INK : [shade(x, y), shade(x, y), shade(x, y)]));
  const found = elementAt(image, 110, 76);
  assert.ok(found.x <= 95 && found.x + found.width >= 225 && found.x + found.width < 260, JSON.stringify(found));
});

test('the part of a large picture that is looked at, and an item that goes on beyond it', () => {
  assert.deepEqual(elementWindow(30, 20, 5000, 3000), { x: 0, y: 0, width: 730, height: 420, more: { left: false, top: false, right: true, bottom: true } });
  // A line across the whole window goes on outside it: its real length is not known, so nothing is taken.
  const image = picture(300, 100, (x, y) => (y >= 50 && y < 53 ? INK : WHITE));
  assert.equal(elementAt(image, 150, 51, { more: { left: true, right: true } }), null);
  assert.equal(elementAt(image, -4, 51), null);
});

test('a brush stroke: its place, its mask, and the mask when the place is stretched', () => {
  const { box, stroke } = strokeOf([{ x: 20, y: 30 }, { x: 20, y: 30 }, { x: 60, y: 30 }], 10);
  assert.deepEqual(box, { x: 15, y: 25, width: 50, height: 10 });
  assert.equal(stroke.points.length, 2);
  const mask = strokeMask(100, 60, stroke, box);
  const on = (x, y) => mask[y * 100 + x];
  assert.equal(on(40, 30), 1);
  assert.equal(on(40, 26), 1);
  assert.equal(on(40, 37), 0);
  assert.equal(on(15, 25), 0, 'the ends are round');
  // The same stroke in a place twice as high: it covers twice the height.
  const tall = strokeMask(100, 60, stroke, { x: 15, y: 20, width: 50, height: 20 });
  assert.equal(tall[22 * 100 + 40], 1);
  assert.equal(tall[38 * 100 + 40], 1);
  // A single press is a round dot.
  const dot = strokeOf([{ x: 10, y: 10 }], 8);
  const spot = strokeMask(20, 20, dot.stroke, dot.box);
  assert.ok(Math.abs(spot.reduce((sum, value) => sum + value, 0) - Math.PI * 16) < 8);
});

test('the choices offered to the user have a name each', () => {
  assert.deepEqual(METHODS.map(({ id }) => id), ['auto', 'solid', 'lines', 'smooth', 'ai']);
  assert.deepEqual(MODES.map(({ id }) => id), ['rect', 'brush', 'tap']);
  assert.ok([...METHODS, ...MODES].every(({ label }) => /[א-ת]/.test(label)));
});

test('a word is read by its own letters: tight lines, a wide space around the digit 1, quotation marks, a two-part letter', () => {
  for (const unit of [1, 2, 4]) {
    // Each letter is a list of boxes [x, y, width, height] in units, on a line 12 units high (letters 7 high, digits 10).
    const he = [[0, 3, 6, 1], [5, 3, 1, 7], [0, 6, 1, 4]]; // a letter of two separate parts
    const mem = [[0, 3, 6, 7]];
    const quote = [[0, 1, 1, 3], [2, 1, 1, 3]];
    const one = [[2, 0, 2, 10]];
    const two = [[0, 0, 6, 10]];
    const dot = [[0, 9, 1, 1]];
    const boxes = [];
    const words = [];
    const write = (x, y, letters) => {
      let at = x;
      const from = boxes.length;
      for (const [shape, advance] of letters) { for (const [bx, by, bw, bh] of shape) boxes.push([at + bx, y + by, bw, bh]); at += advance; }
      const own = boxes.slice(from);
      words.push([Math.min(...own.map((b) => b[0])), Math.min(...own.map((b) => b[1])), Math.max(...own.map((b) => b[0] + b[2])), Math.max(...own.map((b) => b[1] + b[3]))]);
      return at;
    };
    // A date with narrow 1s, then a space of about a third of the letter size, then a word; a second tight line under it.
    let x = write(10, 10, [[one, 6], [two, 7], [dot, 2], [one, 6], [two, 7]]);
    x = write(x + 3, 10, [[he, 7], [mem, 7], [quote, 4], [mem, 7]]);
    write(12, 25, [[mem, 7], [he, 7], [mem, 7]]);
    const size = [(x + 14) * unit, 46 * unit];
    const ink = new Uint8Array(size[0] * size[1]);
    for (const [bx, by, bw, bh] of boxes) for (let py = by * unit; py < (by + bh) * unit; py += 1) ink.fill(1, py * size[0] + bx * unit, py * size[0] + (bx + bw) * unit);
    const image = picture(size[0], size[1], (px, py) => (ink[py * size[0] + px] ? INK : WHITE));
    for (const [left, top, right, bottom] of words) {
      const own = boxes.filter((b) => b[0] >= left && b[0] + b[2] <= right && b[1] >= top && b[1] + b[3] <= bottom && b[2] * b[3] > 1);
      for (const [bx, by, bw, bh] of own) {
        const found = elementAt(image, Math.floor((bx + bw / 2) * unit), Math.floor((by + bh / 2) * unit), { density: unit });
        assert.ok(within(found, left * unit, top * unit, right * unit, bottom * unit, 3 * unit + 1), `size ${unit}, word ${[left, top, right, bottom]}, pressed on ${[bx, by, bw, bh]}: ${JSON.stringify(found)}`);
      }
    }
  }
});
