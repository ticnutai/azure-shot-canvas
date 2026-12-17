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
  test('with a drawing tool: a drag draws even from the line of an item, a short press chooses it, a long one picks it up', async () => {
    const objects = () => page.evaluate(() => window.aurumEditor.objects());
    const ellipseNow = async () => (await objects()).find((item) => item.toolType === 'ellipse');
    const client = (x, y) => page.evaluate(([a, b]) => window.aurumEditor.sceneToClient(a, b), [x, y]);
    const outcome = () => page.evaluate(() => document.documentElement.dataset.editorPress);
    const tool = (name) => page.locator(`[data-editor-tool="${name}"]`).evaluate((button) => button.click());
    // Sent in one go: between two steps of the check itself more time may pass than a long press takes.
    const pressed = (points) => page.evaluate((list) => {
      const canvas = document.querySelector('#editor-canvas-wrap .upper-canvas');
      const fire = (target, type, { x, y }, buttons) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons }));
      fire(canvas, 'mousemove', list[0], 0);
      fire(canvas, 'mousedown', list[0], 1);
      for (const point of list.slice(1)) fire(document, 'mousemove', point, 1);
      fire(document, 'mouseup', list[list.length - 1], 0);
    }, points);
    const dragged = (from, to) => pressed([from, { x: from.x + (to.x - from.x) * 0.3, y: from.y + (to.y - from.y) * 0.3 }, { x: from.x + (to.x - from.x) * 0.7, y: from.y + (to.y - from.y) * 0.7 }, to]);
    const tapped = (point) => pressed([point]);
    const bar = page.locator('#editor-float-bar');
    await page.keyboard.press('Escape');
    await tool('arrow');
    const before = await objects();
    const ellipse = await ellipseNow();
    const edge = await client(ellipse.left + ellipse.strokeWidth / 2, ellipse.top + ellipse.ry + ellipse.strokeWidth / 2);

    // A drag that starts right on the circle's line: a new arrow from that very point, and the circle stays.
    await dragged(edge, { x: edge.x - 60, y: edge.y - 10 });
    expect(await outcome()).toBe('drawn');
    await expect.poll(async () => (await objects()).length).toBe(before.length + 1);
    expect((await ellipseNow()).left).toBe(ellipse.left);
    await expect(bar).toBeHidden();
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await objects()).length).toBe(before.length);

    // A short press on the line: the circle is chosen, with its handles and the bar, and the tool stays the arrow.
    await tapped(edge);
    expect(await outcome()).toBe('chosen');
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('data-kind', 'ellipse');
    expect(await page.evaluate(() => window.aurumEditor.stats().tool)).toBe('arrow');
    expect((await objects()).length).toBe(before.length);

    // Its side handle stretches it, still with the arrow tool.
    const size = (item) => [item.width * item.scaleX, item.height * item.scaleY];
    const chosen = await ellipseNow();
    const side = await client(chosen.left + chosen.width * chosen.scaleX + chosen.strokeWidth, chosen.top + (chosen.height * chosen.scaleY + chosen.strokeWidth) / 2);
    await page.mouse.move(side.x, side.y);
    await expect.poll(() => page.evaluate(() => document.querySelector('.upper-canvas').style.cursor)).toMatch(/resize/);
    await dragged(side, { x: side.x + 40, y: side.y });
    expect(await outcome()).toBe('handle');
    expect(size(await ellipseNow())[0]).toBeGreaterThan(size(chosen)[0] + 10);
    expect((await objects()).length).toBe(before.length);

    // A long press: the circle is in the hand and follows it.
    const wide = await ellipseNow();
    // On its line but away from its handles (they are in the middle of each side and in the corners of its box).
    const around = (item, degrees) => {
      const [rx, ry] = size(item).map((value) => value / 2);
      const half = item.strokeWidth / 2;
      return [item.left + half + rx * (1 + Math.cos((degrees * Math.PI) / 180)), item.top + half + ry * (1 + Math.sin((degrees * Math.PI) / 180))];
    };
    const line = await client(...around(wide, 152));
    await page.mouse.move(line.x, line.y);
    await page.mouse.down();
    await expect.poll(outcome).toBe('held');
    expect(await page.evaluate(() => document.querySelector('.upper-canvas').style.cursor)).toBe('grabbing');
    if (process.env.MARKS_DUMP_DIR) await page.screenshot({ path: path.join(process.env.MARKS_DUMP_DIR, 'held.png') });
    await page.mouse.move(line.x + 25, line.y + 12, { steps: 4 });
    await page.mouse.move(line.x + 50, line.y + 24, { steps: 4 });
    await page.mouse.up();
    const moved = await ellipseNow();
    expect(moved.left).toBeGreaterThan(wide.left + 20);
    expect(moved.top).toBeGreaterThan(wide.top + 8);
    expect((await objects()).length).toBe(before.length);

    // A press a little outside the line is not on the item, and inside an empty box a new box is drawn.
    const outside = await client(moved.left, moved.top + (moved.height * moved.scaleY + moved.strokeWidth) / 2);
    await tapped({ x: outside.x - 9, y: outside.y });
    expect(await outcome()).toBe('free');
    await tool('rect');
    const rect = (await objects()).find((item) => item.toolType === 'rect');
    await dragged(await client(rect.left + rect.width * 0.3, rect.top + rect.height * 0.3), await client(rect.left + rect.width * 0.7, rect.top + rect.height * 0.7));
    await expect.poll(async () => (await objects()).length).toBe(before.length + 1);

    // A number sits right on the line of a box; a short press on a number chooses it and does not add another.
    await tool('counter');
    const counters = async () => (await objects()).filter((item) => item.toolType === 'counter');
    const numbered = (await counters()).length;
    const corner = await client(rect.left + rect.strokeWidth / 2, rect.top + rect.height * 0.5);
    await tapped(corner);
    expect(await outcome()).toBe('placed');
    await expect.poll(async () => (await counters()).length).toBe(numbered + 1);
    await tapped(corner);
    expect(await outcome()).toBe('chosen');
    await expect(bar).toHaveAttribute('data-kind', 'counter');
    expect((await counters()).length).toBe(numbered + 1);

    // The pen does the same: a short press on a line chooses and leaves no dot, a drag from the line draws.
    await tool('pen');
    const count = (await objects()).length;
    const top = await client(rect.left + rect.width * 0.27, rect.top + rect.strokeWidth / 2);
    await tapped(top);
    expect(await outcome()).toBe('chosen');
    await expect(bar).toHaveAttribute('data-kind', 'rect');
    expect((await objects()).length).toBe(count);
    await dragged(top, { x: top.x + 50, y: top.y - 40 });
    await expect.poll(async () => (await objects()).length).toBe(count + 1);
    const stroke = (await objects()).pop();
    expect(stroke.type.toLowerCase()).toBe('path');
    expect(Math.abs(stroke.height * stroke.scaleY)).toBeGreaterThan(10);

    // Text: while typing, a press inside the text moves the typing place and adds no other text; a press on it later
    // chooses it, and one more goes back to typing in it.
    await tool('text');
    const texts = async () => (await objects()).filter((item) => item.toolType === 'text').length;
    const had = await texts();
    const free = await client(rect.left + rect.width + 90, rect.top + 20);
    await tapped(free);
    await expect.poll(texts).toBe(had + 1);
    expect(await page.evaluate(() => window.aurumEditor.isEditingText())).toBe(true);
    const written = (await objects()).filter((item) => item.toolType === 'text').pop();
    // The text starts where it was pressed and runs to the left of it.
    expect(written.originX).toBe('center');
    const right = await client(written.left + written.width / 2, written.top);
    expect(Math.abs(right.x - free.x)).toBeLessThan(3);
    await tapped({ x: right.x - 22, y: right.y });
    expect(await texts()).toBe(had + 1);
    expect(await page.evaluate(() => window.aurumEditor.isEditingText())).toBe(true);
    // While that one is still being typed, a press on the earlier text chooses it: no third text is put on it.
    const first = (await objects()).find((item) => item.toolType === 'text');
    const onFirst = await client(first.originX === 'left' ? first.left + first.width - 12 : first.left + first.width / 2 - 12, first.originY === 'top' ? first.top + first.height / 2 : first.top);
    await tapped(onFirst);
    expect(await outcome()).toBe('chosen');
    expect(await texts()).toBe(had + 1);
    expect(await page.evaluate(() => window.aurumEditor.isEditingText())).toBe(false);
    // And an arrow can be pulled out of a label that is still being typed.
    await tapped({ x: right.x - 22, y: right.y });
    await tapped({ x: right.x - 22, y: right.y });
    expect(await page.evaluate(() => window.aurumEditor.isEditingText())).toBe(true);
    await tool('arrow');
    const arrows = async () => (await objects()).filter((item) => item.toolType === 'arrow').length;
    const pulled = await arrows();
    await dragged({ x: right.x - 22, y: right.y }, { x: right.x - 22, y: right.y + 90 });
    await expect.poll(arrows).toBe(pulled + 1);
    expect(runtimeErrors).toEqual([]);
  });

  test('frozen screen: with the arrow tool chosen, a drag from a box outline draws an arrow; a hold moves the box', async () => {
    const overlay = await openFrozen();
    const data = (name) => overlay.evaluate((key) => document.documentElement.dataset[key] || '', name);
    await drag(overlay, { x: 100, y: 100 }, { x: 600, y: 400 });
    await expect(overlay.locator('#toolbar')).toBeVisible();
    await overlay.locator('[data-tool="rect"]').evaluate((button) => button.click());
    await drag(overlay, { x: 150, y: 150 }, { x: 300, y: 250 });
    await overlay.locator('[data-tool="arrow"]').evaluate((button) => button.click());
    // From the box's own line: a new arrow, attached to it.
    await drag(overlay, { x: 151, y: 200 }, { x: 181, y: 220 });
    expect(await data('activeShape')).toBe('arrow');
    expect(await data('activeBounds')).toBe('151,200,30,20');
    // The same press held for a moment: the box itself is moved.
    await overlay.evaluate(async () => {
      const fire = (type, x, y, buttons) => window.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true, pointerId: 1 }));
      fire('pointermove', 200, 150, 0);
      fire('pointerdown', 200, 150, 1);
      await new Promise((resolve) => setTimeout(resolve, 450));
      fire('pointermove', 215, 160, 1);
      fire('pointermove', 230, 170, 1);
      fire('pointerup', 230, 170, 0);
    });
    expect(await data('activeShape')).toBe('rect');
    expect(await data('activeBounds')).toBe('180,170,150,100');
    await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  });
});
