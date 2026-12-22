var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { Characteristic } from '../Characteristic.js';
import { HAPStatus } from '../HAPServer.js';
import { Service } from '../Service.js';
import { AsyncDisposableStack } from '../util/asyncDisposableStack.js';
import { CommandQueue } from '../util/commandQueue.js';
import { nounFor } from '../util/counted.js';
import { DisposableStack } from '../util/disposableStack.js';
import { errorMessage } from '../util/errors.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import { HapStatusError } from '../util/hapStatusError.js';
import { ntpTime } from '../util/ntp.js';
import * as uuid from '../util/uuid.js';
import { decodeRTPStreamingControlRequest, encodeRTPStreamingControlResponse, RTPStreamingCommand, RTPStreamingStatus } from './capabilities/rtpStreaming.js';
import { decodeSetupEndpointsRequest, encodeSetupEndpointsResponse, SETUP_ENDPOINTS_ERROR, SetupEndpointsStatus, SRTPCryptoSuites, } from './capabilities/setupEndpoints.js';
import { encodeSupportedAudioStreamTiers, encodeSupportedVideoStreamTiers } from './capabilities/streamTiers.js';
import { encodeSupportedRTPConfiguration } from './capabilities/supportedRtpConfiguration.js';
import { reconcileSensorServices, sensorServiceKey } from './capabilityKeys.js';
import { debugChannel } from './diagnostics/debugChannels.js';
import { firstSequence, nextSequence, RTP_HEADER_LENGTH, wireTimestamp } from './rtp/packetRules.js';
import { CLOCK_RATES } from './rtp/RTPClock.js';
import { ConnectionSessions } from './session/ConnectionSessions.js';
import { wireControlPoint } from './session/controlPoint.js';
import { SessionTalkback } from './session/SessionTalkback.js';
import { StreamingEnabledSwitch } from './session/StreamingEnabledSwitch.js';
import { PLAIN_PACKET_LIMIT, SRTPContext } from './srtp/SRTPContext.js';
import { TierStandingJoin, viewStreamEvents } from './TierStandingJoin.js';
const MULTI_TIER_DEBUG = debugChannel('HAP-NodeJS:Camera:MultiTier');
// The reason the exit's debug event gives a session endSession ends, alone or among every session the service ends at once.
const ENDED_BY_OWNER = 'its owner ended it';
/* A prepared session nobody starts within this bound ends. A hub prepares again whenever its tile asks again. An abandoned preparation is routine, and a
 * hub's connection, whose close would otherwise end the session, can live for days while the session holds one of the service's slots.
 */
const PREPARE_TIMEOUT = 60 * 1000;
// RFC 3550 6.2's minimum interval between sender reports, and the delay of the first report, half of it.
const REPORT_INTERVAL = 5 * 1000;
const FIRST_REPORT_DELAY = REPORT_INTERVAL / 2;
// RFC 3550 A.7 divides each randomized report interval by e - 3/2, which compensates for the timer reconsideration that would otherwise lower the rate.
const REPORT_COMPENSATION = Math.E - 1.5;
// RFC 3550 6.3.5 counts a participant gone once it has sent nothing for five reporting intervals at the minimum interval.
const LIVENESS_WINDOW = 5 * REPORT_INTERVAL;
// AES_CM_128_HMAC_SHA1_80's master key and salt, which the accessory generates for each medium of each session.
const SRTP_MASTER_KEY_LENGTH = 16;
const SRTP_MASTER_SALT_LENGTH = 14;
// The SRTP tag each pooled buffer leaves room for after its packet, and the index and tag SRTCP appends.
const SRTP_TAG_LENGTH = 10;
const SRTCP_TRAILER_LENGTH = 14;
/* The buffers each sender pools at first, sized for a keyframe burst at the highest tier delivered in one turn for video and a few frames for audio, and the
 * most its pool grows to. A send that finds every buffer in flight adds as many buffers again as the pool holds, up to its medium's ceiling. A burst
 * larger than the pool is sent whole, and a pool never shrinks: each growth is allocated once and kept.
 */
const POOL_SIZES = { audio: 16, video: 256 };
const POOL_CEILINGS = { audio: 128, video: 2048 };
// The two media every session carries, one socket each, in the order their sockets bind.
const MEDIA = ['video', 'audio'];
// The medium a view at home joins its own tier for where it takes its sound from the sensor's sound tier, and the medium it joins that tier for.
const PICTURE = ['video'];
const SOUND = ['audio'];
// RFC 5761 4 tells RTCP from RTP on a multiplexed port by the second octet: from 192 to 223 it is RTCP.
const RTCP_SECOND_OCTET_MINIMUM = 192;
const RTCP_SECOND_OCTET_MAXIMUM = 223;
// The payload type below the marker bit in the second octet of RFC 3550 5.1's fixed RTP header, whose octets 2 and 3 carry the sequence number and
// octets 8 to 11 the SSRC.
const RTP_PAYLOAD_TYPE_MASK = 0x7F;
const SEQUENCE_OFFSET = 2;
// RFC 3550 6.4.1's sender report, header to octet count, and RFC 4585 6.1's payload-specific feedback with the formats asking for a keyframe: the picture
// loss indication (RFC 4585 6.3.1) and the full intra request (RFC 5104 4.3.1).
const SENDER_REPORT = 200;
const SENDER_REPORT_LENGTH = 28;
const PAYLOAD_SPECIFIC_FEEDBACK = 206;
const KEYFRAME_FORMATS = new Set([1, 4]);
// The one suite the multi-tier service supports (the HomeKit Secure Video compatibility guide, section 3.6), as Supported RTP Configuration advertises it.
const SUPPORTED_RTP_CONFIGURATION = encodeSupportedRTPConfiguration([SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80]);
// Walks a compound RTCP packet (RFC 3550 6.1), answering whether any of its packets asks for a keyframe, or undefined for one whose lengths do not tile it.
function asksForKeyframe(packet, length) {
    let keyframe = false;
    for (let offset = 0; offset < length;) {
        if (length - offset < 4 || packet[offset] >> 6 !== 2) {
            return undefined;
        }
        const end = offset + (packet.readUInt16BE(offset + 2) + 1) * 4;
        if (end > length) {
            return undefined;
        }
        if (packet[offset + 1] === PAYLOAD_SPECIFIC_FEEDBACK && KEYFRAME_FORMATS.has(packet[offset] & 0x1F)) {
            keyframe = true;
        }
        offset = end;
    }
    return keyframe;
}
// The accessory's own master key and salt for one medium of a session, fresh from the system's random source.
function masterKeyAndSalt() {
    return {
        masterKey: crypto.randomBytes(SRTP_MASTER_KEY_LENGTH),
        masterSalt: crypto.randomBytes(SRTP_MASTER_SALT_LENGTH),
    };
}
// A report interval drawn as RFC 3550 6.2 and A.7 draw one at the minimum interval: uniformly from half to one and a half times it, then compensated.
function reportInterval() {
    return REPORT_INTERVAL * (0.5 + Math.random()) / REPORT_COMPENSATION;
}
// Binds a socket at port 0 on its family's wildcard. The bind's own error listener answers a failure, as RTPProxy's does, and either way the socket then
// carries the session's listener, because a dgram socket without one ends the process at its first error.
async function bind(socket, address, listener) {
    return new Promise((resolve) => {
        const failed = () => {
            socket.on('error', listener);
            resolve(false);
        };
        socket.once('error', failed);
        socket.bind(0, address, () => {
            socket.removeListener('error', failed);
            socket.on('error', listener);
            resolve(true);
        });
    });
}
// Connects a socket to the controller's port, and every datagram from another source is dropped and no send looks up an address.
async function connect(socket, port, address) {
    return new Promise((resolve) => {
        socket.connect(port, address, (error) => resolve(!error));
    });
}
async function close(socket) {
    return new Promise((resolve) => {
        socket.close(() => resolve());
    });
}
/* One session's sending half for one medium, made at the medium's first join of a tier and handed back at every join after a loss, which is why the
 * session's SSRC, numbering and context run on across a loss and a return. Its pool of preallocated buffers, a ring, carries the packets in flight: a
 * send takes the next buffer, copies the packet in, rewrites its payload type and SSRC and writes its own sequence number, numbering the packets it sends
 * from a random start of its own, which means one session's opening shows no other session a gap. The send protects the packet in place and sends a view
 * of it with the one completion callback the sender keeps. Sends complete in the order they were made: each completion frees the oldest buffer. A send that finds
 * every buffer in flight grows the pool first, up to its ceiling, and one that finds a pool at its ceiling in flight refuses the packet, which the tier's
 * stream counts as dropped and which takes the next sequence number all the same. The session's numbering carries the gap its viewer reads as a loss
 * while every other session's own numbering runs on unbroken. The sender answers the room its ceiling leaves, which a view's opening is handed no more
 * than in a turn, and its ceiling as its capacity, past which a frame of an opening is sent at once as a live release sends it. It reports from its first
 * packet on, since an opening's timestamps stand past every timestamp its tier has sent and run at no more than the live edge: each packet's timestamp
 * is a live one a report can map the clock to.
 */
class TierSender {
    session;
    packets = 0;
    octets = 0;
    medium;
    payloadType;
    clockRate;
    slotLength;
    ceiling;
    slots;
    oldest = 0;
    inFlight = 0;
    sequence = firstSequence();
    lastTimestamp = 0;
    lastSendTime = 0;
    constructor(session, medium, payloadType, clockRate, packetSize, poolSize, ceiling) {
        this.session = session;
        this.medium = medium;
        this.payloadType = payloadType;
        this.clockRate = clockRate;
        this.slotLength = packetSize + SRTP_TAG_LENGTH;
        this.ceiling = ceiling;
        this.slots = this.allocate(poolSize);
    }
    // The packets the sender can still take before a send meets its pool at its ceiling with every buffer in flight.
    get free() {
        return this.ceiling - this.inFlight;
    }
    // The packets the sender takes with nothing in flight, its pool's ceiling.
    get capacity() {
        return this.ceiling;
    }
    // Sends one plain RTP packet, answering whether a buffer was free for it.
    send(packet, octets, now) {
        const slots = this.slots;
        if (this.inFlight === slots.length) {
            if (slots.length === this.ceiling) {
                this.sequence = nextSequence(this.sequence);
                return false;
            }
            this.grow(Math.min(slots.length, this.ceiling - slots.length));
        }
        const slot = slots[(this.oldest + this.inFlight) % slots.length];
        packet.copy(slot, 0);
        slot[1] = (slot[1] & 0x80) | this.payloadType;
        slot.writeUInt16BE(this.sequence, SEQUENCE_OFFSET);
        slot.writeUInt32BE(this.medium.ssrc, 8);
        this.sequence = nextSequence(this.sequence);
        const length = this.medium.outbound.protect(slot.subarray(0, packet.length), slot);
        this.inFlight++;
        this.medium.socket.send(slot.subarray(0, length), this.sent);
        this.packets++;
        this.octets += octets;
        this.lastTimestamp = packet.readUInt32BE(4);
        this.lastSendTime = now;
        return true;
    }
    /* Sends a sender report (RFC 3550 6.4.1) once the medium has sent a packet: its SSRC, the NTP time of the report, the last packet's RTP timestamp
     * advanced by the steady time since it was sent, and the packet and octet counts. The NTP time is written as one 64-bit value modulo 2^64, which means its seconds
     * wrap on 2036-02-07 (the RFC 5905 era). Each 32-bit word after it is written modulo 2^32, as the RTP timestamp and both counts wrap under RFC 3550.
     */
    report(moment, ntp) {
        if (this.packets === 0) {
            return;
        }
        const report = Buffer.alloc(SENDER_REPORT_LENGTH);
        report[0] = 0x80;
        report[1] = SENDER_REPORT;
        report.writeUInt16BE(SENDER_REPORT_LENGTH / 4 - 1, 2);
        report.writeUInt32BE(this.medium.ssrc, 4);
        report.writeBigUInt64BE(BigInt.asUintN(64, ntp), 8);
        report.writeUInt32BE(wireTimestamp(this.lastTimestamp + Math.round((moment - this.lastSendTime) * this.clockRate / 1000)), 16);
        report.writeUInt32BE(this.packets >>> 0, 20);
        report.writeUInt32BE(this.octets >>> 0, 24);
        const output = Buffer.alloc(SENDER_REPORT_LENGTH + SRTCP_TRAILER_LENGTH);
        this.medium.socket.send(output.subarray(0, this.medium.outbound.protectRTCP(report, output)));
    }
    // Allocates buffers for the pool in one allocation, each a view of its own stretch, as long as the largest packet and its tag.
    allocate(count) {
        const pool = Buffer.alloc(count * this.slotLength);
        return Array.from({ length: count }, (_slot, index) => pool.subarray(index * this.slotLength, (index + 1) * this.slotLength));
    }
    /* Adds buffers to a pool whose every buffer is in flight. They go in at the oldest buffer's place in the ring and the oldest moves past them. The ring
     * runs from the oldest buffer in flight through the newest and then into the added ones: every buffer in flight keeps its bytes, the sends still complete
     * in the order they were made, and the next send takes the first added buffer.
     */
    grow(count) {
        this.slots.splice(this.oldest, 0, ...this.allocate(count));
        this.oldest += count;
    }
    // Each completion frees the oldest buffer, and one that reports an error, as a platform's send can for a controller that has gone, is counted on the
    // session, which streams on until its End, its connection's close or its controller's silence for the liveness window.
    sent = (error) => {
        this.oldest = (this.oldest + 1) % this.slots.length;
        this.inFlight--;
        if (error) {
            this.session.sendFailed(error);
        }
    };
}
/* A registered session: its identifier, the connection that opened it, its state, its two media, the talkback that writes its controller's talkback to the
 * plugin's sink, and the stack every resource it holds stands on in the order it was acquired. Its disposal is the one exit routine every path that ends a
 * session runs, through the session table's exit. Its Start's standing joins hold the tier of its picture, and of its sound where the two are one, and the
 * sensor's sound tier for a sound it takes from there. A failed tier, a silence of its pictures among the failures, a refused or cut start and a throw
 * from one of its senders as the tier's pacer releases a packet each lose a join, which asks for the tier again on the tier's schedule and resumes on the
 * same senders: nothing a tier does ends the session.
 */
class MultiTierSession {
    sessionIdentifier;
    connection;
    // A session at home is tied to the connection that prepared it, paired or not.
    binding = 'connection';
    state = 'prepared';
    media;
    // The SSRCs the controller's Start names for its own streams, which its RTCP reports and its talkback carry.
    controllerSSRCs;
    stack = new AsyncDisposableStack();
    sessions;
    context;
    controller = new AbortController();
    // The work buffer each authenticated RTCP packet is unprotected into, allocated once. It is as long as the longest plain packet a context unprotects,
    // which a controller's compound reports fit, and a datagram whose packet is longer is dropped.
    rtcp = Buffer.alloc(PLAIN_PACKET_LIMIT);
    // The session's talkback, which starts the sink at the first talkback packet that authenticates while the Speaker is unmuted and closes once the
    // delegate declined talkback or the talkback ended, its talker's registrations released, and every later talkback datagram is dropped before any
    // cryptography.
    sessionTalkback;
    // The talkback datagrams the audio context refused, the first a debug event as it happens and the rest one event, as the session ends. A flood writes
    // no event per packet.
    refusedTalkback = 0;
    // The sends whose completion reported an error, on any of the session's media, the first a debug event as it happens and the rest one count as it ends.
    failedSends = 0;
    videoTier = 0;
    // The standing join a successful Start made of the session's video tier for its picture, whose hold as it stands a keyframe request goes to until the
    // session leaves.
    picture;
    prepareTimer;
    reportTimer;
    livenessTimer;
    constructor(sessionIdentifier, connection, media, sessions, context) {
        this.sessionIdentifier = sessionIdentifier;
        this.connection = connection;
        this.media = media;
        this.sessions = sessions;
        this.context = context;
        this.sessionTalkback = new SessionTalkback({
            defer: release => this.stack.defer(release),
            ended: () => this.signal.aborted,
            reporter: context.reporter,
            sensorUUID: context.sensorUUID,
            session: `multi-tier session ${sessionIdentifier}`,
            sessionIdentifier,
            start: context.talkbackStarted,
        });
    }
    // The session takes over what its preparation acquired, the sockets and the contexts on one stack, once the session table holds it.
    hold(acquired) {
        this.stack.use(acquired.move());
    }
    /* Reaches a Start's own stack of standing joins from the session's, through the one registration the Start makes before its first join. A join that
     * raises a demand runs plugin code that can end the session, whose disposal starts in that turn: it releases each standing join the Start made, and
     * with it each sender, above the session's contexts and sockets, as a streaming session's exit does, and it refuses a registration made after it, which
     * is why none is made then. The Start leaves the registration nothing to release as it ends, its own disposal emptying the stack, or as it streams, its
     * move emptying it.
     */
    reach(joins) {
        this.stack.use(joins);
    }
    // Aborts when the session ends, which ends its Start's standing joins: each leaves its tier's schedule in that turn and asks for nothing after it.
    get signal() {
        return this.controller.signal;
    }
    // The view a streaming session is, as the live-view events tell of it: at home, of the sensor, from the video tier its Start named.
    get liveView() {
        return {
            sensorUUID: this.context.sensorUUID,
            sessionIdentifier: this.sessionIdentifier,
            tierId: this.videoTier,
            where: 'home',
        };
    }
    armPrepareTimeout() {
        this.prepareTimer = setTimeout(() => void this.exit('nobody started it within the prepare timeout'), PREPARE_TIMEOUT).unref();
        this.stack.defer(() => clearTimeout(this.prepareTimer));
    }
    // Counts one send whose completion reported an error, on any of the session's media, and writes a debug event of the session's first. A flood writes
    // no event per packet.
    sendFailed(error) {
        if (++this.failedSends === 1) {
            const { message } = error;
            this.context.reporter.debug(MULTI_TIER_DEBUG, 'packet-send-failed', () => ({
                message,
                sentence: `Multi-tier session ${this.sessionIdentifier} failed to send a packet: ${message}`,
                sessionIdentifier: this.sessionIdentifier,
            }));
        }
    }
    /* A successful Start moves its standing joins onto the session's stack, above the sockets and contexts its preparation put there: each tier releases the
     * session before a context is zeroed or a socket closed. It stops the prepare timeout and starts the session's reading: each socket's datagrams read,
     * the timers' clears registered, then the liveness window armed and the sender reports scheduled, which register nothing more. The window runs from
     * here, the session's tier running or not, and each authenticated RTCP packet restarts it: a controller that sends none for the window ends its session
     * whether or not a report came. The standing join of the Start's picture, whose hold as it stands a keyframe request goes to, is kept beside the
     * senders, the picture's and the sound's, and as the session leaves each socket's listener is removed before the join is cleared and the joins end,
     * which means no request reaches a released hold.
     */
    stream(holds, videoTier, joined, ssrcs) {
        this.stack.use(holds.move());
        clearTimeout(this.prepareTimer);
        this.state = 'streaming';
        this.videoTier = videoTier;
        this.controllerSSRCs = ssrcs;
        this.picture = joined.picture;
        this.stack.defer(() => {
            this.picture = undefined;
        });
        for (const medium of MEDIA) {
            const path = this.media[medium];
            const listener = (datagram) => this.receive(medium, datagram);
            path.sender = joined.senders[medium];
            path.socket.on('message', listener);
            this.stack.defer(() => {
                path.socket.removeListener('message', listener);
                path.sender = undefined;
            });
        }
        this.stack.defer(() => {
            clearTimeout(this.reportTimer);
            clearTimeout(this.livenessTimer);
        });
        this.livenessTimer = setTimeout(() => void this.exit('its controller sent no RTCP within the liveness window'), LIVENESS_WINDOW).unref();
        // The talkback and send counts are read as the session ends, after the talkback's end releases what its talker registered, which stands above this on
        // the stack once a sink is taken.
        this.stack.defer(() => {
            const dropped = this.refusedTalkback - 1;
            const unsent = this.failedSends - 1;
            if (dropped > 0) {
                this.context.reporter.debug(MULTI_TIER_DEBUG, 'talkback-dropped', () => ({
                    dropped,
                    sentence: `Multi-tier session ${this.sessionIdentifier} dropped ${dropped} more ${nounFor(dropped, 'talkback datagram')}.`,
                    sessionIdentifier: this.sessionIdentifier,
                }));
            }
            if (unsent > 0) {
                this.context.reporter.debug(MULTI_TIER_DEBUG, 'packets-unsent', () => ({
                    sentence: `Multi-tier session ${this.sessionIdentifier} failed to send ${unsent} more ${nounFor(unsent, 'packet')}.`,
                    sessionIdentifier: this.sessionIdentifier,
                    unsent,
                }));
            }
            this.sessionTalkback.logFailedWrites();
        });
        this.scheduleReport(FIRST_REPORT_DELAY);
    }
    // Ends the session through the session table's exit, for every path that ends it from outside the management's own commands.
    async exit(reason) {
        await this.sessions.exit(this, reason);
    }
    /* The exit's disposal. Its opening in the session table removes the session and releases its connection's held answers, and guards the rest: a close, an
     * End, a timeout or an error arriving while the exit runs finds the session gone, and a disposal that finds nothing to remove has run already. The
     * answers go first: a read during the teardown answers the empty value. A streaming session's view ends in the same turn, ahead of every await, which is why
     * the end of a removal reaches the camera's listeners before the controller drops them. The stack then releases everything in reverse: the talkback's
     * end, releasing what its talker registered, and the talkback and send counts, written as debug events, the timers, the report listeners and the
     * senders, the standing joins, a streaming session's or those of a Start whose plugin code ended the session, a demand ending with its last join, the
     * contexts, zeroed, and the sockets, closed.
     */
    async [Symbol.asyncDispose]() {
        if (!this.sessions.beginDisposal(this)) {
            return;
        }
        this.controller.abort();
        if (this.state === 'streaming') {
            this.context.liveViewEnded?.(this.liveView);
        }
        await this.stack.disposeAsync();
    }
    /* Reads one datagram from the controller, RTCP and RTP told apart by RFC 5761 4. Every authenticated RTCP packet restarts the liveness window, whatever
     * it carries, which ends a session whose controller sends none for the window, whether or not a report came before. A picture loss indication or a
     * full intra request on the video socket goes to the hold of the session's standing join of its picture's tier as it stands, whose demand answers it
     * for this session alone, from the camera buffer where it keeps a keyframe released, and writes one debug event with what it came to, a session whose
     * join is lost or has gone reading as stopped. RTP on the audio socket is the controller's talkback, which goes to its own method and never touches the
     * liveness window, and RTP on the video socket is dropped.
     */
    receive(medium, datagram) {
        if (datagram.length < 2) {
            return;
        }
        if (datagram[1] < RTCP_SECOND_OCTET_MINIMUM || datagram[1] > RTCP_SECOND_OCTET_MAXIMUM) {
            if (medium === 'audio') {
                this.talkback(datagram);
            }
            return;
        }
        if (datagram.length - SRTCP_TRAILER_LENGTH > this.rtcp.length) {
            const { length } = datagram;
            this.context.reporter.debug(MULTI_TIER_DEBUG, 'rtcp-too-long', () => ({
                length,
                medium,
                sentence: `Multi-tier session ${this.sessionIdentifier} drops a ${medium} RTCP datagram of ${length} octets, longer than it reads.`,
                sessionIdentifier: this.sessionIdentifier,
            }));
            return;
        }
        const length = this.media[medium].inbound.unprotectRTCP(datagram, this.rtcp);
        if (length === undefined) {
            this.context.reporter.debug(MULTI_TIER_DEBUG, 'rtcp-refused', () => ({
                medium,
                sentence: `Multi-tier session ${this.sessionIdentifier} drops a ${medium} RTCP datagram that fails authentication or replays an index.`,
                sessionIdentifier: this.sessionIdentifier,
            }));
            return;
        }
        this.touchLiveness();
        const keyframe = asksForKeyframe(this.rtcp, length);
        if (keyframe === undefined) {
            this.context.reporter.debug(MULTI_TIER_DEBUG, 'rtcp-malformed', () => ({
                medium,
                sentence: `Multi-tier session ${this.sessionIdentifier} drops a malformed ${medium} RTCP packet.`,
                sessionIdentifier: this.sessionIdentifier,
            }));
            return;
        }
        if (keyframe && medium === 'video') {
            const outcome = this.picture?.hold?.answerKeyframeRequest() ?? 'stopped';
            this.context.reporter.debug(MULTI_TIER_DEBUG, 'keyframe-request', () => ({
                outcome,
                sentence: `Multi-tier session ${this.sessionIdentifier} takes a keyframe request on video tier ${this.videoTier}: ${outcome}.`,
                sessionIdentifier: this.sessionIdentifier,
                tierId: this.videoTier,
            }));
        }
    }
    /* Hands one talkback datagram to the session's talkback. The checks that need no cryptography come first: nothing is read once the session's talkback is
     * closed, the delegate having declined talkback or the talkback having ended, or once the session's exit began, and a datagram too short for an RTP
     * header, of another payload type than the audio tier's, or from another SSRC than the one the controller's Start named for audio is dropped. The packet
     * is then unprotected in place, in the buffer its datagram arrived in: the sink is written a view of that buffer, which it may keep, and the session
     * copies nothing and keeps no reference. A refused datagram is left as it arrived. The camera's Speaker mute is read last, after the unprotect, which is why a
     * muted packet still moves the SRTP index as the controller's does and the first packet after a mute reads under the right rollover counter, while the
     * muted packet itself is dropped and starts no sink. The talkback starts the sink at the first packet that authenticates while the Speaker is unmuted and
     * guards every write, since the sink is plugin code running inside a socket listener. The talkback's end, which releases what its talker registered,
     * stands on the stack above the socket listeners: every path that ends the session runs it while they stand.
     */
    talkback(datagram) {
        if (this.sessionTalkback.closed || this.signal.aborted || datagram.length < RTP_HEADER_LENGTH
            || (datagram[1] & RTP_PAYLOAD_TYPE_MASK) !== this.context.audioPayloadType || datagram.readUInt32BE(8) !== this.controllerSSRCs?.audio) {
            return;
        }
        const length = this.media.audio.inbound.unprotect(datagram, datagram);
        if (length === undefined) {
            if (++this.refusedTalkback === 1) {
                this.context.reporter.debug(MULTI_TIER_DEBUG, 'talkback-refused', () => ({
                    sentence: `Multi-tier session ${this.sessionIdentifier} drops a talkback datagram too short for its header and tag, longer than it reads, `
                        + 'replaying an index or failing authentication.',
                    sessionIdentifier: this.sessionIdentifier,
                }));
            }
            return;
        }
        if (this.context.speakerMuted()) {
            return;
        }
        this.sessionTalkback.write(datagram.subarray(0, length));
    }
    // The liveness window, armed as the session streams, restarts at each authenticated RTCP packet: a controller that sends none for the window ends its
    // session, whether or not a report came before.
    touchLiveness() {
        this.livenessTimer?.refresh();
    }
    /* Each turn reads the steady clock once, which every report's RTP timestamp advances by, and the time of day once, for the one thing it serves: the NTP
     * time each report states, the same for every medium's report of the turn. A correction of the time of day moves the NTP time alone.
     */
    scheduleReport(delay) {
        this.reportTimer = setTimeout(() => {
            const moment = performance.now();
            const ntp = ntpTime(Date.now());
            for (const medium of MEDIA) {
                this.media[medium].sender?.report(moment, ntp);
            }
            this.scheduleReport(reportInterval());
        }, delay).unref();
    }
}
/**
 * Serves one video sensor's Camera Multi-Tier RTP Stream Management service. It prepares each session on its own sockets and SRTP contexts, holds it in a
 * session table that ties it to the connection that opened it, starts and ends it, holds its video tier's picture and sound in the sensor's tier table
 * through standing joins and sends it, under its own key and SSRC, every packet the tier's stream makes, its sound under the audio tier's payload type
 * while the camera's Microphone is unmuted, reads each controller's RTCP and sends it sender reports, and writes each controller's talkback to a sink the
 * delegate gives that session while the camera's Speaker is unmuted. The tier table reads each video tier's stream, times its picture and its sound on the
 * sensor's one clock, cuts them into packets and reports each tier's demand to the delegate, which runs one encoding for each video tier as demand comes
 * and goes and never sees a session. A Start is answered Success as soon as its session has joined its tier, whatever the tier's start then does, and a
 * tier lost to a refused or cut start, a failed stream or a silence leaves the session streaming: its standing join asks for the tier again on the tier's
 * schedule and the tier's next stream comes back in the same session, on its SSRCs, sequence numbers and keys. Its Status Active is the policy's, and its
 * Streaming Enabled is its own.
 *
 * Where the sensor's audio states its source `'shared'`, a session of a tier other than the sensor's sound tier holds its own tier for its picture and the
 * sound tier for its sound alone, through a standing join of its own. It starts and runs on its own tier, its sound joining as the sound tier runs, which
 * runs for it where nothing else holds it, and it goes on silent while the sound tier is lost, refused, cut or failed, the failure told as that tier's own
 * problem, asking for that tier again and taking its sound back in the same session.
 *
 * Both control points are transient by their definitions: a writer's last answer reaches it in the write response and on its plain reads alone, until its
 * session ends, the service is destroyed or reset, or the camera is switched off or goes out of service. The service runs its writes one at a time. A
 * capacity check, the change to the session table and the answer are atomic across the delegate's awaits. A malformed write, or one a plugin makes without
 * a connection, fails with `INVALID_VALUE_IN_REQUEST`, and a Setup Endpoints write while the camera is out of service fails with the communication failure,
 * `SERVICE_COMMUNICATION_FAILURE`.
 */
export class MultiTierStreamManagement {
    /**
     * The service's key, in the camera's service map and in the policy alike.
     * @private
     */
    serviceKey;
    policy;
    sensorUUID;
    maxSessions;
    service;
    table;
    streamingEnabled;
    // Every listener the management adds to its service, which it may have adopted, released at its destroy: a management built later over the same service
    // is the only one that hears it.
    listeners = new DisposableStack();
    queue = new CommandQueue();
    sessions;
    context;
    // The camera's reporter's debug events on the service's debug name, which the session table and each control point write through as well.
    debug;
    // The hook a session's view is told of through as its Start is answered with success.
    onLiveViewStarted;
    // The payload type each medium's packets carry: the video tiers' for picture and the audio tier's for sound, whichever video tier the sound comes from.
    payloadTypes;
    /**
     * Adopts the saved service or builds one, and sets its static characteristics. The options arrive validated by the camera's streaming options.
     * @param options - The service's options.
     * @param policy - The camera's operating-mode policy, which derives the service's Status Active.
     * @param service - A saved service to adopt, which keeps its Streaming Enabled.
     */
    constructor(options, policy, service) {
        const { delegate, maxSessions, onLiveViewEnded, onLiveViewStarted, onStreamingEnabledChange, reporter, speakerMuted, table } = options;
        const { audioStreamTiers, videoStreamTiers } = table.streamTiers;
        this.policy = policy;
        this.sensorUUID = table.sensorUUID;
        this.serviceKey = MultiTierStreamManagement.serviceKey(this.sensorUUID);
        this.maxSessions = maxSessions;
        this.table = table;
        this.onLiveViewStarted = onLiveViewStarted;
        this.context = {
            audioPayloadType: audioStreamTiers.payloadType,
            talkbackStarted: talker => delegate.talkbackStarted?.(talker),
            speakerMuted,
            reporter,
            sensorUUID: this.sensorUUID,
            liveViewEnded: onLiveViewEnded,
        };
        this.debug = reporter.writer(MULTI_TIER_DEBUG);
        this.payloadTypes = { video: videoStreamTiers.payloadType, audio: audioStreamTiers.payloadType };
        this.service = service ?? MultiTierStreamManagement.constructService(this.sensorUUID);
        this.sessions = new ConnectionSessions(this.service, this.debug, 'multi-tier');
        this.streamingEnabled = new StreamingEnabledSwitch(this.service.getCharacteristic(Characteristic.StreamingEnabled), this.sensorUUID, 'home', onStreamingEnabledChange);
        guardedUpdate(this.service.getCharacteristic(Characteristic.SensorUUID), uuid.write(this.sensorUUID).toString('base64'));
        guardedUpdate(this.service.getCharacteristic(Characteristic.SupportedVideoStreamTiers), encodeSupportedVideoStreamTiers(videoStreamTiers));
        guardedUpdate(this.service.getCharacteristic(Characteristic.SupportedAudioStreamTiers), encodeSupportedAudioStreamTiers(audioStreamTiers));
        guardedUpdate(this.service.getCharacteristic(Characteristic.SupportedRTPConfiguration), SUPPORTED_RTP_CONFIGURATION);
        this.setupServiceHandlers();
    }
    /**
     * The key a video sensor's service carries in the camera's service map and in the policy.
     * @param sensorUUID - The video sensor's UUID.
     * @returns The capability prefix, `multiTierStream:` and the UUID in lowercase.
     * @private
     */
    static serviceKey(sensorUUID) {
        return sensorServiceKey('multiTierStream', sensorUUID);
    }
    /**
     * Reconciles every video sensor's service in a restored service map, in the order given: a sensor's saved service under its key is adopted, and a sensor
     * without one gets a new service, inserted. The key of a sensor missing from the camera's inventory is left to the capability key sweep.
     * @param serviceMap - The camera's service map, changed in place.
     * @param sensors - Each video sensor's options, in the camera's order.
     * @param create - Builds a sensor's management over its saved service, or over a new one when it is given none.
     * @returns Whether the map changed.
     * @private
     */
    static reconcile(serviceMap, sensors, create) {
        return reconcileSensorServices(serviceMap, sensors, options => MultiTierStreamManagement.serviceKey(options.table.sensorUUID), (options, service) => create(options, service).getService());
    }
    /**
     * The Camera Multi-Tier RTP Stream Management service.
     * @returns The service.
     */
    getService() {
        return this.service;
    }
    /**
     * Binds the service's Streaming Enabled into the policy and subscribes whether the service may stream and its Status Active, once the camera's services
     * are configured. It writes no Status Active, which {@link writeStatusActive} writes once the camera's restore has run.
     * @private
     */
    configureServices() {
        this.policy.bindStreamingEnabled(this.serviceKey, this.service.getCharacteristic(Characteristic.StreamingEnabled));
        this.policy.subscribeDerivation('streamOpen', this.streamOpenChanged, this.serviceKey);
        this.policy.subscribeDerivation('statusActive', this.statusActiveChanged, this.serviceKey);
        // The listener comes after the bind: the policy's listener, and with it the release and the session end, runs ahead of the state-change delegate, whose
        // throw would otherwise leave a disabled service's answers held and its sessions live.
        this.listeners.use(this.streamingEnabled.listen());
    }
    /**
     * Writes the service's Status Active from the policy as it stands, which the camera controller calls at the first context its accessory hands it in
     * each configuration, after the restore. A derivation tells its listeners only when it moves, which is why this write carries the value it held before its first
     * move, and each later move reaches the service through the subscription.
     * @private
     */
    writeStatusActive() {
        guardedUpdate(this.service.getCharacteristic(Characteristic.StatusActive), this.policy.statusActive(this.serviceKey));
    }
    /**
     * The state to persist.
     * @returns The value of Streaming Enabled.
     * @private
     */
    serialize() {
        return {
            streamingEnabled: this.streamingEnabled.value,
        };
    }
    /**
     * Restores persisted state, applying its Streaming Enabled when it is a boolean.
     * @param state - The persisted state.
     * @private
     */
    deserialize(state) {
        this.streamingEnabled.restore(state.streamingEnabled);
    }
    /**
     * Sets the delegate a change of Streaming Enabled calls, which is how the owner persists it.
     * @param delegate - The delegate, or `undefined` to clear it.
     * @private
     */
    setupStateChangeDelegate(delegate) {
        this.streamingEnabled.setupStateChangeDelegate(delegate);
    }
    /**
     * Releases every answer the control points hold, ends every session, withdraws each tier demand still pending, refusing every join waiting on it, and
     * restores Streaming Enabled to its default, true.
     */
    handleFactoryReset() {
        void this.endAllSessionsAndDemands();
        this.streamingEnabled.reset();
    }
    /**
     * Ends a session. An identifier no registered session carries is ignored.
     * @param sessionIdentifier - The session's identifier.
     */
    async endSession(sessionIdentifier) {
        await this.sessions.end(sessionIdentifier, ENDED_BY_OWNER);
    }
    /**
     * Ends every session, releases every answer the control points hold, withdraws each tier demand still pending, refusing every join waiting on it, and
     * answers each later write without a session, before the service is dropped. Every listener the management added to the service is released within the
     * call's synchronous part.
     */
    async destroy() {
        this.sessions.markDestroyed();
        this.listeners.dispose();
        await this.endAllSessionsAndDemands();
    }
    // A service this class builds is keyed by the sensor's UUID, in lowercase, and the sensor's identity and not its position binds it.
    static constructService(subtype) {
        const service = new Service.CameraMultiTierRTPStreamManagement('', subtype);
        guardedUpdate(service.getCharacteristic(Characteristic.StreamingEnabled), true);
        return service;
    }
    setupServiceHandlers() {
        // A read answers the policy at once, and it is right even for a change no derivation hears, such as a direct assignment to a projection's value.
        this.service.getCharacteristic(Characteristic.StatusActive).onGet(() => this.policy.statusActive(this.serviceKey));
        // R15 9.75 answers a read before any write with Error, naming no session; a writer's held answer is served ahead of this handler.
        this.service.getCharacteristic(Characteristic.SetupEndpoints).onGet(() => SETUP_ENDPOINTS_ERROR);
        wireControlPoint(this.service.getCharacteristic(Characteristic.SetupEndpoints), this.queue, this.debug, decodeSetupEndpointsRequest, this.setupEndpoints.bind(this), encodeSetupEndpointsResponse);
        wireControlPoint(this.service.getCharacteristic(Characteristic.RTPStreamingControl), this.queue, this.debug, decodeRTPStreamingControlRequest, this.streamingControl.bind(this), encodeRTPStreamingControlResponse);
    }
    // The policy tells this listener each time the service's gate opens or closes. A gate that closes, the camera switched off or out of service, releases
    // every connection's answers and ends every session through the session table, its promise voided, which is why nothing throws into the write or the statement
    // that closed it.
    streamOpenChanged = (open) => {
        if (!open) {
            void this.sessions.endAll(ENDED_BY_OWNER);
        }
    };
    // The policy tells this listener each time the service's Status Active moves, which the user's switches and its own Streaming Enabled alone move, after
    // the gate's listener has ended the sessions of a switch-off.
    statusActiveChanged = (active) => {
        guardedUpdate(this.service.getCharacteristic(Characteristic.StatusActive), active);
    };
    /* Whether a Setup Endpoints write may prepare a session, read at its first check and at its re-check after the sockets bind: false while the camera is
     * switched off, which the write answers with its own refusal, and a throw of the communication failure while the camera is out of service, which fails
     * the write with that status, after one debug event of its own.
     */
    setupOpen() {
        const gate = this.policy.streamGate(this.serviceKey);
        if (gate === 'out of service') {
            this.debug('setup-out-of-service', () => ({
                sentence: 'Setup Endpoints fails with the communication failure while the camera is out of service.',
            }));
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        return gate === 'open';
    }
    /* Ends every session and withdraws each tier demand whose start is still pending in the same turn, while the exits run and before a later write can hold
     * one: a delegate whose start has not settled hears through its start's signal at the reset or the destroy itself that the library stops waiting, not
     * at the start's own bound, and every session's standing joins have left their tiers' schedules in that turn and ask for nothing after it.
     */
    async endAllSessionsAndDemands() {
        const ended = this.sessions.endAll(ENDED_BY_OWNER);
        this.table.withdraw('when its service ended every session: the demand is withdrawn and every join waiting on it is refused');
        await ended;
    }
    // Whether a live session of the management carries an SSRC, on either medium.
    carries(ssrc) {
        return this.sessions.identifiers().some((sessionIdentifier) => {
            const media = this.sessions.get(sessionIdentifier).media;
            return media.video.ssrc === ssrc || media.audio.ssrc === ssrc;
        });
    }
    // A random 32-bit SSRC (RFC 3550 8.1) no live session of the management carries and other than the session's other SSRC.
    freshSSRC(other) {
        for (;;) {
            const ssrc = crypto.randomBytes(4).readUInt32BE(0);
            if (ssrc !== other && !this.carries(ssrc)) {
                return ssrc;
            }
        }
    }
    async setupEndpoints(request, connection) {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            const { audioSRTPParameters, sessionIdentifier, videoSRTPParameters } = request;
            const refuse = (status, reason) => {
                this.debug('setup-refused', () => ({
                    reason,
                    sentence: `Refusing Setup Endpoints for multi-tier session ${sessionIdentifier}: ${reason}`,
                    sessionIdentifier,
                }));
                return { status, sessionIdentifier };
            };
            if (!this.sessions.serves(connection)) {
                return refuse(SetupEndpointsStatus.ERROR, 'the management no longer serves its connection.');
            }
            if (videoSRTPParameters.cryptoSuite !== SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80 || audioSRTPParameters.cryptoSuite !== SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80) {
                return refuse(SetupEndpointsStatus.ERROR, 'it names an SRTP suite other than AES_CM_128_HMAC_SHA1_80.');
            }
            // The contexts stand on this stack until the session registers, and every answer short of success zeroes what they derived.
            const contexts = __addDisposableResource(env_1, new DisposableStack(), false);
            let inbound;
            try {
                inbound = {
                    video: contexts.use(new SRTPContext(videoSRTPParameters.masterKey, videoSRTPParameters.masterSalt)),
                    audio: contexts.use(new SRTPContext(audioSRTPParameters.masterKey, audioSRTPParameters.masterSalt)),
                };
            }
            catch (error) {
                return refuse(SetupEndpointsStatus.ERROR, errorMessage(error));
            }
            // A session that cannot start binds no socket: a camera switched off answers Error, and one out of service fails the write.
            if (!this.setupOpen()) {
                return refuse(SetupEndpointsStatus.ERROR, 'Status Active is false.');
            }
            const held = this.sessions.get(sessionIdentifier);
            if (held && (held.connection !== connection || held.state === 'streaming')) {
                return refuse(SetupEndpointsStatus.ERROR, 'another connection\'s session, or a streaming one, holds its identifier.');
            }
            // A connection that prepares again replaces the prepared sessions it holds, what the hubs do when their tile asks again, its own identifier's among them.
            await Promise.all(this.sessions.identifiers()
                .map(identifier => this.sessions.get(identifier))
                .filter(session => session.connection === connection && session.state === 'prepared')
                .map(async (session) => this.sessions.exit(session, 'its connection prepared another session')));
            if (this.sessions.size >= this.maxSessions) {
                return refuse(SetupEndpointsStatus.BUSY, `the service holds its most sessions, ${this.maxSessions}.`);
            }
            return await this.prepare(request, connection, contexts, inbound);
        }
        catch (e_1) {
            env_1.error = e_1;
            env_1.hasError = true;
        }
        finally {
            __disposeResources(env_1);
        }
    }
    /* Prepares a session: two sockets on the controller's address family, bound at port 0 on its wildcard, which means a scoped IPv6 address never reaches a bind, and
     * connected to the controller's ports; the accessory's own master key and salt and a fresh SSRC per medium; and the contexts. The served and destroyed
     * reads and the service's gate are taken again in the synchronous turn that registers the session, because the binds await. A camera out of service
     * by then fails the write and its sockets close.
     */
    async prepare(request, connection, contexts, inbound) {
        const env_2 = { stack: [], error: void 0, hasError: false };
        try {
            const { audioSRTPParameters, controllerAddress, sessionIdentifier, videoSRTPParameters } = request;
            const { addressVersion } = controllerAddress;
            const refused = (reason) => {
                this.debug('setup-refused', () => ({
                    reason,
                    sentence: `Refusing Setup Endpoints for multi-tier session ${sessionIdentifier}: ${reason}`,
                    sessionIdentifier,
                }));
                return { status: SetupEndpointsStatus.ERROR, sessionIdentifier };
            };
            let address;
            try {
                address = connection.getLocalAddress(addressVersion);
            }
            catch (error) {
                return refused(errorMessage(error));
            }
            // The sockets stand on this stack until the session registers, and every answer short of success closes them.
            const pending = __addDisposableResource(env_2, new AsyncDisposableStack(), true);
            let session;
            // A connected socket reports a controller's closed port as an error, which ends the session it carries.
            const failed = (error) => {
                const { message } = error;
                this.debug('socket-error', () => ({
                    message,
                    sentence: `A socket of multi-tier session ${sessionIdentifier} reports an error: ${message}`,
                    sessionIdentifier,
                }));
                if (session) {
                    void session.exit('its socket reported an error');
                }
            };
            const type = addressVersion === 'ipv6'
                ? 'udp6'
                : 'udp4';
            const wildcard = addressVersion === 'ipv6'
                ? '::'
                : '0.0.0.0';
            const sockets = {
                video: pending.adopt(dgram.createSocket(type), close),
                audio: pending.adopt(dgram.createSocket(type), close),
            };
            if (!(await Promise.all(MEDIA.map(async (medium) => bind(sockets[medium], wildcard, failed)))).every(Boolean)) {
                return refused('a socket failed to bind.');
            }
            const ports = { video: controllerAddress.videoRTPPort, audio: controllerAddress.audioRTPPort };
            if (!(await Promise.all(MEDIA.map(async (medium) => connect(sockets[medium], ports[medium], controllerAddress.address)))).every(Boolean)) {
                return refused('a socket failed to connect to the controller.');
            }
            const keys = {
                video: masterKeyAndSalt(),
                audio: masterKeyAndSalt(),
            };
            const videoSSRC = this.freshSSRC();
            const audioSSRC = this.freshSSRC(videoSSRC);
            const media = {
                video: {
                    socket: sockets.video,
                    outbound: contexts.use(new SRTPContext(keys.video.masterKey, keys.video.masterSalt)),
                    inbound: inbound.video,
                    ssrc: videoSSRC,
                },
                audio: {
                    socket: sockets.audio,
                    outbound: contexts.use(new SRTPContext(keys.audio.masterKey, keys.audio.masterSalt)),
                    inbound: inbound.audio,
                    ssrc: audioSSRC,
                },
            };
            if (!this.sessions.serves(connection) || !this.setupOpen()) {
                return refused('its connection closed, the management was destroyed or its gate read switched off while its sockets bound.');
            }
            // The session is registered before it takes over the sockets and the contexts, and before the socket error listener can end it: a registration that
            // throws leaves them on the stacks that release them.
            const prepared = new MultiTierSession(sessionIdentifier, connection, media, this.sessions, this.context);
            this.sessions.add(prepared);
            session = prepared;
            pending.use(contexts.move());
            prepared.hold(pending);
            prepared.armPrepareTimeout();
            const accessoryAddress = {
                addressVersion,
                address,
                videoRTPPort: sockets.video.address().port,
                audioRTPPort: sockets.audio.address().port,
            };
            // The keys and salts are secrets and debug output is often shared in public, which is why the event names each one's length and never its bytes.
            this.debug('session-prepared', () => {
                const suite = SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80;
                const keyLengths = [videoSRTPParameters.masterKey.length, audioSRTPParameters.masterKey.length];
                const saltLengths = [videoSRTPParameters.masterSalt.length, audioSRTPParameters.masterSalt.length];
                return {
                    accessoryAddress: address,
                    accessoryPorts: [accessoryAddress.videoRTPPort, accessoryAddress.audioRTPPort],
                    controllerAddress: controllerAddress.address,
                    controllerPorts: [ports.video, ports.audio],
                    keyLengths,
                    saltLengths,
                    sentence: `Prepared multi-tier session ${sessionIdentifier} from ${controllerAddress.address} ports ${ports.video} and ${ports.audio} on ${address} `
                        + `ports ${accessoryAddress.videoRTPPort} and ${accessoryAddress.audioRTPPort}, suite ${suite}, controller key lengths ${keyLengths[0]} and `
                        + `${keyLengths[1]} and salt lengths ${saltLengths[0]} and ${saltLengths[1]}.`,
                    sessionIdentifier,
                    suite,
                };
            });
            return {
                status: SetupEndpointsStatus.SUCCESS,
                sessionIdentifier,
                accessoryAddress,
                videoSRTPParameters: { cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, ...keys.video },
                audioSRTPParameters: { cryptoSuite: SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80, ...keys.audio },
                videoSSRC,
                audioSSRC,
            };
        }
        catch (e_2) {
            env_2.error = e_2;
            env_2.hasError = true;
        }
        finally {
            const result_1 = __disposeResources(env_2);
            if (result_1)
                await result_1;
        }
    }
    async streamingControl(request, connection) {
        const { sessionIdentifier } = request;
        const session = this.sessions.liveSession(sessionIdentifier, connection);
        if (!session) {
            return { sessionIdentifier, status: RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER };
        }
        if (request.command === RTPStreamingCommand.START) {
            return await this.start(session, request);
        }
        // An End of a session that never started answers No Such Stream, and the session ends either way.
        const streaming = session.state === 'streaming';
        await this.sessions.exit(session, 'its controller ended it');
        return {
            sessionIdentifier,
            status: streaming
                ? RTPStreamingStatus.SUCCESS
                : RTPStreamingStatus.NO_SUCH_STREAM,
        };
    }
    async start(session, request) {
        const env_3 = { stack: [], error: void 0, hasError: false };
        try {
            const { sessionIdentifier } = session;
            const answer = (status) => ({ sessionIdentifier, status });
            const { audioTier } = this.table;
            const videoTier = this.table.offeredTiers.get(request.videoTier);
            if (session.state === 'streaming' || !this.policy.streamOpen(this.serviceKey) || !videoTier || request.audioTier !== audioTier.tierId) {
                return answer(RTPStreamingStatus.ERROR);
            }
            /* The Start's standing joins stand on its own stack until it succeeds, and the session reaches that stack before the joins, which is why a session plugin
             * code ends inside a join releases the joins, and their senders, above its contexts and sockets. The Start waits on nothing: one statement decides its
             * answer in the turn of its joins, Unknown Session Identifier where its joins answer none or the session is gone, plugin code having ended it inside a
             * join, and Success otherwise, whatever the tier's start then does. A pending start runs on behind the answer, and a refused or cut start or a stream
             * failed inside it is a loss the standing join asks for again, the session streaming on its senders meanwhile and the view told of at once. A session
             * answered so streams before its tier runs: a second Prepare from its connection does not replace it, its End answers Success and a second Start
             * answers Error, as a streaming session's do.
             */
            const holds = __addDisposableResource(env_3, new AsyncDisposableStack(), true);
            session.reach(holds);
            const joined = this.hold(holds, session, videoTier);
            if ((joined === undefined) || !this.sessions.holds(session)) {
                return answer(RTPStreamingStatus.UNKNOWN_SESSION_IDENTIFIER);
            }
            session.stream(holds, request.videoTier, joined, { video: request.videoSSRC, audio: request.audioSSRC });
            this.onLiveViewStarted?.(session.liveView);
            return answer(RTPStreamingStatus.SUCCESS);
        }
        catch (e_3) {
            env_3.error = e_3;
            env_3.hasError = true;
        }
        finally {
            const result_2 = __disposeResources(env_3);
            if (result_2)
                await result_2;
        }
    }
    /* Joins a video tier for a session's picture and its sound through a standing join of the session's own, and, for a tier whose sound the sensor takes
     * from its sound tier, the picture alone and the sound tier for the sound alone through a second. Each standing join is registered on the Start's stack
     * before its start and takes the session's signal, which means it leaves its tier's schedule in the turn the session's end begins, and the session's
     * signal is read after each start: plugin code that ended the session inside a join has that join's hold released as the join returns and the joins
     * before it released by the session's exit, and the answer is none.
     *
     * Each join of a standing join, its first and each after a loss, joins its tier in one step, which is why a stream the plugin writes while the tier's
     * demand is starting reaches the session as the tier's pacer releases it, its picture and its sound alike. The table raises the demand when the tier
     * has none, decides its packet size from the listening family of the session's HAP server when no session is joined, and takes the session's sender of
     * each medium before it calls the delegate for a demand it raised, a join into a running demand calling it for nothing. A join into a tier whose buffer
     * keeps a keyframe the pacer has released opens its picture from the latest such keyframe, handed across the pacer's turns as the live edge reaches
     * each picture and while it fits its sender's room, while its sound joins the live releases at once, and a join into a tier whose buffer keeps no such
     * keyframe has its picture start at the stream's next keyframe. The sound tier's loss loses the sound alone and never the picture, the view going on
     * silent until that tier's next stream brings its sound back. Each standing join writes a debug event at each loss and each return for every stream it
     * carries, the picture's and the sound's apart as a view from away writes them, and a wait of its own that throws is HAP-NodeJS's failure on the
     * session. The answer carries the picture's standing join, whose hold as it stands a keyframe request goes to, and the sender of each medium.
     */
    hold(holds, session, tier) {
        const { sessionIdentifier } = session;
        const { reporter, sensorUUID } = this.context;
        const senders = {};
        /* A medium's sender is made at its first join and handed back at every join after a loss, at the packet size its first join's demand decided. A later
         * demand decides the same size, since every session of a camera is on the camera's one HAP server, whose listening family is fixed while it listens:
         * each publish makes a new server, which binds once, and an unpublish ends every session of the camera in its synchronous part.
         */
        const joining = (medium, packetSize) => {
            senders[medium] ??= new TierSender(session, session.media[medium], this.payloadTypes[medium], CLOCK_RATES[medium], packetSize, POOL_SIZES[medium], POOL_CEILINGS[medium]);
            return senders[medium];
        };
        const standing = (joined, media) => {
            const streams = media.map(medium => viewStreamEvents(this.debug, {
                medium,
                session: `Multi-tier session ${sessionIdentifier}`,
                sessionIdentifier,
                tierId: joined.tierId,
            }));
            return holds.use(new TierStandingJoin({
                asks: joined.asks,
                failed: (wait, error) => {
                    const waited = (wait === 'start')
                        ? 'start'
                        : 'end of the failed stream';
                    const failure = `HAP-NodeJS failed to wait on the ${waited} of video tier ${joined.tierId} for the ${media.join(' and ')} `
                        + `${nounFor(media.length, 'stream')} of multi-tier session ${sessionIdentifier}`;
                    reporter.failure('library-failure', failure, error, { sensorUUID, sessionIdentifier });
                },
                join: holder => this.table.join(joined, holder, session.connection, media, joining),
                lost: (loss) => {
                    for (const stream of streams) {
                        stream.lost(loss);
                    }
                },
                returned: () => {
                    for (const stream of streams) {
                        stream.returned();
                    }
                },
                signal: session.signal,
            }));
        };
        const soundTier = this.table.soundTierOf(tier);
        const apart = soundTier !== tier;
        const picture = standing(tier, apart
            ? PICTURE
            : MEDIA);
        picture.start();
        if (session.signal.aborted) {
            return undefined;
        }
        if (apart) {
            standing(soundTier, SOUND).start();
            if (session.signal.aborted) {
                return undefined;
            }
        }
        return { picture, senders: senders };
    }
}
//# sourceMappingURL=MultiTierStreamManagement.js.map