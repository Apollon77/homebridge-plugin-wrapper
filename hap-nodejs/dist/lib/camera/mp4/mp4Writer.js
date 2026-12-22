import { Buffer } from 'node:buffer';
import { parameterSetUnits } from '../rtp/FrameCutter.js';
import { FRAME_LENGTH_SIZE, HEVC_TYPE_MASK } from '../StreamingOptions.js';
import { readBoxHeader, walkBoxes } from './mp4Boxes.js';
// The track identifiers the writer gives the picture and the sound, the same in every initialization segment and segment it writes.
const VIDEO_TRACK_ID = 1;
const AUDIO_TRACK_ID = 2;
// The brands ffmpeg writes in a fragmented MP4's ftyp: iso5, which default_base_moof needs, as the major brand at minor version 512, then iso5, iso6 and
// mp41 as the compatible brands.
const MAJOR_BRAND = 'iso5';
const MINOR_VERSION = 512;
const COMPATIBLE_BRANDS = ['iso5', 'iso6', 'mp41'];
/* The movie fields ffmpeg writes for a movie whose moov holds no sample: a timescale of 1000, or 48000 once the movie holds a sound track, which no field
 * counts in since the movie's duration is zero, and a next track identifier of 2, its value for a movie written before any of its samples.
 */
const MOVIE_TIMESCALE = 1000;
const SOUND_MOVIE_TIMESCALE = 48000;
const NEXT_TRACK_ID = 2;
// The identity matrix of mvhd and tkhd, in 16.16 and 2.30 fixed point as ISO/IEC 14496-12 writes it.
const MATRIX = [
    0x00010000,
    0,
    0,
    0,
    0x00010000,
    0,
    0,
    0,
    0x40000000,
];
// The language code of a track whose language is undetermined, ISO 639-2's und packed as three five-bit letters.
const UNDETERMINED_LANGUAGE = 0x55C4;
// A track header's flags marking it enabled and in the movie.
const TRACK_ENABLED_IN_MOVIE = 0x3;
// A data reference's flag marking the media in the same file.
const SELF_CONTAINED = 0x1;
// A video media header's flag, which ISO/IEC 14496-12 sets to 1.
const VIDEO_MEDIA_HEADER_FLAGS = 0x1;
// The fixed fields of a video sample entry before the boxes it holds, and the octets an hvcC record holds before its count of arrays.
const VISUAL_ENTRY_FIELDS = 78;
const HVCC_ARRAYS_AT = 22;
// HEVC's parameter set NAL unit types, the video, sequence and picture parameter sets from the first to the last, whose arrays an hvc1 entry marks complete
// by the top bit of the octet naming an array's type.
const HEVC_VPS = 32;
const HEVC_PPS = 34;
const ARRAY_COMPLETE = 0x80;
// The tfhd flag counting a run's data from its moof, and the trun flags of the data offset and of each field every sample carries.
const TFHD_DEFAULT_BASE_IS_MOOF = 0x20000;
const TRUN_FIELDS = 0x1 | 0x100 | 0x200 | 0x400 | 0x800;
// The flags of a sync sample, which depends on no other, and of any other picture sample, which depends on one before it and is no sync sample.
const SYNC_SAMPLE_FLAGS = 0x02000000;
const NON_SYNC_SAMPLE_FLAGS = 0x01010000;
// The octets of a box header, of a full box's version and flags, and of each part of a segment's moof that does not grow with its samples.
const HEADER = 8;
const FULL_HEADER = 12;
const MFHD = FULL_HEADER + 4;
const TFHD = FULL_HEADER + 4;
const TFDT = FULL_HEADER + 8;
const TRUN = FULL_HEADER + 8;
const TRUN_SAMPLE = 16;
// A producer reference time box: version 1 with flags 24, then the identifier of the track it times, the NTP time and the media time, 32 bytes in all.
const PRFT_SIZE = 32;
const PRFT_VERSION_AND_FLAGS = 0x01000018;
/**
 * Writes a box of a type holding the parts given in order.
 * @param type - The box's four-character type.
 * @param parts - The box's payload, in order.
 * @returns The box's octets, its 32-bit size counting its header and its parts.
 */
export function box(type, ...parts) {
    const size = parts.reduce((total, part) => total + part.length, HEADER);
    const bytes = Buffer.alloc(size);
    let at = HEADER;
    bytes.writeUInt32BE(size, 0);
    bytes.write(type, 4, 'latin1');
    for (const part of parts) {
        bytes.set(part, at);
        at += part.length;
    }
    return bytes;
}
// A full box of a type, its version and flags, holding the parts given in order.
function fullBox(type, version, flags, ...parts) {
    const versionAndFlags = Buffer.alloc(4);
    versionAndFlags.writeUInt32BE((version << 24) | flags);
    return box(type, versionAndFlags, ...parts);
}
// The 32-bit words given, big-endian.
function words(...values) {
    const bytes = Buffer.alloc(values.length * 4);
    for (const [index, value] of values.entries()) {
        bytes.writeUInt32BE(value, index * 4);
    }
    return bytes;
}
// The movie header: no creation or modification time, the movie's timescale, no duration, a rate of 1.0 and full volume, the identity matrix and the next
// track identifier.
function movieHeader(timescale) {
    const fields = Buffer.alloc(96);
    fields.writeUInt32BE(timescale, 8);
    fields.writeUInt32BE(0x00010000, 16);
    fields.writeUInt16BE(0x0100, 20);
    words(...MATRIX).copy(fields, 32);
    fields.writeUInt32BE(NEXT_TRACK_ID, 92);
    return fullBox('mvhd', 0, 0, fields);
}
/* A track header: no creation or modification time, the track's identifier, no duration, the identity matrix, and for a picture its width and height in
 * 16.16 fixed point, or for sound the alternate group 1 and full volume.
 */
function trackHeader(id, video) {
    const fields = Buffer.alloc(80);
    fields.writeUInt32BE(id, 8);
    if (video === undefined) {
        fields.writeUInt16BE(1, 30);
        fields.writeUInt16BE(0x0100, 32);
    }
    words(...MATRIX).copy(fields, 36);
    if (video !== undefined) {
        fields.writeUInt32BE(video.width * 0x10000, 72);
        fields.writeUInt32BE(video.height * 0x10000, 76);
    }
    return fullBox('tkhd', 0, TRACK_ENABLED_IN_MOVIE, fields);
}
// A media header: no creation or modification time, the track's timescale, no duration and an undetermined language.
function mediaHeader(timescale) {
    const fields = Buffer.alloc(20);
    fields.writeUInt32BE(timescale, 8);
    fields.writeUInt16BE(UNDETERMINED_LANGUAGE, 16);
    return fullBox('mdhd', 0, 0, fields);
}
// A handler: its type after 32 bits of pre-definition, twelve reserved octets, and its name ending in a zero octet.
function handler(type, name) {
    return fullBox('hdlr', 0, 0, Buffer.alloc(4), Buffer.from(type, 'latin1'), Buffer.alloc(12), Buffer.from(`${name}\0`, 'latin1'));
}
/* One track's trak: its header, then its media of a media header, a handler, a media information box of the medium's header, a data information box
 * naming the media as this file's own, and a sample table describing the one sample entry and holding no sample, every sample being in a fragment.
 */
function track(id, timescale, sampleEntry, video) {
    const mediaInformation = video === undefined
        ? fullBox('smhd', 0, 0, Buffer.alloc(4))
        : fullBox('vmhd', 0, VIDEO_MEDIA_HEADER_FLAGS, Buffer.alloc(8));
    return box('trak', trackHeader(id, video), box('mdia', mediaHeader(timescale), video === undefined
        ? handler('soun', 'SoundHandler')
        : handler('vide', 'VideoHandler'), box('minf', mediaInformation, box('dinf', fullBox('dref', 0, 0, words(1), fullBox('url ', 0, SELF_CONTAINED))), box('stbl', fullBox('stsd', 0, 0, words(1), sampleEntry), fullBox('stts', 0, 0, words(0)), fullBox('stsc', 0, 0, words(0)), fullBox('stsz', 0, 0, words(0, 0)), fullBox('stco', 0, 0, words(0))))));
}
// The NAL units of parameter sets in the form a keyframe carries them, each behind its four-octet length.
function unitsOf(parameterSets) {
    const units = [];
    for (let at = 0; at + FRAME_LENGTH_SIZE <= parameterSets.length;) {
        const end = at + FRAME_LENGTH_SIZE + parameterSets.readUInt32BE(at);
        units.push(parameterSets.subarray(at + FRAME_LENGTH_SIZE, end));
        at = end;
    }
    return units;
}
// Whether an hvc1 entry marks an hvcC array of a NAL unit type complete: an array of parameter sets, as ffmpeg marks them, and no other.
function marksComplete(type) {
    return (type >= HEVC_VPS) && (type <= HEVC_PPS);
}
/* The stream's own hvcC as an hvc1 entry carries it, each parameter set array marked complete as ffmpeg marks it in an hvc1 entry, where an hev1 entry's
 * record may leave it unmarked. The stream reader read the record whole: each array is there to walk.
 */
function markedRecord(hvcC, payload) {
    const record = Buffer.from(hvcC);
    let at = payload + HVCC_ARRAYS_AT + 1;
    for (let array = 0; array < record[payload + HVCC_ARRAYS_AT]; array++) {
        const count = record.readUInt16BE(at + 1);
        if (marksComplete(record[at] & HEVC_TYPE_MASK)) {
            record[at] |= ARRAY_COMPLETE;
        }
        at += 3;
        for (let unit = 0; unit < count; unit++) {
            at += 2 + record.readUInt16BE(at);
        }
    }
    return record;
}
/* An hvcC holding the stream's own record's fields through its length size and arrays of the parameter sets given, one array for each NAL unit type in the
 * order of their types, each unit behind its 16-bit length and each parameter set array marked complete.
 */
function recordWith(record, parameterSets) {
    const arrays = new Map();
    for (const unit of unitsOf(parameterSets)) {
        const type = (unit[0] >> 1) & HEVC_TYPE_MASK;
        const units = arrays.get(type);
        if (units === undefined) {
            arrays.set(type, [unit]);
        }
        else {
            units.push(unit);
        }
    }
    const parts = [...arrays].sort(([left], [right]) => left - right).flatMap(([type, units]) => {
        const head = Buffer.alloc(3);
        const completeness = marksComplete(type)
            ? ARRAY_COMPLETE
            : 0;
        head.writeUInt8(completeness | type, 0);
        head.writeUInt16BE(units.length, 1);
        return [
            head,
            ...units.flatMap((unit) => {
                const length = Buffer.alloc(2);
                length.writeUInt16BE(unit.length);
                return [length, unit];
            }),
        ];
    });
    return box('hvcC', record.subarray(0, HVCC_ARRAYS_AT), Buffer.from([arrays.size]), ...parts);
}
/* The picture's sample entry as hvc1: the stream's own entry's fields and boxes, its hvcC among them with its parameter set arrays marked complete, or
 * with its arrays written from the parameter sets given when the stream's record holds none.
 */
function videoEntry(video, parameterSets) {
    const { sampleEntry } = video;
    // The stream reader read the entry whole: its header and fields are there to read.
    const headerLength = readBoxHeader(sampleEntry).length;
    const boxes = walkBoxes(sampleEntry, headerLength + VISUAL_ENTRY_FIELDS).boxes.map(({ end, payload, start, type }) => {
        if (type !== 'hvcC') {
            return sampleEntry.subarray(start, end);
        }
        return parameterSets === undefined
            ? markedRecord(sampleEntry.subarray(start, end), payload - start)
            : recordWith(sampleEntry.subarray(payload, end), parameterSets);
    });
    return box('hvc1', sampleEntry.subarray(headerLength, headerLength + VISUAL_ENTRY_FIELDS), ...boxes);
}
/**
 * Writes an initialization segment of the stream's picture and, when given, its sound, holding the boxes ffmpeg writes for the same tracks under
 * `empty_moov+default_base_moof`: an `ftyp` of ffmpeg's brands and a `moov` of an `mvhd`, a `trak` for each track and an `mvex` of a `trex` for each. The
 * picture is track 1, its entry written as `hvc1` with the stream's own entry's fields and boxes, and the sound is track 2, its Opus entry the stream's own
 * whole, each track at its stream's timescale and holding no sample.
 * @param options - The tracks, and the parameter sets for a picture whose description holds none.
 * @returns The segment's octets.
 * @throws RangeError for a picture whose description holds no parameter sets when none are given, since an `hvc1` entry cannot be decoded without them.
 */
export function writeInitializationSegment(options) {
    const { audio, parameterSets, video } = options;
    const own = video.parameterSets.length > 0;
    if (!own && ((parameterSets === undefined) || (parameterSets.length === 0))) {
        throw new RangeError('The stream\'s video track carries no parameter sets in its sample entry and none were given, and an hvc1 sample entry cannot be '
            + 'decoded without them.');
    }
    const movieTimescale = audio === undefined
        ? MOVIE_TIMESCALE
        : SOUND_MOVIE_TIMESCALE;
    const tracks = [
        track(VIDEO_TRACK_ID, video.timescale, videoEntry(video, own ? undefined : parameterSets), video),
    ];
    // Each track's trex names its first sample entry and no default, since every sample of a segment states its own fields.
    const trackExtends = [
        fullBox('trex', 0, 0, words(VIDEO_TRACK_ID, 1, 0, 0, 0)),
    ];
    if (audio !== undefined) {
        tracks.push(track(AUDIO_TRACK_ID, audio.timescale, audio.sampleEntry));
        trackExtends.push(fullBox('trex', 0, 0, words(AUDIO_TRACK_ID, 1, 0, 0, 0)));
    }
    return Buffer.concat([
        box('ftyp', Buffer.from(MAJOR_BRAND, 'latin1'), words(MINOR_VERSION), Buffer.from(COMPATIBLE_BRANDS.join(''), 'latin1')),
        box('moov', movieHeader(movieTimescale), ...tracks, box('mvex', ...trackExtends)),
    ]);
}
/**
 * Writes the initialization segment of a run that opens on a keyframe: the picture's parameter sets come from its description, or, for a stream that
 * carries them in its keyframes alone, from the keyframe's own units.
 * @param options - The tracks and the keyframe.
 * @param options.audio - The sound's description, absent for a segment of picture alone.
 * @param options.keyframe - The keyframe the run opens on, each of its NAL units behind its four-octet length.
 * @param options.video - The picture's description.
 * @returns The segment's octets.
 * @throws RangeError where neither the picture's description nor the keyframe holds parameter sets, as {@link writeInitializationSegment} throws.
 */
export function writeKeyframeInitializationSegment(options) {
    const { audio, keyframe, video } = options;
    const parameterSets = video.parameterSets.length === 0
        ? parameterSetUnits(keyframe)
        : undefined;
    return writeInitializationSegment({ audio, parameterSets, video });
}
/**
 * Writes a movie of one picture: the initialization segment {@link writeKeyframeInitializationSegment} writes for the picture alone, then one segment of
 * sequence number 1 holding the keyframe as its one sample, sync, at decode time 0 with a composition offset of 0 and the duration given.
 * @param options - The sample's duration, the keyframe and the picture's description.
 * @param options.duration - The duration of the movie's one sample, in the picture's timescale.
 * @param options.keyframe - The keyframe, each of its NAL units behind its four-octet length.
 * @param options.video - The picture's description.
 * @returns The movie's octets.
 * @throws RangeError where neither the picture's description nor the keyframe holds parameter sets.
 */
export function writeKeyframeMovie(options) {
    const { duration, keyframe, video } = options;
    return Buffer.concat([
        writeKeyframeInitializationSegment({ keyframe, video }),
        writeSegment({
            sequenceNumber: 1,
            video: {
                decodeTime: 0n,
                samples: [
                    {
                        compositionOffset: 0,
                        data: keyframe,
                        duration,
                        sync: true,
                    },
                ],
            },
        }),
    ]);
}
// The octets of a track's traf: its headers and a trun entry for each sample.
function trackFragmentLength(samples) {
    return HEADER + TFHD + TFDT + TRUN + (samples * TRUN_SAMPLE);
}
/**
 * The octets of the segment {@link writeSegment} writes for tracks of these lengths, its `moof` and its `mdat`, which is how a caller reads a segment's size before
 * it writes one. A track of no samples adds nothing, as it gets no `traf`.
 * @param tracks - Each track's samples and octets.
 * @returns The segment's octets.
 */
export function segmentLength(tracks) {
    return tracks.reduce((total, { octets, samples }) => samples === 0
        ? total
        : total + trackFragmentLength(samples) + octets, HEADER + MFHD + HEADER);
}
/**
 * Writes one segment: a `moof` of an `mfhd` and a `traf` for each track with samples, picture first, then one `mdat` holding their samples in that order.
 * Each `traf` holds a `tfhd` counting its data from the `moof`, a version 1 `tfdt` of its first sample's decode time, and a version 1 `trun` stating its
 * data offset and each sample's duration, size, flags and signed composition offset. A picture's sync samples are flagged sync and its other samples not,
 * and every sound sample is flagged sync. Each sample's octets are copied once, into the segment.
 * @param options - The sequence number and each track's run.
 * @returns The segment's octets.
 */
export function writeSegment(options) {
    const { audio, sequenceNumber, video } = options;
    // Each track with samples, picture first, beside its identifier.
    const runs = [];
    for (const [id, run] of [
        [VIDEO_TRACK_ID, video],
        [AUDIO_TRACK_ID, audio],
    ]) {
        if ((run !== undefined) && (run.samples.length > 0)) {
            runs.push({ id, run });
        }
    }
    const moof = HEADER + MFHD + runs.reduce((total, { run }) => total + trackFragmentLength(run.samples.length), 0);
    const media = runs.reduce((total, { run }) => total + run.samples.reduce((sum, { data }) => sum + data.length, 0), 0);
    const segment = Buffer.alloc(moof + HEADER + media);
    // Where the next box is written in the moof, and where the next sample's octets go in the mdat, counted from the moof's first octet.
    let at = 0;
    let data = moof + HEADER;
    const header = (type, size, versionAndFlags) => {
        segment.writeUInt32BE(size, at);
        segment.write(type, at + 4, 'latin1');
        if (versionAndFlags !== undefined) {
            segment.writeUInt32BE(versionAndFlags, at + HEADER);
        }
        at += versionAndFlags === undefined
            ? HEADER
            : FULL_HEADER;
    };
    header('moof', moof);
    header('mfhd', MFHD, 0);
    segment.writeUInt32BE(sequenceNumber, at);
    at += 4;
    for (const { id, run } of runs) {
        const sound = id === AUDIO_TRACK_ID;
        header('traf', trackFragmentLength(run.samples.length));
        header('tfhd', TFHD, TFHD_DEFAULT_BASE_IS_MOOF);
        segment.writeUInt32BE(id, at);
        at += 4;
        header('tfdt', TFDT, 1 << 24);
        segment.writeBigUInt64BE(run.decodeTime, at);
        at += 8;
        header('trun', TRUN + (run.samples.length * TRUN_SAMPLE), (1 << 24) | TRUN_FIELDS);
        segment.writeUInt32BE(run.samples.length, at);
        segment.writeInt32BE(data, at + 4);
        at += 8;
        for (const sample of run.samples) {
            const flags = (sound || sample.sync)
                ? SYNC_SAMPLE_FLAGS
                : NON_SYNC_SAMPLE_FLAGS;
            segment.writeUInt32BE(sample.duration, at);
            segment.writeUInt32BE(sample.data.length, at + 4);
            segment.writeUInt32BE(flags, at + 8);
            segment.writeInt32BE(sample.compositionOffset, at + 12);
            at += TRUN_SAMPLE;
            data += sample.data.copy(segment, data);
        }
    }
    header('mdat', HEADER + media);
    return segment;
}
/**
 * Writes a producer reference time box, the one builder of the box: version 1 with flags 24, the track it times, and the NTP time that stands at a media
 * time on that track's timeline. Each 64-bit word is written modulo 2^64, because the NTP time wraps with its era.
 * @param trackId - The identifier of the track whose timescale the media time counts in.
 * @param ntpTime - The NTP time, in 32.32 fixed point.
 * @param mediaTime - The media time the NTP time stands at, in the track's timescale.
 * @returns The box's octets.
 */
export function writeProducerReferenceTime(trackId, ntpTime, mediaTime) {
    const bytes = Buffer.alloc(PRFT_SIZE);
    bytes.writeUInt32BE(PRFT_SIZE, 0);
    bytes.write('prft', 4, 'latin1');
    bytes.writeUInt32BE(PRFT_VERSION_AND_FLAGS, 8);
    bytes.writeUInt32BE(trackId, 12);
    bytes.writeBigUInt64BE(BigInt.asUintN(64, ntpTime), 16);
    bytes.writeBigUInt64BE(BigInt.asUintN(64, mediaTime), 24);
    return bytes;
}
//# sourceMappingURL=mp4Writer.js.map