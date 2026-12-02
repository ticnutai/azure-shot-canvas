(() => {
  const api = window.screenStudio;
  const shell = document.querySelector('#image-editor-shell');
  if (!shell) return;
  // The editing engine (about 300 KB) is not part of the studio's start: it loads the first time the editor opens,
  // or quietly a few seconds after start when nothing else is happening, so the first opening is still instant.
  let engineLoading = null;
  const ensureEngine = () => {
    if (window.AurumImageEditorEngine) return Promise.resolve();
    engineLoading ||= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'editor-engine.js';
      script.onload = () => resolve();
      script.onerror = () => { engineLoading = null; reject(new Error('מנוע העורך לא נטען')); };
      document.head.append(script);
    });
    return engineLoading;
  };
  const idle = window.requestIdleCallback || ((callback) => setTimeout(callback, 200));
  setTimeout(() => idle(() => ensureEngine().catch(() => {})), 8000);
  const $ = (selector) => shell.querySelector(selector);
  const $$ = (selector) => [...shell.querySelectorAll(selector)];
  let engine = null;
  let sourcePath = null;
  let mode = 'quick';
  let dirty = false;

  const setDirty = (value = true) => {
    dirty = value;
    shell.dataset.editorDirty = String(value);
    $('#editor-save-state').textContent = value ? 'יש שינויים שטרם נשמרו' : 'הפרויקט נשמר מקומית';
    updateStats();
  };

  const updateStats = () => {
    if (!engine) return;
    const stats = engine.stats();
    $('#editor-stats').innerHTML = `אובייקטים: <b>${stats.objects}</b><br>רזולוציה: <b>${stats.width}×${stats.height}</b><br>היסטוריה: <b>${stats.history}</b><br>השחרות בטוחות: <b>${stats.secureRedactions}</b>`;
  };

  const selectTool = (tool) => {
    engine?.setTool(tool);
    $$('[data-editor-tool]').forEach((button) => button.classList.toggle('active', button.dataset.editorTool === tool));
    shell.dispatchEvent(new CustomEvent('aurum:editor-tool', { detail: tool }));
    const eraseOptions = $('#editor-erase-options');
    if (eraseOptions) eraseOptions.hidden = !['erase', 'erase-brush'].includes(tool);
  };

  // The picture fits the whole work area, less only the area's own padding.
  const fitSpace = () => {
    const workspace = $('#editor-workspace');
    const style = getComputedStyle(workspace);
    return [
      Math.max(50, workspace.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)),
      Math.max(50, workspace.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom))
    ];
  };

  const setMode = (next) => {
    mode = next === 'professional' ? 'professional' : 'quick';
    shell.dataset.editorMode = mode;
    $$('[data-editor-mode]').forEach((button) => button.classList.toggle('active', button.dataset.editorMode === mode));
  };

  // ---- The artificial intelligence model for erasing: its state, its one-time download -------------------------------
  const aiState = { ready: false, downloading: false };
  function setAiStatus(text) {
    const status = $('#editor-ai-status');
    const button = $('#editor-ai-download');
    if (!status) return;
    status.textContent = text || (aiState.ready ? 'בינה מלאכותית: מוכנה. במצב אוטומטי היא משמשת לתמונות עשירות.' : aiState.downloading ? 'בינה מלאכותית: מורידה…' : 'בינה מלאכותית: עוד לא הורדה. לתמונות, לאנשים ולחפצים.');
    if (button) button.hidden = aiState.ready || aiState.downloading;
    shell.dataset.aiReady = String(aiState.ready);
  }
  async function refreshAi() {
    if (!window.AurumAiErase) { const row = $('#editor-ai-row'); if (row) row.hidden = true; return; }
    try { Object.assign(aiState, await window.AurumAiErase.status()); } catch {}
    setAiStatus();
  }
  $('#editor-ai-download')?.addEventListener('click', async () => {
    aiState.downloading = true;
    setAiStatus();
    try {
      await window.AurumAiErase.download((received, total) => setAiStatus(`בינה מלאכותית: מורידה… ${Math.round((received / total) * 100)}%`));
      aiState.ready = true;
    } catch (error) {
      setAiStatus(`ההורדה לא הצליחה: ${error.message}`);
      aiState.downloading = false;
      return;
    }
    aiState.downloading = false;
    setAiStatus();
  });
  refreshAi();

  const createEngine = () => {
    engine?.dispose();
    const canvas = document.createElement('canvas');
    canvas.id = 'editor-canvas';
    $('#editor-canvas-wrap').replaceChildren(canvas);
    engine = new window.AurumImageEditorEngine(canvas, {
      // Smart erase: how to fill (and the user's own colour, when chosen); what was done is shown under the choice.
      getEraseOptions: () => {
        const own = $('#editor-erase-own')?.checked;
        const hex = $('#editor-erase-color')?.value || '#ffffff';
        return { method: own ? 'solid' : ($('#editor-erase-method')?.value || 'auto'), color: own ? [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).concat(255) : null, aiReady: aiState.ready };
      },
      // Artificial intelligence: only once its model is on this computer.
      aiInpaint: window.AurumAiErase ? async (image, mask) => {
        if (!aiState.ready) throw new Error('צריך קודם להוריד את מודל הבינה המלאכותית (הכפתור בלוח המחיקה)');
        setAiStatus('בינה מלאכותית: עובדת על התמונה…');
        try { return await window.AurumAiErase.inpaint(image, mask); } finally { setAiStatus(); }
      } : null,
      onEraseError: (error) => {
        const note = $('#editor-erase-result');
        if (note) note.textContent = `המחיקה לא בוצעה: ${error.message}`;
        shell.dataset.lastErase = 'error';
      },
      onErase: (result) => {
        const names = window.AurumSmartErase?.METHOD_NAMES || {};
        const text = result.method === 'ai' ? 'נמחק. המקום מולא בבינה מלאכותית.' : `נמחק. המקום מולא ב${names[result.method] || 'רקע'}${result.method === 'solid' ? ` (${result.hex})` : ''}.`;
        const note = $('#editor-erase-result');
        if (note) note.textContent = text;
        shell.dataset.lastErase = result.method;
        if (result.method === 'solid' && !$('#editor-erase-own')?.checked) $('#editor-erase-color').value = result.hex.toLowerCase();
      },
      onHistory: ({ canUndo, canRedo }) => { $('#editor-undo').disabled = !canUndo; $('#editor-redo').disabled = !canRedo; setDirty(true); },
      onZoom: (zoom) => {
        const percent = Math.round(zoom * 100);
        $('#editor-zoom').textContent = `${percent}%`;
        $('#editor-zoom-range').value = String(Math.max(5, Math.min(400, percent)));
        shell.dataset.editorZoom = String(percent);
      },
      onSelection: (selection) => {
        if (!selection) return;
        if (selection.stroke && /^#[0-9a-f]{6}$/i.test(selection.stroke)) $('#editor-stroke').value = selection.stroke;
        $('#editor-width').value = selection.strokeWidth || 6;
        $('#editor-width-output').textContent = String(Math.round(selection.strokeWidth || 6));
        $('#editor-opacity').value = Math.round((selection.opacity ?? 1) * 100);
        $('#editor-opacity-output').textContent = `${Math.round((selection.opacity ?? 1) * 100)}%`;
        if (selection.fontSize) { $('#editor-font-size').value = selection.fontSize; $('#editor-font-output').textContent = String(Math.round(selection.fontSize)); }
        if (selection.fontFamily && [...$('#editor-font').options].some((option) => option.value === selection.fontFamily)) $('#editor-font').value = selection.fontFamily;
        if (selection.fontFamily) $('#editor-bold').checked = isBold(selection.fontWeight);
        if (selection.text !== undefined) $('#editor-text').value = selection.text;
      },
      onRequestImage: () => $('#editor-overlay-file').click()
    });
    engine.setStyle({ fontFamily: textChoice.font, fontWeight: textChoice.bold ? 'bold' : 'normal' });
    engine.setViewportSize(...fitSpace());
    // The bar that floats next to the chosen item (colours, thickness, duplicate, delete).
    window.aurumEditorFloat?.attach(engine);
  };

  // The picture being loaded into the editor (null when none is).
  let loading = null;
  async function openEditor(filePath, requestedMode = 'quick') {
    const payload = await api.loadEditorImage(filePath);
    shell.classList.remove('hidden');
    shell.dataset.editorReady = 'false';
    document.documentElement.dataset.editorOpen = 'true';
    document.documentElement.dataset.activePage = 'edit';
    document.querySelectorAll('.sidebar .nav-item').forEach((button) => button.classList.toggle('active', button.dataset.action === 'edit'));
    setMode(requestedMode);
    window.aurumEditorToolbar?.place();
    await ensureEngine();
    if (shell.classList.contains('hidden')) return;
    createEngine();
    const opened = engine;
    sourcePath = payload.path;
    $('#editor-file-name').textContent = payload.name;
    // Closed while the picture was still loading: the canvas is let go only when the loading is over (closeEditor
    // waits for it), and nothing more is done here.
    loading = opened.load(payload.dataUrl, payload.project);
    await loading.finally(() => { loading = null; });
    if (engine !== opened) return;
    selectTool('select');
    setDirty(false);
    updateStats();
    fitAfterLayout();
    shell.dataset.editorReady = 'true';
    shell.dispatchEvent(new CustomEvent('aurum:editor-opened', { detail: sourcePath }));
  }

  // The strip shows a video instead of the picture: the picture is let go (nothing left to edit or save by mistake).
  function leavePicture(name) {
    window.aurumEditorFloat?.hide();
    const leaving = engine;
    engine = null; sourcePath = null;
    setDirty(false);
    $('#editor-save-state').textContent = 'סרטון';
    $('#editor-file-name').textContent = name;
    if (loading) loading.catch(() => {}).finally(() => leaving?.dispose()); else leaving?.dispose();
  }

  // Every picture opens filling the whole work area: a zoom set by hand on an earlier picture is forgotten, and the
  // space is measured again once the panels have settled (they appear a moment after the editor opens).
  function fitAfterLayout() {
    const workspace = $('#editor-workspace');
    workspace.dataset.manualZoom = 'false';
    const fit = () => { if (engine && workspace.dataset.manualZoom !== 'true') engine.setViewportSize(...fitSpace()); };
    fit();
    requestAnimationFrame(() => requestAnimationFrame(fit));
    setTimeout(fit, 250);
  }

  async function save(modeToSave = 'overwrite') {
    if (!engine || !sourcePath) return;
    $('#editor-save-state').textContent = 'שומר…';
    let result;
    try {
      result = await api.saveEditorImage({ sourcePath, mode: modeToSave === 'copy' ? 'copy' : 'overwrite', dataUrl: engine.exportDataUrl(), project: engine.serializeProject(sourcePath) });
    } catch (error) {
      $('#editor-save-state').textContent = `השמירה נכשלה: ${error?.message || 'שגיאה לא ידועה'}`;
      return;
    }
    sourcePath = result.path;
    $('#editor-file-name').textContent = result.name;
    setDirty(false);
    window.dispatchEvent(new CustomEvent('aurum:library-changed'));
  }

  function closeEditor(force = false) {
    if (dirty && !force && !confirm('יש שינויים שטרם נשמרו. לסגור את העורך?')) return;
    shell.classList.add('hidden');
    window.aurumEditorFloat?.hide();
    shell.dataset.editorReady = 'false';
    document.documentElement.dataset.editorOpen = 'false';
    const content = document.querySelector('.content-shell');
    const activePage = content?.dataset.activePage || 'capture';
    document.documentElement.dataset.activePage = activePage;
    const activeNavigation = content?.dataset.activeNavigation || activePage;
    document.querySelectorAll('.sidebar .nav-item').forEach((button) => {
      const action = button.dataset.action || button.dataset.page;
      button.classList.toggle('active', button.dataset.page === activePage && action === activeNavigation);
    });
    // A picture still loading draws onto the canvas: it is released once that is over, not under it.
    const closing = engine;
    engine = null; sourcePath = null;
    dirty = false;
    if (loading) loading.catch(() => {}).finally(() => closing?.dispose()); else closing?.dispose();
    shell.dispatchEvent(new CustomEvent('aurum:editor-closed'));
  }

  // Moving a zoomed picture: drag with the middle mouse button, or hold the space bar and drag.
  {
    const workspace = $('#editor-workspace');
    let spaceHeld = false;
    let pan = null;
    document.addEventListener('keydown', (event) => {
      if (event.code !== 'Space' || shell.classList.contains('hidden') || /input|textarea|select/i.test(event.target.tagName) || engine?.isEditingText()) return;
      spaceHeld = true; workspace.style.cursor = 'grab'; event.preventDefault();
    });
    document.addEventListener('keyup', (event) => { if (event.code === 'Space') { spaceHeld = false; if (!pan) workspace.style.cursor = ''; } });
    workspace.addEventListener('pointerdown', (event) => {
      if (!(event.button === 1 || (event.button === 0 && spaceHeld))) return;
      event.preventDefault(); event.stopPropagation();
      pan = { x: event.clientX, y: event.clientY, left: workspace.scrollLeft, top: workspace.scrollTop, id: event.pointerId };
      workspace.setPointerCapture(event.pointerId);
      workspace.style.cursor = 'grabbing';
    }, true);
    workspace.addEventListener('pointermove', (event) => {
      if (!pan) return;
      workspace.scrollLeft = pan.left - (event.clientX - pan.x);
      workspace.scrollTop = pan.top - (event.clientY - pan.y);
    }, true);
    const endPan = () => { if (!pan) return; pan = null; workspace.style.cursor = spaceHeld ? 'grab' : ''; };
    workspace.addEventListener('pointerup', endPan, true);
    workspace.addEventListener('pointercancel', endPan, true);
  }

  window.aurumEditor = { open: openEditor, close: closeEditor, currentName: () => $('#editor-file-name').textContent, currentPath: () => sourcePath, leavePicture, isDirty: () => Boolean(engine) && dirty, hasSelection: () => Boolean(engine?.hasSelection()), isEditingText: () => Boolean(engine?.isEditingText()), isOpen: () => !shell.classList.contains('hidden'), stats: () => engine?.stats(), objects: () => engine?.annotationsJson() || [], exportDataUrl: () => engine?.exportDataUrl(),
    // Where a point of the picture is on the page (for checks that press the mouse on the picture).
    sceneToClient: (x, y) => {
      const box = engine.canvas.upperCanvasEl.getBoundingClientRect();
      const view = engine.canvas.viewportTransform;
      const ratio = box.width / engine.canvas.getWidth();
      return { x: box.left + (x * view[0] + view[4]) * ratio, y: box.top + (y * view[3] + view[5]) * ratio };
    } };
  $$('[data-editor-tool]').forEach((button) => button.addEventListener('click', () => selectTool(button.dataset.editorTool)));
  $$('[data-editor-mode]').forEach((button) => button.addEventListener('click', () => setMode(button.dataset.editorMode)));
  $('#editor-close').addEventListener('click', () => closeEditor());
  document.querySelector('.sidebar')?.addEventListener('click', (event) => {
    const navigation = event.target.closest('.nav-item[data-page]');
    if (!navigation || shell.classList.contains('hidden') || navigation.dataset.action === 'edit') return;
    if (dirty && !confirm('יש שינויים שטרם נשמרו. לעבור למסך אחר?')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    closeEditor(true);
  }, true);
  $('#editor-save').addEventListener('click', () => save());
  $('#editor-save-copy').addEventListener('click', () => save('copy'));
  $('#editor-copy').addEventListener('click', () => copyToClipboard());
  $('#editor-beautify')?.addEventListener('click', async () => {
    if (!engine) return;
    const button = $('#editor-beautify');
    button.disabled = true;
    try {
      const result = await window.aurumImageFinish.beautify(engine.exportDataUrl(), $('#editor-beautify-style').value);
      const saved = await api.saveScreenshot(result.bytes);
      shell.dataset.beautifiedPath = saved.path;
      $('#editor-save-state').textContent = `נשמרה תמונה מעוצבת חדשה (${result.width}×${result.height})`;
      window.dispatchEvent(new CustomEvent('aurum:library-changed'));
    } catch (error) {
      $('#editor-save-state').textContent = `הייצוא המעוצב נכשל: ${error.message}`;
    } finally {
      button.disabled = false;
    }
  });  const smartRedact = $('#editor-smart-redact');
  if (!api.detectSensitiveRegions) smartRedact?.classList.add('hidden');
  smartRedact?.addEventListener('click', async () => {
    if (!engine) return;
    smartRedact.disabled = true;
    shell.dataset.smartRedact = 'running';
    $('#editor-save-state').textContent = 'מאתר מידע רגיש בתמונה…';
    try {
      const { dataUrl, scale } = engine.backgroundForOcr();
      const result = await api.detectSensitiveRegions(dataUrl);
      const added = engine.addRedactions(result.regions, scale);
      $('#editor-save-state').textContent = added ? `הושחרו ${added} פריטים: ${result.summary}` : 'לא נמצא מידע רגיש בתמונה';
      shell.dataset.smartRedact = String(added);
    } catch (error) {
      $('#editor-save-state').textContent = `האיתור נכשל: ${error.message}`;
      shell.dataset.smartRedact = 'error';
    } finally {
      smartRedact.disabled = false;
    }
  });
  $('#editor-undo').addEventListener('click', () => engine.undo()); $('#editor-redo').addEventListener('click', () => engine.redo());
  const setManualZoom = (zoom) => { $('#editor-workspace').dataset.manualZoom = 'true'; engine.setZoom(zoom); };
  const fitEditor = () => { $('#editor-workspace').dataset.manualZoom = 'false'; engine.fitToViewport(); };
  $('#editor-fit').addEventListener('click', fitEditor);
  $('#editor-zoom-in').addEventListener('click', () => setManualZoom(engine.stats().zoom * 1.2));
  $('#editor-zoom-out').addEventListener('click', () => setManualZoom(engine.stats().zoom / 1.2));
  $('#editor-zoom-range').addEventListener('input', (event) => setManualZoom(Number(event.target.value) / 100));
  $('#editor-workspace').addEventListener('wheel', (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    setManualZoom(engine.stats().zoom * (event.deltaY < 0 ? 1.12 : 1 / 1.12));
  }, { passive: false });
  $('#editor-delete').addEventListener('click', () => engine.deleteSelected()); $('#editor-duplicate').addEventListener('click', () => engine.duplicateSelected());
  $('#editor-snap').addEventListener('change', (event) => engine.setSnap(event.target.checked));
  $('[data-editor-layer="front"]').addEventListener('click', () => engine.moveLayer('front')); $('[data-editor-layer="back"]').addEventListener('click', () => engine.moveLayer('back'));
  $('[data-editor-align="horizontal"]').addEventListener('click', () => engine.alignSelected('horizontal')); $('[data-editor-align="vertical"]').addEventListener('click', () => engine.alignSelected('vertical'));
  $('#editor-stroke').addEventListener('input', (event) => engine.setStyle({ stroke: event.target.value })); $('#editor-fill').addEventListener('input', (event) => engine.setStyle({ fill: event.target.value })); $('#editor-fill-none').addEventListener('click', () => engine.setStyle({ fill: 'transparent' }));
  $('#editor-width').addEventListener('input', (event) => { $('#editor-width-output').textContent = event.target.value; engine.setStyle({ strokeWidth: Number(event.target.value) }); });
  $('#editor-opacity').addEventListener('input', (event) => { $('#editor-opacity-output').textContent = `${event.target.value}%`; engine.setStyle({ opacity: Number(event.target.value) / 100 }); });
  $('#editor-font-size').addEventListener('input', (event) => { $('#editor-font-output').textContent = event.target.value; engine.setStyle({ fontSize: Number(event.target.value) }); });
  $('#editor-text').addEventListener('input', (event) => engine.setStyle({ text: event.target.value }));
  // Font and bold: change the chosen text, and are remembered for the next text.
  const isBold = (weight) => weight === 'bold' || Number(weight) >= 600;
  const textFonts = window.AurumTextFonts;
  const TEXT_CHOICE = 'aurum-editor-text';
  const textChoice = textFonts.load(TEXT_CHOICE, { font: 'Segoe UI', bold: false });
  for (const { name, label } of textFonts.available()) $('#editor-font').append(new Option(label, name));
  $('#editor-font').value = textChoice.font;
  $('#editor-bold').checked = textChoice.bold;
  $('#editor-font').addEventListener('change', (event) => { textChoice.font = event.target.value; textFonts.save(TEXT_CHOICE, textChoice); engine?.setStyle({ fontFamily: textChoice.font }); });
  $('#editor-bold').addEventListener('change', (event) => { textChoice.bold = event.target.checked; textFonts.save(TEXT_CHOICE, textChoice); engine?.setStyle({ fontWeight: textChoice.bold ? 'bold' : 'normal' }); });
  const addImageFile = (file) => { const reader = new FileReader(); reader.onload = () => engine?.addOverlay(reader.result); reader.readAsDataURL(file); };
  $('#editor-overlay-file').addEventListener('change', (event) => { const file = event.target.files[0]; if (!file) return; addImageFile(file); event.target.value = ''; });
  const copyToClipboard = async () => { await api.copyEditorImage(engine.exportDataUrl()); $('#editor-save-state').textContent = 'התמונה הועתקה ללוח'; };
  // Ctrl+V: an image on the system clipboard becomes a layer; otherwise paste the last copied shapes.
  document.addEventListener('paste', (event) => {
    if (!engine || shell.classList.contains('hidden') || /input|textarea/i.test(event.target.tagName) || engine.isEditingText()) return;
    const file = [...(event.clipboardData?.files || [])].find((item) => item.type.startsWith('image/'));
    event.preventDefault();
    if (file) addImageFile(file); else engine.pasteCopied();
  });
  // Window resized, tool bar moved, a side panel folded: the picture is fitted again to the new free space
  // (unless the user set the zoom by hand).
  new ResizeObserver(() => {
    if (!engine || shell.classList.contains('hidden')) return;
    const [width, height] = fitSpace();
    if ($('#editor-workspace').dataset.manualZoom === 'true') engine.viewportSize = { width, height };
    else engine.setViewportSize(width, height);
  }).observe($('#editor-workspace'));
  document.addEventListener('keydown', (event) => {
    if (!engine || shell.classList.contains('hidden')) return;
    const targetIsInput = /input|textarea/i.test(event.target.tagName);
    if (targetIsInput && event.ctrlKey && (event.code === 'KeyZ' || event.code === 'KeyY')) return;
    if (event.ctrlKey && event.code === 'KeyZ') { event.preventDefault(); return event.shiftKey ? engine.redo() : engine.undo(); }
    if (event.ctrlKey && event.code === 'KeyY') { event.preventDefault(); return engine.redo(); }
    if (event.ctrlKey && event.code === 'KeyS') { event.preventDefault(); return save(); }
    if (event.ctrlKey && (event.code === 'Equal' || event.code === 'NumpadAdd')) { event.preventDefault(); return setManualZoom(engine.stats().zoom * 1.2); }
    if (event.ctrlKey && (event.code === 'Minus' || event.code === 'NumpadSubtract')) { event.preventDefault(); return setManualZoom(engine.stats().zoom / 1.2); }
    if (event.ctrlKey && (event.code === 'Digit0' || event.code === 'Numpad0')) { event.preventDefault(); return fitEditor(); }
    if (targetIsInput || engine.isEditingText()) return;
    if (event.ctrlKey && event.code === 'KeyA') { event.preventDefault(); return engine.selectAll(); }
    if (event.ctrlKey && event.code === 'KeyD') { event.preventDefault(); return engine.duplicateSelected(); }
    if (event.ctrlKey && event.code === 'KeyC') { event.preventDefault(); return engine.hasSelection() ? engine.copySelected() : copyToClipboard(); }
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (arrows[event.key] && engine.hasSelection()) {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      return engine.nudgeSelected(arrows[event.key][0] * step, arrows[event.key][1] * step);
    }
    if (event.key === 'Delete' || event.key === 'Backspace') engine.deleteSelected();
    if (event.key === 'Escape') selectTool('select');
    const shortcuts = { KeyV: 'select', KeyA: 'arrow', KeyL: 'line', KeyR: 'rect', KeyO: 'ellipse', KeyP: 'polygon', KeyD: 'pen', KeyH: 'highlighter', KeyT: 'text', KeyN: 'counter', KeyB: 'blur', KeyE: 'erase', KeyC: 'crop', KeyS: 'spotlight' };
    if (shortcuts[event.code]) selectTool(shortcuts[event.code]);
  });
})();
