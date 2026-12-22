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
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import createDebug from 'debug';
import { longestReach, TierBuffer } from '../camera/buffer/CameraBuffer.js';
import { TierKeeper } from '../camera/buffer/TierKeeper.js';
import { CAPABILITY_KEY_PREFIX } from '../camera/capabilityKeys.js';
import { CameraReporter } from '../camera/diagnostics/CameraReporter.js';
import { debugChannel } from '../camera/diagnostics/debugChannels.js';
import { GlobalOperatingMode } from '../camera/GlobalOperatingMode.js';
import { EventTriggerOption, RecordingManagement, RTPStreamManagement, } from '../camera/index.js';
import { MotionAttribution } from '../camera/MotionAttribution.js';
import { MotionZonesManagement } from '../camera/MotionZonesManagement.js';
import { MultiTierStreamManagement } from '../camera/MultiTierStreamManagement.js';
import { OperatingModePolicy, writeSensorStatusActive } from '../camera/OperatingModePolicy.js';
import { BufferRecorder, recordingConsent, validateBufferRecordingOptions } from '../camera/recording/BufferRecorder.js';
import { CMAFRecordingManagement } from '../camera/recording/CMAFRecordingManagement.js';
import { ServedRecordings } from '../camera/recording/ServedRecording.js';
import { SensorRegistry } from '../camera/SensorRegistry.js';
import { settleWithin } from '../camera/session/settleWithin.js';
import { isPictureSize, ResourceRequestReason, validateVideoSensors } from '../camera/StreamingOptions.js';
import { TierTable } from '../camera/TierTable.js';
import { WebRTCEngine } from '../camera/webrtc/WebRTCEngine.js';
import { WEBRTC_MINIMUM_SESSIONS, webRTCMaxSessions, WebRTCStreamManagement } from '../camera/WebRTCStreamManagement.js';
import { Characteristic, CharacteristicEventTypes } from '../Characteristic.js';
import { HAPStatus } from '../HAPServer.js';
import { RecordingProvisioning } from '../model/RecordingProvisioning.js';
import { Service } from '../Service.js';
import { counted } from '../util/counted.js';
import { DisposableStack } from '../util/disposableStack.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import { HapStatusError } from '../util/hapStatusError.js';
import { onAbort } from '../util/onAbort.js';
import { onCharacteristic } from '../util/onCharacteristic.js';
import { isThenable, logDelegateFailure } from '../util/promise-utils.js';
import { guardValues } from '../util/valueGuard.js';
import { DefaultControllerType } from './Controller.js';
import { dispatchEvent } from './eventDispatch.js';
const debug = createDebug('HAP-NodeJS:Camera:Controller');
// The channel of a camera's debug events under the controller's debug name, which a camera with the capabilities block publishes on and a legacy camera,
// whose lines the debug package writes under the same name, never does.
const CONTROLLER_DEBUG = debugChannel('HAP-NodeJS:Camera:Controller');
// What the debug event of a start withdrawn as the camera goes out of service says became of it.
const OUT_OF_SERVICE = 'as the camera went out of service: every join waiting on it is refused';
// Every state a plugin may state of its camera's source.
const SOURCE_STATES = ['available', 'recovering', 'away'];
// Joins the sizes a warning names into one phrase, as "1920x1440 at 15 fps, 1600x1200 at 15 fps, or 320x180 at 30 fps".
const RESOLUTION_LIST = new Intl.ListFormat('en', { type: 'disjunction' });
// The status a resource request's snapshot is refused with for each cause the snapshot gate of a camera with the capabilities block answers.
const SNAPSHOT_STATUSES = {
    'not allowed': HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
    'out of service': HAPStatus.SERVICE_COMMUNICATION_FAILURE,
};
// The keepers of a camera that holds no tier: a legacy camera's, and every camera's before its configuration and after its removal.
const NO_KEEPERS = {
    every: [],
    listed: [],
    recorded: new Map(),
};
// The rule the microphone and the speaker share: a wanted service is adopted from the map or created and inserted, and a saved one the camera does not
// want is deleted.
function reconcileAudioService(serviceMap, key, wanted, create) {
    const saved = serviceMap[key];
    if (wanted) {
        if (saved) {
            return { service: saved, modified: false };
        }
        const service = create();
        serviceMap[key] = service;
        return { service, modified: true };
    }
    if (saved) {
        delete serviceMap[key];
        return { modified: true };
    }
    return { modified: false };
}
// A motion or occupancy sensor the camera builds, active from the start, at a construct and at a restore alike. A sensor the camera adopts or the plugin
// supplies takes its Status Active at the camera's first context, which means the camera's construct and its restore write none to it.
function activeSensor(sensor) {
    sensor.setCharacteristic(Characteristic.StatusActive, true);
    return sensor;
}
// Writes an audio service's Mute only where the characteristic holds another value. A HomeKit write, whose characteristic has taken the written value
// by the time the setter runs, fires its one change and no second.
function writeMute(service, muted) {
    const mute = service?.getCharacteristic(Characteristic.Mute);
    if (mute && (mute.value !== muted)) {
        guardedUpdate(mute, muted);
    }
}
// A service map reordered in place: the leading keys it holds first, in the order given, and every other key after them in its present order, a key whose
// value is undefined among them. The map is reordered rather than copied, because a restore answers the accessory with the map it was handed.
function orderServiceMap(serviceMap, leading) {
    const rank = (key) => {
        const index = leading.indexOf(key);
        return index === -1
            ? leading.length
            : index;
    };
    // The sort is stable: every other key keeps its order, and an object's own keys take a new order only by being deleted and inserted again.
    const entries = Object.entries(serviceMap).sort(([left], [right]) => rank(left) - rank(right));
    for (const [key] of entries) {
        delete serviceMap[key];
    }
    for (const [key, service] of entries) {
        serviceMap[key] = service;
    }
}
// A restore reads a persisted record only when it is a plain object. A hand-edited or partial state restores what it holds rather than throwing into the
// storage's factory reset.
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
// One stream family's record: none for a camera with no management and no restored record, which writes no field, and otherwise each management's slice written over the
// record the last restore read, which keeps the state of a video sensor missing from the plugin's inventory.
function serializeSlices(managements, restored) {
    if (managements.size === 0 && !restored) {
        return undefined;
    }
    const record = { ...restored };
    for (const [sensorUUID, management] of managements) {
        record[sensorUUID] = management.serialize();
    }
    return record;
}
// One stream family's restore: the record is kept only when it is a plain object, and each management applies its own slice under the same guard.
function deserializeSlices(managements, record) {
    const restored = isPlainObject(record)
        ? record
        : undefined;
    for (const [sensorUUID, management] of managements) {
        const slice = restored?.[sensorUUID];
        if (isPlainObject(slice)) {
            management.deserialize(slice);
        }
    }
    return restored;
}
export { ResourceRequestReason } from '../camera/StreamingOptions.js';
/**
 * The events a camera controller emits, which a plugin reads through `api.hap`, as in `hap.CameraControllerEvents.RECORDING_STARTED`. A listener's
 * failure that an event names as a `plugin-failure` problem is published on the camera's channel and printed where nothing subscribes, as
 * {@link CameraControllerCapabilitiesOptions} states.
 *
 * @group Camera
 */
export var CameraControllerEvents;
(function (CameraControllerEvents) {
    /**
     *  Emitted when the mute state or the volume changed. The Apple Home App typically does not set those values
     *  except the mute state. When you adjust the volume in the Camera view it will reset the muted state if it was set previously.
     *  The value of volume has nothing to do with the volume slider in the Camera view of the Home app.
     *  On a camera with the camera capabilities block the library mutes the camera's live sound itself: a muted Microphone sends a view at home or from
     *  away no sound while a recording keeps its sound as Recording Audio Active says, and a listener has nothing to do for the mute.
     *  Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the channel of a camera with
     *  the camera capabilities block and is logged on any other camera, and the next listener is still called.
     */
    CameraControllerEvents["MICROPHONE_PROPERTIES_CHANGED"] = "microphone-change";
    /**
     * Emitted when the mute state or the volume changed. The Apple Home App typically does not set those values
     * except the mute state. When you unmute the device microphone it will reset the mute state if it was set previously.
     * On a camera with the camera capabilities block the library mutes talkback itself: a muted Speaker has the library write no talkback to a sink, and
     * a listener has nothing to do for the mute.
     * Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the channel of a camera with
     * the camera capabilities block and is logged on any other camera, and the next listener is still called.
     */
    CameraControllerEvents["SPEAKER_PROPERTIES_CHANGED"] = "speaker-change";
    /**
     * Emitted once for each change of an operating-mode field, whichever characteristic carried it, with the field, its value and the reason, after the
     * field's side effects. A write or an update that leaves the value as it stands emits nothing. A restore and a factory reset store every field first and
     * then emit once for each, unchanged ones among them, in the order they write the fields, while a characteristic's own change event arrives as each field
     * is stored, which is why a plugin reads the camera's whole state at this event. A field a listener writes to another value while a restore or a reset
     * emits stands, emitted by that write alone. A field written from a characteristic's own change listener while a restore or a reset still stores is
     * emitted at once, the camera's state part restored, and a field later in their order then takes their value and is emitted again. Plugins keep writing a
     * field through its characteristic. A change of `recordingAudioActive` during a recording is emitted as it happens: where it turns off, a camera with
     * the camera capabilities block has ended that recording's sound by then, and a recording delegate must include no audio in the fragments it yields from
     * then on. Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the channel of a camera
     * with the camera capabilities block and is logged on any other camera, the next listener is still called, and the write is answered as it stands.
     */
    CameraControllerEvents["OPERATING_MODE_CHANGED"] = "operating-mode-change";
    /**
     * Emitted once for each change of a video sensor's Camera Multi-Tier RTP Stream Management or Camera WebRTC Stream Management `StreamingEnabled`, with
     * a {@link StreamingEnabledChange} naming the sensor and whether the change is for views at home or from away, with its value and the reason, before the
     * state-change delegate. A write or an update that leaves the value as it stands emits nothing, and a restore and a factory reset emit the value they
     * write. Each listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and
     * the next listener is still called.
     */
    CameraControllerEvents["STREAMING_ENABLED_CHANGED"] = "streaming-enabled-change";
    /**
     * Emitted with a {@link CameraRecordingStart} as a camera that records from its camera buffer begins to serve a hub's recording, and never for a
     * recording it declines: at the hub's open, before any segment and before the stream of any tier it records on demand is asked for. Each listener
     * is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next listener
     * is still called.
     */
    CameraControllerEvents["RECORDING_STARTED"] = "recording-started";
    /**
     * Emitted once with a {@link CameraRecordingEnd} for each recording a `recording-started` event told of, as its end is decided and after that event
     * has reached every listener: an end decided inside a `recording-started` listener, a stop or a factory reset made there among them, is emitted as that
     * event returns. The end of a removal reaches its listeners before the controller drops them, which means one made inside a `recording-started`
     * listener is emitted at once, and the listeners of that event after the one that removes the camera hear the end first. Each listener is called in
     * turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next listener is still
     * called.
     */
    CameraControllerEvents["RECORDING_ENDED"] = "recording-ended";
    /**
     * Emitted with a {@link CameraLiveView} as a live view of a camera with the camera capabilities block starts: a view at home as its session's Start is
     * answered with success, and a view from away as the hub's answer to its session's offer is accepted, whether or not its media connects after. Each
     * listener is called in turn and the library waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next
     * listener is still called.
     */
    CameraControllerEvents["LIVE_VIEW_STARTED"] = "live-view-started";
    /**
     * Emitted once with a {@link CameraLiveView} for each view a `live-view-started` event told of, naming the same view, as its session ends: the end of
     * a removal reaches its listeners before the controller drops them. Each listener is called in turn and the library waits on none: a throw or a rejection
     * is a `plugin-failure` problem on the camera's channel and the next listener is still called.
     */
    CameraControllerEvents["LIVE_VIEW_ENDED"] = "live-view-ended";
    /**
     * Emitted once with a {@link CameraSnapshotRefusal} for each snapshot a hub asks of a camera with the camera capabilities block that the library refuses
     * before its snapshot function is called, over the data stream and a resource request alike: while streaming is not allowed, while the user switched off
     * the kind of snapshot the request's reason names, while the camera is out of service, and for a width or a height that is not a positive whole number.
     * It is never emitted for a snapshot the library lets through, whatever the snapshot function then does. Each listener is called in turn and the library
     * waits on none: a throw or a rejection is a `plugin-failure` problem on the camera's channel and the next listener is still called.
     */
    CameraControllerEvents["SNAPSHOT_REFUSED"] = "snapshot-refused";
})(CameraControllerEvents || (CameraControllerEvents = {}));
/**
 * Everything needed to expose a HomeKit Camera.
 *
 * Its options are read as it is constructed. A camera whose options change while it runs is constructed again with the new options and handed to
 * {@link Accessory.replaceController}, which keeps its pairing, its services and the user's settings.
 *
 * @group Camera
 */
export class CameraController extends EventEmitter {
    stateChangeDelegate;
    /**
     * The legacy streaming of a camera without the camera capabilities block, kept for the controller's life: the plugin's streaming delegate and options,
     * and the count of its legacy streams. A camera with the block holds none, which is why every legacy read narrows on this one field.
     */
    legacy;
    /**
     * The camera's {@link CameraRecordingOptions} and {@link CameraRecordingDelegate}, kept for the controller's life as the multi-tier options are. A
     * controller removed and configured again rebuilds the same recording services. They stay the plugin's own objects, because nothing validates them, and
     * the management built from them is {@link CameraController.recordingManagement}.
     */
    recording;
    /**
     * The recording of a camera with the camera capabilities block, from its camera buffer, kept for the controller's life as the recording options are:
     * each recorded sensor, with its prebuffer and each recorded tier's, 0 for a tier on demand, its UUID in lowercase, its recorded tiers and its served
     * tier, and the plugin's shouldRecord, each validated and settled when the controller is constructed. It is absent for a camera that records nothing.
     */
    bufferRecording;
    /**
     * The recorder of each sensor a camera that records from its camera buffer records, by the sensor's UUID in lowercase, in the sensors' order, made with
     * each configuration's recording management.
     */
    bufferRecorders = new Map();
    /**
     * The Motion Detected the camera's one motion listener was added to at the configure, which each recorder reads as its recording ends where the camera
     * records a tier on demand: absent on a camera without the library's motion sensor, a doorbell with the block and none among them, which reads as no
     * motion.
     */
    recordedMotion;
    /**
     * The keepers of a camera with the camera capabilities block, made at each configuration ahead of its recording management, one for each video tier the
     * library holds itself: every keeper; those of the tiers the camera records, whose recording reason its sensor's recorder drives, in that sensor's lists, each the
     * served tier's first where it stands in it: every recorded tier's, the buffered tiers' and the on-demand tiers'; and those of the tiers marked
     * `keepRunning`, which the controller raises while the user's switch allows streaming and the camera is in service, its accessory published and its
     * source not stated away.
     */
    keepers = NO_KEEPERS;
    /**
     * The sensor option, kept for the controller's life as the recording options are. A controller removed and configured again rebuilds the same
     * sensors.
     */
    sensorOptions;
    /**
     * The video sensor inventory the plugin supplies, validated when the controller is constructed.
     */
    sensorRegistry;
    /**
     * The camera's multi-tier streaming: the plugin's delegate and session bound beside each sensor's tier set as the options boundary built it, `strict`
     * among what it carries, in the registry's order, which the constructor keeps for the controller's life. Every configuration builds its managements
     * from them, one after a removal included, and a later change to the plugin's entries never reaches one.
     */
    streaming;
    /**
     * The snapshot function of a camera with the camera capabilities block, kept for the controller's life as the multi-tier options are, which every
     * snapshot of the camera calls.
     */
    snapshot;
    /**
     * The controller of each call of the snapshot function whose fetch has not settled, which the controller's removal aborts. A fetch adds its call before
     * the function is called and takes it out as it settles, whichever way: nothing aborts a call's signal once its snapshot is answered or refused.
     */
    snapshotCalls = new Set();
    /**
     * The multi-tier stream record the last restore read, which `serialize` writes each management's state over. A sensor missing from the plugin's
     * inventory keeps its state.
     */
    restoredMultiTierStreamManagements;
    /**
     * The camera's WebRTC streaming, which every camera with the camera capabilities block holds, kept for the controller's life as the multi-tier options
     * are: the camera's one engine, which answers every sensor's WebRTC service from the stream tiers that service advertises and holds the voice setting,
     * and the bound the constructor validated, never the plugin's own object.
     */
    webrtc;
    /**
     * The WebRTC stream record the last restore read, which `serialize` writes each management's state over. A sensor missing from the plugin's inventory
     * keeps its state.
     */
    restoredWebRTCStreamManagements;
    /**
     * The camera's motion zones, kept for the controller's life as the multi-tier options are: each zoned sensor's `motionZones` function by its UUID in
     * lowercase, taken apart from its entry as the camera was constructed. A later change to the plugin's entries reaches no configuration.
     */
    motionZones;
    /**
     * The motion zones record the last restore read, which `serialize` writes each management's state over. A sensor missing from the plugin's list keeps
     * its state.
     */
    restoredMotionZonesManagements;
    legacyMode = false;
    /**
     * @private
     */
    streamManagements = [];
    /**
     * The {@link RecordingManagement} which is responsible for handling HomeKit Secure Video.
     * This property is present on a camera that records, one that gives the `recording` option or the camera capabilities block whose own `recording`
     * option is not `false`, and its `options` read undefined on a camera with the block, which records from its camera buffer.
     */
    recordingManagement;
    /**
     * Each video sensor's multi-tier stream management, keyed by its sensor UUID in lowercase, in the registry's order.
     */
    multiTierStreamManagements = new Map();
    /**
     * Each video sensor's tier table, keyed by its sensor UUID in lowercase, as its multi-tier management takes it. The WebRTC engine joins a sensor's tiers
     * through it for a view from away, each keeper holds its tier through it, and each sensor's recorder reads its served tier's camera buffer through it.
     */
    tierTables = new Map();
    /**
     * Each video sensor's WebRTC stream management, keyed by its sensor UUID in lowercase, in the registry's order.
     */
    webRTCStreamManagements = new Map();
    /**
     * Each listed video sensor's motion zones management, keyed by its sensor UUID in lowercase, in the registry's order.
     */
    motionZonesManagements = new Map();
    /**
     * The recordings a camera with the camera capabilities block serves, one feed per configuration, which its recording stream adds to and its clips upload
     * from.
     */
    servedRecordings;
    /**
     * The HKSV3 recording management of a camera with the camera capabilities block. It is built and dropped with the policy it subscribes, and it is reset
     * before the feed at every reset and dropped before it at every removal, the order the camera's lifecycle keeps.
     */
    cmafRecordingManagement;
    /**
     * Every part the controller creates or adopts and releases at its removal, released in reverse order. The policy is registered first: it is
     * released last, after every part that queries it.
     */
    ownership = new DisposableStack();
    /**
     * The owner of the operating mode, which every gate queries. A removed controller disposes it and starts over with a new one.
     */
    operatingMode = this.createOperatingModePolicy();
    microphoneService;
    speakerService;
    microphoneMuted = false;
    microphoneVolume = 100;
    speakerMuted = false;
    speakerVolume = 100;
    motionService;
    motionServiceExternallySupplied = false;
    /**
     * The owner of the motion sensor's Contributing Sensors on a camera with the camera capabilities block.
     */
    motionAttribution;
    occupancyService;
    occupancyServiceExternallySupplied = false;
    /**
     * The context of the accessory the controller is configured on, as the accessory last handed it, and none once the controller is removed.
     */
    accessoryContext;
    /**
     * How this configuration of a camera with the camera capabilities block reports, reading the camera's accessory from the context the controller holds,
     * and none on a camera without the block. A removal retires it, which means the parts its configuration built keep their camera for their last lines. The
     * removal also makes the next configuration's.
     */
    reporter;
    /**
     * Whether the plugin last stated the camera's source away, held for the controller's life, through every factory reset, unpublish and removal, since
     * the plugin's source does not change with them.
     */
    sourceAway = false;
    /**
     * Whether this configuration's restore has completed, which the first context carrying a username marks: the recording management reports an adopted
     * recording state once per configuration.
     */
    restoreCompleted = false;
    /**
     * Builds a camera's controller in the form its options take, which the camera capabilities block decides, and throws a `TypeError` naming the member
     * for options that do not hold that form. A camera with the block is refused first for each of the block's own members its documentation names, its
     * `recording` read in the order of its shape, its sensor, its `prebuffer` and each tier's use, before the block's snapshot function and its
     * `shouldRecord` after it, then for a top-level `recording`, `delegate`, `streamingOptions` or `cameraStreamCount` beside the block, then for a
     * `legacyMode` of `true`, and last for a `sensors.motion` that is missing or `false`, unless the camera is a doorbell, and once every refusal has passed
     * it tells of each tier used for nothing and then reads the specification's minimums, as the block's `strict` says. A camera without the block is
     * refused for a missing `delegate`, then a missing `streamingOptions`, then a top-level `recording` without its legacy recording options.
     *
     * @param options - The camera's options, in the form the camera capabilities block decides.
     * @param legacyMode - Whether the accessory carries its own audio services, which keeps a camera without the block from publishing its Microphone and
     * its Speaker. A camera with the block always publishes its Microphone and takes none.
     */
    constructor(options, legacyMode = false) {
        super();
        this.sensorOptions = options.sensors;
        // The options boundary validates the sensors first and answers the specification's minimums they fall below, which the constructor reads last, and
        // builds every value the camera keeps from copies of the entries, never the plugin's objects: a later change inside them reaches no configuration,
        // while the delegate stays the plugin's own object. The registry encodes the configurations it answers, and the WebRTC services advertise the tier sets
        // it built.
        const capabilities = options.cameraCapabilities;
        if (capabilities) {
            const strict = capabilities.strict ?? false;
            const sensors = validateVideoSensors(capabilities.videoSensors, capabilities.streaming, strict, capabilities.recording);
            if (typeof capabilities.snapshot !== 'function') {
                throw new TypeError('The camera capabilities block has no snapshot function, which answers every snapshot a hub asks for.');
            }
            this.snapshot = capabilities.snapshot;
            this.sensorRegistry = new SensorRegistry(sensors.configurations);
            this.streaming = {
                delegate: capabilities.streaming.delegate,
                maxSessions: sensors.maxSessions,
                tiers: sensors.tierSets,
            };
            this.motionZones = sensors.motionZones;
            this.reporter = this.createReporter();
            // A camera with the block always answers views from away, which is why its engine is built whether or not the block gives its WebRTC settings. The engine
            // reaches each sensor's current tier table, ends a session through the sensor's own management, which calls the engine back, reads the Speaker's mute
            // as it stands, and checks the voice setting as it is made.
            const webrtc = capabilities.webrtc ?? {};
            this.webrtc = {
                engine: new WebRTCEngine({
                    endSession: async (sensorUUID, sessionIdentifier) => {
                        await this.webRTCStreamManagements.get(sensorUUID)?.endSession(sessionIdentifier);
                    },
                    speakerMuted: () => this.speakerMuted,
                    tierTable: sensorUUID => this.tierTables.get(sensorUUID),
                    voice: webrtc.voice,
                }),
                options: {
                    maxSessions: webRTCMaxSessions(webrtc.maxSessions),
                },
            };
            // The boundary settled each recorded sensor's tiers and their supply above, and the shouldRecord every sensor's recorder asks is read here. A camera
            // whose recording option is false records nothing: the boundary settled no recorded sensor for it, and no buffer recording is settled.
            const { recording } = capabilities;
            this.bufferRecording = (recording === false) || (sensors.recorded.length === 0)
                ? undefined
                : validateBufferRecordingOptions(recording, sensors.recorded);
            // The block's own members are validated first, which is why each member's error names that member whatever else the options lack. Every member of
            // the other form an untyped caller can still give beside the block is validated after them, each by its presence, a top-level recording of false
            // among them.
            if (options.recording !== undefined) {
                throw new TypeError('A camera with the camera capabilities block states its recording in the block and takes no top-level recording option.');
            }
            for (const member of ['delegate', 'streamingOptions', 'cameraStreamCount']) {
                if (options[member] !== undefined) {
                    throw new TypeError(`A camera with the camera capabilities block streams through the block and takes no ${member} option.`);
                }
            }
            if (legacyMode) {
                throw new TypeError('A camera with the camera capabilities block takes no legacyMode, since it always publishes its Microphone.');
            }
            // A hub starts a camera's recordings at motion, which is why only a camera that records needs a motion sensor.
            const motion = options.sensors?.motion;
            if ((this.bufferRecording !== undefined) && this.motionSensorRequired() && ((motion === undefined) || (motion === false))) {
                throw new TypeError('A camera with the camera capabilities block that records needs a motion sensor in its sensors option, since a hub starts its recordings at '
                    + 'motion.');
            }
            // A tier whose use is 'record' on a camera that records nothing is used for nothing, its stream never asked for, and nothing refuses it, since turning
            // recording off leaves the plugin's tiers as they are. Each is told once every refusal has passed and before the minimums are read, which means each
            // is told before strict throws the first minimum.
            for (const { sensorUUID, tierId } of sensors.unused) {
                this.reporter.debug(CONTROLLER_DEBUG, 'tier-unused', () => ({
                    sensorUUID,
                    sentence: `The tier ${tierId} of the video sensor "${sensorUUID}" is used for nothing: its use is 'record' and the camera records nothing.`,
                    tierId,
                }));
            }
            /* The specification's minimums are read once every refusal has passed: a refusal always names its own member, whatever minimum the camera also
             * falls below. A configuration below a minimum still runs: a hub takes such a configuration and a plugin states what its camera has,
             * which is why each minimum is a debug event, and strict throws the first instead.
             */
            const { maxSessions } = this.webrtc.options;
            const minimums = (maxSessions < WEBRTC_MINIMUM_SESSIONS)
                ? [...sensors.minimums, `The WebRTC streaming holds at most ${counted(maxSessions, 'session')} per video sensor, but the specification requires at least six.`]
                : sensors.minimums;
            if (strict && (minimums.length > 0)) {
                throw new TypeError(minimums[0]);
            }
            for (const sentence of minimums) {
                this.reporter.debug(CONTROLLER_DEBUG, 'below-minimum', () => ({ sentence }));
            }
        }
        else {
            for (const member of ['delegate', 'streamingOptions']) {
                if (options[member] === undefined) {
                    throw new TypeError(`A camera without the camera capabilities block needs its ${member} option, since it streams through its legacy stream `
                        + 'management.');
                }
            }
            if (options.recording && !options.recording.options) {
                throw new TypeError('A camera without the camera capabilities block needs the recording option\'s options, because it records through them alone.');
            }
            this.legacy = {
                delegate: options.delegate,
                streamingOptions: options.streamingOptions,
                streamCount: Math.max(1, options.cameraStreamCount || 1),
            };
            this.recording = options.recording;
        }
        // Legacy mode keeps a legacy camera's Microphone and Speaker out, since the accessory carries its own audio services there.
        this.legacyMode = legacyMode;
    }
    /**
     * Whether the user's switches allow the camera to record: recording is active, the camera is on and it is not manually disabled, through the recording
     * management's Active, HomeKit Camera Active and Manually Disabled. HomeKit Camera Active and Manually Disabled read as allowing it where the camera
     * does not carry them, and the recording management's Active reads off where the camera carries none. A camera that does not record reads `false`.
     * It reads those switches alone, on a camera with the camera capabilities block and on one without it, and never whether the camera is in service, its
     * accessory published and its source not stated away, which means a camera with the block that is out of service reads `true` where its switches allow recording
     * while the library records nothing for it. Inside an `operating-mode-change` listener it reads the camera's whole state at each change, a restore's and
     * a factory reset's among them, since those store every switch before they raise the event for any.
     */
    get recordingAllowed() {
        return this.operatingMode.recordingAllowed();
    }
    /**
     * Whether the user's switches allow the camera to stream: the camera is on, streaming as a whole is on and the camera is not manually disabled, through
     * HomeKit Camera Active, the global Streaming Enabled and Manually Disabled, a switch the camera does not carry reading as allowing it. It reads those
     * switches alone, on a camera with the camera capabilities block and on one without it, and never whether the camera is in service, its accessory
     * published and its source not stated away, which means a camera with the block that is out of service reads `true` where its switches allow streaming while the
     * library runs none of its own streams. Inside an `operating-mode-change` listener it reads the camera's whole state at each change, a restore's and a
     * factory reset's among them, since those store every switch before they raise the event for any.
     */
    get streamingAllowed() {
        return this.operatingMode.streamingAllowed();
    }
    /**
     * Whether a camera with the camera capabilities block that records needs a motion sensor, which the constructor reads before any subclass field is set: a
     * hub starts a camera's recordings at motion, and a doorbell, whose press starts them, overrides this to answer `false`. A camera with the block that
     * records nothing needs none, whatever this answers.
     *
     * @returns Whether the constructor refuses a camera with the block that records and gives no motion sensor.
     */
    motionSensorRequired() {
        return true;
    }
    /**
     * @private
     */
    controllerId() {
        return DefaultControllerType.CAMERA;
    }
    // ----------------------------------- STREAM API ------------------------------------
    /**
     * Call this method if you want to forcefully suspend an ongoing streaming session.
     * On a camera without the camera capabilities block, call it where the RTP server or the media encoding meets an unexpected error. On a camera with the
     * block, a failing tier is told through `TierStream.fail`, and this method ends the one view a `live-view-started` event named.
     * The legacy stream holding the identifier tells its delegate STOP for it, a multi-tier or WebRTC session under it ends, and an identifier no session
     * holds is ignored.
     *
     * @param sessionId - id of the current ongoing streaming session
     */
    forceStopStreamingSession(sessionId) {
        for (const management of this.streamManagements) {
            if (management.sessionIdentifier === sessionId) {
                management.forceStop();
            }
        }
        for (const management of this.multiTierStreamManagements.values()) {
            void management.endSession(sessionId);
        }
        for (const management of this.webRTCStreamManagements.values()) {
            void management.endSession(sessionId);
        }
    }
    /**
     * The newest keyframe of a video sensor's best running tier on a camera with the camera capabilities block, as a movie of that one picture with its
     * width, height and age, for a snapshot a plugin takes on its own. Nothing is started for it: a tier that is not running keeps no keyframe, and a plugin
     * that wants a keyframe at every call marks a tier `keepRunning`. The movie's bytes are the library's, handed again while that keyframe is the newest.
     * A plugin reads them and never changes them. A tier whose newest keyframe lacks any of HEVC's video, sequence and picture parameter sets, in the
     * keyframe and in its stream's description alike, answers none, and so does a tier whose newest keyframe is a recording's lead-up, and the next tier
     * that runs answers in its place.
     *
     * @param sensorUUID - The video sensor's UUID, in any case, or none for the camera's first sensor.
     * @returns The keyframe, or `undefined` for a camera without the block, a sensor the camera does not have, a camera not configured and a sensor none of
     * whose tiers runs with a newest keyframe a decoder can read that is no recording's lead-up.
     */
    latestKeyframe(sensorUUID) {
        const sensor = sensorUUID?.toLowerCase() ?? this.sensorRegistry?.sensorUUIDs[0];
        return (sensor === undefined)
            ? undefined
            : this.tierTables.get(sensor)?.latestKeyframe();
    }
    static generateSynchronisationSource() {
        const ssrc = crypto.randomBytes(4); // the first byte is set to zero below, so the range is 0 to 16777215
        ssrc[0] = 0;
        return ssrc.readInt32BE(0);
    }
    /**
     * Raises or clears motion on the camera's motion sensor. On a camera with the camera capabilities block it is the way to name the video sensors that saw
     * the motion on a camera of several: it writes the motion sensor's {@link Characteristic.ContributingSensors} before
     * {@link Characteristic.MotionDetected}, the same Motion Detected a plugin may write itself, and motion that names none, a direct write's among it,
     * belongs to every video sensor. On a camera without the block it writes Motion Detected alone, because such a camera has no video sensors to name. A
     * camera with no motion sensor changes nothing and tells of each call once: a camera with the block raises a `value-refused` problem on its channel,
     * printed where nothing subscribes, and any other camera warns.
     *
     * On a camera with the block the motion it reports passes the same guard as any write of Motion Detected, which holds motion back while the motion
     * sensor's {@link Characteristic.MotionEnabled} is off. Raising motion then writes nothing while clearing it always passes, and the library clears
     * standing motion itself as Motion Enabled turns off.
     *
     * @param detected - Whether motion is detected.
     * @param sensorUUIDs - The UUIDs of the video sensors that saw the motion, read only on a camera with the capabilities block.
     */
    updateMotionDetected(detected, sensorUUIDs) {
        if (this.motionAttribution) {
            this.motionAttribution.report(detected, sensorUUIDs);
            return;
        }
        if (this.motionService) {
            guardedUpdate(this.motionService.getCharacteristic(Characteristic.MotionDetected), detected);
            return;
        }
        const sentence = 'The camera has no motion sensor, which means the motion update reaches nothing.';
        // A camera with the capabilities block reports the refusal through its reporter, and a legacy camera, which holds none, warns.
        if (this.reporter) {
            this.reporter.problem({ kind: 'value-refused', level: 'warning', sentence });
        }
        else {
            console.warn(sentence);
        }
    }
    /**
     * States, for the camera as a whole, that its source is away, back or reconnecting, as {@link CameraSourceState} words it. The statement may come before
     * the controller is configured, holds through every factory reset, unpublish and removal, and does nothing on a camera without the camera capabilities
     * block, whose streams are its plugin's own.
     *
     * While the source is away the camera is out of service: the library asks the plugin for no stream and raises no `tier-failed` problem, ends every view and
     * recording and withdraws every start still pending, refuses every snapshot without calling the snapshot function, a resource request's with the
     * communication failure and one over the data stream as busy, refuses every recording a hub asks for in the answer to its open, as busy, and fails a
     * view's Setup Endpoints at home and its Solicit Offer from away with the communication failure, while each multi-tier stream service's Status Active
     * follows the user's switches alone. The recording serves its segment in progress before it ends. A clip a hub is uploading finishes with the segments
     * its recording served, and a hub's Start for a recording already served opens a clip while the source is away; the recording's own end is told as
     * `cancelled`, an event of the recording stream and not of the clip, while the user's switches, an unpublish, a reset and a removal end every clip. The
     * source's state moves no motion or occupancy sensor's Status Active, which follows HomeKit Camera Active alone. A plugin shows a camera it cannot
     * reach in its own way. Stated available, the camera is in service again while its accessory is published, and each tier the library holds is raised at
     * once: each tier marked keepRunning, and each buffered tier the camera records, a tier on demand raised at a hub's next open. Stated
     * recovering while away, the source is back.
     *
     * Stated recovering while not away, the source is reconnecting and its streams fall silent meanwhile: every tier whose stream is running is held through
     * the reconnect for up to 30 seconds, whoever holds it, a tier the library holds raising no `tier-stalled` problem, its views and an open recording
     * waiting on it, and the tier's next picture ends the wait. A tier that hands over no picture by then fails with one `stream-failed` problem, an open
     * recording told of the gap, each view on it staying open and asking for it again, and a tier the library holds raises `tier-failed` and is asked for
     * again. A tier that has handed over no picture yet is left to the bound on its first picture, and a second statement during the wait stretches nothing.
     * A value that is none of the source's states throws a `TypeError`, on every camera.
     *
     * @param state - The source's state.
     */
    updateSourceState(state) {
        if (!SOURCE_STATES.includes(state)) {
            throw new TypeError(`The source state ${String(state)} is none of 'available', 'recovering' and 'away'.`);
        }
        if (this.legacy) {
            return;
        }
        // A source reconnecting while it is not away holds each running tier through the reconnect, and one stated reconnecting while away is back. Every
        // keeper is told before any table, which keeps a keeper's gap clock ahead of its demand's at the deadline they share: an open recording is told of
        // the gap before the demand's end empties the tier's buffer.
        if ((state === 'recovering') && !this.sourceAway) {
            for (const keeper of this.keepers.every) {
                keeper.sourceRecovering();
            }
            for (const table of this.tierTables.values()) {
                table.sourceRecovering();
            }
            return;
        }
        const away = state === 'away';
        if (away === this.sourceAway) {
            return;
        }
        const inService = this.operatingMode.inService();
        this.sourceAway = away;
        this.serviceChanged(inService);
    }
    // ----------------------------- MICROPHONE/SPEAKER API ------------------------------
    /**
     * Mutes or unmutes the camera's Microphone, writing its Mute, and raises no `microphone-change` event, since the plugin made the change. A camera that
     * publishes no Microphone ignores the call.
     *
     * On a camera with the camera capabilities block the library mutes the camera's live sound itself, whether the plugin or a HomeKit controller muted it:
     * a muted Microphone sends a view at home or from away no sound, while a recording keeps its sound as Recording Audio Active says, and the camera keeps
     * the mute across a restart. Mute is written there only where it holds another value. A camera without the block writes Mute at each call, and its
     * plugin mutes its own streams.
     *
     * @param muted - Whether the Microphone is muted.
     */
    setMicrophoneMuted(muted = true) {
        if (!this.microphoneService) {
            return;
        }
        if (!this.legacy) {
            this.muteMicrophone(muted);
            return;
        }
        this.microphoneMuted = muted;
        guardedUpdate(this.microphoneService.getCharacteristic(Characteristic.Mute), muted);
    }
    setMicrophoneVolume(volume) {
        if (!this.microphoneService) {
            return;
        }
        this.microphoneVolume = volume;
        guardedUpdate(this.microphoneService.getCharacteristic(Characteristic.Volume), volume);
    }
    /**
     * Mutes or unmutes the camera's Speaker, writing its Mute, and raises no `speaker-change` event, since the plugin made the change. A camera that publishes
     * no Speaker ignores the call.
     *
     * On a camera with the camera capabilities block the library mutes talkback itself, whether the plugin or a HomeKit controller muted it: a muted Speaker
     * has the library write no talkback packet to a sink and start none, at home and from away, a sink already started stays started, and the camera keeps
     * the mute across a restart. Mute is written there only where it holds another value. A camera without the block writes Mute at each call, and its
     * plugin mutes its own talkback.
     *
     * @param muted - Whether the Speaker is muted.
     */
    setSpeakerMuted(muted = true) {
        if (!this.speakerService) {
            return;
        }
        if (!this.legacy) {
            this.muteSpeaker(muted);
            return;
        }
        this.speakerMuted = muted;
        guardedUpdate(this.speakerService.getCharacteristic(Characteristic.Mute), muted);
    }
    setSpeakerVolume(volume) {
        if (!this.speakerService) {
            return;
        }
        this.speakerVolume = volume;
        guardedUpdate(this.speakerService.getCharacteristic(Characteristic.Volume), volume);
    }
    /* The one setter of a camera with the block's Microphone mute, which a HomeKit write, the plugin's setter, a restore and a factory reset each call, and a
     * legacy camera never does: it assigns the field, writes Mute where it holds another value and sets every tier table's flag, and each running demand's sound
     * follows from its next release. The setter also tells the state-change delegate where the field moved, which is how the mute is stored.
     */
    muteMicrophone(muted) {
        const moved = this.microphoneMuted !== muted;
        this.microphoneMuted = muted;
        writeMute(this.microphoneService, muted);
        for (const table of this.tierTables.values()) {
            table.muteMicrophone(muted);
        }
        if (moved) {
            this.stateChangeDelegate?.();
        }
    }
    /* The one setter of a camera with the block's Speaker mute, which a HomeKit write, the plugin's setter, a restore and a factory reset each call, and a
     * legacy camera never does: it assigns the field, which every talkback reads at each packet, writes Mute where it holds another value, and tells the
     * state-change delegate where the field moved, which is how the mute is stored.
     */
    muteSpeaker(muted) {
        const moved = this.speakerMuted !== muted;
        this.speakerMuted = muted;
        writeMute(this.speakerService, muted);
        if (moved) {
            this.stateChangeDelegate?.();
        }
    }
    emitMicrophoneChange() {
        dispatchEvent(this, CameraControllerEvents.MICROPHONE_PROPERTIES_CHANGED, this.reporter, this.microphoneMuted, this.microphoneVolume);
    }
    emitSpeakerChange() {
        dispatchEvent(this, CameraControllerEvents.SPEAKER_PROPERTIES_CHANGED, this.reporter, this.speakerMuted, this.speakerVolume);
    }
    // -----------------------------------------------------------------------------------
    /**
     * @private
     */
    constructServices() {
        for (let i = 0; i < (this.legacy?.streamCount ?? 0); i++) {
            this.createStreamManagement(i);
        }
        if (this.microphoneWanted()) {
            this.microphoneService = this.createMicrophoneService();
        }
        if (this.speakerWanted()) {
            this.speakerService = this.createSpeakerService();
        }
        if (this.sensorOptions?.motion) {
            if (typeof this.sensorOptions.motion === 'boolean') {
                this.motionService = activeSensor(new Service.MotionSensor('', ''));
            }
            else {
                this.motionService = this.sensorOptions.motion;
                this.motionServiceExternallySupplied = true;
            }
        }
        if (this.sensorOptions?.occupancy) {
            if (typeof this.sensorOptions.occupancy === 'boolean') {
                this.occupancyService = activeSensor(new Service.OccupancySensor('', ''));
            }
            else {
                this.occupancyService = this.sensorOptions.occupancy;
                this.occupancyServiceExternallySupplied = true;
            }
        }
        const serviceMap = {
            microphone: this.microphoneService,
            speaker: this.speakerService,
            motionService: !this.motionServiceExternallySupplied
                ? this.motionService
                : undefined,
            occupancyService: !this.occupancyServiceExternallySupplied
                ? this.occupancyService
                : undefined,
        };
        // The recording reconciler builds the recording services after the sensors, over a map that holds none of them, and each sensor then links to the
        // recording service, after the data stream service the recording management links itself.
        this.reconcileRecordingServices(serviceMap);
        for (const sensor of [this.motionService, this.occupancyService]) {
            if (sensor) {
                this.recordingManagement?.recordingManagementService.addLinkedService(sensor);
            }
        }
        for (const [index, management] of this.streamManagements.entries()) {
            serviceMap[RTPStreamManagement.serviceKey(index)] = management.getService();
        }
        // The block's reconcilers build its services the same way, the surface after the recording services, which is why the camera state it shares with them takes the
        // recording service's value. Each video sensor's multi-tier stream service is built after the advertisement, in the registry's order, then each sensor's
        // WebRTC stream service and each listed sensor's motion zones service, family by family in the same order, and the map leads with the block's keys.
        for (const reconcile of this.capabilityReconcilers()) {
            reconcile(serviceMap);
        }
        orderServiceMap(serviceMap, this.capabilityServiceKeys());
        return serviceMap;
    }
    /**
     * @private
     */
    initWithServices(serviceMap) {
        const result = this._initWithServices(serviceMap);
        if (result.updated) { // serviceMap must only be returned if anything actually changed
            return result.serviceMap;
        }
    }
    /**
     * The services the plugin supplies as its own, which a restored map leaves out even where one is a saved service the plugin handed back: each
     * sensor the plugin supplied. The accessory keeps these at a restore, and removes every other service the map drops.
     * @private
     */
    pluginSuppliedServices() {
        const services = [];
        if (this.motionServiceExternallySupplied && this.motionService) {
            services.push(this.motionService);
        }
        if (this.occupancyServiceExternallySupplied && this.occupancyService) {
            services.push(this.occupancyService);
        }
        return services;
    }
    /**
     * The keys of the services the camera keeps from a run with the capabilities block, which its accessory removes once a paired controller has read them:
     * the Camera Capabilities key, for a camera without the block whose map holds a service under it, and none for a camera with the block or a map without
     * one. The camera holds no reference to such a service, which is why its accessory can remove it outside a configure.
     * @param serviceMap - The camera's service map, as its accessory holds it.
     * @private
     */
    keptCapabilityKeys(serviceMap) {
        return (!this.sensorRegistry && (serviceMap[SensorRegistry.SERVICE_KEY] !== undefined))
            ? [SensorRegistry.SERVICE_KEY]
            : [];
    }
    /**
     * Builds the Camera Capabilities service a camera without the capabilities block keeps from a run with the block, for an accessory whose last run served
     * one and that holds none at its publish, as one the start built anew holds none: for a camera without the block whose map holds no service under that
     * service's key, the service listing no video sensors, put under the key in the map handed, which is then ordered to lead with it as every map the
     * camera builds does. The accessory adds the service, and removes it once a paired controller has read it, as it removes the one a restore keeps.
     * @param serviceMap - The camera's service map, as its accessory holds it, changed in place.
     * @returns The service, or `undefined` for a camera with the block and for a map that holds one.
     * @private
     */
    buildKeptCapabilities(serviceMap) {
        if (this.sensorRegistry || (serviceMap[SensorRegistry.SERVICE_KEY] !== undefined)) {
            return undefined;
        }
        const service = SensorRegistry.buildWithoutSensors();
        serviceMap[SensorRegistry.SERVICE_KEY] = service;
        orderServiceMap(serviceMap, this.capabilityServiceKeys());
        return service;
    }
    /**
     * The type of every service the camera builds with an empty subtype, by the rules its construct and its restore share: each sensor its options build, its
     * Microphone and Speaker where it publishes them, the recording services where it records, the capabilities block's own services where it has the block,
     * and the HKSV3 recording services where it records with the block. A camera without the block builds a Camera Capabilities service only at its
     * accessory's publish, where the accessory's last run served one, and otherwise adopts the one a run with the block saved: a replacement builds none. The
     * accessory refuses a replacement that would add one of these beside a service of the same type it already holds, before the running camera leaves.
     * @private
     */
    serviceTypesWithoutSubtype() {
        const { bufferRecording, recording, sensorOptions, sensorRegistry } = this;
        const records = (recording !== undefined) || (bufferRecording !== undefined);
        const built = [
            [
                sensorOptions?.motion === true,
                [Service.MotionSensor],
            ],
            [
                sensorOptions?.occupancy === true,
                [Service.OccupancySensor],
            ],
            [
                this.microphoneWanted(),
                [Service.Microphone],
            ],
            [
                this.speakerWanted(),
                [Service.Speaker],
            ],
            [
                records,
                [Service.CameraRecordingManagement, Service.CameraOperatingMode, Service.DataStreamTransportManagement],
            ],
            [
                sensorRegistry !== undefined,
                [Service.CameraCapabilities, Service.CameraGlobalOperatingMode],
            ],
            [
                (sensorRegistry !== undefined) && (bufferRecording !== undefined),
                [Service.CameraBufferManagement, Service.CameraClientCertificateManagement, Service.CameraKeyManagement],
            ],
        ];
        return built.flatMap(([builds, types]) => builds
            ? types
            : []);
    }
    _initWithServices(serviceMap) {
        // Each capability reconciles its own keys, in this order: the sensor reconcilers link their services to the recording service the recording reconciler
        // adopts or creates, the recording service then drops the links to sensors that are no longer the camera's, and the capability key sweep follows every
        // reconciler that claims a prefixed key, the multi-tier and WebRTC stream services' among them. The class that owns a capability's keys walks them, and the
        // controller hands it the factory that wires what it builds. Every reconciler runs, whatever an earlier one answered.
        const reconcilers = [
            map => RTPStreamManagement.reconcile(map, this.legacy?.streamCount ?? 0, (index, service) => this.createStreamManagement(index, service)),
            map => this.reconcileMicrophone(map),
            map => this.reconcileSpeaker(map),
            map => this.reconcileRecordingServices(map),
            map => this.reconcileMotionSensor(map),
            map => this.reconcileOccupancySensor(map),
            () => this.unlinkReplacedSensors(),
            ...this.capabilityReconcilers(),
            map => this.reconcileCapabilityKeys(map),
            map => this.migrateFromDoorbell(map),
        ];
        let updated = false;
        for (const reconcile of reconcilers) {
            if (reconcile(serviceMap)) {
                updated = true;
            }
        }
        // A map the reconcilers changed leaves with the block's keys first, and an unchanged one as it was saved. The order is applied here rather than in
        // initWithServices, because the doorbell's restore reaches the base through this method alone.
        if (updated) {
            orderServiceMap(serviceMap, this.capabilityServiceKeys());
        }
        return { serviceMap, updated };
    }
    // The recording services are one set, which the recording management's reconciler adopts or builds while the camera records, through its delegate or
    // from its camera buffer, and deletes from a camera that does not record. A camera with the capabilities block makes its keepers first, whether or not it
    // records: a construct and a restore each run this reconciler once for each configuration, and each sensor's recorder is handed its keepers as it is made.
    reconcileRecordingServices(serviceMap) {
        if (this.sensorRegistry) {
            this.createKeepers();
        }
        const { bufferRecording, recording } = this;
        const create = recording
            ? (services) => this.createRecordingManagement(recording.delegate, recording.options, services)
            : bufferRecording && ((services) => this.createBufferRecordingManagement(bufferRecording, services));
        return RecordingManagement.reconcile(serviceMap, create);
    }
    // The reconcilers of the capability keys the camera claims, in the order they run. A camera with the block reconciles the surface, the advertisement,
    // then every video sensor's multi-tier stream service, WebRTC stream service and motion zones service, family by family, each family in the registry's
    // order, and last, on a camera that records, the HKSV3 recording management's services, after the recording reconciler has made the feed it uploads from.
    // A camera that records nothing leaves that reconciler out, and the capability key sweep deletes those services where a restored map holds them. A camera
    // without the block reconciles the Camera Capabilities service alone, keeping a saved one with no video sensors listed until its accessory removes it, and
    // building none at a construct or a restore.
    capabilityReconcilers() {
        const { bufferRecording, sensorRegistry } = this;
        if (!sensorRegistry) {
            return [
                map => SensorRegistry.reconcileWithoutSensors(map),
            ];
        }
        const recording = bufferRecording
            ? [
                map => CMAFRecordingManagement.reconcile(map, services => this.createCMAFRecordingManagement(services)),
            ]
            : [];
        return [
            map => GlobalOperatingMode.reconcile(map, service => this.createGlobalOperatingMode(service)),
            map => sensorRegistry.reconcile(map, service => this.bindCameraCapabilities(service)),
            map => MultiTierStreamManagement.reconcile(map, this.multiTierStreamManagementOptions(), (options, service) => this.createMultiTierStreamManagement(options, service)),
            map => WebRTCStreamManagement.reconcile(map, this.webRTCStreamManagementOptions(), (options, service) => this.createWebRTCStreamManagement(options, service)),
            map => MotionZonesManagement.reconcile(map, this.motionZonesManagementOptions(), (options, service) => this.createMotionZonesManagement(options, service)),
            ...recording,
        ];
    }
    /* The capability keys the camera claims, in the order every map this controller builds, and every restored map its reconcilers change, leads with them.
     * A camera with the block claims Camera Capabilities, Camera Global Operating Mode, then each video sensor's multi-tier stream service, WebRTC stream
     * service and motion zones service, family by family, each family in the registry's order, then the HKSV3 recording management's services on a camera
     * that records. A camera without the block claims the Camera Capabilities key alone, the key of the service it keeps where a restored map holds one or its
     * accessory's publish gave it one, until its accessory removes that service. The accessory adds the services a configure adds in map order and numbers each
     * new service above every number it holds. The block's new services take lower numbers than any other service the same configure adds.
     * Reordering alone is no update: a restored service keeps its number wherever its key stands, and a restore that changes nothing leaves the map as saved.
     */
    capabilityServiceKeys() {
        if (!this.sensorRegistry) {
            return [SensorRegistry.SERVICE_KEY];
        }
        return [
            SensorRegistry.SERVICE_KEY,
            GlobalOperatingMode.SERVICE_KEY,
            ...Array.from(this.multiTierStreamManagements.values(), management => management.serviceKey),
            ...Array.from(this.webRTCStreamManagements.values(), management => management.serviceKey),
            ...Array.from(this.motionZonesManagements.values(), management => management.serviceKey),
            ...(this.bufferRecording
                ? CMAFRecordingManagement.SERVICE_KEY_ORDER
                : []),
        ];
    }
    /* Whether the camera publishes its Microphone, the one rule a construct and a restore share: a camera with the block always, since it always states one
     * audio tier, and a legacy camera while it streams audio, which legacy mode keeps out, because the accessory carries its own audio services there.
     */
    microphoneWanted() {
        return this.legacy
            ? !this.legacyMode && !!this.legacy.streamingOptions.audio
            : true;
    }
    /* Whether the camera publishes its Speaker, the one rule a construct and a restore share: a camera with the block publishes it exactly where its multi-tier delegate
     * has talkbackStarted, which means a controller offers talkback to a camera that takes it. A legacy camera publishes it while it streams two-way audio, which legacy
     * mode keeps out for the same reason it keeps out the Microphone.
     */
    speakerWanted() {
        return this.legacy
            ? !this.legacyMode && !!this.legacy.streamingOptions.audio?.twoWayAudio
            : typeof this.streaming?.delegate.talkbackStarted === 'function';
    }
    reconcileMicrophone(serviceMap) {
        const { service, modified } = reconcileAudioService(serviceMap, 'microphone', this.microphoneWanted(), () => this.createMicrophoneService());
        this.microphoneService = service;
        return modified;
    }
    reconcileSpeaker(serviceMap) {
        const { service, modified } = reconcileAudioService(serviceMap, 'speaker', this.speakerWanted(), () => this.createSpeakerService());
        this.speakerService = service;
        return modified;
    }
    reconcileMotionSensor(serviceMap) {
        const option = this.sensorOptions?.motion;
        const { service, modified } = this.reconcileSensor(serviceMap, 'motionService', option, () => activeSensor(new Service.MotionSensor('', '')));
        if (service) {
            this.motionService = service;
            if (typeof option !== 'boolean') {
                this.motionServiceExternallySupplied = true;
            }
        }
        /* A camera restored without the capabilities block whose saved map carries a capability key the camera does not claim, which the capability key sweep
         * deletes, returns from a run with the block, when the controller added Contributing Sensors and Motion Enabled to its motion sensor. They leave the
         * motion sensor in use at that restore, whoever built it, a plugin's own among them. A later restore finds the kept Camera Capabilities key alone, or no
         * capability key once its accessory has removed that service, as a camera that never had the block finds none: each keeps whatever the plugin gave its
         * sensor.
         */
        if (!this.sensorRegistry && service && this.unclaimedCapabilityKeys(serviceMap).length > 0) {
            for (const type of [Characteristic.ContributingSensors, Characteristic.MotionEnabled]) {
                const characteristic = service.characteristics.find(candidate => candidate.UUID === type.UUID);
                if (characteristic) {
                    service.removeCharacteristic(characteristic);
                }
            }
        }
        return modified;
    }
    reconcileOccupancySensor(serviceMap) {
        const option = this.sensorOptions?.occupancy;
        const { service, modified } = this.reconcileSensor(serviceMap, 'occupancyService', option, () => activeSensor(new Service.OccupancySensor('', '')));
        if (service) {
            this.occupancyService = service;
            if (typeof option !== 'boolean') {
                this.occupancyServiceExternallySupplied = true;
            }
        }
        return modified;
    }
    /* The rule the motion and the occupancy sensor share. A sensor its option leaves out is deleted from the map. A boolean option adopts the saved sensor or
     * creates one and inserts it under its key, which is why the accessory adds it through the map as it adds any service a restore inserts. A service option is the
     * plugin's own sensor, which the plugin restores itself, and a saved sensor it replaces is deleted from the map. A deleted sensor is unlinked from the
     * recording service first, and the wanted sensor is linked to it, its Status Active written here only where the reconciler creates it. An external sensor
     * an earlier run linked is not in the map, which is why unlinkReplacedSensors unlinks it once both sensors are reconciled.
     */
    reconcileSensor(serviceMap, key, option, create) {
        const saved = serviceMap[key];
        const recordingService = this.recordingManagement?.recordingManagementService;
        if (!option) {
            if (!saved) {
                return { modified: false };
            }
            recordingService?.removeLinkedService(saved);
            delete serviceMap[key];
            return { modified: true };
        }
        let service;
        let modified = false;
        if (typeof option === 'boolean') {
            if (saved) {
                service = saved;
            }
            else {
                service = create();
                serviceMap[key] = service;
                modified = true;
            }
        }
        else {
            service = option;
            if (saved) {
                recordingService?.removeLinkedService(saved);
                delete serviceMap[key];
                modified = true;
            }
        }
        recordingService?.addLinkedService(service);
        return { service, modified };
    }
    /* A restored recording service keeps the links it was saved with. A sensor the plugin supplied in an earlier run is not in the map, so when the plugin has
     * replaced or dropped it since, it is still linked and still triggers recordings beside the camera's current sensors. The controller owns the recording
     * service's sensor links, which is why every motion or occupancy sensor linked to it that is not the camera's own sensor of that type is unlinked, one the
     * plugin linked there itself among them. The service stays on the accessory, and the map is unchanged.
     */
    unlinkReplacedSensors() {
        const recordingService = this.recordingManagement?.recordingManagementService;
        if (!recordingService) {
            return false;
        }
        for (const linked of [...recordingService.linkedServices]) {
            if ((linked.UUID === Service.MotionSensor.UUID && linked !== this.motionService)
                || (linked.UUID === Service.OccupancySensor.UUID && linked !== this.occupancyService)) {
                recordingService.removeLinkedService(linked);
            }
        }
        return false;
    }
    // Every key under the capability prefix that the configured camera does not claim is deleted, whichever run of the camera saved it. A camera with the
    // block claims the surface's key, the advertisement's and the key of each per-sensor management the reconcile built, the WebRTC and motion zones
    // managements among them, and the HKSV3 recording management's keys on a camera that records. The services of a video sensor missing from the plugin's
    // inventory are deleted, as is every zones key of a sensor whose entry gives no motionZones function and every HKSV3 recording key of a camera that
    // records nothing. A camera without the block claims the advertisement's key alone, which keeps a saved Camera Capabilities service, until its accessory
    // removes it, and deletes every other service of the block, its WebRTC services among them.
    reconcileCapabilityKeys(serviceMap) {
        const unclaimed = this.unclaimedCapabilityKeys(serviceMap);
        for (const key of unclaimed) {
            delete serviceMap[key];
        }
        return unclaimed.length > 0;
    }
    // The keys under the capability prefix the camera does not claim, which the capability key sweep deletes. A camera with the block claims each per-sensor
    // key as its reconcilers build the sensor's management, which is why the sweep reads these after every reconciler that claims a key.
    unclaimedCapabilityKeys(serviceMap) {
        const claimed = this.capabilityServiceKeys();
        return Object.keys(serviceMap).filter(key => key.startsWith(CAPABILITY_KEY_PREFIX) && !claimed.includes(key));
    }
    // overwritten in DoorbellController (to avoid cyclic dependencies, I hate typescript for that)
    migrateFromDoorbell(serviceMap) {
        if (serviceMap.doorbell) { // See NOTICE in DoorbellController
            delete serviceMap.doorbell;
            return true;
        }
        return false;
    }
    retrieveEventTriggerOptions() {
        if (!this.recording) {
            return new Set();
        }
        const triggerOptions = new Set();
        if (this.recording.options.overrideEventTriggerOptions) {
            for (const option of this.recording.options.overrideEventTriggerOptions) {
                triggerOptions.add(option);
            }
        }
        if (this.sensorOptions?.motion) {
            triggerOptions.add(EventTriggerOption.MOTION);
        }
        // this method is overwritten by the `DoorbellController` to automatically configure EventTriggerOption.DOORBELL
        return triggerOptions;
    }
    /**
     * @private
     */
    configureServices() {
        /* A HomeKit write of Mute on a camera with the block answers first, since the characteristic takes the written value inside the callback, and then
         * calls the mute's one setter, which finds the characteristic holding the value and writes nothing: the write fires its one change before its one
         * event. A legacy camera's write assigns the field and answers. The ownership stack releases each handler at a removal, since a controller built later
         * over the same services adds its own.
         */
        if (this.microphoneService) {
            const mute = this.microphoneService.getCharacteristic(Characteristic.Mute);
            const volume = this.microphoneService.getCharacteristic(Characteristic.Volume);
            this.ownership.use(onCharacteristic(mute, CharacteristicEventTypes.GET, (callback) => {
                callback(undefined, this.microphoneMuted);
            }));
            this.ownership.use(onCharacteristic(mute, CharacteristicEventTypes.SET, (value, callback) => {
                if (this.legacy) {
                    this.microphoneMuted = value;
                    callback();
                }
                else {
                    callback();
                    this.muteMicrophone(value);
                }
                this.emitMicrophoneChange();
            }));
            this.ownership.use(onCharacteristic(volume, CharacteristicEventTypes.GET, (callback) => {
                callback(undefined, this.microphoneVolume);
            }));
            this.ownership.use(onCharacteristic(volume, CharacteristicEventTypes.SET, (value, callback) => {
                this.microphoneVolume = value;
                callback();
                this.emitMicrophoneChange();
            }));
        }
        if (this.speakerService) {
            const mute = this.speakerService.getCharacteristic(Characteristic.Mute);
            const volume = this.speakerService.getCharacteristic(Characteristic.Volume);
            this.ownership.use(onCharacteristic(mute, CharacteristicEventTypes.GET, (callback) => {
                callback(undefined, this.speakerMuted);
            }));
            this.ownership.use(onCharacteristic(mute, CharacteristicEventTypes.SET, (value, callback) => {
                if (this.legacy) {
                    this.speakerMuted = value;
                    callback();
                }
                else {
                    callback();
                    this.muteSpeaker(value);
                }
                this.emitSpeakerChange();
            }));
            this.ownership.use(onCharacteristic(volume, CharacteristicEventTypes.GET, (callback) => {
                callback(undefined, this.speakerVolume);
            }));
            this.ownership.use(onCharacteristic(volume, CharacteristicEventTypes.SET, (value, callback) => {
                this.speakerVolume = value;
                callback();
                this.emitSpeakerChange();
            }));
        }
        /* The sensors' Status Active follows HomeKit Camera Active: through the recording management, which holds the sensors, on a camera that records, and
         * through this configuration's own policy on a camera with the block that records nothing, whose global service carries HomeKit Camera Active alone.
         * The policy tells its subscriber of every value a restore and a factory reset write, unchanged values among them, which means the subscription
         * alone keeps the sensors in step at a change, a restore and a factory reset.
         */
        const sensors = [this.motionService, this.occupancyService].filter(sensor => sensor !== undefined);
        if (this.recordingManagement) {
            this.recordingManagement.sensorServices.push(...sensors);
        }
        else if (this.sensorRegistry) {
            this.operatingMode.subscribe('homeKitCameraActive', active => writeSensorStatusActive(sensors, active));
        }
        // On a camera with the capabilities block the motion sensor, whoever built it, projects the policy's Motion Enabled, and the attribution keeps its
        // Contributing Sensors in step with Motion Detected.
        const { motionService, sensorRegistry } = this;
        if (sensorRegistry && motionService) {
            this.operatingMode.bindMotionSensor(motionService);
            const attribution = new MotionAttribution(motionService, sensorRegistry.sensorUUIDs, this.reporter);
            this.motionAttribution = attribution;
            /* One listener takes each edge of Motion Detected, a report's and a direct write's alike, and hands it to every consumer of motion, the attribution,
             * the HKSV3 recording management's event queue and each sensor's recorder, whose hold of a tier on demand also reads the value this characteristic
             * holds. No consumer listens on its own. The listener skips a write that leaves the value as it stands and is registered ahead of the service's own
             * listener: the attribution writes its list before the service forwards the motion change. The ownership stack releases it at a removal.
             */
            const motionDetected = motionService.getCharacteristic(Characteristic.MotionDetected);
            const recordingManagement = this.cmafRecordingManagement;
            const recorders = Array.from(this.bufferRecorders.values());
            const motionChanged = ({ newValue, oldValue }) => {
                if (!!newValue !== !!oldValue) {
                    attribution.motionChanged(!!newValue);
                    recordingManagement?.motionChanged(!!newValue);
                    for (const recorder of recorders) {
                        recorder.motionChanged(!!newValue);
                    }
                }
            };
            this.recordedMotion = motionDetected;
            motionDetected.prependListener(CharacteristicEventTypes.CHANGE, motionChanged);
            this.ownership.defer(() => motionDetected.removeListener(CharacteristicEventTypes.CHANGE, motionChanged));
            /* Motion Detected stores no motion while Motion Enabled reads off, whoever writes it and by whichever call, and a clear is stored as written. The
             * guard sits in the characteristic's own value path rather than a listener, since a hub has been told a value before any listener can answer it. It
             * reads this configuration's policy at each value, and the ownership stack removes it at a removal, as it releases the listener above.
             */
            const policy = this.operatingMode;
            this.ownership.use(guardValues(motionDetected, value => (value && !policy.motionEnabled)
                ? false
                : value));
            /* Motion Enabled turned off clears standing motion through the report's own path. The attribution empties its list and every consumer hears the
             * clear: at each write of off, a restore's among them, through the subscription on this configuration's policy, and once here where it reads off
             * already, since the sensor's first projection is no write and tells no subscriber.
             */
            this.operatingMode.subscribe('motionEnabled', (enabled) => {
                if (!enabled) {
                    this.updateMotionDetected(false);
                }
            });
            if (!this.operatingMode.motionEnabled) {
                this.updateMotionDetected(false);
            }
        }
        for (const management of this.multiTierStreamManagements.values()) {
            management.configureServices();
        }
        /* The controller binds each WebRTC service's Streaming Enabled into the policy under its key, and the key's stream gate, which its Solicit Offer
         * queries, reads it. The controller also subscribes the key's streamOpen derivation, the gate read open, which means a camera that stops allowing the service's
         * sessions, or goes out of service, releases its answers and ends them. The controller makes the bind and the subscription because the class takes its gate as a
         * function and holds no policy. The session end runs ahead of every hook and state-change delegate, because the policy tells its derivations before the
         * field-change hook and the state-change delegate.
         */
        for (const management of this.webRTCStreamManagements.values()) {
            this.operatingMode.bindStreamingEnabled(management.serviceKey, management.getService().getCharacteristic(Characteristic.StreamingEnabled));
            this.operatingMode.subscribeDerivation('streamOpen', (open) => {
                if (!open) {
                    void management.endAllSessions();
                }
            }, management.serviceKey);
        }
        /* A camera that records from its camera buffer holds each recorded tier of every sensor it records, a buffered tier while the user's switch allows
         * recording and the camera is in service, its accessory published and its source not stated away, and a tier on demand from a hub's open, and each tier
         * marked keepRunning while the user's switch allows streaming and the camera is in service, from this configure on, the tier tables standing. Each
         * sensor's recorder is configured in the sensors' order. The plugin's tierDemandStarted runs here for each tier a reason holds already, and otherwise
         * once the camera is in service or, for a recorded tier on demand, at a hub's open.
         */
        for (const recorder of this.bufferRecorders.values()) {
            recorder.configure();
        }
        this.operatingMode.subscribeDerivation('streamingInService', () => this.keepRunning());
        this.keepRunning();
    }
    /* Raises or releases the keepRunning reason of each listed tier's keeper, as streaming is allowed and the camera is in service or not: at a configure,
     * at each move of the policy's streamingInService through the subscription on this configuration's policy, which handleControllerRemoved disposes, and
     * once a reset has run. A keeper's raise calls the plugin's tierDemandStarted in the same turn, and a release calls what a start registered, which means the
     * plugin can change whether the camera is in service inside such a call: a start that states its source away has the policy tell every subscriber,
     * this one among them, before this loop reaches its next keeper. The loop reads the policy at each keeper rather than once before it: it raises
     * nothing once the camera is out of service and releases nothing once it is back.
     */
    keepRunning() {
        for (const keeper of this.keepers.listed) {
            if (this.operatingMode.streamingInService()) {
                keeper.raise('keepRunning');
            }
            else {
                keeper.release('keepRunning');
            }
        }
    }
    /* Each factory below wires what it builds into this controller and registers it on the ownership stack, the one place a removal releases it from. A
     * legacy stream is a legacy camera's alone, since a camera with the block counts none: this factory reads the legacy streaming every such camera holds.
     */
    createStreamManagement(index, service) {
        const operatingMode = this.operatingMode;
        const { delegate, streamingOptions } = this.legacy;
        const management = new RTPStreamManagement(index, streamingOptions, delegate, service, () => operatingMode.legacyStreamingDisabled(index));
        operatingMode.bindStream(index, management.getService());
        /* The camera's half of the disable transition: the stream hears its own Active, and the camera's state, which this controller owns, moves through the
         * policy. A camera that stops allowing streams releases every answer the stream's Setup Endpoints holds. The subscription lives on this policy,
         * which handleControllerRemoved disposes, and it ends with this controller's managements.
         */
        operatingMode.subscribeDerivation('streamingAllowed', (allowed) => {
            if (!allowed) {
                management.service.getCharacteristic(Characteristic.SetupEndpoints).releaseTransientAnswers();
            }
        });
        this.streamManagements.push(this.ownership.adopt(management, stream => stream.destroy()));
        return management;
    }
    createMicrophoneService() {
        const microphone = new Service.Microphone('', '');
        microphone.setCharacteristic(Characteristic.Volume, this.microphoneVolume);
        return microphone;
    }
    createSpeakerService() {
        const speaker = new Service.Speaker('', '');
        speaker.setCharacteristic(Characteristic.Volume, this.speakerVolume);
        return speaker;
    }
    /* The recording management reads the event triggers from the recording and sensor options the controller keeps. On a camera with the capabilities block
     * it takes the configuration's feed, which turns on the producer reference time box its recordings carry and serves those recordings to the HKSV3
     * recording management's clips, the recorder of each sensor the camera records, which each of that sensor's streams calls and whose decision it asks
     * before it answers a recording open of that sensor, and every sensor the camera lists, and it answers the snapshots a hub asks over the data stream
     * through this controller's snapshot gate, whose cause of a refusal it maps to its own reason, its fetch, and the route that tells this controller's
     * `snapshot-refused` event of a size the management refuses. The feed goes on the ownership stack before that management: a removal drops the
     * management first. The feed's `store-full` problem names the sensor of the recording that gave up its bytes first and goes through this
     * configuration's reporter, as each failed call of a recorder does.
     */
    createRecordingManagement(delegate, options, services, recorders) {
        const { bufferRecording } = this;
        const feed = bufferRecording && this.ownership.use(new ServedRecordings({
            reporter: this.reporter,
            sensors: bufferRecording.sensors.map(({ sensorUUID }) => sensorUUID),
        }));
        const capabilities = feed && {
            feed,
            recorders: recorders,
            reporter: this.reporter,
            sensors: this.sensorStreamTiers().map(({ sensorUUID }) => sensorUUID),
            snapshot: {
                refusal: (reason) => this.snapshotGate(this.reporter.name, reason),
                fetch: async (request) => await this.fetchSnapshot(request),
                sizeRefused: (reason) => this.snapshotRefused('size-refused', reason),
            },
        };
        const management = new RecordingManagement(options, delegate, this.retrieveEventTriggerOptions(), services, this.operatingMode, capabilities);
        this.servedRecordings = feed;
        this.recordingManagement = this.ownership.adopt(management, recordingManagement => recordingManagement.destroy());
        return management;
    }
    /* One keeper for each video tier the library holds itself, made at each configuration of a camera with the capabilities block ahead of its recording
     * management, whether or not the camera records: each tier the camera records, whose recording reason its sensor's recorder drives, and each tier
     * marked keepRunning, whose keepRunning reason the controller drives. A recorded tier marked keepRunning takes one keeper, which raises one demand and
     * one set of problems. A recorded tier's keeper spans that tier's own settled prebuffer while its recording reason stands, nothing for a tier on
     * demand, whose settled prebuffer is 0, and a keeper of a tier the camera does not record is given a prebuffer of 0, which it never reads, since its
     * recording reason never stands. Each recorded sensor's keepers go into its recorder's lists here, every recorded tier's, the buffered tiers' and the
     * on-demand tiers', each the served tier's first where it stands in it and then in the sensor's order, a tier no viewer is offered among them, which
     * means no later call site works out a tier's supply again. The served tier's keeper alone tells its sensor's recorder of this configuration of a long
     * gap: a sensor's served tier alone decides its recording, and nothing another recorded tier's stream does ends one. Each keeper reaches its tier's
     * buffer through the sensor's tier table by a lookup, since the tables are built after the recording reconciler, reports through this configuration's
     * reporter, and goes on the ownership stack ahead of the recording management. A removal closes every keeper and releases its reasons before it
     * disposes of the stack, which is why the stack's order of the keepers and the management changes nothing.
     */
    createKeepers() {
        const { bufferRecording } = this;
        const reporter = this.reporter;
        const tierTable = (sensorUUID) => this.tierTables.get(sensorUUID);
        const keepers = new Map();
        const recorded = new Map();
        for (const { prebuffers, sensorUUID, served, tierIds } of bufferRecording?.sensors ?? []) {
            const lists = { buffered: [], every: [], onDemand: [] };
            const order = [
                served,
                ...tierIds.filter(id => id !== served),
            ];
            for (const tierId of order) {
                const prebuffer = prebuffers.get(tierId);
                const keeper = new TierKeeper({
                    gap: (tierId === served)
                        ? () => this.bufferRecorders.get(sensorUUID)?.lapsed()
                        : undefined,
                    prebuffer,
                    reporter,
                    sensorUUID,
                    tierId,
                    tierTable,
                });
                keepers.set(`${sensorUUID} ${tierId}`, keeper);
                lists.every.push(keeper);
                if (prebuffer > 0) {
                    lists.buffered.push(keeper);
                }
                else {
                    lists.onDemand.push(keeper);
                }
            }
            recorded.set(sensorUUID, lists);
        }
        const marked = this.sensorStreamTiers().flatMap(({ tiers }) => Array.from(tiers.values()).filter(tier => tier.keepRunning));
        const listed = marked.map(({ id: tierId, sensorUUID }) => {
            const key = `${sensorUUID} ${tierId}`;
            const made = keepers.get(key) ?? new TierKeeper({
                prebuffer: 0,
                reporter,
                sensorUUID,
                tierId,
                tierTable,
            });
            keepers.set(key, made);
            return made;
        });
        const every = Array.from(keepers.values());
        for (const made of every) {
            this.ownership.use(made);
        }
        this.keepers = { every, listed, recorded };
    }
    /* A camera with the camera capabilities block that records does so from its camera buffer, through one recorder for each sensor it records, made in
     * the sensors' order: its recording management takes the recorders, each the delegate of its own sensor's streams, whose decision on each open of that
     * sensor it asks before it answers the open, the first its public delegate, and no legacy options. Each recorder is this configuration's, handed its
     * sensor's keepers in the lists the keepers' factory made and the one consent every recorder of the configuration asks, which reports a wrong answer of
     * the plugin's shouldRecord once for the configuration, and goes on the ownership stack after the management: a removal drops them first, in no promised
     * order. Each reaches its served tier's buffer through its sensor's tier table, by a lookup, since the tables are built after the recording reconciler,
     * and reads the Motion Detected the configure's one listener was added to. Every problem goes through this configuration's reporter and every recording
     * event through the guarded dispatch.
     */
    createBufferRecordingManagement(recording, services) {
        const consent = recordingConsent(recording.shouldRecord, this.reporter);
        const recorders = new Map(recording.sensors.map(sensor => [
            sensor.sensorUUID,
            new BufferRecorder({
                ...sensor,
                consent,
                ended: end => dispatchEvent(this, CameraControllerEvents.RECORDING_ENDED, this.reporter, end),
                keepers: this.keepers.recorded.get(sensor.sensorUUID),
                motion: () => !!this.recordedMotion?.value,
                policy: this.operatingMode,
                reporter: this.reporter,
                started: start => dispatchEvent(this, CameraControllerEvents.RECORDING_STARTED, this.reporter, start),
                tierTable: sensorUUID => this.tierTables.get(sensorUUID),
            }),
        ]));
        const [first] = recorders.values();
        const management = this.createRecordingManagement(first, undefined, services, recorders);
        for (const [sensorUUID, recorder] of recorders) {
            this.bufferRecorders.set(sensorUUID, this.ownership.use(recorder));
        }
        return management;
    }
    /* The HKSV3 recording management takes the policy that gates its clips, the feed they upload from, each recorded sensor's tiers and the longest segment
     * its recording can cut, and this configuration's reporter, and the accessory's context once one is held. Each sensor's recorded tiers are the settled
     * answer's, each with its quality and its stated bit rates from the sensor's tier set, in bits per second where the tier states kbps, beside its served
     * tier, its stated sound and, where the block lists more than one video sensor, its UUID, which each clip of its recording names in its playlist because
     * the Home app on iOS 27.3 shows "No Recording" for such a camera's clip that names none. A camera of one sensor gives no UUID, and a hub's open for it
     * names none. That segment is the camera buffer's longest reach at the sensor's settled prebuffer, in whole seconds rounded up, since its recorder cuts
     * none longer, at a keyframe or as it stands: that prebuffer is its served tier's and the longest any of its recorded tiers keeps, every buffered tier
     * sharing the one length the camera states and a tier on demand keeping none.
     */
    createCMAFRecordingManagement(services) {
        const sets = this.sensorStreamTiers();
        const management = new CMAFRecordingManagement({
            feed: this.servedRecordings,
            policy: this.operatingMode,
            recorded: new Map(this.bufferRecording.sensors.map(({ prebuffer, sensorUUID, served, tierIds }) => {
                const { audioStreamTiers, tiers } = sets.find(set => set.sensorUUID === sensorUUID);
                return [
                    sensorUUID,
                    {
                        sensorUUID: (sets.length > 1)
                            ? sensorUUID
                            : undefined,
                        served,
                        sound: audioStreamTiers.tiers[0].targetAverageBitrate,
                        targetDuration: Math.ceil(longestReach(prebuffer) / 1000),
                        tiers: new Map(tierIds.map((tierId) => {
                            const { bitrate, peakBitrate, quality } = tiers.get(tierId);
                            return [
                                tierId,
                                { average: bitrate * 1000, peak: peakBitrate * 1000, quality },
                            ];
                        })),
                    },
                ];
            })),
            reporter: this.reporter,
        }, services);
        this.cmafRecordingManagement = this.ownership.adopt(management, cmafRecordingManagement => void cmafRecordingManagement.destroy());
        if (this.accessoryContext) {
            management.handleAccessoryContext(this.accessoryContext);
        }
        return management;
    }
    createGlobalOperatingMode(service) {
        return new GlobalOperatingMode(this.operatingMode, service);
    }
    bindCameraCapabilities(service) {
        this.operatingMode.bindCameraCapabilities(service);
    }
    createMultiTierStreamManagement(options, service) {
        const management = new MultiTierStreamManagement(options, this.operatingMode, service);
        this.multiTierStreamManagements.set(options.table.sensorUUID, this.ownership.adopt(management, multiTier => void multiTier.destroy()));
        this.tierTables.set(options.table.sensorUUID, options.table);
        return management;
    }
    // The WebRTC management's gate queries the policy it was built with, as the legacy stream's does. A removed controller's management never reads its
    // successor's. The engine's werift load starts here: a camera without the block never loads werift, and a first offer finds it loaded.
    createWebRTCStreamManagement(options, service) {
        const operatingMode = this.operatingMode;
        const sensorUUID = options.sensorUUID.toLowerCase();
        const key = WebRTCStreamManagement.serviceKey(options.sensorUUID);
        const management = new WebRTCStreamManagement(options, () => operatingMode.streamGate(key), service);
        this.webRTCStreamManagements.set(sensorUUID, this.ownership.adopt(management, webRTC => void webRTC.destroy()));
        this.webrtc?.engine.preload();
        /* A hub asks for a remote view over WebRTC once a video sensor's Camera Multi-Tier RTP Stream Management and Camera WebRTC Stream Management services
         * link each other, which is why each links the other here. A restore that adopts a standing link leaves it as it is. The WebRTC reconciler runs after the
         * multi-tier one at a construct and at a restore alike: the sensor's multi-tier management stands here, and a reconciler order that reached this
         * factory first throws at the lookup rather than dropping the link.
         */
        const multiTier = this.multiTierStreamManagements.get(sensorUUID).getService();
        const webRTC = management.getService();
        multiTier.addLinkedService(webRTC);
        webRTC.addLinkedService(multiTier);
        return management;
    }
    /* A video sensor's Camera Motion Zones service links the sensor's Camera Multi-Tier RTP Stream Management service one way, which ties the zones to the
     * sensor whose coordinates they use, and the multi-tier service's own links are left as they are. The zones reconciler runs after the multi-tier one at a
     * construct and at a restore alike: the sensor's multi-tier management stands here, and a reconciler order that reached this factory first throws at
     * the lookup rather than dropping the link.
     */
    createMotionZonesManagement(options, service) {
        const management = new MotionZonesManagement(options, service);
        this.motionZonesManagements.set(options.sensorUUID, this.ownership.adopt(management, zones => zones.destroy()));
        management.getService().addLinkedService(this.multiTierStreamManagements.get(options.sensorUUID).getService());
        return management;
    }
    // Each video sensor's tier set, as the options boundary built it in the registry's order, and none without the camera capabilities block.
    sensorStreamTiers() {
        return this.streaming?.tiers ?? [];
    }
    /* One set of multi-tier options per video sensor, each management reporting its Streaming Enabled changes and its live views' starts and ends as this
     * controller's events and reading the Speaker's mute as it stands. Each sensor's tier table is built here, the composition root, from the camera's
     * delegate and the very tier set the sensor's WebRTC service is handed. Every tier the table holds carries its encoding, each offered tier's the stream
     * tier object the sensor's services advertise, and with it each video tier's buffer, which the tier holds for the table's life. Each table takes the
     * Microphone's mute as it stands as it is made, and the mute's one setter sets every table from then on. Each table, its buffers and each management
     * report through this configuration's reporter.
     */
    multiTierStreamManagementOptions() {
        const { streaming } = this;
        if (!streaming) {
            return [];
        }
        const reporter = this.reporter;
        return this.sensorStreamTiers().map((tiers) => {
            const table = new TierTable(streaming.delegate, tiers, tier => new TierBuffer(tier), reporter);
            table.muteMicrophone(this.microphoneMuted);
            return {
                delegate: streaming.delegate,
                table,
                maxSessions: streaming.maxSessions,
                onLiveViewEnded: this.liveViewEnded,
                onLiveViewStarted: this.liveViewStarted,
                onStreamingEnabledChange: this.streamingEnabledChanged,
                reporter,
                speakerMuted: () => this.speakerMuted,
            };
        });
    }
    // One set of WebRTC options per video sensor, none without the camera capabilities block: the camera's engine, this configuration's reporter, the bound,
    // the sensor's lowercase UUID and the video and audio tiers of its tier set, each management reporting its Streaming Enabled changes and its live views'
    // starts and ends as this controller's events.
    webRTCStreamManagementOptions() {
        const { webrtc } = this;
        if (!webrtc) {
            return [];
        }
        const reporter = this.reporter;
        return this.sensorStreamTiers().map(({ audioStreamTiers, sensorUUID, videoStreamTiers }) => ({
            engine: webrtc.engine,
            reporter,
            maxSessions: webrtc.options.maxSessions,
            videoStreamTiers,
            audioStreamTiers,
            sensorUUID: sensorUUID.toLowerCase(),
            onLiveViewEnded: this.liveViewEnded,
            onLiveViewStarted: this.liveViewStarted,
            onStreamingEnabledChange: this.streamingEnabledChanged,
        }));
    }
    // One set of zones options per video sensor whose entry gives a motionZones function, in the registry's order, each with that function, the sensor's
    // dimensions as the registry kept them and this configuration's reporter, and none without the block.
    motionZonesManagementOptions() {
        const { motionZones, reporter, sensorRegistry } = this;
        if (!motionZones || !sensorRegistry) {
            return [];
        }
        return sensorRegistry.sensorUUIDs
            .filter(sensorUUID => motionZones.has(sensorUUID))
            .map(sensorUUID => ({
            motionZones: motionZones.get(sensorUUID),
            reporter: reporter,
            sensorUUID,
            sensorDimensions: sensorRegistry.sensorDimensions(sensorUUID),
        }));
    }
    /* The hook every stream management reports a change of its Streaming Enabled through, which makes each change this controller's event for a plugin and a
     * debug event for a tool. The debug event is written first: the channel tells each change before anything a listener does in answer to it. The event
     * goes through the guarded dispatch, and a listener's throw never reaches the write that carried the change.
     */
    streamingEnabledChanged = (change) => {
        const { reason, sensorUUID, value, where } = change;
        this.reporter?.debug(CONTROLLER_DEBUG, 'streaming-enabled-change', () => ({
            reason,
            sensorUUID,
            sentence: `Streaming Enabled for views ${(where === 'home')
                ? 'at home'
                : 'from away'} of the video sensor ${sensorUUID} reads ${String(value)}, its reason ${reason}.`,
            value,
            where,
        }));
        dispatchEvent(this, CameraControllerEvents.STREAMING_ENABLED_CHANGED, this.reporter, change);
    };
    // The hooks every stream management tells of a live view's start and its end through, which makes each this controller's event. Each goes through the guarded
    // dispatch, and a listener's throw never reaches the session's Start, its answer or its exit.
    liveViewStarted = (view) => {
        dispatchEvent(this, CameraControllerEvents.LIVE_VIEW_STARTED, this.reporter, view);
    };
    liveViewEnded = (view) => {
        dispatchEvent(this, CameraControllerEvents.LIVE_VIEW_ENDED, this.reporter, view);
    };
    /* The one construction of the policy, at the controller's creation and at its removal: each policy announces its field changes, recording turned on
     * or off among them, as this controller's event for a plugin, through the guarded dispatch, and as a debug event for a tool, the debug event written
     * first so the channel tells each change before anything a listener does in answer to it. Each policy reads whether the camera's accessory is
     * published, from the context the controller holds, and whether its source is away, from the fact the controller holds, each as it stands at each
     * query, the policy a removal makes among them. It goes on the ownership stack first, which is why a removal disposes it after every part that queries it.
     */
    createOperatingModePolicy() {
        return this.ownership.use(new OperatingModePolicy({
            fieldChanged: (change) => {
                const { field, reason, value } = change;
                this.reporter?.debug(CONTROLLER_DEBUG, 'operating-mode-change', () => ({
                    field,
                    reason,
                    sentence: `The camera's ${field} reads ${String(value)}, its reason ${reason}.`,
                    value,
                }));
                dispatchEvent(this, CameraControllerEvents.OPERATING_MODE_CHANGED, this.reporter, change);
            },
            published: () => this.accessoryContext?.published === true,
            sourceAway: () => this.sourceAway,
        }));
    }
    // The one construction of a configuration's reporter, at the controller's creation and at its removal, as the policy's, reading the camera's accessory
    // from the context the controller holds as it stands at each report.
    createReporter() {
        return new CameraReporter(() => this.accessoryContext);
    }
    /**
     * @private
     */
    handleControllerRemoved() {
        // Every pending call of the snapshot function is aborted before anything else: its plugin hears that no hub waits on the picture before any part of
        // the camera it might read ends, and each fetch settles as failed.
        for (const call of this.snapshotCalls) {
            call.abort();
        }
        // Every keeper is closed next, which raises no tier whatever the policy reads while the teardown below runs. The accessory's factory reset ran before
        // this call, the controller handed a context reading not published first, which is why that reset raised no tier, and a caller of this method alone
        // runs no reset: the close holds the same for it.
        for (const keeper of this.keepers.every) {
            keeper.close();
        }
        // The state-change delegate is taken off before the teardown, since a removal reports no change: a part that told the delegate as it is released would
        // queue a save of a controller that is leaving. An accessory that removes a controller has untracked it before its reset, and a caller of this method
        // alone meets the same silence. A controller configured again is handed its delegate afresh.
        this.setupStateChangeDelegate(undefined);
        // The stack releases every part in reverse order, the policy last, and a new stack and policy follow. A controller configured again starts over.
        this.ownership.dispose();
        // Every tier's demand then ends in this turn, after the parts told each view's end, which means each stream's cleanup comes before a camera configured
        // over the same services in this turn starts the tier, and before a removal returns.
        for (const table of this.tierTables.values()) {
            table.close();
        }
        this.ownership = new DisposableStack();
        this.operatingMode = this.createOperatingModePolicy();
        // The removed configuration's reporter keeps the context it reads at this point, before the clear below: the teardown its parts run after this call
        // names this accessory, and the next configuration reports through a reporter of its own.
        if (this.reporter) {
            this.reporter.retire();
            this.reporter = this.createReporter();
        }
        this.streamManagements.splice(0, this.streamManagements.length);
        this.multiTierStreamManagements.clear();
        this.tierTables.clear();
        this.webRTCStreamManagements.clear();
        this.motionZonesManagements.clear();
        this.cmafRecordingManagement = undefined;
        this.servedRecordings = undefined;
        this.bufferRecorders.clear();
        this.keepers = NO_KEEPERS;
        this.motionAttribution = undefined;
        this.recordedMotion = undefined;
        this.microphoneService = undefined;
        this.speakerService = undefined;
        this.recordingManagement = undefined;
        this.motionService = undefined;
        this.motionServiceExternallySupplied = false;
        this.occupancyService = undefined;
        this.occupancyServiceExternallySupplied = false;
        this.accessoryContext = undefined;
        this.restoreCompleted = false;
        this.removeAllListeners();
    }
    /**
     * @private
     */
    handleAccessoryContext(context) {
        const held = this.accessoryContext;
        // The accessory hands its context again at every later publish and its end, unpublish, link, unlink, configure and destroy, which is why one naming the
        // accessory, the username and the published state already held is no change.
        if (held !== undefined && held.accessoryUUID === context.accessoryUUID && held.username === context.username && held.published === context.published) {
            return;
        }
        const inService = this.operatingMode.inService();
        // The problems a restore held before this context are reported as it arrives, before anything it sets off reports: they keep the order raised.
        this.accessoryContext = context;
        this.reporter?.releaseProblems();
        this.cmafRecordingManagement?.handleAccessoryContext(context);
        this.serviceChanged(inService);
        /* A configure writes no Status Active to a service it adopts or the plugin supplies, and no zones to a zones service it adopts, since the accessory
         * hands its first context after the configure and the restore. The first context of each configuration writes each multi-tier service's Status Active
         * from the policy as it stands, every motion and occupancy sensor's from HomeKit Camera Active and each zones service's zones in force, and the
         * subscriptions and a later restore carry each later move. A switched-off camera configured after its accessory is published then moves nothing to on
         * and back.
         */
        if (held === undefined) {
            for (const management of this.multiTierStreamManagements.values()) {
                management.writeStatusActive();
            }
            for (const management of this.motionZonesManagements.values()) {
                management.project();
            }
            writeSensorStatusActive([this.motionService, this.occupancyService].filter(sensor => sensor !== undefined), this.operatingMode.homeKitCameraActive);
            this.warnOfUnreadResolutions(context);
        }
        // The accessory hands a context carrying a username only once its controller storage has restored this controller, which means the first one is where the
        // restore completed, whether it read a stored record or found none.
        if (context.username !== undefined && !this.restoreCompleted) {
            this.restoreCompleted = true;
            this.recordingManagement?.handleRestoreComplete();
            /* A camera that starts publishing no HKSV3 recording services, one without the capabilities block or one whose block's recording option is false,
             * clears its own entry of the recording provisioning record to its marks. The credentials and the Camera Key a run that recorded with the block left
             * go, and a later run that records with the block reads Needs Update, while the marks stay, which keeps any number from being used twice. It names
             * its own accessory, since a bridged camera's username is its bridge's, which every camera of the bridge shares. The clear follows the restore's mark
             * and report and is saved in the background, nothing waiting on it: a write that fails is the store's to warn of.
             */
            if (this.bufferRecording === undefined) {
                void RecordingProvisioning.clearProvisioning(context.username, context.accessoryUUID);
            }
        }
    }
    /* Warns once of each video list of a legacy camera, the streams' and the recording's, that holds sizes no Apple device reads, naming the camera by its
     * Accessory Information. Every stream sends the one list the streaming options give, which is why the first stream's tells of them all, and a camera
     * with the capabilities block sends neither list.
     */
    warnOfUnreadResolutions(context) {
        const name = context.accessoryInformation.getCharacteristic(Characteristic.Name).value;
        const lists = [
            ['streaming', this.streamManagements[0]?.unreadVideoResolutions ?? []],
            ['recording', this.recordingManagement?.unreadVideoResolutions ?? []],
        ];
        for (const [list, unread] of lists) {
            if (unread.length > 0) {
                const sizes = RESOLUTION_LIST.format(unread.map(([width, height, frameRate]) => `${width}x${height} at ${frameRate} fps`));
                console.warn(`[${name}] Apple's devices read only the first part of the camera's list of ${list} video resolutions, and no device reads ${sizes}.`);
            }
        }
    }
    /* A cause of whether the camera is in service has changed, the camera in service before it as given. The policy recomputes every derivation, which as
     * the camera leaves service releases the keepers, ends the recording, ends the clips where recording stops being allowed or the accessory is
     * unpublished, and ends every session, in that order, a source stated away leaving each clip to finish, and as it returns raises each tier the library
     * holds, of the recorded tiers each buffered tier alone, a tier on demand raised at a hub's next open. Where the camera left service, every
     * start still pending on any of its tables is then withdrawn with a debug event and no problem, since the plugin did nothing wrong: its signal aborts
     * and what it registered is released at once. The sessions' ends began in the recompute's turn, which is why a view from away whose join waits on such
     * a start reads no answer from it and asks for the tier no more. A user's switch-off ends the sessions through the same derivations and withdraws nothing.
     */
    serviceChanged(inService) {
        this.operatingMode.serviceChanged();
        if (!inService || this.operatingMode.inService()) {
            return;
        }
        for (const table of this.tierTables.values()) {
            table.withdraw(OUT_OF_SERVICE);
        }
    }
    /**
     * @private
     */
    handleFactoryReset() {
        // Each sensor's recorder, in the sensors' order, ends its open recording, a waiting one among them, as cancelled and releases every recorded keeper's
        // recording reason, buffered and on demand alike, and every keeper's keepRunning reason is released, all first: the sessions' reset below withdraws no
        // demand a keeper still waits on.
        for (const recorder of this.bufferRecorders.values()) {
            recorder.reset();
        }
        for (const keeper of this.keepers.every) {
            keeper.release('keepRunning');
        }
        for (const management of this.streamManagements) {
            management.handleFactoryReset();
        }
        for (const management of this.multiTierStreamManagements.values()) {
            management.handleFactoryReset();
        }
        for (const management of this.webRTCStreamManagements.values()) {
            management.handleFactoryReset();
        }
        for (const management of this.motionZonesManagements.values()) {
            management.handleFactoryReset();
        }
        // The HKSV3 recording management ends every clip by the reset's path, their events emptied with its queue, before the feed ends and drops every served
        // recording, the order the camera's lifecycle keeps.
        this.cmafRecordingManagement?.handleFactoryReset();
        this.servedRecordings?.clear();
        // The recording management resets the operating mode beside the recording state it owns, and a camera without it resets the policy directly.
        if (this.recordingManagement) {
            this.recordingManagement.handleFactoryReset();
        }
        else {
            this.operatingMode.reset();
        }
        /* The reset tells the policy's listeners only of a value it moved. The keepRunning reason is read again here, and a listed tier is held again while
         * the user's switch allows streaming and the camera is in service, its accessory published and its source not stated away, as at a configure. The
         * recorded tiers stay released, recording's default being off for a buffered tier and a tier on demand raised at a hub's open alone, and a keeper a
         * removal closed raises nothing.
         */
        this.keepRunning();
        // A camera with the block unmutes through each mute's one setter, and its services and its tier tables follow. A legacy camera assigns its fields
        // alone, writing no characteristic.
        if (this.legacy) {
            this.microphoneMuted = false;
            this.speakerMuted = false;
        }
        else {
            this.muteMicrophone(false);
            this.muteSpeaker(false);
        }
        this.microphoneVolume = 100;
        this.speakerVolume = 100;
        this.restoredMultiTierStreamManagements = undefined;
        this.restoredWebRTCStreamManagements = undefined;
        this.restoredMotionZonesManagements = undefined;
    }
    /**
     * @private
     */
    serialize() {
        const state = {
            streamManagements: this.streamManagements.map(management => management.serialize()),
            recordingManagement: this.recordingManagement?.serialize(),
            operatingMode: this.operatingMode.serialize(),
        };
        const multiTierStreamManagements = serializeSlices(this.multiTierStreamManagements, this.restoredMultiTierStreamManagements);
        const webRTCStreamManagements = serializeSlices(this.webRTCStreamManagements, this.restoredWebRTCStreamManagements);
        const motionZonesManagements = serializeSlices(this.motionZonesManagements, this.restoredMotionZonesManagements);
        if (multiTierStreamManagements) {
            state.multiTierStreamManagements = multiTierStreamManagements;
        }
        if (webRTCStreamManagements) {
            state.webRTCStreamManagements = webRTCStreamManagements;
        }
        if (motionZonesManagements) {
            state.motionZonesManagements = motionZonesManagements;
        }
        // A camera with the block stores its mutes, the Speaker's where it has one, and a legacy camera's state carries neither.
        if (!this.legacy) {
            state.microphoneMuted = this.microphoneMuted;
            if (this.speakerService) {
                state.speakerMuted = this.speakerMuted;
            }
        }
        return state;
    }
    /**
     * @private
     */
    deserialize(serialized) {
        // A restore before the camera's first context runs inside the accessory's configure, which hands that context later in the same call: each problem
        // the restore raises is held until it arrives and is reported named by it, or bare at the end of the step where it never does.
        if (this.accessoryContext === undefined) {
            this.reporter?.holdProblems();
        }
        for (const streamManagementState of serialized.streamManagements) {
            const streamManagement = this.streamManagements[streamManagementState.id];
            if (streamManagement) {
                streamManagement.deserialize(streamManagementState);
            }
        }
        this.restoredMultiTierStreamManagements = deserializeSlices(this.multiTierStreamManagements, serialized.multiTierStreamManagements);
        this.restoredWebRTCStreamManagements = deserializeSlices(this.webRTCStreamManagements, serialized.webRTCStreamManagements);
        this.restoredMotionZonesManagements = deserializeSlices(this.motionZonesManagements, serialized.motionZonesManagements);
        if (serialized.recordingManagement && this.recordingManagement) {
            this.recordingManagement.deserialize(serialized.recordingManagement, serialized.operatingMode);
        }
        else {
            /* A camera that recorded saved either its recording state or, when it gave no legacy recording options, only the operating mode slice, whose
             * recording Active every camera with the recording services writes. A camera without those services keeps carrying a slice that holds the
             * capabilities block's fields, and each later restore forces the streams on again, which leaves them as they already are.
             */
            if (!this.recordingManagement && (serialized.recordingManagement || serialized.operatingMode?.recordingActive !== undefined)) {
                // Active characteristic cannot be controlled if removing HSV, ensure they are all active!
                for (const streamManagement of this.streamManagements) {
                    guardedUpdate(streamManagement.service.getCharacteristic(Characteristic.Active), true);
                }
                this.stateChangeDelegate?.();
            }
            // The policy writes only a field a characteristic projects: on a camera with neither the recording services nor the global service every gate
            // keeps its default, and the policy carries a slice that holds a field none of the camera's services projects.
            if (serialized.operatingMode) {
                this.operatingMode.restore(serialized.operatingMode);
            }
        }
        // A camera with the block restores each mute it stored through that mute's one setter: the stored value wins over the Mute the accessory cache
        // restored, and a value that is no boolean restores nothing.
        if (!this.legacy) {
            if (typeof serialized.microphoneMuted === 'boolean') {
                this.muteMicrophone(serialized.microphoneMuted);
            }
            if (typeof serialized.speakerMuted === 'boolean') {
                this.muteSpeaker(serialized.speakerMuted);
            }
        }
    }
    /**
     * @private
     */
    setupStateChangeDelegate(delegate) {
        this.stateChangeDelegate = delegate;
        for (const streamManagement of this.streamManagements) {
            streamManagement.setupStateChangeDelegate(delegate);
        }
        for (const management of this.multiTierStreamManagements.values()) {
            management.setupStateChangeDelegate(delegate);
        }
        for (const management of this.webRTCStreamManagements.values()) {
            management.setupStateChangeDelegate(delegate);
        }
        for (const management of this.motionZonesManagements.values()) {
            management.setupStateChangeDelegate(delegate);
        }
        this.recordingManagement?.setupStateChangeDelegate(delegate);
        this.operatingMode.setupStateChangeDelegate(delegate);
    }
    /**
     * @private
     */
    handleSnapshotRequest(height, width, accessoryName, reason, signal) {
        // A camera with the capabilities block passes its snapshot gate, handed the request's reason, its refusal answered with the status of its cause, and
        // then refuses a size no picture has, before its snapshot function is called, and every other camera meets the legacy gate alone.
        const cause = this.snapshot && this.snapshotGate(accessoryName, reason);
        if (cause !== undefined) {
            return Promise.reject(SNAPSHOT_STATUSES[cause]);
        }
        const refusal = this.snapshot
            ? this.pictureSizeGate(height, width, accessoryName, reason)
            : this.legacySnapshotGate(accessoryName, reason);
        if (refusal !== undefined) {
            return Promise.reject(refusal);
        }
        return this.fetchSnapshot({
            accessoryName,
            height,
            reason,
            signal,
            width,
        });
    }
    /* The one gate a snapshot over the data stream passes on a camera with the capabilities block, and the first gate a resource request's snapshot passes
     * there. It answers the cause of its refusal, which each path maps to a status of its own: not allowed while streaming is not allowed and then while the
     * user switched off the kind the request's reason names, the user's switches read first, and then out of service while the camera is out of service.
     * Each refusal is told as the `snapshot-refused` event before the gate answers it. The snapshot function is never called for a camera out of service.
     */
    snapshotGate(accessoryName, reason) {
        if (!this.operatingMode.streamingAllowed()) {
            this.reporter.debug(CONTROLLER_DEBUG, 'snapshot-not-allowed', () => ({
                accessoryName,
                sentence: `[${accessoryName}] Rejecting snapshot as streaming is not allowed.`,
            }));
            this.snapshotRefused('not-allowed', reason);
            return 'not allowed';
        }
        const switchedOff = this.snapshotKindOff(reason);
        if (switchedOff !== undefined) {
            this.reporter.debug(CONTROLLER_DEBUG, 'snapshot-switched-off', () => ({
                accessoryName,
                sentence: `[${accessoryName}] Rejecting snapshot as ${switchedOff} snapshots are switched off.`,
                switchedOff,
            }));
            this.snapshotRefused('switched-off', reason);
            return 'not allowed';
        }
        if (!this.operatingMode.inService()) {
            this.reporter.debug(CONTROLLER_DEBUG, 'snapshot-out-of-service', () => ({
                accessoryName,
                sentence: `[${accessoryName}] Rejecting snapshot as the camera is out of service.`,
            }));
            this.snapshotRefused('out-of-service', reason);
            return 'out of service';
        }
        return undefined;
    }
    // Tells the snapshot-refused event of a snapshot a gate refused before the snapshot function was called, with the request's reason where it names one.
    snapshotRefused(cause, reason) {
        const named = (reason === undefined)
            ? {}
            : { reason };
        dispatchEvent(this, CameraControllerEvents.SNAPSHOT_REFUSED, this.reporter, { cause, ...named });
    }
    /* The kind of snapshot the user switched off that a request's reason asks for, the one reading of the switches the camera's snapshot gate and the legacy
     * gate share: an event snapshot while Event Snapshots Active is off, a periodic one while Periodic Snapshots Active is off, and one naming no reason
     * while either is off. A reason that names neither kind reads as none, as the data stream reads its request's reason. A request answers alike over a
     * resource request and the data stream.
     */
    snapshotKindOff(reason) {
        if (!this.operatingMode.eventSnapshotsActive && (reason !== ResourceRequestReason.PERIODIC)) {
            return 'event';
        }
        if (!this.operatingMode.periodicSnapshotsActive && (reason !== ResourceRequestReason.EVENT)) {
            return 'periodic';
        }
        return undefined;
    }
    // The size a resource request's snapshot names on a camera with the capabilities block, checked as the data stream's open checks it, a refusal told as
    // the `snapshot-refused` event with the request's reason. The snapshot function is handed only a size a picture can have.
    pictureSizeGate(height, width, accessoryName, reason) {
        if (!isPictureSize(width, height)) {
            this.reporter.debug(CONTROLLER_DEBUG, 'snapshot-size-refused', () => ({
                accessoryName,
                sentence: `[${accessoryName}] Rejecting snapshot as it names no valid picture size.`,
            }));
            this.snapshotRefused('size-refused', reason);
            return HAPStatus.INVALID_VALUE_IN_REQUEST;
        }
        return undefined;
    }
    // The legacy gate: at least one legacy stream Active, then on a recording camera HomeKit Camera Active and the snapshot switches by the request's reason.
    legacySnapshotGate(accessoryName, reason) {
        // first step is to verify that the reason is applicable to our current policy
        // disabled if every stream is switched off. Without any stream (e.g. after the controller was removed) nothing is
        // switched off, and a reduce() without a start value would throw.
        const streamingDisabled = this.streamManagements.length > 0
            && this.streamManagements.every((_management, index) => !this.operatingMode.streamActive(index));
        if (streamingDisabled) {
            debug('[%s] Rejecting snapshot as streaming is disabled.', accessoryName);
            return HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE;
        }
        if (this.recordingManagement) {
            if (!this.operatingMode.homeKitCameraActive) {
                debug('[%s] Rejecting snapshot as HomeKit camera is disabled.', accessoryName);
                return HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE;
            }
            const switchedOff = this.snapshotKindOff(reason);
            if (switchedOff !== undefined) {
                debug('[%s] Rejecting snapshot as %s snapshots are disabled.', accessoryName, switchedOff);
                return HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE;
            }
        }
        return undefined;
    }
    // The fetch of one picture, which every gate has let through: from the block's snapshot function on a camera with the camera capabilities block, and
    // from the streaming delegate's handler on any other camera.
    fetchSnapshot(fetch) {
        return this.snapshot
            ? this.fetchFromFunction(this.snapshot, fetch)
            : this.fetchFromHandler(this.legacy.delegate, fetch);
    }
    /* Arms the bound of one snapshot's fetch and answers its release, which reports whether the bound still ran: the first of the fetch's answer, its
     * failure and the bound's expiry settles it. One bound, its warnings and its expiry, serves the block's snapshot function and a legacy handler alike,
     * because a hub waits on the picture the same way whichever form the plugin answers it through, and its warnings name the form it waits on. A
     * plugin's author reads the function or the handler it wrote. Each warning goes through the writer its caller hands, a `plugin-failure` problem of the
     * camera's for the function and a console warning opened by the camera's name for a handler, and it names the camera as that form's other lines do.
     */
    snapshotBound(warn, form, expire) {
        let timeout = setTimeout(() => {
            warn(`The image snapshot ${form} for the given accessory is slow to respond! See https://homebridge.io/w/JtMGR for more info.`);
            timeout = setTimeout(() => {
                timeout = undefined;
                warn(`The image snapshot ${form} for the given accessory didn't respond at all! See https://homebridge.io/w/JtMGR for more info.`);
                expire();
            }, 17000);
            timeout.unref();
        }, 8000);
        timeout.unref();
        return () => {
            if (timeout === undefined) {
                return false;
            }
            clearTimeout(timeout);
            timeout = undefined;
            return true;
        };
    }
    /* The fetch of one picture from the block's snapshot function, for the video sensor the fetch names or the camera's first where it names none, handed
     * the newest keyframe the library holds of that sensor and a signal of the call's own, which the bound's expiry, the asker's signal, through one
     * registration and before the function is called where it has aborted already, and the controller's removal abort, and nothing else does. The call's
     * settlement, its answer or its error, is awaited through settleWithin over that signal: the fetch settles at the first of the answer, the error and the
     * abort, and an outcome of `undefined` is the abort alone.
     * A rejection is a `plugin-failure` problem of the camera's unless the call's signal was aborted first.
     * Every settle releases the bound, the registration on the asker's signal and the call's place among the pending calls, which means nothing aborts the
     * function's signal once the fetch has settled.
     */
    async fetchFromFunction(snapshot, { height, reason, sensorUUID = this.sensorRegistry.sensorUUIDs[0], signal, width }) {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            const reporter = this.reporter;
            const request = {
                height,
                keyframe: this.latestKeyframe(sensorUUID),
                reason,
                sensorUUID,
                width,
            };
            const call = new AbortController();
            let expired = false;
            const warn = (sentence) => reporter.problem({
                kind: 'plugin-failure',
                level: 'warning',
                sensorUUID,
                sentence,
            });
            const release = this.snapshotBound(warn, 'function', () => {
                expired = true;
                call.abort();
            });
            const asker = __addDisposableResource(env_1, (signal === undefined)
                ? undefined
                : onAbort(signal, () => call.abort()), false);
            this.snapshotCalls.add(call);
            try {
                const pending = (async () => snapshot(request, call.signal))();
                reporter.rejection('plugin-failure', pending, 'The snapshot function failed', call.signal, { sensorUUID });
                const outcome = await settleWithin(pending.then(answer => ({ answer }), (error) => ({ error })), call.signal);
                if (outcome === undefined) {
                    return await Promise.reject(expired
                        ? HAPStatus.OPERATION_TIMED_OUT
                        : HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                }
                if ('error' in outcome.value) {
                    return await Promise.reject(outcome.value.error instanceof HapStatusError
                        ? outcome.value.error.hapStatus
                        : HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                }
                const { answer } = outcome.value;
                if (!Buffer.isBuffer(answer) || (answer.length === 0)) {
                    reporter.problem({
                        kind: 'plugin-failure',
                        level: 'error',
                        sensorUUID,
                        sentence: 'The snapshot function answered no picture, and the snapshot failed.',
                    });
                    return await Promise.reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                }
                return answer;
            }
            finally {
                release();
                this.snapshotCalls.delete(call);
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
    // The fetch of one picture from a legacy camera's streaming delegate under the snapshot's bound, its handler handed the request's size and reason alone.
    fetchFromHandler(delegate, { accessoryName, height, reason, width }) {
        return new Promise((resolve, reject) => {
            const release = this.snapshotBound(sentence => console.warn(`[${accessoryName}] ${sentence}`), 'handler', () => reject(HAPStatus.OPERATION_TIMED_OUT));
            const failure = `[${accessoryName}] Unhandled error thrown inside snapshot request handler`;
            // A failure while the request still waits fails the snapshot at once, warned of under the failure sentence with the status a HapStatusError names.
            const fail = (error) => {
                console.warn(`${failure}: ${error?.stack ?? String(error)}`);
                reject(error instanceof HapStatusError
                    ? error.hapStatus
                    : HAPStatus.SERVICE_COMMUNICATION_FAILURE);
            };
            /* A throw from the handler and the rejection of the promise an async handler returns are each answered while the request still waits, the snapshot
             * failing at once rather than at its bound. A rejection that comes once the callback has answered, or once the bound has failed the snapshot, is
             * logged under the same sentence, and the answer stands.
             */
            try {
                const answer = delegate.handleSnapshotRequest({
                    height,
                    width,
                    reason,
                }, (error, buffer) => {
                    if (!release()) {
                        return;
                    }
                    if (error) {
                        if (typeof error === 'number') {
                            reject(error);
                        }
                        else {
                            debug('[%s] Error getting snapshot: %s', accessoryName, error.stack);
                            reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                        }
                        return;
                    }
                    if (!buffer || buffer.length === 0) {
                        console.warn(`[${accessoryName}] Snapshot request handler provided empty image buffer!`);
                        reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                    }
                    else {
                        resolve(buffer);
                    }
                });
                if (isThenable(answer)) {
                    answer.then(undefined, (error) => {
                        if (release()) {
                            fail(error);
                        }
                        else {
                            logDelegateFailure(failure, error);
                        }
                    });
                }
            }
            catch (error) {
                if (release()) {
                    fail(error);
                }
            }
        });
    }
}
//# sourceMappingURL=CameraController.js.map