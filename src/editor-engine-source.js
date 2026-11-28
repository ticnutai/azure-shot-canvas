import {
  ActiveSelection, Canvas, Circle, Ellipse, FabricImage, Group, IText, Line,
  Path, PencilBrush, Polygon, Polyline, Rect, Shadow, Textbox, Triangle, util
} from 'fabric';
import smartErase from './smart-erase.js';

// Lock flags are listed so a spotlight stays fixed in place after undo/redo restores it from JSON.
const CUSTOM_PROPERTIES = ['dataRole', 'toolType', 'secureRedaction', 'lockMovementX', 'lockMovementY', 'lockScalingX', 'lockScalingY', 'lockRotation', 'hasControls'];
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
// Items that cover an area: a press with a drawing tool draws over them (they are chosen with the choosing tool).
const AREA_TOOLS = new Set(['spotlight', 'blur', 'pixelate', 'redact', 'magnify', 'highlight']);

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
    this.canvas = new Canvas(canvasElement, { preserveObjectStacking: true, selection: true, fireRightClick: true, stopContextMenu: true, enableRetinaScaling: false });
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
    this.bindEvents();
  }

  bindEvents() {
    this.canvas.on('selection:created', () => this.emitSelection());
    this.canvas.on('selection:updated', () => this.emitSelection());
    this.canvas.on('selection:cleared', () => this.emitSelection());
    this.canvas.on('object:modified', (event) => {
      if (this.snap && event.target) {
        event.target.set({ left: Math.round(event.target.left / this.gridSize) * this.gridSize, top: Math.round(event.target.top / this.gridSize) * this.gridSize });
        event.target.setCoords();
      }
      this.pushHistory();
    });
    this.canvas.on('text:editing:exited', ({ target }) => {
      if (target && !target.text.trim()) this.canvas.remove(target);
      this.pushHistory();
    });
    // The erasing brush: its stroke is only a guide; the place it covered is erased, and the stroke goes.
    this.canvas.on('path:created', ({ path }) => {
      if (this.tool !== 'erase-brush' || !path) return;
      this.canvas.remove(path);
      const points = this.brushPoints || [];
      this.brushPoints = null;
      this.eraseStroke(points, this.canvas.freeDrawingBrush?.width || 24).catch(() => {});
    });
    this.canvas.on('mouse:down:before', (event) => this.grabUnderPointer(event));
    this.canvas.on('mouse:down', (event) => this.pointerDown(event));
    this.canvas.on('mouse:move', (event) => this.pointerMove(event));
    this.canvas.on('mouse:up', (event) => this.pointerUp(event));
    this.canvas.upperCanvasEl.addEventListener('dblclick', () => { if (this.tool === 'polygon') this.finishPolygon(); });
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
      text: object.text || ''
    } : null);
  }

  async load(dataUrl, project = null) {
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
    this.canvas.requestRenderAll();
    this.hooks.onZoom?.(this.zoom);
  }

  zoomBy(factor) { this.setZoom(this.zoom * factor); }

  applyStyle(object, patch) {
    const kind = object.toolType || object.type;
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

  setTool(tool) {
    if (this.tool === 'polygon' && tool !== 'polygon') this.finishPolygon();
    this.tool = tool;
    this.canvas.isDrawingMode = ['pen', 'highlighter', 'erase-brush'].includes(tool);
    this.canvas.selection = tool === 'select';
    this.canvas.skipTargetFind = tool !== 'select';
    if (this.canvas.isDrawingMode) {
      const brush = new PencilBrush(this.canvas);
      brush.color = tool === 'highlighter' ? `${this.style.stroke}66` : this.style.stroke;
      brush.width = tool === 'highlighter' ? this.style.strokeWidth * 4 : this.style.strokeWidth;
      if (tool === 'erase-brush') { brush.color = '#ff2d7a66'; brush.width = Math.max(18, this.style.strokeWidth * 4); }
      this.canvas.freeDrawingBrush = brush;
    }
    this.canvas.defaultCursor = tool === 'select' ? 'default' : tool === 'pan' ? 'grab' : 'crosshair';
    this.hooks.onTool?.(tool);
  }

  scenePoint(event) {
    return this.canvas.getScenePoint ? this.canvas.getScenePoint(event.e) : this.canvas.getPointer(event.e);
  }

  baseOptions(extra = {}) {
    return { stroke: this.style.stroke, fill: this.style.fill, strokeWidth: this.style.strokeWidth, opacity: this.style.opacity, objectCaching: false, ...extra };
  }

  // An item drawn earlier, under the pointer, that a press grabs from any drawing tool (it is not drawn over): found by
  // its painted pixels, so the inside of an empty box or circle is still free to draw in. Areas (dimming, blur,
  // blackout, magnifier, pictures) are grabbed only with the choosing tool.
  markUnder(event) {
    if (!event?.e) return null;
    const active = this.canvas.getActiveObject();
    const viewport = this.canvas.getViewportPoint(event.e);
    if (active && !active.isEditing && active.findControl?.(viewport)) return active;
    const point = this.scenePoint(event);
    const reach = Math.max(3, Math.min(30, Math.round(8 / (this.zoom || 1))));
    const previous = this.canvas.targetFindTolerance;
    if (previous !== reach) this.canvas.setTargetFindTolerance(reach);
    try {
      const objects = this.canvas.getObjects();
      for (let index = objects.length - 1; index >= 0; index -= 1) {
        const object = objects[index];
        if (object === this.backgroundObject || object === this.polygonPreview || !object.selectable || !object.visible) continue;
        if (AREA_TOOLS.has(object.toolType) || object.secureRedaction || (object instanceof FabricImage)) continue;
        const box = object.getBoundingRect();
        if (point.x < box.left - reach || point.y < box.top - reach || point.x > box.left + box.width + reach || point.y > box.top + box.height + reach) continue;
        if (!this.canvas.isTargetTransparent(object, viewport.x, viewport.y)) return object;
      }
    } finally {
      if (previous !== reach) this.canvas.setTargetFindTolerance(previous || 0);
    }
    return null;
  }

  // Pressing on an earlier item with a drawing tool: for this one press the editor behaves as the choosing tool on
  // that item alone (moved by dragging, stretched by its handles); on release the tool is as it was.
  grabUnderPointer(event) {
    if (this.grab || this.drawing || this.brushPoints || ['select', 'pan'].includes(this.tool) || this.polygonPoints.length || event.e?.button) return;
    const target = this.markUnder(event);
    // For checks: what the last press with a drawing tool grabbed.
    if (typeof document !== 'undefined') document.documentElement.dataset.editorGrab = target?.toolType || 'none';
    if (!target) return;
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
    this.canvas.isDrawingMode = ['pen', 'highlighter', 'erase-brush'].includes(this.tool);
    this.canvas.selection = this.tool === 'select';
    this.canvas.skipTargetFind = this.tool !== 'select';
    return true;
  }

  pointerDown(event) {
    if (this.grab) return;
    if (this.tool === 'erase-brush') { this.brushPoints = [this.scenePoint(event)]; return; }
    if (this.canvas.isDrawingMode || this.tool === 'select') return;
    const point = this.scenePoint(event);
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
    if (this.tool === 'erase') object.set({ fill: 'rgba(255,45,122,0.12)', stroke: '#ff2d7a', strokeWidth: 2, strokeDashArray: [6, 4], opacity: 1 });
    this.drawing = { start: point, object };
    this.canvas.add(object);
  }

  pointerMove(event) {
    if (this.brushPoints && this.tool === 'erase-brush') { this.brushPoints.push(this.scenePoint(event)); return; }
    // Over an earlier item with a drawing tool: the moving cursor says a press will grab it.
    if (!this.drawing && !this.grab && !['select', 'pan'].includes(this.tool) && !event.e?.buttons) {
      const over = Boolean(this.markUnder(event));
      if (over !== Boolean(this.hoveringMark)) this.hoveringMark = over;
      if (over) this.canvas.upperCanvasEl.style.cursor = 'move';
    }
    if (!this.drawing) return;
    const { start, object } = this.drawing;
    const point = this.constrainPoint(start, this.scenePoint(event), event.e?.shiftKey, object instanceof Line);
    this.drawing.end = point;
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
    if (this.releaseGrab()) return;
    // The erasing brush keeps its own history step (see eraseArea).
    if (this.tool === 'erase-brush') return;
    if (this.canvas.isDrawingMode) {
      setTimeout(() => this.pushHistory(), 0);
      return;
    }
    if (!this.drawing) return;
    const { start, object } = this.drawing;
    const end = this.drawing.end || this.scenePoint(event);
    this.drawing = null;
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
    } else if (object.toolType === 'erase') {
      this.canvas.remove(object);
      await this.eraseRect(object);
      return;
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

  cropCanvasRegion(rect, mode = 'normal') {
    const left = clamp(Math.round(rect.left), 0, this.backgroundImageElement.naturalWidth - 1);
    const top = clamp(Math.round(rect.top), 0, this.backgroundImageElement.naturalHeight - 1);
    const width = clamp(Math.round(rect.width * (rect.scaleX || 1)), 1, this.backgroundImageElement.naturalWidth - left);
    const height = clamp(Math.round(rect.height * (rect.scaleY || 1)), 1, this.backgroundImageElement.naturalHeight - top);
    const output = document.createElement('canvas');
    output.width = width;
    output.height = height;
    const context = output.getContext('2d');
    if (mode === 'pixelate') {
      const tiny = document.createElement('canvas');
      tiny.width = Math.max(1, Math.round(width / 14));
      tiny.height = Math.max(1, Math.round(height / 14));
      tiny.getContext('2d').drawImage(this.backgroundImageElement, left, top, width, height, 0, 0, tiny.width, tiny.height);
      context.imageSmoothingEnabled = false;
      context.drawImage(tiny, 0, 0, width, height);
    } else if (mode === 'blur') {
      // A plain blur fades to transparent at the edges, which let the original text show through.
      // Blur a padded copy over a coarse pixelated base so every output pixel is opaque and obscured.
      const pad = 28;
      const tiny = document.createElement('canvas');
      tiny.width = Math.max(1, Math.round(width / 10));
      tiny.height = Math.max(1, Math.round(height / 10));
      tiny.getContext('2d').drawImage(this.backgroundImageElement, left, top, width, height, 0, 0, tiny.width, tiny.height);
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
      context.drawImage(this.backgroundImageElement, left, top, width, height, 0, 0, width, height);
    }
    return { dataUrl: output.toDataURL('image/png'), left, top, width, height };
  }

  // ---- Smart erase: what is in the place goes, and the place is filled from the background around it ----------------
  // The result is a picture of its own right above the background (under every mark), so it can be moved, deleted or
  // undone like anything else. Earlier erases count as background for a later one.
  async eraseArea(box, paintMask) {
    const source = this.backgroundImageElement;
    if (!source) return null;
    const options = this.hooks.getEraseOptions?.() || {};
    // Artificial intelligence sees more of the picture around the place, to know what belongs there.
    const wantsAi = options.method === 'ai' || (options.method !== 'solid' && options.method !== 'lines' && options.method !== 'smooth' && options.aiReady);
    const pad = wantsAi ? Math.round(clamp(Math.max(box.width, box.height) * 0.75, 48, 400)) : 24;
    const fullWidth = source.naturalWidth;
    const fullHeight = source.naturalHeight;
    const left = clamp(Math.floor(box.left) - pad, 0, fullWidth - 1);
    const top = clamp(Math.floor(box.top) - pad, 0, fullHeight - 1);
    const width = clamp(Math.ceil(box.left + box.width) + pad, left + 1, fullWidth) - left;
    const height = clamp(Math.ceil(box.top + box.height) + pad, top + 1, fullHeight) - top;
    if (width < 3 || height < 3) return null;
    const work = document.createElement('canvas');
    work.width = width;
    work.height = height;
    const context = work.getContext('2d', { willReadFrequently: true });
    context.drawImage(source, left, top, width, height, 0, 0, width, height);
    for (const object of this.canvas.getObjects()) {
      if (object.toolType === 'erase' && object.getElement) context.drawImage(object.getElement(), object.left - left, object.top - top);
    }
    const image = context.getImageData(0, 0, width, height);
    const mask = smartErase.growMask(paintMask(width, height, left, top), width, height, 2);
    // Automatic: artificial intelligence (when its model is here) only where the plain ways fall short — a busy picture.
    const plan = smartErase.analyze(image, mask);
    if (!plan) return null;
    const useAi = this.hooks.aiInpaint && (options.method === 'ai' || (wantsAi && plan.method === 'smooth'));
    let result;
    try {
      result = useAi ? { ...(await this.hooks.aiInpaint(image, mask)), detected: plan.method } : smartErase.erase(image, mask, options);
    } catch (error) {
      this.hooks.onEraseError?.(error);
      return null;
    }
    if (!result) return null;
    for (let index = 0; index < mask.length; index += 1) if (!mask[index]) image.data[index * 4 + 3] = 0;
    context.putImageData(image, 0, 0);
    const piece = await FabricImage.fromURL(work.toDataURL('image/png'));
    piece.set({ left, top, originX: 'left', originY: 'top', toolType: 'erase', objectCaching: false });
    this.canvas.add(piece);
    const under = this.backgroundObject ? this.canvas.getObjects().indexOf(this.backgroundObject) + 1 : 0;
    this.canvas.moveObjectTo?.(piece, under);
    this.canvas.requestRenderAll();
    this.pushHistory();
    this.hooks.onErase?.(result);
    return result;
  }

  eraseRect(rect) {
    const box = { left: rect.left, top: rect.top, width: rect.width * (rect.scaleX || 1), height: rect.height * (rect.scaleY || 1) };
    return this.eraseArea(box, (width, height, left, top) => smartErase.rectMask(width, height, { x: box.left - left, y: box.top - top, width: box.width, height: box.height }));
  }

  eraseStroke(points, brushWidth) {
    if (!points.length) return Promise.resolve(null);
    const half = brushWidth / 2;
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const box = { left: Math.min(...xs) - half, top: Math.min(...ys) - half, width: Math.max(...xs) - Math.min(...xs) + brushWidth, height: Math.max(...ys) - Math.min(...ys) + brushWidth };
    return this.eraseArea(box, (width, height, left, top) => {
      const paint = document.createElement('canvas');
      paint.width = width;
      paint.height = height;
      const pen = paint.getContext('2d', { willReadFrequently: true });
      pen.strokeStyle = '#000';
      pen.fillStyle = '#000';
      pen.lineWidth = brushWidth;
      pen.lineCap = 'round';
      pen.lineJoin = 'round';
      pen.beginPath();
      points.forEach((point, index) => (index ? pen.lineTo(point.x - left, point.y - top) : pen.moveTo(point.x - left, point.y - top)));
      if (points.length === 1) { pen.arc(points[0].x - left, points[0].y - top, half, 0, Math.PI * 2); pen.fill(); } else pen.stroke();
      const alpha = pen.getImageData(0, 0, width, height).data;
      const mask = new Uint8Array(width * height);
      for (let index = 0; index < mask.length; index += 1) mask[index] = alpha[index * 4 + 3] > 40 ? 1 : 0;
      return mask;
    });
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

  async cropTo(rect) {
    const region = this.cropCanvasRegion(rect);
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
      const bounds = object.getBoundingRect();
      if (bounds.left + bounds.width >= 0 && bounds.top + bounds.height >= 0 && bounds.left <= region.width && bounds.top <= region.height) this.canvas.add(object);
    });
    this.canvas.moveObjectTo(this.backgroundObject, 0);
    this.fitToViewport();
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

  // The current background as PNG (after any crop); OCR enlargement happens in the main process.
  backgroundForOcr() {
    return { dataUrl: this.backgrounds.get(this.currentBackgroundKey), scale: 1 };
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

  async restoreHistory(index) {
    if (index < 0 || index >= this.history.length || index === this.historyIndex) return;
    this.restoring = true;
    try {
      const snapshot = JSON.parse(this.history[index]);
      this.canvas.discardActiveObject();
      this.canvas.getObjects().filter((object) => object !== this.backgroundObject).forEach((object) => this.canvas.remove(object));
      if (snapshot.backgroundKey !== this.currentBackgroundKey) await this.setBackground(snapshot.backgroundKey);
      const objects = await util.enlivenObjects(snapshot.objects || []);
      this.canvas.add(...objects);
      this.canvas.moveObjectTo(this.backgroundObject, 0);
      this.counter = snapshot.counter || 1;
      this.historyIndex = index;
      this.canvas.requestRenderAll();
      this.hooks.onHistory?.({ canUndo: index > 0, canRedo: index < this.history.length - 1, length: this.history.length });
    } finally { this.restoring = false; }
  }

  undo() { return this.restoreHistory(this.historyIndex - 1); }
  redo() { return this.restoreHistory(this.historyIndex + 1); }

  deleteSelected() {
    const active = this.canvas.getActiveObjects();
    if (!active.length) return;
    active.forEach((object) => this.canvas.remove(object));
    this.canvas.discardActiveObject();
    this.canvas.requestRenderAll();
    this.pushHistory();
  }

  async duplicateSelected() {
    const active = this.canvas.getActiveObject();
    if (!active) return;
    const clone = await active.clone(CUSTOM_PROPERTIES);
    clone.set({ left: active.left + 24, top: active.top + 24 });
    this.canvas.add(clone);
    this.canvas.setActiveObject(clone);
    this.pushHistory();
  }

  isEditingText() { return Boolean(this.canvas.getActiveObject()?.isEditing); }

  selectAll() {
    const objects = this.canvas.getObjects().filter((object) => object !== this.backgroundObject && object.selectable !== false);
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
    this.nudgeHistoryTimer = setTimeout(() => this.pushHistory(), 350);
    return true;
  }

  hasSelection() { return Boolean(this.canvas.getActiveObject()); }

  moveLayer(direction) {
    const active = this.canvas.getActiveObject();
    if (!active) return;
    const current = this.canvas.getObjects().indexOf(active);
    const target = direction === 'front' ? this.canvas.getObjects().length - 1 : direction === 'back' ? 1 : direction === 'forward' ? current + 1 : current - 1;
    this.canvas.moveObjectTo(active, clamp(target, 1, this.canvas.getObjects().length - 1));
    this.canvas.requestRenderAll();
    this.pushHistory();
  }

  alignSelected(axis) {
    const active = this.canvas.getActiveObject();
    if (!active) return;
    if (axis === 'horizontal') active.set('left', (this.canvas.width - active.getScaledWidth()) / 2);
    if (axis === 'vertical') active.set('top', (this.canvas.height - active.getScaledHeight()) / 2);
    active.setCoords();
    this.canvas.requestRenderAll();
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
    const objects = this.canvas.getObjects().filter((object) => object !== this.backgroundObject);
    return { width: this.canvas.width, height: this.canvas.height, objects: objects.length, secureRedactions: objects.filter((object) => object.secureRedaction).length, history: this.history.length, zoom: this.zoom, tool: this.tool };
  }

  dispose() { this.canvas.dispose(); }
}

window.AurumImageEditorEngine = AurumImageEditorEngine;
