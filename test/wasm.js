import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createVVCDecoder, splitAnnexB, yuv420ToRGBA } from '../src/index.js';
const wasmBinary = await readFile(new URL('../dist/vvdec.wasm', import.meta.url));
const input = await readFile(new URL('./fixtures/gradient-64x64.vvc', import.meta.url));
test('real Wasm decodes a synthetic sequence, drains delayed frames and preserves copied output', async () => {
  const decoder = await createVVCDecoder({ wasmBinary });
  const frames = [];
  try {
    for (const nal of splitAnnexB(input)) {
      const frame = decoder.decodeAccessUnit(nal);
      if (frame) frames.push(frame);
    }
    for (let n = 0; n < 20; n++) {
      const frame = decoder.flushFrame();
      if (!frame) break;
      frames.push(frame);
    }
    assert.equal(frames.length, 4);
    assert.match(decoder.version, /2\.3/);
    for (const f of frames) {
      assert.equal(f.width, 64);
      assert.equal(f.height, 64);
      assert.ok([8, 10].includes(f.bitDepth));
      assert.equal(f.yPlane.length, 4096);
      assert.equal(f.uPlane.length, 1024);
    }
    const means = frames.map(
      (f) => f.yPlane.reduce((a, b) => a + b, 0) / 4096 / 2 ** (f.bitDepth - 8),
    );
    for (let i = 0; i < 4; i++)
      assert.ok(Math.abs(means[i] - (95 + i * 16)) < 3, `frame ${i} luma mean ${means[i]}`);
    assert.equal(yuv420ToRGBA(frames[0], { matrix: 'bt709' }).length, 16384);
    assert.equal(decoder.flushFrame(), null);
  } finally {
    decoder.destroy();
    decoder.destroy();
  }
});
