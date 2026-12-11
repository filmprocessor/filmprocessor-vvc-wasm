import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { launchSilentBrowser } from '../tools/fp-browser-safety.mjs';
import { serve } from './server.js';

test(
  'MP4 VVC playback produces sound, follows the audio clock and seeks in both directions',
  { timeout: 90000 },
  async () => {
    const files = {};
    for (const name of [
      'examples/player.html',
      'src/player.js',
      'src/index.js',
      'src/mp4-demuxer.js',
      'src/mp4/boxes.js',
      'src/mp4/audio-tracks.js',
      'src/mp4/picture-format.js',
      'src/mp4/timing.js',
      'src/mp4/sample-index.js',
      'src/mp4/track-metadata.js',
      'node_modules/@filmprocessor/audio-streams/src/index.js',
      'node_modules/@filmprocessor/audio-streams/src/audio-source.js',
      'node_modules/@filmprocessor/audio-streams/src/waveform.js',
      'node_modules/@filmprocessor/audio-streams/src/resampler.js',
      'node_modules/@filmprocessor/audio-streams/src/wave-writer.js',
      'dist/vvdec.js',
      'dist/vvdec.wasm',
    ])
      files['/' + name] = new URL('../' + name, import.meta.url);
    const server = await serve(files);
    const browser = await launchSilentBrowser(chromium);
    const fixture = await readFile(new URL('./fixtures/gradient-audio.mp4', import.meta.url));
    try {
      for (let run = 0; run < 5; run++) {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(server.origin + '/examples/player.html');
        await page
          .locator('#file')
          .setInputFiles({ name: 'synthetic.mp4', mimeType: 'video/mp4', buffer: fixture });
        await page.locator('#load').click();
        await page.waitForFunction(() => window.demoPlayer, { timeout: 20000 });
        const loaded = await page.evaluate(() => ({
          channels: window.demoPlayer.audioChannels,
          rate: window.demoPlayer.audioSampleRate,
          duration: window.demoPlayer.duration,
          pixel: [
            ...document.querySelector('canvas').getContext('2d').getImageData(32, 32, 1, 1).data,
          ],
        }));
        assert.equal(loaded.channels, 2);
        assert.equal(loaded.rate, 48000);
        assert.ok(loaded.duration >= 34.9 && loaded.duration < 35.2);
        assert.equal(loaded.pixel[3], 255);
        await page.locator('#play').click();
        await page.waitForFunction(() => window.demoPlayer.currentTime > 0.25);
        const signal = await page.evaluate(() => {
          const samples = new Float32Array(window.demoPlayer.audioAnalyser.fftSize);
          window.demoPlayer.audioAnalyser.getFloatTimeDomainData(samples);
          return Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length);
        });
        assert.ok(signal > 0.01, `No decoded audio signal: ${signal}`);
        if (run === 0) {
          const observations = [];
          for (let i = 0; i < 6; i++) {
            await page.waitForTimeout(5000);
            observations.push(
              await page.evaluate(() => ({
                time: window.demoPlayer.currentTime,
                frame: window.demoPlayer.lastFrameTime,
                playing: window.demoPlayer.playing,
              })),
            );
          }
          for (let i = 0; i < observations.length; i++) {
            const observation = observations[i];
            assert.ok(observation.playing);
            assert.ok(observation.time - observation.frame < 0.25, JSON.stringify(observation));
            if (i) assert.ok(observation.time > observations[i - 1].time + 4);
          }
          await page.locator('#play').click();
          const paused = await page.evaluate(() => window.demoPlayer.currentTime);
          await page.waitForTimeout(250);
          assert.equal(await page.evaluate(() => window.demoPlayer.currentTime), paused);
          await page.locator('#back').click();
          await page.waitForFunction((time) => window.demoPlayer.currentTime < time - 9, paused);
          await page.locator('#back').click();
          await page.waitForFunction(() => window.demoPlayer.currentTime < 12);
          await page.locator('#forward').click();
          await page.waitForFunction(() => window.demoPlayer.currentTime > 19);
          await page.locator('#play').click();
          await page.waitForFunction(
            () => window.demoPlayer.playing && window.demoPlayer.currentTime > 21,
          );
        }
        await page.locator('#close').click();
        await page.waitForFunction(() => window.demoPlayer === null);
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally {
      await browser.close();
      await server.close();
    }
  },
);

test('six-channel AAC remains six non-silent decoded channels', { timeout: 30000 }, async () => {
  const files = {};
  for (const name of [
    'examples/player.html',
    'src/player.js',
    'src/index.js',
    'src/mp4-demuxer.js',
    'src/mp4/boxes.js',
    'src/mp4/audio-tracks.js',
    'src/mp4/picture-format.js',
    'src/mp4/timing.js',
    'src/mp4/sample-index.js',
    'src/mp4/track-metadata.js',
    'node_modules/@filmprocessor/audio-streams/src/index.js',
    'node_modules/@filmprocessor/audio-streams/src/audio-source.js',
    'node_modules/@filmprocessor/audio-streams/src/waveform.js',
    'node_modules/@filmprocessor/audio-streams/src/resampler.js',
    'node_modules/@filmprocessor/audio-streams/src/wave-writer.js',
    'dist/vvdec.js',
    'dist/vvdec.wasm',
  ])
    files['/' + name] = new URL('../' + name, import.meta.url);
  const server = await serve(files);
  const browser = await launchSilentBrowser(chromium);
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      const Native = window.AudioContext;
      window.AudioContext = class extends Native {
        createBuffer(...args) {
          const buffer = super.createBuffer(...args);
          window.decodedTestBuffer = buffer;
          return buffer;
        }
      };
    });
    await page.goto(server.origin + '/examples/player.html');
    await page.locator('#file').setInputFiles({
      name: 'surround.mp4',
      mimeType: 'video/mp4',
      buffer: await readFile(new URL('./fixtures/gradient-surround.mp4', import.meta.url)),
    });
    await page.locator('#load').click();
    await page.waitForFunction(() => window.demoPlayer);
    const decoded = await page.evaluate(() => ({
      channels: window.demoPlayer.audioChannels,
      levels: Array.from({ length: window.decodedTestBuffer.numberOfChannels }, (_, ch) => {
        const pcm = window.decodedTestBuffer.getChannelData(ch);
        return Math.sqrt(pcm.reduce((sum, x) => sum + x * x, 0) / pcm.length);
      }),
    }));
    assert.equal(decoded.channels, 6);
    assert.ok(
      decoded.levels.every((level) => level > 0.02),
      JSON.stringify(decoded.levels),
    );
    await page.locator('#play').click();
    await page.waitForFunction(() => window.demoPlayer.currentTime > 0.3);
    await page.locator('#close').click();
    await page.waitForFunction(() => window.demoPlayer === null);
  } finally {
    await browser.close();
    await server.close();
  }
});
