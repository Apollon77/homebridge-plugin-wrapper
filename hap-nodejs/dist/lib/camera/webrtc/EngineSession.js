import { Buffer } from 'node:buffer';
import { AsyncDisposableStack } from '../../util/asyncDisposableStack.js';
import { onAbort } from '../../util/onAbort.js';
import { debugChannel } from '../diagnostics/debugChannels.js';
import { firstSequence, marksPacket, nextSequence, RTP_HEADER_LENGTH, wireTimestamp } from '../rtp/packetRules.js';
import { settleWithin } from '../session/settleWithin.js';
import { sframePayloads } from './sframe.js';
/**
 * The channel of the engine's debug events, under one name for every module of the engine.
 */
export const ENGINE_DEBUG = debugChannel('HAP-NodeJS:Camera:WebRTC:engine');
/**
 * The most octets a packet the engine hands werift takes, its fixed RTP header included: a sealed stream cuts its picture's ciphertext into packets of this
 * size, the size of the packets a hub's viewer plays, and a plain stream's cutter makes every packet, its picture's and its sound's alike, in a buffer this
 * long. werift adds to every packet the negotiated MID in a one-octet header extension, 8 octets, and SRTP's tag, 10 octets or 16 under
 * `AEAD_AES_128_GCM`, which takes such a packet to at most 1124 octets and, with UDP's and IPv6's headers, 1172, inside IPv6's minimum MTU of 1280 on any
 * path a viewer's connection crosses. The home path's sizes are HAP's for packets the library protects itself with no extension, and are too large here.
 */
export const ENGINE_PACKET_SIZE = 1100;
// The most octets a sealed picture's RTP payload takes, its SFrame octet among them: the engine's packet size less the packet's fixed RTP header.
const PICTURE_PAYLOAD_SIZE = ENGINE_PACKET_SIZE - RTP_HEADER_LENGTH;
/**
 * The budget of every engine call but the offer, its teardown among them. HAP answers a pending write with a timeout after about nine seconds, and the
 * signaling class waits on an End's teardown before it answers. Every call settles well inside that window.
 */
export const CALL_TIMEOUT = 2 * 1000;
/**
 * The most time from a session's accepted answer to its connection's first report of connected. The signaling class counts every session against its
 * sensor's bound and an answered session never expires. A view whose ICE consents and whose DTLS never completes would otherwise hold a slot for good.
 */
export const CONNECT_TIMEOUT = 30 * 1000;
/**
 * Awaits a werift operation until it settles or the signal aborts. The operation's handler is in place before the race, which means an operation werift rejects
 * once its close overtakes it, after the wait has been cut, never rejects unhandled.
 * @param pending - The operation's promise.
 * @param signal - The signal that cuts the wait.
 * @returns The operation's value or failure, or `undefined` when the signal cut the wait.
 */
export async function settleWerift(pending, signal) {
    const settled = pending.then(value => ({ value }), (error) => ({ error }));
    return (await settleWithin(settled, signal))?.value;
}
/**
 * One stream a session offers: the medium it sends and the video tier whose stream it takes that medium from, the werift sender of the stream's section,
 * the SSRC that section names, and the stream's framing, a sealer keyed by that SSRC for a sealed stream or a cutter for a plain one. The stream is the
 * frame consumer of every join its session's standing join makes of its tier, which holds the tier through a loss and joins it again with this same stream:
 * the tier's next stream comes back on the stream's SSRC, its sequence and a sealed stream's count running on. Its medium and its payload type are its own,
 * never read from the tier it joins: sound joined to a video tier is framed and sent as sound.
 *
 * A sealed stream seals each frame whole under its sealer, whose count runs for the session whatever a keyframe request, a source's restart or a Reoffer
 * does, and sends it through the stream's own sender: a picture cut into payloads of at most PICTURE_PAYLOAD_SIZE octets, the marker on the last alone,
 * and a sound in one payload, marked when it opens a run. A plain stream cuts each frame with its cutter into the payloads of RFC 7798 for a picture and of
 * RFC 7587 for a sound, marked as the cutter marks them, and a sound longer than one payload, which the cutter refuses, is counted among the frames and sent
 * as nothing. Every packet carries the stream's own sequence, from a random start, and the frame's timestamp modulo 2^32. werift keeps the payload buffer
 * it is handed for retransmission, which is why each packet's payload is a buffer of its own that nothing writes after its send: a plain stream copies each
 * payload out of its cutter's one buffer before it asks for the next packet.
 */
export class EngineStream {
    /**
     * The medium the stream sends.
     */
    medium;
    /**
     * The payload type every packet of the stream carries.
     */
    payloadType;
    /**
     * The werift sender of the stream's section.
     */
    sender;
    /**
     * The SSRC the stream's section names, which keys a sealed stream's sealer.
     */
    ssrc;
    /**
     * The table of the tier the stream takes its medium from.
     */
    table;
    /**
     * The video tier whose stream the stream takes its medium from.
     */
    tier;
    framing;
    werift;
    sequenceNumber = firstSequence();
    frames = 0;
    packets = 0;
    failedSends = 0;
    /**
     * Makes a stream of a session's offer.
     * @param options - The stream's options.
     */
    constructor(options) {
        this.medium = options.medium;
        this.payloadType = options.payloadType;
        this.framing = options.cutter === undefined
            ? { sealer: options.sealer }
            : { cutter: options.cutter };
        this.sender = options.sender;
        this.ssrc = options.sender.ssrc;
        this.table = options.table;
        this.tier = options.tier;
        this.werift = options.werift;
    }
    /**
     * What the stream has sent so far.
     */
    get counts() {
        return {
            failedSends: this.failedSends,
            frames: this.frames,
            packets: this.packets,
        };
    }
    /**
     * Seals a frame of the stream's medium whole, or cuts it for a plain stream, and sends its packets through the stream's sender.
     * @param frame - The frame, whose bytes are sealed or cut before the call returns.
     * @param timestamp - The frame's timestamp, whole, which the wire writes modulo 2^32.
     * @param opensRun - Whether the frame opens a run of times.
     */
    take(frame, timestamp, opensRun) {
        const { framing } = this;
        if (framing.cutter) {
            this.cut(framing.cutter, frame, timestamp, opensRun);
            return;
        }
        const ciphertext = framing.sealer.seal(frame.data);
        const picture = this.medium === 'video';
        const payloads = sframePayloads(ciphertext, picture
            ? PICTURE_PAYLOAD_SIZE
            : ciphertext.length + 1);
        const rtpTimestamp = wireTimestamp(timestamp);
        this.frames++;
        for (let index = 0; index < payloads.length; index++) {
            const header = new this.werift.RtpHeader({
                marker: marksPacket(picture, index === payloads.length - 1, opensRun),
                payloadType: this.payloadType,
                sequenceNumber: this.sequenceNumber,
                timestamp: rtpTimestamp,
            });
            this.sequenceNumber = nextSequence(this.sequenceNumber);
            this.packets++;
            void this.sender.sendRtp(new this.werift.RtpPacket(header, payloads[index])).catch(this.countFailedSend);
        }
    }
    /* Cuts a frame of a plain stream's medium and sends each packet the cutter makes. The cutter makes every packet in its one buffer, which is why each
     * payload is copied into a buffer of its own before the packet is numbered and before the next is asked for, and whether a packet is its frame's last is
     * read from the cutter's next answer, which agrees with the marker the cutter wrote. A sound the cutter refuses is counted and sends nothing.
     */
    cut(cutter, frame, timestamp, opensRun) {
        const picture = this.medium === 'video';
        const rtpTimestamp = wireTimestamp(timestamp);
        this.frames++;
        if (!cutter.cut(frame.data, timestamp, opensRun)) {
            return;
        }
        let packet = cutter.next();
        while (packet !== undefined) {
            const payload = Buffer.from(packet.subarray(RTP_HEADER_LENGTH));
            packet = cutter.next();
            const header = new this.werift.RtpHeader({
                marker: marksPacket(picture, packet === undefined, opensRun),
                payloadType: this.payloadType,
                sequenceNumber: this.sequenceNumber,
                timestamp: rtpTimestamp,
            });
            this.sequenceNumber = nextSequence(this.sequenceNumber);
            this.packets++;
            void this.sender.sendRtp(new this.werift.RtpPacket(header, payload)).catch(this.countFailedSend);
        }
    }
    // werift resolves a send it drops as it resolves one it writes: a resolved send is never read as delivered, and a rejected one is counted.
    countFailedSend = () => {
        this.failedSends++;
    };
}
/**
 * One session of the engine, from its offer to its teardown: the request's identifier, sensor, signal and reporter, the session's form, the WebRTC
 * connection, a sealed session's store of the keys a hub writes and reader of its viewers' voices or a plain session's reader of its viewer's voice, the
 * streams its offer made, the mark that its end has begun, and the one stack every resource the session holds stands on.
 *
 * A session's form is read once, from the HAP connection that asked for it, as the session is made, and kept for the session's life: a session asked for
 * on a connection that has completed Pair Verify is sealed, and one asked for on a connection that has not, which only an accessory published in insecure
 * mode lets reach the camera, is plain. The session keeps that answer and never the connection, which means a connection that completes Pair Verify later
 * changes nothing for a session it asked for.
 *
 * Every resource is registered on the stack where it is made and released in the reverse of the order it was made: the session's WebRTC connection,
 * made first, closes last. The teardown is the stack's disposal and nothing beside it. The ending mark is what every route and every method of the engine
 * reads after each of its awaits, which is why none of them registers anything once the end has begun.
 */
export class EngineSession {
    /**
     * How the session sends, read once as it is made.
     */
    form;
    /**
     * The lowercase UUID of the video sensor the session streams from.
     */
    sensorUUID;
    /**
     * The session's identifier.
     */
    sessionIdentifier;
    /**
     * The request's signal, which aborts as the signaling class ends the session, whichever path ends it.
     */
    signal;
    /**
     * The reporter of the camera whose management solicited the session, which every report of the session goes through: the engine, which serves every
     * configuration of its camera, holds none of its own.
     */
    reporter;
    /**
     * The session's WebRTC connection, once its offer has built it.
     */
    peerConnection;
    /**
     * The store of the receive keys a hub writes for a sealed session, the one holder of each, once its offer has built the connection. A plain session never
     * holds one.
     */
    receiveKeys;
    /**
     * The reader of its viewers' voices, each written to a talkback sink of that viewer's own, once a sealed session's offer has made it, for a sensor whose
     * delegate takes talkback. A plain session never holds one: its own reader, where its sensor's delegate takes talkback, stands in plainVoice.
     */
    voice;
    /**
     * The reader of a plain session's one viewer's voice, written to one talkback sink for the view, once a plain session's offer has made it, for a sensor
     * whose delegate takes talkback. A sealed session never holds one.
     */
    plainVoice;
    /**
     * The streams the session's offer made, each video tier's picture in the advertised order and then the sound tier's sound.
     */
    streams = [];
    stack = new AsyncDisposableStack();
    endMark = false;
    // Whether the connection has reported connected, set at its first report and never cleared, which means neither a Reoffer nor a connection that drops later
    // arms the connect bound again: consent ends a connection that drops.
    connectedMark = false;
    // Whether the session has written a debug event of a viewer's pause and resume feedback, set at the first such packet and never cleared, which means a viewer
    // that sends it every half second writes one event a session.
    pauseMark = false;
    // The registration on the connect bound's timeout, while the bound stands.
    connectBound;
    /**
     * Makes a session from its offer request, reading its form from the request's HAP connection.
     * @param request - The request's identifier, sensor, HAP connection, signal and reporter.
     */
    constructor(request) {
        this.form = request.connection.isAuthenticated()
            ? 'sealed'
            : 'plain';
        this.sensorUUID = request.sensorUUID;
        this.sessionIdentifier = request.sessionIdentifier;
        this.signal = request.signal;
        this.reporter = request.reporter;
    }
    /**
     * Whether the session's end has begun, through a route of the engine or the session's teardown.
     */
    get ending() {
        return this.endMark;
    }
    /**
     * Marks the session's end as begun, as a route that ends the session does before it calls the signaling class.
     * @returns Whether this call set the mark, which no earlier route or teardown had.
     */
    markEnding() {
        if (this.endMark) {
            return false;
        }
        this.endMark = true;
        return true;
    }
    /**
     * Whether the connection has reported connected.
     */
    get connected() {
        return this.connectedMark;
    }
    /**
     * Records a report of connected, lifting the connect bound at the first.
     * @returns Whether this report is the connection's first.
     */
    reportConnected() {
        if (this.connectedMark) {
            return false;
        }
        this.connectedMark = true;
        this.liftConnectBound();
        return true;
    }
    /**
     * Records a transport layer feedback packet of RFC 7728's pause and resume from the session's viewer.
     * @returns Whether this packet is the session's first.
     */
    reportPause() {
        if (this.pauseMark) {
            return false;
        }
        this.pauseMark = true;
        return true;
    }
    /**
     * Arms the connect bound as the session's answer is applied, unless the connection has reported connected already. The bound is a timeout with one
     * listener, on that timeout alone and composed with nothing, since nothing waits on it, and the listener comes off at the first report of connected
     * and at the teardown.
     * @param expire - Called once the bound passes with no report of connected.
     */
    armConnectBound(expire) {
        if (this.connectedMark) {
            return;
        }
        this.connectBound = onAbort(AbortSignal.timeout(CONNECT_TIMEOUT), expire);
        this.stack.defer(() => this.liftConnectBound());
    }
    /**
     * Registers a disposable resource, released at the session's teardown.
     * @param value - The resource.
     * @returns The resource.
     */
    use(value) {
        return this.stack.use(value);
    }
    /**
     * Registers a callback, run at the session's teardown.
     * @param release - The callback.
     */
    defer(release) {
        this.stack.defer(release);
    }
    /**
     * Takes the WebRTC connection the session's offer built, the first resource on the stack, which means it closes after everything the session made from it.
     * @param peerConnection - The connection.
     */
    holdPeerConnection(peerConnection) {
        this.peerConnection = peerConnection;
        this.stack.adopt(peerConnection, async (held) => {
            await held.close().catch(() => this.reporter.debug(ENGINE_DEBUG, 'connection-close-failed', () => ({
                sentence: `WebRTC session ${this.sessionIdentifier} failed to close its connection.`,
                sessionIdentifier: this.sessionIdentifier,
            })));
        });
    }
    /* The session's teardown: the stack's disposal, within the call budget counted from this call. The connection's close, which comes last, is awaited
     * in what remains of it, since werift bounds only its own close_notify. Its synchronous part only marks the end and then yields, its first await one
     * microtask: no release runs inside the caller's turn, which can be werift's own pass over its subscribers, a plugin's code inside the start of a tier
     * the session joins or the signaling class's own exit.
     */
    async end() {
        this.endMark = true;
        const bound = AbortSignal.timeout(CALL_TIMEOUT);
        await Promise.resolve();
        const outcome = await settleWerift(this.stack.disposeAsync(), bound);
        if (!outcome) {
            this.reporter.debug(ENGINE_DEBUG, 'teardown-overran', () => {
                const seconds = CALL_TIMEOUT / 1000;
                return {
                    seconds,
                    sentence: `WebRTC session ${this.sessionIdentifier} did not finish its teardown within ${seconds} seconds.`,
                    sessionIdentifier: this.sessionIdentifier,
                };
            });
        }
        else if ('error' in outcome) {
            throw outcome.error;
        }
    }
    liftConnectBound() {
        const bound = this.connectBound;
        this.connectBound = undefined;
        bound?.[Symbol.dispose]();
    }
}
//# sourceMappingURL=EngineSession.js.map