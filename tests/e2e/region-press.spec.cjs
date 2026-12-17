const { test, expect } = require('@playwright/test');
const { closeStudio, launchStudio } = require('../helpers/electron-app.cjs');

// A press on the frozen screen always ends, even when its release never reaches the page: the mark or the area stops
// following the mouse. Everything is real mouse input, as Windows delivers it, with the release left out.
test.describe.serial('a press on the frozen screen always ends', () => {
  let app;
  let overlay;
  const byUrl = (part) => app.windows().filter((candidate) => candidate.url().includes(part));
  const input = (event) => app.evaluate(({ BrowserWindow }, value) => {
    for (const win of BrowserWindow.getAllWindows()) if (win.webContents.getURL().includes('region-overlay.html') && win.isVisible()) win.webContents.sendInputEvent(value);
  }, event);
  const press = (x, y) => input({ type: 'mouseDown', button: 'left', clickCount: 1, x, y });
  const moveHeld = (x, y) => input({ type: 'mouseMove', x, y, modifiers: ['leftButtonDown'] });
  const letGo = (x, y) => input({ type: 'mouseUp', button: 'left', clickCount: 1, x, y });
  const realMove = (x, y) => input({ type: 'mouseMove', x, y });
  const open = async () => {
    const since = byUrl('region-overlay.html').length ? Math.max(0, ...await Promise.all(byUrl('region-overlay.html').map((c) => c.evaluate(() => Number(document.documentElement.dataset.regionReady || 0))))) : 0;
    await byUrl('quickbar.html')[0].evaluate(() => window.quickbarApi.runAction('region'));
    await expect.poll(() => byUrl('region-overlay.html').length, { timeout: 15_000 }).toBeGreaterThan(0);
    for (const candidate of byUrl('region-overlay.html')) {
      if (await candidate.waitForFunction((after) => Number(document.documentElement.dataset.regionReady || 0) > after, since, { timeout: 8_000 }).then(() => true).catch(() => false)) {
        overlay = candidate;
        // A test run leaves this window unshown, and a real input event needs it shown.
        await app.evaluate(({ BrowserWindow }) => { for (const win of BrowserWindow.getAllWindows()) if (win.webContents.getURL().includes('region-overlay.html')) win.showInactive(); });
        return;
      }
    }
    throw new Error('no frozen screen');
  };
  const cancel = () => overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  const dragging = () => overlay.evaluate(() => document.body.dataset.dragging);
  const undoOff = () => overlay.evaluate(() => document.querySelector('[data-command="undo"]').disabled);
  const area = () => overlay.evaluate(() => document.querySelector('#size-label').textContent);

  test.beforeAll(async () => {
    ({ app } = await launchStudio('region-press'));
    await expect.poll(() => byUrl('quickbar.html').length, { timeout: 15_000 }).toBe(1);
    await byUrl('quickbar.html')[0].evaluate(() => window.quickbarApi.setPreferences({ regionMarkup: true }));
  });
  test.afterAll(async () => closeStudio(app));

  test('choosing an area: a move with no button ends the press', async () => {
    await open();
    await realMove(100, 100);
    await press(100, 100);
    await moveHeld(400, 300);
    await expect.poll(dragging).toBe('true');
    await realMove(700, 500);
    await expect.poll(dragging).toBe('false');
    // The area is where the button was let go, and it no longer follows the mouse.
    await expect.poll(() => overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(false);
    const chosen = await area();
    await realMove(900, 700);
    await overlay.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await area()).toBe(chosen);
  });

  test('drawing a mark: a move with no button ends it, and the mark is kept', async () => {
    await overlay.evaluate(() => document.querySelector('[data-tool="rect"]').click());
    expect(await undoOff()).toBe(true);
    await realMove(150, 150);
    await press(150, 150);
    await moveHeld(280, 240);
    await realMove(300, 260);
    await expect.poll(undoOff).toBe(false);
    // A next press starts a new mark instead of carrying on with the old one.
    await press(170, 170);
    await moveHeld(260, 220);
    await letGo(260, 220);
    const undo = () => overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', ctrlKey: true, bubbles: true })));
    await undo();
    await expect.poll(undoOff).toBe(false);
    await undo();
    await expect.poll(undoOff).toBe(true);
    await cancel();
  });

  test('a click outside the area does not lose the marks; with no marks it starts a new area', async () => {
    const toolbarHidden = () => overlay.evaluate(() => document.querySelector('#toolbar').hidden);
    const useTool = (name) => overlay.evaluate((tool) => document.querySelector(`[data-tool="${tool}"]`).click(), name);
    const clickAt = async (x, y) => { await realMove(x, y); await press(x, y); await letGo(x, y); };
    const settled = () => overlay.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await open();
    await realMove(200, 200);
    await press(200, 200);
    await moveHeld(500, 450);
    await letGo(500, 450);
    await expect.poll(toolbarHidden).toBe(false);
    await useTool('rect');
    await realMove(250, 250);
    await press(250, 250);
    await moveHeld(350, 330);
    await letGo(350, 330);
    await expect.poll(undoOff).toBe(false);

    await useTool('move');
    const before = await area();
    await clickAt(800, 700);
    await settled();
    expect(await undoOff()).toBe(false);
    expect(await toolbarHidden()).toBe(false);
    expect(await dragging()).toBe('false');
    expect(await area()).toBe(before);

    // The mark can still be taken back, and then a click outside starts a new area as before.
    await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', ctrlKey: true, bubbles: true })));
    await expect.poll(undoOff).toBe(true);
    await realMove(800, 700);
    await press(800, 700);
    await expect.poll(dragging).toBe('true');
    await expect.poll(toolbarHidden).toBe(true);
    await letGo(800, 700);
    await cancel();
  });

  test('a mark can be changed after it is drawn: chosen by a tap on its line, handles on every side, moving, undo, delete', async () => {
    const box = () => overlay.evaluate(() => document.documentElement.dataset.activeBounds || '');
    const kind = () => overlay.evaluate(() => document.documentElement.dataset.activeShape || '');
    const handles = () => overlay.evaluate(() => document.documentElement.dataset.activeHandles);
    const useTool = (name) => overlay.evaluate((tool) => document.querySelector(`[data-tool="${tool}"]`).click(), name);
    const drag = async (x1, y1, x2, y2) => { await realMove(x1, y1); await press(x1, y1); await moveHeld(Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)); await moveHeld(x2, y2); await letGo(x2, y2); await settled(); };
    const clickAt = async (x, y) => { await realMove(x, y); await press(x, y); await letGo(x, y); await settled(); };
    const settled = () => overlay.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const undo = async () => { await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', ctrlKey: true, bubbles: true }))); await settled(); };
    await open();
    await drag(100, 100, 900, 700);
    await expect.poll(() => overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(false);
    await useTool('rect');

    // Just drawn: it is the current mark, with no handles yet — so a drag from where one would be draws a new box.
    await drag(200, 200, 400, 400);
    expect(await kind()).toBe('rect');
    expect(await box()).toBe('200,200,200,200');
    expect(await handles()).toBe('false');
    // (All in one moment: on a slow computer the steps of a real mouse may come apart enough for a hold.)
    await overlay.evaluate(() => {
      const fire = (type, x, y, buttons) => window.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true, pointerId: 1 }));
      fire('pointerdown', 400, 400, 1); fire('pointermove', 440, 430, 1); fire('pointermove', 480, 460, 1); fire('pointerup', 480, 460, 0);
    });
    await settled();
    expect(await box()).toBe('400,400,80,60');
    await undo();
    expect(await kind()).toBe('');
    // A tap on its line chooses it: the handles show and work, with the same tool on.
    await clickAt(400, 250);
    expect(await box()).toBe('200,200,200,200');
    expect(await handles()).toBe('true');
    // Wider from the right side, narrower from the left, taller from below: each in one direction only.
    await drag(400, 300, 500, 330);
    expect(await box()).toBe('200,200,300,200');
    await drag(200, 300, 260, 100);
    expect(await box()).toBe('260,200,240,200');
    await drag(380, 400, 300, 450);
    expect(await box()).toBe('260,200,240,250');
    // A corner changes both.
    await drag(500, 450, 450, 420);
    expect(await box()).toBe('260,200,190,220');

    // A press elsewhere draws a new one; a tap inside the old one chooses nothing (it is empty there), a tap on its line
    // brings its handles back, with the same tool on.
    await drag(600, 500, 700, 600);
    expect(await box()).toBe('600,500,100,100');
    await clickAt(300, 300);
    expect(await kind()).toBe('');
    await clickAt(260, 300);
    expect(await box()).toBe('260,200,190,220');
    // With the move tool: a drag moves it.
    await useTool('move');
    await drag(300, 300, 330, 310);
    expect(await box()).toBe('290,210,190,220');
    // Undo takes back the change itself and not the whole mark.
    await undo();
    await clickAt(300, 300);
    expect(await box()).toBe('260,200,190,220');
    // Delete removes the chosen one only; undo brings it back.
    await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', code: 'Delete', bubbles: true })));
    await settled();
    expect(await kind()).toBe('');
    await clickAt(300, 300);
    expect(await kind()).toBe('');
    await undo();
    await clickAt(300, 300);
    expect(await kind()).toBe('rect');
    // A double click on a mark does not end the work.
    await realMove(300, 300);
    await press(300, 300);
    await letGo(300, 300);
    await input({ type: 'mouseDown', button: 'left', clickCount: 2, x: 300, y: 300 });
    await input({ type: 'mouseUp', button: 'left', clickCount: 2, x: 300, y: 300 });
    await settled();
    expect(await overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(false);
    expect(await overlay.evaluate(() => document.documentElement.dataset.regionAfter || '')).toBe('');
    // Escape first lets go of the mark, and only then ends the capture.
    await cancel();
    expect(await kind()).toBe('');
    expect(await overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(false);
    await cancel();
  });

  test('a press on a mark with a drawing tool: a drag draws, a tap chooses, a hold takes hold of it', async () => {
    const data = (name) => overlay.evaluate((key) => document.documentElement.dataset[key] || '', name);
    const settled = () => overlay.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const useTool = (name) => overlay.evaluate((tool) => document.querySelector(`[data-tool="${tool}"]`).click(), name);
    const undo = async () => { await overlay.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', ctrlKey: true, bubbles: true }))); await settled(); };
    const clickAt = async (x, y) => { await realMove(x, y); await press(x, y); await letGo(x, y); await settled(); };
    // Within one moment, so a slow computer does not turn a drag into a hold.
    const quickDrag = async (points) => {
      await overlay.evaluate((list) => {
        const fire = (type, [x, y], buttons) => window.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true, pointerId: 1 }));
        fire('pointermove', list[0], 0);
        fire('pointerdown', list[0], 1);
        for (const point of list.slice(1)) fire('pointermove', point, 1);
        fire('pointerup', list[list.length - 1], 0);
      }, points);
      await settled();
    };
    await open();
    await quickDrag([[100, 100], [500, 400], [900, 700]]);
    await expect.poll(() => overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(false);
    await useTool('rect');
    await quickDrag([[200, 200], [300, 260], [400, 320]]);

    // An arrow pulled out of the box's side: it starts right on the line, and the box stays where it was.
    await useTool('arrow');
    await quickDrag([[400, 260], [450, 240], [560, 220]]);
    expect(await data('activeShape')).toBe('arrow');
    expect(await data('activeBounds')).toBe('400,220,160,40');
    expect(await data('activeHandles')).toBe('false');
    // And one that starts a few points beside the line.
    await quickDrag([[409, 300], [450, 330], [520, 360]]);
    expect(await data('activeBounds')).toBe('409,300,111,60');
    // With an arrow just drawn, a press on its end draws again: its ends are not live until it is chosen.
    await quickDrag([[520, 360], [560, 380], [600, 420]]);
    expect(await data('activeBounds')).toBe('520,360,80,60');
    await undo();
    // Over the marks the pointer is the drawing one, not a moving hand.
    await realMove(300, 200);
    await expect.poll(() => data('pointerCursor')).toBe('crosshair');

    // A tap on the box's line chooses it, with its handles; the tool stays.
    await clickAt(300, 320);
    expect(await data('activeShape')).toBe('rect');
    expect(await data('activeBounds')).toBe('200,200,200,120');
    expect(await data('activeHandles')).toBe('true');
    expect(await overlay.evaluate(() => document.body.dataset.tool)).toBe('arrow');
    await realMove(400, 260);
    await expect.poll(() => data('pointerCursor')).toBe('ew-resize');
    // A tap on an empty place lets go of it.
    await clickAt(700, 600);
    expect(await data('activeShape')).toBe('');

    // Held for a moment on the box's line: the box is taken hold of and follows the mouse, with a closed hand.
    await realMove(300, 200);
    await press(300, 200);
    expect(await data('activeHandles')).toBe('false');
    await expect.poll(() => data('pointerCursor')).toBe('grabbing');
    expect(await data('activeHandles')).toBe('true');
    await moveHeld(320, 230);
    await moveHeld(340, 250);
    await settled();
    expect(await data('pointerCursor')).toBe('grabbing');
    await letGo(340, 250);
    await settled();
    expect(await data('activeShape')).toBe('rect');
    expect(await data('activeBounds')).toBe('240,250,200,120');
    expect(await data('pointerCursor')).not.toBe('grabbing');
    // One step back: the box is where it was, and the arrows are still there.
    await undo();
    await clickAt(200, 260);
    expect(await data('activeBounds')).toBe('200,200,200,120');

    // Escape in the middle of a hold puts the mark back, and the work goes on. (The box is chosen now: the press is on
    // its line, away from its handles.)
    await realMove(250, 320);
    await press(250, 320);
    await expect.poll(() => data('pointerCursor')).toBe('grabbing');
    await moveHeld(500, 500);
    await cancel();
    await settled();
    expect(await data('activeBounds')).toBe('200,200,200,120');
    await moveHeld(520, 520);
    await letGo(520, 520);
    await settled();
    expect(await data('activeBounds')).toBe('200,200,200,120');
    expect(await overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(false);

    // A page that was busy hears of a quick drag only after the hold was due. By the times of the events it was a drag:
    // the box stays as it was, and an arrow is drawn from where the press was.
    const late = (moves) => overlay.evaluate(async (points) => {
      const make = (type, [x, y], buttons) => new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true, pointerId: 1 });
      const events = [make('pointerdown', points[0], 1), ...points.slice(1).map((point) => make('pointermove', point, 1)), make('pointerup', points[points.length - 1], 0)];
      window.dispatchEvent(events.shift());
      await new Promise((resolve) => setTimeout(resolve, 500));
      const during = document.documentElement.dataset.pointerCursor;
      for (const event of events) window.dispatchEvent(event);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return during;
    }, moves);
    expect(await late([[250, 320], [252, 322], [280, 400], [300, 480]]), 'the hold was taken first').toBe('grabbing');
    expect(await data('activeShape')).toBe('arrow');
    expect(await data('activeBounds')).toBe('250,320,50,160');
    expect(await data('pointerCursor')).not.toBe('grabbing');
    // Only the arrow was added: one step back takes it, and the box was never moved.
    await undo();
    await clickAt(200, 260);
    expect(await data('activeBounds')).toBe('200,200,200,120');
    // The same for a click, also with a small slip of the hand: the number tool still adds a number on the box's line.
    await useTool('number');
    await late([[200, 320], [204, 323], [209, 326]]);
    expect(await data('activeShape')).toBe('');
    await late([[202, 322]]);
    expect(await data('activeShape')).toBe('number');
    expect(await data('activeBounds')).toBe('185,305,30,30');
    await undo();
    await useTool('arrow');
    await clickAt(200, 260);
    expect(await data('activeBounds')).toBe('200,200,200,120');

    // A press whose release never arrives: the next move with no button is the release, and nothing is dragged along.
    await realMove(250, 200);
    await press(250, 200);
    await realMove(251, 201);
    await new Promise((resolve) => setTimeout(resolve, 450));
    await realMove(600, 600);
    await settled();
    expect(await data('activeBounds')).toBe('200,200,200,120');
    await cancel();
    await cancel();
  });

  test('numbers and text: a click on a box\'s line adds one there; one that is there is chosen, and moved by dragging', async () => {
    const data = (name) => overlay.evaluate((key) => document.documentElement.dataset[key] || '', name);
    const settled = () => overlay.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const useTool = (name) => overlay.evaluate((tool) => document.querySelector(`[data-tool="${tool}"]`).click(), name);
    const fire = async (list) => {
      await overlay.evaluate((points) => {
        const send = (type, [x, y], buttons) => window.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons, bubbles: true, pointerId: 1 }));
        send('pointermove', points[0], 0);
        send('pointerdown', points[0], 1);
        for (const point of points.slice(1)) send('pointermove', point, 1);
        send('pointerup', points[points.length - 1], 0);
      }, list);
      await settled();
    };
    await open();
    await fire([[100, 100], [500, 400], [900, 700]]);
    await useTool('rect');
    await fire([[200, 200], [300, 260], [400, 320]]);
    await useTool('number');
    // Right on the corner of the box, also with a small slip of the hand: a number, and the box is not chosen.
    await fire([[200, 200]]);
    await fire([[400, 260], [403, 262], [408, 266]]);
    expect(await data('activeShape')).toBe('');
    // A click on a number chooses it; a drag moves it at once.
    await fire([[202, 203]]);
    expect(await data('activeShape')).toBe('number');
    expect(await data('activeBounds')).toBe('185,185,30,30');
    await fire([[400, 260], [430, 280], [460, 300]]);
    expect(await data('activeShape')).toBe('number');
    expect(await data('activeBounds')).toBe('445,285,30,30');
    // A text on the box's line too.
    await useTool('text');
    await fire([[300, 320]]);
    await expect(overlay.locator('#text-input')).toBeVisible();
    await overlay.evaluate(() => { const input = document.querySelector('#text-input'); input.value = 'כאן'; input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await settled();
    await fire([[295, 330]]);
    expect(await data('activeShape')).toBe('text');
    await cancel();
    await cancel();
  });

  test('a press that starts outside the area still draws, from the nearest edge', async () => {
    const settled = () => overlay.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await open();
    await realMove(300, 300);
    await press(300, 300);
    await moveHeld(600, 600);
    await letGo(600, 600);
    await expect.poll(() => overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(false);
    await overlay.evaluate(() => document.querySelector('[data-tool="rect"]').click());
    await realMove(100, 400);
    await press(100, 400);
    await moveHeld(450, 500);
    await letGo(450, 500);
    await settled();
    expect(await overlay.evaluate(() => document.documentElement.dataset.activeBounds)).toBe('300,400,150,100');
    await cancel();
    await cancel();
  });

  test('the key held by the program (as Escape really arrives): the list of keys closes and the capture stays', async () => {
    const heldEscape = () => app.evaluate(({ BrowserWindow }) => { for (const win of BrowserWindow.getAllWindows()) if (win.webContents.getURL().includes('region-overlay.html') && win.isVisible()) win.webContents.send('region:key', 'Escape'); });
    await open();
    await realMove(300, 300);
    await press(300, 300);
    await moveHeld(600, 600);
    await letGo(600, 600);
    await expect.poll(() => overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(false);
    await overlay.evaluate(() => document.querySelector('[data-command="tool-keys"]').click());
    await overlay.evaluate(() => document.querySelector('[data-key-tool="rect"]').click());
    await heldEscape();
    await expect(overlay.locator('[data-key-tool="rect"]')).toHaveAttribute('data-listening', 'false');
    await expect(overlay.locator('#keys-panel')).toBeVisible();
    await heldEscape();
    await expect(overlay.locator('#keys-panel')).toBeHidden();
    await expect(overlay.locator('#toolbar')).toBeVisible();
    await heldEscape();
    await expect.poll(() => overlay.evaluate(() => document.documentElement.dataset.regionReleased || '')).not.toBe('');
  });

  test('the system takes the pointer away: nothing is chosen', async () => {
    await open();
    await realMove(100, 100);
    await press(100, 100);
    await moveHeld(400, 300);
    await expect.poll(dragging).toBe('true');
    await overlay.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true })));
    expect(await dragging()).toBe('false');
    expect(await overlay.evaluate(() => document.querySelector('#toolbar').hidden)).toBe(true);
    await cancel();
  });
});
