// Going between captures without leaving the editor: a row of small pictures (bottom, top, side or a list with names),
// a grid of everything, arrow buttons on both sides of the picture and the keyboard arrows. A video is played in place,
// with a button to its own editor. The view is chosen from the "תצוגה" menu and remembered.
(() => {
  const api = window.screenStudio;
  const shell = document.querySelector('#image-editor-shell');
  const center = shell?.querySelector('#editor-center');
  if (!center || !api?.listLibrary) return;
  const $ = (selector) => shell.querySelector(selector);
  const stage = $('#editor-stage');
  const strip = $('#editor-strip');
  const menu = $('#editor-views-menu');
  const menuButton = $('#editor-views');
  const videoBox = $('#editor-video');
  const video = videoBox.querySelector('video');
  const grid = $('#editor-grid');

  const VIEWS = { bottom: 'רצועה למטה', top: 'רצועה למעלה', side: 'רצועה בצד', list: 'רשימה עם שמות', none: 'תמונה בלבד' };
  const SIZES = { small: 'קטן', medium: 'בינוני', large: 'גדול' };
  const FILTERS = { all: 'הכול', image: 'תמונות', video: 'סרטונים' };
  const SAVED = 'aurum-editor-strip';
  const prefs = { view: 'bottom', size: 'small', filter: 'all' };
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED) || '{}') || {};
    if (Object.hasOwn(VIEWS, saved.view)) prefs.view = saved.view;
    if (Object.hasOwn(SIZES, saved.size)) prefs.size = saved.size;
    if (Object.hasOwn(FILTERS, saved.filter)) prefs.filter = saved.filter;
  } catch {}
  const save = () => { try { localStorage.setItem(SAVED, JSON.stringify(prefs)); } catch {} };

  let items = []; // every picture and video, newest first
  let current = null; // the path shown now
  let drawn = 0; // how many of the shown items have a button on the strip
  const isOpen = () => !shell.classList.contains('hidden');
  const shown = () => items.filter((item) => prefs.filter === 'all' || item.kind === prefs.filter);

  // ---- The list: while the editor is open known files keep their place (saving does not move one to the front) ----
  async function refresh() {
    const all = (await api.listLibrary().catch(() => [])) || [];
    const files = all.filter((item) => item.kind === 'image' || item.kind === 'video').sort((a, b) => b.modified - a.modified);
    const place = new Map(items.map((item, index) => [item.path, index]));
    const fresh = files.filter((item) => !place.has(item.path));
    const known = files.filter((item) => place.has(item.path)).sort((a, b) => place.get(a.path) - place.get(b.path));
    items = [...fresh, ...known];
    draw();
  }

  // ---- The small pictures -------------------------------------------------------------------------------------
  const when = (item) => new Date(item.modified).toLocaleString('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  function thumb(item) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'strip-item';
    button.dataset.path = item.path;
    button.dataset.kind = item.kind;
    button.title = `${item.name} · ${when(item)}`;
    const picture = document.createElement('span');
    picture.className = 'strip-picture';
    if (item.thumbnail) picture.append(Object.assign(document.createElement('img'), { src: item.thumbnail, alt: '', loading: 'lazy', decoding: 'async', draggable: false }));
    if (item.kind === 'video') picture.append(Object.assign(document.createElement('i'), { className: 'strip-play', textContent: '▶' }));
    const text = document.createElement('span');
    text.className = 'strip-text';
    text.append(Object.assign(document.createElement('b'), { textContent: item.name }), Object.assign(document.createElement('small'), { textContent: when(item) }));
    button.append(picture, text);
    button.addEventListener('click', () => { if (!dragged) go(item); });
    return button;
  }
  function drawMore(upTo) {
    const list = shown();
    const end = Math.min(list.length, upTo);
    if (end > drawn) strip.append(...list.slice(drawn, end).map(thumb));
    drawn = Math.max(drawn, end);
  }
  function draw() {
    if (!isOpen()) return;
    strip.replaceChildren();
    drawn = 0;
    const list = shown();
    drawMore(Math.max(80, list.findIndex((item) => item.path === current) + 40));
    if (!list.length) strip.append(Object.assign(document.createElement('p'), { className: 'strip-empty', textContent: 'אין עדיין צילומים מהסוג הזה' }));
    shell.dataset.stripCount = String(list.length);
    mark(false);
    if (!grid.hidden) drawGrid();
  }
  function mark(smooth = true) {
    const list = shown();
    const at = list.findIndex((item) => item.path === current);
    if (at >= drawn - 10) drawMore(at + 60);
    for (const button of center.querySelectorAll('.strip-item')) {
      const on = button.dataset.path === current;
      button.classList.toggle('active', on);
      if (on) button.setAttribute('aria-current', 'true'); else button.removeAttribute('aria-current');
    }
    strip.querySelector('.strip-item.active')?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: smooth ? 'smooth' : 'auto' });
    $('#editor-newer').disabled = at <= 0;
    $('#editor-older').disabled = at >= list.length - 1 || !list.length;
    $('#editor-place').textContent = at < 0 ? '' : `${at + 1} מתוך ${list.length}`;
  }
  strip.addEventListener('scroll', () => {
    const left = strip.scrollWidth - strip.clientWidth - Math.abs(strip.scrollLeft);
    const below = strip.scrollHeight - strip.clientHeight - strip.scrollTop;
    if ((strip.scrollWidth > strip.clientWidth && left < 400) || (strip.scrollHeight > strip.clientHeight && below < 400)) drawMore(drawn + 60);
  }, { passive: true });

  // The strip moves with the wheel and by dragging it with the mouse.
  strip.addEventListener('wheel', (event) => {
    if (strip.scrollWidth <= strip.clientWidth || event.ctrlKey) return;
    event.preventDefault();
    strip.scrollLeft -= (event.deltaY || event.deltaX);
  }, { passive: false });
  let pull = null;
  let dragged = false;
  strip.addEventListener('pointerdown', (event) => { if (event.button === 0) { pull = { x: event.clientX, y: event.clientY, left: strip.scrollLeft, top: strip.scrollTop }; dragged = false; } });
  window.addEventListener('pointermove', (event) => {
    if (!pull) return;
    if (!dragged && Math.hypot(event.clientX - pull.x, event.clientY - pull.y) < 6) return;
    dragged = true;
    strip.classList.add('pulling');
    strip.scrollLeft = pull.left - (event.clientX - pull.x);
    strip.scrollTop = pull.top - (event.clientY - pull.y);
  });
  const letGo = () => { if (!pull) return; pull = null; strip.classList.remove('pulling'); setTimeout(() => { dragged = false; }, 0); };
  window.addEventListener('pointerup', letGo);
  window.addEventListener('pointercancel', letGo);

  // ---- Going to another file: one at a time; pressing quickly goes straight to the last one asked for -------------
  let going = false;
  let wanted = null;
  let heading = null; // the path of the last one asked for, while it opens
  async function go(item) {
    if (!item || (!going && item.path === current)) { grid.hidden = true; return; }
    wanted = item;
    heading = item.path;
    if (going) return;
    if (window.aurumEditor.isDirty() && !confirm('יש שינויים שטרם נשמרו. לעבור לקובץ אחר בלי לשמור?')) { wanted = null; heading = null; return; }
    going = true;
    try {
      while (wanted) {
        const next = wanted;
        wanted = null;
        try {
          if (next.kind === 'video') showVideo(next);
          else await window.aurumEditor.open(next.path, shell.dataset.editorMode || 'professional');
          if (!isOpen()) break;
          grid.hidden = true;
        } catch (error) {
          $('#editor-save-state').textContent = `הקובץ לא נפתח: ${error?.message || 'שגיאה'}`;
          current = next.path;
          mark();
        }
      }
    } finally { going = false; wanted = null; heading = null; }
  }
  // step: 1 = the one after it on the strip (older), -1 = the one before (newer).
  function step(by) {
    const list = shown();
    const from = list.findIndex((item) => item.path === (heading || current));
    const next = from < 0 ? list[0] : list[from + by];
    if (next) go(next);
  }

  function hideVideo() {
    if (videoBox.hidden) return;
    video.pause();
    video.removeAttribute('src');
    video.load();
    videoBox.hidden = true;
    delete shell.dataset.showing;
    shell.querySelectorAll('.editor-tools, .editor-properties, .editor-history, .editor-save-actions').forEach((part) => { part.inert = false; });
  }
  function showVideo(item) {
    window.aurumEditor.leavePicture(item.name);
    video.src = `file:///${item.path.replaceAll('\\', '/').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:')}`;
    videoBox.hidden = false;
    shell.dataset.showing = 'video';
    shell.querySelectorAll('.editor-tools, .editor-properties, .editor-history, .editor-save-actions').forEach((part) => { part.inert = true; });
    current = item.path;
    mark();
  }
  $('#editor-video-edit').addEventListener('click', () => {
    const item = items.find((entry) => entry.path === current);
    if (!item) return;
    window.aurumEditor.close(true);
    openVideoEditor(item);
  });
  $('#editor-older').addEventListener('click', () => step(1));
  $('#editor-newer').addEventListener('click', () => step(-1));

  // The strip runs right to left (the newest on the right): the left arrow is the next one on the left.
  window.addEventListener('keydown', (event) => {
    if (!isOpen() || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.target !== video && /^(input|textarea|select|video)$/i.test(event.target.tagName || '')) return;
    if (document.documentElement.dataset.compareOpen || document.querySelector('.compare-chooser, .modal:not(.hidden)')) return;
    if (event.key === 'Escape' && !grid.hidden) { event.stopPropagation(); grid.hidden = true; return; }
    if (shell.dataset.showing === 'video' && event.code === 'Space') {
      event.preventDefault(); event.stopPropagation();
      if (video.paused) video.play().catch(() => {}); else video.pause();
      return;
    }
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    // A chosen item on the picture is moved by the arrows, as before.
    if (window.aurumEditor.hasSelection() || window.aurumEditor.isEditingText()) return;
    event.preventDefault(); event.stopPropagation();
    step(event.key === 'ArrowLeft' ? 1 : -1);
  }, true);

  // ---- The grid: everything, large -----------------------------------------------------------------------------
  function drawGrid() {
    grid.replaceChildren(...shown().slice(0, 400).map(thumb));
    mark(false);
    grid.querySelector('.active')?.scrollIntoView({ block: 'center' });
  }
  function toggleGrid() {
    grid.hidden = !grid.hidden;
    if (!grid.hidden) drawGrid();
  }

  // ---- The menu of views ---------------------------------------------------------------------------------------
  function apply() {
    shell.dataset.strip = prefs.view;
    shell.dataset.stripSize = prefs.size;
    menu.querySelectorAll('[data-strip-view]').forEach((button) => button.setAttribute('aria-checked', String(button.dataset.stripView === prefs.view)));
    menu.querySelectorAll('[data-strip-size]').forEach((button) => button.setAttribute('aria-checked', String(button.dataset.stripSize === prefs.size)));
    menu.querySelectorAll('[data-strip-filter]').forEach((button) => button.setAttribute('aria-checked', String(button.dataset.stripFilter === prefs.filter)));
  }
  const group = (title, name, options) => `<h4>${title}</h4><div class="views-group" data-group="${name}">${Object.entries(options).map(([value, label]) => `<button type="button" role="menuitemradio" data-strip-${name}="${value}">${label}</button>`).join('')}</div>`;
  menu.innerHTML = `${group('תצוגה', 'view', VIEWS)}<button type="button" class="views-grid" data-strip-grid>▦ רשת גדולה של הכול</button>${group('גודל התמונות', 'size', SIZES)}${group('מה להציג', 'filter', FILTERS)}`;
  const closeMenu = () => { menu.hidden = true; menuButton.setAttribute('aria-expanded', 'false'); };
  menuButton.addEventListener('click', (event) => {
    event.stopPropagation();
    menu.hidden = !menu.hidden;
    menuButton.setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('click', (event) => { if (!menu.contains(event.target)) closeMenu(); });
  menu.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if ('stripGrid' in button.dataset) { closeMenu(); return toggleGrid(); }
    for (const [key, name] of [['stripView', 'view'], ['stripSize', 'size'], ['stripFilter', 'filter']]) {
      if (!button.dataset[key]) continue;
      prefs[name] = button.dataset[key];
      save();
      apply();
      draw();
      if (name === 'view') closeMenu();
    }
  });

  // ---- Following the editor --------------------------------------------------------------------------------------
  shell.addEventListener('aurum:editor-opened', (event) => {
    hideVideo();
    current = event.detail;
    if (items.some((item) => item.path === current) && strip.childElementCount) mark();
    else refresh();
  });
  shell.addEventListener('aurum:editor-closed', () => {
    hideVideo();
    grid.hidden = true;
    closeMenu();
    wanted = null;
    current = null;
    items = [];
    strip.replaceChildren();
  });
  window.addEventListener('aurum:library-changed', () => {
    if (!isOpen()) return;
    // Saved as a copy: the copy is the one being edited now.
    if (shell.dataset.showing !== 'video') current = window.aurumEditor.currentPath() || current;
    refresh();
  });

  apply();
  window.aurumEditorStrip = { step, refresh, setView: (view) => { if (Object.hasOwn(VIEWS, view)) { prefs.view = view; save(); apply(); draw(); } }, state: () => ({ ...prefs, current, count: shown().length }) };
})();
