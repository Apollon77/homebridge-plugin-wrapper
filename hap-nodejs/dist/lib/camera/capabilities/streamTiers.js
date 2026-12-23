import { encode } from '../../util/tlv.js';
import { decodeBase64Fields, decodeFields, listField, readEnum, readUInt8, readUInt16, readUInt32, requiredField, writeUInt8, writeUInt16, writeUInt32, } from './tlvFields.js';
const SupportedVideoStreamTiersTypes = {
    CODEC: 0x01,
    PAYLOAD_TYPE: 0x02,
    TIERS: 0x03,
};
const VideoStreamTierTypes = {
    IDENTIFIER: 0x01,
    QUALITY: 0x02,
    TARGET_AVERAGE_BITRATE: 0x03,
    WIDTH: 0x04,
    HEIGHT: 0x05,
    FRAME_RATE: 0x06,
};
const SupportedAudioStreamTiersTypes = {
    CODEC: 0x01,
    PAYLOAD_TYPE: 0x02,
    TIERS: 0x03,
};
const AudioStreamTierTypes = {
    IDENTIFIER: 0x01,
    TARGET_AVERAGE_BITRATE: 0x02,
    SAMPLE_RATE: 0x03,
    BIT_DEPTH: 0x04,
    PACKET_TIME: 0x05,
    NUMBER_OF_CHANNELS: 0x06,
};
/**
 * The video codecs the stream tier characteristics' wire format numbers, of which a camera's stream tiers take HEVC alone.
 *
 * It is a separate set from {@link VideoCodecType}, the RTP stream configuration's, which numbers H.264 0 where this one numbers it 1: the two are
 * different wire vocabularies, and each keeps its own numbering.
 */
export const TieredVideoCodecType = {
    /**
     * Advanced Video Coding (AVC).
     */
    H264: 1,
    /**
     * High Efficiency Video Coding (HEVC).
     */
    H265: 2,
};
const TIERED_VIDEO_CODEC_TYPE_VALUES = new Set(Object.values(TieredVideoCodecType));
/**
 * The quality class of a video stream tier or of a camera video stream capability. A plugin reads it through `api.hap`, as in `hap.CameraVideoQuality.HIGH`.
 * @enum
 * @group Camera
 */
export const CameraVideoQuality = {
    /**
     * The 4K stream of a camera that offers a 2K stream as High at the same time; any other camera does not use it.
     */
    HIGHEST: 1,
    /**
     * The high quality stream: 4K, 2K or 1080p, depending on the hardware.
     */
    HIGH: 2,
    /**
     * The medium quality stream: 1080p when the High stream is 2K or 4K, and 720p otherwise.
     */
    MEDIUM: 3,
    /**
     * The lowest quality stream: 360p at 15 frames per second, or 240p at 30.
     */
    LOW: 4,
};
/**
 * The values of {@link CameraVideoQuality}, which the capabilities codec reads as well.
 */
export const CAMERA_VIDEO_QUALITY_VALUES = new Set(Object.values(CameraVideoQuality));
/**
 * The audio codec an audio stream tier advertises. The RTP stream configuration numbers Opus 3 as well.
 */
export const TieredAudioCodecType = {
    /**
     * Opus.
     */
    OPUS: 3,
};
const TIERED_AUDIO_CODEC_TYPE_VALUES = new Set(Object.values(TieredAudioCodecType));
/**
 * The sample rate of an audio stream tier.
 *
 * It is a separate set from {@link AudioSamplerate}, the RTP stream configuration's, which numbers 8 kHz 0, and from {@link AudioRecordingSamplerate},
 * the recording configuration's, which matches it through 32 kHz but numbers 48 kHz 5 where this one numbers it 4.
 */
export const TieredAudioSampleRate = {
    KHZ_16: 1,
    KHZ_24: 2,
    KHZ_32: 3,
    KHZ_48: 4,
};
const TIERED_AUDIO_SAMPLE_RATE_VALUES = new Set(Object.values(TieredAudioSampleRate));
/**
 * The bit depth of an audio stream tier.
 */
export const TieredAudioBitDepth = {
    BITS_8: 1,
    BITS_16: 2,
    BITS_24: 3,
};
const TIERED_AUDIO_BIT_DEPTH_VALUES = new Set(Object.values(TieredAudioBitDepth));
function encodeVideoStreamTier(tier) {
    return encode(VideoStreamTierTypes.IDENTIFIER, writeUInt32(tier.identifier), VideoStreamTierTypes.QUALITY, writeUInt8(tier.quality), VideoStreamTierTypes.TARGET_AVERAGE_BITRATE, writeUInt32(tier.targetAverageBitrate), VideoStreamTierTypes.WIDTH, writeUInt16(tier.width), VideoStreamTierTypes.HEIGHT, writeUInt16(tier.height), VideoStreamTierTypes.FRAME_RATE, writeUInt8(tier.frameRate));
}
function decodeVideoStreamTier(buffer) {
    const fields = decodeFields(buffer);
    return {
        identifier: readUInt32(requiredField(fields, VideoStreamTierTypes.IDENTIFIER, 'Identifier')),
        quality: readEnum(requiredField(fields, VideoStreamTierTypes.QUALITY, 'Quality'), CAMERA_VIDEO_QUALITY_VALUES),
        targetAverageBitrate: readUInt32(requiredField(fields, VideoStreamTierTypes.TARGET_AVERAGE_BITRATE, 'Target Average Bitrate')),
        width: readUInt16(requiredField(fields, VideoStreamTierTypes.WIDTH, 'Width')),
        height: readUInt16(requiredField(fields, VideoStreamTierTypes.HEIGHT, 'Height')),
        frameRate: readUInt8(requiredField(fields, VideoStreamTierTypes.FRAME_RATE, 'Frame Rate')),
    };
}
function encodeAudioStreamTier(tier) {
    return encode(AudioStreamTierTypes.IDENTIFIER, writeUInt32(tier.identifier), AudioStreamTierTypes.TARGET_AVERAGE_BITRATE, writeUInt32(tier.targetAverageBitrate), AudioStreamTierTypes.SAMPLE_RATE, writeUInt8(tier.sampleRate), AudioStreamTierTypes.BIT_DEPTH, writeUInt8(tier.bitDepth), AudioStreamTierTypes.PACKET_TIME, writeUInt8(tier.packetTime), AudioStreamTierTypes.NUMBER_OF_CHANNELS, writeUInt8(tier.numberOfChannels));
}
function decodeAudioStreamTier(buffer) {
    const fields = decodeFields(buffer);
    return {
        identifier: readUInt32(requiredField(fields, AudioStreamTierTypes.IDENTIFIER, 'Identifier')),
        targetAverageBitrate: readUInt32(requiredField(fields, AudioStreamTierTypes.TARGET_AVERAGE_BITRATE, 'Target Average Bitrate')),
        sampleRate: readEnum(requiredField(fields, AudioStreamTierTypes.SAMPLE_RATE, 'Sample Rate'), TIERED_AUDIO_SAMPLE_RATE_VALUES),
        bitDepth: readEnum(requiredField(fields, AudioStreamTierTypes.BIT_DEPTH, 'Bit Depth'), TIERED_AUDIO_BIT_DEPTH_VALUES),
        packetTime: readUInt8(requiredField(fields, AudioStreamTierTypes.PACKET_TIME, 'Packet Time')),
        numberOfChannels: readUInt8(requiredField(fields, AudioStreamTierTypes.NUMBER_OF_CHANNELS, 'Number of Channels')),
    };
}
/**
 * Encodes a Supported Video Stream Tiers value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeSupportedVideoStreamTiers(payload) {
    return encode(SupportedVideoStreamTiersTypes.CODEC, writeUInt8(payload.codec), SupportedVideoStreamTiersTypes.PAYLOAD_TYPE, writeUInt8(payload.payloadType), SupportedVideoStreamTiersTypes.TIERS, payload.tiers.map(encodeVideoStreamTier)).toString('base64');
}
/**
 * Decodes a Supported Video Stream Tiers value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeSupportedVideoStreamTiers(value) {
    const fields = decodeBase64Fields(value);
    return {
        codec: readEnum(requiredField(fields, SupportedVideoStreamTiersTypes.CODEC, 'Codec'), TIERED_VIDEO_CODEC_TYPE_VALUES),
        payloadType: readUInt8(requiredField(fields, SupportedVideoStreamTiersTypes.PAYLOAD_TYPE, 'Payload Type')),
        tiers: listField(fields, SupportedVideoStreamTiersTypes.TIERS).map(decodeVideoStreamTier),
    };
}
/**
 * Encodes a Supported Audio Stream Tiers value.
 * @param payload - The value's model.
 * @returns The base64 characteristic value.
 */
export function encodeSupportedAudioStreamTiers(payload) {
    return encode(SupportedAudioStreamTiersTypes.CODEC, writeUInt8(payload.codec), SupportedAudioStreamTiersTypes.PAYLOAD_TYPE, writeUInt8(payload.payloadType), SupportedAudioStreamTiersTypes.TIERS, payload.tiers.map(encodeAudioStreamTier)).toString('base64');
}
/**
 * Decodes a Supported Audio Stream Tiers value.
 * @param value - The base64 characteristic value.
 * @returns The value's model.
 */
export function decodeSupportedAudioStreamTiers(value) {
    const fields = decodeBase64Fields(value);
    return {
        codec: readEnum(requiredField(fields, SupportedAudioStreamTiersTypes.CODEC, 'Codec'), TIERED_AUDIO_CODEC_TYPE_VALUES),
        payloadType: readUInt8(requiredField(fields, SupportedAudioStreamTiersTypes.PAYLOAD_TYPE, 'Payload Type')),
        tiers: listField(fields, SupportedAudioStreamTiersTypes.TIERS).map(decodeAudioStreamTier),
    };
}
//# sourceMappingURL=streamTiers.js.map