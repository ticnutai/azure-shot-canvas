// Changing a mark after it was drawn: finding the mark under the pointer, its handles, moving and resizing it. Marks are
// plain objects in screen points (see region-markup.js); nothing here draws, so all of it can be checked on its own.
(function (root) {
  const REACH = 12; // how near the pointer must be to a handle or a line, in screen points
  const MARGIN = 4; // how far beyond its painted line a mark still takes a press of a drawing tool
  const MIN_SIZE = 6;
  const NUMBER_RADIUS = 15;
  // Marks that are one straight line between two points: their handles are the two ends.
  const isLine = (shape) => shape.type === 'arrow' || shape.type === 'darrow' || shape.type === 'line';

  function boundsOf(shape) {
    if (shape.type === 'pen') {
      const xs = shape.points.map((point) => point.x);
      const ys = shape.points.map((point) => point.y);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
    }
    if (shape.type === 'number') return { x: shape.from.x - NUMBER_RADIUS, y: shape.from.y - NUMBER_RADIUS, width: NUMBER_RADIUS * 2, height: NUMBER_RADIUS * 2 };
    // Hebrew text runs leftward from the point where it was placed.
    if (shape.type === 'text') return { x: shape.from.x - (shape.width || 0), y: shape.from.y, width: shape.width || 0, height: shape.height || 0 };
    return { x: Math.min(shape.from.x, shape.to.x), y: Math.min(shape.from.y, shape.to.y), width: Math.abs(shape.to.x - shape.from.x), height: Math.abs(shape.to.y - shape.from.y) };
  }

  function handlesOf(shape) {
    if (isLine(shape)) return [{ name: 'from', x: shape.from.x, y: shape.from.y }, { name: 'to', x: shape.to.x, y: shape.to.y }];
    if (shape.type === 'text' || shape.type === 'number') return [];
    const { x, y, width, height } = boundsOf(shape);
    const midX = x + width / 2;
    const midY = y + height / 2;
    const right = x + width;
    const bottom = y + height;
    return [
      { name: 'nw', x, y }, { name: 'n', x: midX, y }, { name: 'ne', x: right, y }, { name: 'e', x: right, y: midY },
      { name: 'se', x: right, y: bottom }, { name: 's', x: midX, y: bottom }, { name: 'sw', x, y: bottom }, { name: 'w', x, y: midY }
    ];
  }
  const handleAt = (shape, point) => handlesOf(shape).find(({ x, y }) => Math.abs(point.x - x) <= REACH && Math.abs(point.y - y) <= REACH)?.name || null;

  function distanceToLine(point, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const along = dx || dy ? Math.min(1, Math.max(0, ((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy))) : 0;
    return Math.hypot(point.x - (a.x + along * dx), point.y - (a.y + along * dy));
  }
  function isOn(shape, point) {
    if (isLine(shape)) return distanceToLine(point, shape.from, shape.to) <= REACH;
    if (shape.type === 'pen') return shape.points.some((spot, index) => distanceToLine(point, shape.points[Math.max(0, index - 1)], spot) <= REACH);
    const { x, y, width, height } = boundsOf(shape);
    return point.x >= x - REACH && point.y >= y - REACH && point.x <= x + width + REACH && point.y <= y + height + REACH;
  }
  // The mark under the pointer: when several are there the smallest wins, so a mark inside a big box can be reached;
  // of equal ones the newest, which is drawn on top.
  function shapeAt(shapes, point) {
    let best = null;
    let bestArea = Infinity;
    for (let index = shapes.length - 1; index >= 0; index -= 1) {
      const shape = shapes[index];
      if (!isOn(shape, point)) continue;
      const { width, height } = boundsOf(shape);
      const area = width * height;
      if (area < bestArea) { best = shape; bestArea = area; }
    }
    return best;
  }

  // ---- What a press with a drawing tool finds ------------------------------------------------------------------------
  // Only what is really painted, with a small margin: the inside of a box or a circle, and the place right beside a mark,
  // stay free to draw in — so an arrow can start on a box's side, or touch it. (The move tool takes a mark anywhere on it:
  // see shapeAt.)
  const widthOf = (shape) => (Number(shape.width) > 0 ? Number(shape.width) : 4);
  const alongPath = (points, point) => points.reduce((nearest, spot, index) => Math.min(nearest, distanceToLine(point, points[Math.max(0, index - 1)], spot)), Infinity);
  const contains = ({ x, y, width, height }, point, room = 0) => point.x >= x - room && point.y >= y - room && point.x <= x + width + room && point.y <= y + height + room;

  // The distance to a circle's or an ellipse's outline, followed as a path of short steps.
  function distanceToEllipse(point, { x, y, width, height }) {
    const steps = 120;
    const outline = Array.from({ length: steps + 1 }, (_, step) => ({
      x: x + (width / 2) * (1 + Math.cos((step / steps) * Math.PI * 2)),
      y: y + (height / 2) * (1 + Math.sin((step / steps) * Math.PI * 2))
    }));
    return alongPath(outline, point);
  }
  // The head of an arrow, as it is painted (see drawArrow in region-markup.js): a triangle from its tip.
  function onArrowHead(tip, tail, width, heads, point) {
    const length = Math.hypot(tip.x - tail.x, tip.y - tail.y);
    const angle = Math.atan2(tip.y - tail.y, tip.x - tail.x);
    const size = Math.min(18, Math.max(10, length * (heads === 2 ? 0.25 : 0.35))) * Math.max(1, width / 4) ** 0.6;
    const corner = (turn) => ({ x: tip.x - size * Math.cos(angle + turn), y: tip.y - size * Math.sin(angle + turn) });
    const corners = [tip, corner(-Math.PI / 7), corner(Math.PI / 7)];
    const side = (a, b) => Math.sign((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x));
    const sides = corners.map((spot, index) => side(spot, corners[(index + 1) % 3]));
    return sides.every((value) => value >= 0) || sides.every((value) => value <= 0) || alongPath([...corners, tip], point) <= MARGIN;
  }
  function isOnPaint(shape, point) {
    const room = widthOf(shape) / 2 + MARGIN;
    if (isLine(shape)) {
      if (distanceToLine(point, shape.from, shape.to) <= room) return true;
      if (shape.type === 'line') return false;
      const heads = shape.type === 'darrow' ? 2 : 1;
      return onArrowHead(shape.to, shape.from, widthOf(shape), heads, point) || (heads === 2 && onArrowHead(shape.from, shape.to, widthOf(shape), heads, point));
    }
    if (shape.type === 'pen') return alongPath(shape.points, point) <= room;
    if (shape.type === 'number') return Math.hypot(point.x - shape.from.x, point.y - shape.from.y) <= NUMBER_RADIUS + MARGIN;
    const box = boundsOf(shape);
    if (shape.type === 'text') return contains(box, point, 2);
    if (shape.type === 'ellipse') return distanceToEllipse(point, box) <= room;
    if (shape.type !== 'rect') return false;
    const { x, y, width, height } = box;
    return alongPath([{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }, { x, y }], point) <= room;
  }
  // Of several the smallest, and of equal ones the newest (drawn on top).
  function smallest(shapes) {
    const area = (shape) => { const { width, height } = boundsOf(shape); return width * height; };
    return shapes.reduce((best, shape) => (!best || area(shape) <= area(best) ? shape : best), null);
  }
  const markAt = (shapes, point) => smallest(shapes.filter((shape) => isOnPaint(shape, point)));

  // Marks that cover an area (highlighter, blur, and — when asked for — erased places): they are drawn over, and only a
  // tap inside chooses them. A place erased with the brush is the stroke itself, not the box around it.
  function isInArea(shape, point) {
    const box = boundsOf(shape);
    if (!contains(box, point)) return false;
    if (!shape.stroke || !box.width || !box.height) return true;
    const { points, brush, width, height } = shape.stroke;
    return alongPath(points, { x: (point.x - box.x) * (width / box.width), y: (point.y - box.y) * (height / box.height) }) <= brush / 2;
  }
  const areaAt = (shapes, point, { erase = false } = {}) => smallest(shapes.filter((shape) => (shape.type === 'highlight' || shape.type === 'blur' || (erase && shape.type === 'erase')) && isInArea(shape, point)));

  const clone = (value) => JSON.parse(JSON.stringify(value));

  // The fields of a mark moved by (dx, dy), held so that it stays inside the area.
  function moveShape(base, dx, dy, area) {
    const box = boundsOf(base);
    const moveX = Math.min(Math.max(area.x - box.x, dx), Math.max(area.x - box.x, area.x + area.width - box.x - box.width));
    const moveY = Math.min(Math.max(area.y - box.y, dy), Math.max(area.y - box.y, area.y + area.height - box.y - box.height));
    const shift = ({ x, y }) => ({ x: x + moveX, y: y + moveY });
    if (base.type === 'pen') return { points: base.points.map(shift) };
    return base.to ? { from: shift(base.from), to: shift(base.to) } : { from: shift(base.from) };
  }

  // The fields of a mark with one handle dragged to a point. A side changes one direction (narrower or wider), a corner
  // both. The mark does not turn over: a side stops a little before the opposite one.
  function resizeShape(base, handle, point) {
    if (isLine(base)) return { [handle]: { x: point.x, y: point.y } };
    const box = boundsOf(base);
    let left = box.x;
    let top = box.y;
    let right = box.x + box.width;
    let bottom = box.y + box.height;
    if (handle.includes('w')) left = Math.min(right - MIN_SIZE, point.x);
    if (handle.includes('e')) right = Math.max(left + MIN_SIZE, point.x);
    if (handle.includes('n')) top = Math.min(bottom - MIN_SIZE, point.y);
    if (handle.includes('s')) bottom = Math.max(top + MIN_SIZE, point.y);
    if (base.type === 'pen') {
      const scaleX = box.width ? (right - left) / box.width : 1;
      const scaleY = box.height ? (bottom - top) / box.height : 1;
      return { points: base.points.map(({ x, y }) => ({ x: left + (x - box.x) * scaleX, y: top + (y - box.y) * scaleY })) };
    }
    return { from: { x: left, y: top }, to: { x: right, y: bottom } };
  }

  const api = { areaAt, boundsOf, clone, handleAt, handlesOf, isLine, markAt, moveShape, resizeShape, shapeAt };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AurumShapeEdit = api;
})(typeof window !== 'undefined' ? window : globalThis);
