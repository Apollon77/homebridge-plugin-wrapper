import { Buffer } from 'node:buffer';
import { debugChannel } from './diagnostics/debugChannels.js';
import { frameOf, Mp4StreamReader } from './mp4/Mp4StreamReader.js';
import { writeKeyframeMovie } from './mp4/mp4Writer.js';
import { decodable, FrameCutter, wellFormedFrame } from './rtp/FrameCutter.js';
import { RTP_HEADER_LENGTH } from './rtp/packetRules.js';
import { ClockRun, openingSpeed, RTPClock } from './rtp/RTPClock.js';
import { HandleScope } from './session/HandleScope.js';
import { DELEGATE_CALL_TIMEOUT, settleWithinBound } from './session/settleWithin.js';
import { bestStreamTier } from './StreamingOptions.js';
import { TierPacer } from './TierPacer.js';
import { TierAskSchedule } from './TierStandingJoin.js';
const TIER_DEBUG = debugChannel('HAP-NodeJS:Camera:Tier');
// The largest plain RTP packet a demand cuts, by the address family the HAP server listens on. A packet with its tag fits each family's path.
const IPV4_PACKET_SIZE = 1378;
const IPV6_PACKET_SIZE = 1228;
// The refusal of a stream whose initialization segment holds no video track, since every stream is a video tier's.
const NO_VIDEO_TRACK = 'The stream\'s initialization segment holds no video track.';
// The word each half of a demand goes by in the sentences it reports.
const PARTS = { audio: 'sound', video: 'picture' };
// The sentence a cleanup registered on a demand's stream is reported under, as a plugin-failure problem, where it throws or rejects.
const END_FAILURE = 'MultiTierStreamingDelegate failed to end a tier demand';
// What the plugin-failure problem of a demand its start's bound withdrew says became of it.
const BOUND_OUTCOME = `within ${DELEGATE_CALL_TIMEOUT / 1000} seconds: the demand is withdrawn and every join waiting on it is refused`;
/**
 * The most time a started demand's stream may hand over no picture after its last, whoever holds the tier, which the keeper reads too for the gap it
 * tells an open recording of.
 */
export const LONG_GAP_TIME = 10 * 1000;
/**
 * The most time a running demand's stream may hand over no picture from its camera's source being stated reconnecting, counted in place of the long-gap
 * time until its next picture, which the keeper reads too for the gap.
 */
export const RECOVERING_GAP_TIME = 30 * 1000;
// The most time from a start's settling to its demand's first picture.
const FIRST_SAMPLE_BOUND = 30 * 1000;
/* How long from a recording demand's first sample its stream may hand over video and sound as the recording's lead-up, the figure the
 * library gives a keyframe's reach past a buffer's span and a stream's longest gap. It bounds what a stream whose clock runs behind the computer's costs:
 * such a stream holds its live video back from the viewers of an on-demand recording's start for no longer than this, and then until its next keyframe.
 * It bounds nothing about when a plugin begins to write.
 */
const LEAD_UP_WINDOW = 10 * 1000;
// What a demand's silence clock counts, its time and the cause and silence the stream-failed problem of its end names: the first-sample bound from the
// start's settling to the first picture, the long-gap time from each picture, and the recovering gap time from a reconnect's statement to the next picture.
const SILENCE_CLOCKS = {
    first: { cause: 'silent-start', silence: `no picture within ${FIRST_SAMPLE_BOUND / 1000} seconds of its start's settling`, time: FIRST_SAMPLE_BOUND },
    gap: { cause: 'silent-gap', silence: `no picture for ${LONG_GAP_TIME / 1000} seconds`, time: LONG_GAP_TIME },
    recovering: {
        cause: 'silent-reconnect',
        silence: `no picture within ${RECOVERING_GAP_TIME / 1000} seconds of its source being stated reconnecting`,
        time: RECOVERING_GAP_TIME,
    },
};
/* The movie of each keyframe a lookup answered, kept against the buffer's own sample. A keyframe's movie is written once and handed again while that
 * keyframe is the newest, and nothing has to forget it: a kept movie goes when the buffer lets its sample go, once the buffer's span has passed the sample
 * and a later keyframe's release has fallen due, at a ceiling, as the buffer empties, at a reset and at a removal.
 */
const keyframeMovies = new WeakMap();
// A stretch shorter than a second, the span a bitrate is stated over, is read as a second long. A stretch a moment old, nearly all keyframe, does not
// read as a heavy stream.
const SHORTEST_STRETCH = 1;
// What a tier's stream's sound is for, from its sensor's source and its settled entry's sound: nothing where the entry's sound is false, whatever the
// source, and otherwise its own views' and its recordings' under 'tier' and every view's under 'shared', where only the sound's tier carries it.
function tierSound(audioSource, entry) {
    if (!entry.sound) {
        return 'ignored';
    }
    return (audioSource === 'tier')
        ? 'own'
        : 'shared';
}
// Takes one entry off an array of consumers, and does nothing for an entry the array no longer holds, as one a hand-over that threw took off.
function leaveArray(entries, entry) {
    const index = entries.indexOf(entry);
    if (index !== -1) {
        entries.splice(index, 1);
    }
}
// Whether a consumer of an array of the live releases takes the frame in hand: any consumer while none waits for a keyframe, and otherwise one the waiting
// consumers given do not hold.
function takenBy(joins, waiting) {
    if (waiting === undefined) {
        return joins.length > 0;
    }
    for (const join of joins) {
        if (!waiting.has(join)) {
            return true;
        }
    }
    return false;
}
/* One medium of a demand's stream, its picture or its sound, which the demand's pacer releases each sample of that medium to: the demand's one run of the
 * sensor's clock, which each half places its samples on, its cutter, whose one buffer every joined packet consumer copies each packet from, its consumers
 * of each kind, those of the picture behind the live releases with their openings, those of the live pictures still waiting for a keyframe, the keyframe
 * each consumer of the picture was last answered from, and what it has carried. Each kind of consumer stands in an array of its own: the packet loop
 * reads one kind. Each array changes only at a join and a release, as an opening is level with the live releases, as a viewer's keyframe request
 * opens a consumer again, and at a send or a hand-over that throws, which is why each walk goes by index, and a release splices only what an array holds. A sample's
 * frame form, which hands a keyframe that holds each of HEVC's video, sequence and picture parameter sets as its sample's octets and copies one that holds
 * fewer to put its stream's whole block of them in after its access unit delimiter or at its front, is made only for a consumer to take it, at a release
 * while a consumer of the live releases is joined and in an opening for the consumer it hands it to. A half nobody takes copies nothing, and its
 * samples are placed whoever is joined. The cutter is made at a packet join that finds no packet consumer of the demand joined, at the size that join's
 * connection decides, and a half cuts nothing before a session at home takes it.
 *
 * A consumer of the live pictures is sent no picture before a keyframe, after its join and after each run's opening, since a decoder can read no picture
 * whose keyframe it was never sent: a consumer of the picture the half joins to the live releases with no keyframe to open from waits for one, and so does
 * every consumer of the live releases at the half's first picture of a run, whichever medium opened the run and whatever ended the last, while a keyframe's
 * release ends every wait before its packets and its frame go out. A consumer opened from the buffer starts at a keyframe already, which means it joins the live
 * releases with no wait. The sound half's consumers never wait, and a viewer's sound plays while its picture waits. While no consumer waits, a picture's
 * release reads no more than the run's opening and the count of those waiting, and neither walk tests a consumer against them.
 */
export class DemandHalf {
    /**
     * The half's medium.
     */
    medium;
    /**
     * The packets the half's consumers were sent, their bytes and the frames and packets it dropped, which the stream's statistics sum.
     */
    packets = 0;
    bytes = 0;
    drops = 0;
    demand;
    buffer;
    consumers = [];
    frameConsumers = [];
    openings = [];
    // The consumers of the live pictures sent no keyframe since their join or their run's opening, which the live releases send no other picture. The sound
    // half keeps it empty.
    awaitingKeyframe = new Set();
    // The place in the buffer's delivery order of the keyframe each consumer was last answered from, which a release, a send and the pacer's arming never
    // read. A place holds no sample, and the places only rise for the buffer's life. A restart's keyframe is never taken for an earlier one.
    answered = new Map();
    run;
    // The table's context for the sound half, whose flag holds the half's live releases back while the camera's Microphone is muted, read as it stands at
    // each release, and none for the picture half, which nothing mutes.
    mutedBy;
    cutter;
    // Whether the half has warned of a keyframe without its parameter sets, once in the demand's life.
    warnedParameterSets = false;
    constructor(demand, medium, run, buffer, mutedBy) {
        this.demand = demand;
        this.medium = medium;
        this.run = run;
        this.buffer = buffer;
        this.mutedBy = mutedBy;
    }
    /**
     * The consumers joined to the half, of every kind, those in an opening among them.
     */
    get joined() {
        return this.consumers.length + this.frameConsumers.length + this.openings.length;
    }
    /**
     * Whether an opening of the half has the pacer run its next turn a millisecond on, while the buffer still keeps its keyframe: one that has taken no start
     * yet, which takes it in that turn, ahead of the next live picture's release, and that release reaches its keyframe's timestamp and hands it, and one
     * whose last turn stopped on a frame its session's sender had no room for, which is why the event loop runs the send completions that free the room between. An
     * opening that has its start and waits for the live edge, or that waits for the next keyframe's release, counts for nothing here, since only a release
     * moves it on, and a half with no opening answers on its count alone. The pacer's arming for a tier no view is opening on reads no buffer and makes
     * nothing.
     */
    get behind() {
        return (this.openings.length > 0) && this.openings.some(({ keyframe, roomHeld, start }) => ((start === undefined) || roomHeld) && this.buffer.keeps(keyframe));
    }
    /**
     * The packet consumers joined to the half.
     */
    get packetConsumers() {
        return this.consumers.length;
    }
    /* Checks a sample of the half's medium for its format on its own octets, a picture's lengths tiling it and a sound's holding an octet, and answers
     * whether the check lets it through. A sample it refuses is dropped and counted once, and reaches no buffer, pacer, run or consumer. No malformed
     * sample reaches the cutter, a packet consumer's protect or a frame consumer.
     */
    admits(sample) {
        if (wellFormedFrame(this.medium, sample.data)) {
            return true;
        }
        this.drops++;
        return false;
    }
    /* Takes one sample of the half's medium as the pacer releases it, at the moment of the release: a sample that finds the demand's run ended opens it at its
     * decode time, the sample is placed whoever is joined, which moves the live edge an opening waits on, and its frame form is made only for a consumer of
     * the live releases to send it to, a consumer in an opening being handed it by that opening. A keyframe is read for the parameter sets its sample and its
     * track carry between them, on its sample's own octets: it is read without the copy its frame form makes of a keyframe that holds fewer than each of
     * them, and a keyframe that holds each of them is handed as its sample's octets. A picture reaches no consumer of the live releases still waiting for a
     * keyframe, every one of them waiting from the half's first picture of a run, and a keyframe ends every wait before it goes out. A consumer's first live
     * picture after its join and after each run's opening is a keyframe, while its sound flows meanwhile. The sound half sends nothing while the camera's
     * Microphone is muted, its samples still placed, which is why the run's clock moves on through the mute and the sound resumes in step. The sound half makes nothing for
     * a sample it holds back.
     */
    release(sample, now) {
        const { data, presentation, track } = sample;
        if (!this.run.open) {
            this.run.openAt(sample.time, now);
        }
        const timestamp = this.place(presentation);
        if (timestamp === undefined) {
            return;
        }
        if (!this.warnedParameterSets && sample.sync && (track.medium === 'video')) {
            this.checkParameterSets(data, track.parameterSets);
        }
        if (((this.consumers.length + this.frameConsumers.length) > 0) && !this.mutedBy?.microphoneMuted) {
            const waiting = (track.medium === 'video')
                ? this.stillWaiting(sample.sync)
                : undefined;
            this.send(frameOf(sample, presentation), timestamp, this.run.opened, now, waiting);
        }
    }
    // Makes the half's cutter over a buffer of a packet's size, in place of any earlier cutter, its packets numbered by each consumer that sends them.
    makeCutter(packetSize) {
        this.cutter = new FrameCutter(this.medium, Buffer.alloc(packetSize));
    }
    /* A join adds its consumer to the live releases, in the array of the kind its join tagged it with, or, given the keyframe its opening runs from, behind
     * them, where the pacer's turns hand it its opening until it is level. A consumer of the picture joining the live releases waits there for the next
     * keyframe the pacer releases. An opening has no start until its first turn, which the pacer runs a millisecond after it is made, and takes its start
     * there after that turn's releases: nothing of it is read between turns.
     */
    add(join, keyframe) {
        if (keyframe !== undefined) {
            this.openOn(join, keyframe, false);
            return;
        }
        this.joinLive(join);
        if (join.medium === 'video') {
            this.awaitingKeyframe.add(join);
        }
    }
    // A consumer leaves the half wherever it stands, in an opening or among the live releases, and the keyframe it was last answered from and its wait for a
    // keyframe go with it.
    remove(join) {
        const opening = this.openings.findIndex(behind => behind.join === join);
        this.answered.delete(join);
        this.awaitingKeyframe.delete(join);
        if (opening !== -1) {
            this.openings.splice(opening, 1);
        }
        else if (join.kind === 'packets') {
            leaveArray(this.consumers, join);
        }
        else {
            leaveArray(this.frameConsumers, join);
        }
    }
    /* Answers a viewer's keyframe request for one consumer of the picture, given the latest keyframe the buffer keeps whose release has fallen due, and
     * answers what the request came to. A consumer among the live releases leaves them and opens again from that keyframe, as a join's opening does, its
     * start taken in the pacer's turn and any wait for a keyframe ended, since the opening begins at one, and the keyframe becomes the one it was last
     * answered from: it is answered once for each keyframe. A consumer in an opening of its own, a join's or an answer's, is passed by, since its opening
     * sends it that stretch already, and so is one whose latest keyframe is the one it was last answered from, since a burst that did not take is never sent
     * again, and one that has left its half, or a request where the buffer keeps no keyframe released, opens nothing. The reason passed by is the first these
     * checks find, in the order the keyframe, the keyframe last answered from and the consumer's place. A join's opening counts for nothing, which is why a viewer's
     * first request after its join is answered.
     */
    answer(join, keyframe) {
        if (keyframe === undefined) {
            return 'no keyframe kept';
        }
        if (this.answered.get(join) === keyframe.order) {
            return 'answered from this keyframe already';
        }
        // The live releases hold neither a consumer in an opening nor one that has left its half, and the half's openings tell the one from the other.
        if (!this.leaveLive(join)) {
            return this.openings.some(opening => opening.join === join)
                ? 'in an opening'
                : 'stopped';
        }
        this.answered.set(join, keyframe.order);
        this.awaitingKeyframe.delete(join);
        this.openOn(join, keyframe, true);
        return 'answered';
    }
    /* Hands each consumer in an opening, in a turn of the pacer's after that turn's releases, the pictures the pacer has released from the keyframe its
     * opening runs from, in the order the buffer's walk reads them and on the opening's own timestamps, each once the live edge has reached it, and joins it
     * to the live releases in the turn it has been handed every one: it is handed no picture twice and misses none, and every live picture after it
     * stands above every timestamp its opening was handed. A packet consumer is handed whole frames while they fit its room, which is why no packet of a frame that can
     * fit is refused and the turn after yields to the event loop, whose completions free its room. A frame consumer is handed each picture the edge has
     * reached. A frame of more packets than the packet consumer takes with nothing in flight never fits its room, and it is sent at once as a live release
     * sends it, each packet the consumer refuses dropped and counted, and the opening goes on to the next picture. Where the buffer has let the opening's
     * keyframe go, at a run's end, as it moved past it to a later keyframe whose release has fallen due or at a ceiling's drop, the opening reads its cases
     * again, whatever it has been handed: it carries on from the latest keyframe the buffer keeps whose release has fallen due, its timestamps starting
     * afresh, and otherwise waits, sent nothing, and opens from the next keyframe in the turn that releases it. No consumer joins the live releases before
     * it has been handed every released picture from a keyframe on. Each turn reads the consumers still in an opening, and every send goes through the
     * catch a release's does: none is sent anything once it has left and nothing is thrown out of the turn.
     */
    open(now) {
        for (const opening of [...this.openings]) {
            if (this.demand.pacer.stopped) {
                return;
            }
            if (this.openings.includes(opening) && this.catchUp(opening, now)) {
                leaveArray(this.openings, opening);
                this.joinLive(opening.join);
            }
        }
    }
    // Places a frame on the demand's open run. A sound timed before the run's origin is not placed, and is dropped and counted.
    place(time) {
        const timestamp = this.run.place(this.medium, time);
        if (timestamp === undefined) {
            this.drops++;
        }
        return timestamp;
    }
    /* Reads a placed picture against the consumers of the live releases waiting for a keyframe, and answers those that wait past it, or nothing while none
     * does: a keyframe ends every wait, before its packets and its frame go out, whatever packets a session's room then refuses of it, a loss that session's
     * own keyframe request recovers, and the half's first picture of a run that is no keyframe has every consumer of the live releases wait. A restart's
     * pictures before its keyframe reach none of them. The run's opening is read after the picture's own placing: it says whether this picture is the
     * run's first.
     */
    stillWaiting(keyframe) {
        const { awaitingKeyframe } = this;
        if (keyframe) {
            awaitingKeyframe.clear();
            return undefined;
        }
        if (this.run.opened) {
            for (const join of this.consumers) {
                awaitingKeyframe.add(join);
            }
            for (const join of this.frameConsumers) {
                awaitingKeyframe.add(join);
            }
        }
        return (awaitingKeyframe.size > 0)
            ? awaitingKeyframe
            : undefined;
    }
    /* Sends a placed frame to the consumers of the live releases that take it, its packets to every packet consumer and then the frame whole to every frame
     * consumer, each told whether the frame is its medium's first of the run. A consumer the waiting consumers given hold takes no picture, and is neither
     * sent the frame nor counted as dropping it; they are given only while one waits, and neither walk tests a consumer while none does.
     */
    send(frame, timestamp, opensRun, now, waiting) {
        if (this.consumers.length > 0) {
            this.sendPackets(frame, timestamp, opensRun, now, waiting);
        }
        if (this.frameConsumers.length > 0) {
            this.handOver(frame, timestamp, opensRun, waiting);
        }
    }
    /* Cuts a placed frame into packets while a packet consumer takes it, each packet handed to every packet consumer that takes it in turn before the next is
     * made. A picture every packet consumer waits past is not cut. A sound longer than the cutter's payload is dropped and counted at the cut, and it
     * reaches no session at home and still reaches every frame consumer. Every send runs in the pacer's turn: each goes through one catch, which takes a
     * consumer that throws off. The walk reads the array's length at each step, which is why the consumers after it are still sent the packet.
     */
    sendPackets(frame, timestamp, opensRun, now, waiting) {
        const { consumers, cutter } = this;
        if ((cutter === undefined) || !takenBy(consumers, waiting)) {
            return;
        }
        if (!cutter.cut(frame.data, timestamp, opensRun)) {
            this.drops++;
            return;
        }
        for (let packet = cutter.next(); packet !== undefined; packet = cutter.next()) {
            const octets = packet.length - RTP_HEADER_LENGTH;
            for (let index = 0; index < consumers.length; index++) {
                if (waiting?.has(consumers[index])) {
                    continue;
                }
                if (!this.sendTo(consumers[index], packet, octets, now)) {
                    index--;
                }
            }
        }
    }
    /* Hands a placed frame to every frame consumer that takes it in the order they joined, passing its fields as arguments, which means no object is made for the
     * frame. Passes over each consumer the waiting consumers given hold. A consumer's hand-over runs in the pacer's turn: it goes through one catch,
     * which takes a consumer that throws off. The walk reads the array's length at each step, which is why the consumers after it still take the frame.
     */
    handOver(frame, timestamp, opensRun, waiting) {
        for (let index = 0; index < this.frameConsumers.length; index++) {
            if (waiting?.has(this.frameConsumers[index])) {
                continue;
            }
            if (!this.handTo(this.frameConsumers[index], frame, timestamp, opensRun)) {
                index--;
            }
        }
    }
    /* Sends one packet to one packet consumer, counting it sent or refused, and answers whether the consumer is still joined. The send runs in the pacer's
     * turn: a throw is caught here and nothing is thrown out of the pacer's timer.
     */
    sendTo(joined, packet, octets, now) {
        let sent;
        try {
            sent = joined.consumer.send(packet, octets, now);
        }
        catch (error) {
            this.takeOff(joined, error);
            return false;
        }
        if (sent) {
            this.packets++;
            this.bytes += packet.length;
        }
        else {
            this.drops++;
        }
        return true;
    }
    // Hands one frame to one frame consumer, and answers whether the consumer is still joined, a throw caught as a send's is.
    handTo(joined, frame, timestamp, opensRun) {
        try {
            joined.consumer.take(frame, timestamp, opensRun);
        }
        catch (error) {
            this.takeOff(joined, error);
            return false;
        }
        return true;
    }
    // A consumer whose send or hand-over threw is taken off wherever it stands: it is sent nothing more, reported once, and its holder's hold is lost
    // through the holder's route.
    takeOff(join, error) {
        const unit = (join.kind === 'packets')
            ? 'packet'
            : 'frame';
        const failure = `A ${unit} consumer of the ${PARTS[this.medium]} of ${this.demand.tierName} failed to take a ${unit}, and it ends`;
        this.remove(join);
        this.demand.reporter.failure('library-failure', failure, error, this.demand.fields);
        join.holder.tierFailed();
    }
    // A consumer joins the live releases, in the array of its kind.
    joinLive(join) {
        if (join.kind === 'packets') {
            this.consumers.push(join);
        }
        else {
            this.frameConsumers.push(join);
        }
    }
    // A consumer leaves the live releases, and the answer is whether it stood among them: one in an opening or one that has left is left as it stands.
    leaveLive(join) {
        const live = (join.kind === 'packets')
            ? this.consumers
            : this.frameConsumers;
        const index = live.indexOf(join);
        if (index === -1) {
            return false;
        }
        live.splice(index, 1);
        return true;
    }
    // A consumer opens behind the live releases from a keyframe, a join's opening or an answer's, with no start until its first turn.
    openOn(join, keyframe, answer) {
        this.openings.push({
            answer,
            handed: Number.NEGATIVE_INFINITY,
            join,
            keyframe,
            roomHeld: false,
        });
    }
    /* Hands one opening the pictures the pacer has released from its keyframe on, up to the first picture the pacer still holds, and answers whether it is
     * level, handed every such picture. The opening takes its start here, in the turn, after the turn's releases have placed its keyframe: in its first turn
     * that finds its keyframe kept, and afresh at each newer keyframe it takes, which is why its timestamps stand past every picture placed whatever keyframe it runs
     * from. It takes its speed with its start, from its stretch's rate, before any picture of that start is stamped, and every picture of that start is
     * stamped at that speed, while the demand reads the same rate against its tier's peak. Each picture stands at the opening's timestamp for it, read by
     * its presentation time, and the handing stops at the first picture whose timestamp the live edge has not reached, the opening waiting for the release
     * that moves the edge, or at the first frame its session has no room for, the opening keeping whether its room stopped it. An opening whose keyframe the
     * buffer let go carries on from the latest keyframe the buffer keeps whose release has fallen due, which an answer's opening takes as the keyframe its
     * consumer was last answered from, since that is the stretch it is sent, and a join's takes as no answer, and with none keeps the keyframe it lost. The
     * buffer answers that it does not keep it and the pacer runs no turn a millisecond on for it, and the opening waits with nothing handed for the next keyframe the
     * pacer releases.
     */
    catchUp(opening, now) {
        const { buffer, demand: { pacer }, run } = this;
        opening.roomHeld = false;
        if (!buffer.keeps(opening.keyframe)) {
            const keyframe = buffer.keyframeBefore(pacer.waitingFrom('video', now));
            if (keyframe === undefined) {
                return false;
            }
            opening.keyframe = keyframe;
            opening.start = undefined;
            if (opening.answer) {
                this.answered.set(opening.join, keyframe.order);
            }
        }
        const until = pacer.waitingFrom('video', now);
        if (opening.start === undefined) {
            const rate = this.stretchRate(opening.keyframe, until);
            opening.start = run.openingStart();
            opening.speed = openingSpeed(rate);
            this.demand.readStretch(rate);
        }
        const { start } = opening;
        const speed = opening.speed;
        const keyframeTime = opening.keyframe.presentation;
        for (const sample of buffer.walk(opening.keyframe).pictures) {
            if (sample.order <= opening.handed) {
                continue;
            }
            if (sample.order >= until) {
                return true;
            }
            const { presentation } = sample;
            const timestamp = run.openingTimestamp(start, presentation - keyframeTime, speed);
            if (!run.reached(timestamp)) {
                return false;
            }
            if (!this.hand(opening.join, frameOf(sample, presentation), timestamp, now)) {
                opening.roomHeld = true;
                return false;
            }
            opening.handed = sample.order;
        }
        return true;
    }
    /* The rate of an opening's stretch in kilobits a second, read in one pass of its own in the turn the opening takes its start, since the stamping walk
     * returns at the keyframe in that turn, its timestamp not yet reached: the octets of every picture from the keyframe up to the first the pacer still
     * holds, over the stretch's length in decode time, in the pictures' own track's timescale. The length runs from the keyframe's decode time to the decode
     * time of the first picture after the stretch, the one the pacer holds, where the buffer keeps it, and otherwise to the last picture's decode time plus
     * its own duration, nothing added where it carries none. N pictures in the order the stream delivered them span N decode intervals, whatever order they
     * are presented in: read to the last picture's own time every picture's octets would stand against one interval too few, and a stream at its limit
     * would read as above it.
     */
    stretchRate(keyframe, until) {
        let octets = 0;
        let last = keyframe;
        let after;
        for (const sample of this.buffer.walk(keyframe).pictures) {
            if (sample.order >= until) {
                after = sample;
                break;
            }
            octets += sample.data.length;
            last = sample;
        }
        const length = (after === undefined)
            ? Number(last.decodeTime - keyframe.decodeTime) + (last.duration ?? 0)
            : Number(after.decodeTime - keyframe.decodeTime);
        const seconds = Math.max(length / keyframe.track.timescale, SHORTEST_STRETCH);
        // Eight bits an octet and a thousand bits a kilobit.
        return octets * 8 / 1000 / seconds;
    }
    /* Hands one picture of an opening to its consumer at the opening's timestamp for it, with the run-opening flag unset, since that flag marks a live
     * release alone, and answers whether it was handed: a packet consumer takes a frame only whole within its room, but for a frame of more packets than its
     * capacity, which would never fit and is sent at once as a live release sends it, each packet it refuses counted among the half's drops, and a consumer
     * that throws is taken off.
     */
    hand(join, frame, timestamp, now) {
        if (join.kind === 'frames') {
            return this.handTo(join, frame, timestamp, false);
        }
        const cutter = this.cutter;
        const { capacity, free } = join.consumer;
        const count = cutter.count(frame.data);
        if ((count > free) && (count <= capacity)) {
            return false;
        }
        if (!cutter.cut(frame.data, timestamp, false)) {
            this.drops++;
            return true;
        }
        for (let packet = cutter.next(); packet !== undefined; packet = cutter.next()) {
            if (!this.sendTo(join, packet, packet.length - RTP_HEADER_LENGTH, now)) {
                return false;
            }
        }
        return true;
    }
    /* Reads whether a decoder can read a well-formed video keyframe, its units with the parameter sets its track carries beside it, by the rule the keyframe
     * lookup reads, and raises one stream-fault problem in the demand's life, before the keyframe's packets, for one it cannot. The keyframe is sent as it
     * stands either way, and the read allocates nothing.
     */
    checkParameterSets(data, parameterSets) {
        if (decodable(data, parameterSets)) {
            return;
        }
        this.warnedParameterSets = true;
        this.demand.reporter.problem({
            ...this.demand.fields,
            kind: 'stream-fault',
            level: 'warning',
            sentence: `The stream of ${this.demand.tierName} carries a keyframe without its video, sequence and picture parameter sets, in its sample or its `
                + 'initialization segment, which a viewer needs to decode it, and the keyframe is sent as it stands.',
        });
    }
}
/* One demand of one video tier, from its first join to its last, and the stream the plugin writes the tier's fMP4 to for it. The tier holds one demand at a
 * time, and each demand hands out a stream of its own. A stream an ended demand handed out never reaches a later demand's consumers. The demand reads
 * its stream with a reader of its own, which it calls only from the plugin's own calls of the stream, and those calls only fill the tier's buffer, each
 * initialization segment's tracks, each sample its format check lets through with the moment it arrived, and each fragment's end, and tell the buffer
 * and its pacer of a mark. The demand's pacer hears the buffer through a place of its own, from the demand's making until it leaves its tier, and releases
 * each sample but a recording's lead-up in a turn of its own to the half of its medium, its picture or its sound, each half timing its samples on the
 * demand's one run of the sensor's clock and sending them to the consumers joined for its medium, the sound only while the camera's Microphone is
 * unmuted. The run ends where the pacer releases past a run's end: a mark, which the demand tells the pacer of as the plugin makes it and the buffer reads
 * at the stream's next sample, or an initialization segment or a jump the buffer reads, which means one restart ends the run once in every order its
 * samples arrive in. From its failure on the demand ignores what the plugin writes: it feeds the buffer nothing more and its pacer releases nothing, and
 * the buffer empties as the demand leaves its tier.
 *
 * A demand raised for an on-demand recording, whose reason is `'recording'`, tells that recording's lead-up from its live video at each sample it hands
 * its buffer, until its first video that is no lead-up latches it live, and marks each sample of the lead-up as it hands it over. The recorder reads the
 * lead-up, and every viewer reads the stream behind a gate that passes it over: the pacer keeps none of it, which means it is never sent and the run
 * opens at the live video, and the buffer's keyframe lookup answers none where its latest keyframe is lead-up, which means no opening, keyframe answer
 * or snapshot reads it. A demand of any other reason is live from its making and classifies nothing.
 *
 * The demand reads every picture its stream hands over, whoever holds it, which is why it holds the stream to its silence bounds with one clock of its own:
 * a started stream's first picture is due within the first-sample bound of the start's settling, one written inside the start counting, and each later
 * one within the long-gap time of the one before, or within the recovering gap time of a reconnect's statement. Sound moves no clock on. A stream that
 * misses its bound fails as a failed stream does, every hold's route called, and its tier's silence is told once, by one stream-failed problem, until the
 * tier hands over a picture again. The clock stops at the demand's failure and as it leaves its tier, runs on no demand failed or ended, and keeps no
 * process alive.
 */
export class TierDemand {
    // Resolves once the demand settles: its start resolved or was refused, or the demand failed or ended first. Each hold's answer is read from the demand's
    // state then.
    settled;
    // Resolves once the demand leaves its tier, at its end or at its refused start, which is how a holder that met it failed can wait for the tier to be free of it.
    left;
    // The demand's picture and its sound, which the pacer releases each sample of its medium to.
    halves;
    // The demand's pacer, whose release entry a caller with no timer may call itself.
    pacer;
    // The tier's settled entry, the one object every demand of the tier carries.
    tier;
    // Why the demand was raised, which its stream carries: 'view' for a demand a view's join raised, and the reason the keeper states for one its hold
    // raised. A later join leaves it as it stands.
    reason;
    // The camera's reporter, the table's, which the demand and its halves report through, and what each of their problems concerns: the tier's sensor and
    // the tier.
    reporter;
    fields;
    state = 'starting';
    // The demand's one run of times, each half's.
    run;
    // The table's model of the demand's tier, its context and its buffer.
    videoTier;
    holds = [];
    reader;
    // The joins that add no consumer, the library's own hold of the tier, which the stream's statistics count beside the halves' consumers.
    holdJoins = 0;
    // The largest packet the demand cuts, decided at a packet join that finds no packet consumer joined, from the listening family of that join's connection,
    // which each packet consumer's pooled buffers are sized for.
    packetSize = 0;
    resolveSettled;
    resolveLeft;
    settling = true;
    failed = false;
    // The start's own abort controller, held from the start's call until its settling, which marks the start pending: only an end in that span aborts it.
    pendingStart;
    // What the plugin registered on the stream, released once in end or refuse, where the demand becomes ended.
    scope;
    // Whether the start's own bound withdrew the demand, which a hold's answer reads as a cut.
    withdrawnAtBound = false;
    // Whether the demand has told of a stream past twice its tier's peak, once in its life.
    toldPastPeak = false;
    // Whether the demand has told of a shared sound tier's stream with no Opus track, once in its life.
    toldNoSound = false;
    // The silence clock and what it counts, none before the start settles or the first picture, and none once the demand has failed or left its tier.
    silence;
    /* What the lead-up rule reads, the demand's alone: the wall clock as its start was called, the steady clock's moment it handed its buffer its first
     * sample, and whether it is live, which a demand of any reason but 'recording' is from its making and a recording's demand becomes at its first video
     * that is no lead-up. A discontinuity, an initialization segment and a jump leave each as it stands.
     */
    startMoment = 0;
    firstArrival;
    live;
    constructor(tier, reason) {
        const { context: { reporter, sensorUUID }, tierId } = tier;
        this.videoTier = tier;
        this.tier = tier.entry;
        this.reason = reason;
        this.live = reason !== 'recording';
        this.reporter = reporter;
        this.fields = { sensorUUID, tierId };
        this.scope = new HandleScope(END_FAILURE, reporter, this.fields);
        this.run = new ClockRun(tier.context.clock);
        // The sound half alone reads the camera's Microphone, through the context every tier of the table shares, and a mute reaches a running demand at its
        // next sound and the demand keeps no copy of it.
        this.halves = {
            video: new DemandHalf(this, 'video', this.run, tier.buffer),
            audio: new DemandHalf(this, 'audio', this.run, tier.buffer, tier.context),
        };
        this.pacer = new TierPacer(tier.buffer, {
            behind: () => this.halves.video.behind || this.halves.audio.behind,
            consumed: () => (this.halves.video.joined + this.halves.audio.joined) > 0,
            endRun: () => this.run.end(),
            failed: () => this.failHolds(undefined),
            open: (now) => {
                this.halves.video.open(now);
                this.halves.audio.open(now);
            },
            release: (sample, now) => this.halves[sample.track.medium].release(sample, now),
        });
        // A tier whose sound is ignored has its reader read no sound: its buffer, its pacer and its halves meet a stream without sound, and no fault of
        // that track's can fail the tier.
        this.reader = new Mp4StreamReader({
            fail: (reason) => {
                this.failWith('refused', 'HAP-NodeJS refused', reason);
            },
            fragmentEnd: () => {
                this.endFragment();
            },
            sample: (sample) => {
                this.take(sample);
            },
            tracks: (tracks) => {
                this.readTracks(tracks);
            },
        }, { sound: tier.sound !== 'ignored' });
        this.settled = new Promise((resolve) => {
            this.resolveSettled = resolve;
        });
        this.left = new Promise((resolve) => {
            this.resolveLeft = resolve;
        });
    }
    /**
     * The demand's tier as its sentences name it.
     */
    get tierName() {
        const { context: { sensorUUID }, tierId } = this.videoTier;
        return `the video tier ${tierId} of the video sensor "${sensorUUID}"`;
    }
    /**
     * Whether the demand's start is still pending, with no failure or end ahead of it.
     */
    get waiting() {
        return this.settling;
    }
    /**
     * Whether the demand has started and its stream has not failed, which a hold's answer reads.
     */
    get serving() {
        return (this.state === 'started') && !this.failed;
    }
    /**
     * How the demand's start ended for a hold that waited on it, read once the demand has settled: `started` where the demand serves, `cut` where its start's
     * own bound withdrew it, still pending `DELEGATE_CALL_TIMEOUT` after its call, and `refused` otherwise.
     */
    get startAnswer() {
        if (this.serving) {
            return 'started';
        }
        return this.withdrawnAtBound
            ? 'cut'
            : 'refused';
    }
    /* Calls the delegate's tierDemandStarted with the demand as its stream and the signal of the start's own controller, once the joins that raised the
     * demand are in place. Every field a write reads is set before the call, the raiser's route and its consumers among them, and so is the start's moment,
     * the wall clock a recording's lead-up is read against: a stream the plugin writes inside the call reaches the raiser timed and counted once the pacer
     * releases it, which it never does for a recording's lead-up, and a stream failed inside it loses the raiser's hold. The start is pending from the call until its
     * settling. The signal is aborted only by an end in that span, and a rejection that follows the abort is not reported. The start's one bound is counted
     * from this call, whoever waits on the demand, and no join restarts it.
     */
    start() {
        const { context: { delegate } } = this.videoTier;
        const pendingStart = new AbortController();
        this.pendingStart = pendingStart;
        this.startMoment = Date.now();
        const pending = (async () => delegate.tierDemandStarted(this, pendingStart.signal))();
        this.reporter.rejection('plugin-failure', pending, 'MultiTierStreamingDelegate failed to start a tier demand', pendingStart.signal, this.fields);
        void pending.then(value => this.resolve(value), () => this.refuse());
        void this.withdrawAtBound(pending);
    }
    // Reads the stream's next bytes into the tier's buffer, each sample they complete in the stream's order, until the demand fails or ends.
    write(chunk) {
        if (!this.feeds) {
            return;
        }
        this.reader.write(chunk);
    }
    /* A mark is told to the buffer, which reads it at the stream's next sample, of whichever track, and to the pacer, whose run it ends at once: the
     * samples of a fragment the mark cuts leave in the pacer's next turn and wait on no later write. The reader holds no sample back at a mark, since
     * nothing its consumer calls throws. The next sample the buffer takes is the restart's own.
     */
    discontinuity() {
        if (!this.feeds) {
            return;
        }
        this.reader.discontinuity();
        this.videoTier.buffer.mark();
        this.pacer.ending();
    }
    statistics() {
        const { audio, video } = this.halves;
        return {
            packets: video.packets + audio.packets,
            bytes: video.bytes + audio.bytes,
            drops: video.drops + audio.drops,
            consumers: video.joined + audio.joined + this.holdJoins,
        };
    }
    use(value) {
        return this.scope.use(value);
    }
    defer(release) {
        this.scope.defer(release);
    }
    // The plugin's failure of the stream, from which on the demand releases nothing, its pacer letting go what waits unsent, and ignores every chunk the
    // plugin writes, as it does once it has ended.
    fail(reason) {
        this.failWith('plugin', 'The plugin failed', reason);
    }
    // A join's hold keeps the demand, and takes one whose joins all released while its start was pending back to starting.
    addHold(hold) {
        this.holds.push(hold);
        if (this.state === 'ending') {
            this.state = 'starting';
        }
    }
    // The demand ends as its last join releases: at once once started, when its start settles while it is pending, and never after a refused start.
    releaseHold(hold) {
        const index = this.holds.indexOf(hold);
        if (index === -1) {
            return;
        }
        this.holds.splice(index, 1);
        if (this.holds.length > 0) {
            return;
        }
        if (this.state === 'starting') {
            this.state = 'ending';
        }
        else if (this.state === 'started') {
            this.end();
        }
    }
    // Whether a hold other than the one given keeps the demand.
    heldBeside(hold) {
        return this.holds.some(other => other !== hold);
    }
    /* Decides the packet size for a packet join, from the listening family of its connection's HAP server, when it finds no packet consumer joined, and makes
     * the cutter of each half at that size. A cut runs only while a packet consumer is joined: no cutter is made while a frame is being cut, and a server
     * listening anew is read again at the next first packet join. A packet join that finds one joined takes the size decided already.
     */
    cutFor(connection) {
        const { audio, video } = this.halves;
        if (video.packetConsumers + audio.packetConsumers === 0) {
            this.packetSize = connection.server.address().family === 'IPv4'
                ? IPV4_PACKET_SIZE
                : IPV6_PACKET_SIZE;
            video.makeCutter(this.packetSize);
            audio.makeCutter(this.packetSize);
        }
        return this.packetSize;
    }
    /* A join adds its consumer to the half of its medium, and a hold alone is counted among the demand's joins. A consumer joining a demand that has none
     * joined first has the pacer let go what fell due before it. The samples released are those whose due moment has passed, and the join then reads the
     * tier's buffer. Where the buffer keeps a keyframe whose release has fallen due, a consumer of the picture joins behind the live releases and opens from
     * the latest such keyframe, its timestamps taken in the pacer's turn, and its opening starts at a keyframe already; a consumer of the sound joins the live
     * releases at once. Where it keeps a keyframe and none whose release has fallen due, the consumer joins the live releases, that keyframe leaving within
     * the pacer's hold, and where it keeps none, the consumer joins the live releases. A consumer of the picture that joins them is sent no picture before
     * the next keyframe the pacer releases, as every consumer of the live pictures is after each run's opening, its sound flowing meanwhile. A join runs no
     * plugin code: the table calls the delegate's tierDemandStarted only for a demand a join raised, once its joins are in place. The pacer's timer then runs
     * for the consumer, in an opening or live.
     */
    join(join) {
        if (join.kind === 'hold') {
            this.holdJoins++;
            return;
        }
        this.pacer.letGoDue();
        this.halves[join.medium].add(join, this.opensFrom(join));
        this.pacer.follow();
    }
    // A consumer's leave cancels the pacer's timer where it leaves the demand none, and no release follows a hold's release.
    leave(join) {
        if (join.kind === 'hold') {
            this.holdJoins--;
        }
        else {
            this.halves[join.medium].remove(join);
            this.pacer.follow();
        }
    }
    /* Answers a viewer's keyframe request for the one consumer of the picture it came through, read at the request, and answers what it came to. Where the
     * buffer keeps a keyframe whose release has fallen due, whatever later keyframe it keeps, the consumer opens again from the latest such keyframe, as a
     * join opens from it, and the pacer follows: its turn a millisecond on takes the opening's start. A demand whose pacer has stopped opens nothing,
     * since nothing more is released. A request the demand does not open does nothing, and the viewer's picture comes back at the stream's next keyframe.
     */
    answerKeyframeRequest(join) {
        if (this.pacer.stopped) {
            return 'stopped';
        }
        const answer = this.halves.video.answer(join, this.releasedKeyframe());
        if (answer === 'answered') {
            this.pacer.follow();
        }
        return answer;
    }
    /* Reads the rate of an opening's stretch, in kilobits a second, against twice its tier's settled peak, and tells of the first stretch past it once in
     * the demand's life, naming the stretch's rate and the peak: a stream-fault problem where the camera was given strict, and a debug event otherwise.
     * Twice the peak, since a short stretch of a stream within its peak reads above it from its keyframe alone.
     */
    readStretch(rate) {
        const { peakBitrate } = this.tier;
        if (this.toldPastPeak || (rate <= 2 * peakBitrate)) {
            return;
        }
        this.toldPastPeak = true;
        const sentence = `The stream of ${this.tierName} runs at ${Math.round(rate)} kbps over the stretch a view opens on, read over a second at least, past `
            + `twice the peak of ${Math.round(peakBitrate)} kbps its tier advertises.`;
        if (this.videoTier.context.strict) {
            this.reporter.problem({
                ...this.fields,
                kind: 'stream-fault',
                level: 'warning',
                sentence,
            });
        }
        else {
            this.reporter.debug(TIER_DEBUG, 'stretch-past-peak', () => ({
                ...this.fields,
                peakBitrate,
                rate,
                sentence,
            }));
        }
    }
    /**
     * Ends the demand at once, whatever still holds it, as the camera that raised it is torn down: every cleanup a start registered is called in that turn,
     * after the teardown's parts have told each view's end, and before a camera built over the same services starts the tier again. A demand ended already
     * changes nothing.
     */
    close() {
        if (this.state !== 'ended') {
            this.end();
        }
    }
    /* A demand still pending is withdrawn, and the delegate is told through its start's signal, since the library stops waiting for its start: the start's
     * own bound withdraws its demand, a reset or a destroy each demand its sessions left, and the camera going out of service every pending demand of its
     * tables. Each withdrawal tells of itself once, in a sentence the caller's outcome closes: the start's bound raises a plugin-failure problem naming the
     * plugin, and a reset, a destroy and the camera going out of service, each the library withdrawing for its own reasons while the plugin did nothing
     * wrong, write a debug event on the tier's channel and raise no problem.
     */
    withdraw(outcome, warn = true) {
        if (!this.withdrawable) {
            return;
        }
        if (warn) {
            this.reporter.problem({
                ...this.fields,
                kind: 'plugin-failure',
                level: 'warning',
                sentence: `MultiTierStreamingDelegate did not settle tierDemandStarted for ${this.tierName} ${outcome}.`,
            });
        }
        else {
            this.reporter.debug(TIER_DEBUG, 'start-withdrawn', () => ({
                ...this.fields,
                outcome,
                sentence: `HAP-NodeJS withdrew the pending start of ${this.tierName} ${outcome}.`,
            }));
        }
        this.end();
    }
    // Holds a running stream through its source's reconnect: a gap clock moves to the recovering gap time from the call, once, until the next picture makes
    // it again at the long-gap time. A demand with no picture yet keeps its first-sample bound, and one failed or ended runs no clock.
    sourceRecovering() {
        if (this.silence?.clock === 'gap') {
            this.arm('recovering');
        }
    }
    /* The keyframe a consumer of the picture opens behind the live releases from: the latest the tier's buffer keeps whose release has fallen due, read by
     * the picture the pacer would leave waiting. A join into a demand whose pacer has stopped, at its failure, opens nothing, since nothing more is released,
     * and every consumer of the sound opens nothing and joins the live releases at once. A viewer's sound plays live while its picture opens.
     */
    opensFrom(join) {
        if (this.pacer.stopped || (join.medium === 'audio')) {
            return undefined;
        }
        return this.releasedKeyframe();
    }
    // The latest keyframe the tier's buffer keeps whose release has fallen due, read by the picture the pacer would leave waiting, which a join opens from and
    // an answer opens from.
    releasedKeyframe() {
        return this.videoTier.buffer.keyframeBefore(this.pacer.waitingFrom('video', performance.now()));
    }
    // Whether the demand still reads its stream into its tier's buffer: from its failure or its end on, it reads nothing more.
    get feeds() {
        return (this.state !== 'ended') && !this.failed;
    }
    // Whether a withdrawal acts on the demand: its start still pending and the demand not ended.
    get withdrawable() {
        return (this.state === 'starting') || (this.state === 'ending');
    }
    /* The start's one bound, counted from its call whoever waits on the demand: a start still pending at the bound is withdrawn with the demand's one
     * plugin-failure problem, its signal aborted and every join waiting on it refused, and the demand marks that its bound withdrew it, which means each holder
     * answers as at a cut of its own wait. The wait is over as the start settles, by its value or its rejection, and a join that takes an ending demand back
     * to starting leaves it running, the call being the same one. A start whose last holder left, or whose stream failed, is bound as any other. A bound
     * that passes over a demand a reset, a destroy or the camera going out of service withdrew first marks and withdraws nothing.
     */
    async withdrawAtBound(pending) {
        const { cutAtBound } = await settleWithinBound(pending);
        if (cutAtBound && this.withdrawable) {
            this.withdrawnAtBound = true;
            this.withdraw(BOUND_OUTCOME);
        }
    }
    /* A stream whose initialization segment holds no video track is refused through the reader, and one with no Opus track, or one whose reader reads no
     * sound, is a tier without sound. The sound tier of a sensor whose sound is shared tells of a stream with no Opus track as one stream-fault problem in
     * its demand's life, since every view of the sensor takes its sound from that stream. The tracks of a stream taken go to the tier's buffer.
     */
    readTracks(tracks) {
        if (tracks.video === undefined) {
            this.reader.fail(NO_VIDEO_TRACK);
            return;
        }
        if ((tracks.audio === undefined) && (this.videoTier.sound === 'shared') && !this.toldNoSound) {
            this.toldNoSound = true;
            this.reporter.problem({
                ...this.fields,
                kind: 'stream-fault',
                level: 'warning',
                sentence: `The stream of ${this.tierName} carries no Opus track, though every view of its sensor takes its sound from that stream: `
                    + 'no view of its sensor and no recording of the tier has sound.',
            });
        }
        if (this.feeds) {
            this.videoTier.buffer.describe(tracks);
        }
    }
    // Hands a sample its format check lets through to the tier's buffer, with the moment of the steady clock it arrived, any wall clock its stream states
    // for it and, on a recording's demand not yet live, whether it is lead-up, read from that same moment, which tells every place in the buffer of it, the
    // pacer's among them: no packet of it is sent before the buffer has it. A keyframe picture starts the tier's ask wait over first, ahead of every place
    // that reads it, whoever holds the tier. A picture then moves the silence clock on, lead-up among them, unless the take itself ended or failed the demand:
    // a place reading the sample can run a plugin's code, as a recording's place does where a trim ends its recording and a plugin's recording-ended listener
    // states the source away, and a demand failed or ended counts no silence.
    take(sample) {
        if (!this.feeds) {
            return;
        }
        const { medium } = sample.track;
        if (!this.halves[medium].admits(sample)) {
            return;
        }
        const arrival = performance.now();
        if (sample.sync && (medium === 'video')) {
            this.videoTier.asks.startOver();
        }
        this.videoTier.buffer.take(sample, arrival, !this.live && this.leadUp(sample, arrival));
        if ((medium === 'video') && this.feeds) {
            this.pictured();
        }
    }
    /* Whether a sample of a recording's demand not yet live is that recording's lead-up, read once as the demand hands it over: a sample its stream states
     * as taken before the start's moment, or a sound that states no time, arriving within the lead-up window of the first sample the demand handed its
     * buffer. A picture that states no time is never lead-up, and the first video that is no lead-up latches the demand live, which means a demand's
     * lead-up video comes ahead of all its live video, a sound that states no time is lead-up inside the window up to that latch whether or not lead-up
     * video came before it, and no sample after the latch is read.
     */
    leadUp(sample, arrival) {
        this.firstArrival ??= arrival;
        const { track: { medium }, wallClock } = sample;
        const before = (wallClock === undefined)
            ? medium === 'audio'
            : wallClock < this.startMoment;
        if (before && ((arrival - this.firstArrival) < LEAD_UP_WINDOW)) {
            return true;
        }
        if (medium === 'video') {
            this.live = true;
        }
        return false;
    }
    /* A picture the tier's buffer took, read once every place in the buffer has read it, the keeper's among them: the tier's silence is over, and the
     * silence clock counts the long-gap time from this picture, a running gap clock moved on and any other made again at that time, since a refresh keeps a
     * timer's own duration. The keeper's clocks move on at the same picture ahead of the demand's, which is why at a deadline they share the keeper tells an
     * open recording of the gap before the demand ends.
     */
    pictured() {
        this.videoTier.toldSilence = false;
        if (this.silence?.clock === 'gap') {
            this.silence.timer.refresh();
        }
        else {
            this.arm('gap');
        }
    }
    // Arms the silence clock to count what is given, in place of what it counted.
    arm(clock) {
        clearTimeout(this.silence?.timer);
        this.silence = {
            clock,
            timer: setTimeout(() => this.silenced(clock), SILENCE_CLOCKS[clock].time).unref(),
        };
    }
    // Stops the silence clock, at the demand's failure and as it leaves its tier.
    stopSilence() {
        clearTimeout(this.silence?.timer);
        this.silence = undefined;
    }
    /* A stream that handed over no picture within what its silence clock counted fails as a failed stream does, every hold's route called. The tier's
     * silence is told by the first silence end since its last picture, whichever demand of the tier that end comes to, and a later one raises no problem,
     * which is why a camera that stays down is told of once however many demands the asks for it raise.
     */
    silenced(clock) {
        const { videoTier } = this;
        const told = videoTier.toldSilence;
        const { cause, silence } = SILENCE_CLOCKS[clock];
        this.silence = undefined;
        videoTier.toldSilence = true;
        this.failWith(cause, 'HAP-NodeJS ended', silence, told);
    }
    endFragment() {
        if (this.feeds) {
            this.videoTier.buffer.endFragment();
        }
    }
    /* A failed stream raises one stream-failed problem naming its cause, with the failure's own sentence, and one whose failure its tier has told of
     * already raises none. The sentence says HAP-NodeJS asks for the tier again where the demand holds a hold as it fails, since each holder asks again
     * on the tier's schedule, and ends at the failure's reason where it holds none, a demand whose holders all left while its start was pending.
     */
    failWith(cause, who, reason, told = false) {
        const asked = (this.holds.length > 0)
            ? ', and HAP-NodeJS asks for it again.'
            : '.';
        this.failHolds(told
            ? undefined
            : { cause, sentence: `${who} the stream of ${this.tierName} (${reason})${asked}` });
    }
    /* A failed tier calls the route of every join's holder, one waiting on the tier's start among them, at which the holder loses its hold, and the demand
     * ends as the last of them releases. A hold's answer reads a failed demand as refused, which means a join waiting on it, and one made later, is
     * answered as refused. A failed demand releases nothing and counts no silence: its pacer and its silence clock stop before any route is called. A
     * failure handed none raises no stream-failed problem: a silence its tier has told of already, and a pacer whose place the tier's buffer took off,
     * whose throw the buffer reported as the library's own, each keeper of the tier raising its tier-failed problem as its hold fails.
     */
    failHolds(failure) {
        if (this.failed || this.state === 'ended') {
            return;
        }
        this.failed = true;
        this.stopSilence();
        this.pacer.halt();
        this.settle();
        if (failure !== undefined) {
            this.reporter.problem({
                ...this.fields,
                cause: failure.cause,
                kind: 'stream-failed',
                level: 'warning',
                sentence: failure.sentence,
            });
        }
        for (const hold of [...this.holds]) {
            hold.holder.tierFailed();
        }
    }
    /* The start's settling, its pending mark cleared first. Its answer is read for the settling alone. A value other than undefined, whatever the
     * demand's state, is reported once as the delegate's plugin-failure problem, the value rendered nowhere, since the sentence tells the plugin's author
     * all a rendering would, and nothing is released for it. The demand's state moves before it settles, which is why every hold's answer reads the state its start
     * left: a starting demand starts, an ending one ends, which releases its registrations, and one the library ended while its start was pending is left as
     * it stands. A demand that starts and serves with no picture handed over yet counts the first-sample bound from here, and one whose stream failed while
     * its start was pending counts nothing.
     */
    resolve(value) {
        this.pendingStart = undefined;
        if (value !== undefined) {
            this.reporter.problem({
                ...this.fields,
                kind: 'plugin-failure',
                level: 'error',
                sentence: `MultiTierStreamingDelegate answered tierDemandStarted for ${this.tierName} with a value, which HAP-NodeJS does not read, and nothing is `
                    + 'released for it.',
            });
        }
        if (this.state === 'starting') {
            this.state = 'started';
            if (this.serving && (this.silence === undefined)) {
                this.arm('first');
            }
        }
        else if (this.state === 'ending') {
            this.end();
        }
        this.settle();
    }
    /* A refused start ends its demand as end does, with no abort, since the start has settled: the state moves and the demand settles first, which is why a cleanup
     * reads it ended. What the start registered is released before the demand leaves its tier: a join a cleanup sets off meets the ended demand. A
     * demand the library ended while its start was pending released at that end, and only settles.
     */
    refuse() {
        this.pendingStart = undefined;
        if ((this.state === 'starting') || (this.state === 'ending')) {
            this.state = 'ended';
            this.settle();
            this.scope.release();
            this.leaveTier();
        }
        else {
            this.settle();
        }
    }
    // The first of a start's answer, a failure and an end settles the demand, and any later one finds it settled already.
    settle() {
        this.settling = false;
        this.resolveSettled();
    }
    /* Every path that ends a demand but a refused start passes here. The state moves and the demand settles first, which means a listener on a pending start's signal,
     * which only a withdrawal reaches, and every cleanup read the demand ended, and a write or a fail from them does nothing. The abort comes before the
     * release: a start cut while pending is told before what it registered is released. The release comes while the tier still holds the demand, which means
     * every cleanup is called before any later start of the tier: the release calls each in this one call, and a join a cleanup sets off meets the ended
     * demand, which calls no start. Where that join is the library's own keeper's, the keeper reads its hold as failed, raises its `tier-failed` problem and asks
     * for the tier again on the tier's schedule. The demand then leaves its tier, its pacer stopped and its buffer emptied.
     */
    end() {
        this.state = 'ended';
        this.settle();
        this.pendingStart?.abort();
        this.scope.release();
        this.leaveTier();
    }
    // The demand leaves its tier, its silence clock and its pacer stopped and its place given up before the buffer empties, which settles what a hold waiting
    // on its end reads. A continuation of that wait runs in a later microtask, after every cleanup of the demand's registrations has been called.
    leaveTier() {
        this.stopSilence();
        this.pacer.close();
        this.videoTier.release(this);
        this.resolveLeft();
    }
}
/* One video tier the sensor uses, offered to viewers or not: its encoding, what its stream's sound is for, the demand its consumers raise while it has
 * any, which carries the tier's stream, picture and sound, the tier's buffer for the table's life, which the demand feeds and which empties as the demand
 * leaves, and its one schedule of asks for its stream, for the table's life too. The encoding is the very object the tier set holds, the stream tier
 * object the sensor's services advertise for an offered tier, and none of its fields is copied onto the tier. Whatever reads a tier's resolution, frame
 * rate or bitrate reads its encoding. The tier's settled entry is the very object its tier set holds, which each demand's stream carries.
 */
export class Tier {
    context;
    encoding;
    entry;
    tierId;
    payloadType;
    buffer;
    sound;
    demand;
    // The tier's one schedule of asks for its stream, which every holder that waits on the tier shares: a holder that loses the tier waits on the schedule's
    // one ask, whose round asks for the tier once however many holders wait.
    asks = new TierAskSchedule(this);
    // Whether the tier's silence is told, from the silence end that raised its stream-failed problem to the tier's next picture, whichever demand takes it.
    // It lives as the tier does: a reset, an unpublish and a source stated away or back leave it as it stands, and a removal makes the tiers anew.
    toldSilence = false;
    constructor(context, encoding, entry, payloadType, buffer, sound) {
        this.context = context;
        this.encoding = encoding;
        this.entry = entry;
        this.tierId = encoding.identifier;
        this.payloadType = payloadType;
        this.buffer = buffer;
        this.sound = sound;
    }
    // The tier's demand leaves it, and its buffer empties: nothing of a stream that ended stays for the next.
    release(demand) {
        if (this.demand === demand) {
            this.demand = undefined;
            this.buffer.empty();
        }
    }
}
/**
 * One join's hold on a tier's demand, the handle a join answers: the join raised the demand or kept the one the tier has and added the holder's consumers,
 * a consumer of the picture handed its opening from the tier's buffer where it joined behind, and each sent the packets or handed the frames of its medium
 * the pacer releases from then on, a picture of the live releases from a keyframe after the join and after each run's opening, or none for a hold alone.
 * A viewer's keyframe request comes through the hold its consumer joined with: the demand answers that consumer alone. The hold's release takes
 * those consumers off, in an opening or live, and lets the demand end with its last join.
 */
export class TierHold {
    /**
     * The holder, whose route a failed tier calls.
     */
    holder;
    demand;
    joins;
    released = false;
    constructor(demand, holder, joins) {
        this.demand = demand;
        this.holder = holder;
        this.joins = joins;
        demand.addHold(this);
    }
    /**
     * Whether the demand's start is still pending, which means the hold's answer is still to come.
     */
    get waiting() {
        return this.demand.waiting;
    }
    /**
     * Whether the demand has started and its stream has not failed, read from the demand's state as it stands.
     */
    get started() {
        return this.demand.serving;
    }
    /**
     * Answers how the demand's start ended for this join, once it starts, is refused, fails or ends while the join waits, and at once for a demand that has
     * settled: `started` where the demand serves; `cut` where the start's own bound withdrew it, still pending `DELEGATE_CALL_TIMEOUT` after its call, which means
     * the holder answers as at a cut of its own wait; and `refused` for a refused start, a failed stream and a demand a reset, the camera's removal or the
     * camera going out of service withdrew. A hold no wait answers reads {@link TierHold.started}, the demand serving as it stands.
     * @returns The start's answer, never rejecting.
     */
    async answer() {
        await this.demand.settled;
        return this.demand.startAnswer;
    }
    /**
     * Whether a hold other than this one keeps the demand.
     */
    get shared() {
        return this.demand.heldBeside(this);
    }
    /**
     * Answers once the demand leaves its tier, at its end or at its refused start, after the delegate hears an end the demand sends.
     * @returns A promise settled as the demand leaves its tier, never rejecting.
     */
    async ended() {
        await this.demand.left;
    }
    /**
     * Takes a viewer's keyframe request for the hold's consumer of the picture, which the demand opens again from the tier's buffer by its answer, and does
     * nothing for a hold released already or one with no consumer of the picture.
     * @returns What the request came to, `stopped` for a hold released already or one with no consumer of the picture.
     */
    answerKeyframeRequest() {
        const picture = this.joins.find((join) => (join.kind !== 'hold') && (join.medium === 'video'));
        if (this.released || (picture === undefined)) {
            return 'stopped';
        }
        return this.demand.answerKeyframeRequest(picture);
    }
    /**
     * Releases the hold, taking each of its joins' consumers off the demand first, and does nothing more for a hold released already.
     */
    release() {
        if (this.released) {
            return;
        }
        this.released = true;
        for (const join of this.joins) {
            this.demand.leave(join);
        }
        this.demand.releaseHold(this);
    }
}
/**
 * One video sensor's tier model, which the camera controller builds for each sensor and hands that sensor's stream management: every tier the sensor
 * uses, the tiers it offers to viewers among them, each video tier's buffer and its demand from its first join to its last, the sensor's one RTP clock every tier's
 * picture and sound are timed on, and the delegate's demand calls. A viewer's keyframe request goes to the hold its consumer joined with, whose demand
 * answers it from the tier's buffer. A demand reads each sample its stream is written and keeps it in its tier's buffer, and its pacer releases each but
 * a recording's lead-up in a turn of its own, when the demand times it and cuts it into the packets its joined consumers send. A holder joins a tier in
 * one step, through the join of its consumers' kind, naming the medium each packet or frame consumer takes, and the library's own hold joins with no
 * consumer. Only a join that raises a tier's demand runs plugin code, the delegate's tierDemandStarted, and a join into a running demand runs none.
 */
export class TierTable {
    /**
     * The sensor's tier set, the very object the table was made from, whose stream tiers the sensor's services advertise.
     */
    streamTiers;
    /**
     * The sensor's UUID, in lowercase.
     */
    sensorUUID;
    /**
     * Every video tier the sensor uses by identifier, in the sensor's order, a tier no viewer is offered among them: every reader of a recording, the
     * keepers, a reset and a snapshot read them.
     */
    videoTiers;
    /**
     * The tiers the sensor offers to viewers by identifier, the same tiers {@link TierTable.videoTiers} holds, in the order the sensor's services advertise
     * them: a view at home names its tier among them, and a view from away is offered each of them.
     */
    offeredTiers;
    /**
     * The sensor's audio tier, its one, which raises no demand.
     */
    audioTier;
    /**
     * The sensor's sound tier, the one its tier set names, which a view from away takes its sound from: the sensor's best offered tier where its audio
     * states its source `'tier'`, and the tier whose sound serves every view of the sensor where it states `'shared'`, which can be a tier no viewer is
     * offered.
     */
    soundTier;
    // The one context every tier of the sensor and its audio tier share.
    context;
    /**
     * Makes a sensor's tiers, each on the sensor's one clock with a buffer of its own, the Microphone unmuted. The tiers arrive validated by the camera's
     * streaming options.
     * @param delegate - The camera's delegate, which every tier's demand reports to.
     * @param streamTiers - The sensor's stream tiers, with whether the camera was given strict.
     * @param buffer - Makes a video tier's buffer, given the tier by its sensor in lowercase and its identifier and the camera's reporter, at the composition
     * root that makes the table.
     * @param reporter - The camera's reporter, which every tier, demand and half of the table and each tier's buffer report through.
     */
    constructor(delegate, streamTiers, buffer, reporter) {
        const { audioSource, audioStreamTiers, encodings, sensorUUID, soundTierId, strict, tiers, videoStreamTiers } = streamTiers;
        this.streamTiers = streamTiers;
        this.sensorUUID = sensorUUID.toLowerCase();
        // Every tier of the sensor reads the one clock, and a frame captured at one moment carries that moment on each tier. The clock counts from the steady
        // clock's moment, as every write's moment does.
        const context = {
            delegate,
            reporter,
            sensorUUID: this.sensorUUID,
            clock: new RTPClock(performance.now()),
            strict,
            microphoneMuted: false,
        };
        this.context = context;
        // Each tier set holds an encoding and a settled entry for every tier the sensor uses, as the options boundary builds them, and each tier's sound is
        // read from the set's source and the entry's own sound, the one fact a plugin reads.
        this.videoTiers = new Map(Array.from(encodings, ([tierId, encoding]) => {
            const entry = tiers.get(tierId);
            return [
                tierId,
                new Tier(context, encoding, entry, videoStreamTiers.payloadType, buffer({
                    reporter,
                    sensorUUID: this.sensorUUID,
                    tierId,
                }), tierSound(audioSource, entry)),
            ];
        }));
        // The offered tiers are the same tiers, which a view names and is offered, in the order the services advertise them.
        this.offeredTiers = new Map(videoStreamTiers.tiers.map(({ identifier }) => [
            identifier,
            this.videoTiers.get(identifier),
        ]));
        this.audioTier = {
            advertised: audioStreamTiers.tiers[0],
            context,
            payloadType: audioStreamTiers.payloadType,
            tierId: audioStreamTiers.tiers[0].identifier,
        };
        // The options boundary names the sound tier among the tiers the sensor uses, a tier no viewer is offered among them under a shared source.
        this.soundTier = this.videoTiers.get(soundTierId);
    }
    /**
     * The tier a view of a tier takes its sound from: the sensor's sound tier for a tier whose sound is ignored, and the tier itself otherwise, its own
     * stream's sound serving its views.
     * @param tier - The tier the view takes its picture from.
     * @returns The tier the view takes its sound from.
     */
    soundTierOf(tier) {
        return (tier.sound === 'ignored')
            ? this.soundTier
            : tier;
    }
    /**
     * Joins a tier with a packet consumer for each medium given, in one step: the join raises the tier's demand when it has none, decides the demand's packet
     * size from the listening family of its connection's HAP server when no packet consumer is joined, adds each consumer made for that size, and calls the
     * delegate for a demand it raised only after, which is why a stream the plugin writes inside its tierDemandStarted reaches every consumer as the pacer releases it
     * and a stream failed inside it loses the holder's hold. A join into a running demand calls the delegate for nothing.
     * @param tier - The tier.
     * @param holder - The holder, whose route a throw from a consumer's send calls.
     * @param connection - The connection of the holder's session, whose HAP server's listening family decides the packet size.
     * @param media - The media the holder takes, each sent under the payload type its consumer writes.
     * @param joining - Makes a medium's consumer, given the demand's packet size: one of the picture is handed its opening across the pacer's turns where the
     * tier's buffer keeps a keyframe the pacer has released, and each is sent every packet the demand cuts of its medium from the next frame the pacer
     * releases on once it joins the live releases, the sound's at once, though a consumer of the picture is sent no picture before a keyframe after its join
     * to the live releases and after each run's opening, an opening starting at a keyframe already.
     * @returns The join's hold.
     */
    join(tier, holder, connection, media, joining) {
        return this.joinDemand(tier, holder, 'view', (demand) => {
            const packetSize = demand.cutFor(connection);
            return media.map(medium => ({
                kind: 'packets',
                medium,
                consumer: joining(medium, packetSize),
                holder,
            }));
        });
    }
    /**
     * Joins a tier with a frame consumer of one medium, in one step, as {@link TierTable.join} joins packet consumers: the join raises the tier's demand when
     * it has none, adds the consumer, and calls the delegate for a demand it raised only after, a join into a running demand calling it for nothing. A
     * frame consumer is a view from away's, and opens as a session at home does: a consumer of the picture is handed its opening across the pacer's turns as
     * the live edge reaches each picture, and one of the sound joins the live releases. A consumer of the live pictures is handed no picture before a
     * keyframe after its join and after each run's opening, its sound flowing meanwhile, and an opening starts at a keyframe already.
     * @param tier - The tier.
     * @param medium - The medium the consumer takes.
     * @param holder - The holder, whose route a throw from the consumer's hand-over calls.
     * @param consumer - The consumer, which is handed its opening, if it has one, and then every frame of its medium the pacer releases from the next frame
     * on, a picture from the next keyframe where it joins the live releases with no opening and after each run's opening.
     * @returns The join's hold.
     */
    joinFrames(tier, medium, holder, consumer) {
        return this.joinDemand(tier, holder, 'view', () => [
            {
                kind: 'frames',
                medium,
                consumer,
                holder,
            },
        ]);
    }
    /**
     * Holds a tier with no consumer, in one step, as {@link TierTable.join} joins packet consumers: the join raises the tier's demand when it has none,
     * counts among the stream's consumers, and calls the delegate for a demand it raised only after, a join into a running demand calling it for nothing.
     * @param tier - The tier.
     * @param holder - The holder, whose route a failed tier calls.
     * @param reason - Why the library holds the tier, which the stream of a demand the hold raises states. A hold onto a running demand leaves that
     * demand's reason as it stands.
     * @returns The join's hold.
     */
    hold(tier, holder, reason) {
        return this.joinDemand(tier, holder, reason, () => [
            {
                kind: 'hold',
            },
        ]);
    }
    /**
     * The newest keyframe of the sensor's best running tier, as a movie of that one picture with its size and age: among the tiers whose demand serves and
     * whose buffer keeps a keyframe, the best by {@link bestStreamTier} over their encodings, read from the running tiers rather than the sensor's best
     * tier, which keeps no keyframe while a lesser tier alone runs, and that buffer's newest keyframe, released or still in the pacer.
     * The newest and not the latest released, because a snapshot is held to no viewer's place in the stream, and the newer picture is the fresher one.
     * Nothing is raised for the lookup, and no tierDemandStarted runs for it. A tier whose newest keyframe lacks any of HEVC's video, sequence and picture
     * parameter sets, in the keyframe and in its stream's description alike, answers none, as a tier that keeps no keyframe, and is passed over for the next
     * tier that serves, and so is a tier whose newest keyframe is a recording's lead-up, which no snapshot shows.
     * @returns The keyframe, or `undefined` where no tier of the sensor serves with a newest keyframe a decoder can read that is no recording's lead-up.
     */
    latestKeyframe() {
        // Each serving tier's newest keyframe a decoder can read, by its encoding, which bestStreamTier reads: every tier the sensor uses, a tier no viewer is
        // offered among them.
        const kept = new Map();
        for (const tier of this.videoTiers.values()) {
            const keyframe = tier.demand?.serving
                ? tier.buffer.keyframeBefore(Number.POSITIVE_INFINITY)
                : undefined;
            if (keyframe === undefined) {
                continue;
            }
            // The buffer keeps the picture's keyframes alone, and the keyframe's track is the stream's video track. A keyframe a decoder cannot read is passed
            // over with no report of the lookup's own, since the stream's demand raises a stream-fault problem for such a keyframe once, and one it can read
            // always gives the movie's writer its parameter sets. The writer's refusal is never reached.
            const video = keyframe.track;
            if (decodable(keyframe.data, video.parameterSets)) {
                kept.set(tier.encoding, { keyframe, tier, video });
            }
        }
        const best = bestStreamTier(kept.keys());
        if (best === undefined) {
            return undefined;
        }
        const { keyframe, tier, video } = kept.get(best);
        let movie = keyframeMovies.get(keyframe);
        if (movie === undefined) {
            // The movie's one sample needs a duration, which a run's newest picture may not have yet: it takes the tier's frame interval there.
            movie = writeKeyframeMovie({
                duration: keyframe.duration ?? Math.round(video.timescale / tier.entry.frameRate),
                keyframe: keyframe.data,
                video,
            });
            keyframeMovies.set(keyframe, movie);
        }
        return {
            movie,
            width: video.width,
            height: video.height,
            age: Math.round(performance.now() - keyframe.arrival),
        };
    }
    /**
     * Mutes or unmutes the sensor's live sound for every tier at once, through the one context the tiers share, and the sound half of each demand, a running
     * one among them, sends a view at home or from away no sound from its next release on while muted. A recording reads the tier's buffer, which the mute
     * leaves whole: it keeps its sound.
     * @param muted - Whether the camera's Microphone is muted.
     */
    muteMicrophone(muted) {
        this.context.microphoneMuted = muted;
    }
    /**
     * Holds every running tier of the sensor through its source's reconnect, as the camera states it reconnecting: each tier's demand whose gap clock runs
     * counts the recovering gap time from the call, once, until its next picture. A demand with no picture yet keeps its first-sample bound.
     */
    sourceRecovering() {
        for (const tier of this.videoTiers.values()) {
            tier.demand?.sourceRecovering();
        }
    }
    /**
     * Ends every video tier's demand at once, as the camera that holds the table is torn down, rather than as the holds its teardown released let go of each
     * in later turns: the call that tears the camera down then returns after the last stream's cleanup, and a camera built over the same services in the same
     * turn starts each tier after it.
     */
    close() {
        for (const tier of this.videoTiers.values()) {
            tier.demand?.close();
        }
    }
    /**
     * Withdraws each demand whose start is still pending, at a reset, a destroy or as the camera goes out of service, each a withdrawal the library makes for
     * its own reasons while the plugin did nothing wrong, which is why each writes one debug event on the tier's channel, which the outcome closes, and raises no
     * problem. A start withdrawn at its own bound is the demand's, which raises its plugin-failure problem.
     * @param outcome - What the debug event says became of the demand.
     */
    withdraw(outcome) {
        for (const tier of this.videoTiers.values()) {
            tier.demand?.withdraw(outcome, false);
        }
    }
    // A join's one step: its hold puts the holder's route in place, its consumers join the demand, and only then is the delegate called for a demand the join
    // raised, which is why every field a write reads is set before the plugin's code runs. A demand the join raises carries the join's reason, 'view' for a
    // view's join and the keeper's own for its hold, and a join onto a running demand leaves that demand's reason as it stands.
    joinDemand(tier, holder, reason, joining) {
        const raised = !tier.demand;
        const demand = tier.demand ?? (tier.demand = new TierDemand(tier, reason));
        const joins = joining(demand);
        const hold = new TierHold(demand, holder, joins);
        for (const join of joins) {
            demand.join(join);
        }
        if (raised) {
            demand.start();
        }
        return hold;
    }
}
//# sourceMappingURL=TierTable.js.map