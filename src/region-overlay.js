// Full-screen region picker over a frozen image of one screen. Everything here is in screen points relative to
// this screen. After a selection the user can mark it up right here (arrow, box, pen, text, blur, numbers) and
// then save, copy, open the full editor or copy the text in it. Without marks the picture is cut by the main
// process from the untouched frozen image; with marks this page renders it at full resolution.
(() => {
  const api = window.regionApi;
  const geometry = window.AurumRegion;
  const markup = window.AurumMarkup;
  const shapeEdit = window.AurumShapeEdit;
  const eraser = window.AurumSmartErase;
  const $ = (selector) => document.querySelector(selector);
  const frozen = $('#frozen');
  const marks = $('#marks');
  const loupe = $('#loupe');
  const loupeCanvas = $('#loupe-canvas');
  const loupeInfo = $('#loupe-info');
  const sizeLabel = $('#size-label');
  const hint = $('#hint');
  const toolbar = $('#toolbar');
  const textInput = $('#text-input');
  const root = document.documentElement;
  const VEIL = 'rgba(4, 10, 20, 0.48)';
  const GOLD = '#f5bd46';
  const LOUPE_ZOOM = 8;
  const HANDLE = 7;
  const SHAPE_HANDLE = 9;
  const HOLD = 350; // a press this long on a mark's line (milliseconds) takes hold of the mark (the same in the editor)
  const HINTS = {
    capture: ['גררו לבחירת אזור', 'לחיצה על חלון או על חלק ממנו מצלמת אותו (שיפט: החלון כולו)', 'אנטר האזור הקודם', 'רווח המסך כולו', 'C קוד הצבע', 'אסקייפ ביטול'],
    record: ['גררו לבחירת אזור להקלטה', 'לחיצה על חלון מקליטה אותו', 'רווח המסך כולו', 'אסקייפ ביטול'],
    ocr: ['גררו סביב הטקסט להעתקה', 'לחיצה על חלון או על חלק ממנו', 'אסקייפ ביטול'],
    color: ['לחיצה על נקודה במסך מעתיקה את קוד הצבע שלה', 'אסקייפ ביטול'],
    scroll: ['בחרו את האזור שנגלל — התוכנה תגלול ותחבר לבד', 'לחיצה על חלק בחלון בוחרת אותו', 'אסקייפ ביטול']
  };

  let session = null; // { displayId, width, height, scale, windows, last, purpose, markup }
  let pointer = null;
  let dragStart = null;
  let dragEnd = null;
  let finished = false;
  let frame = 0;
  // Edit mode (after a selection, when quick marks are on).
  let selected = null;
  let tool = 'move';
  let color = markup.COLORS[0];
  let shapes = [];
  let drawing = null;
  let adjusting = null; // { kind: 'move' | handle name, start, rect }
  let activeShape = null; // the current mark: colour, thickness, the arrow keys and Delete go to it
  let chosen = false; // the current mark was chosen on purpose and shows its handles (a mark just drawn does not)
  let changingShape = null; // { kind: 'move' | handle name, start, base, before }
  let press = null; // a press on a mark with a drawing tool, until it is clear what it is: { mark, start, point, time, tap, drag, timer }
  let held = null; // the same press after it took hold of the mark, until the mark really moves
  let aim = null; // erasing by a click: the place of the item under the pointer, shown before the click
  let onToolbar = false; // the pointer is over the toolbar (which may cover part of the chosen area)
  let history = []; // the marks as they were before each change, for undo
  let shiftHeld = false;

  const screenBounds = () => ({ x: 0, y: 0, width: session.width, height: session.height });
  const hoveredTarget = () => {
    if (!pointer || dragStart || selected) return null;
    const rect = geometry.targetAt(session.windows, pointer, { wholeWindow: shiftHeld });
    return rect ? geometry.clipRect(rect, screenBounds()) : null;
  };
  const dragSelection = () => (dragStart && dragEnd && geometry.isDrag(dragStart, dragEnd) ? geometry.rectFromPoints(dragStart, dragEnd) : null);
  const inside = (point, rect) => point.x >= rect.x && point.y >= rect.y && point.x <= rect.x + rect.width && point.y <= rect.y + rect.height;
  const clampToSelection = (point) => ({ x: Math.min(Math.max(selected.x, point.x), selected.x + selected.width), y: Math.min(Math.max(selected.y, point.y), selected.y + selected.height) });

  // The magnifier reads this picture on every frame: kept in ordinary memory, where a read does not stall on the graphics card.
  const frozenContext = () => frozen.getContext('2d', { willReadFrequently: true });

  function drawFrozen(image) {
    frozen.width = image.width;
    frozen.height = image.height;
    // The main process sends raw BGRA pixels (lossless and far faster than encoding a PNG); canvas wants RGBA.
    const pixels = new Uint8ClampedArray(image.bitmap.buffer, image.bitmap.byteOffset, image.bitmap.byteLength);
    for (let index = 0; index < pixels.length; index += 4) {
      const blue = pixels[index];
      pixels[index] = pixels[index + 2];
      pixels[index + 2] = blue;
      pixels[index + 3] = 255;
    }
    frozenContext().putImageData(new ImageData(pixels, image.width, image.height), 0, 0);
  }

  const handlesOf = (rect) => {
    const midX = rect.x + rect.width / 2;
    const midY = rect.y + rect.height / 2;
    const right = rect.x + rect.width;
    const bottom = rect.y + rect.height;
    return { nw: [rect.x, rect.y], n: [midX, rect.y], ne: [right, rect.y], e: [right, midY], se: [right, bottom], s: [midX, bottom], sw: [rect.x, bottom], w: [rect.x, midY] };
  };
  const handleAt = (point) => {
    if (!selected || tool !== 'move') return null;
    return Object.entries(handlesOf(selected)).find(([, [x, y]]) => Math.abs(point.x - x) <= HANDLE + 2 && Math.abs(point.y - y) <= HANDLE + 2)?.[0] || null;
  };

  function drawMarks() {
    frame = 0;
    if (!session) return;
    const ratio = window.devicePixelRatio || 1;
    if (marks.width !== Math.round(session.width * ratio)) {
      marks.width = Math.round(session.width * ratio);
      marks.height = Math.round(session.height * ratio);
    }
    const context = marks.getContext('2d');
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, session.width, session.height);
    const focus = selected || dragSelection() || hoveredTarget();
    // Dim everything except the area that would be captured right now.
    context.beginPath();
    context.rect(0, 0, session.width, session.height);
    if (focus) context.rect(focus.x, focus.y, focus.width, focus.height);
    context.fillStyle = VEIL;
    context.fill('evenodd');
    if (selected) {
      context.save();
      context.beginPath();
      context.rect(selected.x, selected.y, selected.width, selected.height);
      context.clip();
      const scale = session.scale;
      markup.drawShapes(context, shapes, { frozen, scale, changing: changingShape ? activeShape : null });
      if (drawing) markup.drawShape(context, drawing, { frozen, scale, live: true });
      if (tool === 'erase') drawEraseGuides(context);
      context.restore();
    }
    if (focus) {
      context.strokeStyle = GOLD;
      context.lineWidth = selected || dragSelection() ? 1.5 : 3;
      context.strokeRect(focus.x + 0.5, focus.y + 0.5, focus.width - 1, focus.height - 1);
    }
    if (selected && tool === 'move') {
      context.fillStyle = '#ffffff';
      context.strokeStyle = GOLD;
      context.lineWidth = 1.5;
      for (const [x, y] of Object.values(handlesOf(selected))) {
        context.fillRect(x - HANDLE / 2, y - HANDLE / 2, HANDLE, HANDLE);
        context.strokeRect(x - HANDLE / 2, y - HANDLE / 2, HANDLE, HANDLE);
      }
    }
    noteBounds();
    if (handlesLive()) drawShapeHandles(context);
    if (pointer && !selected) {
      context.strokeStyle = 'rgba(255, 211, 106, 0.85)';
      context.lineWidth = 1;
      context.setLineDash([6, 4]);
      context.beginPath();
      context.moveTo(0, Math.round(pointer.y) + 0.5);
      context.lineTo(session.width, Math.round(pointer.y) + 0.5);
      context.moveTo(Math.round(pointer.x) + 0.5, 0);
      context.lineTo(Math.round(pointer.x) + 0.5, session.height);
      context.stroke();
      context.setLineDash([]);
    }
    drawLabel(focus);
    drawLoupe();
    syncDims();
    placeToolbar();
  }

  // With the erase tool (on this screen only): the places already erased, what a click would erase now, and the brush.
  function drawEraseGuides(context) {
    const frame = (rect, colour, width, dash) => {
      context.strokeStyle = colour;
      context.lineWidth = width;
      context.setLineDash(dash);
      context.strokeRect(rect.x, rect.y, rect.width, rect.height);
    };
    context.save();
    for (const shape of shapes) if (shape.type === 'erase' && !(shape === activeShape && handlesLive())) frame(markup.boundsOf(shape), 'rgba(255,45,122,0.5)', 1, [3, 4]);
    if (aim && !changingShape) {
      context.fillStyle = 'rgba(255,45,122,0.1)';
      context.fillRect(aim.x, aim.y, aim.width, aim.height);
      frame(aim, '#ff2d7a', 1.5, [5, 3]);
    }
    if (eraseChoice.mode === 'brush' && pointer && !changingShape && !onToolbar && inside(pointer, selected)) {
      // A light ring inside a dark one: seen on any picture.
      context.setLineDash([]);
      for (const [colour, width] of [['#0009', 2.5], ['#ffffff', 1]]) {
        context.strokeStyle = colour;
        context.lineWidth = width;
        context.beginPath();
        context.arc(pointer.x, pointer.y, eraseBrush() / 2, 0, Math.PI * 2);
        context.stroke();
      }
    }
    context.restore();
  }

  // The chosen mark's frame and handles: on this screen only, never in the saved picture.
  function drawShapeHandles(context) {
    const box = shapeEdit.boundsOf(activeShape);
    context.save();
    context.strokeStyle = '#2f80ed';
    context.lineWidth = 1;
    if (!shapeEdit.isLine(activeShape)) {
      context.setLineDash([5, 3]);
      context.strokeRect(box.x - 0.5, box.y - 0.5, box.width + 1, box.height + 1);
      context.setLineDash([]);
    }
    context.fillStyle = '#ffffff';
    context.lineWidth = 1.5;
    for (const { x, y } of shapeEdit.handlesOf(activeShape)) {
      context.fillRect(x - SHAPE_HANDLE / 2, y - SHAPE_HANDLE / 2, SHAPE_HANDLE, SHAPE_HANDLE);
      context.strokeRect(x - SHAPE_HANDLE / 2, y - SHAPE_HANDLE / 2, SHAPE_HANDLE, SHAPE_HANDLE);
    }
    context.restore();
  }

  function drawLabel(focus) {
    if (!focus) { sizeLabel.style.display = 'none'; return; }
    sizeLabel.textContent = `${Math.round(focus.width * session.scale)} × ${Math.round(focus.height * session.scale)}`;
    sizeLabel.style.display = 'block';
    const width = sizeLabel.offsetWidth;
    const height = sizeLabel.offsetHeight;
    const left = Math.min(Math.max(4, focus.x), session.width - width - 4);
    const top = focus.y - height - 6 >= 4 ? focus.y - height - 6 : Math.min(focus.y + 6, session.height - height - 4);
    sizeLabel.style.transform = `translate(${left}px, ${top}px)`;
  }

  // Colour of one pixel of the frozen picture as #RRGGBB.
  function colourAt(x, y) {
    const [red, green, blue] = frozenContext().getImageData(Math.min(frozen.width - 1, Math.max(0, x)), Math.min(frozen.height - 1, Math.max(0, y)), 1, 1).data;
    return `#${[red, green, blue].map((value) => value.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }

  function drawLoupe() {
    if (!pointer || (selected && !adjusting)) { loupe.style.display = 'none'; return; }
    loupe.style.display = 'block';
    const context = loupeCanvas.getContext('2d');
    const span = loupeCanvas.width / LOUPE_ZOOM;
    const centerX = Math.floor(pointer.x * session.scale);
    const centerY = Math.floor(pointer.y * session.scale);
    context.imageSmoothingEnabled = false;
    context.fillStyle = '#000';
    context.fillRect(0, 0, loupeCanvas.width, loupeCanvas.height);
    context.drawImage(frozen, centerX - span / 2, centerY - span / 2, span, span, 0, 0, loupeCanvas.width, loupeCanvas.height);
    const middle = loupeCanvas.width / 2 - LOUPE_ZOOM / 2;
    context.strokeStyle = GOLD;
    context.lineWidth = 1;
    context.strokeRect(middle + 0.5, middle + 0.5, LOUPE_ZOOM - 1, LOUPE_ZOOM - 1);
    const focus = selected || dragSelection();
    loupeInfo.textContent = focus
      ? `${Math.round(focus.width * session.scale)} × ${Math.round(focus.height * session.scale)}`
      : `${colourAt(centerX, centerY)}  ·  ${centerX}, ${centerY}`;
    const boxWidth = loupe.offsetWidth;
    const boxHeight = loupe.offsetHeight;
    const left = pointer.x + 22 + boxWidth > session.width ? pointer.x - 22 - boxWidth : pointer.x + 22;
    const top = pointer.y + 22 + boxHeight > session.height ? pointer.y - 22 - boxHeight : pointer.y + 22;
    loupe.style.transform = `translate(${Math.max(0, left)}px, ${Math.max(0, top)}px)`;
  }

  // The toolbar sits under the selection, above it when there is no room, or inside its bottom edge.
  function placeToolbar() {
    if (!selected) { toolbar.hidden = true; return; }
    toolbar.hidden = false;
    const width = toolbar.offsetWidth;
    const height = toolbar.offsetHeight;
    const right = selected.x + selected.width;
    const left = Math.min(Math.max(6, right - width), session.width - width - 6);
    let top = selected.y + selected.height + 8;
    if (top + height > session.height - 6) top = selected.y - height - 8;
    if (top < 6) top = selected.y + selected.height - height - 8;
    toolbar.style.transform = `translate(${left}px, ${Math.max(6, top)}px)`;
    placePanel();
  }

  const schedule = () => { if (!frame) frame = requestAnimationFrame(drawMarks); };
  window.addEventListener('aurum-erase-improved', schedule);

  // ---- Exact size and place, typed in real pixels ----------------------------------------------------------
  const dimInputs = [...toolbar.querySelectorAll('[data-dim]')];
  // `all`: also the field being typed in (after Enter it shows the value actually used, e.g. held to the screen).
  function syncDims(all = false) {
    if (!selected) return;
    const real = { x: selected.x, y: selected.y, width: selected.width, height: selected.height };
    for (const input of dimInputs) if (all || document.activeElement !== input) input.value = String(Math.round(real[input.dataset.dim] * session.scale));
  }
  function applyDims() {
    if (!selected) return;
    const value = (name) => Number(dimInputs.find((input) => input.dataset.dim === name).value);
    const real = { x: value('x'), y: value('y'), width: value('width'), height: value('height') };
    if (!Object.values(real).every((number) => Number.isFinite(number))) return syncDims();
    const scale = session.scale;
    const width = Math.min(Math.max(4, real.width / scale), session.width);
    const height = Math.min(Math.max(4, real.height / scale), session.height);
    selected = {
      x: Math.min(Math.max(0, real.x / scale), session.width - width),
      y: Math.min(Math.max(0, real.y / scale), session.height - height),
      width, height
    };
    root.dataset.regionDims = `${Math.round(selected.width * scale)}x${Math.round(selected.height * scale)}`;
    syncDims(true);
    schedule();
  }
  for (const input of dimInputs) {
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); applyDims(); input.select(); }
      else if (event.key === 'Escape') { event.preventDefault(); input.blur(); syncDims(); }
      else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        input.value = String(Math.max(0, Number(input.value || 0) + (event.key === 'ArrowUp' ? 1 : -1) * (event.shiftKey ? 10 : 1)));
        applyDims();
      }
    });
    input.addEventListener('change', applyDims);
    input.addEventListener('pointerdown', (event) => event.stopPropagation());
    input.addEventListener('focus', () => input.select());
  }

  // ---- A record of the presses (see writeJournal) -----------------------------------------------------------
  let journalLines = [];
  let pressInfo = null;
  const noteJournal = (text) => { if (journalLines.length < 400) journalLines.push(`${new Date().toISOString()} ${text}`); };
  const flushJournal = () => { if (journalLines.length) { api.journal?.(journalLines); journalLines = []; } };
  function watchPress() {
    if (!pressInfo) return;
    const now = performance.now();
    if (now - pressInfo.lastFrame > 120) noteJournal(`הפסקה ${Math.round(now - pressInfo.lastFrame)} מילישניות באמצע לחיצה`);
    pressInfo.lastFrame = now;
    requestAnimationFrame(watchPress);
  }
  function pressBegan(kind) {
    pressInfo = { kind, began: performance.now(), lastFrame: performance.now(), moves: 0 };
    noteJournal(`לחיצה: ${kind}, כלי ${tool}`);
    requestAnimationFrame(watchPress);
  }
  function pressEnded(how) {
    if (!pressInfo) return;
    noteJournal(`סוף לחיצה (${how}): ${pressInfo.kind}, ${Math.round(performance.now() - pressInfo.began)} מילישניות, ${pressInfo.moves} תזוזות`);
    pressInfo = null;
    flushJournal();
  }
  window.addEventListener('error', (event) => { noteJournal(`שגיאה: ${event.message}`); flushJournal(); });
  window.addEventListener('blur', () => { if (pressInfo) noteJournal('החלון איבד את המיקוד באמצע לחיצה'); });
  document.body.addEventListener('lostpointercapture', () => { if (pressInfo) noteJournal('המערכת לקחה את העכבר באמצע לחיצה'); });

  // ---- Changing marks --------------------------------------------------------------------------------------
  const snapshot = () => shapeEdit.clone(shapes);
  function addShape(shape) {
    history.push(snapshot());
    shapes.push(shape);
  }
  // Handles show, and take a press from any tool, on a mark chosen on purpose; with the move tool, on any current one.
  const handlesLive = () => Boolean(activeShape) && (chosen || tool === 'move');
  function noteBounds() {
    if (!activeShape) { delete root.dataset.activeBounds; return; }
    const { x, y, width, height } = shapeEdit.boundsOf(activeShape);
    root.dataset.activeBounds = [x, y, width, height].map(Math.round).join(',');
  }
  // onPurpose: a tap on the mark, a hold, the move tool. A mark just drawn only becomes the current one: the next press
  // draws again, also right beside it or on it.
  function chooseShape(shape, { onPurpose = true } = {}) {
    activeShape = shape || null;
    chosen = Boolean(activeShape) && onPurpose;
    noteBounds();
    root.dataset.activeShape = activeShape?.type || '';
    root.dataset.activeWidth = String(activeShape?.width || '');
    root.dataset.activeHandles = String(handlesLive());
    syncEraseStyle();
    schedule();
  }
  function startShapeChange(kind, point) {
    changingShape = { kind, start: point, base: shapeEdit.clone(activeShape), before: snapshot() };
    pressBegan(kind === 'move' ? 'הזזת סימון' : 'ידית של סימון');
  }
  function endShapeChange() {
    const { before } = changingShape;
    changingShape = null;
    held = null;
    noteBounds();
    if (JSON.stringify(before) !== JSON.stringify(shapes)) history.push(before);
    syncToolbar();
    schedule();
  }

  // ---- A press on a mark with a drawing tool ----------------------------------------------------------------
  // What it means is known only a moment later: moving draws (a new mark may start on an old one), letting go at once
  // chooses the mark, and staying still a third of a second takes hold of it, to move it.
  //   tap:  'choose' the mark · 'place' a new text or number there · 'erase' the item there
  //   drag: 'draw' from the press on · 'place' (a small slip of the hand is still a click) · 'move' the mark at once
  function waitPress(mark, event, { tap = 'choose', drag = 'draw', hold = true } = {}) {
    press = { mark, start: pointer, point: clampToSelection(pointer), time: event.timeStamp, tap, drag, timer: hold ? setTimeout(takeHold, HOLD) : 0 };
    pressBegan('לחיצה על סימון');
  }
  function takePress() {
    const taken = press;
    if (taken) clearTimeout(taken.timer);
    press = null;
    return taken;
  }
  function takeHold() {
    if (!press || !session || finished) return;
    const taken = takePress();
    pressEnded('החזקה');
    grabMark(taken.mark, pointer);
    held = taken;
  }
  // A busy page may hear of the movement (or of the release) only after the hold was due. By the events' own times it was
  // a quick drag, or a click: the mark goes back as it was, and the press is what it really was.
  const heldTooSoon = (event) => Boolean(held && changingShape) && event.timeStamp - held.time < HOLD;
  function dropHold() {
    const taken = held;
    Object.assign(activeShape, changingShape.base);
    changingShape = null;
    held = null;
    return taken;
  }
  function grabMark(mark, from) {
    chooseShape(mark);
    setCursor('grabbing');
    startShapeChange('move', from);
    schedule();
  }
  // Anything that cuts a press short (another tool, undo, a new capture): nothing comes of it, and no mark stays tied to
  // the mouse.
  function dropPress() {
    if (takePress()) pressEnded('בוטלה');
    if (changingShape) endShapeChange();
  }

  // חיצי המקלדת: הסימון שנבחר זז בנקודה אחת (עם שיפט: עשר). רצף לחיצות נחשב לשינוי אחד בביטול.
  let lastNudge = 0;
  function nudgeActiveShape(dx, dy) {
    const now = performance.now();
    if (now - lastNudge > 700) history.push(snapshot());
    lastNudge = now;
    Object.assign(activeShape, shapeEdit.moveShape(shapeEdit.clone(activeShape), dx, dy, selected));
    noteBounds();
    syncToolbar();
    planAim();
    schedule();
  }

  function deleteActiveShape() {
    dropPress();
    history.push(snapshot());
    shapes = shapes.filter((shape) => shape !== activeShape);
    chooseShape(null);
    syncToolbar();
    planAim();
  }
  function pressEscape() {
    if (listeningTool) return takeToolKey({ key: 'Escape', code: 'Escape' });
    if (!keysPanel.hidden) return closeToolKeys();
    if (!fontMenu.hidden) { fontMenu.hidden = true; return syncTextStyle(); }
    if (!eraseMenu.hidden) return toggleEraseMenu(false);
    // In the middle of a press: only what it was doing is dropped, and a mark being moved goes back to its place.
    if (press) { dropPress(); return updateCursor(); }
    if (changingShape) { Object.assign(activeShape, changingShape.base); dropPress(); return updateCursor(); }
    if (drawing) { drawing = null; pressEnded('בוטלה'); return schedule(); }
    if (textAt) { textAt = null; textInput.hidden = true; return schedule(); }
    if (activeShape) return chooseShape(null);
    cancel();
  }

  // ---- Ending the session -------------------------------------------------------------------------------
  async function finish(rect, after = 'save') {
    if (finished || !session || !geometry.isUsable(rect)) return;
    commitText();
    finished = true;
    root.dataset.regionAfter = after;
    let png = null;
    let base = null;
    let editable = null;
    if (shapes.length) {
      await markup.settled?.(shapes, { frozen, scale: session.scale });
      const pixels = geometry.toImagePixels(rect, session.scale, { width: frozen.width, height: frozen.height });
      png = await markup.renderSelection({ frozen, scale: session.scale, rect, pixels, shapes });
      // Kept with the capture so the editor opens these marks as items that can still be moved and resized.
      editable = markup.editableMarks(shapes, session.scale, pixels);
      if (editable.length) base = await markup.renderSelection({ frozen, scale: session.scale, rect, pixels, shapes: shapes.filter((shape) => !markup.EDITABLE.has(shape.type)) });
      else editable = null;
    }
    api.finish(session.displayId, rect, { after, png, marks: shapes.length, base, editable });
  }

  function cancel() {
    if (finished) return;
    finished = true;
    api.cancel();
  }

  // A chosen area: capture at once, or (quick marks on) keep it on screen with the toolbar.
  // markupNow: Control held on release opens the marks toolbar even when saving on release is the setting.
  function choose(rect, { markupNow = false } = {}) {
    if (session.purpose === 'color' || !geometry.isUsable(rect)) return;
    if (session.purpose === 'record') return finish(rect, 'record');
    if (session.purpose === 'ocr') return finish(rect, 'ocr');
    if (session.purpose === 'scroll') return finish(rect, 'scroll');
    if (!session.markup && !markupNow) return finish(rect, 'save');
    selected = rect;
    tool = 'move';
    chooseShape(null);
    syncToolbar();
    document.body.dataset.editing = 'true';
    root.dataset.regionEditing = 'true';
    schedule();
  }

  // ---- Font and bold of text marks ----------------------------------------------------------------------
  // Drawn as a list inside this window: a system drop-down would open behind a window that stays above everything.
  const textFonts = window.AurumTextFonts;
  const TEXT_CHOICE = 'aurum-region-text';
  const textChoice = textFonts.load(TEXT_CHOICE, { font: 'Segoe UI', bold: true });
  const textStyleBox = toolbar.querySelector('.text-style');
  const fontButton = $('#font-button');
  const boldButton = $('#bold-button');
  const fontMenu = $('#font-menu');
  const fontLabel = () => textFonts.available().find(({ name }) => name === textChoice.font)?.label || textChoice.font;
  function syncTextStyle() {
    fontButton.textContent = `${fontLabel()} ▾`;
    fontButton.setAttribute('aria-expanded', String(!fontMenu.hidden));
    boldButton.setAttribute('aria-pressed', String(textChoice.bold));
    textInput.style.fontFamily = `"${textChoice.font}", "Segoe UI", Arial, sans-serif`;
    textInput.style.fontWeight = textChoice.bold ? '700' : '400';
  }
  function changeTextStyle(patch) {
    Object.assign(textChoice, patch);
    textFonts.save(TEXT_CHOICE, textChoice);
    syncTextStyle();
    if (!textInput.hidden) textInput.focus();
  }
  function toggleFontMenu() {
    fontMenu.hidden = !fontMenu.hidden;
    if (!fontMenu.hidden && !keysPanel.hidden) closeToolKeys();
    if (!fontMenu.hidden) {
      // Over the toolbar, or under it when there is no room above.
      const below = toolbar.getBoundingClientRect().top < 300;
      fontMenu.style.top = below ? '100%' : '';
      fontMenu.style.bottom = below ? '' : '100%';
    }
    syncTextStyle();
  }
  for (const { name, label } of textFonts.available()) {
    const item = document.createElement('button');
    item.dataset.font = name;
    item.setAttribute('role', 'menuitem');
    item.style.fontFamily = `"${name}", "Segoe UI", sans-serif`;
    item.textContent = label;
    fontMenu.append(item);
  }

  // ---- Smart erase: how to point at what should go, and how to fill its place ------------------------------
  // One tool: a box, a brush, or a click on an item (a word, an icon, a button). Like the font list, the list of ways to
  // fill is drawn inside this window.
  const ERASE_SAVED = 'aurum-region-erase';
  const ERASE_SIZES = { small: 12, medium: 22, large: 40 }; // the brush, in screen points
  const eraseChoice = (() => {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(ERASE_SAVED) || 'null'); } catch {}
    const one = (list, value, usual) => (list.includes(value) ? value : usual);
    return {
      mode: one(eraser.MODES.map(({ id }) => id), saved?.mode, 'rect'),
      method: one(eraser.METHODS.map(({ id }) => id), saved?.method, 'auto'),
      size: one(Object.keys(ERASE_SIZES), saved?.size, 'medium')
    };
  })();
  const eraseBrush = () => ERASE_SIZES[eraseChoice.size];
  const eraseBox = toolbar.querySelector('.erase-style');
  const eraseMethodButton = $('#erase-method-button');
  const eraseMenu = $('#erase-method-menu');
  for (const { id, label, title } of eraser.MODES) {
    const button = Object.assign(document.createElement('button'), { textContent: label, title });
    button.dataset.eraseMode = id;
    eraseBox.querySelector('.erase-modes').append(button);
  }
  for (const { id, label } of eraser.METHODS) {
    const item = Object.assign(document.createElement('button'), { textContent: label });
    item.dataset.eraseMethod = id;
    item.setAttribute('role', 'menuitemradio');
    eraseMenu.append(item);
  }
  // The way to fill shown on the button: of the current erased place, or of the next ones.
  const eraseMethod = () => (activeShape?.type === 'erase' ? activeShape.method || 'auto' : eraseChoice.method);
  function syncEraseStyle() {
    eraseBox.hidden = tool !== 'erase' && activeShape?.type !== 'erase';
    if (eraseBox.hidden) eraseMenu.hidden = true;
    for (const button of eraseBox.querySelectorAll('[data-erase-mode]')) button.setAttribute('aria-pressed', String(tool === 'erase' && button.dataset.eraseMode === eraseChoice.mode));
    for (const button of eraseBox.querySelectorAll('[data-erase-size]')) button.setAttribute('aria-pressed', String(button.dataset.eraseSize === eraseChoice.size));
    for (const item of eraseMenu.querySelectorAll('[data-erase-method]')) item.setAttribute('aria-checked', String(item.dataset.eraseMethod === eraseMethod()));
    eraseBox.querySelector('.erase-sizes').hidden = tool !== 'erase' || eraseChoice.mode !== 'brush';
    eraseMethodButton.textContent = `מילוי: ${eraser.METHODS.find(({ id }) => id === eraseMethod()).label} ▾`;
    eraseMethodButton.setAttribute('aria-expanded', String(!eraseMenu.hidden));
    root.dataset.eraseMode = eraseChoice.mode;
    root.dataset.eraseMethod = eraseMethod();
  }
  const saveEraseChoice = () => { try { localStorage.setItem(ERASE_SAVED, JSON.stringify(eraseChoice)); } catch {} };
  // Artificial intelligence works here only with the model already on this computer (it is downloaded from the editor).
  async function refreshEraseAi() {
    const state = await window.AurumAiErase?.status?.().catch(() => null);
    const item = eraseMenu.querySelector('[data-erase-method="ai"]');
    item.disabled = !state?.ready;
    item.title = state?.ready ? 'לתמונות, לאנשים ולחפצים' : 'קודם מורידים את המודל בעורך';
    // Chosen once and since then removed from this computer: the next places are filled by the plain ways.
    if (item.disabled && eraseChoice.method === 'ai') { eraseChoice.method = 'auto'; syncEraseStyle(); }
  }
  function toggleEraseMenu(open = eraseMenu.hidden) {
    eraseMenu.hidden = !open;
    if (open) {
      if (!keysPanel.hidden) closeToolKeys();
      refreshEraseAi();
      const below = toolbar.getBoundingClientRect().top < 240;
      eraseMenu.style.top = below ? '100%' : '';
      eraseMenu.style.bottom = below ? '' : '100%';
    }
    syncEraseStyle();
  }
  function chooseEraseMode(mode) {
    eraseChoice.mode = mode;
    saveEraseChoice();
    clearAim();
    if (tool !== 'erase') setTool('erase');
    syncEraseStyle();
    planAim();
    schedule();
  }
  // The erase key again: the next way to point.
  function nextEraseMode() {
    const at = eraser.MODES.findIndex(({ id }) => id === eraseChoice.mode);
    const next = eraser.MODES[(at + 1) % eraser.MODES.length];
    dropPress();
    chooseEraseMode(next.id);
    showNote(`מחיקה חכמה: ${next.label}`);
  }
  // Also fills the current erased place again, the other way.
  function chooseEraseMethod(method) {
    eraseMenu.hidden = true;
    eraseChoice.method = method;
    saveEraseChoice();
    if (activeShape?.type === 'erase' && (activeShape.method || 'auto') !== method) { history.push(snapshot()); activeShape.method = method; }
    syncToolbar();
    clearAim();
    planAim();
    schedule();
  }

  // The item under a point, on the picture with what was erased already gone: its place in screen points, cut to the
  // chosen area. line: the whole line of text.
  function itemAt(point, line) {
    const { scale } = session;
    const x = Math.min(frozen.width - 1, Math.floor(point.x * scale));
    const y = Math.min(frozen.height - 1, Math.floor(point.y * scale));
    const part = eraser.elementWindow(x, y, frozen.width, frozen.height, scale);
    const image = markup.pictureData(part, shapes.filter((shape) => shape.type === 'erase'), { frozen, scale });
    const found = eraser.elementAt(image, x - part.x, y - part.y, { density: scale, line, more: part.more });
    const rect = found && geometry.clipRect({ x: (found.x + part.x) / scale, y: (found.y + part.y) / scale, width: found.width / scale, height: found.height / scale }, selected);
    return rect && rect.width >= 4 && rect.height >= 4 ? rect : null;
  }
  // What a click would erase is outlined once the pointer rests on it.
  let aimTimer = 0;
  function setAim(rect) {
    aim = rect;
    root.dataset.eraseAim = rect ? [rect.x, rect.y, rect.width, rect.height].map(Math.round).join(',') : '';
  }
  function clearAim() {
    clearTimeout(aimTimer);
    if (aim) schedule();
    setAim(null);
  }
  const aiming = () => Boolean(session && !finished && selected && tool === 'erase' && eraseChoice.mode === 'tap' && pointer && !onToolbar && inside(pointer, selected) && !press && !drawing && !changingShape && !adjusting);
  function planAim() {
    clearTimeout(aimTimer);
    if (!aiming()) { if (aim && !press && !drawing) clearAim(); return; }
    // Off the outlined item: its outline goes at once, the next one comes when the pointer rests.
    if (aim && !inside(pointer, aim)) { setAim(null); schedule(); }
    aimTimer = setTimeout(() => {
      if (!aiming()) return;
      setAim(shapeEdit.markAt(shapes, pointer) || shapeEdit.areaAt(shapes.filter((shape) => shape.type === 'blur'), pointer) ? null : itemAt(pointer, shiftHeld));
      schedule();
    }, 50);
  }
  // A click with the erase tool on an item: it goes. On a plain place: an erased place that is there is chosen (to move
  // it, stretch it or fill it another way). Another click on the same place takes what was under the item — but not the
  // second half of a double click, which must not erase more than was meant.
  let lastItem = { time: 0, point: null };
  function eraseItem(point, line) {
    const quick = performance.now() - lastItem.time < 350 && !geometry.isDrag(lastItem.point, point);
    lastItem = { time: performance.now(), point };
    if (quick) return;
    const rect = itemAt(point, line);
    if (rect) {
      const shape = { type: 'erase', method: eraseChoice.method, from: { x: rect.x, y: rect.y }, to: { x: rect.x + rect.width, y: rect.y + rect.height } };
      addShape(shape);
      chooseShape(shape, { onPurpose: false });
    } else {
      const place = shapeEdit.areaAt(shapes, point, { erase: true });
      chooseShape(place);
      if (!place) showNote('לא נמצא כאן פריט ברור · אפשר לסמן במלבן או במברשת');
    }
    syncToolbar();
    clearAim();
    planAim();
  }

  // ---- Tools, keys and settings: a panel in this window (the "+" icon, or a right-click on a tool) -----------
  // Drawn here and not in a separate window: this screen stays above every other window. Each row: whether the tool
  // is on the toolbar, and its key. Under them, the thickness of lines.
  const toolKeys = window.AurumToolKeys;
  const TOOL_KEYS_SAVED = 'aurum-region-tool-keys';
  const readToolKeys = () => {
    try { return toolKeys.normalize(JSON.parse(localStorage.getItem(TOOL_KEYS_SAVED) || 'null')); } catch { return toolKeys.defaults(); }
  };
  let keyMap = readToolKeys();
  const TOOLS_SHOWN_SAVED = 'aurum-region-tools-shown';
  const LINE_WIDTH_SAVED = 'aurum-region-line-width';
  const readSaved = (name) => { try { return JSON.parse(localStorage.getItem(name) || 'null'); } catch { return null; } };
  const writeSaved = (name, value) => { try { localStorage.setItem(name, JSON.stringify(value)); } catch {} };
  let shown = toolKeys.normalizeShown(readSaved(TOOLS_SHOWN_SAVED));
  const TOOLS_ORDER_SAVED = 'aurum-region-tools-order';
  let order = toolKeys.normalizeOrder(readSaved(TOOLS_ORDER_SAVED));
  let lineWidth = toolKeys.normalizeWidth(readSaved(LINE_WIDTH_SAVED));
  // How the pointer looks (see region-cursor.js): a style and the colour of its glow.
  const CURSOR_SAVED = 'aurum-region-cursor';
  const cursorLook = window.AurumRegionCursor;
  let cursorChoice = (() => {
    const saved = readSaved(CURSOR_SAVED) || {};
    return { style: cursorLook.STYLES.some((s) => s.id === saved.style) ? saved.style : 'cross', color: cursorLook.COLORS.includes(saved.color) ? saved.color : cursorLook.COLORS[0] };
  })();
  const baseCursor = () => cursorLook.css(cursorChoice.style, cursorChoice.color);
  root.dataset.cursorStyle = cursorChoice.style;
  function chooseCursor(patch) {
    cursorChoice = { ...cursorChoice, ...patch };
    writeSaved(CURSOR_SAVED, cursorChoice);
    root.dataset.cursorStyle = cursorChoice.style;
    document.body.style.cursor = baseCursor();
    renderCursorRow();
    noteKeys(`צורת הסמן: ${cursorLook.STYLES.find((s) => s.id === cursorChoice.style)?.label || ''}`);
  }
  function renderCursorRow() {
    const row = keysPanel.querySelector('.cursor-row');
    if (!row) return;
    const styles = row.querySelector('.cursor-styles');
    styles.replaceChildren(...cursorLook.STYLES.map(({ id, label }) => {
      const button = Object.assign(document.createElement('button'), { title: label, type: 'button' });
      button.dataset.cursor = id;
      button.setAttribute('aria-pressed', String(id === cursorChoice.style));
      const src = cursorLook.preview(id, cursorChoice.color);
      if (src) button.append(Object.assign(document.createElement('img'), { src, alt: '' }));
      button.append(Object.assign(document.createElement('span'), { textContent: label }));
      button.addEventListener('click', () => chooseCursor({ style: id }));
      return button;
    }));
    const colors = row.querySelector('.cursor-colors');
    colors.replaceChildren(...cursorLook.COLORS.map((color) => {
      const dot = Object.assign(document.createElement('button'), { type: 'button', title: 'צבע ההילה' });
      dot.dataset.cursorColor = color;
      dot.style.setProperty('--c', color);
      dot.setAttribute('aria-pressed', String(color === cursorChoice.color));
      dot.addEventListener('click', () => chooseCursor({ color }));
      return dot;
    }));
  }
  const strokeWidth = () => toolKeys.WIDTHS[lineWidth];
  const iconOf = (name) => toolbar.querySelector(`[data-tool="${name}"]`)?.textContent || '';
  let listeningTool = null;
  const keysPanel = $('#keys-panel');
  const keysNote = $('#keys-note');
  const keysIcon = toolbar.querySelector('[data-command="tool-keys"]');
  const WAITING = 'לחצו על מקש · מחיקה בלי מקש · אסקייפ ביטול';
  const noteKeys = (text = '', kind = '') => { keysNote.textContent = text; keysNote.dataset.kind = kind; };
  function renderToolKeys() {
    for (const { tool, title } of toolKeys.TOOLS) {
      const key = toolKeys.keyLabel(keyMap[tool]);
      const button = toolbar.querySelector(`[data-tool="${tool}"]`);
      button.title = `${title}${key ? ` (${key})` : ''} · לחיצה ימנית לשינוי המקש`;
      button.hidden = !shown[tool];
    }
    root.dataset.toolsShown = toolKeys.TOOLS.filter(({ tool }) => shown[tool]).map(({ tool }) => tool).join(',');
    // The toolbar and the list follow the order chosen by dragging.
    const afterTools = toolbar.querySelector('[data-command="undo"]');
    for (const name of order) afterTools.before(toolbar.querySelector(`[data-tool="${name}"]`));
    root.dataset.toolsOrder = order.join(',');
    $('#keys-rows').replaceChildren(...order.map((name) => toolKeys.TOOLS.find((item) => item.tool === name)).map(({ tool, label }) => {
      const line = document.createElement('div');
      line.className = 'tool-row';
      line.dataset.rowTool = tool;
      const grip = Object.assign(document.createElement('span'), { className: 'grip', textContent: '⠿', title: 'גרירה לשינוי הסדר' });
      grip.setAttribute('aria-hidden', 'true');
      const show = document.createElement('button');
      show.className = 'show';
      show.dataset.showTool = tool;
      show.textContent = '✓';
      show.setAttribute('aria-pressed', String(shown[tool]));
      show.setAttribute('aria-label', `${label} בסרגל`);
      show.title = tool === 'move' ? 'כלי ההזזה תמיד בסרגל' : shown[tool] ? 'הסרה מהסרגל' : 'הוספה לסרגל';
      show.disabled = tool === 'move';
      const row = document.createElement('button');
      row.dataset.keyTool = tool;
      row.dataset.listening = String(listeningTool === tool);
      row.title = 'לחיצה ואז מקש: שינוי המקש של הכלי';
      const name = document.createElement('span');
      name.append(Object.assign(document.createElement('i'), { textContent: iconOf(tool) }), label);
      row.append(name, Object.assign(document.createElement('kbd'), { textContent: listeningTool === tool ? '…' : toolKeys.keyLabel(keyMap[tool]) || 'אין' }));
      line.append(grip, show, row);
      return line;
    }));
    keysPanel.querySelectorAll('[data-width]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.width === lineWidth)));
    renderCursorRow();
  }
  // ---- Changing the order by dragging a row (by its grip at once, or by the row itself after a small movement) ----
  // The row moves between the others as the pointer passes them (they slide aside), and a small card with the tool's
  // name follows the pointer. On release the order is saved, and the toolbar follows it.
  const rowsBox = $('#keys-rows');
  let rowDrag = null;
  function slideRows(change) {
    const rows = [...rowsBox.querySelectorAll('.tool-row')];
    const tops = new Map(rows.map((row) => [row, row.getBoundingClientRect().top]));
    change();
    for (const row of rows) {
      const moved = tops.get(row) - row.getBoundingClientRect().top;
      if (moved && row !== rowDrag?.line) row.animate([{ transform: `translateY(${moved}px)` }, { transform: 'translateY(0)' }], { duration: 150, easing: 'ease-out' });
    }
  }
  function beginRowDrag(event) {
    const { line } = rowDrag;
    rowDrag.active = true;
    try { rowsBox.setPointerCapture(event.pointerId); } catch {}
    const box = line.getBoundingClientRect();
    const ghost = document.createElement('div');
    ghost.className = 'row-ghost';
    ghost.append(Object.assign(document.createElement('i'), { textContent: iconOf(rowDrag.tool) }), toolKeys.labelOf(rowDrag.tool));
    ghost.style.width = `${Math.round(box.width - 24)}px`;
    document.body.append(ghost);
    rowDrag.ghost = ghost;
    rowDrag.offsetY = event.clientY - box.top;
    rowDrag.left = box.left + 12;
    line.classList.add('dragging');
    rowsBox.classList.add('sorting');
    root.dataset.rowDragging = rowDrag.tool;
    noteKeys('גוררים למקום הרצוי ומשחררים');
    moveRowDrag(event);
  }
  function moveRowDrag(event) {
    const { line, ghost } = rowDrag;
    ghost.style.left = `${Math.round(rowDrag.left)}px`;
    ghost.style.top = `${Math.round(event.clientY - rowDrag.offsetY)}px`;
    // Near the top or bottom of a list that scrolls: it scrolls along.
    const panelBox = keysPanel.getBoundingClientRect();
    if (event.clientY < panelBox.top + 30) keysPanel.scrollTop -= 12;
    else if (event.clientY > panelBox.bottom - 30) keysPanel.scrollTop += 12;
    // By where the rows are, not by where they are shown while they still slide aside.
    const top = rowsBox.getBoundingClientRect().top - rowsBox.offsetTop;
    const before = [...rowsBox.querySelectorAll('.tool-row')].filter((row) => row !== line).find((row) => event.clientY < top + row.offsetTop + row.offsetHeight / 2) || null;
    if (before !== line.nextElementSibling) slideRows(() => rowsBox.insertBefore(line, before));
  }
  function endRowDrag(keep) {
    const drag = rowDrag;
    rowDrag = null;
    if (!drag?.active) return;
    drag.ghost.remove();
    rowsBox.classList.remove('sorting');
    delete root.dataset.rowDragging;
    if (keep) {
      const next = toolKeys.normalizeOrder([...rowsBox.querySelectorAll('.tool-row')].map((row) => row.dataset.rowTool));
      if (next.join() !== order.join()) {
        order = next;
        writeSaved(TOOLS_ORDER_SAVED, order);
        noteKeys(`"${toolKeys.labelOf(drag.tool)}" עבר למקום החדש · הסדר נשמר`);
      } else noteKeys('הסדר לא השתנה');
    }
    renderToolKeys();
    schedule();
  }
  rowsBox.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || listeningTool || rowDrag) return;
    const line = event.target.closest('.tool-row');
    if (!line || event.target.closest('.show')) return;
    rowDrag = { line, tool: line.dataset.rowTool, startX: event.clientX, startY: event.clientY, active: false };
    if (event.target.closest('.grip')) { event.preventDefault(); beginRowDrag(event); }
  });
  rowsBox.addEventListener('pointermove', (event) => {
    if (!rowDrag) return;
    if (!rowDrag.active) {
      if (Math.hypot(event.clientX - rowDrag.startX, event.clientY - rowDrag.startY) < 6) return;
      beginRowDrag(event);
    } else moveRowDrag(event);
  });
  rowsBox.addEventListener('pointerup', () => endRowDrag(true));
  rowsBox.addEventListener('pointercancel', () => endRowDrag(false));
  rowsBox.addEventListener('pointerleave', () => { if (rowDrag && !rowDrag.active) rowDrag = null; });

  function toggleShown(name) {
    if (name === 'move') return;
    shown = toolKeys.normalizeShown({ ...shown, [name]: !shown[name] });
    writeSaved(TOOLS_SHOWN_SAVED, shown);
    noteKeys(shown[name] ? `"${toolKeys.labelOf(name)}" נוסף לסרגל` : `"${toolKeys.labelOf(name)}" הוסר מהסרגל · המקש שלו עדיין עובד`);
    renderToolKeys();
    placePanel();
    schedule();
  }
  function chooseWidth(name) {
    lineWidth = toolKeys.normalizeWidth(name);
    writeSaved(LINE_WIDTH_SAVED, lineWidth);
    // The chosen mark takes the thickness too.
    if (activeShape && markup.STROKED.has(activeShape.type) && activeShape.width !== strokeWidth()) { history.push(snapshot()); activeShape.width = strokeWidth(); syncToolbar(); }
    noteKeys('עובי הקו נשמר לסימונים הבאים');
    renderToolKeys();
    schedule();
  }
  // Over the toolbar or under it, where there is more room; scrolls inside when the screen is short.
  function placePanel() {
    if (keysPanel.hidden) return;
    const box = toolbar.getBoundingClientRect();
    const above = box.top - 8;
    const below = window.innerHeight - box.bottom - 8;
    const goBelow = below > above;
    keysPanel.style.top = goBelow ? '100%' : '';
    keysPanel.style.bottom = goBelow ? '' : '100%';
    keysPanel.style.maxHeight = `${Math.max(160, goBelow ? below : above)}px`;
  }
  function saveToolKeys(next) {
    keyMap = toolKeys.normalize(next);
    try { localStorage.setItem(TOOL_KEYS_SAVED, JSON.stringify(keyMap)); } catch {}
  }
  function listenForKey(tool) {
    listeningTool = tool;
    noteKeys(`${toolKeys.labelOf(tool)}: ${WAITING}`);
    renderToolKeys();
  }
  function openToolKeys(tool = null) {
    fontMenu.hidden = true;
    eraseMenu.hidden = true;
    syncEraseStyle();
    keysPanel.hidden = false;
    keysIcon.setAttribute('aria-expanded', 'true');
    placePanel();
    listeningTool = null;
    noteKeys('סימון ✓ מוסיף כלי לסרגל · לחיצה על כלי משנה את המקש · גרירה משנה את הסדר');
    if (tool) listenForKey(tool);
    else renderToolKeys();
    syncTextStyle();
  }
  function closeToolKeys() {
    listeningTool = null;
    keysPanel.hidden = true;
    keysIcon.setAttribute('aria-expanded', 'false');
    renderToolKeys();
  }
  function takeToolKey(event) {
    if (/^(?:Shift|Control|Alt|Meta)(?:Left|Right)$/.test(event.code)) return;
    const tool = listeningTool;
    if (event.key === 'Escape') { listeningTool = null; noteKeys('המקש לא שונה'); return renderToolKeys(); }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      saveToolKeys({ ...keyMap, [tool]: '' });
      listeningTool = null;
      noteKeys(`ל"${toolKeys.labelOf(tool)}" אין עכשיו מקש`);
      return renderToolKeys();
    }
    if (event.ctrlKey || event.altKey || event.metaKey) return noteKeys('כאן בוחרים מקש בודד, בלי קונטרול או אלט', 'bad');
    const verdict = toolKeys.check(keyMap, tool, event.code);
    if (!verdict.ok) return noteKeys(verdict.message, 'bad');
    saveToolKeys({ ...keyMap, [tool]: event.code });
    listeningTool = null;
    noteKeys(`"${toolKeys.labelOf(tool)}" עובד עכשיו עם ${toolKeys.keyLabel(event.code)}`);
    renderToolKeys();
  }

  // ---- Toolbar ------------------------------------------------------------------------------------------
  function syncToolbar() {
    toolbar.querySelectorAll('[data-tool]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.tool === tool)));
    toolbar.querySelectorAll('[data-color]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.color === color)));
    toolbar.querySelector('[data-command="undo"]').disabled = !history.length;
    textStyleBox.hidden = tool !== 'text';
    if (tool !== 'text') fontMenu.hidden = true;
    syncTextStyle();
    syncEraseStyle();
    root.dataset.activeHandles = String(handlesLive());
    document.body.dataset.tool = tool;
  }
  function setTool(name) {
    commitText();
    dropPress();
    eraseMenu.hidden = true;
    // A drawing tool starts with no mark chosen; the move tool shows the handles of the mark just drawn.
    if (name !== 'move') chooseShape(null);
    else chosen = Boolean(activeShape);
    tool = name;
    clearAim();
    planAim();
    syncToolbar();
    updateCursor();
    schedule();
  }
  function undo() {
    commitText();
    dropPress();
    clearAim();
    if (history.length) shapes = history.pop();
    lastItem.time = 0;
    chooseShape(null);
    syncToolbar();
    planAim();
    schedule();
  }
  toolbar.addEventListener('pointerdown', (event) => event.stopPropagation());
  toolbar.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || !selected) return;
    if (button === keysIcon) return keysPanel.hidden ? openToolKeys() : closeToolKeys();
    if (button.dataset.keyTool) return listenForKey(button.dataset.keyTool);
    if (button.dataset.showTool) return toggleShown(button.dataset.showTool);
    if (button.dataset.width) return chooseWidth(button.dataset.width);
    if (button.dataset.command === 'keys-close') return closeToolKeys();
    if (button.dataset.command === 'keys-reset') {
      saveToolKeys(toolKeys.defaults());
      order = toolKeys.normalizeOrder(null);
      writeSaved(TOOLS_ORDER_SAVED, order);
      listeningTool = null;
      noteKeys('חזרו המקשים והסדר הרגילים');
      return renderToolKeys();
    }
    if (button === fontButton) return toggleFontMenu();
    if (button === boldButton) return changeTextStyle({ bold: !textChoice.bold });
    if (button.dataset.font) { fontMenu.hidden = true; return changeTextStyle({ font: button.dataset.font }); }
    if (button === eraseMethodButton) return toggleEraseMenu();
    if (button.dataset.eraseMethod) return chooseEraseMethod(button.dataset.eraseMethod);
    if (button.dataset.eraseMode) return chooseEraseMode(button.dataset.eraseMode);
    if (button.dataset.eraseSize) { eraseChoice.size = button.dataset.eraseSize; saveEraseChoice(); syncEraseStyle(); return schedule(); }
    if (button.dataset.tool) setTool(button.dataset.tool);
    else if (button.dataset.color) {
      color = button.dataset.color;
      // The chosen mark takes the colour too.
      if (activeShape && activeShape.type !== 'blur' && activeShape.type !== 'erase' && activeShape.color !== color) { history.push(snapshot()); activeShape.color = color; schedule(); }
      syncToolbar();
    }
    else if (button.dataset.command === 'undo') undo();
    else if (button.dataset.command === 'cancel') cancel();
    else if (button.dataset.command === 'save-area') saveArea();
    else if (button.dataset.after) finish(selected, button.dataset.after);
  });
  renderToolKeys();
  for (const [index, value] of markup.COLORS.entries()) {
    const swatch = document.createElement('button');
    swatch.className = 'swatch';
    swatch.dataset.color = value;
    swatch.style.setProperty('--swatch', value);
    swatch.title = ['אדום', 'צהוב', 'כחול', 'ירוק', 'שחור'][index];
    toolbar.querySelector('.colors').append(swatch);
  }

  // ---- Saved areas -------------------------------------------------------------------------------------
  const note = $('#note');
  let noteTimer = 0;
  function showNote(text) {
    note.textContent = text;
    note.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { note.hidden = true; }, 1800);
  }
  async function saveArea() {
    if (!selected) return;
    try {
      const saved = await api.saveArea(session.displayId, selected);
      session.saved = [{ name: saved.name, rect: { ...selected } }, ...session.saved].slice(0, 9);
      root.dataset.savedAreas = String(session.saved.length);
      showNote(`${saved.name} נשמר · בפעם הבאה: מקש 1`);
    } catch (error) { showNote(error.message); }
  }

  // ---- Text marks ---------------------------------------------------------------------------------------
  let textAt = null;
  function startText(point) {
    commitText();
    textAt = point;
    textInput.value = '';
    textInput.style.color = color;
    textInput.hidden = false;
    // The text's right edge is where the user clicked (Hebrew runs right to left).
    textInput.style.transform = `translate(${Math.max(0, point.x - 260)}px, ${point.y - 4}px)`;
    requestAnimationFrame(() => textInput.focus());
  }
  function commitText() {
    if (!textAt) return;
    const shape = { type: 'text', color, from: textAt, text: textInput.value, font: textChoice.font, bold: textChoice.bold };
    textAt = null;
    textInput.hidden = true;
    if (markup.isMeaningful(shape)) { Object.assign(shape, markup.textSize(shape)); addShape(shape); }
    syncToolbar();
    schedule();
  }
  textInput.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); textAt = null; textInput.hidden = true; schedule(); }
    else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); commitText(); }
  });
  textInput.addEventListener('pointerdown', (event) => event.stopPropagation());

  // ---- Pointer --------------------------------------------------------------------------------------------
  const pointFrom = (event) => ({
    x: Math.min(Math.max(0, event.clientX), session.width),
    y: Math.min(Math.max(0, event.clientY), session.height)
  });
  const CURSORS = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' };
  function setCursor(look) {
    document.body.style.cursor = look;
    root.dataset.pointerCursor = document.body.style.cursor.startsWith('url(') ? 'picture' : document.body.style.cursor;
  }
  // How the pointer looks between presses. With a drawing tool it is the drawing pointer everywhere, also over marks (a
  // drag draws there too); only a handle that shows changes it.
  function updateCursor() {
    if (!session || !selected || !pointer || adjusting || drawing || changingShape || press) return;
    const shapeHandle = handlesLive() && shapeEdit.handleAt(activeShape, pointer);
    const handle = handleAt(pointer);
    // The end of a line: an arrow along the line (it is pulled longer or shorter there), never a hand.
    setCursor(shapeHandle ? CURSORS[shapeHandle] || (shapeEdit.isLine(activeShape) ? cursorLook.lineEnd(activeShape.from, activeShape.to) : 'move')
      : handle ? CURSORS[handle]
        : tool === 'move' && inside(pointer, selected) ? (shapes.length && !shapeEdit.shapeAt(shapes, pointer) ? 'default' : 'move')
          : tool === 'text' ? 'text' : baseCursor());
  }

  // ---- Drawing --------------------------------------------------------------------------------------------
  function placeMark(point) {
    chooseShape(null);
    if (tool === 'text') return startText(point);
    addShape({ type: 'number', color, from: point, number: Math.max(0, ...shapes.filter((shape) => shape.type === 'number').map((shape) => shape.number)) + 1 });
    syncToolbar();
    schedule();
  }
  // outside: the press began beyond the area (it draws from the nearest edge, but a click there is nothing).
  function beginDrawing(point, outside = false) {
    chooseShape(null);
    if (tool === 'erase') {
      const { mode, method } = eraseChoice;
      drawing = mode === 'brush' ? { type: 'erase', method, brushing: true, brush: eraseBrush(), points: [point], outside } : { type: 'erase', method, from: point, to: point, outside };
    } else drawing = tool === 'pen' || tool === 'smartpen' ? { type: 'pen', color, points: [point] } : { type: tool, color, from: point, to: point };
    if (tool === 'smartpen') drawing.smart = true;
    if (markup.STROKED.has(tool)) drawing.width = strokeWidth();
    pressBegan('ציור סימון');
    schedule();
  }
  // What was drawn, as a mark of its own: the erasing brush's line becomes an erased place with a box around it.
  function finishedDrawing(drawn) {
    if (drawn.type !== 'erase') return drawn;
    const { method, from, to } = drawn;
    if (!drawn.brushing) return { type: 'erase', method, from, to };
    const { box, stroke } = eraser.strokeOf(drawn.points, drawn.brush);
    return { type: 'erase', method, from: { x: box.x, y: box.y }, to: { x: box.x + box.width, y: box.y + box.height }, stroke };
  }
  function pressWithTool(event) {
    const within = inside(pointer, selected);
    if (tool === 'text' || tool === 'number') {
      if (!within) return;
      // Text and numbers are placed by a click, not drawn: one that is already there is chosen by a click and moved by
      // dragging. On any other mark a click still adds a new one, so a number can sit right on a box's side.
      const same = shapeEdit.markAt(shapes.filter((shape) => shape.type === tool), pointer);
      if (same) return waitPress(same, event, { drag: 'move' });
      const other = shapeEdit.markAt(shapes, pointer);
      return other ? waitPress(other, event, { tap: 'place', drag: 'place' }) : placeMark(pointer);
    }
    const mark = within && shapeEdit.markAt(shapes, pointer);
    if (mark) return waitPress(mark, event);
    // An area (highlighter, blur, an erased place) is drawn over; a click chooses it, and only once chosen can it be
    // taken hold of. When items are erased by a click, the click is first of all for the item under it.
    const area = within && shapeEdit.areaAt(shapes, pointer, { erase: tool === 'erase' });
    if (area) return waitPress(area, event, { tap: tool === 'erase' && eraseChoice.mode === 'tap' && area.type !== 'blur' ? 'erase' : 'choose', hold: area === activeShape && handlesLive() });
    // A press that starts outside the area draws too, from the nearest edge of the area.
    beginDrawing(clampToSelection(pointer), !within);
  }
  // The waiting press moved: it draws from where it began, or moves the mark.
  function dragPress() {
    if (press.drag === 'place') { clearTimeout(press.timer); return; }
    const { mark, start, point, drag } = takePress();
    pressEnded('זזה');
    if (drag === 'move') grabMark(mark, start);
    else beginDrawing(point);
  }

  window.addEventListener('pointermove', (event) => {
    if (!session || finished) return;
    // The button is up but its release never arrived (Windows took the pointer away, or a second button was involved):
    // this is the release, or the mark would keep following the mouse.
    if (event.isTrusted && !(event.buttons & 1) && (drawing || adjusting || dragStart || changingShape || press)) release(pointer || pointFrom(event), event, 'בלי כפתור');
    pointer = pointFrom(event);
    if (pressInfo) pressInfo.moves += 1;
    shiftHeld = event.shiftKey;
    onToolbar = event.target instanceof Node && toolbar.contains(event.target);
    if (dragStart) dragEnd = pointer;
    if (press && geometry.isDrag(press.start, pointer)) dragPress();
    else if (held && geometry.isDrag(held.start, pointer)) {
      if (held.drag !== 'move' && heldTooSoon(event)) {
        const taken = dropHold();
        pressEnded('זזה');
        if (taken.drag === 'draw') beginDrawing(taken.point);
        else { press = { ...taken, timer: 0 }; pressBegan('לחיצה על סימון'); }
      }
      held = null;
    }
    if (drawing) {
      const point = clampToSelection(pointer);
      if (drawing.points) drawing.points.push(point);
      else drawing.to = point;
      if (aim && geometry.isDrag(drawing.points?.[0] || drawing.from, point)) clearAim();
    }
    if (changingShape) {
      if (changingShape.kind === 'move') Object.assign(activeShape, shapeEdit.moveShape(changingShape.base, pointer.x - changingShape.start.x, pointer.y - changingShape.start.y, selected));
      else Object.assign(activeShape, shapeEdit.resizeShape(changingShape.base, changingShape.kind, clampToSelection(pointer)));
    }
    if (adjusting) {
      const dx = pointer.x - adjusting.start.x;
      const dy = pointer.y - adjusting.start.y;
      const base = adjusting.rect;
      let { x, y, width, height } = base;
      if (adjusting.kind === 'move') {
        x = Math.min(Math.max(0, base.x + dx), session.width - base.width);
        y = Math.min(Math.max(0, base.y + dy), session.height - base.height);
        if (shapes.length) { x = base.x; y = base.y; } // marks are tied to the pixels under them
      } else {
        let left = base.x; let top = base.y; let right = base.x + base.width; let bottom = base.y + base.height;
        if (adjusting.kind.includes('w')) left = Math.min(right - geometry.MIN_SIZE, Math.max(0, base.x + dx));
        if (adjusting.kind.includes('e')) right = Math.max(left + geometry.MIN_SIZE, Math.min(session.width, right + dx));
        if (adjusting.kind.includes('n')) top = Math.min(bottom - geometry.MIN_SIZE, Math.max(0, base.y + dy));
        if (adjusting.kind.includes('s')) bottom = Math.max(top + geometry.MIN_SIZE, Math.min(session.height, bottom + dy));
        x = left; y = top; width = right - left; height = bottom - top;
      }
      selected = { x, y, width, height };
    }
    updateCursor();
    planAim();
    const hintBox = hint.getBoundingClientRect();
    document.body.dataset.nearHint = String(pointer.y < hintBox.bottom + 30 && pointer.x > hintBox.left - 30 && pointer.x < hintBox.right + 30);
    schedule();
  });

  window.addEventListener('pointerdown', (event) => {
    if (!session || finished) return;
    if (event.button === 2) return selected ? undefined : cancel();
    if (event.button !== 0) return;
    pointer = pointFrom(event);
    // The colour picker: one click and it is done.
    if (session.purpose === 'color') {
      finished = true;
      api.finish(session.displayId, { x: pointer.x, y: pointer.y, width: 1, height: 1 }, { color: colourAt(Math.floor(pointer.x * session.scale), Math.floor(pointer.y * session.scale)) });
      return;
    }
    document.body.setPointerCapture?.(event.pointerId);
    if (selected) {
      commitText();
      const shapeHandle = handlesLive() && shapeEdit.handleAt(activeShape, pointer);
      if (shapeHandle) return startShapeChange(shapeHandle, pointer);
      const handle = handleAt(pointer);
      if (handle) { adjusting = { kind: handle, start: pointer, rect: { ...selected } }; pressBegan('ידית של האזור'); return; }
      if (tool !== 'move') return pressWithTool(event);
      const hit = inside(pointer, selected) && shapeEdit.shapeAt(shapes, pointer);
      if (hit) { chooseShape(hit); return startShapeChange('move', pointer); }
      chooseShape(null);
      if (inside(pointer, selected)) { adjusting = { kind: 'move', start: pointer, rect: { ...selected } }; pressBegan('הזזת האזור'); return; }
      // Outside the selection with the move tool: start over with a new area, unless there are marks, which one
      // stray click must not lose (Escape starts over).
      if (shapes.length) return;
      selected = null;
      document.body.dataset.editing = 'false';
      syncToolbar();
    }
    dragStart = pointer;
    dragEnd = pointer;
    document.body.dataset.dragging = 'true';
    pressBegan('בחירת אזור');
    schedule();
  });

  function release(point, event, how = 'רגיל') {
    pressEnded(how);
    if (press || heldTooSoon(event)) {
      const { mark, point: at, tap } = press ? takePress() : dropHold();
      if (tap === 'place') placeMark(at);
      else if (tap === 'erase') eraseItem(at, event.shiftKey);
      else chooseShape(mark);
      syncToolbar();
      updateCursor();
      return schedule();
    }
    if (changingShape) { endShapeChange(); return updateCursor(); }
    if (drawing) {
      const drawn = drawing;
      drawing = null;
      if (drawn.type === 'erase') {
        // When items are erased by a click, a small slip of the hand is still a click, and not a tiny box.
        const byClick = !drawn.brushing && eraseChoice.mode === 'tap';
        const first = drawn.points?.[0] || drawn.from;
        const still = !(drawn.points || [drawn.to]).some((spot) => Math.max(Math.abs(spot.x - first.x), Math.abs(spot.y - first.y)) >= (byClick ? 10 : geometry.MIN_DRAG));
        if (still && drawn.outside) return schedule();
        if (still && byClick) { eraseItem(first, event.shiftKey); updateCursor(); return schedule(); }
      }
      let done = finishedDrawing(drawn);
      // העט החכם: קו, עיגול או מלבן כשהציור קרוב לאחד מהם; אחרת נשאר כמו שצויר
      if (done.smart) {
        const shape = window.AurumShapeRecognize?.recognize(done.points);
        // סימן וי נשמר כקו ביד עם שלוש נקודות ישרות (אותו ציור כמו העט, רק נקי)
        if (shape?.type === 'check') done = { type: 'pen', color: done.color, width: done.width, points: shape.points };
        else done = shape ? { ...shape, color: done.color, width: done.width } : { type: 'pen', color: done.color, width: done.width, points: done.points };
        root.dataset.lastSmartShape = shape ? shape.type : 'pen';
      }
      // The new mark is the current one (colour, thickness, the arrow keys), without handles: the next press draws.
      if (markup.isMeaningful(done)) { addShape(done); chooseShape(done, { onPurpose: false }); }
      syncToolbar();
      updateCursor();
      planAim();
      return schedule();
    }
    if (adjusting) { adjusting = null; return schedule(); }
    if (!dragStart) return;
    dragEnd = point;
    const dragged = dragSelection();
    const start = dragStart;
    dragStart = null;
    document.body.dataset.dragging = 'false';
    if (dragged) return choose(dragged, { markupNow: event.ctrlKey });
    // A click: the window part under the pointer, or the whole screen when there is none.
    pointer = start;
    shiftHeld = event.shiftKey;
    choose(hoveredTarget() || screenBounds(), { markupNow: event.ctrlKey });
  }
  window.addEventListener('pointerup', (event) => {
    if (!session || finished || event.button !== 0) return;
    release(pointFrom(event), event);
  });
  // The system took the pointer in the middle of a press: nothing is chosen or saved by it, a mark drawn so far stays.
  window.addEventListener('pointercancel', () => {
    if (!session || finished) return;
    pressEnded('המערכת ביטלה');
    takePress();
    if (changingShape) endShapeChange();
    const done = drawing && finishedDrawing(drawing);
    if (done && markup.isMeaningful(done)) addShape(done);
    drawing = null;
    adjusting = null;
    dragStart = null;
    dragEnd = null;
    document.body.dataset.dragging = 'false';
    syncToolbar();
    schedule();
  });

  window.addEventListener('dblclick', (event) => {
    // A double click on a mark does not save: the second click of a quick pair must not end the work.
    if (selected && tool === 'move' && inside(pointFrom(event), selected) && !shapeEdit.shapeAt(shapes, pointFrom(event))) finish(selected, 'save');
  });
  window.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const toolButton = event.target.closest?.('#toolbar [data-tool]');
    if (toolButton && selected) return openToolKeys(toolButton.dataset.tool);
    if (!selected) cancel();
  });

  window.addEventListener('keydown', (event) => {
    if (!session || finished) return;
    shiftHeld = event.shiftKey;
    if (listeningTool) { event.preventDefault(); return takeToolKey(event); }
    if (event.key === 'Escape') { event.preventDefault(); return pressEscape(); }
    if (selected) {
      if (event.key === 'Enter') { event.preventDefault(); return finish(selected, 'save'); }
      if (activeShape && (event.key === 'Delete' || event.key === 'Backspace')) { event.preventDefault(); return deleteActiveShape(); }
      const nudge = activeShape && !event.ctrlKey && { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (nudge) { event.preventDefault(); return nudgeActiveShape(nudge[0] * (event.shiftKey ? 10 : 1), nudge[1] * (event.shiftKey ? 10 : 1)); }
      if (event.ctrlKey && event.code === 'KeyC') { event.preventDefault(); return finish(selected, 'copy'); }
      if (event.ctrlKey && event.code === 'KeyZ') { event.preventDefault(); return undo(); }
      if (event.ctrlKey && event.code === 'KeyE') { event.preventDefault(); return finish(selected, 'edit'); }
      const keyedTool = event.ctrlKey ? null : toolKeys.toolForKey(keyMap, event.code);
      if (keyedTool) {
        event.preventDefault();
        // Held down, the key repeats by itself: only a press of its own goes on to the next way of erasing.
        if (keyedTool !== 'erase' || tool !== 'erase') return setTool(keyedTool);
        return event.repeat ? undefined : nextEraseMode();
      }
      if (event.key === 'Shift') planAim();
      return;
    }
    if (event.key === 'Enter' && session.last && session.purpose === 'capture') { event.preventDefault(); return choose(session.last); }
    // 1–9: a saved area (newest is 1).
    const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
    if (digit && session.saved[Number(digit) - 1]) { event.preventDefault(); return choose(session.saved[Number(digit) - 1].rect); }
    if (event.key === ' ' || event.code === 'Space') { event.preventDefault(); return choose(screenBounds()); }
    // C: the colour under the pointer (shown in the magnifier) goes to the clipboard as #RRGGBB.
    if (event.code === 'KeyC' && !event.ctrlKey && pointer) {
      event.preventDefault();
      const hex = colourAt(Math.floor(pointer.x * session.scale), Math.floor(pointer.y * session.scale));
      api.copyText?.(hex);
      root.dataset.copiedColour = hex;
      return showNote(`הועתק קוד הצבע ${hex}`);
    }
    // Arrows fine-tune the corner being dragged, one screen point at a time (Shift: ten).
    const step = event.shiftKey ? 10 : 1;
    const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
    if (delta && pointer) {
      event.preventDefault();
      pointer = { x: Math.min(Math.max(0, pointer.x + delta[0]), session.width), y: Math.min(Math.max(0, pointer.y + delta[1]), session.height) };
      if (dragStart) dragEnd = pointer;
    }
    schedule();
  });
  window.addEventListener('keyup', (event) => {
    shiftHeld = event.shiftKey;
    if (event.key === 'Shift') planAim();
    schedule();
  });

  // ---- Session start ------------------------------------------------------------------------------------
  function renderHint(purpose, savedCount = 0) {
    const [first, ...rest] = HINTS[purpose] || HINTS.capture;
    if (purpose === 'capture') rest.unshift(session.markup ? 'שחרור — סרגל סימון לפני השמירה' : 'שחרור — נשמר מיד · עם קונטרול: סימון לפני השמירה');
    if (savedCount && purpose !== 'ocr' && purpose !== 'color') rest.splice(rest.length - 1, 0, savedCount === 1 ? 'מקש 1 האזור השמור' : `מקשים 1–${savedCount} אזורים שמורים`);
    const bold = document.createElement('b');
    bold.textContent = first;
    hint.replaceChildren(bold, ...rest.map((text) => Object.assign(document.createElement('span'), { textContent: text })));
  }

  api.onStart((data) => {
    session = {
      displayId: data.displayId, width: data.width, height: data.height, scale: data.image.width / data.width,
      windows: data.windows || [], last: data.last || null, purpose: data.purpose || 'capture', markup: data.markup !== false,
      saved: Array.isArray(data.saved) ? data.saved : []
    };
    finished = false;
    dragStart = null;
    dragEnd = null;
    selected = null;
    shapes = [];
    history = [];
    takePress();
    held = null;
    changingShape = null;
    pressInfo = null;
    drawing = null;
    adjusting = null;
    textAt = null;
    textInput.hidden = true;
    tool = 'move';
    chooseShape(null);
    clearAim();
    markup.forgetErased();
    closeToolKeys();
    fontMenu.hidden = true;
    eraseMenu.hidden = true;
    refreshEraseAi();
    pointer = data.pointer || null;
    document.body.dataset.dragging = 'false';
    document.body.dataset.editing = 'false';
    document.body.dataset.hint = String(data.hint !== false);
    document.body.style.cursor = baseCursor();
    root.dataset.regionEditing = 'false';
    delete root.dataset.regionAfter;
    renderHint(session.purpose, session.saved.length);
    root.dataset.savedAreas = String(session.saved.length);
    note.hidden = true;
    syncToolbar();
    drawFrozen(data.image);
    drawMarks();
    root.dataset.regionWindows = String(session.windows.length);
    root.dataset.regionParts = String(session.windows.reduce((sum, item) => sum + (item.parts?.length || 0), 0));
    root.dataset.regionReady = String(Date.now());
    api.ready(data.displayId);
  });
  // Escape held by the main process while the overlay is open (it works even without keyboard focus).
  api.onKey?.((key) => {
    if (key !== 'Escape' || !session || finished) return;
    pressEscape();
  });
  // The capture is over and the window hidden: give back the two full-screen pictures (tens of megabytes on large
  // screens). The next start draws them again at full size.
  api.onRelease?.(() => {
    flushJournal();
    takePress();
    clearTimeout(aimTimer);
    setAim(null);
    markup.forgetErased();
    session = null;
    shapes = [];
    history = [];
    activeShape = null;
    chosen = false;
    changingShape = null;
    held = null;
    drawing = null;
    frozen.width = 0;
    frozen.height = 0;
    marks.width = 0;
    marks.height = 0;
    root.dataset.regionReleased = String(Date.now());
  });
  // Report the first painted frame after the window appears, so it is revealed without a stale picture.
  api.onShown(() => requestAnimationFrame(() => requestAnimationFrame(() => api.visible(session?.displayId))));
})();
