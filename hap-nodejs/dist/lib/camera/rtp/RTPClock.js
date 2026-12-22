import crypto from 'node:crypto';
import { HEAVIEST_MAXIMUM_KBPS } from '../StreamingOptions.js';
/* The RTP clock of one video sensor's tiers and the runs of times each tier's frames are placed on. Every tier of the sensor reads the one clock: a
 * frame captured at one moment carries the same moment on each tier, at its medium's rate. A view that opens from the camera buffer is handed its
 * stretch on timestamps of its own, which begin past every timestamp its tier's picture has been placed at and run at the opening's speed, read from the
 * stretch's own rate, each handed once the live edge reaches it, which is why no picture of an opening stands behind the moment it is sent and the live pictures
 * after it stand above them all. The clock reads no time of its own: every moment it reads is handed in, in milliseconds of a steady clock that a
 * correction of the time of day never moves, and every frame time in microseconds. Timestamps are kept and compared whole, as Numbers that stay exact far
 * beyond any process's life at these rates, and only the wire writes them modulo 2^32.
 */
/**
 * The RTP clock rates of the tiers' codecs: 90 kHz for HEVC video (RFC 7798) and 48 kHz for Opus audio (RFC 7587).
 */
export const CLOCK_RATES = { audio: 48000, video: 90000 };
// The timestamp's 32-bit range, which a clock's offset is drawn from (RFC 3550 5.1).
const TIMESTAMP_RANGE = 0x100000000;
const MILLISECONDS_PER_SECOND = 1000;
const MICROSECONDS_PER_SECOND = 1000000;
// The speed an opening replays a stretch at, as a multiple of the stream's own, for a stretch at or under the specification's heaviest maximum: one speed
// for every such opening, at home and from away, and no option. A heavier stretch replays slower: its burst holds at this multiple of that maximum.
const OPENING_SPEED = 50;
// The step an opening's first timestamp stands past the highest its tier's picture has been placed at, in milliseconds, which a viewer takes as later than
// every picture it was sent, where a picture at that highest timestamp itself is not taken.
const OPENING_STEP = 1;
// The media a run places, each at its own rate.
const MEDIA = ['video', 'audio'];
/**
 * The speed an opening replays a stretch at, as a multiple of the stream's own, from the stretch's rate: the opening speed for a stretch at or under the
 * specification's heaviest maximum, and for a heavier one the speed that holds its burst to the opening speed times that maximum. The replay of a
 * stream past the specification sends no faster than the heaviest stream within it does.
 * @param rate - The stretch's rate, in kilobits a second.
 * @returns The speed.
 */
export function openingSpeed(rate) {
    return (rate <= HEAVIEST_MAXIMUM_KBPS)
        ? OPENING_SPEED
        : OPENING_SPEED * HEAVIEST_MAXIMUM_KBPS / rate;
}
/**
 * One sensor's RTP clock: a moment's timestamp is the clock's offset plus the time from the clock's making to that moment, at the medium's rate.
 */
export class RTPClock {
    origin;
    offset;
    /**
     * Makes a clock.
     * @param origin - The moment the clock is made at, in milliseconds.
     * @param offset - The timestamp of that moment, drawn at random unless one is handed in.
     */
    constructor(origin, offset = crypto.randomInt(TIMESTAMP_RANGE)) {
        this.origin = origin;
        this.offset = offset;
    }
    /**
     * A moment's timestamp at a medium's rate, whole.
     * @param medium - The medium.
     * @param moment - The moment, in milliseconds.
     * @returns The timestamp.
     */
    timestamp(medium, moment) {
        return this.offset + Math.round((moment - this.origin) * CLOCK_RATES[medium] / MILLISECONDS_PER_SECOND);
    }
    /**
     * The moment whose timestamp at a medium's rate is a given one, the inverse of {@link timestamp}.
     * @param medium - The medium.
     * @param timestamp - The timestamp, whole.
     * @returns The moment, in milliseconds.
     */
    momentOf(medium, timestamp) {
        return this.origin + (timestamp - this.offset) * MILLISECONDS_PER_SECOND / CLOCK_RATES[medium];
    }
}
/**
 * One demand's run of times on its sensor's clock, picture and sound together. The run opens at its first sample, picture or sound: its origin is that
 * sample's decode time, which stands at the timestamp of the moment the run opens on each medium's rate, and each sample of the run is placed at that
 * timestamp plus its presentation time's distance from the origin, to the nearest tick. The placement never drifts the way added steps would and the
 * distance between a picture and a sound is the stream's own. A sound timed before the origin is not placed, and a picture timed before it, which only a
 * run a sound opened brings, is placed at the opening. The run ends where its demand reads an end, and the next sample opens a later run at its moment, or,
 * where a medium's timestamp there would not pass the highest placed for that medium, at the least later moment at which each medium's timestamp reaches
 * one tick past its highest: one moment for picture and sound, which is why the distance between them holds across the opening and no run starts behind a
 * timestamp a viewer already has.
 *
 * A view's opening from the camera buffer stands on the same highest picture timestamp. Its first picture stands the opening's step past it, at the
 * picture's rate, and each later picture at its presentation time's distance from its keyframe's presentation time divided by the opening's own speed,
 * which {@link openingSpeed} reads from its stretch's rate as it takes its start. The stretch replays faster than the stream runs, and a picture is
 * handed once the live edge has reached its timestamp, the highest picture placed standing at or above it. The rule is the picture's alone, since only the
 * picture opens.
 */
export class ClockRun {
    clock;
    // Whether the run is open, its origin in microseconds of the stream's times, and each medium's timestamp at its opening.
    running = false;
    origin = 0;
    openings = { audio: 0, video: 0 };
    // Each medium's highest timestamp placed across every run, which a later run and an opening start past, and whether it has placed a sample in the open
    // run.
    highest = { audio: Number.NEGATIVE_INFINITY, video: Number.NEGATIVE_INFINITY };
    placedIn = { audio: false, video: false };
    opening = false;
    /**
     * Makes a run, which opens at its first sample.
     * @param clock - The sensor's clock.
     */
    constructor(clock) {
        this.clock = clock;
    }
    /**
     * Whether the run is open: a sample opened it and no end has been read since.
     */
    get open() {
        return this.running;
    }
    /**
     * Whether the latest sample placed was its medium's first of the run, which carries the run's opening for that medium.
     */
    get opened() {
        return this.opening;
    }
    /**
     * Opens the run at its first sample, at the moment of the release that sends it or the least later moment at which each medium's timestamp reaches one
     * tick past its highest.
     * @param origin - The sample's decode time, in microseconds on its stream's clock.
     * @param moment - The moment of the tier pacer's release that sends the sample, in milliseconds of a steady clock.
     */
    openAt(origin, moment) {
        let at = moment;
        for (const medium of MEDIA) {
            at = Math.max(at, this.clock.momentOf(medium, this.highest[medium] + 1));
        }
        for (const medium of MEDIA) {
            this.openings[medium] = this.clock.timestamp(medium, at);
            this.placedIn[medium] = false;
        }
        this.origin = origin;
        this.running = true;
    }
    /**
     * Where an opening's timestamps start: the opening's step past the highest timestamp the run has placed a picture at, across every run its demand opened,
     * at the picture's rate. A tier's pacer reads it in its turn, after the turn's releases have placed the opening's keyframe: a picture stands placed.
     * @returns The timestamp the opening's keyframe stands at, whole.
     */
    openingStart() {
        return this.highest.video + OPENING_STEP * CLOCK_RATES.video / MILLISECONDS_PER_SECOND;
    }
    /**
     * The timestamp a picture of an opening stands at: the opening's start plus the picture's presentation time's distance from its keyframe's, divided by
     * the opening's speed, at the picture's rate to the nearest tick. A picture presented before its keyframe stands at the start, never below it.
     * @param start - The opening's start, as {@link openingStart} read it as the opening took its keyframe.
     * @param distance - The picture's presentation time less its keyframe's, in microseconds on its stream's clock.
     * @param speed - The opening's speed, as {@link openingSpeed} read it from the opening's stretch as the opening took its start.
     * @returns The picture's timestamp, whole.
     */
    openingTimestamp(start, distance, speed) {
        return start + Math.round(Math.max(distance, 0) * CLOCK_RATES.video / MICROSECONDS_PER_SECOND / speed);
    }
    /**
     * Whether the live edge has reached a picture timestamp: the highest picture the run has placed stands at or above it, which means a picture of an opening
     * handed at it stands at or below every live picture sent from then on.
     * @param timestamp - The picture timestamp, whole.
     * @returns Whether the edge has reached it.
     */
    reached(timestamp) {
        return this.highest.video >= timestamp;
    }
    /**
     * Ends the run, and the next sample opens a later one.
     */
    end() {
        this.running = false;
    }
    /**
     * Places a sample of the open run.
     * @param medium - The sample's medium.
     * @param time - The sample's presentation time, in microseconds on its stream's clock.
     * @returns The sample's timestamp, whole, or `undefined` for a sound timed before the run's origin, which is not placed.
     */
    place(medium, time) {
        const distance = time - this.origin;
        if ((distance < 0) && (medium === 'audio')) {
            return undefined;
        }
        const timestamp = this.openings[medium] + Math.round(Math.max(distance, 0) * CLOCK_RATES[medium] / MICROSECONDS_PER_SECOND);
        this.opening = !this.placedIn[medium];
        this.placedIn[medium] = true;
        this.highest[medium] = Math.max(this.highest[medium], timestamp);
        return timestamp;
    }
}
//# sourceMappingURL=RTPClock.js.map