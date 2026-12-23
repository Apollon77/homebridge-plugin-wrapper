import { Buffer } from 'node:buffer';
import { ntpSpan } from '../../util/ntp.js';
import { readProducerReferenceTime, readTrackBoxes, readTrackRunData, walkBoxes } from './mp4Boxes.js';
import { box, writeProducerReferenceTime } from './mp4Writer.js';
// The octets of a box header, where a trun's data offset lies in its payload, after its version and flags and its sample count, and where a trex's
// payload ends its track's identifier, after its version and flags.
const HEADER = 8;
const TRUN_DATA_OFFSET_AT = 8;
const TREX_TRACK_END = 8;
// The boxes of a served fragment in the order the recorder writes them, and the refusal of a fragment it does not write.
const FRAGMENT_LAYOUT = ['prft', 'moof', 'mdat'];
const UNSPLITTABLE = 'A served fragment is not laid out as the recorder writes one: a prft box, a moof of an mfhd and a traf for each track, then one mdat.';
/**
 * Splits a served run's initialization segment by track: each track of its `moov` in order, with the initialization segment of that track alone. A run of
 * one track answers that track with the very segment handed in. Otherwise a track's segment is the boxes before the `moov` as served, then a `moov` of every
 * child of the served one in order but the other tracks' `trak` boxes, its `mvex` holding every child but the other tracks' `trex` boxes: the track's own
 * `trak` is carried whole, its sample entry and its identifier the stream's.
 * @param initialization - The run's initialization segment as served.
 * @returns Each track, in the order of the `moov`.
 * @throws RangeError for a segment with no `moov`, a track whose handler is neither `vide` nor `soun`, a `moov` without exactly one video track, or a
 * malformed box.
 */
export function splitInitialization(initialization) {
    const { boxes } = walkBoxes(initialization);
    const moov = boxes.find(({ type }) => type === 'moov');
    if (moov === undefined) {
        throw new RangeError('A served initialization segment holds no moov box.');
    }
    const tracks = readTrackBoxes(initialization, moov).map(({ track: { handler, id, timescale }, trak }) => ({
        id,
        medium: mediumOf(handler),
        timescale,
        trak,
    }));
    if (tracks.filter(({ medium }) => medium === 'video').length !== 1) {
        throw new RangeError('A served initialization segment holds no video track or more than one, where a run is split by track.');
    }
    if (tracks.length === 1) {
        const [{ id, medium, timescale }] = tracks;
        return [
            {
                id,
                initialization,
                medium,
                timescale,
            },
        ];
    }
    const head = initialization.subarray(0, moov.start);
    const children = walkBoxes(initialization, moov.payload, moov.end).boxes;
    return tracks.map(({ id, medium, timescale, trak }) => ({
        id,
        initialization: Buffer.concat([
            head,
            movieOf(initialization, children, trak, id),
        ]),
        medium,
        timescale,
    }));
}
/**
 * Splits one track's segment from a served fragment: the track's `traf` answers its segment, and a track with no run in the fragment answers none. A run of
 * one track answers a segment whose one part is the very fragment handed in. Otherwise the segment's parts are a head of a box, a `moof` of the served
 * `mfhd` and the track's `traf` copied with its `trun`'s data offset written again from the new `moof`'s first octet, and an `mdat` header of the run's
 * octets, then a view of the track's run in the served `mdat`, and no other track's part is built. The video's box is the served one as it stands. The
 * sound's names its own track and its run's decode time on the stream's one anchor, the served box's NTP time less the video run's decode time on the
 * video's timescale, which is the anchor the video's box was stamped from.
 * @param fragment - The fragment as served, from its `prft` box to the end of its `mdat`.
 * @param tracks - The run's tracks, as {@link splitInitialization} answers them.
 * @param runs - The fragment's runs, as the writer's walk read them.
 * @param id - The identifier of the track whose segment is asked for, one of the run's tracks.
 * @returns The track's segment, or `undefined` where the fragment holds no run of it.
 * @throws RangeError for a fragment not laid out as the recorder writes one, a run of a track the run's tracks do not hold, the asked track's run outside
 * the `mdat`, a run with no decode time, or a malformed box.
 */
export function splitFragment(fragment, tracks, runs, id) {
    if (tracks.length === 1) {
        return (tracks[0].id === id)
            ? {
                id,
                length: fragment.length,
                parts: [fragment],
            }
            : undefined;
    }
    const walk = walkBoxes(fragment);
    if (!walk.complete || (walk.boxes.length !== FRAGMENT_LAYOUT.length) || FRAGMENT_LAYOUT.some((type, at) => walk.boxes[at].type !== type)) {
        throw new RangeError(UNSPLITTABLE);
    }
    const [prft, moof, mdat] = walk.boxes;
    const served = readProducerReferenceTime(fragment, prft);
    const moofWalk = walkBoxes(fragment, moof.payload, moof.end);
    const [mfhd, ...trafs] = moofWalk.boxes;
    if ((served === undefined) || !moofWalk.complete || (moofWalk.boxes.length === 0) || (mfhd.type !== 'mfhd') || trafs.some(({ type }) => type !== 'traf')) {
        throw new RangeError(UNSPLITTABLE);
    }
    // Every traf's run is read and names one of the run's tracks, and the asked track's alone is cut.
    const asked = trafs.map((traf) => {
        const run = readTrackRunData(fragment, traf);
        // The run's data reader has read the traf's tfhd and its one trun stating a data offset.
        const children = walkBoxes(fragment, traf.payload, traf.end).boxes;
        const tfhd = children.find(({ type }) => type === 'tfhd');
        const trun = children.find(({ type }) => type === 'trun');
        const trackId = fragment.readUInt32BE(tfhd.payload + 4);
        const track = tracks.find(candidate => candidate.id === trackId);
        if (track === undefined) {
            throw new RangeError('A served fragment holds a run of a track its initialization segment does not hold.');
        }
        return { run, track, traf, trun };
    }).find(({ track }) => track.id === id);
    if (asked === undefined) {
        return undefined;
    }
    const { run: { length, offset }, track, traf, trun } = asked;
    const start = moof.start + offset;
    if ((start < mdat.payload) || (start + length > mdat.end)) {
        throw new RangeError('A served fragment holds a run outside its mdat.');
    }
    const reference = track.medium === 'video'
        ? fragment.subarray(prft.start, prft.end)
        : soundReference(track, decodeTimeOf(runs, id), anchorOf(served.ntpTime, tracks, runs));
    // The run's octets follow the segment's own moof and its mdat header, which is where the copied trun's data offset points.
    const trackFragment = Buffer.from(fragment.subarray(traf.start, traf.end));
    const moofLength = HEADER + (mfhd.end - mfhd.start) + trackFragment.length;
    trackFragment.writeInt32BE(moofLength + HEADER, trun.payload + TRUN_DATA_OFFSET_AT - traf.start);
    const head = Buffer.concat([
        reference,
        box('moof', fragment.subarray(mfhd.start, mfhd.end), trackFragment),
        mediaDataHeader(length),
    ]);
    return {
        id,
        length: head.length + length,
        parts: [
            head,
            fragment.subarray(start, start + length),
        ],
    };
}
// A track's medium, from its handler.
function mediumOf(handler) {
    switch (handler) {
        case 'soun':
            return 'audio';
        case 'vide':
            return 'video';
        default:
            throw new RangeError(`A served initialization segment holds a track of handler ${handler}, which is neither video nor sound.`);
    }
}
// A track's moov: every child of the served one in order but the other tracks' trak boxes, its mvex holding every child but the other tracks' trex boxes.
function movieOf(initialization, children, trak, id) {
    const kept = [];
    for (const child of children) {
        if ((child.type === 'trak') && (child.start !== trak.start)) {
            continue;
        }
        kept.push(child.type === 'mvex'
            ? movieExtendsOf(initialization, child, id)
            : initialization.subarray(child.start, child.end));
    }
    return box('moov', ...kept);
}
// A track's mvex: every child of the served one in order but the other tracks' trex boxes, each trex naming its track after its version and flags.
function movieExtendsOf(initialization, mvex, id) {
    const walk = walkBoxes(initialization, mvex.payload, mvex.end);
    const kept = [];
    if (!walk.complete) {
        throw new RangeError('An MP4 mvex box holds a malformed box.');
    }
    for (const child of walk.boxes) {
        if (child.type === 'trex') {
            if (child.end - child.payload < TREX_TRACK_END) {
                throw new RangeError('An MP4 trex box is too short for its fields.');
            }
            if (initialization.readUInt32BE(child.payload + 4) !== id) {
                continue;
            }
        }
        kept.push(initialization.subarray(child.start, child.end));
    }
    return box('mvex', ...kept);
}
// A track's decode time in a fragment, from the run the writer's walk read for it.
function decodeTimeOf(runs, id) {
    const decodeTime = runs.find(({ trackId }) => trackId === id)?.baseMediaDecodeTime;
    if (decodeTime === undefined) {
        throw new RangeError('A served fragment holds a run with no decode time.');
    }
    return decodeTime;
}
// The stream's one anchor, the NTP time at a video decode time of zero: the served box's NTP time less the video run's decode time on its timescale.
function anchorOf(ntpTime, tracks, runs) {
    // The run's tracks hold exactly one video track, which splitInitialization requires.
    const video = tracks.find(({ medium }) => medium === 'video');
    return BigInt.asUintN(64, ntpTime - ntpSpan(decodeTimeOf(runs, video.id), BigInt(video.timescale)));
}
// A sound segment's box: its own track at its run's decode time, on the stream's anchor.
function soundReference(track, decodeTime, anchor) {
    return writeProducerReferenceTime(track.id, anchor + ntpSpan(decodeTime, BigInt(track.timescale)), decodeTime);
}
// The header of an mdat box whose payload, a track's run, goes beside it as a part of its own.
function mediaDataHeader(length) {
    const header = Buffer.alloc(HEADER);
    header.writeUInt32BE(HEADER + length, 0);
    header.write('mdat', 4, 'latin1');
    return header;
}
//# sourceMappingURL=mp4TrackSplit.js.map