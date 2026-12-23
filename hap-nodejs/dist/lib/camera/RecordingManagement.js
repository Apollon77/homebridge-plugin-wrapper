import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import createDebug from 'debug';
import { Access, Characteristic } from '../Characteristic.js';
import { DataStreamManagement } from '../datastream/DataStreamManagement.js';
import { DataStreamConnectionEvent, HDSConnectionError, HDSConnectionErrorType, HDSProtocolError, HDSProtocolSpecificErrorReason, HDSStatus, Protocols, Topics, } from '../datastream/DataStreamServer.js';
import { HAPStatus } from '../HAPServer.js';
import { Service } from '../Service.js';
import { DisposableStack } from '../util/disposableStack.js';
import { errorMessage, errorStack } from '../util/errors.js';
import { HapStatusError } from '../util/hapStatusError.js';
import { callDelegate, logDelegateFailure, logDelegateRejection } from '../util/promise-utils.js';
import * as tlv from '../util/tlv.js';
import { UnreadableWriteError } from '../util/unreadableWriteError.js';
import * as uuid from '../util/uuid.js';
import { debugChannel } from './diagnostics/debugChannels.js';
import { AudioBitrate } from './index.js';
import { OperatingModePolicy, writeSensorStatusActive } from './OperatingModePolicy.js';
import { ProducerReferenceTimeWriter } from './recording/ProducerReferenceTimeWriter.js';
import { isPictureSize, ResourceRequestReason } from './StreamingOptions.js';
import { encodeVideoCodecConfiguration, VideoAttributesTypes, VideoCodecConfigurationTypes } from './videoCodecConfiguration.js';
const debug = createDebug('HAP-NodeJS:Camera:RecordingManagement');
const hksvDebug = createDebug('HAP-NodeJS:HKSV');
// The channel of a camera's debug events under the management's debug name, which a camera with the capabilities block publishes its snapshots' events on.
const RECORDING_MANAGEMENT_DEBUG = debugChannel('HAP-NodeJS:Camera:RecordingManagement');
// A data event carries at most 256 KiB of a packet, inside the 1 KiB to 900 KiB a hub takes.
const MAX_CHUNK = 0x40000;
// A stream waits this long for its hub before it closes itself as cancelled: for the hub's ack or close once it has sent all it has, and for a full
// connection to take more while a recording sends.
const CLOSE_WAIT = 12000;
// The reason a snapshot open is refused with over the data stream for each cause the camera's snapshot gate answers.
const SNAPSHOT_OPEN_REFUSALS = {
    'not allowed': HDSProtocolSpecificErrorReason.NOT_ALLOWED,
    'out of service': HDSProtocolSpecificErrorReason.BUSY,
};
/**
 * Describes the Event trigger.
 *
 * @group Camera
 */
export var EventTriggerOption;
(function (EventTriggerOption) {
    /**
     * The Motion trigger. If enabled motion should trigger the start of a recording.
     */
    EventTriggerOption[EventTriggerOption["MOTION"] = 1] = "MOTION";
    /**
     * The Doorbell trigger. If enabled a doorbell button press should trigger the start of a recording.
     *
     * Note: While the doorbell is defined by the HomeKit specification and HAP-NodeJS supports (and the
     * {@link RecordingManagement} advertises support for it), HomeKit HomeHubs will (as of now, iOS 15-16)
     * never enable Doorbell triggers. Seemingly this is currently unsupported by Apple.
     * See https://github.com/homebridge/HAP-NodeJS/issues/976#issuecomment-1280301989.
     */
    EventTriggerOption[EventTriggerOption["DOORBELL"] = 2] = "DOORBELL";
})(EventTriggerOption || (EventTriggerOption = {}));
/**
 * @group Camera
 */
export var MediaContainerType;
(function (MediaContainerType) {
    MediaContainerType[MediaContainerType["FRAGMENTED_MP4"] = 0] = "FRAGMENTED_MP4";
})(MediaContainerType || (MediaContainerType = {}));
var VideoCodecParametersTypes;
(function (VideoCodecParametersTypes) {
    VideoCodecParametersTypes[VideoCodecParametersTypes["PROFILE_ID"] = 1] = "PROFILE_ID";
    VideoCodecParametersTypes[VideoCodecParametersTypes["LEVEL"] = 2] = "LEVEL";
    VideoCodecParametersTypes[VideoCodecParametersTypes["BITRATE"] = 3] = "BITRATE";
    VideoCodecParametersTypes[VideoCodecParametersTypes["IFRAME_INTERVAL"] = 4] = "IFRAME_INTERVAL";
})(VideoCodecParametersTypes || (VideoCodecParametersTypes = {}));
var SelectedCameraRecordingConfigurationTypes;
(function (SelectedCameraRecordingConfigurationTypes) {
    SelectedCameraRecordingConfigurationTypes[SelectedCameraRecordingConfigurationTypes["SELECTED_RECORDING_CONFIGURATION"] = 1] = "SELECTED_RECORDING_CONFIGURATION";
    SelectedCameraRecordingConfigurationTypes[SelectedCameraRecordingConfigurationTypes["SELECTED_VIDEO_CONFIGURATION"] = 2] = "SELECTED_VIDEO_CONFIGURATION";
    SelectedCameraRecordingConfigurationTypes[SelectedCameraRecordingConfigurationTypes["SELECTED_AUDIO_CONFIGURATION"] = 3] = "SELECTED_AUDIO_CONFIGURATION";
})(SelectedCameraRecordingConfigurationTypes || (SelectedCameraRecordingConfigurationTypes = {}));
/**
 * @group Camera
 */
export var AudioRecordingCodecType;
(function (AudioRecordingCodecType) {
    AudioRecordingCodecType[AudioRecordingCodecType["AAC_LC"] = 0] = "AAC_LC";
    AudioRecordingCodecType[AudioRecordingCodecType["AAC_ELD"] = 1] = "AAC_ELD";
})(AudioRecordingCodecType || (AudioRecordingCodecType = {}));
/**
 * @group Camera
 */
export var AudioRecordingSamplerate;
(function (AudioRecordingSamplerate) {
    AudioRecordingSamplerate[AudioRecordingSamplerate["KHZ_8"] = 0] = "KHZ_8";
    AudioRecordingSamplerate[AudioRecordingSamplerate["KHZ_16"] = 1] = "KHZ_16";
    AudioRecordingSamplerate[AudioRecordingSamplerate["KHZ_24"] = 2] = "KHZ_24";
    AudioRecordingSamplerate[AudioRecordingSamplerate["KHZ_32"] = 3] = "KHZ_32";
    AudioRecordingSamplerate[AudioRecordingSamplerate["KHZ_44_1"] = 4] = "KHZ_44_1";
    AudioRecordingSamplerate[AudioRecordingSamplerate["KHZ_48"] = 5] = "KHZ_48";
})(AudioRecordingSamplerate || (AudioRecordingSamplerate = {}));
var SupportedVideoRecordingConfigurationTypes;
(function (SupportedVideoRecordingConfigurationTypes) {
    SupportedVideoRecordingConfigurationTypes[SupportedVideoRecordingConfigurationTypes["VIDEO_CODEC_CONFIGURATION"] = 1] = "VIDEO_CODEC_CONFIGURATION";
})(SupportedVideoRecordingConfigurationTypes || (SupportedVideoRecordingConfigurationTypes = {}));
var SupportedCameraRecordingConfigurationTypes;
(function (SupportedCameraRecordingConfigurationTypes) {
    SupportedCameraRecordingConfigurationTypes[SupportedCameraRecordingConfigurationTypes["PREBUFFER_LENGTH"] = 1] = "PREBUFFER_LENGTH";
    SupportedCameraRecordingConfigurationTypes[SupportedCameraRecordingConfigurationTypes["EVENT_TRIGGER_OPTIONS"] = 2] = "EVENT_TRIGGER_OPTIONS";
    SupportedCameraRecordingConfigurationTypes[SupportedCameraRecordingConfigurationTypes["MEDIA_CONTAINER_CONFIGURATIONS"] = 3] = "MEDIA_CONTAINER_CONFIGURATIONS";
})(SupportedCameraRecordingConfigurationTypes || (SupportedCameraRecordingConfigurationTypes = {}));
var MediaContainerConfigurationTypes;
(function (MediaContainerConfigurationTypes) {
    MediaContainerConfigurationTypes[MediaContainerConfigurationTypes["MEDIA_CONTAINER_TYPE"] = 1] = "MEDIA_CONTAINER_TYPE";
    MediaContainerConfigurationTypes[MediaContainerConfigurationTypes["MEDIA_CONTAINER_PARAMETERS"] = 2] = "MEDIA_CONTAINER_PARAMETERS";
})(MediaContainerConfigurationTypes || (MediaContainerConfigurationTypes = {}));
var MediaContainerParameterTypes;
(function (MediaContainerParameterTypes) {
    MediaContainerParameterTypes[MediaContainerParameterTypes["FRAGMENT_LENGTH"] = 1] = "FRAGMENT_LENGTH";
})(MediaContainerParameterTypes || (MediaContainerParameterTypes = {}));
var AudioCodecParametersTypes;
(function (AudioCodecParametersTypes) {
    AudioCodecParametersTypes[AudioCodecParametersTypes["CHANNEL"] = 1] = "CHANNEL";
    AudioCodecParametersTypes[AudioCodecParametersTypes["BIT_RATE"] = 2] = "BIT_RATE";
    AudioCodecParametersTypes[AudioCodecParametersTypes["SAMPLE_RATE"] = 3] = "SAMPLE_RATE";
    AudioCodecParametersTypes[AudioCodecParametersTypes["MAX_AUDIO_BITRATE"] = 4] = "MAX_AUDIO_BITRATE";
})(AudioCodecParametersTypes || (AudioCodecParametersTypes = {}));
var AudioCodecConfigurationTypes;
(function (AudioCodecConfigurationTypes) {
    AudioCodecConfigurationTypes[AudioCodecConfigurationTypes["CODEC_TYPE"] = 1] = "CODEC_TYPE";
    AudioCodecConfigurationTypes[AudioCodecConfigurationTypes["CODEC_PARAMETERS"] = 2] = "CODEC_PARAMETERS";
})(AudioCodecConfigurationTypes || (AudioCodecConfigurationTypes = {}));
var SupportedAudioRecordingConfigurationTypes;
(function (SupportedAudioRecordingConfigurationTypes) {
    SupportedAudioRecordingConfigurationTypes[SupportedAudioRecordingConfigurationTypes["AUDIO_CODEC_CONFIGURATION"] = 1] = "AUDIO_CODEC_CONFIGURATION";
})(SupportedAudioRecordingConfigurationTypes || (SupportedAudioRecordingConfigurationTypes = {}));
/**
 * @group Camera
 */
export var PacketDataType;
(function (PacketDataType) {
    /**
     * mp4 moov box
     */
    PacketDataType["MEDIA_INITIALIZATION"] = "mediaInitialization";
    /**
     * mp4 moof + mdat boxes
     */
    PacketDataType["MEDIA_FRAGMENT"] = "mediaFragment";
})(PacketDataType || (PacketDataType = {}));
/**
 * The video sensor an open's metadata names, read once by one rule: its `sensorUUID` of 16 bytes, as its UUID in lowercase, and undefined where the
 * metadata holds none or anything but 16 bytes.
 * @param metadata - The open's metadata, as the hub sent it.
 * @returns The sensor's UUID in lowercase, or undefined.
 */
function namedSensor(metadata) {
    const named = (typeof metadata === 'object')
        ? metadata?.sensorUUID
        : undefined;
    return (Buffer.isBuffer(named) && (named.length === 16))
        ? uuid.unparse(named)
        : undefined;
}
/**
 * @group Camera
 */
export class RecordingManagement {
    /**
     * The legacy recording options the plugin gave, absent on a camera with the camera capabilities block, which records from its camera buffer.
     */
    options;
    /**
     * The recording delegate the plugin gave a camera without the camera capabilities block, which each recording stream calls. On a camera with the block it
     * is the first recorded sensor's recorder, which hears the recording state and which no stream calls: each stream calls its own sensor's recorder.
     */
    delegate;
    stateChangeDelegate;
    // The supported recording configurations the options describe. A management without options has none, which means it also has no selection for a hub to write,
    // no configuration hash in its stored state and no open handler check that a configuration is selected.
    supportedConfiguration;
    /**
     * Each size of the recording's video list no Apple device reads, in the list's order, which a management without options holds none of.
     * @private
     */
    unreadVideoResolutions;
    /**
     * 32 bit mask of enabled {@link EventTriggerOption}s.
     */
    eventTriggerOptions;
    recordingManagementService;
    operatingModeService;
    dataStreamManagement;
    /**
     * The operating-mode policy this management binds its characteristics to and forwards its state-change delegate to.
     */
    operatingMode;
    // Each live recording stream by the sensor it records, in lowercase, and a camera without the capabilities block's under no sensor: such a camera runs
    // one recording at a time, and a camera with the block one at a time for each sensor it records.
    recordingStreams = new Map();
    selectedConfiguration;
    /**
     * Array of sensor services (e.g. {@link Service.MotionSensor} or {@link Service.OccupancySensor}).
     * Any service in this array owns a {@link Characteristic.StatusActive} characteristic.
     * The value of the {@link Characteristic.HomeKitCameraActive} is mirrored towards the {@link Characteristic.StatusActive} characteristic.
     * The array is initialized by the caller shortly after calling the constructor.
     */
    sensorServices = [];
    /**
     * The recording state last reported to the delegate. A write that leaves it unchanged reports nothing.
     */
    reportedRecordingActive = false;
    // Whether each recording stream writes a producer reference time box before every fragment. It is on exactly for a camera with the capabilities block,
    // and every other camera's recording goes out as its delegate yields it.
    producerReferenceTime;
    // The recordings a camera with the capabilities block serves. Each recording stream begins one of its own sensor, which carries the offset its writer
    // stamps by, and adds to it what that writer read.
    feed;
    // The recorder of each sensor a camera with the capabilities block records, in the sensors' order, and every sensor it lists.
    recorders;
    sensors;
    // Where every guarded call of the delegate reports its failure, its stream's close among them: the camera's reporter on a camera with the capabilities
    // block, whose delegate is the library's own recorder, and the console otherwise.
    report;
    // The snapshots a camera with the capabilities block answers over the data stream, the camera's reporter, which the capabilities carry beside them and
    // which every snapshot's debug event goes through, and each open snapshot stream.
    snapshot;
    reporter;
    snapshotStreams = new Set();
    // What destroy releases: the live recording and every open snapshot stream, then the data stream management, then the open request handler. The
    // characteristic handlers die with their service or are replaced by the next management over it, and the policy releases its subscriptions when it is
    // disposed itself.
    stack = new DisposableStack();
    // The dataSend route of each data stream connection that has passed an open's checks, which leaves the table when its connection closes.
    routes = new Map();
    /**
     * The camera controller alone constructs the management, which is why the constructor is left out of the documentation, along with the policy and the
     * capabilities it takes.
     * @hidden
     */
    constructor(options, delegate, eventTriggerOptions, services, operatingMode = new OperatingModePolicy(), capabilities) {
        this.options = options;
        this.delegate = delegate;
        this.operatingMode = operatingMode;
        this.producerReferenceTime = capabilities !== undefined;
        this.feed = capabilities?.feed;
        this.recorders = capabilities?.recorders;
        this.sensors = capabilities?.sensors ?? [];
        this.report = capabilities?.reporter.sink('library-failure') ?? logDelegateFailure;
        this.snapshot = capabilities?.snapshot;
        this.reporter = capabilities?.reporter;
        const recordingServices = services || this.constructService();
        this.recordingManagementService = recordingServices.recordingManagement;
        this.operatingModeService = recordingServices.operatingMode;
        this.dataStreamManagement = recordingServices.dataStreamManagement;
        this.eventTriggerOptions = 0;
        for (const option of eventTriggerOptions) {
            this.eventTriggerOptions |= option; // OR
        }
        if (options) {
            const camera = this._supportedCameraRecordingConfiguration(options);
            const video = this._supportedVideoRecordingConfiguration(options.video);
            const audio = this._supportedAudioStreamConfiguration(options.audio);
            this.supportedConfiguration = { audio, camera, video: video.value };
            this.unreadVideoResolutions = video.unread;
        }
        else {
            this.unreadVideoResolutions = [];
        }
        this.setupServiceHandlers();
        this.stack.adopt(this.dataStreamManagement, dataStreamManagement => dataStreamManagement.destroy());
        // Each live recording and then every open snapshot stream close as cancelled while the data stream server still runs, so the hub reads each close
        // before its connection ends, and a picture still being fetched is discarded with nothing sent.
        this.stack.defer(() => {
            for (const stream of Array.from(this.recordingStreams.values())) {
                stream.close(HDSProtocolSpecificErrorReason.CANCELLED);
            }
            for (const stream of this.snapshotStreams) {
                stream.close(HDSProtocolSpecificErrorReason.CANCELLED);
            }
        });
        hksvDebug('RecordingManagement created (eventTriggers=0x%s)', this.eventTriggerOptions.toString(16));
    }
    /**
     * Reconciles the recording services of a restored service map. They form one set: the management is built over the saved services only when all of them
     * are saved, and otherwise over a new set written under every key. A camera that does not record deletes each saved recording service.
     * @param serviceMap - The camera's service map, changed in place.
     * @param create - Builds the management over the given services, or over new ones when it is given none, and is absent for a camera that does not record.
     * @returns Whether the map changed.
     * @private
     */
    static reconcile(serviceMap, create) {
        if (!create) {
            let modified = false;
            for (const key of ['cameraEventRecordingManagement', 'cameraOperatingMode', 'dataStreamTransportManagement']) {
                if (serviceMap[key]) {
                    delete serviceMap[key];
                    modified = true;
                }
            }
            return modified;
        }
        const { cameraEventRecordingManagement, cameraOperatingMode, dataStreamTransportManagement } = serviceMap;
        if (cameraEventRecordingManagement && cameraOperatingMode && dataStreamTransportManagement) {
            create({
                recordingManagement: cameraEventRecordingManagement,
                operatingMode: cameraOperatingMode,
                dataStreamManagement: new DataStreamManagement(dataStreamTransportManagement),
            });
            return false;
        }
        const management = create();
        serviceMap.cameraEventRecordingManagement = management.recordingManagementService;
        serviceMap.cameraOperatingMode = management.operatingModeService;
        serviceMap.dataStreamTransportManagement = management.dataStreamManagement.getService();
        return true;
    }
    constructService() {
        const recordingManagement = new Service.CameraRecordingManagement('', '');
        recordingManagement.setCharacteristic(Characteristic.Active, false);
        recordingManagement.setCharacteristic(Characteristic.RecordingAudioActive, false);
        const operatingMode = new Service.CameraOperatingMode('', '');
        operatingMode.setCharacteristic(Characteristic.EventSnapshotsActive, true);
        operatingMode.setCharacteristic(Characteristic.HomeKitCameraActive, true);
        operatingMode.setCharacteristic(Characteristic.PeriodicSnapshotsActive, true);
        const dataStreamManagement = new DataStreamManagement();
        recordingManagement.addLinkedService(dataStreamManagement.getService());
        return {
            recordingManagement,
            operatingMode,
            dataStreamManagement,
        };
    }
    setupServiceHandlers() {
        const { supportedConfiguration } = this;
        if (supportedConfiguration) {
            // update the current configuration values to the current state.
            this.recordingManagementService.setCharacteristic(Characteristic.SupportedCameraRecordingConfiguration, supportedConfiguration.camera);
            this.recordingManagementService.setCharacteristic(Characteristic.SupportedVideoRecordingConfiguration, supportedConfiguration.video);
            this.recordingManagementService.setCharacteristic(Characteristic.SupportedAudioRecordingConfiguration, supportedConfiguration.audio);
            this.recordingManagementService.getCharacteristic(Characteristic.SelectedCameraRecordingConfiguration)
                .onGet(this.handleSelectedCameraRecordingConfigurationRead.bind(this))
                .onSet(this.handleSelectedCameraRecordingConfigurationWrite.bind(this))
                .setProps({
                adminOnlyAccess: [Access.WRITE],
            });
        }
        else {
            // A service adopted from a camera that gave the options before drops the configuration characteristics, and the camera advertises no configuration
            // it does not offer. Each removal raises the service's configuration change, which moves the accessory's configuration number at its next publish.
            for (const type of [
                Characteristic.SupportedCameraRecordingConfiguration,
                Characteristic.SupportedVideoRecordingConfiguration,
                Characteristic.SupportedAudioRecordingConfiguration,
                Characteristic.SelectedCameraRecordingConfiguration,
            ]) {
                const characteristic = this.recordingManagementService.characteristics.find(candidate => candidate.UUID === type.UUID);
                if (characteristic) {
                    this.recordingManagementService.removeCharacteristic(characteristic);
                }
            }
        }
        this.recordingManagementService.getCharacteristic(Characteristic.Active)
            .onSet((value) => {
            const active = !!value;
            if (active === this.reportedRecordingActive) {
                return; // skip delegate call if state didn't change!
            }
            hksvDebug('Active onSet: recordingActive -> %s', active);
            // A write reports here rather than through reportRecordingActive, because a synchronous throw belongs to the write's handler, which answers HomeKit
            // with the failure and stores nothing. The report is recorded before the delegate hears it, as reportRecordingActive records it: a delegate that
            // writes Active from inside its call is told once. The catch puts back the report recorded before this write, and a retry of the same value
            // reaches the delegate again. A rejection, which nothing awaits, goes to the management's failure report.
            const previous = this.reportedRecordingActive;
            this.reportedRecordingActive = active;
            try {
                logDelegateRejection(this.delegate.updateRecordingActive(active), 'CameraRecordingDelegate failed to update state at a write of Active', undefined, this.report);
            }
            catch (error) {
                this.reportedRecordingActive = previous;
                throw error;
            }
        });
        // The policy marks its admin-only fields as it binds them: every projection of a field carries the mark.
        this.operatingMode.bindRecording(this.recordingManagementService, this.operatingModeService);
        this.operatingMode.subscribe('homeKitCameraActive', (active) => {
            writeSensorStatusActive(this.sensorServices, active);
            if (!active) {
                for (const stream of Array.from(this.recordingStreams.values())) {
                    stream.close(HDSProtocolSpecificErrorReason.NOT_ALLOWED);
                }
            }
        });
        // A write that reaches Active around its onSet handler, a plugin's update among them, reports here, and the delegate hears each change once.
        this.operatingMode.subscribe('recordingActive', (active) => {
            if (active === this.reportedRecordingActive) {
                return;
            }
            hksvDebug('Active change: recordingActive -> %s', active);
            this.reportRecordingActive(active, 'after an update of Active');
        });
        const open = this.handleDataSendOpen.bind(this);
        this.dataStreamManagement.onRequestMessage(Protocols.DATA_SEND, Topics.OPEN, open);
        this.stack.defer(() => this.dataStreamManagement.removeRequestHandler(Protocols.DATA_SEND, Topics.OPEN, open));
    }
    // The report is recorded before the delegate hears it. A delegate that fails is told once, and callDelegate hands its failure to the management's
    // failure report rather than letting it reach the caller that carried the change.
    reportRecordingActive(active, occasion) {
        this.reportedRecordingActive = active;
        callDelegate(() => this.delegate.updateRecordingActive(active), `CameraRecordingDelegate failed to update state ${occasion}`, this.report);
    }
    handleDataSendOpen(connection, id, message) {
        // for message fields see https://github.com/Supereg/secure-video-specification#41-start
        // the message is sent by the controller, so no field is known to have the expected type before it is checked
        const streamId = message.streamId;
        const type = message.type;
        const target = message.target;
        const reason = message.reason;
        if (typeof streamId !== 'number') {
            debug('[HDS %s] Received data send without a numeric streamId: %o. Rejecting...', connection.remoteAddress, streamId);
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
            });
            return;
        }
        if (this.snapshot && target === 'controller' && type === 'ipcamera.snapshot') {
            this.handleSnapshotOpen(connection, id, message, this.snapshot, this.reporter);
            return;
        }
        if (target !== 'controller' || type !== 'ipcamera.recording') {
            debug('[HDS %s] Received data send with unexpected target: %s or type: %d. Rejecting...', connection.remoteAddress, target, type);
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
            });
            return;
        }
        if (!this.operatingMode.recordingAllowed()) {
            hksvDebug('[HDS %s] rejecting DATA_SEND OPEN: recording is not allowed (recordingActive=%s HomeKitCameraActive=%s)', connection.remoteAddress, this.operatingMode.recordingActive, this.operatingMode.homeKitCameraActive);
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: HDSProtocolSpecificErrorReason.NOT_ALLOWED,
            });
            return;
        }
        /* A camera with the capabilities block records each sensor it records through that sensor's recorder, and the open's sensor is read once: an open
         * naming a sensor the camera records goes to its recorder, and one naming none, a sensor the camera does not list, or anything but a sensor's 16 bytes
         * goes to the first recorded sensor, which is what a hub sends for a camera of one sensor. An open naming a sensor the camera lists and does not record
         * is refused as busy, the answer a hub was seen to take without asking again. A camera without the block records through its delegate under no sensor.
         */
        const named = namedSensor(message.metadata);
        let sensorUUID;
        let recorder = this.delegate;
        if (this.recorders !== undefined) {
            if ((named !== undefined) && !this.recorders.has(named) && this.sensors.includes(named)) {
                debug('[HDS %s] Rejecting DATA_SEND OPEN of recording stream %d as busy, because the camera does not record the video sensor "%s".', connection.remoteAddress, streamId, named);
                connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                    status: HDSProtocolSpecificErrorReason.BUSY,
                });
                return;
            }
            const [first] = this.recorders.keys();
            sensorUUID = ((named !== undefined) && this.recorders.has(named))
                ? named
                : first;
            recorder = this.recorders.get(sensorUUID);
        }
        const running = this.recordingStreams.get(sensorUUID);
        if (running) {
            debug('[HDS %s] Rejecting DATA_SEND OPEN as another stream (%s) is already recording with streamId %d!', connection.remoteAddress, running.connection.remoteAddress, running.streamId);
            // there is already a recording stream running.
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: HDSProtocolSpecificErrorReason.BUSY,
            });
            return;
        }
        // A camera without the legacy options offers no configuration to select, and its recording is served with none selected.
        if (this.supportedConfiguration && !this.selectedConfiguration) {
            hksvDebug('[HDS %s] rejecting DATA_SEND OPEN: no selectedConfiguration (homebridge#3928)', connection.remoteAddress);
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION,
            });
            return;
        }
        // A recording never takes a stream ID the connection's route holds, a snapshot's among them, and the held stream is left as it is.
        if (this.routes.get(connection)?.holds(streamId)) {
            debug('[HDS %s] Rejecting DATA_SEND OPEN of recording stream %d as the connection already runs a stream with that ID.', connection.remoteAddress, streamId);
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: HDSProtocolSpecificErrorReason.BUSY,
            });
            return;
        }
        // The connection's route is claimed before the recorder is asked: an open the connection cannot route is refused with nothing asked of anyone, and
        // nothing claimed needs undoing after a refusal.
        const route = this.routeOf(connection);
        if (route === undefined) {
            this.refuseUnrouted(connection, id, streamId);
            return;
        }
        // A camera with the capabilities block asks the sensor's recorder last, once every check of the management's own has passed. The plugin's shouldRecord
        // is called only for an open nothing else refuses. The recorder decides once, before the answer: a refusal is the open's answer with its reason, which
        // means no stream opens and no data event follows, and an admission carries the function the stream serves the recording through.
        const admission = recorder.admit?.(streamId);
        if (admission?.admitted === false) {
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: admission.reason,
            });
            return;
        }
        // A camera can pass every check above before the delegate hears that recording is active, a camera whose accessory has not reported its restore
        // complete among them, which is why the first request it lets through tells the delegate first, before the recording it asks for starts.
        if (!this.reportedRecordingActive) {
            hksvDebug('[HDS %s] DATA_SEND OPEN: recordingActive -> true before the first recording', connection.remoteAddress);
            this.reportRecordingActive(true, 'before a recording request');
        }
        debug('[HDS %s] HDS DATA_SEND Open with reason \'%s\'.', connection.remoteAddress, reason);
        // The stream calls its sensor's recorder and begins its sensor's served recording, whose offset its writer stamps by.
        // eslint-disable-next-line ts/no-use-before-define
        const stream = new CameraRecordingStream(connection, recorder, id, streamId, this.producerReferenceTime, this.report, this.feed?.begin(sensorUUID), admission);
        // The stream joins its route and becomes its sensor's recording before it starts: a close during its start, such as one a delegate's synchronous
        // throw causes, clears both.
        route.add(stream);
        this.recordingStreams.set(sensorUUID, stream);
        stream.on(CameraRecordingStreamEvents.CLOSED, () => {
            debug('[HDS %s] Removing active recording session from recording management!', connection.remoteAddress);
            this.recordingStreams.delete(sensorUUID);
        });
        stream.startStreaming();
    }
    /* A snapshot open on a camera with the capabilities block, whose metadata names the picture's size, the request's reason and the video sensor, each read
     * once: the reason goes to the camera's gate and its fetch alike, and the sensor, read by the rule a recording's open is read by, goes to the fetch
     * where the camera lists it, whether it records that sensor or not, and goes nowhere otherwise, which has the fetch answer the camera's first sensor. It
     * is refused while the camera's gate refuses, as not allowed while streaming is not allowed or the kind its reason names is switched off and as busy
     * while the camera is out of service, then as busy when it names a stream ID the connection's route holds, the held stream left as it is, and as an
     * unexpected failure, the open's status for a fault no other status names, when its width or height is not a positive whole number. The gate's refusals
     * and the size's are each told as the camera's `snapshot-refused` event before the open is answered, the gate telling its own and the size's going
     * through the capability's route, while a held stream ID is a clash of the data stream's own and tells none. Otherwise a snapshot stream joins the
     * route, answers the open and sends the picture its fetch brings.
     */
    handleSnapshotOpen(connection, id, message, snapshot, reporter) {
        const streamId = message.streamId;
        const metadata = message.metadata ?? {};
        const reason = snapshotReason(metadata.reason);
        const refusal = snapshot.refusal(reason);
        // Each refusal's debug event names the cause the gate answered: a sentence never names a cause the gate did not read.
        if (refusal !== undefined) {
            if (refusal === 'out of service') {
                reporter.debug(RECORDING_MANAGEMENT_DEBUG, 'snapshot-open-out-of-service', () => ({
                    remoteAddress: connection.remoteAddress,
                    sentence: `[HDS ${connection.remoteAddress}] Rejecting DATA_SEND OPEN of snapshot stream ${streamId} as the camera is out of service.`,
                    streamId,
                }));
            }
            else {
                reporter.debug(RECORDING_MANAGEMENT_DEBUG, 'snapshot-open-not-allowed', () => ({
                    remoteAddress: connection.remoteAddress,
                    sentence: `[HDS ${connection.remoteAddress}] Rejecting DATA_SEND OPEN of snapshot stream ${streamId} as snapshots are not allowed.`,
                    streamId,
                }));
            }
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: SNAPSHOT_OPEN_REFUSALS[refusal],
            });
            return;
        }
        if (this.routes.get(connection)?.holds(streamId)) {
            reporter.debug(RECORDING_MANAGEMENT_DEBUG, 'snapshot-open-busy', () => ({
                remoteAddress: connection.remoteAddress,
                sentence: `[HDS ${connection.remoteAddress}] Rejecting DATA_SEND OPEN of snapshot stream ${streamId} as the connection already runs a stream with `
                    + 'that ID.',
                streamId,
            }));
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: HDSProtocolSpecificErrorReason.BUSY,
            });
            return;
        }
        const width = Number(metadata.imageWidth);
        const height = Number(metadata.imageHeight);
        if (!isPictureSize(width, height)) {
            reporter.debug(RECORDING_MANAGEMENT_DEBUG, 'snapshot-open-size-refused', () => ({
                remoteAddress: connection.remoteAddress,
                sentence: `[HDS ${connection.remoteAddress}] Rejecting DATA_SEND OPEN of snapshot stream ${streamId} as it names no valid picture size.`,
                streamId,
            }));
            snapshot.sizeRefused(reason);
            connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
                status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
            });
            return;
        }
        const route = this.routeOf(connection);
        if (route === undefined) {
            this.refuseUnrouted(connection, id, streamId);
            return;
        }
        const named = namedSensor(metadata);
        const sensorUUID = ((named !== undefined) && this.sensors.includes(named))
            ? named
            : undefined;
        const stream = new CameraSnapshotStream(connection, id, streamId, reporter);
        route.add(stream);
        this.snapshotStreams.add(stream);
        stream.on(CameraRecordingStreamEvents.CLOSED, () => this.snapshotStreams.delete(stream));
        stream.start(async (signal) => await snapshot.fetch({
            height,
            reason,
            sensorUUID,
            signal,
            width,
        }));
    }
    // The connection's route, made at the first open on the connection that passes the management's own checks, which claims the connection's dataSend
    // handler once. A connection whose dataSend another handler holds answers none, and the management keeps nothing of it.
    routeOf(connection) {
        let route = this.routes.get(connection);
        if (route === undefined) {
            route = DataSendRoute.claim(connection, {
                onClosed: () => this.routes.delete(connection),
                open: (id, message) => this.handleDataSendOpen(connection, id, message),
            });
            if (route === undefined) {
                return undefined;
            }
            this.routes.set(connection, route);
        }
        return route;
    }
    // Refuses an open on a connection the management cannot route, as an unexpected failure, the open's status for a fault no other status names.
    refuseUnrouted(connection, id, streamId) {
        debug('[HDS %s] Rejecting DATA_SEND OPEN of stream %d as another handler holds the connection\'s dataSend.', connection.remoteAddress, streamId);
        connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
            status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
        });
    }
    handleSelectedCameraRecordingConfigurationRead() {
        if (!this.selectedConfiguration) {
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        return this.selectedConfiguration.base64;
    }
    handleSelectedCameraRecordingConfigurationWrite(value) {
        if (typeof value !== 'string') {
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        // The value is read whole before anything acts on it: one the parse cannot read is a write the library could not read, answered as an invalid value
        // with the selected configuration left as it stands and the delegate told nothing. The restore reads a stored value through the same parse unguarded.
        let configuration;
        try {
            configuration = this.parseSelectedConfiguration(value);
        }
        catch (error) {
            debug('Received a SelectedCameraRecordingConfiguration write that cannot be read: %s', errorMessage(error));
            throw new UnreadableWriteError();
        }
        const changed = this.selectedConfiguration?.base64 !== value;
        hksvDebug('SelectedRecordingConfiguration write: changed=%s hasStateChangeDelegate=%s base64Len=%d', changed, !!this.stateChangeDelegate, value.length);
        if (changed) {
            // The configuration is recorded before the delegate hears it, which is why a delegate that writes it from inside its call is told once. A synchronous throw
            // belongs to the write's handler, which answers HomeKit with the failure and stores nothing. The catch puts back the configuration recorded before
            // this write, the write saves nothing and a retry reaches the delegate again. A rejection, which nothing awaits, goes to the management's failure
            // report.
            const previous = this.selectedConfiguration;
            this.selectedConfiguration = {
                parsed: configuration,
                base64: value,
            };
            try {
                logDelegateRejection(this.delegate.updateRecordingConfiguration(configuration), 'CameraRecordingDelegate failed to update state at a write of the selected recording configuration', undefined, this.report);
            }
            catch (error) {
                this.selectedConfiguration = previous;
                throw error;
            }
            // notify controller storage about updated values!
            this.stateChangeDelegate?.();
        }
    }
    parseSelectedConfiguration(value) {
        const decoded = tlv.decode(Buffer.from(value, 'base64'));
        const recording = tlv.decode(decoded[SelectedCameraRecordingConfigurationTypes.SELECTED_RECORDING_CONFIGURATION]);
        const video = tlv.decode(decoded[SelectedCameraRecordingConfigurationTypes.SELECTED_VIDEO_CONFIGURATION]);
        const audio = tlv.decode(decoded[SelectedCameraRecordingConfigurationTypes.SELECTED_AUDIO_CONFIGURATION]);
        const prebufferLength = recording[SupportedCameraRecordingConfigurationTypes.PREBUFFER_LENGTH].readInt32LE(0);
        let eventTriggerOptions = recording[SupportedCameraRecordingConfigurationTypes.EVENT_TRIGGER_OPTIONS].readInt32LE(0);
        const mediaContainerConfiguration = tlv.decode(recording[SupportedCameraRecordingConfigurationTypes.MEDIA_CONTAINER_CONFIGURATIONS]);
        const containerType = mediaContainerConfiguration[MediaContainerConfigurationTypes.MEDIA_CONTAINER_TYPE].readUInt8(0);
        const mediaContainerParameters = tlv.decode(mediaContainerConfiguration[MediaContainerConfigurationTypes.MEDIA_CONTAINER_PARAMETERS]);
        const fragmentLength = mediaContainerParameters[MediaContainerParameterTypes.FRAGMENT_LENGTH].readInt32LE(0);
        const videoCodec = video[VideoCodecConfigurationTypes.CODEC_TYPE].readUInt8(0);
        const videoParameters = tlv.decode(video[VideoCodecConfigurationTypes.CODEC_PARAMETERS]);
        const videoAttributes = tlv.decode(video[VideoCodecConfigurationTypes.ATTRIBUTES]);
        const profile = videoParameters[VideoCodecParametersTypes.PROFILE_ID].readUInt8(0);
        const level = videoParameters[VideoCodecParametersTypes.LEVEL].readUInt8(0);
        const videoBitrate = videoParameters[VideoCodecParametersTypes.BITRATE].readInt32LE(0);
        const iFrameInterval = videoParameters[VideoCodecParametersTypes.IFRAME_INTERVAL].readInt32LE(0);
        const width = videoAttributes[VideoAttributesTypes.IMAGE_WIDTH].readInt16LE(0);
        const height = videoAttributes[VideoAttributesTypes.IMAGE_HEIGHT].readInt16LE(0);
        const framerate = videoAttributes[VideoAttributesTypes.FRAME_RATE].readUInt8(0);
        const audioCodec = audio[AudioCodecConfigurationTypes.CODEC_TYPE].readUInt8(0);
        const audioParameters = tlv.decode(audio[AudioCodecConfigurationTypes.CODEC_PARAMETERS]);
        const audioChannels = audioParameters[AudioCodecParametersTypes.CHANNEL].readUInt8(0);
        const samplerate = audioParameters[AudioCodecParametersTypes.SAMPLE_RATE].readUInt8(0);
        const audioBitrateMode = audioParameters[AudioCodecParametersTypes.BIT_RATE].readUInt8(0);
        const audioBitrate = audioParameters[AudioCodecParametersTypes.MAX_AUDIO_BITRATE].readUInt32LE(0);
        const typedEventTriggers = [];
        let bit_index = 0;
        while (eventTriggerOptions > 0) {
            if (eventTriggerOptions & 0x01) { // if the lowest bit is set, add the next event trigger option
                typedEventTriggers.push(1 << bit_index);
            }
            eventTriggerOptions = eventTriggerOptions >> 1; // shift to right till we reach zero.
            bit_index += 1; // count our current bit index
        }
        return {
            prebufferLength,
            eventTriggerTypes: typedEventTriggers,
            mediaContainerConfiguration: {
                type: containerType,
                fragmentLength,
            },
            videoCodec: {
                type: videoCodec,
                parameters: {
                    profile,
                    level,
                    bitRate: videoBitrate,
                    iFrameInterval,
                },
                resolution: [width, height, framerate],
            },
            audioCodec: {
                audioChannels,
                type: audioCodec,
                samplerate,
                bitrateMode: audioBitrateMode,
                bitrate: audioBitrate,
            },
        };
    }
    _supportedCameraRecordingConfiguration(options) {
        const mediaContainers = Array.isArray(options.mediaContainerConfiguration)
            ? options.mediaContainerConfiguration
            : [options.mediaContainerConfiguration];
        const prebufferLength = Buffer.alloc(4);
        const eventTriggerOptions = Buffer.alloc(8);
        prebufferLength.writeInt32LE(options.prebufferLength, 0);
        eventTriggerOptions.writeInt32LE(this.eventTriggerOptions, 0);
        return tlv.encode(SupportedCameraRecordingConfigurationTypes.PREBUFFER_LENGTH, prebufferLength, SupportedCameraRecordingConfigurationTypes.EVENT_TRIGGER_OPTIONS, eventTriggerOptions, SupportedCameraRecordingConfigurationTypes.MEDIA_CONTAINER_CONFIGURATIONS, mediaContainers.map((config) => {
            const fragmentLength = Buffer.alloc(4);
            fragmentLength.writeInt32LE(config.fragmentLength, 0);
            return tlv.encode(MediaContainerConfigurationTypes.MEDIA_CONTAINER_TYPE, config.type, MediaContainerConfigurationTypes.MEDIA_CONTAINER_PARAMETERS, tlv.encode(MediaContainerParameterTypes.FRAGMENT_LENGTH, fragmentLength));
        })).toString('base64');
    }
    /* The Supported Video Recording Configuration value, and each size of it no Apple device reads. The list is sent in the plugin's order whatever its length,
     * because the value's bytes feed the hash that keeps a hub's selected recording configuration.
     */
    _supportedVideoRecordingConfiguration(videoOptions) {
        if (!videoOptions.parameters) {
            throw new Error('Video parameters cannot be undefined');
        }
        if (!videoOptions.resolutions) {
            throw new Error('Video resolutions cannot be undefined');
        }
        const codecParameters = tlv.encode(VideoCodecParametersTypes.PROFILE_ID, videoOptions.parameters.profiles, VideoCodecParametersTypes.LEVEL, videoOptions.parameters.levels);
        const video = encodeVideoCodecConfiguration(videoOptions.type, codecParameters, videoOptions.resolutions);
        return {
            unread: video.unread,
            value: tlv.encode(SupportedVideoRecordingConfigurationTypes.VIDEO_CODEC_CONFIGURATION, video.value).toString('base64'),
        };
    }
    _supportedAudioStreamConfiguration(audioOptions) {
        const audioCodecs = Array.isArray(audioOptions.codecs)
            ? audioOptions.codecs
            : [audioOptions.codecs];
        if (audioCodecs.length === 0) {
            throw new Error('CameraRecordingOptions.audio: At least one audio codec configuration must be specified!');
        }
        const codecConfigurations = audioCodecs.map((codec) => {
            const providedSamplerates = Array.isArray(codec.samplerate)
                ? codec.samplerate
                : [codec.samplerate];
            if (providedSamplerates.length === 0) {
                throw new Error('CameraRecordingOptions.audio.codecs: Audio samplerate cannot be empty!');
            }
            const audioParameters = tlv.encode(AudioCodecParametersTypes.CHANNEL, Math.max(1, codec.audioChannels || 1), AudioCodecParametersTypes.BIT_RATE, codec.bitrateMode || AudioBitrate.VARIABLE, AudioCodecParametersTypes.SAMPLE_RATE, providedSamplerates);
            return tlv.encode(AudioCodecConfigurationTypes.CODEC_TYPE, codec.type, AudioCodecConfigurationTypes.CODEC_PARAMETERS, audioParameters);
        });
        return tlv.encode(SupportedAudioRecordingConfigurationTypes.AUDIO_CODEC_CONFIGURATION, codecConfigurations).toString('base64');
    }
    computeConfigurationHash(supportedConfiguration, algorithm = 'sha256') {
        const configurationHash = crypto.createHash(algorithm);
        configurationHash.update(supportedConfiguration.camera);
        configurationHash.update(supportedConfiguration.video);
        configurationHash.update(supportedConfiguration.audio);
        return configurationHash.digest().toString('hex');
    }
    /**
     * The recording state the camera stores: the configuration hash and the selection, or none for a management without the legacy options, whose
     * recording Active the operating mode's slice keeps.
     * @private
     */
    serialize() {
        const { supportedConfiguration } = this;
        if (!supportedConfiguration) {
            return undefined;
        }
        return {
            configurationHash: {
                algorithm: 'sha256',
                hash: this.computeConfigurationHash(supportedConfiguration, 'sha256'),
            },
            selectedConfiguration: this.selectedConfiguration?.base64,
        };
    }
    /**
     * @private
     */
    deserialize(serialized, operatingMode) {
        let changedState = false;
        // A state without the operating-mode slice keeps the operating mode in the recording state's own fields. Every writer of that layout writes the fields
        // other than recording active, while an older library that restored the slice holds recording active undefined until Active is next written, and JSON
        // drops it from the layout that library saves.
        const state = operatingMode ?? serialized;
        const { supportedConfiguration } = this;
        // A management without the options has no configuration to select. It reads neither the stored hash nor the stored selection, which a camera that
        // gave the options before leaves, and restores the rest of the state below.
        if (supportedConfiguration) {
            // we only restore the `selectedConfiguration` if our supported configuration hasn't changed.
            const currentConfigurationHash = this.computeConfigurationHash(supportedConfiguration, serialized.configurationHash.algorithm);
            hksvDebug('deserialize: hasSavedSelectedConfig=%s savedHash=%s currentHash=%s hashMatch=%s recordingActive=%s', !!serialized.selectedConfiguration, serialized.configurationHash?.hash?.slice(0, 12), currentConfigurationHash.slice(0, 12), currentConfigurationHash === serialized.configurationHash?.hash, state.recordingActive);
            if (serialized.selectedConfiguration) {
                if (currentConfigurationHash === serialized.configurationHash.hash) {
                    this.selectedConfiguration = {
                        base64: serialized.selectedConfiguration,
                        parsed: this.parseSelectedConfiguration(serialized.selectedConfiguration),
                    };
                }
                else {
                    hksvDebug('deserialize: discarding saved selectedConfiguration — supportedConfiguration hash changed since last run');
                    changedState = true;
                }
            }
        }
        // The delegate hears a stored recording state only when it differs from the last report, which is why the last report is read here, before the block below records
        // the stored state as reported to keep Active's write from reporting ahead of the configuration replay.
        const lastReported = this.reportedRecordingActive;
        // A layout without recording active leaves Active as it stands and reports nothing here. The delegate hears of it once the camera's restore
        // completes, or at the first recording request on a camera no accessory reaches. The policy's restore leaves every field a layout lacks as it stands.
        if (state.recordingActive !== undefined) {
            this.reportedRecordingActive = state.recordingActive;
        }
        this.operatingMode.restore(state);
        // The policy tells its subscriber of a restored HomeKit Camera Active, which writes the sensors' Status Active, and a layout without one leaves the
        // sensors to be written here.
        if (state.homeKitCameraActive === undefined) {
            writeSensorStatusActive(this.sensorServices, this.operatingMode.homeKitCameraActive);
        }
        if (this.selectedConfiguration) {
            hksvDebug('deserialize: replaying updateRecordingConfiguration to delegate');
            const configuration = this.selectedConfiguration.parsed;
            callDelegate(() => this.delegate.updateRecordingConfiguration(configuration), 'Failed to properly initialize CameraRecordingDelegate from persistent storage', this.report);
        }
        else {
            hksvDebug('deserialize: no selectedConfiguration to restore');
        }
        // The report follows the configuration replay, the order the delegate's contract documents, and callDelegate keeps a replay that fails from skipping it.
        if (state.recordingActive !== undefined && state.recordingActive !== lastReported) {
            hksvDebug('deserialize: recordingActive -> %s', state.recordingActive);
            this.reportRecordingActive(state.recordingActive, 'after a restore');
        }
        if (changedState) {
            this.stateChangeDelegate?.();
        }
    }
    /**
     * @private
     */
    setupStateChangeDelegate(delegate) {
        this.stateChangeDelegate = delegate;
        this.operatingMode.setupStateChangeDelegate(delegate);
    }
    /**
     * Reports the recording state to the delegate once the camera's restore has completed, when it differs from the state last reported. A recording
     * Active the camera adopted from the accessory cache with no stored record reaches the delegate before the first recording request.
     * @private
     */
    handleRestoreComplete() {
        const active = this.operatingMode.recordingActive;
        if (active === this.reportedRecordingActive) {
            return;
        }
        hksvDebug('handleRestoreComplete: recordingActive -> %s', active);
        this.reportRecordingActive(active, 'after the camera\'s restore');
    }
    destroy() {
        this.stack.dispose();
    }
    handleFactoryReset() {
        hksvDebug('handleFactoryReset: clearing selectedConfiguration and resetting recording state');
        // A live recording its delegate serves closes first, as cancelled, so the hub reads the close and the delegate hears it before the reset's calls. A
        // camera whose recorders serve its recordings has ended each through its recorder's own reset already.
        if (this.recorders === undefined) {
            this.recordingStreams.get(undefined)?.close(HDSProtocolSpecificErrorReason.CANCELLED);
        }
        this.selectedConfiguration = undefined;
        this.reportedRecordingActive = false;
        // The policy tells its subscriber of the reset's HomeKit Camera Active, which writes the sensors' Status Active.
        this.operatingMode.reset();
        // Each call is guarded on its own: a delegate that fails at the first still hears the second. A management without the options never selects a
        // configuration, and its delegate hears no configuration call, the reset's included.
        this.reportRecordingActive(false, 'after handleFactoryReset');
        if (this.supportedConfiguration) {
            callDelegate(() => this.delegate.updateRecordingConfiguration(undefined), 'CameraRecordingDelegate failed to update state after handleFactoryReset', this.report);
        }
    }
}
/**
 * @group Camera
 */
var CameraRecordingStreamEvents;
(function (CameraRecordingStreamEvents) {
    /**
     * This event is fired when the recording stream is closed.
     * Either due to a normal exit (e.g. the HomeKit Controller acknowledging the stream)
     * or due to an erroneous exit (e.g. HDS connection getting closed).
     */
    CameraRecordingStreamEvents["CLOSED"] = "closed";
})(CameraRecordingStreamEvents || (CameraRecordingStreamEvents = {}));
// The library's one sentence for an answer it cannot consume as a recording, whatever the answer's shape.
const NOT_A_RECORDING = 'The recording delegate answered a value that is neither an async iterable nor an iterable.';
/* Takes a recording's iterator once, as for await takes it, and answers it with an iterable that hands that same iterator back. The loop consumes and
 * closes the recording exactly as the language would the recording itself while the stream holds the iterator for a close from outside the loop. Each
 * iterator method is read as for await reads it, a method that reads undefined or null being absent: the async method is taken when present and the
 * synchronous one otherwise. A primitive answer is refused before either is read, because a string, which for await would iterate by character, is no
 * recording, and an answer with neither method, a promise among them, is refused too, each inside the loop's error handling.
 */
function holdRecording(recording) {
    if (recording === null || (typeof recording !== 'object' && typeof recording !== 'function')) {
        throw new TypeError(NOT_A_RECORDING);
    }
    const asyncIterator = recording[Symbol.asyncIterator];
    if (asyncIterator != null) {
        const iterator = asyncIterator.call(recording);
        return {
            iterable: {
                [Symbol.asyncIterator]: () => iterator,
            },
            iterator,
        };
    }
    const syncIterator = recording[Symbol.iterator];
    if (syncIterator != null) {
        const iterator = syncIterator.call(recording);
        return {
            iterable: {
                [Symbol.iterator]: () => iterator,
            },
            iterator,
        };
    }
    throw new TypeError(NOT_A_RECORDING);
}
// A data stream snapshot request's reason as a resource request names it: 0 periodic, 1 an event, and any other value none.
function snapshotReason(reason) {
    switch (reason) {
        case ResourceRequestReason.PERIODIC:
            return ResourceRequestReason.PERIODIC;
        case ResourceRequestReason.EVENT:
            return ResourceRequestReason.EVENT;
        default:
            return undefined;
    }
}
/* One data stream connection's dataSend handler, made at the first open on the connection that passes the management's own checks. Its open goes to the
 * management's open handler. Every open on the connection meets the same checks whatever runs there, and an ack or a close goes to the stream it
 * names, a stream the route does not hold being ignored. It holds its streams by ID, each until it closes, and never two under one ID, because every open
 * naming an ID it holds is refused as busy. The route ends with its connection: it tells each stream the connection closed, releases its handler and its
 * listener, and leaves the management's table.
 */
class DataSendRoute {
    eventHandler;
    requestHandler;
    streams = new Map();
    stack = new DisposableStack();
    constructor(open) {
        this.eventHandler = {
            [Topics.ACK]: message => this.streamNamed(message)?.acknowledge(message),
            [Topics.CLOSE]: message => this.streamNamed(message)?.hubClose(message),
        };
        this.requestHandler = {
            [Topics.OPEN]: open,
        };
    }
    /**
     * Claims a connection's dataSend handler for a new route, and answers none where another handler holds it: that connection keeps its handler, and
     * nothing of the route is made.
     * @param connection - The connection whose dataSend the route takes.
     * @param handlers - Where the route's open goes, and what its connection's close tells the management.
     * @param handlers.onClosed - Lets the route go from the management's table once its connection closes.
     * @param handlers.open - The management's open handler, which every open on the connection reaches.
     * @returns The route, or undefined where the connection refused its handler.
     */
    static claim(connection, { onClosed, open }) {
        const route = new DataSendRoute(open);
        if (!connection.addProtocolHandler(Protocols.DATA_SEND, route)) {
            return undefined;
        }
        route.attach(connection, onClosed);
        return route;
    }
    // Ties the route to the connection that took its handler, whose close ends it: the handler and the close listener are released at that close.
    attach(connection, onClosed) {
        this.stack.defer(() => connection.removeProtocolHandler(Protocols.DATA_SEND, this));
        const closed = () => {
            for (const stream of Array.from(this.streams.values())) {
                stream.connectionClosed();
            }
            this.stack.dispose();
            onClosed();
        };
        connection.on(DataStreamConnectionEvent.CLOSED, closed);
        this.stack.defer(() => connection.removeListener(DataStreamConnectionEvent.CLOSED, closed));
    }
    holds(streamId) {
        return this.streams.has(streamId);
    }
    // Holds a stream until it closes, under an ID no stream the route holds carries: it replaces nothing.
    add(stream) {
        this.streams.set(stream.streamId, stream);
        stream.on(CameraRecordingStreamEvents.CLOSED, () => this.streams.delete(stream.streamId));
    }
    // The stream a hub's ack or close names, which only a numeric stream ID can name.
    streamNamed(message) {
        return typeof message.streamId === 'number'
            ? this.streams.get(message.streamId)
            : undefined;
    }
}
/**
 * A `CameraRecordingStream` represents an ongoing stream request for a HomeKit Secure Video recording. A camera without the camera capabilities block runs
 * one at a time, and a camera with the block one at a time for each video sensor it records.
 *
 * @group Camera
 */
class CameraRecordingStream extends EventEmitter {
    connection;
    delegate;
    hdsRequestId;
    streamId;
    // What the stream releases when it closes: the loop's abort while the loop runs, or the close wait's timer after it, and the end of the recording it
    // serves. The stream is closed exactly when its stack is disposed, which only the close routine does.
    stack = new DisposableStack();
    // The loop's abort controller while the loop runs. The loop's exit clears it, and the abort deferred on the stack reaches only a loop still running.
    loop;
    // The iterator of the delegate's recording while the loop consumes it, which a close from outside the loop asks to stop.
    iterator;
    /**
     * The watchdog armed at a close while the loop still holds the recording's iterator, which uncovers a recording that never settles once it is asked to
     * stop: the held iterator must settle before the watchdog fires.
     */
    generatorTimeout;
    // The stream's producer reference time writer on a camera with the capabilities block, which each packet passes before it is chunked.
    writer;
    // The recording the stream serves on a camera with the capabilities block, begun with the stream and ended at its close.
    served;
    // Where the guarded call of the delegate at the stream's close reports its failure, its management's.
    report;
    // The recorder's admission on a camera with the capabilities block: its serving function, which the stream calls in place of the delegate's request, and
    // its route of the hub's close, which takes the hub's own close in place of the delegate's closeRecordingStream.
    admission;
    constructor(connection, delegate, requestId, streamId, producerReferenceTime, report, served, admission) {
        super();
        this.connection = connection;
        this.delegate = delegate;
        this.hdsRequestId = requestId;
        this.streamId = streamId;
        this.report = report;
        this.admission = admission;
        if (producerReferenceTime) {
            this.writer = new ProducerReferenceTimeWriter(served?.offset);
        }
        if (served) {
            this.served = served;
            this.stack.defer(() => served.end());
        }
        // The recording's last video level packets pass in the close itself, since the loop's abort, which the stack disposes first, leaves the recording's
        // queue unread: deferred after the served recording's end and before the loop's abort, the stack takes them between the two.
        if (admission) {
            this.stack.defer(() => {
                for (const { data, level } of admission.closing()) {
                    this.carry(data, level);
                }
            });
        }
    }
    get closed() {
        return this.stack.disposed;
    }
    startStreaming() {
        // noinspection JSIgnoredPromiseFromCall
        this._startStreaming();
    }
    async _startStreaming() {
        debug('[HDS %s] Sending DATA_SEND OPEN response for streamId %d', this.connection.remoteAddress, this.streamId);
        // A connection closed earlier in the same read refuses the answer. The stream then ends through the close routine without sending the hub a close,
        // which the closing connection could not carry, and with nothing told to the delegate, which was never asked for the recording, an admission's serving
        // function left uncalled with it.
        try {
            this.connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, this.hdsRequestId, HDSStatus.SUCCESS, {
                status: HDSStatus.SUCCESS,
            });
        }
        catch (error) {
            debug('[HDS %s] Could not answer the open of recording stream %d: %s', this.connection.remoteAddress, this.streamId, errorMessage(error));
            this.handleClosed();
            return;
        }
        // The first buffer which we receive from the generator is always the `mediaInitialization` packet (mp4 `moov` box).
        let initialization = true;
        let dataSequenceNumber = 1;
        // tracks if the last received RecordingPacket was yielded with `isLast=true`.
        let lastFragmentWasMarkedLast = false;
        try {
            this.loop = new AbortController();
            this.stack.defer(() => this.loop?.abort());
            // The loop's signal, read once: the loop's exit clears the controller, and a drain wait reads the signal its own close aborts.
            const { signal } = this.loop;
            const recording = holdRecording(this.admission
                ? this.admission.serve(signal)
                : this.delegate.handleRecordingStreamRequest(this.streamId, signal));
            this.iterator = recording.iterator;
            // The wall clock each packet's first picture is stamped at, which the writer anchors the recording at: on the serve path the time the recorder's own
            // packet says its first picture was taken, and the moment a delegate's packet is written, whatever members a plugin's own object carries.
            const clockOf = this.admission === undefined
                ? () => Date.now()
                : packet => packet.wallClock ?? Date.now();
            // The video level a packet carries on the serve path, and none for a delegate's packet, whatever members a plugin's own object carries.
            const levelOf = this.admission === undefined
                ? () => undefined
                : packet => packet.level;
            for await (const packet of recording.iterable) {
                if (this.closed) {
                    debug('[HDS %s] Delegate yielded fragment after stream %d was already closed.', this.connection.remoteAddress, this.streamId);
                    break;
                }
                // A video level's packet goes to the served recording alone, never chunked to the hub nor counted in its sequence, which leaves the hub's stream the
                // served packets alone. It comes ahead of the empty packet's skip, which a level's end packet, carrying no bytes, would otherwise meet.
                const level = levelOf(packet);
                if (level !== undefined) {
                    this.carry(packet.data, level);
                    continue;
                }
                // An empty packet that is not the last has nothing to send and uses up no sequence number.
                if (packet.data.length === 0 && !packet.isLast) {
                    continue;
                }
                // The writer walks the packet once, handed the wall clock its first picture is stamped at. The data size and chunks follow the bytes it answers, the
                // data type still follows the packet's position in the recording, and the served recording takes what that one walk read.
                const written = this.writer?.writePacket(packet.data, clockOf(packet));
                const fragment = written?.bytes ?? packet.data;
                if (written !== undefined) {
                    this.served?.add(written);
                }
                let offset = 0;
                let dataChunkSequenceNumber = 1;
                // at least once: a last packet without data still has to tell the controller that the stream has ended
                do {
                    if (this.closed) {
                        break;
                    }
                    const data = fragment.subarray(offset, offset + MAX_CHUNK);
                    offset += data.length;
                    // see https://github.com/Supereg/secure-video-specification#42-binary-data
                    const event = {
                        streamId: this.streamId,
                        packets: [
                            {
                                data,
                                metadata: {
                                    dataType: initialization ? PacketDataType.MEDIA_INITIALIZATION : PacketDataType.MEDIA_FRAGMENT,
                                    dataSequenceNumber,
                                    dataChunkSequenceNumber,
                                    isLastDataChunk: offset >= fragment.length,
                                    dataTotalSize: dataChunkSequenceNumber === 1
                                        ? fragment.length
                                        : undefined,
                                },
                            },
                        ],
                        endOfStream: offset >= fragment.length
                            ? Boolean(packet.isLast).valueOf()
                            : undefined,
                    };
                    debug('[HDS %s] Sending DATA_SEND DATA for stream %d with metadata: %o and length %d; EoS: %s', this.connection.remoteAddress, this.streamId, event.packets[0].metadata, data.length, event.endOfStream);
                    // A full socket holds the next chunk until it drains, which leaves the backlog of a hub that reads slowly in the recording the loop reads, a
                    // delegate's or the recorder's, rather than in the socket's memory. The wait lasts the close wait at most, and any close during it settles it,
                    // the stream's own close at that bound among them, after which the loop's head reads the stream closed.
                    if (!this.connection.sendEvent(Protocols.DATA_SEND, Topics.DATA, event)) {
                        await this.drained(signal);
                    }
                    dataChunkSequenceNumber++;
                } while (offset < fragment.length);
                // Every chunk of the first packet is labeled as initialization, an initialization segment past one chunk's size among them.
                initialization = false;
                lastFragmentWasMarkedLast = packet.isLast;
                // A delegate's packet marked last ends its stream, and nothing it yields after is sent. The recorder's stream is read on to its end, since the video
                // level packets it queues behind its last fragment go to the served recording, and it queues nothing for the hub after that fragment.
                if (packet.isLast && (this.admission === undefined)) {
                    break;
                }
                dataSequenceNumber++;
            }
            if (!lastFragmentWasMarkedLast && !this.closed) {
                // Delegate violates the contract. Exited normally on a non-closed stream without properly setting `isLast`.
                console.warn(`[HDS ${this.connection.remoteAddress}] Delegate finished streaming for ${this.streamId} without setting RecordingPacket.isLast. `
                    + 'Can\'t notify Controller about endOfStream!');
            }
        }
        catch (error) {
            // The loop has already closed the recording as far as the language does, through its break or its error: the close below asks nothing more of
            // its iterator.
            this.iterator = undefined;
            if (this.closed) {
                const thrown = errorStack(error) ?? errorMessage(error);
                console.warn(`[HDS ${this.connection.remoteAddress}] Encountered unexpected error on already closed recording stream ${this.streamId}: ${thrown}`);
            }
            else {
                let closeReason = HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE;
                if (error instanceof HDSProtocolError) {
                    closeReason = error.reason;
                    debug('[HDS %s] Delegate signaled to close the recording stream %d.', this.connection.remoteAddress, this.streamId);
                }
                else if (error instanceof HDSConnectionError && error.type === HDSConnectionErrorType.CLOSED_SOCKET) {
                    // we are probably on a shutdown or just late. Connection is dead. End the stream!
                    debug('[HDS %s] Exited recording stream due to closed HDS socket: stream id %d.', this.connection.remoteAddress, this.streamId);
                    return; // execute finally and then exit (we want to skip the `sendEvent` below)
                }
                else {
                    console.error(`[HDS ${this.connection.remoteAddress}] Encountered unexpected error for recording stream ${this.streamId}: ${errorStack(error) ?? errorMessage(error)}`);
                }
                // call close to go through standard close routine!
                this.close(closeReason);
            }
            return;
        }
        finally {
            this.loop = undefined;
            this.iterator = undefined;
            if (this.generatorTimeout) {
                clearTimeout(this.generatorTimeout);
            }
            if (!this.closed) {
                // After a packet marked last the stream stands for the hub's answer: HAP has the hub acknowledge an end of stream, and hubs have been seen to send
                // none, closing the stream with the reason TIMEOUT instead or leaving it open. The close wait frees a stream the hub leaves open.
                this.kickOffCloseTimeout();
            }
        }
        debug('[HDS %s] Finished DATA_SEND transmission for stream %d!', this.connection.remoteAddress, this.streamId);
    }
    // The hub's ack, which its route hands the stream it names.
    acknowledge(message) {
        const streamId = message.streamId;
        const endOfStream = message.endOfStream;
        // HAP has the hub acknowledge a data event marked as the end of the stream, though hubs have been seen to send none, closing such a stream with the
        // reason TIMEOUT instead or leaving it open until the close wait closes it.
        debug('[HDS %s] Received DATA_SEND ACK packet for streamId %s. Acknowledged %s.', this.connection.remoteAddress, streamId, endOfStream);
        this.handleClosed(() => this.delegate.acknowledgeStream?.(this.streamId));
    }
    // The hub's close, which its route hands the stream it names.
    hubClose(message) {
        // see https://github.com/Supereg/secure-video-specification#43-close
        // a reason which is not a number is handled like a missing one
        const reason = typeof message.reason === 'number'
            ? message.reason
            : undefined;
        // The route hands a stream the closes that name it alone, which is why the stream's own ID is the close's.
        debug('[HDS %s] Received DATA_SEND CLOSE for streamId %d with reason %s', this.connection.remoteAddress, this.streamId, reason !== undefined
            ? HDSProtocolSpecificErrorReason[reason]
            : reason);
        // On the serve path the hub's own close takes the admission's route, which tells the recording's end the reason the hub named, while the library's own
        // closes and the connection's reach the delegate's closeRecordingStream as on every other path.
        const { admission } = this;
        this.handleClosed(admission === undefined
            ? () => this.delegate.closeRecordingStream(this.streamId, reason)
            : () => admission.hubClosed(reason));
    }
    // The close of the stream's connection, which its route hands each stream it holds.
    connectionClosed() {
        debug('[HDS %s] The HDS connection of the stream %d closed.', this.connection.remoteAddress, this.streamId);
        this.handleClosed(() => this.delegate.closeRecordingStream(this.streamId, undefined));
    }
    /* Hands a video level's packet to the writer's level stamp and the served recording, as the loop and the close do, never to the hub. A packet the stamp
     * refuses is dropped with one library-failure naming its tier and is never thrown into the loop, whose catch would close the hub's stream: nothing a level
     * does ends a hub's recording.
     */
    carry(data, level) {
        const { admission, served, writer } = this;
        if ((admission === undefined) || (served === undefined) || (writer === undefined)) {
            return;
        }
        let written;
        try {
            written = writer.writeLevel(level.tierId, data);
        }
        catch (error) {
            admission.levelRefused(level.tierId, error);
            return;
        }
        served.add(written, level);
    }
    /* The one close routine, which every close takes, its first step disposing the stack, which is why it runs once. The stack releases what the stream holds: the
     * loop's abort, which lets a delegate with abortable work stop at once rather than yield to a closed stream, or the close wait's timer once the loop
     * has exited, the recording's last video level packets, and the end of the recording it serves. Then the recording is asked to stop if the loop still
     * runs, the delegate hears the close, unless the stream ends before the delegate was asked for anything, and the route and the management let the
     * stream go.
     */
    handleClosed(closure) {
        if (this.closed) {
            return;
        }
        this.stack.dispose();
        if (this.iterator) {
            const iterator = this.iterator;
            /* Ask the recording to stop through its iterator's optional return. A generator queues the return until its current await completes, and with the
             * abort above it stops promptly even when the delegate ignores the signal. Whatever the return does, throw, reject, answer a plain value or be
             * absent, settles this one promise, whose rejection is logged. The close always reaches the delegate's call and frees the camera.
             */
            void new Promise(resolve => resolve(iterator.return?.())).catch((error) => debug('[HDS %s] Error while closing the recording of stream %d: %s', this.connection.remoteAddress, this.streamId, error?.stack ?? String(error)));
            // While the iterator is held, the loop has not exited, which is why the watchdog uncovers a recording that awaits forever and never frees its resources.
            this.generatorTimeout = setTimeout(() => {
                console.error('[HDS %s] Recording download stream %d is still awaiting generator although stream was closed 10s ago! '
                    + 'This is a programming mistake by the camera implementation which prevents freeing up resources.', this.connection.remoteAddress, this.streamId);
            }, 10000);
            this.generatorTimeout.unref(); // only reports a mistake, so it must not keep the process alive
        }
        if (closure) {
            callDelegate(closure, `[HDS ${this.connection.remoteAddress}] CameraRecordingDelegate failed to handle closing the stream ${this.streamId}`, this.report);
        }
        this.emit(CameraRecordingStreamEvents.CLOSED);
    }
    /**
     * This method can be used to close a recording session from the outside.
     * @param reason - The reason to close the stream with.
     */
    close(reason) {
        if (this.closed) {
            return;
        }
        debug('[HDS %s] Recording stream %d was closed manually with reason %s.', this.connection.remoteAddress, this.streamId, reason ? HDSProtocolSpecificErrorReason[reason] : 'CLOSED');
        // the `isConsideredClosed` check just ensures that we won't ever throw here and that `handledClosed` is always executed.
        if (!this.connection.isConsideredClosed()) {
            this.connection.sendEvent(Protocols.DATA_SEND, Topics.CLOSE, {
                streamId: this.streamId,
                reason,
            });
        }
        this.handleClosed(() => this.delegate.closeRecordingStream(this.streamId, reason));
    }
    // Once the loop has exited, the hub has the close wait to acknowledge or close the stream before the stream closes itself as cancelled, and an exchange
    // that fails still frees the camera. Its clear is on the stack: the timer never fires after a close.
    kickOffCloseTimeout() {
        const closingTimeout = setTimeout(() => {
            debug('[HDS %s] Recording stream %d took longer than expected to fully close. Force closing now!', this.connection.remoteAddress, this.streamId);
            this.close(HDSProtocolSpecificErrorReason.CANCELLED);
        }, CLOSE_WAIT);
        // The wait only frees a stream the hub left open, which is no reason to keep the process alive.
        closingTimeout.unref();
        this.stack.defer(() => clearTimeout(closingTimeout));
    }
    /* Waits for a full connection to take more, for the close wait at most. A hub that reads nothing for that long is treated as a hub that leaves a
     * finished stream open is: the stream closes itself as cancelled, which frees the camera and tells the delegate. That close aborts the loop's signal,
     * which settles the wait, and the timer is cleared as the wait settles, however it settles, which is why it never fires after its wait.
     */
    async drained(signal) {
        const limit = setTimeout(() => {
            debug('[HDS %s] Recording stream %d waited the close wait on a full connection. Force closing now!', this.connection.remoteAddress, this.streamId);
            this.close(HDSProtocolSpecificErrorReason.CANCELLED);
        }, CLOSE_WAIT);
        // The limit only frees a stream whose hub reads nothing, which is no reason to keep the process alive.
        limit.unref();
        try {
            await this.connection.drained(signal);
        }
        finally {
            clearTimeout(limit);
        }
    }
}
/* One snapshot a hub asks over a data stream connection, on a camera with the capabilities block. It answers the open, fetches the picture and sends it
 * as one data sequence of chunks carrying no data type, the last ending the stream, then waits for the hub's ack or close, closing itself as cancelled
 * once the wait passes; a failed fetch closes it as an unexpected failure. Its one close routine runs once whatever closes it, the hub, its connection,
 * its own wait or the management's destroy, and a picture that arrives after the close is discarded with nothing sent.
 */
class CameraSnapshotStream extends EventEmitter {
    streamId;
    connection;
    requestId;
    // The camera's reporter's debug events on the management's debug name.
    debug;
    // What the stream releases when it closes, the fetch's signal, which it aborts, and the wait for the hub once the picture is sent. The stream is closed
    // exactly when its stack is disposed.
    stack = new DisposableStack();
    constructor(connection, requestId, streamId, reporter) {
        super();
        this.connection = connection;
        this.requestId = requestId;
        this.streamId = streamId;
        this.debug = reporter.writer(RECORDING_MANAGEMENT_DEBUG);
    }
    get closed() {
        return this.stack.disposed;
    }
    /* Answers the open, then sends the picture the fetch brings, or closes as an unexpected failure when the fetch fails. The fetch is handed a signal of the
     * stream's own, whose abort the stack holds: every close aborts it, and a fetch still waiting on the picture hears that no hub waits on it.
     */
    start(fetch) {
        try {
            this.connection.sendResponse(Protocols.DATA_SEND, Topics.OPEN, this.requestId, HDSStatus.SUCCESS, {
                status: HDSStatus.SUCCESS,
            });
        }
        catch (error) {
            this.debug('snapshot-open-unanswered', () => {
                const message = errorMessage(error);
                return {
                    message,
                    remoteAddress: this.connection.remoteAddress,
                    sentence: `[HDS ${this.connection.remoteAddress}] Could not answer the open of snapshot stream ${this.streamId}: ${message}`,
                    streamId: this.streamId,
                };
            });
            this.handleClosed();
            return;
        }
        const fetching = new AbortController();
        this.stack.defer(() => fetching.abort());
        void fetch(fetching.signal).then(picture => this.send(picture), (error) => {
            if (this.closed) {
                return;
            }
            this.debug('snapshot-fetch-failed', () => {
                const message = errorMessage(error);
                return {
                    message,
                    remoteAddress: this.connection.remoteAddress,
                    sentence: `[HDS ${this.connection.remoteAddress}] The snapshot of stream ${this.streamId} could not be fetched: ${message}`,
                    streamId: this.streamId,
                };
            });
            this.close(HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE);
        });
    }
    // Sends the picture as chunks of one data sequence and waits for the hub, unless the stream closed while the picture was fetched.
    send(picture) {
        if (this.closed) {
            this.debug('snapshot-discarded', () => ({
                remoteAddress: this.connection.remoteAddress,
                sentence: `[HDS ${this.connection.remoteAddress}] Discarding the snapshot of stream ${this.streamId}, which closed while its picture was fetched.`,
                streamId: this.streamId,
            }));
            return;
        }
        try {
            for (let offset = 0, dataChunkSequenceNumber = 1; offset < picture.length; dataChunkSequenceNumber++) {
                const data = picture.subarray(offset, offset + MAX_CHUNK);
                offset += data.length;
                const last = offset >= picture.length;
                const event = {
                    streamId: this.streamId,
                    packets: [
                        {
                            data,
                            metadata: {
                                dataSequenceNumber: 1,
                                dataChunkSequenceNumber,
                                isLastDataChunk: last,
                                dataTotalSize: dataChunkSequenceNumber === 1
                                    ? picture.length
                                    : undefined,
                            },
                        },
                    ],
                    endOfStream: last || undefined,
                };
                this.connection.sendEvent(Protocols.DATA_SEND, Topics.DATA, event);
            }
        }
        catch (error) {
            this.debug('snapshot-send-failed', () => {
                const message = errorMessage(error);
                return {
                    message,
                    remoteAddress: this.connection.remoteAddress,
                    sentence: `[HDS ${this.connection.remoteAddress}] Could not send the snapshot of stream ${this.streamId}: ${message}`,
                    streamId: this.streamId,
                };
            });
            this.handleClosed();
            return;
        }
        const wait = setTimeout(() => {
            this.debug('snapshot-unacknowledged', () => ({
                remoteAddress: this.connection.remoteAddress,
                sentence: `[HDS ${this.connection.remoteAddress}] Snapshot stream ${this.streamId} was not acknowledged in time. Closing it now.`,
                streamId: this.streamId,
            }));
            this.close(HDSProtocolSpecificErrorReason.CANCELLED);
        }, CLOSE_WAIT);
        // The wait only frees a stream the hub left open, which is no reason to keep the process alive.
        wait.unref();
        this.stack.defer(() => clearTimeout(wait));
    }
    // The hub's ack, which its route hands the stream it names.
    acknowledge() {
        this.handleClosed();
    }
    // The hub's close, which its route hands the stream it names.
    hubClose() {
        this.handleClosed();
    }
    // The close of the stream's connection, which its route hands each stream it holds.
    connectionClosed() {
        this.handleClosed();
    }
    // Closes the stream from the camera's side, telling the hub its reason while the connection stands.
    close(reason) {
        if (this.closed) {
            return;
        }
        this.debug('snapshot-closed', () => ({
            reason: HDSProtocolSpecificErrorReason[reason],
            remoteAddress: this.connection.remoteAddress,
            sentence: `[HDS ${this.connection.remoteAddress}] Snapshot stream ${this.streamId} was closed with reason ${HDSProtocolSpecificErrorReason[reason]}.`,
            streamId: this.streamId,
        }));
        if (!this.connection.isConsideredClosed()) {
            this.connection.sendEvent(Protocols.DATA_SEND, Topics.CLOSE, {
                streamId: this.streamId,
                reason,
            });
        }
        this.handleClosed();
    }
    handleClosed() {
        if (this.closed) {
            return;
        }
        this.stack.dispose();
        this.emit(CameraRecordingStreamEvents.CLOSED);
    }
}
//# sourceMappingURL=RecordingManagement.js.map