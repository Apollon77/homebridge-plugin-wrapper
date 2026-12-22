import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import net from 'node:net';
import createDebug from 'debug';
import { Access, Characteristic, CharacteristicEventTypes } from '../Characteristic.js';
import { CameraController } from '../controller/CameraController.js';
import { HAPStatus } from '../HAPServer.js';
import { Service } from '../Service.js';
import { DisposableStack } from '../util/disposableStack.js';
import { errorMessage } from '../util/errors.js';
import { HAPConnectionEvent } from '../util/eventedhttp.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import { HapStatusError } from '../util/hapStatusError.js';
import { once } from '../util/once.js';
import { onCharacteristic } from '../util/onCharacteristic.js';
import { callDelegate, logDelegateFailure } from '../util/promise-utils.js';
import { CHARACTERISTIC_TIMEOUT_AFTER_WARNING, CHARACTERISTIC_TIMEOUT_WARNING } from '../util/request-util.js';
import * as tlv from '../util/tlv.js';
import { UnreadableWriteError } from '../util/unreadableWriteError.js';
import * as uuid from '../util/uuid.js';
import { decodeSetupEndpointsRequest, encodeSetupEndpointsResponse, SETUP_ENDPOINTS_ERROR, SetupEndpointsStatus, SRTPCryptoSuites, } from './capabilities/setupEndpoints.js';
import { encodeSupportedRTPConfiguration } from './capabilities/supportedRtpConfiguration.js';
import RTPProxy from './RTPProxy.js';
import { encodeVideoCodecConfiguration, readableOrder, VIDEO_CODEC_CONFIGURATION_READ_LENGTH, VideoAttributesTypes, } from './videoCodecConfiguration.js';
const debug = createDebug('HAP-NodeJS:Camera:RTPStreamManagement');
// The start of every stream's key in the camera's service map, which the stream's index ends.
const SERVICE_KEY_PREFIX = 'streamManagement';
// ---------------------------------- TLV DEFINITIONS START ----------------------------------
var StreamingStatusTypes;
(function (StreamingStatusTypes) {
    StreamingStatusTypes[StreamingStatusTypes["STATUS"] = 1] = "STATUS";
})(StreamingStatusTypes || (StreamingStatusTypes = {}));
var StreamingStatus;
(function (StreamingStatus) {
    StreamingStatus[StreamingStatus["AVAILABLE"] = 0] = "AVAILABLE";
    StreamingStatus[StreamingStatus["IN_USE"] = 1] = "IN_USE";
    StreamingStatus[StreamingStatus["UNAVAILABLE"] = 2] = "UNAVAILABLE";
})(StreamingStatus || (StreamingStatus = {}));
// ----------
var SupportedVideoStreamConfigurationTypes;
(function (SupportedVideoStreamConfigurationTypes) {
    SupportedVideoStreamConfigurationTypes[SupportedVideoStreamConfigurationTypes["VIDEO_CODEC_CONFIGURATION"] = 1] = "VIDEO_CODEC_CONFIGURATION";
})(SupportedVideoStreamConfigurationTypes || (SupportedVideoStreamConfigurationTypes = {}));
var VideoCodecParametersTypes;
(function (VideoCodecParametersTypes) {
    VideoCodecParametersTypes[VideoCodecParametersTypes["PROFILE_ID"] = 1] = "PROFILE_ID";
    VideoCodecParametersTypes[VideoCodecParametersTypes["LEVEL"] = 2] = "LEVEL";
    VideoCodecParametersTypes[VideoCodecParametersTypes["PACKETIZATION_MODE"] = 3] = "PACKETIZATION_MODE";
    VideoCodecParametersTypes[VideoCodecParametersTypes["CVO_ENABLED"] = 4] = "CVO_ENABLED";
    VideoCodecParametersTypes[VideoCodecParametersTypes["CVO_ID"] = 5] = "CVO_ID";
})(VideoCodecParametersTypes || (VideoCodecParametersTypes = {}));
/**
 * @group Camera
 */
export var VideoCodecType;
(function (VideoCodecType) {
    VideoCodecType[VideoCodecType["H264"] = 0] = "H264";
    // while the namespace is already reserved for H265 it isn't currently supported.
    // H265 = 0x01,
})(VideoCodecType || (VideoCodecType = {}));
/**
 * @group Camera
 */
export var H264Profile;
(function (H264Profile) {
    H264Profile[H264Profile["BASELINE"] = 0] = "BASELINE";
    H264Profile[H264Profile["MAIN"] = 1] = "MAIN";
    H264Profile[H264Profile["HIGH"] = 2] = "HIGH";
})(H264Profile || (H264Profile = {}));
/**
 * @group Camera
 */
export var H264Level;
(function (H264Level) {
    H264Level[H264Level["LEVEL3_1"] = 0] = "LEVEL3_1";
    H264Level[H264Level["LEVEL3_2"] = 1] = "LEVEL3_2";
    H264Level[H264Level["LEVEL4_0"] = 2] = "LEVEL4_0";
})(H264Level || (H264Level = {}));
/**
 * @group Camera
 */
export var VideoCodecPacketizationMode;
(function (VideoCodecPacketizationMode) {
    VideoCodecPacketizationMode[VideoCodecPacketizationMode["NON_INTERLEAVED"] = 0] = "NON_INTERLEAVED";
})(VideoCodecPacketizationMode || (VideoCodecPacketizationMode = {}));
var VideoCodecCVO;
(function (VideoCodecCVO) {
    VideoCodecCVO[VideoCodecCVO["UNSUPPORTED"] = 0] = "UNSUPPORTED";
    VideoCodecCVO[VideoCodecCVO["SUPPORTED"] = 1] = "SUPPORTED";
})(VideoCodecCVO || (VideoCodecCVO = {}));
// ----------
var SupportedAudioStreamConfigurationTypes;
(function (SupportedAudioStreamConfigurationTypes) {
    SupportedAudioStreamConfigurationTypes[SupportedAudioStreamConfigurationTypes["AUDIO_CODEC_CONFIGURATION"] = 1] = "AUDIO_CODEC_CONFIGURATION";
    SupportedAudioStreamConfigurationTypes[SupportedAudioStreamConfigurationTypes["COMFORT_NOISE_SUPPORT"] = 2] = "COMFORT_NOISE_SUPPORT";
})(SupportedAudioStreamConfigurationTypes || (SupportedAudioStreamConfigurationTypes = {}));
var AudioCodecConfigurationTypes;
(function (AudioCodecConfigurationTypes) {
    AudioCodecConfigurationTypes[AudioCodecConfigurationTypes["CODEC_TYPE"] = 1] = "CODEC_TYPE";
    AudioCodecConfigurationTypes[AudioCodecConfigurationTypes["CODEC_PARAMETERS"] = 2] = "CODEC_PARAMETERS";
})(AudioCodecConfigurationTypes || (AudioCodecConfigurationTypes = {}));
var AudioCodecTypes;
(function (AudioCodecTypes) {
    AudioCodecTypes[AudioCodecTypes["PCMU"] = 0] = "PCMU";
    AudioCodecTypes[AudioCodecTypes["PCMA"] = 1] = "PCMA";
    AudioCodecTypes[AudioCodecTypes["AAC_ELD"] = 2] = "AAC_ELD";
    AudioCodecTypes[AudioCodecTypes["OPUS"] = 3] = "OPUS";
    AudioCodecTypes[AudioCodecTypes["MSBC"] = 4] = "MSBC";
    AudioCodecTypes[AudioCodecTypes["AMR"] = 5] = "AMR";
    AudioCodecTypes[AudioCodecTypes["AMR_WB"] = 6] = "AMR_WB";
})(AudioCodecTypes || (AudioCodecTypes = {}));
var AudioCodecParametersTypes;
(function (AudioCodecParametersTypes) {
    AudioCodecParametersTypes[AudioCodecParametersTypes["CHANNEL"] = 1] = "CHANNEL";
    AudioCodecParametersTypes[AudioCodecParametersTypes["BIT_RATE"] = 2] = "BIT_RATE";
    AudioCodecParametersTypes[AudioCodecParametersTypes["SAMPLE_RATE"] = 3] = "SAMPLE_RATE";
    AudioCodecParametersTypes[AudioCodecParametersTypes["PACKET_TIME"] = 4] = "PACKET_TIME";
})(AudioCodecParametersTypes || (AudioCodecParametersTypes = {}));
/**
 * @group Camera
 */
export var AudioBitrate;
(function (AudioBitrate) {
    AudioBitrate[AudioBitrate["VARIABLE"] = 0] = "VARIABLE";
    AudioBitrate[AudioBitrate["CONSTANT"] = 1] = "CONSTANT";
})(AudioBitrate || (AudioBitrate = {}));
/**
 * @group Camera
 */
export var AudioSamplerate;
(function (AudioSamplerate) {
    AudioSamplerate[AudioSamplerate["KHZ_8"] = 0] = "KHZ_8";
    AudioSamplerate[AudioSamplerate["KHZ_16"] = 1] = "KHZ_16";
    AudioSamplerate[AudioSamplerate["KHZ_24"] = 2] = "KHZ_24";
    // 3, 4, 5 are theoretically defined, but no idea what kHz value they correspond to
    // probably KHZ_32, KHZ_44_1, KHZ_48 (as supported by Secure Video recordings)
})(AudioSamplerate || (AudioSamplerate = {}));
// ----------
export { SRTPCryptoSuites } from './capabilities/setupEndpoints.js';
// ----------
var SelectedRTPStreamConfigurationTypes;
(function (SelectedRTPStreamConfigurationTypes) {
    SelectedRTPStreamConfigurationTypes[SelectedRTPStreamConfigurationTypes["SESSION_CONTROL"] = 1] = "SESSION_CONTROL";
    SelectedRTPStreamConfigurationTypes[SelectedRTPStreamConfigurationTypes["SELECTED_VIDEO_PARAMETERS"] = 2] = "SELECTED_VIDEO_PARAMETERS";
    SelectedRTPStreamConfigurationTypes[SelectedRTPStreamConfigurationTypes["SELECTED_AUDIO_PARAMETERS"] = 3] = "SELECTED_AUDIO_PARAMETERS";
})(SelectedRTPStreamConfigurationTypes || (SelectedRTPStreamConfigurationTypes = {}));
var SessionControlTypes;
(function (SessionControlTypes) {
    SessionControlTypes[SessionControlTypes["SESSION_IDENTIFIER"] = 1] = "SESSION_IDENTIFIER";
    SessionControlTypes[SessionControlTypes["COMMAND"] = 2] = "COMMAND";
})(SessionControlTypes || (SessionControlTypes = {}));
var SessionControlCommand;
(function (SessionControlCommand) {
    SessionControlCommand[SessionControlCommand["END_SESSION"] = 0] = "END_SESSION";
    SessionControlCommand[SessionControlCommand["START_SESSION"] = 1] = "START_SESSION";
    SessionControlCommand[SessionControlCommand["SUSPEND_SESSION"] = 2] = "SUSPEND_SESSION";
    SessionControlCommand[SessionControlCommand["RESUME_SESSION"] = 3] = "RESUME_SESSION";
    SessionControlCommand[SessionControlCommand["RECONFIGURE_SESSION"] = 4] = "RECONFIGURE_SESSION";
})(SessionControlCommand || (SessionControlCommand = {}));
var SelectedVideoParametersTypes;
(function (SelectedVideoParametersTypes) {
    SelectedVideoParametersTypes[SelectedVideoParametersTypes["CODEC_TYPE"] = 1] = "CODEC_TYPE";
    SelectedVideoParametersTypes[SelectedVideoParametersTypes["CODEC_PARAMETERS"] = 2] = "CODEC_PARAMETERS";
    SelectedVideoParametersTypes[SelectedVideoParametersTypes["ATTRIBUTES"] = 3] = "ATTRIBUTES";
    SelectedVideoParametersTypes[SelectedVideoParametersTypes["RTP_PARAMETERS"] = 4] = "RTP_PARAMETERS";
})(SelectedVideoParametersTypes || (SelectedVideoParametersTypes = {}));
var VideoRTPParametersTypes;
(function (VideoRTPParametersTypes) {
    VideoRTPParametersTypes[VideoRTPParametersTypes["PAYLOAD_TYPE"] = 1] = "PAYLOAD_TYPE";
    VideoRTPParametersTypes[VideoRTPParametersTypes["SYNCHRONIZATION_SOURCE"] = 2] = "SYNCHRONIZATION_SOURCE";
    VideoRTPParametersTypes[VideoRTPParametersTypes["MAX_BIT_RATE"] = 3] = "MAX_BIT_RATE";
    VideoRTPParametersTypes[VideoRTPParametersTypes["MIN_RTCP_INTERVAL"] = 4] = "MIN_RTCP_INTERVAL";
    VideoRTPParametersTypes[VideoRTPParametersTypes["MAX_MTU"] = 5] = "MAX_MTU";
})(VideoRTPParametersTypes || (VideoRTPParametersTypes = {}));
var SelectedAudioParametersTypes;
(function (SelectedAudioParametersTypes) {
    SelectedAudioParametersTypes[SelectedAudioParametersTypes["CODEC_TYPE"] = 1] = "CODEC_TYPE";
    SelectedAudioParametersTypes[SelectedAudioParametersTypes["CODEC_PARAMETERS"] = 2] = "CODEC_PARAMETERS";
    SelectedAudioParametersTypes[SelectedAudioParametersTypes["RTP_PARAMETERS"] = 3] = "RTP_PARAMETERS";
    SelectedAudioParametersTypes[SelectedAudioParametersTypes["COMFORT_NOISE"] = 4] = "COMFORT_NOISE";
})(SelectedAudioParametersTypes || (SelectedAudioParametersTypes = {}));
var AudioRTPParametersTypes;
(function (AudioRTPParametersTypes) {
    AudioRTPParametersTypes[AudioRTPParametersTypes["PAYLOAD_TYPE"] = 1] = "PAYLOAD_TYPE";
    AudioRTPParametersTypes[AudioRTPParametersTypes["SYNCHRONIZATION_SOURCE"] = 2] = "SYNCHRONIZATION_SOURCE";
    AudioRTPParametersTypes[AudioRTPParametersTypes["MAX_BIT_RATE"] = 3] = "MAX_BIT_RATE";
    AudioRTPParametersTypes[AudioRTPParametersTypes["MIN_RTCP_INTERVAL"] = 4] = "MIN_RTCP_INTERVAL";
    AudioRTPParametersTypes[AudioRTPParametersTypes["COMFORT_NOISE_PAYLOAD_TYPE"] = 6] = "COMFORT_NOISE_PAYLOAD_TYPE";
})(AudioRTPParametersTypes || (AudioRTPParametersTypes = {}));
function isLegacySRTPOptions(options) {
    return 'srtp' in options;
}
/**
 * @group Camera
 */
export var AudioStreamingCodecType;
(function (AudioStreamingCodecType) {
    AudioStreamingCodecType["PCMU"] = "PCMU";
    AudioStreamingCodecType["PCMA"] = "PCMA";
    AudioStreamingCodecType["AAC_ELD"] = "AAC-eld";
    AudioStreamingCodecType["OPUS"] = "OPUS";
    AudioStreamingCodecType["MSBC"] = "mSBC";
    AudioStreamingCodecType["AMR"] = "AMR";
    AudioStreamingCodecType["AMR_WB"] = "AMR-WB";
})(AudioStreamingCodecType || (AudioStreamingCodecType = {}));
/**
 * @group Camera
 */
export var AudioStreamingSamplerate;
(function (AudioStreamingSamplerate) {
    AudioStreamingSamplerate[AudioStreamingSamplerate["KHZ_8"] = 8] = "KHZ_8";
    AudioStreamingSamplerate[AudioStreamingSamplerate["KHZ_16"] = 16] = "KHZ_16";
    AudioStreamingSamplerate[AudioStreamingSamplerate["KHZ_24"] = 24] = "KHZ_24";
})(AudioStreamingSamplerate || (AudioStreamingSamplerate = {}));
/**
 * @group Camera
 */
export var StreamRequestTypes;
(function (StreamRequestTypes) {
    StreamRequestTypes["RECONFIGURE"] = "reconfigure";
    StreamRequestTypes["START"] = "start";
    StreamRequestTypes["STOP"] = "stop";
})(StreamRequestTypes || (StreamRequestTypes = {}));
/**
 * @group Camera
 */
export class RTPStreamManagement {
    id;
    delegate;
    service;
    stateChangeDelegate;
    requireProxy;
    disableAudioProxy;
    supportedCryptoSuites;
    videoOnly = false;
    supportedRTPConfiguration;
    supportedVideoStreamConfiguration;
    supportedAudioStreamConfiguration;
    /**
     * Each size of the stream's video list no Apple device reads, in the order the list is sent.
     * @private
     */
    unreadVideoResolutions;
    activeConnection;
    activeConnectionClosedListener;
    sessionIdentifier = undefined;
    // The cut of the current session's prepare, which a session's end clears through here. A prepare's own answer clears its cut through the handle its setup
    // holds instead, which is why the late answer of an ended session leaves the cut of the session after it armed.
    prepareCut;
    /**
     * @private
     */
    streamStatus = StreamingStatus.AVAILABLE; // use _updateStreamStatus to update this property
    ipVersion; // ip version for the current session
    selectedConfiguration = ''; // base64 representation of the currently selected configuration
    /**
     * @private
     */
    audioProxy;
    /**
     * @private
     */
    videoProxy;
    /**
     * Answers whether streaming is disabled, when the owner of the operating mode supplies it. Without it, the management reads its own `Active`.
     */
    streamingDisabled;
    /**
     * Every listener the management adds to its service, which it may have adopted, released at its destroy: a management built later over the same service
     * is the only one that answers it.
     */
    listeners = new DisposableStack();
    constructor(id, options, delegate, service, streamingDisabled) {
        this.id = id;
        this.delegate = delegate;
        this.requireProxy = options.proxy || false;
        this.disableAudioProxy = options.disable_audio_proxy || false;
        if (isLegacySRTPOptions(options)) {
            this.supportedCryptoSuites = [
                options.srtp ? SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80 : SRTPCryptoSuites.NONE,
            ];
        }
        else {
            this.supportedCryptoSuites = [...options.supportedCryptoSuites]; // a copy: the options belong to the plugin, and are shared by all streams
        }
        if (this.supportedCryptoSuites.length === 0) {
            this.supportedCryptoSuites.push(SRTPCryptoSuites.NONE);
        }
        if (!options.video) {
            throw new Error('Video parameters cannot be undefined in options');
        }
        if (this.supportedCryptoSuites.length === 1 && this.supportedCryptoSuites[0] === SRTPCryptoSuites.NONE) {
            debug('Client claims it doesn\'t support SRTP. The stream may stop working with future iOS releases.');
        }
        this.supportedRTPConfiguration = encodeSupportedRTPConfiguration(this.supportedCryptoSuites);
        const video = RTPStreamManagement._supportedVideoStreamConfiguration(options.video);
        this.supportedVideoStreamConfiguration = video.value;
        this.unreadVideoResolutions = video.unread;
        this.supportedAudioStreamConfiguration = this._supportedAudioStreamConfiguration(options.audio);
        this.activeConnectionClosedListener = this._handleStopStream.bind(this);
        this.service = service || this.constructService(id);
        this.setupServiceHandlers();
        this.resetSelectedStreamConfiguration();
        this.streamingDisabled = streamingDisabled;
    }
    /**
     * The key a stream's service carries in the camera's service map.
     * @param index - The stream's index.
     * @returns `streamManagement` followed by the index.
     * @private
     */
    static serviceKey(index) {
        return `${SERVICE_KEY_PREFIX}${index}`;
    }
    /**
     * Reconciles the stream services of a restored service map: a stream below the count is adopted from its saved service or created and inserted, and
     * every saved stream whose index is at or past the count is deleted, whatever gaps the saved indexes leave. The map keeps no stream the camera does
     * not run, none at all for a count of 0.
     * @param serviceMap - The camera's service map, changed in place.
     * @param count - The number of streams the camera runs.
     * @param create - Builds a stream's management over its saved service, or over a new one when it is given none.
     * @returns Whether the map changed.
     * @private
     */
    static reconcile(serviceMap, count, create) {
        let modified = false;
        for (let i = 0; i < count; i++) {
            const key = RTPStreamManagement.serviceKey(i);
            const saved = serviceMap[key];
            if (saved) {
                create(i, saved);
            }
            else {
                serviceMap[key] = create(i).getService();
                modified = true;
            }
        }
        // A saved key is a stream's when it is the key of its own index, which is why the walk reads every key the map holds rather than stopping at a gap.
        for (const key of Object.keys(serviceMap)) {
            const index = Number(key.slice(SERVICE_KEY_PREFIX.length));
            if (key.startsWith(SERVICE_KEY_PREFIX) && (index >= count) && (key === RTPStreamManagement.serviceKey(index))) {
                delete serviceMap[key];
                modified = true;
            }
        }
        return modified;
    }
    /**
     * Ends the stream's session: a live session's delegate is told STOP for the stream it prepared, and a stream without one releases what it holds.
     */
    forceStop() {
        if (this.activeConnection) {
            this._handleStopStream();
        }
        else {
            this.handleSessionClosed();
        }
    }
    getService() {
        return this.service;
    }
    handleFactoryReset() {
        // A reset ends a live session first and tells its delegate STOP for the stream it prepared, and no session outlives the reset in use.
        if (this.activeConnection) {
            this._handleStopStream();
        }
        this.resetSelectedStreamConfiguration();
        this.releaseSetupEndpointsAnswers();
        guardedUpdate(this.service.getCharacteristic(Characteristic.Active), true);
    }
    /**
     * Ends a live session, telling its delegate STOP, releases every answer Setup Endpoints holds and then, the session ended, every listener the management
     * added to its service, which a later management may adopt.
     */
    destroy() {
        if (this.activeConnection) {
            this._handleStopStream();
        }
        this.releaseSetupEndpointsAnswers();
        this.listeners.dispose();
    }
    constructService(id) {
        const managementService = new Service.CameraRTPStreamManagement('', id.toString());
        // this service is required only when recording is enabled. We don't really have access to this info here,
        // so we just add the characteristic. Doesn't really hurt.
        managementService.setCharacteristic(Characteristic.Active, true);
        return managementService;
    }
    setupServiceHandlers() {
        if (!this.service.testCharacteristic(Characteristic.Active)) {
            // the active characteristic might not be present on some older configurations.
            this.service.setCharacteristic(Characteristic.Active, true);
        }
        // The release comes before the state-change delegate, whose throw would otherwise leave a disabled stream's answers held.
        const active = this.service.getCharacteristic(Characteristic.Active);
        this.listeners.use(onCharacteristic(active, CharacteristicEventTypes.CHANGE, () => {
            if (this.streamingIsDisabled()) {
                this.releaseSetupEndpointsAnswers();
            }
            this.stateChangeDelegate?.();
        }));
        active.setProps({
            adminOnlyAccess: [Access.WRITE],
        });
        // ensure that configurations are up-to-date and reflected in the characteristic values
        this.service.setCharacteristic(Characteristic.SupportedRTPConfiguration, this.supportedRTPConfiguration);
        this.service.setCharacteristic(Characteristic.SupportedVideoStreamConfiguration, this.supportedVideoStreamConfiguration);
        this.service.setCharacteristic(Characteristic.SupportedAudioStreamConfiguration, this.supportedAudioStreamConfiguration);
        this._updateStreamStatus(StreamingStatus.AVAILABLE); // reset streaming status to available
        const selected = this.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration);
        this.listeners.use(onCharacteristic(selected, CharacteristicEventTypes.GET, (callback) => {
            if (this.streamingIsDisabled(callback)) {
                return;
            }
            callback(null, this.selectedConfiguration);
        }));
        this.listeners.use(onCharacteristic(selected, CharacteristicEventTypes.SET, this._handleSelectedStreamConfigurationWrite.bind(this)));
        // Setup Endpoints is transient and sensitive by its definition: a writer's answer is held for it and served ahead of this listener, which every
        // other read reaches.
        const setupEndpoints = this.service.getCharacteristic(Characteristic.SetupEndpoints);
        this.listeners.use(onCharacteristic(setupEndpoints, CharacteristicEventTypes.GET, (callback) => {
            if (this.streamingIsDisabled(callback)) {
                return;
            }
            callback(null, SETUP_ENDPOINTS_ERROR);
        }));
        this.listeners.use(onCharacteristic(setupEndpoints, CharacteristicEventTypes.SET, (value, callback, _context, connection) => {
            if (!connection) {
                debug('Set event handler for SetupEndpoints cannot be called from plugin. Connection undefined!');
                callback(HAPStatus.INVALID_VALUE_IN_REQUEST);
                return;
            }
            this.handleSetupEndpoints(value, callback, connection);
        }));
    }
    handleSessionClosed() {
        // Every end of a session reaches here, and the cut goes first, ahead of the characteristic updates whose change listeners are a plugin's own.
        clearTimeout(this.prepareCut);
        this.prepareCut = undefined;
        this.resetSelectedStreamConfiguration();
        // The class runs one session at a time. Every answer it holds names this session or a Busy this session caused, and none outlives it.
        this.releaseSetupEndpointsAnswers();
        if (this.activeConnection) {
            this.activeConnection.removeListener(HAPConnectionEvent.CLOSED, this.activeConnectionClosedListener);
            this.activeConnection.setMaxListeners(this.activeConnection.getMaxListeners() - 1);
            this.activeConnection = undefined;
        }
        this._updateStreamStatus(StreamingStatus.AVAILABLE);
        this.sessionIdentifier = undefined;
        this.ipVersion = undefined;
        if (this.videoProxy) {
            this.videoProxy.destroy();
            this.videoProxy = undefined;
        }
        if (this.audioProxy) {
            this.audioProxy.destroy();
            this.audioProxy = undefined;
        }
    }
    // Whether the stream is switched off, by its own Active or with the whole camera. The callback, where one is given, is a read's or a write's of Setup
    // Endpoints or Selected RTP Stream Configuration, and R15 has the accessory refuse each with -70412 in either case.
    streamingIsDisabled(callback) {
        const disabled = this.streamingDisabled
            ? this.streamingDisabled()
            : !this.service.getCharacteristic(Characteristic.Active).value;
        if (disabled && callback) {
            callback(new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE));
        }
        return disabled;
    }
    _handleSelectedStreamConfigurationWrite(value, callback) {
        if (this.streamingIsDisabled(callback)) {
            return;
        }
        // A value that does not decode is the hub's invalid request, answered as one rather than thrown to the characteristic. Each command's parameters are
        // decoded inside its own handler's try, which answers through the stream's callback and ends the session a malformed command names.
        let objects;
        let sessionIdentifier;
        let requestType;
        try {
            objects = tlv.decode(Buffer.from(value, 'base64'));
            const sessionControl = tlv.decode(objects[SelectedRTPStreamConfigurationTypes.SESSION_CONTROL]);
            sessionIdentifier = uuid.unparse(sessionControl[SessionControlTypes.SESSION_IDENTIFIER]);
            requestType = sessionControl[SessionControlTypes.COMMAND].readUInt8(0);
        }
        catch (error) {
            debug('Failed to parse the selected stream configuration: %s', errorMessage(error));
            callback(new UnreadableWriteError());
            return;
        }
        if (sessionIdentifier !== this.sessionIdentifier) {
            debug(`Received unknown session Identifier with request to ${SessionControlCommand[requestType]}`);
            callback(HAPStatus.INVALID_VALUE_IN_REQUEST);
            return;
        }
        this.selectedConfiguration = value;
        // intercept the callback chain to check if an error occurred.
        const streamCallback = (error, writeResponse) => {
            callback(error, writeResponse); // does not support writeResponse, but who knows what comes in the future.
            // A late answer for a session which already ended must leave the session which came after it alone. An END_SESSION's session was closed before its
            // stop was forwarded, which is why a failed start or reconfigure of the current session is the only failure that reaches the stop below.
            if (error && this.sessionIdentifier === sessionIdentifier) {
                // The session is given up, but the delegate may still be streaming for it (it does after a failed
                // reconfigure). The controller's END_SESSION won't reach it anymore, so it is told to stop here.
                try {
                    this._handleStopStream();
                }
                catch (stopError) {
                    debug('Failed to stop the stream after a failed request: %s', errorMessage(stopError));
                }
            }
        };
        switch (requestType) {
            case SessionControlCommand.START_SESSION:
                this._handleStartStream(objects[SelectedRTPStreamConfigurationTypes.SELECTED_VIDEO_PARAMETERS], objects[SelectedRTPStreamConfigurationTypes.SELECTED_AUDIO_PARAMETERS], streamCallback);
                break;
            case SessionControlCommand.RECONFIGURE_SESSION:
                this.handleReconfigureStream(objects[SelectedRTPStreamConfigurationTypes.SELECTED_VIDEO_PARAMETERS], streamCallback);
                break;
            case SessionControlCommand.END_SESSION:
                this._handleStopStream(streamCallback);
                break;
            case SessionControlCommand.RESUME_SESSION:
            case SessionControlCommand.SUSPEND_SESSION:
            default:
                debug(`Unhandled request type ${SessionControlCommand[requestType]}`);
                callback(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
    }
    // The parameters are decoded and parsed inside the try, and the request is forwarded after it, which leaves a delegate's failure to the forward's own answer.
    _handleStartStream(videoParameters, audioParameters, callback) {
        let request;
        try {
            request = this._handleStartStreamInner(tlv.decode(videoParameters), tlv.decode(audioParameters));
        }
        catch (error) {
            debug('Failed to parse stream start request: %s', errorMessage(error));
            callback(new UnreadableWriteError());
            return;
        }
        this.forwardStreamRequest(request, callback);
    }
    _handleStartStreamInner(videoConfiguration, audioConfiguration) {
        // selected video configuration
        // noinspection JSUnusedLocalSymbols
        const videoCodec = videoConfiguration[SelectedVideoParametersTypes.CODEC_TYPE]; // always 0x00 for h264
        const videoParametersTLV = videoConfiguration[SelectedVideoParametersTypes.CODEC_PARAMETERS];
        const videoAttributesTLV = videoConfiguration[SelectedVideoParametersTypes.ATTRIBUTES];
        const videoRTPParametersTLV = videoConfiguration[SelectedVideoParametersTypes.RTP_PARAMETERS];
        // video parameters
        const videoParameters = tlv.decode(videoParametersTLV);
        const h264Profile = videoParameters[VideoCodecParametersTypes.PROFILE_ID].readUInt8(0);
        const h264Level = videoParameters[VideoCodecParametersTypes.LEVEL].readUInt8(0);
        const packetizationMode = videoParameters[VideoCodecParametersTypes.PACKETIZATION_MODE].readUInt8(0);
        const cvoEnabled = videoParameters[VideoCodecParametersTypes.CVO_ENABLED];
        let cvoId;
        if (cvoEnabled && cvoEnabled[0] === VideoCodecCVO.SUPPORTED) {
            cvoId = videoParameters[VideoCodecParametersTypes.CVO_ID].readUInt8(0);
        }
        // video attributes
        const videoAttributes = tlv.decode(videoAttributesTLV);
        const width = videoAttributes[VideoAttributesTypes.IMAGE_WIDTH].readUInt16LE(0);
        const height = videoAttributes[VideoAttributesTypes.IMAGE_HEIGHT].readUInt16LE(0);
        const frameRate = videoAttributes[VideoAttributesTypes.FRAME_RATE].readUInt8(0);
        // video rtp parameters
        const videoRTPParameters = tlv.decode(videoRTPParametersTLV);
        const videoPayloadType = videoRTPParameters[VideoRTPParametersTypes.PAYLOAD_TYPE].readUInt8(0); // 99
        const videoSSRC = videoRTPParameters[VideoRTPParametersTypes.SYNCHRONIZATION_SOURCE].readUInt32LE(0);
        const videoMaximumBitrate = videoRTPParameters[VideoRTPParametersTypes.MAX_BIT_RATE].readUInt16LE(0);
        const videoRTCPInterval = videoRTPParameters[VideoRTPParametersTypes.MIN_RTCP_INTERVAL].readFloatLE(0);
        let maxMTU = this.ipVersion === 'ipv6'
            ? 1228
            : 1378; // default values ipv4: 1378 bytes; ipv6: 1228 bytes
        if (videoRTPParameters[VideoRTPParametersTypes.MAX_MTU]) {
            maxMTU = videoRTPParameters[VideoRTPParametersTypes.MAX_MTU].readUInt16LE(0);
        }
        // selected audio configuration
        const audioCodec = audioConfiguration[SelectedAudioParametersTypes.CODEC_TYPE].readUInt8(0);
        const audioParametersTLV = audioConfiguration[SelectedAudioParametersTypes.CODEC_PARAMETERS];
        const audioRTPParametersTLV = audioConfiguration[SelectedAudioParametersTypes.RTP_PARAMETERS];
        const comfortNoise = !!audioConfiguration[SelectedAudioParametersTypes.COMFORT_NOISE].readUInt8(0);
        // audio parameters
        const audioParameters = tlv.decode(audioParametersTLV);
        const channels = audioParameters[AudioCodecParametersTypes.CHANNEL].readUInt8(0);
        const audioBitrate = audioParameters[AudioCodecParametersTypes.BIT_RATE].readUInt8(0);
        const samplerate = audioParameters[AudioCodecParametersTypes.SAMPLE_RATE].readUInt8(0);
        const rtpPacketTime = audioParameters[AudioCodecParametersTypes.PACKET_TIME].readUInt8(0);
        // audio rtp parameters
        const audioRTPParameters = tlv.decode(audioRTPParametersTLV);
        const audioPayloadType = audioRTPParameters[AudioRTPParametersTypes.PAYLOAD_TYPE].readUInt8(0); // 110
        const audioSSRC = audioRTPParameters[AudioRTPParametersTypes.SYNCHRONIZATION_SOURCE].readUInt32LE(0);
        const audioMaximumBitrate = audioRTPParameters[AudioRTPParametersTypes.MAX_BIT_RATE].readUInt16LE(0);
        const audioRTCPInterval = audioRTPParameters[AudioRTPParametersTypes.MIN_RTCP_INTERVAL].readFloatLE(0);
        const comfortNoisePayloadType = audioRTPParameters[AudioRTPParametersTypes.COMFORT_NOISE_PAYLOAD_TYPE].readUInt8(0); // 13
        if (this.requireProxy) {
            this.videoProxy.setOutgoingPayloadType(videoPayloadType);
            if (!this.disableAudioProxy) {
                this.audioProxy.setOutgoingPayloadType(audioPayloadType);
            }
        }
        const videoInfo = {
            codec: videoCodec.readUInt8(0),
            profile: h264Profile,
            level: h264Level,
            packetizationMode,
            cvoId,
            width,
            height,
            fps: frameRate,
            pt: videoPayloadType,
            ssrc: videoSSRC,
            max_bit_rate: videoMaximumBitrate,
            rtcp_interval: videoRTCPInterval,
            mtu: maxMTU,
        };
        let audioCodecName;
        let samplerateNum;
        switch (audioCodec) {
            case AudioCodecTypes.PCMU:
                audioCodecName = AudioStreamingCodecType.PCMU;
                break;
            case AudioCodecTypes.PCMA:
                audioCodecName = AudioStreamingCodecType.PCMA;
                break;
            case AudioCodecTypes.AAC_ELD:
                audioCodecName = AudioStreamingCodecType.AAC_ELD;
                break;
            case AudioCodecTypes.OPUS:
                audioCodecName = AudioStreamingCodecType.OPUS;
                break;
            case AudioCodecTypes.MSBC:
                audioCodecName = AudioStreamingCodecType.MSBC;
                break;
            case AudioCodecTypes.AMR:
                audioCodecName = AudioStreamingCodecType.AMR;
                break;
            case AudioCodecTypes.AMR_WB:
                audioCodecName = AudioStreamingCodecType.AMR_WB;
                break;
            default:
                throw new Error(`Encountered unknown selected audio codec ${audioCodec}`);
        }
        switch (samplerate) {
            case AudioSamplerate.KHZ_8:
                samplerateNum = 8;
                break;
            case AudioSamplerate.KHZ_16:
                samplerateNum = 16;
                break;
            case AudioSamplerate.KHZ_24:
                samplerateNum = 24;
                break;
            default:
                throw new Error(`Encountered unknown selected audio samplerate ${samplerate}`);
        }
        const audioInfo = {
            codec: audioCodecName,
            channel: channels,
            bit_rate: audioBitrate,
            sample_rate: samplerateNum,
            packet_time: rtpPacketTime,
            pt: audioPayloadType,
            ssrc: audioSSRC,
            max_bit_rate: audioMaximumBitrate,
            rtcp_interval: audioRTCPInterval,
            comfort_pt: comfortNoisePayloadType,
            comfortNoiseEnabled: comfortNoise,
        };
        return {
            sessionID: this.sessionIdentifier,
            type: StreamRequestTypes.START,
            video: videoInfo,
            audio: audioInfo,
        };
    }
    // As a start's: the parameters are decoded and parsed inside the try, and the request is forwarded after it.
    handleReconfigureStream(videoParameters, callback) {
        let request;
        try {
            request = this.parseReconfigureStream(tlv.decode(videoParameters));
        }
        catch (error) {
            debug('Failed to parse stream reconfigure request: %s', errorMessage(error));
            callback(new UnreadableWriteError());
            return;
        }
        this.forwardStreamRequest(request, callback);
    }
    parseReconfigureStream(videoConfiguration) {
        // selected video configuration
        const videoAttributesTLV = videoConfiguration[SelectedVideoParametersTypes.ATTRIBUTES];
        const videoRTPParametersTLV = videoConfiguration[SelectedVideoParametersTypes.RTP_PARAMETERS];
        // video attributes
        const videoAttributes = tlv.decode(videoAttributesTLV);
        const width = videoAttributes[VideoAttributesTypes.IMAGE_WIDTH].readUInt16LE(0);
        const height = videoAttributes[VideoAttributesTypes.IMAGE_HEIGHT].readUInt16LE(0);
        const frameRate = videoAttributes[VideoAttributesTypes.FRAME_RATE].readUInt8(0);
        // video rtp parameters
        const videoRTPParameters = tlv.decode(videoRTPParametersTLV);
        const videoMaximumBitrate = videoRTPParameters[VideoRTPParametersTypes.MAX_BIT_RATE].readUInt16LE(0);
        // seems to be always zero, use default of 0.5
        const videoRTCPInterval = videoRTPParameters[VideoRTPParametersTypes.MIN_RTCP_INTERVAL].readFloatLE(0) || 0.5;
        const reconfiguredVideoInfo = {
            width,
            height,
            fps: frameRate,
            max_bit_rate: videoMaximumBitrate,
            rtcp_interval: videoRTCPInterval,
        };
        return {
            sessionID: this.sessionIdentifier,
            type: StreamRequestTypes.RECONFIGURE,
            video: reconfiguredVideoInfo,
        };
    }
    _handleStopStream(callback) {
        const request = {
            sessionID: this.sessionIdentifier, // save sessionIdentifier before handleSessionClosed is called
            type: StreamRequestTypes.STOP,
        };
        this.handleSessionClosed();
        this.forwardStreamRequest(request, callback);
    }
    /* A stream request that answers a write answers it once, through a local answer, whichever comes first of the delegate's callback and its failure. A
     * throw, or the rejection of a promise the delegate returns before it calls back, is logged and answers the write with a communication failure, and the
     * write's handler then ends a failed start or reconfigure with a STOP. A failure after the delegate's answer is logged alone, and the answer stands. The
     * delegate's callback keeps its own once, which throws at a second call as the write's callback does. A stop at a closed connection or a teardown
     * answers no write, and callDelegate logs its failure alone.
     */
    forwardStreamRequest(request, callback) {
        const failure = `CameraStreamingDelegate failed to handle a ${request.type} stream request`;
        if (!callback) {
            callDelegate(() => this.delegate.handleStreamRequest(request, () => undefined), failure);
            return;
        }
        let answered = false;
        const answer = (error) => {
            if (!answered) {
                answered = true;
                callback(error);
            }
        };
        callDelegate(() => this.delegate.handleStreamRequest(request, once((error) => answer(error))), failure, (failed, error) => {
            logDelegateFailure(failed, error);
            answer(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        });
    }
    handleSetupEndpoints(value, callback, connection) {
        if (this.streamingIsDisabled(callback)) {
            return;
        }
        let request;
        try {
            // parse and check every field before changing any state, so a malformed request can't leave the stream stuck as busy
            request = decodeSetupEndpointsRequest(value);
        }
        catch (error) {
            debug('Failed to parse SetupEndpoints request: %s', errorMessage(error));
            callback(new UnreadableWriteError());
            return;
        }
        const { sessionIdentifier, controllerAddress, videoSRTPParameters, audioSRTPParameters } = request;
        if (this.streamStatus !== StreamingStatus.AVAILABLE) {
            callback(undefined, encodeSetupEndpointsResponse({ status: SetupEndpointsStatus.BUSY, sessionIdentifier }));
            return;
        }
        assert(this.activeConnection == null, 'Found non-nil `activeConnection` when trying to setup streaming endpoints, even though streamStatus is reported to be AVAILABLE!');
        this.activeConnection = connection;
        this.activeConnection.setMaxListeners(this.activeConnection.getMaxListeners() + 1);
        this.activeConnection.on(HAPConnectionEvent.CLOSED, this.activeConnectionClosedListener);
        this.sessionIdentifier = sessionIdentifier;
        this._updateStreamStatus(StreamingStatus.IN_USE);
        // The keys and salts are secrets and a debug log is often shared in public, which is why the line names each one's length and never its bytes.
        debug('Session: ', sessionIdentifier, '\nControllerAddress: ', controllerAddress.address, '\nVideoPort: ', controllerAddress.videoRTPPort, '\nAudioPort: ', controllerAddress.audioRTPPort, '\nVideo Crypto: ', videoSRTPParameters.cryptoSuite, '\nVideo Master Key Length: ', videoSRTPParameters.masterKey.length, '\nVideo Master Salt Length: ', videoSRTPParameters.masterSalt.length, '\nAudio Crypto: ', audioSRTPParameters.cryptoSuite, '\nAudio Master Key Length: ', audioSRTPParameters.masterKey.length, '\nAudio Master Salt Length: ', audioSRTPParameters.masterSalt.length);
        const prepareRequest = {
            sessionID: sessionIdentifier,
            sourceAddress: connection.localAddress,
            targetAddress: controllerAddress.address,
            addressVersion: controllerAddress.addressVersion,
            video: {
                port: controllerAddress.videoRTPPort,
                srtpCryptoSuite: videoSRTPParameters.cryptoSuite,
                srtp_key: videoSRTPParameters.masterKey,
                srtp_salt: videoSRTPParameters.masterSalt,
            },
            audio: {
                port: controllerAddress.audioRTPPort,
                srtpCryptoSuite: audioSRTPParameters.cryptoSuite,
                srtp_key: audioSRTPParameters.masterKey,
                srtp_salt: audioSRTPParameters.masterSalt,
            },
        };
        const promises = [];
        // kept in local variables, as the fields are cleared, or belong to the next session, once this session ended
        let videoProxy;
        let audioProxy;
        if (this.requireProxy) {
            try {
                prepareRequest.targetAddress = connection.getLocalAddress(controllerAddress.addressVersion); // ip versions must be the same
            }
            catch (error) {
                // the stream is marked as in use by now: free it and answer, or it stays blocked until the connection closes
                debug(`Could not find the local address for the RTP proxy: ${errorMessage(error)}`);
                this.handleSessionClosed();
                callback(error instanceof Error
                    ? error
                    : new Error(String(error)));
                return;
            }
            this.videoProxy = videoProxy = new RTPProxy({
                outgoingAddress: controllerAddress.address,
                outgoingPort: controllerAddress.videoRTPPort,
                outgoingSSRC: crypto.randomBytes(4).readUInt32LE(0), // videoSSRC
                disabled: false,
            });
            promises.push(videoProxy.setup());
            if (!this.disableAudioProxy) {
                this.audioProxy = audioProxy = new RTPProxy({
                    outgoingAddress: controllerAddress.address,
                    outgoingPort: controllerAddress.audioRTPPort,
                    outgoingSSRC: crypto.randomBytes(4).readUInt32LE(0), // audioSSRC
                    disabled: this.videoOnly,
                });
                promises.push(audioProxy.setup());
            }
        }
        Promise.all(promises).then(() => {
            if (this.sessionIdentifier !== sessionIdentifier) {
                // The session ended while the proxy sockets were being bound (e.g. the connection closed), which closed its
                // proxies. The delegate must not prepare a stream nobody waits for.
                debug('Not preparing the stream for session %s which is not the current session anymore', sessionIdentifier);
                callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                return;
            }
            if (videoProxy) {
                prepareRequest.video.proxy_rtp = videoProxy.incomingRTPPort();
                prepareRequest.video.proxy_rtcp = videoProxy.incomingRTCPPort();
            }
            if (audioProxy) {
                prepareRequest.audio.proxy_rtp = audioProxy.incomingRTPPort();
                prepareRequest.audio.proxy_rtcp = audioProxy.incomingRTCPPort();
            }
            // The write is answered once, through this local answer alone, whichever comes first of the delegate's callback and its failure. The write's own
            // callback throws at a second call, which would land in the delegate's callback.
            let answered = false;
            const answer = (...answerArguments) => {
                if (!answered) {
                    answered = true;
                    callback(...answerArguments);
                }
            };
            /* The cut ends a session whose delegate has not answered its prepare once Accessory has answered the hub's write as timed out: it closes the session
             * and tells the delegate STOP. It never answers the write, which Accessory's own timer answers with its timeout warning, and it fires only while the
             * write is unanswered and its session current. Each of its clears removes a cut whose check would read false: the prepare's answer and failure clear
             * it through this handle, and a session's end through the stream's field.
             */
            const cut = setTimeout(() => {
                if (!answered && (this.sessionIdentifier === sessionIdentifier)) {
                    debug('The delegate did not prepare the stream of session %s before the write timed out, and the session ends.', sessionIdentifier);
                    this._handleStopStream();
                }
            }, CHARACTERISTIC_TIMEOUT_WARNING + CHARACTERISTIC_TIMEOUT_AFTER_WARNING).unref();
            this.prepareCut = cut;
            const prepared = (error, response) => {
                clearTimeout(cut);
                if (this.sessionIdentifier !== sessionIdentifier) {
                    // The session ended while the delegate was preparing it (the connection closed, or the cut ended it), and another one may have started since.
                    // This answer must not touch that one. A success leaves the delegate streaming for the ended session, which it is told to stop once this
                    // callback has returned.
                    debug('Ignoring the PrepareStream response for session %s which is not the current session anymore', sessionIdentifier);
                    answer(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                    if (!error && response) {
                        queueMicrotask(() => this.forwardStreamRequest({ sessionID: sessionIdentifier, type: StreamRequestTypes.STOP }));
                    }
                    return;
                }
                if (error || !response) {
                    debug(`PrepareStream request encountered an error: ${error ? error.message : undefined}`);
                    this.handleSessionClosed();
                    // an answer with neither an error nor a response must not tell the controller that the setup worked
                    answer(error ?? HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                }
                else {
                    try {
                        this.generateSetupEndpointResponse(connection, sessionIdentifier, prepareRequest, response, answer);
                    }
                    catch (error) {
                        // the delegate usually calls back asynchronously, so nothing up the stack would catch this
                        debug(`Failed to build the SetupEndpoints response from the PrepareStreamResponse: ${errorMessage(error)}`);
                        this.handleSessionClosed();
                        answer(error instanceof Error
                            ? error
                            : new Error(String(error)));
                    }
                }
            };
            // A throw from the delegate, or the rejection of a promise it returns before it calls back, fails the prepare at once: the session closes with no
            // STOP and the write is answered with the failure. A failure after the delegate's answer is logged alone, and the session stays as the answer left it.
            callDelegate(() => this.delegate.prepareStream(prepareRequest, once(prepared)), 'CameraStreamingDelegate failed to prepare a stream', (failure, error) => {
                logDelegateFailure(failure, error);
                if (answered) {
                    return;
                }
                clearTimeout(cut);
                if (this.sessionIdentifier === sessionIdentifier) {
                    this.handleSessionClosed();
                }
                answer(error instanceof Error
                    ? error
                    : new Error(String(error)));
            });
        }).catch((error) => {
            debug(`RTP proxy setup failed: ${errorMessage(error)}`);
            // As above: the answer for a session that is no longer current leaves the current session alone.
            if (this.sessionIdentifier !== sessionIdentifier) {
                callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                return;
            }
            this.handleSessionClosed();
            callback(error);
        });
    }
    generateSetupEndpointResponse(connection, identifier, request, response, callback) {
        let address;
        let addressVersion = request.addressVersion;
        let videoPort;
        let audioPort;
        let videoCryptoSuite;
        let videoSRTPKey;
        let videoSRTPSalt;
        let audioCryptoSuite;
        let audioSRTPKey;
        let audioSRTPSalt;
        let videoSSRC;
        let audioSSRC;
        if (!this.videoOnly && !response.audio) {
            throw new Error('Audio was enabled but not supplied in PrepareStreamResponse!');
        }
        // Provide default values if audio was not supplied
        const audio = response.audio || {
            port: request.audio.port,
            ssrc: CameraController.generateSynchronisationSource(),
            srtp_key: request.audio.srtp_key,
            srtp_salt: request.audio.srtp_salt,
        };
        if (!this.requireProxy) {
            const videoInfo = response.video;
            const audioInfo = audio;
            if (response.addressOverride) {
                addressVersion = net.isIPv4(response.addressOverride)
                    ? 'ipv4'
                    : 'ipv6';
                address = response.addressOverride;
            }
            else {
                address = connection.getLocalAddress(addressVersion);
            }
            if (request.addressVersion !== addressVersion) {
                throw new Error(`Incoming and outgoing ip address versions must match! Expected ${request.addressVersion} but got ${addressVersion}`);
            }
            videoPort = videoInfo.port;
            audioPort = audioInfo.port;
            if (request.video.srtpCryptoSuite !== SRTPCryptoSuites.NONE
                && (videoInfo.srtp_key === undefined || videoInfo.srtp_salt === undefined)) {
                throw new Error('SRTP was selected for the prepared video stream, but no \'srtp_key\' or \'srtp_salt\' was specified!');
            }
            if (request.audio.srtpCryptoSuite !== SRTPCryptoSuites.NONE
                && (audioInfo.srtp_key === undefined || audioInfo.srtp_salt === undefined)) {
                throw new Error('SRTP was selected for the prepared audio stream, but no \'srtp_key\' or \'srtp_salt\' was specified!');
            }
            videoCryptoSuite = request.video.srtpCryptoSuite;
            videoSRTPKey = videoInfo.srtp_key || Buffer.alloc(0); // key and salt are zero-length for cryptoSuite = NONE
            videoSRTPSalt = videoInfo.srtp_salt || Buffer.alloc(0);
            audioCryptoSuite = request.audio.srtpCryptoSuite;
            audioSRTPKey = audioInfo.srtp_key || Buffer.alloc(0); // key and salt are zero-length for cryptoSuite = NONE
            audioSRTPSalt = audioInfo.srtp_salt || Buffer.alloc(0);
            videoSSRC = videoInfo.ssrc;
            audioSSRC = audioInfo.ssrc;
        }
        else {
            const videoInfo = response.video;
            address = connection.getLocalAddress(request.addressVersion);
            videoCryptoSuite = SRTPCryptoSuites.NONE;
            videoSRTPKey = Buffer.alloc(0);
            videoSRTPSalt = Buffer.alloc(0);
            audioCryptoSuite = SRTPCryptoSuites.NONE;
            audioSRTPKey = Buffer.alloc(0);
            audioSRTPSalt = Buffer.alloc(0);
            this.videoProxy.setIncomingPayloadType(videoInfo.proxy_pt);
            this.videoProxy.setServerAddress(videoInfo.proxy_server_address);
            this.videoProxy.setServerRTPPort(videoInfo.proxy_server_rtp);
            this.videoProxy.setServerRTCPPort(videoInfo.proxy_server_rtcp);
            videoPort = this.videoProxy.outgoingLocalPort();
            videoSSRC = this.videoProxy.outgoingSSRC;
            if (!response.audio) {
                // a camera without audio (videoOnly) has no audio source to proxy: answer with the defaults, as without a proxy
                audioPort = audio.port;
                audioSSRC = audio.ssrc;
            }
            else if (!this.disableAudioProxy) {
                const audioInfo = response.audio;
                this.audioProxy.setIncomingPayloadType(audioInfo.proxy_pt);
                this.audioProxy.setServerAddress(audioInfo.proxy_server_address);
                this.audioProxy.setServerRTPPort(audioInfo.proxy_server_rtp);
                this.audioProxy.setServerRTCPPort(audioInfo.proxy_server_rtcp);
                audioPort = this.audioProxy.outgoingLocalPort();
                audioSSRC = this.audioProxy.outgoingSSRC;
            }
            else {
                const audioInfo = response.audio;
                audioPort = audioInfo.port;
                audioSSRC = audioInfo.ssrc;
            }
        }
        this.ipVersion = addressVersion; // we need to save this in order to calculate some default mtu values later
        // A prepare that settles while streaming is disabled holds no answer: its writer's read is refused as every read while disabled is, and no answer
        // carrying the accessory's keys outlives the release the disable ran. The force-stop it queues ends the session, whose slot would otherwise stay in use
        // until its connection closes, and runs a microtask later so the delegate's prepare callback returns before its STOP arrives.
        if (this.streamingIsDisabled()) {
            callback();
            queueMicrotask(() => this.forceStop());
            return;
        }
        callback(undefined, encodeSetupEndpointsResponse({
            status: SetupEndpointsStatus.SUCCESS,
            sessionIdentifier: identifier,
            accessoryAddress: {
                addressVersion,
                address,
                videoRTPPort: videoPort,
                audioRTPPort: audioPort,
            },
            videoSRTPParameters: {
                cryptoSuite: videoCryptoSuite,
                masterKey: videoSRTPKey,
                masterSalt: videoSRTPSalt,
            },
            audioSRTPParameters: {
                cryptoSuite: audioCryptoSuite,
                masterKey: audioSRTPKey,
                masterSalt: audioSRTPSalt,
            },
            videoSSRC,
            audioSSRC,
        }));
    }
    _updateStreamStatus(status) {
        this.streamStatus = status;
        guardedUpdate(this.service.getCharacteristic(Characteristic.StreamingStatus), tlv.encode(StreamingStatusTypes.STATUS, this.streamStatus).toString('base64'));
    }
    /* The Supported Video Stream Configuration value, and each size of it no Apple device reads. A list whose Video Codec Configuration fits the bytes a device
     * reads is sent in the plugin's order, and a longer one leads with the sizes a device selects, which readableOrder puts first.
     */
    static _supportedVideoStreamConfiguration(videoOptions) {
        if (!videoOptions.codec) {
            throw new Error('Video codec cannot be undefined');
        }
        if (!videoOptions.resolutions) {
            throw new Error('Video resolutions cannot be undefined');
        }
        let codecParameters = tlv.encode(VideoCodecParametersTypes.PROFILE_ID, videoOptions.codec.profiles, VideoCodecParametersTypes.LEVEL, videoOptions.codec.levels, VideoCodecParametersTypes.PACKETIZATION_MODE, VideoCodecPacketizationMode.NON_INTERLEAVED);
        if (videoOptions.cvoId != null) {
            codecParameters = Buffer.concat([
                codecParameters,
                tlv.encode(VideoCodecParametersTypes.CVO_ENABLED, VideoCodecCVO.SUPPORTED, VideoCodecParametersTypes.CVO_ID, videoOptions.cvoId),
            ]);
        }
        let video = encodeVideoCodecConfiguration(VideoCodecType.H264, codecParameters, videoOptions.resolutions);
        if (video.value.length > VIDEO_CODEC_CONFIGURATION_READ_LENGTH) {
            video = encodeVideoCodecConfiguration(VideoCodecType.H264, codecParameters, readableOrder(videoOptions.resolutions));
        }
        return {
            unread: video.unread,
            value: tlv.encode(SupportedVideoStreamConfigurationTypes.VIDEO_CODEC_CONFIGURATION, video.value).toString('base64'),
        };
    }
    checkForLegacyAudioCodecRepresentation(codecs) {
        const codecMap = {};
        for (const codec of codecs.slice()) {
            const previous = codecMap[codec.type];
            if (previous) {
                if (typeof previous.samplerate === 'number') {
                    previous.samplerate = [previous.samplerate];
                }
                previous.samplerate = previous.samplerate.concat(codec.samplerate);
                const index = codecs.indexOf(codec);
                if (index >= 0) {
                    codecs.splice(index, 1);
                }
            }
            else {
                codecMap[codec.type] = codec;
            }
        }
    }
    _supportedAudioStreamConfiguration(audioOptions) {
        // Only AAC-ELD and OPUS are accepted by iOS currently, and we need to give it something it will accept
        // for it to start the video stream.
        const comfortNoise = audioOptions && !!audioOptions.comfort_noise;
        // Copies of the list and of its entries: both are changed below, and the options belong to the plugin.
        // They are also shared by all streams of a camera, so a codec added for one stream would be real for the next.
        const supportedCodecs = (audioOptions?.codecs ?? []).map(codec => ({ ...codec }));
        this.checkForLegacyAudioCodecRepresentation(supportedCodecs);
        if (supportedCodecs.length === 0) { // Fake a Codec if we haven't got anything
            debug('Client doesn\'t support any audio codec that HomeKit supports.');
            this.videoOnly = true;
            supportedCodecs.push({
                type: AudioStreamingCodecType.OPUS, // Opus @16K required by Apple Watch AFAIK
                samplerate: [AudioStreamingSamplerate.KHZ_16, AudioStreamingSamplerate.KHZ_24], // 16 and 24 must be supported
            });
        }
        const codecConfigurations = supportedCodecs.map((codec) => {
            let type;
            switch (codec.type) {
                case AudioStreamingCodecType.OPUS:
                    type = AudioCodecTypes.OPUS;
                    break;
                case AudioStreamingCodecType.AAC_ELD:
                    type = AudioCodecTypes.AAC_ELD;
                    break;
                case AudioStreamingCodecType.PCMA:
                    type = AudioCodecTypes.PCMA;
                    break;
                case AudioStreamingCodecType.PCMU:
                    type = AudioCodecTypes.PCMU;
                    break;
                case AudioStreamingCodecType.MSBC:
                    type = AudioCodecTypes.MSBC;
                    break;
                case AudioStreamingCodecType.AMR:
                    type = AudioCodecTypes.AMR;
                    break;
                case AudioStreamingCodecType.AMR_WB:
                    type = AudioCodecTypes.AMR_WB;
                    break;
                default:
                    throw new Error(`Unsupported codec: ${codec.type}`);
            }
            const providedSamplerates = (typeof codec.samplerate === 'number'
                ? [codec.samplerate]
                : codec.samplerate).map((rate) => {
                let samplerate;
                switch (rate) {
                    case AudioStreamingSamplerate.KHZ_8:
                        samplerate = AudioSamplerate.KHZ_8;
                        break;
                    case AudioStreamingSamplerate.KHZ_16:
                        samplerate = AudioSamplerate.KHZ_16;
                        break;
                    case AudioStreamingSamplerate.KHZ_24:
                        samplerate = AudioSamplerate.KHZ_24;
                        break;
                    default:
                        console.log('Unsupported sample rate: ', codec.samplerate);
                        samplerate = -1;
                }
                return samplerate;
            }).filter(rate => rate !== -1);
            if (providedSamplerates.length === 0) {
                throw new Error('Audio samplerate cannot be empty!');
            }
            const audioParameters = tlv.encode(AudioCodecParametersTypes.CHANNEL, Math.max(1, codec.audioChannels || 1), AudioCodecParametersTypes.BIT_RATE, codec.bitrate || AudioBitrate.VARIABLE, AudioCodecParametersTypes.SAMPLE_RATE, providedSamplerates);
            return tlv.encode(AudioCodecConfigurationTypes.CODEC_TYPE, type, AudioCodecConfigurationTypes.CODEC_PARAMETERS, audioParameters);
        });
        return tlv.encode(SupportedAudioStreamConfigurationTypes.AUDIO_CODEC_CONFIGURATION, codecConfigurations, SupportedAudioStreamConfigurationTypes.COMFORT_NOISE_SUPPORT, comfortNoise ? 1 : 0).toString('base64');
    }
    // Releases the Setup Endpoints answer every connection holds, at each boundary that ends or bounds the answers a session made.
    releaseSetupEndpointsAnswers() {
        this.service.getCharacteristic(Characteristic.SetupEndpoints).releaseTransientAnswers();
    }
    resetSelectedStreamConfiguration() {
        this.selectedConfiguration = tlv.encode(SelectedRTPStreamConfigurationTypes.SESSION_CONTROL, tlv.encode(SessionControlTypes.COMMAND, SessionControlCommand.SUSPEND_SESSION)).toString('base64');
        guardedUpdate(this.service.getCharacteristic(Characteristic.SelectedRTPStreamConfiguration), this.selectedConfiguration);
    }
    /**
     * @private
     */
    serialize() {
        return {
            id: this.id,
            active: !!this.service.getCharacteristic(Characteristic.Active).value,
        };
    }
    /**
     * @private
     */
    deserialize(serialized) {
        assert(serialized.id === this.id, `Tried to initialize RTPStreamManagement ${this.id} with data from management with id ${serialized.id}!`);
        guardedUpdate(this.service.getCharacteristic(Characteristic.Active), serialized.active);
    }
    /**
     * @private
     */
    setupStateChangeDelegate(delegate) {
        this.stateChangeDelegate = delegate;
    }
}
//# sourceMappingURL=RTPStreamManagement.js.map