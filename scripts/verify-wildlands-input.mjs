// Exercise the shipped game, real browser mouse/keyboard events, and both pointer-lock outcomes.
// Set CHROMIUM_EXECUTABLE_PATH when using an existing Playwright headless-shell installation.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find(existsSync);
const args = ['--enable-webgl', '--ignore-gpu-blocklist', '--use-angle=swiftshader-webgl', '--enable-unsafe-swiftshader'];
if (executablePath?.includes('chrome-headless-shell') && process.platform === 'darwin') {
  args.push('--single-process', '--no-zygote', '--disable-breakpad', '--disable-crash-reporter');
}

const server = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, args });
  const page = await browser.newPage({ viewport: { width: 520, height: 400 } });
  page.setDefaultTimeout(90000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  // Keep Chromium's own API for the native-lock probe. Headless shells can return
  // WrongDocumentError on a focused top-level document even after a trusted click.
  await page.addInitScript(() => {
    const nativeRequest = Element.prototype.requestPointerLock;
    const probe = window.lockProbe = { mode: 'deny', requests: 0, nativeResult: null };
    Element.prototype.requestPointerLock = function (...args) {
      probe.requests++;
      if (probe.mode === 'deny') return Promise.reject(new DOMException('Lock denied by test', 'NotAllowedError'));
      if (probe.mode === 'emulate') {
        Object.defineProperty(document, 'pointerLockElement', { configurable: true, value: this });
        queueMicrotask(() => document.dispatchEvent(new Event('pointerlockchange')));
        return Promise.resolve();
      }
      return Promise.resolve().then(() => nativeRequest.apply(this, args)).then(
        () => { probe.nativeResult = 'granted'; },
        error => { probe.nativeResult = error.name; throw error; },
      );
    };
    const nativeExit = document.exitPointerLock.bind(document);
    document.exitPointerLock = () => {
      if (probe.mode !== 'emulate') return nativeExit();
      delete document.pointerLockElement;
      queueMicrotask(() => document.dispatchEvent(new Event('pointerlockchange')));
    };
  });

  const center = { x: 260, y: 200 };
  const angles = () => page.evaluate(() => [window.__wildlands.camera.yaw, window.__wildlands.camera.pitch]);
  const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const modal = kind => page.waitForFunction(value => window.__wildlands.state().modal === value, kind);
  async function moveCamera({ drag }) {
    await page.mouse.move(center.x, center.y);
    await frame();
    if (drag) await page.mouse.down({ button: 'right' });
    const from = await angles();
    await page.mouse.move(center.x + 45, center.y + 28, { steps: 3 });
    if (drag) await page.mouse.up({ button: 'right' });
    await page.waitForFunction(([yaw, pitch]) =>
      Math.abs(window.__wildlands.camera.yaw - yaw) > 0.001 && Math.abs(window.__wildlands.camera.pitch - pitch) > 0.001, from);
  }
  const swingCount = () => page.evaluate(() => window.__wildlands.player.swingId);
  const lockIsActive = () => page.evaluate(() => document.pointerLockElement?.id === 'wildlands-canvas');
  const lockRequests = () => page.evaluate(() => window.lockProbe.requests);
  const canvasClick = () => page.mouse.click(center.x, center.y);
  const lookHint = page.locator('.wl-prompt.is-on').filter({ hasText: '右键拖动' });
  async function switchAwayAndResume(shouldRestoreLock) {
    const before = await lockRequests();
    // Headless tabs stay visible. Deliver the browser's blur-before-hidden ordering.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await modal('pause');
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await frame();
    assert.equal(await lockRequests(), before, 'Returning to the tab must not request a lock');
    assert.equal(await lockIsActive(), false);
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await modal(null);
    await frame();
    assert.equal(await lockRequests(), before + Number(shouldRestoreLock));
    assert.equal(await lockIsActive(), shouldRestoreLock);
  }

  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/wildlands.html?quality=low&nosave`);
  await page.getByRole('button', { name: '开始旅程' }).click();
  await page.waitForFunction(() => window.__wildlands.state().cinematic);
  await page.evaluate(() => window.__wildlands.skipIntro());
  await page.waitForFunction(() => !window.__wildlands.state().cinematic);
  page.setDefaultTimeout(30000);
  console.log('Entered Wildlands through the title screen.');
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, center), 'wildlands-canvas');
  assert.equal(await lockRequests(), 0, 'Finishing the intro without a gesture cannot acquire the pointer');
  await lookHint.waitFor();

  const beforeAttacks = await swingCount();
  await canvasClick();
  await canvasClick();
  await page.waitForFunction(n => window.__wildlands.player.swingId === n + 2, beforeAttacks);
  assert.equal(await lockIsActive(), false);
  const beforeDrag = await lockRequests();
  assert.equal(beforeDrag, 2, 'Each left click retries the rejected lock while attacking');
  // Some embedded browsers expose only client coordinates during an unlocked drag.
  await page.evaluate(() => {
    for (const key of ['movementX', 'movementY']) {
      const descriptor = Object.getOwnPropertyDescriptor(MouseEvent.prototype, key);
      Object.defineProperty(MouseEvent.prototype, key, { configurable: true, get: () => 0 });
      window.lockProbe[key] = descriptor;
    }
  });
  await moveCamera({ drag: true });
  await page.evaluate(() => {
    for (const key of ['movementX', 'movementY']) Object.defineProperty(MouseEvent.prototype, key, window.lockProbe[key]);
  });
  assert.equal(await lockRequests(), beforeDrag, 'Right-drag must not request pointer lock');
  await lookHint.waitFor({ state: 'hidden' });
  console.log('Passed: two attacks and right-drag orbit after pointer-lock denial.');

  // A release outside the window can be missed. Losing focus must cancel the held drag.
  await page.mouse.down({ button: 'right' });
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  const beforeFocusMove = await angles();
  await page.mouse.move(center.x - 25, center.y - 20);
  await frame();
  assert.deepEqual(await angles(), beforeFocusMove, 'Losing focus must clear an unfinished drag');
  await page.mouse.up({ button: 'right' });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await moveCamera({ drag: true });

  await page.keyboard.press('m');
  await modal('map');
  const mapAngles = await angles();
  await page.mouse.move(150, 90);
  await frame();
  assert.deepEqual(await angles(), mapAngles);
  await page.getByRole('button', { name: '关闭地图' }).click();
  await modal(null);
  assert.equal(await swingCount(), beforeAttacks + 2, 'Closing the map must not attack');
  // Browsers may deliver their release notification after the map has already closed.
  await page.evaluate(() => document.dispatchEvent(new Event('pointerlockchange')));
  await frame();
  assert.equal(await page.evaluate(() => window.__wildlands.state().modal), null);
  await lookHint.waitFor();
  await moveCamera({ drag: true });
  console.log('Passed: focus reset, map hit testing and delayed release notifications.');

  await page.evaluate(() => { window.lockProbe.mode = 'native'; });
  await canvasClick();
  const nativeResult = await page.waitForFunction(() => window.lockProbe.nativeResult).then(handle => handle.jsonValue());
  if (nativeResult !== 'granted') {
    await page.evaluate(() => { window.lockProbe.mode = 'emulate'; });
    await canvasClick();
  }
  await page.waitForFunction(() => document.pointerLockElement?.id === 'wildlands-canvas');
  await moveCamera({ drag: false });
  await page.keyboard.press('m');
  await modal('map');
  assert.equal(await lockIsActive(), false, 'The map must release pointer lock');
  await page.keyboard.press('m');
  await modal(null);
  await page.waitForFunction(() => document.pointerLockElement?.id === 'wildlands-canvas');
  await moveCamera({ drag: false });

  // Some browsers consume Esc and only notify the page of the native lock loss.
  await page.evaluate(() => document.exitPointerLock());
  await frame();
  assert.equal(await page.evaluate(() => window.__wildlands.state().modal), null);
  await lookHint.waitFor();
  await moveCamera({ drag: true });
  await canvasClick();
  await page.waitForFunction(() => document.pointerLockElement?.id === 'wildlands-canvas');
  await moveCamera({ drag: false });

  await page.keyboard.press('p');
  await modal('pause');
  assert.equal(await lockIsActive(), false);
  const beforeEscape = await lockRequests();
  await page.keyboard.press('Escape');
  await modal(null);
  assert.equal(await lockRequests(), beforeEscape, 'Esc returns control without recapturing the pointer');
  await moveCamera({ drag: true });
  await switchAwayAndResume(false);
  await canvasClick();
  await page.waitForFunction(() => document.pointerLockElement?.id === 'wildlands-canvas');
  await switchAwayAndResume(true);
  await page.evaluate(() => document.exitPointerLock());
  await frame();
  await switchAwayAndResume(false);
  assert.deepEqual(errors, []);
  console.log('Wildlands input passed: attacks, fallback drag, focus, map, lock loss and recovery.');
  console.log('Pointer lock:', nativeResult === 'granted' ? 'native grant' : `native ${nativeResult}; granted/lost transitions exercised with DOM emulation`);
} finally {
  await browser?.close();
  await server.close();
}
