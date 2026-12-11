import test from 'node:test';
import assert from 'node:assert/strict';
import { createVVCDecoder, splitAnnexB, yuv420ToRGBA } from '../src/index.js';
function fake() {
  const memory = new ArrayBuffer(8192);
  let freed = 0,
    destroyed = 0,
    decoded = 0;
  const functions = {
    create: () => 1,
    get_version: () => 'test',
    decode_au: () => {
      decoded++;
      return 1;
    },
    flush: () => 1,
    destroy: () => destroyed++,
    get_frame_width: () => 2,
    get_frame_height: () => 2,
    get_frame_bitdepth: () => 8,
    get_frame_colorformat: () => 1,
    get_frame_data: (_, p) => [128, 256, 384][p],
    get_frame_stride: (_, p) => (p ? 2 : 4),
    get_frame_bytes_per_sample: () => 1,
  };
  const module = {
    HEAPU8: new Uint8Array(memory),
    HEAPU16: new Uint16Array(memory),
    _malloc: () => 1024,
    _free: () => freed++,
    cwrap: (n) => functions[n.replace('vvdec_wasm_', '')],
  };
  module.HEAPU8.set([16, 235, 0, 0, 81, 145], 128);
  module.HEAPU8[256] = 128;
  module.HEAPU8[384] = 128;
  return { module, stats: () => ({ freed, destroyed, decoded }) };
}
test('frames are owned copies, stride is respected, and destroy is idempotent', async () => {
  const f = fake(),
    d = await createVVCDecoder({ moduleFactory: async () => f.module });
  const frame = d.decodeAccessUnit(new Uint8Array([0, 0, 1, 0]));
  assert.deepEqual([...frame.yPlane], [16, 235, 81, 145]);
  f.module.HEAPU8[128] = 99;
  assert.equal(frame.yPlane[0], 16);
  assert.equal(d.flushFrame(), null);
  assert.equal(d.flushFrame(), null);
  assert.throws(() => d.decodeAccessUnit(new Uint8Array([1])), /flushing/);
  d.destroy();
  d.destroy();
  assert.throws(() => d.flushFrame(), /destroyed/);
  assert.deepEqual(f.stats(), { freed: 1, destroyed: 1, decoded: 1 });
});
test('invalid input is refused before allocating', async () => {
  const f = fake(),
    d = await createVVCDecoder({ moduleFactory: async () => f.module });
  assert.throws(() => d.decodeAccessUnit(new Uint8Array()), /Expected/);
  assert.throws(() => d.decodeAccessUnit([1]), /Expected/);
  d.destroy();
  assert.equal(f.stats().freed, 0);
});
test('Annex-B splitter preserves 3 and 4 byte prefixes', () => {
  const x = new Uint8Array([0, 0, 0, 1, 1, 2, 0, 0, 1, 3, 4]);
  assert.deepEqual(
    [...splitAnnexB(x)].map((x) => [...x]),
    [
      [0, 0, 0, 1, 1, 2],
      [0, 0, 1, 3, 4],
    ],
  );
  assert.throws(() => [...splitAnnexB(new Uint8Array([2, 3]))], /start code/);
});
test('preview conversion maps limited-range 8 and 10 bit black and white', () => {
  for (const bitDepth of [8, 10]) {
    const scale = 2 ** (bitDepth - 8),
      frame = {
        width: 2,
        height: 2,
        bitDepth,
        yPlane: new Uint16Array([16, 235, 16, 235].map((x) => x * scale)),
        uPlane: new Uint16Array([128 * scale]),
        vPlane: new Uint16Array([128 * scale]),
      };
    assert.deepEqual(
      [...yuv420ToRGBA(frame, { matrix: 'bt709' })],
      [0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255],
    );
    assert.throws(() => yuv420ToRGBA(frame), /Choose/);
  }
});
