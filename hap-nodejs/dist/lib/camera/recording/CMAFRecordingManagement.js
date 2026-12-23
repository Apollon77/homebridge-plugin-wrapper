import { X509Certificate } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Characteristic } from '../../Characteristic.js';
import { HAPStatus } from '../../HAPServer.js';
import { RecordingProvisioning } from '../../model/RecordingProvisioning.js';
import { Service } from '../../Service.js';
import { CommandQueue } from '../../util/commandQueue.js';
import { counted } from '../../util/counted.js';
import { DisposableStack } from '../../util/disposableStack.js';
import { errorMessage } from '../../util/errors.js';
import { guardedUpdate } from '../../util/guardedUpdate.js';
import { HapStatusError } from '../../util/hapStatusError.js';
import { libraryVersion } from '../../util/libraryVersion.js';
import { distance, ntpSpan, wallClockOf } from '../../util/ntp.js';
import { RepeatedWarning } from '../../util/repeatedWarning.js';
import { BufferActivity, BufferEventCommandType, BufferUploadCommandType, BufferUploadStopAction, CameraBufferEventType, CMAFError, decodeBufferActivityCommandRequest, decodeBufferEventCommandRequest, decodeBufferUploadCommandRequest, decodeCameraRecordingPublishingPoint, encodeBufferEventCommandResponse, encodeBufferUploadCommandResponse, encodeCameraRecordingPublishingPoint, } from '../capabilities/cameraBuffer.js';
import { decodeCameraClientCertificateRequest, decodeCameraClientCSRRequest, decodeCameraKey, encodeCameraClientCertificateRequest, encodeCameraClientCertificateStatus, encodeCameraClientCSRResponse, encodeCameraKeyID, } from '../capabilities/provisioning.js';
import { CAPABILITY_KEY_PREFIX } from '../capabilityKeys.js';
import { debugChannel } from '../diagnostics/debugChannels.js';
import { splitFragment, splitInitialization } from '../mp4/mp4TrackSplit.js';
import { wireControlPoint } from '../session/controlPoint.js';
import { CameraEventQueue, SKIP_AHEAD } from './CameraEventQueue.js';
import { ClipTrack, closingMediaPlaylist, codecsOf, CONTENT_TYPES, EXTINF_DURATION_HEADER, extinfDuration, FIRST_SEGMENT, initializationPath, mediaPlaylistPath, MULTIVARIANT_PLAYLIST, multivariantPlaylist, openingMediaPlaylist, segmentPath, sessionFolder, VIDEO_TRACK_OF_QUALITY, } from './clipPackaging.js';
import { contentKeyOf, keyAttributes, seal, sealStart } from './clipSealing.js';
import { IngestError, IngestSession, parsePublishingPointURL } from './IngestSession.js';
import { SERVED_RECORDING_GRACE } from './ServedRecording.js';
import { createSigningRequest } from './signingRequest.js';
const CMAF_RECORDING_DEBUG = debugChannel('HAP-NodeJS:Camera:CMAFRecording');
const PROVISIONING_DEBUG = debugChannel('HAP-NodeJS:RecordingProvisioning');
// A certificate counts as needing an update from this long before its end, and the status is checked again this often while the camera runs.
const RENEWAL_WINDOW = 7 * 24 * 60 * 60 * 1000;
const DAILY = 24 * 60 * 60 * 1000;
// A restored sequence mark at or past this reads as absent, and a queue built from it cannot wrap past 2^64.
const MARK_LIMIT = 2n ** 64n - 2n * SKIP_AHEAD;
// A clip mark restored when the accessory hands its context is raised by this margin. A number whose save was lost is not used again.
const CLIP_MARK_MARGIN = 16n;
// A clip repeats an object, in a new ingest session, at most this often and this long after its failure, and only for a failure a repeat can cure: a
// 4xx or a refused credential will not change on a repeat.
const MAX_REPEATS = 2;
const REPEAT_DELAY = 1000;
const REPEATED_ERRORS = new Set([
    CMAFError.HTTP_INTERNAL_SERVER_ERROR,
    CMAFError.HTTP_SERVICE_UNAVAILABLE,
    CMAFError.REQUIRES_RETRY,
    CMAFError.NO_RESPONSE,
    CMAFError.TIMEOUT,
    CMAFError.CONNECTION_FAILED,
]);
// The answer to an object the folder already holds.
const ALREADY_REPORTED = 208;
// A chain's Session IDs answer this long once every clip of the chain has ended with no next clip pending, a hub's late Stop or repeated Start answered
// as its clip was.
const ENDED_TAIL = 60 * 1000;
// The longest span a clip's media covers on the hub's timeline, the five minutes Apple states for a CMAF session, as an NTP span: a clip ends itself
// before the fragment that would end past it and carries the recording on in the next clip.
const CLIP_SPAN_LIMIT = 300n << 32n;
// The NTP units of a millisecond, a second's 2^32 over 1000, which reads a span of the hub's timeline in milliseconds.
const NTP_MILLISECOND = 2 ** 32 / 1000;
// A hub clears a part of the package by writing no bytes to its characteristic.
const CLEAR = Symbol('clear');
// The services in the order they are built and a camera's service map holds them.
const SERVICE_PARTS = ['buffer', 'key', 'certificate'];
// The status's parts the hubs read: the entry is whole when it holds a credential, a Camera Key and a publishing point.
function isWhole(entry) {
    return entry.credential !== undefined && entry.cameraKey !== undefined && entry.publishingPoint !== undefined;
}
// The readiness an entry gives, its content key derived once here rather than at each clip's open.
function readinessOf({ cameraKey, credential, publishingPoint }) {
    if (credential === undefined || publishingPoint === undefined) {
        return { kind: 'unprovisioned' };
    }
    if (cameraKey === undefined) {
        return { kind: 'keyless' };
    }
    try {
        return {
            contentKey: contentKeyOf(cameraKey),
            credential,
            kind: 'ready',
            point: publishingPoint,
        };
    }
    catch (error) {
        return {
            kind: 'unusable',
            reason: errorMessage(error),
        };
    }
}
// The words each such end is told in.
const CLIP_LEVEL_ENDS = {
    'later-recording': 'the clip resumed on a later recording',
    'past-bound': 'its next segment would end past five minutes',
};
/* A clip's tracks, made once when its multivariant playlist is first due, from the first fragment it requested: the served tier's video track first, then
 * each video level whose run is open on that fragment's recording, its initialization segment held, by its tier's quality from Highest to Low, which is
 * the order of the qualities' values, then the audio track where the served run's stream states sound. Each video track is named by its tier's quality
 * and states its tier's bit rates, and the audio track the sound's. A level whose run is not open then is never waited for, and one open with no segment
 * closed yet is listed all the same, which is why every clip after a cut carries each level open at its multivariant playlist.
 */
function trackListOf({ recording, run, tracks }, { served, sound, tiers }) {
    const picture = tracks.find(({ medium }) => medium === 'video');
    const audio = tracks.find(({ medium }) => medium === 'audio');
    const levels = Array.from(recording.levels.values(), runs => runs.at(-1))
        .filter(({ settled }) => settled !== Infinity)
        .sort((one, other) => tiers.get(one.tierId).quality - tiers.get(other.tierId).quality);
    const stateOf = (track) => ({
        ...track,
        closingSent: false,
        initializations: 0,
        openingSent: false,
        repeats: 0,
        segments: [],
    });
    const video = [
        {
            entry: run.sampleEntries.get(picture.id),
            first: { initialization: picture.initialization, run },
            source: { kind: 'served', medium: picture.medium },
            tierId: served,
        },
        ...levels.map(level => ({
            entry: level.sampleEntries.get(level.video.id),
            first: { initialization: level.initialization },
            source: {
                ended: false,
                kind: 'level',
                next: 0,
                recording,
                run: level,
            },
            tierId: level.tierId,
        })),
    ];
    return [
        ...video.map(({ tierId, ...track }) => {
            const { average, peak, quality } = tiers.get(tierId);
            return stateOf({
                ...track,
                figures: { average, peak },
                medium: 'video',
                name: VIDEO_TRACK_OF_QUALITY[quality],
            });
        }),
        ...(audio === undefined
            ? []
            : [
                stateOf({
                    entry: run.sampleEntries.get(audio.id),
                    figures: { average: sound, peak: sound },
                    first: { initialization: audio.initialization, run },
                    medium: audio.medium,
                    name: ClipTrack.audio,
                    source: { kind: 'served', medium: audio.medium },
                }),
            ]),
    ];
}
// A served track's segment's duration in seconds: a video segment's the fragment's own duration on its timescale, by which the fragment is placed, and any
// other its run's duration on its own timescale. A run with no duration is a failure of the clip's own, which the recorder never serves.
function secondsOf(fragment, track) {
    if (track.medium === 'video') {
        return Number(fragment.timescaleDuration) / track.timescale;
    }
    const duration = fragment.runs.find(({ trackId }) => trackId === track.id)?.duration;
    if (duration === undefined) {
        throw new Error(`A served fragment holds a run of track ${track.id} with no duration.`);
    }
    return Number(duration) / track.timescale;
}
/* The next object a fragment owes its clip, walking the clip's tracks in their order: for a served track whose run the fragment carries, its segment of it
 * not yet answered, that track's later initialization segment before it where the fragment's run is not the one its last came from, or, where the
 * fragment's bytes are gone, the gap in its place of that segment's seconds with no initialization segment before it; for a level, its next segment
 * hanging from the fragment or the gap in its place; or none once every such segment is answered or listed. The walk cuts no segment and reads whether the
 * record still holds its bytes, never the bytes, because release takes it at every lane's turn: a served segment is cut when its own lane takes it. A lane
 * never walks while its object is in flight, which is why a segment in flight whose bytes the ceiling released reads as a gap only to another lane, which
 * lists nothing and holds the fragment until the segment's own lane has its answer. A level's segments are read from its run as it stands, which is why one
 * that has not arrived yet is not owed until it does: what holds the fragment until then is its settled mark, read by settledFor. What of a level the
 * walk leaves out, it tells its clip.
 */
function owedOf(read, tracks, pastBound, leftOut) {
    for (const track of tracks) {
        const { source } = track;
        if (source.kind === 'level') {
            const owed = levelOwed(read, track, source, pastBound, leftOut);
            if (owed !== undefined) {
                return owed;
            }
            continue;
        }
        const split = servedTrackOf(read, source.medium);
        if ((split === undefined) || read.answered.has(track)) {
            continue;
        }
        if (read.fragment.bytes === undefined) {
            return {
                kind: 'gap',
                read,
                seconds: secondsOf(read.fragment, split),
                track,
            };
        }
        return read.run === track.sentRun
            ? { kind: 'served', read, track }
            : {
                initialization: split.initialization,
                kind: 'initialization',
                run: read.run,
                track,
            };
    }
    return undefined;
}
// The run's track of a medium whose run a fragment carries, by the fragment's own runs: the one track of a run of one track always, and a track the run
// does not hold never.
function servedTrackOf({ fragment, tracks }, medium) {
    const track = tracks.find(candidate => candidate.medium === medium);
    return (track !== undefined) && ((tracks.length === 1) || fragment.runs.some(({ trackId }) => trackId === track.id))
        ? track
        : undefined;
}
// A served track's segment of a fragment, cut for that track alone from the fragment's bytes as they stand, which its walk read present in this same turn.
// A cut that answers none is a failure of the clip's own, which the fragment's runs and its traf boxes, read from one moof, rule out.
function servedSegment(read, medium) {
    const { fragment, tracks } = read;
    const track = servedTrackOf(read, medium);
    const segment = splitFragment(fragment.bytes, tracks, fragment.runs, track.id);
    if (segment === undefined) {
        throw new Error(`A served fragment holds no run of track ${track.id}, which its runs name.`);
    }
    return {
        parts: segment.parts,
        seconds: secondsOf(fragment, track),
    };
}
/* A level's next segment hanging from a fragment, its bytes read from the level's run as it stands and its seconds its own run's duration on the level's
 * timescale, or the gap in its place of those seconds where the served recordings let that segment go before it was sent, its record in the run holding
 * no bytes. The walk writes nothing for a gap: the level's own lane lists it, and every other lane reads it as owed, which holds the fragment, as owedOf
 * states of a segment of any track in flight. The fragments of the run that hang from a fragment before this one lie outside the clip, before its
 * first fragment or skipped between a pause and a resume, and are passed over, lost or not, and one that ends past this fragment's start, reaching into
 * the clip, is told as it is passed. The level ends in the clip, the segments it sent and the gaps it listed in its closing playlist and no other track
 * changed, where the clip reads a recording other than its run's, which a resume on a later recording brings, and where its next segment would end past
 * the clip's bound, lost or not, which leaves that segment in no clip, each end told as it is made. The walk reads an ended level first, from any lane's
 * walk and from the release alike, which is why each end is told once.
 */
function levelOwed(read, track, level, pastBound, leftOut) {
    if (level.ended) {
        return undefined;
    }
    const { index, place } = read.fragment;
    if (read.recording !== level.recording) {
        level.ended = true;
        leftOut.ended(level, 'later-recording');
        return undefined;
    }
    const { fragments, video } = level.run;
    while ((level.next < fragments.length) && (fragments[level.next].hangsFrom < index)) {
        const passed = fragments[level.next];
        if (distance(place, levelEnd(read, passed, video.timescale)) > 0n) {
            leftOut.passed(level, passed);
        }
        level.next++;
    }
    const fragment = fragments.at(level.next);
    if ((fragment === undefined) || (fragment.hangsFrom !== index)) {
        return undefined;
    }
    if (pastBound(levelEnd(read, fragment, video.timescale))) {
        level.ended = true;
        leftOut.ended(level, 'past-bound');
        return undefined;
    }
    const seconds = Number(fragment.timescaleDuration) / video.timescale;
    if (fragment.bytes === undefined) {
        return {
            kind: 'gap',
            read,
            seconds,
            track,
        };
    }
    return {
        kind: 'segment',
        read,
        segment: {
            parts: [fragment.bytes],
            seconds,
        },
        track,
    };
}
// Where a level's fragment ends on the hub's timeline: the place of the served fragment it hangs from, moved by the distance from that fragment's decode
// time to the level fragment's end, each read on its own timescale, a level's decode times standing on the served picture timeline.
function levelEnd({ fragment, run }, { decodeTime, timescaleDuration }, timescale) {
    const served = fragment.runs.find(({ trackId }) => trackId === run.video.id).baseMediaDecodeTime;
    return BigInt.asUintN(64, fragment.place + ntpSpan(decodeTime + timescaleDuration, BigInt(timescale)) - ntpSpan(served, BigInt(run.video.timescale)));
}
// Whether a fragment is settled for every level of a clip's tracks, every segment of each level that hangs from it then arrived: the level has ended in
// the clip, or its run has passed the fragment's end or ended, its mark then past the fragment's index.
function settledFor({ fragment }, tracks) {
    return tracks.every(({ source }) => (source.kind === 'served') || source.ended || (source.run.settled > fragment.index));
}
// Moves a track past its segment of a fragment, answered or listed as a gap: a served track is marked answered for the fragment, and a level's run moves to
// its next fragment, the one then owed.
function passSegment({ read, track }) {
    if (track.source.kind === 'level') {
        track.source.next++;
    }
    else {
        read.answered.add(track);
    }
}
// Why a session a clip could not send on ended: idle, with none of its objects lost, or with its one failure, which finish rejects with.
async function sessionEnd(session) {
    try {
        await session.finish();
        return { kind: 'idle', session };
    }
    catch (error) {
        return { error, kind: 'failed', session };
    }
}
// A field of the User-Agent's comment: printable ASCII with the colons, semicolons and parentheses a field may not hold spaced out, runs of spaces
// collapsed, and `Unknown` when nothing is left.
function userAgentField(value) {
    const field = String(value ?? '').replace(/[^\x20-\x7E]|[():;]/g, ' ').replace(/ {2,}/g, ' ').trim();
    return field === ''
        ? 'Unknown'
        : field;
}
/* One clip session: a span of a served recording that a hub's Start or the camera's own cut opened, one link of the chain a hub's Session ID names,
 * uploaded as an HLS session folder under the clip number the camera allocated. The clip reads fragments from its reader as they arrive, before it knows
 * which it will send: it notices its recording's end, its unusability or its reader's end even while it waits on a verdict, and it holds each fragment as
 * its recording's record, whose bytes the served recordings can release before a track's lane takes its segment. It requests a fragment it read only once
 * that fragment is known to lie inside its window: the fragment its Start names at once, a later one once a Should Record verdict on it or on a fragment
 * after it arrives, or once a Stop puts it inside. A Should Not Record verdict on a fragment of its recording holds the clip at the fragment before that
 * one, and until its Stop it sends nothing past the hold whatever later verdicts read; a later rejection only lowers the hold, and a Stop that reaches past
 * it sends what it includes. A stop, once set, bounds the clip whatever later verdicts read, and its reader needs nothing past it: the clip still reads and
 * keeps the record of each fragment past it, which a later Stop can take in, and leaves its bytes to the store's release rule. A cut's stop alone leaves
 * the reader's need as it stands, as the clip's five minutes below state. Every fragment requested is sent, in order, as a segment of each of the clip's served
 * tracks whose run it carries and each segment of a video level that hangs from it, but a segment of any track the served recordings let go before that
 * track's lane took it, which the track's closing playlist lists in its place as a gap and the clip never sends: each track's folder holds every segment
 * its closing playlist lists but its gaps, and the clip goes on. A fragment leaves the clip, and its reader hears it sent, once every level is settled for
 * it and every segment of it is answered or listed as a gap, which is why a level whose segment of a fragment arrives late holds that fragment, and that
 * level's later segments, until it arrives. The clip's tracks are one ordered list fixed when its multivariant playlist is sent: the served tier's video
 * track, then each video level open on its recording, Highest first, then its audio track where its recording states sound, each video track named by its
 * tier's quality, and each track with its own playlists, initialization segments, segment numbers and repeats. A level that ends, in its stream or in the
 * clip, ends that track alone, and the clip never waits for a level whose run is not open when the list is made.
 *
 * The multivariant playlist goes first and alone. Each track then sends its own objects in order in a lane of its own, one object in flight a track and
 * the lanes beside each other, as Matter's HLS upload rules recommend, all on the clip's one ingest session, whose window is the clip's track count. The
 * closing playlists go once every other object of every track is answered, and the session finishes once every closing playlist is. The session's one
 * failure fails every object in flight, and each lane reads it as its own attempt's by the rule one object follows: an idle end is attempted again, a
 * failure a repeat can cure spends one of that lane's track's repeats, and any other ends the clip, whichever lane meets it.
 *
 * A clip covers at most five minutes of the hub's timeline, counted from its first fragment's place across a pause and a resume. Where a fragment it reads
 * would end past that bound and no stop of the clip falls before that fragment, the clip stops at the fragment before with a Finalize, as a hub's Stop
 * does, its hold yielding, and asks its management for the next clip at that fragment, handing on any Stop the bound cut short. It reads no further, and
 * the cut leaves its reader's need as it stands, which keeps that fragment and the recording past it while the cut clip runs, ordinarily past the next
 * clip's open, whose reader then needs them on its own. The bound is read before the fragment that crosses it is requested, which means a clip never
 * sends it, even where a verdict already lets it in, and a clip's first fragment is always requested. A level's segment that would end past the bound is
 * in no clip: the level ends in its clip at the segment before, and the next clip's level begins at its next fragment.
 *
 * A clip's end is one routine guarded by its first step, which every path that ends it runs: a finalize, a failure, a disallow or an unpublish, a reset
 * and a removal.
 */
class ClipSession {
    clipID;
    // The place and the duration of the fragment the clip opened at, which its bound and the place a later Start may join it at are read from.
    first;
    // The recorded sensor whose recordings the clip reads, the one sensor every recording of its chain is of, and that sensor's tiers, sound, target duration
    // and the name its playlist states.
    sensorUUID;
    sensor;
    identity;
    context;
    controller = new AbortController();
    // The fragments read and not yet requested, and those requested and not yet sent or listed whole, each in order.
    pending = [];
    requested = [];
    readings = [];
    // The clip's tracks, fixed when its multivariant playlist is sent, and the latest run it read with that run's tracks as the split cut them.
    tracks;
    split;
    uploading;
    clipState = 'uploading';
    // The folder the clip sends under: its Clip ID until a 208 on its multivariant playlist moves it to a number no clip has used.
    folder;
    // The reader, its recording, and the index of the fragment its Start named, which goes at once.
    reader;
    recording;
    readerStart;
    // Whether the reader's iterator has ended on its own, at its recording's end, its unusability or its drop.
    readEnded = false;
    lastRead;
    lastRequested;
    // The stop, a fragment index on the reader's recording, which bounds what the reader needs, or the place of a Stop whose fragment end is not yet served,
    // and what the Stop does there.
    stop;
    stopPlace;
    action;
    // The latest Stop the clip took, as its command named it, which a cut hands on where the bound falls before that Stop's fragment.
    named;
    // Whether the camera cut the clip before a fragment past its bound, which holds from the cut to the clip's end.
    wasCut = false;
    // The hold, a fragment index on the reader's recording past which the clip sends nothing while no stop is set, lowered by each Should Not Record verdict
    // on that recording and ended by a Stop or a resume.
    hold;
    grace;
    // The ingest session every lane sends on, set when an open succeeds and cleared by a discard that still holds it and at the clip's end, and the open in
    // flight while the clip holds none, which every lane that needs a session joins and which the clip's abort ends.
    session;
    opening;
    multivariantSent = false;
    // Each waiting lane's wait for a change, which a wake ends for every lane then waiting.
    waiters = new Set();
    // What the walk tells of a level's video the clip leaves out, on the clip's debug events, each naming the level's tier.
    leftOut = {
        ended: ({ run: { tierId } }, cause) => {
            this.context.debug('clip-level-ended', () => ({
                cause,
                clipID: String(this.clipID),
                sentence: `Clip ${this.clipID} ends its video level of tier ${tierId} for the rest of the clip: ${CLIP_LEVEL_ENDS[cause]}.`,
                tierId,
            }));
        },
        passed: ({ run: { tierId, video } }, { timescaleDuration }) => {
            this.context.debug('clip-level-fragment-passed', () => {
                const seconds = Number(timescaleDuration) / video.timescale;
                return {
                    clipID: String(this.clipID),
                    seconds,
                    sentence: `Clip ${this.clipID} leaves out a segment of its video level of tier ${tierId}, ${seconds.toFixed(3)} seconds long, that began before `
                        + 'the clip\'s first fragment or the one it resumed at.',
                    tierId,
                };
            });
        },
    };
    constructor({ clipID, context, from, identity, recording }) {
        const { duration, place } = recording.fragment(from);
        this.clipID = clipID;
        this.first = { duration, place };
        this.folder = clipID;
        this.identity = identity;
        this.context = context;
        this.recording = recording;
        this.readerStart = from;
        this.sensorUUID = recording.sensorUUID;
        this.sensor = context.recorded.get(recording.sensorUUID);
        // The reader opens in the Start's own turn, before any object is sent, because until a reader holds it the fragment is kept only until the next verdict.
        this.reader = recording.read(from, this.controller.signal);
        this.readings.push(this.read(this.reader, recording));
        this.uploading = this.upload();
    }
    /**
     * Whether the clip is uploading, paused or ended.
     */
    get state() {
        return this.clipState;
    }
    /**
     * Whether the clip holds a stop, set at a fragment or kept as a place.
     */
    get bounded() {
        return this.stop !== undefined || this.stopPlace !== undefined;
    }
    /**
     * Whether the camera cut the clip before a fragment past its bound. A cut clip finalizes at its cut, whatever becomes of its next clip's open.
     */
    get cut() {
        return this.wasCut;
    }
    /**
     * Whether a fragment ends past the clip's bound, more than the span limit after its first fragment's place by serial arithmetic modulo 2^64.
     * @param fragment - The fragment.
     * @returns Whether the clip may not send the fragment.
     */
    pastBound(fragment) {
        return this.endsPastBound(BigInt.asUintN(64, fragment.place + fragment.duration));
    }
    /**
     * Whether a fragment lies on the recording the clip reads, at or after its first fragment's place.
     * @param found - The fragment and its recording.
     * @param found.fragment - The fragment.
     * @param found.recording - The recording holding it.
     * @returns Whether it does.
     */
    reads({ fragment, recording }) {
        return recording === this.recording && distance(this.first.place, fragment.place) >= 0n;
    }
    // The clip's first video track, the served tier's, whose budget the multivariant playlist's repeats count against and whose playlist states the clip's
    // length, once the clip's tracks are made.
    get firstVideo() {
        return this.tracks.find(({ medium }) => medium === 'video');
    }
    // Whether a place on the hub's timeline lies more than the span limit after the clip's first fragment's place, by serial arithmetic modulo 2^64, which
    // bounds a served fragment's end and a level segment's end alike.
    endsPastBound(end) {
        return distance(this.first.place, end) > CLIP_SPAN_LIMIT;
    }
    /**
     * A Start with a paused clip's Session ID: the Pause's stop, a Stop place kept with it and any hold cleared, and a new reader opened at the fragment the
     * Start names.
     * @param recording - The recording holding the fragment.
     * @param from - The fragment's index.
     */
    resume(recording, from) {
        this.clipState = 'uploading';
        this.writeStop(undefined);
        this.stopPlace = undefined;
        this.action = undefined;
        this.named = undefined;
        this.hold = undefined;
        this.recording = recording;
        this.readerStart = from;
        this.readEnded = false;
        this.lastRead = undefined;
        this.lastRequested = undefined;
        this.reader = recording.read(from, this.controller.signal);
        this.readings.push(this.read(this.reader, recording));
        this.context.debug('clip-resumed', () => ({
            clipID: String(this.clipID),
            sentence: `Clip ${this.clipID} resumes.`,
        }));
        this.wake();
    }
    /**
     * A Stop. On a running clip it ends the hold and sets the stop at the fragment end the place matches, or at the latest fragment requested when the place
     * ends before it, a place past an ended recording's last fragment clamping to it and one past the fragments served kept until a fragment's end matches
     * it. On a paused clip a Finalize closes the folder and a Pause changes nothing.
     * @param place - The Stop's place on the hub's timeline.
     * @param action - What the clip does once it has drained to its stop.
     */
    stopAt(place, action) {
        if (this.clipState === 'ended') {
            return;
        }
        if (this.clipState === 'paused') {
            if (action === BufferUploadStopAction.FINALIZE) {
                this.action = action;
                this.clipState = 'uploading';
                this.wake();
            }
            return;
        }
        this.action = action;
        this.named = { action, place };
        this.hold = undefined;
        clearTimeout(this.grace);
        this.grace = undefined;
        const matched = this.recording.fragmentAt(place, 'end');
        if (matched !== undefined) {
            this.setStop(matched.index);
        }
        else if (!this.pastLastFragment(place)) {
            this.setStop(this.lastRequested ?? this.readerStart);
        }
        else if (this.recording.closed) {
            this.setStop(this.recording.length - 1);
        }
        else if (this.readEnded) {
            this.setStop(this.lastRead ?? this.readerStart);
        }
        else {
            this.writeStop(undefined);
            this.stopPlace = place;
        }
        this.reconsider();
    }
    /**
     * A Should Not Record verdict on a fragment: on the clip's own recording it lowers the hold to the fragment before the one the verdict names, never
     * raising it.
     * @param recording - The recording the verdict names.
     * @param index - The index of the fragment the verdict names.
     */
    holdBefore(recording, index) {
        if (this.clipState === 'ended' || recording !== this.recording) {
            return;
        }
        this.hold = Math.min(this.hold ?? Number.POSITIVE_INFINITY, index - 1);
    }
    /**
     * Reads the window again, after a verdict or any change to the clip: a kept Stop place resolved, each fragment read that the window lets in requested,
     * and the upload woken.
     */
    reconsider() {
        if (this.clipState === 'ended') {
            return;
        }
        this.resolveStopPlace();
        while (this.pending.length > 0 && this.inside(this.pending[0].fragment.index)) {
            const read = this.pending.shift();
            this.requested.push(read);
            this.lastRequested = read.fragment.index;
        }
        this.wake();
    }
    /**
     * Ends the clip, queuing Session Stop when it finalized and the CMAF error that ended it otherwise, ends its reader and cancels its upload. A clip a
     * failure ends raises its upload-failed problem here, once, because the camera's user reads no debug output. Safe to call more than once.
     * @param cmafError - The error that ended the clip, or none when it finalized.
     * @param failure - The sentence naming the failure that ended the clip, or none when the clip finalized or was canceled.
     */
    end(cmafError, failure) {
        if (this.clipState === 'ended') {
            return;
        }
        this.clipState = 'ended';
        clearTimeout(this.grace);
        this.grace = undefined;
        if (failure !== undefined) {
            this.context.fail(failure);
        }
        this.context.enqueue(cmafError === undefined
            ? { cmafSessionID: this.clipID, type: CameraBufferEventType.CMAF_SESSION_STOP }
            : { cmafError, cmafSessionID: this.clipID, type: CameraBufferEventType.CMAF_ERROR });
        // The abort ends the reader, the open in flight and each repeat's wait, and fails the session, which cancels every lane's request in flight.
        this.controller.abort();
        this.reader = undefined;
        this.pending.length = 0;
        this.requested.length = 0;
        this.context.ended(this);
        this.wake();
    }
    /**
     * Waits for the clip's upload and readings to settle, its ingest session closed.
     * @returns A promise that resolves once nothing of the clip runs.
     */
    async settled() {
        await this.uploading;
        await Promise.all(this.readings);
    }
    /* Reads a reader's fragments as they arrive, each its recording's own record, requesting each the window lets in. It cuts no segment and holds no bytes:
     * a run's initialization segment is split once at the first fragment of that run, and a served segment is cut when its lane takes it. A fragment that
     * ends past the clip's bound is read against it before it is requested, and a clip it cuts reads no further. An iterator that ends on its own, rather
     * than at the clip's end of its reader, starts the grace. Nothing observes a reading, which is why a throw here, an initialization segment the split
     * refuses among them, ends the clip rather than rejecting.
     */
    async read(reader, recording) {
        try {
            for await (const fragment of reader) {
                const { run } = recording;
                if (this.reader !== reader || run === undefined) {
                    break;
                }
                if (this.cutAt(fragment)) {
                    return;
                }
                if (this.split?.run !== run) {
                    this.split = {
                        run,
                        tracks: splitInitialization(run.initialization),
                    };
                }
                this.pending.push({
                    answered: new Set(),
                    fragment,
                    reader,
                    recording,
                    run,
                    tracks: this.split.tracks,
                });
                this.lastRead = fragment.index;
                this.reconsider();
            }
            if (this.reader === reader && this.clipState === 'uploading') {
                this.readerFinished();
            }
        }
        catch (error) {
            this.failed(error);
        }
    }
    /* Cuts the clip before a fragment that ends past its bound where no stop of the clip falls before that fragment, a kept Stop place first read again
     * against the fragments served: the clip stops at the fragment before with a Finalize, its hold yielding as at a hub's Stop, and its management opens
     * the next clip at the fragment, handed the Stop the bound cut short. The reader's first fragment never cuts: a clip's first is always requested, and a
     * resume whose fragment ends past the bound opens the next clip before this clip reads it.
     */
    cutAt(fragment) {
        if (fragment.index === this.readerStart || !this.pastBound(fragment)) {
            return false;
        }
        this.resolveStopPlace();
        if (this.stop !== undefined && this.stop < fragment.index) {
            return false;
        }
        const handed = this.bounded
            ? this.named
            : undefined;
        this.wasCut = true;
        this.action = BufferUploadStopAction.FINALIZE;
        this.hold = undefined;
        // A cut sets the stop and leaves the reader's need as it stands: the recording past it is the next clip's, and this clip's reader keeps it while this
        // clip runs, which is ordinarily past that clip's open.
        this.setStop(fragment.index - 1, 'open');
        this.context.debug('clip-cut', () => ({
            clipID: String(this.clipID),
            fragment: fragment.index,
            sentence: `Clip ${this.clipID} ends before fragment ${fragment.index}, which would take it past five minutes, and the next clip opens there.`,
        }));
        this.context.cut(this, { index: fragment.index, recording: this.recording, stop: handed });
        this.reconsider();
        return true;
    }
    /* The reader's iterator ended with the clip running: a kept Stop place resolves at the last fragment read, and a stop past it clamps to it. With no Stop,
     * the clip finalizes once the served recording's grace has run from this end, never from the arrival of the last fragment it read, unless the hub's
     * Stop comes first. It then sends what the window holds at that moment, bounded by its hold, and nothing past it.
     */
    readerFinished() {
        this.readEnded = true;
        if (this.stop !== undefined) {
            this.setStop(this.stop);
        }
        this.reconsider();
        if (this.stop !== undefined || this.clipState !== 'uploading') {
            return;
        }
        this.grace = setTimeout(() => {
            this.grace = undefined;
            this.action = BufferUploadStopAction.FINALIZE;
            this.setStop(this.lastRequested ?? this.readerStart);
            this.context.debug('clip-finalizing', () => ({
                clipID: String(this.clipID),
                sentence: `Clip ${this.clipID} finalizes at the end of its grace.`,
            }));
            this.reconsider();
        }, SERVED_RECORDING_GRACE);
        this.grace.unref();
    }
    // Whether a fragment lies inside the window: the Start's fragment always, then every fragment at or before the stop once one is set, and otherwise every
    // fragment at or before the latest one the hub judged Should Record and at or before the hold.
    inside(index) {
        if (index === this.readerStart) {
            return true;
        }
        if (this.stop !== undefined) {
            return index <= this.stop;
        }
        const latest = this.recording.latestShouldRecord;
        return latest !== undefined && index <= latest && (this.hold === undefined || index <= this.hold);
    }
    // Sets the stop at a fragment, never before the latest fragment requested and never past the last one a finished reader read, bounding the reader's need
    // at it or, for a cut, leaving that need open.
    setStop(index, need = 'bounded') {
        const stop = Math.max(index, this.lastRequested ?? this.readerStart);
        this.writeStop(this.readEnded && this.lastRead !== undefined
            ? Math.min(stop, this.lastRead)
            : stop, need);
        this.stopPlace = undefined;
    }
    // Writes the stop and bounds the reader's need at it: every write of the stop goes through here, which is why no write leaves the reader's bound behind.
    // A stop cleared lifts the bound, and a cut alone writes the stop and leaves the reader's need as it stands.
    writeStop(stop, need = 'bounded') {
        this.stop = stop;
        if (need === 'bounded') {
            this.reader?.needThrough(stop);
        }
    }
    // A kept Stop place sets the stop once a fragment's end matches it, or at the last fragment read once the reader has finished.
    resolveStopPlace() {
        if (this.stopPlace === undefined) {
            return;
        }
        const matched = this.recording.fragmentAt(this.stopPlace, 'end');
        if (matched !== undefined) {
            this.setStop(matched.index);
        }
        else if (this.readEnded) {
            this.setStop(this.lastRead ?? this.readerStart);
        }
    }
    // Whether a place lies past the end of the recording's last fragment, by serial arithmetic modulo 2^64.
    pastLastFragment(place) {
        const last = this.recording.fragment(this.recording.length - 1);
        return last !== undefined && distance(last.place + last.duration, place) > 0n;
    }
    // Whether the clip has sent every fragment through its stop.
    drained() {
        return this.stop !== undefined && this.lastRequested === this.stop && this.requested.length === 0;
    }
    /* The next object a track's lane sends or lists, or none while the lane waits on a fragment, a level, a verdict, a command or another lane: the track's
     * opening playlist and first initialization segment, then its segments of each requested fragment in order, a served track's later initialization segment
     * before its first segment of a later run, a gap in place of a segment the track lost, which its lane lists, a level waiting at the first fragment it is
     * not settled for; and once the clip has drained to a Finalize, every track's opening playlist and first initialization segment answered, its closing
     * playlist, which is why the closing playlists go after every other object of the clip. A served segment is cut here, for the lane's own track alone, from
     * the fragment's bytes as they stand, and the object the lane takes carries its parts until it is answered, across its repeats. The requested fragments
     * every lane is done with leave the clip first.
     */
    next(track) {
        if (this.clipState !== 'uploading') {
            return undefined;
        }
        if (!track.openingSent) {
            return { kind: 'opening', track };
        }
        if (track.initializations === 0) {
            return { ...track.first, kind: 'initialization', track };
        }
        this.release();
        for (const read of this.requested) {
            const owed = owedOf(read, [track], end => this.endsPastBound(end), this.leftOut);
            if (owed?.kind === 'served') {
                return {
                    kind: 'segment',
                    read,
                    segment: servedSegment(read, track.medium),
                    track,
                };
            }
            if (owed !== undefined) {
                return owed;
            }
            if (!settledFor(read, [track])) {
                return undefined;
            }
        }
        const closing = !track.closingSent && this.drained() && this.action === BufferUploadStopAction.FINALIZE
            && this.tracks.every(({ initializations, openingSent }) => openingSent && initializations > 0);
        return closing
            ? { kind: 'closing', track }
            : undefined;
    }
    // Lets each requested fragment leave the clip in order, reported sent to its reader, once every level is settled for it and no track owes a segment or a
    // gap of it, every segment in flight answered, stopping at the first that may not.
    release() {
        const tracks = this.tracks;
        for (let [read] = this.requested; read !== undefined; [read] = this.requested) {
            if (owedOf(read, tracks, end => this.endsPastBound(end), this.leftOut) !== undefined || !settledFor(read, tracks)) {
                return;
            }
            this.requested.shift();
            read.reader.sent(read.fragment.index);
        }
    }
    /* The clip's tracks, made once from the fragment given as its multivariant playlist is first due, and one clip-level-absent debug event for each
     * recorded tier but the served one whose level is not among them, its run not open as the tracks are made: a tier on demand whose stream had brought
     * no keyframe yet and a level whose run had ended, among others. The clip never waits for such a level, and the event changes nothing the clip sends.
     */
    tracksOf(read) {
        const tracks = trackListOf(read, this.sensor);
        const { served, tiers } = this.sensor;
        const listed = new Set(tracks.flatMap(({ source }) => (source.kind === 'level')
            ? [source.run.tierId]
            : []));
        for (const tierId of tiers.keys()) {
            if ((tierId !== served) && !listed.has(tierId)) {
                this.context.debug('clip-level-absent', () => ({
                    clipID: String(this.clipID),
                    sentence: `Clip ${this.clipID} carries no video level of tier ${tierId}: the level's run was not open when the clip's tracks were made.`,
                    tierId,
                }));
            }
        }
        return tracks;
    }
    // Sends the multivariant playlist alone once a fragment is requested, the clip's tracks made when it is first due, then runs a lane for each track until
    // the clip ends, and closes the clip's ingest session whatever ends it. Nothing observes the upload until a destroy waits for it, which is why a throw
    // here ends the clip rather than rejecting.
    async upload() {
        try {
            while (this.clipState !== 'ended' && !this.multivariantSent) {
                if (this.requested.length === 0) {
                    await this.change();
                    continue;
                }
                this.tracks ??= this.tracksOf(this.requested[0]);
                await this.send({ kind: 'multivariant' });
            }
            if (this.multivariantSent) {
                await Promise.all(this.tracks.map(async (track) => await this.lane(track)));
            }
        }
        catch (error) {
            this.failed(error);
        }
        await this.discardSession(this.session).catch(error => this.failed(error));
    }
    /* Sends one track's objects in turn until the clip ends, pausing the clip once it has drained to a Pause's stop. A track's gap is its own lane's to list,
     * with nothing sent, in the turn its walk hands it over, as an answer would: no object of the track is in flight then, while one can be at any other
     * lane's turn, which is why only the track's own lane lists it. A throw here, a cut of a served segment among them, ends the clip, and with it every
     * other lane, which is why a lane never rejects and the upload waits for every lane before it closes the session.
     */
    async lane(track) {
        try {
            while (this.clipState !== 'ended') {
                const object = this.next(track);
                if (object?.kind === 'gap') {
                    this.answered(object);
                    continue;
                }
                if (object !== undefined) {
                    await this.send(object);
                    continue;
                }
                // Nothing is left for the track: a clip drained to a Pause's stop pauses, and the lane waits for a change.
                if (this.clipState === 'uploading' && this.drained() && this.action === BufferUploadStopAction.PAUSE) {
                    this.pause();
                    continue;
                }
                await this.change();
            }
        }
        catch (error) {
            this.failed(error);
        }
    }
    /* Sends one object until a 2xx answers it. A session that ended idle is opened again without spending a repeat; a failure a repeat can cure is repeated
     * in a new session after the repeat delay, within the repeats its track has, the multivariant playlist's counting with the first video track's, and any
     * other ends the clip with its CMAF error. Each track keeps a budget of its own, because a clip budgeted whole would end sooner the more tracks it sends,
     * which is also why one failure of the session with several lanes in flight spends one repeat of each of those tracks. A lane discards only the session
     * its own attempt ran on, and only while the clip still holds it, which leaves a session another lane has already opened in its place to that lane. A 208
     * on the multivariant playlist, always its folder's first object, means another clip used the folder's number. The clip takes the next number from the
     * mark and sends under it.
     */
    async send(object) {
        const { signal } = this.controller;
        const budget = object.kind === 'multivariant'
            ? this.firstVideo
            : object.track;
        for (;;) {
            const attempt = await this.attempt(object);
            // The clip's end aborts its signal, and an attempt it cut short is no failure of the upload's.
            if (signal.aborted) {
                return;
            }
            if (attempt.kind === 'answered') {
                if (attempt.status === ALREADY_REPORTED && object.kind === 'multivariant') {
                    if (!(await this.advance()) || signal.aborted) {
                        return;
                    }
                    continue;
                }
                // The answer to the last closing playlist still owed, whichever track's, is the folder's last: the session finishes before the clip ends and closes
                // as finished. A session that fails as it finishes has had every object answered, which is why the clip finalizes all the same.
                if (object.kind === 'closing' && this.tracks.every(track => track === object.track || track.closingSent)) {
                    await this.session?.finish().catch(() => undefined);
                    if (signal.aborted) {
                        return;
                    }
                }
                this.answered(object);
                return;
            }
            await this.discardSession(attempt.session);
            if (signal.aborted) {
                return;
            }
            if (attempt.kind === 'idle') {
                continue;
            }
            const { error } = attempt;
            const failure = error instanceof IngestError
                ? error
                : undefined;
            const cmafError = failure?.cmafError ?? CMAFError.UNKNOWN;
            // An ingest failure is named by its message, its CMAF error and its status alone, never its cause or its body.
            this.context.debug('object-send-failed', () => {
                const message = failure?.message ?? String(error);
                const status = failure?.status;
                return {
                    clipID: String(this.clipID),
                    cmafError,
                    message,
                    sentence: `Clip ${this.clipID} failed to send an object: ${message} (CMAF error ${cmafError}, status ${status}).`,
                    status,
                };
            });
            if (!REPEATED_ERRORS.has(cmafError) || budget.repeats >= MAX_REPEATS) {
                this.end(cmafError, `${failure?.message ?? String(error)}${failure?.status === undefined
                    ? ''
                    : ` Its answer was status ${failure.status}.`}`);
                return;
            }
            budget.repeats++;
            await sleep(REPEAT_DELAY, undefined, { ref: false, signal }).catch(() => undefined);
            if (signal.aborted) {
                return;
            }
        }
    }
    // One send of an object on the clip's session, opened when it has none, an open that fails being the attempt's failure for every lane that waited on it.
    // A put refused before its request went out, or an answer the session's failure left unread, is read from how the session ended.
    async attempt(object) {
        const { body, contentType, headers, path } = this.payload(object);
        let session = this.session;
        if (session === undefined) {
            try {
                session = await this.open();
            }
            catch (error) {
                return { error, kind: 'failed' };
            }
        }
        try {
            const status = await (await session.put(`${sessionFolder(this.folder)}${path}`, contentType, body, headers)).answer;
            if (status !== undefined) {
                return { kind: 'answered', status };
            }
        }
        catch {
            // The session ended before the request went out, which how it ended tells apart from a failure.
        }
        return await sessionEnd(session);
    }
    // The clip's session once it opens, one open at a time: the first lane that needs a session while the clip holds none starts the open, and each other
    // lane that needs one meanwhile joins it. Its window is the clip's track count, one object in flight a track.
    async open() {
        this.opening ??= IngestSession.open({
            clientCA: this.identity.credential.ca,
            clientCertificate: this.identity.credential.certificate,
            privateKey: this.identity.credential.privateKey,
            reporter: this.context.reporter,
            serverCAs: this.identity.point.serverCACertificates.map(({ certificate }) => certificate),
            signal: this.controller.signal,
            url: this.identity.point.url,
            userAgent: this.identity.userAgent,
            window: this.tracks.length,
        }).then((session) => {
            this.session = session;
            return session;
        }).finally(() => {
            this.opening = undefined;
        });
        return await this.opening;
    }
    // The bytes, content type, headers and path of an object: each initialization segment and each media segment sealed under the clip's content key, each
    // playlist naming that key, and the multivariant playlist stating the clip's start sealed under it and the sensor the clip names, where it names one.
    payload(object) {
        const { contentKey } = this.identity;
        switch (object.kind) {
            case 'multivariant': {
                const tracks = this.tracks;
                const sound = tracks.find(({ medium }) => medium === 'audio');
                // Each track states the bit rates its tier or its sound states, known before any byte goes. The clip starts at the wall clock of its first
                // fragment's place on the hub's timeline, the place read in the NTP era nearest the wall clock now.
                return {
                    body: new TextEncoder().encode(multivariantPlaylist({
                        audio: sound === undefined
                            ? undefined
                            : {
                                ...sound.figures,
                                channels: sound.entry?.channels,
                                codecs: codecsOf([sound.entry]),
                                track: sound.name,
                            },
                        keyAttributes: keyAttributes(contentKey),
                        sealedStart: sealStart(contentKey, wallClockOf(this.requested[0].fragment.place, Date.now())),
                        sensorUUID: this.sensor.sensorUUID,
                        video: tracks.filter(({ medium }) => medium === 'video').map(track => ({
                            ...track.figures,
                            codecs: codecsOf([track.entry]),
                            resolution: track.entry?.width === undefined || track.entry.height === undefined
                                ? undefined
                                : { height: track.entry.height, width: track.entry.width },
                            track: track.name,
                        })),
                    })),
                    contentType: CONTENT_TYPES.playlist,
                    path: MULTIVARIANT_PLAYLIST,
                };
            }
            case 'opening':
                return {
                    body: new TextEncoder().encode(openingMediaPlaylist({
                        keyAttributes: keyAttributes(contentKey),
                        targetDuration: this.sensor.targetDuration,
                        track: object.track.name,
                    })),
                    contentType: CONTENT_TYPES.playlist,
                    path: mediaPlaylistPath(object.track.name),
                };
            case 'initialization':
                return {
                    body: seal(contentKey, object.initialization),
                    contentType: CONTENT_TYPES.initialization,
                    path: initializationPath(object.track.name, object.track.initializations + 1),
                };
            case 'segment':
                return {
                    body: seal(contentKey, ...object.segment.parts),
                    contentType: CONTENT_TYPES.segment,
                    headers: {
                        [EXTINF_DURATION_HEADER]: extinfDuration(object.segment.seconds),
                    },
                    path: segmentPath(object.track.name, FIRST_SEGMENT + object.track.segments.length),
                };
            case 'closing':
                return {
                    body: new TextEncoder().encode(closingMediaPlaylist({
                        keyAttributes: keyAttributes(contentKey),
                        segments: object.track.segments,
                        targetDuration: this.sensor.targetDuration,
                        track: object.track.name,
                    })),
                    contentType: CONTENT_TYPES.playlist,
                    path: mediaPlaylistPath(object.track.name),
                };
        }
    }
    // Takes what a 2xx answer settles on the object's track, or a gap's listing, and the last closing playlist's answer finalizing the clip. Every answer and
    // every listing wakes each waiting lane, whose next object can wait on another lane's answer: a fragment's release, or the closing playlists.
    answered(object) {
        switch (object.kind) {
            case 'multivariant':
                this.multivariantSent = true;
                break;
            case 'opening':
                object.track.openingSent = true;
                break;
            case 'initialization':
                object.track.sentRun = object.run;
                object.track.initializations++;
                break;
            // A track's segment of a fragment is answered once, and the track moves past it.
            case 'segment':
                object.track.segments.push({ initialization: object.track.initializations, seconds: object.segment.seconds });
                passSegment(object);
                break;
            // A gap is listed where its segment would stand, under that segment's number, and its track moves past it as past an answered segment.
            case 'gap':
                object.track.segments.push({ gap: true, initialization: object.track.initializations, seconds: object.seconds });
                passSegment(object);
                break;
            case 'closing': {
                object.track.closingSent = true;
                if (this.tracks.some(({ closingSent }) => !closingSent)) {
                    break;
                }
                // The clip's length is the durations its first video track's media playlist states for the segments it uploaded, summed, its gaps left out.
                const segments = this.firstVideo.segments.filter(({ gap }) => gap !== true);
                this.context.debug('clip-finalized', () => {
                    const { length } = segments;
                    const seconds = segments.reduce((sum, segment) => sum + segment.seconds, 0);
                    return {
                        clipID: String(this.clipID),
                        seconds,
                        segments: length,
                        sentence: `Clip ${this.clipID} finalized with ${counted(length, 'segment')}, ${seconds.toFixed(3)} seconds long.`,
                    };
                });
                this.end();
                break;
            }
        }
        this.wake();
    }
    // Moves the folder to the next clip number from the mark, saved before the resend so an overlapping clip's number is never taken. A save that fails
    // ends the clip with CMAF Error Unknown, because no CMAF error names a failed save more closely.
    async advance() {
        try {
            this.folder = await this.context.allocate();
        }
        catch (error) {
            this.context.debug('clip-number-unsaved', () => ({
                clipID: String(this.clipID),
                message: errorMessage(error),
                sentence: `Clip ${this.clipID} could not save the next clip number: ${errorMessage(error)}`,
            }));
            this.end(CMAFError.UNKNOWN, `The next clip number could not be saved: ${errorMessage(error)}`);
            return false;
        }
        this.context.debug('clip-folder-moved', () => ({
            clipID: String(this.clipID),
            folder: String(this.folder),
            sentence: `Clip ${this.clipID} finds its folder used and sends under folder ${this.folder}.`,
        }));
        return true;
    }
    // Ends the clip with CMAF Error Unknown at a throw its upload or a reading does not answer. No promise the clip starts can reject.
    failed(error) {
        const message = error instanceof Error
            ? error.message
            : String(error);
        this.context.debug('clip-failed', () => ({
            clipID: String(this.clipID),
            message,
            sentence: `Clip ${this.clipID} ends on a failure of its own: ${message}`,
        }));
        this.end(CMAFError.UNKNOWN, `HAP-NodeJS met a failure of its own: ${message}`);
    }
    // Pauses at the stop: the reader ends, the playlists stay open, and the clip waits for a resume or a Finalize.
    pause() {
        this.clipState = 'paused';
        this.pending.length = 0;
        this.reader?.end();
        this.reader = undefined;
        this.context.debug('clip-paused', () => ({
            clipID: String(this.clipID),
            sentence: `Clip ${this.clipID} paused.`,
        }));
    }
    // Disposes a session the clip still holds, and does nothing where it holds another or none: a lane discards only the session its own attempt ran on,
    // which another lane may already have discarded, opening another in its place.
    async discardSession(session) {
        if (session === undefined || session !== this.session) {
            return;
        }
        this.session = undefined;
        await session[Symbol.asyncDispose]();
    }
    /* Waits for a change to the clip, which a wake ends for every lane then waiting, the clip's end among them. While a fragment the clip requested waits to
     * leave it, the wait also ends at a change of that fragment's recording, where a level's packet adds its segment or moves its settled mark. Whichever
     * ends the wait first withdraws it from the other, which leaves no wait registered once it has ended.
     */
    async change() {
        const [held] = this.requested;
        const waited = new AbortController();
        await new Promise((resolve) => {
            const woken = () => {
                this.waiters.delete(woken);
                waited.abort();
                resolve();
            };
            this.waiters.add(woken);
            void held?.recording.changed(waited.signal).then(woken);
        });
    }
    wake() {
        for (const woken of [...this.waiters]) {
            woken();
        }
    }
}
/* A chain of clips: the clips one hub session's commands reach, in order, the first opened by a hub's Start and each later one at the fragment the camera
 * cut the clip before it at, and each Session ID naming the chain with the clip its Start opened or joined and the place that Start named. Every clip but
 * the last is cut, and the last is the chain's open clip until it ends or the camera cuts it, the next open then pending until it settles, which means a
 * chain holds at most one open clip and one pending open. A clip the camera cut stays cut where its next open opens no clip: the chain then holds no open
 * clip, and a command reaches none to act on. A chain is live until a boundary ends its clips or forgets it, and an open for a chain that is not live opens
 * nothing.
 */
class ClipChain {
    clips = [];
    sessions = new Map();
    next;
    state = 'live';
    // The timer that forgets the chain once its Session IDs have answered for the tail.
    tail;
    /**
     * The chain's open clip: its last, while it has not ended and the camera has not cut it.
     */
    get open() {
        const last = this.clips.at(-1);
        return last !== undefined && last.state !== 'ended' && !last.cut
            ? last
            : undefined;
    }
    /**
     * Whether the camera cut a clip of the chain: every clip but the last, and the last once the camera has cut it, its next open pending or settled with no
     * clip.
     * @param clip - The clip.
     * @returns Whether it is cut.
     */
    cut(clip) {
        return clip !== this.clips.at(-1) || clip.cut;
    }
    /**
     * Whether a Start opened or joined a clip of the chain.
     * @param clip - The clip.
     * @returns Whether a Session ID names it.
     */
    named(clip) {
        return [
            ...this.sessions.values(),
        ].some(session => session.clip === clip);
    }
}
// The debug event and sentence of a hub's Start each refusal answers.
const START_REFUSALS = {
    'ended': {
        kind: 'start-refused-ended',
        sentence: 'Buffer Upload Command refuses a Start once the camera stops serving the identity it was written under, or a boundary has ended its clips.',
    },
    'keyless': {
        kind: 'start-refused-keyless',
        sentence: 'Buffer Upload Command refuses a Start while the camera holds no Camera Key it can encrypt a clip\'s video and audio with.',
    },
    'no-recording': {
        kind: 'start-refused-no-recording',
        sentence: 'Buffer Upload Command refuses a Start with no recording to draw on.',
    },
    'not-ready': {
        kind: 'start-refused-not-ready',
        sentence: 'Buffer Upload Command refuses a Start while recording is disallowed or the accessory is unpublished.',
    },
    'unprovisioned': {
        kind: 'start-refused-unprovisioned',
        sentence: 'Buffer Upload Command refuses a Start while the camera holds no upload credential or no publishing point from a home hub.',
    },
};
// The reason the camera's own open after a cut states for each refusal.
const NEXT_REFUSALS = {
    'ended': 'the camera stopped serving the identity the cut ran under, or a boundary ended the clips of its chain.',
    'keyless': 'the camera holds no Camera Key it can encrypt a clip\'s video and audio with.',
    'no-recording': 'the bytes of the fragment it would open at are released.',
    'not-ready': 'recording is disallowed or the accessory is unpublished.',
    'unprovisioned': 'the camera holds no upload credential or no publishing point from a home hub.',
};
// The reason an upload-refused problem states for a camera that cannot upload, by why it cannot.
function refusalReason(readiness) {
    switch (readiness.kind) {
        case 'unprovisioned':
            return 'the camera holds no upload credential or no publishing point from a home hub.';
        case 'keyless':
            return 'the camera holds no Camera Key to encrypt its video and audio with.';
        case 'unusable':
            return `the camera cannot encrypt its video and audio with the Camera Key it holds: ${readiness.reason}`;
    }
}
/* The HKSV3 recording management of a camera with the capabilities block: the Camera Buffer Management, Camera Key Management and Camera Client
 * Certificate Management services, and the recording provisioning package a hub writes through them, kept in the record under the camera's publishing
 * username and accessory UUID. HKSV3 is Apple's own name for the iOS 27 camera features, of which this is the recording part, and its public guide does
 * not use the name: the Home app's log calls a clip uploaded this way an HKSV3 recording, and each upload's User-Agent opens with `HKSV/3.0`.
 *
 * A hub provisions a camera by writing Camera Client CSR, Camera Client Certificate, Camera Key and Camera Recording Publishing Point, and it decides
 * whether to do so from Camera Client Certificate Status alone: Needs Update reads true while the package is not whole, and from the start of the renewal
 * window before the held certificate's end. A renewal is that whole provisioning again, each write replacing what it names, and no write ever touches the
 * package's marks, because the service keeps a camera's session folders across provisionings. A write of no bytes to the certificate or the publishing point is the hub's
 * clear. Each write saves the whole entry the management holds: a write the record cannot save is answered with a failure the hub repeats, and the
 * entry in memory stays as the record has it.
 *
 * A hub's verdicts reach the served recordings through Buffer Activity Command, a Should Not Record verdict holding each clip on its recording at the
 * fragment before the one it names until that clip's Stop, and its Buffer Upload Command opens, stops, pauses and resumes clip sessions through its
 * Session ID, never its connection, each uploading a span of a served recording with the video levels the recorder kept beside it, every recorded tier a
 * video track named by its quality, the served tier's first, and the tracks sent in parallel, each track's objects in order. A hub's Session ID names a
 * chain of clips the camera may cut, each clip at most five minutes of the hub's timeline: the camera ends a clip before the fragment that would take it
 * past five minutes, opens the next clip there under the next clip number on the management's command queue, and a hub's Start under a new Session ID
 * inside that clip joins it. A Start is answered a Clip ID saved as the clip mark before the answer. The clips' gate reads the user's switches and the
 * accessory being published and nothing of the camera's source: while recording is disallowed or the accessory is unpublished no clip runs, and a camera
 * whose source the plugin states away leaves each clip in flight to finish with what its recording served, a hub's Start for a recording already served
 * opening a clip meanwhile.
 *
 * A clip's video and audio are always encrypted: each initialization segment and each media segment uploads sealed under the content key of the Camera
 * Key the clip opened with, while its playlists upload readable, each playlist naming that key and the multivariant playlist stating the clip's start, the
 * wall clock of its first fragment's place, sealed under it. A clip already open keeps the key it opened with.
 *
 * A camera that cannot upload, holding no upload credential or no publishing point from a home hub, no Camera Key, or one no content key derives from,
 * refuses every open of a clip, a hub's Start and its own next clip at a cut alike, with an upload-refused problem saying why at the first such refusal
 * and again at most once per interval while they go on. A refusal while recording is disallowed or the accessory is unpublished follows the user's own
 * choice and raises no problem.
 */
export class CMAFRecordingManagement {
    /**
     * The key of each service in a camera's service map.
     * @private
     */
    static SERVICE_KEYS = Object.freeze({
        buffer: `${CAPABILITY_KEY_PREFIX}cameraBufferManagement`,
        certificate: `${CAPABILITY_KEY_PREFIX}cameraClientCertificateManagement`,
        key: `${CAPABILITY_KEY_PREFIX}cameraKeyManagement`,
    });
    /**
     * Each service's key in the order the services are built and a camera's service map holds them.
     * @private
     */
    static SERVICE_KEY_ORDER = Object.freeze(SERVICE_PARTS.map(part => CMAFRecordingManagement.SERVICE_KEYS[part]));
    /**
     * The management's services.
     * @private
     */
    services;
    feed;
    policy;
    reporter;
    // The camera's reporter's debug events on the management's debug name, which each clip and every control point write through as well.
    debug;
    queue = new CommandQueue();
    stack = new DisposableStack();
    // Every clip of every chain the management keeps, with its chain, which each verdict, boundary and destroy reaches, and every chain by each Session ID
    // naming it.
    clips = new Map();
    chains = new Map();
    clipContext;
    identity;
    // The camera's Accessory Information, which a clip's User-Agent names.
    accessoryInformation;
    entry = {};
    // The camera event queue of the identity held, built at its context from the record's sequence mark.
    events;
    // The key a signing request asked a hub to certify, kept until its certificate arrives, another request replaces it or the identity changes.
    pendingKey;
    // The held certificate's end, read once as the credential is set.
    certificateEnd;
    // Whether the held entry lets the camera upload, read once as the entry is set.
    readiness = { kind: 'unprovisioned' };
    // The warning of the clips the camera refuses for want of an upload credential, a publishing point or a usable Camera Key, reset when the reason it
    // cannot upload turns.
    refusals = new RepeatedWarning();
    // The last Camera Key ID and status the characteristics carry, which means each is updated, and notified, only when it changes.
    servedKeyID;
    servedNeedsUpdate;
    destroyed = false;
    /**
     * Adopts the saved services or builds them, binds their characteristics, and ends every clip once recording is disallowed or its accessory is
     * unpublished. Camera Key ID and the certificate status are first written at the context that names the camera's identity, from the entry it loads,
     * which means a hub subscribed to an adopted service is never told that a provisioned camera holds no key and needs a certificate.
     * @param options - The camera's served recordings, its operating-mode policy, the tiers it records, its reporter and the longest segment its recording
     * can cut.
     * @param services - The saved services to adopt, each built new when absent.
     */
    constructor(options, services = {}) {
        this.feed = options.feed;
        this.policy = options.policy;
        this.reporter = options.reporter;
        this.debug = options.reporter.writer(CMAF_RECORDING_DEBUG);
        this.clipContext = {
            allocate: () => this.allocate(),
            cut: (clip, next) => this.clipCut(clip, next),
            debug: this.debug,
            enqueue: event => this.enqueue(event),
            ended: clip => this.clipEnded(clip),
            fail: failure => this.reporter.problem({ kind: 'upload-failed', level: 'warning', sentence: `A clip's upload failed. ${failure}` }),
            recorded: options.recorded,
            reporter: options.reporter,
        };
        this.services = {
            buffer: services.buffer ?? new Service.CameraBufferManagement('', ''),
            certificate: services.certificate ?? new Service.CameraClientCertificateManagement('', ''),
            key: services.key ?? new Service.CameraKeyManagement('', ''),
        };
        this.bind();
        // The status turns at the start of the renewal window before the certificate's end with no write to mark it: a daily check notifies it while the
        // camera runs.
        const check = setInterval(() => this.publish(), DAILY);
        check.unref();
        this.stack.defer(() => clearInterval(check));
        this.policy.subscribeDerivation('recordingPublished', (allowed) => {
            if (!allowed) {
                this.cancelClips();
            }
        });
    }
    /**
     * Reconciles each service in a restored service map: each saved service under its key is adopted, and a missing one is built and inserted.
     * @param serviceMap - The camera's service map, changed in place.
     * @param create - Builds the management over the saved services.
     * @returns Whether the map changed.
     * @private
     */
    static reconcile(serviceMap, create) {
        const keys = CMAFRecordingManagement.SERVICE_KEYS;
        const saved = {
            buffer: serviceMap[keys.buffer],
            certificate: serviceMap[keys.certificate],
            key: serviceMap[keys.key],
        };
        const { services } = create(saved);
        let changed = false;
        for (const part of SERVICE_PARTS) {
            if (saved[part] === undefined) {
                serviceMap[keys[part]] = services[part];
                changed = true;
            }
        }
        return changed;
    }
    /**
     * Takes the camera's accessory context. A context naming the identity held changes nothing; one with no username drops the package in memory, the event
     * queue, every chain of clips and the pending key; one naming another identity drops them, loads that identity's package from the record, its clip mark
     * passed by a margin, and builds its event queue.
     * @param context - The camera's accessory context.
     * @private
     */
    handleAccessoryContext(context) {
        const { accessoryInformation, accessoryUUID, username } = context;
        if (this.identity?.username === username && this.identity?.accessoryUUID === accessoryUUID) {
            return;
        }
        if (username === undefined && this.identity === undefined) {
            return;
        }
        // The queue goes before the clips end: their events, which no hub of the identity held will read, save no mark under it, and a context with no
        // username, which an accessory's destroy hands once its data is removed, writes nothing to the record.
        this.events = undefined;
        this.cancelClips();
        this.forgetChains();
        this.identity = username === undefined
            ? undefined
            : { accessoryUUID, username };
        this.accessoryInformation = accessoryInformation;
        this.pendingKey = undefined;
        const loaded = this.loadEntry();
        // The raised clip mark is saved with the sequence mark the event queue's build saves, before any Clip ID is answered.
        this.setEntry(loaded.clipMark === undefined
            ? loaded
            : { ...loaded, clipMark: loaded.clipMark + CLIP_MARK_MARGIN });
        if (this.identity !== undefined) {
            this.buildEvents();
        }
    }
    /**
     * Drops the pending key, reads the package again from the record, ends every clip, each queuing its CMAF error, and empties the event queue keeping its
     * counter. A second run in the same removal finds nothing changed and changes nothing.
     */
    handleFactoryReset() {
        this.pendingKey = undefined;
        // The record is read before any clip ends: the entry held while the clips end, and their events save the sequence mark, is the one the accessory
        // left, an unpairing's clear among them.
        this.setEntry(this.loadEntry());
        this.cancelClips();
        this.events?.acknowledge(this.events.sequenceNumber);
    }
    /**
     * Queues a Motion event at each edge of the camera's motion sensor's Motion Detected, which carries no motion while Motion Enabled reads off.
     * @param detected - Whether motion is detected.
     * @private
     */
    motionChanged(detected) {
        this.enqueue({ active: detected, type: CameraBufferEventType.MOTION });
    }
    // The identity's stored entry, empty without an identity, each part the record leaves out written as a debug event under the record's debug name.
    loadEntry() {
        if (this.identity === undefined) {
            return {};
        }
        return RecordingProvisioning.load(this.identity.username, this.identity.accessoryUUID, part => this.reporter.debug(PROVISIONING_DEBUG, 'part-unreadable', () => ({
            part,
            sentence: `A stored recording provisioning entry holds an unreadable ${part}, which is left out.`,
        }))) ?? {};
    }
    /* Builds the identity's event queue from the record's sequence mark, sets Buffer Event Sequence Number to it at once and saves the queue's counter as the
     * mark at once, held from that call as the newest mark the camera wants on disk, which is why no number is used twice across a crash, a clip number or
     * a hub's write saved while that save waits carrying the counter too. A restored mark within two skip-aheads of 2^64 reads as absent, and the counter
     * cannot wrap.
     */
    buildEvents() {
        let restoredMark = this.entry.sequenceMark;
        if (restoredMark !== undefined && restoredMark >= MARK_LIMIT) {
            this.debug('sequence-mark-dropped', () => ({
                sentence: 'A restored event sequence mark lies within two skip-aheads of 2^64. The event queue starts as if none was stored.',
            }));
            restoredMark = undefined;
        }
        this.events = new CameraEventQueue({ reporter: this.reporter, restoredMark });
        guardedUpdate(this.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber), this.events.characteristicValue);
        this.saveMark();
    }
    // Queues an event, sets Buffer Event Sequence Number to the queue's counter, and saves the counter as the mark once it passes the held one by half a
    // skip-ahead.
    enqueue(event) {
        const events = this.events;
        if (events === undefined || this.destroyed) {
            return;
        }
        events.enqueue(event);
        guardedUpdate(this.services.buffer.getCharacteristic(Characteristic.BufferEventSequenceNumber), events.characteristicValue);
        if (events.sequenceNumber - (this.entry.sequenceMark ?? 0n) >= SKIP_AHEAD / 2n) {
            this.saveMark();
        }
    }
    // Saves the queue's counter as the sequence mark, beside the held clip mark, into the record as it stands, and the save writes back no part of the
    // package the record does not hold. The mark moves outside any write a hub makes, which is why nothing waits on its save. The camera holds the new mark
    // at once, before its save, as the newest it wants on disk, which is why a clip number or a hub's write saved meanwhile carries it and an event queued
    // while the save waits starts no save of its own. A save that fails puts back the mark held before it, where the management still stands for the
    // identity the save was made under and still holds that save's mark, which is what makes the next event save again, and is a storage-failed problem
    // naming the failure, the camera serving from memory.
    saveMark() {
        const identity = this.identity;
        if (this.events === undefined || identity === undefined || this.destroyed) {
            return;
        }
        const previous = this.entry.sequenceMark;
        const sequenceMark = this.events.sequenceNumber;
        this.entry = { ...this.entry, sequenceMark };
        void RecordingProvisioning.saveMarks(identity.username, identity.accessoryUUID, { clipMark: this.entry.clipMark, sequenceMark }).catch((error) => {
            if (this.serves(identity) && this.entry.sequenceMark === sequenceMark) {
                this.entry = { ...this.entry, sequenceMark: previous };
            }
            this.storageFailed(`The camera's recording provisioning record could not be written: ${errorMessage(error)}`, error);
        });
    }
    /* Takes the next clip number, the held clip mark plus one. The mark is held at once, before its save, as the sequence mark is: the held marks are the
     * newest the camera wants on disk, which is why allocations in flight each take a number of their own and a sequence mark or a hub's write saved
     * meanwhile carries the clip mark. The number is answered only once it is saved as the mark, beside the held sequence mark, into the record as it
     * stands, which is why no number is used again, across a crash or by another clip, no older sequence mark is written over a newer one, and no part of
     * the package the record does not hold is written back. It rejects when the record cannot save it, the number spent, and once the management's destroy
     * has started. No unsaved number is used.
     */
    async allocate() {
        const { accessoryUUID, username } = this.served();
        const clipMark = (this.entry.clipMark ?? 0n) + 1n;
        this.entry = { ...this.entry, clipMark };
        await RecordingProvisioning.saveMarks(username, accessoryUUID, { clipMark, sequenceMark: this.entry.sequenceMark });
        return clipMark;
    }
    // Whether the management stands and still serves the identity a write was made under: a destroy, or a context naming another identity, during the
    // write's wait leaves its outcome to no one.
    serves(identity) {
        return !this.destroyed && this.identity === identity;
    }
    async eventCommand({ command, limit, sequenceNumber }) {
        this.served();
        const events = this.events;
        if (command === BufferEventCommandType.QUERY) {
            return {
                events: events.query(sequenceNumber, limit),
            };
        }
        events.acknowledge(sequenceNumber);
        return { events: [] };
    }
    /* Hands the feed a hub's verdict on the fragment its Start names, of the sensor its time names, holds each clip at a Should Not Record verdict on the
     * fragment the feed found, and lets each clip read its window again. The debug event states how far the time stood from the start of the fragment the
     * feed finds for it, in milliseconds, negative where the time stood before it, and states none where the feed finds none: its body is built only where
     * the event has a listener, which is why the lookup runs for it alone.
     */
    async activityCommand({ activity, start }) {
        const record = activity === BufferActivity.SHOULD_RECORD;
        this.debug('fragment-judged', () => {
            const verdict = record
                ? 'Should Record'
                : 'Should Not Record';
            const found = this.feed.fragmentAt(start, 'start');
            return {
                ...(found && { apart: Number(distance(found.fragment.place, start)) / NTP_MILLISECOND }),
                sentence: `Buffer Activity Command judges the fragment at ${start} ${verdict}.`,
                start: String(start),
                verdict,
            };
        });
        const judged = this.feed.judged(start, record);
        for (const clip of this.clips.keys()) {
            if (!record && judged !== undefined) {
                clip.holdBefore(judged.recording, judged.index);
            }
            clip.reconsider();
        }
        return {};
    }
    /* Buffer Upload Command, through the hub's Session ID, which names a chain of clips the camera may cut, each clip at most five minutes of the hub's
     * timeline. A Start under a new Session ID joins a clip the camera opened whose five minutes its place falls in, as join states, or opens a chain of one. A
     * Stop, a Start or a StartAndStop under a known Session ID reaches the clip reached states: a Stop stops it, a Start resumes it where it is paused, and a
     * StartAndStop also sets its stop; one that reaches no clip to act on is answered its own clip's Clip ID and changes nothing, but for a Stop or a
     * StartAndStop that reaches a pending next open, whose stop the next clip takes as its own, a plain Start handing it nothing. A StartAndStop sets its stop
     * on the clip it opens or joins as well. A chain's Session IDs answer for the tail once every clip of it has ended.
     */
    async uploadCommand(request) {
        this.served();
        const { command, sessionID, start } = request;
        const chain = this.chains.get(sessionID);
        if (command === BufferUploadCommandType.STOP) {
            const { action, place } = stopOf(request, this.debug);
            if (chain === undefined) {
                this.debug('stop-refused-no-session', () => ({ sentence: 'Buffer Upload Command refuses a Stop naming no session.' }));
                throw new HapStatusError(HAPStatus.RESOURCE_DOES_NOT_EXIST);
            }
            const { acts, clip, next } = this.reached(chain, sessionID, place);
            if (acts) {
                clip.stopAt(place, action);
            }
            else if (next !== undefined) {
                next.stop = { action, place };
            }
            return { clipID: clip.clipID };
        }
        // The codec requires none of the optional fields, which is why a Start without its place, or a StartAndStop without its Stop, is refused before it changes anything.
        if (start === undefined) {
            this.debug('start-refused-no-place', () => ({ sentence: 'Buffer Upload Command refuses a Start without its place.' }));
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        const bound = command === BufferUploadCommandType.START_AND_STOP
            ? stopOf(request, this.debug)
            : undefined;
        let clip;
        if (chain === undefined) {
            const sensorUUID = this.feed.sensorAt(start);
            clip = this.join(sessionID, start, sensorUUID) ?? await this.open({ kind: 'start', sensorUUID, start }, (opened) => {
                this.name(this.attach(new ClipChain(), opened), sessionID, opened, start);
            });
        }
        else {
            const reached = this.reached(chain, sessionID, start);
            if (!reached.acts) {
                if (bound !== undefined && reached.next !== undefined) {
                    reached.next.stop = bound;
                }
                return { clipID: reached.clip.clipID };
            }
            clip = reached.clip.state === 'paused'
                ? await this.resume(chain, reached.clip, sessionID, start)
                : reached.clip;
        }
        if (bound !== undefined) {
            clip.stopAt(bound.place, bound.action);
        }
        return { clipID: clip.clipID };
    }
    /* The clip a command under a known Session ID reaches at a place, and whether the command acts on it. A Session ID whose clip the camera never cut
     * reaches that clip, ended or not, as at a chain of one. Once the camera has cut it, the command reaches the chain's open clip where its place lies past
     * the hub's own cut, the Session ID's Start place plus the span limit and half the open clip's first fragment, which holds whatever the drift between
     * the camera's cuts and the hub's; nearer, or with no open clip, it is answered its own clip's Clip ID and changes nothing. While the chain's next open is
     * pending, a command past that place, read against the fragment the next clip opens at, is answered with that pending open, which a Stop or a
     * StartAndStop sets its stop on for the next clip to take.
     */
    reached(chain, sessionID, place) {
        const { clip, start } = chain.sessions.get(sessionID);
        const { next, open } = chain;
        if (!chain.cut(clip)) {
            return { acts: true, clip };
        }
        // The fragment the open clip opened at, or the one the pending next open opens at while its recording still holds it.
        const first = open?.first.duration ?? next?.recording.fragment(next.index)?.duration;
        if (first === undefined || distance(BigInt.asUintN(64, start + CLIP_SPAN_LIMIT + first / 2n), place) <= 0n) {
            return { acts: false, clip };
        }
        return open === undefined
            ? { acts: false, clip, next }
            : { acts: true, clip: open };
    }
    /* The clip a Start under a new Session ID joins: one of the sensor its time names that the camera opened, its chain's open clip, named by no Start,
     * holding no stop and no kept stop place, whose window holds the Start's place, from half its first fragment before its first place to its first place
     * plus the span limit, where the feed finds no fragment start of that sensor at the place or finds one on the clip's own recording at or after its first
     * fragment; the clip whose first place lies nearest the Start's takes it where several qualify. A Start that joins is answered that clip's Clip ID and
     * queues no event, and its Session ID names the chain from then on. Every clip a hub's Start opened is named, which is why a Start joins no clip a hub
     * opened.
     */
    join(sessionID, start, sensorUUID) {
        const found = this.feed.fragmentAt(start, 'start', sensorUUID);
        let joined;
        for (const [clip, chain] of this.clips) {
            const offset = distance(clip.first.place, start);
            const apart = offset < 0n
                ? -offset
                : offset;
            if (clip.sensorUUID !== sensorUUID || chain.open !== clip || chain.named(clip) || clip.bounded || offset * 2n < -clip.first.duration || offset > CLIP_SPAN_LIMIT
                || (found !== undefined && !clip.reads(found)) || (joined !== undefined && joined.apart <= apart)) {
                continue;
            }
            joined = { apart, chain, clip };
        }
        if (joined === undefined) {
            return undefined;
        }
        const { chain, clip } = joined;
        this.name(chain, sessionID, clip, start);
        this.debug('clip-joined', () => ({
            clipID: String(clip.clipID),
            sentence: `Buffer Upload Command joins a Start to clip ${clip.clipID}.`,
        }));
        return clip;
    }
    /* Opens a clip at the fragment a hub's Start names, or at the fragment a cut names for the camera's own next clip. It is refused where the management
     * stops serving the identity it was asked under or the chain it carries on is not live, while recording is disallowed or the accessory is unpublished,
     * whatever the plugin states of the camera's source, while the camera holds no upload credential or no publishing point, or no Camera Key a content key
     * derives from, each a refusal that also raises the problem refusalWarning states, and with no recording to draw on: for a Start, a place that matches no
     * fragment start within half a fragment across the recordings the feed keeps of its sensor, and for a cut, a fragment the recording does not hold, each
     * read as it stands, or one whose bytes are released. Its Clip ID is saved before the answer, and a save that fails opens and queues nothing. Video keeps
     * arriving while the save is waited for, and the camera can be destroyed or handed another identity: the open is checked again once its number is saved,
     * and one refused then has spent its number. The clip goes where adopt puts it in the turn it is made, and its reader opens in this same turn as the
     * check that found the fragment's bytes.
     */
    async open(at, adopt) {
        const identity = at.kind === 'cut'
            ? at.next.identity
            : this.served();
        this.startable(at, identity);
        let clipID;
        try {
            clipID = await this.allocate();
        }
        catch (error) {
            this.storageFailed(at.kind === 'cut'
                ? `The camera could not save the number of its own next clip, which carries its recording on past a clip's five minutes: ${errorMessage(error)}`
                : `Buffer Upload Command could not save the clip number: ${errorMessage(error)}`, error);
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        const { found, readiness } = this.startable(at, identity);
        this.enqueue({ cmafSessionID: clipID, type: CameraBufferEventType.CMAF_SESSION_START });
        const { contentKey, credential, point } = readiness;
        const clip = new ClipSession({
            clipID,
            context: this.clipContext,
            from: found.fragment.index,
            identity: {
                contentKey,
                credential,
                point,
                userAgent: this.userAgent(),
            },
            recording: found.recording,
        });
        adopt(clip);
        this.debug('clip-opened', () => ({
            clipID: String(clipID),
            fragment: found.fragment.index,
            sentence: `Clip ${clipID} opens at fragment ${found.fragment.index}.`,
        }));
        return clip;
    }
    /* The checks an open passes before its number is taken and again once it is saved, each refusal written as its debug event: the identity it was asked
     * under still served and the chain it carries on still live, recording allowed and published, the camera provisioned, a Camera Key the camera can
     * encrypt with, and a fragment whose bytes are served where it opens. A cut's fragment is read from its recording as it stands, its bytes absent once
     * released.
     */
    startable(at, identity) {
        const { readiness } = this;
        if (!this.serves(identity) || (at.chain !== undefined && at.chain.state !== 'live')) {
            this.refuse(at, 'ended');
        }
        // Recording switched off and an unpublished accessory follow the user's own choice, which is why their refusal raises no warning.
        if (!this.policy.recordingPublished()) {
            this.refuse(at, 'not-ready');
        }
        // A camera that cannot upload, holding no upload credential or no publishing point, or unable to encrypt a clip's video and audio, refuses before any
        // fragment is read or any event queued, and at the first check before any clip number is spent, a hub's Start and its own cut warned of alike.
        if (readiness.kind !== 'ready') {
            this.refusalWarning(readiness);
            this.refuse(at, readiness.kind === 'unprovisioned'
                ? 'unprovisioned'
                : 'keyless');
        }
        const found = at.kind === 'cut'
            ? {
                fragment: at.next.recording.fragment(at.next.index),
                recording: at.next.recording,
            }
            : this.feed.fragmentAt(at.start, 'start', at.sensorUUID);
        if (found?.fragment?.bytes === undefined) {
            this.refuse(at, 'no-recording');
        }
        return {
            found: { fragment: found.fragment, recording: found.recording },
            readiness,
        };
    }
    // Writes the debug event of an open's refusal, a hub's Start's own or the one the camera's own next clip states, and refuses it.
    refuse(at, refusal) {
        if (at.kind === 'cut') {
            this.debug('next-clip-refused', () => ({
                refusal,
                sentence: `The camera opens no next clip at fragment ${at.next.index}, because ${NEXT_REFUSALS[refusal]}`,
            }));
        }
        else {
            const { kind, sentence } = START_REFUSALS[refusal];
            this.debug(kind, () => ({ sentence }));
        }
        throw new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    }
    /* Raises an upload-refused problem for a clip refused for want of an upload credential, a publishing point or a Camera Key the camera can encrypt a clip
     * with, by the rule of a repeated warning: at the first such refusal since the reason it cannot upload last turned, and after it only once the interval
     * has passed since the last such problem, then naming how many clips the camera has refused since that problem, this one among them. A hub that repeats a
     * refused Start cannot flood the camera's channel or the console.
     */
    refusalWarning(readiness) {
        const due = this.refusals.occur();
        if (due === undefined) {
            return;
        }
        const since = due.since === undefined
            ? ''
            : ` The camera has refused ${counted(due.since, 'request')} for a clip since the last warning.`;
        this.reporter.problem({ kind: 'upload-refused', level: 'warning', sentence: `No clip is uploaded, because ${refusalReason(readiness)}${since}` });
    }
    /* Resumes a paused clip at the fragment a Start names among the recordings of the clip's own sensor, refusing while that fragment's bytes are gone, the
     * clip staying paused with its stop. Where that fragment ends past the clip's bound, the fragment opens the next clip of the chain, the Start's Session ID
     * naming it from then on, and the paused clip finalizes at its pause's stop, sending nothing of the resume; a refused open leaves it paused.
     */
    async resume(chain, clip, sessionID, start) {
        const { sensorUUID } = clip;
        const found = this.feed.fragmentAt(start, 'start', sensorUUID);
        if (found?.fragment.bytes === undefined) {
            this.debug('resume-refused-no-recording', () => ({ sentence: 'Buffer Upload Command refuses a resume with no recording to draw on.' }));
            throw new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
        }
        if (!clip.pastBound(found.fragment)) {
            clip.resume(found.recording, found.fragment.index);
            return clip;
        }
        return await this.open({
            chain,
            kind: 'start',
            sensorUUID,
            start,
        }, (opened) => {
            clip.stopAt(start, BufferUploadStopAction.FINALIZE);
            this.name(this.attach(chain, opened), sessionID, opened, start);
        });
    }
    /* The cut of a clip: the chain's next open, which holds where it opens, the Stop it takes and the identity the cut ran under, queued on the management's
     * command queue behind every hub command before it and ahead of every one after it. A clip runs only while the management serves an identity and holds
     * the clip in a chain. The open's every outcome settles the chain: its success adds the clip, applies the Stop handed on and clears the next open, and a
     * refusal, a failed save or a throw clears the next open and starts the chain's tail where nothing of it runs. Its rejection is taken here, a refusal and
     * a failed save having written their debug event or raised their problem.
     */
    clipCut(clip, carried) {
        const chain = this.clips.get(clip);
        const next = { ...carried, identity: this.identity };
        chain.next = next;
        void this.queue.run(async () => await this.open({ chain, kind: 'cut', next }, (opened) => {
            this.attach(chain, opened);
            if (next.stop !== undefined) {
                opened.stopAt(next.stop.place, next.stop.action);
            }
            chain.next = undefined;
        })).catch((error) => {
            chain.next = undefined;
            this.settle(chain);
            if (!(error instanceof HapStatusError)) {
                this.debug('next-clip-failed', () => ({
                    message: errorMessage(error),
                    sentence: `The camera opens no next clip at fragment ${next.index}, because it met a failure of its own: ${errorMessage(error)}`,
                }));
            }
        });
    }
    // Puts a clip in a chain and among the clips held, answering the chain.
    attach(chain, clip) {
        chain.clips.push(clip);
        this.clips.set(clip, chain);
        return chain;
    }
    // Names a chain by a Session ID, with the clip its Start opened or joined and the place that Start named.
    name(chain, sessionID, clip, start) {
        chain.sessions.set(sessionID, { clip, start });
        this.chains.set(sessionID, chain);
    }
    // Ends every open or paused clip of every chain with CMAF Error CANCELED, each queuing its event as any ended clip does, and ends each chain, which means
    // a camera's own open queued across the boundary opens nothing.
    cancelClips() {
        for (const [clip, chain] of this.clips) {
            chain.state = 'ended';
            clip.end(CMAFError.CANCELED);
        }
    }
    // An ended clip settles its chain.
    clipEnded(clip) {
        this.settle(this.clips.get(clip));
    }
    // Starts a chain's tail once every clip of it has ended with no next open pending: its Session IDs answer for the tail, on an unreferenced timer, and the
    // chain is then forgotten.
    settle(chain) {
        if (chain.state === 'forgotten' || chain.tail !== undefined || chain.next !== undefined || chain.clips.some(({ state }) => state !== 'ended')) {
            return;
        }
        chain.tail = setTimeout(() => this.forget(chain), ENDED_TAIL);
        chain.tail.unref();
    }
    // Forgets a chain: its tail's timer released, its Session IDs dropped from the chains held, and its clips leaving the clips held.
    forget(chain) {
        clearTimeout(chain.tail);
        chain.tail = undefined;
        chain.state = 'forgotten';
        for (const sessionID of chain.sessions.keys()) {
            this.chains.delete(sessionID);
        }
        for (const clip of chain.clips) {
            this.clips.delete(clip);
        }
    }
    // Forgets every chain at once, at a new context and a destroy.
    forgetChains() {
        for (const chain of new Set(this.clips.values())) {
            this.forget(chain);
        }
    }
    // The User-Agent of a clip's requests: the library as its name and version joined by a dash, then the camera's Accessory Information as it reads when
    // the clip opens.
    userAgent() {
        const information = this.accessoryInformation;
        const field = (type) => userAgentField(information?.getCharacteristic(type).value);
        return `HKSV/3.0 HAP-NodeJS-${libraryVersion()} (${field(Characteristic.Manufacturer)}; ${field(Characteristic.Model)}; ${field(Characteristic.FirmwareRevision)})`;
    }
    // Reports a write of the camera's recording provisioning record that failed as the camera's storage-failed problem, at the level `warning`, the sentence
    // naming the failure and the thrown value carried as thrown.
    storageFailed(sentence, error) {
        this.reporter.problem({
            error,
            kind: 'storage-failed',
            level: 'warning',
            sentence,
        });
    }
    /**
     * Releases everything the management holds, each clip ended and its upload closed; from the moment it starts the management writes nothing to the record.
     */
    async destroy() {
        this.destroyed = true;
        this.pendingKey = undefined;
        const clips = [
            ...this.clips.keys(),
        ];
        this.cancelClips();
        this.forgetChains();
        this.events = undefined;
        this.stack.dispose();
        await Promise.all(clips.map(async (clip) => clip.settled()));
    }
    bind() {
        const point = this.services.buffer.getCharacteristic(Characteristic.CameraRecordingPublishingPoint);
        const certificate = this.services.certificate.getCharacteristic(Characteristic.CameraClientCertificate);
        const cameraKey = this.services.key.getCharacteristic(Characteristic.CameraKey);
        point.onGet(() => this.entry.publishingPoint === undefined
            ? ''
            : encodeCameraRecordingPublishingPoint(this.entry.publishingPoint));
        certificate.onGet(() => this.entry.credential === undefined
            ? ''
            : encodeCameraClientCertificateRequest({ ca: this.entry.credential.ca, clientCertificate: this.entry.credential.certificate }));
        this.services.key.getCharacteristic(Characteristic.CameraKeyID).onGet(() => this.publish().keyID);
        this.services.certificate.getCharacteristic(Characteristic.CameraClientCertificateStatus).onGet(() => this.publish().status);
        wireControlPoint(this.services.certificate.getCharacteristic(Characteristic.CameraClientCSR), this.queue, this.debug, decodeCameraClientCSRRequest, this.signingRequest.bind(this), encodeCameraClientCSRResponse);
        wireControlPoint(this.services.buffer.getCharacteristic(Characteristic.BufferEventCommand), this.queue, this.debug, decodeBufferEventCommandRequest, this.eventCommand.bind(this), encodeBufferEventCommandResponse);
        wireControlPoint(this.services.buffer.getCharacteristic(Characteristic.BufferUploadCommand), this.queue, this.debug, decodeBufferUploadCommandRequest, this.uploadCommand.bind(this), encodeBufferUploadCommandResponse);
        wireControlPoint(this.services.buffer.getCharacteristic(Characteristic.BufferActivityCommand), this.queue, this.debug, decodeBufferActivityCommandRequest, this.activityCommand.bind(this), () => undefined);
        wireControlPoint(certificate, this.queue, this.debug, clearable(decodeCameraClientCertificateRequest), this.clientCertificate.bind(this), () => undefined);
        wireControlPoint(cameraKey, this.queue, this.debug, decodeCameraKey, this.cameraKey.bind(this), () => undefined);
        wireControlPoint(point, this.queue, this.debug, clearable(decodeCameraRecordingPublishingPoint), this.publishingPoint.bind(this), () => undefined);
    }
    // A provisioning write is served while the management stands and knows the identity it provisions; any other is refused before it changes anything.
    served() {
        if (this.destroyed || this.identity === undefined) {
            throw new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
        }
        return this.identity;
    }
    async signingRequest({ nonce }) {
        const { username } = this.served();
        let request;
        try {
            request = await createSigningRequest(nonce, username);
        }
        catch (error) {
            this.debug('nonce-refused', () => ({
                message: errorMessage(error),
                sentence: `Camera Client CSR refuses a nonce it cannot sign: ${errorMessage(error)}`,
            }));
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        this.pendingKey = request.privateKey;
        return { csr: request.csr, nonceSignature: request.nonceSignature };
    }
    async clientCertificate(request) {
        this.served();
        if (request === CLEAR) {
            await this.save({ cameraKey: undefined, credential: undefined });
            return {};
        }
        const privateKey = this.pendingKey;
        try {
            const certificate = new X509Certificate(request.clientCertificate);
            const ca = new X509Certificate(request.ca);
            if (privateKey === undefined || !certificate.checkPrivateKey(privateKey) || !certificate.verify(ca.publicKey)) {
                throw new Error('The certificate does not certify the pending key under its CA.');
            }
        }
        catch (error) {
            this.debug('certificate-refused', () => ({
                message: errorMessage(error),
                sentence: `Camera Client Certificate refuses a certificate: ${errorMessage(error)}`,
            }));
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        await this.save({
            credential: { ca: request.ca, certificate: request.clientCertificate, privateKey },
        });
        this.pendingKey = undefined;
        return {};
    }
    async cameraKey(cameraKey) {
        this.served();
        await this.save({ cameraKey });
        return {};
    }
    async publishingPoint(point) {
        this.served();
        if (point === CLEAR) {
            await this.save({ publishingPoint: undefined });
            return {};
        }
        try {
            parsePublishingPointURL(point.url);
        }
        catch (error) {
            this.debug('point-refused', () => ({
                message: errorMessage(error),
                sentence: `Camera Recording Publishing Point refuses a point: ${errorMessage(error)}`,
            }));
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        if (point.serverCACertificates.length === 0) {
            this.debug('point-refused-no-server-ca', () => ({ sentence: 'Camera Recording Publishing Point refuses a point with no server CA.' }));
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        await this.save({ publishingPoint: point });
        return {};
    }
    /* Saves the whole entry with a hub's change to a part of it, its held marks with it, the newest the camera wants on disk, and answers the write once the
     * save is on disk, taking the changed entry as the one held where the management stands for the identity the write served. The change is made to the
     * entry held then, its marks among it: a clip can take a number, or an event a sequence mark, while the write waits, and that mark is saved over the
     * entry the write left in the record. A save that fails leaves the entry held as it was, saves that entry back without waiting, which makes it what the
     * store writes and keeps every other camera's entry, and answers the write with a failure the hub repeats; a destroy or another identity during the wait
     * leaves the record to its own. A save that would leave the record as it is writes nothing.
     */
    async save(change) {
        const identity = this.served();
        const { accessoryUUID, username } = identity;
        try {
            await RecordingProvisioning.save(username, accessoryUUID, {
                ...this.entry,
                ...change,
            });
        }
        catch (error) {
            this.storageFailed(`The recording provisioning record could not be saved: ${errorMessage(error)}`, error);
            if (this.serves(identity)) {
                void RecordingProvisioning.save(username, accessoryUUID, this.entry);
            }
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        if (this.serves(identity)) {
            this.setEntry({
                ...this.entry,
                ...change,
            });
        }
    }
    // Takes an entry as the one held: the certificate's end read, whether the camera can upload read, the feed holding while it can, which is what
    // provisioned for uploads means, and the characteristics published. The refusal warning's state is cleared only when the reason the camera cannot upload
    // turns: a write that leaves it refusing for the same reason, a hub writing the same key again among them, brings no warning sooner than the interval.
    setEntry(entry) {
        const previous = this.readiness;
        this.entry = entry;
        this.certificateEnd = undefined;
        this.readiness = readinessOf(entry);
        if (previous.kind !== this.readiness.kind || (previous.kind === 'unusable' && this.readiness.kind === 'unusable' && previous.reason !== this.readiness.reason)) {
            this.refusals.reset();
        }
        this.feed.holding = this.readiness.kind === 'ready';
        if (entry.credential !== undefined) {
            try {
                this.certificateEnd = new X509Certificate(entry.credential.certificate).validToDate.getTime();
            }
            catch {
                // A stored certificate that does not parse has no end, and the status reads Needs Update until a hub writes another.
                this.certificateEnd = Number.NEGATIVE_INFINITY;
            }
        }
        this.publish();
    }
    // Computes Camera Key ID and the status from the entry and the clock, and updates each characteristic only when its value turns, which notifies it.
    publish() {
        const keyID = this.entry.cameraKey === undefined
            ? ''
            : encodeCameraKeyID({ keyID: this.entry.cameraKey.keyNumber });
        const needsUpdate = !isWhole(this.entry) || (this.certificateEnd ?? 0) - RENEWAL_WINDOW <= Date.now();
        const status = encodeCameraClientCertificateStatus({ needsUpdate });
        if (this.destroyed) {
            return { keyID, status };
        }
        if (keyID !== this.servedKeyID) {
            this.servedKeyID = keyID;
            guardedUpdate(this.services.key.getCharacteristic(Characteristic.CameraKeyID), keyID);
        }
        if (needsUpdate !== this.servedNeedsUpdate) {
            this.servedNeedsUpdate = needsUpdate;
            guardedUpdate(this.services.certificate.getCharacteristic(Characteristic.CameraClientCertificateStatus), status);
        }
        return { keyID, status };
    }
}
// A command's Stop and what it does there, refusing a command that lacks its place or its action as malformed, its debug event through the writer given.
function stopOf({ stop, stopAction }, debug) {
    if (stop === undefined || stopAction === undefined) {
        debug('stop-refused-no-place', () => ({ sentence: 'Buffer Upload Command refuses a Stop without its place and its action.' }));
        throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    return { action: stopAction, place: stop };
}
// A decoder that reads a write of no bytes as the hub's clear, and every other write through the codec.
function clearable(decode) {
    return value => value === ''
        ? CLEAR
        : decode(value);
}
//# sourceMappingURL=CMAFRecordingManagement.js.map