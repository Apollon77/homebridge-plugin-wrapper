import { Buffer } from 'node:buffer';
import * as tlv from '../util/tlv.js';
/**
 * The TLV types of a Video Codec Configuration, the value a legacy camera's Supported Video Stream Configuration and Supported Video Recording
 * Configuration each carry.
 */
export const VideoCodecConfigurationTypes = {
    CODEC_TYPE: 0x01,
    CODEC_PARAMETERS: 0x02,
    ATTRIBUTES: 0x03,
};
/**
 * The TLV types of one size's Video Attributes.
 */
export const VideoAttributesTypes = {
    IMAGE_WIDTH: 0x01,
    IMAGE_HEIGHT: 0x02,
    FRAME_RATE: 0x03,
};
/**
 * The bytes of a Video Codec Configuration Apple's devices read: its first TLV item alone, which R15 section 15.1.1 caps at 255 bytes. A size whose entry
 * ends past them reaches no device, though the items after carry it whole.
 */
export const VIDEO_CODEC_CONFIGURATION_READ_LENGTH = 255;
/**
 * The video resolutions an IP camera must support, each as its width and height: R15 section 10.4.4.1, Table 10-2.
 */
export const REQUIRED_VIDEO_RESOLUTIONS = [
    [1920, 1080],
    [1280, 720],
    [640, 360],
    [480, 270],
    [320, 180],
    [1280, 960],
    [1024, 768],
    [640, 480],
    [480, 360],
    [320, 240],
];
// The size and frame rate an Apple Watch selects for a live view.
const WATCH_RESOLUTION = [320, 240, 15];
function isWatchResolution(resolution) {
    return resolution.every((value, part) => value === WATCH_RESOLUTION[part]);
}
/**
 * Encodes a Video Codec Configuration: the codec type, the codec parameters the caller encodes for its own list, and an entry of Video Attributes for each
 * size, in the order given. It answers the value and each size whose entry does not end within the first
 * {@link VIDEO_CODEC_CONFIGURATION_READ_LENGTH} bytes, which no Apple device reads.
 * @param codecType - The codec type.
 * @param codecParameters - The encoded codec parameters.
 * @param resolutions - Each size and its frame rate.
 * @returns The value and the sizes no device reads.
 */
export function encodeVideoCodecConfiguration(codecType, codecParameters, resolutions) {
    const attributes = resolutions.map((resolution) => {
        if (resolution.length !== 3) {
            throw new Error('Unexpected video resolution');
        }
        const width = Buffer.alloc(2);
        const height = Buffer.alloc(2);
        const frameRate = Buffer.alloc(1);
        width.writeUInt16LE(resolution[0], 0);
        height.writeUInt16LE(resolution[1], 0);
        frameRate.writeUInt8(resolution[2], 0);
        return tlv.encode(VideoAttributesTypes.IMAGE_WIDTH, width, VideoAttributesTypes.IMAGE_HEIGHT, height, VideoAttributesTypes.FRAME_RATE, frameRate);
    });
    const head = tlv.encode(VideoCodecConfigurationTypes.CODEC_TYPE, codecType, VideoCodecConfigurationTypes.CODEC_PARAMETERS, codecParameters);
    const unread = [];
    // Each entry is one TLV item of its own, and an empty delimiter item of two bytes stands between two entries.
    let end = head.length;
    for (const [index, resolution] of resolutions.entries()) {
        const delimiter = (index === 0)
            ? 0
            : 2;
        end += delimiter + 2 + attributes[index].length;
        if (end > VIDEO_CODEC_CONFIGURATION_READ_LENGTH) {
            unread.push(resolution);
        }
    }
    return {
        unread,
        value: Buffer.concat([
            head,
            tlv.encode(VideoCodecConfigurationTypes.ATTRIBUTES, attributes),
        ]),
    };
}
/**
 * The order a stream list too long for Apple's devices to read whole is sent in, which leads with the sizes a device selects: first each size of
 * {@link REQUIRED_VIDEO_RESOLUTIONS} the list offers, once, its entry of the highest frame rate, in the list's order; then 320x240 at 15 fps, which an
 * Apple Watch selects, where the list offers it and it does not lead already; then every other entry in the list's order. No entry is added, dropped or
 * changed, of an entry stated more than once the first statement alone moves, and the list given is left as it is.
 * @param resolutions - The list as the plugin gives it.
 * @returns A new list of the same entries in the order sent.
 */
export function readableOrder(resolutions) {
    const required = new Map();
    for (const [index, [width, height, frameRate]] of resolutions.entries()) {
        if (!REQUIRED_VIDEO_RESOLUTIONS.some(size => (size[0] === width) && (size[1] === height))) {
            continue;
        }
        const key = `${width}x${height}`;
        const held = required.get(key);
        if ((held === undefined) || (frameRate > resolutions[held][2])) {
            required.set(key, index);
        }
    }
    const leading = Array.from(required.values()).sort((first, second) => first - second);
    const watch = resolutions.findIndex(isWatchResolution);
    if ((watch !== -1) && !leading.some(index => isWatchResolution(resolutions[index]))) {
        leading.push(watch);
    }
    return [
        ...leading,
        ...Array.from(resolutions.keys()).filter(index => !leading.includes(index)),
    ].map(index => resolutions[index]);
}
//# sourceMappingURL=videoCodecConfiguration.js.map