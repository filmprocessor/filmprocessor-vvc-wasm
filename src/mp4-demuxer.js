import { countVideoTracks } from './mp4/boxes.js';
import { probeAudioTrackMetadata } from './mp4/audio-tracks.js';
import {
  classifyDynamicRange,
  decodeAv1PictureFormat,
  decodeAvcPictureFormat,
  decodeAvcSourceScan,
  decodeColourInformation,
  decodeFieldHandlingBox,
  decodeHevcPictureFormat,
  decodeHevcSourceScan,
  decodeVp9PictureFormat,
  decodeVvcPictureFormat,
  describeColourPrimaries,
  describeDeclaredPictureFormat,
  describeDeclaredScan,
  probeDeclaredPictureFormat,
} from './mp4/picture-format.js';
import { readVideoPresentationTiming } from './mp4/timing.js';
import {
  buildAudioSampleIndex,
  buildVideoSampleIndex,
  extractAudioAsMP4,
  readAccessUnit,
} from './mp4/sample-index.js';
import {
  getCodecDescription,
  getLightweightTrackMetadata,
  getTrackMetadata,
  parseVVCC,
  probeMP4Codec,
  readVideoDisplayGeometry,
} from './mp4/track-metadata.js';

export {
  buildAudioSampleIndex,
  buildVideoSampleIndex,
  classifyDynamicRange,
  countVideoTracks,
  decodeAv1PictureFormat,
  decodeAvcPictureFormat,
  decodeAvcSourceScan,
  decodeColourInformation,
  decodeFieldHandlingBox,
  decodeHevcPictureFormat,
  decodeHevcSourceScan,
  decodeVp9PictureFormat,
  decodeVvcPictureFormat,
  describeColourPrimaries,
  describeDeclaredPictureFormat,
  describeDeclaredScan,
  extractAudioAsMP4,
  getCodecDescription,
  getLightweightTrackMetadata,
  getTrackMetadata,
  parseVVCC,
  probeAudioTrackMetadata,
  probeDeclaredPictureFormat,
  probeMP4Codec,
  readAccessUnit,
  readVideoDisplayGeometry,
  readVideoPresentationTiming,
};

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
  extractAudioAsMP4,
};

export default MP4Demuxer;
