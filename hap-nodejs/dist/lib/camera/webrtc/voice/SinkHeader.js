import { marksPacket, nextSequence, SEQUENCE_RANGE } from '../../rtp/packetRules.js';
/**
 * The RTP header one talkback sink from away is written under, for a viewer's streams one after another: the audio tier's payload type, the SSRC of the
 * first packet written for the sink's whole life, a sequence number that starts at that packet's own and runs on by its stream's own steps and by one at
 * each change of stream, the packet's own timestamp, the marker on the first packet and wherever the packet read carried one, and no extension.
 */
export class SinkHeader {
    payloadType;
    werift;
    written;
    /**
     * Makes a sink's header, which has written nothing.
     * @param payloadType - The audio tier's payload type, which every packet written carries.
     * @param werift - The werift exports the packets written are built from.
     */
    constructor(payloadType, werift) {
        this.payloadType = payloadType;
        this.werift = werift;
    }
    /**
     * Answers the packet the sink is written for one packet read, its payload the frame handed and its header the sink's: the first packet's own sequence
     * number, then the stream's own step from its last packet read, taken within SEQUENCE_RANGE, and one sequence number where the packet's stream is not the
     * last written's. The caller moves the stream's sequence number on to the packet's own once the packet is read.
     * @param stream - The stream the packet was read from, the same object for every packet of one stream.
     * @param header - The packet's header as it was read.
     * @param frame - The payload written, the packet's Opus packet.
     * @returns The serialized packet, in a buffer of its own.
     */
    packet(stream, header, frame) {
        const first = !this.written;
        const written = this.written ??= {
            sequenceNumber: header.sequenceNumber,
            ssrc: header.ssrc,
            stream,
        };
        if (written.stream !== stream) {
            written.sequenceNumber = nextSequence(written.sequenceNumber);
            written.stream = stream;
        }
        else if (!first) {
            written.sequenceNumber = (written.sequenceNumber + (header.sequenceNumber - stream.sequenceNumber + SEQUENCE_RANGE) % SEQUENCE_RANGE) % SEQUENCE_RANGE;
        }
        const rtpHeader = new this.werift.RtpHeader({
            marker: marksPacket(false, true, first || header.marker),
            payloadType: this.payloadType,
            sequenceNumber: written.sequenceNumber,
            ssrc: written.ssrc,
            timestamp: header.timestamp,
        });
        return new this.werift.RtpPacket(rtpHeader, frame).serialize();
    }
}
//# sourceMappingURL=SinkHeader.js.map