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
import { HDSProtocolError, HDSProtocolSpecificErrorReason } from '../../datastream/DataStreamServer.js';
import { counted } from '../../util/counted.js';
import { onAbort } from '../../util/onAbort.js';
import { longestReach } from '../buffer/CameraBuffer.js';
import { debugChannel } from '../diagnostics/debugChannels.js';
import { readSampleEntryBoxes } from '../mp4/mp4Boxes.js';
import { segmentLength, writeKeyframeInitializationSegment, writeSegment } from '../mp4/mp4Writer.js';
import { decodable } from '../rtp/FrameCutter.js';
import { DELEGATE_CALL_TIMEOUT } from '../session/settleWithin.js';
import { OPUS_TICKS_PER_MILLISECOND, readOpusVoice } from '../webrtc/voice/opusVoice.js';
import { SERVED_RECORDINGS_CEILING } from './ServedRecording.js';
const BUFFER_RECORDER_DEBUG = debugChannel('HAP-NodeJS:Camera:BufferRecorder');
/* A segment's target length in microseconds of the stream's times, and the cap on its moof and mdat: the most an uploaded segment is known to be taken at,
 * which this testing shows is 10 MB, read as 10,000,000 octets.
 */
const SEGMENT_TARGET = 4 * 1000000;
const SEGMENT_CAP = 10000000;
// How far the stream's picture runs past a segment's closing keyframe before the segment stops waiting for its sound, in microseconds of the stream's
// times: half a second, which waits out a sound that arrives frames behind its picture. A segment leaves only at a fragment's end, which means one whose
// sound has stopped leaves at the first fragment's end at or past this.
const SOUND_WAIT = 1000000 / 2;
// How far a video level's run may stand apart from what the served tier has sent, in seconds of picture: a run whose reach stands further behind the
// picture time sent through ends, and so does one that holds more than this behind the served run's first segment at a close its own stream brings.
const LEVEL_LIMIT = 30;
// The codec box of each medium's sample entry, which a description is compared by.
const CODEC_BOXES = { audio: 'dOps', video: 'hvcC' };
// Opus's clock of 48 kHz, the units the voice reader states a packet's duration in.
const OPUS_RATE = OPUS_TICKS_PER_MILLISECOND * 1000;
/**
 * Validates a camera's recording from its camera buffer, its shouldRecord the one member left to read, and settles it beside each recorded sensor the
 * options boundary settled.
 * @param options - The block's recording option, absent when the block gives none.
 * @param sensors - Each recorded sensor as the options boundary settled it, in the sensors' order: its prebuffer and each recorded tier's, its UUID in
 * lowercase, its recorded tiers and its served tier.
 * @returns The recorded sensors and the shouldRecord the option gives, if any.
 * @throws TypeError for a shouldRecord that is not a function.
 */
export function validateBufferRecordingOptions(options = {}, sensors) {
    const { shouldRecord } = options;
    if ((shouldRecord !== undefined) && (typeof shouldRecord !== 'function')) {
        throw new TypeError('The recording option of the camera capabilities block has a shouldRecord that is not a function.');
    }
    return {
        sensors,
        shouldRecord,
    };
}
// The recording as a sentence names it where it speaks of it as a whole: its sensor and every tier it records.
function recordingName({ sensorUUID, tierIds }) {
    const tiers = (tierIds.length === 1)
        ? `tier ${tierIds[0]}`
        : `tiers ${tierIds.slice(0, -1).join(', ')} and ${tierIds.at(-1)}`;
    return `the video ${tiers} of the video sensor "${sensorUUID}"`;
}
/**
 * The plugin's shouldRecord as every recorder of one configuration asks it, made with that configuration: whether the plugin lets a recording the library
 * would serve open, asked on the spot with the start `recording-started` would carry, and answered true where the plugin gives no shouldRecord. False
 * declines it, a signal goes to the open as it stands, which declines one that has aborted already and lets any other through until it aborts, and every
 * other answer lets it through. The answer is read as a signal before it is read as a boolean. An answer that is none of true, false and an AbortSignal is
 * the plugin's failure, reported as a plugin-failure problem once for the configuration, whichever recorder met it first, and a promise among such answers
 * has its rejection reported as one too, which means none goes unhandled. A throw is reported as one at each call, each with its own error.
 * @param shouldRecord - The plugin's shouldRecord, absent where the recording option gives none.
 * @param reporter - The camera's reporter, through which each failure is the plugin's.
 * @returns The consent each recorder of the configuration asks.
 */
export function recordingConsent(shouldRecord, reporter) {
    if (shouldRecord === undefined) {
        return () => true;
    }
    let answeredOtherwise = false;
    // The start is read before the call, which a plugin's change to the object it is handed reaches nothing of.
    return (start) => {
        const { sensorUUID, tierIds } = start;
        const name = recordingName(start);
        const failure = `The shouldRecord function failed for a recording of ${name}, and HAP-NodeJS records it`;
        let answer;
        try {
            answer = shouldRecord(start);
        }
        catch (error) {
            reporter.failure('plugin-failure', failure, error, { sensorUUID, tierIds });
            return true;
        }
        if (answer instanceof AbortSignal) {
            return answer;
        }
        if (typeof answer === 'boolean') {
            return answer;
        }
        if (!answeredOtherwise) {
            answeredOtherwise = true;
            reporter.problem({
                kind: 'plugin-failure',
                level: 'error',
                sensorUUID,
                sentence: `The shouldRecord function answered a recording of ${name} `
                    + 'with something other than true, false or an AbortSignal, and HAP-NodeJS records it.',
                tierIds,
            });
        }
        reporter.rejection('plugin-failure', answer, failure, undefined, { sensorUUID, tierIds });
        return true;
    };
}
// The one refusal the recorder gives, as busy, whatever it declined the open for.
const REFUSED = { admitted: false, reason: HDSProtocolSpecificErrorReason.BUSY };
// The end of a recording the recorder ends itself after a media segment, where the end's own closing sent no last fragment: one zero octet marked last,
// which ends the stream after the packets already queued.
function endMarker() {
    return {
        data: Buffer.alloc(1),
        isLast: true,
    };
}
// A close's outcome by its reason: a normal close ended the recording, one as not allowed cancelled it, and any other reason, or the connection's close,
// failed it.
function outcomeOf(reason) {
    switch (reason) {
        case HDSProtocolSpecificErrorReason.NORMAL:
            return 'ended';
        case HDSProtocolSpecificErrorReason.NOT_ALLOWED:
            return 'cancelled';
        default:
            return 'failed';
    }
}
// The close a marked end sends a hub in place of the end marker where no media segment has gone, by the end's outcome: an end the user, HomeKit or the
// plugin's signal asked for cancels the recording, and every other is a failure. The switch names every outcome, which is why a new one does not compile
// until it is placed here.
function closeBeforeMedia(outcome) {
    switch (outcome) {
        case 'aborted':
        case 'cancelled':
            return HDSProtocolSpecificErrorReason.CANCELLED;
        case 'ended':
        case 'failed':
        case 'gap':
            return HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE;
    }
}
// A track's codec box, its hvcC or its dOps, or undefined for an entry that holds none.
function codecBoxOf(track) {
    const found = readSampleEntryBoxes(track.sampleEntry, track.medium).find(({ type }) => type === CODEC_BOXES[track.medium]);
    return found && track.sampleEntry.subarray(found.start, found.end);
}
// Whether a new description of a track a recording carries matches the one it opened with: the same timescale and codec box, and for a picture the same
// size. The timescale counts because the recording's initialization segment states the one it opened with, and each later sample's times are written in
// the ticks of the track the sample came from.
function matches(carried, track) {
    if ((track === undefined) || (carried.timescale !== track.timescale)) {
        return false;
    }
    if ((carried.medium === 'video') && (track.medium === 'video') && ((carried.width !== track.width) || (carried.height !== track.height))) {
        return false;
    }
    const [left, right] = [
        codecBoxOf(carried),
        codecBoxOf(track),
    ];
    return (left === undefined)
        ? right === undefined
        : (right !== undefined) && left.equals(right);
}
// Whether a picture stands within `SOUND_WAIT` of the longest reach from a place's keyframe at the prebuffer of the place's own tier, its buffer's own
// trim limit: a place held past it would be lost to the trim before pictures less than `SOUND_WAIT` apart brought the next reading.
function pressed(open, newest, prebuffer) {
    return newest.time - open.time >= longestReach(prebuffer) * 1000 - SOUND_WAIT;
}
// The octets of a segment's moof and mdat for the first pictures and sounds given.
function segmentOctets(pictures, pictureCount, sounds = [], soundCount = 0) {
    const octets = (samples, count) => samples.slice(0, count).reduce((total, { data }) => total + data.length, 0);
    return segmentLength([
        {
            octets: octets(pictures, pictureCount),
            samples: pictureCount,
        },
        {
            octets: octets(sounds, soundCount),
            samples: soundCount,
        },
    ]);
}
// The duration a writer writes for each picture: the one the buffer settled, or its stand-in, or for a run's lone picture that states none the last its
// track sent.
function pictureDurations(pictures, sent) {
    let last = sent;
    return pictures.map(({ duration }) => {
        last = duration ?? last;
        return last;
    });
}
/* The pictures a segment closed as it stands carries and the duration it writes for each, which its span sums: each picture from its opening keyframe at
 * the duration the writer writes for it but the newest, whose stand-in is cut to the time the longest reach, in the picture's ticks, leaves it past the
 * pictures before it, and which is left out where the reach leaves it none. Every picture before the newest starts within the reach as the buffer compares
 * times, since it keeps no keyframe its newest picture reaches back past.
 */
function standing(walked, sent, longest) {
    const durations = pictureDurations(walked, sent);
    const newest = durations.pop();
    const left = longest - durations.reduce((total, duration) => total + BigInt(duration), 0n);
    if ((newest !== undefined) && (left > 0n)) {
        durations.push(Math.min(newest, Number(left)));
    }
    return {
        durations,
        pictures: walked.slice(0, durations.length),
    };
}
// Whether a packet the recorder queued is a video level's.
function isLevelPacket(packet) {
    return packet.level !== undefined;
}
/* The keyframe cut the served writer and each level writer read, over a stretch of pictures from its opening keyframe on: at the last keyframe once the
 * stretch would reach the cap at the next; at the keyframe that closes a stretch between two keyframes that alone reaches it; at the first keyframe at or
 * past the segment target from the opening one; and at the last keyframe once the stretch would reach the cap before its next keyframe arrives, or once the
 * writer's reach presses it. The served writer's wait for the fragment holding a closing keyframe to end, which no level makes, stands at its place in that
 * order: a keyframe it waits on ends the scan with no cut. Each writer sizes a stretch closed before a picture its own way, the served writer counting the
 * sound it carries. The call keeps no state, which is why a writer reads it again at each step.
 */
function keyframeCut(pictures, { octets, reached = false, waits }) {
    const [open] = pictures;
    let last;
    for (let index = 1; index < pictures.length; index++) {
        const keyframe = pictures[index];
        if (!keyframe.sync) {
            continue;
        }
        if ((last !== undefined) && (octets(index) >= SEGMENT_CAP)) {
            return { closing: last, overCap: false };
        }
        if (waits?.(keyframe) === true) {
            return undefined;
        }
        if ((last === undefined) && (octets(index) >= SEGMENT_CAP)) {
            return { closing: index, overCap: true };
        }
        if (keyframe.time - open.time >= SEGMENT_TARGET) {
            return { closing: index, overCap: false };
        }
        last = index;
    }
    return (last !== undefined) && (reached || (octets(pictures.length) >= SEGMENT_CAP))
        ? { closing: last, overCap: false }
        : undefined;
}
function markOf({ arrival, decodeTime, presentation, wallClock }) {
    return {
        arrival,
        decodeTime,
        presentation,
        wallClock,
    };
}
/* The served recording's run as its level writers read it, open from the served writer's opening keyframe to the run's end, a level beginning a run only
 * while one is: the mark of its opening keyframe and the picture time it opens at, the mark of each keyframe of the run from the opening on, those standing
 * more than the level limit behind the picture time sent through dropped at each send, whether the run's first segment has gone, the picture time sent
 * through and the served picture's timescale, which a recording keeps for its life. A served keyframe stands on the recording's picture timeline at the
 * run's opening picture time plus its decode distance from the opening keyframe, since each segment the served writer cuts at a keyframe writes the
 * decode distances between its pictures. A mark is dated on the served buffer's clock as it stands, through the buffer's own method, and the timeline holds
 * marks only while its run is open, which the run's end closes inside the buffer's `ending`, before that clock ends.
 *
 * Every served position a level compares with its own is turned into the level's timescale by one division toward zero, and the two are compared in the
 * level's ticks, which is why a level placed on a served keyframe reads at that keyframe's own converted position wherever the two meet.
 */
class ServedTimeline {
    // The served picture's timescale, set as the recording opens, and the picture time the served writer has sent through.
    timescale = 1;
    sentThrough = 0n;
    // Whether the open run's first segment has gone, which opens the gate a level's packets wait behind.
    firstSent = false;
    opening;
    marks = [];
    buffer;
    // Makes the timeline of the served tier's buffer given, which no run has opened yet.
    constructor(buffer) {
        this.buffer = buffer;
    }
    // Whether a served run is open.
    get open() {
        return this.opening !== undefined;
    }
    // Opens a served run at its opening keyframe, the first of the keyframes given, which are those its buffer holds from it on, at the picture time given.
    opened(keyframes, pictureTime) {
        this.opening = {
            mark: markOf(keyframes[0]),
            pictureTime,
        };
        this.marks = keyframes.map(markOf);
        this.firstSent = false;
        this.sentThrough = pictureTime;
    }
    // Marks a keyframe the open run brings.
    mark(keyframe) {
        if (this.opening !== undefined) {
            this.marks.push(markOf(keyframe));
        }
    }
    // The served writer sent a segment of the open run through the picture time given, and the marks the limit leaves behind go.
    sent(pictureTime) {
        const limit = BigInt(LEVEL_LIMIT * this.timescale);
        const kept = this.marks.findIndex(mark => pictureTime - this.positionOf(mark) <= limit);
        this.firstSent = true;
        this.sentThrough = pictureTime;
        this.marks = (kept === -1)
            ? []
            : this.marks.slice(kept);
    }
    // Ends the open run, and its marks go with it.
    end() {
        this.opening = undefined;
        this.marks = [];
        this.firstSent = false;
    }
    // The picture time the open run opened at, in the timescale given.
    openingAt(timescale) {
        return this.converted(this.opening.pictureTime, timescale);
    }
    // The picture time sent through, in the timescale given.
    sentAt(timescale) {
        return this.converted(this.sentThrough, timescale);
    }
    // Whether a keyframe of the length given in the timescale given, dated as given, stands at or after the open run's opening keyframe less half its own
    // picture, compared exactly: twice the distance in milliseconds times the timescale against the length in ticks times a thousand.
    admits(date, length, timescale) {
        return 2 * (date - this.dateOf(this.opening.mark)) * timescale + length * 1000 >= 0;
    }
    // Where a keyframe dated as given stands by the dates, in the timescale given: the open run's opening picture time plus the distance between its date
    // and the opening keyframe's, in milliseconds times the timescale over a thousand, divided toward zero.
    byDates(date, timescale) {
        return this.openingAt(timescale) + BigInt(date - this.dateOf(this.opening.mark)) * BigInt(timescale) / 1000n;
    }
    /* Where a level keyframe of the length given in the timescale given, dated as given, stands: exactly where the first mark of the open run stands whose date
     * lies within half that keyframe's picture of its own, compared as `admits` compares, or else where the dates put it.
     */
    place(date, length, timescale) {
        const mark = this.marks.find(mark => 2 * Math.abs(date - this.dateOf(mark)) * timescale <= length * 1000);
        return (mark === undefined)
            ? this.byDates(date, timescale)
            : this.converted(this.positionOf(mark), timescale);
    }
    // Whether a level's reach in the timescale given stands more than the level limit behind the picture time sent through.
    behind(reach, timescale) {
        return this.sentAt(timescale) - reach > BigInt(LEVEL_LIMIT * timescale);
    }
    // A mark's date on the served buffer's clock as it stands.
    dateOf(mark) {
        return this.buffer.takenAt(mark);
    }
    // Where a mark of the open run stands on the recording's picture timeline, in the served picture's timescale.
    positionOf(mark) {
        const { mark: opening, pictureTime } = this.opening;
        return pictureTime + mark.decodeTime - opening.decodeTime;
    }
    // A served position turned into the timescale given, by the one division toward zero.
    converted(position, timescale) {
        return position * BigInt(timescale) / BigInt(this.timescale);
    }
}
// The words each such end is told in.
const LEVEL_ENDS = {
    'description': 'a new description of its stream ended it',
    'displaced': 'its place in its camera buffer was taken off',
    'failed': 'its own reading failed',
    'limit': `it stood more than ${LEVEL_LIMIT} seconds of picture apart from what the served tier has sent`,
    'run-ended': 'its stream\'s run ended',
    'served-run-ended': 'the served tier\'s run ended',
};
/* One video level of an open recording, each recorded tier but the served one: its writer and its place in its tier's buffer, held at the keyframe its
 * fragment in progress opens on. It makes no admission decision and ends no recording, since the served tier alone decides a recording.
 *
 * A level begins while the served recording's run is open, at the first keyframe its buffer keeps that a decoder can read, whose date is at or after the
 * served run's opening keyframe's less half its own picture and whose position by those dates stands inside the level limit, each date read on its own
 * buffer's clock as it stands, the keyframes before it passed over, and writes a video-only initialization segment from that keyframe. Each of its
 * fragments, video only, closes by the served writer's keyframe cut, sized without sound and with none of the served writer's waits: at its first keyframe
 * at or past the segment target from the one it opened on, or by the cap's forms, a stretch that alone reaches the cap closing at the keyframe that ends it
 * with one `segment-over-cap` problem, and earlier at its last keyframe once its newest picture stands within `SOUND_WAIT` of its reach, the camera
 * buffer's longest reach at its own tier's prebuffer, which its own buffer trims at, and which keeps its place out of that trim. It reads the cut at each
 * keyframe it takes, at each picture the reach presses and at each fragment's end, and waits on no send.
 *
 * A run is placed once, as its first fragment closes, each date on its own buffer's clock as it then stands: exactly where the first keyframe of the served
 * run stands whose date lies within half the level keyframe's picture of the level's opening keyframe's, which places a level that shares the served
 * tier's keyframes on them, or else at the served opening's picture time plus the two opening keyframes' dates' distance. A first fragment that reads as
 * before the served opening is dropped, and the place is read again as the next one closes. Every later decode time follows by the durations written.
 * Nothing of a run goes into the recording's queue before the served run's first segment is sent: until then its packets wait in the writer, in order,
 * and after it each goes as it is written.
 *
 * A run ends at its own stream's run end, a new description's among them, its fragment in progress closed as it stands, and ends at its reach, the end of
 * its newest fragment. At the served run's end and the recording's, its fragment in progress closes as it stands with the pictures placed before the
 * picture time sent through, and the run ends at the served end. A run that stands more than the level limit apart from what the served tier has sent
 * ends, and the level begins again: one that holds more than the limit behind a gate still shut drops what it held and begins again at its place, its
 * fragment in progress the new run's first, and one whose reach stands more than the limit behind the picture time sent through ends at its reach, its
 * fragment in progress going, and begins again at its next keyframe inside the limit. A displacement of its place, or a throw of its own reading outside
 * its buffer's step, ends the level for the rest of its recording, its fragment in progress going, as the served recording's own place ends it. A run's
 * end queues a packet naming where the run ends, which a gate that never opens drops with the rest of the run, and one that ends while the recording goes
 * on is told on the `level-ended` debug event.
 */
class LevelWriter {
    keyframe;
    buffer;
    carrier;
    prebuffer;
    routes;
    // The run in progress, absent while the level waits for a keyframe to begin one.
    run;
    // The packets that wait behind the gate, in order, each with its run.
    held = [];
    // Whether its stream's next run end follows a new description, and whether the level writes no more in its recording.
    redescribed = false;
    done = false;
    // Makes a level that waits for the served recording to open, its place not yet taken, reaching by its own tier's prebuffer.
    constructor(buffer, { carrier, prebuffer, routes }) {
        this.buffer = buffer;
        this.carrier = carrier;
        this.prebuffer = prebuffer;
        this.routes = routes;
    }
    // Takes the level's place in its tier's buffer, holding no keyframe until a run begins.
    takePlace() {
        this.buffer.takePlace(this);
    }
    // The served recording opened a run: a level that waits begins at the first keyframe its buffer keeps that the run lets it begin at.
    servedOpened() {
        if (this.done || (this.keyframe !== undefined)) {
            return;
        }
        this.beginAt(this.buffer.samples);
    }
    // The served writer sent a segment: the run's first opens the gate, which queues what the level holds, in order, and a run the send leaves more than the
    // limit behind ends.
    servedSent() {
        for (const { packet } of this.held.splice(0)) {
            this.carrier.push(packet);
        }
        this.limit();
    }
    /**
     * Ends the level's run at the served run's end or the recording's: its fragment in progress closes as it stands with the pictures placed before the
     * picture time sent through, and the run ends there. What waits behind a gate that never opened is dropped, and tells the served recording nothing.
     * @param cause - Why the run ended while the recording goes on, absent at the recording's end.
     */
    end(cause) {
        const { run } = this;
        if (run !== undefined) {
            const served = this.carrier.timeline.sentAt(run.video.timescale);
            this.closeAsItStands(served);
            this.endRun(cause, served);
        }
        if (!this.carrier.timeline.firstSent) {
            this.held = [];
        }
    }
    // Ends the level with its recording, giving its place up in the same turn as the served writer's. Safe to call more than once.
    finish() {
        this.end();
        this.done = true;
        this.buffer.givePlaceUp(this);
    }
    /* Runs a step the served writer asks of the level, outside the level buffer's own step: a throw of the level's reading raises one library-failure
     * naming its tier, takes its place off, ends its run at its reach with nothing it held, and the level writes no more in its recording. Nothing a level
     * does ends the hub's recording.
     */
    guard(step) {
        try {
            step();
        }
        catch (error) {
            this.routes.failed(error);
            this.done = true;
            this.buffer.givePlaceUp(this);
            this.endRun('failed');
            this.held = [];
        }
    }
    /* A level that waits begins at a keyframe the served run lets it begin at, and one with a run in progress reads its cut at each keyframe and at a
     * picture its newest stands within `SOUND_WAIT` of the reach at, with no wait for the fragment's end.
     */
    taken(sample) {
        if (this.done || (sample.track.medium !== 'video')) {
            return;
        }
        if (this.keyframe === undefined) {
            this.begins(sample);
            return;
        }
        if (sample.sync || pressed(this.keyframe, sample, this.prebuffer)) {
            this.cut();
        }
    }
    fragmentEnd() {
        this.cut();
    }
    // A new description's run end follows at once, which ends the run in progress as any run end does.
    describing() {
        this.redescribed = true;
    }
    // The end of its stream's run closes the fragment in progress as it stands and ends the run at its reach, and the level waits for a keyframe to begin
    // another.
    ending() {
        const cause = this.redescribed
            ? 'description'
            : 'run-ended';
        this.redescribed = false;
        if (this.run === undefined) {
            return;
        }
        this.closeAsItStands();
        this.endRun(cause);
    }
    // A ceiling's trim past its keyframe, or a throw of one of its calls, took the place off: the fragment in progress goes with the samples the trim took, and
    // the level writes no more in its recording.
    displaced() {
        this.done = true;
        this.endRun('displaced');
    }
    // Begins a run at the first keyframe among the samples given that the served run lets it begin at.
    beginAt(samples) {
        for (const sample of samples) {
            if (this.begins(sample)) {
                return;
            }
        }
    }
    /* Begins a run, while a served run is open, at a keyframe a decoder can read whose date stands at or after the served opening keyframe's less half its
     * own picture, and whose position by those dates stands inside the level limit, and answers whether it did. Its initialization segment waits behind the
     * gate, and the fragments its buffer already holds whole close at once.
     */
    begins(sample) {
        const { timeline } = this.carrier;
        const video = this.buffer.tracks?.video;
        if (!sample.sync || (sample.track.medium !== 'video') || !timeline.open || (video === undefined) || !decodable(sample.data, video.parameterSets)) {
            return false;
        }
        const date = this.buffer.takenAt(sample);
        const { timescale } = video;
        if (!timeline.admits(date, sample.duration ?? 0, timescale) || timeline.behind(timeline.byDates(date, timescale), timescale)) {
            return false;
        }
        const run = {
            held: 0n,
            longest: BigInt(longestReach(this.prebuffer)) * BigInt(timescale) / 1000n,
            opening: markOf(sample),
            pictureDuration: 0,
            sequenceNumber: 1,
            video,
        };
        this.run = run;
        this.keyframe = sample;
        this.queue(this.packet(writeKeyframeInitializationSegment({ keyframe: sample.data, video })), run);
        this.cut(true);
        return true;
    }
    // Closes each fragment the buffer holds whole from the place on, reading the limit at each, its gate's half aside where a begin makes the closes.
    cut(begun = false) {
        for (let fragment = this.closing(); fragment !== undefined; fragment = this.closing()) {
            this.close(fragment);
            this.limit(begun);
        }
    }
    // The fragment the place opens that can close now, if one can, by the keyframe cut every writer reads, sized without sound and pressed by the level's
    // reach. The call keeps no state, reading the buffer's walk again each time.
    closing() {
        const open = this.keyframe;
        if (open === undefined) {
            return undefined;
        }
        const { pictures } = this.buffer.walk(open);
        const cut = keyframeCut(pictures, {
            octets: count => segmentOctets(pictures, count),
            reached: pressed(open, pictures.at(-1), this.prebuffer),
        });
        if (cut === undefined) {
            return undefined;
        }
        const closed = pictures.slice(0, cut.closing);
        return {
            durations: pictureDurations(closed, this.run.pictureDuration),
            next: pictures[cut.closing],
            overCap: cut.overCap,
            pictures: closed,
        };
    }
    // Closes a fragment at its keyframe, placing the run first where it is the run's first, and moves the place to the next fragment's keyframe. A first
    // fragment the place reads as before the served opening is dropped, and the next fragment's keyframe is the one the place is read from.
    close(cut) {
        const run = this.run;
        const decodeTime = run.next ?? this.placed(cut.pictures[0], run);
        this.keyframe = cut.next;
        run.pictureDuration = cut.durations.at(-1);
        if (decodeTime === undefined) {
            run.opening = markOf(cut.next);
            return;
        }
        this.write(cut, decodeTime);
    }
    /* Closes the fragment in progress as it stands, from its keyframe to the newest picture the buffer took, or to the newest placed before the bound given,
     * bounded at the longest reach as the served writer's own close as it stands is, the run placed first where it is the run's first. A fragment whose
     * pictures span no time, or that reads as before the served opening, is dropped.
     */
    closeAsItStands(bound) {
        const run = this.run;
        const open = this.keyframe;
        const decodeTime = run.next ?? this.placed(open, run);
        this.keyframe = undefined;
        if (decodeTime === undefined) {
            return;
        }
        const { pictures: walked } = this.buffer.walk(open);
        let before = walked.length;
        if (bound !== undefined) {
            let position = decodeTime;
            for (const [index, duration] of pictureDurations(walked, run.pictureDuration).entries()) {
                if (position >= bound) {
                    before = index;
                    break;
                }
                position += BigInt(duration);
            }
        }
        const { durations, pictures } = standing(walked.slice(0, before), run.pictureDuration, run.longest);
        if (durations.reduce((total, duration) => total + duration, 0) === 0) {
            return;
        }
        run.pictureDuration = durations.at(-1);
        this.write({ durations, overCap: segmentOctets(pictures, pictures.length) >= SEGMENT_CAP, pictures }, decodeTime);
    }
    // Where a run's first fragment, whose opening keyframe is given, stands as it closes, as the served timeline places a keyframe dated on the level's own
    // clock as it stands, and none for one that stands before the served opening.
    placed(open, run) {
        const { timeline } = this.carrier;
        const { timescale } = run.video;
        const place = timeline.place(this.buffer.takenAt(open), open.duration ?? 0, timescale);
        return (place < timeline.openingAt(timescale))
            ? undefined
            : place;
    }
    // Writes a closed fragment at the decode time given, which the next follows by the durations written, and queues it, or holds it behind the gate.
    write({ durations, overCap, pictures }, decodeTime) {
        const run = this.run;
        const length = BigInt(durations.reduce((total, duration) => total + duration, 0));
        run.next = decodeTime + length;
        this.queue(this.packet(writeSegment({
            sequenceNumber: run.sequenceNumber++,
            video: {
                decodeTime,
                samples: pictures.map(({ compositionOffset, data, sync }, index) => ({
                    compositionOffset,
                    data,
                    duration: durations[index],
                    sync,
                })),
            },
        })), run, length);
        if (overCap) {
            this.routes.capped();
        }
    }
    /* Ends a run that stands more than the level limit apart from what the served tier has sent, and begins the level again at its next keyframe inside the
     * limit. The gate's half, read at each close its own stream brings, at a picture it takes and at its fragment's end, and never at a begin's closes, which
     * close only what its buffer already held, a stretch the buffer bounds, ends a run whose fragments held behind the gate write more than the limit with
     * nothing queued, everything it held dropped, and begins again at its place. The reach's half, read at each served send and at each of the level's
     * closes, ends a run whose reach stands more than the limit behind the picture time sent through at its reach, its fragment in progress going, and begins
     * again past its place. Each end raises no problem.
     */
    limit(begun = false) {
        const { run } = this;
        const from = this.keyframe;
        if ((run === undefined) || (from === undefined)) {
            return;
        }
        const { timeline } = this.carrier;
        const { timescale } = run.video;
        if (!begun && !timeline.firstSent && (run.held > BigInt(LEVEL_LIMIT * timescale))) {
            this.held = this.held.filter(held => held.run !== run);
            this.run = undefined;
            this.keyframe = undefined;
            this.routes.ended('limit');
            this.beginAt(this.buffer.walk(from).pictures);
            return;
        }
        const reach = this.reach(run);
        if (timeline.behind(reach, timescale)) {
            this.endRun('limit', reach);
            this.beginAt(this.buffer.walk(from).pictures.slice(1));
        }
    }
    // How far a run reaches on the recording's picture timeline, in its own timescale: the end of its newest fragment, and until its first is placed, the
    // position of the keyframe its place is read from by the dates as they stand.
    reach(run) {
        const { timescale } = run.video;
        return run.next ?? this.carrier.timeline.byDates(this.buffer.takenAt(run.opening), timescale);
    }
    // Ends the run in progress where the end given names, its reach unless named, queuing its end packet behind what it holds, and tells of an end while the
    // recording goes on.
    endRun(cause, end) {
        const { run } = this;
        if (run === undefined) {
            return;
        }
        const at = end ?? this.reach(run);
        this.run = undefined;
        this.keyframe = undefined;
        this.queue(this.packet(Buffer.alloc(0), at), run);
        if (cause !== undefined) {
            this.routes.ended(cause);
        }
    }
    // Queues a packet of a run once the served run's first segment has gone, and until then holds it behind the gate, counting the length a fragment writes.
    queue(packet, run, length = 0n) {
        if (this.carrier.timeline.firstSent) {
            this.carrier.push(packet);
            return;
        }
        this.held.push({ packet, run });
        run.held += length;
    }
    // A packet of the level, and for the end of its run, where the run ends.
    packet(data, end) {
        return {
            data,
            isLast: false,
            level: (end === undefined)
                ? { tierId: this.buffer.tierId }
                : { end, tierId: this.buffer.tierId },
        };
    }
}
/* One recording the recorder serves, from a hub's open to its end, and its place in the served tier's buffer, held at the keyframe its segment in
 * progress opens on.
 *
 * A recording opens at a keyframe its initialization segment is written from: at the buffer's head as it is served, or for a served tier on demand on a
 * buffer not yet ready, at the first keyframe the buffer opens on while it is ready, a keyframe whose units and description hold HEVC's parameter sets. Until
 * then it waits: its place holds no keyframe, a new description is its first and ends nothing, a keyframe a decoder cannot read is passed over, and its
 * length reads 0. A recording its serve leaves waiting holds the failsafe, one timer that ends it as failed `DELEGATE_CALL_TIMEOUT` after the hub's open
 * whatever its stream does, cleared at its opening and at its finish, which every end of a recording passes through. It carries the stream's sound where
 * Recording Audio Active reads on as it opens, and the setting's turn off ends that sound for the rest of the recording: each segment written from then
 * on, the one in progress among them, carries none, and the initialization segment already sent still declares the track.
 *
 * It cuts each segment at a keyframe, from the place on: at the first keyframe at or past the segment target from the opening one, or earlier at the last
 * keyframe once the segment would reach the cap, and a stretch between two keyframes that alone reaches the cap at the keyframe that closes it, with one
 * `segment-over-cap` problem. A segment leaves once the fragment holding its closing keyframe has ended and its sound is whole, at the open where the buffer holds it
 * so already and at a fragment's end after that: every sound timed inside it has arrived, or the newest picture stands `SOUND_WAIT` past its closing keyframe or
 * within `SOUND_WAIT` of the recording's longest reach, and a recording without sound waits for none. The sound a later fragment brings for a segment goes with it,
 * and a stream whose sound has stopped holds its segment back no further than the bound. The reach is read at each picture as well as at a fragment's end,
 * which keeps a held place out of the buffer's trim whatever a fragment's length. An end that drops the segment in progress drops a held segment with it,
 * and one that closes the segment in progress as it stands closes a held segment with what follows it. Each segment's sound is the sound timed from its opening
 * keyframe up to its closing one. Sound timed inside a segment already sent is dropped. The picture's decode times start at zero and run on by each sample's duration,
 * across a discontinuity and a short gap alike, which reads as the duration of the picture before it, and each segment's sound is placed against its
 * opening keyframe on the stream's own times. An unsettled sound lasts as long as its own packet says: the next segment's first sound stands where it ends
 * whatever the stream stated for it, and a run's lone sound whose length nothing tells, with no sound sent before it, is not written. Each track's decode
 * times on the recording rise as the stream's own do, which the stream reader holds within a run, and across a run's end.
 *
 * The end of a run closes the segment in progress as it stands, and so does an end the stream caused before the recording ends, the camera's source
 * stated away, a long gap or a new description that does not match, and the end the plugin's signal asks for, whose closed segment goes as the
 * recording's last fragment, marked as the end of the stream, queued at the place every segment takes. A recording whose plugin answered a signal holds
 * its registration on that signal from the telling of its start to its finish. The segment's sound ends at the least decode time the next run's first
 * sound can take on the recording, the picture's end on the sound's timescale: a sound standing there or after is left out, and the last sound carried
 * ends no later, since no later sample of the run follows it. Such a segment spans no more than the camera buffer's longest reach at the recording's
 * prebuffer, which a segment cut at a keyframe keeps within already, the buffer dropping a keyframe its newest picture reaches back past: its newest
 * picture's stand-in is cut to the time that reach leaves it, and a newest picture it leaves none is left out and counted as dropped. A segment under the
 * reach is written as it stands. A segment whose pictures span no time, a run's lone picture of no length before any picture's length is known, is not
 * sent, and the next run's first picture takes the decode time it would have held. After a run's end the recording carries on from the next keyframe the
 * buffer keeps, the lead-up a restart brings included, which means a clip can repeat video the restart hands over again and loses none, the repeat
 * standing in the clip's time like any other video. Its packets wait in a queue its iterable reads, the initialization segment first, each segment's
 * packet carrying the wall clock its first picture was taken at. The queue's octets, every video level's packets among them, are held to a limit of the
 * recording's own, `SERVED_RECORDINGS_CEILING`: a queue that passes it, the backlog of a hub that reads slowly, ends the recording as failed, as a
 * displacement of its place does, in the microtask after the turn that queued the packet, since a writer may still be inside its own step. An end the
 * recorder makes itself whose closing sent no last fragment ends its iterable with the end marker once a media segment has gone, and before any, the
 * recording waiting or opened on its initialization segment alone, with a throw naming the close's reason, which the recording stream turns into a close
 * to the hub. One whose closing sent the last fragment ends its iterable with nothing more once the level packets queued behind that fragment are read.
 *
 * Beside it the recording writes each recorded tier but the served one as a video level, telling each level of every run it opens, every segment it sends
 * and every end, and keeping the timeline the levels read: each run's opening keyframe and picture time, a mark of each of the run's keyframes, and how far
 * it has sent. Each level's packets go into its one queue behind the run's first segment. A level's throw outside its own buffer's step is that level's
 * alone. At the stream's close the recording ends every level and hands over each level packet its queue still holds, which the stream's aborted loop
 * leaves unread.
 */
class OpenRecording {
    keyframe;
    streamId;
    // The media segments sent, which the recording's end reports.
    segments = 0;
    buffer;
    // Reads Recording Audio Active as it stands, which decides at the recording's open whether it carries the stream's sound.
    sound;
    prebuffer;
    // What the recording opened on, absent while it waits.
    opened;
    routes;
    queue = [];
    // The octets the queue holds, which each packet adds as it is queued and takes away as it leaves, and whether a queue past the limit asked for the end.
    queuedOctets = 0;
    overflowed = false;
    // How the recording's iterable ends once its queue is read: with the end marker, with a throw of the close's reason, or with nothing more.
    finished;
    // The failsafe's timer, which ends a recording still waiting for its first keyframe, absent where the recording's serve armed none.
    failsafe;
    // Whether the recording has queued its last fragment. No end marker follows one, whatever ends the recording: an end made as that fragment is queued,
    // by a subscriber of a bare diagnostics channel that calls back into the camera against that channel's rule, is the one no caller's mark covers.
    lastSent = false;
    // The registration on the plugin's signal, which ends the recording as the signal aborts, absent where the plugin answered none.
    aborting;
    // Resolves the wait of the recording's iterable for its next packet.
    wake;
    // The decode time the stream's own times give the next picture the recording sends, in the picture's timescale, from zero at the recording's first.
    pictureTime = 0n;
    sequenceNumber = 1;
    // The durations a sample with none takes: the last its track sent, a sound's own before a segment's end bounds it.
    pictureDuration = 0;
    soundDuration = 0;
    // The stream's time in microseconds the last segment sent closed at, before which sound arriving later is dropped, and the samples the recording dropped.
    sentUpTo;
    droppedSamples = 0;
    // Whether the recording's stream has handed it a picture since it took its place at the hub's open, which a hub's TIMEOUT close reads.
    pictured = false;
    // The video levels written beside the recording, and the served timeline they read.
    levels;
    timeline;
    /* Makes a recording that waits until it opens, its place not yet taken, reaching by the served tier's prebuffer, with a level writer for each level's
     * buffer given, each waiting with it and reaching by its own tier's prebuffer: a level kept to the served tier's reach would be pressed past what its own
     * buffer keeps, and a trim of its place would end it for the rest of the recording.
     */
    constructor(buffer, { levels, prebuffer, routes, sound, streamId }) {
        this.timeline = new ServedTimeline(buffer);
        const carrier = {
            push: (packet) => {
                this.enqueue(packet);
                this.wake?.();
            },
            timeline: this.timeline,
        };
        this.buffer = buffer;
        this.levels = levels.map(level => new LevelWriter(level.buffer, { carrier, prebuffer: level.prebuffer, routes: level.routes }));
        this.prebuffer = prebuffer;
        this.routes = routes;
        this.sound = sound;
        this.streamId = streamId;
    }
    /* Opens the recording at a keyframe the buffer opens on, its initialization segment queued first and written from that keyframe, which carries the
     * parameter sets of a stream whose header holds none, as the buffer's readiness found in its head. The recording carries the stream's sound where
     * Recording Audio Active reads on as it opens, at the hub's open where the buffer is ready and otherwise at the keyframe it waits for, and the stream
     * describes a sound track.
     */
    open(head, video) {
        // The one place a waiting recording stops waiting, which is why the failsafe is cleared here: its fire carries no check of its own, and a timer left
        // standing would end a recording that has opened.
        clearTimeout(this.failsafe);
        const audio = this.sound()
            ? this.buffer.tracks?.audio
            : undefined;
        this.opened = {
            audio,
            longest: BigInt(longestReach(this.prebuffer)) * BigInt(video.timescale) / 1000n,
            video,
        };
        this.keyframe = head;
        this.enqueue({
            data: writeKeyframeInitializationSegment({ audio, keyframe: head.data, video }),
            isLast: false,
        });
        this.timeline.timescale = video.timescale;
        this.opensRun(head);
        this.wake?.();
    }
    // Sends the segments the buffer already holds whole, once the recording has begun.
    begin() {
        this.cut();
    }
    /* Ends the recording's sound at Recording Audio Active's turn off, for the rest of the recording whatever the setting reads later. Every step that cuts,
     * holds, closes or sends a segment reads the sound track the recording opened on, and with that track gone each segment written from then on, the one
     * in progress among them, carries no sound run and waits for none. A waiting recording is left to its open, which reads the setting as it stands then.
     */
    endSound() {
        if (this.opened?.audio !== undefined) {
            this.opened = { ...this.opened, audio: undefined };
        }
    }
    /* Arms the failsafe of a recording its serve leaves waiting, on one unreferenced timer: the start the open asked for is cut at the same delegate bound
     * from its call, imported and never copied, and a recording still waiting then has its fire take the recording's own route to the recorder's one end,
     * closed to the hub with a reason, since no media segment has left.
     */
    armFailsafe() {
        this.failsafe = setTimeout(() => this.routes.end('failed'), DELEGATE_CALL_TIMEOUT).unref();
    }
    /* Registers the end the plugin's signal asks for, on a signal that has not aborted. The end runs in the microtask after the abort, never inside it: the
     * listener is called inside the plugin's own `abort()`, and a plugin listening on the camera's channels can abort inside a step of the camera buffer,
     * where an end at once would finish the recording under that step, which is why the queue's ceiling defers its own end too. The registration is
     * disposed at the recording's finish, which every end passes, which means a signal that never aborts holds no listener of a recording that has ended.
     */
    endAtAbort(signal) {
        this.aborting = onAbort(signal, () => queueMicrotask(() => this.routes.aborted()));
    }
    // Whether the recording still waits for the keyframe it opens on.
    get waiting() {
        return this.opened === undefined;
    }
    /* What a hub's TIMEOUT close had not received of the recording: no media segment from one that opened, no keyframe a decoder can read from one still
     * waiting whose stream handed it a picture, and no picture from one still waiting whose stream handed it none. A recording that sent a media segment
     * names nothing, since the library cannot tell why the hub gave up.
     */
    get timeoutCause() {
        if (this.segments > 0) {
            return undefined;
        }
        if (!this.waiting) {
            return 'no-segment';
        }
        return this.pictured
            ? 'no-keyframe'
            : 'no-picture';
    }
    // The samples the recording dropped, which its end reports.
    get dropped() {
        return this.droppedSamples;
    }
    // The length in seconds of the media segments the recording counts, which its end reports: the durations of their pictures summed over the picture's
    // timescale, media time and never the wall time the recording stayed open, 0 for a recording that never opened.
    get seconds() {
        return (this.opened === undefined)
            ? 0
            : Number(this.pictureTime) / this.opened.video.timescale;
    }
    /* A recording holding no keyframe takes its place at the first the buffer keeps: a waiting recording opens there where the buffer is ready, a keyframe
     * a decoder cannot read passed over, its lead-up's first where the stream brings one, and an opened one carries on there after a run's end, the
     * lead-up a restart brings included. A clip can therefore repeat video the restart hands over again, and it loses none: the repeat stands in the clip's
     * time like any other video. Each later keyframe of an open run is marked on the levels' timeline. Sound timed inside a segment already sent is counted
     * as dropped.
     */
    taken(sample) {
        if (sample.track.medium === 'video') {
            this.pictured = true;
            if ((this.keyframe === undefined) && (sample === this.buffer.head)) {
                const video = this.buffer.tracks?.video;
                if (this.opened !== undefined) {
                    this.keyframe = sample;
                    this.opensRun(sample);
                }
                else if (this.buffer.ready && (video !== undefined)) {
                    this.open(sample, video);
                }
            }
            else if (sample.sync) {
                this.timeline.mark(sample);
            }
            // A place this picture brings within `SOUND_WAIT` of the reach sends what it can at this picture, with no wait for the fragment's end: the pictures
            // still to come in a fragment seconds long would otherwise carry a segment held for its sound into the buffer's trim, which ends the recording.
            if ((this.keyframe !== undefined) && pressed(this.keyframe, sample, this.prebuffer)) {
                this.cut();
            }
            return;
        }
        if ((this.opened?.audio !== undefined) && (this.sentUpTo !== undefined) && (sample.time < this.sentUpTo)) {
            this.droppedSamples++;
        }
    }
    fragmentEnd() {
        this.cut();
    }
    /* A new description of a track the recording carries that does not match ends the recording, since it would need a second initialization segment,
     * after the segment in progress closed as it stands and sent as its last fragment, written under the description the recording opened on while the
     * buffer still holds its run. The end is marked only where that close sent nothing. A waiting recording takes a new description as its first, and it
     * ends nothing.
     */
    describing(tracks) {
        const { opened } = this;
        if (opened === undefined) {
            return;
        }
        if (!matches(opened.video, tracks.video) || ((opened.audio !== undefined) && !matches(opened.audio, tracks.audio))) {
            const last = this.closeAsItStands(true);
            this.routes.end('failed', !last);
        }
    }
    // The end of a run closes the segment in progress as it stands, ends every level's run, and the recording waits for the next keyframe, which opens a run
    // each level begins again from.
    ending() {
        this.closeAsItStands();
        for (const level of this.levels) {
            level.guard(() => level.end('served-run-ended'));
        }
        this.timeline.end();
    }
    /* Closes the segment in progress as it stands, from the place's keyframe to the newest picture the buffer took, bounded at the longest reach, the sound
     * that would stand at or past the end of its sound dropped, which is why its last sound ends no later than its picture's end, and answers whether it
     * sent a segment. A close for the recording's end, `last`, sends it as the recording's last fragment, marked as the end of the stream. The call sends
     * nothing for a place that holds no keyframe. A segment whose pictures span no time is dropped whole, since a later run's first picture would take its
     * picture's decode time.
     */
    closeAsItStands(last = false) {
        const open = this.keyframe;
        if (open === undefined) {
            return false;
        }
        const { pictures: walked, sounds } = this.stretch(open);
        const { durations, pictures } = standing(walked, this.pictureDuration, this.tracks.longest);
        const span = durations.reduce((total, duration) => total + BigInt(duration), 0n);
        if (span === 0n) {
            this.droppedSamples += walked.length + sounds.length;
            this.keyframe = undefined;
            this.sentUpTo = undefined;
            return false;
        }
        const end = this.soundEnd(open, this.pictureTime + span);
        const carried = sounds.filter(({ decodeTime }) => decodeTime < end);
        this.droppedSamples += walked.length - pictures.length + sounds.length - carried.length;
        this.send({
            durations,
            end,
            last,
            overCap: segmentOctets(pictures, pictures.length, carried, carried.length) >= SEGMENT_CAP,
            pictures,
            sounds: carried,
        });
        return true;
    }
    displaced() {
        this.routes.end('failed');
    }
    /* Ends the recording's packets after the packets already queued, and gives up its place in the buffer, which falls back to its span at once. A marked
     * end, one the recorder makes itself whose own closing sent no last fragment, is read from what the hub has received once that closing has run: after a
     * media segment its packets end with the end marker, which a hub closes at once as an unexpected failure, leaving the fragment sent just before it
     * unjudged, and before any with the close `closeBeforeMedia` chooses by the end's outcome, since a hub leaves open a stream that sends the end marker and
     * no media segment, and the close frees it at once. An end not marked, a hub's own or one whose closing sent the recording's last fragment, adds nothing
     * after the packets queued. Every level ends with it, its last packets queued ahead of the finish, and gives its place up in the same turn.
     */
    finish(outcome, marked) {
        const sent = this.segments > 0;
        for (const level of this.levels) {
            level.guard(() => level.finish());
        }
        this.finished = {
            close: marked && !sent
                ? closeBeforeMedia(outcome)
                : undefined,
            marked: marked && sent && !this.lastSent,
        };
        // Every end of a recording passes here, which is why this one clear leaves no end with the failsafe standing, and this one disposal none with a
        // listener on the plugin's signal.
        clearTimeout(this.failsafe);
        this.aborting?.[Symbol.dispose]();
        this.keyframe = undefined;
        this.buffer.givePlaceUp(this);
        this.wake?.();
    }
    /* Takes every video level packet still to go at the stream's close, which the stream's loop leaves unread once its abort has run: each level ends as
     * the recording's end ends it, its fragment in progress closing as it stands with the pictures placed before the picture time sent through, and every
     * level packet the queue holds leaves it in order. A level's fragment that starts past the last served fragment the loop read is among them, which the
     * served recording keeps waiting and drops at its own end.
     */
    closeLevels() {
        for (const level of this.levels) {
            level.guard(() => level.finish());
        }
        const levels = [];
        const served = [];
        for (const packet of this.queue.splice(0)) {
            if (isLevelPacket(packet)) {
                levels.push(packet);
                this.queuedOctets -= packet.data.length;
            }
            else {
                served.push(packet);
            }
        }
        this.queue.push(...served);
        return levels;
    }
    /**
     * The recording's packets as the recording management reads them: each queued packet in turn, waiting for the next until the recording finishes or its
     * stream's signal aborts. A close never waits on the next segment.
     * @param signal - The stream's signal, which a close aborts.
     * @yields Each packet.
     * @throws HDSProtocolError naming the close's reason, once the queue is read, for an end the recorder made before any media segment went.
     */
    async *packets(signal) {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            // The registration comes off as the iterable ends, however it ends, and a signal that has aborted already wakes nothing, the loop returning first.
            const registration = __addDisposableResource(env_1, (signal === undefined)
                ? undefined
                : onAbort(signal, () => this.wake?.()), false);
            for (;;) {
                if (signal?.aborted === true) {
                    return;
                }
                const packet = this.queue.shift();
                if (packet !== undefined) {
                    this.queuedOctets -= packet.data.length;
                    yield packet;
                    continue;
                }
                if (this.finished !== undefined) {
                    const { close, marked } = this.finished;
                    if (close !== undefined) {
                        throw new HDSProtocolError(close);
                    }
                    if (marked) {
                        yield endMarker();
                    }
                    return;
                }
                await new Promise((resolve) => {
                    this.wake = resolve;
                });
                this.wake = undefined;
            }
        }
        catch (e_1) {
            env_1.error = e_1;
            env_1.hasError = true;
        }
        finally {
            __disposeResources(env_1);
        }
    }
    // What the recording opened on, which every step that cuts, closes or sends a segment reads: those steps start from the keyframe the place holds, and a
    // place holds one only once its recording has opened.
    get tracks() {
        return this.opened;
    }
    /* Queues a packet for the recording's iterable, a video level's or the served writer's, and counts its octets. A queue past the limit asks the
     * recording's end once, as failed, in the microtask after this turn: the writer that queued the packet, a level's or the served one, may still be inside
     * its own step, which an end at once would finish under it, and a stale end, the recording already ended by then, ends nothing at the recorder.
     */
    enqueue(packet) {
        this.queue.push(packet);
        this.queuedOctets += packet.data.length;
        if ((this.queuedOctets <= SERVED_RECORDINGS_CEILING) || this.overflowed || (this.finished !== undefined)) {
            return;
        }
        this.overflowed = true;
        queueMicrotask(() => this.routes.end('failed'));
    }
    // Sends each segment the buffer holds whole from the place on.
    cut() {
        for (let segment = this.closing(); segment !== undefined; segment = this.closing()) {
            this.send(segment);
        }
    }
    /* The segment the place opens that can leave now, if one can, by the keyframe cut every writer reads, sized with the sound timed before each keyframe:
     * closed at the first keyframe at or past the target, or at the last keyframe before the segment would reach the cap, or, for a stretch that alone
     * reaches the cap, at the keyframe that closes it. A segment whose closing keyframe arrived in a fragment that has not ended waits for that fragment's end,
     * and then for its sound: it leaves at the first fragment's end that finds every sound timed inside it arrived, or the newest picture standing
     * `SOUND_WAIT` past its closing keyframe, which bounds the wait of a stream whose sound has stopped, or within `SOUND_WAIT` of the recording's longest
     * reach, which `taken` reads at each picture too. The call keeps no state and arms no timer, reading the buffer's walk again each time, which is why a
     * held segment whose late sound takes it to the cap is cut by the cap's own rule at the next call. An end that drops the segment in progress drops a held
     * segment with it, and one that closes it as it stands closes a held segment with what follows it.
     */
    closing() {
        const open = this.keyframe;
        if (open === undefined) {
            return undefined;
        }
        const { pictures, sounds } = this.stretch(open);
        const { fragments } = this.buffer;
        let sounded = 0;
        // The octets of the segment closed before a picture, its sound the sound timed before that picture, which the cut asks of each keyframe in order and
        // then of the whole stretch.
        const octets = (count) => {
            const before = pictures.at(count)?.time ?? Infinity;
            while ((sounded < sounds.length) && (sounds[sounded].time < before)) {
                sounded++;
            }
            return segmentOctets(pictures, count, sounds, sounded);
        };
        const cut = keyframeCut(pictures, {
            octets,
            waits: ({ fragment }) => fragment >= fragments,
        });
        return (cut === undefined)
            ? undefined
            : this.segment(pictures, sounds, cut.closing, cut.overCap);
    }
    // The buffer's walk from a keyframe on, which a view's opening reads too, its sound left out of a recording without sound.
    stretch(open) {
        const walked = this.buffer.walk(open);
        return (this.tracks.audio === undefined)
            ? { pictures: walked.pictures, sounds: [] }
            : walked;
    }
    // The segment of the pictures before a closing keyframe, each at the duration the buffer settled, and the sound timed before it, once that sound is
    // whole, and none while the segment waits for it. Every cut at a keyframe returns through here, which is why one check serves each of them.
    segment(pictures, sounds, close, overCap) {
        const next = pictures[close];
        if (!this.soundWhole(pictures, sounds, next)) {
            return undefined;
        }
        const cut = pictures.slice(0, close);
        return {
            durations: pictureDurations(cut, this.pictureDuration),
            next,
            overCap,
            pictures: cut,
            sounds: sounds.filter(({ time }) => time < next.time),
        };
    }
    /* Whether the sound timed inside a segment cut at a keyframe is whole, read from the walk of its place, the segment's opening keyframe first: the
     * recording carries no sound, or the walk's newest sound is timed at or after the segment's closing keyframe, which means every sound timed before it has
     * arrived, a run's sound times rising in the order they arrive, or the walk's newest picture stands `SOUND_WAIT` or more past that keyframe, or within
     * `SOUND_WAIT` of the recording's longest reach from the opening keyframe. The bound sends the segment of a stream whose sound has stopped, or runs
     * further behind, with the sound that has arrived. The reach's clause keeps a held place out of the buffer's trim, which would end the recording:
     * `taken` reads it at each picture as well, which means a held segment leaves before pictures less than `SOUND_WAIT` apart can carry its place past
     * the reach, whatever a fragment's length.
     */
    soundWhole(pictures, sounds, close) {
        if (this.tracks.audio === undefined) {
            return true;
        }
        const [open] = pictures;
        const newest = pictures.at(-1);
        const heard = sounds.at(-1);
        return ((heard !== undefined) && (heard.time >= close.time))
            || (newest.time - close.time >= SOUND_WAIT)
            || pressed(open, newest, this.prebuffer);
    }
    /* Where a segment closed as it stands ends its sound, on the stream's sound ticks, at a run's end and at an end the stream caused alike: the least
     * decode time the next run's first sound can take on the recording, read back through this segment's own anchor. The next run's sound is anchored by
     * the same division from the recording's picture time at the end of this segment, and its first sound stands at or after the keyframe its segment opens
     * on, which means it takes no decode time on the recording below that picture time on the sound's timescale, rounded down, however each anchor rounds. A close
     * that ends the recording has no next run, and the same bound ends its last sound no later than its picture's end. A recording without sound carries
     * none to end, and reads it on the picture's own timescale.
     */
    soundEnd(open, pictureEnd) {
        const { timescale } = this.tracks.audio ?? this.tracks.video;
        return pictureEnd * BigInt(timescale) / BigInt(this.tracks.video.timescale) - this.soundOffset(open);
    }
    // How far a segment's sound stands on the recording from its stream's own decode times, on the sound's timescale: the recording's picture time at the
    // segment's opening keyframe less that keyframe's own decode time, divided toward zero.
    soundOffset(open) {
        const { timescale } = this.tracks.audio ?? this.tracks.video;
        return (this.pictureTime - open.decodeTime) * BigInt(timescale) / BigInt(this.tracks.video.timescale);
    }
    /* The duration a segment writes for a sound: the one the buffer settled, the distance to its track's next decode time, or for an unsettled sound, its
     * run's newest, the duration its own packet states, converted from Opus's clock to its track's timescale. The packet is read only here, for the few
     * sounds a segment carries unsettled, and one whose duration the voice reader cannot read keeps the buffer's stand-in, or the last its track sent.
     */
    durationOf({ data, duration = this.soundDuration, settled, track }) {
        if (!settled) {
            const stated = readOpusVoice(data).duration;
            if (stated > 0) {
                return Math.round(stated * track.timescale / OPUS_RATE);
            }
        }
        return duration;
    }
    /* Writes a segment and queues it with the wall clock its first picture was taken at: its picture from the recording's own decode time on at the
     * durations the segment carries, each sound's duration the one the buffer settled, the distance to its track's next decode time, or for a run's lone
     * sound that states none the last its track sent, and its sound placed against its opening keyframe on the stream's times, an unsettled sound lasting as
     * its packet states and the last sound of a segment closed as it stands ending no later than the segment's end. A run's lone sound whose length nothing
     * tells, neither the stream, its packet nor a sound sent before it, is dropped: every sound the recording writes lasts some time. The place moves to the
     * next segment's keyframe, or waits for the next keyframe after a segment a run's end closed as it stands, and the recording ends after a segment any
     * other end closes as it stands, which is queued marked last as its last fragment, as every segment is queued, the levels' gate opening behind it.
     */
    send({ durations, end, last = false, next, overCap, pictures, sounds }) {
        const [open] = pictures;
        const pictureTime = this.pictureTime;
        const offset = this.soundOffset(open);
        const timed = sounds.map(sound => ({
            own: this.durationOf(sound),
            sound,
        })).filter(({ own }) => own > 0);
        const video = [];
        const audio = [];
        for (const [index, { compositionOffset, data, sync }] of pictures.entries()) {
            video.push({
                compositionOffset,
                data,
                duration: durations[index],
                sync,
            });
        }
        this.pictureDuration = durations.at(-1);
        this.droppedSamples += sounds.length - timed.length;
        for (const [index, { own, sound }] of timed.entries()) {
            const { compositionOffset, data, decodeTime, sync } = sound;
            audio.push({
                compositionOffset,
                data,
                duration: (end !== undefined) && (index === timed.length - 1)
                    ? Math.min(own, Number(end - decodeTime))
                    : own,
                sync,
            });
            this.soundDuration = own;
        }
        this.enqueue({
            data: writeSegment({
                audio: (this.tracks.audio !== undefined) && (timed.length > 0)
                    ? {
                        decodeTime: timed[0].sound.decodeTime + offset,
                        samples: audio,
                    }
                    : undefined,
                sequenceNumber: this.sequenceNumber++,
                video: { decodeTime: pictureTime, samples: video },
            }),
            isLast: last,
            wallClock: this.buffer.takenAt(open),
        });
        this.lastSent ||= last;
        // The segment is counted and its pictures' time taken together, once it is queued: the length the end reports is that of the segments it counts. The
        // levels read the picture time sent through, and the run's first segment opens the gate their packets wait behind.
        this.pictureTime = pictureTime + BigInt(durations.reduce((total, duration) => total + duration, 0));
        this.timeline.sent(this.pictureTime);
        this.segments++;
        this.keyframe = next;
        this.sentUpTo = next?.time;
        if (overCap) {
            this.routes.capped();
        }
        for (const level of this.levels) {
            level.guard(() => level.servedSent());
        }
        this.wake?.();
    }
    // The place takes the keyframe a served run opens at, the levels' timeline opens there with a mark of each keyframe the buffer holds from it on, and each
    // level waiting begins where that run lets it.
    opensRun(keyframe) {
        this.timeline.opened(this.buffer.walk(keyframe).pictures.filter(({ sync }) => sync), this.pictureTime);
        for (const level of this.levels) {
            level.guard(() => level.servedOpened());
        }
    }
}
/**
 * The recorder of a camera that records from its camera buffer: the recording delegate its recording management serves a hub's recording through, from
 * the served tier, the best buffered recorded tier, or the best recorded tier where none is buffered, which alone decides a recording, and the driver of
 * the recording reason of each recorded tier's keeper, which holds the tier: a buffered tier while the user's switch allows recording and the camera is
 * in service, its accessory published and its source not stated away, and a tier on demand from a hub's open while a recording is open or Motion Detected
 * reads raised. Each keeper is raised in turn, the served tier's first where it is among them, and released alike. The recorder reads which keepers to
 * raise and release from its lists, each settled where the keepers are made, and the served tier's readiness and each level's reach from the settled
 * prebuffers.
 *
 * A buffered tier's recording reason follows the policy's `recordingInService`, recording allowed and the camera in service: read once as
 * {@link configure} subscribes it and raised when it reads true, raised at each move to true and released at each move to false, at a reset and at a
 * removal. A tier on demand has its recording reason raised by the open the recorder serves, after `recording-started` is told and while the recording
 * is still the open one, asking for each stream at once where its keeper waits to ask again, and the recorder releases it where no recording is open and
 * Motion Detected does not read raised: in a later turn after a recording's end, and at Motion Detected's fall, where it releases no buffered tier. A
 * move of `recordingInService` to false, a reset and a removal release every recorded tier. Neither the recording state nor a configuration reaches the
 * recorder through the delegate's calls, which do nothing.
 *
 * The recorder decides a hub's open once, through {@link admit}, before the recording management answers it, and each open it declines is refused in that
 * answer as busy: no stream opens and no recording event is told. An open on a camera out of service is refused with no problem, and where the served
 * tier is buffered one on a buffer that is not ready with one `recording-declined` problem. An open the recorder would serve asks the plugin's
 * shouldRecord, where it gives one, with the start `recording-started` would carry, before any stream of a tier on demand is asked for, and one it
 * declines, answering false or a signal that has aborted already, is refused with no problem, as is one whose call stopped the recorder whatever it
 * answered: the camera left service, even for a moment, recording was turned off, the camera was switched off or manually disabled, or the camera was
 * reset or removed. A signal it answers otherwise ends the recording as it aborts. An open it admits begins a recording once it is answered, told of
 * through `recording-started` with that same start, which yields an initialization segment of the picture and, unless Recording Audio Active reads off as
 * the recording opens, the sound, and then segments, those the buffer holds whole at once and each later one at the end of a fragment, once the fragment
 * holding its closing keyframe has ended and the sound timed inside the segment has arrived, or its newest picture stands `SOUND_WAIT` past that keyframe,
 * the bound on how long a stream whose sound has stopped holds a segment back, or within `SOUND_WAIT` of the buffer's longest reach, read at each picture
 * too, which keeps a held segment's place out of the buffer's trim whatever a fragment's length. A recording served from a tier on demand on a buffer that
 * is not ready waits through every failure of its stream for the stream's first decodable keyframe, its lead-up's where the stream brings one, and opens
 * on it, and the failsafe ends a recording still waiting `DELEGATE_CALL_TIMEOUT` after the hub's open, whatever its stream does. A recording served from a
 * buffered tier opens at once and never waits, which is why no failsafe is armed for it. Recording Audio Active turned off during a recording ends its
 * sound at once and for the rest of it, even where the setting turns on again, each segment written from then on carrying none, and turned on it takes
 * effect at the next recording.
 *
 * An admitted recording writes each recorded tier but the served one beside it as a video level from that tier's own buffer, video only and never sent to
 * a hub, which the recording stream hands to the served recording: a level begins at its first keyframe dated at or after the served run's opening
 * keyframe, less half its own picture, cuts its own segments by the served writer's keyframe rule, reaches by its own tier's prebuffer, is placed once on
 * the served picture timeline and carried on by its own decode times, joins when it can where its buffer is empty, unready, failing or not yet started
 * by a tier on demand, makes no admission decision and ends no recording, and each run of it that ends while its recording goes on is told on one
 * `level-ended` debug event naming its tier and its cause.
 *
 * A recording ends once, its `recording-ended` emitted as the end is decided: at the hub's acknowledgment or close, a close telling the reason the hub
 * named and a close with the reason TIMEOUT raising one `recording-timed-out` problem; at the recording stream's own close, HomeKit Camera Active turned
 * off closing it as not allowed ahead of the recorder's own stop, its connection staying full for the close wait or its loop failing, and at its
 * connection's close; and at an end the recorder makes itself: recording no longer allowed or the camera going out of service, a reset or a removal, a
 * long gap, a change of a carried track's description, a ceiling's trim past its place, a throw from its own reading of the buffer, which takes its place
 * off, its queue passing the camera's limit on recorded video, the failsafe's end of a recording still waiting, and the abort of the signal its plugin's
 * shouldRecord answered, in the microtask after the abort, or at once where the signal has aborted as the start's telling returns. An end the stream
 * caused, the camera's source stated away while recording is still allowed and the accessory published, a long gap or a change of a carried track's
 * description, and the end the plugin's signal asks for after the abort, close the segment in progress as it stands, as a run's end closes it, a segment
 * held for its sound with what follows it, and send it as the recording's last fragment, marked as the end of the stream, with nothing after it. Every
 * other end drops that segment, a held one with it, and every other end the recorder makes itself, one of those that finds no segment to send among
 * them, yields the end marker after a media segment, and before any, whatever the supply, a close naming a reason.
 *
 * Every listener hears a recording's start before its end. An end decided while `recording-started` is told, a stop or a factory reset made in one of
 * its listeners among them, keeps that moment for its debug event and any problem, and its `recording-ended` is told as the event returns, before
 * anything after it. A removal's end alone is told at once, since the controller drops its listeners before the event returns: the listeners of the
 * start after the one that removes the camera hear the end first.
 */
export class BufferRecorder {
    options;
    recording;
    /* The hold over the telling of a recording's start, set as `recording-started` is told and cleared as that telling returns: each end made meanwhile
     * leaves its `recording-ended` here, told in the order the ends were decided as the telling returns. One hold serves a telling begun inside another, a
     * recording served from a listener of the start, and the outermost telling tells what it kept.
     */
    hold;
    /* How many times the recorder has stopped: at each move of the policy's `recordingInService` to false, which the camera leaving service, recording
     * turned off and the camera switched off or manually disabled each make, at a reset and at a removal. An open compares its reading before the plugin's
     * call with its reading after it, within that one call alone: a stop inside the call refuses the open whatever the plugin answered, and the count is
     * never reset, since no reading outlives its call.
     */
    stops = 0;
    /**
     * Makes a recorder, which holds nothing until it is configured.
     * @param options - The recorder's options.
     */
    constructor(options) {
        this.options = options;
    }
    // The served tier as the recorder's sentences name it where they speak of its stream, its buffer or a segment of it.
    get servedName() {
        return this.tierName(this.options.served);
    }
    /**
     * Subscribes the policy's `recordingInService`, which at each move to false stops the recorder and then releases every recorded keeper's recording
     * reason, and raises the buffered keepers' reason at each move to true and now when the user's switch allows recording and the camera is in service
     * already. A keeper of a tier on demand is raised by a hub's open alone, and nothing here raises it. A move to false while `recordingPublished` still
     * reads true, recording allowed and the accessory published, is the camera's source stated away: the stop serves the segment in progress before the
     * recording's end, and every other move drops it. A keeper's raise calls the plugin's tierDemandStarted in the same turn, and a release calls what a
     * start registered, which means plugin code inside either can move `recordingInService`: each keeper is raised only while it reads true and released
     * only while it reads false, read at that keeper rather than once before the loop, which means a start that states the source away has no later keeper
     * raised, and a listener of the recording's end that turns recording on again inside the stop has none released. The move itself is read as it stands
     * rather than as the value told: a camera records each sensor through a recorder of its own, each subscribed in turn, and a listener of one recorder's
     * end can turn recording on again before the next recorder hears of the move to false. It subscribes Recording Audio Active too, whose turn off ends the
     * open recording's sound at once.
     */
    configure() {
        const { keepers, policy } = this.options;
        const raise = () => {
            for (const keeper of keepers.buffered) {
                if (policy.recordingInService()) {
                    keeper.raise('recording');
                }
            }
        };
        policy.subscribeDerivation('recordingInService', () => {
            if (policy.recordingInService()) {
                raise();
            }
            else {
                this.stop(policy.recordingPublished());
                for (const keeper of keepers.every) {
                    if (!policy.recordingInService()) {
                        keeper.release('recording');
                    }
                }
            }
        });
        // The setting turned off ends the open recording's sound for the rest of it, and turned on it takes effect at the next recording's open, which reads
        // it then. This listener lives on the policy, as the derivation's does, and goes with it when a removal disposes the policy.
        policy.subscribe('recordingAudioActive', (on) => {
            if (!on) {
                this.recording?.endSound();
            }
        });
        raise();
    }
    // The policy's recording state drives the keepers' recording reason, which is why the call does nothing.
    updateRecordingActive() {
        // Nothing to do.
    }
    // A camera that records from its buffer offers no configuration to select, and the call never comes.
    updateRecordingConfiguration() {
        // Nothing to do.
    }
    /**
     * Decides a hub's recording open, which the recording management asks before it answers the open: refused as busy while the camera is out of service,
     * where the served tier is buffered while its buffer is not ready, or where the plugin's shouldRecord answers false or a signal that has aborted, or its
     * call stopped the recorder, and otherwise admitted with the function that serves the recording from what the decision read, the signal the plugin
     * answered among it, and the route of the hub's own close of the stream.
     * The decision is made once and the recorder holds nothing until it is served, which means a declined open starts no stream of a tier on demand.
     * @param streamId - The hub's recording stream.
     * @returns The refusal, or the admission, its serving function and its route of the hub's close.
     */
    admit(streamId) {
        const { policy, prebuffer, reporter, sensorUUID, served, tierIds, tierTable } = this.options;
        // A camera out of service holds no tier, which is why its refusal comes first and raises no problem, the plugin having done nothing wrong.
        if (!policy.inService()) {
            return this.refused(streamId, 'the camera is out of service');
        }
        // The served tier's buffer alone decides the open: its readiness a buffered tier's decline's, and its keyframe and description the opening's.
        const tier = tierTable(sensorUUID)?.videoTiers.get(served)?.buffer;
        let opening;
        // A buffered served tier's ready buffer holds a picture's description and a keyframe at its head, which the recording opens on, its prebuffer the
        // served tier's own. A served tier on demand reads no readiness, since its recording waits for its stream.
        if (prebuffer > 0) {
            const video = tier?.tracks?.video;
            const head = tier?.head;
            if ((tier?.ready !== true) || (video === undefined) || (head === undefined)) {
                const cause = this.declinedCause(tier);
                reporter.problem({
                    cause,
                    kind: 'recording-declined',
                    level: 'warning',
                    sensorUUID,
                    sentence: this.declinedSentence(cause),
                    tierId: served,
                });
                return this.refused(streamId, 'the camera buffer is not ready');
            }
            opening = { head, video };
        }
        // The sensor's tier table stands from the camera's configuration on, which is why a camera in service finds the served tier's buffer.
        if (tier === undefined) {
            return this.refused(streamId, 'the camera holds no buffer of its served tier');
        }
        // The plugin is asked only once the library would record, with the start the recording-started event then carries, and its decline raises no problem,
        // since the plugin chose it. Plugin code inside the call can stop the recorder, taking the camera out of service even for a moment, turning recording
        // off, or resetting or removing the camera. The stop count is read around the call and such an open is refused whatever the answer. A signal that has
        // aborted already declines the open as false does, and any other the open carries to its serve.
        const start = { sensorUUID, streamId, tierIds };
        const stops = this.stops;
        const answer = this.options.consent(start);
        if (this.stops !== stops) {
            return this.refused(streamId, 'the recorder stopped during the plugin\'s shouldRecord');
        }
        if ((answer instanceof AbortSignal) && answer.aborted) {
            return this.refused(streamId, 'the plugin\'s shouldRecord answered a signal already aborted');
        }
        if (answer === false) {
            return this.refused(streamId, 'the plugin\'s shouldRecord declined it');
        }
        const pluginSignal = (answer instanceof AbortSignal)
            ? answer
            : undefined;
        // The recording the stream's serve makes, which the stream's close takes the last level packets from, whether or not the recorder has ended it.
        let recording;
        return {
            admitted: true,
            closing: () => recording?.closeLevels() ?? [],
            hubClosed: reason => this.closed(streamId, outcomeOf(reason), reason),
            levelRefused: (tierId, error) => {
                reporter.failure('library-failure', `The recording stream of stream ${streamId} refused a packet of the video level of ${this.tierName(tierId)}, and dropped it`, error, { sensorUUID, tierId });
            },
            serve: (signal) => {
                recording = this.serve({ opening, pluginSignal, start, tier });
                return recording.packets(signal);
            },
        };
    }
    /**
     * Serves a hub's recording from the served tier's buffer as {@link admit} decides it, for a caller that asks the delegate alone: the recording's packets
     * for an open it admits, each video level's packets among them, each marked by its `level`, and a throw of the refusal for one it refuses.
     * @param streamId - The hub's recording stream.
     * @param signal - The stream's signal, which a close aborts.
     * @returns The recording's packets, each video level's among them.
     * @throws HDSProtocolError carrying the refusal's reason, busy, for an open the recorder refuses.
     */
    handleRecordingStreamRequest(streamId, signal) {
        const admission = this.admit(streamId);
        if (!admission.admitted) {
            throw new HDSProtocolError(admission.reason);
        }
        return admission.serve(signal);
    }
    /* Serves an admitted recording. Where the served tier is buffered it opens at the keyframe the admission read at the buffer's head, takes its place
     * on the tier, is told of, raises each keeper of a tier on demand and begins. Where the served tier is on demand, and so is every recorded tier, it opens
     * at once at the head of a ready buffer, its stream running for a viewer or under keepRunning, and otherwise waits; it takes its place and is told of,
     * and only where it is still the open one once the event returns does it raise each keeper of a tier on demand, begin, and arm its failsafe where it
     * still waits. The event is told under the hold: an end a listener makes has its `recording-ended` told as the event returns, before anything after
     * it, and a removal's alone is told at once. The plugin's signal is read once the event returns and the held end is told, while the recording is still
     * the open one, ahead of every raise: a signal that has aborted by then, in a listener of the event among other places, ends the recording at once, no
     * keeper of a tier on demand raised, and any other is registered on the recording, which disposes it at its finish. Each raise asks for the tier's
     * stream at once, the served tier's first where it is on demand and then in the sensor's order, and comes after the event: a listener of the event runs
     * in the same turn and may stop the recorder, turning recording off or stating the source away, which would otherwise leave the tiers held out of
     * service, and a keeper's raise calls the plugin's tierDemandStarted in the same turn, which may end the recording as well. The open recording is read
     * at each keeper, and none is raised once the recording is no longer the open one. A buffered served tier's begin is read at no keeper: a recording
     * ended before it sends nothing. Each recorded tier but the served one is written beside the recording as a video level from its own buffer, reaching by
     * its own tier's prebuffer, each level's place taken with the recording's, which it begins once the recording has opened.
     */
    serve({ opening, pluginSignal, start, tier }) {
        const { policy, prebuffer, prebuffers, sensorUUID, served, tierIds, tierTable } = this.options;
        const { streamId } = start;
        const table = tierTable(sensorUUID);
        const levels = [];
        for (const tierId of tierIds) {
            const buffer = table?.videoTiers.get(tierId)?.buffer;
            if ((tierId !== served) && (buffer !== undefined)) {
                levels.push({
                    buffer,
                    prebuffer: prebuffers.get(tierId),
                    routes: this.levelRoutes(tierId),
                });
            }
        }
        const recording = new OpenRecording(tier, {
            levels,
            prebuffer,
            routes: {
                aborted: () => this.pluginAborted(recording),
                capped: () => this.capped(served),
                end: (outcome, marked = true) => {
                    this.end(recording, outcome, marked);
                },
            },
            sound: () => policy.recordingAudioActive,
            streamId,
        });
        if (opening !== undefined) {
            recording.open(opening.head, opening.video);
            this.recording = recording;
            this.takePlaces(tier, recording);
            this.tellStarted(start);
            this.listen(recording, pluginSignal);
            this.raiseOnDemand(recording);
            recording.begin();
            return recording;
        }
        const { head } = tier;
        const video = tier.tracks?.video;
        if (tier.ready && (head !== undefined) && (video !== undefined)) {
            recording.open(head, video);
        }
        this.recording = recording;
        this.takePlaces(tier, recording);
        this.tellStarted(start);
        this.listen(recording, pluginSignal);
        if (this.recording === recording) {
            this.raiseOnDemand(recording);
            recording.begin();
            // Plugin code runs inside the raise and may open the recording on a keyframe it writes inside its start, or end it, and either arms nothing.
            if ((this.recording === recording) && recording.waiting) {
                recording.armFailsafe();
            }
        }
        return recording;
    }
    // Tells of a recording's start under the hold, and then of each end the hold kept, where this telling opened the hold: a telling begun inside another
    // leaves the ends to the outermost. The dispatch throws nothing, each listener's throw caught in it.
    tellStarted(start) {
        const outermost = this.hold === undefined;
        this.hold ??= [];
        this.options.started(start);
        if (outermost) {
            this.tellHeld();
        }
    }
    // Clears the hold and tells of each end it kept, in the order the ends were decided.
    tellHeld() {
        const ends = this.hold ?? [];
        this.hold = undefined;
        for (const end of ends) {
            this.options.ended(end);
        }
    }
    /* Reads the plugin's signal as a recording's start has been told, while the recording is still the open one: a signal that has aborted by then ends it
     * at once as aborted, marked and its segment in progress dropped, before any keeper of a tier on demand is raised, and any other is registered on the
     * recording. Nothing registers at the admission, where an open refused after it or never served would leave a listener on the signal for good.
     */
    listen(recording, signal) {
        if ((signal === undefined) || (this.recording !== recording)) {
            return;
        }
        if (signal.aborted) {
            this.end(recording, 'aborted', true);
            return;
        }
        recording.endAtAbort(signal);
    }
    /* Ends a recording as its plugin's signal asked, in the microtask after the abort, through the reporter's guard as the library's failure, since the
     * abort is the plugin's own call and a throw out of the end would otherwise be an uncaught exception. A recording that is no longer the open one is left
     * as it is before anything is closed, since the close of a segment reads the open recording, which by this microtask can be a later one. The open one
     * ends as the long gap's end does, its segment in progress sent as its last fragment and the end marked only where none was sent.
     */
    pluginAborted(recording) {
        const { reporter, sensorUUID, served } = this.options;
        reporter.guard('library-failure', () => {
            if (this.recording !== recording) {
                return;
            }
            const last = this.closeSegment();
            this.end(recording, 'aborted', !last);
        }, `The recording of stream ${recording.streamId} of ${this.servedName} failed to end as its plugin's signal aborted`, { sensorUUID, tierId: served });
    }
    // Raises the recording reason of each keeper of a tier on demand, asking for its stream at once, while the recording given is still the open one, read
    // at each keeper: plugin code inside a raise can end the recording, and no later keeper is then raised.
    raiseOnDemand(recording) {
        for (const keeper of this.options.keepers.onDemand) {
            if (this.recording === recording) {
                keeper.raiseNow('recording');
            }
        }
    }
    // Takes a recording's place in the served tier's buffer and each level's place in its own, in the same turn.
    takePlaces(tier, recording) {
        tier.takePlace(recording);
        for (const level of recording.levels) {
            level.takePlace();
        }
    }
    // A tier as the recorder's sentences name it where they speak of one stream, its buffer or a segment of it.
    tierName(tierId) {
        return `the video tier ${tierId} of the video sensor "${this.options.sensorUUID}"`;
    }
    // Raises the problem of a segment whose stretch from one keyframe to the next reached the cap, naming the tier whose segment it is.
    capped(tierId) {
        const { reporter, sensorUUID } = this.options;
        reporter.problem({
            kind: 'segment-over-cap',
            level: 'warning',
            sensorUUID,
            sentence: `The recording of ${this.tierName(tierId)} sent a segment whose stretch from one keyframe to the next reached the cap of ${SEGMENT_CAP} `
                + 'octets on an uploaded segment: it left as it stood.',
            tierId,
        });
    }
    // What a level writer reaches in the recorder, each naming its tier: the problem of a fragment that reached the cap, the debug event of a run that ended
    // while its recording goes on, and the failure of its own reading.
    levelRoutes(tierId) {
        const { reporter, sensorUUID } = this.options;
        const name = this.tierName(tierId);
        return {
            capped: () => this.capped(tierId),
            ended: (cause) => {
                reporter.debug(BUFFER_RECORDER_DEBUG, 'level-ended', () => ({
                    cause,
                    sensorUUID,
                    sentence: `The video level of ${name} ended its run while its recording goes on: ${LEVEL_ENDS[cause]}.`,
                    tierId,
                }));
            },
            failed: (error) => {
                reporter.failure('library-failure', `The video level of ${name} failed to write its recording, and writes no more of it`, error, { sensorUUID, tierId });
            },
        };
    }
    /**
     * Ends the recording the hub acknowledged, and does nothing for one already ended.
     * @param streamId - The hub's recording stream.
     */
    acknowledgeStream(streamId) {
        this.closed(streamId, 'ended');
    }
    /**
     * Ends the recording a close names, by the close's reason, and does nothing for one already ended. The library's own closes and the connection's reach
     * the recorder here, and the end they make carries no reason, while a hub's own close of an admitted stream takes the admission's route, whose end
     * carries the reason the hub named.
     * @param streamId - The hub's recording stream.
     * @param reason - The close's reason, absent for the connection's close.
     */
    closeRecordingStream(streamId, reason) {
        this.closed(streamId, outcomeOf(reason));
    }
    /**
     * Ends a recording that has opened at the long gap, after its segment in progress closed as it stands and sent as its last fragment, which the served
     * tier's keeper alone tells of once the long-gap time passes since the last picture it read from the tier's buffer, while the buffer still holds the
     * run. That order rests on the keeper reading each picture first, inside the buffer's take and before the tier's demand moves its own clock on, and on a
     * reconnect telling each keeper before each tier table: at the deadline the keeper's clock and the demand's share, the gap is told before the demand's
     * end empties the buffer. A recording that still waits is left waiting, since it has sent no video a gap could describe, and its failsafe ends it at its
     * own time.
     */
    lapsed() {
        const { recording } = this;
        if ((recording === undefined) || recording.waiting) {
            return;
        }
        const last = this.closeSegment();
        this.end(recording, 'gap', !last);
    }
    /**
     * Takes each edge of Motion Detected, which the camera's one listener hands the recorder: its fall releases the recording reason of each keeper of a
     * tier on demand where no recording is open, and a buffered keeper's is never released here. A fall while a recording is open does nothing, the end of
     * that recording reading Motion Detected later.
     * @param detected - Whether Motion Detected now reads raised.
     */
    motionChanged(detected) {
        if (!detected && (this.recording === undefined)) {
            this.release(this.options.keepers.onDemand);
        }
    }
    /**
     * Ends an open recording as cancelled, dropping its segment in progress, and releases every recorded keeper's recording reason, at a factory reset.
     */
    reset() {
        this.stop();
        this.release(this.options.keepers.every);
    }
    // A removal ends the recorder as a factory reset does, and tells at once of an end the hold keeps: the controller drops its listeners before the
    // telling of the start returns, which means the listeners of that start after the one that removes the camera hear the end first.
    [Symbol.dispose]() {
        this.reset();
        this.tellHeld();
    }
    /* Recording is no longer allowed or the camera went out of service, or the camera resets or is removed: the stop is counted and an open recording ends
     * as cancelled, after its segment in progress closed as it stands and sent as its last fragment where the camera's source alone took the camera out of
     * service, and without it at every other stop. The caller releases the keepers' recording reason after the stop: the buffer still holds the run as the
     * segment closes.
     */
    stop(sourceAway = false) {
        this.stops++;
        const last = sourceAway && this.closeSegment();
        this.end(this.recording, 'cancelled', !last);
    }
    /* Closes the open recording's segment in progress as it stands and sends it as the recording's last fragment, marked as the end of the stream, and
     * answers whether it sent one, sending nothing where no recording is open. An end the stream caused, the camera's source stated away, a long gap or a
     * changed description, and the end the plugin's signal asks for send that segment, which means the recording keeps the event's last seconds and a hub
     * judges the fragment it ends on, and the end that follows is marked only where nothing was sent. Every other end the recorder makes, one the user or
     * HomeKit asked for among them, drops that segment. The source's, the gap's and the signal's closes run here, through the reporter's guard as the
     * library's failure, since the keeper calls the gap's end from a timer with no guard of its own and the stop runs inside the recompute a statement of
     * the source makes: a throw raises one library-failure problem and sends nothing, and the caller goes on to end the recording with its marker, without
     * that segment. A changed description's close runs inside the buffer's own guarded step.
     */
    closeSegment() {
        const { recording } = this;
        if (recording === undefined) {
            return false;
        }
        const { reporter, sensorUUID, served } = this.options;
        let last = false;
        reporter.guard('library-failure', () => {
            last = recording.closeAsItStands(true);
        }, `The recording of ${this.servedName} failed to close its segment in progress and ends without that segment`, { sensorUUID, tierId: served });
        return last;
    }
    // Releases the recording reason of each keeper given, in the order of its list.
    release(keepers) {
        for (const keeper of keepers) {
            keeper.release('recording');
        }
    }
    // Ends the open recording a close names, with the reason a hub's own close named, and does nothing for a stream that names no open recording.
    closed(streamId, outcome, reason) {
        const { recording } = this;
        if (recording?.streamId === streamId) {
            this.end(recording, outcome, false, reason);
        }
    }
    /* Ends a recording once, while it is the open one: its packets finish, its place is given up in the same turn, and its end is told as it is decided,
     * but for an end made while its start is told, whose telling alone the hold keeps, everything else running at once. The reason a hub's own close
     * named is carried on the debug event and the event alike, and every other end carries no reason. A hub's close with the reason TIMEOUT raises one
     * recording-timed-out problem before the end is told, and a close of a recording already ended raises none, since it ends nothing.
     */
    end(recording, outcome, marked, reason) {
        if ((recording === undefined) || (recording !== this.recording)) {
            return;
        }
        const { ended, reporter, sensorUUID, served, tierIds } = this.options;
        const { dropped, seconds, segments, streamId } = recording;
        const named = (reason === undefined)
            ? {}
            : { reason };
        this.recording = undefined;
        recording.finish(outcome, marked);
        reporter.debug(BUFFER_RECORDER_DEBUG, 'recording-ended', () => ({
            dropped,
            outcome,
            ...named,
            seconds,
            segments,
            sensorUUID,
            sentence: `The recording of stream ${streamId} ended ${outcome} after ${counted(segments, 'segment')}, ${seconds.toFixed(3)} seconds long, `
                + `${dropped} of its samples dropped.`,
            streamId,
            tierIds,
        }));
        if (reason === HDSProtocolSpecificErrorReason.TIMEOUT) {
            const cause = recording.timeoutCause;
            const caused = (cause === undefined)
                ? {}
                : { cause };
            reporter.problem({
                ...caused,
                kind: 'recording-timed-out',
                level: 'warning',
                sensorUUID,
                sentence: `A hub closed the recording of stream ${streamId} of ${this.servedName} with the reason TIMEOUT after ${counted(segments, 'segment')}.`,
                tierId: served,
            });
        }
        const told = {
            outcome,
            ...named,
            segments,
            sensorUUID,
            streamId,
            tierIds,
        };
        if (this.hold === undefined) {
            ended(told);
        }
        else {
            this.hold.push(told);
        }
        /* Where the camera records a tier on demand, the end releases the recording reason of each keeper of such a tier in a later turn, where no recording
         * is open and Motion Detected does not read raised then, as the keeper releases a failed join, and every buffered keeper keeps its reason, its
         * prebuffer and its stream. The later turn keeps the release out of the buffer's own step: a recording whose description changes ends inside the
         * plugin's write, and a release there would end the demand and release the plugin's registrations inside that write.
         */
        const { keepers, motion } = this.options;
        if (keepers.onDemand.length > 0) {
            queueMicrotask(() => {
                if ((this.recording === undefined) && !motion()) {
                    this.release(keepers.onDemand);
                }
            });
        }
    }
    // Answers an open the recorder refuses, after one debug event naming the cause it read, since a refused open makes no stream and writes none of a
    // stream's lines.
    refused(streamId, cause) {
        this.options.reporter.debug(BUFFER_RECORDER_DEBUG, 'recording-refused', () => ({
            cause,
            sentence: `Refusing the recording of stream ${streamId} as busy: ${cause}.`,
            streamId,
        }));
        return REFUSED;
    }
    // Why an open is declined: a stream whose head keyframe a decoder cannot read, or a buffer still filling.
    declinedCause(tier) {
        const video = tier?.tracks?.video;
        const head = tier?.head;
        return (video !== undefined) && (head !== undefined) && !decodable(head.data, video.parameterSets)
            ? 'undecodable-keyframe'
            : 'buffer-filling';
    }
    // The sentence of a declined open, read from its cause: a keyframe a decoder cannot read is named in the words of the demand's own stream-fault problem.
    declinedSentence(cause) {
        const why = (cause === 'undecodable-keyframe')
            ? 'its stream carries a keyframe without its video, sequence and picture parameter sets, in its sample or its initialization segment'
            : `its camera buffer does not yet hold the prebuffer of ${counted(this.options.prebuffer, 'millisecond')}`;
        return `HAP-NodeJS declined a hub's recording of ${this.servedName}, because ${why}.`;
    }
}
//# sourceMappingURL=BufferRecorder.js.map