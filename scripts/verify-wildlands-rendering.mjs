// Run with node scripts/verify-wildlands-rendering.mjs. CHROMIUM_EXECUTABLE_PATH and
// WEBGL_BACKEND (e.g. swiftshader-webgl) can select a particular browser or ANGLE backend.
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
const args = ['--enable-webgl', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'];
if (process.env.WEBGL_BACKEND) args.push(`--use-angle=${process.env.WEBGL_BACKEND}`);
if (process.platform === 'darwin' && executablePath?.includes('chrome-headless-shell')) {
  args.push('--single-process', '--no-zygote', '--disable-breakpad', '--disable-crash-reporter');
}

function simulateLegacyDevice() {
  localStorage.setItem('wildlands.save.v1', JSON.stringify({ x: -254, z: 254, crystals: { wind: true } }));
  const hidden = new Set(['EXT_color_buffer_float', 'EXT_color_buffer_half_float']);
  const proto = WebGL2RenderingContext.prototype;
  const { getExtension, getSupportedExtensions } = proto;
  proto.getExtension = function (name) {
    return hidden.has(name) ? null : getExtension.call(this, name);
  };
  proto.getSupportedExtensions = function () {
    return getSupportedExtensions.call(this)?.filter(name => !hidden.has(name)) ?? null;
  };
}

function observeGameFrames() {
  const raf = window.requestAnimationFrame.bind(window);
  let offset = 0;
  let lastTimestamp;
  window.requestAnimationFrame = callback => raf(now => {
    // Give even fast GPUs the same slow-frame signal that drives the game's adaptive resolution.
    // All callbacks in one browser frame must receive the same timestamp.
    if (window.__simulateSlowFrames && now !== lastTimestamp) offset += 100;
    lastTimestamp = now;
    const before = window.__frames;
    callback(now + offset);
    if (window.__frames !== before) window.__sampleWildlandsFrame?.();
  });
}

function measurePlayFrames(expectResize) {
  const renderer = window.__wildlands.renderer;
  const gl = renderer.getContext();
  const initialRatio = renderer.getPixelRatio();
  const frames = [];
  window.__simulateSlowFrames = expectResize;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for rendered game frames')), 90000);
    // The callback runs directly after the game's complete RAF, before presentation clears its buffer.
    window.__sampleWildlandsFrame = () => {
      const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
      gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let midtones = 0;
      let samples = 0;
      const colors = new Set();
      for (let j = 0; j < pixels.length; j += 4 * 13) {
        const r = pixels[j], g = pixels[j + 1], b = pixels[j + 2];
        const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (light > 12 && light < 225) midtones++;
        colors.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
        samples++;
      }
      frames.push({
        ratio: renderer.getPixelRatio(),
        midtones: midtones / samples,
        colors: colors.size,
        complete: gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE,
        error: gl.getError(),
      });
      // Include the exact redraw at the new resolution and the following frame.
      const coveredResize = frames.length >= 3 && frames.at(-2).ratio < initialRatio;
      if (expectResize ? coveredResize || frames.length >= 24 : frames.length === 5) {
        clearTimeout(timeout);
        delete window.__sampleWildlandsFrame;
        window.__simulateSlowFrames = false;
        resolve({ frames, initialRatio });
      }
    };
  });
}

const server = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ executablePath, args });
  const page = await browser.newPage({ viewport: { width: 520, height: 400 } });
  page.setDefaultTimeout(90000);
  await page.addInitScript(observeGameFrames);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => {
    if (/INVALID_FRAMEBUFFER_OPERATION|framebuffer is incomplete/i.test(msg.text())) errors.push(msg.text().slice(0, 220));
  });

  for (const legacy of [false, true]) {
    const label = legacy ? 'high, no float color attachments, older save' : 'high, fresh game';
    if (legacy) await page.addInitScript(simulateLegacyDevice);
    await page.goto(`${base}/wildlands.html?quality=high${legacy ? '' : '&nosave'}`);
    await page.waitForFunction(() => window.__wildlands?.state().quality === 'high');
    await page.getByRole('button', { name: '开始旅程', exact: true }).press('Enter');
    await page.waitForFunction(() => window.__wildlands.state().mode === 'play');
    const state = await page.evaluate(() => {
      const game = window.__wildlands;
      game.skipIntro();
      const { player, timeOfDay, crystals } = game.state();
      return { y: player.y, timeOfDay, wind: crystals.wind };
    });
    assert.ok(Number.isFinite(state.y) && Number.isFinite(state.timeOfDay), `${label}: invalid spawn or time`);
    if (legacy) assert.equal(state.wind, true, 'The older save should retain its wind crystal');
    await page.locator('.wl-hud:not(.is-hidden) .wl-vitals__hearts').waitFor();
    await page.evaluate(() => { window.__wildlands.setHour(10); window.__wildlands.setWeather('clear', 180); });
    const { frames, initialRatio } = await page.evaluate(measurePlayFrames, !legacy);
    // Allow different light levels and palettes while rejecting black frames, whiteouts, and flat clears.
    assert.ok(frames.every(f => f.complete && f.error === 0 && f.midtones > 0.2 && f.colors > 32),
      `${label}: ${JSON.stringify(frames)}`);
    if (!legacy) assert.ok(frames.some(f => f.ratio < initialRatio), 'Expected adaptive resolution to lower the pixel ratio');
    assert.deepEqual(errors, [], label);
    console.log(`Passed ${label} (${frames.length} consecutive frames, at least ${Math.round(100 * Math.min(...frames.map(f => f.midtones)))}% midtones).`);
  }
} finally {
  await browser?.close();
  await server.close();
}
