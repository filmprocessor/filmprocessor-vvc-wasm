export async function readBytes(file, offset, length) {
  const blob = file.slice(offset, offset + length);
  const buffer = await blob.arrayBuffer();
  return new DataView(buffer);
}

export async function readUint8Array(file, offset, length) {
  const blob = file.slice(offset, offset + length);
  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
}

export function readBoxType(dv, offset) {
  return String.fromCharCode(
    dv.getUint8(offset),
    dv.getUint8(offset + 1),
    dv.getUint8(offset + 2),
    dv.getUint8(offset + 3),
  );
}

function decodeMdhdLanguage(bits) {
  if (!Number.isInteger(bits) || bits === 0) return null;
  const chars = [(bits >> 10) & 0x1f, (bits >> 5) & 0x1f, bits & 0x1f];
  if (chars.some((value) => value < 1 || value > 26)) return null;
  return String.fromCharCode(...chars.map((value) => value + 0x60));
}

async function readTrackLanguage(file, mdiaBody, mdiaEnd) {
  const mdhd = await findBox(file, mdiaBody, mdiaEnd, 'mdhd');
  if (!mdhd) return null;
  const bodyLength = mdhd.size - mdhd.headerSize;
  if (bodyLength < 24) return null;
  const data = await readBytes(file, mdhd.offset + mdhd.headerSize, Math.min(bodyLength, 36));
  const languageOffset = data.getUint8(0) === 1 ? 32 : 20;
  if (data.byteLength < languageOffset + 2) return null;
  const code = data.getUint16(languageOffset) & 0x7fff;
  return { name: decodeMdhdLanguage(code), code };
}

export async function* iterateBoxes(file, startOffset, endOffset) {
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

export async function findBox(file, startOffset, endOffset, type) {
  for await (const box of iterateBoxes(file, startOffset, endOffset)) {
    if (box.type === type) return box;
  }
  return null;
}

export async function findAllBoxes(file, startOffset, endOffset, type) {
  const results = [];
  for await (const box of iterateBoxes(file, startOffset, endOffset)) {
    if (box.type === type) results.push(box);
  }
  return results;
}

export async function findStsd(file, handlerType) {
  const matches = await findAllStsd(file, handlerType);
  return matches[0] || null;
}

export async function findAllStsd(file, handlerType, preserveUnreadable = false) {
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

    const hdlrData = await readBytes(
      file,
      hdlr.offset + hdlr.headerSize,
      Math.min(hdlr.size - hdlr.headerSize, 24),
    );
    const handler = readBoxType(hdlrData, 8);
    if (handler !== handlerType) continue;

    const unreadable = {
      trackIndex: currentTrackIndex,
      enabled,
      inMovie,
      alternateGroup,
      language,
      languageCode,
    };
    const slot = matches.length;
    if (preserveUnreadable) matches.push(unreadable);

    const minf = await findBox(file, mdiaBody, mdiaEnd, 'minf');
    if (!minf) continue;
    const stbl = await findBox(
      file,
      minf.offset + minf.headerSize,
      minf.offset + minf.size,
      'stbl',
    );
    if (!stbl) continue;
    const stsd = await findBox(
      file,
      stbl.offset + stbl.headerSize,
      stbl.offset + stbl.size,
      'stsd',
    );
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
      trakEnd,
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
    const hdlr = await findBox(
      file,
      mdia.offset + mdia.headerSize,
      mdia.offset + mdia.size,
      'hdlr',
    );
    if (!hdlr || hdlr.size - hdlr.headerSize < 12) continue;
    const hdlrData = await readBytes(file, hdlr.offset + hdlr.headerSize, 12);
    if (readBoxType(hdlrData, 8) === 'vide') count += 1;
  }
  return count;
}
