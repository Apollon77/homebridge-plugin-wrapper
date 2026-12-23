import { counted, nounFor } from '../../../util/counted.js';
import { wireTimestamp } from '../../rtp/packetRules.js';
import { ENGINE_DEBUG } from '../EngineSession.js';
import { deriveStreamKeys, FIRST_PAYLOAD, LAST_PAYLOAD, openSFrame, readSFrameHeader, SFRAME_AUDIO_SUITE, zeroStreamKeys } from '../sframe.js';
import { OPUS_TICKS_PER_MILLISECOND, readOpusVoice } from './opusVoice.js';
import { SinkHeader } from './SinkHeader.js';
/**
 * A viewer's dependable voice stream: Opus coded at 16 kHz in packets of 20 milliseconds, on payload type 119.
 */
export const DEPENDABLE_VOICE = { payloadType: 119, place: 'dependable' };
/**
 * A viewer's better voice stream: Opus coded at 24 kHz in packets of 40 milliseconds, on payload type 97.
 */
export const BETTER_VOICE = { payloadType: 97, place: 'better' };
/**
 * How far the dependable stream runs past the better stream before the better stream is read as behind, in milliseconds of the viewer's clock: a
 * dependable packet whose end is this or more past the latest of the better stream's end, a standing mark and the dependable stream's last resume reads it
 * so. A single lost better packet falls short of it, and a better stream that stopped with its viewer is given this long to come back at a resume.
 */
export const LAG_BOUND = 160;
/**
 * How far a better packet's end may be behind the dependable stream's end and still keep pace, in milliseconds of the viewer's clock.
 */
export const KEEPING_PACE_BOUND = 120;
/**
 * How long the better stream keeps pace before it takes the talk back once it has been read as behind, in milliseconds of the viewer's clock. A better
 * stream that keeps cutting out leaves its lag unwritten once and then stays off the sink. Until the better stream marks where it takes the talk, a
 * drop-out of LAG_BOUND or more and a stop in sending each count it again, and a single lost packet does not. A mark that stands is kept across either.
 */
export const STAY_DOWN_BOUND = 1000;
// The octet in front of a payload that holds one SFrame ciphertext whole, which every voice packet carries.
const WHOLE_CIPHERTEXT = FIRST_PAYLOAD | LAST_PAYLOAD;
// The span of an RTP timestamp, a 32-bit field, and half of it, the most two timestamps are read apart either way.
const TIMESTAMP_RANGE = 2 ** 32;
const HALF_TIMESTAMP_RANGE = 2 ** 31;
// The bounds in the 48 kHz units of a viewer's clock, which its timestamps count.
const LAG_TICKS = LAG_BOUND * OPUS_TICKS_PER_MILLISECOND;
const KEEPING_PACE_TICKS = KEEPING_PACE_BOUND * OPUS_TICKS_PER_MILLISECOND;
const STAY_DOWN_TICKS = STAY_DOWN_BOUND * OPUS_TICKS_PER_MILLISECOND;
// How far one timestamp of a viewer's clock is past another: their difference modulo 2^32 read as signed, within half the range either way. A wrap
// changes nothing and a timestamp that is ahead reads as ahead.
function ticksPast(timestamp, from) {
    return ((timestamp - from + TIMESTAMP_RANGE + HALF_TIMESTAMP_RANGE) % TIMESTAMP_RANGE) - HALF_TIMESTAMP_RANGE;
}
// The later of two timestamps of a viewer's clock.
function later(timestamp, other) {
    return (ticksPast(timestamp, other) >= 0)
        ? timestamp
        : other;
}
/**
 * The voice setting a session plays, checked once for the engine's constructor. A bad setting in the camera's block is refused at the controller's
 * construction, which builds the engine.
 * @param voice - The setting, or `undefined` for the default.
 * @returns The setting, `'automatic'` by default.
 * @throws TypeError for a setting that is neither value.
 */
export function viewerVoiceSetting(voice = 'automatic') {
    if ((voice !== 'automatic') && (voice !== 'dependable')) {
        throw new TypeError(`The WebRTC streaming takes a voice of 'automatic' or 'dependable', but ${String(voice)} is neither.`);
    }
    return voice;
}
/**
 * One voice stream a viewer sends, tracked by its SSRC from its first packet that opens: its kind, the keys it opens under with the last counter opened
 * under them, where it stands on its viewer's clock, and the sequence number of its last opened packet, which the step of its next is taken from.
 */
export class VoiceStream {
    /**
     * The stream's kind, which its first packet's payload type names.
     */
    kind;
    /**
     * The stream's SSRC, which keys it.
     */
    ssrc;
    /**
     * The keys the stream opens under, derived under its viewer's key and its own SSRC, with the last counter opened under them, or `undefined` once that key
     * is zeroed, which means its next packet opens from a first count.
     */
    opened;
    /**
     * Where the stream's last opened packet ends on its viewer's clock: that packet's timestamp plus its duration, modulo 2^32. Until its first packet is
     * clocked it is where the stream starts from.
     */
    end;
    /**
     * How far the stream's last opened packet started past the end of the one before it, in 48 kHz units: none for a packet that starts where the last ended,
     * the span not sent, or lost, for one that starts later, and less than none for one that starts before it. A stream's first packet is read against where
     * the stream starts from, and it has none unless its stream takes another's place.
     */
    gap = 0;
    /**
     * The timestamp at which the stream last resumed: its first packet's, or that of its last packet whose timestamp was not its packet before's end.
     */
    resumedAt;
    /**
     * The sequence number of the stream's last opened packet.
     */
    sequenceNumber;
    /**
     * Tracks a stream from its first packet that opens, which is where it resumed.
     * @param kind - The stream's kind.
     * @param header - The packet's header.
     * @param opened - The keys the packet opened under, with its counter.
     * @param end - Where the stream starts from on its viewer's clock, which its first packet's gap is read against: the end of the stream it takes the place
     * of, and by default the packet's own timestamp.
     */
    constructor(kind, header, opened, end = header.timestamp) {
        this.kind = kind;
        this.ssrc = header.ssrc;
        this.opened = opened;
        this.end = end;
        this.resumedAt = header.timestamp;
        this.sequenceNumber = header.sequenceNumber;
    }
    /**
     * Moves the stream on to an opened packet on its viewer's clock: a packet whose timestamp is not the stream's end, after a stop in sending or a loss, is
     * where the stream resumed, its distance past that end is the stream's gap, and the packet's end is the stream's.
     * @param header - The packet's header.
     * @param duration - The packet's duration in 48 kHz units.
     */
    clock(header, duration) {
        this.gap = ticksPast(header.timestamp, this.end);
        if (this.gap !== 0) {
            this.resumedAt = header.timestamp;
        }
        this.end = wireTimestamp(header.timestamp + duration);
    }
    /**
     * Zeroes and drops the keys the stream opens under.
     */
    zero() {
        if (this.opened) {
            zeroStreamKeys(this.opened.keys);
            this.opened = undefined;
        }
    }
}
/**
 * One viewer of a session, the key ID its packets are sealed under, beside the session's reader: its streams by their place, its talkback, the place of
 * the stream that plays once its sink starts, the mark the better stream takes the talk from, the hold the better stream is held down from, and the
 * header its sink is written under.
 */
export class Viewer {
    /**
     * The key ID the viewer's packets are sealed under, which keys it.
     */
    keyId;
    /**
     * The viewer's streams by their place, each tracked from its first packet that opens.
     */
    streams = {};
    /**
     * The viewer's talkback, which every packet written for the viewer goes through.
     */
    talkback;
    /**
     * The header the viewer's sink is written under, from its first packet.
     */
    header;
    /**
     * The place of the stream that plays, from the packet that starts the viewer's sink.
     */
    playing;
    /**
     * The timestamp the better stream takes the talk from, while the dependable stream plays and waits for it.
     */
    mark;
    /**
     * The timestamp the better stream is held down from, once a dependable packet has read it as behind and until it takes the talk back.
     */
    hold;
    /**
     * Follows a viewer from its first packet that opens.
     * @param keyId - The key ID the viewer's packets are sealed under.
     * @param talkback - The viewer's talkback.
     * @param header - The header the viewer's sink is written under, which has written nothing.
     */
    constructor(keyId, talkback, header) {
        this.keyId = keyId;
        this.talkback = talkback;
        this.header = header;
    }
    /**
     * Zeroes and drops the keys each of the viewer's streams opens under.
     */
    zero() {
        this.streams.better?.zero();
        this.streams.dependable?.zero();
    }
}
/**
 * A session's reader of its viewers' voices, handed every RTP packet a transport of the session receives. A voice packet is one on a voice stream's
 * payload type, the better stream's read under `'automatic'` alone, whose payload holds one SFrame ciphertext whole and whose SSRC the applied remote
 * description gives to no retransmission. It opens under keys derived from the receive key its header names and its own SSRC, once for a stream, and a
 * packet whose key the store does not hold, whose counter does not pass its stream's last or which does not open is dropped and counted, and nothing is
 * held for a key that comes later.
 *
 * A viewer is the key ID its packets are sealed under, followed, with a talkback of its own, from its first packet that opens. Viewers share no sink
 * and a plugin decides who is heard. The reader follows every viewer whose key the session's store holds, the store's bound being the bound on viewers.
 * A viewer's sink starts at its first opened packet that says voice, whose stream then plays, and every opened packet of the stream that plays is
 * written, whatever it says. No pause is read, no arrival time and no voice flag after the one that starts a sink: every rule reads the viewer's own
 * clock, the timestamps both its streams count in 48 kHz units from one origin, where a stream's end is its last packet's timestamp plus that packet's
 * duration and a packet that does not start at its stream's end is where that stream resumed. A stream on a new SSRC that takes another's place starts
 * from that stream's end.
 *
 * With the dependable stream playing, a better packet whose end is less than KEEPING_PACE_BOUND behind the dependable stream's end marks where the better
 * stream takes the talk: that packet's end, stepped on by whole packets of its length to the dependable stream's end or past it, which is why every change falls on
 * a packet's boundary and nothing is written twice. Dependable packets that end at or before the mark are written, and the better stream's first packet at
 * or past it plays. A dependable packet whose end is LAG_BOUND or more past the latest of the better stream's end, a standing mark and the dependable stream's last
 * resume reads the better stream as behind: the dependable stream plays from that packet, a standing mark is dropped, and the better stream is held down
 * from that packet's end. Held down, the better stream marks only once its end is STAY_DOWN_BOUND past the hold, which a better packet that comes
 * LAG_BOUND or more after its stream's end moves on to itself: until it marks, a drop-out and a stop in sending count the bound again and a single lost
 * packet does not. A mark that stands is kept across a drop-out and a stop, and only a dependable packet that reads the better stream as behind drops it.
 * No timer runs and no packet is held.
 *
 * Each packet written is werift's packet, its header written by the reader and its payload the opened Opus packet untouched: the audio tier's payload type,
 * the SSRC of the viewer's first played packet, a sequence number that starts at that packet's own and runs on by the playing stream's own steps and by
 * one at each change of stream, and a timestamp on the viewer's own clock, which is why a moment not written stays a gap of its true length.
 */
export class ViewerVoice {
    keys;
    payloadType;
    reporter;
    sessionIdentifier;
    speakerMuted;
    talkback;
    voice;
    werift;
    viewers = new Map();
    retransmissions = new Set();
    counts = {
        opened: 0,
        stale: 0,
        unkeyed: 0,
        unopened: 0,
        viewers: 0,
        written: 0,
    };
    /**
     * Makes a session's voice reader, following no viewer.
     * @param options - The reader's options.
     */
    constructor(options) {
        this.keys = options.keys;
        this.payloadType = options.payloadType;
        this.reporter = options.reporter;
        this.sessionIdentifier = options.sessionIdentifier;
        this.speakerMuted = options.speakerMuted;
        this.talkback = options.talkback;
        this.voice = options.voice;
        this.werift = options.werift;
    }
    /**
     * Takes the SSRCs the applied remote description gives to retransmission, none of whose packets is read as voice from then on.
     * @param ssrcs - The SSRCs.
     */
    setRetransmissions(ssrcs) {
        this.retransmissions = ssrcs;
    }
    /**
     * Reads one RTP packet a transport of the session received. A packet of a viewer whose talkback is closed, declined or ended, and every viewer's packet
     * while the camera's Speaker is muted, is neither opened nor counted, read from the key ID its SFrame header names before any cryptography. A muted
     * packet starts no sink and moves no stream's counter or clock.
     * @param packet - The packet, as werift parsed it.
     */
    take(packet) {
        const { header, payload } = packet;
        const kind = this.kindOf(header.payloadType);
        if (!kind || (payload[0] !== WHOLE_CIPHERTEXT) || this.retransmissions.has(header.ssrc)) {
            return;
        }
        const ciphertext = payload.subarray(1);
        const sframe = readSFrameHeader(ciphertext);
        if (!sframe) {
            this.counts.unopened++;
            return;
        }
        if (this.viewers.get(sframe.keyId)?.talkback.closed || this.speakerMuted()) {
            return;
        }
        const opened = this.open(kind, header, sframe, ciphertext);
        if (!opened) {
            return;
        }
        const { frame, stream, viewer } = opened;
        const { duration, frames, voice } = readOpusVoice(frame);
        this.counts.opened++;
        // The event's values are made only while the engine's channel has a subscriber, since a viewer's packets come many times a second. It names the key by
        // its ID, written as the Update Session event writes it: a packet is read against the key a hub wrote, and never by the key's bytes.
        if (ENGINE_DEBUG.hasSubscribers) {
            this.reporter.debug(ENGINE_DEBUG, 'voice-packet-opened', () => {
                const saying = voice
                    ? 'saying voice'
                    : 'saying no voice';
                const openings = frames.map(opus => opus.toString('hex', 0, 1) || 'none').join(' ');
                const { marker, payloadType, sequenceNumber, ssrc, timestamp } = header;
                const keyId = sframe.keyId.toString();
                return {
                    keyId,
                    marker,
                    octets: frame.length,
                    payloadType,
                    sentence: `WebRTC session ${this.sessionIdentifier} opened a voice packet of payload type ${payloadType} on SSRC ${ssrc} under key ID ${keyId}, `
                        + `sequence ${sequenceNumber}, timestamp ${timestamp}, marker ${marker}: ${counted(frame.length, 'octet')} opening ${frame.toString('hex', 0, 2)}, frames `
                        + `opening ${openings}, ${saying}.`,
                    sequenceNumber,
                    sessionIdentifier: this.sessionIdentifier,
                    ssrc,
                    timestamp,
                    voice,
                };
            });
        }
        stream.clock(header, duration);
        if (this.plays(viewer, stream, header, duration, voice)) {
            this.write(viewer, stream, header, frame);
        }
        stream.sequenceNumber = header.sequenceNumber;
    }
    /**
     * Takes the key IDs whose keys the store zeroed. Each viewer's keys derived under one are zeroed with their counters, and a key written again under it opens
     * from a first count. A viewer whose key ID the store no longer holds has left: its talkback is ended, its failed-writes problem raised and the viewer
     * dropped, while a viewer whose key was replaced under its ID stays with its sink.
     * @param keyIds - The key IDs.
     */
    forget(keyIds) {
        for (const keyId of keyIds) {
            const viewer = this.viewers.get(keyId);
            if (!viewer) {
                continue;
            }
            viewer.zero();
            if (this.keys.get(keyId) !== undefined) {
                continue;
            }
            // The viewer leaves the map before its talkback's end releases what its talker registered, which is plugin code: nothing that release sets off
            // finds the viewer again.
            this.viewers.delete(keyId);
            viewer.talkback.end();
            viewer.talkback.logFailedWrites();
            if (ENGINE_DEBUG.hasSubscribers) {
                this.reporter.debug(ENGINE_DEBUG, 'viewer-dropped', () => ({
                    keyId: keyId.toString(),
                    sentence: `WebRTC session ${this.sessionIdentifier} drops viewer ${keyId}, whose key the session no longer holds, and ends its talkback.`,
                    sessionIdentifier: this.sessionIdentifier,
                }));
            }
        }
    }
    /**
     * Raises the failed-writes problem of each viewer it still holds, zeroes every key it derived and states what it read. It ends no talkback, since each
     * talkback's end, which releases what its talker registered, stands on the session's stack above the reader and has run by then.
     */
    [Symbol.dispose]() {
        for (const viewer of this.viewers.values()) {
            viewer.talkback.logFailedWrites();
            viewer.zero();
        }
        this.viewers.clear();
        this.reporter.debug(ENGINE_DEBUG, 'voice-summary', () => {
            const { opened, stale, unkeyed, unopened, viewers, written } = this.counts;
            return {
                opened,
                sentence: `WebRTC session ${this.sessionIdentifier} opened ${counted(opened, 'voice packet')} and wrote ${written} of them to the `
                    + `${nounFor(viewers, 'talkback sink')} of the ${counted(viewers, 'viewer')} it followed, dropping ${unkeyed} whose key was not held, ${stale} whose `
                    + `counter did not pass its stream's last and ${unopened} that did not open.`,
                sessionIdentifier: this.sessionIdentifier,
                stale,
                unkeyed,
                unopened,
                viewers,
                written,
            };
        });
    }
    // The voice stream a payload type is, the better stream's read under 'automatic' alone.
    kindOf(payloadType) {
        if (payloadType === DEPENDABLE_VOICE.payloadType) {
            return DEPENDABLE_VOICE;
        }
        return ((payloadType === BETTER_VOICE.payloadType) && (this.voice === 'automatic'))
            ? BETTER_VOICE
            : undefined;
    }
    /* Opens a voice packet's ciphertext, or drops and counts it: one whose key the store does not hold, one whose counter does not pass the last its stream
     * opened, before any cryptography, and one that does not open. The keys are derived from the key and the packet's own SSRC the first time a stream opens
     * under its viewer's key and kept with the counter, and keys derived for a packet that does not open are zeroed at once: a viewer is followed, and a
     * stream tracked with its keys, from its first packet that opens. A packet on a new SSRC of a kind its viewer holds takes that stream's place, whose keys
     * are zeroed, and is where the stream on the new SSRC resumed, its gap read against the end of the stream it replaces. A stream that returns on a new
     * SSRC after a drop-out is read as one that returns on its own.
     */
    open(kind, header, sframe, ciphertext) {
        const key = this.keys.get(sframe.keyId);
        if (!key) {
            this.counts.unkeyed++;
            return undefined;
        }
        const known = this.viewers.get(sframe.keyId);
        const held = known?.streams[kind.place];
        const tracked = (held?.ssrc === header.ssrc)
            ? held
            : undefined;
        const last = tracked?.opened;
        if (last && (sframe.counter <= last.counter)) {
            this.counts.stale++;
            return undefined;
        }
        const keys = last?.keys ?? deriveStreamKeys({
            keyId: sframe.keyId,
            sessionKey: key,
            ssrc: header.ssrc,
            suite: SFRAME_AUDIO_SUITE,
        });
        const frame = openSFrame(keys, sframe, ciphertext);
        if (!frame) {
            if (!last) {
                zeroStreamKeys(keys);
            }
            this.counts.unopened++;
            return undefined;
        }
        const viewer = known ?? this.follow(sframe.keyId);
        if (!tracked) {
            held?.zero();
            const stream = viewer.streams[kind.place] = new VoiceStream(kind, header, { counter: sframe.counter, keys }, held?.end);
            return { frame, stream, viewer };
        }
        if (last) {
            last.counter = sframe.counter;
        }
        else {
            tracked.opened = { counter: sframe.counter, keys };
        }
        return { frame, stream: tracked, viewer };
    }
    // Follows a viewer from its first packet that opens, with a talkback of its own.
    follow(keyId) {
        const viewer = new Viewer(keyId, this.talkback(keyId), new SinkHeader(this.payloadType, this.werift));
        this.viewers.set(keyId, viewer);
        this.counts.viewers++;
        return viewer;
    }
    /* Whether an opened packet is written, its stream already moved on to it, with the viewer's choice of stream moved as the rule moves it. A viewer's sink
     * starts at its first packet that says voice, which plays its own stream, and before it nothing is read but its streams' ends and resumes. After it a
     * packet's place decides which half of the rule reads it.
     */
    plays(viewer, stream, header, duration, voice) {
        if (viewer.playing === undefined) {
            if (!voice) {
                return false;
            }
            viewer.playing = stream.kind.place;
            if (ENGINE_DEBUG.hasSubscribers) {
                this.reporter.debug(ENGINE_DEBUG, 'talkback-sink-started', () => ({
                    keyId: viewer.keyId.toString(),
                    sentence: `WebRTC session ${this.sessionIdentifier} starts the talkback sink of viewer ${viewer.keyId} on its ${stream.kind.place} stream, SSRC `
                        + `${stream.ssrc}.`,
                    sessionIdentifier: this.sessionIdentifier,
                    ssrc: stream.ssrc,
                    stream: stream.kind.place,
                }));
            }
            return true;
        }
        return (stream.kind.place === 'better')
            ? this.readBetter(viewer, stream, header, duration)
            : this.readDependable(viewer, stream);
    }
    /* Reads a better packet. The better stream playing writes it. With the dependable stream playing, a standing mark lets the better stream's first packet
     * at or past it take the talk, and with none a packet that keeps pace marks where the better stream takes the talk: its end, stepped on by whole packets
     * of its length until it is at or past the dependable stream's end, which means nothing the dependable stream wrote is written again. A packet that lasts no time
     * steps nothing: it marks only once it reaches the dependable stream's end itself. While the better stream is held down it marks only once its end is
     * STAY_DOWN_BOUND past the hold, and a packet that comes LAG_BOUND or more after its stream's end, after a drop-out or a stop in sending, moves the hold
     * on to itself, which is why each counts the bound again and a single lost packet counts nothing again. A standing mark is read before the hold and no gap drops
     * it: a drop-out or a stop between a mark and its take counts nothing. The packet in hand never takes the talk itself.
     */
    readBetter(viewer, better, header, duration) {
        if (viewer.playing === 'better') {
            return true;
        }
        // The dependable stream plays only from one of its own packets: it is tracked whenever it plays, and a stream replaced takes its place.
        const { dependable } = viewer.streams;
        if (!dependable) {
            return false;
        }
        if (viewer.mark !== undefined) {
            if (ticksPast(header.timestamp, viewer.mark) < 0) {
                return false;
            }
            viewer.mark = undefined;
            viewer.hold = undefined;
            viewer.playing = 'better';
            this.sayChange(viewer, better, 'the better stream keeping pace');
            return true;
        }
        if ((viewer.hold !== undefined) && (better.gap >= LAG_TICKS)) {
            viewer.hold = later(viewer.hold, header.timestamp);
        }
        const behind = ticksPast(dependable.end, better.end);
        if ((behind >= KEEPING_PACE_TICKS) || ((viewer.hold !== undefined) && (ticksPast(better.end, viewer.hold) < STAY_DOWN_TICKS))) {
            return false;
        }
        if (behind <= 0) {
            viewer.mark = better.end;
        }
        else if (duration > 0) {
            viewer.mark = wireTimestamp(better.end + Math.ceil(behind / duration) * duration);
        }
        return false;
    }
    /* Reads a dependable packet. One whose end is LAG_BOUND or more past the latest of the better stream's end, a standing mark and the dependable stream's
     * last resume reads the better stream as behind: a fall back when the better stream plays, a mark dropped when it is waited for and a hold moved on when
     * the dependable stream plays already, the dependable stream playing from that packet and the better stream held down from its end. What goes unwritten
     * at a fall back or a mark dropped is the span from the better stream's end, or from the mark, to that packet's start. A viewer with no better stream reads
     * nothing. Otherwise the dependable stream playing writes a packet that ends at or before a standing mark and none that runs past it, which means a better stream
     * stamped off the dependable stream's packets leaves less than a packet unwritten at the mark and writes no moment twice.
     */
    readDependable(viewer, dependable) {
        const { better } = viewer.streams;
        if (better) {
            const reached = later(later(better.end, dependable.resumedAt), viewer.mark ?? better.end);
            if (ticksPast(dependable.end, reached) >= LAG_TICKS) {
                if (viewer.playing === 'better') {
                    viewer.playing = 'dependable';
                    this.sayChange(viewer, dependable, 'the better stream having fallen behind');
                }
                else if ((viewer.mark !== undefined) && ENGINE_DEBUG.hasSubscribers) {
                    this.reporter.debug(ENGINE_DEBUG, 'viewer-mark-dropped', () => ({
                        keyId: viewer.keyId.toString(),
                        sentence: `WebRTC session ${this.sessionIdentifier} drops the mark of viewer ${viewer.keyId}, its better stream having fallen behind.`,
                        sessionIdentifier: this.sessionIdentifier,
                    }));
                }
                viewer.mark = undefined;
                viewer.hold = dependable.end;
                return true;
            }
        }
        if (viewer.playing === 'better') {
            return false;
        }
        return (viewer.mark === undefined) || (ticksPast(dependable.end, viewer.mark) <= 0);
    }
    // States a change of the stream that plays, with its reason, its values made only while the engine's channel has a subscriber.
    sayChange(viewer, stream, reason) {
        if (ENGINE_DEBUG.hasSubscribers) {
            this.reporter.debug(ENGINE_DEBUG, 'viewer-moved', () => ({
                keyId: viewer.keyId.toString(),
                reason,
                sentence: `WebRTC session ${this.sessionIdentifier} moves viewer ${viewer.keyId} to its ${stream.kind.place} stream, SSRC ${stream.ssrc}, ${reason}.`,
                sessionIdentifier: this.sessionIdentifier,
                ssrc: stream.ssrc,
                stream: stream.kind.place,
            }));
        }
    }
    /* Writes one opened packet of the stream that plays to its viewer's talkback, under the header the viewer's SinkHeader writes, where a replaced stream's
     * first packet is a change of stream. The timestamp is the viewer's own packet's, since both of a viewer's streams count one clock: it runs on by the
     * media time between packets and a moment not written stays a gap of its true length. A packet is counted written once the sink was handed it, and a
     * talkback the write leaves closed has its viewer's keys zeroed.
     */
    write(viewer, stream, header, frame) {
        if (viewer.talkback.write(viewer.header.packet(stream, header, frame))) {
            this.counts.written++;
        }
        if (viewer.talkback.closed) {
            viewer.zero();
        }
    }
}
//# sourceMappingURL=ViewerVoice.js.map