import { randomInt } from 'node:crypto';
/* The rules of RFC 3550 5.1's fixed RTP header that every packet the library sends follows, whatever its payload: the header's length, the sequence
 * number's range with its random start and its wrap, the timestamp as the wire writes it, and the marker. The at-home cutter writes its packets' octets for
 * SRTP, and the WebRTC engine builds werift's packets from a sealed frame's SFrame payloads or, for a plain view, from the payloads of a cutter of its own,
 * and each packetizer reads these rules. Every packet the library sends is numbered, timed and marked alike.
 */
/**
 * The length of RFC 3550 5.1's fixed RTP header, which every RTP packet carries before any CSRC list or header extension.
 */
export const RTP_HEADER_LENGTH = 12;
/**
 * The range of an RTP sequence number, a 16-bit field, which a stream's first sequence number is drawn from and every later one wraps within.
 */
export const SEQUENCE_RANGE = 0x10000;
/**
 * A stream's first sequence number, drawn at random from the range, as RFC 3550 5.1 asks of a stream's start.
 * @returns The sequence number.
 */
export function firstSequence() {
    return randomInt(SEQUENCE_RANGE);
}
/**
 * The sequence number of the packet after one, which wraps from the range's last to zero.
 * @param sequence - The packet's sequence number.
 * @returns The next packet's.
 */
export function nextSequence(sequence) {
    return (sequence + 1) % SEQUENCE_RANGE;
}
/**
 * A timestamp as the wire writes it: kept whole by its caller and written modulo 2^32.
 * @param timestamp - The timestamp, whole.
 * @returns The timestamp modulo 2^32.
 */
export function wireTimestamp(timestamp) {
    return timestamp >>> 0;
}
/**
 * Whether a packet carries the marker: a picture's last packet alone (RFC 7798 4.1), and a sound's one packet when its frame opens a run of times (RFC 7587
 * 4.1).
 * @param video - Whether the packet carries a picture.
 * @param last - Whether the packet is its frame's last, as a sound's one packet is.
 * @param opensRun - Whether the packet's frame opens a run of times.
 * @returns Whether the packet is marked.
 */
export function marksPacket(video, last, opensRun) {
    return last && (video || opensRun);
}
//# sourceMappingURL=packetRules.js.map