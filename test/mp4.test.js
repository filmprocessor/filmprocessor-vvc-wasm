import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildVideoSampleIndex, parseVVCC, readAccessUnit } from '../src/mp4-demuxer.js';
const fixture = new URL('./fixtures/gradient-audio.mp4', import.meta.url);
test('synthetic MP4 exposes 840 timed VVC access units and configuration', async () => {
  const file = new Blob([await readFile(fixture)]);
  const index = await buildVideoSampleIndex(file);
  const config = await parseVVCC(file);
  assert.equal(index.samples.length, 840);
  assert.equal(index.metadata.codec, 'vvc1');
  assert.ok(index.metadata.timescaleProven);
  assert.ok(config.configNALs.length > 0);
  assert.equal(index.metadata.sampleTableDuration / index.metadata.timescale, 35);
  const au = await readAccessUnit(file, index.samples[0], config.nalLengthSize);
  assert.deepEqual([...au.slice(0, 4)], [0, 0, 0, 1]);
});
test('a malicious sample count is refused before index allocation', async () => {
  const bytes = Buffer.from(await readFile(fixture));
  const stsz = bytes.indexOf(Buffer.from('stsz'));
  assert.ok(stsz > 0);
  bytes.writeUInt32BE(0x7fffffff, stsz + 12);
  await assert.rejects(buildVideoSampleIndex(new Blob([bytes])), /allocation limit/);
});
