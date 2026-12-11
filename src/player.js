import { createVVCDecoder, yuv420ToRGBA } from './index.js';
import {
  buildVideoSampleIndex,
  parseVVCC,
  readAccessUnit,
  probeAudioTrackMetadata,
} from './mp4-demuxer.js';
import { openRangedAudioSource } from '@filmprocessor/audio-streams';

export async function openVVCMP4(
  file,
  {
    canvas,
    matrix = 'bt709',
    fullRange = false,
    onState = () => {},
    onError = () => {},
    maxFileBytes = 64 * 1024 * 1024,
    maxDecodedAudioBytes = 128 * 1024 * 1024,
    audioContext = new AudioContext(),
    decoderOptions = {},
  } = {},
) {
  let decoder, audioSource;
  try {
    if (!file || file.size > maxFileBytes) throw new Error('The MP4 demo file limit is 64 MiB.');
    if (!canvas?.getContext) throw new TypeError('A canvas is required.');
    const context = canvas.getContext('2d');
    const [index, config, audioMetadata] = await Promise.all([
      buildVideoSampleIndex(file),
      parseVVCC(file),
      probeAudioTrackMetadata(file, { throwOnError: true }),
    ]);
    if (!index?.samples?.length || !config || !['vvc1', 'vvi1'].includes(index.metadata.codec))
      throw new Error('Select a non-fragmented MP4 with a VVC video track.');
    const { timescale, presentationStart, sampleTableDuration } = index.metadata;
    if (!(timescale > 0) || !sampleTableDuration)
      throw new Error('The MP4 has no complete video timing table.');
    const timeline = index.samples
      .map((sample, decodeIndex) => ({
        ...sample,
        decodeIndex,
        time: (sample.dts + sample.compositionOffset - presentationStart) / timescale,
        seconds: sample.duration / timescale,
      }))
      .sort((a, b) => a.time - b.time || a.decodeIndex - b.decodeIndex);
    if (timeline.some((s) => !Number.isFinite(s.time) || !(s.seconds > 0)))
      throw new Error('Invalid video presentation timing.');
    const duration = timeline.at(-1).time + timeline.at(-1).seconds;
    if (!(duration > 0)) throw new Error('The MP4 has no positive presentation duration.');
    let audioBuffer = null;
    if (audioMetadata) {
      if (!audioMetadata.hasUsableTrack)
        throw new Error('The MP4 has audio but no enabled, readable audio track.');
      audioSource = await openRangedAudioSource(file);
      if (audioSource.frames * audioSource.channels * 4 > maxDecodedAudioBytes)
        throw new Error('Decoded audio exceeds the demo memory limit.');
      audioBuffer = audioContext.createBuffer(
        audioSource.channels,
        audioSource.frames,
        audioSource.sampleRate,
      );
      for (let start = 0; start < audioSource.frames; start += audioSource.sampleRate) {
        const count = Math.min(audioSource.sampleRate, audioSource.frames - start);
        const planes = await audioSource.read(start, count);
        planes.forEach((plane, ch) => audioBuffer.copyToChannel(plane, ch, start));
      }
      await audioSource.close();
      audioSource = null;
    }
    const analyser = audioContext.createAnalyser();
    const volume = audioContext.createGain();
    analyser.connect(volume);
    volume.connect(audioContext.destination);
    decoder = await createVVCDecoder(decoderOptions);
    let decodeCursor = 0,
      displayCursor = 0,
      nextFrame = null,
      flushed = false;
    let position = 0,
      startClock = 0,
      playing = false,
      closed = false,
      generation = 0,
      raf = 0,
      sound = null;
    let drawing = Promise.resolve();
    let lastFrameTime = null;
    const currentTime = () =>
      Math.min(
        duration,
        Math.max(
          0,
          playing ? position + Math.max(0, audioContext.currentTime - startClock) : position,
        ),
      );
    const publish = () =>
      onState({
        playing,
        closed,
        currentTime: currentTime(),
        duration,
        hasAudio: Boolean(audioBuffer),
        lastFrameTime,
      });
    const stopSound = () => {
      if (sound) {
        sound.onended = null;
        try {
          sound.stop();
        } catch (error) {
          if (error.name !== 'InvalidStateError') throw error;
        }
        sound.disconnect();
        sound = null;
      }
    };
    const pause = () => {
      if (closed) return;
      if (playing) position = currentTime();
      playing = false;
      generation++;
      cancelAnimationFrame(raf);
      stopSound();
      publish();
    };
    async function nextDecoded() {
      while (decodeCursor < index.samples.length) {
        const bytes = await readAccessUnit(
          file,
          index.samples[decodeCursor++],
          config.nalLengthSize,
        );
        const frame = decoder.decodeAccessUnit(bytes);
        if (frame) return { frame, time: timeline[displayCursor++]?.time };
      }
      if (!flushed) {
        const frame = decoder.flushFrame();
        if (frame) return { frame, time: timeline[displayCursor++]?.time };
        flushed = true;
      }
      return null;
    }
    const render = ({ frame, time }) => {
      if (closed) return;
      canvas.width = frame.width;
      canvas.height = frame.height;
      context.putImageData(
        new ImageData(yuv420ToRGBA(frame, { matrix, fullRange }), frame.width, frame.height),
        0,
        0,
      );
      lastFrameTime = time;
    };
    async function drawAt(time, ticket) {
      let selected = null;
      while (!closed && ticket === generation) {
        nextFrame ||= await nextDecoded();
        if (!nextFrame || nextFrame.time > time + 0.000001) break;
        selected = nextFrame;
        nextFrame = null;
      }
      if (selected && !closed && ticket === generation) render(selected);
    }
    async function resetVideo() {
      decoder.destroy();
      decoder = await createVVCDecoder(decoderOptions);
      decoder.decodeAccessUnit(config.configNALs);
      decodeCursor = 0;
      displayCursor = 0;
      nextFrame = null;
      flushed = false;
      lastFrameTime = null;
    }
    async function tick(ticket) {
      if (closed || !playing || ticket !== generation) return;
      try {
        drawing = drawAt(currentTime(), ticket);
        await drawing;
        if (closed || ticket !== generation) return;
        publish();
        if (currentTime() >= duration) {
          pause();
          position = duration;
          publish();
          return;
        }
        raf = requestAnimationFrame(() => tick(ticket));
      } catch (error) {
        pause();
        onError(error);
      }
    }
    async function play() {
      if (closed) throw new Error('Player is closed.');
      if (playing) return;
      if (position >= duration) await seek(0);
      await drawing;
      await audioContext.resume();
      if (closed) return;
      startClock = audioContext.currentTime + 0.05;
      if (audioBuffer && position < audioBuffer.duration) {
        sound = audioContext.createBufferSource();
        sound.buffer = audioBuffer;
        sound.connect(analyser);
        sound.start(startClock, position);
      }
      playing = true;
      const ticket = ++generation;
      publish();
      raf = requestAnimationFrame(() => tick(ticket));
    }
    async function seek(seconds) {
      if (closed) throw new Error('Player is closed.');
      if (!Number.isFinite(seconds)) throw new TypeError('Seek time must be finite.');
      const resume = playing;
      pause();
      await drawing;
      position = Math.max(0, Math.min(duration, seconds));
      await resetVideo();
      const ticket = ++generation;
      drawing = drawAt(position, ticket);
      await drawing;
      publish();
      if (resume) await play();
    }
    decoder.decodeAccessUnit(config.configNALs);
    drawing = drawAt(0, generation);
    await drawing;
    publish();
    let controls = Promise.resolve();
    const runControl = (action) => {
      const pending = controls.then(action);
      controls = pending.catch(() => {});
      return pending;
    };
    return {
      play: () => runControl(play),
      pause,
      seek: (seconds) => runControl(() => seek(seconds)),
      get currentTime() {
        return currentTime();
      },
      get duration() {
        return duration;
      },
      get playing() {
        return playing;
      },
      get lastFrameTime() {
        return lastFrameTime;
      },
      get audioChannels() {
        return audioBuffer?.numberOfChannels || 0;
      },
      get audioSampleRate() {
        return audioBuffer?.sampleRate || null;
      },
      get audioAnalyser() {
        return analyser;
      },
      setVolume(value) {
        if (!Number.isFinite(value) || value < 0 || value > 1)
          throw new RangeError('Volume must be between 0 and 1.');
        volume.gain.value = value;
      },
      async close() {
        if (closed) return;
        pause();
        closed = true;
        generation++;
        await controls;
        await drawing.catch(() => {});
        decoder.destroy();
        analyser.disconnect();
        volume.disconnect();
        await audioContext.close();
        publish();
      },
    };
  } catch (error) {
    await audioSource?.close();
    decoder?.destroy();
    await audioContext.close();
    throw error;
  }
}
