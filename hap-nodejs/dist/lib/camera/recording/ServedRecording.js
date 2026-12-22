import { distance, ntpSpan } from '../../util/ntp.js';
import { onAbort } from '../../util/onAbort.js';
import { debugChannel } from '../diagnostics/debugChannels.js';
const SERVED_RECORDING_DEBUG = debugChannel('HAP-NodeJS:Camera:ServedRecording');
/**
 * How long a recording is kept once its stream has ended and no reader reads it, in milliseconds. The hubs close a recording a few milliseconds before they
 * write its last verdict: a Start that verdict draws arrives after the recording's end. A clip whose reader ends with no Stop finalizes the same span
 * after that end.
 */
export const SERVED_RECORDING_GRACE = 15 * 1000;
/**
 * The most octets a camera's served recordings hold across every recording, counted on each fragment's bytes, a video level's among them: 100 MB, read as
 * 100,000,000 octets.
 */
export const SERVED_RECORDINGS_CEILING = 100 * 1000 * 1000;
// The NTP units of a second's fraction, 32 bits, and the units a millisecond's fraction is read in: an NTP time times 1000 holds, in its low 32 bits,
// the part of the time below a millisecond.
const FRACTION = 1n << 32n;
// The words each such drop is told in.
const LEVEL_FRAGMENT_DROPS = {
    'no-run': 'it reached no run of its level',
    'outside': 'it fell in no served fragment\'s video and started before the newest one\'s end',
    'past-run-end': 'its run ended at or before its start while it waited',
    'recording-dropped': 'the recording was dropped while it waited',
    'recording-ended': 'the recording ended while it waited',
    'recording-unusable': 'the recording turned unusable while it waited',
    'released': 'its served fragment\'s video was released',
    'untimed': 'it states no decode time or no length',
};
/**
 * One reader of a served recording: an async iterable of the recording's own record of each fragment from an index, as they arrive, which ends at the
 * recording's end or at the reader's end, and yields a record whose bytes are released as it yields any other. A clip holds what it reads as these
 * records, with no bytes of its own but those a segment in flight carries, which is why the ceiling's release frees a fragment's bytes whoever has read it.
 * Until its clip ends it, the reader keeps every fragment from its start it has not reported sent, through its clip's stop once the clip bounds it there.
 */
export class ServedReader {
    recording;
    from;
    signal;
    // The reader's registration on its signal, which comes off at its end. A signal that has aborted already ends the reader as it is made.
    registration;
    reported = new Set();
    // The last index the reader's clip still needs, its stop as the clip last bounded it, none while the clip has bounded nothing.
    through;
    ended = false;
    constructor(recording, from, signal) {
        this.recording = recording;
        this.from = from;
        this.signal = signal;
        this.registration = (signal === undefined)
            ? undefined
            : onAbort(signal, this.end);
    }
    /**
     * Whether the reader has ended.
     */
    get done() {
        return this.ended;
    }
    /**
     * Whether the reader still needs a fragment's bytes.
     * @param index - The fragment's index.
     * @returns Whether the fragment is at or past the reader's start, not yet reported sent and at or before the last index its clip needs, while the reader
     * runs.
     */
    needs(index) {
        return !this.ended && index >= this.from && !this.reported.has(index) && (this.through === undefined || index <= this.through);
    }
    /**
     * Reports a fragment sent: its clip's object carrying it was answered, and the reader stops keeping it.
     * @param index - The index the iterator yielded with the fragment.
     */
    sent(index) {
        if (this.ended || this.reported.has(index)) {
            return;
        }
        this.reported.add(index);
        this.recording.reconcile();
    }
    /**
     * Bounds the fragments the reader needs at the last its clip can still send, its stop, or lifts the bound where none is given, and reads the recording's
     * release rule again, as a fragment reported sent does. Does nothing once the reader has ended.
     * @param index - The last index the clip can still send, or none to lift the bound.
     */
    needThrough(index) {
        if (this.ended || this.through === index) {
            return;
        }
        this.through = index;
        this.recording.reconcile();
    }
    /**
     * Ends the reader: its iterator ends and it keeps no fragment. Safe to call more than once.
     */
    end = () => {
        if (this.ended) {
            return;
        }
        this.ended = true;
        this.registration?.[Symbol.dispose]();
        this.recording.readerEnded(this);
    };
    [Symbol.dispose]() {
        this.end();
    }
    async *[Symbol.asyncIterator]() {
        let index = this.from;
        while (!this.ended) {
            const fragment = this.recording.fragment(index);
            if (fragment !== undefined) {
                yield fragment;
                index++;
                continue;
            }
            if (this.recording.closed) {
                return;
            }
            await this.recording.changed(this.signal);
        }
    }
}
/* One recording as a camera's recording stream served it, kept for the clips a hub commands on it: the one initialization segment its stream sends
 * first, and the fragments after it, placed on the hub's timeline, the first at the time its own prft box carries and each later one at the end of the
 * one before, by the video track's sample durations.
 *
 * What it keeps follows the hub's own verdicts. Each fragment keeps its place and duration for the recording's life, and its bytes only while something
 * can still ask for them: a reader that needs it, or the hub's next Start. Every Start a hub writes names the fragment a verdict just judged or
 * the one before it: while the feed holds, a recording keeps every fragment until its first verdict and, after it, every fragment from the one before
 * its latest judged fragment onward. No count of fragments or figure of bytes enters the rule, which is read again at each change that could move it. The
 * feed's ceiling stands over it, releasing the oldest bytes of every recording past that ceiling whoever needs them. A clip holds what it reads as this
 * recording's own record of each fragment, and no bytes apart from it but those a segment in flight carries, which is why that release frees them.
 *
 * Beside the served fragments it keeps each video level's runs, by tier, as the recorder's level packets reach it: each run's initialization segment, its
 * fragments each hung from the served fragment whose video decode span holds its first decode time, the span turned into the level's timescale by one
 * division toward zero and compared in the level's ticks, and its settled mark, which the recording works out from how far the run reaches and which
 * moves only forward. A level's fragment that starts at or past the end of the newest served fragment, or behind another of its run that waits, waits
 * in the order it arrived, its bytes tallied, and is placed as the served fragment that holds it is added, before any reader wakes. A level's fragment
 * keeps its bytes while the served fragment it hangs from holds its own, its bytes tallied under the feed's one ceiling, which a level's add reads again
 * as a served add does, and released with that served fragment by the release rule and by the ceiling's release alike, the release answering the
 * level's bytes with the served fragment's, the fragment staying in its run with no bytes. Where no served fragment holds bytes, the ceiling releases the
 * first waiting level fragment to arrive that still holds them, which waits on with none, its octets owed at the index the recording places next and,
 * once it is placed, at the index it hangs from. One placed on a served fragment the ceiling released, which the release rule still keeps, joins its run
 * the same way, a record with no bytes tallied nowhere, which is how a clip reads a level's segment the ceiling took whenever it arrived. One whose served
 * fragment the release rule released, or that falls in no served span and starts before the newest one's end, is dropped. A level's packet with no run
 * to reach, before its tier's first initialization segment or after its run's end packet, is dropped, counted nowhere. A run's end packet drops its
 * waiting fragments that start at or after the end it names, and its mark turns `Infinity` once none of its fragments waits. Initialization segments
 * are not counted. The recording's end, its unusability and its drop drop every waiting fragment and settle every run. Each level fragment it lets go
 * without placing it is told on the `level-fragment-dropped` debug event with why, and a record with no bytes, placed for a clip to list as a gap, tells
 * nothing.
 */
export class ServedRecording {
    /**
     * The recorded sensor whose stream the recording serves, in lowercase.
     */
    sensorUUID;
    /**
     * What the recording's stamps add below a millisecond, in NTP units, which its sensor's place among the camera's recorded sensors gives.
     */
    offset;
    feed;
    servedRun;
    fragments = [];
    // Each level's runs by tier, the last the run its packets reach, the level fragments that hang from each served fragment, by its index, and every level
    // fragment that waits, in the order it arrived.
    levelRuns = new Map();
    hanging = new Map();
    waiting = [];
    readers = new Set();
    waiters = new Set();
    // The octets of each fragment the feed's ceiling released, by index, while the release rule still keeps it.
    cut = new Map();
    // Where the next fragment starts on the hub's timeline, once the first has set it.
    next;
    // The lowest index whose bytes may still be held, every fragment below it released.
    lowestHeld = 0;
    latestJudged;
    latestRecorded;
    ended = false;
    unusable = false;
    dropped = false;
    grace;
    constructor(feed, sensorUUID, offset) {
        this.feed = feed;
        this.offset = offset;
        this.sensorUUID = sensorUUID;
    }
    /**
     * Whether the recording takes no more fragments: its stream ended, it turned unusable, or the feed dropped it.
     */
    get closed() {
        return this.ended || this.unusable || this.dropped;
    }
    /**
     * The index of the latest fragment the hub has judged Should Record, which bounds what a clip on the recording may upload while no stop is set, a
     * clip's own hold at a Should Not Record verdict bounding it further.
     */
    get latestShouldRecord() {
        return this.latestRecorded;
    }
    /**
     * The number of fragments the recording has placed.
     */
    get length() {
        return this.fragments.length;
    }
    /**
     * The recording's initialization segment, once its stream has sent it.
     */
    get run() {
        return this.servedRun;
    }
    /**
     * Each video level's runs as they stand, by tier, in the order they began.
     */
    get levels() {
        return this.levelRuns;
    }
    /**
     * A fragment of the recording.
     * @param index - The fragment's index.
     * @returns The fragment, its bytes absent once released.
     */
    fragment(index) {
        return this.fragments[index];
    }
    /**
     * Records what the writer read of one packet. A packet with no reading is skipped, the end marker among them. A fragment before any initialization
     * segment, or one whose video run has no duration, marks the recording unusable, which takes no more fragments. Each served fragment placed places the
     * level fragments that wait on it, in order, before any reader wakes. A video level's packet goes to the level's runs, an end packet that carries no
     * bytes among them. Never throws.
     * @param written - The packet as the writer wrote it, or as its stamp wrote a level's.
     * @param level - What a level's packet carries beside its bytes, absent for the stream's own packets.
     */
    add(written, level) {
        if (this.closed) {
            return;
        }
        if (level !== undefined) {
            this.addLevel(written, level);
            this.reconcile();
            return;
        }
        if (written.initialization === undefined && written.fragments.length === 0) {
            return;
        }
        if (written.initialization !== undefined) {
            const { bytes, sampleEntries, video } = written.initialization;
            this.servedRun = { initialization: bytes, sampleEntries, video };
        }
        for (const { bytes, ntpTime, runs } of written.fragments) {
            const video = this.servedRun?.video;
            const timescaleDuration = runs.find(({ trackId }) => trackId === video?.id)?.duration;
            // A run whose samples sum to no time has no duration, as a run with no samples has none, and no fragment is placed lasting zero seconds.
            if (video === undefined || timescaleDuration === undefined || timescaleDuration === 0n) {
                const cause = (video === undefined)
                    ? 'no initialization segment before it'
                    : 'no duration for its video run';
                this.unusable = true;
                this.settleLevels('recording-unusable');
                this.feed.debug('recording-unusable', () => ({
                    cause,
                    sentence: `A served recording turned unusable at a fragment it cannot place: ${cause}.`,
                }));
                break;
            }
            const place = this.next ?? ntpTime;
            const duration = ntpSpan(timescaleDuration, BigInt(video.timescale));
            this.fragments.push({
                bytes,
                duration,
                index: this.fragments.length,
                place,
                runs,
                timescaleDuration,
            });
            this.feed.tally(bytes.length);
            this.next = BigInt.asUintN(64, place + duration);
            this.placeWaiting(this.fragments.at(-1));
        }
        this.reconcile();
    }
    /**
     * Marks the recording's stream ended, and it takes no more fragments, every waiting level fragment dropped and every level's run settled. Safe to call
     * more than once.
     */
    end() {
        if (this.ended) {
            return;
        }
        this.ended = true;
        this.settleLevels('recording-ended');
        this.reconcile();
    }
    /**
     * Finds the fragment whose start or end lies within half that fragment's duration of a place, inclusive, the earlier answering when two do.
     * @param place - An NTP time on the hub's timeline.
     * @param edge - Whether the place names a fragment's start or its end.
     * @returns The fragment, with no bytes when they are released, or `undefined` when no boundary lies within reach.
     */
    fragmentAt(place, edge) {
        if (this.dropped) {
            return undefined;
        }
        return this.fragments.find((fragment) => {
            const boundary = edge === 'start'
                ? fragment.place
                : BigInt.asUintN(64, fragment.place + fragment.duration);
            const apart = distance(boundary, place);
            return (apart < 0n
                ? -apart
                : apart) * 2n <= fragment.duration;
        });
    }
    /**
     * Records the hub's verdict on the fragment a Start would name at a place, moving the latest judged fragment forward and never back, and the latest
     * fragment judged Should Record with it when the verdict says so.
     * @param place - The verdict's place on the hub's timeline.
     * @param record - Whether the verdict reads Should Record.
     * @returns Whether a fragment's start lay within reach of the place.
     */
    judged(place, record) {
        const fragment = this.fragmentAt(place, 'start');
        if (fragment === undefined) {
            this.feed.debug('verdict-unplaced', () => ({ sentence: 'A verdict names no fragment of a served recording.' }));
            return false;
        }
        if (this.latestJudged === undefined || fragment.index >= this.latestJudged) {
            this.latestJudged = fragment.index;
            if (record) {
                this.latestRecorded = fragment.index;
            }
        }
        this.reconcile();
        return true;
    }
    /**
     * Opens a reader at a fragment. A reader opened on a dropped recording has already ended.
     * @param from - The index of the reader's first fragment.
     * @param signal - A signal that ends the reader.
     * @returns The reader.
     */
    read(from, signal) {
        const reader = new ServedReader(this, from, signal);
        if (this.dropped || signal?.aborted) {
            reader.end();
            return reader;
        }
        this.readers.add(reader);
        clearTimeout(this.grace);
        this.grace = undefined;
        return reader;
    }
    /**
     * Waits for the recording to change: every wait wakes at each reading of its release rule and at its drop.
     * @param signal - A signal that ends the wait.
     * @returns A promise that resolves at the next change, or once the signal aborts.
     */
    async changed(signal) {
        if (signal?.aborted) {
            return;
        }
        await new Promise((resolve) => {
            let registration;
            const wake = () => {
                this.waiters.delete(wake);
                registration?.[Symbol.dispose]();
                resolve();
            };
            this.waiters.add(wake);
            registration = (signal === undefined)
                ? undefined
                : onAbort(signal, wake);
        });
    }
    /**
     * Reads the release rule again, then the feed's ceiling, and wakes every wait. The feed calls it when its holding changes, and a reader when it reports a
     * fragment sent.
     */
    reconcile() {
        for (let index = this.lowestHeld; index < this.fragments.length; index++) {
            const fragment = this.fragments[index];
            if (fragment.bytes !== undefined && !this.keeps(index)) {
                this.release(fragment);
            }
        }
        this.feed.bound();
        this.passReleased();
        this.armGrace();
        for (const wake of [...this.waiters]) {
            wake();
        }
    }
    /**
     * Releases the recording's oldest bytes, whoever needs them, for the feed's ceiling: those of its lowest fragment that holds any, with every level
     * fragment that hangs from it, and where none does, those of the first waiting level fragment to arrive that still holds any, which waits on with none.
     * @returns Whether any bytes were released, `false` for a recording that holds none.
     */
    releaseOldest() {
        this.passReleased();
        const fragment = this.fragments.at(this.lowestHeld);
        if (fragment !== undefined) {
            this.owe(fragment.index, this.release(fragment));
            this.passReleased();
            return true;
        }
        const waiting = this.waiting.find(({ bytes }) => bytes !== undefined);
        if (waiting === undefined) {
            return false;
        }
        waiting.released += this.untally(waiting);
        return true;
    }
    /**
     * The octets the ceiling released that the release rule would still keep, which the feed adds to the octets held to read whether its store stands at or
     * under the ceiling by the rule alone: each fragment's by the index the rule reads it at, a waiting level fragment's at the index the recording places
     * next. Octets the rule no longer keeps are forgotten.
     * @returns The octets.
     */
    owed() {
        let octets = 0;
        for (const [index, length] of this.cut) {
            if (this.keeps(index)) {
                octets += length;
            }
            else {
                this.cut.delete(index);
            }
        }
        const next = this.keeps(this.fragments.length);
        for (const waiting of this.waiting) {
            if (next) {
                octets += waiting.released;
            }
            else {
                waiting.released = 0;
            }
        }
        return octets;
    }
    /**
     * Leaves a reader that ended: it keeps no fragment and the grace may start.
     * @param reader - The reader.
     */
    readerEnded(reader) {
        if (this.readers.delete(reader)) {
            this.reconcile();
        }
    }
    /**
     * Drops the recording whole, verdicts and all: it ends every reader, takes no more fragments, releases its timer and arms none again. The feed calls it.
     */
    drop() {
        if (this.dropped) {
            return;
        }
        this.dropped = true;
        for (const reader of [...this.readers]) {
            reader.end();
        }
        clearTimeout(this.grace);
        this.grace = undefined;
        for (let index = this.lowestHeld; index < this.fragments.length; index++) {
            this.release(this.fragments[index]);
        }
        this.cut.clear();
        this.fragments.length = 0;
        this.settleLevels('recording-dropped');
        this.levelRuns.clear();
        this.servedRun = undefined;
        this.lowestHeld = 0;
        this.latestJudged = undefined;
        this.latestRecorded = undefined;
        for (const wake of [...this.waiters]) {
            wake();
        }
    }
    // Whether the release rule keeps a fragment's bytes: while the feed holds, every fragment from the one before the latest judged on, and every one a
    // reader still needs.
    keeps(index) {
        const floor = this.latestJudged === undefined
            ? 0
            : this.latestJudged - 1;
        if (this.feed.holding && index >= floor) {
            return true;
        }
        for (const reader of this.readers) {
            if (reader.needs(index)) {
                return true;
            }
        }
        return false;
    }
    // Releases a fragment's bytes with those of every level fragment that hangs from it, which the feed stops counting, and answers them together.
    release(fragment) {
        let length = fragment.bytes?.length ?? 0;
        fragment.bytes = undefined;
        for (const level of this.hanging.get(fragment.index) ?? []) {
            length += level.bytes?.length ?? 0;
            level.bytes = undefined;
        }
        this.hanging.delete(fragment.index);
        this.feed.tally(-length);
        return length;
    }
    /* Takes a level's packet: an initialization segment begins the tier's next run, a fragment joins the run its packets reach, hung from the served fragment
     * whose span holds its first decode time or waiting for it, and an end packet ends the run at the end it names, dropping the run's waiting fragments
     * that start at or after it. The run's settled mark is worked out again after each packet. Every fragment's bytes are tallied as they arrive, and a
     * placement that keeps none of them answers them back. A packet with no run to reach, before its tier's first initialization segment or after its run's
     * end packet, is dropped, and so is a fragment whose video run states no decode time or no length, and one that falls in no served span and starts
     * before the newest one's end. Each fragment dropped is told.
     */
    addLevel({ fragments, initialization }, { end, tierId }) {
        const runs = this.levelRuns.get(tierId) ?? [];
        if (initialization !== undefined) {
            const { bytes, sampleEntries, video } = initialization;
            runs.push({
                fragments: [],
                initialization: bytes,
                sampleEntries,
                settled: 0,
                tierId,
                video,
                waiting: 0,
            });
            this.levelRuns.set(tierId, runs);
        }
        const run = runs.at(-1);
        if ((run === undefined) || (run.end !== undefined)) {
            // Each fragment the packet carries is told, its length unknown with no run to give its timescale.
            for (let told = 0; told < fragments.length; told++) {
                this.tellDropped('no-run', tierId);
            }
            return;
        }
        for (const { bytes, runs: trackRuns } of fragments) {
            const { baseMediaDecodeTime: decodeTime, duration: timescaleDuration } = trackRuns.find(({ trackId }) => trackId === run.video.id) ?? {};
            if ((decodeTime === undefined) || (timescaleDuration === undefined)) {
                this.tellDropped('untimed', tierId, (timescaleDuration === undefined)
                    ? undefined
                    : { run, timescaleDuration });
                continue;
            }
            const arrived = {
                bytes,
                decodeTime,
                released: 0,
                run,
                timescaleDuration,
            };
            const newest = this.fragments.at(-1);
            run.reach = decodeTime + timescaleDuration;
            this.feed.tally(bytes.length);
            // A fragment of a run that holds one waiting waits behind it, and one that starts at or past the newest served fragment's end waits for the served
            // fragment that holds it.
            if ((run.waiting > 0) || (newest === undefined) || (decodeTime >= this.spanOf(newest, run.video.timescale).end)) {
                this.waiting.push(arrived);
                run.waiting++;
                continue;
            }
            const served = this.fragments.findLast(fragment => this.spanOf(fragment, run.video.timescale).start <= decodeTime);
            if ((served === undefined) || (decodeTime >= this.spanOf(served, run.video.timescale).end)) {
                this.untally(arrived);
                this.tellDropped('outside', tierId, arrived);
                continue;
            }
            this.hang(served, arrived);
        }
        if (end !== undefined) {
            run.end = end;
            this.waiting = this.waiting.filter((waiting) => {
                if ((waiting.run !== run) || (waiting.decodeTime < end)) {
                    return true;
                }
                this.untally(waiting);
                run.waiting--;
                this.tellDropped('past-run-end', tierId, waiting);
                return false;
            });
        }
        this.workOut(run);
    }
    /* Places each waiting level fragment the served fragment just added holds, in the order they arrived, which places each run's in its own order, since a
     * run's fragments arrive in the order of their decode times: one that starts before that fragment's span is dropped and told, and one past it waits on.
     * Every run's settled mark is then worked out again, before the add wakes any reader.
     */
    placeWaiting(served) {
        if (this.waiting.length > 0) {
            this.waiting = this.waiting.filter((waiting) => {
                const { end, start } = this.spanOf(served, waiting.run.video.timescale);
                if (waiting.decodeTime >= end) {
                    return true;
                }
                waiting.run.waiting--;
                if (waiting.decodeTime < start) {
                    this.untally(waiting);
                    this.tellDropped('outside', waiting.run.tierId, waiting);
                }
                else {
                    this.hang(served, waiting);
                }
                return false;
            });
        }
        for (const runs of this.levelRuns.values()) {
            for (const run of runs) {
                this.workOut(run);
            }
        }
    }
    /* Hangs a level's fragment, its bytes already tallied, from the served fragment whose span holds it, by the byte rules: it keeps its bytes on a served
     * fragment that holds its own; it joins its run as a record with no bytes, tallied nowhere, on one the ceiling released while the release rule still keeps
     * it, or where the ceiling released its own bytes while it waited, those octets then owed at that fragment's index; and it is dropped and told on one
     * the release rule released.
     */
    hang(served, { bytes, decodeTime, released, run, timescaleDuration }) {
        const hangsFrom = served.index;
        if ((served.bytes !== undefined) && (bytes !== undefined)) {
            const kept = {
                bytes,
                decodeTime,
                hangsFrom,
                timescaleDuration,
            };
            const hung = this.hanging.get(hangsFrom) ?? [];
            run.fragments.push(kept);
            hung.push(kept);
            this.hanging.set(hangsFrom, hung);
            return;
        }
        this.feed.tally(-(bytes?.length ?? 0));
        if ((served.bytes !== undefined) || (this.cut.has(hangsFrom) && this.keeps(hangsFrom))) {
            run.fragments.push({ decodeTime, hangsFrom, timescaleDuration });
            this.owe(hangsFrom, released);
            return;
        }
        this.tellDropped('released', run.tierId, { run, timescaleDuration });
    }
    /* Works out a run's settled mark from how far it reaches: the served fragments, from the first, whose video span ends at or before the end of the newest
     * fragment the run's packets brought, none before its first, and `Infinity` once its end packet is taken and none of its fragments waits. The mark only
     * moves forward, since the run's reach and the served fragments only grow.
     */
    workOut(run) {
        if (run.settled === Infinity) {
            return;
        }
        if ((run.end !== undefined) && (run.waiting === 0)) {
            run.settled = Infinity;
            return;
        }
        const { reach } = run;
        if (reach === undefined) {
            return;
        }
        while ((run.settled < this.fragments.length) && (this.spanOf(this.fragments[run.settled], run.video.timescale).end <= reach)) {
            run.settled++;
        }
    }
    /* A served fragment's video decode span on a level's timescale: its video run's decode time and that time plus its duration, on the served run's video
     * track, each turned into the level's timescale by one division toward zero, the one conversion the recorder places a level by, which keeps a level
     * placed on a served keyframe at that keyframe's own converted position whatever the two timescales.
     */
    spanOf(served, timescale) {
        const { id, timescale: servedTimescale } = this.servedRun.video;
        const decodeTime = served.runs.find(({ trackId }) => trackId === id).baseMediaDecodeTime;
        const [scale, by] = [
            BigInt(timescale),
            BigInt(servedTimescale),
        ];
        return {
            end: (decodeTime + served.timescaleDuration) * scale / by,
            start: decodeTime * scale / by,
        };
    }
    // Answers the bytes a waiting level fragment holds back from the feed's count, leaving it with none, and the octets they held.
    untally(waiting) {
        const length = waiting.bytes?.length ?? 0;
        waiting.bytes = undefined;
        this.feed.tally(-length);
        return length;
    }
    // Owes the octets the ceiling released at a fragment's index, added to those already owed there.
    owe(index, octets) {
        if (octets > 0) {
            this.cut.set(index, (this.cut.get(index) ?? 0) + octets);
        }
    }
    // Drops every waiting level fragment, its bytes no longer counted, each told under the cause given, and settles every level's run, as the recording's
    // end, its unusability and its drop each do.
    settleLevels(cause) {
        for (const waiting of this.waiting) {
            this.untally(waiting);
            this.tellDropped(cause, waiting.run.tierId, waiting);
        }
        this.waiting = [];
        for (const runs of this.levelRuns.values()) {
            for (const run of runs) {
                run.waiting = 0;
                run.settled = Infinity;
            }
        }
    }
    /* Tells the level-fragment-dropped debug event of a level's fragment the recording let go without placing it, naming its tier and why, and its length in
     * seconds on its run's timescale where its run and its length are known. A record with no bytes is placed, a gap a clip lists, which is why it tells
     * nothing.
     */
    tellDropped(cause, tierId, fragment) {
        this.feed.debug('level-fragment-dropped', () => {
            const words = LEVEL_FRAGMENT_DROPS[cause];
            if (fragment === undefined) {
                return {
                    cause,
                    sentence: `A served recording dropped a fragment of the video level of tier ${tierId}: ${words}.`,
                    tierId,
                };
            }
            const seconds = Number(fragment.timescaleDuration) / fragment.run.video.timescale;
            return {
                cause,
                seconds,
                sentence: `A served recording dropped a fragment of the video level of tier ${tierId}, ${seconds.toFixed(3)} seconds long: ${words}.`,
                tierId,
            };
        });
    }
    // Moves the lowest index that may hold bytes past every fragment released.
    passReleased() {
        while (this.lowestHeld < this.fragments.length && this.fragments[this.lowestHeld].bytes === undefined) {
            this.lowestHeld++;
        }
    }
    // The grace starts once the stream has ended and no reader reads, on one unreferenced timer, and ends by dropping the recording if no reader opened.
    armGrace() {
        if (!this.ended || this.dropped || this.readers.size > 0 || this.grace !== undefined) {
            return;
        }
        this.grace = setTimeout(() => {
            this.grace = undefined;
            this.feed.dropRecording(this);
        }, SERVED_RECORDING_GRACE);
        this.grace.unref();
    }
}
/**
 * The recordings one camera's recording streams served, kept for its clips: one begun at each stream's start, each of the sensor its stream records, and
 * each kept while its stream runs or a reader reads it and for {@link SERVED_RECORDING_GRACE} after its stream has ended and no reader reads it. While
 * the feed does not hold, which it does not until the camera is provisioned for uploads, a recording keeps no fragment's bytes but those a reader needs.
 *
 * A hub's verdicts and upload commands name a time and no sensor. Each recording's stamps add its sensor's offset below a millisecond: 0 for the first
 * recorded sensor and, for each later one, its place in the list times a millisecond over the number recorded, in NTP units rounded down. A recording's
 * first stamp is a whole millisecond before the offset and a hub steps from it by whole milliseconds, which means every time a hub names keeps its
 * recording's offset, whatever its fragments' lengths. A time is the sensor's whose offset lies nearest the part of the time below a millisecond, read
 * round the millisecond, since a hub's rounding can put a time a few nanoseconds before its stamp. A Start and a verdict find their fragment across that
 * sensor's recordings kept, newest first, and a camera of one sensor reads every time as its sensor's.
 *
 * The bytes every recording holds stay at or under {@link SERVED_RECORDINGS_CEILING}, read again at each reading of a recording's release rule and at each
 * drop. Past it the oldest bytes held go, the oldest recording's lowest fragment first, whoever needs them, and the episode raises one `store-full`
 * problem, naming the sensor of the recording that gave up its bytes first. The episode ends at a reading that releases nothing once the bytes the
 * release rules keep, those the ceiling released among them, stand at or under the ceiling again, which is why a store the rules keep full is told of
 * once however many fragments it releases. A clip holds no fragment's bytes but those of the one object each of its tracks has in flight, which is why a
 * release frees what it takes and the ceiling bounds the served video a camera holds. Under the ceiling every release is the rule's.
 */
export class ServedRecordings {
    // Every recording kept, oldest first.
    recordings = [];
    /**
     * The camera's reporter's debug events on the served recordings' debug name, which each recording of the feed writes through as well.
     */
    debug;
    options;
    held = false;
    // The octets of every fragment's bytes the recordings hold.
    octets = 0;
    // Whether an episode past the ceiling is open, its problem raised.
    full = false;
    // Each recorded sensor's offset, by its UUID in lowercase, in the sensors' order.
    offsets;
    /**
     * Makes a camera's served recordings.
     * @param options - The camera's reporter and its recorded sensors.
     */
    constructor(options) {
        const { reporter, sensors } = options;
        this.options = options;
        this.debug = reporter.writer(SERVED_RECORDING_DEBUG);
        this.offsets = new Map(sensors.map((sensorUUID, index) => [
            sensorUUID,
            (BigInt(index) * FRACTION) / (1000n * BigInt(sensors.length)),
        ]));
    }
    /**
     * Whether the camera is provisioned for uploads, which means its recordings keep fragments for the hub's next Start.
     */
    get holding() {
        return this.held;
    }
    set holding(holding) {
        if (holding === this.held) {
            return;
        }
        this.held = holding;
        for (const recording of this.recordings) {
            recording.reconcile();
        }
    }
    /**
     * Begins the recording of one recording stream.
     * @param sensorUUID - The recorded sensor the stream records, in lowercase.
     * @returns The recording, which the stream adds each written packet to and ends at its close, carrying the offset its stamps add.
     */
    begin(sensorUUID) {
        const recording = new ServedRecording(this, sensorUUID, this.offsets.get(sensorUUID));
        this.recordings.push(recording);
        return recording;
    }
    /**
     * The recorded sensor a hub's time names: the one whose offset lies nearest the part of the time below a millisecond, read round the millisecond, the
     * earlier in the sensors' order where two lie as near.
     * @param place - An NTP time on the hub's timeline.
     * @returns The sensor, in lowercase.
     */
    sensorAt(place) {
        const below = (BigInt.asUintN(64, place) * 1000n) % FRACTION;
        let nearest;
        for (const [sensorUUID, offset] of this.offsets) {
            const after = (below - (offset * 1000n) + FRACTION) % FRACTION;
            const apart = (after * 2n > FRACTION)
                ? FRACTION - after
                : after;
            if ((nearest === undefined) || (apart < nearest.apart)) {
                nearest = { apart, sensorUUID };
            }
        }
        return nearest.sensorUUID;
    }
    /**
     * Finds a fragment by a place across every recording of a sensor kept, newest first.
     * @param place - An NTP time on the hub's timeline.
     * @param edge - Whether the place names a fragment's start or its end.
     * @param sensorUUID - The sensor whose recordings are read, in lowercase, the one the place names by default.
     * @returns The fragment and its recording, or `undefined` when no recording of the sensor holds a boundary within reach.
     */
    fragmentAt(place, edge, sensorUUID = this.sensorAt(place)) {
        for (const recording of this.recordings.toReversed()) {
            const fragment = (recording.sensorUUID === sensorUUID)
                ? recording.fragmentAt(place, edge)
                : undefined;
            if (fragment !== undefined) {
                return { fragment, recording };
            }
        }
        return undefined;
    }
    /**
     * Records a hub's verdict on the newest recording of the sensor its place names holding a fragment that starts within reach of the place.
     * @param place - The verdict's place on the hub's timeline.
     * @param record - Whether the verdict reads Should Record.
     * @returns The recording and the index of the fragment the verdict names, or `undefined` when no recording holds a fragment start within reach.
     */
    judged(place, record) {
        const found = this.fragmentAt(place, 'start');
        if (found === undefined) {
            this.debug('verdict-unplaced-anywhere', () => ({ sentence: 'A verdict names no fragment of any served recording.' }));
            return undefined;
        }
        found.recording.judged(place, record);
        return { index: found.fragment.index, recording: found.recording };
    }
    /**
     * Ends and drops every recording, each drop ending its readers and releasing its timer. A stream still running adds nothing to its dropped recording.
     */
    clear() {
        for (const recording of this.recordings.splice(0)) {
            recording.end();
            recording.drop();
        }
        this.bound();
    }
    /**
     * Leaves a recording whose grace ended, dropping it.
     * @param recording - The recording.
     */
    dropRecording(recording) {
        const index = this.recordings.indexOf(recording);
        if (index !== -1) {
            this.recordings.splice(index, 1);
        }
        recording.drop();
        this.bound();
    }
    /**
     * Counts the octets a recording takes or releases.
     * @param octets - The octets, negative for bytes released.
     */
    tally(octets) {
        this.octets += octets;
    }
    /**
     * Reads the ceiling again: past it the oldest bytes held go, oldest recording first, raising the episode's one problem, and an open episode ends at a
     * reading that releases nothing once the bytes the release rules keep stand at or under the ceiling.
     */
    bound() {
        let first;
        for (const recording of this.recordings) {
            while (this.octets > SERVED_RECORDINGS_CEILING && recording.releaseOldest()) {
                first ??= recording;
            }
        }
        if (first !== undefined) {
            if (!this.full) {
                this.full = true;
                this.raise(first.sensorUUID);
            }
            return;
        }
        if (this.full && this.octets + this.recordings.reduce((owed, recording) => owed + recording.owed(), 0) <= SERVED_RECORDINGS_CEILING) {
            this.full = false;
        }
    }
    [Symbol.dispose]() {
        this.clear();
    }
    // Raises the problem of an episode past the ceiling, naming the sensor of the recording that gave up its bytes first.
    raise(sensorUUID) {
        const { reporter } = this.options;
        reporter.problem({
            kind: 'store-full',
            level: 'warning',
            sensorUUID,
            sentence: `The camera that records the video sensor "${sensorUUID}" held more than the ceiling of ${SERVED_RECORDINGS_CEILING} octets in the recordings `
                + 'it served: HAP-NodeJS released their oldest bytes, and a clip that had not begun to send them skips them and goes on.',
        });
    }
}
//# sourceMappingURL=ServedRecording.js.map