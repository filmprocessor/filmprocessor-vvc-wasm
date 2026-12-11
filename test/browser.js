import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { launchSilentBrowser } from '../tools/fp-browser-safety.mjs';
import { serve } from './server.js';
test('the browser preview decodes and draws all synthetic frames', { timeout: 30000 }, async () => {
  const files = {};
  for (const name of ['examples/preview.html', 'src/index.js', 'dist/vvdec.js', 'dist/vvdec.wasm'])
    files['/' + name] = new URL('../' + name, import.meta.url);
  const server = await serve(files);
  let browser;
  try {
    browser = await launchSilentBrowser(chromium);
    const page = await browser.newPage();
    await page.goto(server.origin + '/examples/preview.html');
    await page.locator('#file').setInputFiles({
      name: 'synthetic.vvc',
      mimeType: 'application/octet-stream',
      buffer: await readFile(new URL('./fixtures/gradient-64x64.vvc', import.meta.url)),
    });
    await page.locator('#play').click();
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Finished: 4 frames',
    );
    const image = await page.locator('canvas').evaluate((c) => ({
      width: c.width,
      height: c.height,
      pixel: [...c.getContext('2d').getImageData(32, 32, 1, 1).data],
    }));
    assert.equal(image.width, 64);
    assert.equal(image.height, 64);
    assert.ok(image.pixel[0] > 0 && image.pixel[0] < 255);
    assert.equal(image.pixel[3], 255);
  } finally {
    await browser?.close();
    await server.close();
  }
});
