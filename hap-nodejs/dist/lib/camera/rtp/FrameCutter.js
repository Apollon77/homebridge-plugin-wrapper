import { Buffer } from 'node:buffer';
import { FRAME_LENGTH_SIZE, HEVC_HEADER_LENGTH, HEVC_TYPE_MASK } from '../StreamingOptions.js';
import { marksPacket, RTP_HEADER_LENGTH, wireTimestamp } from './packetRules.js';
/* Cuts the encoded frames of a tier's stream into RTP packets in the payload formats a viewer at home reads: HEVC by RFC 7798 and Opus by RFC 7587.
 * A video frame is its NAL units in decode order, each behind its length in four octets, big-endian, and an audio frame is one Opus packet. Each packet is
 * made in the one buffer the cutter's owner hands it and handed out as a view of that buffer, which the caller reads before it asks for the next. The
 * cutting allocates nothing in our own JavaScript beyond those views. A packet carries RFC 3550 5.1's fixed header with a payload type and an SSRC of zero
 * and no sequence number, which each consumer writes as its own.
 */
// RFC 3550 5.1's first octet for version 2 with no padding, no extension and no CSRC, and the marker bit atop the second octet.
const VERSION_OCTET = 0x80;
const MARKER_BIT = 0x80;
// The octets of the fixed header that carry the timestamp and the SSRC (RFC 3550 5.1).
const TIMESTAMP_OFFSET = 4;
const SSRC_OFFSET = 8;
// The length each unit stands behind inside an aggregation packet (RFC 7798 4.4.2). An aggregation packet's header and a fragmentation unit's payload
// header are each as long as HEVC's NAL unit header (RFC 7798 1.1.4).
const AGGREGATED_LENGTH_SIZE = 2;
// The packet types of HEVC's aggregation packet and fragmentation unit (RFC 7798 4.4.2 and 4.4.3).
const HEVC_AGGREGATION = 48;
const HEVC_FRAGMENT = 49;
// The fields of HEVC's NAL unit header (RFC 7798 1.1.4) beside the type, which the frame contract's mask reads: the F bit atop it, the layer identifier
// across the first octet's last bit and the second octet's top five, and the temporal identifier in the second's last three.
const FORBIDDEN_BIT = 0x80;
const HEVC_LAYER_HIGH_BIT = 0x01;
const HEVC_LAYER_MAXIMUM = 0x3F;
const HEVC_TEMPORAL_MASK = 0x07;
// A fragmentation unit's header marks its unit's first fragment with the start bit and its last with the end bit (RFC 7798 4.4.3).
const START_BIT = 0x80;
const END_BIT = 0x40;
// The NAL unit types of HEVC's video, sequence and picture parameter sets, consecutive from the first (ITU-T H.265 7.4.2.2).
const HEVC_VIDEO_PARAMETER_SET = 32;
const HEVC_PICTURE_PARAMETER_SET = 34;
/**
 * The mask {@link parameterSetsIn} answers for a picture whose units hold each of HEVC's video, sequence and picture parameter sets, one bit a type, which
 * a viewer needs to decode a keyframe.
 */
export const HEVC_PARAMETER_SETS = 0b111;
/**
 * Whether a frame is well formed for its medium, whoever reads it: a video frame holds at least one unit, its lengths tile it exactly, and each unit is at
 * least as long as HEVC's NAL unit header, and an audio frame holds at least one octet. Whether an audio frame fits one packet is the cutter's own question,
 * asked at the cut.
 * @param medium - The frame's medium.
 * @param frame - The frame's bytes.
 * @returns Whether the frame is well formed.
 */
export function wellFormedFrame(medium, frame) {
    if (frame.length === 0) {
        return false;
    }
    if (medium === 'audio') {
        return true;
    }
    for (let offset = 0; offset < frame.length;) {
        if (frame.length - offset < FRAME_LENGTH_SIZE) {
            return false;
        }
        const length = frame.readUInt32BE(offset);
        if ((length < HEVC_HEADER_LENGTH) || (length > frame.length - offset - FRAME_LENGTH_SIZE)) {
            return false;
        }
        offset += FRAME_LENGTH_SIZE + length;
    }
    return true;
}
/**
 * The bits of HEVC's video, sequence and picture parameter sets a well-formed run of units holds, each unit read through its header, which reads whole as
 * {@link HEVC_PARAMETER_SETS}. The walk allocates nothing.
 * @param units - The units, each behind its four-octet length.
 * @returns The bits held.
 */
export function parameterSetsIn(units) {
    let held = 0;
    for (let offset = 0; offset < units.length; offset += FRAME_LENGTH_SIZE + units.readUInt32BE(offset)) {
        const type = (units[offset + FRAME_LENGTH_SIZE] >> 1) & HEVC_TYPE_MASK;
        if ((type >= HEVC_VIDEO_PARAMETER_SET) && (type <= HEVC_PICTURE_PARAMETER_SET)) {
            held |= 1 << (type - HEVC_VIDEO_PARAMETER_SET);
        }
    }
    return held;
}
/**
 * Whether a decoder can read a keyframe: its own units and its track's description hold between them each of HEVC's video, sequence and picture parameter
 * sets. The camera buffer's readiness, the recorder's declined sentence, the demand's warning of a stream and the keyframe lookup each read it, and its
 * walks allocate nothing.
 * @param keyframe - The keyframe's units, each behind its four-octet length.
 * @param parameterSets - The parameter sets its track's description carries, each behind its four-octet length.
 * @returns Whether a decoder can read the keyframe.
 */
export function decodable(keyframe, parameterSets) {
    return (parameterSetsIn(parameterSets) | parameterSetsIn(keyframe)) === HEVC_PARAMETER_SETS;
}
/**
 * The units of HEVC's video, sequence and picture parameter sets a well-formed run of units holds, in their order, each behind its four-octet length, as a
 * keyframe carries them in band, which lets a recording's header take the sets a stream carries in its keyframes alone.
 * @param units - The units, each behind its four-octet length.
 * @returns The parameter set units, each behind its length, and no octets when the run holds none.
 */
export function parameterSetUnits(units) {
    const sets = [];
    for (let offset = 0; offset < units.length; offset += FRAME_LENGTH_SIZE + units.readUInt32BE(offset)) {
        const type = (units[offset + FRAME_LENGTH_SIZE] >> 1) & HEVC_TYPE_MASK;
        if ((type >= HEVC_VIDEO_PARAMETER_SET) && (type <= HEVC_PICTURE_PARAMETER_SET)) {
            sets.push(units.subarray(offset, offset + FRAME_LENGTH_SIZE + units.readUInt32BE(offset)));
        }
    }
    return Buffer.concat(sets);
}
/**
 * Cuts the frames of one medium of a tier's stream into RTP packets, which it leaves unnumbered, since each consumer numbers the packets it sends from a
 * start of its own. A caller checks a frame with {@link wellFormedFrame}, hands it to {@link cut} with its timestamp, which refuses an audio frame longer
 * than one payload, and calls {@link next} until it answers `undefined`, reading each packet before the next call, because every packet is made in the
 * same buffer.
 *
 * A video frame's units go out in their order: consecutive units that fit one payload together go in one aggregation packet, a unit that fits a payload
 * and shares it with no neighbor goes as a single NAL unit packet, and a unit larger than a payload is cut into fragmentation units, every one full but
 * the last. The marker is on the frame's last packet alone. An audio frame makes one packet, marked when its frame opens a run of times.
 */
export class FrameCutter {
    packet;
    maxPayload;
    video;
    // The frame being cut, with its timestamp as the wire writes it and whether it opens a run. A video frame is released at the call that answers its end,
    // and an audio frame at the call that makes its one packet.
    frame;
    timestamp = 0;
    opensRun = false;
    // The offset of the frame's next unit, and while a unit is fragmented the offset of its header, of the next fragment's first octet and of its end.
    offset = 0;
    unitHeader = 0;
    fragment = 0;
    unitEnd = 0;
    /**
     * Makes a cutter over the buffer its packets are made in.
     * @param medium - The tier's medium: HEVC video or Opus audio.
     * @param packet - The buffer, as long as the largest packet the tier sends, header included.
     */
    constructor(medium, packet) {
        this.packet = packet;
        this.maxPayload = packet.length - RTP_HEADER_LENGTH;
        this.video = medium === 'video';
        // The version octet and the SSRC are the same in every packet, which is why they are written once.
        packet[0] = VERSION_OCTET;
        packet.writeUInt32BE(0, SSRC_OFFSET);
    }
    /**
     * Starts cutting a well-formed frame, whose packets {@link next} then makes, and answers whether it can: an audio frame longer than one payload is refused,
     * and the cutter then holds no frame. A frame cut while another still has packets left replaces it.
     * @param frame - The frame's bytes, which the cutter reads until its last packet is made. A video frame is released at the call that answers its end.
     * @param timestamp - The frame's timestamp, kept whole by its caller and written modulo 2^32.
     * @param opensRun - Whether the frame opens a run of times, which marks an audio frame's packet (RFC 7587 4.1).
     * @returns Whether the cutter took the frame.
     */
    cut(frame, timestamp, opensRun) {
        if (!this.fits(frame)) {
            this.frame = undefined;
            return false;
        }
        this.frame = frame;
        this.timestamp = wireTimestamp(timestamp);
        this.opensRun = opensRun;
        this.offset = 0;
        this.fragment = 0;
        this.unitEnd = 0;
        return true;
    }
    /**
     * Counts the packets a well-formed frame cuts into, by cutting it in the cutter's buffer: the count follows the cut's own rules, an audio frame the
     * cut refuses making none. The cutter then holds no frame, which is why a caller counts a frame before it cuts one to send, never while a frame has packets left.
     * @param frame - The frame's bytes.
     * @returns The packets the frame cuts into.
     */
    count(frame) {
        let packets = 0;
        if (this.cut(frame, 0, false)) {
            while (this.next() !== undefined) {
                packets++;
            }
        }
        return packets;
    }
    /**
     * Makes the frame's next packet in the cutter's buffer.
     * @returns A view of the packet, valid until the next call, or `undefined` once the frame's last packet is made.
     */
    next() {
        const frame = this.frame;
        if (frame === undefined) {
            return undefined;
        }
        if (!this.video) {
            this.frame = undefined;
            frame.copy(this.packet, RTP_HEADER_LENGTH);
            return this.finish(true, frame.length);
        }
        if (this.fragment < this.unitEnd) {
            return this.nextFragment(frame);
        }
        if (this.offset === frame.length) {
            this.frame = undefined;
            return undefined;
        }
        const length = frame.readUInt32BE(this.offset);
        const start = this.offset + FRAME_LENGTH_SIZE;
        const end = start + length;
        if (length > this.maxPayload) {
            this.unitHeader = start;
            this.fragment = start + HEVC_HEADER_LENGTH;
            this.unitEnd = end;
            this.offset = end;
            return this.nextFragment(frame);
        }
        // The units after this one join it while they fit one payload together, the aggregation header and each unit's two-octet length included.
        let size = HEVC_HEADER_LENGTH + AGGREGATED_LENGTH_SIZE + length;
        let last = end;
        while (last < frame.length) {
            const following = frame.readUInt32BE(last);
            if (size + AGGREGATED_LENGTH_SIZE + following > this.maxPayload) {
                break;
            }
            size += AGGREGATED_LENGTH_SIZE + following;
            last += FRAME_LENGTH_SIZE + following;
        }
        if (last === end) {
            frame.copy(this.packet, RTP_HEADER_LENGTH, start, end);
            this.offset = end;
            return this.finish(end === frame.length, length);
        }
        this.aggregate(frame, last);
        this.offset = last;
        return this.finish(last === frame.length, size);
    }
    /* Writes an aggregation packet's payload of the units from the frame's next one to an end. Its header joins the units' F bits and carries their lowest
     * layer and temporal identifiers (RFC 7798 4.4.2).
     */
    aggregate(frame, end) {
        const packet = this.packet;
        let position = RTP_HEADER_LENGTH + HEVC_HEADER_LENGTH;
        let forbidden = 0;
        let layer = HEVC_LAYER_MAXIMUM;
        let temporal = HEVC_TEMPORAL_MASK;
        for (let offset = this.offset; offset < end;) {
            const length = frame.readUInt32BE(offset);
            const start = offset + FRAME_LENGTH_SIZE;
            forbidden |= frame[start] & FORBIDDEN_BIT;
            layer = Math.min(layer, ((frame[start] & HEVC_LAYER_HIGH_BIT) << 5) | (frame[start + 1] >> 3));
            temporal = Math.min(temporal, frame[start + 1] & HEVC_TEMPORAL_MASK);
            packet.writeUInt16BE(length, position);
            frame.copy(packet, position + AGGREGATED_LENGTH_SIZE, start, start + length);
            position += AGGREGATED_LENGTH_SIZE + length;
            offset = start + length;
        }
        packet[RTP_HEADER_LENGTH] = forbidden | (HEVC_AGGREGATION << 1) | (layer >> 5);
        packet[RTP_HEADER_LENGTH + 1] = ((layer & 0x1F) << 3) | temporal;
    }
    /* Makes the fragmented unit's next fragmentation unit, which drops the unit's own header for a payload header carrying the unit's F bit, layer and
     * temporal identifiers under type 49, followed by an octet of the start bit, the end bit and the unit's type (RFC 7798 4.4.3).
     */
    nextFragment(frame) {
        const packet = this.packet;
        const header = this.unitHeader;
        const first = this.fragment === header + HEVC_HEADER_LENGTH;
        const from = this.fragment;
        const to = Math.min(from + this.maxPayload - HEVC_HEADER_LENGTH - 1, this.unitEnd);
        const edges = (first
            ? START_BIT
            : 0) | (to === this.unitEnd
            ? END_BIT
            : 0);
        packet[RTP_HEADER_LENGTH] = (frame[header] & (FORBIDDEN_BIT | HEVC_LAYER_HIGH_BIT)) | (HEVC_FRAGMENT << 1);
        packet[RTP_HEADER_LENGTH + 1] = frame[header + 1];
        packet[RTP_HEADER_LENGTH + 2] = edges | ((frame[header] >> 1) & HEVC_TYPE_MASK);
        frame.copy(packet, RTP_HEADER_LENGTH + HEVC_HEADER_LENGTH + 1, from, to);
        this.fragment = to;
        return this.finish((to === this.unitEnd) && (this.offset === frame.length), HEVC_HEADER_LENGTH + 1 + to - from);
    }
    // Whether a frame fits the cutter's packets: any video frame, whose units are fragmented as they need, and an audio frame within one payload.
    fits(frame) {
        return this.video || (frame.length <= this.maxPayload);
    }
    // Writes the marker and the timestamp of the packet whose payload is made, its frame's last or not, and answers a view of the packet.
    finish(last, payloadLength) {
        const packet = this.packet;
        packet[1] = marksPacket(this.video, last, this.opensRun)
            ? MARKER_BIT
            : 0;
        packet.writeUInt32BE(this.timestamp, TIMESTAMP_OFFSET);
        return packet.subarray(0, RTP_HEADER_LENGTH + payloadLength);
    }
}
//# sourceMappingURL=FrameCutter.js.map