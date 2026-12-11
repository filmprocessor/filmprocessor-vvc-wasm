# FilmProcessor VVC Wasm Decoder

Standalone JavaScript bindings and a portable Emscripten build for Fraunhofer
VVdeC. Decode H.266/VVC Annex-B data into owned YUV 4:2:0 frame arrays,
or play local VVC MP4 files with synchronised PCM/AAC sound.

## Build

Prerequisites: Git, CMake, Python 3 and an activated Emscripten SDK, or supply
`EMSDK_DIR`. The build fetches VVdeC v2.3.0 at the pinned commit
`edd47ab839a73e47d672b1f1ad071725eb955f93`, builds single-threaded SIMD Wasm,
and writes matching `dist/vvdec.js` and `dist/vvdec.wasm` files.

```sh
EMSDK_DIR=/path/to/emsdk npm run build
npm test
npm run test:wasm
```

Set `BUILD_JOBS` to change build parallelism (default 4). Build outputs are not
committed. Keep the generated loader and binary together from the same build.
The Wasm module requires SIMD, but not SharedArrayBuffer or cross-origin isolation.

## Use

Clone and build this repository. It is not published to npm yet.

```js
import { createVVCDecoder, splitAnnexB } from './src/index.js';

const decoder = await createVVCDecoder();
try {
  for (const nal of splitAnnexB(bytes)) {
    const frame = decoder.decodeAccessUnit(nal);
    if (frame) consume(frame);
  }
  for (let frame; (frame = decoder.flushFrame());) consume(frame);
} finally {
  decoder.destroy();
}
```

`createVVCDecoder(options)` accepts `moduleUrl`, `wasmUrl`, `wasmBinary`,
`moduleFactory` and `log`. In Node, supply `wasmBinary` read from the built file.
Each decoder owns a module and native context. `version` exposes the upstream
version. Default logging is silent.

`decodeAccessUnit(Uint8Array)` returns a copied frame or `null` while buffered;
decode errors throw. Input is Annex-B NAL/access-unit data, not MP4 samples.
`flushFrame()` drains delayed output until null, after which new input requires
a new decoder. `destroy()` is idempotent; calls after destruction throw.

Frames contain `width`, `height`, `bitDepth`, `colorFormat`, `yPlane`, `uPlane`
and `vPlane`. This wrapper supports 8/10-bit YUV 4:2:0. Chroma planes are rounded
up for odd dimensions, row padding is removed, and arrays remain valid after the
next decode. Other chroma formats are rejected explicitly.

## MP4 playback with sound

Build the decoder, serve the repository with `python3 -m http.server 8080`, and
open `examples/player.html`. Load a local non-fragmented VVC MP4/MOV file with
PCM or AAC audio, then press Play. Controls include pause/resume, volume and
seeking. Sound starts only after a user gesture. Files remain on the device.

The player uses the AudioContext clock and container presentation timestamps.
AAC decoding requires browser WebCodecs support. Multichannel audio is retained
in the decoded buffer; the browser mixes it for the available output device.
No spatial panning algorithms are included.

```js
import {openVVCMP4} from './src/player.js';
const player = await openVVCMP4(file, {canvas, matrix: 'bt709'});
await player.play(); // call from a user interaction
await player.seek(10);
player.pause();
await player.close();
```

This is a bounded local-file demo: 64 MiB input and 128 MiB decoded audio by
default. Audio is decoded before playback. Seeking decodes picture from the
beginning, so distant seeks can be slow. The player does not support fragmented
MP4, encrypted media, streaming delivery or arbitrary edit lists. It does not
claim feature-length or realtime 4K performance. Await playback control calls.
The caller supplies the correct colour matrix and range; no HDR tone mapping is
performed. The player owns and closes its AudioContext, including an injected one.

The audio reader is the `@filmprocessor/audio-streams` package, installed by
`npm ci` from its repository at a pinned commit. A page that loads
`src/player.js` without a bundler maps that name with an import map, as
`examples/player.html` does. No network authentication, product policies or
FilmProcessor service integration is bundled.

## Raw-stream preview

Serve the built repository with `python3 -m http.server 8080` and open
`examples/preview.html`. Select a small raw `.vvc`/`.266` Annex-B file and choose
its frame rate, matrix and range. The demo caps files at 64 MiB and uses fixed-rate
pacing. It has no audio, seeking or MP4 demuxing.

`yuv420ToRGBA(frame, { matrix, fullRange })` is an 8-bit preview conversion.
Choose `bt601`, `bt709` or `bt2020` explicitly; the wrapper does not infer VUI
colour metadata. It does not tone-map HDR or perform display colour management.

## Scope and validation

The package contains a decoder integration and a bounded local MP4 player.
No claim is made for realtime 4K, feature-length playback or universal browser
support. Unit tests exercise frame copying, lifecycle, Annex-B splitting and
conversion. `test:wasm` exercises the real local build with a synthetic fixture.
The fixture contains no third-party footage; its provenance is in `test/fixtures/README.md`.

## Browser regression

After building, run `npm ci`, `npx playwright install chromium`, then
`npm run test:browser`. The Chromium harness is headless and muted. Tests measure
audio buffers without listening. They cover raw-stream decoding, five MP4 cold
starts, 30 seconds of playback, picture/audio clock alignment, pause/resume,
forward/backward seeking, and six-channel AAC decoding. Synthetic MP4 fixtures
use all-intra VVC; reordered and complex edited streams need broader coverage.

## Development

Run `npm ci`, then `npm run lint`, `npm run format:check` and `npm test`.
`npm run format` applies the Prettier style. Type definitions sit beside the
sources in `src/*.d.ts`, and `test/types.test.js` checks that they declare
every export. The MP4 reader is split into modules under `src/mp4/`, re-exported
by `src/mp4-demuxer.js`.

## Licensing

FilmProcessor's wrapper is BSD-3-Clause-Clear. VVdeC and its SIMD dependency
retain their upstream notices under `licenses/`; preserve these when distributing
built artifacts. VVdeC is a Fraunhofer trademark. This project is an independent
integration, not an endorsement.

The Clear BSD license grants **no patent rights**. Open-source availability does
not establish that VVC use is royalty-free. See `LICENSE`, `NOTICE` and the exact
[VVdeC license](https://github.com/fraunhoferhhi/vvdec/blob/v2.3.0/LICENSE.txt).
