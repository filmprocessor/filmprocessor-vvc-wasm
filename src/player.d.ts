import type { VVCDecoderOptions, YUVMatrix } from './index.js';
export interface VVCPlayerState {
  playing: boolean;
  closed: boolean;
  currentTime: number;
  duration: number;
  hasAudio: boolean;
  lastFrameTime: number | null | undefined;
}
export interface VVCPlayerOptions {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  matrix?: YUVMatrix;
  fullRange?: boolean;
  onState?: (state: VVCPlayerState) => void;
  onError?: (error: unknown) => void;
  maxFileBytes?: number;
  maxDecodedAudioBytes?: number;
  audioContext?: AudioContext;
  decoderOptions?: VVCDecoderOptions;
}
export interface VVCPlayer {
  play(): Promise<void>;
  pause(): void;
  seek(seconds: number): Promise<void>;
  readonly currentTime: number;
  readonly duration: number;
  readonly playing: boolean;
  readonly lastFrameTime: number | null | undefined;
  readonly audioChannels: number;
  readonly audioSampleRate: number | null;
  readonly audioAnalyser: AnalyserNode;
  setVolume(value: number): void;
  close(): Promise<void>;
}
export function openVVCMP4(file: Blob | File, options?: VVCPlayerOptions): Promise<VVCPlayer>;
