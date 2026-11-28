const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { closeStudio, launchStudio } = require('../helpers/electron-app.cjs');

// Marks drawn on the frozen screen stay editable: the capture keeps the picture without them and the marks
// themselves, and the editor opens them as its own items that can be chosen, moved and stretched.
test.describe.serial('frozen-screen marks stay editable in the editor', () => {
  let app;
  let page;
  let outputDir;
  let runtimeErrors;

  test.beforeAll(async () => {
    ({ app, page, outputDir, runtimeErrors } = await launchStudio('editable-marks'));
    await expect.poll(() => app.windows().some((candidate) => candidate.url().includes('quickbar.html')), { timeout: 15_000 }).toBe(true);
    await strip().evaluate(() => window.quickbarApi.setPreferences({ regionMarkup: true }));
  });
  test.afterAll(async () => closeStudio(app));

  const strip = () => app.windows().find((candidate) => candidate.url().includes('quickbar.html'));
  const overlayPages = () => app.windows().filter((candidate) => candidate.url().includes('region-overlay.html'));
  const openFrozen = async () => {
    const since = Date.now();
    await strip().evaluate(() => window.quickbarApi.runAction('region'));
    await expect.poll(() => overlayPages().length, { timeout: 15_000 }).toBeGreaterThan(0);
    for (const candidate of overlayPages()) {
      const ready = await candidate.waitForFunction((after) => Number(document.documentElement.dataset.regionReady || 0) > after, since, { timeout: 15_000 }).then(() => true).catch(() => false);
      if (ready) return candidate;
    }
    throw new Error('no frozen screen');
  };
  const drag = (overlay, from, to) => overlay.evaluate(([a, b]) => {
    const fire = (type, point, buttons) => window.dispatchEvent(new PointerEvent(type, { clientX: point.x, clientY: point.y, button: 0, buttons, bubbles: true, pointerId: 1 }));
    fire('pointermove', a, 0);
    fire('pointerdown', a, 1);
    fire('pointermove', { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, 1);
    fire('pointermove', b, 1);
    fire('pointerup', b, 0);
  }, [from, to]);

  test('a box, an arrow and a text drawn on the frozen screen open in the editor as items that can be moved', async () => {
    test.setTimeout(90_000);
    const before = new Set(await fs.readdir(outputDir));
    const overlay = await openFrozen();
    await drag(overlay, { x: 100, y: 100 }, { x: 600, y: 400 });
    await expect(overlay.locator('#toolbar')).toBeVisible();
    await overlay.locator('[data-tool="rect"]').evaluate((button) => button.click());
    await drag(overlay, { x: 150, y: 150 }, { x: 300, y: 250 });
    await overlay.locator('[data-tool="arrow"]').evaluate((button) => button.click());
    await drag(overlay, { x: 350, y: 300 }, { x: 500, y: 200 });
    await overlay.locator('[data-tool="blur"]').evaluate((button) => button.click());
    await drag(overlay, { x: 420, y: 320 }, { x: 560, y: 380 });
    await overlay.locator('[data-tool="line"]').evaluate((button) => button.click());
    await drag(overlay, { x: 120, y: 380 }, { x: 300, y: 380 });
    await overlay.locator('[data-tool="ellipse"]').evaluate((button) => button.click());
    await drag(overlay, { x: 120, y: 270 }, { x: 200, y: 350 });
    await overlay.locator('[data-tool="pen"]').evaluate((button) => button.click());
    await drag(overlay, { x: 320, y: 120 }, { x: 400, y: 160 });
    await overlay.locator('[data-tool="number"]').evaluate((button) => button.click());
    await drag(overlay, { x: 560, y: 130 }, { x: 560, y: 130 });
    await overlay.locator('[data-tool="text"]').evaluate((button) => button.click());
    await overlay.evaluate(() => {
      const fire = (type, x, y) => window.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, pointerId: 1 }));
      fire('pointerdown', 450, 150);
      fire('pointerup', 450, 150);
      const input = document.querySelector('#text-input');
      input.value = 'בדיקה';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await overlay.locator('[data-after="edit"]').evaluate((button) => button.click());

    // Saved with its marks kept beside it (the blur stays part of the picture).
    await expect(page.locator('html')).toHaveAttribute('data-last-editable-marks', '7', { timeout: 20_000 });
    const saved = (await fs.readdir(outputDir)).find((name) => /\.(png|jpe?g|webp)$/i.test(name) && !before.has(name));
    expect(saved).toBeTruthy();
    const project = JSON.parse(await fs.readFile(path.join(outputDir, saved.replace(/\.[^.]+$/, '.aurum.json')), 'utf8'));
    expect(project.quickMarks.map((mark) => mark.type).sort()).toEqual(['arrow', 'ellipse', 'line', 'number', 'pen', 'rect', 'text']);
    expect(project.backgroundDataUrl.startsWith('data:image/png;base64,')).toBe(true);

    // The editor opened it with seven separate items.
    await expect.poll(() => page.evaluate(() => window.aurumEditor?.isOpen() && window.aurumEditor.stats()?.objects), { timeout: 20_000 }).toBe(7);
    const types = await page.evaluate(() => window.aurumEditor.objects().map((object) => object.toolType).sort());
    expect(types).toEqual(['arrow', 'counter', 'ellipse', 'line', 'pen', 'rect', 'text']);

    // Rebuilt in place: the editor's picture looks like the saved capture (only small drawing differences).
    const savedUrl = `data:image/png;base64,${(await fs.readFile(path.join(outputDir, saved))).toString('base64')}`;
    const difference = await page.evaluate(async (other) => {
      const load = (url) => new Promise((resolve) => { const image = new Image(); image.onload = () => resolve(image); image.src = url; });
      const [mine, theirs] = await Promise.all([load(window.aurumEditor.exportDataUrl()), load(other)]);
      const pixels = (image) => { const canvas = document.createElement('canvas'); canvas.width = theirs.width; canvas.height = theirs.height; const context = canvas.getContext('2d'); context.drawImage(image, 0, 0, theirs.width, theirs.height); return context.getImageData(0, 0, theirs.width, theirs.height).data; };
      const a = pixels(mine);
      const b = pixels(theirs);
      let far = 0;
      for (let index = 0; index < a.length; index += 4) if (Math.abs(a[index] - b[index]) + Math.abs(a[index + 1] - b[index + 1]) + Math.abs(a[index + 2] - b[index + 2]) > 120) far += 1;
      return far / (a.length / 4);
    }, savedUrl);
    if (process.env.MARKS_DUMP_DIR) {
      const editorPicture = await page.evaluate(() => window.aurumEditor.exportDataUrl());
      await fs.writeFile(path.join(process.env.MARKS_DUMP_DIR, 'editor.png'), Buffer.from(editorPicture.split(',')[1], 'base64'));
      await fs.copyFile(path.join(outputDir, saved), path.join(process.env.MARKS_DUMP_DIR, `saved${path.extname(saved)}`));
    }
    test.info().annotations.push({ type: 'metric', description: `pixels far from the saved capture: ${(difference * 100).toFixed(2)}%` });
    // (the arrow head is drawn in the editor's own style, a little bigger)
    expect(difference).toBeLessThan(0.006);

    // The box is chosen by pressing on its edge and moved by dragging it.
    const rect = await page.evaluate(() => window.aurumEditor.objects().find((object) => object.toolType === 'rect'));
    await page.locator('[data-editor-tool="select"]').click();
    const edge = await page.evaluate(({ left, top, height }) => window.aurumEditor.sceneToClient(left + 2, top + height / 2), rect);
    await page.mouse.move(edge.x, edge.y);
    await page.mouse.down();
    await page.mouse.move(edge.x + 30, edge.y + 20, { steps: 6 });
    await page.mouse.move(edge.x + 60, edge.y + 40, { steps: 6 });
    await page.mouse.up();
    const moved = await page.evaluate(() => window.aurumEditor.objects().find((object) => object.toolType === 'rect'));
    expect(moved.left).toBeGreaterThan(rect.left + 20);
    expect(moved.top).toBeGreaterThan(rect.top + 10);
    expect(runtimeErrors).toEqual([]);
  });

  test('the chosen item has a bar floating next to it: colour, thickness, duplicate and delete', async () => {
    const bar = page.locator('#editor-float-bar');
    // Still chosen after the drag: the bar is right by the box.
    await expect(bar).toBeVisible();
    const box = await page.evaluate(() => {
      const object = window.aurumEditor.objects().find((item) => item.toolType === 'rect');
      const a = window.aurumEditor.sceneToClient(object.left, object.top);
      const b = window.aurumEditor.sceneToClient(object.left + object.width, object.top + object.height);
      return { left: a.x, top: a.y, right: b.x, bottom: b.y };
    });
    const barBox = await bar.boundingBox();
    const near = barBox.y + barBox.height <= box.top + 2 || barBox.y >= box.bottom - 2 || barBox.y >= box.top;
    expect(near).toBe(true);
    expect(Math.abs((barBox.x + barBox.width / 2) - (box.left + box.right) / 2)).toBeLessThan(Math.max(80, barBox.width));

    const rectOf = () => page.evaluate(() => window.aurumEditor.objects().find((item) => item.toolType === 'rect'));
    const widthBefore = (await rectOf()).strokeWidth;
    await bar.locator('[data-float-color="#2f80ed"]').click();
    expect((await rectOf()).stroke).toBe('#2f80ed');
    await expect(bar.locator('[data-float-color="#2f80ed"]')).toHaveClass(/active/);
    await bar.locator('[data-float-size="1"]').click();
    await bar.locator('[data-float-size="1"]').click();
    expect((await rectOf()).strokeWidth).toBeGreaterThan(widthBefore);
    await expect(bar.locator('[data-float-value]')).toHaveText(String(Math.round((await rectOf()).strokeWidth)));
    if (process.env.MARKS_DUMP_DIR) await page.screenshot({ path: path.join(process.env.MARKS_DUMP_DIR, 'float-bar.png') });

    await bar.locator('[data-float-action="duplicate"]').click();
    await expect.poll(() => page.evaluate(() => window.aurumEditor.stats().objects)).toBe(8);
    await bar.locator('[data-float-action="delete"]').click();
    await expect.poll(() => page.evaluate(() => window.aurumEditor.stats().objects)).toBe(7);
    await expect(bar).toBeHidden();

    // Choosing the text shows text size instead of thickness, and + makes the letters bigger.
    const text = await page.evaluate(() => window.aurumEditor.objects().find((item) => item.toolType === 'text'));
    const point = await page.evaluate(({ left, top, width, height }) => window.aurumEditor.sceneToClient(left + width / 2, top + height / 2), text);
    await page.mouse.click(point.x, point.y);
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('data-kind', 'text');
    const sizeBefore = text.fontSize;
    await bar.locator('[data-float-size="1"]').click();
    expect((await page.evaluate(() => window.aurumEditor.objects().find((item) => item.toolType === 'text'))).fontSize).toBeGreaterThan(sizeBefore);
    expect(runtimeErrors).toEqual([]);
  });
  test('with a drawing tool chosen, a press on an earlier item grabs and moves it; inside an empty box a new one is drawn', async () => {
    const objects = () => page.evaluate(() => window.aurumEditor.objects());
    await page.keyboard.press('Escape');
    await page.locator('[data-editor-tool="arrow"]').evaluate((button) => button.click());
    const before = await objects();
    const ellipse = before.find((item) => item.toolType === 'ellipse');
    const edge = await page.evaluate(({ left, top, ry }) => window.aurumEditor.sceneToClient(left + 2, top + ry), ellipse);
    await page.mouse.move(edge.x, edge.y);
    await page.mouse.down();
    await page.mouse.move(edge.x + 25, edge.y - 10, { steps: 5 });
    await page.mouse.move(edge.x + 50, edge.y - 20, { steps: 5 });
    await page.mouse.up();
    const after = await objects();
    expect(after.length).toBe(before.length);
    const moved = after.find((item) => item.toolType === 'ellipse');
    expect(moved.left).toBeGreaterThan(ellipse.left + 20);
    // The arrow tool is still the chosen one: a drag on empty picture draws a new arrow.
    expect(await page.evaluate(() => window.aurumEditor.stats().tool)).toBe('arrow');
    const rect = after.find((item) => item.toolType === 'rect');
    await page.locator('[data-editor-tool="rect"]').evaluate((button) => button.click());
    const inside = await page.evaluate(({ left, top, width, height }) => [window.aurumEditor.sceneToClient(left + width * 0.3, top + height * 0.3), window.aurumEditor.sceneToClient(left + width * 0.7, top + height * 0.7)], rect);
    await page.mouse.move(inside[0].x, inside[0].y);
    await page.mouse.down();
    await page.mouse.move(inside[1].x, inside[1].y, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await objects()).length).toBe(before.length + 1);
    expect(runtimeErrors).toEqual([]);
  });

  test('frozen screen: with the arrow tool chosen, a press on a box outline grabs and moves the box', async () => {
    const overlay = await openFrozen();
    await drag(overlay, { x: 100, y: 100 }, { x: 600, y: 400 });
    await expect(overlay.locator('#toolbar')).toBeVisible();
    await overlay.locator('[data-tool="rect"]').evaluate((button) => button.click());
    await drag(overlay, { x: 150, y: 150 }, { x: 300, y: 250 });
    await overlay.locator('[data-tool="arrow"]').evaluate((button) => button.click());
    await drag(overlay, { x: 350, y: 300 }, { x: 500, y: 200 });
    const arrowBounds = await overlay.evaluate(() => document.documentElement.dataset.activeBounds);
    // Inside the empty box a new arrow is drawn; on the box's outline the box is grabbed.
    await drag(overlay, { x: 151, y: 200 }, { x: 181, y: 220 });
    await expect.poll(() => overlay.evaluate(() => document.documentElement.dataset.activeBounds)).not.toBe(arrowBounds);
    const bounds = (await overlay.evaluate(() => document.documentElement.dataset.activeBounds)).split(',').map(Number);
    expect(bounds[0]).toBeGreaterThan(170);
    expect(bounds[2]).toBeGreaterThan(140);
    await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  });
});
