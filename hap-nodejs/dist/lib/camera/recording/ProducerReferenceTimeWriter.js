import { Buffer } from 'node:buffer';
import { ntpSpan, ntpTime } from '../../util/ntp.js';
import { readTrackBoxEntry, readTrackBoxes, readTrackDefaults, readTrackFragments, readVideoTrackBox, walkBoxes } from '../mp4/mp4Boxes.js';
import { writeProducerReferenceTime } from '../mp4/mp4Writer.js';
// The contract each refused packet breaks. A fragment the writer cannot time would break the clock a hub counts from the recording's first box onward.
const CONTRACT_ERRORS = {
    beforeAnchor: 'The recording yielded a media fragment of a video level before the stream\'s first stamped fragment.',
    beforeInitialization: 'The recording yielded a media fragment before any initialization segment.',
    noVideoTrack: 'The recording yielded an initialization segment with no video track.',
    unreadable: 'The recording yielded a packet whose boxes cannot be read.',
    untimeable: 'The recording yielded a media fragment with no decode time for its video track.',
};
// Reads boxes through the box reader, whose refusal of a malformed box is the unreadable packet's contract error.
function readable(read) {
    try {
        return read();
    }
    catch (error) {
        throw new Error(CONTRACT_ERRORS.unreadable, { cause: error });
    }
}
// A track's sample entry informs a playlist and times nothing: a track that describes none, or an entry the box reader refuses, holds none rather than
// refusing the recording a hub pulls. Every track is keyed from the one read of the moov's tracks the video track is taken from. A playlist names each
// track's codec or none of them, and a track whose identifier an earlier track carries keeps the earlier track's entry.
function sampleEntriesOf(packet, trackBoxes) {
    const entries = new Map();
    for (const trackBox of trackBoxes) {
        const { id } = trackBox.track;
        if (entries.has(id)) {
            continue;
        }
        let entry;
        try {
            entry = readTrackBoxEntry(packet, trackBox);
        }
        catch {
            // An entry the box reader refuses leaves the track holding none.
        }
        entries.set(id, entry);
    }
    return entries;
}
/**
 * Writes a producer reference time box before each media fragment of one recording stream, the box a hub reads the recording's clock from. The video
 * track and its timescale come from the latest initialization segment. The clock is one anchor plus each fragment's decode time: the anchor is the wall
 * clock handed with the stream's first stamped fragment, the one its first picture is stamped at, less that fragment's decode time, with the writer's
 * offset added, and every later box counts on from the first by the recording's own timeline. The wall clock is a whole millisecond, which means the
 * first box states a whole millisecond plus the offset, and a hub that steps from it by whole milliseconds keeps that offset in every time it names: a
 * camera that records more than one sensor gives each sensor's recordings an offset of its own below a millisecond, which tells their times apart.
 *
 * A packet holding no boxes, the one-byte end marker among them, or boxes holding neither an initialization segment nor a fragment, goes out as it came.
 * Every other packet the writer cannot place a box in, or time, is refused with an error naming the contract it breaks.
 *
 * The walk that writes a packet is the only walk of it on the stream, which is why it also answers what it read, for the served recording a camera keeps for its
 * clips: each initialization segment's tracks and each fragment's place in the written bytes, its time and its runs' durations.
 *
 * A camera that records several tiers writes each tier other than the served one as a video level beside the stream, never sent to a hub, and the writer
 * stamps a level's packets on the stream's one anchor through {@link writeLevel}: each level's tracks are read from its own initialization segment and
 * kept by its tier, since every writer names its picture track 1, and a level's fragment is timed by its own video track and read with its own track
 * defaults. A level never sets the anchor, which means a level's fragment before the stream's first stamped fragment is refused.
 */
export class ProducerReferenceTimeWriter {
    // The stream's own tracks, and each level's by its tier.
    stream = {
        trackDefaults: new Map(),
    };
    levels = new Map();
    anchor;
    offset;
    /**
     * Makes the writer of one recording stream.
     * @param offset - What the anchor adds, in NTP units, below a millisecond: 0 for a recording of a camera's first recorded sensor.
     */
    constructor(offset = 0n) {
        this.offset = offset;
    }
    /**
     * Answers the packet to send in place of one the recording yielded.
     * @param packet - The packet as the delegate yielded it.
     * @param wallClock - The wall clock the packet's first picture is stamped at, in whole milliseconds since the Unix epoch, which only the stream's first
     * stamped fragment uses.
     * @returns The packet with a `prft` box written immediately before each `moof` box, or the packet itself.
     * @throws Error naming the contract a packet breaks: a fragment before any initialization segment, one with no decode time for the video track, an
     * initialization segment with no video track, or boxes that cannot be read.
     */
    write(packet, wallClock) {
        return this.writePacket(packet, wallClock).bytes;
    }
    /**
     * Writes a packet as {@link write} does and answers what its walk read beside the bytes to send.
     * @param packet - The packet as the delegate yielded it.
     * @param wallClock - The wall clock the packet's first picture is stamped at, in whole milliseconds since the Unix epoch, which only the stream's first
     * stamped fragment uses.
     * @returns The bytes to send, and the initialization segment and fragments they hold; a packet passed as it came carries no reading.
     * @throws Error naming the contract a packet breaks, as {@link write} does.
     */
    writePacket(packet, wallClock) {
        return this.written(packet, this.stream, wallClock);
    }
    /**
     * Writes a video level's packet as {@link writePacket} writes the stream's, on the stream's one anchor, with the level's own tracks: an initialization
     * segment is read as the level's, kept by its tier, and a fragment is timed and read by the level's tracks.
     * @param tierId - The level's tier.
     * @param packet - The packet as the recorder wrote it.
     * @returns The bytes the level keeps, and the initialization segment and fragments they hold; a packet passed as it came carries no reading.
     * @throws Error naming the contract a packet breaks, as {@link write} does, and for a fragment before the stream's first stamped fragment, which sets the
     * anchor.
     */
    writeLevel(tierId, packet) {
        let tracks = this.levels.get(tierId);
        if (tracks === undefined) {
            tracks = {
                trackDefaults: new Map(),
            };
            this.levels.set(tierId, tracks);
        }
        return this.written(packet, tracks);
    }
    // Writes a packet of the stream or of a level, reading an initialization segment into the tracks given, and stamping each fragment by them. A wall clock
    // is handed with the stream's own packets alone, which set the anchor at its first stamped fragment.
    written(packet, tracks, wallClock) {
        const walk = walkBoxes(packet);
        const fragment = walk.boxes.some(box => box.type === 'moof');
        const moov = walk.boxes.find(box => box.type === 'moov');
        // A walk that read an initialization segment or a fragment and then ended short is refused here, because passing it would leave the stream's next
        // fragment refused as one before any initialization segment, a contract the plugin did not break.
        if (!walk.complete) {
            if (fragment || moov !== undefined) {
                throw new Error(CONTRACT_ERRORS.unreadable);
            }
            return { bytes: packet, fragments: [] };
        }
        if (moov === undefined && !fragment) {
            return { bytes: packet, fragments: [] };
        }
        let initialization;
        if (moov !== undefined) {
            const trackBoxes = readable(() => readTrackBoxes(packet, moov));
            const video = readVideoTrackBox(trackBoxes)?.track;
            if (video === undefined) {
                throw new Error(CONTRACT_ERRORS.noVideoTrack);
            }
            tracks.video = {
                id: video.id,
                timescale: BigInt(video.timescale),
            };
            tracks.trackDefaults = readable(() => readTrackDefaults(packet, moov));
            initialization = {
                sampleEntries: sampleEntriesOf(packet, trackBoxes),
                trackDefaults: tracks.trackDefaults,
                video,
            };
        }
        // Each part written and where the readings lie in the written bytes: the initialization segment's end, and each fragment from its box to its mdat.
        const parts = [];
        const stamped = [];
        let length = 0;
        let initializationEnd = 0;
        let open;
        for (const box of walk.boxes) {
            if (box.type === 'moof') {
                const { bytes, ntpTime, runs } = this.stamp(packet, box, tracks, wallClock);
                open = { end: 0, ntpTime, runs, start: length };
                stamped.push(open);
                parts.push(bytes);
                length += bytes.length;
            }
            parts.push(packet.subarray(box.start, box.end));
            length += box.end - box.start;
            if (box.type === 'moov') {
                initializationEnd = length;
            }
            // A fragment's bytes run to the end of its moof, and on to the end of the first mdat that follows it.
            if (open !== undefined && (box.type === 'moof' || box.type === 'mdat')) {
                open.end = length;
                open = box.type === 'mdat'
                    ? undefined
                    : open;
            }
        }
        const bytes = Buffer.concat(parts, length);
        return {
            bytes,
            fragments: stamped.map(({ end, ntpTime, runs, start }) => ({
                bytes: bytes.subarray(start, end),
                ntpTime,
                runs,
            })),
            initialization: initialization === undefined
                ? undefined
                : {
                    ...initialization,
                    bytes: bytes.subarray(0, initializationEnd),
                },
        };
    }
    // The box for one fragment, timed and read by the tracks given, the anchor set at the stream's first, with the time it carries, reduced modulo 2^64 as
    // the NTP time wraps with its era, and the fragment's runs. A level's fragment, handed no wall clock, is refused while no anchor is set.
    stamp(packet, moof, tracks, wallClock) {
        const { trackDefaults, video } = tracks;
        if (video === undefined) {
            throw new Error(CONTRACT_ERRORS.beforeInitialization);
        }
        const runs = readable(() => readTrackFragments(packet, moof, trackDefaults));
        const decodeTime = runs.find(run => run.trackId === video.id)?.baseMediaDecodeTime;
        if (decodeTime === undefined) {
            throw new Error(CONTRACT_ERRORS.untimeable);
        }
        const elapsed = ntpSpan(decodeTime, video.timescale);
        if (wallClock !== undefined) {
            this.anchor ??= ntpTime(wallClock) - elapsed + this.offset;
        }
        if (this.anchor === undefined) {
            throw new Error(CONTRACT_ERRORS.beforeAnchor);
        }
        const time = BigInt.asUintN(64, this.anchor + elapsed);
        return {
            bytes: writeProducerReferenceTime(video.id, time, decodeTime),
            ntpTime: time,
            runs,
        };
    }
}
//# sourceMappingURL=ProducerReferenceTimeWriter.js.map