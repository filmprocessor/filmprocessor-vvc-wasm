import {
  countVideoTracks,
  findAllBoxes,
  findBox,
  findStsd,
  iterateBoxes,
  readBoxType,
  readBytes,
} from './boxes.js';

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

export function resolveConstantFrameTiming({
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
  const frameRateProven =
    sampleCountProven &&
    constantSampleDeltaProven &&
    Number.isSafeInteger(constantSampleDelta) &&
    constantSampleDelta > 0 &&
    timescaleProven &&
    Number.isSafeInteger(timescale) &&
    timescale > 0;
  const rateDivisor = frameRateProven ? greatestCommonDivisor(timescale, constantSampleDelta) : 1;

  return {
    sampleCountProven,
    frameRateProven,
    frameRateNumerator: frameRateProven ? timescale / rateDivisor : null,
    frameRateDenominator: frameRateProven ? constantSampleDelta / rateDivisor : null,
  };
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

export class UnprovenTimingError extends Error {}

function requireTimingBytes(byteLength, needed, type) {
  if (byteLength < needed) {
    throw new UnprovenTimingError(`its ${type} box is truncated`);
  }
}

export async function readTimingBox(file, box, minimumBytes) {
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

export function readHeaderTimescale(view, type) {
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

export async function readTrackEdit(file, track, movieTimescale, mediaTimescale, strict = false) {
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
        throw new UnprovenTimingError(
          `its video track holds more than ${MAX_TIMING_SAMPLES} samples`,
        );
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
      `its stts box times ${timeToSample.total} samples of the ${sampleCount} its ${sizeBox.type} box lists`,
    );
  }
  const ctts = cttsBox ? await readTimingBox(file, cttsBox, 8) : null;
  if (strict && ctts && ctts.getUint8(0) > 1) {
    throw new UnprovenTimingError('its composition timing version is unsupported');
  }
  const compositionOffsets = ctts
    ? readRunTable(ctts, 'ctts', !strict || ctts.getUint8(0) === 1)
    : null;
  if (
    strict &&
    (timeToSample.runs.some((run) => !run.count || !run.value) ||
      compositionOffsets?.runs.some(
        (run) => !run.count || (ctts.getUint8(0) === 0 && run.value > 0x7fffffff),
      ))
  ) {
    throw new UnprovenTimingError('its timing runs are empty or composition offsets are ambiguous');
  }
  if (compositionOffsets && compositionOffsets.total !== sampleCount) {
    throw new UnprovenTimingError(
      `its ctts box offsets ${compositionOffsets.total} samples of the ${sampleCount} its stts box times`,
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

  const sampleBytes =
    4 *
    [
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
      baseDecodeTime =
        version === 1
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
  for (const trexBox of await findAllBoxes(
    file,
    mvex.offset + mvex.headerSize,
    mvex.offset + mvex.size,
    'trex',
  )) {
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
  if (strict && [mdhd, mvhd, tkhd].some((header) => header && header.getUint8(0) > 1)) {
    throw new UnprovenTimingError('its movie or track timing header version is unsupported');
  }
  const trackId = tkhd.getUint32(tkhd.getUint8(0) === 1 ? 20 : 12);

  if (strict) {
    if (
      (await findBox(file, moovBody, moovEnd, 'mvex')) ||
      (await findBox(file, 0, file.size, 'moof'))
    ) {
      throw new UnprovenTimingError('fragmented video has no supported constant-cadence proof');
    }
  }
  const edit = await readTrackEdit(file, track, movieTimescale, timescale, strict);
  const counter = createPresentedFrameCounter(edit, !strict);
  const tableEnd = await addSampleTableFrames(file, track, counter, strict);
  if (!strict) await addMovieFragmentFrames(file, moov, trackId, counter, tableEnd);

  if (counter.frameCount === 0) {
    throw new UnprovenTimingError(
      edit
        ? "no frame of its video track falls inside the track's edit"
        : 'its video track has no frames',
    );
  }
  if (counter.frameCount < counter.samples) {
    throw new UnprovenTimingError(
      `its edit shows ${counter.frameCount} of its ${counter.samples} frames, and Firefox plays them all`,
    );
  }
  const presentationStart = edit ? edit.mediaTime : 0;
  if (counter.firstTime !== presentationStart) {
    throw new UnprovenTimingError(
      edit
        ? `its edit begins ${counter.firstTime - presentationStart} ticks before its first whole frame`
        : `its first frame is presented ${counter.firstTime} ticks from zero and no edit list places it`,
    );
  }

  const constantSampleDuration = counter.shortestSampleDuration === counter.longestSampleDuration;
  if (strict) {
    const duration = counter.shortestSampleDuration;
    const span = counter.endTime - counter.firstTime;
    if (!constantSampleDuration || span !== counter.frameCount * duration) {
      throw new UnprovenTimingError('its presentation is not a constant contiguous frame grid');
    }
    if (
      edit &&
      (!Number.isFinite(edit.mediaDuration) ||
        Math.abs(edit.mediaDuration - span) > Math.ceil(timescale / movieTimescale) ||
        Math.abs(edit.mediaDuration - span) >= duration)
    ) {
      throw new UnprovenTimingError('its edit does not cover the whole presentation');
    }
    const occupied = new Uint8Array(Math.ceil(counter.frameCount / 8));
    await addSampleTableFrames(
      file,
      track,
      {
        add(time) {
          const index = (time - counter.firstTime) / duration;
          if (!Number.isInteger(index) || index < 0 || index >= counter.frameCount) {
            throw new UnprovenTimingError(
              'its composition timestamps leave the constant frame grid',
            );
          }
          const byte = Math.floor(index / 8);
          const bit = 1 << (index % 8);
          if (occupied[byte] & bit) {
            throw new UnprovenTimingError('its composition timestamps repeat a frame position');
          }
          occupied[byte] |= bit;
        },
      },
      true,
    );
  }

  const presentedDurations = strict
    ? { shortest: counter.shortestSampleDuration, longest: counter.longestSampleDuration }
    : measurePresentedFrameDurations(counter);
  const shortestFrameDurationTicks = presentedDurations?.shortest ?? null;
  const longestFrameDurationTicks = presentedDurations?.longest ?? null;
  const frameDurationTicks =
    shortestFrameDurationTicks === longestFrameDurationTicks ? shortestFrameDurationTicks : null;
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
