import { findBox, findStsd, iterateBoxes, readBytes, readUint8Array } from './boxes.js';
import { decodeVvcPictureFormat } from './picture-format.js';
import { resolveConstantFrameTiming } from './timing.js';
import { buildVideoSampleIndex } from './sample-index.js';

export async function probeMP4Codec(file) {
  try {
    const stsd = await findStsd(file, 'vide');
    if (!stsd) return null;
    return stsd.codec;
  } catch (e) {
    console.warn('[MP4Demuxer] probeMP4Codec error:', e);
    return null;
  }
}

export async function parseVVCC(file) {
  const stsdInfo = await findStsd(file, 'vide');
  if (!stsdInfo || (stsdInfo.codec !== 'vvc1' && stsdInfo.codec !== 'vvi1')) return null;

  const entryBodyStart = stsdInfo.offset + 8 + 78;
  const entryEnd = stsdInfo.offset + stsdInfo.size;

  const vvcC = await findBox(file, entryBodyStart, entryEnd, 'vvcC');
  if (!vvcC) {
    console.warn('[MP4Demuxer] vvcC box not found in sample entry');
    return null;
  }

  const d = await readUint8Array(file, vvcC.offset + vvcC.headerSize, vvcC.size - vvcC.headerSize);
  if (d.length < 6) return null;

  let recordStart = 0;
  if ((d[0] & 0xf8) !== 0xf8) {
    recordStart = 4;
  }

  if (recordStart + 2 > d.length) return null;

  const byte0 = d[recordStart];
  const nalLengthSize = ((byte0 >> 1) & 0x03) + 1;
  const ptlPresentFlag = byte0 & 1;

  const pictureFormat = decodeVvcPictureFormat(d);

  let offset = recordStart + 1;

  if (ptlPresentFlag) {
    if (offset + 3 > d.length) return null;

    const b2 = d[offset + 1];
    const numSublayers = (b2 >> 4) & 0x07;
    offset += 2;

    offset += 1;

    if (offset >= d.length) return null;
    const numBytesConstraintInfo = d[offset] & 0x3f;
    offset += 1;

    offset += 1;

    offset += 1;

    offset += numBytesConstraintInfo;

    if (numSublayers > 1) {
      if (offset >= d.length) return null;
      const sublayerByte = d[offset];
      offset += 1;

      for (let i = numSublayers - 2; i >= 0; i--) {
        if ((sublayerByte >> (7 - (numSublayers - 2 - i))) & 1) {
          offset += 1;
        }
      }
    }

    if (offset >= d.length) return null;
    const numSubProfiles = d[offset];
    offset += 1;

    offset += numSubProfiles * 4;

    offset += 6;
  }

  if (offset >= d.length) {
    console.warn('[MP4Demuxer] vvcC parse: ran past end before NAL arrays');
    return null;
  }

  const numArrays = d[offset++];
  const nalArrays = [];

  for (let a = 0; a < numArrays && offset + 3 <= d.length; a++) {
    offset++;

    if (offset + 2 > d.length) break;
    const numNalus = (d[offset] << 8) | d[offset + 1];
    offset += 2;

    for (let n = 0; n < numNalus && offset + 2 <= d.length; n++) {
      const nalLength = (d[offset] << 8) | d[offset + 1];
      offset += 2;

      if (offset + nalLength <= d.length) {
        nalArrays.push(d.slice(offset, offset + nalLength));
        offset += nalLength;
      }
    }
  }

  if (nalArrays.length === 0) {
    console.warn('[MP4Demuxer] vvcC: no NAL units found in', numArrays, 'arrays');
    return null;
  }

  const startCode = new Uint8Array([0, 0, 0, 1]);
  let totalSize = 0;
  for (const nal of nalArrays) {
    totalSize += 4 + nal.length;
  }

  const configNALs = new Uint8Array(totalSize);
  let pos = 0;
  for (const nal of nalArrays) {
    configNALs.set(startCode, pos);
    pos += 4;
    configNALs.set(nal, pos);
    pos += nal.length;
  }

  return {
    configNALs,
    nalLengthSize,
    numConfigNALs: nalArrays.length,
    pictureFormat,
  };
}

export async function getTrackMetadata(file) {
  const stsdInfo = await findStsd(file, 'vide');
  if (!stsdInfo) return null;

  const entryData = await readBytes(file, stsdInfo.offset + 8, 78);
  const width = entryData.getUint16(24);
  const height = entryData.getUint16(26);

  const mdiaBody = stsdInfo.mdiaBody;
  const mdiaEnd = stsdInfo.mdiaEnd;

  const mdhd = await findBox(file, mdiaBody, mdiaEnd, 'mdhd');
  let timescale = 24000;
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

  const sampleIndex = await buildVideoSampleIndex(file);
  const sampleCount = sampleIndex ? sampleIndex.samples.length : 0;
  const durationSec = duration / timescale;
  const frameRate = sampleCount > 0 && durationSec > 0 ? sampleCount / durationSec : 24;

  return {
    codec: stsdInfo.codec,
    width,
    height,
    frameRate,
    duration: durationSec,
    timescale,
    sampleCount,
  };
}

export async function getLightweightTrackMetadata(file) {
  const stsdInfo = await findStsd(file, 'vide');
  if (!stsdInfo) return null;

  const entryData = await readBytes(file, stsdInfo.offset + 8, 78);
  const width = entryData.getUint16(24);
  const height = entryData.getUint16(26);

  const mdhd = await findBox(file, stsdInfo.mdiaBody, stsdInfo.mdiaEnd, 'mdhd');
  let timescale = 24000;
  let timescaleProven = false;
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
    timescaleProven = Number.isSafeInteger(timescale) && timescale > 0;
  }

  let sampleCount = 0;
  const stsz = await findBox(file, stsdInfo.stblOffset, stsdInfo.stblEnd, 'stsz');
  if (stsz && stsz.size - stsz.headerSize >= 12) {
    const stszData = await readBytes(file, stsz.offset + stsz.headerSize, 12);
    sampleCount = stszData.getUint32(8);
  }

  let sttsDuration = 0;
  let sttsSampleCount = 0;
  let sttsEntryCount = 0;
  let parsedSttsEntries = 0;
  let constantSampleDelta = null;
  let constantSampleDeltaProven = true;
  const stts = await findBox(file, stsdInfo.stblOffset, stsdInfo.stblEnd, 'stts');
  if (stts && stts.size - stts.headerSize >= 8) {
    const header = await readBytes(file, stts.offset + stts.headerSize, 8);
    sttsEntryCount = header.getUint32(4);
    const entriesBytes = Math.min(stts.size - stts.headerSize - 8, sttsEntryCount * 8, 512 * 1024);
    if (entriesBytes > 0) {
      const entries = await readBytes(file, stts.offset + stts.headerSize + 8, entriesBytes);
      parsedSttsEntries = Math.floor(entriesBytes / 8);
      for (let index = 0; index < parsedSttsEntries; index += 1) {
        const entryOffset = index * 8;
        const count = entries.getUint32(entryOffset);
        const delta = entries.getUint32(entryOffset + 4);
        sttsSampleCount += count;
        sttsDuration += count * delta;
        if (!count || !delta) {
          constantSampleDeltaProven = false;
        } else if (constantSampleDelta === null) {
          constantSampleDelta = delta;
        } else if (delta !== constantSampleDelta) {
          constantSampleDeltaProven = false;
        }
      }
    }
  }

  const { sampleCountProven, frameRateProven, frameRateNumerator, frameRateDenominator } =
    resolveConstantFrameTiming({
      timescale,
      timescaleProven,
      sampleCount,
      sttsSampleCount,
      sttsEntryCount,
      parsedSttsEntries,
      constantSampleDelta,
      constantSampleDeltaProven,
    });

  if (!sampleCount && sttsSampleCount) {
    sampleCount = sttsSampleCount;
  }
  if (!duration && sttsDuration) {
    duration = sttsDuration;
  }

  const durationSec = timescale > 0 ? duration / timescale : 0;
  const frameRateAveraged = !frameRateProven && sampleCount > 0 && durationSec > 0;
  const frameRate = frameRateProven
    ? frameRateNumerator / frameRateDenominator
    : frameRateAveraged
      ? sampleCount / durationSec
      : 24;

  return {
    codec: stsdInfo.codec,
    width,
    height,
    frameRate,
    duration: durationSec,
    timescale,
    sampleCount,
    frameRateProven,
    frameRateAveraged,
    frameRateNumerator,
    frameRateDenominator,
    sampleCountProven,
  };
}

function buildCodecString(baseCodec, descView, fourCC) {
  try {
    if (baseCodec === 'h264' && descView.byteLength >= 4) {
      const profile = descView.getUint8(1);
      const compat = descView.getUint8(2);
      const level = descView.getUint8(3);
      return `${fourCC}.${profile.toString(16).padStart(2, '0')}${compat.toString(16).padStart(2, '0')}${level.toString(16).padStart(2, '0')}`;
    }
    if (baseCodec === 'h265' && descView.byteLength >= 13) {
      const profileIdc = descView.getUint8(1) & 0x1f;
      const levelIdc = descView.getUint8(12);
      return `${fourCC}.${profileIdc}.4.L${levelIdc}.B0`;
    }
    if (baseCodec === 'vp9') return 'vp09.00.10.08';
    if (baseCodec === 'av1' && descView.byteLength >= 4) {
      const byte1 = descView.getUint8(1);
      const seqProfile = (byte1 >> 5) & 0x07;
      const seqLevel = byte1 & 0x1f;
      return `av01.${seqProfile}.${String(seqLevel).padStart(2, '0')}M.08`;
    }
  } catch {
    return null;
  }
  return null;
}

export async function getCodecDescription(file) {
  const stsdInfo = await findStsd(file, 'vide');
  if (!stsdInfo) return null;

  const codecMap = {
    avc1: 'h264',
    avc3: 'h264',
    avc2: 'h264',
    avc4: 'h264',
    hev1: 'h265',
    hvc1: 'h265',
    vp09: 'vp9',
    av01: 'av1',
  };
  const baseCodec = codecMap[stsdInfo.codec];
  if (!baseCodec) return null;

  const entryData = await readBytes(file, stsdInfo.offset + 8, 78);
  const width = entryData.getUint16(24);
  const height = entryData.getUint16(26);

  const descBoxTypes =
    {
      h264: ['avcC'],
      h265: ['hvcC', 'lhvC'],
      vp9: ['vpcC'],
      av1: ['av1C'],
    }[baseCodec] || [];

  const subBoxStart = stsdInfo.offset + 86;
  const entryEnd = stsdInfo.offset + stsdInfo.size;

  let description = null;
  let codecString = null;

  for await (const box of iterateBoxes(file, subBoxStart, entryEnd)) {
    if (descBoxTypes.includes(box.type)) {
      const descSize = box.size - box.headerSize;
      if (descSize > 0) {
        const descData = await readUint8Array(file, box.offset + box.headerSize, descSize);
        description = descData.buffer;
        codecString = buildCodecString(baseCodec, new DataView(description), stsdInfo.codec);
      }
      break;
    }
  }

  if (!codecString) {
    const fallbacks = {
      h264: `${stsdInfo.codec}.640028`,
      h265: 'hvc1.1.6.L120.B0',
      vp9: 'vp09.00.10.08',
      av1: 'av01.0.08M.08',
    };
    codecString = fallbacks[baseCodec] || stsdInfo.codec;
  }

  return { codec: stsdInfo.codec, baseCodec, codecString, description, width, height };
}

export async function readVideoDisplayGeometry(file) {
  const stsdInfo = await findStsd(file, 'vide');
  if (!stsdInfo) return null;

  let rotation = 0;
  const tkhd = await findBox(file, stsdInfo.trakBody, stsdInfo.trakEnd, 'tkhd');
  if (tkhd) {
    const body = await readBytes(
      file,
      tkhd.offset + tkhd.headerSize,
      Math.min(tkhd.size - tkhd.headerSize, 92),
    );
    const matrixOffset = body.getUint8(0) === 1 ? 52 : 40;
    if (body.byteLength >= matrixOffset + 16) {
      const [a, b, c, d] = [0, 1, 3, 4].map(
        (index) => body.getInt32(matrixOffset + index * 4) / 65536,
      );
      rotation =
        { '1,0,0,1': 0, '0,1,-1,0': 90, '-1,0,0,-1': 180, '0,-1,1,0': 270 }[
          `${a},${b},${c},${d}`
        ] ?? null;
    }
  }

  let pixelAspect = null;
  let cleanAperture = false;
  const entryEnd = stsdInfo.offset + stsdInfo.size;
  const extensionsStart = stsdInfo.offset + 8 + 78;
  if (extensionsStart < entryEnd) {
    for await (const box of iterateBoxes(file, extensionsStart, entryEnd)) {
      if (box.type === 'pasp' && box.size - box.headerSize >= 8) {
        const pasp = await readBytes(file, box.offset + box.headerSize, 8);
        pixelAspect = { h: pasp.getUint32(0), v: pasp.getUint32(4) };
      } else if (box.type === 'clap') {
        cleanAperture = true;
      }
    }
  }

  return { rotation, pixelAspect, cleanAperture };
}
