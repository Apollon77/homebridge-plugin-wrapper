/* An Opus packet read as far as a viewer's voice needs it, with nothing decoded: its frames, found as RFC 6716 3.2 packs them, how long it lasts, and
 * whether it says voice. Every frame of a configuration that carries the speech layer opens with that layer's voice activity flags, the first symbols its
 * range coder writes at uniform odds, which is why RFC 6716 4.2.3 reads them from the most significant bits of the frame's first octet: one flag for each 20
 * milliseconds of speech-layer frame the Opus frame holds, a frame of 10 milliseconds taking one. A stereo frame's mid channel's flags stand first, and
 * those are the ones read.
 *
 * A frame of the transform layer alone opens with that layer's silence flag, the first symbol its range coder writes, at odds of one in 32768 (RFC 6716
 * 4.3, Table 56). A range decoder started on the frame's octets as RFC 6716 4.1.1 and 4.1.2.1 start it reads that flag set exactly when the frame's first
 * fifteen bits are ones, a first octet of 0xFF and a second of 0xFE or 0xFF, whatever follows, and the reference decoder gives such a frame no energy in any
 * band. A frame of one octet or none is concealed by the reference decoder as a lost one and never decoded, whatever its configuration.
 */
/**
 * The RTP clock of every Opus stream, 48,000 a second whatever the codec codes at (RFC 7587 4.1), in ticks a millisecond.
 */
export const OPUS_TICKS_PER_MILLISECOND = 48;
// The table-of-contents octet: the configuration in its top five bits and the frame count code in its last two.
const CONFIG_SHIFT = 3;
const COUNT_CODE_BITS = 0x03;
// The configurations with the speech layer alone, whose frames run 10, 20, 40 and 60 milliseconds by the configuration's last two bits, and the hybrid
// configurations after them, whose frames run 10 and 20 milliseconds. Every configuration from the first of the transform layer alone carries no speech
// layer.
const HYBRID_FIRST_CONFIG = 12;
const TRANSFORM_FIRST_CONFIG = 16;
const SPEECH_FRAME_SIZE_BITS = 0x03;
// The frame time in milliseconds each configuration states, by RFC 6716 3.1's table: the speech layer's and the transform layer's by the configuration's
// last two bits, and the hybrid's by its last bit.
const SPEECH_FRAME_TIMES = [10, 20, 40, 60];
const HYBRID_FRAME_TIMES = [10, 20];
const TRANSFORM_FRAME_TIMES = [2.5, 5, 10, 20];
const HYBRID_FRAME_SIZE_BIT = 0x01;
const TRANSFORM_FRAME_SIZE_BITS = 0x03;
// The voice activity flags a speech-layer frame opens with, by the frame's size: the top bit for a frame of 10 or 20 milliseconds, and the top two and
// three for one of 40 and 60, one flag for each 20 milliseconds.
const ONE_FLAG = 0x80;
const SPEECH_FLAGS = [ONE_FLAG, ONE_FLAG, 0xC0, 0xE0];
// The silence flag a frame of the transform layer alone opens with is set exactly where the frame's first octet is this one and its second is this floor or
// above it.
const SILENCE_FIRST_OCTET = 0xFF;
const SILENCE_SECOND_FLOOR = 0xFE;
// The fewest octets of a frame that says anything: the reference decoder conceals a shorter one as a lost frame.
const LEAST_SAYING_OCTETS = 2;
// The frame count octet of a packet of frame count code 3: its first bit marks frames of their own lengths, its second Opus padding, and its last six the
// number of frames.
const VARIABLE_FRAMES = 0x80;
const PADDED = 0x40;
const FRAME_COUNT_BITS = 0x3F;
// A frame length's first octet: up to 251 the length itself, and from 252 the low part of a length a second octet completes, four for each of its counts.
const TWO_OCTET_LENGTH = 252;
const SECOND_OCTET_WEIGHT = 4;
// A padding length octet of 255 adds 254 octets of padding and a further padding length octet after it.
const PADDING_CONTINUES = 255;
const PADDING_STEP = 254;
const UNREAD = { duration: 0, frames: [], voice: false };
// A packet's frames, laid as RFC 6716 3.2 lays them for each frame count code, or undefined for one whose packing runs past its end or breaks a rule of
// its own: an empty packet, an odd number of octets split into two frames of one length, a frame count of zero and lengths that do not divide evenly.
function framesOf(packet) {
    if (packet.length === 0) {
        return undefined;
    }
    const code = packet[0] & COUNT_CODE_BITS;
    switch (code) {
        case 0: {
            return [
                packet.subarray(1),
            ];
        }
        case 1: {
            const length = (packet.length - 1) / 2;
            return Number.isInteger(length)
                ? [
                    packet.subarray(1, 1 + length),
                    packet.subarray(1 + length),
                ]
                : undefined;
        }
        case 2: {
            const first = readLength(packet, 1, packet.length);
            if (!first || (first.end + first.length > packet.length)) {
                return undefined;
            }
            return [
                packet.subarray(first.end, first.end + first.length),
                packet.subarray(first.end + first.length),
            ];
        }
        default: {
            return framesOfCodeThree(packet);
        }
    }
}
// The frames of a packet of frame count code 3: the frame count octet, any padding lengths after it with the padding they name taken off the packet's end,
// then either one length shared by every frame or a length for each but the last, which takes what remains.
function framesOfCodeThree(packet) {
    if (packet.length < 2) {
        return undefined;
    }
    const countOctet = packet[1];
    const count = countOctet & FRAME_COUNT_BITS;
    let offset = 2;
    let end = packet.length;
    if (count === 0) {
        return undefined;
    }
    if (countOctet & PADDED) {
        let padding = 0;
        let octet = PADDING_CONTINUES;
        while (octet === PADDING_CONTINUES) {
            if (offset >= packet.length) {
                return undefined;
            }
            octet = packet[offset++];
            padding += (octet === PADDING_CONTINUES)
                ? PADDING_STEP
                : octet;
        }
        end -= padding;
    }
    if (end < offset) {
        return undefined;
    }
    if (!(countOctet & VARIABLE_FRAMES)) {
        const length = (end - offset) / count;
        return Number.isInteger(length)
            ? Array.from({ length: count }, (_, index) => packet.subarray(offset + index * length, offset + (index + 1) * length))
            : undefined;
    }
    const lengths = [];
    for (let index = 1; index < count; index++) {
        const read = readLength(packet, offset, end);
        if (!read) {
            return undefined;
        }
        lengths.push(read.length);
        offset = read.end;
    }
    const frames = [];
    for (const length of lengths) {
        if (offset + length > end) {
            return undefined;
        }
        frames.push(packet.subarray(offset, offset + length));
        offset += length;
    }
    frames.push(packet.subarray(offset, end));
    return frames;
}
// A frame length of one or two octets at an offset, with the offset after it, or undefined for one that runs past the end given.
function readLength(packet, offset, end) {
    if (offset >= end) {
        return undefined;
    }
    const first = packet[offset];
    if (first < TWO_OCTET_LENGTH) {
        return { end: offset + 1, length: first };
    }
    if (offset + 1 >= end) {
        return undefined;
    }
    return { end: offset + 2, length: first + SECOND_OCTET_WEIGHT * packet[offset + 1] };
}
// The frame time in milliseconds a configuration states.
function frameTime(config) {
    if (config >= TRANSFORM_FIRST_CONFIG) {
        return TRANSFORM_FRAME_TIMES[config & TRANSFORM_FRAME_SIZE_BITS];
    }
    return (config >= HYBRID_FIRST_CONFIG)
        ? HYBRID_FRAME_TIMES[config & HYBRID_FRAME_SIZE_BIT]
        : SPEECH_FRAME_TIMES[config & SPEECH_FRAME_SIZE_BITS];
}
// The voice activity flags a frame of a configuration opens with, or undefined for a configuration with no speech layer.
function speechFlags(config) {
    if (config >= TRANSFORM_FIRST_CONFIG) {
        return undefined;
    }
    return (config >= HYBRID_FIRST_CONFIG)
        ? ONE_FLAG
        : SPEECH_FLAGS[config & SPEECH_FRAME_SIZE_BITS];
}
// Whether one frame says voice, read by the voice activity flags of its configuration's speech layer, or by the silence flag where the configuration carries
// the transform layer alone.
function saysVoice(frame, flags) {
    if (frame.length < LEAST_SAYING_OCTETS) {
        return false;
    }
    return (flags === undefined)
        ? !((frame[0] === SILENCE_FIRST_OCTET) && (frame[1] >= SILENCE_SECOND_FLOOR))
        : (frame[0] & flags) !== 0;
}
/**
 * Reads an Opus packet's duration, its frames and whether it says voice. Its duration is its frame count times the frame time its configuration states,
 * a frame of no octets counting as a frame. A frame of fewer than two octets says nothing. A longer frame of a configuration that carries the speech layer
 * says voice when one of its voice activity flags is set, and one of the transform layer alone when its silence flag is clear. A packet says voice when one
 * of its frames does.
 * @param packet - The Opus packet, its table-of-contents octet first.
 * @returns The packet's duration, frames and whether it says voice, or no duration, no frames and no voice for a packet whose packing runs past its end.
 */
export function readOpusVoice(packet) {
    const frames = framesOf(packet);
    if (!frames) {
        return UNREAD;
    }
    const config = packet[0] >> CONFIG_SHIFT;
    const flags = speechFlags(config);
    const voice = frames.some(frame => saysVoice(frame, flags));
    return { duration: frames.length * frameTime(config) * OPUS_TICKS_PER_MILLISECOND, frames, voice };
}
//# sourceMappingURL=opusVoice.js.map