const { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, net, Notification, protocol, screen, session, shell, Tray } = require('electron');
const clip = require('./clipboard-access.cjs');
// A test run must not disturb whoever works at this computer: its windows open as usual (the tests need them really
// shown) but are fully see-through, clicks pass through them, and none of them takes the focus or the front. The opacity
// a window asks for is remembered, so the pictures' pin can still be tested.
if (process.env.SCREEN_STUDIO_QA === '1') {
  const proto = BrowserWindow.prototype;
  const asked = new WeakMap();
  const setRealOpacity = proto.setOpacity;
  const showInactive = proto.showInactive;
  app.on('browser-window-created', (_event, win) => setRealOpacity.call(win, 0));
  proto.setOpacity = function setOpacity(value) { asked.set(this, value); };
  proto.getOpacity = function getOpacity() { return asked.get(this) ?? 1; };
  proto.show = function show() { showInactive.call(this); };
  proto.focus = function focus() {};
  proto.moveTop = function moveTop() {};
}
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { EDITABLE_VIDEO_FILE, IMAGE_FILE, LIBRARY_FILE, captureFilePath, fileStamp, developerShortcut, extensionPattern, mediaKind } = require('./main-utils.cjs');
const { pdfFromJpeg } = require('./pdf-utils.cjs');
const { compareReports } = require('./qa-utils.cjs');
const { renamedLibraryPath } = require('./library-utils.cjs');
const { isOpenableLink, readCode } = require('./code-reader.cjs');
const { keyLabel } = require('./key-echo.cjs');
const { KeyOverlay } = require('./key-overlay.cjs');
const { assertEditableImagePath, dataUrlBytes, editedCopyPath, imageMimeType, projectPathFor } = require('./editor-utils.cjs');
const { ACTION_DEFINITIONS, ACTION_LABELS, DEFAULT_SHORTCUTS, acceleratorForBinding, bindingLabel, commonAppConflict, inputMatchesBinding, normalizeBinding, normalizeShortcutMap, registerWithFallbacks, reservedShortcutConflicts, shortcutConflicts } = require('./shortcut-utils.cjs');
const { recordingAudioPath, recordingPaths, recordingSegmentPath, recoveryPathFor, storageLevel } = require('./recording-utils.cjs');
const { encoderCandidates, parseVideoEncoders } = require('./encoder-utils.cjs');
const { PrivateShareServer, analyzeMedia, discoverLocalEngines, runHidden, runOcr, runOcrWords, transcribeMedia } = require('./studio-tools.cjs');
const { CAPTURE_CARD_KEYS, DEFAULT_QUICKBAR_PREFERENCES, addRecentCapture, edgeForPointer, normalizeQuickbarPreferences, offsetForPointer, panelFromBounds, quickbarBounds: calculateQuickbarBounds, shouldHideMainWindowOnClose } = require('./quickbar-utils.cjs');
const { DockPanel } = require('./dock-panel.cjs');
const featuresDefs = require('./features-defs.js');
const { parseClickEvent } = require('./click-ripple.js');
const { IntervalCapture } = require('./interval-capture.cjs');
const { TextIndexer } = require('./text-index.cjs');
const { classifyClipboard, clampOpacity, pinPage, pinSize, zoomedBounds } = require('./pin-window.cjs');
const { listModels, translateText } = require('./translate-local.cjs');
const { FILES: BACKUP_FILES, buildBackup, readBackup } = require('./settings-backup.cjs');
const { clipsWithoutSilence, cursorZooms, normalizeTimelineProject } = require('./video-timeline-utils.cjs');
const { findSensitiveRegions, parseTesseractTsv, summarizeRegions } = require('./redact-utils.cjs');
const { ACTIONS: WORKFLOW_ACTIONS } = require('./workflow-utils.cjs');
const { RegionCapture } = require('./region-capture.cjs');
const { WindowList } = require('./window-list.cjs');
const { Updater } = require('./updater.cjs');
const { RecordingControls } = require('./recording-controls.cjs');
const { AppJournal } = require('./app-journal.cjs');
const mailer = require('./mailer.cjs');
const { AiModel, MODEL: AI_MODEL } = require('./ai-model.cjs');
const { VideoTools, VIDEO_TOOLS } = require('./video-tools.cjs');
const { LocalTranscriber } = require('./local-transcriber.cjs');
const { cleanAudio } = require('./audio-clean.cjs');
const { transcriptInsights } = require('./transcript-insights.cjs');
const { compareBitmaps } = require('./image-diff.cjs');
// Transcription with the engine already on this computer, when there is no transcription server (nothing is downloaded).
let localTranscriber = null;
const transcriber = () => localTranscriber || (localTranscriber = new LocalTranscriber({ run: runHidden, workDirectory: path.join(app.getPath('userData'), 'transcription') }));
const { expiredCaptures } = require('./auto-clean.cjs');
const { LiveDraw } = require('./live-draw.cjs');
const { RecordSchedule } = require('./record-schedule.cjs');

if (process.env.SCREEN_STUDIO_USER_DATA_DIR) app.setPath('userData', path.resolve(process.env.SCREEN_STUDIO_USER_DATA_DIR));
// Live inspection of the running program without touching its windows (scripts/cdp.cjs): only when asked for,
// and only on this computer (the debugging port listens on 127.0.0.1).
if (/^\d{4,5}$/.test(process.env.SCREEN_STUDIO_DEBUG_PORT || '')) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.SCREEN_STUDIO_DEBUG_PORT);
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
}

let mainWindow;
let pendingCapture = null;
let outputDirectory;
let sourceCache = { at: 0, native: [], public: [] };
let qaProcess = null;
let qaConsole = '';
let activeShortcuts = { ...DEFAULT_SHORTCUTS };
let shortcutRegistration = {};
// The keys actually in force (a default held by another program moves to a free fallback) and what moved.
let effectiveShortcuts = { ...DEFAULT_SHORTCUTS };
let shortcutFallbacks = {};
const lastShortcutDispatch = new Map();
const pendingDoublePress = new Map();
const recordingSessions = new Map();
let recoveredRecordings = [];
const thumbnailJobs = new Map();
let encoderCapabilities = null;
let tray = null;
let quickbarWindow = null;
// The settings switch: the studio window and the bar stay out of captures and recordings, of this and any other program.
let hideFromCaptures = true;
let quickbarExpanded = false;
let quickbarPreferences = { ...DEFAULT_QUICKBAR_PREFERENCES };
let quickbarCursorTimer = null;
let lastQuickbarTarget = null; // the place last asked for (Windows may keep the window slightly bigger)
// The program's own icon for its windows and the taskbar (drawn from build/icon.svg by scripts/build-icons.cjs).
const APP_ICON = path.join(__dirname, 'assets', 'app-icon.png');
// The icon the user chose in settings (shape + colour): its pictures are drawn by the settings page and kept here.
// Without a choice, the built-in pictures are used.
const ICON_SIZES = [16, 20, 24, 32, 40, 48, 64, 256];
let chosenIcon = null; // { shape, color, images: { size: 'data:image/png;base64,…' } }
function appIconStatePath() { return path.join(app.getPath('userData'), 'app-icon.json'); }
function windowIcon() {
  return chosenIcon?.images?.[256] ? nativeImage.createFromDataURL(chosenIcon.images[256]) : APP_ICON;
}
// The tray picture at every screen scale (16 at 100%, 24 at 150%, 32 at 200% …), so it stays sharp.
function trayIcon() {
  if (!chosenIcon?.images) return nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  const image = nativeImage.createEmpty();
  for (const [scale, size] of [[1, 16], [1.25, 20], [1.5, 24], [2, 32], [2.5, 40], [3, 48]]) {
    if (chosenIcon.images[size]) image.addRepresentation({ scaleFactor: scale, dataURL: chosenIcon.images[size] });
  }
  return image.isEmpty() ? nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png')) : image;
}
async function loadChosenIcon() {
  const saved = await readJson(appIconStatePath());
  if (saved?.images && typeof saved.shape === 'string') chosenIcon = saved;
}
async function setChosenIcon(choice) {
  if (choice === null) chosenIcon = null;
  else {
    const images = {};
    for (const size of ICON_SIZES) {
      const value = choice?.images?.[size];
      // Only small PNG pictures drawn by the settings page are accepted.
      if (typeof value !== 'string' || !value.startsWith('data:image/png;base64,') || value.length > 600_000) throw new Error('תמונת הסמל אינה תקינה');
      images[size] = value;
    }
    chosenIcon = { shape: String(choice.shape || '').slice(0, 30), color: String(choice.color || '').slice(0, 30), images };
  }
  if (chosenIcon) await fs.writeFile(appIconStatePath(), JSON.stringify(chosenIcon), 'utf8');
  else await fs.rm(appIconStatePath(), { force: true });
  tray?.setImage(trayIcon());
  for (const win of [mainWindow, ...workspacePanels().map((panel) => panel.window)]) if (win && !win.isDestroyed()) win.setIcon(windowIcon());
  return { shape: chosenIcon?.shape || null, color: chosenIcon?.color || null };
}
// Post-capture card: which view the bar shows and the recent captures it lists (newest first).
let quickbarView = 'actions';
let recentCaptures = [];
// A strip drop-down menu is open (the window grows inward to show it), and the timer of a bar being dragged.
let quickbarMenu = false;
let quickbarDragTimer = null;
// Card keys are registered only while the pointer is over the card, then released.
let cardKeysPath = null;
const registeredCardKeys = new Set();
// The bar never takes the keyboard from the program in front, so Escape reaches its open menu as a key held only while
// that menu is open. A test turns this on for itself; other test runs never grab real keys.
let menuEscapeHeld = false;
function syncMenuEscape() {
  const wanted = Boolean(quickbarMenu && quickbarExpanded && !shortcutEditor);
  if (wanted === menuEscapeHeld) return;
  if (process.env.SCREEN_STUDIO_QA === '1' && !globalThis.__aurumQaRealMenuEscape) return;
  if (!wanted) { globalShortcut.unregister('Escape'); menuEscapeHeld = false; return; }
  if (globalShortcut.isRegistered('Escape')) return;
  menuEscapeHeld = globalShortcut.register('Escape', () => quickbarWindow?.webContents.send('quickbar:menu-close'));
}
let isQuitting = false;
// Launched by Windows at sign-in (or with --hidden): no studio window until the user opens it.
const startHidden = process.argv.includes('--hidden');
function setAutostart(enabled) {
  // An older entry without --hidden would open the full window at sign-in: replace it.
  app.setLoginItemSettings({ openAtLogin: false, path: process.execPath });
  app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath, args: ['--hidden'] });
}
function isAutostartOn() {
  return app.getLoginItemSettings({ path: process.execPath, args: ['--hidden'] }).openAtLogin || app.getLoginItemSettings({ path: process.execPath }).openAtLogin;
}
// The installed app starts with Windows (hidden in the tray) from its first run; the setting can turn it off.
// The choice is kept here too, so an entry that went missing from Windows' list comes back at the next opening. A file
// from an earlier version holds no choice: what the list says today is taken as the choice, nothing is turned on by it.
const autostartChoicePath = () => path.join(app.getPath('userData'), 'first-run-defaults.json');
function saveAutostartChoice(wanted) {
  return fs.writeFile(autostartChoicePath(), JSON.stringify({ autostart: true, wanted, at: new Date().toISOString() }), 'utf8').catch(() => {});
}
async function restoreAutostart() {
  const saved = await readJson(autostartChoicePath());
  const wanted = saved ? (saved.wanted ?? isAutostartOn()) : true;
  if (wanted && !isAutostartOn()) setAutostart(true);
  if (saved?.wanted !== wanted) await saveAutostartChoice(wanted);
}
async function applyFirstRunDefaults() {
  if (!app.isPackaged || process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1') return;
  await restoreAutostart();
}
// Full-screen region picker (frozen screens); created when the app is ready.
let regionCapture = null;
// Automatic updates from GitHub (installed program only).
let updater = null;
// Floating bar (timer, pause, stop) and area frame while recording.
let recordingControls = null;
// The last notice and recognised text, kept for automated checks (they read them in the main process).
let lastNotice = null;
let lastTranslation = '';
let lastOcrText = '';
let printScreenNoticeShown = false;
Object.defineProperty(globalThis, '__aurumQa', { get: () => ({ liveDraw, recordSchedule, appJournal, expiredNow, runAutoClean, setWatermarkLogo, lastPickedColor, lastNotice, lastOcrText, regionTimings: regionCapture?.timings || {}, recordingControls: recordingControls?.snapshot() || null, keyEcho: { active: keyEchoActive, open: Boolean(keyOverlay.window), shown: [...keyOverlay.shown] }, quickbarDragging: Boolean(quickbarDragTimer), quickbarShape: () => quickbarShape, ...(process.env.SCREEN_STUDIO_QA === '1' ? { clipboard: clip, exportSettings, importSettings, deliverCapture, restoreAutostart, openShortcutEditor, changeShortcut, shortcutLabels, lastShortcutMenu: () => lastShortcutMenu, shortcutEditorOpen: () => Boolean(shortcutEditor?.window && !shortcutEditor.window.isDestroyed()), activeShortcut: (action) => activeShortcuts[action] || null, textIndexState: () => ({ active: textIndexer.active, done: textIndexer.done, skipped: textIndexer.skipped.size }), setClickEcho, clickEchoActive: () => clickEchoActive, featureAction, pinClipboard, intervalCapture, lastTranslation: () => lastTranslation, copyTextFromImage, pressKey: (event) => windowList.onEvent?.(event), tabShapes: () => workspacePanels().map((panel) => ({ tools: panel === toolsPanel, ...panel.tabState() })), dropWorkspace: (point) => workspacePanel.dropped(point), setTabLook: (tabStyle, tabColor) => { quickbarPreferences = normalizeQuickbarPreferences({ tabStyle, tabColor }, quickbarPreferences); workspacePanels().forEach((panel) => panel.refreshShape()); }, setHideDelay: (seconds) => { quickbarPreferences = normalizeQuickbarPreferences({ hideDelay: seconds }, quickbarPreferences); } } : {}) }), configurable: true });
const windowList = new WindowList();
const privateShareServer = new PrivateShareServer();

const projectDirectory = path.resolve(__dirname, '..');
const qaDirectory = process.env.SCREEN_STUDIO_QA_REPORT_DIR || path.join(projectDirectory, 'artifacts', 'qa');

async function readJson(filePath) {
  try { return JSON.parse(await fs.readFile(filePath, 'utf8')); } catch { return null; }
}

function quickbarPreferencesPath() { return path.join(app.getPath('userData'), 'quickbar-preferences.json'); }
async function loadQuickbarPreferences() {
  const saved = await readJson(quickbarPreferencesPath()) || {};
  quickbarPreferences = normalizeQuickbarPreferences(saved);
  return quickbarPreferences;
}
// ---- Optional extras: switches the user turns on in the settings (all off at first) -------------------------------
// One table (features-defs.js) names every extra and its settings; the code of an extra asks featureOn / featureValue.
let features = featuresDefs.defaults();
const featureListeners = new Set();
function featuresPath() { return path.join(app.getPath('userData'), 'features.json'); }
async function loadFeatures() { features = featuresDefs.normalizeFeatures(await readJson(featuresPath()) || {}); return features; }
const featureOn = (id) => Boolean(features.enabled[id]);
const featureValue = (id, key) => features.values[id]?.[key];
async function saveFeatures(patch = {}) {
  const before = features;
  features = featuresDefs.normalizeFeatures(patch, features);
  await fs.writeFile(featuresPath(), JSON.stringify(features, null, 2), 'utf8');
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:features', features);
  for (const listener of featureListeners) { try { listener(features, before); } catch {} }
  return features;
}

// ---- Interval capture (an extra): a picture of the screen, or of the last area, every few seconds ------------------------
async function intervalShot() {
  if (featureValue('intervalCapture', 'source') === 'region') {
    const last = await regionCapture?.readLastRegion(screen.getAllDisplays());
    if (!last) throw new Error('אין עדיין אזור קודם — צלמו אזור פעם אחת');
    const result = await runRegionCapture('last', { afterOverride: 'save', noClipboard: true });
    if (result?.error) throw new Error(result.error);
    return;
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const size = { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size, fetchWindowIcons: false });
  const source = sources.find((item) => String(item.display_id) === String(display.id)) || sources[0];
  if (!source || source.thumbnail.isEmpty()) throw new Error('לכידת המסך נכשלה');
  const shot = source.thumbnail.getSize();
  await deliverCapture({ png: source.thumbnail.toPNG(), width: shot.width, height: shot.height, after: 'save', afterAction: 'save' });
}
const intervalCapture = new IntervalCapture({
  capture: () => intervalShot(),
  onChange: () => buildTrayMenu(),
  onStop: (reason, taken) => notify(reason === 'done' ? 'הצילום במרווחים הסתיים' : 'הצילום במרווחים נעצר', reason.startsWith('failed') ? reason.slice(8) : `${taken} צילומים נשמרו`)
});
function toggleIntervalCapture() {
  if (intervalCapture.running) { intervalCapture.stop(); return { message: `הצילום במרווחים נעצר — ${intervalCapture.taken} צילומים נשמרו` }; }
  if (!featureOn('intervalCapture')) return { message: 'הדליקו קודם את התוספת "צילום אוטומטי במרווחים"' };
  intervalCapture.start({ seconds: featureValue('intervalCapture', 'seconds'), count: featureValue('intervalCapture', 'count') });
  return { message: `הצילום במרווחים התחיל: כל ${featureValue('intervalCapture', 'seconds')} שניות`, running: true };
}
// Turning the extra off stops what it started; the tray follows every change.
featureListeners.add((now) => {
  if (!now.enabled.intervalCapture && intervalCapture.running) intervalCapture.stop('switched off');
  buildTrayMenu();
});

// ---- Text search inside the captures (an extra): recognised text kept next to each picture, found by the search -------
const INDEXED_IMAGE = /\.(png|jpe?g)$/i;
const textIndexer = new TextIndexer({
  pending: async () => {
    const directory = await ensureOutputDirectory();
    const entries = (await fs.readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile() && INDEXED_IMAGE.test(entry.name));
    const dated = (await Promise.all(entries.map(async (entry) => { const full = path.join(directory, entry.name); const stat = await fs.stat(full).catch(() => null); return stat && { full, at: stat.mtimeMs }; }))).filter(Boolean).sort((a, b) => b.at - a.at);
    const waiting = [];
    for (const item of dated) if (!(await readJson(`${item.full}.meta.json`))?.ocrAt) waiting.push(item.full);
    return waiting;
  },
  index: async (filePath) => {
    const result = await runOcr(filePath, { tessdataDirectory: await ensureOcrLanguageData() });
    await updateMetadata(filePath, { ocrText: result.text, ocrLanguage: result.language, ocrAt: new Date().toISOString() });
  },
  // Never while recording or choosing an area: the picture work waits its turn.
  busy: () => recordingSessions.size > 0 || Boolean(regionCapture?.isOpen),
  onIndexed: () => notifyWorkspace()
});
featureListeners.add((now) => { if (now.enabled.textIndex) textIndexer.start(); else textIndexer.stop(); });

// ---- A watermark (an extra): the logo picture is kept in the program's data folder --------------------------------------
const watermarkLogoPath = () => path.join(app.getPath('userData'), 'watermark-logo.png');
async function setWatermarkLogo(filePath) {
  const image = nativeImage.createFromPath(filePath);
  if (image.isEmpty()) throw new Error('הקובץ שנבחר אינו תמונה שאפשר לקרוא');
  const { height } = image.getSize();
  const fitted = height > 256 ? image.resize({ height: 256, quality: 'best' }) : image;
  await fs.writeFile(watermarkLogoPath(), fitted.toPNG());
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:features', features);
  return true;
}
async function chooseWatermarkLogo() {
  if (!featureOn('watermark')) return { message: 'הדליקו קודם את התוספת "סימן מים"' };
  const chosen = await dialog.showOpenDialog(mainWindow, { title: 'בחירת תמונת לוגו', properties: ['openFile'], filters: [{ name: 'תמונות', extensions: ['png', 'jpg', 'jpeg'] }] });
  if (chosen.canceled || !chosen.filePaths[0]) return {};
  await setWatermarkLogo(chosen.filePaths[0]);
  await saveFeatures({ values: { watermark: { source: 'logo' } } });
  return { message: 'הלוגו נשמר ויופיע בצילומים ובהקלטות הבאים' };
}

// ---- Automatic cleaning (an extra): old captures go to the recycle bin ---------------------------------------------------
async function expiredNow(now = Date.now()) {
  const directory = await ensureOutputDirectory();
  const names = (await fs.readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile() && !/\.partial\./i.test(entry.name)).map((entry) => entry.name);
  const entries = [];
  for (const name of names) {
    const full = path.join(directory, name);
    const stat = await fs.stat(full).catch(() => null);
    if (stat) entries.push({ path: full, at: stat.mtimeMs, size: stat.size, favorite: Boolean((await readJson(`${full}.meta.json`))?.favorite) });
  }
  return expiredCaptures(entries, { days: featureValue('autoClean', 'days'), kind: featureValue('autoClean', 'kind'), now });
}
async function runAutoClean(now = Date.now()) {
  if (!featureOn('autoClean')) return { skipped: 'off' };
  // Never while recording or choosing an area.
  if (recordingSessions.size || regionCapture?.isOpen) return { skipped: 'busy' };
  const expired = await expiredNow(now);
  if (!expired.length) return { moved: 0 };
  await trashCaptures(expired.map((item) => item.path));
  appJournal.write(`ניקוי אוטומטי: ${expired.length} קבצים הועברו לסל המיחזור`);
  notify('ניקוי אוטומטי', `${expired.length} קבצים ישנים הועברו לסל המיחזור. אפשר להחזיר אותם משם`);
  return { moved: expired.length };
}
let autoCleanTimer = null;
function syncAutoClean() {
  clearTimeout(autoCleanTimer);
  autoCleanTimer = null;
  if (!featureOn('autoClean') || process.env.SCREEN_STUDIO_QA === '1') return;
  const next = (wait) => { autoCleanTimer = setTimeout(() => { runAutoClean().catch(() => {}).finally(() => next(6 * 60 * 60 * 1000)); }, wait); autoCleanTimer.unref?.(); };
  next(10 * 60 * 1000);
}
featureListeners.add((now, before) => { if (now.enabled.autoClean !== before.enabled.autoClean) syncAutoClean(); });

// ---- Scheduled recording (an extra) -----------------------------------------------------------------------------------------
const recordSchedule = new RecordSchedule({
  options: () => ({ time: featureValue('recordSchedule', 'time'), minutes: featureValue('recordSchedule', 'minutes'), repeat: featureValue('recordSchedule', 'repeat') }),
  isRecording: () => recordingSessions.size > 0,
  start: () => dispatchShortcut('recordStart', 'schedule'),
  stop: () => mainWindow?.webContents.send('shortcut', 'recordStop', { source: 'schedule' }),
  onEvent: (name, details = {}) => {
    const notices = {
      warn: ['הקלטה מתוזמנת', 'ההקלטה תתחיל בעוד דקה'],
      started: ['הקלטה מתוזמנת התחילה', `היא תיעצר לבד בעוד ${details.minutes} דקות`],
      stopped: ['הקלטה מתוזמנת הסתיימה', 'הקובץ נשמר בתיקיית השמירה'],
      busy: ['הקלטה מתוזמנת לא התחילה', 'כבר רצה הקלטה אחרת'],
      missed: ['הקלטה מתוזמנת לא התחילה', 'השעה עברה בזמן שהמחשב היה כבוי או ישן'],
      failed: ['הקלטה מתוזמנת לא התחילה', 'בדקו שבאולפן נבחר מסך או חלון להקלטה']
    }[name];
    if (notices) { notify(...notices); appJournal.write(`הקלטה מתוזמנת: ${notices[0]}`); }
    if (name === 'finished-once') saveFeatures({ enabled: { recordSchedule: false } }).catch(() => {});
  }
});
let recordScheduleTimer = null;
function syncRecordSchedule() {
  clearInterval(recordScheduleTimer);
  recordScheduleTimer = null;
  if (!featureOn('recordSchedule')) { recordSchedule.disarm(); return; }
  recordSchedule.arm();
  if (process.env.SCREEN_STUDIO_QA !== '1') { recordScheduleTimer = setInterval(() => recordSchedule.tick(), 15_000); recordScheduleTimer.unref?.(); }
}
featureListeners.add((now, before) => {
  if (now.enabled.recordSchedule !== before.enabled.recordSchedule || now.values.recordSchedule.time !== before.values.recordSchedule.time) syncRecordSchedule();
});

// ---- Drawing on the screen during a recording (an extra) ------------------------------------------------------------------
let recordingActive = false;
const liveDraw = new LiveDraw({
  hidden: process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1',
  onChange: (drawing) => recordingControls?.patch({ drawing }),
  raise: () => recordingControls?.raise()
});
async function toggleLiveDraw() {
  if (!featureOn('liveDraw')) { notify('ציור על המסך', 'הדליקו קודם את התוספת בהגדרות, בלשונית תוספות'); return false; }
  if (!recordingActive) { notify('ציור על המסך', 'אפשר לצייר רק בזמן הקלטה'); return false; }
  if (!liveDraw.isOpen) {
    const details = recordingControls?.state || {};
    const display = screen.getAllDisplays().find((item) => String(item.id) === String(details.displayId)) || screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    await liveDraw.open(display.bounds, featureValue('liveDraw', 'color'));
  }
  return liveDraw.setDrawing(!liveDraw.drawing);
}
featureListeners.add((now) => {
  if (!now.enabled.liveDraw) liveDraw.close();
  recordingControls?.patch({ canDraw: recordingActive && now.enabled.liveDraw });
});

// One entry point for the buttons that sit under the switches in the settings.
async function featureAction(id) {
  if (id === 'interval-toggle') return toggleIntervalCapture();
  if (id === 'watermark-logo') return chooseWatermarkLogo();
  if (id === 'auto-clean-preview') {
    if (!featureOn('autoClean')) return { message: 'הדליקו קודם את התוספת "ניקוי אוטומטי"' };
    const expired = await expiredNow();
    if (!expired.length) return { message: `אין כרגע קבצים ישנים מ־${featureValue('autoClean', 'days')} ימים` };
    const megabytes = Math.round(expired.reduce((sum, item) => sum + item.size, 0) / (1024 * 1024));
    return { message: `${expired.length} קבצים (${megabytes} מגה) יעברו לסל המיחזור בניקוי הבא` };
  }
  if (id === 'record-schedule-next') {
    if (!featureOn('recordSchedule')) return { message: 'הדליקו קודם את התוספת "הקלטה מתוזמנת"' };
    return { message: recordSchedule.nextAt ? `ההקלטה הבאה: ${new Date(recordSchedule.nextAt).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })}, למשך ${featureValue('recordSchedule', 'minutes')} דקות` : 'אין הקלטה מתוזמנת' };
  }
  if (id === 'pin-clipboard') {
    if (!featureOn('pinPlus')) return { message: 'הדליקו קודם את התוספת "הצמדה משופרת"' };
    const result = await pinClipboard();
    return { message: result.pinned ? 'מה שבלוח הוצמד מעל החלונות' : result.message };
  }
  if (id === 'translate-test') {
    try {
      const models = await listModels(featureValue('translate', 'address'));
      return { message: models.length ? `המנוע המקומי פועל. מודלים מותקנים: ${models.slice(0, 5).join(', ')}` : 'המנוע המקומי פועל, אבל לא מותקן בו אף מודל שפה' };
    } catch (error) { return { message: error.message }; }
  }
  throw new Error('פעולה לא מוכרת');
}

// ---- Backup of all settings in one file ---------------------------------------------------------------------------
async function exportSettings(local, targetPath = null) {
  const files = {};
  for (const name of BACKUP_FILES) { const data = await readJson(path.join(app.getPath('userData'), name)); if (data) files[name] = data; }
  const backup = buildBackup({ files, local: local && typeof local === 'object' ? local : {}, version: app.getVersion() });
  let target = targetPath;
  if (!target) {
    const chosen = await dialog.showSaveDialog(mainWindow, { title: 'שמירת גיבוי ההגדרות', defaultPath: path.join(app.getPath('documents'), 'אורום-גיבוי-הגדרות.json'), filters: [{ name: 'קובץ גיבוי', extensions: ['json'] }] });
    if (chosen.canceled || !chosen.filePath) return { canceled: true };
    target = chosen.filePath;
  }
  await fs.writeFile(target, JSON.stringify(backup, null, 2), 'utf8');
  return { path: target, files: Object.keys(backup.files).length, keys: Object.keys(backup.local).length };
}
async function importSettings(sourcePath = null) {
  let source = sourcePath;
  if (!source) {
    const chosen = await dialog.showOpenDialog(mainWindow, { title: 'בחירת קובץ גיבוי', properties: ['openFile'], filters: [{ name: 'קובץ גיבוי', extensions: ['json'] }] });
    if (chosen.canceled || !chosen.filePaths[0]) return { canceled: true };
    source = chosen.filePaths[0];
  }
  const stat = await fs.stat(source);
  if (stat.size > 8 * 1024 * 1024) throw new Error('הקובץ גדול מדי להיות קובץ גיבוי');
  const backup = readBackup(await fs.readFile(source, 'utf8'));
  for (const [name, data] of Object.entries(backup.files)) await fs.writeFile(path.join(app.getPath('userData'), name), JSON.stringify(data, null, 2), 'utf8');
  await loadQuickbarPreferences();
  await loadFeatures();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:features', features);
  await applyQuickbarPreferences({});
  for (const listener of featureListeners) { try { listener(features, null); } catch {} }
  return { local: backup.local, files: Object.keys(backup.files).length, keys: Object.keys(backup.local).length };
}

async function saveQuickbarPreferences(patch = {}) {
  quickbarPreferences = normalizeQuickbarPreferences(patch, quickbarPreferences);
  await fs.writeFile(quickbarPreferencesPath(), JSON.stringify(quickbarPreferences, null, 2), 'utf8');
  return quickbarPreferences;
}

function quickbarDisplay() {
  return quickbarPreferences.display === 'primary' ? screen.getPrimaryDisplay() : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}
function quickbarBounds(expanded = quickbarExpanded) {
  return calculateQuickbarBounds(quickbarDisplay().workArea, quickbarPreferences, expanded, { view: quickbarView, hasRecent: recentCaptures.length > 0, menu: quickbarMenu });
}
// `onlyIfMoved`: the cursor-following check. Re-asserting the bar's place and its always-on-top level changes the
// window order, and Windows then closes any open drop-down list in every window (they opened and shut at once);
// so when the bar is already where it belongs, nothing is touched.
function positionQuickbar(expanded = quickbarExpanded, { onlyIfMoved = false } = {}) {
  if (!quickbarWindow || quickbarWindow.isDestroyed()) return;
  const target = quickbarBounds(Boolean(expanded || quickbarPreferences.pinned));
  if (onlyIfMoved && lastQuickbarTarget) {
    // Windows may keep the window a little larger than asked (a 6-point strip stays 10 tall), so compare with what
    // was last asked for, and check that the window still sits where it was put.
    const current = quickbarWindow.getBounds();
    const sameTarget = ['x', 'y', 'width', 'height'].every((key) => target[key] === lastQuickbarTarget[key]);
    if (sameTarget && Math.abs(current.x - target.x) <= 1 && Math.abs(current.y - target.y) <= 1) return;
  }
  quickbarExpanded = Boolean(expanded || quickbarPreferences.pinned);
  if (!quickbarExpanded) { quickbarView = 'actions'; quickbarMenu = false; quickbarWindow.setFocusable(false); setCardKeys(null); }
  lastQuickbarTarget = quickbarBounds(quickbarExpanded);
  quickbarWindow.setBounds(lastQuickbarTarget, false);
  fitQuickbarShape(lastQuickbarTarget);
  // Windows may settle the size a moment later: the cut is checked once more.
  const settledTarget = lastQuickbarTarget;
  setTimeout(() => { if (settledTarget === lastQuickbarTarget) fitQuickbarShape(settledTarget); }, 200);
  quickbarWindow.setAlwaysOnTop(true, 'floating');
  // With the bar switched off, the window only exists to show the capture card: no edge tab once it closes.
  const canShow = process.env.SCREEN_STUDIO_QA !== '1' && process.env.SCREEN_STUDIO_HEADLESS !== '1';
  if (!quickbarPreferences.enabled) {
    if (quickbarExpanded) { if (canShow) quickbarWindow.showInactive(); }
    else quickbarWindow.hide();
  } else if (canShow && !quickbarWindow.isVisible()) quickbarWindow.showInactive();
  syncMenuEscape();
}
// Windows keeps a window at least ~36 points tall (since Electron 44 nothing turns that off), so the folded 18-point
// tab would be a taller window whose see-through part still took the clicks meant for what is under it (a browser's
// tabs at the top of the screen). The window is cut to exactly the size asked for; the rest is not part of it.
let quickbarShape = null;
function fitQuickbarShape(wanted) {
  if (!quickbarWindow || quickbarWindow.isDestroyed() || typeof quickbarWindow.setShape !== 'function') return;
  const actual = quickbarWindow.getBounds();
  const bigger = actual.width > wanted.width || actual.height > wanted.height;
  const next = bigger ? [{ x: Math.max(0, wanted.x - actual.x), y: Math.max(0, wanted.y - actual.y), width: wanted.width, height: wanted.height }] : [];
  if (JSON.stringify(next) === JSON.stringify(quickbarShape)) return;
  quickbarShape = next;
  try { quickbarWindow.setShape(next); } catch {}
}
function updateQuickbarCursorTracking() {
  clearInterval(quickbarCursorTimer);
  quickbarCursorTimer = null;
  if (!quickbarPreferences.enabled || quickbarPreferences.display !== 'cursor') return;
  quickbarCursorTimer = setInterval(() => {
    if (!quickbarExpanded && quickbarWindow && !quickbarWindow.isDestroyed()) positionQuickbar(false, { onlyIfMoved: true });
  }, 800);
  quickbarCursorTimer.unref?.();
}
async function createQuickbarWindow({ forCapture = false } = {}) {
  if ((!quickbarPreferences.enabled && !forCapture) || quickbarWindow) return quickbarWindow;
  quickbarExpanded = Boolean(quickbarPreferences.pinned);
  quickbarWindow = new BrowserWindow({
    ...quickbarBounds(quickbarExpanded), show: false, frame: false, transparent: true, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, focusable: false, alwaysOnTop: true,
    type: 'toolbar', backgroundColor: '#00000000', webPreferences: { preload: path.join(__dirname, 'quickbar-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false }
  });
  quickbarWindow.setMenuBarVisibility(false);
  quickbarWindow.setAlwaysOnTop(true, 'floating');
  await quickbarWindow.loadFile(path.join(__dirname, 'quickbar.html'));
  quickbarWindow.setFocusable(false);
  quickbarWindow.setAlwaysOnTop(true, 'floating');
  quickbarWindow.on('closed', () => { quickbarWindow = null; });
  if (quickbarPreferences.enabled && process.env.SCREEN_STUDIO_QA !== '1' && process.env.SCREEN_STUDIO_HEADLESS !== '1') quickbarWindow.showInactive();
  quickbarWindow.setContentProtection(hideFromCaptures);
  quickbarWindow.webContents.send('quickbar:recording-state', Boolean(recordingSessions.size));
  updateQuickbarCursorTracking();
  // Opened by hand (not at Windows start-up): the bar opens for a moment and folds back, so it is easy to find.
  if (quickbarPreferences.enabled && !startHidden && !quickbarPreferences.pinned && process.env.SCREEN_STUDIO_QA !== '1' && process.env.SCREEN_STUDIO_HEADLESS !== '1') {
    quickbarWindow.webContents.send('quickbar:peek', 2500);
  }
  return quickbarWindow;
}
async function applyQuickbarPreferences(patch = {}) {
  const wasEnabled = quickbarPreferences.enabled;
  await saveQuickbarPreferences(patch);
  if ('laptopCaptureKey' in patch) applyLaptopCaptureKey();
  if ('tabStyle' in patch || 'tabColor' in patch) workspacePanels().forEach((panel) => panel.refreshShape());
  // The settings screen shows the same values the bar's toggles change.
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:quickbar-preferences', quickbarPreferences);
  // Switching the bar off closes its window; other setting changes while it is off keep the capture card's window.
  if (!quickbarPreferences.enabled && wasEnabled) { clearInterval(quickbarCursorTimer); quickbarCursorTimer = null; quickbarWindow?.destroy(); quickbarWindow = null; quickbarExpanded = false; quickbarView = 'actions'; }
  else if (!quickbarPreferences.enabled) { quickbarWindow?.webContents.send('quickbar:preferences', quickbarPreferences); }
  else {
    await createQuickbarWindow();
    updateQuickbarCursorTracking();
    // Unpinning keeps the bar open under the pointer; it then closes like any unpinned bar (pointer leaves / collapse button).
    positionQuickbar(quickbarPreferences.pinned || quickbarExpanded);
    quickbarWindow?.webContents.send('quickbar:preferences', quickbarPreferences);
  }
  return quickbarPreferences;
}

// PNG and JPG load directly; WebP and the rest are converted to PNG by FFmpeg first (Windows cannot read them).
async function clipboardImageFor(filePath) {
  const direct = nativeImage.createFromPath(filePath);
  if (!direct.isEmpty()) return direct;
  const temporaryPath = path.join(os.tmpdir(), `aurum-copy-${process.pid}-${Date.now()}.png`);
  try {
    const result = await runHidden('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', filePath, '-frames:v', '1', temporaryPath], { timeoutMs: 20_000 });
    if (!result.ok) return null;
    const converted = nativeImage.createFromBuffer(await fs.readFile(temporaryPath));
    return converted.isEmpty() ? null : converted;
  } catch { return null; } finally { await fs.rm(temporaryPath, { force: true }).catch(() => {}); }
}

// Several captures at once: the clipboard holds one picture only, so they go on it as a list of files — pasting into a
// folder, a chat or a document brings all of them (copying them one by one left only the last). One capture is still
// copied as a picture.
async function copyCapturesToClipboard(paths) {
  const resolved = [];
  for (const filePath of Array.isArray(paths) ? paths.slice(0, 200) : []) resolved.push(await assertLibraryFile(filePath));
  if (!resolved.length) throw new Error('לא נבחרו צילומים להעתקה');
  if (resolved.length === 1) return runLibraryAction(resolved[0], 'copy');
  // Windows PowerShell puts a file list on the clipboard; the command travels encoded so any Hebrew path is safe.
  const list = resolved.map((item) => `'${item.replace(/'/g, "''")}'`).join(',');
  const script = `Set-Clipboard -Path ${list}`;
  const result = await runHidden('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeoutMs: 20_000 });
  if (!result.ok) throw new Error('ההעתקה של כמה צילומים נכשלה');
  return { action: 'copy', files: resolved.length };
}

// One implementation for library actions, used by automations (workflow:action) and the capture card.
async function runLibraryAction(filePath, action, options = {}) {
  const resolved = await assertLibraryFile(filePath);
  if (action === 'copy') {
    // A picture is always copied as a picture (pasted anywhere as an image) — never as its file location.
    if (IMAGE_FILE.test(resolved)) {
      const image = await clipboardImageFor(resolved);
      if (!image) throw new Error('לא ניתן להעתיק את התמונה ללוח');
      await clip.writeImage(image);
      return { action, path: resolved, image: true };
    }
    await clip.writeText(resolved);
    return { action, path: resolved };
  }
  if (action === 'ocr') {
    if (!IMAGE_FILE.test(resolved)) return { action, skipped: true, reason: 'OCR מיועד לתמונה' };
    const result = await runOcr(resolved, { tessdataDirectory: await ensureOcrLanguageData() });
    await updateMetadata(resolved, { ocrText: result.text, ocrLanguage: result.language, ocrAt: new Date().toISOString() });
    return { action, characters: result.text.length };
  }
  if (action === 'client-copy') {
    const client = String(options.client || '').trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '').slice(0, 60);
    if (!client) return { action, skipped: true, reason: 'לא הוגדר שם לקוח' };
    const clientDirectory = path.join(await ensureOutputDirectory(), 'לקוחות', client);
    await fs.mkdir(clientDirectory, { recursive: true });
    const target = path.join(clientDirectory, path.basename(resolved));
    await fs.copyFile(resolved, target);
    return { action, path: target };
  }
  if (action === 'share') { const share = await privateShareServer.share(resolved, 30); await clip.writeText(share.url); return { action, ...share }; }
  if (action === 'open-folder') { shell.showItemInFolder(resolved); return { action, path: resolved }; }
  if (action === 'pin') return { action, ...(await pinImageWindow(resolved)) };
  return { action, renderer: true, path: resolved };
}

// Pinned windows stay above everything. With the improved pin (an extra) the wheel changes the size, Control + wheel the
// opacity and a double click puts both back; without it a pin is the plain window it always was.
const pinWindows = new WeakMap();
async function openPin({ kind, dataUrl = '', text = '', color = '', width = 0, height = 0 }) {
  const plus = featureOn('pinPlus');
  const size = pinSize(kind, { width, height, text });
  const quiet = process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1';
  const pinWindow = new BrowserWindow({
    show: !quiet, width: size.width, height: size.height, frame: false, resizable: true, alwaysOnTop: true, backgroundColor: '#111111',
    webPreferences: { contextIsolation: true, sandbox: true, ...(plus ? { preload: path.join(__dirname, 'pin-preload.cjs') } : {}) }
  });
  await pinWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pinPage({ kind, dataUrl, text, color, plus }))}`);
  pinWindow.setAlwaysOnTop(true, 'floating');
  pinWindow.webContents.on('before-input-event', (_inputEvent, input) => { if (input.type === 'keyDown' && input.key === 'Escape') pinWindow.close(); });
  if (plus) pinWindows.set(pinWindow.webContents, { bounds: pinWindow.getBounds() });
  return { pinned: true, kind, bounds: pinWindow.getBounds() };
}
async function pinImageWindow(resolved) {
  if (!IMAGE_FILE.test(resolved)) throw new Error('אפשר להצמיד רק תמונה');
  const bytes = await fs.readFile(resolved);
  const size = nativeImage.createFromBuffer(bytes).getSize();
  return openPin({ kind: 'image', dataUrl: `data:${imageMimeType(resolved)};base64,${bytes.toString('base64')}`, width: size.width, height: size.height });
}
// What is on the clipboard now: a picture, a colour or a text, pinned as it is.
async function pinClipboard() {
  const image = await clip.readImage();
  const picked = classifyClipboard({ hasImage: !image.isEmpty(), text: await clip.readText() });
  if (picked.kind === 'none') return { pinned: false, message: 'בלוח אין כרגע תמונה, טקסט או צבע להצמדה' };
  if (picked.kind === 'image') { const size = image.getSize(); return openPin({ kind: 'image', dataUrl: image.toDataURL(), width: size.width, height: size.height }); }
  return openPin(picked);
}
function pinTarget(event) {
  if (!pinWindows.has(event.sender)) return null;
  const window = BrowserWindow.fromWebContents(event.sender);
  return window && !window.isDestroyed() ? { window, state: pinWindows.get(event.sender) } : null;
}

// Shows the post-capture card on the floating bar (created on demand even if the bar itself is switched off).
async function showCapturePreview(filePath) {
  textIndexer.kick();
  const resolved = await assertLibraryFile(filePath);
  const stat = await fs.stat(resolved);
  const extension = path.extname(resolved).slice(1).toLowerCase();
  const thumbnail = await thumbnailFor({ path: resolved, extension, modified: stat.mtimeMs, size: stat.size });
  const kind = mediaKind(resolved) || 'video';
  const durationSeconds = kind === 'video' ? (await readJson(`${resolved}.quality.json`))?.durationSeconds || null : null;
  recentCaptures = addRecentCapture(recentCaptures, { path: resolved, name: path.basename(resolved), kind, size: stat.size, durationSeconds, thumbnail, at: Date.now() });
  notifyWorkspace();
  if (!quickbarPreferences.capturePreview) return { shown: false, recent: recentCaptures.length };
  await createQuickbarWindow({ forCapture: true });
  quickbarView = 'capture';
  positionQuickbar(true);
  // The card stays as long as the user chose (any number of seconds; 0 = until closed), for pictures and recordings alike.
  const timeout = quickbarPreferences.captureTimeout;
  quickbarWindow?.webContents.send('quickbar:captures', { captures: recentCaptures, fresh: true, timeout });
  return { shown: true, recent: recentCaptures.length };
}

// Region capture straight on the screen ('pick' = freeze and select, 'last' = the previous area at once).
// The cut image goes through the studio's own save path (format, auto-redact, styling, card, automations),
// so it behaves exactly like every other screenshot — without bringing the studio window forward.
// purpose 'capture' (toolbar: save / copy / editor / copy text), 'ocr' (text of an area to the clipboard),
// 'record' (the area to record — the studio then records it).
let lastPickedColor = null;
// Hands a captured picture to the studio window to be finished and saved (or saves it here when the window is gone).
async function deliverCapture({ png, width, height, after = 'save', title = '', afterAction = null, editable = null }) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('capture:external-image', { bytes: png, width, height, after, afterAction, title: quickbarPreferences.autoName ? title : '', editable });
  else {
    const filePath = captureFilePath(await ensureOutputDirectory(), 'screenshot', 'png', new Date(), quickbarPreferences.autoName ? title : null);
    await fs.writeFile(filePath, png);
    await showCapturePreview(filePath);
  }
}
// "Separate action for each shortcut" (an extra): what happens after saving this kind of capture; null = the general setting.
function afterActionFor(kind) {
  if (!featureOn('perKeyAfter')) return null;
  const chosen = featureValue('perKeyAfter', kind);
  return chosen && chosen !== 'default' ? chosen : null;
}
async function runRegionCapture(mode = 'pick', { purpose = 'capture', afterOverride = null, noClipboard = false } = {}) {
  if (!regionCapture) return { unavailable: true };
  if (regionCapture.isOpen) return { busy: true };
  try {
    let result = await regionCapture.capture({
      mode, purpose, markup: quickbarPreferences.regionMarkup,
      delay: purpose === 'capture' ? quickbarPreferences.captureDelay : 0, countdown: showCountdown
    });
    if (result?.color) {
      await clip.writeText(result.color);
      lastPickedColor = result.color;
      notify('קוד הצבע הועתק ללוח', result.color);
      return { color: result.color };
    }
    if (result?.record) {
      const { rect, bounds } = result;
      showMainWindow();
      mainWindow?.webContents.send('shortcut', 'recordRegion', { source: 'region', region: { displayId: result.displayId, x: rect.x / bounds.width, y: rect.y / bounds.height, width: rect.width / bounds.width, height: rect.height / bounds.height } });
      return { record: true };
    }
    // Automatic scrolling capture: the chosen area is scrolled and photographed, then joined into one picture.
    let scrolled = false;
    if (result?.scroll) {
      scrolled = true;
      const title = result.title;
      result = await regionCapture.autoScroll({ displayId: result.displayId, rect: result.rect });
      if (!result?.png) { notify('צילום הגלילה לא הצליח', 'נסו לבחור אזור שאפשר לגלול בתוכו'); return { error: 'scroll' }; }
      result = { ...result, title, after: 'save' };
    }
    if (!result?.png) return result;
    if (result.after === 'ocr') return copyTextFromImage(result.png);
    // Copy at once (the clipboard has the picture even while the studio is still saving it).
    if (!noClipboard && (result.after === 'copy' || quickbarPreferences.autoCopy)) await clip.writeImage(result.png);
    // The action after saving: chosen for this very capture, else the one of this kind of shortcut (an extra), else the general one.
    await deliverCapture({ png: result.png, width: result.width, height: result.height, after: result.after || 'save', title: result.title || '', afterAction: afterOverride || afterActionFor(scrolled ? 'scroll' : 'region'), editable: scrolled ? null : result.editable || null });
    return { captured: true, width: result.width, height: result.height, after: result.after || 'save', marks: result.marks || 0 };
  } catch (error) {
    notify('צילום האזור נכשל', error.message);
    return { error: error.message };
  }
}

// Text recognition (Hebrew and English) of a cut area, straight to the clipboard; no image is saved.
async function copyTextFromImage(png) {
  // A QR code in the area comes first: its content (often a link) goes to the clipboard; a link opens from the notice.
  try {
    const image = nativeImage.createFromBuffer(Buffer.from(png));
    const size = image.getSize();
    const code = readCode(image.toBitmap(), size.width, size.height);
    if (code) {
      await clip.writeText(code);
      lastOcrText = code;
      notify('נקרא קוד — התוכן הועתק ללוח', isOpenableLink(code) ? `${code.slice(0, 110)}\nלחיצה כאן פותחת את הקישור` : code.slice(0, 120), isOpenableLink(code) ? () => shell.openExternal(code) : null);
      return { ocr: true, code: true, characters: code.length };
    }
  } catch {}
  const temporaryPath = path.join(os.tmpdir(), `aurum-ocr-${process.pid}-${Date.now()}.png`);
  try {
    await fs.writeFile(temporaryPath, png);
    const result = await runOcr(temporaryPath, { tessdataDirectory: await ensureOcrLanguageData() });
    const text = String(result.text || '').trim();
    lastOcrText = text;
    // Translation (an extra): the clipboard gets the translation; when the engine is not running the text is copied as it is.
    if (text && featureOn('translate')) {
      try {
        const translation = await translateText(text, { address: featureValue('translate', 'address'), model: featureValue('translate', 'model'), target: featureValue('translate', 'target') });
        await clip.writeText(translation.text);
        lastTranslation = translation.text;
        notify(`הטקסט תורגם ל${featureValue('translate', 'target')} והועתק ללוח`, translation.text.slice(0, 120));
        return { ocr: true, characters: text.length, translated: true };
      } catch (error) {
        await clip.writeText(text);
        notify('התרגום לא בוצע — הטקסט המקורי הועתק', error.message);
        return { ocr: true, characters: text.length, translated: false, translateError: error.message };
      }
    }
    if (text) await clip.writeText(text);
    notify(text ? 'הטקסט הועתק ללוח' : 'לא נמצא טקסט באזור', text ? text.slice(0, 120) : 'נסו לבחור אזור גדול יותר או ברור יותר');
    return { ocr: true, characters: text.length };
  } catch (error) {
    notify('העתקת הטקסט נכשלה', error.message);
    return { error: error.message };
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
  }
}

// A short system notice (the studio window is usually hidden during quick captures).
// `onClick`: what a click on the notice does (e.g. open the link read from a code).
function notify(title, body = '', onClick = null) {
  if (process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1') { lastNotice = { title, body, clickable: Boolean(onClick) }; return; }
  if (Notification.isSupported()) {
    const notice = new Notification({ title, body, silent: true });
    if (onClick) notice.on('click', onClick);
    notice.show();
  } else mainWindow?.webContents.send('app:toast', `${title} ${body}`);
}

// Big countdown in the middle of the screen before a delayed capture; it never appears in the capture itself.
async function showCountdown(seconds) {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const size = 150;
  const hidden = process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1';
  const window = new BrowserWindow({
    x: Math.round(display.workArea.x + (display.workArea.width - size) / 2), y: Math.round(display.workArea.y + (display.workArea.height - size) / 2),
    width: size, height: size, show: false, frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, webPreferences: { contextIsolation: true, sandbox: true }
  });
  window.setContentProtection(true);
  window.setIgnoreMouseEvents(true);
  window.setAlwaysOnTop(true, 'screen-saver');
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}div{width:100%;height:100%;border-radius:50%;background:#101923e6;border:3px solid #f5bd46;box-sizing:border-box;display:grid;place-items:center;color:#ffd36a;font:700 72px "Segoe UI",Arial;}</style><div id="n">${seconds}</div>`)}`);
  if (!hidden) window.showInactive();
  for (let left = seconds; left > 0; left -= 1) {
    await window.webContents.executeJavaScript(`document.getElementById('n').textContent=${left}`).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  window.destroy();
  // Let the screen repaint without the countdown before it is frozen.
  await new Promise((resolve) => setTimeout(resolve, 150));
}

// A key press is forwarded to the card, which runs the very same handler as the button (one code path).
// Keys already taken by the user's own global shortcuts are never claimed.
function setCardKeys(filePath) {
  if (process.env.SCREEN_STUDIO_QA !== '1') for (const accelerator of registeredCardKeys) globalShortcut.unregister(accelerator);
  registeredCardKeys.clear();
  cardKeysPath = filePath || null;
  if (!cardKeysPath || !quickbarWindow || quickbarWindow.isDestroyed()) return;
  for (const { accelerator, action } of CAPTURE_CARD_KEYS) {
    // QA runs never grab real system keys (same rule as the app's own shortcuts); keys are only recorded.
    if (process.env.SCREEN_STUDIO_QA === '1') { registeredCardKeys.add(accelerator); continue; }
    if (globalShortcut.isRegistered(accelerator)) continue;
    if (globalShortcut.register(accelerator, () => quickbarWindow?.webContents.send('quickbar:card-key', action))) registeredCardKeys.add(accelerator);
  }
}

async function runCaptureCardAction(filePath, action) {
  const resolved = await assertLibraryFile(filePath);
  if (action === 'edit') {
    showMainWindow();
    mainWindow?.focus();
    mainWindow?.webContents.send('app:open-editor', resolved);
  } else if (action === 'trash') await trashCaptures([resolved]);
  else await runLibraryAction(resolved, action);
  return { action, path: resolved };
}

// Moves captures (with their edit project and labels) to the recycle bin, then tells every window once.
async function trashCaptures(paths) {
  const trashed = [];
  for (const filePath of Array.isArray(paths) ? paths.slice(0, 1000) : []) {
    const resolved = await assertLibraryFile(filePath).catch(() => null);
    if (!resolved) continue;
    await shell.trashItem(resolved);
    for (const sidecar of [projectPathFor(resolved), `${resolved}.meta.json`]) await shell.trashItem(sidecar).catch(() => {});
    trashed.push(resolved);
  }
  if (trashed.length) {
    recentCaptures = recentCaptures.filter((entry) => !trashed.includes(entry.path));
    mainWindow?.webContents.send('app:library-changed'); notifyWorkspace();
    quickbarWindow?.webContents.send('quickbar:captures', { captures: recentCaptures, fresh: false });
    if (!recentCaptures.length && quickbarView === 'capture') positionQuickbar(false);
  }
  return { trashed: trashed.length };
}

async function assertLibraryFile(filePath, extensions = LIBRARY_FILE) {
  const directory = path.resolve(await ensureOutputDirectory());
  const resolved = path.resolve(String(filePath || ''));
  if (path.dirname(resolved).toLowerCase() !== directory.toLowerCase() || !extensions.test(resolved)) throw new Error('הקובץ אינו קובץ מדיה תקין בספרייה המקומית');
  await fs.access(resolved);
  return resolved;
}

async function updateMetadata(filePath, patch) {
  const current = await readJson(`${filePath}.meta.json`) || {};
  const updated = { ...current, ...patch };
  await fs.writeFile(`${filePath}.meta.json`, JSON.stringify(updated, null, 2), 'utf8');
  return updated;
}

// The language files for reading text. When the separate Tesseract program already has Hebrew and English, its own
// folder is used as it is (no second copy; an old copy is removed). Otherwise the two files that come with the
// program are copied once to the data folder (the built-in engine cannot read them from inside the packed program).
async function ensureOcrLanguageData() {
  const cacheDirectory = path.join(app.getPath('userData'), 'ocr-tessdata');
  const installedDirectory = process.env.TESSDATA_PREFIX || 'C:\\Program Files\\Tesseract-OCR\\tessdata';
  const has = (folder, language) => fs.access(path.join(folder, `${language}.traineddata`)).then(() => true, () => false);
  if (process.env.SCREEN_STUDIO_OCR_BUILT_IN !== '1' && await has(installedDirectory, 'heb') && await has(installedDirectory, 'eng')) {
    fs.rm(cacheDirectory, { recursive: true, force: true }).catch(() => {});
    return installedDirectory;
  }
  await fs.mkdir(cacheDirectory, { recursive: true });
  for (const language of ['heb', 'eng']) {
    const target = path.join(cacheDirectory, `${language}.traineddata`);
    if (!await has(cacheDirectory, language)) await fs.copyFile(path.join(__dirname, 'tessdata', `${language}.traineddata`), target);
  }
  return cacheDirectory;
}

async function qaStatus() {
  let history = [];
  try {
    history = (await fs.readdir(qaDirectory))
      .filter((name) => /^report-.*\.json$/i.test(name))
      .sort().reverse();
  } catch {}
  const report = await readJson(path.join(qaDirectory, 'latest-report.json'));
  const newestHistory = history.length ? await readJson(path.join(qaDirectory, history[0])) : null;
  const previousIndex = newestHistory?.finishedAt === report?.finishedAt ? 1 : 0;
  const previous = history[previousIndex] ? await readJson(path.join(qaDirectory, history[previousIndex])) : null;
  let savedConsole = qaConsole;
  if (!savedConsole) {
    try { savedConsole = await fs.readFile(path.join(qaDirectory, 'latest-console.log'), 'utf8'); } catch {}
  }
  return {
    available: !app.isPackaged && process.env.SCREEN_STUDIO_QA !== '1',
    running: Boolean(qaProcess), report, previous,
    comparisons: compareReports(report, previous),
    console: savedConsole,
    reportPath: path.join(qaDirectory, 'latest-report.html')
  };
}

async function persistQaConsole() {
  await fs.mkdir(qaDirectory, { recursive: true });
  await fs.writeFile(path.join(qaDirectory, 'latest-console.log'), qaConsole, 'utf8');
}

function appendQaConsole(text) {
  qaConsole = `${qaConsole}${text}`.slice(-200_000);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('qa:output', text);
}

function runQa() {
  if (qaProcess) return Promise.reject(new Error('בדיקות QA כבר רצות'));
  if (app.isPackaged || process.env.SCREEN_STUDIO_QA === '1') return Promise.reject(new Error('הרצת QA זמינה רק בסביבת הפיתוח'));
  qaConsole = `[${new Date().toLocaleString('he-IL')}] מתחיל QA מלא במצב headless…\n`;
  appendQaConsole('פקודה: npm run test:qa\n\n');
  return new Promise((resolve) => {
    const executable = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'npm';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'npm', 'run', 'test:qa'] : ['run', 'test:qa'];
    qaProcess = spawn(executable, args, { cwd: projectDirectory, windowsHide: true, env: { ...process.env } });
    qaProcess.stdout.on('data', (chunk) => appendQaConsole(chunk.toString()));
    qaProcess.stderr.on('data', (chunk) => appendQaConsole(chunk.toString()));
    qaProcess.on('error', async (error) => {
      appendQaConsole(`\nשגיאת הפעלה: ${error.message}\n`);
      qaProcess = null;
      await persistQaConsole();
      resolve(await qaStatus());
    });
    qaProcess.on('close', async (code) => {
      appendQaConsole(`\n[הסתיים עם קוד ${code}]\n`);
      qaProcess = null;
      await persistQaConsole();
      resolve(await qaStatus());
    });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    icon: windowIcon(),
    // Started with Windows: stays in the tray (shortcuts and the bar work at once) until opened.
    show: process.env.SCREEN_STUDIO_QA !== '1' && process.env.SCREEN_STUDIO_HEADLESS !== '1' && !startHidden,
    width: 1280,
    height: 840,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: '#07111f',
    title: 'אולפן צילום מסך',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.on('before-input-event', (event, input) => {
    const action = developerShortcut(input);
    if (action) {
      event.preventDefault();
      if (action === 'hard-reload') mainWindow.webContents.reloadIgnoringCache();
      if (action === 'toggle-devtools') mainWindow.webContents.toggleDevTools();
      return;
    }
    const shortcutAction = Object.keys(effectiveShortcuts).find((name) => effectiveShortcuts[name]?.scope === 'global' && inputMatchesBinding(input, effectiveShortcuts[name]));
    if (shortcutAction) {
      event.preventDefault();
      handleShortcutPress(shortcutAction, effectiveShortcuts[shortcutAction], 'focused-physical-key');
    }
  });
  const devUrl = process.env.SCREEN_STUDIO_DEV_URL;
  // The preload API can open and rename files, so the window must never show any page but the app itself.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const current = mainWindow.webContents.getURL().split('#')[0];
    const allowed = devUrl ? url.startsWith(`${devUrl}/`) || url === devUrl : url.split('#')[0] === current;
    if (!allowed) event.preventDefault();
  });
  if (devUrl && /^http:\/\/127\.0\.0\.1:\d+$/.test(devUrl)) mainWindow.loadURL(devUrl);
  else mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.on('session-end', () => { appJournal.reason('כיבוי המחשב או התנתקות מחלונות'); appJournal.end(); });
  mainWindow.on('close', (event) => {
    if (shouldHideMainWindowOnClose(quickbarPreferences, { quitting: isQuitting, qa: process.env.SCREEN_STUDIO_QA === '1', headless: process.env.SCREEN_STUDIO_HEADLESS === '1' })) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  for (const name of ['show', 'hide', 'minimize', 'restore']) mainWindow.on(name, reportVisibility);
}

// The studio page pauses everything costly (the live screen stream) while nobody can see the window.
function reportVisibility() {
  // Test runs keep their windows hidden on purpose: there the studio behaves as if it were on screen (unless a test
  // checks this very behaviour).
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const testRun = process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1';
  if (testRun && process.env.SCREEN_STUDIO_TRACK_VISIBILITY !== '1') return;
  mainWindow.webContents.send('app:visibility', mainWindow.isVisible() && !mainWindow.isMinimized());
}
// The page asks once it is listening, so the first answer is never lost (it may load before it subscribes).
ipcMain.on('app:visibility-request', (event) => {
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) reportVisibility();
});

async function ensureOutputDirectory() {
  outputDirectory ||= process.env.SCREEN_STUDIO_OUTPUT_DIR || path.join(app.getPath('videos'), 'אולפן צילום מסך');
  await fs.mkdir(outputDirectory, { recursive: true });
  return outputDirectory;
}

async function storageStatus() {
  const directory = await ensureOutputDirectory();
  try {
    const stats = await fs.statfs(directory);
    // Test runs may simulate a nearly full disk (the warning strip's test); otherwise the real free space.
    const simulated = process.env.SCREEN_STUDIO_QA === '1' && process.env.SCREEN_STUDIO_FREE_BYTES ? Number(process.env.SCREEN_STUDIO_FREE_BYTES) : null;
    const freeBytes = simulated ?? Number(stats.bavail) * Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    return { directory, freeBytes, totalBytes, level: storageLevel(freeBytes), recovered: recoveredRecordings.length, simulated: simulated !== null };
  } catch {
    return { directory, freeBytes: null, totalBytes: null, level: 'unknown', recovered: recoveredRecordings.length };
  }
}

async function concatenateFiles(files, outputPath) {
  const output = await fs.open(outputPath, 'w');
  try {
    for (const filePath of files) {
      const input = await fs.open(filePath, 'r');
      try {
        for await (const chunk of input.createReadStream()) await output.write(chunk);
      } finally { await input.close().catch(() => {}); }
    }
  } finally { await output.close(); }
  return outputPath;
}

async function writeRecordingJournal(session, patch = {}) {
  const journal = {
    id: session.id,
    startedAt: session.startedAt,
    updatedAt: new Date().toISOString(),
    mimeType: session.mimeType,
    partialPath: session.partialPath,
    finalPath: session.finalPath,
    segmentDirectory: session.segmentDirectory,
    segmentIndex: session.segmentIndex,
    bytes: session.bytes,
    chunks: session.chunks,
    audioBytes: session.audioBytes,
    ...patch
  };
  await fs.writeFile(session.journalPath, JSON.stringify(journal, null, 2), 'utf8');
}

async function normalizeAudioSidecar(inputPath, outputPath, durationSeconds = 0) {
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath, '-af', 'aresample=async=1:first_pts=0'];
  if (durationSeconds > 0) args.push('-t', String(durationSeconds));
  args.push('-c:a', 'aac', '-b:a', '192k', outputPath);
  return runProcess('ffmpeg', args);
}

async function recoverInterruptedRecordings() {
  const directory = await ensureOutputDirectory();
  const names = await fs.readdir(directory).catch(() => []);
  const recovered = [];
  const handledPartials = new Set();
  for (const name of names.filter((item) => /\.recording\.json$/i.test(item))) {
    const journalPath = path.join(directory, name);
    const journal = await readJson(journalPath);
    if (!journal) continue;
    const partialPath = path.resolve(String(journal.partialPath || ''));
    if (path.dirname(partialPath).toLowerCase() !== path.resolve(directory).toLowerCase()) continue;
    handledPartials.add(partialPath.toLowerCase());
    const segmentDirectory = path.resolve(String(journal.segmentDirectory || ''));
    const segmentNames = path.dirname(segmentDirectory).toLowerCase() === path.resolve(directory).toLowerCase()
      ? (await fs.readdir(segmentDirectory).catch(() => [])).filter((item) => /^video-\d+\.part$/i.test(item)).sort()
      : [];
    if (segmentNames.length) await concatenateFiles(segmentNames.map((item) => path.join(segmentDirectory, item)), partialPath).catch(() => {});
    const stat = await fs.stat(partialPath).catch(() => null);
    if (stat?.size) {
      const recoveredPath = recoveryPathFor(partialPath);
      await fs.rename(partialPath, recoveredPath).catch(() => {});
      try { await fs.access(recoveredPath); recovered.push(recoveredPath); } catch {}
      for (const [kind, label] of [['system', 'קול-מחשב'], ['microphone', 'מיקרופון']]) {
        const audioPartial = recordingAudioPath(segmentDirectory, kind);
        const audioStat = await fs.stat(audioPartial).catch(() => null);
        if (audioStat?.size) await fs.rename(audioPartial, recoveredPath.replace(/\.webm$/i, `_${label}_שוחזר.webm`)).catch(() => {});
      }
    }
    await fs.rm(segmentDirectory, { recursive: true, force: true }).catch(() => {});
    await fs.rm(journalPath, { force: true }).catch(() => {});
  }
  for (const name of names.filter((item) => /\.partial\.webm$/i.test(item))) {
    const partialPath = path.join(directory, name);
    if (handledPartials.has(path.resolve(partialPath).toLowerCase())) continue;
    const stat = await fs.stat(partialPath).catch(() => null);
    if (!stat?.size) continue;
    const recoveredPath = recoveryPathFor(partialPath);
    await fs.rename(partialPath, recoveredPath).catch(() => {});
    const journalPath = partialPath.replace(/\.partial\.webm$/i, '.recording.json');
    await fs.rm(journalPath, { force: true }).catch(() => {});
    try { await fs.access(recoveredPath); recovered.push(recoveredPath); } catch {}
  }
  for (const file of recovered) await remuxWebm(file);
  recoveredRecordings = recovered;
  return recovered;
}

// MediaRecorder writes WebM with no duration and no seek index, so players show no length and seek slowly.
// A stream copy into a fresh container adds both in seconds, without re-encoding.
async function remuxWebm(webmPath) {
  const stat = await fs.stat(webmPath).catch(() => null);
  if (!stat?.size) return false;
  const temporaryPath = `${webmPath}.remuxing`;
  const timeoutMs = Math.min(10 * 60_000, Math.max(60_000, Math.round(stat.size / 20_000)));
  const result = await runHidden('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-fflags', '+genpts', '-i', webmPath, '-map', '0', '-c', 'copy', '-cues_to_front', '1', '-f', 'webm', temporaryPath], { timeoutMs });
  if (!result.ok) {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
    return false;
  }
  await fs.rename(temporaryPath, webmPath);
  return true;
}

async function convertRecording(webmPath, requestedFormat) {
  await remuxWebm(webmPath);
  // Older callers pass true/false for 'MP4 or keep WebM'.
  const format = requestedFormat === true ? 'mp4' : ['mp4', 'mov', 'gif'].includes(requestedFormat) ? requestedFormat : 'webm';
  if (format === 'gif') return convertToGif(webmPath);
  if (format === 'webm') {
    const quality = await analyzeMedia(webmPath).catch((error) => ({ valid: false, error: error.message }));
    return { path: webmPath, webmPath, converted: false, quality };
  }
  const mp4Path = webmPath.replace(/\.webm$/i, `.${format}`);
  const temporaryMp4Path = `${mp4Path}.partial`;
  const conversion = await runFfmpeg(webmPath, temporaryMp4Path, format);
  if (conversion.ok) {
    await fs.rename(temporaryMp4Path, mp4Path);
    const quality = await analyzeMedia(mp4Path).catch((error) => ({ valid: false, error: error.message }));
    return { path: mp4Path, webmPath, converted: true, encoder: conversion.encoder, hardwareEncoder: conversion.hardware, quality };
  }
  await fs.rm(temporaryMp4Path, { force: true }).catch(() => {});
  const quality = await analyzeMedia(webmPath).catch((error) => ({ valid: false, error: error.message }));
  return { path: webmPath, webmPath, converted: false, conversionError: conversion.error, quality };
}

// Animated GIF: 15 fps, at most 1280 px wide, one optimised palette per clip (much sharper than the default palette).
async function convertToGif(webmPath) {
  const gifPath = webmPath.replace(/\.webm$/i, '.gif');
  const temporaryPath = `${gifPath}.partial`;
  const result = await runHidden('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', webmPath, '-vf', "fps=15,scale='min(1280,iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5", '-loop', '0', '-f', 'gif', temporaryPath], { timeoutMs: 10 * 60_000 });
  if (!result.ok) {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
    const quality = await analyzeMedia(webmPath).catch((error) => ({ valid: false, error: error.message }));
    return { path: webmPath, webmPath, converted: false, conversionError: result.error || 'המרה ל-GIF נכשלה', quality };
  }
  await fs.rename(temporaryPath, gifPath);
  const quality = await analyzeMedia(gifPath).catch((error) => ({ valid: false, error: error.message }));
  return { path: gifPath, webmPath, converted: true, encoder: 'gif', hardwareEncoder: false, quality };
}

// Still image of a source through the thumbnail route. Some Windows setups refuse the live screen stream
// ("Could not start video source") while this route keeps working, so screenshots and the preview fall back to it.
async function captureStill(sourceId, maxWidth = 0) {
  const id = String(sourceId || '');
  const isScreen = id.startsWith('screen:');
  const displays = screen.getAllDisplays();
  const largest = displays.reduce((best, display) => (display.size.width * display.scaleFactor > best.size.width * best.scaleFactor ? display : best), displays[0]);
  const fullWidth = Math.round(largest.size.width * largest.scaleFactor);
  const fullHeight = Math.round(largest.size.height * largest.scaleFactor);
  const width = maxWidth > 0 ? Math.min(fullWidth, Math.round(maxWidth)) : fullWidth;
  const height = Math.round(width * fullHeight / fullWidth);
  const sources = await desktopCapturer.getSources({ types: [isScreen ? 'screen' : 'window'], thumbnailSize: { width, height }, fetchWindowIcons: false });
  const source = sources.find((item) => item.id === id);
  if (!source || source.thumbnail.isEmpty()) throw new Error('המקור שנבחר לא נמצא — בחרו מסך או חלון אחר');
  const size = source.thumbnail.getSize();
  const preview = maxWidth > 0;
  return { bytes: preview ? source.thumbnail.toJPEG(82) : source.thumbnail.toPNG(), type: preview ? 'image/jpeg' : 'image/png', width: size.width, height: size.height };
}

async function getSources() {
  if (Date.now() - sourceCache.at < 750 && sourceCache.public.length) return sourceCache.public;
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 240, height: 135 },
    fetchWindowIcons: false
  });
  const publicSources = sources.map((source) => ({
    id: source.id,
    name: source.name,
    displayId: source.display_id,
    thumbnail: source.thumbnail.toDataURL(),
    appIcon: source.appIcon?.toDataURL() || null,
    type: source.id.startsWith('screen:') ? 'screen' : 'window'
  }));
  sourceCache = { at: Date.now(), native: sources, public: publicSources };
  return publicSources;
}

function runProcess(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true });
    let outputText = '';
    let errorText = '';
    child.stdout?.on('data', (data) => { outputText += data.toString(); });
    child.stderr.on('data', (data) => { errorText += data.toString(); });
    child.on('error', (error) => resolve({ ok: false, error: error.message }));
    child.on('close', (code) => resolve(code === 0 ? { ok: true, stdout: outputText, stderr: errorText } : { ok: false, stdout: outputText, error: errorText || `${command} exited with ${code}` }));
  });
}

async function getEncoderCapabilities(force = false) {
  if (encoderCapabilities && !force) return encoderCapabilities;
  const result = await runProcess('ffmpeg', ['-hide_banner', '-encoders']);
  const detected = result.ok ? parseVideoEncoders(`${result.stdout}\n${result.stderr}`) : parseVideoEncoders('');
  const encoders = [];
  for (const encoder of detected) {
    if (!encoder.available) { encoders.push({ ...encoder, usable: false }); continue; }
    const probe = await runProcess('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=size=64x64:rate=1', ...encoder.args, '-frames:v', '1', '-f', 'null', '-']);
    encoders.push({ ...encoder, available: probe.ok, usable: probe.ok });
  }
  const candidates = encoderCandidates(encoders);
  encoderCapabilities = {
    ffmpeg: result.ok,
    encoders: encoders.map(({ id, label, hardware, available, usable }) => ({ id, label, hardware, available, usable })),
    preferred: candidates[0]?.id || 'libx264',
    preferredLabel: candidates[0]?.label || 'H.264 תוכנה',
    hardware: Boolean(candidates[0]?.hardware),
    error: result.ok ? null : result.error
  };
  return encoderCapabilities;
}

async function runFfmpeg(inputPath, outputPath, container = 'mp4') {
  const capabilities = await getEncoderCapabilities();
  const candidates = encoderCandidates(capabilities.encoders);
  let lastError = '';
  for (const encoder of candidates) {
    await fs.rm(outputPath, { force: true }).catch(() => {});
    const result = await runProcess('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath,
      ...encoder.args, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart', '-f', container, outputPath
    ]);
    if (result.ok) return { ok: true, encoder: encoder.id, hardware: encoder.hardware };
    lastError = result.error;
  }
  return { ok: false, error: lastError || 'לא נמצא מקודד H.264 תקין' };
}

function runVideoEdit(inputPath, outputPath, options = {}) {
  return new Promise((resolve) => {
    const start = Math.max(0, Number(options.start) || 0);
    const end = Number(options.end) > start ? Number(options.end) : null;
    const speed = Math.max(0.5, Math.min(2, Number(options.speed) || 1));
    const requestedVolume = options.volume === undefined ? 100 : Number(options.volume);
    const volume = Math.max(0, Math.min(2, Number.isFinite(requestedVolume) ? requestedVolume / 100 : 1));
    const fadeIn = Math.max(0, Math.min(3, Number(options.fadeIn) || 0));
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(start), '-i', inputPath];
    if (end) args.push('-t', String(end - start));
    const videoFilters = [];
    if (speed !== 1) videoFilters.push(`setpts=PTS/${speed}`);
    if (fadeIn) videoFilters.push(`fade=t=in:st=0:d=${fadeIn}`);
    if (videoFilters.length) args.push('-vf', videoFilters.join(','));
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
    if (options.mute) args.push('-an');
    else {
      const audioFilters = [];
      if (speed !== 1) audioFilters.push(`atempo=${speed}`);
      if (volume !== 1) audioFilters.push(`volume=${volume}`);
      if (fadeIn) audioFilters.push(`afade=t=in:st=0:d=${fadeIn}`);
      if (audioFilters.length) args.push('-af', audioFilters.join(','));
      args.push('-c:a', 'aac', '-b:a', '192k');
    }
    args.push('-movflags', '+faststart', outputPath);
    const child = spawn('ffmpeg', args, { windowsHide: true });
    let errorText = '';
    child.stderr.on('data', (data) => { errorText += data.toString(); });
    child.on('error', (error) => resolve({ ok: false, error: error.message }));
    child.on('close', (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: errorText || `FFmpeg exited with ${code}` }));
  });
}

// ffmpeg filter option paths: forward slashes, drive colon escaped, inside single quotes.
function filterPath(value) {
  return path.resolve(value).replaceAll('\\', '/').replace(/^([A-Za-z]):/, '$1\\:').replaceAll("'", "'\\\\''");
}

async function detectSilences(inputPath, options = {}) {
  const noise = Math.max(-70, Math.min(-20, Number(options.noiseDb) || -38));
  const minimum = Math.max(0.15, Math.min(5, Number(options.minimumSeconds) || 0.55));
  const result = await runHidden('ffmpeg', ['-hide_banner', '-i', inputPath, '-af', `silencedetect=noise=${noise}dB:d=${minimum}`, '-f', 'null', '-'], { timeoutMs: 120_000 });
  if (!result.ok) throw new Error(result.error || 'זיהוי השתיקות נכשל');
  const starts = [...result.stderr.matchAll(/silence_start:\s*([\d.]+)/g)].map((match) => Number(match[1]));
  const ends = [...result.stderr.matchAll(/silence_end:\s*([\d.]+)/g)].map((match) => Number(match[1]));
  return starts.map((start, index) => ({ start, end: ends[index] ?? start + minimum })).filter((item) => item.end > item.start);
}

async function exportTimeline(inputPath, outputPath, candidate) {
  const quality = await analyzeMedia(inputPath, { countFrames: false, persist: false });
  const project = normalizeTimelineProject(candidate, quality.durationSeconds);
  const hasAudio = Boolean(quality.audioCodec) && !project.mute;
  const filters = [];
  project.clips.forEach((clip, index) => {
    const duration = clip.end - clip.start;
    const transition = clip.transition === 'none' ? 0 : Math.min(clip.transitionDuration, duration / 3);
    const fades = transition ? `,fade=t=in:st=0:d=${transition},fade=t=out:st=${Math.max(0, duration - transition)}:d=${transition}${clip.transition === 'black' ? ':color=black' : ''}` : '';
    filters.push(`[0:v]trim=start=${clip.start}:end=${clip.end},setpts=PTS-STARTPTS${fades}[v${index}]`);
    if (hasAudio) filters.push(`[0:a]atrim=start=${clip.start}:end=${clip.end},asetpts=PTS-STARTPTS${transition ? `,afade=t=in:st=0:d=${transition},afade=t=out:st=${Math.max(0, duration - transition)}:d=${transition}` : ''}[a${index}]`);
  });
  const concatInputs = project.clips.map((_clip, index) => `[v${index}]${hasAudio ? `[a${index}]` : ''}`).join('');
  filters.push(`${concatInputs}concat=n=${project.clips.length}:v=1:a=${hasAudio ? 1 : 0}[vjoined]${hasAudio ? '[ajoined]' : ''}`);
  let videoLabel = 'vjoined';
  const outputDuration = project.clips.reduce((sum, clip) => sum + clip.end - clip.start, 0);
  const sourceToOutput = (time) => {
    let offset = 0;
    for (const clip of project.clips) {
      if (time >= clip.start && time <= clip.end) return offset + time - clip.start;
      offset += clip.end - clip.start;
    }
    return null;
  };
  const postFilters = [];
  // Captions go through textfile=: quotes inside text='…' cannot be escaped reliably and broke the filter.
  const captionDirectory = project.captions.length ? await fs.mkdtemp(path.join(os.tmpdir(), 'aurum-captions-')) : null;
  const captionFiles = [];
  for (const caption of project.captions) {
    const captionPath = path.join(captionDirectory, `caption-${captionFiles.length}.txt`);
    await fs.writeFile(captionPath, String(caption.text || '').replaceAll('\n', ' '), 'utf8');
    captionFiles.push(captionPath);
  }
  project.captions.forEach((caption, index) => {
    const start = sourceToOutput(caption.start); const end = sourceToOutput(caption.end);
    if (start === null || end === null || end <= start) return;
    postFilters.push(`drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':textfile='${filterPath(captionFiles[index])}':fontcolor=white:fontsize=h/24:borderw=3:bordercolor=black@0.8:x=(w-text_w)*${caption.x}:y=(h-text_h)*${caption.y}:enable='between(t,${start},${end})'`);
  });
  project.zooms.forEach((zoom) => {
    const start = sourceToOutput(zoom.start); const end = sourceToOutput(zoom.end);
    if (start === null || end === null || end <= start) return;
    const width = quality.width || 1920; const height = quality.height || 1080;
    postFilters.push(`crop=w='if(between(t,${start},${end}),iw/${zoom.scale},iw)':h='if(between(t,${start},${end}),ih/${zoom.scale},ih)':x='if(between(t,${start},${end}),(iw-ow)*${zoom.x},0)':y='if(between(t,${start},${end}),(ih-oh)*${zoom.y},0)',scale=${width}:${height}`);
  });
  const preset = {
    quality: { crf: 16, preset: 'slow', scale: null }, balanced: { crf: 20, preset: 'veryfast', scale: null },
    small: { crf: 28, preset: 'veryfast', scale: 'scale=w=min(1280\\,iw):h=-2' },
    social: { crf: 20, preset: 'veryfast', scale: 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2' }
  }[project.preset];
  if (preset.scale) postFilters.push(preset.scale);
  if (postFilters.length) { filters.push(`[${videoLabel}]${postFilters.join(',')}[vout]`); videoLabel = 'vout'; }
  if (hasAudio && project.volume !== 100) filters.push(`[ajoined]volume=${project.volume / 100}[aout]`);
  const audioLabel = hasAudio ? (project.volume !== 100 ? 'aout' : 'ajoined') : null;
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath, '-filter_complex', filters.join(';'), '-map', `[${videoLabel}]`];
  if (audioLabel) args.push('-map', `[${audioLabel}]`);
  args.push('-c:v', 'libx264', '-preset', preset.preset, '-crf', String(preset.crf), '-pix_fmt', 'yuv420p');
  if (audioLabel) args.push('-c:a', 'aac', '-b:a', '192k');
  args.push('-movflags', '+faststart', outputPath);
  const timeoutMs = Math.max(300_000, Math.round(outputDuration * 4000));
  const result = await runHidden('ffmpeg', args, { timeoutMs }).finally(() => captionDirectory && fs.rm(captionDirectory, { recursive: true, force: true }));
  if (!result.ok) throw new Error(result.error || 'ייצוא ה-Timeline נכשל');
  const outputQuality = await analyzeMedia(outputPath);
  return { path: outputPath, duration: outputDuration, quality: outputQuality, project };
}

function runThumbnailFfmpeg(inputPath, outputPath) {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '0.2', '-i', inputPath, '-frames:v', '1', '-vf', `scale='min(${VIDEO_FRAME_WIDTH},iw)':-2`, '-q:v', '3', outputPath], { windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

// Library reloads are frequent; without this every screenshot was decoded at full size on each load.
const thumbnailMemory = new Map();
const VIDEO_FRAME_WIDTH = 960;
// The pages get a thumbnail as a short address of its cached file, served by this scheme (registered before the app is
// ready); writing the whole picture into the list made every library load several megabytes.
const THUMBNAIL_SCHEME = 'aurum-thumb';
protocol.registerSchemesAsPrivileged([{ scheme: THUMBNAIL_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true } }]);
const thumbnailDirectory = () => path.join(app.getPath('userData'), 'library-thumbnails');
const thumbnailUrl = (key) => `${THUMBNAIL_SCHEME}://t/${key}.jpg`;
// The cached file behind a thumbnail address; null for anything else (only plain cache names are accepted).
function thumbnailFile(url) {
  try {
    const name = path.basename(new URL(url).pathname);
    return new URL(url).protocol === `${THUMBNAIL_SCHEME}:` && /^[0-9a-f]{40}\.jpg$/.test(name) ? path.join(thumbnailDirectory(), name) : null;
  } catch { return null; }
}

async function thumbnailFor(item) {
  const memoryKey = `${item.path}|${item.modified}|${item.size}`;
  if (thumbnailMemory.has(memoryKey)) return thumbnailMemory.get(memoryKey);
  const dataUrl = await createThumbnail(item);
  if (dataUrl) {
    thumbnailMemory.set(memoryKey, dataUrl);
    if (thumbnailMemory.size > 400) thumbnailMemory.delete(thumbnailMemory.keys().next().value);
  }
  return dataUrl;
}

async function createThumbnail(item) {
  try {
    const cacheDirectory = thumbnailDirectory();
    await fs.mkdir(cacheDirectory, { recursive: true });
    // Video frames are taken 960 wide (they have no original picture to swap to when enlarged); the size is part of
    // the key, so frames cached at the old 480 are taken again.
    const frameSize = ['png', 'jpg'].includes(item.extension) ? '' : `|${VIDEO_FRAME_WIDTH}`;
    const cacheKey = crypto.createHash('sha1').update(`${item.path}|${item.modified}|${item.size}${frameSize}`).digest('hex');
    const thumbnailPath = path.join(cacheDirectory, `${cacheKey}.jpg`);
    if (item.extension === 'pdf') return null;
    if (['png', 'jpg'].includes(item.extension)) {
      if (await fs.access(thumbnailPath).then(() => true, () => false)) return thumbnailUrl(cacheKey);
      const image = nativeImage.createFromPath(item.path);
      if (image.isEmpty()) return null;
      const jpeg = image.resize({ width: 480, quality: 'good' }).toJPEG(82);
      // Not written (a full disk): the picture itself, as before.
      return await fs.writeFile(thumbnailPath, jpeg).then(() => thumbnailUrl(cacheKey), () => `data:image/jpeg;base64,${jpeg.toString('base64')}`);
    }
    try { await fs.access(thumbnailPath); }
    catch {
      if (!thumbnailJobs.has(thumbnailPath)) thumbnailJobs.set(thumbnailPath, (async () => {
        const temporaryPath = path.join(cacheDirectory, `${cacheKey}.${process.pid}.partial.jpg`);
        const generated = await runThumbnailFfmpeg(item.path, temporaryPath);
        if (!generated) return false;
        await fs.rename(temporaryPath, thumbnailPath).catch(async (error) => {
          try { await fs.access(thumbnailPath); await fs.rm(temporaryPath, { force: true }); }
          catch { throw error; }
        });
        return true;
      })().finally(() => thumbnailJobs.delete(thumbnailPath)));
      if (!await thumbnailJobs.get(thumbnailPath)) return null;
    }
    return thumbnailUrl(cacheKey);
  } catch { return null; }
}

async function listLibrary() {
  const directory = await ensureOutputDirectory();
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const supported = entries.filter((entry) => entry.isFile() && LIBRARY_FILE.test(entry.name));
  const items = await Promise.all(supported.map(async (entry) => {
    const fullPath = path.join(directory, entry.name);
    const stat = await fs.stat(fullPath);
    let edited = false;
    if (IMAGE_FILE.test(entry.name)) edited = Boolean(await readJson(projectPathFor(fullPath)));
    const metadata = await readJson(`${fullPath}.meta.json`) || {};
    return { name: entry.name, path: fullPath, size: stat.size, modified: stat.mtimeMs, extension: path.extname(entry.name).slice(1).toLowerCase(), kind: mediaKind(entry.name), edited, metadata };
  }));
  const sorted = items.sort((a, b) => b.modified - a.modified);
  return Promise.all(sorted.map(async (item) => ({ ...item, thumbnail: await thumbnailFor(item) })));
}

// ---- Captures window: large thumbnails, round capture/record buttons; remembers where and how big it was. ----
// It can also be split in two: the list of captures in one window and its action buttons in a second, small one.
// Each of the two moves, hides in a screen edge and is pinned on its own (both are a DockPanel).
const quietWindows = () => process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1';
// The folded tabs take the colour chosen for the top bar's tab (or the program's blue).
function dockTabColors() {
  const color = require('./app-icons.js').COLORS.find((item) => item.id === quickbarPreferences.tabColor);
  return color ? { light: color.light, dark: color.dark } : { light: '#64b0ff', dark: '#1f6fe5' };
}
// What a folded tab must not cover: the top bar's own folded tab, and the other panel's tab.
function dockTabObstacles(self) {
  const list = [];
  if (quickbarWindow && !quickbarWindow.isDestroyed() && !quickbarExpanded && quickbarWindow.isVisible()) list.push(quickbarWindow.getBounds());
  for (const panel of workspacePanels()) if (panel !== self && panel.tabOpen() && panel.tab.isVisible()) list.push(panel.tab.getBounds());
  return list;
}
const workspacePanel = new DockPanel({
  statePath: () => path.join(app.getPath('userData'), 'workspace-window.json'),
  page: path.join(__dirname, 'workspace.html'), preload: path.join(__dirname, 'workspace-preload.cjs'),
  title: 'לוח הצילומים', icon: () => windowIcon(), size: { width: 736, height: 612 }, min: { width: 420, height: 380 },
  place: (area, size) => ({ x: area.x + area.width - size.width - 12, y: area.y + area.height - size.height - 12 }),
  defaultDock: { edge: 'right', offset: 0.5 }, fill: true, avoid: () => dockTabObstacles(workspacePanel), tabStyle: () => quickbarPreferences.tabStyle, tabColors: () => dockTabColors(), hideFromCaptures: () => hideFromCaptures, hideDelay: () => (quickbarPreferences.hideDelay ? Math.round(quickbarPreferences.hideDelay * 1000) : null),
  // The buttons belong to the list: closing the list closes them too (the split is kept for next time).
  onClosed: () => toolsPanel.close()
});
const toolsPanel = new DockPanel({
  statePath: () => path.join(app.getPath('userData'), 'workspace-tools.json'),
  page: path.join(__dirname, 'workspace.html'), query: { part: 'tools' }, preload: path.join(__dirname, 'workspace-preload.cjs'),
  title: 'כלי הצילום', icon: () => windowIcon(), size: { width: 760, height: 190 }, min: { width: 280, height: 70 },
  place: (area, size) => ({ x: area.x + area.width - size.width - 12, y: area.y + 12 }),
  // Its tab sits higher on the same edge, so the two tabs never cover each other.
  defaultDock: { edge: 'right', offset: 0.22 }, avoid: () => dockTabObstacles(toolsPanel), tabStyle: () => quickbarPreferences.tabStyle, tabColors: () => dockTabColors(), hideFromCaptures: () => hideFromCaptures,
  hideDelay: () => (quickbarPreferences.hideDelay ? Math.round(quickbarPreferences.hideDelay * 1000) : null)
});
const workspacePanels = () => [workspacePanel, toolsPanel];
const panelFor = (event) => workspacePanels().find((panel) => panel.owns(event.sender)) || workspacePanel;

async function openWorkspace() {
  const result = await workspacePanel.open();
  if (workspacePanel.extra.split) await toolsPanel.open();
  return result;
}
function notifyWorkspace() {
  workspacePanel.send('workspace:changed');
}
async function setWorkspaceSplit(split) {
  if (!workspacePanel.isOpen()) return false;
  workspacePanel.extra.split = Boolean(split);
  workspacePanel.save();
  workspacePanel.send('workspace:split', workspacePanel.extra.split);
  if (workspacePanel.extra.split) await toolsPanel.open(); else toolsPanel.close();
  return workspacePanel.extra.split;
}
// A button of the tools window that works on the chosen captures runs in the list window, where the captures and
// the dialogs (folder, steps guide, video trim) are. A dialog needs the list open and in front.
function runInWorkspace(action) {
  if (!workspacePanel.isOpen()) return false;
  if (['folder', 'guide', 'trim'].includes(action)) {
    if (workspacePanel.dock.enabled && !workspacePanel.dock.expanded) workspacePanel.setExpanded(true);
    if (!quietWindows()) { workspacePanel.window.show(); workspacePanel.window.focus(); }
  }
  workspacePanel.send('workspace:run-item', action);
  return true;
}

// Capture from the window: it steps aside (like other capture tools) and comes back with the new capture in it.
// Split in two, both windows step aside.
async function runFromWorkspace(action) {
  const regionAction = ['region', 'repeatRegion', 'ocrRegion', 'colorPick', 'recordRegion', 'scrollCapture'].includes(action);
  const shown = workspacePanels().filter((panel) => panel.isOpen() && panel.window.isVisible());
  if (regionAction && shown.length) {
    shown.forEach((panel) => panel.window.hide());
    await new Promise((resolve) => setTimeout(resolve, 150));
    const plan = { region: ['pick', 'capture'], repeatRegion: ['last', 'capture'], ocrRegion: ['pick', 'ocr'], colorPick: ['pick', 'color'], recordRegion: ['pick', 'record'], scrollCapture: ['pick', 'scroll'] }[action];
    await runRegionCapture(plan[0], { purpose: plan[1] }).catch(() => {});
    if (action !== 'recordRegion') shown.forEach((panel) => { if (panel.isOpen()) panel.window.showInactive(); });
    return true;
  }
  if (!startRegionAction(action)) dispatchShortcut(action, 'workspace');
  return true;
}

// ---- Steps guide: chosen captures, oldest first, as numbered steps in one PDF or Word document. ----
async function createStepsGuide({ paths = [], title = '', format = 'pdf' } = {}) {
  const files = [];
  for (const filePath of paths.slice(0, 60)) {
    const resolved = await assertLibraryFile(filePath, IMAGE_FILE).catch(() => null);
    if (!resolved) continue;
    const image = await clipboardImageFor(resolved);
    if (image) files.push({ path: resolved, image, modified: (await fs.stat(resolved)).mtimeMs });
  }
  if (!files.length) throw new Error('בחרו לפחות תמונה אחת למדריך');
  files.sort((a, b) => a.modified - b.modified);
  const heading = String(title || '').trim().slice(0, 80) || 'מדריך צעדים';
  const directory = await ensureOutputDirectory();
  const safe = heading.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  const outputPath = path.join(directory, `${safe}_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.${format === 'docx' ? 'docx' : 'pdf'}`);
  if (format === 'docx') await fs.writeFile(outputPath, await guideAsWord(heading, files));
  else await fs.writeFile(outputPath, await guideAsPdf(heading, files));
  shell.showItemInFolder(outputPath);
  return { path: outputPath, steps: files.length };
}

async function guideAsPdf(heading, files) {
  const escape = (text) => String(text).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const steps = files.map((file, index) => `<section><h2><span>${index + 1}</span>שלב ${index + 1}</h2><img src="data:image/png;base64,${file.image.toPNG().toString('base64')}"></section>`).join('');
  const html = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><title>${escape(heading)}</title><style>
    @page{size:A4;margin:12mm 14mm}body{font-family:"Segoe UI",Arial,sans-serif;color:#1f2633;margin:0}
    header{border-bottom:2px solid #1f6fe5;padding-bottom:8px;margin-bottom:18px}h1{font-size:24px;margin:0;font-weight:600}header p{margin:4px 0 0;color:#687183;font-size:12px}
    section{page-break-inside:avoid;margin:0 0 16px}h2{display:flex;align-items:center;gap:10px;font-size:16px;font-weight:600;margin:0 0 8px}
    h2 span{width:26px;height:26px;border-radius:50%;background:#1f6fe5;color:#fff;display:inline-grid;place-items:center;font-size:13px}
    img{max-width:100%;max-height:98mm;border:1px solid #e1e4ea;border-radius:4px;display:block;margin-inline:auto}
  </style></head><body><header><h1>${escape(heading)}</h1><p>${files.length} שלבים · ${new Date().toLocaleDateString('he-IL')}</p></header>${steps}</body></html>`;
  const page = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, javascript: false } });
  try {
    const temporaryPath = path.join(os.tmpdir(), `aurum-guide-${process.pid}-${Date.now()}.html`);
    await fs.writeFile(temporaryPath, html, 'utf8');
    await page.loadFile(temporaryPath);
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
    return await page.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { marginType: 'none' } });
  } finally { page.destroy(); }
}

async function guideAsWord(heading, files) {
  const { AlignmentType, Document, HeadingLevel, ImageRun, Packer, Paragraph, TextRun } = require('docx');
  const maxWidth = 600;
  const children = [
    new Paragraph({ bidirectional: true, heading: HeadingLevel.TITLE, alignment: AlignmentType.RIGHT, children: [new TextRun({ text: heading, rightToLeft: true })] }),
    new Paragraph({ bidirectional: true, alignment: AlignmentType.RIGHT, children: [new TextRun({ text: `${files.length} שלבים · ${new Date().toLocaleDateString('he-IL')}`, rightToLeft: true, color: '687183' })] })
  ];
  files.forEach((file, index) => {
    const size = file.image.getSize();
    const scale = Math.min(1, maxWidth / size.width);
    children.push(
      new Paragraph({ bidirectional: true, heading: HeadingLevel.HEADING_2, alignment: AlignmentType.RIGHT, spacing: { before: 280 }, children: [new TextRun({ text: `שלב ${index + 1}`, rightToLeft: true })] }),
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new ImageRun({ type: 'png', data: file.image.toPNG(), transformation: { width: Math.round(size.width * scale), height: Math.round(size.height * scale) } })] })
    );
  });
  const document = new Document({ creator: 'אולפן צילום מסך', title: heading, sections: [{ properties: {}, children }] });
  return Packer.toBuffer(document);
}

// ---- Folders by project / client: a tag kept with each capture (its details file), nothing is moved. ----
async function setCaptureFolder(paths = [], folder = '') {
  const name = String(folder || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  let changed = 0;
  for (const filePath of paths.slice(0, 500)) {
    const resolved = await assertLibraryFile(filePath).catch(() => null);
    if (!resolved) continue;
    await updateMetadata(resolved, { folder: name });
    changed += 1;
  }
  notifyWorkspace();
  return { folder: name, changed };
}

// ---- Quick video trim: the chosen part saved as a new file next to the original (the original stays). ----
async function trimVideo(filePath, start, end) {
  const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
  const from = Math.max(0, Number(start) || 0);
  const to = Number(end);
  if (!(to > from + 0.2)) throw new Error('בחרו קטע של לפחות שתי עשיריות שנייה');
  const directory = path.dirname(resolved);
  const stem = path.basename(resolved, path.extname(resolved));
  let index = 1;
  let outputPath = path.join(directory, `${stem} — קטע.mp4`);
  while (await fs.access(outputPath).then(() => true, () => false)) outputPath = path.join(directory, `${stem} — קטע ${++index}.mp4`);
  const result = await runVideoEdit(resolved, outputPath, { start: from, end: to });
  if (!result.ok) throw new Error(result.error || 'החיתוך נכשל');
  notifyWorkspace();
  mainWindow?.webContents.send('app:library-changed');
  return { path: outputPath };
}

// The newest captures only (for the bar's history grid): thumbnails just for those, not the whole library.
// Two captures compared: a new picture with the earlier one on the left and the later one on the right, the places
// that changed framed in red. A capture of another size is brought to the size of the earlier one first.
async function compareCaptures(paths) {
  if (paths.length !== 2) throw new Error('בוחרים בדיוק שני צילומים להשוואה');
  const files = await Promise.all(paths.map(async (file) => { const resolved = await assertLibraryFile(file, IMAGE_FILE); return { path: resolved, modified: (await fs.stat(resolved)).mtimeMs }; }));
  files.sort((one, two) => one.modified - two.modified);
  const [before, after] = await Promise.all(files.map((file) => clipboardImageFor(file.path)));
  if (!before || !after || before.isEmpty() || after.isEmpty()) throw new Error('לא ניתן לקרוא את אחד הצילומים');
  const { width, height } = before.getSize();
  const sized = after.getSize().width === width && after.getSize().height === height ? after : after.resize({ width, height, quality: 'best' });
  const result = compareBitmaps(before.toBitmap({ scaleFactor: 1 }), sized.toBitmap({ scaleFactor: 1 }), width, height);
  if (!result.frames.length) return { same: true, frames: 0 };
  const target = path.join(await ensureOutputDirectory(), `השוואה_${fileStamp()}.png`);
  await fs.writeFile(target, nativeImage.createFromBitmap(result.bitmap, { width: result.width, height: result.height }).toPNG());
  return { same: false, frames: result.frames.length, changedPercent: Math.round(result.changedShare * 100), path: target, resized: sized !== after };
}

// What the captures window searches in besides the name: what was said in a recording and its summary (always),
// and the text read from a picture (when searching inside pictures is switched on).
function searchableText(metadata) {
  return [featureOn('textIndex') ? String(metadata?.ocrText || '').slice(0, 3000) : '', String(metadata?.transcriptText || '').slice(0, 6000), String(metadata?.summary || '')].filter(Boolean).join(' ');
}
// Sending by e-mail (mailer.cjs). The chosen program is remembered in mail-settings.json; the default is "שיחה".
const mailSettingsPath = () => path.join(app.getPath('userData'), 'mail-settings.json');
async function readMailSettings() { return mailer.normalizeMailSettings((await readJson(mailSettingsPath())) || {}); }
async function mailState() {
  const settings = await readMailSettings();
  const sicha = await mailer.readSichaCompose();
  return { ...settings, customName: settings.customPath ? path.basename(settings.customPath, path.extname(settings.customPath)) : '', sichaReady: Boolean(sicha.ComposeExe) };
}
// Choosing "another program" asks for it once (or again with browse); the choice stays for every later send.
async function setMailClient(client, browse = false) {
  let settings = await readMailSettings();
  if (client === 'custom' && (browse || !settings.customPath)) {
    const picked = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || mainWindow, { title: 'בחירת תוכנת הדואר', properties: ['openFile'], filters: [{ name: 'תוכנות', extensions: ['exe'] }] });
    if (picked.canceled || !picked.filePaths[0]) return mailState();
    settings = { ...settings, customPath: picked.filePaths[0] };
  }
  settings = mailer.normalizeMailSettings({ ...settings, client });
  await fs.writeFile(mailSettingsPath(), JSON.stringify(settings, null, 2), 'utf8');
  return mailState();
}
// A new message with the captures attached (never sent by itself). When the program is not ready, the files are
// shown selected in their folder so they can be attached by hand. The message for the person comes back in Hebrew.
async function mailCaptures(paths) {
  const files = [];
  for (const filePath of Array.isArray(paths) ? paths.slice(0, 50) : []) files.push(await assertLibraryFile(filePath));
  if (!files.length) throw new Error('לא נבחרו קבצים לשליחה');
  const settings = await readMailSettings();
  const command = mailer.composeCommand(settings, settings.client === 'sicha' ? await mailer.readSichaCompose() : {}, files);
  const program = settings.client === 'custom' ? path.basename(settings.customPath, path.extname(settings.customPath)) : 'שיחה';
  const what = files.length === 1 ? 'הקובץ מצורף' : `${files.length} הקבצים מצורפים`;
  if (command) {
    try {
      await mailer.launch(command);
      return { opened: true, client: command.client, count: files.length, message: `נפתחה הודעה חדשה ב״${program}״ — ${what}` };
    } catch {}
  }
  shell.showItemInFolder(files[0]);
  const reason = !command && settings.client === 'sicha' ? 'תוכנת ״שיחה״ עוד לא מוכנה לשליחה מהאולפן' : `לא הצלחתי לפתוח את ״${program}״`;
  return { opened: false, client: settings.client, count: files.length, message: `${reason} — ${files.length === 1 ? 'הקובץ מסומן' : 'הקבצים מסומנים'} בתיקייה כדי לצרף ${files.length === 1 ? 'אותו' : 'אותם'} ידנית` };
}

async function recentLibrary(limit = 48) {
  const directory = await ensureOutputDirectory();
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const items = await Promise.all(entries.filter((entry) => entry.isFile() && LIBRARY_FILE.test(entry.name) && mediaKind(entry.name)).map(async (entry) => {
    const fullPath = path.join(directory, entry.name);
    const stat = await fs.stat(fullPath).catch(() => null);
    return stat && { name: entry.name, path: fullPath, size: stat.size, modified: stat.mtimeMs, extension: path.extname(entry.name).slice(1).toLowerCase(), kind: mediaKind(entry.name) };
  }));
  const newest = items.filter(Boolean).sort((a, b) => b.modified - a.modified).slice(0, limit);
  // Folder tag and the file's address (videos play from it; Space shows a picture full size), for the captures window.
  return Promise.all(newest.map(async (item) => { const metadata = await readJson(`${item.path}.meta.json`); return { ...item, thumbnail: await thumbnailFor(item), folder: metadata?.folder || '', text: searchableText(metadata), url: pathToFileURL(item.path).href }; }));
}

// Only the app's own pages may call the main process: a foreign page that slipped into a window
// would otherwise reach file, clipboard and ffmpeg handlers through the preload bridge.
// Renames a capture in the library together with its companion files (edit project, labels, captions…).
// Used by the studio's library and by the captures window.
async function renameLibraryFile(filePath, requestedName) {
  const directory = await ensureOutputDirectory();
  const targetPath = renamedLibraryPath(filePath, directory, requestedName);
  if (targetPath.toLowerCase() === path.resolve(filePath).toLowerCase()) return { path: filePath, name: path.basename(filePath) };
  try { await fs.access(targetPath); throw new Error('כבר קיים קובץ בשם הזה'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.rename(filePath, targetPath);
  const oldProjectPath = projectPathFor(filePath);
  const newProjectPath = projectPathFor(targetPath);
  try {
    await fs.rename(oldProjectPath, newProjectPath);
    const project = await readJson(newProjectPath);
    if (project) await fs.writeFile(newProjectPath, JSON.stringify({ ...project, sourcePath: targetPath, outputPath: targetPath }, null, 2), 'utf8');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const suffix of ['.meta.json', '.quality.json', '.transcript.json', '.srt', '.chapters.json', '.summary.json', '.cursor.json', '.timeline.json']) {
    await fs.rename(`${filePath}${suffix}`, `${targetPath}${suffix}`).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
  return { path: targetPath, name: path.basename(targetPath) };
}

function isTrustedSender(event) {
  return isAppUrl(event.senderFrame?.url);
}

function isAppUrl(url = '') {
  const devUrl = process.env.SCREEN_STUDIO_DEV_URL;
  if (devUrl && (url === devUrl || url.startsWith(`${devUrl}/`))) return true;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:') return false;
    const filePath = path.normalize(decodeURIComponent(parsed.pathname).replace(/^\/([A-Za-z]:)/, '$1'));
    return path.dirname(filePath).toLowerCase() === path.normalize(__dirname).toLowerCase();
  } catch {
    return false;
  }
}

function registerIpc() {
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('בקשה ממקור לא מורשה נחסמה');
    return listener(event, ...args);
  });
  ipcMain.handle('sources:list', getSources);
  // Hides the studio window from screen captures (Windows excludes it from capture), so a live preview of the
  // whole screen does not show itself recursively and full-screen recordings do not include the studio.
  ipcMain.handle('window:capture-exclusion', (_event, enabled) => {
    hideFromCaptures = Boolean(enabled);
    mainWindow?.setContentProtection(hideFromCaptures);
    if (quickbarWindow && !quickbarWindow.isDestroyed()) quickbarWindow.setContentProtection(hideFromCaptures);
    workspacePanels().forEach((panel) => panel.protectTab(hideFromCaptures));
    return hideFromCaptures;
  });
  ipcMain.handle('capture:capabilities', () => getEncoderCapabilities());
  ipcMain.handle('capture:still', (_event, sourceId, maxWidth) => captureStill(sourceId, Number(maxWidth) || 0));
  ipcMain.handle('capture:prepare', (_event, options) => {
    pendingCapture = { sourceId: options.sourceId, includeSystemAudio: Boolean(options.includeSystemAudio) };
    return true;
  });
  ipcMain.handle('file:save-screenshot', async (_event, bytes, options = {}) => {
    const directory = await ensureOutputDirectory();
    const format = ['png', 'jpg', 'webp', 'pdf'].includes(options.format) ? options.format : 'png';
    const filePath = captureFilePath(directory, 'screenshot', format, new Date(), quickbarPreferences.autoName ? options.title : null);
    const data = Buffer.from(bytes);
    await fs.writeFile(filePath, format === 'pdf' ? pdfFromJpeg(data, Number(options.width) || 1, Number(options.height) || 1) : data);
    // Every capture lands on the clipboard as a picture, ready to paste (PDF pages are JPEG inside).
    if (quickbarPreferences.autoCopy) {
      const image = format === 'webp' ? await clipboardImageFor(filePath) : nativeImage.createFromBuffer(data);
      if (image && !image.isEmpty()) await clip.writeImage(image);
    }
    return { path: filePath };
  });
  ipcMain.handle('file:save-recording', async (_event, bytes, convertToMp4) => {
    const directory = await ensureOutputDirectory();
    const webmPath = captureFilePath(directory, 'recording', 'webm');
    await fs.writeFile(webmPath, Buffer.from(bytes));
    return convertRecording(webmPath, convertToMp4);
  });
  ipcMain.handle('recording:begin', async (_event, details = {}) => {
    const status = await storageStatus();
    if (status.level === 'critical') throw new Error('אין מספיק מקום פנוי להקלטה בטוחה');
    const id = crypto.randomUUID();
    const paths = recordingPaths(await ensureOutputDirectory());
    await fs.mkdir(paths.segmentDirectory, { recursive: true });
    const session = { id, ...paths, startedAt: new Date().toISOString(), mimeType: details.mimeType || 'video/webm', bytes: 0, chunks: 0, segmentIndex: 1, segmentBytes: 0, segmentChunks: 0, segmentChunkTarget: Math.max(3, Math.min(120, Number(details.segmentChunkTarget) || 30)), audioBytes: { system: 0, microphone: 0 } };
    await writeRecordingJournal(session, { state: 'recording', fps: details.fps, targetHeight: details.targetHeight });
    recordingSessions.set(id, session);
    return { id, path: paths.partialPath, storage: status };
  });
  ipcMain.handle('recording:append', async (_event, id, bytes) => {
    const session = recordingSessions.get(id);
    if (!session) throw new Error('Recording session is not active');
    const buffer = Buffer.from(bytes);
    await fs.appendFile(recordingSegmentPath(session.segmentDirectory, session.segmentIndex), buffer);
    session.bytes += buffer.length;
    session.chunks += 1;
    session.segmentBytes += buffer.length;
    session.segmentChunks += 1;
    if (session.segmentChunks >= session.segmentChunkTarget || session.segmentBytes >= 64 * 1024 * 1024) {
      session.segmentIndex += 1;
      session.segmentBytes = 0;
      session.segmentChunks = 0;
      await writeRecordingJournal(session, { state: 'recording', rotatedAt: new Date().toISOString() });
    }
    if (session.chunks % 5 === 0) await writeRecordingJournal(session, { state: 'recording' });
    return { bytes: session.bytes, chunks: session.chunks, segments: session.segmentIndex };
  });
  ipcMain.handle('recording:audio-append', async (_event, id, kind, bytes) => {
    const session = recordingSessions.get(id);
    if (!session) throw new Error('Recording session is not active');
    const buffer = Buffer.from(bytes);
    await fs.appendFile(recordingAudioPath(session.segmentDirectory, kind), buffer);
    session.audioBytes[kind] += buffer.length;
    return { kind, bytes: session.audioBytes[kind] };
  });
  ipcMain.handle('recording:heartbeat', async (_event, id, health = {}) => {
    const session = recordingSessions.get(id);
    if (!session) throw new Error('Recording session is not active');
    const storage = await storageStatus();
    await writeRecordingJournal(session, { state: 'recording', health, storageLevel: storage.level });
    return { storage, bytes: session.bytes, chunks: session.chunks, segments: session.segmentIndex };
  });
  ipcMain.handle('recording:finish', async (_event, id, convertToMp4, details = {}) => {
    const session = recordingSessions.get(id);
    if (!session) throw new Error('Recording session is not active');
    recordingSessions.delete(id);
    const segmentNames = (await fs.readdir(session.segmentDirectory)).filter((item) => /^video-\d+\.part$/i.test(item)).sort();
    if (!segmentNames.length) throw new Error('לא נשמרו מקטעי וידאו תקינים');
    await concatenateFiles(segmentNames.map((item) => path.join(session.segmentDirectory, item)), session.partialPath);
    await fs.rename(session.partialPath, session.finalPath);
    const result = { ...(await convertRecording(session.finalPath, convertToMp4)), bytes: session.bytes, chunks: session.chunks, recovered: false };
    result.segments = segmentNames.length;
    result.audioTracks = [];
    for (const [kind, label] of [['system', 'קול-מחשב'], ['microphone', 'מיקרופון']]) {
      const partialAudio = recordingAudioPath(session.segmentDirectory, kind);
      const stat = await fs.stat(partialAudio).catch(() => null);
      if (!stat?.size) continue;
      const rawPath = session.finalPath.replace(/\.webm$/i, `_${label}.webm`);
      const normalizedPath = session.finalPath.replace(/\.webm$/i, `_${label}.m4a`);
      await fs.rename(partialAudio, rawPath);
      const normalized = await normalizeAudioSidecar(rawPath, normalizedPath, result.quality?.durationSeconds || 0);
      if (normalized.ok) { await fs.rm(rawPath, { force: true }); result.audioTracks.push({ kind, path: normalizedPath, driftCorrected: true }); }
      else result.audioTracks.push({ kind, path: rawPath, driftCorrected: false, error: normalized.error });
    }
    await fs.writeFile(`${result.path}.recording-health.json`, JSON.stringify({ segments: result.segments, audioTracks: result.audioTracks, bytes: session.bytes, chunks: session.chunks, finishedAt: new Date().toISOString() }, null, 2), 'utf8');
    await fs.rm(session.segmentDirectory, { recursive: true, force: true });
    await fs.rm(session.journalPath, { force: true });
    if (Array.isArray(details.chapters) && details.chapters.length) {
      const chapters = details.chapters.slice(0, 500).map((chapter, index) => ({ index: index + 1, at: Math.max(0, Number(chapter.at) || 0), label: String(chapter.label || `פרק ${index + 1}`).slice(0, 80) }));
      await fs.writeFile(`${result.path}.chapters.json`, JSON.stringify(chapters, null, 2), 'utf8');
      result.chapters = chapters;
    }
    if (Array.isArray(details.cursorSamples) && details.cursorSamples.length) {
      const cursorSamples = details.cursorSamples.slice(0, 36_000).map((sample) => ({ at: Math.max(0, Number(sample.at) || 0), x: Math.max(0, Math.min(1, Number(sample.x) || 0)), y: Math.max(0, Math.min(1, Number(sample.y) || 0)) }));
      await fs.writeFile(`${result.path}.cursor.json`, JSON.stringify(cursorSamples), 'utf8');
      result.cursorSamples = cursorSamples.length;
    }
    // Cleaner sound (background noise out, one even level), before anything listens to the sound for silences.
    if (details.cleanSound) {
      const cleaned = await cleanAudio(result.path, { run: runHidden }).catch((error) => ({ cleaned: false, reason: error.message }));
      result.soundCleaned = cleaned.cleaned;
      if (!cleaned.cleaned) result.soundCleanNote = cleaned.reason;
    }
    // Automatic edit: the same silence detection and mouse zoom the video editor buttons use, saved as its project.
    if (details.autoSilence || details.autoZoom) {
      const duration = result.quality?.durationSeconds || 0;
      const project = normalizeTimelineProject({}, duration);
      const silences = details.autoSilence ? await detectSilences(result.path).catch(() => []) : [];
      if (silences.length) project.clips = clipsWithoutSilence(duration, silences);
      const samples = details.autoZoom ? (await readJson(`${result.path}.cursor.json`)) || [] : [];
      if (samples.length) project.zooms = cursorZooms(samples, duration);
      const prepared = normalizeTimelineProject(project, duration);
      await fs.writeFile(`${result.path}.timeline.json`, JSON.stringify(prepared, null, 2), 'utf8');
      result.timelinePrepared = { removedSilences: silences.length, zooms: prepared.zooms.length };
    }
    return result;
  });
  ipcMain.handle('storage:status', storageStatus);
  // Windows' own storage page (temporary files, recycle bin, storage sense): the person chooses what to free.
  ipcMain.handle('storage:open-settings', () => shell.openExternal('ms-settings:storagesense'));
  ipcMain.handle('journal:tail', (event, count) => (isTrustedSender(event) ? appJournal.tail(count) : []));
  ipcMain.handle('tools:engines', async () => {
    const engines = await discoverLocalEngines({ localTranscriber: transcriber() });
    try { await ensureOcrLanguageData(); engines.ocr.languages = [...new Set([...(engines.ocr.languages || []), 'heb'])]; engines.ocr.hebrewBundled = true; } catch {}
    return engines;
  });
  ipcMain.handle('cursor:position', () => {
    const point = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(point);
    return { point, displayId: String(display.id), bounds: display.bounds };
  });
  ipcMain.handle('library:list', listLibrary);
  const openableLibraryFile = extensionPattern([...LIBRARY_FILE.source.match(/\(([^)]+)\)/)[1].split('|'), 'm4a']);
  ipcMain.handle('library:open', async (_event, filePath) => shell.openPath(await assertLibraryFile(filePath, openableLibraryFile)));
  ipcMain.handle('library:show', async (_event, filePath) => shell.showItemInFolder(await assertLibraryFile(filePath, openableLibraryFile)));
  ipcMain.handle('library:rename', (_event, filePath, requestedName) => renameLibraryFile(filePath, requestedName));
  ipcMain.handle('library:metadata', async (_event, filePath, metadata) => {
    const directory = path.resolve(await ensureOutputDirectory());
    const resolved = path.resolve(filePath);
    if (path.dirname(resolved).toLowerCase() !== directory.toLowerCase()) throw new Error('הקובץ אינו בספרייה המקומית');
    const current = await readJson(`${resolved}.meta.json`) || {};
    const safe = { ...current, client: String(metadata.client || '').trim().slice(0, 80), tags: String(metadata.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 12), favorite: Boolean(metadata.favorite), note: String(metadata.note || '').trim().slice(0, 500) };
    await fs.writeFile(`${resolved}.meta.json`, JSON.stringify(safe, null, 2), 'utf8');
    return safe;
  });
  ipcMain.handle('library:share-local', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath);
    const share = await privateShareServer.share(resolved, 30);
    await clip.writeText(share.url);
    return { ...share, path: resolved };
  });
  ipcMain.handle('library:analyze', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    const quality = await analyzeMedia(resolved);
    await updateMetadata(resolved, { quality });
    return quality;
  });
  // Smart redact: OCR the editor's current background (it may already be cropped), return boxes in its pixels.
  ipcMain.handle('editor:detect-sensitive', async (_event, dataUrl) => {
    const imagePath = path.join(os.tmpdir(), `aurum-redact-${crypto.randomUUID()}.png`);
    // OCR reads small interface text far better enlarged; boxes are scaled back to the original pixels.
    const image = nativeImage.createFromDataURL(String(dataUrl || ''));
    if (image.isEmpty()) throw new Error('נתוני התמונה אינם תקינים');
    const { width } = image.getSize();
    const scale = width && width < 2200 ? 2 : 1;
    await fs.writeFile(imagePath, scale === 1 ? image.toPNG() : image.resize({ width: width * scale, quality: 'best' }).toPNG());
    try {
      const words = parseTesseractTsv(await runOcrWords(imagePath, { tessdataDirectory: await ensureOcrLanguageData() }));
      const regions = findSensitiveRegions(words, { padding: 6 }).map((region) => ({ ...region, left: region.left / scale, top: region.top / scale, width: region.width / scale, height: region.height / scale }));
      return { regions, summary: summarizeRegions(regions), words: words.length };
    } finally {
      await fs.rm(imagePath, { force: true }).catch(() => {});
    }
  });
  ipcMain.handle('library:ocr', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath, IMAGE_FILE);
    const result = await runOcr(resolved, { tessdataDirectory: await ensureOcrLanguageData() });
    await updateMetadata(resolved, { ocrText: result.text, ocrLanguage: result.language, ocrAt: new Date().toISOString() });
    return result;
  });
  // A copy of the recording with cleaner sound, beside the original (which is left as it is).
  ipcMain.handle('library:clean-sound', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    const extension = path.extname(resolved);
    const plain = `${resolved.slice(0, -extension.length)}_קול-נקי${extension}`;
    // A second cleaning of the same recording gets the time in its name, so nothing is written over.
    const output = await fs.access(plain).then(() => `${resolved.slice(0, -extension.length)}_קול-נקי_${new Date().toTimeString().slice(0, 8).replace(/:/g, '-')}${extension}`, () => plain);
    const result = await cleanAudio(resolved, { run: runHidden, output });
    if (!result.cleaned) throw new Error(result.reason);
    return result;
  });
  ipcMain.handle('library:transcribe', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    const result = await transcribeMedia(resolved, { language: 'he', localTranscriber: transcriber() });
    await updateMetadata(resolved, { transcriptText: result.text, transcriptPath: result.transcriptPath, srtPath: result.srtPath, transcribedAt: new Date().toISOString() });
    return result;
  });
  // A name, a summary and chapters from the transcript, by the language engine already on this computer. A recording
  // not transcribed yet is transcribed first. Chapters marked by hand during the recording are never replaced.
  // The words of a recording with their times (transcribed now when it was not yet), for captions on the timeline.
  ipcMain.handle('library:transcript-words', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    let transcript = await readJson(`${resolved}.transcript.json`);
    if (!transcript?.wordTimings?.length) {
      const transcribed = await transcribeMedia(resolved, { language: 'he', localTranscriber: transcriber() });
      await updateMetadata(resolved, { transcriptText: transcribed.text, transcriptPath: transcribed.transcriptPath, srtPath: transcribed.srtPath, transcribedAt: new Date().toISOString() });
      transcript = await readJson(`${resolved}.transcript.json`);
    }
    return transcript?.wordTimings || [];
  });
  ipcMain.handle('library:insights', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    let transcript = await readJson(`${resolved}.transcript.json`);
    if (!transcript?.wordTimings?.length) {
      const transcribed = await transcribeMedia(resolved, { language: 'he', localTranscriber: transcriber() });
      await updateMetadata(resolved, { transcriptText: transcribed.text, transcriptPath: transcribed.transcriptPath, srtPath: transcribed.srtPath, transcribedAt: new Date().toISOString() });
      transcript = await readJson(`${resolved}.transcript.json`);
    }
    const insights = await transcriptInsights(transcript, {
      address: featureValue('translate', 'address'),
      start: (program) => { spawn(program, ['serve'], { windowsHide: true, detached: true, stdio: 'ignore' }).unref(); appJournal.write('מנוע השפה המקומי הופעל לצורך סיכום'); }
    });
    await fs.writeFile(`${resolved}.summary.json`, JSON.stringify({ ...insights, createdAt: new Date().toISOString() }, null, 2), 'utf8');
    const marked = await readJson(`${resolved}.chapters.json`);
    const chaptersSaved = !marked?.length && insights.chapters.length > 0;
    if (chaptersSaved) await fs.writeFile(`${resolved}.chapters.json`, JSON.stringify(insights.chapters, null, 2), 'utf8');
    await updateMetadata(resolved, { summary: insights.summary, suggestedTitle: insights.title, summarizedAt: new Date().toISOString() });
    return { ...insights, chaptersSaved, path: resolved };
  });
  ipcMain.handle('library:waveform', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    const cacheDirectory = path.join(app.getPath('userData'), 'waveforms');
    await fs.mkdir(cacheDirectory, { recursive: true });
    const outputPath = path.join(cacheDirectory, `${crypto.createHash('sha1').update(resolved).digest('hex')}.png`);
    try { await fs.access(outputPath); }
    catch {
      const result = await runHidden('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', resolved, '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=1200x160:colors=0xc99124', '-frames:v', '1', outputPath], { timeoutMs: 120_000 });
      if (!result.ok) throw new Error('לא ניתן ליצור צורת גל לקובץ ללא ערוץ שמע תקין');
    }
    return `data:image/png;base64,${(await fs.readFile(outputPath)).toString('base64')}`;
  });
  ipcMain.handle('library:pin', async (_event, filePath) => pinImageWindow(await assertLibraryFile(filePath, IMAGE_FILE)));
  ipcMain.handle('video:edit', async (_event, filePath, options) => {
    const directory = path.resolve(await ensureOutputDirectory());
    const resolved = path.resolve(filePath);
    if (path.dirname(resolved).toLowerCase() !== directory.toLowerCase() || !/\.(mp4|webm)$/i.test(resolved)) throw new Error('קובץ וידאו לא תקין');
    const outputPath = path.join(directory, `${path.basename(resolved, path.extname(resolved))} — ערוך.mp4`);
    const result = await runVideoEdit(resolved, outputPath, options);
    if (!result.ok) throw new Error(result.error);
    return { path: outputPath };
  });
  ipcMain.handle('video:timeline-load', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    const quality = await analyzeMedia(resolved, { countFrames: false, persist: false });
    const project = await readJson(`${resolved}.timeline.json`);
    const cursorSamples = await readJson(`${resolved}.cursor.json`) || [];
    return { project: normalizeTimelineProject(project || {}, quality.durationSeconds), cursorSamples, quality };
  });
  ipcMain.handle('video:timeline-save', async (_event, filePath, candidate) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    const quality = await analyzeMedia(resolved, { countFrames: false, persist: false });
    const project = normalizeTimelineProject(candidate, quality.durationSeconds);
    const projectPath = `${resolved}.timeline.json`;
    await fs.writeFile(projectPath, JSON.stringify(project, null, 2), 'utf8');
    return { project, projectPath };
  });
  ipcMain.handle('video:timeline-export', async (_event, filePath, candidate) => {
    const resolved = await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE);
    const outputPath = path.join(path.dirname(resolved), `${path.basename(resolved, path.extname(resolved))} — Timeline.mp4`);
    const result = await exportTimeline(resolved, outputPath, candidate);
    await fs.writeFile(`${resolved}.timeline.json`, JSON.stringify(result.project, null, 2), 'utf8');
    return result;
  });
  ipcMain.handle('video:detect-silence', async (_event, filePath, options) => detectSilences(await assertLibraryFile(filePath, EDITABLE_VIDEO_FILE), options));
  ipcMain.handle('workflow:action', async (_event, filePath, action, options = {}) => {
    if (!WORKFLOW_ACTIONS.has(action)) throw new Error('פעולת אוטומציה אינה מוכרת');
    return runLibraryAction(filePath, action, options);
  });
  ipcMain.handle('editor:load', async (_event, filePath) => {
    const sourcePath = assertEditableImagePath(filePath, await ensureOutputDirectory());
    const bytes = await fs.readFile(sourcePath);
    const project = await readJson(projectPathFor(sourcePath));
    return { path: sourcePath, name: path.basename(sourcePath), dataUrl: `data:${imageMimeType(sourcePath)};base64,${bytes.toString('base64')}`, project };
  });
  ipcMain.handle('editor:save', async (_event, payload) => {
    const sourcePath = assertEditableImagePath(payload.sourcePath, await ensureOutputDirectory());
    const imageBytes = dataUrlBytes(payload.dataUrl);
    const saveCopy = payload.mode === 'copy';
    const hasExistingProject = Boolean(await readJson(projectPathFor(sourcePath)));
    const targetPath = (saveCopy || !hasExistingProject) ? editedCopyPath(sourcePath, (candidate) => require('node:fs').existsSync(candidate)) : sourcePath;
    const temporaryPath = `${targetPath}.${process.pid}.partial`;
    await fs.writeFile(temporaryPath, imageBytes);
    await fs.rename(temporaryPath, targetPath);
    const project = { ...payload.project, sourcePath: targetPath, outputPath: targetPath, savedAt: new Date().toISOString() };
    await fs.writeFile(projectPathFor(targetPath), JSON.stringify(project, null, 2), 'utf8');
    return { path: targetPath, projectPath: projectPathFor(targetPath), name: path.basename(targetPath), copied: targetPath !== sourcePath };
  });
  // Marks drawn on the frozen screen, kept with the capture as its edit project: the editor opens them as items that
  // can still be moved, resized and recoloured. Never replaces a project the editor itself saved.
  ipcMain.handle('editor:attach-marks', async (_event, filePath, payload) => {
    const sourcePath = assertEditableImagePath(filePath, await ensureOutputDirectory());
    const background = String(payload?.backgroundDataUrl || '');
    const marks = Array.isArray(payload?.quickMarks) ? payload.quickMarks.slice(0, 500) : [];
    if (!background.startsWith('data:image/png;base64,') || !marks.length) return { attached: false };
    if (await readJson(projectPathFor(sourcePath))) return { attached: false };
    const project = { schemaVersion: 1, sourcePath, outputPath: sourcePath, width: Number(payload.width) || 0, height: Number(payload.height) || 0, objects: [], quickMarks: marks, backgroundDataUrl: background, savedAt: new Date().toISOString() };
    await fs.writeFile(projectPathFor(sourcePath), JSON.stringify(project), 'utf8');
    return { attached: true };
  });
  ipcMain.handle('editor:copy-image', async (_event, dataUrl) => {
    const image = nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) throw new Error('לא ניתן להעתיק את התמונה');
    await clip.writeImage(image);
    return true;
  });
  ipcMain.handle('output:open', async () => shell.openPath(await ensureOutputDirectory()));
  ipcMain.handle('output:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
    if (!result.canceled && result.filePaths[0]) outputDirectory = result.filePaths[0];
    await ensureOutputDirectory();
    return outputDirectory;
  });
  ipcMain.handle('output:get', ensureOutputDirectory);
  ipcMain.handle('app:autostart-get', () => isAutostartOn());
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('app:autostart-set', (_event, enabled) => {
    setAutostart(enabled);
    saveAutostartChoice(Boolean(enabled));
    // Read with the same path and --hidden it was written with: a bare read finds no match and reports "off".
    return isAutostartOn();
  });
  ipcMain.handle('quickbar:get-state', () => ({ preferences: quickbarPreferences, expanded: quickbarExpanded, recording: Boolean(recordingSessions.size), view: quickbarView, captures: recentCaptures }));
  ipcMain.handle('capture:preview', (_event, filePath) => showCapturePreview(filePath));
  ipcMain.handle('quickbar:capture-action', (_event, filePath, action) => {
    if (!['edit', 'copy', 'pin', 'open-folder', 'trash'].includes(action)) throw new Error('פעולה לא מוכרת בכרטיס הצילום');
    return runCaptureCardAction(filePath, action);
  });
  ipcMain.handle('quickbar:card-hover', async (_event, filePath) => {
    setCardKeys(filePath && quickbarView === 'capture' ? (await assertLibraryFile(filePath)) : null);
    return [...registeredCardKeys];
  });
  ipcMain.handle('quickbar:set-view', (_event, view) => {
    quickbarView = view === 'capture' && recentCaptures.length ? 'capture' : view === 'history' ? 'history' : 'actions';
    quickbarMenu = false;
    // Only the history panel takes keyboard focus (for its search box); the bar itself never steals focus.
    if (quickbarWindow && !quickbarWindow.isDestroyed()) {
      quickbarWindow.setFocusable(quickbarView === 'history');
      if (quickbarView === 'history' && process.env.SCREEN_STUDIO_QA !== '1' && process.env.SCREEN_STUDIO_HEADLESS !== '1') quickbarWindow.focus();
    }
    positionQuickbar(quickbarExpanded);
    return quickbarView;
  });
  ipcMain.handle('quickbar:set-menu', (_event, open) => { quickbarMenu = Boolean(open) && quickbarView === 'actions'; positionQuickbar(true); return quickbarMenu; });
  ipcMain.handle('quickbar:history', () => recentLibrary(120));
  ipcMain.handle('update:state', () => ({ ...(updater?.state || { status: 'unavailable' }), current: app.getVersion() }));
  ipcMain.handle('update:check', async () => ({ ...(await updater?.check() || { status: 'unavailable' }), current: app.getVersion() }));
  ipcMain.handle('update:install', () => Boolean(updater?.installNow()));
  ipcMain.handle('features:get', () => features);
  // The erasing model: downloaded once on request (a test run may point it at a local copy).
  const aiModel = new AiModel({
    directory: app.getPath('userData'),
    fetchImpl: (url) => net.fetch(url),
    model: process.env.SCREEN_STUDIO_QA === '1' && process.env.SCREEN_STUDIO_AI_MODEL_URL ? { ...AI_MODEL, url: process.env.SCREEN_STUDIO_AI_MODEL_URL } : AI_MODEL
  });
  ipcMain.handle('ai-model:status', (event) => (isTrustedSender(event) ? aiModel.status() : null));
  ipcMain.handle('ai-model:read', (event) => { if (!isTrustedSender(event)) throw new Error('לא מורשה'); return aiModel.read(); });
  // A one-time download with its progress sent back to the page that asked for it.
  const downloadChannel = (name, download, journalLine) => ipcMain.handle(`${name}:download`, async (event) => {
    if (!isTrustedSender(event)) throw new Error('לא מורשה');
    let last = 0;
    const result = await download((received, total) => {
      if (received - last < 512 * 1024 && received < total) return;
      last = received;
      if (!event.sender.isDestroyed()) event.sender.send(`${name}:progress`, received, total);
    });
    appJournal.write(journalLine);
    return result;
  });
  downloadChannel('ai-model', (progress) => aiModel.download(progress), 'מודל המחיקה בבינה מלאכותית הורד');
  // The video tool: the computer's own when installed, otherwise downloaded once (see video-tools.cjs).
  const qaVideoUrl = process.env.SCREEN_STUDIO_QA === '1' && process.env.SCREEN_STUDIO_VIDEO_TOOLS_URL;
  const videoTools = new VideoTools({ directory: app.getPath('userData'), fetchImpl: (url) => net.fetch(url), run: (command, args) => runHidden(command, args, { timeoutMs: 120_000 }), tools: qaVideoUrl ? { ...VIDEO_TOOLS, url: qaVideoUrl } : VIDEO_TOOLS });
  const videoToolsStarted = videoTools.activate().catch(() => null);
  ipcMain.handle('video-tools:status', async (event) => { if (!isTrustedSender(event)) return null; await videoToolsStarted; return videoTools.status(); });
  downloadChannel('video-tools', videoTools.download, 'כלי הווידאו הורד והותקן בתוך התוכנה');
  ipcMain.handle('features:watermark-logo', async () => fs.readFile(watermarkLogoPath()).catch(() => null));
  ipcMain.handle('features:action', (event, id) => { if (!isTrustedSender(event)) throw new Error('לא מורשה'); return featureAction(String(id)); });
  ipcMain.on('pin:resize', (event, factor) => {
    const target = pinTarget(event);
    if (!target) return;
    const bounds = target.window.getBounds();
    const area = screen.getDisplayNearestPoint({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }).workArea;
    target.window.setBounds(zoomedBounds(bounds, Math.min(2, Math.max(0.5, Number(factor) || 1)), area));
  });
  ipcMain.on('pin:opacity', (event, delta) => {
    const target = pinTarget(event);
    if (target) target.window.setOpacity(clampOpacity(target.window.getOpacity() + (Number(delta) || 0)));
  });
  ipcMain.on('pin:reset', (event) => {
    const target = pinTarget(event);
    if (!target) return;
    target.window.setOpacity(1);
    target.window.setBounds(target.state.bounds);
  });
  ipcMain.handle('features:set', (event, patch) => (isTrustedSender(event) ? saveFeatures(patch && typeof patch === 'object' ? patch : {}) : features));
  ipcMain.handle('settings:export', (event, local) => { if (!isTrustedSender(event)) throw new Error('לא מורשה'); return exportSettings(local); });
  ipcMain.handle('settings:import', (event) => { if (!isTrustedSender(event)) throw new Error('לא מורשה'); return importSettings(); });
  ipcMain.handle('workspace:open', () => openWorkspace());
  ipcMain.handle('workspace:list', () => recentLibrary(200));
  ipcMain.handle('workspace:item-action', async (_event, filePath, action) => {
    if (!['edit', 'copy', 'pin', 'open-folder', 'trash'].includes(action)) throw new Error('פעולה לא מוכרת');
    const result = await runCaptureCardAction(filePath, action);
    if (action === 'trash') notifyWorkspace();
    return result;
  });
  ipcMain.handle('workspace:run', (_event, action) => {
    if (!Object.hasOwn(ACTION_DEFINITIONS, action)) throw new Error('פעולה לא מוכרת');
    return runFromWorkspace(action);
  });
  ipcMain.handle('workspace:folder', (_event, paths, folder) => setCaptureFolder(Array.isArray(paths) ? paths : [], folder));
  // Several captures at once, from any window.
  ipcMain.handle('captures:copy', (event, paths) => { if (!isTrustedSender(event)) throw new Error('לא מורשה'); return copyCapturesToClipboard(paths); });
  ipcMain.handle('captures:mail', async (event, paths) => {
    if (!isTrustedSender(event)) throw new Error('לא מורשה');
    const result = await mailCaptures(paths);
    // The new message opened in the mail program: the side panel (always above the others) folds out of its way.
    if (result.opened) for (const panel of workspacePanels()) if (panel.dock.enabled && panel.dock.expanded && !panel.dock.pinned) panel.setExpanded(false);
    return result;
  });
  ipcMain.handle('mail:state', (event) => { if (!isTrustedSender(event)) throw new Error('לא מורשה'); return mailState(); });
  ipcMain.handle('mail:set-client', (event, client, browse) => { if (!isTrustedSender(event)) throw new Error('לא מורשה'); return setMailClient(String(client), Boolean(browse)); });
  ipcMain.handle('captures:trash', (event, paths) => { if (!isTrustedSender(event)) throw new Error('לא מורשה'); return trashCaptures(paths); });
  ipcMain.handle('workspace:dock', (event, patch) => panelFor(event).setDock(patch && typeof patch === 'object' ? patch : {}));
  ipcMain.on('workspace:resize', (event, grip) => { const panel = workspacePanels().find((candidate) => candidate.owns(event.sender)); panel?.resizeFrom(typeof grip === 'string' ? grip : null); });
  ipcMain.handle('workspace:dock-drag', (event, active) => { panelFor(event).dragTab(Boolean(active)); return true; });
  ipcMain.on('workspace:busy', (event, busy) => { const panel = workspacePanels().find((candidate) => candidate.owns(event.sender)); if (panel) panel.busy = Boolean(busy); });
  ipcMain.handle('workspace:split', (_event, split) => setWorkspaceSplit(Boolean(split)));
  ipcMain.on('workspace:selection', (event, chosen) => { if (workspacePanel.owns(event.sender)) toolsPanel.send('workspace:selection', Array.isArray(chosen) ? chosen : []); });
  ipcMain.handle('workspace:run-item', (_event, action) => runInWorkspace(String(action)));
  ipcMain.on('workspace:fit', (event, height) => { if (toolsPanel.owns(event.sender)) toolsPanel.fitHeight(height); });
  ipcMain.handle('workspace:rename', async (_event, filePath, name) => {
    const result = await renameLibraryFile(filePath, name);
    notifyWorkspace();
    return result;
  });
  ipcMain.handle('workspace:guide', (_event, options) => createStepsGuide(options || {}));
  ipcMain.handle('workspace:compare', (_event, paths) => compareCaptures(Array.isArray(paths) ? paths : []));
  ipcMain.handle('workspace:trim', (_event, filePath, start, end) => trimVideo(filePath, start, end));
  // Closing the tools window puts its buttons back into the list window (the split ends); closing the list closes both.
  ipcMain.handle('workspace:close', async (event) => { if (toolsPanel.owns(event.sender)) await setWorkspaceSplit(false); else workspacePanel.close(); return true; });
  ipcMain.handle('workspace:maximize', (event) => panelFor(event).toggleMaximize());
  ipcMain.handle('workspace:on-top', (event, onTop) => panelFor(event).setOnTop(onTop));
  // The studio comes out in front: the captures window, hidden in an edge (always above the others), folds away first.
  ipcMain.handle('workspace:open-studio', () => {
    if (workspacePanel.dock.enabled && workspacePanel.dock.expanded && !workspacePanel.dock.pinned) workspacePanel.setExpanded(false);
    showMainWindow();
    mainWindow?.moveTop();
    mainWindow?.focus();
    return true;
  });
  ipcMain.handle('app:get-icon', () => ({ shape: chosenIcon?.shape || null, color: chosenIcon?.color || null }));
  ipcMain.handle('app:set-icon', (_event, choice) => setChosenIcon(choice));
  ipcMain.handle('workspace:state', (event) => { const panel = panelFor(event); return { onTop: Boolean(panel.normal.onTop), dock: panel.state(), split: Boolean(workspacePanel.extra.split) }; });
  ipcMain.on('workspace:start-drag', async (event, filePath) => {
    if (!isTrustedSender(event)) return;
    try {
      const resolved = await assertLibraryFile(filePath);
      const extension = path.extname(resolved).slice(1).toLowerCase();
      const stat = await fs.stat(resolved);
      const thumbnail = await thumbnailFor({ path: resolved, extension, modified: stat.mtimeMs, size: stat.size });
      const cached = thumbnail && thumbnailFile(thumbnail);
      const icon = (cached ? nativeImage.createFromPath(cached) : thumbnail ? nativeImage.createFromDataURL(thumbnail) : nativeImage.createFromPath(resolved)).resize({ width: 96 });
      event.sender.startDrag({ file: resolved, icon });
    } catch {}
  });
  // The studio's own capture buttons use the same frozen-screen picker as the shortcuts and the bar.
  ipcMain.handle('region:capture', (_event, mode, purpose) => runRegionCapture(mode === 'last' ? 'last' : 'pick', { purpose: ['capture', 'record', 'ocr', 'scroll', 'color'].includes(purpose) ? purpose : 'capture' }));
  ipcMain.handle('region:import-areas', (_event, payload) => regionCapture?.importAreas(payload || {}) || { imported: 0 });
  // A capture chosen in the history grid opens in the card, with all its actions.
  ipcMain.handle('quickbar:open-capture', async (_event, filePath) => {
    const resolved = await assertLibraryFile(filePath);
    const stat = await fs.stat(resolved);
    const kind = mediaKind(resolved) || 'video';
    const thumbnail = await thumbnailFor({ path: resolved, extension: path.extname(resolved).slice(1).toLowerCase(), modified: stat.mtimeMs, size: stat.size });
    const durationSeconds = kind === 'video' ? (await readJson(`${resolved}.quality.json`))?.durationSeconds || null : null;
    recentCaptures = addRecentCapture(recentCaptures, { path: resolved, name: path.basename(resolved), kind, size: stat.size, durationSeconds, thumbnail, at: Date.now() });
    quickbarView = 'capture';
    positionQuickbar(true);
    quickbarWindow?.webContents.send('quickbar:captures', { captures: recentCaptures, fresh: false, select: true });
    return { opened: true };
  });
  // Dragging the bar along its edge: the main process follows the real pointer (the bar window cannot take focus).
  // The handles on the panel: the size is kept for the view that is showing, and the panel stays on its edge.
  // bounds null = back to the usual size of this view. done = the drag ended: then it is saved.
  ipcMain.handle('quickbar:resize', async (_event, bounds, done) => {
    const view = quickbarView === 'history' ? 'history' : quickbarView === 'capture' ? 'capture' : 'actions';
    const sizes = { ...(quickbarPreferences.panelSizes || {}) };
    let offset = quickbarPreferences.offset;
    if (bounds && typeof bounds === 'object') {
      const result = panelFromBounds(quickbarDisplay().workArea, quickbarPreferences, bounds);
      sizes[view] = result.size;
      offset = result.offset;
    } else delete sizes[view];
    quickbarPreferences = { ...quickbarPreferences, panelSizes: sizes, offset };
    positionQuickbar(quickbarExpanded);
    if (!done) return quickbarPreferences;
    return saveQuickbarPreferences({ panelSizes: sizes, offset });
  });
  ipcMain.handle('quickbar:drag', async (_event, active) => {
    clearInterval(quickbarDragTimer);
    quickbarDragTimer = null;
    if (active) {
      // Follows the pointer anywhere: along the edge, onto another edge (top / left / right) or another screen.
      quickbarDragTimer = setInterval(() => {
        const point = screen.getCursorScreenPoint();
        const area = screen.getDisplayNearestPoint(point).workArea;
        const edge = edgeForPointer(area, point);
        const offset = offsetForPointer(area, edge, point);
        if (offset === quickbarPreferences.offset && edge === quickbarPreferences.edge) return;
        const edgeChanged = edge !== quickbarPreferences.edge;
        quickbarPreferences = { ...quickbarPreferences, edge, offset, display: 'cursor' };
        if (edgeChanged) quickbarWindow?.webContents.send('quickbar:preferences', quickbarPreferences);
        positionQuickbar(quickbarExpanded);
      }, 16);
      return quickbarPreferences;
    }
    const saved = await saveQuickbarPreferences({ edge: quickbarPreferences.edge, offset: quickbarPreferences.offset, display: quickbarPreferences.display });
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:quickbar-preferences', saved);
    return saved;
  });
  // Drag a capture out of the card straight into another program (must run synchronously during dragstart).
  ipcMain.on('quickbar:start-drag', async (event, filePath) => {
    if (!isTrustedSender(event)) return;
    try {
      const resolved = await assertLibraryFile(filePath);
      const entry = recentCaptures.find((item) => item.path === resolved);
      const icon = entry?.thumbnail ? nativeImage.createFromDataURL(entry.thumbnail).resize({ width: 96 }) : nativeImage.createFromPath(resolved).resize({ width: 96 });
      event.sender.startDrag({ file: resolved, icon });
    } catch {}
  });
  ipcMain.handle('quickbar:get-preferences', () => quickbarPreferences);
  ipcMain.handle('quickbar:set-preferences', (_event, patch) => applyQuickbarPreferences(patch));
  ipcMain.handle('quickbar:set-expanded', (_event, expanded) => { positionQuickbar(Boolean(expanded)); return { expanded: quickbarExpanded, bounds: quickbarWindow?.getBounds() || null }; });
  ipcMain.handle('quickbar:action', (_event, action) => {
    if (!Object.hasOwn(ACTION_DEFINITIONS, action)) throw new Error('פעולת סרגל מהיר אינה מוכרת');
    if (['openLibrary'].includes(action)) showMainWindow('library');
    else if (action === 'openOutput') ensureOutputDirectory().then((directory) => shell.openPath(directory));
    else if (!startRegionAction(action)) mainWindow?.webContents.send('shortcut', action, { source: 'quickbar' });
    return true;
  });
  ipcMain.handle('quickbar:recording-state', async (_event, active, details = {}) => {
    quickbarWindow?.webContents.send('quickbar:recording-state', Boolean(active));
    const wasRecording = recordingActive;
    recordingActive = Boolean(active);
    await recordingControls?.update(recordingActive, { ...(details && typeof details === 'object' ? details : {}), canDraw: recordingActive && featureOn('liveDraw') });
    if (!recordingActive) {
      liveDraw.close();
      if (wasRecording) recordSchedule.recordingEnded();
    }
    await setKeyEcho(Boolean(active) && Boolean(details?.showKeys), details || {});
    await setClickEcho(Boolean(active) && featureOn('clickRipple'));
    return true;
  });
  ipcMain.handle('shortcuts:get', () => ({ shortcuts: effectiveShortcuts, requested: activeShortcuts, fallbacks: shortcutFallbacks, registration: shortcutRegistration }));
  ipcMain.handle('shortcuts:set', (_event, candidate) => applyShortcutMap(candidate));
  ipcMain.handle('shortcuts:labels', () => shortcutLabels());
  ipcMain.on('shortcuts:menu', (event, action) => shortcutMenu(event, String(action)));
  ipcMain.on('shortcuts:edit', (_event, action) => openShortcutEditor(String(action)));
  ipcMain.on('shortcuts:open-settings', () => { showMainWindow(); mainWindow?.focus(); mainWindow?.webContents.send('app:open-shortcuts'); });
  ipcMain.handle('shortcut-editor:info', (event) => (shortcutEditor?.window?.webContents === event.sender ? { action: shortcutEditor.action, label: ACTION_LABELS[shortcutEditor.action], current: activeShortcuts[shortcutEditor.action] || null } : null));
  ipcMain.handle('shortcut-editor:check', (event, binding) => (shortcutEditor?.window?.webContents === event.sender ? checkShortcut(shortcutEditor.action, binding) : { ok: false }));
  ipcMain.handle('shortcut-editor:save', (event, binding) => {
    if (shortcutEditor?.window?.webContents !== event.sender) return { ok: false };
    return changeShortcut(shortcutEditor.action, binding);
  });
  ipcMain.handle('shortcut-editor:close', (event) => { if (shortcutEditor?.window?.webContents === event.sender) shortcutEditor.window.close(); return true; });
  ipcMain.handle('shortcuts:test', (_event, action) => {
    if (!Object.hasOwn(ACTION_DEFINITIONS, action)) return false;
    mainWindow?.webContents.send('shortcut', action, { test: true });
    return true;
  });
  ipcMain.handle('qa:status', qaStatus);
  ipcMain.handle('qa:run', runQa);
  ipcMain.handle('qa:copy', async (_event, text) => { await clip.writeText(String(text || '')); return true; });
  ipcMain.handle('qa:open-report', async () => {
    const status = await qaStatus();
    return status.report ? shell.openPath(status.reportPath) : 'אין עדיין דוח QA';
  });
}

// ---- Shortcuts: one store (the settings page and the right-click on any button change the same keys) ----------------
function applyShortcutMap(candidate) {
  const shortcuts = normalizeShortcutMap(candidate);
  const conflicts = [...shortcutConflicts(shortcuts), ...reservedShortcutConflicts(shortcuts)];
  if (conflicts.length) return { ok: false, conflicts, shortcuts: effectiveShortcuts, requested: activeShortcuts, fallbacks: shortcutFallbacks, registration: shortcutRegistration };
  activeShortcuts = shortcuts;
  registerShortcuts();
  for (const contents of shortcutViewers()) contents.send('shortcuts:labels', shortcutLabels());
  return { ok: Object.values(shortcutRegistration).every((registered) => registered !== false), shortcuts: effectiveShortcuts, requested: activeShortcuts, fallbacks: shortcutFallbacks, registration: shortcutRegistration };
}
// The keys in force for every action, as words ("Ctrl + Shift + 1"); '' = none. Buttons show it in their hint.
function shortcutLabels() {
  return Object.fromEntries(Object.keys(ACTION_DEFINITIONS).map((action) => [action, effectiveShortcuts[action] ? bindingLabel(effectiveShortcuts[action]) : '']));
}
function shortcutViewers() {
  return [quickbarWindow, ...workspacePanels().map((panel) => panel.window), mainWindow].filter((win) => win && !win.isDestroyed()).map((win) => win.webContents);
}
// What a new combination for one action would meet: taken by another action, kept by the program or Windows, or
// common in other programs (allowed, with a word of warning).
function checkShortcut(action, value) {
  const binding = normalizeBinding(value);
  if (!binding) return { ok: false };
  const candidate = { ...activeShortcuts, [action]: binding };
  const clash = shortcutConflicts(candidate).find(([first, second]) => first === action || second === action);
  const reserved = reservedShortcutConflicts(candidate).find(([owner]) => owner === action);
  const takenBy = clash ? ACTION_LABELS[clash[0] === action ? clash[1] : clash[0]] : '';
  return { ok: !clash && !reserved, takenBy, reserved: reserved ? reserved[1] : '', common: commonAppConflict(binding), focusedOnly: binding.scope === 'focused' };
}
// One action's keys changed (a combination, null = none, 'default'); the studio page keeps the choice like any other.
function changeShortcut(action, value) {
  if (!Object.hasOwn(ACTION_DEFINITIONS, action)) return { ok: false, message: 'פעולה לא מוכרת' };
  const binding = value === 'default' ? DEFAULT_SHORTCUTS[action] : value === null ? null : normalizeBinding(value);
  if (value !== null && value !== 'default' && !binding) return { ok: false, message: 'הצירוף לא תקין' };
  if (binding && !checkShortcut(action, binding).ok) return { ok: false, message: 'הצירוף תפוס' };
  const result = applyShortcutMap({ ...activeShortcuts, [action]: binding });
  if (result.conflicts?.length) return { ok: false, message: 'הצירוף תפוס' };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:shortcuts-changed', result);
  return { ok: true, label: binding ? bindingLabel(binding) : '' };
}
// The small window that records the new keys, next to the pointer. While it is open the program's own shortcuts are let
// go, so pressing one of them is read as the new combination instead of running its action.
let shortcutEditor = null;
async function openShortcutEditor(action) {
  if (!Object.hasOwn(ACTION_DEFINITIONS, action)) return;
  if (shortcutEditor?.window && !shortcutEditor.window.isDestroyed()) shortcutEditor.window.close();
  const point = screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(point).workArea;
  const size = { width: 400, height: 236 };
  const win = new BrowserWindow({
    width: size.width, height: size.height, x: Math.round(Math.min(area.x + area.width - size.width, Math.max(area.x, point.x - size.width / 2))), y: Math.round(Math.min(area.y + area.height - size.height, Math.max(area.y, point.y + 12))),
    frame: false, resizable: false, minimizable: false, maximizable: false, alwaysOnTop: true, skipTaskbar: true, show: false, title: 'שינוי קיצור', backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'shortcut-editor-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  shortcutEditor = { window: win, action };
  globalShortcut.unregisterAll();
  menuEscapeHeld = false;
  win.on('closed', () => { if (shortcutEditor?.window === win) shortcutEditor = null; registerShortcuts(); });
  win.on('blur', () => { if (!win.isDestroyed() && process.env.SCREEN_STUDIO_QA !== '1') win.close(); });
  win.setAlwaysOnTop(true, 'floating');
  await win.loadFile(path.join(__dirname, 'shortcut-editor.html'));
  if (process.env.SCREEN_STUDIO_QA !== '1' && !win.isDestroyed()) { win.show(); win.focus(); }
}
// The right-click menu of a button: the action's keys, change them, none, the default.
function shortcutMenu(event, action) {
  if (!Object.hasOwn(ACTION_DEFINITIONS, action)) return;
  const current = effectiveShortcuts[action];
  const owner = BrowserWindow.fromWebContents(event.sender);
  const isDefault = JSON.stringify(normalizeBinding(activeShortcuts[action])) === JSON.stringify(normalizeBinding(DEFAULT_SHORTCUTS[action]));
  const menu = Menu.buildFromTemplate([
    { label: `${ACTION_LABELS[action]} — ${current ? bindingLabel(current) : 'ללא קיצור'}`, enabled: false },
    { type: 'separator' },
    { label: 'שינוי קיצור…', click: () => openShortcutEditor(action) },
    { label: 'ללא קיצור', enabled: Boolean(activeShortcuts[action]), click: () => changeShortcut(action, null) },
    { label: 'חזרה לברירת המחדל', enabled: !isDefault, click: () => changeShortcut(action, 'default') }
  ]);
  lastShortcutMenu = { action, items: menu.items.map((item) => item.label) };
  if (process.env.SCREEN_STUDIO_QA !== '1') menu.popup({ window: owner || undefined });
}
let lastShortcutMenu = null;

function registerShortcuts() {
  globalShortcut.unregisterAll();
  // unregisterAll also dropped any live card keys; forget them so they are never 'released' over a user shortcut.
  registeredCardKeys.clear();
  cardKeysPath = null;
  menuEscapeHeld = false;
  // QA runs never grab real system keys: everything counts as registered, nothing is replaced.
  const qa = process.env.SCREEN_STUDIO_QA === '1';
  const outcome = registerWithFallbacks(activeShortcuts, (action, binding) => {
    if (qa) return true;
    const accelerator = acceleratorForBinding(binding);
    return Boolean(accelerator && globalShortcut.register(accelerator, () => handleShortcutPress(action, binding, 'global')));
  });
  effectiveShortcuts = outcome.shortcuts;
  shortcutFallbacks = outcome.fallbacks;
  shortcutRegistration = outcome.registration;
  // A key still not in force (no free fallback either): say how to free it.
  const blocked = Object.entries(effectiveShortcuts).filter(([action, binding]) => binding?.code === 'PrintScreen' && shortcutRegistration[action] === false);
  if (blocked.length && !printScreenNoticeShown) {
    printScreenNoticeShown = true;
    setTimeout(() => notify('מקש צילום המסך תפוס', 'תוכנה אחרת או כלי החיתוך של חלונות משתמשים בו. בהגדרות חלונות ← נגישות ← מקלדת: כבו את "שימוש במקש צילום המסך לפתיחת כלי החיתוך", או בחרו מקש אחר במרכז הקיצורים.'), 3000).unref?.();
  }
  syncMenuEscape();
  return shortcutRegistration;
}
function handleShortcutPress(action, binding, source) {
  if (binding?.kind !== 'double') return dispatchShortcut(action, source);
  const now = Date.now();
  const previous = pendingDoublePress.get(action) || 0;
  pendingDoublePress.set(action, now);
  if (now - previous < 60) return false;
  if (now - previous > binding.intervalMs) return false;
  pendingDoublePress.delete(action);
  return dispatchShortcut(action, `${source}-double`);
}

function dispatchShortcut(action, source = 'unknown') {
  if (!mainWindow) return false;
  const now = Date.now();
  if (now - (lastShortcutDispatch.get(action) || 0) < 180) return false;
  lastShortcutDispatch.set(action, now);
  if (action === 'toggleWindow') {
    if (mainWindow.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
    else { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); }
    return true;
  }
  if (action === 'openOutput') {
    ensureOutputDirectory().then((directory) => shell.openPath(directory)).catch(() => {});
    return true;
  }
  if (action === 'liveDraw') { toggleLiveDraw().catch(() => {}); return true; }
  // Region captures happen right on the screen: the studio window stays where it is.
  if (startRegionAction(action)) return true;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.webContents.send('shortcut', action, { source });
  return true;
}

// The laptop capture key (Windows+Shift+S, caught by the desktop helper) opens the frozen screen like PrtSc.
windowList.onEvent = (name) => {
  if (name === 'snip' && quickbarPreferences.laptopCaptureKey) dispatchShortcut('region', 'laptop-capture-key');
  else if (name.startsWith('click ') && clickEchoActive) {
    // The helper speaks in physical pixels; the studio window works in points of the screen the click was on.
    const click = parseClickEvent(name);
    if (!click) return;
    const point = typeof screen.screenToDipPoint === 'function' ? screen.screenToDipPoint({ x: click.x, y: click.y }) : { x: click.x, y: click.y };
    const display = screen.getDisplayNearestPoint(point);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('recording:click', { point, displayId: String(display.id), bounds: display.bounds, button: click.button });
  } else if (name.startsWith('key ') && keyEchoActive) {
    const [, code, held = ''] = name.split(' ');
    const label = keyLabel(Number(code), held);
    if (label) keyOverlay.show(label);
  }
};
// Keys shown during a recording (setting in the video options): on when such a recording starts, off when it ends.
let keyEchoActive = false;
let clickEchoActive = false;
const keyOverlay = new KeyOverlay();
async function setKeyEcho(on, details = {}) {
  if (on === keyEchoActive) return;
  keyEchoActive = on;
  if (on) {
    await keyOverlay.open(KeyOverlay.areaFor(details.displayId, details.region));
    await windowList.setKeyEcho(true).catch(() => false);
  } else {
    await windowList.setKeyEcho(false).catch(() => false);
    keyOverlay.close();
  }
}
// Click rings (an extra): the helper reports mouse presses only while a recording runs with the extra switched on.
async function setClickEcho(on) {
  if (on === clickEchoActive) return;
  clickEchoActive = on;
  await windowList.setClickEcho(on).catch(() => false);
}
featureListeners.add((now) => { if (!now.enabled.clickRipple && clickEchoActive) setClickEcho(false); });
function applyLaptopCaptureKey() {
  if (process.env.SCREEN_STUDIO_QA === '1') return Promise.resolve(false);
  return windowList.setSnipKey(Boolean(quickbarPreferences.laptopCaptureKey)).catch(() => false);
}

// Actions that run on the frozen screen, without the studio window. True when the action was one of them.
function startRegionAction(action) {
  const plan = { region: ['pick', 'capture'], repeatRegion: ['last', 'capture'], ocrRegion: ['pick', 'ocr'], colorPick: ['pick', 'color'], recordRegion: ['pick', 'record'], scrollCapture: ['pick', 'scroll'] }[action];
  if (!plan) return false;
  runRegionCapture(plan[0], { purpose: plan[1] });
  return true;
}

function showMainWindow(page = null) {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (page) mainWindow.webContents.send('app:navigate', page);
}

function createTray() {
  if (tray || process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1') return;
  // A real picture (tray.png, with @2x / @3x for scaled screens): Windows cannot draw an SVG here and showed an
  // empty white square.
  const icon = trayIcon();
  tray = new Tray(icon);
  tray.setToolTip('אורום סטודיו — צילום והקלטת מסך');
  buildTrayMenu();
  tray.on('double-click', () => showMainWindow());
}

// Rebuilt when an update is ready, so its 'install now' item appears.
function buildTrayMenu() {
  if (!tray) return;
  const ready = updater?.state.status === 'ready';
  tray.setContextMenu(Menu.buildFromTemplate([
    ...(ready ? [{ label: `התקנת גרסה ${updater.state.version} והפעלה מחדש`, click: () => updater.installNow() }, { type: 'separator' }] : []),
    { label: 'פתיחת אורום סטודיו', click: () => showMainWindow() },
    { type: 'separator' },
    { label: 'התחל / עצור הקלטה', click: () => dispatchShortcut('record', 'tray') },
    { label: 'צילום אזור או חלון', click: () => runRegionCapture('pick') },
    { label: 'צילום האזור הקודם', click: () => runRegionCapture('last') },
    { label: 'העתקת טקסט מאזור', click: () => runRegionCapture('pick', { purpose: 'ocr' }) },
    { label: 'דוגם צבע', click: () => runRegionCapture('pick', { purpose: 'color' }) },
    { label: 'הקלטת אזור', click: () => runRegionCapture('pick', { purpose: 'record' }) },
    { label: 'צילום מסך מלא', click: () => dispatchShortcut('screenshot', 'tray') },
    { label: 'לוח הצילומים', click: () => openWorkspace() },
    { label: 'פתיחת הספרייה', click: () => showMainWindow('library') },
    { label: 'פתיחת תיקיית השמירה', click: () => ensureOutputDirectory().then((directory) => shell.openPath(directory)) },
    ...(featureOn('pinPlus') ? [{ label: 'הצמדת מה שבלוח', click: () => pinClipboard().catch(() => {}) }] : []),
    ...(featureOn('intervalCapture') ? [{ label: intervalCapture.running ? `עצירת צילום במרווחים (${intervalCapture.taken})` : 'התחלת צילום במרווחים', click: () => toggleIntervalCapture() }] : []),
    { type: 'separator' },
    { label: 'יציאה', click: () => { appJournal.reason('יציאה מהסמל ליד השעון'); app.quit(); } }
  ]));
}

// A second copy would run crash recovery on the first copy's live recording and delete its segments.
// QA and live-reload dev runs restart the process back-to-back, so they skip the lock.
const singleInstance = process.env.SCREEN_STUDIO_QA === '1' || Boolean(process.env.SCREEN_STUDIO_DEV_URL) || app.requestSingleInstanceLock();
// How the program starts and ends (see app-journal.cjs). Only the copy that holds the lock writes it.
const appJournal = new AppJournal({ directory: app.getPath('userData'), version: app.getVersion() });
// Started with --quit: a request to the copy already running to close in an orderly way (before installing a new
// version by hand). With nothing running there is nothing to close, and this copy leaves at once.
const quitRequest = process.argv.includes('--quit');
if (quitRequest && singleInstance && process.env.SCREEN_STUDIO_QA !== '1') app.exit(0);
if (singleInstance) {
  appJournal.begin({ hidden: process.argv.includes('--hidden') });
  setInterval(() => appJournal.beat(), 5 * 60 * 1000).unref();
  // These two only write down what happened; what the program does next is unchanged.
  process.on('uncaughtExceptionMonitor', (error) => appJournal.write(`שגיאה לא מטופלת: ${error?.message || error}`));
  process.on('unhandledRejection', (reason) => appJournal.write(`הבטחה שנדחתה בלי טיפול: ${reason?.message || reason}`));
  app.on('render-process-gone', (_event, contents, details) => appJournal.write(`חלון קרס: ${path.basename(String(contents?.getURL?.() || '').split('?')[0]) || 'לא ידוע'}, סיבה ${details?.reason}, קוד ${details?.exitCode}`));
  app.on('child-process-gone', (_event, details) => { if (details?.reason !== 'clean-exit') appJournal.write(`תהליך עזר נסגר: ${details?.type}, סיבה ${details?.reason}, קוד ${details?.exitCode}`); });
}
if (!singleInstance) app.quit();
else app.on('second-instance', (_event, argv = []) => {
  if (argv.includes('--quit')) { appJournal.reason('סגירה מסודרת לקראת התקנה'); app.quit(); return; }
  showMainWindow();
  mainWindow?.focus();
});

app.whenReady().then(async () => {
  if (!singleInstance) return;
  // Thumbnail addresses -> the cached files (nothing outside the thumbnail folder can be reached through it).
  protocol.handle(THUMBNAIL_SCHEME, (request) => {
    const file = thumbnailFile(request.url);
    return file ? net.fetch(pathToFileURL(file).href) : new Response('', { status: 404 });
  });
  // The desktop helper (fast screen copy and window list) starts compiling at once, in the background.
  if (process.env.SCREEN_STUDIO_QA !== '1') windowList.start().then(() => applyLaptopCaptureKey()).catch(() => {});
  await ensureOutputDirectory();
  await recoverInterruptedRecordings();
  await loadQuickbarPreferences();
  await loadFeatures();
  if (featureOn('textIndex')) textIndexer.start(20_000);
  syncAutoClean();
  syncRecordSchedule();
  await loadChosenIcon();
  await applyFirstRunDefaults();
  registerIpc();
  // Deny every permission except the three the app uses, and only for its own pages.
  const allowedPermissions = new Set(['media', 'display-capture', 'fullscreen']);
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => callback(allowedPermissions.has(permission) && isAppUrl(details.requestingUrl)));
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) => allowedPermissions.has(permission) && (String(requestingOrigin).startsWith('file://') || isAppUrl(requestingOrigin)));
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      if (!pendingCapture) return callback({});
      let sources = sourceCache.native.length && Date.now() - sourceCache.at < 30_000 ? sourceCache.native : null;
      if (!sources) {
        sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
        sourceCache = { ...sourceCache, at: Date.now(), native: sources };
      }
      const source = sources.find((item) => item.id === pendingCapture.sourceId);
      if (!source) return callback({});
      const audio = pendingCapture.includeSystemAudio ? 'loopback' : undefined;
      pendingCapture = null;
      callback({ video: source, audio });
    } catch {
      pendingCapture = null;
      callback({});
    }
  }, { useSystemPicker: false });
  createWindow();
  updater = new Updater({ app, notify, onState: (state) => { buildTrayMenu(); mainWindow?.webContents.send('update:state', { ...state, current: app.getVersion() }); } });
  createTray();
  updater.onInstall = () => appJournal.reason('התקנת עדכון');
  updater.start();
  // Pause / stop from the floating bar act on the recording without bringing the studio forward.
  recordingControls = new RecordingControls({
    onAction: (action) => (action === 'liveDraw' ? toggleLiveDraw().catch(() => {}) : mainWindow?.webContents.send('shortcut', action, { source: 'recording-controls' })),
    hidden: process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1'
  });
  // The studio page loads first, so it is always the app's first window (automation and tools rely on that);
  // the floating bar follows a moment later.
  await new Promise((resolve) => { mainWindow.webContents.once('did-finish-load', resolve); setTimeout(resolve, 5000).unref?.(); });
  await createQuickbarWindow();
  // Prepare the capture card's window in the background, so the first capture after start shows its card at once.
  if (quickbarPreferences.capturePreview) setTimeout(() => createQuickbarWindow({ forCapture: true }).catch(() => {}), 2500).unref?.();
  regionCapture = new RegionCapture({
    lastRegionPath: path.join(app.getPath('userData'), 'last-region.json'),
    savedRegionsPath: path.join(app.getPath('userData'), 'saved-regions.json'),
    // QA runs never read the real desktop's windows; the picker still works by dragging.
    windowList: process.env.SCREEN_STUDIO_QA === '1' ? null : windowList,
    hidden: process.env.SCREEN_STUDIO_QA === '1' || process.env.SCREEN_STUDIO_HEADLESS === '1'
  });
  setTimeout(() => regionCapture.prepare(), 1500).unref?.();
  screen.on('display-metrics-changed', () => { positionQuickbar(); regionCapture?.reset(); });
  screen.on('display-removed', () => { positionQuickbar(); regionCapture?.reset(); });
  screen.on('display-added', () => regionCapture?.reset());
  const devParentPid = Number(process.env.SCREEN_STUDIO_DEV_PARENT_PID);
  if (devParentPid > 0) setInterval(() => {
    try { process.kill(devParentPid, 0); } catch { app.quit(); }
  }, 1500).unref();
  registerShortcuts();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', () => { isQuitting = true; });

app.on('window-all-closed', () => { appJournal.reason('כל החלונות נסגרו'); if (process.platform !== 'darwin') app.quit(); });
app.on('will-quit', () => {
  if (singleInstance) appJournal.end();
  clearInterval(quickbarCursorTimer);
  clearInterval(quickbarDragTimer);
  if (qaProcess?.pid) {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(qaProcess.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else qaProcess.kill('SIGTERM');
    qaProcess = null;
  }
  globalShortcut.unregisterAll();
  windowList.stop();
  updater?.stop();
  privateShareServer.stop();
  tray?.destroy();
});
