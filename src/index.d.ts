export interface VVdeCModule {
  HEAPU8: Uint8Array;
  HEAPU16: Uint16Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  cwrap(
    name: string,
    returnType: 'number' | 'string' | null,
    argTypes: string[],
  ): (...args: number[]) => number | string | void;
}
export interface VVdeCModuleOptions {
  wasmBinary?: ArrayBuffer | ArrayBufferView;
  locateFile(name: string, prefix: string): string;
  print(message: string): void;
  printErr(message: string): void;
}
export type VVdeCModuleFactory = (
  options: VVdeCModuleOptions,
) => VVdeCModule | Promise<VVdeCModule>;
export interface VVCDecoderOptions {
  moduleFactory?: VVdeCModuleFactory;
  moduleUrl?: URL | string;
  wasmUrl?: URL | string;
  wasmBinary?: ArrayBuffer | ArrayBufferView;
  log?: (message: string) => void;
}
export interface YUV420Frame {
  width: number;
  height: number;
  bitDepth: number;
  yPlane: Uint8Array | Uint16Array;
  uPlane: Uint8Array | Uint16Array;
  vPlane: Uint8Array | Uint16Array;
}
export interface VVCFrame8 extends YUV420Frame {
  bitDepth: 8;
  colorFormat: 1;
  yPlane: Uint8Array<ArrayBuffer>;
  uPlane: Uint8Array<ArrayBuffer>;
  vPlane: Uint8Array<ArrayBuffer>;
}
export interface VVCFrame10 extends YUV420Frame {
  bitDepth: 10;
  colorFormat: 1;
  yPlane: Uint16Array<ArrayBuffer>;
  uPlane: Uint16Array<ArrayBuffer>;
  vPlane: Uint16Array<ArrayBuffer>;
}
export type VVCFrame = VVCFrame8 | VVCFrame10;
export interface VVCDecoder {
  version: string;
  decodeAccessUnit(bytes: Uint8Array): VVCFrame | null;
  flushFrame(): VVCFrame | null;
  destroy(): void;
}
export type YUVMatrix = 'bt601' | 'bt709' | 'bt2020';
export interface YUV420ToRGBAOptions {
  matrix: YUVMatrix;
  fullRange?: boolean;
}
export function createVVCDecoder(options?: VVCDecoderOptions): Promise<VVCDecoder>;
export function splitAnnexB(bytes: Uint8Array): Generator<Uint8Array, void, undefined>;
export function yuv420ToRGBA(
  frame: YUV420Frame,
  options?: YUV420ToRGBAOptions,
): Uint8ClampedArray<ArrayBuffer>;
