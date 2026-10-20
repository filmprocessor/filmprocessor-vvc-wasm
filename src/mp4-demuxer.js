async function readBytes(file, offset, length) {
    const blob = file.slice(offset, offset + length);
    const buffer = await blob.arrayBuffer();
    return new DataView(buffer);
}

async function readUint8Array(file, offset, length) {
    const blob = file.slice(offset, offset + length);
    const buffer = await blob.arrayBuffer();
    return new Uint8Array(buffer);
}

function readBoxType(dv, offset) {
    return String.fromCharCode(
        dv.getUint8(offset),
        dv.getUint8(offset + 1),
        dv.getUint8(offset + 2),
        dv.getUint8(offset + 3)
    );
}

function decodeMdhdLanguage(bits) {
    if (!Number.isInteger(bits) || bits === 0) return null;
    const chars = [
        (bits >> 10) & 0x1f,
        (bits >> 5) & 0x1f,
        bits & 0x1f,
    ];
    if (chars.some((value) => value < 1 || value > 26)) return null;
    return String.fromCharCode(...chars.map((value) => value + 0x60));
}

async function readTrackLanguage(file, mdiaBody, mdiaEnd) {
    const mdhd = await findBox(file, mdiaBody, mdiaEnd, 'mdhd');
    if (!mdhd) return null;
    const bodyLength = mdhd.size - mdhd.headerSize;
    if (bodyLength < 24) return null;
    const data = await readBytes(
        file,
        mdhd.offset + mdhd.headerSize,
        Math.min(bodyLength, 36),
    );
    const languageOffset = data.getUint8(0) === 1 ? 32 : 20;
    if (data.byteLength < languageOffset + 2) return null;
    const code = data.getUint16(languageOffset) & 0x7fff;
    return { name: decodeMdhdLanguage(code), code };
}

function greatestCommonDivisor(left, right) {
    let a = Math.abs(Math.trunc(left));
    let b = Math.abs(Math.trunc(right));
    while (b) {
        const remainder = a % b;
        a = b;
        b = remainder;
    }
    return a || 1;
}

function resolveConstantFrameTiming({
    timescale,
    timescaleProven,
    sampleCount,
    sttsSampleCount,
    sttsEntryCount,
    parsedSttsEntries,
    constantSampleDelta,
    constantSampleDeltaProven,
}) {
    const sttsComplete = sttsEntryCount > 0 && parsedSttsEntries === sttsEntryCount;
    const sampleCountsAgree = sampleCount === 0 || sampleCount === sttsSampleCount;
    const sampleCountProven = sttsComplete && sampleCountsAgree && sttsSampleCount > 0;
    const frameRateProven = sampleCountProven
        && constantSampleDeltaProven
        && Number.isSafeInteger(constantSampleDelta)
        && constantSampleDelta > 0
        && timescaleProven
        && Number.isSafeInteger(timescale)
        && timescale > 0;
    const rateDivisor = frameRateProven
        ? greatestCommonDivisor(timescale, constantSampleDelta)
        : 1;

    return {
        sampleCountProven,
        frameRateProven,
        frameRateNumerator: frameRateProven ? timescale / rateDivisor : null,
        frameRateDenominator: frameRateProven ? constantSampleDelta / rateDivisor : null,
    };
}

async function* iterateBoxes(file, startOffset, endOffset) {
    let pos = startOffset;
    while (pos < endOffset - 8) {
        const hdr = await readBytes(file, pos, 16);
        let size = hdr.getUint32(0);
        const type = readBoxType(hdr, 4);
        let headerSize = 8;

        if (size === 1) {
            const hi = hdr.getUint32(8);
            const lo = hdr.getUint32(12);
            size = hi * 0x100000000 + lo;
            headerSize = 16;
        } else if (size === 0) {
            size = endOffset - pos;
        }

        if (size < headerSize) break;

        yield { type, offset: pos, size, headerSize };
        pos += size;
    }
}

async function findBox(file, startOffset, endOffset, type) {
    for await (const box of iterateBoxes(file, startOffset, endOffset)) {
        if (box.type === type) return box;
    }
    return null;
}

async function findAllBoxes(file, startOffset, endOffset, type) {
    const results = [];
    for await (const box of iterateBoxes(file, startOffset, endOffset)) {
        if (box.type === type) results.push(box);
    }
    return results;
}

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

export async function probeAudioTrackMetadata(file, options = {}) {
    try {
        const audioEntries = await findAllStsd(file, 'soun', true);
        if (!audioEntries.length) return null;

        const tracks = [];
        for (const entry of audioEntries) {
            const track = entry.size ? await parseAudioTrackMetadata(file, entry) : null;
            tracks.push(track || {
                codec: null, sampleEntry: null, channels: 0, sampleRate: 0,
                bitDepth: null, audioSpecificConfig: null,
                objectTypeIndication: null, audioObjectType: null,
                trackIndex: entry.trackIndex, enabled: entry.enabled,
                inMovie: entry.inMovie, alternateGroup: entry.alternateGroup,
                language: entry.language, languageCode: entry.languageCode,
                metadataReadable: false, sampleDescriptionCertain: false,
            });
        }

        if (!tracks.length) {
            return null;
        }

        const selectedTrack = (
            tracks.find((track) => track.enabled === true && track.inMovie === true)
            || tracks.find((track) => track.enabled === true)
            || tracks.find((track) => track.enabled === null && track.inMovie === true)
            || tracks.find((track) => track.enabled === null)
            || null
        );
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

async function findStsd(file, handlerType) {
    const matches = await findAllStsd(file, handlerType);
    return matches[0] || null;
}

async function findAllStsd(file, handlerType, preserveUnreadable = false) {
    const fileSize = file.size;
    const matches = [];

    const moov = await findBox(file, 0, fileSize, 'moov');
    if (!moov) return matches;

    const moovEnd = moov.offset + moov.size;
    const moovBodyStart = moov.offset + moov.headerSize;

    let trackIndex = 0;
    for await (const trak of iterateBoxes(file, moovBodyStart, moovEnd)) {
        if (trak.type !== 'trak') continue;

        const trakEnd = trak.offset + trak.size;
        const trakBody = trak.offset + trak.headerSize;
        const currentTrackIndex = trackIndex;
        trackIndex += 1;

        const tkhd = await findBox(file, trakBody, trakEnd, 'tkhd');
        let enabled = null;
        let inMovie = null;
        let alternateGroup = null;
        if (tkhd && tkhd.size - tkhd.headerSize >= 4) {
            const tkhdBodyLength = tkhd.size - tkhd.headerSize;
            const tkhdFullBox = await readBytes(
                file,
                tkhd.offset + tkhd.headerSize,
                Math.min(tkhdBodyLength, 50),
            );
            const flags = tkhdFullBox.getUint32(0) & 0x00ffffff;
            enabled = (flags & 0x000001) !== 0;
            inMovie = (flags & 0x000002) !== 0;
            const tkhdVersion = tkhdFullBox.getUint8(0);
            const alternateGroupOffset = tkhdVersion === 0 ? 34 : tkhdVersion === 1 ? 46 : null;
            if (alternateGroupOffset !== null && tkhdFullBox.byteLength >= alternateGroupOffset + 2) {
                alternateGroup = tkhdFullBox.getUint16(alternateGroupOffset);
            }
        }

        const mdia = await findBox(file, trakBody, trakEnd, 'mdia');
        if (!mdia) continue;

        const mdiaEnd = mdia.offset + mdia.size;
        const mdiaBody = mdia.offset + mdia.headerSize;
        const languageInfo = await readTrackLanguage(file, mdiaBody, mdiaEnd);
        const language = languageInfo ? languageInfo.name : null;
        const languageCode = languageInfo ? languageInfo.code : null;

        const hdlr = await findBox(file, mdiaBody, mdiaEnd, 'hdlr');
        if (!hdlr) continue;

        const hdlrData = await readBytes(file, hdlr.offset + hdlr.headerSize, Math.min(hdlr.size - hdlr.headerSize, 24));
        const handler = readBoxType(hdlrData, 8);
        if (handler !== handlerType) continue;

        const unreadable = {
            trackIndex: currentTrackIndex, enabled, inMovie, alternateGroup,
            language, languageCode,
        };
        const slot = matches.length;
        if (preserveUnreadable) matches.push(unreadable);

        const minf = await findBox(file, mdiaBody, mdiaEnd, 'minf');
        if (!minf) continue;
        const stbl = await findBox(file, minf.offset + minf.headerSize, minf.offset + minf.size, 'stbl');
        if (!stbl) continue;
        const stsd = await findBox(file, stbl.offset + stbl.headerSize, stbl.offset + stbl.size, 'stsd');
        if (!stsd || stsd.size - stsd.headerSize < 16) continue;

        const stsdHdr = await readBytes(file, stsd.offset + stsd.headerSize, 8);
        const entryCount = stsdHdr.getUint32(4);
        if (entryCount === 0) continue;
        const entryOffset = stsd.offset + stsd.headerSize + 8;
        const entryHdr = await readBytes(file, entryOffset, 8);
        const entrySize = entryHdr.getUint32(0);
        const codec = readBoxType(entryHdr, 4);
        if (entrySize < 8 || entryOffset + entrySize > stsd.offset + stsd.size) continue;

        if (preserveUnreadable) matches.splice(slot, 1);
        matches.push({
            codec,
            offset: entryOffset,
            size: entrySize,
            sampleDescriptionCertain: entryCount === 1,
            trackIndex: currentTrackIndex,
            enabled,
            inMovie,
            alternateGroup,
            language,
            languageCode,
            stblOffset: stbl.offset + stbl.headerSize,
            stblEnd: stbl.offset + stbl.size,
            mdiaBody,
            mdiaEnd,
            trakBody,
            trakEnd
        });
    }
    return matches;
}

export async function countVideoTracks(file) {
    const moov = await findBox(file, 0, file.size, 'moov');
    if (!moov) return 0;

    let count = 0;
    const moovEnd = moov.offset + moov.size;
    for await (const trak of iterateBoxes(file, moov.offset + moov.headerSize, moovEnd)) {
        if (trak.type !== 'trak') continue;
        const trakEnd = trak.offset + trak.size;
        const mdia = await findBox(file, trak.offset + trak.headerSize, trakEnd, 'mdia');
        if (!mdia) continue;
        const hdlr = await findBox(file, mdia.offset + mdia.headerSize, mdia.offset + mdia.size, 'hdlr');
        if (!hdlr || hdlr.size - hdlr.headerSize < 12) continue;
        const hdlrData = await readBytes(file, hdlr.offset + hdlr.headerSize, 12);
        if (readBoxType(hdlrData, 8) === 'vide') count += 1;
    }
    return count;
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
        length = (length * 128) + (value & 0x7f);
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
    96000, 88200, 64000, 48000, 44100, 32000,
    24000, 22050, 16000, 12000, 11025, 8000,
    7350,
];

function readAudioSpecificConfigSampleRate(decoderSpecificInfo, sampleEntryRate = null) {
    if (!decoderSpecificInfo?.length) return null;
    const totalBits = decoderSpecificInfo.length * 8;
    let bitOffset = 0;
    const readBits = (count) => {
        if (bitOffset + count > totalBits) return null;
        let value = 0;
        for (const end = bitOffset + count; bitOffset < end; bitOffset += 1) {
            value = (value * 2) + ((decoderSpecificInfo[bitOffset >> 3] >> (7 - (bitOffset & 7))) & 1);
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
    const fixedBodyLength = version === 2 ? 64 : (version === 1 ? 44 : 28);
    const start = stsd.offset + 8 + fixedBodyLength;
    const end = stsd.offset + stsd.size;
    if (start >= end) return null;
    const direct = await findBox(file, start, end, type);
    if (direct) return direct;
    const wave = await findBox(file, start, end, 'wave');
    if (!wave) return null;
    return findBox(
        file,
        wave.offset + wave.headerSize,
        wave.offset + wave.size,
        type,
    );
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

    const isPcmEntry = Object.prototype.hasOwnProperty.call(
        PCM_SAMPLE_ENTRY_BIT_DEPTHS, stsd.codec,
    );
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

export async function buildVideoSampleIndex(file, {maxSamples = 250000} = {}) {
    const stsdInfo = await findStsd(file, 'vide');
    if (!stsdInfo) return null;

    const { stblOffset, stblEnd, mdiaBody, mdiaEnd } = stsdInfo;

    const mdhd = await findBox(file, mdiaBody, mdiaEnd, 'mdhd');
    let timescale = 24000;
    let timescaleProven = false;
    let duration = 0;
    if (mdhd) {
        const mdhdData = await readBytes(file, mdhd.offset + mdhd.headerSize, Math.min(mdhd.size - mdhd.headerSize, 32));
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
        findBox(file, stblOffset, stblEnd, 'ctts')
    ]);

    if (!stsz) return null;
    const stszData = await readUint8Array(file, stsz.offset + stsz.headerSize, stsz.size - stsz.headerSize);
    const stszDV = new DataView(stszData.buffer);
    const defaultSampleSize = stszDV.getUint32(4);
    const sampleCount = stszDV.getUint32(8);
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 1 || sampleCount > maxSamples || sampleCount > file.size) {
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
        const co64Data = await readUint8Array(file, co64.offset + co64.headerSize, co64.size - co64.headerSize);
        const co64DV = new DataView(co64Data.buffer);
        const chunkCount = co64DV.getUint32(4);
        if (chunkCount > Math.floor((co64Data.length - 8) / 8)) throw new RangeError('Truncated 64-bit chunk-offset table.');
        chunkOffsets = new Array(chunkCount);
        for (let i = 0; i < chunkCount; i++) {
            const hi = co64DV.getUint32(8 + i * 8);
            const lo = co64DV.getUint32(12 + i * 8);
            chunkOffsets[i] = hi * 0x100000000 + lo;
        }
    } else if (stco) {
        const stcoData = await readUint8Array(file, stco.offset + stco.headerSize, stco.size - stco.headerSize);
        const stcoDV = new DataView(stcoData.buffer);
        const chunkCount = stcoDV.getUint32(4);
        if (chunkCount > Math.floor((stcoData.length - 8) / 4)) throw new RangeError('Truncated chunk-offset table.');
        chunkOffsets = new Array(chunkCount);
        for (let i = 0; i < chunkCount; i++) {
            chunkOffsets[i] = stcoDV.getUint32(8 + i * 4);
        }
    } else {
        return null;
    }

    if (!stsc) return null;
    const stscData = await readUint8Array(file, stsc.offset + stsc.headerSize, stsc.size - stsc.headerSize);
    const stscDV = new DataView(stscData.buffer);
    const stscEntries = stscDV.getUint32(4);

    const sampleOffsets = new Array(sampleCount);
    let sampleIdx = 0;
    for (let e = 0; e < stscEntries && sampleIdx < sampleCount; e++) {
        const firstChunk = stscDV.getUint32(8 + e * 12) - 1;
        const samplesPerChunk = stscDV.getUint32(12 + e * 12);
        const nextFirstChunk = (e + 1 < stscEntries) ? stscDV.getUint32(8 + (e + 1) * 12) - 1 : chunkOffsets.length;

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
        const sttsData = await readUint8Array(file, stts.offset + stts.headerSize, stts.size - stts.headerSize);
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
        const stssData = await readUint8Array(file, stss.offset + stss.headerSize, stss.size - stss.headerSize);
        const stssDV = new DataView(stssData.buffer);
        const stssEntries = stssDV.getUint32(4);
        for (let i = 0; i < stssEntries; i++) {
            syncSet.add(stssDV.getUint32(8 + i * 4) - 1);
        }
    }

    let compositionOffsets;
    if (ctts) {
        const cttsData = await readUint8Array(file, ctts.offset + ctts.headerSize, ctts.size - ctts.headerSize);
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
        const dur = sampleDurations ? sampleDurations[i] : (timescale / 24);
        samples[i] = {
            offset: sampleOffsets[i],
            size: sampleSizes[i],
            isSync: stss ? syncSet.has(i) : true,
            dts,
            duration: dur,
            compositionOffset: compositionOffsets ? compositionOffsets[i] : 0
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
            constantSampleDelta: sampleTableComplete ? constantSampleDelta : null
        }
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
        const mdhdData = await readBytes(file, mdhd.offset + mdhd.headerSize, Math.min(mdhd.size - mdhd.headerSize, 32));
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
        findBox(file, stblOffset, stblEnd, 'stsc')
    ]);

    if (!stsz) return null;
    const stszData = await readUint8Array(file, stsz.offset + stsz.headerSize, stsz.size - stsz.headerSize);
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
        const co64Data = await readUint8Array(file, co64.offset + co64.headerSize, co64.size - co64.headerSize);
        const co64DV = new DataView(co64Data.buffer);
        const chunkCount = co64DV.getUint32(4);
        chunkOffsets = new Array(chunkCount);
        for (let i = 0; i < chunkCount; i++) {
            const hi = co64DV.getUint32(8 + i * 8);
            const lo = co64DV.getUint32(12 + i * 8);
            chunkOffsets[i] = hi * 0x100000000 + lo;
        }
    } else if (stco) {
        const stcoData = await readUint8Array(file, stco.offset + stco.headerSize, stco.size - stco.headerSize);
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
    const stscData = await readUint8Array(file, stsc.offset + stsc.headerSize, stsc.size - stsc.headerSize);
    const stscDV = new DataView(stscData.buffer);
    const stscEntries = stscDV.getUint32(4);

    const sampleOffsets = new Array(sampleCount);
    let sampleIdx = 0;
    for (let e = 0; e < stscEntries && sampleIdx < sampleCount; e++) {
        const firstChunk = stscDV.getUint32(8 + e * 12) - 1;
        const samplesPerChunk = stscDV.getUint32(12 + e * 12);
        const nextFirstChunk = (e + 1 < stscEntries) ? stscDV.getUint32(8 + (e + 1) * 12) - 1 : chunkOffsets.length;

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
            size: sampleSizes[i]
        };
    }

    return {
        samples,
        metadata: {
            codec: stsdInfo.codec,
            timescale,
            duration,
            sampleCount
        }
    };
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
    if ((d[0] & 0xF8) !== 0xF8) {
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
        const numBytesConstraintInfo = d[offset] & 0x3F;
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
        configNALs.set(startCode, pos); pos += 4;
        configNALs.set(nal, pos); pos += nal.length;
    }

    return {
        configNALs,
        nalLengthSize,
        numConfigNALs: nalArrays.length,
        pictureFormat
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
        annexB.set(startCode, offset); offset += 4;
        annexB.set(nal, offset); offset += nal.length;
    }

    return annexB;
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
        const mdhdData = await readBytes(file, mdhd.offset + mdhd.headerSize, Math.min(mdhd.size - mdhd.headerSize, 32));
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
        sampleCount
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
        const mdhdData = await readBytes(file, mdhd.offset + mdhd.headerSize, Math.min(mdhd.size - mdhd.headerSize, 32));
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
        const entriesBytes = Math.min(
            stts.size - stts.headerSize - 8,
            sttsEntryCount * 8,
            512 * 1024,
        );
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

    const {
        sampleCountProven,
        frameRateProven,
        frameRateNumerator,
        frameRateDenominator,
    } = resolveConstantFrameTiming({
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
        : (frameRateAveraged ? sampleCount / durationSec : 24);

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
        sampleCountProven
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
            const profileIdc = descView.getUint8(1) & 0x1F;
            const levelIdc = descView.getUint8(12);
            return `${fourCC}.${profileIdc}.4.L${levelIdc}.B0`;
        }
        if (baseCodec === 'vp9') return 'vp09.00.10.08';
        if (baseCodec === 'av1' && descView.byteLength >= 4) {
            const byte1 = descView.getUint8(1);
            const seqProfile = (byte1 >> 5) & 0x07;
            const seqLevel = byte1 & 0x1F;
            return `av01.${seqProfile}.${String(seqLevel).padStart(2, '0')}M.08`;
        }
    } catch (e) {  }
    return null;
}

export async function getCodecDescription(file) {
    const stsdInfo = await findStsd(file, 'vide');
    if (!stsdInfo) return null;

    const codecMap = {
        'avc1': 'h264', 'avc3': 'h264', 'avc2': 'h264', 'avc4': 'h264',
        'hev1': 'h265', 'hvc1': 'h265',
        'vp09': 'vp9',
        'av01': 'av1'
    };
    const baseCodec = codecMap[stsdInfo.codec];
    if (!baseCodec) return null;

    const entryData = await readBytes(file, stsdInfo.offset + 8, 78);
    const width = entryData.getUint16(24);
    const height = entryData.getUint16(26);

    const descBoxTypes = {
        'h264': ['avcC'],
        'h265': ['hvcC', 'lhvC'],
        'vp9':  ['vpcC'],
        'av1':  ['av1C']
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
            av1: 'av01.0.08M.08'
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
        const body = await readBytes(file, tkhd.offset + tkhd.headerSize, Math.min(tkhd.size - tkhd.headerSize, 92));
        const matrixOffset = body.getUint8(0) === 1 ? 52 : 40;
        if (body.byteLength >= matrixOffset + 16) {
            const [a, b, c, d] = [0, 1, 3, 4].map((index) => body.getInt32(matrixOffset + index * 4) / 65536);
            rotation = { '1,0,0,1': 0, '0,1,-1,0': 90, '-1,0,0,-1': 180, '0,-1,1,0': 270 }[`${a},${b},${c},${d}`] ?? null;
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
    avc1: 'avcC', avc2: 'avcC', avc3: 'avcC', avc4: 'avcC',
    hvc1: 'hvcC', hev1: 'hvcC', dvh1: 'hvcC', dvhe: 'hvcC',
    av01: 'av1C',
    vp09: 'vpcC', vp08: 'vpcC',
    vvc1: 'vvcC', vvi1: 'vvcC',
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
    const bitDepth = seqProfile === 2 && highBitdepth
        ? (twelveBit ? 12 : 10)
        : (highBitdepth ? 10 : 8);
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
        return { type: 'interlaced', fieldOrder: FIELD_ORDER_BY_DETAIL[detail] || null, source: 'fiel' };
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
        return leadingZeros === 0 ? 0 : (2 ** leadingZeros - 1) + this.bits(leadingZeros);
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
        colourSpace: null, dynamicRange: null, bitDepth: null, chroma: null, pixelFormat: null,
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
            ? (range.dynamicRange === 'HDR' ? `HDR (${range.transferLabel})` : 'SDR')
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
                scan = decodeFieldHandlingBox(await readUint8Array(
                    file,
                    fiel.offset + fiel.headerSize,
                    Math.min(fiel.size - fiel.headerSize, 2),
                ));
            }
        }
        if (!scan && configPayload) {
            if (configType === 'hvcC') scan = decodeHevcSourceScan(configPayload);
            else if (configType === 'avcC') scan = decodeAvcSourceScan(configPayload);
        }
        if (!scan && PROGRESSIVE_ONLY_SAMPLE_ENTRIES.has(codec)) {
            scan = { type: 'progressive', fieldOrder: null, source: 'codec' };
        }

        if (PRORES_PICTURE_FORMATS[codec] && (!colour || colour.primaries === null || colour.transfer === null)) {
            const chunk = await findBox(file, stsdInfo.stblOffset, stsdInfo.stblEnd, 'stco')
                || await findBox(file, stsdInfo.stblOffset, stsdInfo.stblEnd, 'co64');
            if (chunk) {
                const table = await readBytes(file, chunk.offset + chunk.headerSize, Math.min(chunk.size - chunk.headerSize, 16));
                if (table.byteLength >= 12 && table.getUint32(4) > 0) {
                    const wide = chunk.type === 'co64';
                    const offset = wide && table.byteLength >= 16
                        ? table.getUint32(8) * 0x100000000 + table.getUint32(12)
                        : table.getUint32(8);
                    if (Number.isSafeInteger(offset) && offset + 25 <= file.size) {
                        const frame = await readUint8Array(file, offset, 25);
                        if (String.fromCharCode(...frame.subarray(4, 8)) === 'icpf') {
                            const code = value => [0, 2, 3].includes(value) ? null : value;
                            colour = { colourType: 'prores', fullRange: null, ...colour,
                                primaries: colour?.primaries ?? code(frame[22]),
                                transfer: colour?.transfer ?? code(frame[23]),
                                matrix: colour?.matrix ?? code(frame[24]) };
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

const MAX_TIMING_BOX_BYTES = 64 * 1024 * 1024;

const MAX_TIMING_SAMPLES = 50_000_000;

const MAX_CADENCE_SAMPLES = 2_000_000;

const TFHD_BASE_DATA_OFFSET = 0x000001;
const TFHD_SAMPLE_DESCRIPTION_INDEX = 0x000002;
const TFHD_DEFAULT_SAMPLE_DURATION = 0x000008;
const TRUN_DATA_OFFSET = 0x000001;
const TRUN_FIRST_SAMPLE_FLAGS = 0x000004;
const TRUN_SAMPLE_DURATION = 0x000100;
const TRUN_SAMPLE_SIZE = 0x000200;
const TRUN_SAMPLE_FLAGS = 0x000400;
const TRUN_SAMPLE_COMPOSITION_TIME_OFFSET = 0x000800;

class UnprovenTimingError extends Error {}

function requireTimingBytes(byteLength, needed, type) {
    if (byteLength < needed) {
        throw new UnprovenTimingError(`its ${type} box is truncated`);
    }
}

async function readTimingBox(file, box, minimumBytes) {
    const length = box.size - box.headerSize;
    if (length > MAX_TIMING_BOX_BYTES) {
        throw new UnprovenTimingError(`its ${box.type} box is ${length} bytes long`);
    }
    const view = await readBytes(file, box.offset + box.headerSize, length);
    requireTimingBytes(view.byteLength, minimumBytes, box.type);
    return view;
}

function readTimingUint64(view, offset, type) {
    const value = view.getUint32(offset) * 0x100000000 + view.getUint32(offset + 4);
    if (!Number.isSafeInteger(value)) {
        throw new UnprovenTimingError(`its ${type} box holds a time too large to count exactly`);
    }
    return value;
}

function readTimingInt64(view, offset, type) {
    const value = view.getInt32(offset) * 0x100000000 + view.getUint32(offset + 4);
    if (!Number.isSafeInteger(value)) {
        throw new UnprovenTimingError(`its ${type} box holds a time too large to count exactly`);
    }
    return value;
}

function advanceDecodeTime(time, duration) {
    const next = time + duration;
    if (!Number.isSafeInteger(next)) {
        throw new UnprovenTimingError('its video track runs too long to count exactly');
    }
    return next;
}

function readHeaderTimescale(view, type) {
    const offset = view.getUint8(0) === 1 ? 20 : 12;
    requireTimingBytes(view.byteLength, offset + 4, type);
    const timescale = view.getUint32(offset);
    if (!timescale) {
        throw new UnprovenTimingError(`its ${type} box declares no timescale`);
    }
    return timescale;
}

function* iterateTimingBoxes(view, start, end) {
    let position = start;
    while (position < end) {
        requireTimingBytes(end - position, 8, 'movie fragment');
        let size = view.getUint32(position);
        const type = readBoxType(view, position + 4);
        let headerSize = 8;
        if (size === 1) {
            requireTimingBytes(end - position, 16, type);
            size = readTimingUint64(view, position + 8, type);
            headerSize = 16;
        } else if (size === 0) {
            size = end - position;
        }
        if (size < headerSize || size > end - position) {
            throw new UnprovenTimingError(`its ${type} box overruns the box that holds it`);
        }
        yield { type, start: position + headerSize, end: position + size };
        position += size;
    }
}

async function readTrackEdit(file, track, movieTimescale, mediaTimescale, strict = false) {
    const edts = await findBox(file, track.trakBody, track.trakEnd, 'edts');
    const elstBox = edts
        ? await findBox(file, edts.offset + edts.headerSize, edts.offset + edts.size, 'elst')
        : null;
    if (!elstBox) return null;

    const elst = await readTimingBox(file, elstBox, 8);
    const version = elst.getUint8(0);
    const entryCount = elst.getUint32(4);
    if (strict && (version > 1 || entryCount === 0)) {
        throw new UnprovenTimingError('its edit list version or empty edit list is unsupported');
    }
    if (entryCount === 0) return null;
    if (entryCount !== 1) {
        throw new UnprovenTimingError(`its video track has an edit list of ${entryCount} edits`);
    }

    const entryBytes = version === 1 ? 20 : 12;
    requireTimingBytes(elst.byteLength, 8 + entryBytes, 'elst');
    const segmentDuration = version === 1 ? readTimingUint64(elst, 8, 'elst') : elst.getUint32(8);
    const mediaTime = version === 1 ? readTimingInt64(elst, 16, 'elst') : elst.getInt32(12);
    const rateInteger = elst.getInt16(8 + entryBytes - 4);
    const rateFraction = elst.getInt16(8 + entryBytes - 2);
    if (mediaTime < 0) {
        throw new UnprovenTimingError('its video track has only an empty edit');
    }
    if (rateInteger !== 1 || rateFraction !== 0) {
        throw new UnprovenTimingError('its video track is edited to play at another speed');
    }

    let mediaDuration = Infinity;
    if (segmentDuration > 0) {
        if (!movieTimescale) {
            throw new UnprovenTimingError('it has no movie header timescale to read its edit list in');
        }
        const scaled = BigInt(segmentDuration) * BigInt(mediaTimescale);
        const ticks = (scaled + BigInt(movieTimescale) - 1n) / BigInt(movieTimescale);
        mediaDuration = ticks <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(ticks) : Infinity;
    }
    return { mediaTime, mediaDuration };
}

function createPresentedFrameCounter(edit, collectPresentationTimes = true) {
    const counter = {
        samples: 0,
        frameCount: 0,
        firstTime: Infinity,
        endTime: -Infinity,
        shortestSampleDuration: Infinity,
        longestSampleDuration: 0,
        presentationTimes: collectPresentationTimes ? [] : null,
        add(compositionTime, duration) {
            counter.samples += 1;
            if (counter.samples > MAX_TIMING_SAMPLES) {
                throw new UnprovenTimingError(`its video track holds more than ${MAX_TIMING_SAMPLES} samples`);
            }
            if (edit) {
                const offset = compositionTime - edit.mediaTime;
                if (offset < 0 || offset >= edit.mediaDuration) return;
            }
            if (!(duration > 0)) {
                throw new UnprovenTimingError('its sample table gives a presented frame no duration');
            }
            counter.frameCount += 1;
            counter.firstTime = Math.min(counter.firstTime, compositionTime);
            counter.endTime = Math.max(counter.endTime, advanceDecodeTime(compositionTime, duration));
            counter.shortestSampleDuration = Math.min(counter.shortestSampleDuration, duration);
            counter.longestSampleDuration = Math.max(counter.longestSampleDuration, duration);
            if (counter.presentationTimes) {
                if (counter.frameCount <= MAX_CADENCE_SAMPLES) {
                    counter.presentationTimes.push(compositionTime);
                } else {
                    counter.presentationTimes = null;
                }
            }
        },
    };
    return counter;
}

function measurePresentedFrameDurations(counter) {
    const times = counter.presentationTimes;
    if (!times?.length) return null;

    times.sort((left, right) => left - right);
    let shortest = Infinity;
    let longest = 0;
    for (let index = 1; index < times.length; index += 1) {
        const duration = times[index] - times[index - 1];
        if (!(duration > 0)) return null;
        shortest = Math.min(shortest, duration);
        longest = Math.max(longest, duration);
    }
    const lastDuration = counter.endTime - times[times.length - 1];
    if (!(lastDuration > 0)) return null;
    return {
        shortest: Math.min(shortest, lastDuration),
        longest: Math.max(longest, lastDuration),
    };
}

function readRunTable(view, type, signedValues) {
    const entryCount = view.getUint32(4);
    requireTimingBytes(view.byteLength, 8 + entryCount * 8, type);
    const runs = new Array(entryCount);
    let total = 0;
    for (let index = 0; index < entryCount; index += 1) {
        const offset = 8 + index * 8;
        const count = view.getUint32(offset);
        runs[index] = {
            count,
            value: signedValues ? view.getInt32(offset + 4) : view.getUint32(offset + 4),
        };
        total += count;
    }
    return { runs, total };
}

async function addSampleTableFrames(file, track, counter, strict = false) {
    const [sttsBox, cttsBox, stszBox, stz2Box] = await Promise.all([
        findBox(file, track.stblOffset, track.stblEnd, 'stts'),
        findBox(file, track.stblOffset, track.stblEnd, 'ctts'),
        findBox(file, track.stblOffset, track.stblEnd, 'stsz'),
        findBox(file, track.stblOffset, track.stblEnd, 'stz2'),
    ]);
    const sizeBox = stszBox || stz2Box;
    if (!sttsBox || !sizeBox) {
        throw new UnprovenTimingError('its video sample table is incomplete');
    }

    const sampleCount = (await readTimingBox(file, sizeBox, 12)).getUint32(8);
    const stts = await readTimingBox(file, sttsBox, 8);
    if (strict && (stts.getUint8(0) !== 0 || sampleCount > MAX_TIMING_SAMPLES)) {
        throw new UnprovenTimingError('its sample timing version or sample count is unsupported');
    }
    const timeToSample = readRunTable(stts, 'stts', false);
    if (timeToSample.total !== sampleCount) {
        throw new UnprovenTimingError(
            `its stts box times ${timeToSample.total} samples of the ${sampleCount} its ${sizeBox.type} box lists`
        );
    }
    const ctts = cttsBox ? await readTimingBox(file, cttsBox, 8) : null;
    if (strict && ctts && ctts.getUint8(0) > 1) {
        throw new UnprovenTimingError('its composition timing version is unsupported');
    }
    const compositionOffsets = ctts
        ? readRunTable(ctts, 'ctts', !strict || ctts.getUint8(0) === 1)
        : null;
    if (strict && (timeToSample.runs.some(run => !run.count || !run.value)
        || compositionOffsets?.runs.some(run => !run.count
            || (ctts.getUint8(0) === 0 && run.value > 0x7fffffff)))) {
        throw new UnprovenTimingError('its timing runs are empty or composition offsets are ambiguous');
    }
    if (compositionOffsets && compositionOffsets.total !== sampleCount) {
        throw new UnprovenTimingError(
            `its ctts box offsets ${compositionOffsets.total} samples of the ${sampleCount} its stts box times`
        );
    }

    let decodeTime = 0;
    let offsetRun = 0;
    let offsetsLeft = compositionOffsets?.runs[0]?.count ?? 0;
    for (const { count, value: duration } of timeToSample.runs) {
        for (let index = 0; index < count; index += 1) {
            let compositionOffset = 0;
            if (compositionOffsets) {
                while (offsetsLeft === 0) {
                    offsetRun += 1;
                    offsetsLeft = compositionOffsets.runs[offsetRun].count;
                }
                compositionOffset = compositionOffsets.runs[offsetRun].value;
                offsetsLeft -= 1;
            }
            counter.add(decodeTime + compositionOffset, duration);
            decodeTime = advanceDecodeTime(decodeTime, duration);
        }
    }
    return decodeTime;
}

function addTrackRunFrames(view, run, counter, defaultDuration, decodeTime) {
    requireTimingBytes(run.end - run.start, 8, 'trun');
    const version = view.getUint8(run.start);
    if (version > 1) {
        throw new UnprovenTimingError(`a movie fragment uses trun version ${version}`);
    }
    const flags = view.getUint32(run.start) & 0x00ffffff;
    const sampleCount = view.getUint32(run.start + 4);
    let position = run.start + 8;
    if (flags & TRUN_DATA_OFFSET) position += 4;
    if (flags & TRUN_FIRST_SAMPLE_FLAGS) position += 4;

    const sampleBytes = 4 * [
        TRUN_SAMPLE_DURATION,
        TRUN_SAMPLE_SIZE,
        TRUN_SAMPLE_FLAGS,
        TRUN_SAMPLE_COMPOSITION_TIME_OFFSET,
    ].filter((field) => flags & field).length;
    requireTimingBytes(run.end - position, sampleCount * sampleBytes, 'trun');
    if (!(flags & TRUN_SAMPLE_DURATION) && defaultDuration === null) {
        throw new UnprovenTimingError('a movie fragment gives its samples no duration');
    }

    let time = decodeTime;
    for (let index = 0; index < sampleCount; index += 1) {
        let duration = defaultDuration;
        let compositionOffset = 0;
        if (flags & TRUN_SAMPLE_DURATION) {
            duration = view.getUint32(position);
            position += 4;
        }
        if (flags & TRUN_SAMPLE_SIZE) position += 4;
        if (flags & TRUN_SAMPLE_FLAGS) position += 4;
        if (flags & TRUN_SAMPLE_COMPOSITION_TIME_OFFSET) {
            compositionOffset = view.getInt32(position);
            position += 4;
        }
        counter.add(time + compositionOffset, duration);
        time = advanceDecodeTime(time, duration);
    }
    return time;
}

function addTrackFragmentFrames(view, traf, counter, trackId, trackDefaultDuration, decodeTime) {
    let header = null;
    let baseDecodeTime = null;
    const runs = [];
    for (const child of iterateTimingBoxes(view, traf.start, traf.end)) {
        if (child.type === 'tfhd') {
            requireTimingBytes(child.end - child.start, 8, 'tfhd');
            const flags = view.getUint32(child.start) & 0x00ffffff;
            let position = child.start + 8;
            if (flags & TFHD_BASE_DATA_OFFSET) position += 8;
            if (flags & TFHD_SAMPLE_DESCRIPTION_INDEX) position += 4;
            let defaultDuration = null;
            if (flags & TFHD_DEFAULT_SAMPLE_DURATION) {
                requireTimingBytes(child.end - position, 4, 'tfhd');
                defaultDuration = view.getUint32(position) || null;
            }
            header = { trackId: view.getUint32(child.start + 4), defaultDuration };
        } else if (child.type === 'tfdt') {
            const version = view.getUint8(child.start);
            requireTimingBytes(child.end - child.start, version === 1 ? 12 : 8, 'tfdt');
            baseDecodeTime = version === 1
                ? readTimingUint64(view, child.start + 4, 'tfdt')
                : view.getUint32(child.start + 4);
        } else if (child.type === 'trun') {
            runs.push(child);
        }
    }
    if (!header) {
        throw new UnprovenTimingError('a movie fragment has a track fragment with no header');
    }
    if (header.trackId !== trackId) return decodeTime;

    let time = baseDecodeTime ?? decodeTime;
    const defaultDuration = header.defaultDuration ?? trackDefaultDuration;
    for (const run of runs) {
        time = addTrackRunFrames(view, run, counter, defaultDuration, time);
    }
    return time;
}

async function addMovieFragmentFrames(file, moov, trackId, counter, decodeTime) {
    const mvex = await findBox(file, moov.offset + moov.headerSize, moov.offset + moov.size, 'mvex');
    if (!mvex) return;

    let trackDefaultDuration = null;
    for (const trexBox of await findAllBoxes(file, mvex.offset + mvex.headerSize, mvex.offset + mvex.size, 'trex')) {
        const trex = await readTimingBox(file, trexBox, 24);
        if (trex.getUint32(4) === trackId) {
            trackDefaultDuration = trex.getUint32(12) || null;
        }
    }

    let time = decodeTime;
    for await (const box of iterateBoxes(file, 0, file.size)) {
        if (box.type !== 'moof') continue;
        const moof = await readTimingBox(file, box, 0);
        for (const child of iterateTimingBoxes(moof, 0, moof.byteLength)) {
            if (child.type === 'traf') {
                time = addTrackFragmentFrames(moof, child, counter, trackId, trackDefaultDuration, time);
            }
        }
    }
}

async function measureVideoPresentation(file, track, strict = false) {
    const moov = await findBox(file, 0, file.size, 'moov');
    const moovBody = moov.offset + moov.headerSize;
    const moovEnd = moov.offset + moov.size;
    const [mvhdBox, mdhdBox, tkhdBox] = await Promise.all([
        findBox(file, moovBody, moovEnd, 'mvhd'),
        findBox(file, track.mdiaBody, track.mdiaEnd, 'mdhd'),
        findBox(file, track.trakBody, track.trakEnd, 'tkhd'),
    ]);
    if (!mdhdBox || !tkhdBox) {
        throw new UnprovenTimingError('its video track has no media or track header');
    }

    const mdhd = await readTimingBox(file, mdhdBox, 16);
    const mvhd = mvhdBox ? await readTimingBox(file, mvhdBox, 16) : null;
    const timescale = readHeaderTimescale(mdhd, 'mdhd');
    const movieTimescale = mvhd ? readHeaderTimescale(mvhd, 'mvhd') : null;
    const tkhd = await readTimingBox(file, tkhdBox, 24);
    if (strict && [mdhd, mvhd, tkhd].some(header => header && header.getUint8(0) > 1)) {
        throw new UnprovenTimingError('its movie or track timing header version is unsupported');
    }
    const trackId = tkhd.getUint32(tkhd.getUint8(0) === 1 ? 20 : 12);

    if (strict) {
        if (await findBox(file, moovBody, moovEnd, 'mvex') || await findBox(file, 0, file.size, 'moof')) {
            throw new UnprovenTimingError('fragmented video has no supported constant-cadence proof');
        }
    }
    const edit = await readTrackEdit(file, track, movieTimescale, timescale, strict);
    const counter = createPresentedFrameCounter(edit, !strict);
    const tableEnd = await addSampleTableFrames(file, track, counter, strict);
    if (!strict) await addMovieFragmentFrames(file, moov, trackId, counter, tableEnd);

    if (counter.frameCount === 0) {
        throw new UnprovenTimingError(
            edit ? 'no frame of its video track falls inside the track\'s edit' : 'its video track has no frames'
        );
    }
    if (counter.frameCount < counter.samples) {
        throw new UnprovenTimingError(
            `its edit shows ${counter.frameCount} of its ${counter.samples} frames, and Firefox plays them all`
        );
    }
    const presentationStart = edit ? edit.mediaTime : 0;
    if (counter.firstTime !== presentationStart) {
        throw new UnprovenTimingError(
            edit
                ? `its edit begins ${counter.firstTime - presentationStart} ticks before its first whole frame`
                : `its first frame is presented ${counter.firstTime} ticks from zero and no edit list places it`
        );
    }

    const constantSampleDuration = counter.shortestSampleDuration === counter.longestSampleDuration;
    if (strict) {
        const duration = counter.shortestSampleDuration;
        const span = counter.endTime - counter.firstTime;
        if (!constantSampleDuration || span !== counter.frameCount * duration) {
            throw new UnprovenTimingError('its presentation is not a constant contiguous frame grid');
        }
        if (edit && (!Number.isFinite(edit.mediaDuration)
            || Math.abs(edit.mediaDuration - span) > Math.ceil(timescale / movieTimescale)
            || Math.abs(edit.mediaDuration - span) >= duration)) {
            throw new UnprovenTimingError('its edit does not cover the whole presentation');
        }
        const occupied = new Uint8Array(Math.ceil(counter.frameCount / 8));
        await addSampleTableFrames(file, track, {
            add(time) {
                const index = (time - counter.firstTime) / duration;
                if (!Number.isInteger(index) || index < 0 || index >= counter.frameCount) {
                    throw new UnprovenTimingError('its composition timestamps leave the constant frame grid');
                }
                const byte = Math.floor(index / 8);
                const bit = 1 << (index % 8);
                if (occupied[byte] & bit) {
                    throw new UnprovenTimingError('its composition timestamps repeat a frame position');
                }
                occupied[byte] |= bit;
            },
        }, true);
    }

    const presentedDurations = strict
        ? { shortest: counter.shortestSampleDuration, longest: counter.longestSampleDuration }
        : measurePresentedFrameDurations(counter);
    const shortestFrameDurationTicks = presentedDurations?.shortest ?? null;
    const longestFrameDurationTicks = presentedDurations?.longest ?? null;
    const frameDurationTicks = shortestFrameDurationTicks === longestFrameDurationTicks
        ? shortestFrameDurationTicks
        : null;
    const rateDivisor = frameDurationTicks ? greatestCommonDivisor(timescale, frameDurationTicks) : 1;
    return {
        proven: true,
        timescale,
        frameCount: counter.frameCount,
        durationTicks: counter.endTime - presentationStart,
        frameDurationTicks,
        shortestFrameDurationTicks,
        longestFrameDurationTicks,
        frameRateNumerator: frameDurationTicks ? timescale / rateDivisor : null,
        frameRateDenominator: frameDurationTicks ? frameDurationTicks / rateDivisor : null,
    };
}

export async function readVideoPresentationTiming(file) {
    const trackCount = await countVideoTracks(file);
    if (trackCount > 1) {
        return {
            proven: false,
            reason: `it has ${trackCount} video tracks and container timing cannot be bound to the browser-presented track`,
        };
    }
    const track = await findStsd(file, 'vide');
    if (!track) return null;
    try {
        return await measureVideoPresentation(file, track);
    } catch (error) {
        if (error instanceof UnprovenTimingError) {
            return { proven: false, reason: error.message };
        }
        throw error;
    }
}

export async function extractAudioAsMP4(file) {
    const audioInfo = await findStsd(file, 'soun');
    if (!audioInfo) return null;

    return file.arrayBuffer();
}

const MP4Demuxer = {
    probeMP4Codec,
    probeAudioTrackMetadata,
    probeDeclaredPictureFormat,
    describeDeclaredPictureFormat,
    decodeVvcPictureFormat,
    countVideoTracks,
    buildVideoSampleIndex,
    buildAudioSampleIndex,
    parseVVCC,
    readAccessUnit,
    getTrackMetadata,
    getLightweightTrackMetadata,
    getCodecDescription,
    extractAudioAsMP4
};

export default MP4Demuxer;
