import { findAllBoxes, findAllStsd, findBox, readBytes, readUint8Array } from './boxes.js';

const COLOUR_PRIMARIES_LABELS = {
  1: 'BT.709',
  4: 'BT.470M',
  5: 'BT.601 (PAL)',
  6: 'BT.601 (NTSC)',
  7: 'SMPTE 240M',
  8: 'Film',
  9: 'BT.2020',
  10: 'SMPTE 428 (XYZ)',
  11: 'DCI-P3',
  12: 'Display P3',
  22: 'EBU Tech 3213-E',
};

const TRANSFER_LABELS = {
  1: 'BT.709',
  4: 'Gamma 2.2',
  5: 'Gamma 2.8',
  6: 'BT.601',
  7: 'SMPTE 240M',
  8: 'Linear',
  11: 'IEC 61966-2-4',
  12: 'BT.1361',
  13: 'sRGB',
  14: 'BT.2020 10-bit',
  15: 'BT.2020 12-bit',
  16: 'PQ',
  17: 'SMPTE 428',
  18: 'HLG',
};

const CHROMA_BY_IDC = ['4:0:0', '4:2:0', '4:2:2', '4:4:4'];

const PRORES_PICTURE_FORMATS = {
  apco: { chroma: '4:2:2', bitDepth: 10 },
  apcs: { chroma: '4:2:2', bitDepth: 10 },
  apcn: { chroma: '4:2:2', bitDepth: 10 },
  apch: { chroma: '4:2:2', bitDepth: 10 },
  ap4h: { chroma: '4:4:4', bitDepth: 12 },
  ap4x: { chroma: '4:4:4', bitDepth: 12 },
};

const AVC_HIGH_FAMILY_PROFILES = new Set([
  44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244,
]);

const CONFIG_BOX_BY_SAMPLE_ENTRY = {
  avc1: 'avcC',
  avc2: 'avcC',
  avc3: 'avcC',
  avc4: 'avcC',
  hvc1: 'hvcC',
  hev1: 'hvcC',
  dvh1: 'hvcC',
  dvhe: 'hvcC',
  av01: 'av1C',
  vp09: 'vpcC',
  vp08: 'vpcC',
  vvc1: 'vvcC',
  vvi1: 'vvcC',
};

export function describeColourPrimaries(code) {
  if (!Number.isInteger(code) || code === 0 || code === 2 || code === 3) return null;
  return COLOUR_PRIMARIES_LABELS[code] || `Primaries ${code}`;
}

export function classifyDynamicRange(code) {
  if (!Number.isInteger(code) || code === 0 || code === 2 || code === 3) return null;
  if (code === 16) return { dynamicRange: 'HDR', transferLabel: 'PQ' };
  if (code === 18) return { dynamicRange: 'HDR', transferLabel: 'HLG' };
  return { dynamicRange: 'SDR', transferLabel: TRANSFER_LABELS[code] || `Transfer ${code}` };
}

export function decodeColourInformation(bytes) {
  if (!bytes || bytes.length < 4) return null;
  const colourType = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (colourType !== 'nclx' && colourType !== 'nclc') {
    return { colourType, primaries: null, transfer: null, matrix: null, fullRange: null };
  }
  if (bytes.length < 10) return null;
  return {
    colourType,
    primaries: (bytes[4] << 8) | bytes[5],
    transfer: (bytes[6] << 8) | bytes[7],
    matrix: (bytes[8] << 8) | bytes[9],
    fullRange: colourType === 'nclx' && bytes.length >= 11 ? (bytes[10] & 0x80) !== 0 : null,
  };
}

export function decodeHevcPictureFormat(bytes) {
  if (!bytes || bytes.length < 19 || bytes[0] !== 1) return null;
  if ((bytes[16] & 0xfc) !== 0xfc) return null;
  if ((bytes[17] & 0xf8) !== 0xf8) return null;
  if ((bytes[18] & 0xf8) !== 0xf8) return null;
  return {
    bitDepth: (bytes[17] & 0x07) + 8,
    chroma: CHROMA_BY_IDC[bytes[16] & 0x03] || null,
    source: 'hvcC',
  };
}

function findVvcRecordStart(bytes) {
  if (!bytes || bytes.length < 1) return -1;
  if ((bytes[0] & 0xf8) === 0xf8) return 0;
  if (bytes.length > 4 && (bytes[4] & 0xf8) === 0xf8) return 4;
  return -1;
}

export function decodeVvcPictureFormat(bytes) {
  const start = findVvcRecordStart(bytes);
  if (start < 0 || start + 4 > bytes.length) return null;

  if ((bytes[start] & 0x01) === 0) return null;

  const chromaIdc = bytes[start + 2] & 0x03;

  if ((bytes[start + 3] & 0x1f) !== 0x1f) return null;

  return {
    bitDepth: ((bytes[start + 3] >> 5) & 0x07) + 8,
    chroma: CHROMA_BY_IDC[chromaIdc] || null,
    source: 'vvcC',
  };
}

export function decodeAv1PictureFormat(bytes) {
  if (!bytes || bytes.length < 3) return null;
  if ((bytes[0] & 0x80) === 0 || (bytes[0] & 0x7f) !== 1) return null;
  const seqProfile = (bytes[1] >> 5) & 0x07;
  const highBitdepth = (bytes[2] >> 6) & 0x01;
  const twelveBit = (bytes[2] >> 5) & 0x01;
  const monochrome = (bytes[2] >> 4) & 0x01;
  const subX = (bytes[2] >> 3) & 0x01;
  const subY = (bytes[2] >> 2) & 0x01;
  const bitDepth = seqProfile === 2 && highBitdepth ? (twelveBit ? 12 : 10) : highBitdepth ? 10 : 8;
  let chroma = '4:4:4';
  if (monochrome) chroma = '4:0:0';
  else if (subX && subY) chroma = '4:2:0';
  else if (subX) chroma = '4:2:2';
  return { bitDepth, chroma, source: 'av1C' };
}

export function decodeVp9PictureFormat(bytes) {
  if (!bytes || bytes.length < 10 || bytes[0] !== 1) return null;
  const body = bytes.subarray(4);
  const bitDepth = (body[2] >> 4) & 0x0f;
  if (bitDepth !== 8 && bitDepth !== 10 && bitDepth !== 12) return null;
  const chromaIdc = (body[2] >> 1) & 0x07;
  const chroma = { 0: '4:2:0', 1: '4:2:0', 2: '4:2:2', 3: '4:4:4' }[chromaIdc] || null;
  return {
    bitDepth,
    chroma,
    fullRange: (body[2] & 0x01) === 1,
    primaries: body[3],
    transfer: body[4],
    matrix: body[5],
    source: 'vpcC',
  };
}

export function decodeAvcPictureFormat(bytes) {
  if (!bytes || bytes.length < 7 || bytes[0] !== 1) return null;
  const profileIdc = bytes[1];

  let offset = 5;
  const spsCount = bytes[offset] & 0x1f;
  offset += 1;
  for (let index = 0; index < spsCount; index += 1) {
    if (offset + 2 > bytes.length) return null;
    offset += 2 + ((bytes[offset] << 8) | bytes[offset + 1]);
  }
  if (offset >= bytes.length) return null;
  const ppsCount = bytes[offset];
  offset += 1;
  for (let index = 0; index < ppsCount; index += 1) {
    if (offset + 2 > bytes.length) return null;
    offset += 2 + ((bytes[offset] << 8) | bytes[offset + 1]);
  }

  if (!AVC_HIGH_FAMILY_PROFILES.has(profileIdc)) {
    return { bitDepth: 8, chroma: '4:2:0', source: 'h264-profile' };
  }

  if (offset + 3 > bytes.length) return null;
  if ((bytes[offset] & 0xfc) !== 0xfc) return null;
  if ((bytes[offset + 1] & 0xf8) !== 0xf8) return null;
  if ((bytes[offset + 2] & 0xf8) !== 0xf8) return null;
  return {
    bitDepth: (bytes[offset + 1] & 0x07) + 8,
    chroma: CHROMA_BY_IDC[bytes[offset] & 0x03] || null,
    source: 'avcC',
  };
}

const FIELD_ORDER_BY_DETAIL = Object.freeze({ 1: 'top', 14: 'top', 6: 'bottom', 9: 'bottom' });

const PROGRESSIVE_ONLY_SAMPLE_ENTRIES = new Set(['av01', 'vp09', 'vp08']);

export function decodeFieldHandlingBox(bytes) {
  if (!bytes || bytes.length < 1) return null;
  if (bytes[0] === 1) return { type: 'progressive', fieldOrder: null, source: 'fiel' };
  if (bytes[0] === 2) {
    const detail = bytes.length >= 2 ? bytes[1] : 0;
    return {
      type: 'interlaced',
      fieldOrder: FIELD_ORDER_BY_DETAIL[detail] || null,
      source: 'fiel',
    };
  }
  return null;
}

export function decodeHevcSourceScan(bytes) {
  if (!bytes || bytes.length < 7 || bytes[0] !== 1) return null;
  const progressiveSource = (bytes[6] & 0x80) !== 0;
  const interlacedSource = (bytes[6] & 0x40) !== 0;
  if (progressiveSource === interlacedSource) return null;
  return {
    type: progressiveSource ? 'progressive' : 'interlaced',
    fieldOrder: null,
    source: 'hvcC',
  };
}

class RbspReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.position = 0;
  }

  bit() {
    const byte = this.bytes[this.position >> 3];
    if (byte === undefined) throw new RangeError('SPS payload ended early');
    const value = (byte >> (7 - (this.position & 7))) & 1;
    this.position += 1;
    return value;
  }

  bits(count) {
    let value = 0;
    for (let index = 0; index < count; index += 1) value = value * 2 + this.bit();
    return value;
  }

  ue() {
    let leadingZeros = 0;
    while (this.bit() === 0) {
      leadingZeros += 1;
      if (leadingZeros > 31) throw new RangeError('Exp-Golomb code too long');
    }
    return leadingZeros === 0 ? 0 : 2 ** leadingZeros - 1 + this.bits(leadingZeros);
  }

  se() {
    const code = this.ue();
    return code % 2 === 1 ? (code + 1) / 2 : -(code / 2);
  }
}

function stripEmulationPrevention(nal) {
  const out = [];
  let zeros = 0;
  for (const byte of nal) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(out);
}

function skipScalingList(reader, size) {
  let lastScale = 8;
  let nextScale = 8;
  for (let index = 0; index < size; index += 1) {
    if (nextScale !== 0) {
      nextScale = (lastScale + reader.se() + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

export function decodeAvcSourceScan(bytes) {
  if (!bytes || bytes.length < 8 || bytes[0] !== 1) return null;
  if ((bytes[5] & 0x1f) === 0) return null;
  const spsLength = (bytes[6] << 8) | bytes[7];
  if (spsLength < 4 || 8 + spsLength > bytes.length) return null;
  const nal = bytes.subarray(8, 8 + spsLength);
  if ((nal[0] & 0x1f) !== 7) return null;
  try {
    const reader = new RbspReader(stripEmulationPrevention(nal.subarray(1)));
    const profileIdc = reader.bits(8);
    reader.bits(8);
    reader.bits(8);
    reader.ue();
    if (AVC_HIGH_FAMILY_PROFILES.has(profileIdc)) {
      const chromaFormatIdc = reader.ue();
      if (chromaFormatIdc === 3) reader.bit();
      reader.ue();
      reader.ue();
      reader.bit();
      if (reader.bit()) {
        const listCount = chromaFormatIdc !== 3 ? 8 : 12;
        for (let index = 0; index < listCount; index += 1) {
          if (reader.bit()) skipScalingList(reader, index < 6 ? 16 : 64);
        }
      }
    }
    reader.ue();
    const picOrderCntType = reader.ue();
    if (picOrderCntType === 0) {
      reader.ue();
    } else if (picOrderCntType === 1) {
      reader.bit();
      reader.se();
      reader.se();
      const cycleLength = reader.ue();
      for (let index = 0; index < cycleLength; index += 1) reader.se();
    }
    reader.ue();
    reader.bit();
    reader.ue();
    reader.ue();
    const frameMbsOnly = reader.bit();
    return {
      type: frameMbsOnly ? 'progressive' : 'interlaced',
      fieldOrder: null,
      source: 'avcC',
    };
  } catch {
    return null;
  }
}

export function describeDeclaredScan(scan) {
  if (scan?.type === 'progressive') return 'Progressive';
  if (scan?.type === 'interlaced') {
    if (scan.fieldOrder === 'top') return 'Interlaced (top field first)';
    if (scan.fieldOrder === 'bottom') return 'Interlaced (bottom field first)';
    return 'Interlaced';
  }
  return null;
}

export function describeDeclaredPictureFormat(probe) {
  const empty = {
    colourSpace: null,
    dynamicRange: null,
    bitDepth: null,
    chroma: null,
    pixelFormat: null,
    scanType: null,
  };
  if (!probe) return empty;

  const colourSpace = describeColourPrimaries(probe.colour?.primaries);
  const range = classifyDynamicRange(probe.colour?.transfer);
  const depth = Number.isInteger(probe.picture?.bitDepth) ? probe.picture.bitDepth : null;
  const chroma = probe.picture?.chroma || null;

  let pixelFormat = null;
  if (depth && chroma) {
    const base = chroma === '4:0:0' ? 'gray' : `yuv${chroma.replace(/:/g, '')}p`;
    pixelFormat = depth > 8 ? `${base}${depth}le` : base;
  }

  return {
    colourSpace,
    dynamicRange: range
      ? range.dynamicRange === 'HDR'
        ? `HDR (${range.transferLabel})`
        : 'SDR'
      : null,
    bitDepth: depth ? `${depth}-bit` : null,
    chroma,
    pixelFormat,
    scanType: describeDeclaredScan(probe.scan),
  };
}

export async function probeDeclaredPictureFormat(file, { requireUnambiguous = false } = {}) {
  try {
    const candidates = await findAllStsd(file, 'vide', requireUnambiguous);
    if (requireUnambiguous && candidates.length > 1) {
      return { colour: null, ambiguousPictureStream: true };
    }
    const stsdInfo = candidates[0];
    if (!stsdInfo) return null;

    const entryEnd = stsdInfo.offset + stsdInfo.size;
    const extensionsStart = stsdInfo.offset + 8 + 78;
    const codec = stsdInfo.codec;

    let colour = null;
    if (extensionsStart < entryEnd) {
      for (const box of await findAllBoxes(file, extensionsStart, entryEnd, 'colr')) {
        const payloadLength = Math.min(box.size - box.headerSize, 32);
        if (payloadLength <= 0) continue;
        const decoded = decodeColourInformation(
          await readUint8Array(file, box.offset + box.headerSize, payloadLength),
        );
        if (!decoded) continue;
        if (!colour || decoded.primaries !== null) colour = decoded;
        if (decoded.primaries !== null) break;
      }
    }

    let picture = PRORES_PICTURE_FORMATS[codec]
      ? { ...PRORES_PICTURE_FORMATS[codec], source: 'prores-fourcc' }
      : null;

    const configType = CONFIG_BOX_BY_SAMPLE_ENTRY[codec];
    let configPayload = null;
    if (configType && extensionsStart < entryEnd) {
      const box = await findBox(file, extensionsStart, entryEnd, configType);
      if (box && box.size > box.headerSize) {
        configPayload = await readUint8Array(
          file,
          box.offset + box.headerSize,
          Math.min(box.size - box.headerSize, 4096),
        );
      }
    }
    if (!picture && configPayload) {
      if (configType === 'hvcC') picture = decodeHevcPictureFormat(configPayload);
      else if (configType === 'av1C') picture = decodeAv1PictureFormat(configPayload);
      else if (configType === 'avcC') picture = decodeAvcPictureFormat(configPayload);
      else if (configType === 'vvcC') picture = decodeVvcPictureFormat(configPayload);
      else if (configType === 'vpcC') {
        picture = decodeVp9PictureFormat(configPayload);
        if (picture && !colour) {
          colour = {
            colourType: 'vpcC',
            primaries: picture.primaries,
            transfer: picture.transfer,
            matrix: picture.matrix,
            fullRange: picture.fullRange,
          };
        }
      }
    }

    let scan = null;
    if (extensionsStart < entryEnd) {
      const fiel = await findBox(file, extensionsStart, entryEnd, 'fiel');
      if (fiel && fiel.size > fiel.headerSize) {
        scan = decodeFieldHandlingBox(
          await readUint8Array(
            file,
            fiel.offset + fiel.headerSize,
            Math.min(fiel.size - fiel.headerSize, 2),
          ),
        );
      }
    }
    if (!scan && configPayload) {
      if (configType === 'hvcC') scan = decodeHevcSourceScan(configPayload);
      else if (configType === 'avcC') scan = decodeAvcSourceScan(configPayload);
    }
    if (!scan && PROGRESSIVE_ONLY_SAMPLE_ENTRIES.has(codec)) {
      scan = { type: 'progressive', fieldOrder: null, source: 'codec' };
    }

    if (
      PRORES_PICTURE_FORMATS[codec] &&
      (!colour || colour.primaries === null || colour.transfer === null)
    ) {
      const chunk =
        (await findBox(file, stsdInfo.stblOffset, stsdInfo.stblEnd, 'stco')) ||
        (await findBox(file, stsdInfo.stblOffset, stsdInfo.stblEnd, 'co64'));
      if (chunk) {
        const table = await readBytes(
          file,
          chunk.offset + chunk.headerSize,
          Math.min(chunk.size - chunk.headerSize, 16),
        );
        if (table.byteLength >= 12 && table.getUint32(4) > 0) {
          const wide = chunk.type === 'co64';
          const offset =
            wide && table.byteLength >= 16
              ? table.getUint32(8) * 0x100000000 + table.getUint32(12)
              : table.getUint32(8);
          if (Number.isSafeInteger(offset) && offset + 25 <= file.size) {
            const frame = await readUint8Array(file, offset, 25);
            if (String.fromCharCode(...frame.subarray(4, 8)) === 'icpf') {
              const code = (value) => ([0, 2, 3].includes(value) ? null : value);
              colour = {
                colourType: 'prores',
                fullRange: null,
                ...colour,
                primaries: colour?.primaries ?? code(frame[22]),
                transfer: colour?.transfer ?? code(frame[23]),
                matrix: colour?.matrix ?? code(frame[24]),
              };
            }
          }
        }
      }
    }
    return { codec, colour, picture, scan };
  } catch (error) {
    console.warn('[MP4Demuxer] probeDeclaredPictureFormat error:', error);
    return null;
  }
}
