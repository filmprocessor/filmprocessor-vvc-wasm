export async function createVVCDecoder({
  moduleFactory,
  moduleUrl = new URL('../dist/vvdec.js', import.meta.url),
  wasmUrl = new URL('../dist/vvdec.wasm', import.meta.url),
  wasmBinary,
  log = () => {},
} = {}) {
  const factory = moduleFactory ?? (await import(String(moduleUrl))).default;
  const module = await factory({
    ...(wasmBinary ? { wasmBinary } : {}),
    locateFile: (name, prefix) => (name.endsWith('.wasm') ? String(wasmUrl) : prefix + name),
    print: log,
    printErr: log,
  });
  const bind = (name, result, args) => module.cwrap(`vvdec_wasm_${name}`, result, args);
  const create = bind('create', 'number', ['number']);
  const decode = bind('decode_au', 'number', ['number', 'number', 'number']);
  const flush = bind('flush', 'number', ['number']);
  const destroy = bind('destroy', null, ['number']);
  const width = bind('get_frame_width', 'number', ['number']);
  const height = bind('get_frame_height', 'number', ['number']);
  const depth = bind('get_frame_bitdepth', 'number', ['number']);
  const format = bind('get_frame_colorformat', 'number', ['number']);
  const data = bind('get_frame_data', 'number', ['number', 'number']);
  const stride = bind('get_frame_stride', 'number', ['number', 'number']);
  const bps = bind('get_frame_bytes_per_sample', 'number', ['number', 'number']);
  const version = bind('get_version', 'string', [])();
  let handle = create(0);
  let flushing = false;
  let ended = false;
  if (!handle) throw new Error('VVdeC could not create a decoder');
  const active = () => {
    if (!handle) throw new Error('Decoder is destroyed');
  };
  function frame() {
    const w = width(handle),
      h = height(handle),
      bitDepth = depth(handle);
    if (format(handle) !== 1) throw new Error('Only YUV 4:2:0 output is supported');
    if (
      !Number.isInteger(w) ||
      !Number.isInteger(h) ||
      w <= 0 ||
      h <= 0 ||
      ![8, 10].includes(bitDepth)
    ) {
      throw new Error('Unsupported decoded frame dimensions or bit depth');
    }
    const planes = [0, 1, 2].map((plane) => {
      const pw = plane ? Math.ceil(w / 2) : w;
      const ph = plane ? Math.ceil(h / 2) : h;
      const bytes = bps(handle, plane),
        ptr = data(handle, plane),
        row = stride(handle, plane);
      if (
        ![1, 2].includes(bytes) ||
        bytes !== (bitDepth > 8 ? 2 : 1) ||
        !ptr ||
        ptr % bytes ||
        row % bytes ||
        row < pw * bytes ||
        ptr + (ph - 1) * row + pw * bytes > module.HEAPU8.length
      ) {
        throw new Error('Invalid decoded plane bounds');
      }
      const output = bytes === 1 ? new Uint8Array(pw * ph) : new Uint16Array(pw * ph);
      const heap = bytes === 1 ? module.HEAPU8 : module.HEAPU16;
      for (let y = 0; y < ph; y++)
        output.set(heap.subarray((ptr + y * row) / bytes, (ptr + y * row) / bytes + pw), y * pw);
      return output;
    });
    return {
      width: w,
      height: h,
      bitDepth,
      colorFormat: 1,
      yPlane: planes[0],
      uPlane: planes[1],
      vPlane: planes[2],
    };
  }
  return {
    version,
    decodeAccessUnit(bytes) {
      active();
      if (flushing) throw new Error('Cannot decode after flushing; create a new decoder');
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 64 * 1024 * 1024)
        throw new TypeError('Expected 1–67108864 bytes of Annex-B data');
      const ptr = module._malloc(bytes.length);
      if (!ptr) throw new Error('Wasm allocation failed');
      let result;
      try {
        module.HEAPU8.set(bytes, ptr);
        result = decode(handle, ptr, bytes.length);
      } finally {
        module._free(ptr);
      }
      if (result < 0) throw new Error(`VVdeC decode failed (${result})`);
      return result === 1 ? frame() : null;
    },
    flushFrame() {
      active();
      flushing = true;
      if (ended) return null;
      const result = flush(handle);
      if (result < 0) throw new Error(`VVdeC flush failed (${result})`);
      if (result === 0) return frame();
      ended = true;
      return null;
    },
    destroy() {
      if (handle) {
        const old = handle;
        handle = 0;
        destroy(old);
      }
    },
  };
}

export function* splitAnnexB(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
  let start = -1;
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] !== 0 || bytes[i + 1] !== 0) continue;
    const length = bytes[i + 2] === 1 ? 3 : bytes[i + 2] === 0 && bytes[i + 3] === 1 ? 4 : 0;
    if (!length) continue;
    if (start >= 0) yield bytes.subarray(start, i);
    start = i;
    i += length - 1;
  }
  if (start < 0) throw new Error('Annex-B start code not found');
  yield bytes.subarray(start);
}

export function yuv420ToRGBA(frame, { matrix, fullRange = false } = {}) {
  if (!['bt601', 'bt709', 'bt2020'].includes(matrix))
    throw new Error('Choose bt601, bt709 or bt2020 explicitly');
  const { width: w, height: h, bitDepth, yPlane, uPlane, vPlane } = frame;
  const cw = Math.ceil(w / 2),
    ch = Math.ceil(h / 2);
  if (
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    w <= 0 ||
    h <= 0 ||
    ![8, 10].includes(bitDepth) ||
    yPlane.length < w * h ||
    uPlane.length < cw * ch ||
    vPlane.length < cw * ch
  )
    throw new Error('Invalid YUV420 frame');
  const [kr, kb] =
    matrix === 'bt601' ? [0.299, 0.114] : matrix === 'bt709' ? [0.2126, 0.0722] : [0.2627, 0.0593];
  const kg = 1 - kr - kb,
    scale = 2 ** (bitDepth - 8),
    max = 2 ** bitDepth - 1;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x,
        c = (y >> 1) * cw + (x >> 1);
      const l = fullRange ? yPlane[i] / max : (yPlane[i] - 16 * scale) / (219 * scale);
      const u = (uPlane[c] - 128 * scale) / (fullRange ? max : 224 * scale);
      const v = (vPlane[c] - 128 * scale) / (fullRange ? max : 224 * scale);
      rgba[i * 4] = 255 * (l + 2 * (1 - kr) * v);
      rgba[i * 4 + 1] = 255 * (l - ((2 * kb * (1 - kb)) / kg) * u - ((2 * kr * (1 - kr)) / kg) * v);
      rgba[i * 4 + 2] = 255 * (l + 2 * (1 - kb) * u);
      rgba[i * 4 + 3] = 255;
    }
  return rgba;
}
