import { counted } from '../util/counted.js';
import * as uuid from '../util/uuid.js';
import { CAMERA_SENSOR_INTENT_VALUES, CameraSensorType } from './capabilities/cameraSensors.js';
import { CAMERA_VIDEO_QUALITY_VALUES, CameraVideoQuality, encodeSupportedAudioStreamTiers, encodeSupportedVideoStreamTiers, TieredAudioBitDepth, TieredAudioCodecType, TieredAudioSampleRate, TieredVideoCodecType, } from './capabilities/streamTiers.js';
// The octets of the big-endian length each NAL unit of a video frame stands behind.
export const FRAME_LENGTH_SIZE = 4;
// The octets of HEVC's NAL unit header, which every unit of a video frame opens with, and the mask of the unit's type, which the header's first octet
// carries in the six bits below its top bit (ITU-T H.265 7.3.1.2).
export const HEVC_HEADER_LENGTH = 2;
export const HEVC_TYPE_MASK = 0x3F;
/**
 * The reason a hub gives for a resource request, which a plugin reads through `api.hap`, as in `hap.ResourceRequestReason.EVENT`.
 *
 * @group Camera
 */
export var ResourceRequestReason;
(function (ResourceRequestReason) {
    /**
     * The reason describes periodic resource requests.
     * In the example of camera image snapshots those are the typical preview images every 10 seconds.
     */
    ResourceRequestReason[ResourceRequestReason["PERIODIC"] = 0] = "PERIODIC";
    /**
     * The resource request is the result of some event.
     * In the example of camera image snapshots, requests are made due to e.g. a motion event or similar.
     */
    ResourceRequestReason[ResourceRequestReason["EVENT"] = 1] = "EVENT";
})(ResourceRequestReason || (ResourceRequestReason = {}));
/**
 * Whether a snapshot's asked size is one a picture can have, a width and a height that are each a positive whole number of pixels. A camera with the camera
 * capabilities block refuses a snapshot of any other size before its snapshot function is called, over the data stream and a resource request alike.
 * @param width - The asked width.
 * @param height - The asked height.
 * @returns Whether the width and the height are each a positive whole number.
 */
export function isPictureSize(width, height) {
    return [width, height].every(size => Number.isInteger(size) && (size > 0));
}
/**
 * The payload type of every talkback packet a {@link TalkbackSink} is written, and of the sound of every stream a video sensor's services send, from RFC
 * 3551's dynamic range: the one payload type a plugin's talkback decoder states.
 *
 * @group Camera
 */
export const TALKBACK_PAYLOAD_TYPE = 110;
// The payload type of every video tier's picture, from RFC 3551's dynamic range, and the identifier of each sensor's one audio tier.
const VIDEO_PAYLOAD_TYPE = 99;
const AUDIO_TIER_IDENTIFIER = 1;
// A sensor's audio packet time in milliseconds and its channels, where its entry gives neither: the specification's own.
const DEFAULT_PACKET_TIME = 20;
const DEFAULT_CHANNELS = 1;
// The specification's floor of simultaneous RTP sessions per video sensor, and the default capacity of each sensor's service.
export const MINIMUM_SESSIONS = 5;
// The prebuffer of a camera whose recording option states `true`, and the longest one it may state, in milliseconds.
const DEFAULT_PREBUFFER = 5000;
const LONGEST_PREBUFFER = 30 * 1000;
// The resolution classes the specification lists, each with every resolution it names for the class and the class's maximum bitrate in kbps. A tier at a
// resolution outside them carries no class and no maximum.
const RESOLUTION_CLASSES = [
    { resolutionClass: '4K', maximumKbps: 5000, resolutions: '3840x2160 2160x3840 2880x2160 2400x3200 2880x2880 3200x2400' },
    { resolutionClass: '2K', maximumKbps: 3000, resolutions: '2560x1440 1440x2560 2048x1536 1536x2048 1920x1920' },
    { resolutionClass: '1080p', maximumKbps: 1800, resolutions: '1920x1080 1080x1920 1600x1200 1200x1600 1440x1440' },
    { resolutionClass: '720p', maximumKbps: 800, resolutions: '1280x720 720x1280 1440x1080 960x1280 1080x1080' },
    { resolutionClass: '360p or 240p', maximumKbps: 190, resolutions: '640x360 360x640 640x480 480x640 480x480 480x360 427x240 320x240' },
];
// The specification's heaviest maximum, the highest any resolution class allows, in kbps: the rate an opening's burst is held to a multiple of.
export const HEAVIEST_MAXIMUM_KBPS = Math.max(...RESOLUTION_CLASSES.map(({ maximumKbps }) => maximumKbps));
const RESOLUTION_LIMITS = new Map(RESOLUTION_CLASSES.flatMap(limit => limit.resolutions.split(' ').map(resolution => [resolution, limit])));
function resolutionLimit(tier) {
    return RESOLUTION_LIMITS.get(`${tier.width}x${tier.height}`);
}
// A tier's peak where its entry gives none: its class's maximum where the bitrate is at or under it, and the bitrate where it has no class or exceeds it.
function defaultPeak(tier) {
    const maximum = resolutionLimit(tier)?.maximumKbps;
    return (maximum !== undefined) && (tier.bitrate <= maximum)
        ? maximum
        : tier.bitrate;
}
// Every use a tier may state.
const TIER_USES = new Set(['both', 'record', 'view']);
/* The refusals of one sensor's entry the stream tier codec cannot make for itself, each a TypeError naming its member: tiers missing or empty, audio or its
 * bitrate missing, an audio source that is neither 'shared' nor 'tier', dimensions that are no object, a motionZones that is no function, an intent that is
 * no sensor intent, then for each tier in the sensor's order a tier that is no object, named by its index, two tiers sharing an identifier, a quality
 * that is no video quality, a keepRunning that is no boolean, a use that is none of the uses, a recordOnDemand that is no boolean, a keepRunning given on
 * a tier whose use is 'record', a recordOnDemand given on a tier whose use is 'view', and a peak below its bitrate, and last a sensor whose every tier's
 * use is 'record', which offers a viewer nothing. The sensor's UUID was refused already where it is no UUID, and each sentence names it in lowercase.
 */
function refuseSensor(sensor) {
    const sensorUUID = sensor.uuid.toLowerCase();
    const { audio, dimensions, motionZones } = sensor;
    // Each tier is read through every member a tier states: a tier read as the union narrows to never inside a check of a member its use refuses, where its
    // identifier cannot be named.
    const tiers = sensor.tiers;
    if (!Array.isArray(tiers) || (tiers.length === 0)) {
        throw new TypeError(`The tiers of the video sensor "${sensorUUID}" are missing or empty, but each sensor takes at least one.`);
    }
    if ((typeof audio !== 'object') || (audio === null)) {
        throw new TypeError(`The video sensor "${sensorUUID}" has no audio, which each sensor states with its bitrate.`);
    }
    if (audio.bitrate === undefined) {
        throw new TypeError(`The audio of the video sensor "${sensorUUID}" has no bitrate, which each sensor's audio states.`);
    }
    if ((audio.source !== undefined) && (audio.source !== 'shared') && (audio.source !== 'tier')) {
        throw new TypeError(`The audio of the video sensor "${sensorUUID}" takes a source of 'shared' or 'tier', but ${String(audio.source)} is neither.`);
    }
    if ((typeof dimensions !== 'object') || (dimensions === null)) {
        throw new TypeError(`The video sensor "${sensorUUID}" has no dimensions, which each sensor states with its width and height.`);
    }
    if ((motionZones !== undefined) && (typeof motionZones !== 'function')) {
        throw new TypeError(`The motionZones of the video sensor "${sensorUUID}" is not a function.`);
    }
    if (!CAMERA_SENSOR_INTENT_VALUES.has(sensor.intent)) {
        throw new TypeError(`The intent of the video sensor "${sensorUUID}", ${String(sensor.intent)}, is not a sensor intent.`);
    }
    const identifiers = new Set();
    for (const [index, tier] of tiers.entries()) {
        if ((typeof tier !== 'object') || (tier === null)) {
            throw new TypeError(`The tiers of the video sensor "${sensorUUID}" hold an entry at index ${index} that is not an object.`);
        }
        if (identifiers.has(tier.id)) {
            throw new TypeError(`The video sensor "${sensorUUID}" has two tiers with the id ${tier.id}.`);
        }
        identifiers.add(tier.id);
        if (!CAMERA_VIDEO_QUALITY_VALUES.has(tier.quality)) {
            throw new TypeError(`The quality of the tier ${tier.id} of the video sensor "${sensorUUID}", ${String(tier.quality)}, is not a video quality.`);
        }
        if ((tier.keepRunning !== undefined) && (typeof tier.keepRunning !== 'boolean')) {
            throw new TypeError(`The keepRunning of the tier ${tier.id} of the video sensor "${sensorUUID}" is not a boolean.`);
        }
        if ((tier.use !== undefined) && !TIER_USES.has(tier.use)) {
            throw new TypeError(`The use of the tier ${tier.id} of the video sensor "${sensorUUID}", ${String(tier.use)}, is not 'view', 'record' or 'both'.`);
        }
        if ((tier.recordOnDemand !== undefined) && (typeof tier.recordOnDemand !== 'boolean')) {
            throw new TypeError(`The recordOnDemand of the tier ${tier.id} of the video sensor "${sensorUUID}" is not a boolean.`);
        }
        if ((tier.use === 'record') && (tier.keepRunning !== undefined)) {
            throw new TypeError(`The tier ${tier.id} of the video sensor "${sensorUUID}" takes no keepRunning, since its use is 'record' and no viewer takes it: a `
                + 'prebuffer keeps a recorded tier running.');
        }
        if ((tier.use === 'view') && (tier.recordOnDemand !== undefined)) {
            throw new TypeError(`The tier ${tier.id} of the video sensor "${sensorUUID}" takes no recordOnDemand, since its use is 'view' and the camera does not `
                + 'record it.');
        }
        if ((tier.peakBitrate !== undefined) && (tier.peakBitrate < tier.bitrate)) {
            throw new TypeError(`The peakBitrate of the tier ${tier.id} of the video sensor "${sensorUUID}", ${tier.peakBitrate} kbps, is below its bitrate of `
                + `${tier.bitrate} kbps.`);
        }
    }
    if (tiers.every(({ use }) => use === 'record')) {
        throw new TypeError(`The video sensor "${sensorUUID}" offers a viewer no tier, since the use of each of its tiers is 'record', but each sensor offers at `
            + 'least one.');
    }
}
// A video quality as a plugin names it, by its member of the constant set.
function qualityName(quality) {
    return `CameraVideoQuality.${Object.entries(CameraVideoQuality).find(([, value]) => value === quality)[0]}`;
}
/* The prebuffer a camera's recording option states, in milliseconds: 0 where it is left out, `false` or 0, which records every tier on demand, the
 * default where it is `true`, and a whole number up to the longest as given. Any other value is refused with a TypeError naming it.
 */
function statedPrebuffer(prebuffer) {
    if ((prebuffer === undefined) || (prebuffer === false)) {
        return 0;
    }
    if (prebuffer === true) {
        return DEFAULT_PREBUFFER;
    }
    if ((typeof prebuffer !== 'number') || !Number.isInteger(prebuffer) || (prebuffer < 0) || (prebuffer > LONGEST_PREBUFFER)) {
        throw new TypeError(`The prebuffer of the camera capabilities block's recording option, ${String(prebuffer)}, is neither a boolean nor a whole number of `
            + `milliseconds from 0 to ${LONGEST_PREBUFFER}.`);
    }
    return prebuffer;
}
/* Each recorded sensor of a camera that records, in the sensors' order: each sensor with a tier whose use is 'both' or 'record', stated or followed, read
 * in lowercase as every sensor's UUID is, with each such tier in the sensor's order, after the prebuffer the camera states. Each refusal is a TypeError
 * naming its member, read in this order: a prebuffer the camera cannot state, two recorded tiers of one quality within one sensor, the first two in the
 * sensor's order of the first sensor in the plugin's order that has them, and a camera whose every tier on every sensor reads 'view', which a camera of
 * one sensor tells by that sensor's UUID and a camera of more than one tells naming none. A sensor whose every tier reads 'view' is viewed alone and
 * refused nothing. Each recorded tier is buffered at the camera's stated prebuffer unless it states recordOnDemand true, and is on demand at 0 where it
 * does or the camera states none. A sensor's served tier is its best buffered tier by the rule of bestStreamTier, and its best recorded tier where none
 * is buffered, read over every recorded tier's encoding, offered or not, in the sensor's order. A sensor's prebuffer is its served tier's, which is the
 * stated one where one of its recorded tiers is buffered and 0 where each is on demand.
 */
function recordedOf(built, recording) {
    const prebuffer = statedPrebuffer(recording?.prebuffer);
    const recorded = built.flatMap(({ encodings, sensor, sensorUUID }) => {
        const recordedTiers = sensor.tiers.filter(({ use }) => use !== 'view');
        if (recordedTiers.length === 0) {
            return [];
        }
        const qualities = new Map();
        for (const { id, quality } of recordedTiers) {
            const other = qualities.get(quality);
            if (other !== undefined) {
                throw new TypeError(`The video sensor "${sensorUUID}" records the tiers ${other} and ${id}, which share the quality ${qualityName(quality)}, but a camera `
                    + 'records no two tiers of one quality: give the use \'view\' to a tier it need not record, or drop one.');
            }
            qualities.set(quality, id);
        }
        const prebuffers = new Map(recordedTiers.map(({ id, recordOnDemand }) => [
            id,
            (recordOnDemand === true)
                ? 0
                : prebuffer,
        ]));
        const recordedEncodings = recordedTiers.map(({ id }) => encodings.get(id));
        const served = (bestStreamTier(recordedEncodings.filter(({ identifier }) => prebuffers.get(identifier) > 0)) ?? bestStreamTier(recordedEncodings)).identifier;
        // The quality check leaves one to four ids, each the id of a tier of its own quality, which the type states.
        return [
            {
                prebuffer: prebuffers.get(served),
                prebuffers,
                sensorUUID,
                served,
                tierIds: Object.freeze(Array.from(prebuffers.keys())),
            },
        ];
    });
    if (recorded.length > 0) {
        return recorded;
    }
    if (built.length === 1) {
        throw new TypeError(`The video sensor "${built[0].sensorUUID}", which the camera records, gives every tier the use 'view', but the camera records at least `
            + 'one: give a tier the use \'both\' or \'record\', or give the recording option as false.');
    }
    throw new TypeError('Every tier of every video sensor has the use \'view\', but a camera that records records at least one: give a tier the use \'both\' '
        + 'or \'record\', or give the recording option as false.');
}
/**
 * Refuses a list of video sensor UUIDs, each read as the plugin gave it, with a `TypeError` for an entry that is not a UUID, one that is no string among
 * them, and for two that share one in any case, the first fault found in the plugin's order, an index the error names being the sensor's index in the
 * plugin's list. The options boundary runs it before it reads a UUID, and the sensor registry's constructor runs it over its configurations.
 * @param sensorUUIDs - Each video sensor's UUID, in the plugin's order.
 */
export function validateSensorUUIDs(sensorUUIDs) {
    const indexes = new Map();
    for (const [index, given] of sensorUUIDs.entries()) {
        if (!uuid.isValid(given)) {
            throw new TypeError(`The video sensor at index ${index} has the sensor UUID "${given}", which is not a UUID.`);
        }
        const sensorUUID = given.toLowerCase();
        const first = indexes.get(sensorUUID);
        if (first !== undefined) {
            throw new TypeError(`The video sensors at index ${first} and index ${index} share the sensor UUID "${sensorUUID}", but each sensor needs its own.`);
        }
        indexes.set(sensorUUID, index);
    }
}
/**
 * The best of the video tiers given: the one with the most pixels, the higher target bitrate deciding between two of one size, and the earlier given
 * between two alike in size and bitrate. Over a sensor's offered tiers it is the sensor's sound tier, which a view from away takes its sound from, unless
 * the sensor's audio states its source `'shared'` and the camera records the sensor. By the same rule a recorded sensor's served tier, which a hub's
 * recording of it is served from, is the best buffered tier it records, or the best tier it records where none is buffered, read over every recorded
 * tier's encoding, offered or not.
 * @param tiers - The tiers, each a sensor's in the sensor's order.
 * @returns The best tier, or `undefined` where none is given.
 */
export function bestStreamTier(tiers) {
    let best;
    let bestPixels = 0;
    for (const tier of tiers) {
        const { height, targetAverageBitrate, width } = tier;
        const pixels = width * height;
        if ((best === undefined) || (pixels > bestPixels) || ((pixels === bestPixels) && (targetAverageBitrate > best.targetAverageBitrate))) {
            best = tier;
            bestPixels = pixels;
        }
    }
    return best;
}
/**
 * Validates a camera's video sensors and builds from them what the camera advertises and streams: each sensor's Sensor Configuration, its tier set, which
 * carries its sound's source and its sound tier, its `motionZones` function, each recorded sensor with its recorded tiers, the supply of each and its
 * served tier, and the tiers used for nothing, every value only the library chooses filled in. Each tier's use, the recorded tiers, each one's supply,
 * each served tier and each sound tier are chosen here alone, once for the camera's life, a sensor's served tier before the sound tier it decides under a
 * shared source. A rule that keeps the entries coherent throws a `TypeError` naming its member, and a minimum of the specification throws nothing here:
 * its sentence is answered, read over the built tier sets once every rule has passed, and the camera controller writes it as a debug event, or throws the
 * first as a `TypeError` under `strict`, once every refusal of its options has passed. Each entry is read as given and copied, never kept, and a later
 * change to the plugin's objects reaches nothing the camera built.
 * @param sensors - The block's video sensors, in the plugin's order.
 * @param streaming - The block's multi-tier streaming, whose session bound is defaulted and validated here.
 * @param strict - Whether the camera was given strict, which each tier set carries, which means a running stream past twice its tier's peak raises a `stream-fault`
 * problem under it. Under it, the camera controller throws a specification minimum rather than writing a debug event.
 * @param recording - The block's recording option, which states the camera's prebuffer, absent where the block gives none, and `false` for a camera that
 * records nothing, under which a tier whose use is `'record'` is used for nothing and every other tier is viewed alone.
 * @returns The configurations, the tier sets, the zones functions, each recorded sensor with its tiers' supply, none for a camera that records nothing,
 * the session bound, the sentence of each minimum the configuration falls below and each tier used for nothing, each sensor in the plugin's order.
 */
export function validateVideoSensors(sensors, streaming, strict, recording) {
    // The block's shape is refused before any entry is read, since an untyped caller can give any value. A refusal names the member rather than a property
    // read that fails on it.
    if (!Array.isArray(sensors)) {
        throw new TypeError('The camera capabilities block has no videoSensors list, which states each video sensor.');
    }
    if ((typeof streaming !== 'object') || (streaming === null)) {
        throw new TypeError('The camera capabilities block has no streaming member, which states the multi-tier streaming delegate.');
    }
    if (typeof streaming.delegate?.tierDemandStarted !== 'function') {
        throw new TypeError('The camera capabilities block\'s streaming delegate has no tierDemandStarted function, which starts each video tier\'s stream.');
    }
    for (const [index, sensor] of sensors.entries()) {
        if ((typeof sensor !== 'object') || (sensor === null)) {
            throw new TypeError(`The video sensor at index ${index} is not an object.`);
        }
    }
    // The registry's refusals of a sensor's UUID run next, by the plugin's index: every sentence after them names a sensor by its UUID in lowercase.
    validateSensorUUIDs(sensors.map(sensor => sensor.uuid));
    if (sensors.length === 0) {
        throw new TypeError('The camera capabilities block lists no video sensors, but it needs at least one.');
    }
    const { maxSessions = MINIMUM_SESSIONS } = streaming;
    if (!Number.isInteger(maxSessions) || (maxSessions < 1)) {
        throw new TypeError(`The multi-tier streaming takes a maxSessions that is a positive integer, but ${maxSessions} is not one.`);
    }
    const built = sensors.map((sensor) => {
        refuseSensor(sensor);
        const sensorUUID = sensor.uuid.toLowerCase();
        // Every tier's encoding in the stream tier form, in the sensor's order. The services advertise the very objects of the tiers a viewer is offered,
        // every tier whose use is not 'record', which the recording option leaves as they are.
        const encodings = new Map(sensor.tiers.map(tier => [
            tier.id,
            {
                identifier: tier.id,
                quality: tier.quality,
                targetAverageBitrate: tier.bitrate,
                width: tier.width,
                height: tier.height,
                frameRate: tier.frameRate,
            },
        ]));
        const videoStreamTiers = {
            codec: TieredVideoCodecType.H265,
            payloadType: VIDEO_PAYLOAD_TYPE,
            tiers: sensor.tiers.filter(({ use }) => use !== 'record').map(({ id }) => encodings.get(id)),
        };
        const audioStreamTiers = {
            codec: TieredAudioCodecType.OPUS,
            payloadType: TALKBACK_PAYLOAD_TYPE,
            tiers: [
                {
                    identifier: AUDIO_TIER_IDENTIFIER,
                    targetAverageBitrate: sensor.audio.bitrate * 1000,
                    sampleRate: TieredAudioSampleRate.KHZ_48,
                    bitDepth: TieredAudioBitDepth.BITS_16,
                    packetTime: sensor.audio.packetTime ?? DEFAULT_PACKET_TIME,
                    numberOfChannels: sensor.audio.channels ?? DEFAULT_CHANNELS,
                },
            ],
        };
        // The codec reads every tier the sensor states, as it reads the stream tiers a service advertises, which means a tier offered to no viewer, one used
        // for nothing among them, is held to the ranges of an advertised one.
        try {
            encodeSupportedVideoStreamTiers({
                ...videoStreamTiers,
                tiers: Array.from(encodings.values()),
            });
            encodeSupportedAudioStreamTiers(audioStreamTiers);
        }
        catch (error) {
            throw new TypeError(`The video sensor "${sensorUUID}" has tiers the stream tier codec cannot encode.`, { cause: error });
        }
        return {
            audioStreamTiers,
            encodings,
            sensor,
            sensorUUID,
            videoStreamTiers,
        };
    });
    /* A recording option of false records nothing, read ahead of the option's shape: it settles no recorded tier, which settles the use of every tier
     * 'view' but that of a tier whose use is 'record', which is used for nothing and enters no tier set, and a shared sound on its sensor's best offered
     * tier. An untyped caller can give any other value, which is why the option's shape is refused before a member is read.
     */
    if ((recording !== undefined) && (recording !== false) && ((typeof recording !== 'object') || (recording === null))) {
        throw new TypeError('The recording option of the camera capabilities block is not an object.');
    }
    const recorded = (recording === false)
        ? []
        : recordedOf(built, recording);
    const configurations = [];
    const tierSets = [];
    const motionZones = new Map();
    const unused = [];
    for (const [index, { audioStreamTiers, encodings, sensor, sensorUUID, videoStreamTiers }] of built.entries()) {
        const capabilities = [];
        const usedEncodings = new Map();
        const tiers = new Map();
        // The sensor's sound tier, which a view from away takes its sound from, chosen here once so no reader of the sound chooses it again: under a shared
        // source the served tier where the sensor holds it, which means a recording reads its picture and its sound from one stream, whether or not a viewer
        // is offered that tier. Otherwise the sound tier is the best tier a viewer is offered.
        const audioSource = sensor.audio.source ?? 'tier';
        const recordedHere = recorded.find(entry => entry.sensorUUID === sensorUUID);
        const soundTierId = (audioSource === 'shared') && (recordedHere !== undefined)
            ? recordedHere.served
            : bestStreamTier(videoStreamTiers.tiers).identifier;
        // A capability for each tier a viewer is offered, and an encoding and a settled entry for each tier the camera uses, in the sensor's order.
        for (const tier of sensor.tiers) {
            if ((recording === false) && (tier.use === 'record')) {
                unused.push({ sensorUUID, tierId: tier.id });
                continue;
            }
            const peakBitrate = tier.peakBitrate ?? defaultPeak(tier);
            const prebuffer = recordedHere?.prebuffers.get(tier.id);
            const use = (prebuffer === undefined)
                ? 'view'
                : tier.use ?? 'both';
            if (use !== 'record') {
                capabilities.push({
                    identifier: uuid.generate(`${sensorUUID}:${tier.id}`),
                    videoQuality: tier.quality,
                    width: tier.width,
                    height: tier.height,
                    framesPerSecond: tier.frameRate,
                    averageBitRate: tier.bitrate,
                    peakBitRate: peakBitrate,
                });
            }
            usedEncodings.set(tier.id, encodings.get(tier.id));
            tiers.set(tier.id, Object.freeze({
                bitrate: tier.bitrate,
                frameRate: tier.frameRate,
                height: tier.height,
                id: tier.id,
                keepRunning: tier.keepRunning ?? false,
                peakBitrate,
                quality: tier.quality,
                recordOnDemand: prebuffer === 0,
                sensorUUID,
                sound: (tier.id === soundTierId) || ((audioSource === 'tier') && ((use !== 'record') || (tier.id === recordedHere?.served))),
                use,
                width: tier.width,
            }));
        }
        configurations.push({
            sensorDimensions: { width: sensor.dimensions.width, height: sensor.dimensions.height },
            sensorUUID: sensor.uuid,
            sensorType: index === 0
                ? CameraSensorType.PRIMARY
                : CameraSensorType.GENERIC,
            sensorIntent: sensor.intent,
            videoStreamCapabilities: capabilities,
        });
        tierSets.push({
            audioSource,
            audioStreamTiers,
            encodings: usedEncodings,
            sensorUUID,
            soundTierId,
            strict,
            tiers,
            videoStreamTiers,
        });
        if (sensor.motionZones !== undefined) {
            motionZones.set(sensorUUID, sensor.motionZones);
        }
    }
    /* A minimum is answered rather than thrown. A configuration below the specification still runs, a hub taking such a configuration and a plugin
     * stating what its camera has, and the controller reads every minimum once its refusals have passed: it writes each as a debug event, and throws the first
     * under strict. The count of three and the Highest rule read the tiers a viewer is offered, the stream tiers the services advertise, and the bitrate's
     * maximum reads every tier the camera uses.
     */
    const minimums = [];
    if (maxSessions < MINIMUM_SESSIONS) {
        minimums.push(`The multi-tier streaming holds at most ${counted(maxSessions, 'session')} per video sensor, but the specification requires at least five.`);
    }
    for (const { audioStreamTiers, encodings, sensorUUID, tiers, videoStreamTiers } of tierSets) {
        const offered = videoStreamTiers.tiers;
        const [audioTier] = audioStreamTiers.tiers;
        if (offered.length < 3) {
            minimums.push(`The video sensor "${sensorUUID}" offers ${counted(offered.length, 'video stream tier')}, but the specification requires at least three.`);
        }
        if ((audioTier.sampleRate !== TieredAudioSampleRate.KHZ_48) || (audioTier.packetTime !== 20) || (audioTier.numberOfChannels !== 1)) {
            minimums.push(`The audio stream tier ${audioTier.identifier} of the video sensor "${sensorUUID}" is not at 48 kHz with a 20 ms packet time and one channel.`);
        }
        const classes = new Set(offered.map(tier => resolutionLimit(tier)?.resolutionClass));
        if (offered.some(tier => tier.quality === CameraVideoQuality.HIGHEST) && !(classes.has('4K') && classes.has('2K'))) {
            minimums.push(`The video sensor "${sensorUUID}" offers a Highest video stream tier without both a 4K and a 2K tier.`);
        }
        for (const tier of encodings.values()) {
            const { identifier, targetAverageBitrate: bitrate } = tier;
            const maximum = resolutionLimit(tier)?.maximumKbps;
            if ((maximum === undefined) || (bitrate <= maximum)) {
                continue;
            }
            // A tier no viewer is offered is no stream tier, which its sentence says.
            if (tiers.get(identifier).use === 'record') {
                minimums.push(`The video tier ${identifier} of the video sensor "${sensorUUID}", which no viewer is offered, targets ${bitrate} kbps, above the `
                    + `specification's maximum of ${maximum} kbps.`);
            }
            else {
                minimums.push(`The video stream tier ${identifier} of the video sensor "${sensorUUID}" targets ${bitrate} kbps, above the specification's maximum `
                    + `of ${maximum} kbps.`);
            }
        }
    }
    return {
        configurations,
        maxSessions,
        minimums,
        motionZones,
        recorded,
        tierSets,
        unused,
    };
}
//# sourceMappingURL=StreamingOptions.js.map