# FilmProcessor VVC Wasm Decoder

Standalone JavaScript bindings and a portable Emscripten build for Fraunhofer
VVdeC. Decode H.266/VVC Annex-B data into owned YUV 4:2:0 frame arrays.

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

## Silent preview

Serve the built repository with `python3 -m http.server 8080` and open
`examples/preview.html`. Select a small raw `.vvc`/`.266` Annex-B file and choose
its frame rate, matrix and range. The demo caps files at 64 MiB and uses fixed-rate
pacing. It has no audio, seeking or MP4 demuxing.

`yuv420ToRGBA(frame, { matrix, fullRange })` is an 8-bit preview conversion.
Choose `bt601`, `bt709` or `bt2020` explicitly; the wrapper does not infer VUI
colour metadata. It does not tone-map HDR or perform display colour management.

## Scope and validation

The package is a decoder integration, not FilmProcessor's complete media player.
No claim is made for realtime 4K, feature-length playback or universal browser
support. Unit tests exercise frame copying, lifecycle, Annex-B splitting and
conversion. `test:wasm` exercises the real local build with a synthetic fixture.
The fixture contains no third-party footage; its provenance is in `test/fixtures/README.md`.

## Browser regression

After building, run `npm ci`, `npx playwright install chromium`, then
`npm run test:browser`. The Chromium harness is headless and muted.

## Licensing

FilmProcessor's wrapper is BSD-3-Clause-Clear. VVdeC and its SIMD dependency
retain their upstream notices under `licenses/`; preserve these when distributing
built artifacts. VVdeC is a Fraunhofer trademark. This project is an independent
integration, not an endorsement.

The Clear BSD license grants **no patent rights**. Open-source availability does
not establish that VVC use is royalty-free. See `LICENSE`, `NOTICE` and the exact
[VVdeC license](https://github.com/fraunhoferhhi/vvdec/blob/v2.3.0/LICENSE.txt).
