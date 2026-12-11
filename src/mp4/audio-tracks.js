import { findAllStsd, findBox, readBytes, readUint8Array } from './boxes.js';

export async function probeAudioTrackMetadata(file, options = {}) {
  try {
    const audioEntries = await findAllStsd(file, 'soun', true);
    if (!audioEntries.length) return null;

    const tracks = [];
    for (const entry of audioEntries) {
      const track = entry.size ? await parseAudioTrackMetadata(file, entry) : null;
      tracks.push(
        track || {
          codec: null,
          sampleEntry: null,
          channels: 0,
          sampleRate: 0,
          bitDepth: null,
          audioSpecificConfig: null,
          objectTypeIndication: null,
          audioObjectType: null,
          trackIndex: entry.trackIndex,
          enabled: entry.enabled,
          inMovie: entry.inMovie,
          alternateGroup: entry.alternateGroup,
          language: entry.language,
          languageCode: entry.languageCode,
          metadataReadable: false,
          sampleDescriptionCertain: false,
        },
      );
    }

    if (!tracks.length) {
      return null;
    }

    const selectedTrack =
      tracks.find((track) => track.enabled === true && track.inMovie === true) ||
      tracks.find((track) => track.enabled === true) ||
      tracks.find((track) => track.enabled === null && track.inMovie === true) ||
      tracks.find((track) => track.enabled === null) ||
      null;
    const selectedTrackIndex = selectedTrack ? tracks.indexOf(selectedTrack) : -1;
    const aggregateChannels = tracks.reduce((sum, track) => sum + (track.channels || 0), 0);

    return {
      codec: selectedTrack?.codec || null,
      opusMappingFamily: selectedTrack?.opusMappingFamily ?? null,
      channels: selectedTrack?.channels || 0,
      sampleRate: selectedTrack?.sampleRate || 0,
      bitDepth: selectedTrack?.bitDepth ?? null,
      selectedTrackIndex,
      hasUsableTrack: Boolean(selectedTrack),
      aggregateChannels,
      trackCount: tracks.length,
      tracks: tracks.map((track, index) => ({
        ...track,
        selected: index === selectedTrackIndex,
      })),
      trackChannels: tracks.map((track) => track.channels || 0),
      trackCodecs: tracks.map((track) => track.codec),
    };
  } catch (e) {
    console.warn('[MP4Demuxer] probeAudioTrackMetadata error:', e);
    if (options.throwOnError) {
      throw e;
    }
    return null;
  }
}

const PCM_SAMPLE_ENTRY_BIT_DEPTHS = {
  'raw ': 8,
  twos: 16,
  sowt: 16,
  in24: 24,
  in32: 32,
  fl32: 32,
  fl64: 64,
  lpcm: null,
};

function readDescriptorHeader(bytes, offset, limit) {
  if (offset >= limit) return null;
  const tag = bytes[offset];
  let cursor = offset + 1;
  let length = 0;
  let complete = false;
  for (let count = 0; count < 4 && cursor < limit; count += 1) {
    const value = bytes[cursor];
    cursor += 1;
    length = length * 128 + (value & 0x7f);
    if ((value & 0x80) === 0) {
      complete = true;
      break;
    }
  }
  if (!complete || length > limit - cursor) return null;
  return { tag, dataStart: cursor, dataEnd: cursor + length };
}

function readAudioObjectType(decoderSpecificInfo) {
  if (!decoderSpecificInfo?.length) return null;
  let objectType = decoderSpecificInfo[0] >> 3;
  if (objectType === 31) {
    if (decoderSpecificInfo.length < 2) return null;
    objectType = 32 + (((decoderSpecificInfo[0] & 0x07) << 3) | (decoderSpecificInfo[1] >> 5));
  }
  return objectType > 0 ? objectType : null;
}

const AAC_SAMPLING_FREQUENCIES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function readAudioSpecificConfigSampleRate(decoderSpecificInfo, sampleEntryRate = null) {
  if (!decoderSpecificInfo?.length) return null;
  const totalBits = decoderSpecificInfo.length * 8;
  let bitOffset = 0;
  const readBits = (count) => {
    if (bitOffset + count > totalBits) return null;
    let value = 0;
    for (const end = bitOffset + count; bitOffset < end; bitOffset += 1) {
      value = value * 2 + ((decoderSpecificInfo[bitOffset >> 3] >> (7 - (bitOffset & 7))) & 1);
    }
    return value;
  };
  const readFrequency = () => {
    const index = readBits(4);
    if (index === null) return null;
    return index === 0x0f ? readBits(24) || null : AAC_SAMPLING_FREQUENCIES[index] || null;
  };
  let objectType = readBits(5);
  if (objectType === 31) {
    const extended = readBits(6);
    objectType = extended === null ? null : 32 + extended;
  }
  if (objectType === null) return null;
  const sampleRate = readFrequency();
  if (!sampleRate) return null;
  const containerRate = Number(sampleEntryRate);
  if (objectType === 2 && containerRate === sampleRate * 2) return containerRate;
  if (objectType !== 5 && objectType !== 29) return sampleRate;
  if (readBits(4) === null) return null;
  return readFrequency();
}

function parseEsdsCodec(bytes, sampleEntryRate = null) {
  const limit = bytes.length;
  const es = readDescriptorHeader(bytes, 4, limit);
  if (!es || es.tag !== 0x03 || es.dataEnd - es.dataStart < 3) return null;

  let cursor = es.dataStart + 2;
  const flags = bytes[cursor];
  cursor += 1;
  if ((flags & 0x80) !== 0) cursor += 2;
  if ((flags & 0x40) !== 0) {
    if (cursor >= es.dataEnd) return null;
    cursor += 1 + bytes[cursor];
  }
  if ((flags & 0x20) !== 0) cursor += 2;
  if (cursor > es.dataEnd) return null;

  while (cursor < es.dataEnd) {
    const descriptor = readDescriptorHeader(bytes, cursor, es.dataEnd);
    if (!descriptor) return null;
    cursor = descriptor.dataEnd;
    if (descriptor.tag !== 0x04) continue;
    if (descriptor.dataEnd - descriptor.dataStart < 13) return null;

    const objectTypeIndication = bytes[descriptor.dataStart];
    let decoderSpecificInfo = null;
    let nested = descriptor.dataStart + 13;
    while (nested < descriptor.dataEnd) {
      const child = readDescriptorHeader(bytes, nested, descriptor.dataEnd);
      if (!child) return null;
      nested = child.dataEnd;
      if (child.tag === 0x05) {
        decoderSpecificInfo = bytes.subarray(child.dataStart, child.dataEnd);
        break;
      }
    }

    if (objectTypeIndication === 0x40) {
      const audioObjectType = readAudioObjectType(decoderSpecificInfo);
      return {
        codec: audioObjectType ? `mp4a.40.${audioObjectType}` : 'mp4a.40',
        objectTypeIndication,
        audioObjectType,
        audioSpecificConfig: decoderSpecificInfo ? decoderSpecificInfo.slice() : null,
        sampleRate: readAudioSpecificConfigSampleRate(decoderSpecificInfo, sampleEntryRate),
      };
    }
    if (objectTypeIndication === 0x6b) {
      return { codec: 'mp4a.6b', objectTypeIndication, audioObjectType: null };
    }
    if (objectTypeIndication === 0x69) {
      return { codec: 'mp4a.69', objectTypeIndication, audioObjectType: null };
    }
    return {
      codec: `mp4a.${objectTypeIndication.toString(16).padStart(2, '0')}`,
      objectTypeIndication,
      audioObjectType: null,
    };
  }
  return null;
}

async function findAudioSampleEntryChild(file, stsd, version, type) {
  const fixedBodyLength = version === 2 ? 64 : version === 1 ? 44 : 28;
  const start = stsd.offset + 8 + fixedBodyLength;
  const end = stsd.offset + stsd.size;
  if (start >= end) return null;
  const direct = await findBox(file, start, end, type);
  if (direct) return direct;
  const wave = await findBox(file, start, end, 'wave');
  if (!wave) return null;
  return findBox(file, wave.offset + wave.headerSize, wave.offset + wave.size, type);
}

async function inspectMp4aCodec(file, stsd, version, sampleEntryRate) {
  if (stsd.codec !== 'mp4a') return null;
  const esds = await findAudioSampleEntryChild(file, stsd, version, 'esds');
  if (!esds || esds.size - esds.headerSize < 5) return null;
  const payload = await readUint8Array(
    file,
    esds.offset + esds.headerSize,
    esds.size - esds.headerSize,
  );
  return parseEsdsCodec(payload, sampleEntryRate);
}

async function inspectOpusMappingFamily(file, stsd, version) {
  if (stsd.codec !== 'Opus') return null;
  const dOps = await findAudioSampleEntryChild(file, stsd, version, 'dOps');
  if (!dOps || dOps.size - dOps.headerSize < 11) return null;
  const payload = await readUint8Array(file, dOps.offset + dOps.headerSize + 10, 1);
  return payload[0];
}

async function parseAudioTrackMetadata(file, stsd) {
  const entryData = await readBytes(file, stsd.offset + 8, Math.min(stsd.size - 8, 52));
  if (entryData.byteLength < 28) return null;
  const version = entryData.getUint16(8);
  let channels = entryData.getUint16(16);
  let sampleRate = entryData.getUint32(24) >>> 16;

  const isPcmEntry = Object.prototype.hasOwnProperty.call(PCM_SAMPLE_ENTRY_BIT_DEPTHS, stsd.codec);
  let bitDepth = isPcmEntry ? PCM_SAMPLE_ENTRY_BIT_DEPTHS[stsd.codec] : null;
  if (isPcmEntry && bitDepth === null && version < 2) {
    const legacySampleSize = entryData.getUint16(18);
    if (legacySampleSize > 0 && legacySampleSize <= 64) bitDepth = legacySampleSize;
  }

  if (version === 2 && entryData.byteLength >= 44) {
    const v2SampleRate = entryData.getFloat64(32, false);
    const v2Channels = entryData.getUint32(40, false);
    if (v2Channels > 0) channels = v2Channels;
    if (v2SampleRate > 0) sampleRate = Math.round(v2SampleRate);
    if (isPcmEntry && entryData.byteLength >= 52 && entryData.getUint32(44, false) === 0x7f000000) {
      const constBits = entryData.getUint32(48, false);
      if (constBits > 0 && constBits <= 64) bitDepth = constBits;
    }
  }

  const mp4aCodec = await inspectMp4aCodec(file, stsd, version, sampleRate);
  if (mp4aCodec?.objectTypeIndication === 0x40 && mp4aCodec.sampleRate) {
    sampleRate = mp4aCodec.sampleRate;
  }

  return {
    codec: mp4aCodec?.codec || stsd.codec,
    metadataReadable: true,
    sampleDescriptionCertain: stsd.sampleDescriptionCertain === true,
    sampleEntry: stsd.codec,
    opusMappingFamily: await inspectOpusMappingFamily(file, stsd, version),
    objectTypeIndication: mp4aCodec?.objectTypeIndication ?? null,
    audioObjectType: mp4aCodec?.audioObjectType ?? null,
    audioSpecificConfig: mp4aCodec?.audioSpecificConfig ?? null,
    channels,
    sampleRate,
    bitDepth,
    trackIndex: stsd.trackIndex,
    enabled: stsd.enabled,
    inMovie: stsd.inMovie,
    alternateGroup: stsd.alternateGroup,
    language: stsd.language,
    languageCode: stsd.languageCode ?? null,
  };
}
