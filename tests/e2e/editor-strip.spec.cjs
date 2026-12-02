const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { closeStudio, launchStudio } = require('../helpers/electron-app.cjs');

// Going between captures inside the editor: the strip, the arrows (keyboard and mouse), videos, and the views menu.
test.describe.serial('editor: going between captures', () => {
  let app;
  let page;
  let outputDir;
  let runtimeErrors;
  const files = [];

  test.beforeAll(async () => {
    ({ app, page, outputDir, runtimeErrors } = await launchStudio('editor-strip'));
    const colors = ['#3a7bd5', '#d5733a', '#3ad57b', '#b13ad5'];
    const start = Date.now() - 100_000;
    for (let index = 0; index < 4; index += 1) {
      const data = await page.evaluate((color) => {
        const canvas = document.createElement('canvas');
        canvas.width = 900; canvas.height = 600;
        const context = canvas.getContext('2d');
        context.fillStyle = color; context.fillRect(0, 0, 900, 600);
        return canvas.toDataURL('image/png');
      }, colors[index]);
      const file = path.join(outputDir, `strip-${index}.png`);
      await fs.writeFile(file, Buffer.from(data.split(',')[1], 'base64'));
      files.push(file);
    }
    const bytes = await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320; canvas.height = 200;
      const context = canvas.getContext('2d');
      const recorder = new MediaRecorder(canvas.captureStream(20), { mimeType: 'video/webm' });
      const chunks = [];
      recorder.ondataavailable = (event) => chunks.push(event.data);
      const done = new Promise((resolve) => { recorder.onstop = resolve; });
      recorder.start();
      for (let frame = 0; frame < 20; frame += 1) { context.fillStyle = `hsl(${frame * 18} 80% 50%)`; context.fillRect(0, 0, 320, 200); await new Promise((resolve) => setTimeout(resolve, 50)); }
      recorder.stop();
      await done;
      return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
    });
    const video = path.join(outputDir, 'strip-video.webm');
    await fs.writeFile(video, Buffer.from(bytes));
    files.push(video);
    // Newest first on the strip: strip-0, strip-1, the video, strip-2, strip-3.
    const order = [files[0], files[1], video, files[2], files[3]];
    for (const [index, file] of order.entries()) { const at = new Date(start - index * 60_000); await fs.utimes(file, at, at); }
    await page.evaluate((file) => window.aurumEditor.open(file, 'professional'), files[0]);
    await expect(page.locator('#image-editor-shell')).toHaveAttribute('data-editor-ready', 'true');
  });
  test.afterAll(async () => closeStudio(app));

  const name = () => page.evaluate(() => window.aurumEditor.currentName());
  const active = () => page.evaluate(() => document.querySelector('#editor-strip .strip-item.active')?.dataset.path.split(/[\\/]/).at(-1));

  test('the strip under the picture shows pictures and videos, and the arrows go between them', async () => {
    await expect(page.locator('#editor-strip .strip-item')).toHaveCount(5);
    await expect.poll(active).toBe('strip-0.png');
    const places = await page.evaluate(() => [document.querySelector('#editor-strip').getBoundingClientRect().top, document.querySelector('#editor-workspace').getBoundingClientRect().bottom]);
    expect(places[0]).toBeGreaterThanOrEqual(places[1]);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(name).toBe('strip-1.png');
    await expect.poll(active).toBe('strip-1.png');
    await page.keyboard.press('ArrowRight');
    await expect.poll(name).toBe('strip-0.png');
    await page.locator('#editor-older').click();
    await expect.poll(name).toBe('strip-1.png');
    await expect(page.locator('#editor-place')).toHaveText('2 מתוך 5');
  });

  test('a video plays in place, the picture tools rest, and the arrows go on', async () => {
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#editor-video')).toBeVisible();
    await expect.poll(name).toBe('strip-video.webm');
    await expect.poll(() => page.evaluate(() => document.querySelector('#editor-video video').videoWidth)).toBe(320);
    expect(await page.evaluate(() => document.querySelector('.editor-tools').inert)).toBe(true);
    await page.keyboard.press('Space');
    await expect.poll(() => page.evaluate(() => document.querySelector('#editor-video video').currentTime)).toBeGreaterThan(0);
    await page.keyboard.press('Control+s');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(name).toBe('strip-2.png');
    await expect(page.locator('#editor-video')).toBeHidden();
    expect(await page.evaluate(() => document.querySelector('.editor-tools').inert)).toBe(false);
  });

  test('pressing quickly ends on the right one; a click on a small picture opens it', async () => {
    for (let index = 0; index < 3; index += 1) await page.keyboard.press('ArrowRight');
    await expect.poll(name).toBe('strip-0.png');
    await page.locator('#editor-strip .strip-item').nth(4).click();
    await expect.poll(name).toBe('strip-3.png');
    await expect.poll(() => page.evaluate(() => window.aurumEditor.stats()?.width)).toBe(900);
  });

  test('a chosen item is still moved by the arrows; unsaved changes are asked about', async () => {
    await page.locator('[data-editor-tool="rect"]').evaluate((button) => button.click());
    const at = await page.evaluate(() => [window.aurumEditor.sceneToClient(200, 200), window.aurumEditor.sceneToClient(500, 400)]);
    await page.mouse.move(at[0].x, at[0].y); await page.mouse.down(); await page.mouse.move(at[1].x, at[1].y, { steps: 5 }); await page.mouse.up();
    await page.locator('[data-editor-tool="select"]').evaluate((button) => button.click());
    const edge = await page.evaluate(() => { const box = window.aurumEditor.objects()[0]; return window.aurumEditor.sceneToClient(box.left + 3, box.top + box.height / 2); });
    await page.mouse.click(edge.x, edge.y);
    const left = await page.evaluate(() => window.aurumEditor.objects()[0].left);
    await page.keyboard.press('ArrowLeft');
    expect(await page.evaluate(() => window.aurumEditor.objects()[0].left)).toBeCloseTo(left - 1, 3);
    expect(await name()).toBe('strip-3.png');
    page.once('dialog', (dialog) => dialog.dismiss());
    await page.locator('#editor-newer').click();
    expect(await name()).toBe('strip-3.png');
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#editor-newer').click();
    await expect.poll(name).toBe('strip-2.png');
  });

  test('the views menu: top, side, list, none, size, filter and the grid; the choice is remembered', async () => {
    const choose = async (selector) => {
      if (await page.locator('#editor-views-menu').isHidden()) await page.locator('#editor-views').click();
      await page.locator(`#editor-views-menu ${selector}`).click();
    };
    const boxes = () => page.evaluate(() => Object.fromEntries(['strip', 'workspace'].map((id) => { const b = document.querySelector(`#editor-${id}`).getBoundingClientRect(); return [id, { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width }]; })));
    const shot = async (label) => { if (process.env.COMPARE_SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: path.join(process.env.COMPARE_SHOTS, `strip-${label}.png`) }); } };
    await shot('bottom');
    await choose('[data-strip-view="top"]');
    let b = await boxes();
    expect(b.strip.bottom).toBeLessThanOrEqual(b.workspace.top);
    await choose('[data-strip-view="side"]');
    b = await boxes();
    expect(b.strip.left >= b.workspace.right || b.strip.right <= b.workspace.left).toBe(true);
    await choose('[data-strip-view="list"]');
    await expect(page.locator('#editor-strip .strip-text').first()).toBeVisible();
    await shot('list');
    await choose('[data-strip-view="none"]');
    await expect(page.locator('#editor-strip')).toBeHidden();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(name).toBe('strip-3.png');
    await choose('[data-strip-view="bottom"]');
    await choose('[data-strip-size="large"]');
    expect(await page.evaluate(() => document.querySelector('.strip-picture').clientWidth)).toBe(170);
    await choose('[data-strip-filter="image"]');
    await expect(page.locator('#editor-strip .strip-item')).toHaveCount(4);
    await choose('[data-strip-filter="all"]');
    await shot('menu');
    await choose('[data-strip-grid]');
    await expect(page.locator('#editor-grid .strip-item')).toHaveCount(5);
    await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('#editor-grid img')].filter((image) => image.naturalWidth > 0 && image.clientWidth > 100).length)).toBe(5);
    await shot('grid');
    await page.locator('#editor-grid .strip-item').first().click();
    await expect.poll(name).toBe('strip-0.png');
    await expect(page.locator('#editor-grid')).toBeHidden();
    await page.evaluate(() => window.aurumEditor.close(true));
    await page.evaluate((file) => window.aurumEditor.open(file, 'professional'), files[1]);
    await expect(page.locator('#image-editor-shell')).toHaveAttribute('data-strip-size', 'large');
    await expect(page.locator('#editor-strip .strip-item')).toHaveCount(5);
    await page.locator('#editor-strip .strip-item').nth(2).click();
    await expect(page.locator('#editor-video')).toBeVisible();
    await shot('video');
    await page.locator('#editor-video-edit').click();
    await expect(page.locator('#video-editor-modal')).toBeVisible();
    expect(runtimeErrors).toEqual([]);
  });
});
