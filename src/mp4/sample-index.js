import { findBox, findStsd, readBytes, readUint8Array } from './boxes.js';
import {
  UnprovenTimingError,
  readHeaderTimescale,
  readTimingBox,
  readTrackEdit,
} from './timing.js';

export async function buildVideoSampleIndex(file, { maxSamples = 250000 } = {}) {
  const stsdInfo = await findStsd(file, 'vide');
  if (!stsdInfo) return null;

  const { stblOffset, stblEnd, mdiaBody, mdiaEnd } = stsdInfo;

  const mdhd = await findBox(file, mdiaBody, mdiaEnd, 'mdhd');
  let timescale = 24000;
  let timescaleProven = false;
  let duration = 0;
  if (mdhd) {
    const mdhdData = await readBytes(
      file,
      mdhd.offset + mdhd.headerSize,
      Math.min(mdhd.size - mdhd.headerSize, 32),
    );
    const version = mdhdData.byteLength > 0 ? mdhdData.getUint8(0) : -1;
    let parsedTimescale = 0;
    let parsedDuration = 0;
    if (version === 0 && mdhdData.byteLength >= 20) {
      parsedTimescale = mdhdData.getUint32(12);
      parsedDuration = mdhdData.getUint32(16);
    } else if (version === 1 && mdhdData.byteLength >= 32) {
      parsedTimescale = mdhdData.getUint32(20);
      const durHi = mdhdData.getUint32(24);
      const durLo = mdhdData.getUint32(28);
      parsedDuration = durHi * 0x100000000 + durLo;
    }
    if (Number.isSafeInteger(parsedTimescale) && parsedTimescale > 0) {
      timescale = parsedTimescale;
      duration = parsedDuration;
      timescaleProven = true;
    }
  }

  const [stsz, stco, co64, stsc, stts, stss, ctts] = await Promise.all([
    findBox(file, stblOffset, stblEnd, 'stsz'),
    findBox(file, stblOffset, stblEnd, 'stco'),
    findBox(file, stblOffset, stblEnd, 'co64'),
    findBox(file, stblOffset, stblEnd, 'stsc'),
    findBox(file, stblOffset, stblEnd, 'stts'),
    findBox(file, stblOffset, stblEnd, 'stss'),
    findBox(file, stblOffset, stblEnd, 'ctts'),
  ]);

  if (!stsz) return null;
  const stszData = await readUint8Array(
    file,
    stsz.offset + stsz.headerSize,
    stsz.size - stsz.headerSize,
  );
  const stszDV = new DataView(stszData.buffer);
  const defaultSampleSize = stszDV.getUint32(4);
  const sampleCount = stszDV.getUint32(8);
  if (
    !Number.isSafeInteger(maxSamples) ||
    maxSamples < 1 ||
    sampleCount > maxSamples ||
    sampleCount > file.size
  ) {
    throw new RangeError('Video sample index exceeds its allocation limit.');
  }
  if (defaultSampleSize === 0 && sampleCount > Math.floor((stszData.length - 12) / 4)) {
    throw new RangeError('Truncated video sample-size table.');
  }

  const sampleSizes = new Array(sampleCount);
  if (defaultSampleSize > 0) {
    sampleSizes.fill(defaultSampleSize);
  } else {
    for (let i = 0; i < sampleCount; i++) {
      sampleSizes[i] = stszDV.getUint32(12 + i * 4);
    }
  }

  let chunkOffsets;
  if (co64) {
    const co64Data = await readUint8Array(
      file,
      co64.offset + co64.headerSize,
      co64.size - co64.headerSize,
    );
    const co64DV = new DataView(co64Data.buffer);
    const chunkCount = co64DV.getUint32(4);
    if (chunkCount > Math.floor((co64Data.length - 8) / 8))
      throw new RangeError('Truncated 64-bit chunk-offset table.');
    chunkOffsets = new Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      const hi = co64DV.getUint32(8 + i * 8);
      const lo = co64DV.getUint32(12 + i * 8);
      chunkOffsets[i] = hi * 0x100000000 + lo;
    }
  } else if (stco) {
    const stcoData = await readUint8Array(
      file,
      stco.offset + stco.headerSize,
      stco.size - stco.headerSize,
    );
    const stcoDV = new DataView(stcoData.buffer);
    const chunkCount = stcoDV.getUint32(4);
    if (chunkCount > Math.floor((stcoData.length - 8) / 4))
      throw new RangeError('Truncated chunk-offset table.');
    chunkOffsets = new Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = stcoDV.getUint32(8 + i * 4);
    }
  } else {
    return null;
  }

  if (!stsc) return null;
  const stscData = await readUint8Array(
    file,
    stsc.offset + stsc.headerSize,
    stsc.size - stsc.headerSize,
  );
  const stscDV = new DataView(stscData.buffer);
  const stscEntries = stscDV.getUint32(4);

  const sampleOffsets = new Array(sampleCount);
  let sampleIdx = 0;
  for (let e = 0; e < stscEntries && sampleIdx < sampleCount; e++) {
    const firstChunk = stscDV.getUint32(8 + e * 12) - 1;
    const samplesPerChunk = stscDV.getUint32(12 + e * 12);
    const nextFirstChunk =
      e + 1 < stscEntries ? stscDV.getUint32(8 + (e + 1) * 12) - 1 : chunkOffsets.length;

    for (let chunk = firstChunk; chunk < nextFirstChunk && sampleIdx < sampleCount; chunk++) {
      let offset = chunkOffsets[chunk];
      for (let s = 0; s < samplesPerChunk && sampleIdx < sampleCount; s++) {
        sampleOffsets[sampleIdx] = offset;
        offset += sampleSizes[sampleIdx];
        sampleIdx++;
      }
    }
  }

  let sampleDurations;
  if (stts) {
    const sttsData = await readUint8Array(
      file,
      stts.offset + stts.headerSize,
      stts.size - stts.headerSize,
    );
    const sttsDV = new DataView(sttsData.buffer);
    const sttsEntries = sttsDV.getUint32(4);
    sampleDurations = new Array(sampleCount);
    let idx = 0;
    for (let e = 0; e < sttsEntries && idx < sampleCount; e++) {
      const count = sttsDV.getUint32(8 + e * 8);
      const delta = sttsDV.getUint32(12 + e * 8);
      for (let i = 0; i < count && idx < sampleCount; i++) {
        sampleDurations[idx++] = delta;
      }
    }
  }

  const syncSet = new Set();
  if (stss) {
    const stssData = await readUint8Array(
      file,
      stss.offset + stss.headerSize,
      stss.size - stss.headerSize,
    );
    const stssDV = new DataView(stssData.buffer);
    const stssEntries = stssDV.getUint32(4);
    for (let i = 0; i < stssEntries; i++) {
      syncSet.add(stssDV.getUint32(8 + i * 4) - 1);
    }
  }

  let compositionOffsets;
  if (ctts) {
    const cttsData = await readUint8Array(
      file,
      ctts.offset + ctts.headerSize,
      ctts.size - ctts.headerSize,
    );
    const cttsDV = new DataView(cttsData.buffer);
    const cttsEntries = cttsDV.getUint32(4);
    compositionOffsets = new Array(sampleCount).fill(0);
    let idx = 0;
    for (let e = 0; e < cttsEntries && idx < sampleCount; e++) {
      const count = cttsDV.getUint32(8 + e * 8);
      const offset = cttsDV.getInt32(12 + e * 8);
      for (let i = 0; i < count && idx < sampleCount; i++) {
        compositionOffsets[idx++] = offset;
      }
    }
  }

  const samples = new Array(sampleCount);
  let sampleTableDuration = 0;
  let constantSampleDelta = null;
  let sampleTableComplete = Boolean(sampleDurations) && sampleCount > 0;
  let dts = 0;
  for (let i = 0; i < sampleCount; i++) {
    const dur = sampleDurations ? sampleDurations[i] : timescale / 24;
    samples[i] = {
      offset: sampleOffsets[i],
      size: sampleSizes[i],
      isSync: stss ? syncSet.has(i) : true,
      dts,
      duration: dur,
      compositionOffset: compositionOffsets ? compositionOffsets[i] : 0,
    };
    dts += dur;
    if (sampleTableComplete) {
      if (!Number.isSafeInteger(dur) || dur <= 0) {
        sampleTableComplete = false;
      } else {
        sampleTableDuration += dur;
        if (i === 0) constantSampleDelta = dur;
        else if (constantSampleDelta !== dur) constantSampleDelta = null;
      }
    }
  }

  return {
    samples,
    metadata: {
      codec: stsdInfo.codec,
      timescale,
      timescaleProven,
      duration,
      sampleCount,
      presentationStart: await readSampleIndexPresentationStart(file, stsdInfo, timescale, samples),
      sampleTableDuration: sampleTableComplete ? sampleTableDuration : null,
      constantSampleDelta: sampleTableComplete ? constantSampleDelta : null,
    },
  };
}

async function readSampleIndexPresentationStart(file, track, mediaTimescale, samples) {
  try {
    const moov = await findBox(file, 0, file.size, 'moov');
    const mvhdBox = moov
      ? await findBox(file, moov.offset + moov.headerSize, moov.offset + moov.size, 'mvhd')
      : null;
    const movieTimescale = mvhdBox
      ? readHeaderTimescale(await readTimingBox(file, mvhdBox, 16), 'mvhd')
      : null;
    const edit = await readTrackEdit(file, track, movieTimescale, mediaTimescale);
    if (edit) return edit.mediaTime;
  } catch (error) {
    if (!(error instanceof UnprovenTimingError) && !(error instanceof RangeError)) throw error;
  }
  let earliest = Infinity;
  for (const sample of samples) {
    earliest = Math.min(earliest, sample.dts + sample.compositionOffset);
  }
  return Number.isFinite(earliest) ? earliest : 0;
}

export async function buildAudioSampleIndex(file) {
  const stsdInfo = await findStsd(file, 'soun');
  if (!stsdInfo) return null;

  const { stblOffset, stblEnd, mdiaBody, mdiaEnd } = stsdInfo;

  const mdhd = await findBox(file, mdiaBody, mdiaEnd, 'mdhd');
  let timescale = 48000;
  let duration = 0;
  if (mdhd) {
    const mdhdData = await readBytes(
      file,
      mdhd.offset + mdhd.headerSize,
      Math.min(mdhd.size - mdhd.headerSize, 32),
    );
    const version = mdhdData.getUint8(0);
    if (version === 0) {
      timescale = mdhdData.getUint32(12);
      duration = mdhdData.getUint32(16);
    } else {
      timescale = mdhdData.getUint32(20);
      const durHi = mdhdData.getUint32(24);
      const durLo = mdhdData.getUint32(28);
      duration = durHi * 0x100000000 + durLo;
    }
  }

  const [stsz, stco, co64, stsc] = await Promise.all([
    findBox(file, stblOffset, stblEnd, 'stsz'),
    findBox(file, stblOffset, stblEnd, 'stco'),
    findBox(file, stblOffset, stblEnd, 'co64'),
    findBox(file, stblOffset, stblEnd, 'stsc'),
  ]);

  if (!stsz) return null;
  const stszData = await readUint8Array(
    file,
    stsz.offset + stsz.headerSize,
    stsz.size - stsz.headerSize,
  );
  const stszDV = new DataView(stszData.buffer);
  const defaultSampleSize = stszDV.getUint32(4);
  const sampleCount = stszDV.getUint32(8);

  const sampleSizes = new Array(sampleCount);
  if (defaultSampleSize > 0) {
    sampleSizes.fill(defaultSampleSize);
  } else {
    for (let i = 0; i < sampleCount; i++) {
      sampleSizes[i] = stszDV.getUint32(12 + i * 4);
    }
  }

  let chunkOffsets;
  if (co64) {
    const co64Data = await readUint8Array(
      file,
      co64.offset + co64.headerSize,
      co64.size - co64.headerSize,
    );
    const co64DV = new DataView(co64Data.buffer);
    const chunkCount = co64DV.getUint32(4);
    chunkOffsets = new Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      const hi = co64DV.getUint32(8 + i * 8);
      const lo = co64DV.getUint32(12 + i * 8);
      chunkOffsets[i] = hi * 0x100000000 + lo;
    }
  } else if (stco) {
    const stcoData = await readUint8Array(
      file,
      stco.offset + stco.headerSize,
      stco.size - stco.headerSize,
    );
    const stcoDV = new DataView(stcoData.buffer);
    const chunkCount = stcoDV.getUint32(4);
    chunkOffsets = new Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = stcoDV.getUint32(8 + i * 4);
    }
  } else {
    return null;
  }

  if (!stsc) return null;
  const stscData = await readUint8Array(
    file,
    stsc.offset + stsc.headerSize,
    stsc.size - stsc.headerSize,
  );
  const stscDV = new DataView(stscData.buffer);
  const stscEntries = stscDV.getUint32(4);

  const sampleOffsets = new Array(sampleCount);
  let sampleIdx = 0;
  for (let e = 0; e < stscEntries && sampleIdx < sampleCount; e++) {
    const firstChunk = stscDV.getUint32(8 + e * 12) - 1;
    const samplesPerChunk = stscDV.getUint32(12 + e * 12);
    const nextFirstChunk =
      e + 1 < stscEntries ? stscDV.getUint32(8 + (e + 1) * 12) - 1 : chunkOffsets.length;

    for (let chunk = firstChunk; chunk < nextFirstChunk && sampleIdx < sampleCount; chunk++) {
      let offset = chunkOffsets[chunk];
      for (let s = 0; s < samplesPerChunk && sampleIdx < sampleCount; s++) {
        sampleOffsets[sampleIdx] = offset;
        offset += sampleSizes[sampleIdx];
        sampleIdx++;
      }
    }
  }

  const samples = new Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = {
      offset: sampleOffsets[i],
      size: sampleSizes[i],
    };
  }

  return {
    samples,
    metadata: {
      codec: stsdInfo.codec,
      timescale,
      duration,
      sampleCount,
    },
  };
}

export async function readAccessUnit(file, sample, nalLengthSize) {
  const raw = await readUint8Array(file, sample.offset, sample.size);

  const startCode = new Uint8Array([0, 0, 0, 1]);
  const nals = [];
  let totalSize = 0;
  let pos = 0;

  while (pos + nalLengthSize <= raw.length) {
    let nalLen = 0;
    for (let i = 0; i < nalLengthSize; i++) {
      nalLen = (nalLen << 8) | raw[pos + i];
    }
    pos += nalLengthSize;

    if (nalLen <= 0 || pos + nalLen > raw.length) break;

    nals.push(raw.subarray(pos, pos + nalLen));
    totalSize += 4 + nalLen;
    pos += nalLen;
  }

  const annexB = new Uint8Array(totalSize);
  let offset = 0;
  for (const nal of nals) {
    annexB.set(startCode, offset);
    offset += 4;
    annexB.set(nal, offset);
    offset += nal.length;
  }

  return annexB;
}

export async function extractAudioAsMP4(file) {
  const audioInfo = await findStsd(file, 'soun');
  if (!audioInfo) return null;

  return file.arrayBuffer();
}
