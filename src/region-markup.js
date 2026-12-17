// Quick marks drawn right on the frozen screen (arrow, double arrow, line, box, ellipse, highlighter, pen, text, blur,
// numbered step). Shapes are kept in
// screen points of this screen; the same drawing code paints the live preview and the saved image, so what you
// see is exactly what is saved.
(() => {
  const COLORS = Object.freeze(['#f13c50', '#ffc929', '#2f80ed', '#27ae60', '#111111']);
  const LINE = 4;
  // Marks that are one straight line between two points (their handles are the two ends).
  const LINE_TYPES = new Set(['arrow', 'darrow', 'line']);
  // Marks whose line thickness can be chosen.
  const STROKED = new Set(['arrow', 'darrow', 'line', 'rect', 'ellipse', 'pen', 'smartpen']);
  const BLUR_BLOCK = 10; // pixels per blur block in the saved image

  const boundsOf = (shape) => {
    if (shape.type === 'pen') {
      const xs = shape.points.map((point) => point.x);
      const ys = shape.points.map((point) => point.y);
      return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    }
    return { x: Math.min(shape.from.x, shape.to.x), y: Math.min(shape.from.y, shape.to.y), width: Math.abs(shape.to.x - shape.from.x), height: Math.abs(shape.to.y - shape.from.y) };
  };

  // ---- Smart erase on the frozen screen ------------------------------------------------------------------------------
  // What is in an erased place goes, and the place is filled from the background around it (smart-erase.js). A place is a
  // box (from, to), or a brush stroke kept in its own measure (stroke: see strokeOf in smart-erase.js) whose place is that
  // box, so it can be moved and stretched the same way. method: how to fill ('auto' when missing).
  // The filled piece is worked out once for each state and kept; a place still being dragged shows only its outline.
  const PLAIN = new Set(['solid', 'lines', 'smooth']); // the ways smart-erase.js knows; 'ai' is done by ai-erase.js
  const PAD = 16; // picture pixels around the place that the plain ways read
  const PINK = '#ff2d7a';
  const KEPT = { pieces: 24, pixels: 40_000_000 }; // how much is kept of pieces no longer on the screen
  const erased = new Map(); // what a piece was made from → { id, piece, ... }
  let born = 0; // changes when everything is forgotten, so late work of an earlier capture is dropped
  let pass = 0; // counts the times the marks were drawn, to know which pieces are on the screen now
  let ids = 0;
  let strokes = 0;
  // A stroke never changes (only its box does): a short number stands for it. Copies of a stroke have the same number.
  const strokeIds = new WeakMap();
  const strokesSeen = new Map();
  function strokeId(stroke) {
    if (!stroke) return 0;
    if (!strokeIds.has(stroke)) {
      const text = JSON.stringify(stroke);
      if (!strokesSeen.has(text)) strokesSeen.set(text, ++strokes);
      strokeIds.set(stroke, strokesSeen.get(text));
    }
    return strokeIds.get(stroke);
  }
  const touching = (a, b, room) => a.x < b.x + b.width + room && b.x < a.x + a.width + room && a.y < b.y + b.height + room && b.y < a.y + a.height + room;

  // The erased place as a mask, in the pixels of a part of the picture whose corner is (left, top).
  function eraseMask(shape, scale, { left, top, width, height }, grow) {
    const eraser = window.AurumSmartErase;
    const rect = boundsOf(shape);
    const box = { x: rect.x * scale - left, y: rect.y * scale - top, width: rect.width * scale, height: rect.height * scale };
    const mask = shape.stroke ? eraser.strokeMask(width, height, shape.stroke, box) : eraser.rectMask(width, height, box);
    return eraser.growMask(mask, width, height, grow);
  }
  // The part of the picture around a place, `room` picture pixels on each side.
  function partAround(frozen, rect, scale, room) {
    const left = Math.max(0, Math.floor(rect.x * scale) - room);
    const top = Math.max(0, Math.floor(rect.y * scale) - room);
    return { left, top, width: Math.min(frozen.width, Math.ceil((rect.x + rect.width) * scale) + room) - left, height: Math.min(frozen.height, Math.ceil((rect.y + rect.height) * scale) + room) - top };
  }
  // That part as a canvas of its own, with what was erased earlier already gone from it.
  function pictureWith(frozen, layers, { left, top, width, height }) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(frozen, left, top, width, height, 0, 0, width, height);
    for (const piece of layers) context.drawImage(piece.canvas, piece.x - left, piece.y - top);
    return { canvas, context };
  }

  function erasePiece(frozen, shape, scale, layers) {
    const part = partAround(frozen, boundsOf(shape), scale, PAD);
    if (part.width < 3 || part.height < 3) return null;
    const { canvas, context } = pictureWith(frozen, layers, part);
    const image = context.getImageData(0, 0, part.width, part.height);
    const mask = eraseMask(shape, scale, part, 2);
    const wanted = shape.method || 'auto';
    const result = window.AurumSmartErase.erase(image, mask, { method: PLAIN.has(wanted) ? wanted : 'auto' });
    if (!result) return null;
    for (let index = 0; index < mask.length; index += 1) if (!mask[index]) image.data[index * 4 + 3] = 0;
    context.putImageData(image, 0, 0);
    const piece = { canvas, x: part.left, y: part.top, method: result.method, used: pass, improve: null };
    // Asked for, or a busy background (a photo, a texture) left to the program: when the model is here, it does better
    // than the plain ways.
    if (window.AurumAiErase && (wanted === 'ai' || (wanted === 'auto' && result.method === 'smooth'))) {
      piece.improve = () => improveWithAi(piece, frozen, shape, scale, layers);
      piece.improve();
    }
    return piece;
  }

  // The model needs more of the picture around the place than the plain ways do. The plain result shows at once;
  // the better one replaces it when ready, and saving waits for it (see settled).
  const pending = new Set();
  function improveWithAi(piece, frozen, shape, scale, layers) {
    const mine = born;
    const place = { ...shape };
    piece.waiting = false;
    const job = (async () => {
      const state = await window.AurumAiErase.status().catch(() => null);
      if (!state?.ready || mine !== born) return;
      // The model takes a while and holds the screen: a place that is still being moved about waits until it rests (it
      // is taken up again when it is drawn here again).
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (mine !== born) return;
      if (piece.used !== pass) { piece.waiting = true; return; }
      const rect = boundsOf(place);
      const margin = Math.round(Math.min(400, Math.max(48, Math.max(rect.width, rect.height) * scale)));
      const part = partAround(frozen, rect, scale, margin);
      const image = pictureWith(frozen, layers, part).context.getImageData(0, 0, part.width, part.height);
      const mask = eraseMask(place, scale, part, 3);
      await window.AurumAiErase.inpaint(image, mask);
      if (mine !== born) return;
      // Back into the piece: only the erased place, at the piece's own position.
      const pieceContext = piece.canvas.getContext('2d', { willReadFrequently: true });
      const target = pieceContext.getImageData(0, 0, piece.canvas.width, piece.canvas.height);
      const dx = part.left - piece.x;
      const dy = part.top - piece.y;
      for (let y = 0; y < piece.canvas.height; y += 1) {
        for (let x = 0; x < piece.canvas.width; x += 1) {
          const at = (y * piece.canvas.width + x) * 4;
          if (!target.data[at + 3]) continue;
          const sx = x - dx;
          const sy = y - dy;
          if (sx < 0 || sy < 0 || sx >= part.width || sy >= part.height || !mask[sy * part.width + sx]) continue;
          const from = (sy * part.width + sx) * 4;
          target.data[at] = image.data[from];
          target.data[at + 1] = image.data[from + 1];
          target.data[at + 2] = image.data[from + 2];
        }
      }
      pieceContext.putImageData(target, 0, 0);
      piece.method = 'ai';
      document.documentElement.dataset.lastErase = 'ai';
      window.dispatchEvent(new Event('aurum-erase-improved'));
    })().catch(() => {}).finally(() => pending.delete(job));
    pending.add(job);
  }

  // The filled pieces of erased places, in the order they were made: each one sees the earlier ones as background, so it
  // is worked out again when one under it changes (or when the model has improved it).
  function piecesOf(places, frozen, scale) {
    const ready = [];
    let added = false;
    for (const shape of places) {
      const rect = boundsOf(shape);
      if (rect.width < 2 || rect.height < 2) continue;
      const under = ready.filter((other) => touching(other.rect, rect, (PAD + 3) / scale));
      const key = [rect.x, rect.y, rect.width, rect.height, scale].map((value) => Math.round(value * 10)).concat(shape.method || 'auto', strokeId(shape.stroke), ...under.map((other) => `${other.id}:${other.piece?.method || ''}`)).join(',');
      let entry = erased.get(key);
      if (!entry) {
        entry = { id: ++ids, rect, piece: erasePiece(frozen, shape, scale, ready.filter((other) => other.piece).map((other) => other.piece)) };
        added = true;
      }
      // The latest used are the last in the list, so the oldest go first (see below).
      erased.delete(key);
      erased.set(key, entry);
      entry.shape = shape;
      entry.used = pass;
      if (entry.piece) {
        entry.piece.used = pass;
        if (entry.piece.waiting) entry.piece.improve();
      }
      ready.push(entry);
    }
    if (added) {
      const size = (entry) => (entry.piece ? entry.piece.canvas.width * entry.piece.canvas.height : 0);
      let pixels = [...erased.values()].reduce((sum, entry) => sum + size(entry), 0);
      for (const [key, entry] of erased) {
        if ((erased.size <= KEPT.pieces && pixels <= KEPT.pixels) || entry.used >= pass - 1) break;
        erased.delete(key);
        pixels -= size(entry);
      }
    }
    return ready;
  }
  // A new capture: nothing of the earlier picture is kept.
  function forgetErased() {
    born += 1;
    erased.clear();
    strokesSeen.clear();
    pending.clear();
  }

  // Waits for erasing still being worked on (at most a while; the plain result is kept if it takes longer). With the
  // marks given, also for what has to be worked out again because a place under it has just improved.
  async function settled(shapes = null, options = {}) {
    const end = performance.now() + 20_000;
    for (;;) {
      if (shapes && window.AurumSmartErase) piecesOf(shapes.filter((shape) => shape.type === 'erase'), options.frozen, options.scale);
      const left = end - performance.now();
      if (!pending.size || left <= 0) return;
      await Promise.race([Promise.all([...pending]), new Promise((resolve) => setTimeout(resolve, left))]);
    }
  }

  // The frozen picture itself, with what was erased gone: the pixels of one part of it.
  function pictureData(region, places, { frozen, scale }) {
    const part = { left: region.x, top: region.y, width: region.width, height: region.height };
    const box = { x: region.x / scale, y: region.y / scale, width: region.width / scale, height: region.height / scale };
    const layers = piecesOf(places, frozen, scale).filter((entry) => entry.piece && touching(entry.rect, box, PAD / scale)).map((entry) => entry.piece);
    const context = layers.length ? pictureWith(frozen, layers, part).context : null;
    return context ? context.getImageData(0, 0, part.width, part.height) : frozen.getContext('2d', { willReadFrequently: true }).getImageData(part.left, part.top, part.width, part.height);
  }

  // A brush stroke as one see-through line (or a dot).
  function drawBrush(context, points, brush) {
    context.strokeStyle = 'rgba(255,45,122,0.38)';
    context.fillStyle = context.strokeStyle;
    context.lineWidth = brush;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.beginPath();
    if (points.length === 1) { context.arc(points[0].x, points[0].y, brush / 2, 0, Math.PI * 2); context.fill(); return; }
    points.forEach((point, index) => (index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y)));
    context.stroke();
  }
  // A place while it is drawn or changed: what will go, over the picture as it is.
  function drawErasing(context, shape) {
    context.save();
    if (shape.brushing) drawBrush(context, shape.points, shape.brush);
    else {
      const rect = boundsOf(shape);
      if (shape.stroke) {
        context.save();
        context.translate(rect.x, rect.y);
        context.scale(rect.width / shape.stroke.width, rect.height / shape.stroke.height);
        drawBrush(context, shape.stroke.points, shape.stroke.brush);
        context.restore();
      } else {
        context.fillStyle = 'rgba(255,45,122,0.14)';
        context.fillRect(rect.x, rect.y, rect.width, rect.height);
      }
      context.strokeStyle = PINK;
      context.lineWidth = 2;
      context.setLineDash([6, 4]);
      context.strokeRect(rect.x, rect.y, rect.width, rect.height);
    }
    context.restore();
  }
  function drawErase(context, shape, frozen, scale, live, ready) {
    if (shape.brushing) return drawErasing(context, shape);
    const rect = boundsOf(shape);
    if (rect.width < 2 || rect.height < 2) return;
    if (live || !window.AurumSmartErase) return drawErasing(context, shape);
    const piece = (ready || piecesOf([shape], frozen, scale)).find((entry) => entry.shape === shape)?.piece;
    if (piece) context.drawImage(piece.canvas, piece.x / scale, piece.y / scale, piece.canvas.width / scale, piece.canvas.height / scale);
    if (piece && !pending.size) document.documentElement.dataset.lastErase = piece.method;
  }
  // Erasing changes the picture, not the marks drawn on it: erased places are drawn first.
  const inOrder = (shapes) => [...shapes.filter((shape) => shape.type === 'erase'), ...shapes.filter((shape) => shape.type !== 'erase')];
  // All the marks, each over what it should see: an erased place (and a blur) over what was erased before it. The mark
  // being changed right now is not background for the others.
  function drawShapes(context, shapes, { frozen, scale, changing = null }) {
    pass += 1;
    const places = shapes.filter((shape) => shape.type === 'erase' && shape !== changing);
    const ready = places.length && window.AurumSmartErase ? piecesOf(places, frozen, scale) : [];
    for (const shape of inOrder(shapes)) drawShape(context, shape, { frozen, scale, live: shape === changing, ready });
  }

  // Blur = coarse pixel blocks taken from the untouched frozen image (cannot be undone by sharpening), less what was
  // erased from it.
  function drawBlur(context, shape, frozen, scale, ready) {
    const rect = boundsOf(shape);
    if (rect.width < 2 || rect.height < 2) return;
    const source = { x: Math.round(rect.x * scale), y: Math.round(rect.y * scale), width: Math.max(1, Math.round(rect.width * scale)), height: Math.max(1, Math.round(rect.height * scale)) };
    const layers = (ready || []).filter((entry) => entry.piece && touching(entry.rect, rect, 3 / scale)).map((entry) => entry.piece);
    const from = layers.length ? pictureWith(frozen, layers, { left: source.x, top: source.y, width: source.width, height: source.height }).canvas : null;
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(source.width / BLUR_BLOCK));
    small.height = Math.max(1, Math.round(source.height / BLUR_BLOCK));
    const smallContext = small.getContext('2d');
    smallContext.imageSmoothingEnabled = true;
    if (from) smallContext.drawImage(from, 0, 0, source.width, source.height, 0, 0, small.width, small.height);
    else smallContext.drawImage(frozen, source.x, source.y, source.width, source.height, 0, 0, small.width, small.height);
    context.save();
    context.imageSmoothingEnabled = false;
    context.drawImage(small, 0, 0, small.width, small.height, rect.x, rect.y, rect.width, rect.height);
    context.restore();
  }

  // The line thickness of a mark; marks drawn before thickness could be chosen are of the usual one.
  const widthOf = (shape) => (Number(shape.width) > 0 ? Number(shape.width) : LINE);

  // A straight line with a head at its end (heads: 1), at both ends (2) or none (0).
  function drawArrow(context, from, to, color, width = LINE, heads = 1) {
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const head = Math.min(18, Math.max(10, length * (heads === 2 ? 0.25 : 0.35))) * Math.max(1, width / LINE) ** 0.6;
    const back = heads ? head * 0.6 : 0;
    context.save();
    context.strokeStyle = color;
    context.fillStyle = color;
    context.lineWidth = width;
    context.lineCap = 'round';
    context.shadowColor = '#0006';
    context.shadowBlur = 3;
    context.beginPath();
    context.moveTo(from.x + (heads === 2 ? Math.cos(angle) * back : 0), from.y + (heads === 2 ? Math.sin(angle) * back : 0));
    context.lineTo(to.x - Math.cos(angle) * back, to.y - Math.sin(angle) * back);
    context.stroke();
    const tip = (point, toward) => {
      context.beginPath();
      context.moveTo(point.x, point.y);
      context.lineTo(point.x - head * Math.cos(toward - Math.PI / 7), point.y - head * Math.sin(toward - Math.PI / 7));
      context.lineTo(point.x - head * Math.cos(toward + Math.PI / 7), point.y - head * Math.sin(toward + Math.PI / 7));
      context.closePath();
      context.fill();
    };
    if (heads >= 1) tip(to, angle);
    if (heads === 2) tip(from, angle + Math.PI);
    context.restore();
  }

  // A text mark's own font; marks without one are bold in the usual font.
  function textFont(shape) {
    return `${shape.bold === false ? 400 : 700} 20px "${shape.font || 'Segoe UI'}", "Segoe UI", Arial, sans-serif`;
  }

  // ready: the filled pieces of all the erased places, when they are drawn together (see drawShapes).
  function drawShape(context, shape, { frozen, scale, live = false, ready = null }) {
    if (shape.type === 'blur') return drawBlur(context, shape, frozen, scale, ready);
    if (shape.type === 'erase') return drawErase(context, shape, frozen, scale, live, ready);
    context.save();
    if (shape.type === 'arrow') drawArrow(context, shape.from, shape.to, shape.color, widthOf(shape), 1);
    else if (shape.type === 'darrow') drawArrow(context, shape.from, shape.to, shape.color, widthOf(shape), 2);
    else if (shape.type === 'line') drawArrow(context, shape.from, shape.to, shape.color, widthOf(shape), 0);
    else if (shape.type === 'ellipse') {
      const rect = boundsOf(shape);
      context.strokeStyle = shape.color;
      context.lineWidth = widthOf(shape);
      context.shadowColor = '#0005';
      context.shadowBlur = 3;
      context.beginPath();
      context.ellipse(rect.x + rect.width / 2, rect.y + rect.height / 2, rect.width / 2, rect.height / 2, 0, 0, Math.PI * 2);
      context.stroke();
    } else if (shape.type === 'highlight') {
      // A see-through band of colour: what is under it stays readable.
      const rect = boundsOf(shape);
      context.globalAlpha = 0.38;
      context.fillStyle = shape.color;
      context.fillRect(rect.x, rect.y, rect.width, rect.height);
    } else if (shape.type === 'rect') {
      const rect = boundsOf(shape);
      context.strokeStyle = shape.color;
      context.lineWidth = widthOf(shape);
      context.lineJoin = 'round';
      context.shadowColor = '#0005';
      context.shadowBlur = 3;
      context.strokeRect(rect.x, rect.y, rect.width, rect.height);
    } else if (shape.type === 'pen') {
      context.strokeStyle = shape.color;
      context.lineWidth = widthOf(shape);
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.beginPath();
      shape.points.forEach((point, index) => (index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y)));
      context.stroke();
    } else if (shape.type === 'text') {
      context.font = textFont(shape);
      context.direction = 'rtl';
      context.textAlign = 'start';
      context.textBaseline = 'top';
      context.lineJoin = 'round';
      context.lineWidth = 4;
      context.strokeStyle = shape.color === '#111111' ? '#ffffff' : '#000000aa';
      context.fillStyle = shape.color;
      shape.text.split('\n').forEach((line, index) => {
        context.strokeText(line, shape.from.x, shape.from.y + index * 26);
        context.fillText(line, shape.from.x, shape.from.y + index * 26);
      });
    } else if (shape.type === 'number') {
      context.fillStyle = shape.color;
      context.shadowColor = '#0006';
      context.shadowBlur = 4;
      context.beginPath();
      context.arc(shape.from.x, shape.from.y, 15, 0, Math.PI * 2);
      context.fill();
      context.shadowBlur = 0;
      context.fillStyle = shape.color === '#ffc929' ? '#111111' : '#ffffff';
      context.font = '700 16px "Segoe UI", Arial, sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText(String(shape.number), shape.from.x, shape.from.y + 1);
    }
    context.restore();
  }

  // The size of a text mark, so a click can find it later.
  const measuring = document.createElement('canvas').getContext('2d');
  function textSize(shape) {
    measuring.font = textFont(shape);
    const lines = shape.text.split('\n');
    return { width: Math.ceil(Math.max(...lines.map((line) => measuring.measureText(line).width))), height: lines.length * 26 };
  }

  // A drawn shape too small to mean anything (a stray click) is dropped.
  function isMeaningful(shape) {
    if (shape.type === 'text') return Boolean(shape.text.trim());
    if (shape.type === 'number') return true;
    if (shape.type === 'pen') return shape.points.length > 1;
    const rect = boundsOf(shape);
    return LINE_TYPES.has(shape.type) ? Math.hypot(rect.width, rect.height) >= 8 : rect.width >= 4 && rect.height >= 4;
  }

  // The finished picture: the selected pixels of the frozen screen plus every mark, as PNG bytes.
  async function renderSelection({ frozen, scale, rect, pixels, shapes }) {
    const canvas = document.createElement('canvas');
    canvas.width = pixels.width;
    canvas.height = pixels.height;
    const context = canvas.getContext('2d');
    context.drawImage(frozen, pixels.x, pixels.y, pixels.width, pixels.height, 0, 0, pixels.width, pixels.height);
    context.setTransform(scale, 0, 0, scale, -pixels.x, -pixels.y);
    context.save();
    context.beginPath();
    context.rect(rect.x, rect.y, rect.width, rect.height);
    context.clip();
    drawShapes(context, shapes, { frozen, scale });
    context.restore();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    return new Uint8Array(await blob.arrayBuffer());
  }

  // Marks the editor can rebuild as its own items (moved, resized, recoloured later). Blur and erase change the
  // picture itself and stay part of it.
  const EDITABLE = new Set(['arrow', 'darrow', 'line', 'rect', 'ellipse', 'highlight', 'pen', 'text', 'number']);
  // The editable marks in the saved picture's pixels (scale: picture pixels per screen point).
  function editableMarks(shapes, scale, pixels) {
    const at = (point) => ({ x: point.x * scale - pixels.x, y: point.y * scale - pixels.y });
    return shapes.filter((shape) => EDITABLE.has(shape.type) && isMeaningful(shape)).map((shape) => {
      const mark = { type: shape.type, color: shape.color, width: widthOf(shape) * scale, scale };
      if (shape.type === 'pen') mark.points = shape.points.map(at);
      else {
        mark.from = at(shape.from);
        if (shape.to) mark.to = at(shape.to);
      }
      if (shape.type === 'text') Object.assign(mark, { text: shape.text, font: shape.font || 'Segoe UI', bold: shape.bold !== false, textWidth: textSize(shape).width * scale });
      if (shape.type === 'number') mark.number = shape.number;
      return mark;
    });
  }

  window.AurumMarkup = { COLORS, EDITABLE, LINE_TYPES, STROKED, boundsOf, drawShape, drawShapes, editableMarks, forgetErased, inOrder, isMeaningful, pictureData, renderSelection, settled, textSize };
})();
