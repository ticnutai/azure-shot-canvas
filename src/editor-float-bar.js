// A small bar that floats next to the chosen item in the image editor (like the one on the frozen screen): colours,
// thickness (or text size), duplicate, bring to front and delete, without reaching for the side panel. For an erased place:
// how it is filled, and bringing back what was there. It hides while the item is dragged, stretched or its text is being
// typed, and comes back when that ends.
(() => {
  const COLORS = ['#f13c50', '#ff8a00', '#ffc929', '#27ae60', '#16b8c9', '#2f80ed', '#8e44ad', '#ff4fa3', '#111111', '#ffffff'];
  const bar = document.createElement('div');
  bar.id = 'editor-float-bar';
  bar.className = 'editor-float-bar';
  bar.hidden = true;
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'עריכת הפריט שנבחר');
  bar.innerHTML = `
    <label class="float-erase"><span>מילוי</span><select data-float-erase title="איך למלא את המקום שנמחק">${(window.AurumSmartErase?.METHODS || []).map(({ id, label }) => `<option value="${id}">${label}</option>`).join('')}<option value="own" hidden>צבע משלי</option></select></label>
    <div class="float-colors">${COLORS.map((color) => `<button type="button" class="float-swatch" data-float-color="${color}" style="--swatch:${color}" title="צבע"></button>`).join('')}
      <label class="float-swatch float-custom" title="צבע אחר"><input type="color" data-float-custom value="#f13c50"></label></div>
    <span class="float-sep"></span>
    <div class="float-size"><button type="button" data-float-size="-1" title="דק יותר / קטן יותר">−</button><output data-float-value>6</output><button type="button" data-float-size="1" title="עבה יותר / גדול יותר">+</button></div>
    <span class="float-sep"></span>
    <button type="button" class="float-action" data-float-action="duplicate" title="שכפול (Ctrl+D)">⧉</button>
    <button type="button" class="float-action" data-float-action="front" title="הבאה לחזית">⬆</button>
    <button type="button" class="float-action float-delete" data-float-action="delete" title="מחיקה (Delete)">🗑</button>
    <button type="button" class="float-restore" data-float-action="restore" title="מה שהיה במקום חוזר (Delete)">↺ ביטול המחיקה</button>`;
  document.body.append(bar);

  let engine = null;
  let hiddenWhileWorking = false;
  const active = () => engine?.canvas.getActiveObject() || null;
  const kindOf = (object) => object?.toolType || object?.type || '';
  const isText = (object) => ['text', 'callout', 'textbox', 'i-text'].includes(kindOf(object)) || typeof object?.fontSize === 'number' && typeof object?.text === 'string';

  function sizeOf(object) {
    if (isText(object)) return Math.round(object.fontSize || 42);
    if (kindOf(object).includes('arrow')) return Math.round(object.getObjects?.()[0]?.strokeWidth || 6);
    if (kindOf(object) === 'magnify') return Math.round(object.getObjects?.()[1]?.strokeWidth || 6);
    return Math.round(object.strokeWidth || 6);
  }

  // Where the item is on the page: its corners, through the zoom and the canvas's place.
  function clientBox(object) {
    const element = engine.canvas.upperCanvasEl;
    const box = element.getBoundingClientRect();
    const view = engine.canvas.viewportTransform;
    const ratio = box.width / engine.canvas.getWidth();
    const points = (object.getCoords?.() || []).map((point) => ({ x: box.left + (point.x * view[0] + view[4]) * ratio, y: box.top + (point.y * view[3] + view[5]) * ratio }));
    if (!points.length) return null;
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  }

  function place() {
    const object = active();
    const workspace = document.querySelector('#editor-workspace');
    if (!engine || !object || hiddenWhileWorking || object.isEditing || !workspace || !workspace.offsetParent) { bar.hidden = true; return; }
    const target = clientBox(object);
    if (!target) { bar.hidden = true; return; }
    bar.hidden = false;
    bar.dataset.kind = kindOf(object);
    const fill = bar.querySelector('[data-float-erase]');
    if (object.eraseSpec && document.activeElement !== fill) fill.value = object.eraseSpec.color ? 'own' : object.eraseSpec.method;
    fill.disabled = !object.eraseSpec;
    bar.querySelector('[data-float-value]').textContent = String(sizeOf(object));
    const color = engine.colorOf(object);
    bar.querySelectorAll('[data-float-color]').forEach((button) => button.classList.toggle('active', String(color).toLowerCase() === button.dataset.floatColor));
    const area = workspace.getBoundingClientRect();
    const width = bar.offsetWidth;
    const height = bar.offsetHeight;
    // Above the item; under it when there is no room above; inside the work area either way.
    let top = target.top - height - 12;
    if (top < area.top + 4) top = target.bottom + 12;
    if (top + height > area.bottom - 4) top = Math.max(area.top + 4, Math.min(target.top + 8, area.bottom - height - 4));
    const left = Math.max(area.left + 4, Math.min((target.left + target.right) / 2 - width / 2, area.right - width - 4));
    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(top)}px`;
  }
  const schedule = () => requestAnimationFrame(place);

  function applyStyle(patch) {
    if (!engine || !active()) return;
    engine.setStyle(patch);
    engine.emitSelection();
    schedule();
  }

  bar.addEventListener('pointerdown', (event) => event.stopPropagation());
  bar.addEventListener('click', (event) => {
    const object = active();
    if (!object) return;
    const swatch = event.target.closest('[data-float-color]');
    if (swatch) {
      const color = swatch.dataset.floatColor;
      return applyStyle(kindOf(object) === 'highlight' ? { stroke: color, fill: color } : { stroke: color });
    }
    const step = event.target.closest('[data-float-size]');
    if (step) {
      const direction = Number(step.dataset.floatSize);
      const current = sizeOf(object);
      if (isText(object)) return applyStyle({ fontSize: Math.max(8, Math.min(400, current + direction * Math.max(2, Math.round(current * 0.1)))) });
      return applyStyle({ strokeWidth: Math.max(1, Math.min(60, current + direction * (current >= 12 ? 2 : 1))) });
    }
    const action = event.target.closest('[data-float-action]')?.dataset.floatAction;
    if (action === 'duplicate') engine.duplicateSelected().then(schedule);
    if (action === 'front') { engine.moveLayer('front'); schedule(); }
    if (action === 'delete' || action === 'restore') { engine.deleteSelected(); bar.hidden = true; }
  });
  bar.querySelector('[data-float-custom]').addEventListener('input', (event) => {
    const object = active();
    if (!object) return;
    const color = event.target.value;
    applyStyle(kindOf(object) === 'highlight' ? { stroke: color, fill: color } : { stroke: color });
  });

  // Another way to fill the chosen erased place. When it cannot be used (its model is not here), the old one is shown again.
  bar.querySelector('[data-float-erase]').addEventListener('change', async (event) => {
    const select = event.target;
    await engine?.setErase({ method: select.value, color: null });
    select.blur();
    schedule();
  });

  // Called each time the editor makes a new canvas.
  function attach(next) {
    engine = next;
    bar.hidden = true;
    hiddenWhileWorking = false;
    const canvas = engine.canvas;
    const working = () => { hiddenWhileWorking = true; bar.hidden = true; };
    const done = () => { hiddenWhileWorking = false; schedule(); };
    canvas.on('selection:created', schedule);
    canvas.on('selection:updated', schedule);
    canvas.on('selection:cleared', () => { bar.hidden = true; });
    canvas.on('object:moving', working);
    canvas.on('object:scaling', working);
    canvas.on('object:rotating', working);
    canvas.on('object:resizing', working);
    canvas.on('mouse:up', done);
    canvas.on('object:modified', done);
    canvas.on('text:editing:entered', () => { bar.hidden = true; });
    canvas.on('text:editing:exited', schedule);
    canvas.on('after:render', () => { if (!bar.hidden) place(); });
  }

  document.querySelector('#editor-workspace')?.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  window.aurumEditorFloat = { attach, place, hide: () => { bar.hidden = true; } };
})();
