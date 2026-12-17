const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { closeStudio, launchStudio } = require('../helpers/electron-app.cjs');

// Smart erase in the editor: something on the picture goes, and the place is filled from the background around it.
//   1  a box over text on a plain background: filled with exactly that colour
//   2  a box over text that a frame line crosses: the line goes on through the place
//   3  the brush over a spot on a busy, photo-like area: no trace of the spot, filled from around it
//   4  an erase is a step that undo takes back; the user's own colour can be chosen
//   5  one tool with three ways to point: E goes from one to the next; a press on a word or a button erases just it
//   6  an erased place stays an item: chosen, filled another way, moved, stretched and deleted, each with the right picture
//   7  a place erased over another follows it; blurring does not bring back what was erased
//   8  saved and opened again, an erased place can still be changed
//   9  giving up in the middle (Escape, another tool) leaves nothing behind, and the next shapes are whole
//  10  quick steps back, a crop saved at once, leaving while a place is still being filled: nothing is lost or doubled
const WHITE = [246, 247, 249];
test.describe.serial('smart erase in the editor', () => {
  let app;
  let page;
  let outputDir;
  let runtimeErrors;
  let imagePath;

  test.beforeAll(async () => {
    ({ app, page, outputDir, runtimeErrors } = await launchStudio('smart-erase'));
    // A screen-like picture: a plain panel with a black word, a frame line with a word on it, and a busy photo-like area
    // with a magenta spot.
    const dataUrl = await page.evaluate((white) => {
      const canvas = document.createElement('canvas');
      canvas.width = 1200;
      canvas.height = 700;
      const context = canvas.getContext('2d');
      context.fillStyle = `rgb(${white.join(',')})`;
      context.fillRect(0, 0, 1200, 700);
      context.fillStyle = '#111111';
      context.font = '700 34px "Segoe UI"';
      context.direction = 'ltr';
      context.textAlign = 'left';
      context.fillText('מילה למחיקה', 120, 150);
      context.fillStyle = '#9aa0a8';
      context.fillRect(0, 320, 760, 3);
      context.fillStyle = '#111111';
      context.fillText('על הקו', 300, 334);
      const photo = context.createImageData(420, 700);
      for (let y = 0; y < 700; y += 1) for (let x = 0; x < 420; x += 1) photo.data.set([110 + Math.round(50 * Math.sin(x / 9)), 130 + Math.round(40 * Math.cos(y / 11)), 90 + ((x * 3 + y * 5) % 40), 255], (y * 420 + x) * 4);
      context.putImageData(photo, 780, 0);
      // For pressing on items: a word, and a button with its label.
      context.fillStyle = '#111111';
      context.fillText('לחיצה', 120, 570);
      context.fillStyle = '#2563eb';
      context.beginPath();
      context.roundRect(300, 530, 180, 54, 10);
      context.fill();
      context.fillStyle = '#ffffff';
      context.font = '600 24px "Segoe UI"';
      context.fillText('כפתור', 360, 566);
      context.fillStyle = '#ff00ff';
      context.beginPath();
      context.arc(990, 360, 26, 0, Math.PI * 2);
      context.fill();
      return canvas.toDataURL('image/png');
    }, WHITE);
    imagePath = path.join(outputDir, 'smart-erase-fixture.png');
    await fs.writeFile(imagePath, Buffer.from(dataUrl.split(',')[1], 'base64'));
    await page.evaluate((file) => window.aurumEditor.open(file, 'professional'), imagePath);
    await expect(page.locator('#image-editor-shell')).toHaveAttribute('data-editor-ready', 'true');
  });
  test.afterAll(async () => closeStudio(app));

  // A tool folded into its group's button is still the same button: pressed directly.
  const tool = (name) => page.evaluate((id) => document.querySelector(`[data-editor-tool="${id}"]`).click(), name);
  const client = (x, y) => page.evaluate(([a, b]) => window.aurumEditor.sceneToClient(a, b), [x, y]);
  const drag = async (points) => {
    const first = await client(...points[0]);
    await page.mouse.move(first.x, first.y);
    await page.mouse.down();
    for (const point of points.slice(1)) { const at = await client(...point); await page.mouse.move(at.x, at.y, { steps: 4 }); }
    await page.mouse.up();
  };
  // The picture as it would be saved, read at picture pixels.
  const pixels = (points) => page.evaluate(async (list) => {
    const image = new Image();
    image.src = window.aurumEditor.exportDataUrl();
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return list.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3));
  }, points);
  const near = (a, b, tolerance) => a.every((value, index) => Math.abs(value - b[index]) <= tolerance);
  const erases = () => page.evaluate(() => window.aurumEditor.objects().filter((object) => object.toolType === 'erase').length);
  const lastMethod = () => page.locator('#image-editor-shell').getAttribute('data-last-erase');
  const mode = (name) => page.locator(`#editor-erase-options [data-erase-mode="${name}"]`).click();
  const places = () => page.evaluate(() => window.aurumEditor.objects().filter((object) => object.toolType === 'erase').map(({ left, top, width, height, scaleX, scaleY, eraseSpec }) => ({ left, top, width: width * scaleX, height: height * scaleY, method: eraseSpec?.method, done: eraseSpec?.done?.method, color: eraseSpec?.color, stroke: Boolean(eraseSpec?.stroke) })));
  const press = async (x, y) => { const at = await client(x, y); await page.mouse.click(at.x, at.y); };
  // How many dark (letters) or blue (button) pixels there are in a part of the picture.
  const count = async ([left, top, right, bottom], test) => {
    const list = [];
    for (let y = top; y < bottom; y += 3) for (let x = left; x < right; x += 3) list.push([x, y]);
    return (await pixels(list)).filter(test).length;
  };
  const dark = ([r, g, b]) => r < 110 && g < 110 && b < 110;
  const blue = ([r, g, b]) => b > 180 && r < 120;
  const shot = async (name) => { if (process.env.ERASE_DUMP_DIR) await page.screenshot({ path: path.join(process.env.ERASE_DUMP_DIR, `${name}.png`) }); };

  test('1 · a box over text on a plain background: filled with exactly that colour', async () => {
    await tool('erase');
    await expect(page.locator('#editor-erase-options')).toBeVisible();
    await expect(page.locator('#editor-erase-options [data-erase-mode="rect"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#editor-erase-size-row')).toBeHidden();
    const before = await pixels([[200, 140], [1, 1]]);
    expect(before[1]).toEqual(WHITE);
    const darkBefore = (await pixels(Array.from({ length: 60 }, (_, i) => [120 + i * 3, 140]))).filter(([r]) => r < 100).length;
    expect(darkBefore).toBeGreaterThan(3);
    await drag([[100, 105], [400, 165]]);
    await expect.poll(erases).toBe(1);
    expect(await lastMethod()).toBe('solid');
    const after = await pixels([...Array.from({ length: 60 }, (_, i) => [120 + i * 3, 140]), [130, 120], [320, 160]]);
    for (const value of after) expect(near(value, WHITE, 2), String(value)).toBe(true);
    await expect(page.locator('#editor-erase-result')).toContainText('#F6F7F9');
  });

  test('2 · a box over text that a frame line crosses: the line goes on through the place', async () => {
    await drag([[285, 296], [440, 345]]);
    await expect.poll(erases).toBe(2);
    expect(await lastMethod()).toBe('lines');
    const [line, above, below] = await pixels([[360, 321], [360, 305], [360, 340]]);
    expect(near(line, [154, 160, 168], 30), `line ${line}`).toBe(true);
    expect(near(above, WHITE, 12), `above ${above}`).toBe(true);
    expect(near(below, WHITE, 12), `below ${below}`).toBe(true);
  });

  test('3 · the brush over a spot on a busy, photo-like area: no trace of the spot', async () => {
    await tool('erase');
    await mode('brush');
    await expect(page.locator('#editor-erase-size-row')).toBeVisible();
    await expect(page.locator('#editor-erase-size-output')).toHaveText('24');
    // Back and forth over the spot, as a hand would paint it (the brush is 24 pixels wide).
    await drag([[958, 330], [1022, 330], [1022, 342], [958, 342], [958, 354], [1022, 354], [1022, 366], [958, 366], [958, 378], [1022, 378], [1022, 390], [958, 390]]);
    await expect.poll(erases, { timeout: 15_000 }).toBe(3);
    const values = await pixels([[990, 360], [972, 348], [1010, 372], [990, 337], [990, 383]]);
    for (const [r, g, b] of values) expect(r > 200 && g < 60 && b > 200, `left over ${r},${g},${b}`).toBe(false);
    for (const [r, g] of values) expect(r >= 50 && r <= 175 && g >= 80 && g <= 185, `out of place ${r},${g}`).toBe(true);
  });

  test('4 · an erase is a step that undo takes back; the user own colour can be chosen', async () => {
    const picture = await page.evaluate(() => window.aurumEditor.exportDataUrl());
    await fs.writeFile(path.join(outputDir, 'after.png'), Buffer.from(picture.split(',')[1], 'base64'));
    test.info().annotations.push({ type: 'picture', description: path.join(outputDir, 'after.png') });
    await page.locator('#editor-undo').click();
    await expect.poll(erases).toBe(2);
    await tool('erase');
    await mode('rect');
    await page.locator('#editor-erase-own').check();
    await page.locator('#editor-erase-color').evaluate((input) => { input.value = '#ff0000'; input.dispatchEvent(new Event('input', { bubbles: true })); });
    await drag([[560, 420], [640, 470]]);
    await expect.poll(erases).toBe(3);
    expect(near((await pixels([[600, 445]]))[0], [255, 0, 0], 2)).toBe(true);
    // Without the own colour the place just erased is filled from the background again.
    await page.locator('#editor-erase-own').uncheck();
    await expect.poll(async () => near((await pixels([[600, 445]]))[0], WHITE, 2)).toBe(true);
    expect(await erases()).toBe(3);
    expect(runtimeErrors).toEqual([]);
  });

  test('5 · one tool, three ways to point: E goes on to the next, and a press on an item erases just it', async () => {
    await page.locator('#editor-workspace').evaluate(() => document.activeElement?.blur());
    const pressed = () => page.evaluate(() => document.querySelector('#editor-erase-options [data-erase-mode][aria-pressed="true"]')?.dataset.eraseMode);
    expect(await pressed()).toBe('rect');
    await page.keyboard.press('e');
    expect(await pressed()).toBe('brush');
    await page.keyboard.press('e');
    expect(await pressed()).toBe('tap');
    const started = await erases();

    // The pointer rests on a letter: the whole word is outlined, and a press erases it and nothing else.
    const word = [118, 535, 235, 585];
    expect(await count(word, dark)).toBeGreaterThan(10);
    const letter = (await page.evaluate(async () => {
      const image = new Image();
      image.src = window.aurumEditor.exportDataUrl();
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const found = (test) => { for (let x = 125; x < 470; x += 1) for (let y = 540; y < 580; y += 1) { const [r, g, b] = context.getImageData(x, y, 1, 1).data; if (test(r, g, b, x)) return [x, y]; } return null; };
      return { dark: found((r, g, b) => r < 40 && g < 40 && b < 40), white: found((r, g, b, x) => x > 340 && r > 250 && g > 250 && b > 250) };
    }));
    const at = await client(...letter.dark);
    await page.mouse.move(at.x - 60, at.y - 60);
    await page.mouse.move(at.x, at.y);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.eraseAim)).toMatch(/^\d+,\d+,\d+,\d+$/);
    const aim = (await page.evaluate(() => document.documentElement.dataset.eraseAim)).split(',').map(Number);
    await shot('tap-aim');
    expect(aim[0]).toBeGreaterThan(105);
    expect(aim[0] + aim[2]).toBeLessThan(250);
    expect(aim[1]).toBeGreaterThan(525);
    await page.mouse.down();
    await page.mouse.up();
    await expect.poll(erases).toBe(started + 1);
    expect(await count(word, dark)).toBe(0);
    expect(await count([300, 530, 480, 584], blue)).toBeGreaterThan(100);

    // On the button: a press on a letter erases the label; one more press there, now on the button's colour, erases the button.
    const whites = ([r, g, b]) => r > 235 && g > 235 && b > 235;
    expect(await count([340, 540, 440, 575], whites)).toBeGreaterThan(5);
    await press(...letter.white);
    await expect.poll(erases).toBe(started + 2);
    expect(await count([340, 540, 440, 575], whites)).toBe(0);
    expect(await count([305, 535, 475, 580], blue)).toBeGreaterThan(500);
    await press(...letter.white);
    await expect.poll(erases).toBe(started + 3);
    expect(await count([290, 520, 490, 595], blue)).toBe(0);
    await shot('tap-done');

    // Where nothing stands out nothing is erased, and it is said so.
    await press(620, 640);
    await expect(page.locator('#image-editor-shell')).toHaveAttribute('data-last-erase', 'none');
    await expect(page.locator('.erase-note')).toBeVisible();
    expect(await erases()).toBe(started + 3);
    // The outlines on the page are not part of the picture.
    const around = await pixels([[300, 530], [299, 529], [480, 584]]);
    for (const value of around) expect(near(value, WHITE, 4), String(value)).toBe(true);
    expect(runtimeErrors).toEqual([]);
  });

  test('6 · an erased place stays an item: chosen, filled another way, moved, stretched and deleted', async () => {
    await page.evaluate((file) => window.aurumEditor.close(true) || window.aurumEditor.open(file, 'professional'), imagePath);
    await expect(page.locator('#image-editor-shell')).toHaveAttribute('data-editor-ready', 'true');
    expect(await erases()).toBe(0);
    const word = [118, 535, 235, 585];
    const letters = await count(word, dark);
    await tool('erase');
    await mode('rect');
    await drag([[110, 530], [240, 590]]);
    await expect.poll(erases).toBe(1);
    expect(await count(word, dark)).toBe(0);
    const [place] = await places();
    // The item is exactly the erased place (and a little for the soft edge), not the part of the picture that was looked at.
    expect(place.left).toBeGreaterThanOrEqual(106);
    expect(place.width).toBeLessThan(138);
    expect(place.height).toBeLessThan(68);

    // Another filling for the place just erased, without erasing again: one more step of undo, still one place.
    const bar = page.locator('#editor-float-bar');
    await page.locator('#editor-erase-method').selectOption('smooth');
    await expect.poll(async () => (await places())[0].done).toBe('smooth');
    expect((await places()).length).toBe(1);
    await page.locator('#editor-undo').click();
    await expect.poll(async () => (await places())[0]?.done).toBe('solid');

    // Chosen with the choosing tool: the bar next to it offers only how to fill, and bringing back what was there.
    await tool('select');
    await press(175, 560);
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('data-kind', 'erase');
    await expect(bar.locator('[data-float-erase]')).toBeVisible();
    await expect(bar.locator('.float-colors')).toBeHidden();
    await expect(page.locator('#editor-erase-options')).toBeVisible();
    await shot('erase-chosen');
    await bar.locator('[data-float-erase]').selectOption('lines');
    await expect.poll(async () => (await places())[0].done).toBe('lines');
    expect(await count(word, dark)).toBe(0);

    // Moved onto the button: the word is back, and the part of the button under the place is gone.
    const from = await client(175, 560);
    const to = await client(335, 560);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, from.y, { steps: 4 });
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await places())[0].left).toBeGreaterThan(260);
    await expect.poll(() => count(word, dark)).toBe(letters);
    const moved = (await places())[0];
    expect(Math.abs(moved.width - place.width)).toBeLessThanOrEqual(1);
    await shot('erase-moved');

    // Stretched by its corner over the rest of the button (reading the picture lets go of what was chosen).
    await press(moved.left + moved.width / 2, moved.top + moved.height / 2);
    await expect(bar).toHaveAttribute('data-kind', 'erase');
    await expect(page.locator('#editor-erase-result')).toContainText('המשך הקווים');
    // (Its handles stand a little outside it, so that a low word still has room between them.)
    const corner = await client(moved.left + moved.width, moved.top + moved.height).then(({ x, y }) => ({ x: x + 6, y: y + 6 }));
    const target = await client(500, 610);
    await page.mouse.move(corner.x, corner.y);
    await page.mouse.down();
    await page.mouse.move((corner.x + target.x) / 2, (corner.y + target.y) / 2, { steps: 4 });
    await page.mouse.move(target.x, target.y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await places())[0].width).toBeGreaterThan(moved.width + 60);
    await expect.poll(() => count([290, 520, 490, 595], blue)).toBe(0);
    const stretched = await page.evaluate(() => { const item = window.aurumEditor.objects().find((object) => object.toolType === 'erase'); return [item.scaleX, item.scaleY]; });
    expect(stretched).toEqual([1, 1]);

    // Pushed partly out of the picture and back it keeps its size (the part outside is simply not seen).
    await press(moved.left + 20, moved.top + 20);
    const full = (await places())[0];
    const grip = await client(full.left + full.width / 2, full.top + full.height / 2);
    const lower = await client(full.left + full.width / 2, full.top + full.height / 2 + 130);
    await page.mouse.move(grip.x, grip.y);
    await page.mouse.down();
    await page.mouse.move(lower.x, lower.y, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await places())[0].top).toBeGreaterThan(full.top + 60);
    const hanging = (await places())[0];
    expect(hanging.top + hanging.height).toBeGreaterThan(700);
    expect([hanging.width, hanging.height]).toEqual([full.width, full.height]);
    await page.locator('#editor-undo').click();
    await expect.poll(async () => (await places())[0]?.top).toBe(full.top);
    expect(await count([290, 520, 490, 595], blue)).toBe(0);

    // Deleted: everything is as it was; undo and redo take it there and back.
    await press(moved.left + 20, moved.top + 20);
    await bar.locator('.float-restore').click();
    await expect.poll(erases).toBe(0);
    expect(await count(word, dark)).toBe(letters);
    expect(await count([305, 535, 475, 580], blue)).toBeGreaterThan(500);
    await page.locator('#editor-undo').click();
    await expect.poll(() => count([290, 520, 490, 595], blue)).toBe(0);
    await page.locator('#editor-redo').click();
    await expect.poll(erases).toBe(0);
    expect(runtimeErrors).toEqual([]);
  });

  test('7 · a place erased over another follows it, and blurring does not bring back what was erased', async () => {
    await tool('erase');
    await mode('rect');
    // The whole button in red, and over a part of it a place filled from what is around it: red too.
    await page.locator('#editor-erase-own').check();
    await page.locator('#editor-erase-color').evaluate((input) => { input.value = '#ff0000'; input.dispatchEvent(new Event('input', { bubbles: true })); });
    await drag([[290, 520], [490, 595]]);
    await expect.poll(erases).toBe(1);
    await page.evaluate(() => document.querySelector('[data-editor-tool="select"]').click());
    await tool('erase');
    await page.locator('#editor-erase-method').selectOption('auto');
    await drag([[360, 545], [420, 570]]);
    await expect.poll(erases).toBe(2);
    expect(near((await pixels([[390, 558]]))[0], [255, 0, 0], 3)).toBe(true);
    // The lower one is filled from the background instead: the upper one is filled again from it.
    await page.evaluate(() => document.querySelector('[data-editor-tool="select"]').click());
    await press(310, 560);
    await page.locator('#editor-float-bar [data-float-erase]').selectOption('auto');
    await expect.poll(async () => near((await pixels([[390, 558]]))[0], WHITE, 4)).toBe(true);
    expect(near((await pixels([[310, 560]]))[0], WHITE, 4)).toBe(true);
    // A blurred area over the erased word shows no trace of it.
    await tool('erase');
    await drag([[110, 530], [240, 590]]);
    await expect.poll(erases).toBe(3);
    await tool('blur');
    await drag([[112, 532], [238, 588]]);
    await expect.poll(() => page.evaluate(() => window.aurumEditor.objects().filter((object) => object.toolType === 'blur').length)).toBe(1);
    for (const value of await pixels([[150, 560], [180, 560], [210, 555]])) expect(near(value, WHITE, 6), String(value)).toBe(true);
    expect(runtimeErrors).toEqual([]);
  });

  test('8 · saved and opened again, an erased place can still be changed', async () => {
    const count3 = await erases();
    await page.locator('#editor-save').click();
    await expect(page.locator('#image-editor-shell')).toHaveAttribute('data-editor-dirty', 'false');
    const saved = await page.evaluate(() => window.aurumEditor.currentPath());
    await page.evaluate((file) => window.aurumEditor.close(true) || window.aurumEditor.open(file, 'professional'), saved);
    await expect(page.locator('#image-editor-shell')).toHaveAttribute('data-editor-ready', 'true');
    expect(await erases()).toBe(count3);
    await tool('select');
    await press(310, 560);
    await expect(page.locator('#editor-float-bar')).toHaveAttribute('data-kind', 'erase');
    await page.keyboard.press('Delete');
    // The button is back, except where the other erased place still lies on it.
    await expect.poll(() => count([305, 535, 350, 580], blue)).toBeGreaterThan(100);
    expect(runtimeErrors).toEqual([]);
  });

  test('9 · giving up in the middle leaves nothing behind, and the eraser button again goes on to the next way', async () => {
    const total = () => page.evaluate(() => window.aurumEditor.stats().objects);
    const pink = ([r, g, b]) => r > 220 && g < 140 && b > 90 && b < 190;
    const before = await total();
    // In the middle of a brush stroke, and in the middle of a box: Escape, and then the release.
    for (const way of ['brush', 'rect']) {
      await page.evaluate(() => document.querySelector('[data-editor-tool="select"]').click());
      await tool('erase');
      await mode(way);
      const from = await client(560, 130);
      const to = await client(700, 200);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 4 });
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await page.mouse.move(to.x + 20, to.y + 20, { steps: 3 });
      expect(await total()).toBe(before);
      expect(await count([540, 110, 730, 230], pink)).toBe(0);
    }
    // The next shape is as large as it was drawn.
    await tool('rect');
    await drag([[560, 120], [700, 220]]);
    await expect.poll(total).toBe(before + 1);
    const box = await page.evaluate(() => window.aurumEditor.objects().filter((object) => object.toolType === 'rect').pop());
    expect(box.width).toBeGreaterThan(130);
    expect(box.height).toBeGreaterThan(90);
    await page.locator('#editor-undo').click();

    // The button of the eraser, pressed again, goes on to the next way and says which: also with the side panel folded.
    await tool('erase');
    await mode('rect');
    await tool('erase');
    await expect(page.locator('#image-editor-shell')).toHaveAttribute('data-erase-mode', 'brush');
    await expect(page.locator('.erase-note')).toHaveText('מחיקה חכמה: מברשת');
    await mode('rect');
    expect(runtimeErrors).toEqual([]);
  });

  test('10 · quick steps back, a crop saved at once, leaving while a place is being filled: nothing is lost or doubled', async () => {
    test.setTimeout(150_000);
    const shell = page.locator('#image-editor-shell');
    const open = async (file) => {
      await page.evaluate((name) => window.aurumEditor.close(true) || window.aurumEditor.open(name, 'professional'), file);
      await expect(shell).toHaveAttribute('data-editor-ready', 'true');
    };
    await open(imagePath);
    await tool('erase');
    await mode('rect');
    for (let place = 0; place < 4; place += 1) {
      await drag([[60 + place * 110, 400], [130 + place * 110, 460]]);
      await expect.poll(erases).toBe(place + 1);
    }
    // Two steps back in the same moment: two fewer, and none of them twice.
    await page.evaluate(() => { const undo = document.querySelector('#editor-undo'); undo.click(); undo.click(); });
    await expect.poll(erases).toBe(2);
    await page.waitForTimeout(400);
    const left = (await places()).map((place) => place.left);
    expect(left.length).toBe(2);
    expect(Math.abs(left[0] - 58) <= 3 && Math.abs(left[1] - 168) <= 3, left.join()).toBe(true);
    await page.evaluate(() => { const redo = document.querySelector('#editor-redo'); redo.click(); redo.click(); });
    await expect.poll(erases).toBe(4);

    // Cropped, and saved in the same moment the mouse is let go: the file is the cropped picture, with everything on it.
    await tool('rect');
    await drag([[80, 420], [300, 480]]);
    await tool('crop');
    const a = await client(20, 380);
    const b = await client(620, 600);
    await page.evaluate(([from, to]) => {
      const canvas = document.querySelector('#editor-canvas-wrap .upper-canvas');
      const fire = (target, type, { x, y }, buttons) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons }));
      fire(canvas, 'mousedown', from, 1);
      fire(document, 'mousemove', { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, 1);
      fire(document, 'mousemove', to, 1);
      fire(document, 'mouseup', to, 0);
      document.querySelector('#editor-save').click();
    }, [a, b]);
    await expect(shell).toHaveAttribute('data-editor-dirty', 'false');
    await expect.poll(() => page.evaluate(() => window.aurumEditor.stats().width)).toBeLessThan(620);
    const { width, objects } = await page.evaluate(() => window.aurumEditor.stats());
    const saved = await page.evaluate(() => window.aurumEditor.currentPath());
    await open(saved);
    expect(await page.evaluate(() => window.aurumEditor.stats().width)).toBe(width);
    expect(await page.evaluate(() => window.aurumEditor.stats().objects)).toBe(objects);
    expect(objects).toBe(5);

    // While a place is still being filled there is something to lose: the editor knows it.
    await tool('erase');
    await mode('rect');
    const c = await client(300, 30);
    const d = await client(420, 90);
    const during = await page.evaluate(([from, to]) => {
      const canvas = document.querySelector('#editor-canvas-wrap .upper-canvas');
      const fire = (target, type, { x, y }, buttons) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons }));
      fire(canvas, 'mousedown', from, 1);
      fire(document, 'mousemove', to, 1);
      fire(document, 'mouseup', to, 0);
      return window.aurumEditor.isDirty();
    }, [c, d]);
    expect(during).toBe(true);
    await expect.poll(erases).toBe(5);
    expect(runtimeErrors).toEqual([]);
  });
});
