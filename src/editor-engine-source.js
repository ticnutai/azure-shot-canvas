import {
  ActiveSelection, Canvas, Circle, Ellipse, FabricImage, Group, IText, Line,
  Path, PencilBrush, Point, Polygon, Polyline, Rect, Shadow, Textbox, Triangle, util
} from 'fabric';
import smartErase from './smart-erase.js';

// Lock flags are listed so a spotlight stays fixed in place after undo/redo restores it from JSON.
// eraseSpec: what was asked of an erased place (see "Smart erase" below), so it can be filled again after a change. It must
// not hold a field called "type": the drawing library would take it for one of its own objects when it is loaded again.
const CUSTOM_PROPERTIES = ['dataRole', 'toolType', 'secureRedaction', 'lockMovementX', 'lockMovementY', 'lockScalingX', 'lockScalingY', 'lockRotation', 'hasControls', 'eraseSpec'];
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
// Items that cover an area: a drag with a drawing tool draws over them; a short press there chooses them.
const AREA_TOOLS = new Set(['spotlight', 'blur', 'pixelate', 'redact', 'magnify', 'highlight']);
// A press that starts on an item, with a drawing tool: a short one chooses the item, a long one picks it up, and a movement
// draws (so an arrow can start right on the line of a box). An item is caught on its painted line, with a small margin.
const HOLD_MS = 350;
const DRAG_POINTS = 4; // screen points the pointer moves before a press is a drag
const MARGIN_POINTS = 4; // screen points around the painted line
// Tools that put something where they are pressed (there is no drawing by dragging), and the items of their own kind.
const PLACING = { text: ['text', 'callout'], callout: ['text', 'callout'], counter: ['counter'], polygon: [], image: [] };
const ERASE_GROW = 2; // the soft edge of what is erased goes with it
const ERASE_COLOR = '#ff2d7a';

function loadDomImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('לא ניתן לטעון את התמונה לעורך'));
    image.src = dataUrl;
  });
}

// A measurement: a thin line with small end marks and a label of its length in the picture's own pixels (with the
// width and height it spans when it is slanted). The label stays upright whatever the line's direction.
function measureGroup(x1, y1, x2, y2, options) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  const angle = Math.atan2(dy, dx);
  const stroke = options.stroke;
  const width = Math.max(1.5, Math.min(4, options.strokeWidth / 2));
  const tick = Math.max(8, width * 5);
  const normal = { x: -Math.sin(angle) * tick / 2, y: Math.cos(angle) * tick / 2 };
  const parts = [
    new Line([x1, y1, x2, y2], { stroke, strokeWidth: width }),
    new Line([x1 - normal.x, y1 - normal.y, x1 + normal.x, y1 + normal.y], { stroke, strokeWidth: width }),
    new Line([x2 - normal.x, y2 - normal.y, x2 + normal.x, y2 + normal.y], { stroke, strokeWidth: width })
  ];
  const slanted = Math.abs(dx) > 1 && Math.abs(dy) > 1;
  const caption = `${Math.round(length)} פיקסלים${slanted ? `  (${Math.round(Math.abs(dx))} × ${Math.round(Math.abs(dy))})` : ''}`;
  const fontSize = Math.max(14, Math.min(28, options.fontSize * 0.45));
  const label = new IText(caption, {
    left: (x1 + x2) / 2 + normal.x * 1.6, top: (y1 + y2) / 2 + normal.y * 1.6, originX: 'center', originY: 'center',
    fontSize, fontFamily: 'Segoe UI', fontWeight: 600, fill: '#ffffff', backgroundColor: stroke, padding: 4, direction: 'rtl'
  });
  const group = new Group([...parts, label]);
  group.toolType = 'measure';
  return group;
}

function arrowGroup(x1, y1, x2, y2, options, doubleHead = false) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const angle = Math.atan2(dy, dx) * 180 / Math.PI;
  const length = Math.max(10, Math.hypot(dx, dy));
  const localX1 = -length / 2;
  const localX2 = length / 2;
  const line = new Line([localX1, 0, localX2, 0], { stroke: options.stroke, strokeWidth: options.strokeWidth, originX: 'center', originY: 'center' });
  const headSize = Math.max(10, options.strokeWidth * 4);
  const end = new Triangle({ left: localX2, top: 0, width: headSize, height: headSize, fill: options.stroke, angle: 90, originX: 'center', originY: 'center' });
  const objects = [line, end];
  if (doubleHead) objects.push(new Triangle({ left: localX1, top: 0, width: headSize, height: headSize, fill: options.stroke, angle: -90, originX: 'center', originY: 'center' }));
  const group = new Group(objects, { left: (x1 + x2) / 2, top: (y1 + y2) / 2, angle, originX: 'center', originY: 'center' });
  group.toolType = doubleHead ? 'double-arrow' : 'arrow';
  return group;
}

class AurumImageEditorEngine {
  constructor(canvasElement, hooks = {}) {
    // Screenshots are already in device pixels; retina scaling would double a 4K canvas's backing store for no gain.
    this.canvas = new Canvas(canvasElement, { preserveObjectStacking: true, selection: true, fireRightClick: true, stopContextMenu: true, enableRetinaScaling: false, altActionKey: 'none' });
    this.hooks = hooks;
    this.tool = 'select';
    this.style = { stroke: '#ef3340', fill: 'transparent', strokeWidth: 6, opacity: 1, fontSize: 42, fontFamily: 'Segoe UI', fontWeight: 'normal' };
    this.zoom = 1;
    this.gridSize = 10;
    this.snap = false;
    this.counter = 1;
    this.history = [];
    this.historyIndex = -1;
    this.backgrounds = new Map();
    this.backgroundSequence = 0;
    this.currentBackgroundKey = null;
    this.initialBackgroundKey = null;
    this.backgroundObject = null;
    this.backgroundImageElement = null;
    this.drawing = null;
    this.polygonPoints = [];
    this.polygonPreview = null;
    this.restoring = false;
    this.clipboardObject = null;
    // A press that started on an item and is not decided yet (see "A press with a drawing tool").
    this.press = null;
    // Smart erase: how the place is pointed at, the brush's thickness, and the work still being done.
    this.eraseMode = 'rect';
    this.eraseBrush = 24;
    this.erasing = 0;
    this.eraseQueue = Promise.resolve();
    this.restored = Promise.resolve();
    this.turn = 0;
    this.jobTurn = -1;
    this.walking = Promise.resolve();
    this.cropping = null;
    this.lastErase = null;
    this.aim = null;
    this.note = null;
    this.eraseLayer = document.createElement('div');
    this.eraseLayer.className = 'erase-layer';
    this.canvas.wrapperEl.append(this.eraseLayer);
    this.bindEvents();
  }

  bindEvents() {
    this.canvas.on('selection:created', () => this.selectionChanged());
    this.canvas.on('selection:updated', () => this.selectionChanged());
    this.canvas.on('selection:cleared', () => this.selectionChanged());
    this.canvas.on('object:modified', (event) => {
      if (this.snap && event.target) {
        event.target.set({ left: Math.round(event.target.left / this.gridSize) * this.gridSize, top: Math.round(event.target.top / this.gridSize) * this.gridSize });
        event.target.setCoords();
      }
      // An erased place that was moved or stretched is filled again where it is now (and then is one step of undo).
      if (event.target?.eraseSpec) return void this.refillErase(event.target);
      this.sizeHandles();
      this.pushHistory();
    });
    this.canvas.on('text:editing:exited', ({ target }) => {
      if (target && !target.text.trim()) this.canvas.remove(target);
      this.pushHistory();
    });
    // The erasing brush: its stroke is only a guide. It stays until the place it covered is filled, and goes.
    this.canvas.on('path:created', ({ path }) => {
      const points = this.brushPoints;
      if (this.tool !== 'erase' || !points || !path) return;
      this.brushPoints = null;
      this.asGuide(path);
      this.eraseStroke(points, this.canvas.freeDrawingBrush?.width || this.eraseBrush).finally(() => this.dropGuide(path));
    });
    this.canvas.on('mouse:down:before', (event) => this.pressBegan(event));
    this.canvas.on('mouse:move:before', (event) => this.pressMoved(event));
    this.canvas.on('mouse:down', (event) => this.pointerDown(event));
    this.canvas.on('mouse:move', (event) => this.pointerMove(event));
    this.canvas.on('mouse:up', (event) => this.pointerUp(event));
    this.canvas.on('after:render', () => this.drawEraseLayer());
    this.canvas.upperCanvasEl.addEventListener('dblclick', () => { if (this.tool === 'polygon') this.finishPolygon(); });
    this.canvas.upperCanvasEl.addEventListener('mouseleave', () => this.aimAt(null));
  }

  // What is chosen changed: the page is told, and the handles get their size on the screen.
  selectionChanged() {
    const active = this.canvas.getActiveObject();
    // Erased places belong to the picture, not to the marks on it: they are chosen one at a time, never with others.
    if (active instanceof ActiveSelection && active.getObjects().some((object) => object.toolType === 'erase')) {
      const marks = active.getObjects().filter((object) => object.toolType !== 'erase');
      this.canvas.discardActiveObject();
      if (marks.length) this.canvas.setActiveObject(marks.length === 1 ? marks[0] : new ActiveSelection(marks, { canvas: this.canvas }));
      return;
    }
    // A mark keeps its proportions when a corner is dragged (Shift: freely); an erased place is fitted to what it covers.
    this.canvas.uniformScaling = active?.toolType !== 'erase';
    this.sizeHandles();
    this.emitSelection();
  }

  // The page scales the whole canvas to the zoom; the handles stay the same size on the screen, easy to catch at any zoom.
  sizeHandles() {
    const active = this.canvas.getActiveObject();
    if (!active) return;
    const scale = 1 / (this.zoom || 1);
    const color = active.toolType === 'erase' ? ERASE_COLOR : '#2f80ed';
    // On a small item they are smaller, so there is still room to take hold of the item itself.
    const longest = Math.max(active.getScaledWidth(), active.getScaledHeight()) * this.zoom;
    active.set({ cornerSize: clamp(longest / 4.5, 4, 11) * scale, touchCornerSize: 24 * scale, borderScaleFactor: 1.5 * scale, transparentCorners: false, cornerColor: '#ffffff', cornerStrokeColor: color, borderColor: color });
    if (active.controls?.mtr) active.controls.mtr.offsetY = -28 * scale;
    // An erased word is often lower than a handle: its frame stands a little around it, and the handles in the middle of a
    // side show only where there is room for them.
    if (active.toolType === 'erase') {
      const room = 6;
      const wide = active.getScaledWidth() * this.zoom + room * 2 >= 40;
      const high = active.getScaledHeight() * this.zoom + room * 2 >= 40;
      active.set('padding', room * scale);
      active.setControlsVisibility({ mt: wide, mb: wide, ml: high, mr: high });
    }
    active.setCoords();
  }

  colorOf(object) {
    if (object.toolType === 'callout') return object.backgroundColor;
    if (object instanceof Textbox) return object.fill;
    if (object.toolType === 'counter') return object.getObjects()[0]?.fill;
    if (object.toolType?.includes('arrow')) return object.getObjects()[0]?.stroke;
    if (object.toolType === 'magnify') return object.getObjects()[1]?.stroke;
    if (object.toolType === 'measure') return object.getObjects()[0]?.stroke;
    return object.stroke;
  }

  emitSelection() {
    const object = this.canvas.getActiveObject();
    this.hooks.onSelection?.(object ? {
      type: object.toolType || object.type,
      stroke: this.colorOf(object) || this.style.stroke,
      fill: object.fill || this.style.fill,
      opacity: object.opacity ?? 1,
      strokeWidth: object.strokeWidth || this.style.strokeWidth,
      fontSize: object.fontSize || this.style.fontSize,
      fontFamily: object.fontFamily || '',
      fontWeight: object.fontWeight ?? '',
      text: object.text || '',
      erase: object.eraseSpec || null
    } : null);
  }

  async load(dataUrl, project = null) {
    this.turn += 1;
    this.lastErase = null;
    this.history = [];
    this.historyIndex = -1;
    this.backgrounds.clear();
    this.backgroundSequence = 0;
    const backgroundData = project?.backgroundDataUrl || dataUrl;
    const key = this.rememberBackground(backgroundData);
    this.initialBackgroundKey = key;
    await this.setBackground(key);
    if (project?.objects?.length) {
      const objects = await util.enlivenObjects(project.objects);
      objects.forEach((object) => this.dressErase(object));
      this.canvas.add(...objects);
    }
    if (project?.quickMarks?.length) {
      const objects = this.quickMarkObjects(project.quickMarks);
      if (objects.length) this.canvas.add(...objects);
    }
    this.canvas.renderAll();
    this.fitToViewport();
    this.pushHistory(true);
  }

  // Marks drawn on the frozen screen (kept with the capture in the picture's pixels), rebuilt as the editor's own
  // items so they can be chosen, moved, stretched and recoloured like anything drawn here.
  quickMarkObjects(marks) {
    const objects = [];
    for (const mark of marks) {
      try {
        const scale = Number(mark.scale) > 0 ? Number(mark.scale) : 1;
        const color = typeof mark.color === 'string' ? mark.color : '#f13c50';
        const width = Math.max(1, Number(mark.width) || 4 * scale);
        const shadow = () => new Shadow({ color: 'rgba(0,0,0,0.33)', blur: 3 * scale });
        const box = () => ({ x: Math.min(mark.from.x, mark.to.x), y: Math.min(mark.from.y, mark.to.y), width: Math.abs(mark.to.x - mark.from.x), height: Math.abs(mark.to.y - mark.from.y) });
        let object = null;
        if (mark.type === 'arrow' || mark.type === 'darrow') {
          object = arrowGroup(mark.from.x, mark.from.y, mark.to.x, mark.to.y, { stroke: color, strokeWidth: width }, mark.type === 'darrow');
          object.set('shadow', shadow());
        } else if (mark.type === 'line') {
          object = new Line([mark.from.x, mark.from.y, mark.to.x, mark.to.y], { stroke: color, strokeWidth: width, strokeLineCap: 'round', shadow: shadow() });
          object.toolType = 'line';
        } else if (mark.type === 'rect' || mark.type === 'ellipse') {
          const { x, y, width: boxWidth, height: boxHeight } = box();
          const common = { left: x - width / 2, top: y - width / 2, originX: 'left', originY: 'top', fill: 'transparent', stroke: color, strokeWidth: width, strokeLineJoin: 'round', shadow: shadow() };
          object = mark.type === 'rect' ? new Rect({ ...common, width: boxWidth, height: boxHeight }) : new Ellipse({ ...common, rx: boxWidth / 2, ry: boxHeight / 2 });
          object.toolType = mark.type;
        } else if (mark.type === 'highlight') {
          const { x, y, width: boxWidth, height: boxHeight } = box();
          object = new Rect({ left: x, top: y, originX: 'left', originY: 'top', width: boxWidth, height: boxHeight, fill: color, stroke: color, strokeWidth: 0, opacity: 0.38 });
          object.toolType = 'highlight';
        } else if (mark.type === 'pen' && mark.points?.length > 1) {
          const path = mark.points.map((point, index) => `${index ? 'L' : 'M'} ${point.x} ${point.y}`).join(' ');
          object = new Path(path, { stroke: color, strokeWidth: width, fill: '', strokeLineCap: 'round', strokeLineJoin: 'round' });
          object.toolType = 'pen';
        } else if (mark.type === 'text' && String(mark.text || '').trim()) {
          // On the frozen screen the text runs right to left from its point, so the point is its right edge.
          const textWidth = Math.max(10, Number(mark.textWidth) || 100) + 8 * scale;
          object = new Textbox(String(mark.text), {
            left: mark.from.x - textWidth - 2.5 * scale, top: mark.from.y - 4.5 * scale, originX: 'left', originY: 'top', width: textWidth, fontSize: 20 * scale, lineHeight: 1.15,
            fontFamily: mark.font || 'Segoe UI', fontWeight: mark.bold === false ? 'normal' : 'bold', fill: color,
            stroke: color === '#111111' ? '#ffffff' : 'rgba(0,0,0,0.67)', strokeWidth: 4 * scale, paintFirst: 'stroke',
            direction: 'rtl', textAlign: 'right', padding: 2
          });
          object.toolType = 'text';
        } else if (mark.type === 'number') {
          const radius = 15 * scale;
          const circle = new Circle({ radius, fill: color, originX: 'center', originY: 'center' });
          const label = new IText(String(mark.number ?? ''), { fontFamily: 'Segoe UI', fontSize: 16 * scale, fontWeight: 700, fill: color === '#ffc929' ? '#111111' : '#ffffff', originX: 'center', originY: 'center', selectable: false, evented: false });
          object = new Group([circle, label], { left: mark.from.x, top: mark.from.y, originX: 'center', originY: 'center', shadow: shadow() });
          object.toolType = 'counter';
          this.counter = Math.max(this.counter, (Number(mark.number) || 0) + 1);
        }
        if (object) objects.push(object);
      } catch {}
    }
    return objects;
  }

  rememberBackground(dataUrl) {
    const key = `background-${++this.backgroundSequence}`;
    this.backgrounds.set(key, dataUrl);
    return key;
  }

  async setBackground(key) {
    const dataUrl = this.backgrounds.get(key);
    if (!dataUrl) throw new Error('רקע העריכה אינו זמין');
    const domImage = await loadDomImage(dataUrl);
    const fabricImage = await FabricImage.fromURL(dataUrl);
    fabricImage.set({ left: 0, top: 0, originX: 'left', originY: 'top', selectable: false, evented: false, dataRole: 'background' });
    if (this.backgroundObject) this.canvas.remove(this.backgroundObject);
    this.backgroundObject = fabricImage;
    this.backgroundImageElement = domImage;
    this.currentBackgroundKey = key;
    this.canvas.setDimensions({ width: domImage.naturalWidth, height: domImage.naturalHeight });
    this.canvas.add(fabricImage);
    this.canvas.moveObjectTo(fabricImage, 0);
  }

  setViewportSize(width, height) {
    this.viewportSize = { width, height };
    this.fitToViewport();
  }

  fitToViewport() {
    if (!this.viewportSize || !this.canvas.width || !this.canvas.height) return;
    // The page passes the exact free space (its own margins already taken off); no second margin here.
    // Always fills the free space on its limiting side – a small picture is enlarged too (up to 3 times).
    const zoom = Math.min(this.viewportSize.width / this.canvas.width, this.viewportSize.height / this.canvas.height);
    this.setZoom(clamp(zoom, 0.05, 3));
  }

  setZoom(value) {
    this.zoom = clamp(Number(value) || 1, 0.05, 4);
    const width = Math.max(1, Math.round(this.canvas.width * this.zoom));
    const height = Math.max(1, Math.round(this.canvas.height * this.zoom));
    this.canvas.setDimensions({ width, height }, { cssOnly: true });
    if (this.canvas.wrapperEl) {
      this.canvas.wrapperEl.style.width = `${width}px`;
      this.canvas.wrapperEl.style.height = `${height}px`;
    }
    this.canvas.calcOffset();
    this.sizeHandles();
    this.canvas.freeDrawingCursor = this.strokeCursor();
    this.canvas.requestRenderAll();
    this.hooks.onZoom?.(this.zoom);
  }

  zoomBy(factor) { this.setZoom(this.zoom * factor); }

  applyStyle(object, patch) {
    const kind = object.toolType || object.type;
    // An erased place has no colour or thickness of its own: it shows the background.
    if (kind === 'erase') return;
    if (patch.opacity !== undefined) object.set('opacity', Number(patch.opacity));
    if (object instanceof Textbox) {
      if (patch.stroke !== undefined) object.set(kind === 'callout' ? 'backgroundColor' : 'fill', patch.stroke);
      if (patch.fontSize !== undefined) object.set('fontSize', Number(patch.fontSize));
      if (patch.fontFamily !== undefined) object.set('fontFamily', patch.fontFamily);
      if (patch.fontWeight !== undefined) object.set('fontWeight', patch.fontWeight);
      if (patch.text !== undefined) object.set('text', patch.text);
    } else if (kind === 'counter') {
      if (patch.stroke !== undefined) object.getObjects()[0].set('fill', patch.stroke);
      object.dirty = true;
    } else if (kind === 'arrow' || kind === 'double-arrow') {
      const [line, ...heads] = object.getObjects();
      if (patch.stroke !== undefined) { line.set('stroke', patch.stroke); heads.forEach((head) => head.set('fill', patch.stroke)); }
      if (patch.strokeWidth !== undefined) {
        const width = Number(patch.strokeWidth);
        const headSize = Math.max(10, width * 4);
        line.set('strokeWidth', width);
        heads.forEach((head) => head.set({ width: headSize, height: headSize }));
      }
      object.dirty = true;
    } else if (kind === 'measure') {
      // Recolouring paints the line, its end marks and the label's background together.
      const parts = object.getObjects();
      if (patch.stroke !== undefined) parts.forEach((part) => part.set(part instanceof IText ? 'backgroundColor' : 'stroke', patch.stroke));
      object.dirty = true;
    } else if (kind === 'spotlight') {
      // Only opacity applies: recolouring or 'no fill' would make the dimming disappear.
    } else if (kind === 'magnify') {
      const border = object.getObjects()[1];
      if (patch.stroke !== undefined) border?.set('stroke', patch.stroke);
      if (patch.strokeWidth !== undefined) border?.set('strokeWidth', Number(patch.strokeWidth));
      object.dirty = true;
    } else if (!(object instanceof FabricImage) && !(object instanceof Group) && !object.secureRedaction) {
      if (patch.stroke !== undefined) object.set('stroke', patch.stroke);
      if (patch.fill !== undefined && !(object instanceof Path) && !(object instanceof Line)) object.set('fill', patch.fill);
      if (patch.strokeWidth !== undefined) object.set('strokeWidth', Number(patch.strokeWidth));
    }
    object.setCoords();
  }

  setStyle(patch) {
    Object.assign(this.style, patch);
    if (this.canvas.isDrawingMode) this.setTool(this.tool);
    const active = this.canvas.getActiveObject();
    if (!active) return;
    const targets = active instanceof ActiveSelection ? active.getObjects() : [active];
    targets.forEach((object) => this.applyStyle(object, patch));
    this.canvas.requestRenderAll();
    // Sliders fire many input events; one history entry per gesture keeps undo usable.
    clearTimeout(this.styleHistoryTimer);
    this.styleHistoryTimer = setTimeout(() => this.pushHistory(), 350);
  }

  // Tools whose stroke follows the hand (the drawing library draws it).
  drawsFreely() { return this.tool === 'pen' || this.tool === 'highlighter' || (this.tool === 'erase' && this.eraseMode === 'brush'); }

  // Something half drawn when the tool changes (a key, Escape) is given up: nothing of it stays or is finished later.
  dropUnfinished() {
    this.cancelPress();
    if (this.drawing) { this.canvas.remove(this.drawing.object); this.drawing = null; }
    this.brushPoints = null;
    if (this.canvas._isCurrentlyDrawing) {
      this.canvas._isCurrentlyDrawing = false;
      this.canvas.clearContext(this.canvas.contextTop);
    }
  }

  setTool(tool) {
    this.dropUnfinished();
    const typed = this.canvas.getActiveObject();
    if (tool !== this.tool && typed?.isEditing) typed.exitEditing();
    if (this.tool === 'polygon' && tool !== 'polygon') this.finishPolygon();
    if (tool !== this.tool) this.lastErase = null;
    this.tool = tool;
    this.aimAt(null);
    this.canvas.isDrawingMode = this.drawsFreely();
    this.canvas.selection = tool === 'select';
    this.canvas.skipTargetFind = tool !== 'select';
    if (this.canvas.isDrawingMode) {
      const brush = new PencilBrush(this.canvas);
      brush.color = tool === 'highlighter' ? `${this.style.stroke}66` : this.style.stroke;
      brush.width = tool === 'highlighter' ? this.style.strokeWidth * 4 : this.style.strokeWidth;
      if (tool === 'erase') { brush.color = `${ERASE_COLOR}66`; brush.width = this.eraseBrush; }
      this.canvas.freeDrawingBrush = brush;
    }
    this.canvas.freeDrawingCursor = this.strokeCursor();
    this.canvas.defaultCursor = tool === 'select' ? 'default' : tool === 'pan' ? 'grab' : 'crosshair';
    this.canvas.requestRenderAll();
    this.hooks.onTool?.(tool);
  }

  // The erasing brush shows its real size under the pointer.
  strokeCursor() {
    if (!(this.tool === 'erase' && this.eraseMode === 'brush')) return 'crosshair';
    const size = clamp(Math.round(this.eraseBrush * this.zoom), 6, 120);
    const middle = size / 2 + 1.5;
    const ring = (color, width) => `<circle cx="${middle}" cy="${middle}" r="${size / 2}" fill="none" stroke="${color}" stroke-width="${width}"/>`;
    const picture = `<svg xmlns="http://www.w3.org/2000/svg" width="${size + 3}" height="${size + 3}">${ring('#ffffff', 3)}${ring(ERASE_COLOR, 1.5)}</svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(picture)}") ${Math.round(middle)} ${Math.round(middle)}, crosshair`;
  }

  // Smart erase: a box, the brush, or a press on an item of the picture; and the brush's thickness in picture pixels.
  setEraseMode(mode, brush = this.eraseBrush) {
    this.eraseMode = ['rect', 'brush', 'tap'].includes(mode) ? mode : 'rect';
    this.eraseBrush = clamp(Math.round(Number(brush) || 24), 4, 400);
    if (this.tool === 'erase') this.setTool('erase');
  }

  scenePoint(event) {
    return this.canvas.getScenePoint ? this.canvas.getScenePoint(event.e) : this.canvas.getPointer(event.e);
  }

  baseOptions(extra = {}) {
    return { stroke: this.style.stroke, fill: this.style.fill, strokeWidth: this.style.strokeWidth, opacity: this.style.opacity, objectCaching: false, ...extra };
  }

  // ---- A press with a drawing tool ----------------------------------------------------------------------------------
  // The item under the pointer: first one whose painted line is there (the inside of an empty box or circle is free to
  // draw in), then one that covers an area (blur, blackout, highlighting, a picture; an erased place for the eraser only).
  itemUnder(event) {
    const viewport = this.canvas.getViewportPoint(event.e);
    const point = this.scenePoint(event);
    const objects = this.canvas.getObjects();
    let area = null;
    for (let index = objects.length - 1; index >= 0; index -= 1) {
      const object = objects[index];
      if (object === this.backgroundObject || object === this.polygonPreview || !object.selectable || !object.visible) continue;
      if (AREA_TOOLS.has(object.toolType) || object.secureRedaction || object instanceof FabricImage) {
        // Pointing at an item of the picture to erase it reaches through everything that covers it.
        if (area || object.toolType === 'spotlight' || (this.tool === 'erase' && this.eraseMode === 'tap')) continue;
        if (object.toolType === 'erase' ? this.tool === 'erase' && this.paintedAt(object, viewport, point, 1) : object.containsPoint(new Point(point.x, point.y))) area = object;
        continue;
      }
      if (this.paintedAt(object, viewport, point)) return { target: object, line: true };
    }
    return area ? { target: area, line: false } : null;
  }

  paintedAt(object, viewport, point, margin = MARGIN_POINTS) {
    const { canvas } = this;
    const reach = clamp(Math.round(margin / (this.zoom || 1)), 1, 40);
    const box = object.getBoundingRect();
    if (point.x < box.left - reach || point.y < box.top - reach || point.x > box.left + box.width + reach || point.y > box.top + box.height + reach) return false;
    if (object instanceof IText) return this.overText(object, point, reach);
    // By its painted pixels, without its shadow.
    const { shadow } = object;
    const previous = canvas.targetFindTolerance;
    object.shadow = null;
    if (previous !== reach) canvas.setTargetFindTolerance(reach);
    try { return !canvas.isTargetTransparent(object, viewport.x, viewport.y); } finally {
      object.shadow = shadow;
      if (previous !== reach) canvas.setTargetFindTolerance(previous || 0);
    }
  }

  // Text: anywhere on its lines (the box of a short text is much wider than the text).
  overText(object, point, reach) {
    const local = util.transformPoint(point, util.invertTransform(object.calcTransformMatrix()));
    const room = reach / (object.scaleX || 1) + (object.backgroundColor ? object.padding || 0 : 0);
    if (Math.abs(local.y) > object.height / 2 + room) return false;
    const width = object.backgroundColor ? object.width : Math.min(object.width, object.calcTextWidth());
    const left = String(object.textAlign).includes('right') ? object.width / 2 - width : object.textAlign === 'center' ? -width / 2 : -object.width / 2;
    return local.x >= left - room && local.x <= left + width + room;
  }

  // For checks: what the last press with a drawing tool turned out to be.
  notePress(what) { document.documentElement.dataset.editorPress = what; }

  pressBegan(event) {
    if (this.grab || this.press || this.drawing || this.brushPoints || ['select', 'pan'].includes(this.tool) || this.polygonPoints.length || event.e?.button) return;
    clearTimeout(this.aimTimer);
    const active = this.canvas.getActiveObject();
    // Inside a text that is being typed a press moves the typing place; anywhere else the typing is over, and the press is
    // like any other.
    const typing = Boolean(active?.isEditing);
    if (typing) {
      if (PLACING[this.tool]?.includes(active.toolType) && active.containsPoint(this.scenePoint(event))) return this.grabHandle(event, active);
      active.exitEditing();
    }
    if (!typing && active?.findControl?.(this.canvas.getViewportPoint(event.e))) return this.grabHandle(event, active);
    const found = this.itemUnder(event);
    if (!found) return this.notePress('free');
    const { target, line } = found;
    const places = PLACING[this.tool];
    const same = Boolean(places?.includes(target.toolType));
    const chosen = target === active;
    this.press = { target, same, chosen, places: Boolean(places) && !same, event: event.e, start: this.scenePoint(event), x: event.e.clientX, y: event.e.clientY, held: false, timer: 0 };
    // An area is picked up by a long press only once it was chosen: otherwise drawing on it slowly would move it.
    if (line || chosen) this.press.timer = setTimeout(() => this.pickUp(), HOLD_MS);
    // Until it is clear what this press is, the drawing library does nothing with it: no stroke, and what is chosen stays.
    this.canvas.isDrawingMode = false;
    if (chosen) target.onDeselect = () => true;
    this.notePress('waiting');
  }

  pressMoved(event) {
    const { press } = this;
    if (!press) return;
    const far = Math.hypot(event.e.clientX - press.x, event.e.clientY - press.y) >= DRAG_POINTS;
    if (press.held) {
      // The page was busy, and only now hears of a movement made before the time was up: this is a drawing after all.
      const early = far && !press.moved && !press.same && event.e.timeStamp - press.event.timeStamp < HOLD_MS;
      press.moved ||= far;
      if (!early) return;
      this.canvas._currentTransform = null;
    }
    // The button was let go where the page could not see it.
    if (event.e.buttons !== undefined && !(event.e.buttons & 1)) return void this.cancelPress();
    if (!far) return;
    if (press.same) {
      // A text (or a number) with its own tool: dragging moves it at once.
      this.canvas._resetTransformEventData();
      this.pickUp();
      this.canvas._cacheTransformEventData(event.e);
      return;
    }
    this.cancelPress();
    this.notePress('drawn');
    if (this.canvas.getActiveObject()) { this.canvas.discardActiveObject(press.event); this.canvas.requestRenderAll(); }
    if (!this.canvas.isDrawingMode) return void this.startTool(press.start);
    // The stroke starts where the press was; from here the drawing library goes on with it.
    const start = new Point(press.start.x, press.start.y);
    this.canvas._isCurrentlyDrawing = true;
    this.canvas.freeDrawingBrush.onMouseDown(start, { e: press.event, pointer: start });
    if (this.tool === 'erase') this.brushPoints = [press.start];
  }

  // A long press: the item is in the hand, and follows it until the release.
  pickUp() {
    const { press } = this;
    if (!press || press.held) return;
    clearTimeout(press.timer);
    press.held = true;
    const { target } = press;
    delete target.onDeselect;
    target.moveCursor = 'grabbing';
    this.canvas.setActiveObject(target, press.event);
    this.canvas._setupCurrentTransform(press.event, target, false);
    this.canvas.setCursor('grabbing');
    this.canvas.requestRenderAll();
    this.notePress('held');
  }

  pressReleased(event) {
    const { press } = this;
    this.cancelPress(true);
    // A short press that the busy page heard of only after the time was up is still a short press.
    const late = press.held && !press.moved && event.e.timeStamp - press.event.timeStamp < HOLD_MS;
    if (press.held && !late) return;
    if (press.places) {
      this.notePress('placed');
      if (late) this.canvas.discardActiveObject(press.event);
      this.startTool(press.start);
      return;
    }
    this.notePress('chosen');
    this.canvas.setActiveObject(press.target, press.event);
    // A press on a text that is already chosen, with the text tool: typing in it.
    if (press.same && press.chosen && press.target.enterEditing) { press.target.enterEditing(); press.target.setCursorByClick(press.event); }
    this.canvas.requestRenderAll();
  }

  // Forgets the press and gives the canvas back to the tool. `released`: at its natural end, when the drawing library has
  // already finished moving the item.
  cancelPress(released = false) {
    const { press } = this;
    if (!press) return;
    this.press = null;
    clearTimeout(press.timer);
    delete press.target.onDeselect;
    delete press.target.moveCursor;
    if (press.held && !released && this.canvas._currentTransform) this.canvas.endCurrentTransform(press.event);
    this.canvas.isDrawingMode = this.drawsFreely();
  }

  // Pressing on a handle of the chosen item: for this one press the editor behaves as the choosing tool on that item
  // alone; on release the tool is as it was.
  grabHandle(event, target) {
    this.notePress('handle');
    const others = this.canvas.getObjects().filter((object) => object !== target && object.evented !== false);
    others.forEach((object) => { object.evented = false; });
    this.grab = { target, others };
    this.canvas.isDrawingMode = false;
    this.canvas.skipTargetFind = false;
    this.canvas.selection = false;
    // The drawing library has already looked for an item under this press (with finding switched off): look again.
    this.canvas._cacheTransformEventData?.(event.e);
  }

  releaseGrab() {
    if (!this.grab) return false;
    this.grab.others.forEach((object) => { object.evented = true; });
    this.grab = null;
    this.canvas.isDrawingMode = this.drawsFreely();
    this.canvas.selection = this.tool === 'select';
    this.canvas.skipTargetFind = this.tool !== 'select';
    return true;
  }

  pointerDown(event) {
    if (this.grab || event.e?.button) return;
    if (this.press) { delete this.press.target.onDeselect; return; }
    if (this.canvas.isDrawingMode) {
      if (this.tool === 'erase') this.brushPoints = [this.scenePoint(event)];
      return;
    }
    if (this.tool !== 'select') this.startTool(this.scenePoint(event));
  }

  // The tool begins at a point: a text or a number is put there, a shape starts to be drawn from there.
  startTool(point) {
    if (this.tool === 'text' || this.tool === 'callout') return this.addText(point, this.tool === 'callout');
    if (this.tool === 'counter') return this.addCounter(point);
    if (this.tool === 'polygon') return this.addPolygonPoint(point);
    if (this.tool === 'image') return this.hooks.onRequestImage?.();
    if (this.tool === 'pan') return;
    const options = this.baseOptions({ left: point.x, top: point.y, originX: 'left', originY: 'top' });
    let object;
    if (['rect', 'redact', 'blur', 'pixelate', 'crop', 'magnify', 'spotlight', 'erase'].includes(this.tool)) object = new Rect({ ...options, width: 1, height: 1, fill: this.tool === 'redact' ? '#000000' : this.tool === 'rect' ? this.style.fill : '#ffffff22', strokeDashArray: ['blur', 'pixelate', 'crop', 'magnify', 'spotlight'].includes(this.tool) ? [12, 8] : null });
    else if (this.tool === 'ellipse') object = new Ellipse({ ...options, rx: 1, ry: 1 });
    else if (['line', 'arrow', 'double-arrow', 'measure'].includes(this.tool)) object = new Line([point.x, point.y, point.x, point.y], this.baseOptions({ fill: undefined }));
    if (!object) return;
    object.toolType = this.tool;
    if (this.tool === 'erase') {
      const scale = 1 / (this.zoom || 1);
      object.set({ fill: 'rgba(255,45,122,0.12)', stroke: ERASE_COLOR, strokeWidth: 1.5 * scale, strokeDashArray: [6 * scale, 4 * scale], opacity: 1 });
      this.asGuide(object);
    }
    this.drawing = { start: point, object };
    this.canvas.add(object);
  }

  pointerMove(event) {
    if (this.brushPoints) { this.brushPoints.push(this.scenePoint(event)); return; }
    if (!this.drawing && !this.grab && !this.press && !['select', 'pan'].includes(this.tool) && !event.e?.buttons) {
      // Over a handle of the chosen item the pointer shows what the handle does; elsewhere it is the tool's own.
      const active = this.canvas.getActiveObject();
      const corner = active && !active.isEditing && active.findControl?.(this.canvas.getViewportPoint(event.e));
      if (corner) this.canvas.setCursor(corner.control.cursorStyleHandler(event.e, corner.control, active, corner.coord));
      this.aimAt(corner ? null : event);
    }
    if (!this.drawing) return;
    const { start, object } = this.drawing;
    const point = this.constrainPoint(start, this.scenePoint(event), event.e?.shiftKey, object instanceof Line);
    this.drawing.end = point;
    if (this.aim && Math.hypot(point.x - start.x, point.y - start.y) >= this.slip()) this.aimAt(null);
    if (object instanceof Line) object.set({ x2: point.x, y2: point.y });
    else {
      const left = Math.min(start.x, point.x);
      const top = Math.min(start.y, point.y);
      const width = Math.max(1, Math.abs(point.x - start.x));
      const height = Math.max(1, Math.abs(point.y - start.y));
      if (object instanceof Ellipse) object.set({ left, top, rx: width / 2, ry: height / 2 });
      else object.set({ left, top, width, height });
    }
    object.setCoords();
    this.canvas.requestRenderAll();
  }

  // Shift keeps lines on 45° steps and boxes square, like other professional editors.
  constrainPoint(start, point, enabled, isLine) {
    if (!enabled) return point;
    const dx = point.x - start.x;
    const dy = point.y - start.y;
    if (isLine) {
      const step = Math.PI / 4;
      const angle = Math.round(Math.atan2(dy, dx) / step) * step;
      const length = Math.hypot(dx, dy);
      return { x: start.x + Math.cos(angle) * length, y: start.y + Math.sin(angle) * length };
    }
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: start.x + Math.sign(dx || 1) * size, y: start.y + Math.sign(dy || 1) * size };
  }

  async pointerUp(event) {
    if (event.e?.button) return;
    if (this.releaseGrab()) return;
    if (this.press) return this.pressReleased(event);
    if (this.canvas.isDrawingMode) {
      // An erased place is its own step of undo, once it is filled.
      if (this.tool !== 'erase') setTimeout(() => this.pushHistory(), 0);
      return;
    }
    if (!this.drawing) return;
    const { start, object } = this.drawing;
    const end = this.drawing.end || this.scenePoint(event);
    this.drawing = null;
    if (object.toolType === 'erase-guide') return this.eraseDrawn(start, end, object, event.e);
    if (Math.hypot(end.x - start.x, end.y - start.y) < 4) { this.canvas.remove(object); return; }
    if (['arrow', 'double-arrow'].includes(object.toolType)) {
      this.canvas.remove(object);
      this.canvas.add(arrowGroup(start.x, start.y, end.x, end.y, this.style, object.toolType === 'double-arrow'));
    } else if (object.toolType === 'measure') {
      this.canvas.remove(object);
      this.canvas.add(measureGroup(start.x, start.y, end.x, end.y, this.style));
    } else if (['blur', 'pixelate'].includes(object.toolType)) {
      this.canvas.remove(object);
      await this.addObscuredRegion(object, object.toolType);
    } else if (object.toolType === 'crop') {
      this.canvas.remove(object);
      await this.cropTo(object);
    } else if (object.toolType === 'magnify') {
      this.canvas.remove(object);
      await this.addMagnifier(object);
    } else if (object.toolType === 'spotlight') {
      this.canvas.remove(object);
      this.addSpotlight(object);
    } else if (object.toolType === 'redact') {
      object.set({ fill: '#000000', stroke: '#000000', secureRedaction: true, strokeDashArray: null });
    }
    this.canvas.requestRenderAll();
    this.pushHistory();
  }

  addText(point, callout = false) {
    const text = new Textbox(callout ? 'הערה' : 'טקסט', this.baseOptions({ left: point.x, top: point.y, width: 360, fill: callout ? '#ffffff' : this.style.stroke, strokeWidth: 0, fontSize: this.style.fontSize, fontFamily: this.style.fontFamily, fontWeight: this.style.fontWeight, direction: 'rtl', textAlign: 'right', backgroundColor: callout ? this.style.stroke : '', padding: callout ? 12 : 2 }));
    text.toolType = callout ? 'callout' : 'text';
    // Hebrew runs leftward from the point that was pressed: the text's right edge is there, as on the frozen screen, and
    // its lines are as long as the room to the left of it.
    if (!callout) {
      text.set('width', clamp(point.x, Math.min(140, this.canvas.width), 360));
      text.set('left', point.x - text.width / 2);
      const inside = () => { const half = text.getScaledWidth() / 2; if (text.left < half) { text.set('left', half); text.setCoords(); } };
      inside();
      // A long word widens the box while it is typed.
      text.on('changed', inside);
      text.once('editing:exited', () => text.off('changed', inside));
    }
    this.canvas.add(text);
    this.canvas.setActiveObject(text);
    text.enterEditing();
    text.selectAll();
    this.pushHistory();
  }

  addCounter(point) {
    const radius = Math.max(18, this.style.fontSize * .55);
    const circle = new Circle({ radius, fill: this.style.stroke, originX: 'center', originY: 'center' });
    const label = new IText(String(this.counter++), { fontFamily: 'Segoe UI', fontSize: radius * 1.15, fontWeight: 700, fill: '#ffffff', originX: 'center', originY: 'center', selectable: false, evented: false });
    const group = new Group([circle, label], { left: point.x, top: point.y, originX: 'center', originY: 'center' });
    group.toolType = 'counter';
    this.canvas.add(group);
    this.pushHistory();
  }

  addPolygonPoint(point) {
    this.polygonPoints.push({ x: point.x, y: point.y });
    if (this.polygonPreview) this.canvas.remove(this.polygonPreview);
    this.polygonPreview = new Polyline(this.polygonPoints, this.baseOptions({ fill: 'transparent', selectable: false, evented: false, strokeDashArray: [8, 5] }));
    this.canvas.add(this.polygonPreview);
    this.canvas.requestRenderAll();
  }

  finishPolygon() {
    if (this.polygonPreview) this.canvas.remove(this.polygonPreview);
    if (this.polygonPoints.length >= 3) {
      const polygon = new Polygon(this.polygonPoints, this.baseOptions());
      polygon.toolType = 'polygon';
      this.canvas.add(polygon);
      this.pushHistory();
    }
    this.polygonPreview = null;
    this.polygonPoints = [];
    this.canvas.requestRenderAll();
  }

  // A part of the picture as it is under the marks: the background with the erased places on it. `below`: only the erased
  // places under this one; `erased: false`: the bare background.
  pictureRegion(left, top, width, height, { below = null, erased = true } = {}) {
    const work = document.createElement('canvas');
    work.width = width;
    work.height = height;
    const context = work.getContext('2d', { willReadFrequently: true });
    context.drawImage(this.backgroundImageElement, left, top, width, height, 0, 0, width, height);
    if (!erased) return work;
    for (const object of this.canvas.getObjects()) {
      if (object === below) break;
      if (object.toolType === 'erase' && object.getElement) context.drawImage(object.getElement(), object.left - left, object.top - top, object.getScaledWidth(), object.getScaledHeight());
    }
    return work;
  }

  // A part of the picture for blurring, pixelating or magnifying (with what was erased already gone), or for cropping the
  // background itself (`erased: false`: the erased places stay items of their own).
  cropCanvasRegion(rect, mode = 'normal', { erased = true } = {}) {
    const left = clamp(Math.round(rect.left), 0, this.backgroundImageElement.naturalWidth - 1);
    const top = clamp(Math.round(rect.top), 0, this.backgroundImageElement.naturalHeight - 1);
    const width = clamp(Math.round(rect.width * (rect.scaleX || 1)), 1, this.backgroundImageElement.naturalWidth - left);
    const height = clamp(Math.round(rect.height * (rect.scaleY || 1)), 1, this.backgroundImageElement.naturalHeight - top);
    const source = this.pictureRegion(left, top, width, height, { erased });
    const output = document.createElement('canvas');
    output.width = width;
    output.height = height;
    const context = output.getContext('2d');
    if (mode === 'pixelate') {
      const tiny = document.createElement('canvas');
      tiny.width = Math.max(1, Math.round(width / 14));
      tiny.height = Math.max(1, Math.round(height / 14));
      tiny.getContext('2d').drawImage(source, 0, 0, tiny.width, tiny.height);
      context.imageSmoothingEnabled = false;
      context.drawImage(tiny, 0, 0, width, height);
    } else if (mode === 'blur') {
      // A plain blur fades to transparent at the edges, which let the original text show through.
      // Blur a padded copy over a coarse pixelated base so every output pixel is opaque and obscured.
      const pad = 28;
      const tiny = document.createElement('canvas');
      tiny.width = Math.max(1, Math.round(width / 10));
      tiny.height = Math.max(1, Math.round(height / 10));
      tiny.getContext('2d').drawImage(source, 0, 0, tiny.width, tiny.height);
      const padded = document.createElement('canvas');
      padded.width = width + pad * 2;
      padded.height = height + pad * 2;
      const paddedContext = padded.getContext('2d');
      paddedContext.drawImage(tiny, 0, 0, padded.width, padded.height);
      paddedContext.filter = 'blur(14px)';
      paddedContext.drawImage(padded, 0, 0);
      paddedContext.filter = 'none';
      context.drawImage(padded, pad, pad, width, height, 0, 0, width, height);
    } else {
      context.drawImage(source, 0, 0);
    }
    return { dataUrl: output.toDataURL('image/png'), left, top, width, height };
  }

  // ---- Smart erase: what is in the place goes, and the place is filled from the background around it ----------------
  // Every erased place is an item of its own right above the background, under all the marks. It keeps what was asked of
  // it (eraseSpec: how to fill, the user's own colour, the brush's stroke), so it can be moved, stretched, filled another
  // way or deleted, and it is then filled again from what is around it. Earlier erased places are background for later ones.

  // Something drawn only to show what is being done: never saved, copied or undone.
  asGuide(object) {
    object.toolType = 'erase-guide';
    object.set({ excludeFromExport: true, selectable: false, evented: false });
  }

  dropGuide(object) {
    this.canvas.remove(object);
    this.canvas.requestRenderAll();
  }

  // Erasing is done one place at a time, each seeing the ones before it. Undo, another picture or closing drop whatever
  // is still waiting or being worked on (`alive` turns false).
  eraseJob(work) {
    const { turn } = this;
    const alive = () => turn === this.turn;
    this.jobTurn = turn;
    this.erasing += 1;
    this.eraseQueue = this.eraseQueue
      .then(() => this.restored)
      .then(() => (alive() ? work(alive) : null))
      .catch((error) => { if (alive()) this.hooks.onEraseError?.(error); return null; })
      .finally(() => { this.erasing -= 1; });
    return this.eraseQueue;
  }

  // Everything that was erased is filled (saving and copying wait for it).
  async settled() { while (this.erasing) await this.eraseQueue; }

  // A place in whole pixels, inside the picture.
  placeOf({ left, top, width, height }, grow = 0) {
    const source = this.backgroundImageElement;
    if (!source) return null;
    const from = { x: clamp(Math.floor(left) - grow, 0, source.naturalWidth), y: clamp(Math.floor(top) - grow, 0, source.naturalHeight) };
    const to = { x: clamp(Math.ceil(left + width) + grow, 0, source.naturalWidth), y: clamp(Math.ceil(top + height) + grow, 0, source.naturalHeight) };
    return to.x - from.x >= 2 && to.y - from.y >= 2 ? { left: from.x, top: from.y, width: to.x - from.x, height: to.y - from.y } : null;
  }

  // Where an erased place is now, after it was moved or stretched. It may hang over the edge of the picture, but never
  // leaves it altogether (it could not be chosen again).
  placeOfPiece(piece) {
    const { naturalWidth, naturalHeight } = this.backgroundImageElement;
    const width = Math.round(clamp(piece.getScaledWidth(), 2, naturalWidth * 2));
    const height = Math.round(clamp(piece.getScaledHeight(), 2, naturalHeight * 2));
    const inside = (size) => Math.min(12, size);
    return { left: Math.round(clamp(piece.left, inside(width) - width, naturalWidth - inside(width))), top: Math.round(clamp(piece.top, inside(height) - height, naturalHeight - inside(height))), width, height };
  }

  // The filled picture of a place: what is around it (the background, and the erased places under it) continued into it.
  async fillPlace(place, { method = 'auto', color = null, stroke = null }, { below = null, plain = false } = {}) {
    const source = this.backgroundImageElement;
    const { aiReady = false } = this.hooks.getEraseOptions?.() || {};
    // Artificial intelligence sees more of the picture around the place, to know what belongs there.
    const wantsAi = Boolean(this.hooks.aiInpaint) && !plain && (method === 'ai' || (method === 'auto' && aiReady));
    const pad = wantsAi ? Math.round(clamp(Math.max(place.width, place.height) * 0.75, 48, 400)) : 24;
    const left = Math.max(0, place.left - pad);
    const top = Math.max(0, place.top - pad);
    const width = Math.min(source.naturalWidth, place.left + place.width + pad) - left;
    const height = Math.min(source.naturalHeight, place.top + place.height + pad) - top;
    if (width < 3 || height < 3) return null;
    const image = this.pictureRegion(left, top, width, height, { below }).getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height);
    const box = { x: place.left - left, y: place.top - top, width: place.width, height: place.height };
    const mask = stroke ? smartErase.strokeMask(width, height, stroke, box) : smartErase.rectMask(width, height, box);
    // Automatic: artificial intelligence (when its model is here) only where the plain ways fall short — a busy picture.
    const plan = smartErase.analyze(image, mask);
    if (!plan) return null;
    const result = wantsAi && (method === 'ai' || plan.method === 'smooth')
      ? await this.hooks.aiInpaint(image, mask)
      : smartErase.erase(image, mask, { method: method === 'ai' ? 'auto' : method, color });
    if (!result) return null;
    // Only the place itself is kept, and of it only what the mask covers.
    const piece = document.createElement('canvas');
    piece.width = place.width;
    piece.height = place.height;
    const context = piece.getContext('2d');
    const filled = context.createImageData(place.width, place.height);
    for (let y = Math.max(0, -box.y); y < Math.min(place.height, height - box.y); y += 1) {
      for (let x = Math.max(0, -box.x); x < Math.min(place.width, width - box.x); x += 1) {
        const from = (y + box.y) * width + x + box.x;
        if (!mask[from]) continue;
        const to = (y * place.width + x) * 4;
        for (let channel = 0; channel < 4; channel += 1) filled.data[to + channel] = image.data[from * 4 + channel];
      }
    }
    context.putImageData(filled, 0, 0);
    return { dataUrl: piece.toDataURL('image/png'), method: result.method, detected: plan.method, hex: result.hex || plan.hex, own: Boolean(color) };
  }

  // How an erased place behaves as an item: it is not turned or mirrored, and a brush's stroke is caught only where it
  // was painted.
  dressErase(piece) {
    if (piece.toolType !== 'erase') return;
    piece.set({ lockRotation: true, lockScalingFlip: true, perPixelTargetFind: !piece.eraseSpec || Boolean(piece.eraseSpec.stroke), borderDashArray: [5, 4] });
    piece.setControlsVisibility({ mtr: false });
    // Where it was filled last: when it moves, what was erased over that place has to be filled again.
    piece.erasePlace = piece.eraseSpec ? this.placeOfPiece(piece) : null;
  }

  // Where the erased places end: the index right above the last of them (`moving` itself is not counted).
  eraseTop(moving = null) {
    const objects = this.canvas.getObjects().filter((object) => object !== moving);
    let index = this.backgroundObject ? objects.indexOf(this.backgroundObject) + 1 : 0;
    while (objects[index]?.toolType === 'erase') index += 1;
    return index;
  }

  // Erases a place and leaves it as an item. Resolves to how it was filled, or to null when there was nothing to do.
  addErase(box, { stroke = null, grow = 0 } = {}) {
    const place = this.placeOf(box, grow);
    if (!place) return Promise.resolve(null);
    const spec = this.eraseAsked(stroke);
    return this.eraseJob((alive) => this.placeErase(place, spec, alive));
  }

  // What the user asks of the next erasing, as it is now. Until it is done there is no "place just made" to change.
  eraseAsked(stroke = null) {
    const { method = 'auto', color = null } = this.hooks.getEraseOptions?.() || {};
    this.lastErase = null;
    return { method, color, stroke };
  }

  async placeErase(place, spec, alive) {
    const filled = await this.fillPlace(place, spec);
    if (!filled || !alive()) return null;
    const piece = await FabricImage.fromURL(filled.dataUrl);
    if (!alive()) return null;
    piece.set({ left: place.left, top: place.top, originX: 'left', originY: 'top', toolType: 'erase', objectCaching: false, eraseSpec: { ...spec, done: { method: filled.method, hex: filled.hex } } });
    this.dressErase(piece);
    this.canvas.add(piece);
    this.canvas.moveObjectTo(piece, this.eraseTop(piece));
    if (this.tool === 'erase') this.lastErase = piece;
    this.canvas.requestRenderAll();
    this.pushHistory();
    this.hooks.onErase?.(filled);
    return filled;
  }

  eraseRect(box) { return this.addErase(box, { grow: ERASE_GROW }); }

  eraseStroke(points, brush) {
    if (!points.length) return Promise.resolve(null);
    const { box, stroke } = smartErase.strokeOf(points, brush + ERASE_GROW * 2);
    const place = this.placeOf({ left: box.x, top: box.y, width: box.width, height: box.height });
    if (!place) return Promise.resolve(null);
    // The stroke measured from the corner of the place, in its whole pixels.
    const shifted = stroke.points.map(({ x, y }) => ({ x: Math.round((x + box.x - place.left) * 10) / 10, y: Math.round((y + box.y - place.top) * 10) / 10 }));
    return this.addErase(place, { stroke: { points: shifted, brush: stroke.brush, width: place.width, height: place.height } });
  }

  // The end of a press with the eraser: a box that was drawn, or (when pointing at items) a press without movement.
  async eraseDrawn(start, end, guide, e) {
    try {
      if (Math.hypot(end.x - start.x, end.y - start.y) >= this.slip()) await this.eraseRect({ left: guide.left, top: guide.top, width: guide.width, height: guide.height });
      // The second press of a double click does nothing: it would erase what was under the item too.
      else if (this.eraseMode === 'tap' && !(e?.detail > 1)) await this.eraseItemAt(start, { line: Boolean(e?.shiftKey) });
    } finally { this.dropGuide(guide); }
  }

  // How far a press may slip and still be a press and not a box, on the screen: more when pointing at items, where a tiny
  // box is never meant.
  slip() { return (this.eraseMode === 'tap' ? 10 : DRAG_POINTS) / (this.zoom || 1); }

  // The item of the picture at a point: a word, an icon, a button (`line`: the whole line of text). What was already
  // erased is background, so pressing again where a word was finds the button it was on.
  itemOfPicture(point, { line = false } = {}) {
    const source = this.backgroundImageElement;
    if (!source || point.x < 0 || point.y < 0 || point.x >= source.naturalWidth || point.y >= source.naturalHeight) return null;
    const density = clamp(window.devicePixelRatio || 1, 1, 3);
    const view = smartErase.elementWindow(point.x, point.y, source.naturalWidth, source.naturalHeight, density);
    const image = this.pictureRegion(view.x, view.y, view.width, view.height).getContext('2d', { willReadFrequently: true }).getImageData(0, 0, view.width, view.height);
    const found = smartErase.elementAt(image, point.x - view.x, point.y - view.y, { density, line, more: view.more });
    return found && { left: found.x + view.x, top: found.y + view.y, width: found.width, height: found.height };
  }

  eraseItemAt(point, options) {
    const spec = this.eraseAsked();
    return this.eraseJob((alive) => this.eraseItemNow(point, options, spec, alive));
  }

  async eraseItemNow(point, options, spec, alive) {
    const found = this.itemOfPicture(point, options);
    if (found) {
      // Its place stays outlined until it is gone.
      this.aim = found;
      this.drawEraseLayer();
      try { return await this.placeErase(this.placeOf(found), spec, alive); } finally { this.aimAt(null); }
    }
    // Nothing stands out there: an erased place is chosen, to be changed or brought back.
    const view = new Point(point.x, point.y).transform(this.canvas.viewportTransform);
    const erased = this.canvas.getObjects().filter((object) => object.eraseSpec && this.paintedAt(object, view, point, 1)).pop();
    if (erased) {
      this.canvas.setActiveObject(erased);
      this.canvas.requestRenderAll();
      return null;
    }
    this.say('אין כאן פריט ברור · אפשר לסמן במלבן או במברשת', point);
    this.hooks.onEraseMiss?.();
    return null;
  }

  // The erased place that a choice of how to fill applies to: the chosen one, or the one just made with the eraser.
  currentErase() {
    const active = this.canvas.getActiveObject();
    if (active) return active.eraseSpec ? active : null;
    return this.tool === 'erase' && this.lastErase && this.canvas.getObjects().includes(this.lastErase) ? this.lastErase : null;
  }

  setErase(patch) {
    const piece = this.currentErase();
    return piece ? this.refillErase(piece, patch) : Promise.resolve(null);
  }

  // Fills an erased place again: where it is now, or the way it is asked to be now. One step of undo.
  refillErase(piece, patch = null) {
    if (!piece?.eraseSpec) return Promise.resolve(null);
    // Of several changes in a row only the last is worked out (with all that was asked on the way).
    const ticket = {};
    piece.eraseTicket = ticket;
    piece.eraseWanted = { ...(piece.eraseWanted || piece.eraseSpec), ...patch };
    return this.eraseJob(async (alive) => {
      const current = () => alive() && piece.eraseTicket === ticket && this.canvas.getObjects().includes(piece);
      if (!current()) return null;
      const spec = piece.eraseWanted;
      const before = piece.erasePlace || this.placeOfPiece(piece);
      const place = this.placeOfPiece(piece);
      let filled = null;
      try {
        filled = await this.fillPlace(place, spec, { below: piece });
      } catch (error) {
        if (!current()) return null;
        // The way that was chosen cannot be used now: the place stays as it was. A place that was moved is filled plainly.
        if (patch) { piece.eraseWanted = null; this.emitSelection(); this.canvas.requestRenderAll(); }
        this.hooks.onEraseError?.(error);
        if (patch) return null;
        filled = await this.fillPlace(place, spec, { below: piece, plain: true });
      }
      if (!current()) return null;
      if (!filled) { this.pushHistory(); return null; }
      if (!await this.putFill(piece, place, spec, filled, current)) return null;
      await this.refillOver(this.canvas.getObjects().indexOf(piece) + 1, [before, place], alive);
      if (!alive()) return null;
      this.sizeHandles();
      this.canvas.requestRenderAll();
      this.pushHistory();
      this.emitSelection();
      this.hooks.onErase?.(filled);
      return filled;
    });
  }

  // The new filling goes into the item, at its own size. While the item is in the hand it waits for the release; if the
  // item is somewhere else by then, another filling is already on its way.
  async putFill(piece, place, spec, filled, current) {
    const element = await loadDomImage(filled.dataUrl);
    while (current() && this.canvas._currentTransform?.target === piece) await new Promise((resolve) => setTimeout(resolve, 40));
    if (!current()) return false;
    const now = this.placeOfPiece(piece);
    if (now.left !== place.left || now.top !== place.top || now.width !== place.width || now.height !== place.height) return false;
    piece.setElement(element);
    piece.set({ left: place.left, top: place.top, scaleX: 1, scaleY: 1, eraseSpec: { method: spec.method, color: spec.color, stroke: spec.stroke, done: { method: filled.method, hex: filled.hex } } });
    if (piece.eraseWanted === spec) piece.eraseWanted = null;
    piece.erasePlace = place;
    piece.setCoords();
    return true;
  }

  // Erased places from `index` up that lie on one of `places`: what they were filled from has changed.
  erasedOver(index, places) {
    const touch = (a, b) => a.left < b.left + b.width + 4 && b.left < a.left + a.width + 4 && a.top < b.top + b.height + 4 && b.top < a.top + a.height + 4;
    return this.canvas.getObjects().slice(index).filter((object) => object.eraseSpec && places.some((place) => touch(place, this.placeOfPiece(object))));
  }

  async refillOver(index, places, alive) {
    const changed = [...places];
    const all = this.canvas.getObjects().slice(index).filter((object) => object.eraseSpec);
    for (const piece of all) {
      if (!alive()) return;
      const at = this.canvas.getObjects().indexOf(piece);
      if (at < 0 || !this.erasedOver(at, changed).includes(piece)) continue;
      const place = this.placeOfPiece(piece);
      const filled = await this.fillPlace(place, piece.eraseSpec, { below: piece }).catch(() => null);
      if (filled && await this.putFill(piece, place, piece.eraseSpec, filled, () => alive() && this.canvas.getObjects().includes(piece))) changed.push(place);
    }
  }

  // With the eraser pointing at items: what a press would erase is outlined as soon as the pointer rests there.
  aimAt(event) {
    clearTimeout(this.aimTimer);
    const point = event && this.tool === 'erase' && this.eraseMode === 'tap' ? this.scenePoint(event) : null;
    const { aim } = this;
    if (aim && !(point && point.x >= aim.left && point.y >= aim.top && point.x <= aim.left + aim.width && point.y <= aim.top + aim.height)) {
      this.aim = null;
      this.drawEraseLayer();
    }
    if (!point) return;
    this.aimTimer = setTimeout(() => {
      if (this.tool !== 'erase' || this.eraseMode !== 'tap' || this.drawing || this.press) return;
      // On the line of a mark a press chooses the mark.
      this.aim = this.itemUnder(event)?.line ? null : this.itemOfPicture(point, { line: Boolean(event.e.shiftKey) });
      this.drawEraseLayer();
    }, 50);
  }

  // A few words over the part of the picture that is seen now.
  announce(text) {
    const canvas = this.canvas.upperCanvasEl.getBoundingClientRect();
    const seen = this.canvas.wrapperEl.closest('.editor-workspace')?.getBoundingClientRect() || canvas;
    const zoom = this.zoom || 1;
    const middle = (Math.max(canvas.left, seen.left) + Math.min(canvas.right, seen.right)) / 2 - canvas.left;
    this.say(text, { x: middle / zoom, y: (Math.max(canvas.top, seen.top) - canvas.top + 70) / zoom });
  }

  // A few words next to a point of the picture, for a moment.
  say(text, point) {
    clearTimeout(this.noteTimer);
    this.note = { text, left: point.x, top: point.y };
    this.drawEraseLayer();
    this.noteTimer = setTimeout(() => { this.note = null; this.drawEraseLayer(); }, 2400);
  }

  // Over the picture, on the page only (never in a saved picture): while the eraser is the chosen tool, where things were
  // erased and what a press would erase now.
  drawEraseLayer() {
    const on = this.tool === 'erase';
    const zoom = this.zoom || 1;
    const active = this.canvas.getActiveObject();
    const boxes = on ? this.canvas.getObjects().filter((object) => object.eraseSpec && object !== active).map((object) => ({ kind: 'done', left: object.left, top: object.top, width: object.getScaledWidth(), height: object.getScaledHeight() })) : [];
    if (on && this.aim) boxes.push({ kind: 'aim', ...this.aim });
    const note = on && this.note ? { text: this.note.text, left: clamp(this.note.left, 150 / zoom, Math.max(150 / zoom, this.canvas.width - 150 / zoom)), top: Math.max(this.note.top, 46 / zoom) } : null;
    const state = JSON.stringify([zoom, boxes, note]);
    if (state === this.eraseLayerState) return;
    this.eraseLayerState = state;
    const place = (element, { left, top, width, height }) => {
      Object.assign(element.style, { left: `${left * zoom}px`, top: `${top * zoom}px` });
      if (width) Object.assign(element.style, { width: `${width * zoom}px`, height: `${height * zoom}px` });
      return element;
    };
    const children = boxes.map((box) => place(Object.assign(document.createElement('i'), { className: `erase-box ${box.kind}` }), box));
    if (note) children.push(place(Object.assign(document.createElement('span'), { className: 'erase-note', textContent: note.text }), note));
    this.eraseLayer.replaceChildren(...children);
    document.documentElement.dataset.eraseAim = on && this.aim ? [this.aim.left, this.aim.top, this.aim.width, this.aim.height].map(Math.round).join(',') : '';
  }

  async addObscuredRegion(rect, mode) {
    const region = this.cropCanvasRegion(rect, mode);
    const image = await FabricImage.fromURL(region.dataUrl);
    image.set({ left: region.left, top: region.top, originX: 'left', originY: 'top', toolType: mode, objectCaching: false });
    this.canvas.add(image);
  }

  // Dims everything outside the chosen area: one even-odd path = full-canvas rectangle with a rounded hole.
  addSpotlight(rect) {
    const width = this.canvas.width;
    const height = this.canvas.height;
    const x = rect.left;
    const y = rect.top;
    const w = rect.width * (rect.scaleX || 1);
    const h = rect.height * (rect.scaleY || 1);
    const r = Math.min(16, w / 4, h / 4);
    const hole = `M ${x + r} ${y} H ${x + w - r} Q ${x + w} ${y} ${x + w} ${y + r} V ${y + h - r} Q ${x + w} ${y + h} ${x + w - r} ${y + h} H ${x + r} Q ${x} ${y + h} ${x} ${y + h - r} V ${y + r} Q ${x} ${y} ${x + r} ${y} Z`;
    const spotlight = new Path(`M 0 0 H ${width} V ${height} H 0 Z ${hole}`, {
      left: 0, top: 0, originX: 'left', originY: 'top', fill: 'rgba(0, 0, 0, 0.55)', fillRule: 'evenodd', stroke: null, objectCaching: false,
      lockMovementX: true, lockMovementY: true, lockScalingX: true, lockScalingY: true, lockRotation: true, hasControls: false
    });
    spotlight.toolType = 'spotlight';
    this.canvas.add(spotlight);
  }

  async addMagnifier(rect) {
    const region = this.cropCanvasRegion(rect);
    const image = await FabricImage.fromURL(region.dataUrl);
    image.set({ left: region.left, top: region.top, originX: 'left', originY: 'top', scaleX: 1.35, scaleY: 1.35, shadow: new Shadow({ color: '#0008', blur: 18, offsetX: 3, offsetY: 5 }), toolType: 'magnify' });
    const border = new Rect({ left: 0, top: 0, width: region.width, height: region.height, fill: 'transparent', stroke: this.style.stroke, strokeWidth: this.style.strokeWidth, selectable: false, evented: false });
    const group = new Group([image, border], { left: region.left, top: region.top, originX: 'left', originY: 'top' });
    group.toolType = 'magnify';
    this.canvas.add(group);
  }

  cropTo(rect) {
    this.cropping = this.eraseJob(() => this.cropNow(rect)).finally(() => { this.cropping = null; });
    return this.cropping;
  }

  async cropNow(rect) {
    const region = this.cropCanvasRegion(rect, 'normal', { erased: false });
    const oldBackground = this.backgroundObject;
    const annotations = this.canvas.getObjects().filter((object) => object !== oldBackground);
    // Detach first: re-adding objects that are still on the canvas duplicates them.
    this.canvas.discardActiveObject();
    if (annotations.length) this.canvas.remove(...annotations);
    const key = this.rememberBackground(region.dataUrl);
    await this.setBackground(key);
    annotations.forEach((object) => {
      object.set({ left: object.left - region.left, top: object.top - region.top });
      object.setCoords();
      this.dressErase(object);
      const bounds = object.getBoundingRect();
      if (bounds.left + bounds.width >= 0 && bounds.top + bounds.height >= 0 && bounds.left <= region.width && bounds.top <= region.height) this.canvas.add(object);
    });
    this.canvas.moveObjectTo(this.backgroundObject, 0);
    this.fitToViewport();
    this.pushHistory();
  }

  async addOverlay(dataUrl) {
    const image = await FabricImage.fromURL(dataUrl);
    const maxWidth = this.canvas.width * .35;
    if (image.width > maxWidth) image.scale(maxWidth / image.width);
    image.set({ left: this.canvas.width / 2, top: this.canvas.height / 2, originX: 'center', originY: 'center', toolType: 'image' });
    this.canvas.add(image);
    this.canvas.setActiveObject(image);
    this.pushHistory();
  }

  // The current background as PNG (after any crop, without what was erased); OCR enlargement happens in the main process.
  backgroundForOcr() {
    const erased = this.canvas.getObjects().some((object) => object.toolType === 'erase');
    if (!erased) return { dataUrl: this.backgrounds.get(this.currentBackgroundKey), scale: 1 };
    const { naturalWidth, naturalHeight } = this.backgroundImageElement;
    return { dataUrl: this.pictureRegion(0, 0, naturalWidth, naturalHeight).toDataURL('image/png'), scale: 1 };
  }

  addRedactions(regions, scale = 1) {
    const rects = regions.map((region) => new Rect({
      left: region.left / scale, top: region.top / scale, width: region.width / scale, height: region.height / scale,
      originX: 'left', originY: 'top', fill: '#000000', stroke: '#000000', strokeWidth: 0, objectCaching: false
    }));
    rects.forEach((rect) => { rect.toolType = 'redact'; rect.secureRedaction = true; });
    if (!rects.length) return 0;
    this.canvas.add(...rects);
    this.canvas.requestRenderAll();
    this.pushHistory();
    return rects.length;
  }

  annotationsJson() {
    // canvas.toObject realizes multi-selection transforms; per-object toObject would store selection-relative positions.
    return this.canvas.toObject(CUSTOM_PROPERTIES).objects.filter((object) => object.dataRole !== 'background');
  }

  snapshot() { return JSON.stringify({ backgroundKey: this.currentBackgroundKey, objects: this.annotationsJson(), counter: this.counter }); }

  pushHistory(force = false) {
    if (this.restoring) return;
    const snapshot = this.snapshot();
    if (!force && this.history[this.historyIndex] === snapshot) return;
    this.history.splice(this.historyIndex + 1);
    this.history.push(snapshot);
    if (this.history.length > 60) this.history.shift();
    this.historyIndex = this.history.length - 1;
    this.hooks.onHistory?.({ canUndo: this.historyIndex > 0, canRedo: false, length: this.history.length });
  }

  // `again`: the step that is current now, as it was when it was made (drops changes that are not a step yet).
  async restoreHistory(index, { again = false } = {}) {
    if (index < 0 || index >= this.history.length || (index === this.historyIndex && !again)) return;
    // Filling that is still being worked on belongs to what is being undone.
    this.turn += 1;
    this.lastErase = null;
    this.cancelPress();
    this.restoring = true;
    let finished;
    this.restored = new Promise((resolve) => { finished = resolve; });
    try {
      const snapshot = JSON.parse(this.history[index]);
      this.canvas.discardActiveObject();
      this.canvas.getObjects().filter((object) => object !== this.backgroundObject).forEach((object) => this.canvas.remove(object));
      if (snapshot.backgroundKey !== this.currentBackgroundKey) {
        await this.setBackground(snapshot.backgroundKey);
        this.fitToViewport();
      }
      const objects = await util.enlivenObjects(snapshot.objects || []);
      objects.forEach((object) => this.dressErase(object));
      this.canvas.add(...objects);
      this.canvas.moveObjectTo(this.backgroundObject, 0);
      this.counter = snapshot.counter || 1;
      this.historyIndex = index;
      this.canvas.requestRenderAll();
      this.hooks.onHistory?.({ canUndo: index > 0, canRedo: index < this.history.length - 1, length: this.history.length });
    } finally { this.restoring = false; finished(); }
  }

  undo() { return this.walk(-1); }
  redo() { return this.walk(1); }

  // Steps that are asked for quickly are made one after the other, each from where the one before it ended. While a place
  // is still being filled, undo drops just that.
  walk(by) {
    this.walking = this.walking.then(async () => {
      await this.cropping;
      const unfinished = this.erasing > 0 && this.jobTurn === this.turn;
      return by < 0 && unfinished ? this.restoreHistory(this.historyIndex, { again: true }) : this.restoreHistory(this.historyIndex + by);
    }).catch(() => {});
    return this.walking;
  }

  deleteSelected() {
    const active = this.canvas.getActiveObjects();
    if (!active.length) return;
    const objects = this.canvas.getObjects();
    const erased = active.filter((object) => object.eraseSpec);
    const places = erased.map((object) => this.placeOfPiece(object));
    const lowest = Math.min(...erased.map((object) => objects.indexOf(object)));
    active.forEach((object) => this.canvas.remove(object));
    this.canvas.discardActiveObject();
    this.canvas.requestRenderAll();
    // What was erased is back. Places erased over it later were filled from it, and are filled again.
    if (!erased.length || !this.erasedOver(lowest, places).length) return this.pushHistory();
    this.eraseJob(async (alive) => {
      await this.refillOver(lowest, places, alive);
      if (alive()) { this.canvas.requestRenderAll(); this.pushHistory(); }
    });
  }

  async duplicateSelected() {
    const active = this.canvas.getActiveObject();
    if (!active) return;
    const clone = await active.clone(CUSTOM_PROPERTIES);
    clone.set({ left: active.left + 24, top: active.top + 24 });
    this.canvas.add(clone);
    if (clone.eraseSpec) return this.settleErase(clone);
    this.canvas.setActiveObject(clone);
    this.pushHistory();
  }

  // A copied erased place: under the marks like the others, and filled from the background where it is now.
  settleErase(piece) {
    this.dressErase(piece);
    this.canvas.moveObjectTo(piece, this.eraseTop(piece));
    this.canvas.setActiveObject(piece);
    return this.refillErase(piece);
  }

  isEditingText() { return Boolean(this.canvas.getActiveObject()?.isEditing); }

  selectAll() {
    const objects = this.canvas.getObjects().filter((object) => object !== this.backgroundObject && object.selectable !== false && object.toolType !== 'erase');
    if (!objects.length) return false;
    this.setTool('select');
    this.canvas.discardActiveObject();
    this.canvas.setActiveObject(objects.length === 1 ? objects[0] : new ActiveSelection(objects, { canvas: this.canvas }));
    this.canvas.requestRenderAll();
    return true;
  }

  async copySelected() {
    const active = this.canvas.getActiveObject();
    if (!active) return false;
    this.clipboardObject = await active.clone(CUSTOM_PROPERTIES);
    return true;
  }

  async pasteCopied() {
    if (!this.clipboardObject) return false;
    const clone = await this.clipboardObject.clone(CUSTOM_PROPERTIES);
    this.canvas.discardActiveObject();
    clone.set({ left: clone.left + 24, top: clone.top + 24 });
    if (clone instanceof ActiveSelection) {
      clone.canvas = this.canvas;
      clone.forEachObject((object) => this.canvas.add(object));
      clone.setCoords();
    } else this.canvas.add(clone);
    this.clipboardObject.set({ left: this.clipboardObject.left + 24, top: this.clipboardObject.top + 24 });
    if (clone.eraseSpec) { await this.settleErase(clone); return true; }
    this.canvas.setActiveObject(clone);
    this.canvas.requestRenderAll();
    this.pushHistory();
    return true;
  }

  nudgeSelected(dx, dy) {
    const active = this.canvas.getActiveObject();
    if (!active || active.isEditing) return false;
    active.set({ left: active.left + dx, top: active.top + dy });
    active.setCoords();
    this.canvas.requestRenderAll();
    clearTimeout(this.nudgeHistoryTimer);
    this.nudgeHistoryTimer = setTimeout(() => (active.eraseSpec ? this.refillErase(active) : this.pushHistory()), 350);
    return true;
  }

  hasSelection() { return Boolean(this.canvas.getActiveObject()); }

  // Marks are ordered among themselves; erased places stay under all of them, right above the background.
  moveLayer(direction) {
    const chosen = this.canvas.getActiveObjects().filter((object) => object.toolType !== 'erase');
    if (!chosen.length) return;
    const items = this.canvas.getObjects().filter((object) => chosen.includes(object));
    // Several together keep their order among themselves.
    const down = direction === 'back' || direction === 'backward';
    for (const item of direction === 'back' || direction === 'forward' ? items.reverse() : items) {
      const objects = this.canvas.getObjects();
      const current = objects.indexOf(item);
      const last = objects.length - 1;
      const lowest = Math.min(last, this.eraseTop(item));
      const step = down ? current - 1 : current + 1;
      if ((direction === 'forward' || direction === 'backward') && chosen.includes(objects[step])) continue;
      this.canvas.moveObjectTo(item, clamp(direction === 'front' ? last : direction === 'back' ? lowest : step, lowest, last));
    }
    this.canvas.requestRenderAll();
    this.pushHistory();
  }

  alignSelected(axis) {
    const active = this.canvas.getActiveObject();
    if (!active) return;
    if (axis === 'horizontal') this.canvas.centerObjectH(active);
    if (axis === 'vertical') this.canvas.centerObjectV(active);
    active.setCoords();
    this.canvas.requestRenderAll();
    if (active.eraseSpec) return void this.refillErase(active);
    this.pushHistory();
  }

  setSnap(enabled) { this.snap = Boolean(enabled); }

  exportDataUrl() {
    this.canvas.discardActiveObject();
    this.canvas.requestRenderAll();
    return this.canvas.toDataURL({ format: 'png', multiplier: 1, enableRetinaScaling: false });
  }

  serializeProject(sourcePath) {
    return {
      schemaVersion: 1,
      sourcePath,
      width: this.canvas.width,
      height: this.canvas.height,
      objects: this.annotationsJson(),
      backgroundDataUrl: this.backgrounds.get(this.currentBackgroundKey),
      savedAt: new Date().toISOString()
    };
  }

  stats() {
    const objects = this.canvas.getObjects().filter((object) => object !== this.backgroundObject && !object.excludeFromExport);
    return { width: this.canvas.width, height: this.canvas.height, objects: objects.length, secureRedactions: objects.filter((object) => object.secureRedaction).length, history: this.history.length, zoom: this.zoom, tool: this.tool };
  }

  dispose() {
    this.turn += 1;
    this.cancelPress();
    [this.aimTimer, this.noteTimer, this.styleHistoryTimer, this.nudgeHistoryTimer].forEach(clearTimeout);
    this.canvas.dispose();
  }
}

window.AurumImageEditorEngine = AurumImageEditorEngine;
