const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { closeStudio, launchStudio } = require('../helpers/electron-app.cjs');
const { pngDimensions } = require('../helpers/media.cjs');

// Smart erase on the frozen screen: the tool is on the marks toolbar and on its own key (E). What to erase is marked by a
// box, by a brush, or by a click on an item; the place is filled from the background around it, in a way that can be
// changed afterwards, and it can be moved like any mark. The saved picture has it erased.
test.describe.serial('smart erase on the frozen screen', () => {
  let app;
  let outputDir;
  let runtimeErrors;

  test.beforeAll(async () => {
    ({ app, outputDir, runtimeErrors } = await launchStudio('smart-erase-frozen'));
    await expect.poll(() => app.windows().some((candidate) => candidate.url().includes('quickbar.html')), { timeout: 15_000 }).toBe(true);
    await app.windows().find((candidate) => candidate.url().includes('quickbar.html')).evaluate(() => window.quickbarApi.setPreferences({ regionMarkup: true }));
  });
  test.afterAll(async () => closeStudio(app));

  const overlays = () => app.windows().filter((candidate) => candidate.url().includes('region-overlay.html'));
  const drag = (overlay, from, to) => overlay.evaluate(([a, b]) => {
    const fire = (type, point) => window.dispatchEvent(new PointerEvent(type, { clientX: point.x, clientY: point.y, button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, pointerId: 1 }));
    fire('pointerdown', a);
    fire('pointermove', { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    fire('pointermove', b);
    fire('pointerup', b);
  }, [from, to]);

  test('the erase tool: its key, a box, and a saved picture with the place erased', async () => {
    const before = new Set(await fs.readdir(outputDir));
    const since = Date.now();
    await app.windows().find((candidate) => candidate.url().includes('quickbar.html')).evaluate(() => window.quickbarApi.runAction('region'));
    await expect.poll(() => overlays().length, { timeout: 15_000 }).toBeGreaterThan(0);
    let overlay = null;
    for (const candidate of overlays()) {
      if (await candidate.waitForFunction((after) => Number(document.documentElement.dataset.regionReady || 0) > after, since, { timeout: 15_000 }).then(() => true).catch(() => false)) { overlay = candidate; break; }
    }
    expect(overlay).toBeTruthy();
    const scale = await overlay.evaluate(() => window.devicePixelRatio);
    await drag(overlay, { x: 40, y: 50 }, { x: 340, y: 250 });
    await expect(overlay.locator('#toolbar')).toBeVisible();
    await expect(overlay.locator('button[data-tool="erase"]')).toHaveCount(1);
    await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'e', bubbles: true })));
    await expect(overlay.locator('button[data-tool="erase"]')).toHaveAttribute('aria-pressed', 'true');
    await drag(overlay, { x: 90, y: 90 }, { x: 220, y: 160 });
    await expect(overlay.locator('[data-command="undo"]')).toBeEnabled();
    await expect.poll(() => overlay.evaluate(() => document.documentElement.dataset.lastErase || ''), { timeout: 10_000 }).toMatch(/^(solid|lines|smooth)$/);
    await overlay.locator('[data-after="save"]').click();
    let saved = null;
    await expect.poll(async () => { saved = (await fs.readdir(outputDir)).find((name) => name.endsWith('.png') && !before.has(name)); return Boolean(saved); }, { timeout: 20_000 }).toBe(true);
    const size = await pngDimensions(path.join(outputDir, saved));
    expect(size.width).toBe(Math.round(300 * scale));
    expect(size.height).toBe(Math.round(200 * scale));
    expect(runtimeErrors).toEqual([]);
  });

  // ---- The three ways to mark what should go ----
  let overlay = null;
  const data = (name) => overlay.evaluate((key) => document.documentElement.dataset[key] || '', name);
  const frames = () => overlay.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const pressKey = async (init) => { await overlay.evaluate((value) => window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...value })), init); await frames(); };
  const undo = () => pressKey({ code: 'KeyZ', key: 'z', ctrlKey: true });
  const clickOn = async (selector) => { await overlay.locator(selector).evaluate((button) => button.click()); await frames(); };
  const pointer = async (points, extra = {}) => {
    await overlay.evaluate(([list, more]) => {
      const fire = (type, [x, y], buttons) => window.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true, pointerId: 1, ...more }));
      fire('pointermove', list[0], 0);
      fire('pointerdown', list[0], 1);
      for (const point of list.slice(1)) fire('pointermove', point, 1);
      fire('pointerup', list[list.length - 1], 0);
      // Away from what was just done, to an empty corner: what a next click would erase is not outlined over it.
      fire('pointermove', [730, 512], 0);
    }, [points, extra]);
    await frames();
  };
  const rest = (x, y) => overlay.evaluate(([a, b]) => window.dispatchEvent(new PointerEvent('pointermove', { clientX: a, clientY: b, button: -1, buttons: 0, bubbles: true, pointerId: 1 })), [x, y]);
  // The colour seen at a point: the marks over the frozen picture.
  const seen = (points) => overlay.evaluate((list) => list.map(([x, y]) => {
    const frozen = document.querySelector('#frozen');
    const marks = document.querySelector('#marks');
    const read = (canvas, density) => [...canvas.getContext('2d').getImageData(Math.round(x * density), Math.round(y * density), 1, 1).data];
    const under = read(frozen, frozen.width / window.innerWidth);
    const over = read(marks, marks.width / window.innerWidth);
    const share = over[3] / 255;
    return under.slice(0, 3).map((value, index) => Math.round(over[index] * share + value * (1 - share)));
  }), points);
  const near = (a, b, tolerance = 4) => a.every((value, index) => Math.abs(value - b[index]) <= tolerance);
  const PAPER = [250, 250, 252];
  const INK = [20, 22, 26];
  const BLUE = [37, 99, 235];
  const GREY = [150, 156, 164];
  // A page of its own on the frozen picture, in screen points: three words, a button with a label, and a word on a line.
  const paintPage = () => overlay.evaluate(([paper, ink, blue, grey]) => {
    const frozen = document.querySelector('#frozen');
    const context = frozen.getContext('2d');
    const density = frozen.width / window.innerWidth;
    const colour = (value) => `rgb(${value.join(',')})`;
    const fill = (value, x, y, width, height) => { context.fillStyle = colour(value); context.fillRect(Math.round(x * density), Math.round(y * density), Math.round(width * density), Math.round(height * density)); };
    const word = (value, x, y, letters) => { for (let letter = 0; letter < letters; letter += 1) fill(value, x + letter * 8, y, 6, 14); };
    fill(paper, 80, 80, 680, 460);
    word(ink, 140, 140, 5); // 140–178
    word(ink, 190, 140, 6); // 190–236
    word(ink, 300, 140, 4); // 300–330
    fill(blue, 140, 200, 140, 40);
    word([255, 255, 255], 188, 213, 5); // 188–226
    fill(grey, 100, 320, 600, 4);
    word(ink, 400, 315, 5); // 400–438, across the line
    for (let x = 0; x < 40; x += 1) for (let y = 0; y < 40; y += 1) fill([(x * 37 + y * 11) % 256, (x * 13 + y * 53) % 256, (x * 71 + y * 29) % 256], 560 + x * 2, 140 + y * 2, 2, 2);
  }, [PAPER, INK, BLUE, GREY]);
  const openPage = async () => {
    const stamps = await Promise.all(overlays().map((candidate) => candidate.evaluate(() => Number(document.documentElement.dataset.regionReady || 0))));
    const since = Math.max(0, ...stamps);
    await app.windows().find((candidate) => candidate.url().includes('quickbar.html')).evaluate(() => window.quickbarApi.runAction('region'));
    overlay = null;
    await expect.poll(() => overlays().length, { timeout: 15_000 }).toBeGreaterThan(0);
    for (const candidate of overlays()) {
      if (await candidate.waitForFunction((after) => Number(document.documentElement.dataset.regionReady || 0) > after, since, { timeout: 15_000 }).then(() => true).catch(() => false)) { overlay = candidate; break; }
    }
    expect(overlay).toBeTruthy();
    // A test run leaves this window unshown; shown, it draws at the usual pace (and can be photographed).
    await app.evaluate(({ BrowserWindow }) => { for (const win of BrowserWindow.getAllWindows()) if (win.webContents.getURL().includes('region-overlay.html')) win.showInactive(); });
    await pointer([[100, 100], [400, 300], [740, 520]]);
    await expect(overlay.locator('#toolbar')).toBeVisible();
    await paintPage();
  };
  // Escape first lets go of a list or of a mark, and then ends the capture.
  const closePage = async () => {
    const closed = () => overlay.evaluate(() => Number(document.documentElement.dataset.regionReleased || 0) > Number(document.documentElement.dataset.regionReady));
    for (let i = 0; i < 5 && !(await closed()); i += 1) { await pressKey({ key: 'Escape', code: 'Escape' }); await overlay.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100))); }
    await expect.poll(closed).toBe(true);
  };
  const note = () => overlay.evaluate(() => document.querySelector('#note').textContent); // (the last one shown)
  const shot = async (name) => { if (process.env.COMPARE_SHOTS) await overlay.screenshot({ path: path.join(process.env.COMPARE_SHOTS, `${name}.png`) }); };

  test('the key goes over the three ways to mark; their bar shows only with the tool, and the choice is kept', async () => {
    await openPage();
    await expect(overlay.locator('.erase-style')).toBeHidden();
    await pressKey({ code: 'KeyE', key: 'e' });
    await expect(overlay.locator('.erase-style')).toBeVisible();
    expect(await data('eraseMode')).toBe('rect');
    await expect(overlay.locator('button[data-erase-mode="rect"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(overlay.locator('.erase-sizes')).toBeHidden();
    await pressKey({ code: 'KeyE', key: 'e' });
    expect(await data('eraseMode')).toBe('brush');
    expect(await note()).toContain('מברשת');
    await expect(overlay.locator('.erase-sizes')).toBeVisible();
    // Held down, the key does not run over them.
    await pressKey({ code: 'KeyE', key: 'e', repeat: true });
    expect(await data('eraseMode')).toBe('brush');
    await pressKey({ code: 'KeyE', key: 'e' });
    expect(await data('eraseMode')).toBe('tap');
    expect(await note()).toContain('פריט');
    await clickOn('[data-tool="rect"]');
    await expect(overlay.locator('.erase-style')).toBeHidden();
    await closePage();
    // The next capture starts with the same way.
    await openPage();
    await pressKey({ code: 'KeyE', key: 'e' });
    expect(await data('eraseMode')).toBe('tap');
    await clickOn('button[data-erase-mode="brush"]');
    expect(await data('eraseMode')).toBe('brush');
    expect(runtimeErrors).toEqual([]);
  });

  test('the brush: what it passes over goes, and nothing else; a single press is a dot', async () => {
    await clickOn('button[data-erase-size="medium"]');
    expect(await seen([[143, 147], [193, 147]])).toEqual([INK, INK]);
    await pointer([[134, 147], [150, 148], [170, 146], [183, 147]]);
    const [first, second, beside] = await seen([[143, 147], [201, 147], [160, 170]]);
    expect(near(first, PAPER), `erased: ${first}`).toBe(true);
    expect(near(second, INK), `the next word stays: ${second}`).toBe(true);
    expect(near(beside, PAPER)).toBe(true);
    expect(await data('activeShape')).toBe('erase');
    expect(await data('activeHandles')).toBe('false');
    // The place is the stroke with half the brush around it.
    expect(await data('activeBounds')).toBe('123,135,71,24');
    expect(await data('lastErase')).toBe('solid');
    // A dot on the third word.
    await pointer([[303, 147]]);
    const [dot, rest4] = await seen([[303, 147], [327, 147]]);
    expect(near(dot, PAPER), `the dot: ${dot}`).toBe(true);
    expect(near(rest4, INK), `the rest of the word: ${rest4}`).toBe(true);
    // A press on the place already erased chooses it instead.
    await pointer([[150, 147]]);
    expect(await data('activeBounds')).toBe('123,135,71,24');
    expect(await data('activeHandles')).toBe('true');
    await shot('erase-brush');
    await undo();
    await undo();
    expect(near((await seen([[143, 147]]))[0], INK)).toBe(true);
  });

  test('a click on an item: first its outline, then it goes; clicking again takes what is under it', async () => {
    await clickOn('button[data-erase-mode="tap"]');
    await rest(194, 147);
    await expect.poll(() => data('eraseAim')).not.toBe('');
    const aim = (await data('eraseAim')).split(',').map(Number);
    expect(aim[0]).toBeGreaterThan(184);
    expect(aim[0] + aim[2]).toBeLessThan(242);
    expect(aim[2]).toBeGreaterThan(44);
    await shot('erase-aim');
    // Nothing is outlined over an empty place.
    await rest(500, 450);
    await expect.poll(() => data('eraseAim')).toBe('');
    await rest(194, 147);
    await expect.poll(() => data('eraseAim')).not.toBe('');

    // Only the word that was clicked.
    await pointer([[194, 147]]);
    const [gone, before, after] = await seen([[194, 147], [143, 147], [303, 147]]);
    expect(near(gone, PAPER), `the word: ${gone}`).toBe(true);
    expect(near(before, INK)).toBe(true);
    expect(near(after, INK)).toBe(true);
    // A small slip of the hand is still a click on the word, and not a tiny box.
    await undo();
    await pointer([[194, 147], [197, 150], [200, 152]]);
    expect(near((await seen([[226, 147]]))[0], PAPER), 'the far letter of the word too').toBe(true);
    // With Shift, the whole line of words that are close to each other.
    await undo();
    await pointer([[194, 147]], { shiftKey: true });
    const [one, two, far] = await seen([[143, 147], [194, 147], [303, 147]]);
    expect(near(one, PAPER) && near(two, PAPER), `both words: ${one} ${two}`).toBe(true);
    expect(near(far, INK), 'a word far along the line stays').toBe(true);

    // The label of a button, and the same click again: the button itself, with the label already gone from it.
    await pointer([[191, 220]]);
    const [label, button] = await seen([[191, 220], [150, 206]]);
    expect(near(label, BLUE), `where the label was: ${label}`).toBe(true);
    expect(near(button, BLUE)).toBe(true);
    // (Not the second half of a double click: that one is left out.)
    await overlay.evaluate(() => {
      const fire = (type, buttons) => window.dispatchEvent(new PointerEvent(type, { clientX: 225, clientY: 220, button: 0, buttons, bubbles: true, pointerId: 1 }));
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', ctrlKey: true, bubbles: true }));
      for (let click = 0; click < 2; click += 1) { fire('pointerdown', 1); fire('pointerup', 0); }
    });
    await frames();
    expect(near((await seen([[150, 206]]))[0], BLUE), 'a double click takes the label only').toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await pointer([[191, 220]]);
    const [place, side] = await seen([[191, 220], [150, 206]]);
    expect(near(place, PAPER), `where the button was: ${place}`).toBe(true);
    expect(near(side, PAPER)).toBe(true);

    // Nothing there any more: the erased place itself is chosen; on a really empty place a note says so.
    await new Promise((resolve) => setTimeout(resolve, 400));
    await pointer([[191, 220]]);
    expect(await data('activeShape')).toBe('erase');
    expect(await data('activeHandles')).toBe('true');
    await pointer([[500, 450]]);
    expect(await data('activeShape')).toBe('');
    expect(await note()).toContain('לא נמצא כאן פריט');
    // A drag with the same way on is a box.
    await pointer([[290, 130], [310, 150], [340, 165]]);
    expect(await data('activeBounds')).toBe('290,130,50,35');
    expect(near((await seen([[303, 147]]))[0], PAPER)).toBe(true);
    expect(runtimeErrors).toEqual([]);
  });

  test('the way to fill: chosen from a list, for the place just erased and for the next ones', async () => {
    await clickOn('button[data-erase-mode="rect"]');
    await pointer([[390, 305], [420, 320], [450, 335]]);
    const line = () => seen([[420, 322], [420, 312]]);
    // Automatic: the line goes on through the place.
    const [auto, above] = await line();
    expect(near(auto, GREY, 12), `the line goes on: ${auto}`).toBe(true);
    expect(near(above, PAPER, 6)).toBe(true);
    await expect(overlay.locator('#erase-method-button')).toContainText('אוטומטי');
    await clickOn('#erase-method-button');
    await expect(overlay.locator('#erase-method-menu')).toBeVisible();
    await expect(overlay.locator('#erase-method-menu button')).toHaveCount(5);
    // Without the model on this computer there is no artificial intelligence here, and the list says what to do.
    await expect(overlay.locator('button[data-erase-method="ai"]')).toBeDisabled();
    await expect(overlay.locator('button[data-erase-method="ai"]')).toHaveAttribute('title', /בעורך/);
    await shot('erase-methods');
    // Escape closes the list and nothing else.
    await pressKey({ key: 'Escape', code: 'Escape' });
    await expect(overlay.locator('#erase-method-menu')).toBeHidden();
    expect(await data('activeShape')).toBe('erase');
    await clickOn('#erase-method-button');
    await clickOn('button[data-erase-method="solid"]');
    await expect(overlay.locator('#erase-method-menu')).toBeHidden();
    await expect(overlay.locator('#erase-method-button')).toContainText('צבע הרקע');
    expect(await data('eraseMethod')).toBe('solid');
    const [plain] = await line();
    expect(near(plain, PAPER, 6), `filled with the background: ${plain}`).toBe(true);
    // One step back: the line again.
    await undo();
    expect(near((await line())[0], GREY, 12)).toBe(true);
    // The next place is filled the chosen way too.
    await undo();
    await pointer([[390, 305], [420, 320], [450, 335]]);
    expect(near((await line())[0], PAPER, 6)).toBe(true);
    expect(await data('lastErase')).toBe('solid');
    await clickOn('#erase-method-button');
    await clickOn('button[data-erase-method="auto"]');
    await undo();
    await undo();
  });

  test('an erased place is moved like a mark: what was there comes back, and the new place goes', async () => {
    await undo(); // the box on the third word
    await pointer([[290, 130], [310, 150], [340, 165]]);
    expect(near((await seen([[303, 147]]))[0], PAPER)).toBe(true);
    await clickOn('[data-tool="move"]');
    await expect(overlay.locator('.erase-style')).toBeVisible();
    expect(await data('activeHandles')).toBe('true');
    await pointer([[315, 148], [400, 230], [429, 323]]);
    expect(await data('activeBounds')).toBe('404,305,50,35');
    const [back, word] = await seen([[303, 147], [420, 317]]);
    expect(near(back, INK), `the old word is back: ${back}`).toBe(true);
    expect(near(word, PAPER, 6), `the new place: ${word}`).toBe(true);
    // Stretched by a handle: more of it goes.
    await pointer([[404, 322], [390, 322], [380, 322]]);
    expect(await data('activeBounds')).toBe('380,305,74,35');
    expect(near((await seen([[402, 317]]))[0], PAPER, 6)).toBe(true);
    await pressKey({ key: 'Delete', code: 'Delete' });
    expect(near((await seen([[420, 317]]))[0], INK)).toBe(true);
    expect(runtimeErrors).toEqual([]);
    await closePage();
  });

  test('blur over an erased place hides the erased picture and not the original; both are in the saved picture', async () => {
    await openPage();
    await clickOn('[data-tool="erase"]');
    await clickOn('button[data-erase-mode="tap"]');
    await pointer([[194, 147]]);
    await clickOn('[data-tool="blur"]');
    await pointer([[184, 130], [220, 150], [250, 166]]);
    const [blurred] = await seen([[212, 147]]);
    expect(near(blurred, PAPER, 6), `blur over the erased word: ${blurred}`).toBe(true);
    await clickOn('[data-tool="erase"]');
    await clickOn('button[data-erase-mode="brush"]');
    await pointer([[134, 147], [150, 148], [170, 146], [183, 147]]);
    const before = new Set(await fs.readdir(outputDir));
    await overlay.locator('[data-after="save"]').evaluate((button) => button.click());
    let saved = null;
    await expect.poll(async () => { saved = (await fs.readdir(outputDir)).find((name) => name.endsWith('.png') && !before.has(name)); return Boolean(saved); }, { timeout: 20_000 }).toBe(true);
    const file = path.join(outputDir, saved);
    await expect.poll(async () => (await fs.stat(file)).size).toBeGreaterThan(100);
    // The saved picture starts at (100, 100): the first two words are gone from it, the third is there, and none of the
    // guides of the screen.
    const colours = await app.evaluate(({ nativeImage }, [name, points]) => {
      const image = nativeImage.createFromPath(name);
      const { width } = image.getSize();
      const bitmap = image.toBitmap();
      const density = width / 640;
      return points.map(([x, y]) => { const at = (Math.round((y - 100) * density) * width + Math.round((x - 100) * density)) * 4; return [bitmap[at + 2], bitmap[at + 1], bitmap[at]]; });
    }, [file, [[143, 147], [194, 147], [303, 147], [212, 147], [123, 147], [160, 135]]]);
    expect(near(colours[0], PAPER), `the brushed word: ${colours[0]}`).toBe(true);
    expect(near(colours[1], PAPER, 6), `the clicked word: ${colours[1]}`).toBe(true);
    expect(near(colours[2], INK), `the third word: ${colours[2]}`).toBe(true);
    expect(near(colours[3], PAPER, 6), `the blur: ${colours[3]}`).toBe(true);
    expect(near(colours[4], PAPER) && near(colours[5], PAPER), `no guides: ${colours[4]} ${colours[5]}`).toBe(true);
    expect(runtimeErrors).toEqual([]);
  });
});
