// Smart erase: removes something from a picture and fills the place with what was around it. Three ways, chosen by
// looking at the pixels around the place:
//   solid  — the background is one colour (most screen captures): filled with exactly that colour;
//   lines  — the background has lines, frames or a colour gradient: every row and column is continued from both sides;
//   smooth — a photo or a busy background: filled from the edge inward, each pixel from its known neighbours, nearer and
//            earlier ones counting more (the fast-marching method of A. Telea, 2004, as in OpenCV's "inpaint").
// Plain pixel work with no page access, so the same code serves the editor, the frozen screen and the checks.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AurumSmartErase = api;
})(typeof self !== 'undefined' ? self : this, () => {
  const KNOWN = 0;
  const BAND = 1;
  const INSIDE = 2;
  const SKIPPED = 3; // a thin thing next to the place: not filled, and not filled from
  const RING = 3; // how far around the place the background is read, in pixels
  const SOLID_SHARE = 0.86; // this share of the ring in one colour → a plain background
  const SMOOTH_LIMIT = 900 * 900; // bigger places are filled by rows and columns, which is fast at any size

  // A mask (1 = erase) for a rectangle, grown by `grow` pixels so the soft edge of what is erased goes too.
  function rectMask(width, height, rect, grow = 0) {
    const mask = new Uint8Array(width * height);
    const left = Math.max(0, Math.floor(rect.x - grow));
    const top = Math.max(0, Math.floor(rect.y - grow));
    const right = Math.min(width, Math.ceil(rect.x + rect.width + grow));
    const bottom = Math.min(height, Math.ceil(rect.y + rect.height + grow));
    for (let y = top; y < bottom; y += 1) mask.fill(1, y * width + left, y * width + right);
    return mask;
  }

  // Grows a mask by `steps` pixels (a soft edge left behind by a brush or by smoothing would show otherwise).
  function growMask(mask, width, height, steps) {
    let current = mask;
    for (let step = 0; step < steps; step += 1) {
      const next = current.slice();
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const index = y * width + x;
          if (current[index]) continue;
          if ((x > 0 && current[index - 1]) || (x < width - 1 && current[index + 1]) || (y > 0 && current[index - width]) || (y < height - 1 && current[index + width])) next[index] = 1;
        }
      }
      current = next;
    }
    return current;
  }

  function boundsOfMask(mask, width, height) {
    let left = width; let top = height; let right = -1; let bottom = -1;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (!mask[y * width + x]) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
    return right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  }

  // ---- A brush stroke: its place and its mask -------------------------------------------------------------------------
  // The stroke is kept apart from where it is now: its points are measured from the corner of its own place, whose size
  // is width x height. So it can be moved and stretched like a box, and its mask always follows.
  function strokeOf(points, brush) {
    let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
    for (const { x, y } of points) {
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
    const half = brush / 2;
    const box = { x: left - half, y: top - half, width: right - left + brush, height: bottom - top + brush };
    const round = (value) => Math.round(value * 10) / 10;
    const kept = [];
    for (const { x, y } of points) {
      const point = { x: round(x - box.x), y: round(y - box.y) };
      const last = kept[kept.length - 1];
      if (!last || last.x !== point.x || last.y !== point.y) kept.push(point);
    }
    return { box, stroke: { points: kept, brush, width: box.width, height: box.height } };
  }

  // Everything within half the brush's width of the stroke's line, when its place is `box` (in the mask's own pixels).
  function strokeMask(width, height, stroke, box) {
    const mask = new Uint8Array(width * height);
    if (!(box.width > 0) || !(box.height > 0)) return mask;
    const half = stroke.brush / 2;
    const scaleX = stroke.width / box.width;
    const scaleY = stroke.height / box.height;
    const { points } = stroke;
    for (let index = points.length > 1 ? 1 : 0; index < points.length; index += 1) {
      const a = points[Math.max(0, index - 1)];
      const b = points[index];
      const left = Math.max(0, Math.floor(box.x + (Math.min(a.x, b.x) - half) / scaleX));
      const right = Math.min(width - 1, Math.ceil(box.x + (Math.max(a.x, b.x) + half) / scaleX));
      const top = Math.max(0, Math.floor(box.y + (Math.min(a.y, b.y) - half) / scaleY));
      const bottom = Math.min(height - 1, Math.ceil(box.y + (Math.max(a.y, b.y) + half) / scaleY));
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length2 = dx * dx + dy * dy;
      for (let y = top; y <= bottom; y += 1) {
        const py = (y + 0.5 - box.y) * scaleY;
        for (let x = left; x <= right; x += 1) {
          if (mask[y * width + x]) continue;
          const px = (x + 0.5 - box.x) * scaleX;
          const along = length2 ? Math.min(1, Math.max(0, ((px - a.x) * dx + (py - a.y) * dy) / length2)) : 0;
          const offX = px - (a.x + along * dx);
          const offY = py - (a.y + along * dy);
          if (offX * offX + offY * offY <= half * half) mask[y * width + x] = 1;
        }
      }
    }
    return mask;
  }

  // The pixels just around the place (not in it): what the background looks like there.
  function ringPixels(image, mask, box) {
    const { width, height, data } = image;
    const pixels = [];
    const left = Math.max(0, box.x - RING);
    const top = Math.max(0, box.y - RING);
    const right = Math.min(width - 1, box.x + box.width - 1 + RING);
    const bottom = Math.min(height - 1, box.y + box.height - 1 + RING);
    for (let y = top; y <= bottom; y += 1) {
      for (let x = left; x <= right; x += 1) {
        const index = y * width + x;
        if (mask[index]) continue;
        // Only pixels near the place: within RING of a masked pixel along the row or the column.
        let near = false;
        for (let d = 1; d <= RING && !near; d += 1) {
          near = (x - d >= 0 && mask[index - d]) || (x + d < width && mask[index + d]) || (y - d >= 0 && mask[index - d * width]) || (y + d < height && mask[index + d * width]);
        }
        if (near) pixels.push([data[index * 4], data[index * 4 + 1], data[index * 4 + 2], data[index * 4 + 3]]);
      }
    }
    return pixels;
  }

  // The most common colour of the ring (colours a few shades apart count as one) and its share of the ring.
  function dominantColor(pixels) {
    if (!pixels.length) return { color: [255, 255, 255, 255], share: 0, kinds: 0, covered: 0 };
    const bins = new Map();
    for (const pixel of pixels) {
      const key = ((pixel[0] >> 3) << 10) | ((pixel[1] >> 3) << 5) | (pixel[2] >> 3);
      const bin = bins.get(key) || { count: 0, sum: [0, 0, 0, 0] };
      bin.count += 1;
      for (let channel = 0; channel < 4; channel += 1) bin.sum[channel] += pixel[channel];
      bins.set(key, bin);
    }
    let best = null;
    for (const bin of bins.values()) if (!best || bin.count > best.count) best = bin;
    // Neighbouring bins (a shade apart) belong to the same colour.
    const color = best.sum.map((value) => Math.round(value / best.count));
    let count = 0;
    for (const pixel of pixels) if (Math.abs(pixel[0] - color[0]) <= 10 && Math.abs(pixel[1] - color[1]) <= 10 && Math.abs(pixel[2] - color[2]) <= 10) count += 1;
    // A screen (frames, lines, a few flat colours): a few colours cover nearly all of it. A photo: many small ones.
    const main = [...bins.values()].filter((bin) => bin.count >= pixels.length * 0.02);
    const covered = main.reduce((sum, bin) => sum + bin.count, 0) / pixels.length;
    return { color, share: count / pixels.length, kinds: main.length, covered };
  }

  const toHex = (color) => `#${color.slice(0, 3).map((value) => value.toString(16).padStart(2, '0')).join('').toUpperCase()}`;

  // Whether something (a frame line, a band) enters the place on one side and leaves on the opposite side: then it
  // must go on through the place, even on a background that is nearly all one colour.
  function crossing(image, box, color) {
    const { width, height, data } = image;
    const pixel = (x, y) => data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3);
    const differs = (p) => Math.abs(p[0] - color[0]) > 24 || Math.abs(p[1] - color[1]) > 24 || Math.abs(p[2] - color[2]) > 24;
    const alike = (a, b) => Math.abs(a[0] - b[0]) <= 24 && Math.abs(a[1] - b[1]) <= 24 && Math.abs(a[2] - b[2]) <= 24;
    const left = box.x - 1; const right = box.x + box.width; const top = box.y - 1; const bottom = box.y + box.height;
    if (left >= 0 && right < width) {
      for (let y = box.y; y < box.y + box.height; y += 1) { const a = pixel(left, y); const b = pixel(right, y); if (differs(a) && differs(b) && alike(a, b)) return true; }
    }
    if (top >= 0 && bottom < height) {
      for (let x = box.x; x < box.x + box.width; x += 1) { const a = pixel(x, top); const b = pixel(x, bottom); if (differs(a) && differs(b) && alike(a, b)) return true; }
    }
    return false;
  }

  // Which way suits the place: a plain colour, rows and columns, or the smooth fill.
  function analyze(image, mask) {
    const box = boundsOfMask(mask, image.width, image.height);
    if (!box) return null;
    const ring = ringPixels(image, mask, box);
    const dominant = dominantColor(ring);
    let method = 'smooth';
    if (dominant.share >= SOLID_SHARE) method = crossing(image, box, dominant.color) ? 'lines' : 'solid';
    else if ((dominant.kinds <= 8 && dominant.covered >= 0.8) || box.width * box.height > SMOOTH_LIMIT) method = 'lines';
    return { box, method, color: dominant.color, hex: toHex(dominant.color), share: dominant.share };
  }

  function fillSolid(image, mask, color) {
    const { data } = image;
    for (let index = 0; index < mask.length; index += 1) {
      if (!mask[index]) continue;
      data.set(color, index * 4);
    }
  }

  // Each erased pixel: from the nearest known pixels on its left and right, and above and below. Where the two sides of
  // a row agree (a frame line, a band of colour) the row goes on; where they differ but the column agrees, the column
  // does; otherwise both are blended, each side by nearness. So lines and gradients that cross the place go on through it.
  const SAME = 24;
  function fillLines(image, mask, box, background = null, skip = null) {
    const { width, height, data } = image;
    const source = new Uint8ClampedArray(data);
    // How far the nearest known pixel is from each pixel of the place, going each way; 0 when the picture's edge comes
    // first. Counted in one pass along each row and column, so a place of any size takes the same time for each pixel.
    const size = box.width * box.height;
    const toLeft = new Int32Array(size);
    const toRight = new Int32Array(size);
    const toUp = new Int32Array(size);
    const toDown = new Int32Array(size);
    const count = (distances, length, across, open, index, step) => {
      for (let line = 0; line < across; line += 1) {
        let far = open ? 0 : -1;
        for (let spot = 0; spot < length; spot += 1) {
          const at = index(line, spot);
          const x = at % box.width;
          const y = (at - x) / box.width;
          if (!mask[(box.y + y) * width + box.x + x]) far = 0;
          else { if (far >= 0) far += 1; distances[at] = Math.max(0, far); }
        }
      }
    };
    count(toLeft, box.width, box.height, box.x > 0, (line, spot) => line * box.width + spot);
    count(toRight, box.width, box.height, box.x + box.width < width, (line, spot) => line * box.width + box.width - 1 - spot);
    count(toUp, box.height, box.width, box.y > 0, (line, spot) => spot * box.width + line);
    count(toDown, box.height, box.width, box.y + box.height < height, (line, spot) => (box.height - 1 - spot) * box.width + line);
    const alike = (a, b) => Math.abs(source[a] - source[b]) <= SAME && Math.abs(source[a + 1] - source[b + 1]) <= SAME && Math.abs(source[a + 2] - source[b + 2]) <= SAME;
    const row = [0, 0, 0, 0];
    const column = [0, 0, 0, 0];
    // Along one line: the two sides blended by nearness; one side alone when the other is the picture's edge.
    // Returns the line's span, or 0 when both sides are the edge; `same` tells whether the two sides agree.
    let same = false;
    const along = (value, a, da, b, db) => {
      same = Boolean(da && db) && alike(a, b);
      if (da && db) for (let c = 0; c < 4; c += 1) value[c] = (source[a + c] * db + source[b + c] * da) / (da + db);
      else if (da || db) for (let c = 0; c < 4; c += 1) value[c] = source[(da ? a : b) + c];
      return da && db ? da + db : (da || db) * 2;
    };
    // Thin things that cross the edge (`skip`) are not sources: the first pixel past them is, or none along the thing itself.
    const past = (index, distance, step, room) => {
      if (!skip || !distance) return distance;
      let d = distance;
      let at = index + step * d;
      if (!skip[at]) return d;
      const first = at;
      while ((skip[at] || mask[at]) && d < room && d < distance + 16) { d += 1; at += step; }
      // Still the same thing further on (a wire along the row): no source this way.
      return skip[at] || mask[at] || alike(at * 4, first * 4) ? 0 : d;
    };
    const away = (v) => (background ? Math.abs(v[0] - background[0]) + Math.abs(v[1] - background[1]) + Math.abs(v[2] - background[2]) : 0);
    for (let y = box.y; y < box.y + box.height; y += 1) {
      for (let x = box.x; x < box.x + box.width; x += 1) {
        const index = y * width + x;
        if (!mask[index]) continue;
        const at = (y - box.y) * box.width + (x - box.x);
        let dl = past(index, toLeft[at], -1, x);
        let dr = past(index, toRight[at], 1, width - 1 - x);
        let du = past(index, toUp[at], -width, y);
        let dd = past(index, toDown[at], width, height - 1 - y);
        // Only thin things all around: as without them.
        if (skip && !dl && !dr && !du && !dd) { dl = toLeft[at]; dr = toRight[at]; du = toUp[at]; dd = toDown[at]; }
        const rowSpan = along(row, (index - dl) * 4, dl, (index + dr) * 4, dr);
        const rowSame = same;
        const columnSpan = along(column, (index - du * width) * 4, du, (index + dd * width) * 4, dd);
        const columnSame = same;
        if (!rowSpan && !columnSpan) continue;
        let chosen = !columnSpan ? row : !rowSpan ? column : null;
        if (!chosen) {
          // Both sides agree both ways (a thin line crossing a plain panel): the way that is not the background is the line.
          if (rowSame && !columnSame) chosen = row;
          else if (columnSame && !rowSame) chosen = column;
          else if (rowSame && columnSame && Math.abs(away(row) - away(column)) > 3 * SAME) chosen = away(row) > away(column) ? row : column;
        }
        const rowWeight = 1 / rowSpan;
        const columnWeight = 1 / columnSpan;
        for (let c = 0; c < 4; c += 1) data[index * 4 + c] = Math.round(chosen ? chosen[c] : (row[c] * rowWeight + column[c] * columnWeight) / (rowWeight + columnWeight));
      }
    }
  }

  // A small heap of pixels by arrival time, for the fast-marching fill.
  class Heap {
    constructor() { this.items = []; }
    get size() { return this.items.length; }
    push(time, index) {
      const items = this.items;
      items.push([time, index]);
      let at = items.length - 1;
      while (at > 0) {
        const parent = (at - 1) >> 1;
        if (items[parent][0] <= items[at][0]) break;
        [items[parent], items[at]] = [items[at], items[parent]];
        at = parent;
      }
    }
    pop() {
      const items = this.items;
      const top = items[0];
      const last = items.pop();
      if (items.length) {
        items[0] = last;
        let at = 0;
        for (;;) {
          const left = at * 2 + 1;
          const right = left + 1;
          let smallest = at;
          if (left < items.length && items[left][0] < items[smallest][0]) smallest = left;
          if (right < items.length && items[right][0] < items[smallest][0]) smallest = right;
          if (smallest === at) break;
          [items[smallest], items[at]] = [items[at], items[smallest]];
          at = smallest;
        }
      }
      return top;
    }
  }

  // Fast marching (Telea): the place is filled from its edge inward, each pixel from the known pixels within `radius`,
  // weighted by nearness, by direction (along the way the edge moves) and by how early they were filled.
  function fillSmooth(image, mask, radius = 5, skip = null) {
    const { width, height, data } = image;
    const flags = new Uint8Array(width * height);
    const times = new Float64Array(width * height);
    const heap = new Heap();
    for (let index = 0; index < mask.length; index += 1) {
      if (mask[index]) { flags[index] = INSIDE; times[index] = 1e6; } else if (skip && skip[index]) flags[index] = SKIPPED;
    }
    // The edge: known pixels next to the place.
    for (let index = 0; index < mask.length; index += 1) {
      if (mask[index] || flags[index] === SKIPPED) continue;
      const x = index % width;
      const y = (index - x) / width;
      if ((x > 0 && mask[index - 1]) || (x < width - 1 && mask[index + 1]) || (y > 0 && mask[index - width]) || (y < height - 1 && mask[index + width])) {
        flags[index] = BAND;
        heap.push(0, index);
      }
    }
    const timeAt = (x, y) => (x < 0 || y < 0 || x >= width || y >= height || flags[y * width + x] >= INSIDE ? 1e6 : times[y * width + x]);
    const solve = (x1, y1, x2, y2) => {
      const t1 = timeAt(x1, y1);
      const t2 = timeAt(x2, y2);
      if (t1 >= 1e6 && t2 >= 1e6) return 1e6;
      if (t1 >= 1e6) return t2 + 1;
      if (t2 >= 1e6) return t1 + 1;
      const r = 2 - (t1 - t2) * (t1 - t2);
      return r > 0 ? (t1 + t2 + Math.sqrt(r)) / 2 : Math.min(t1, t2) + 1;
    };
    while (heap.size) {
      const [, index] = heap.pop();
      if (flags[index] === KNOWN) continue;
      flags[index] = KNOWN;
      const x = index % width;
      const y = (index - x) / width;
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const near = ny * width + nx;
        if (flags[near] !== INSIDE) continue;
        times[near] = Math.min(solve(nx - 1, ny, nx, ny - 1), solve(nx + 1, ny, nx, ny - 1), solve(nx - 1, ny, nx, ny + 1), solve(nx + 1, ny, nx, ny + 1));
        // The direction the edge moves here (the slope of the arrival time).
        const gradX = (timeAt(nx + 1, ny) < 1e6 && timeAt(nx - 1, ny) < 1e6) ? (timeAt(nx + 1, ny) - timeAt(nx - 1, ny)) / 2 : 0;
        const gradY = (timeAt(nx, ny + 1) < 1e6 && timeAt(nx, ny - 1) < 1e6) ? (timeAt(nx, ny + 1) - timeAt(nx, ny - 1)) / 2 : 0;
        const sum = [0, 0, 0, 0];
        let weights = 0;
        // Thin things count only when nothing else is near.
        const spare = [0, 0, 0, 0];
        let spareWeights = 0;
        for (let dy = -radius; dy <= radius; dy += 1) {
          for (let dx = -radius; dx <= radius; dx += 1) {
            const qx = nx + dx;
            const qy = ny + dy;
            if ((!dx && !dy) || qx < 0 || qy < 0 || qx >= width || qy >= height) continue;
            const q = qy * width + qx;
            if (flags[q] === INSIDE) continue;
            const length2 = dx * dx + dy * dy;
            if (length2 > radius * radius) continue;
            const length = Math.sqrt(length2);
            const direction = Math.abs((-dx * gradX - dy * gradY) / length) || 1e-6;
            const level = 1 / (1 + Math.abs(times[q] - times[near]));
            const weight = direction * (1 / length2) * level;
            if (flags[q] === SKIPPED) {
              for (let channel = 0; channel < 4; channel += 1) spare[channel] += data[q * 4 + channel] * weight;
              spareWeights += weight;
              continue;
            }
            for (let channel = 0; channel < 4; channel += 1) sum[channel] += data[q * 4 + channel] * weight;
            weights += weight;
          }
        }
        const from = weights ? sum : spare;
        const total = weights || spareWeights;
        if (total) for (let channel = 0; channel < 4; channel += 1) data[near * 4 + channel] = Math.round(from[channel] / total);
        flags[near] = BAND;
        heap.push(times[near], near);
      }
    }
  }

  // Erases the masked pixels of `image` (changed in place). method: 'auto' (the default), 'solid', 'lines' or 'smooth';
  // color: [r, g, b, a] to use instead of the detected colour (solid only). Returns what was done, or null.
  function erase(image, mask, { method = 'auto', color = null } = {}) {
    const found = analyze(image, mask);
    if (!found) return null;
    const chosen = method === 'auto' ? found.method : method;
    // Thin things that cross the edge (wires over a sky) go with what is erased. Lines go on through the place only when
    // asked for, or when something else in it is what is erased (a word in a table: its lines stay).
    const skip = chosen === 'solid' || method === 'lines' ? null : thinAround(image, mask, found.box);
    if (chosen === 'solid') fillSolid(image, mask, color || found.color);
    else if (chosen === 'lines' && skip) {
      const before = new Uint8ClampedArray(image.data);
      fillLines(image, mask, found.box, found.color, skip);
      if (holdsMore(before, image, mask, found.box, skip)) {
        image.data.set(before);
        fillLines(image, mask, found.box, found.color);
      }
    } else if (chosen === 'lines') fillLines(image, mask, found.box, found.color);
    else fillSmooth(image, mask, 5, skip);
    return { method: chosen, detected: found.method, hex: color ? toHex(color) : found.hex, box: found.box };
  }

  // ---- Thin things across the edge ----------------------------------------------------------------------------------------
  // Wires over a sky, a line of a table, strokes of letters cut by the frame: thin things that go on outside the place are
  // not its background. Filled from, they are smeared into it or carried through it. A pixel near the place is one when it
  // stands out from most of what is around it (things up to about THIN pixels thick); a busy texture is left as it is.
  const THIN = 6;
  const THIN_APART = 24;
  function thinAround(image, mask, box, reach = 6) {
    const { width, height, data } = image;
    const left = Math.max(0, box.x - reach);
    const top = Math.max(0, box.y - reach);
    const right = Math.min(width - 1, box.x + box.width - 1 + reach);
    const bottom = Math.min(height - 1, box.y + box.height - 1 + reach);
    const skip = new Uint8Array(width * height);
    const side = 2 * THIN + 1;
    const values = [new Int16Array(side * side), new Int16Array(side * side), new Int16Array(side * side)];
    let near = 0;
    let thin = 0;
    for (let y = top; y <= bottom; y += 1) {
      for (let x = left; x <= right; x += 1) {
        const index = y * width + x;
        if (mask[index]) continue;
        let close = false;
        for (let d = 1; d <= reach && !close; d += 1) {
          close = (x - d >= 0 && mask[index - d]) || (x + d < width && mask[index + d]) || (y - d >= 0 && mask[index - d * width]) || (y + d < height && mask[index + d * width]);
        }
        if (!close) continue;
        near += 1;
        let count = 0;
        for (let wy = Math.max(0, y - THIN); wy <= Math.min(height - 1, y + THIN); wy += 1) {
          for (let wx = Math.max(0, x - THIN); wx <= Math.min(width - 1, x + THIN); wx += 1) {
            const at = wy * width + wx;
            if (mask[at]) continue;
            values[0][count] = data[at * 4];
            values[1][count] = data[at * 4 + 1];
            values[2][count] = data[at * 4 + 2];
            count += 1;
          }
        }
        if (count < 9) continue;
        let apart = 0;
        for (let channel = 0; channel < 3; channel += 1) {
          const middle = values[channel].subarray(0, count).sort()[count >> 1];
          apart = Math.max(apart, Math.abs(data[index * 4 + channel] - middle));
        }
        if (apart > THIN_APART) { skip[index] = 1; thin += 1; }
      }
    }
    return thin && thin <= near * 0.35 ? skip : null;
  }

  // Whether the place holds more than the thin things that cross its edge: what was taken away (`before` against the
  // picture now) that is not reached from where they come in, going only along what is thin. A word in a table, or an icon
  // that sits on one of its lines, is more; a wire over a sky, straight or sagging, is not.
  function holdsMore(before, image, mask, box, skip) {
    const { width, height, data } = image;
    const w = box.width;
    const h = box.height;
    const gone = new Uint8Array(w * h);
    let total = 0;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const index = (box.y + y) * width + box.x + x;
        if (!mask[index]) continue;
        const i = index * 4;
        if (Math.max(Math.abs(before[i] - data[i]), Math.abs(before[i + 1] - data[i + 1]), Math.abs(before[i + 2] - data[i + 2])) > THIN_APART) {
          gone[y * w + x] = 1;
          total += 1;
        }
      }
    }
    if (!total) return false;
    // How much of the square around a pixel was taken away: a line leaves most of it, a thing on the line does not.
    const sums = new Int32Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y += 1) {
      let row = 0;
      for (let x = 0; x < w; x += 1) {
        row += gone[y * w + x];
        sums[(y + 1) * (w + 1) + x + 1] = sums[y * (w + 1) + x + 1] + row;
      }
    }
    const thin = (x, y) => {
      const x0 = Math.max(0, x - THIN); const x1 = Math.min(w, x + THIN + 1);
      const y0 = Math.max(0, y - THIN); const y1 = Math.min(h, y + THIN + 1);
      const taken = sums[y1 * (w + 1) + x1] - sums[y0 * (w + 1) + x1] - sums[y1 * (w + 1) + x0] + sums[y0 * (w + 1) + x0];
      return taken < (x1 - x0) * (y1 - y0) * 0.5;
    };
    const seen = new Uint8Array(w * h);
    const stack = [];
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        if (!gone[y * w + x] || !thin(x, y)) continue;
        let comes = false;
        for (let dy = -1; dy <= 1 && !comes; dy += 1) {
          for (let dx = -1; dx <= 1 && !comes; dx += 1) {
            const nx = box.x + x + dx;
            const ny = box.y + y + dy;
            comes = nx >= 0 && ny >= 0 && nx < width && ny < height && Boolean(skip[ny * width + nx]);
          }
        }
        if (comes) { seen[y * w + x] = 1; stack.push(y * w + x); }
      }
    }
    let reached = stack.length;
    while (stack.length) {
      const at = stack.pop();
      const x = at % w;
      const y = (at - x) / w;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const near = ny * w + nx;
          if (seen[near] || !gone[near] || !thin(nx, ny)) continue;
          seen[near] = 1;
          reached += 1;
          stack.push(near);
        }
      }
    }
    return total - reached > Math.max(8, total * 0.02);
  }

  // ---- The item under a click -------------------------------------------------------------------------------------------
  // An item is what stands out from the plain colour around it: a word, an icon, a button, a picture on a page. Square
  // frames of growing size are read around the click; the most common colour of each is a possible background, and the
  // clicked pixel must stand out from it. The smallest frame that gives a whole, separate item wins: a click on a letter
  // inside a button finds the word, a click on the button's own colour finds the button.
  const STANDS_OUT = 24;
  const FRAMES = [8, 12, 18, 27, 40, 60, 90, 135, 200, 290]; // half the side of each frame, in screen points
  const SURFACE = { width: 480, height: 200, area: 32_000 }; // the largest button or tile a click on its plain colour takes
  const apart = (data, at, color) => Math.max(Math.abs(data[at] - color[0]), Math.abs(data[at + 1] - color[1]), Math.abs(data[at + 2] - color[2]));

  // The part of a picture to look at for a click at (x, y): wide enough for any button or line, small enough to be quick.
  // `more` says on which sides the picture goes on beyond it.
  function elementWindow(x, y, width, height, density = 1) {
    const left = Math.max(0, Math.floor(x - 700 * density));
    const top = Math.max(0, Math.floor(y - 400 * density));
    const right = Math.min(width, Math.ceil(x + 700 * density));
    const bottom = Math.min(height, Math.ceil(y + 400 * density));
    return { x: left, y: top, width: right - left, height: bottom - top, more: { left: left > 0, top: top > 0, right: right < width, bottom: bottom < height } };
  }

  // The pixels of a frame one pixel wide: `box` is the frame itself (its own outer edge), read only where it is inside.
  function framePixels(image, box, step = 1) {
    const { width, height, data } = image;
    const pixels = [];
    const take = (x, y) => {
      if (x < 0 || y < 0 || x >= width || y >= height) return;
      const at = (y * width + x) * 4;
      pixels.push([data[at], data[at + 1], data[at + 2], data[at + 3]]);
    };
    const right = box.x + box.width - 1;
    const bottom = box.y + box.height - 1;
    for (let x = box.x; x <= right; x += step) { take(x, box.y); take(x, bottom); }
    for (let y = box.y + 1; y < bottom; y += step) { take(box.x, y); take(right, y); }
    return pixels;
  }
  const grown = (box, by) => ({ x: box.x - by, y: box.y - by, width: box.width + by * 2, height: box.height + by * 2 });
  const held = (box, width, height) => {
    const x = Math.max(0, box.x);
    const y = Math.max(0, box.y);
    return { x, y, width: Math.min(width, box.x + box.width) - x, height: Math.min(height, box.y + box.height) - y };
  };

  function elementAt(image, clickX, clickY, { density = 1, line = false, more = {} } = {}) {
    const { width, height, data } = image;
    const x = Math.floor(clickX);
    const y = Math.floor(clickY);
    if (!(x >= 0 && y >= 0 && x < width && y < height)) return null;
    const clicked = y * width + x;
    const seen = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);

    // Everything that touches `seed` and passes `test` (by the corners too, or only side by side): its place and how many
    // pixels it has (they are the first ones in `queue`), or null when it grows beyond `limit`.
    function touching(seed, test, corners, limit) {
      let head = 0;
      let tail = 0;
      queue[tail++] = seed;
      seen[seed] = 1;
      let left = seed % width; let right = left; let top = (seed - left) / width; let bottom = top;
      while (head < tail) {
        const index = queue[head++];
        const cx = index % width;
        const cy = (index - cx) / width;
        if (cx < left) left = cx;
        if (cx > right) right = cx;
        if (cy < top) top = cy;
        if (cy > bottom) bottom = cy;
        const spanX = right - left + 1;
        const spanY = bottom - top + 1;
        if (spanX > limit.width || spanY > limit.height || spanX * spanY > limit.area) return null;
        for (let ny = Math.max(0, cy - 1); ny <= Math.min(height - 1, cy + 1); ny += 1) {
          for (let nx = Math.max(0, cx - 1); nx <= Math.min(width - 1, cx + 1); nx += 1) {
            const next = ny * width + nx;
            if (seen[next] || (!corners && nx !== cx && ny !== cy) || !test(next)) continue;
            seen[next] = 1;
            queue[tail++] = next;
          }
        }
      }
      return { x: left, y: top, width: right - left + 1, height: bottom - top + 1, pixels: tail };
    }

    const cutOff = (box) => (more.left && box.x <= 0) || (more.top && box.y <= 0) || (more.right && box.x + box.width >= width) || (more.bottom && box.y + box.height >= height);
    const plainAround = (box, color) => {
      const pixels = framePixels(image, box);
      return pixels.length ? pixels.filter((pixel) => apart(pixel, 0, color) <= STANDS_OUT).length / pixels.length : 1;
    };

    // ---- From one piece to the whole item: the letters of a word, the parts of an icon ----
    // A piece is what touches itself. Gaps between pieces are compared with the letters themselves, not with fixed
    // distances, so small and large text, and pictures from screens of any sharpness, are read the same way. The shares
    // below were measured on thousands of gaps between letters and between words, in Hebrew, English and digits, in
    // sizes from 12 to 68 pixels: they tell the two apart in all but a few of a thousand.
    function itemFrom(seed, color, limit) {
      seen.fill(0);
      const stands = (index) => apart(data, index * 4, color) > STANDS_OUT;
      const first = touching(seed, stands, true, limit);
      if (!first) return null;
      // The strongest colour seen so far in the item: thin letters never reach it, so it is learned piece by piece.
      let most = 0;
      let clear = STANDS_OUT;
      const strong = (index) => apart(data, index * 4, color) >= clear;
      function learn(found) {
        for (let at = 0; at < found.pixels; at += 1) most = Math.max(most, apart(data, queue[at] * 4, color));
        clear = Math.max(STANDS_OUT, most * 0.45);
      }
      learn(first);

      // A piece with the place of its clear pixels, and the height of its body: the rows that hold most of it (a letter
      // with a tail or a tall stem has a body as high as its neighbours).
      function describe(found) {
        const rows = new Int32Array(found.height);
        let left = Infinity; let right = -1; let top = Infinity; let bottom = -1; let count = 0;
        for (let at = 0; at < found.pixels; at += 1) {
          if (!strong(queue[at])) continue;
          const px = queue[at] % width;
          const py = (queue[at] - px) / width;
          rows[py - found.y] += 1;
          count += 1;
          if (px < left) left = px;
          if (px > right) right = px;
          if (py < top) top = py;
          if (py > bottom) bottom = py;
        }
        return count ? measured({ box: found, rows, left, right, top, bottom, count }) : null;
      }
      function measured(part) {
        const enough = part.rows.reduce((top, value) => Math.max(top, value), 0) * 0.35;
        let from = 0;
        let to = part.rows.length - 1;
        while (part.rows[from] < enough) from += 1;
        while (part.rows[to] < enough) to -= 1;
        const h = part.bottom - part.top + 1;
        return { ...part, w: part.right - part.left + 1, h, tall: part.tall || h, bodyTop: part.box.y + from, bodyBottom: part.box.y + to, body: to - from + 1 };
      }
      function merged(a, b) {
        const boxX = Math.min(a.box.x, b.box.x);
        const boxY = Math.min(a.box.y, b.box.y);
        const box = { x: boxX, y: boxY, width: Math.max(a.box.x + a.box.width, b.box.x + b.box.width) - boxX, height: Math.max(a.box.y + a.box.height, b.box.y + b.box.height) - boxY, pixels: a.box.pixels + b.box.pixels };
        const rows = new Int32Array(box.height);
        for (const part of [a, b]) part.rows.forEach((value, at) => { rows[part.box.y - boxY + at] += value; });
        return measured({ box, rows, tall: Math.max(a.tall, b.tall), left: Math.min(a.left, b.left), right: Math.max(a.right, b.right), top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom), count: a.count + b.count });
      }
      // How much of one side of a piece is a straight line (its corners, which may be round, are left out).
      function straight(part, side) {
        const across = side === 'top' || side === 'bottom';
        const length = across ? part.w : part.h;
        const start = across ? part.left : part.top;
        const from = Math.round(start + length * 0.15);
        const to = Math.round(start + length * 0.85) - 1;
        let inked = 0;
        for (let along = from; along <= to; along += 1) {
          const found = [0, 1, 2].some((deep) => {
            const at = part[side] + (side === 'top' || side === 'left' ? deep : -deep);
            return across ? strong(at * width + along) : strong(along * width + at);
          });
          if (found) inked += 1;
        }
        return inked / Math.max(1, to - from + 1);
      }
      // A button, a field, a picture: whole as it is — the next button is another item, however near.
      function wholeByItself(part) {
        if (part.h > 64 * density || part.w > 400 * density) return true;
        if (part.h < 16 * density || part.w < 16 * density) return false;
        if (part.count >= part.w * part.h * 0.8) return true;
        return part.h >= 20 * density && part.w >= part.h * 1.8 && straight(part, 'top') >= 0.9 && straight(part, 'bottom') >= 0.9;
      }

      let item = describe(first);
      if (!item) return null;
      // The pieces at the two ends of the item, which the next ones are compared with.
      const ends = { left: item, right: item };
      const closed = new Set(wholeByItself(item) ? ['left', 'right', 'up', 'down'] : []);

      // The nearest clear pixel on one side, not seen yet, and the gap to it. Sideways the gap is measured to a part of a
      // pixel: a column that is partly coloured (the soft edge of a letter) counts for the rest of it.
      function nearest(side) {
        const across = side === 'left' || side === 'right';
        const reach = Math.ceil(across ? Math.max(item.tall * (line ? 1.5 : 0.8), 14 * density) : Math.max(item.w * 0.5, item.tall * 0.5, 5 * density));
        const from = across ? Math.max(0, Math.min(item.top, Math.round(item.bodyTop - item.body * 0.35))) : item.left;
        const to = across ? Math.min(height - 1, Math.max(item.bottom, Math.round(item.bodyBottom + item.body * 0.35))) : item.right;
        let gap = 0;
        for (let step = 1; step <= reach; step += 1) {
          const at = side === 'left' ? item.left - step : side === 'right' ? item.right + step : side === 'up' ? item.top - step : item.bottom + step;
          if (at < 0 || at >= (across ? width : height)) return null;
          let covered = 0;
          for (let other = from; other <= to; other += 1) {
            const index = across ? other * width + at : at * width + other;
            const depth = apart(data, index * 4, color);
            if (depth >= clear && !seen[index]) return { seed: index, gap };
            if (depth > covered) covered = depth;
          }
          gap += 1 - Math.min(1, covered / most);
        }
        return null;
      }

      const alike = (one, other, share) => Math.abs(one - other) <= Math.max(1, Math.max(one, other) * share);
      function besideBelongs(part, side, gap) {
        const end = ends[side];
        // Equal dots or squares in a row (the "more" icon, a grid icon).
        const size = Math.max(part.w, part.h);
        if (size <= 9 * density && alike(part.w, end.w, 0.15) && alike(part.h, end.h, 0.15) && alike(part.w, part.h, 0.15) && alike(part.top, end.top, 0)) {
          const full = (one) => one.count >= one.w * one.h * 0.7;
          if (size <= 5 * density && full(part) && full(end) && gap <= size * 1.3) return 'row';
          if (gap <= size * 0.8 && [part, end].every((one) => full(one) || ['top', 'bottom', 'left', 'right'].every((edge) => straight(one, edge) >= 0.95))) return 'row';
        }
        if (line) return gap <= Math.max(item.tall, part.h) * 1.15;
        const high = Math.max(end.h, part.h);
        const low = end.h <= part.h ? end : part;
        // A dot, a comma, a dash, a quotation mark, a small letter: the space is that of the letter next to it.
        const minor = (one, size) => (one.h <= size * 0.6 && one.w <= size * 0.45) || one.h <= size * 0.4;
        const shared = Math.min(end.bottom, part.bottom) - Math.max(end.top, part.top) + 1;
        // Not so for small letters in the middle of a much larger shape: that is a caption beside an icon.
        const middle = (one) => (one.top + one.bottom) / 2;
        const caption = low.h >= high * 0.3 && low.h <= high * 0.62 && low.w >= high * 0.25 && Math.abs(middle(low) - middle(end === low ? part : end)) <= high * 0.14;
        if (caption) return gap <= low.h * 0.36;
        // In a word its body counts, not the one letter with a tall stem or a long tail.
        const letter = item.letters ? Math.min(high, item.body * 1.2) : high;
        if (minor(low, high) || shared < low.h * 0.5) return gap <= Math.max(letter, low.h) * 0.36;
        if (minor(end, item.tall) && minor(part, item.tall)) return gap <= item.tall * 0.36;
        // Digits (and other narrow letters of one height) stand a little further apart, mainly around 1.
        const narrow = (one) => one.w <= one.h * 0.8;
        if (narrow(end) && narrow(part) && alike(end.top, part.top, 0) && alike(end.bottom, part.bottom, 0)) return gap <= high * 0.34;
        // Other letters: by the height they share (a letter with a tail is no larger than its neighbours).
        return gap <= shared * 0.36;
      }
      function aboveBelongs(part, gap) {
        if (wholeByItself(part) || Math.min(item.right, part.right) < Math.max(item.left, part.left)) return false;
        // Parts of one letter, or of one word, that lie within each other's height (the leg of a he or of a kuf).
        if (part.top <= item.bottom && part.bottom >= item.top && part.h <= item.tall * 3) return true;
        // A dot or a mark over or under letters.
        if (part.w <= item.tall * 0.45 && part.h <= item.tall * 0.45 && gap <= item.tall * 0.35) return true;
        // The line under a word.
        if (part.h <= Math.max(2 * density, item.body * 0.18) && part.w >= item.w * 0.7 && part.left >= item.left - item.body * 0.4 && part.right <= item.right + item.body * 0.4 && gap <= item.body * 0.45) return true;
        // The rest are parts of an icon — and never two lines of text: what was put together from letters side by side is
        // text (but for a row of equal dots or squares).
        const w = Math.max(item.right, part.right) - Math.min(item.left, part.left) + 1;
        const h = Math.max(item.bottom, part.bottom) - Math.min(item.top, part.top) + 1;
        if (item.letters || Math.max(w, h) > 44 * density) return false;
        if (item.row) return alike(part.h, item.h, 0.15) && alike(part.w, part.h, 0.15) && gap <= part.h * 1.3;
        const flat = (one) => one.h <= one.w * 0.45;
        const centred = Math.abs((item.left + item.right) - (part.left + part.right)) <= w * 0.16;
        if (flat(part) && (flat(item) || item.bars) && centred && gap <= Math.min(Math.max(part.w, item.w) * 0.3, 5 * density)) return 'bars';
        return item.w <= item.h * 1.6 && gap <= Math.max(1.6 * density, Math.max(item.h, part.h) * 0.18) && gap <= Math.min(item.tall * 0.5, 4 * density);
      }

      // Up and down first: parts of one letter come before the next letter.
      for (let turn = 0; turn < 400 && closed.size < 4; turn += 1) {
        let grew = false;
        for (const side of ['up', 'down', 'left', 'right']) {
          if (closed.has(side)) continue;
          const next = nearest(side);
          if (!next) continue;
          const found = touching(next.seed, stands, true, { width: limit.width, height: Math.min(limit.height, 90 * density), area: limit.area });
          if (found && found.height <= item.tall * 2) learn(found);
          const part = found && describe(found);
          const across = side === 'left' || side === 'right';
          const row = item.row || !item.letters;
          const belongs = part && (across ? !wholeByItself(part) && besideBelongs(part, side, next.gap) : aboveBelongs(part, next.gap));
          if (!belongs) { closed.add(side); continue; }
          const { letters } = item;
          item = merged(item, part);
          item.row = row && across && belongs === 'row';
          item.bars = belongs === 'bars';
          item.letters = letters || (across && belongs !== 'row');
          if (item.box.width > limit.width || item.box.height > limit.height || item.box.width * item.box.height > limit.area) return null;
          if (across) ends[side] = part;
          else if (part.w > item.w * 0.5) { ends.left = item; ends.right = item; closed.delete('left'); closed.delete('right'); }
          grew = true;
        }
        if (!grew) break;
      }
      const found = item.box;
      if (found.pixels < 2 || cutOff(found)) return null;
      return plainAround(grown(found, 2), color) >= 0.6 ? found : null;
    }

    // A little room around the item, for its soft edge. A shadow goes with it: the box grows until the frame around it is
    // one even colour that no longer gets lighter — unless another item comes first.
    function finished(found, color) {
      const pad = Math.max(2, Math.round(2 * density));
      const look = (step) => {
        const pixels = framePixels(image, grown(found, step + 1));
        const main = dominantColor(pixels).color;
        const share = (test) => pixels.filter(test).length / Math.max(1, pixels.length);
        return { color: main, even: share((pixel) => apart(pixel, 0, main) <= 4), ink: share((pixel) => apart(pixel, 0, color) > STANDS_OUT) };
      };
      let room = pad;
      let background = color;
      for (let step = pad; step <= 16 * density; step += 1) {
        const here = look(step);
        if (here.ink > 0.02) break;
        if (here.even < 0.97) continue;
        const beyond = look(step + Math.round(4 * density));
        if (beyond.even >= 0.9 && apart(beyond.color, 0, here.color) > 2) continue;
        room = step;
        background = here.color;
        break;
      }
      return { ...held(grown(found, room), width, height), color: background, hex: toHex(background) };
    }

    const own = [data[clicked * 4], data[clicked * 4 + 1], data[clicked * 4 + 2], 255];
    const large = { width: width * 0.9, height: height * 0.9, area: width * height * 0.5 };
    const small = { width: SURFACE.width * density, height: SURFACE.height * density, area: SURFACE.area * density * density };
    const frames = [];
    for (const points of FRAMES) {
      const half = Math.round(points * density);
      const pixels = framePixels(image, { x: x - half, y: y - half, width: half * 2 + 1, height: half * 2 + 1 }, Math.max(1, Math.floor(half / 40)));
      if (pixels.length < 12) continue;
      const others = pixels.filter((pixel) => apart(pixel, 0, own) > STANDS_OUT);
      // Mostly the clicked colour itself: at this size the click is on a plain surface.
      frames.push({ points, others, plain: others.length < pixels.length * 0.4 });
    }
    // Only what is close around the click tells: a white letter on a blue button stands on blue, though further out the
    // page is white again.
    const onSurface = frames.some(({ points, plain }) => plain && points <= 12);
    function standingOut(limit, from = 0) {
      const tried = [];
      for (const { points, others, plain } of frames) {
        if (plain || points < from) continue;
        const { color, share } = dominantColor(others);
        if (share < 0.5 || tried.some((known) => apart(known, 0, color) <= 10)) continue;
        tried.push(color);
        const found = itemFrom(clicked, color, limit);
        if (found && !panel(found)) return finished(found, color);
      }
      return null;
    }
    // A large thing that is mostly one plain colour is a window, a panel or a page, not an item (a click near its side or
    // on its outline would find it). A large picture has many colours.
    function panel(found) {
      if (found.width <= small.width && found.height <= small.height && found.width * found.height <= small.area) return false;
      const looks = [];
      for (let row = 1; row < 24; row += 1) {
        for (let spot = 1; spot < 24; spot += 1) {
          const at = ((found.y + Math.floor(found.height * row / 24)) * width + found.x + Math.floor(found.width * spot / 24)) * 4;
          looks.push([data[at], data[at + 1], data[at + 2], data[at + 3]]);
        }
      }
      return dominantColor(looks).share >= 0.45;
    }
    // On the item itself: a letter, a line of an icon, a picture.
    // First one the size of a button or smaller; something larger only by the colour further out, the page it lies on (the
    // colour of the letters nearby would make the whole page the item, and take long to find that out).
    const item = onSurface ? null : standingOut(small) || standingOut(large, 60);
    if (item) return item;

    // On a plain surface: it is an item only when it is the size of a button or a tile (a click on an empty part of a
    // page, a window or a large panel takes nothing). An icon-sized one is taken whole; on a larger one, what is right
    // beside the click comes first — so a click between the letters of a button's label finds the label all the same.
    const surface = onSurface ? standingOut(small) : null;
    if (surface && surface.width <= 48 * density && surface.height <= 48 * density) return surface;
    const reach = Math.max(3, Math.round(4 * density));
    let seed = -1;
    let nearest = Infinity;
    for (let ny = Math.max(0, y - reach); ny <= Math.min(height - 1, y + reach); ny += 1) {
      for (let nx = Math.max(0, x - reach); nx <= Math.min(width - 1, x + reach); nx += 1) {
        const distance = (nx - x) * (nx - x) + (ny - y) * (ny - y);
        if (distance < nearest && apart(data, (ny * width + nx) * 4, own) > STANDS_OUT) { nearest = distance; seed = ny * width + nx; }
      }
    }
    const beside = seed >= 0 && itemFrom(seed, own, small);
    if (beside) return finished(beside, own);
    if (surface) return surface;

    // Inside an outline on a surface of the same colour (an empty button, a field, a tick box, a white button with a
    // shadow): the plain part under the click is closed on all sides, and the item is that part with what closes it.
    seen.fill(0);
    const closed = touching(clicked, (index) => apart(data, index * 4, own) <= 3, false, small);
    if (!closed || cutOff(closed) || closed.width < 5 || closed.height < 5) return null;
    // Lines that can hardly be seen (a faint grid behind everything) close nothing.
    const outline = framePixels(image, grown(closed, 1)).map((pixel) => apart(pixel, 0, own)).sort((a, b) => a - b);
    if (!(outline[outline.length >> 1] >= 9)) return null;
    for (let step = 1; step <= 16 * density; step += 1) {
      const { color, share } = dominantColor(framePixels(image, grown(closed, step + 1)));
      if (share >= 0.97) return { ...held(grown(closed, step), width, height), color, hex: toHex(color) };
    }
    return null;
  }

  const METHOD_NAMES = Object.freeze({ solid: 'צבע הרקע', lines: 'המשך קווי הטבלה והמסגרת', smooth: 'השלמה רכה מהסביבה' });
  // The ways to fill, as the user chooses them (in the editor and on the frozen screen). "ai" is done by ai-erase.js.
  const METHODS = Object.freeze([
    { id: 'auto', label: 'אוטומטי' },
    { id: 'solid', label: 'צבע הרקע' },
    { id: 'lines', label: 'המשך קווי טבלה' },
    { id: 'smooth', label: 'השלמה רכה (תמונות, שמים)' },
    { id: 'ai', label: 'בינה מלאכותית' }
  ]);
  // The three ways to point at what should go.
  const MODES = Object.freeze([
    { id: 'rect', label: 'מלבן', title: 'גוררים מלבן סביב מה שרוצים להעלים' },
    { id: 'brush', label: 'מברשת', title: 'מעבירים את המברשת על מה שרוצים להעלים, גם בצורה לא ישרה' },
    { id: 'tap', label: 'פריט', title: 'לוחצים על מילה, סמל או כפתור – והוא נעלם (עם שיפט: כל השורה)' }
  ]);

  return { METHODS, METHOD_NAMES, MODES, analyze, boundsOfMask, dominantColor, elementAt, elementWindow, erase, growMask, rectMask, strokeMask, strokeOf, toHex };
});
