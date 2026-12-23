import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import createDebug from 'debug';
import { CharacteristicWarningType } from './Accessory.js';
import { HAPStatus } from './HAPServer.js';
import { clone } from './util/clone.js';
import { printDeclarationWarning } from './util/declarationWarning.js';
import { errorMessage, errorStack } from './util/errors.js';
import { HAPConnectionEvent } from './util/eventedhttp.js';
import { lendListenerReport } from './util/guardedUpdate.js';
import { HapStatusError } from './util/hapStatusError.js';
import { once } from './util/once.js';
import { extractHAPStatusFromError, formatOutgoingCharacteristicValue, isIntegerNumericFormat, isNumericFormat, isUnsignedNumericFormat, numericLowerBound, numericUpperBound, } from './util/request-util.js';
import { UnreadableWriteError } from './util/unreadableWriteError.js';
import { BASE_UUID, toShortForm } from './util/uuid.js';
import { lendGuardInstall } from './util/valueGuard.js';
const debug = createDebug('HAP-NodeJS:Characteristic');
// The sentence a change listener's throw under a guarded update is reported under, in the words the read and write handlers' failures use.
const CHANGE_LISTENER_FAILURE = 'Unhandled error thrown inside change listener for characteristic';
/* The whole steps a range holds. A range that divides into a whole number of steps, every whole range over a step of one among them, is that number as it
 * stands. Any other has its floating point error rounded away before it is rounded down, because (0.3 - 0) / 0.1 comes out as 2.9999999999999996, which is
 * three whole steps and not two...that rounding takes a string round trip, the slow part of validating a value, and the common case never needs it.
 */
function wholeSteps(range, step) {
    const steps = range / step;
    return Number.isInteger(steps)
        ? steps
        : Math.floor(Number.parseFloat(steps.toFixed(9)));
}
/**
 * @group Characteristic
 */
export var Formats;
(function (Formats) {
    Formats["BOOL"] = "bool";
    /**
     * Signed 32-bit integer
     */
    Formats["INT"] = "int";
    /**
     * Signed 64-bit floating point
     */
    Formats["FLOAT"] = "float";
    /**
     * String encoded in utf8
     */
    Formats["STRING"] = "string";
    /**
     * Unsigned 8-bit integer.
     */
    Formats["UINT8"] = "uint8";
    /**
     * Unsigned 16-bit integer.
     */
    Formats["UINT16"] = "uint16";
    /**
     * Unsigned 32-bit integer.
     */
    Formats["UINT32"] = "uint32";
    /**
     * Unsigned 64-bit integer.
     */
    Formats["UINT64"] = "uint64";
    /**
     * Data is base64 encoded string.
     */
    Formats["DATA"] = "data";
    /**
     * Base64 encoded tlv8 string.
     */
    Formats["TLV8"] = "tlv8";
})(Formats || (Formats = {}));
/**
 * @group Characteristic
 */
export var Units;
(function (Units) {
    /**
     * Celsius is the only temperature unit in the HomeKit Accessory Protocol.
     * Unit conversion is always done on the client side e.g. on the iPhone in the Home App depending on
     * the configured unit on the device itself.
     */
    Units["CELSIUS"] = "celsius";
    Units["PERCENTAGE"] = "percentage";
    Units["ARC_DEGREE"] = "arcdegrees";
    Units["LUX"] = "lux";
    Units["SECONDS"] = "seconds";
})(Units || (Units = {}));
/**
 * @group Characteristic
 */
export var Perms;
(function (Perms) {
    Perms["PAIRED_READ"] = "pr";
    Perms["PAIRED_WRITE"] = "pw";
    Perms["NOTIFY"] = "ev";
    // eslint-disable-next-line ts/no-duplicate-enum-values
    Perms["EVENTS"] = "ev";
    Perms["ADDITIONAL_AUTHORIZATION"] = "aa";
    Perms["TIMED_WRITE"] = "tw";
    Perms["HIDDEN"] = "hd";
    Perms["WRITE_RESPONSE"] = "wr";
})(Perms || (Perms = {}));
/**
 * The wire values of {@link Perms}, as a runtime lookup. It lives beside the enum: a permission added to the enum above must be added here as well.
 * `EVENTS` is an alias of `NOTIFY` and shares its value, hence is not listed.
 */
const VALID_PERMS = new Set([
    Perms.PAIRED_READ,
    Perms.PAIRED_WRITE,
    Perms.NOTIFY,
    Perms.ADDITIONAL_AUTHORIZATION,
    Perms.TIMED_WRITE,
    Perms.HIDDEN,
    Perms.WRITE_RESPONSE,
]);
/**
 * Checks that a value is a well-formed permissions array: a non-empty array in which every entry is one of the {@link Perms} wire values.
 *
 * HomeKit rejects an accessory whose characteristics carry anything else, so {@link Characteristic.setProps} reports a failing array through the
 * characteristic warning channel and the accessory database excludes bridged accessories that fail it.
 *
 * @param perms - the value to check.
 * @returns true if the value is a permissions array HomeKit accepts.
 *
 * @private
 */
export function isValidPerms(perms) {
    if (!Array.isArray(perms) || perms.length === 0) {
        return false;
    }
    // for...of iteration surfaces the holes of a sparse array as undefined, which Array.prototype.every would silently skip. A hole survives JSON
    // serialization as null, the exact malformed entry this check exists to reject.
    for (const permission of perms) {
        if (typeof permission !== 'string' || !VALID_PERMS.has(permission)) {
            return false;
        }
    }
    return true;
}
/**
 * Formats a permissions value for a diagnostic message without ever throwing. `JSON.stringify` is not total over unknown input (a bigint or a cyclic
 * entry raises a `TypeError`), and a diagnostic must never become the failure it reports, so anything the JSON form cannot render falls back to
 * `util.inspect`, which renders any value.
 *
 * @param perms - the value to format.
 * @returns a human-readable rendering of the value.
 *
 * @private
 */
export function describePerms(perms) {
    try {
        return JSON.stringify(perms) ?? String(perms);
    }
    catch {
        return inspect(perms);
    }
}
/**
 * Describes the abstract access to a {@link Characteristic}.
 * It abstracts the more granular access described by {@link Perms}.
 *
 * It is used in {@link CharacteristicProps.adminOnlyAccess}.
 *
 * @group Characteristic
 */
export var Access;
(function (Access) {
    Access[Access["READ"] = 0] = "READ";
    Access[Access["WRITE"] = 1] = "WRITE";
    Access[Access["NOTIFY"] = 2] = "NOTIFY";
})(Access || (Access = {}));
/**
 * @group Characteristic
 */
export var ChangeReason;
(function (ChangeReason) {
    /**
     * Reason used when HomeKit writes a value or the API user calls {@link Characteristic.setValue}.
     */
    ChangeReason["WRITE"] = "write";
    /**
     * Reason used when the API user calls the method {@link Characteristic.updateValue}.
     */
    ChangeReason["UPDATE"] = "update";
    /**
     * Used when HomeKit reads a value or the API user calls the deprecated method `Characteristic.getValue`.
     */
    ChangeReason["READ"] = "read";
    /**
     * Used when call to {@link Characteristic.sendEventNotification} was made.
     */
    ChangeReason["EVENT"] = "event";
})(ChangeReason || (ChangeReason = {}));
/**
 * @group Characteristic
 */
export var CharacteristicEventTypes;
(function (CharacteristicEventTypes) {
    /**
     * This event is thrown when a HomeKit controller wants to read the current value of the characteristic.
     * The event handler should call the supplied callback as fast as possible.
     *
     * HAP-NodeJS will complain about slow running get handlers after 3 seconds and terminate the request after 10 seconds.
     */
    CharacteristicEventTypes["GET"] = "get";
    /**
     * This event is thrown when a HomeKit controller wants to write a new value to the characteristic.
     * The event handler should call the supplied callback as fast as possible.
     *
     * HAP-NodeJS will complain about slow running set handlers after 3 seconds and terminate the request after 10 seconds.
     */
    CharacteristicEventTypes["SET"] = "set";
    /**
     * Emitted after a new value is set for the characteristic.
     * The new value can be set via a request by a HomeKit controller or via an API call.
     *
     * A listener that throws stops the listeners after it. Its throw from an update HAP-NodeJS makes itself is reported as the characteristic's warning
     * and reaches no caller, and its throw from a plugin's own update reaches that update's caller.
     */
    CharacteristicEventTypes["CHANGE"] = "change";
    /**
     * @private
     */
    CharacteristicEventTypes["SUBSCRIBE"] = "subscribe";
    /**
     * @private
     */
    CharacteristicEventTypes["UNSUBSCRIBE"] = "unsubscribe";
    /**
     * @private
     */
    CharacteristicEventTypes["CHARACTERISTIC_WARNING"] = "characteristic-warning";
    /**
     * Emitted when {@link Characteristic.setProps} was called, so the configuration number can follow a change of the properties.
     * @private
     */
    CharacteristicEventTypes["CHARACTERISTIC_CONFIGURATION_CHANGE"] = "characteristic-configurationChange";
})(CharacteristicEventTypes || (CharacteristicEventTypes = {}));
/**
 * @group Characteristic
 */
class ValidValuesIterable {
    props;
    constructor(props) {
        assert(isNumericFormat(props.format), `Cannot instantiate valid values iterable when format is not numeric. Found ${props.format}`);
        this.props = props;
    }
    *[Symbol.iterator]() {
        if (this.props.validValues) {
            for (const value of this.props.validValues) {
                yield value;
            }
        }
        else {
            let min = 0; // default is zero for all the uint types
            let max;
            let stepValue = 1;
            if (this.props.validValueRanges) {
                min = this.props.validValueRanges[0];
                max = this.props.validValueRanges[1];
            }
            else if (this.props.minValue != null && this.props.maxValue != null) {
                min = this.props.minValue;
                max = this.props.maxValue;
                if (this.props.minStep != null) {
                    stepValue = this.props.minStep;
                }
            }
            else if (isUnsignedNumericFormat(this.props.format)) {
                max = numericUpperBound(this.props.format);
            }
            else {
                throw new Error(`Could not find valid iterator strategy for props: ${JSON.stringify(this.props)}`);
            }
            if (!(stepValue > 0)) {
                stepValue = 1; // a step of zero or less would never reach the maximum
            }
            // Counted in whole steps, and rounded: adding 0.1 again and again drifts (0.30000000000000004, ...)
            // and ends at 0.9999999999999999, one step short of a maximum of 1.
            const steps = wholeSteps(max - min, stepValue);
            for (let i = 0; i <= steps; i++) {
                yield Number.parseFloat((min + i * stepValue).toFixed(9));
            }
        }
    }
}
function maxWithUndefined(a, b) {
    if (a == null) {
        return b;
    }
    else if (b == null) {
        return a;
    }
    else {
        return Math.max(a, b);
    }
}
function minWithUndefined(a, b) {
    if (a == null) {
        return b;
    }
    else if (b == null) {
        return a;
    }
    else {
        return Math.min(a, b);
    }
}
/* The types whose value states a camera's configuration, which the hashed representation writes where it writes `null` for every other value: a hub
 * learns a camera's capabilities and its stream tiers from these values alone. A change to one must raise the configuration number as a change to a
 * service does. Each is named by its class on `Characteristic` and read at the call, since the generated definitions attach the classes after this module
 * loads, and the names are held to the class's own: a misspelled one fails the compile.
 */
const CONFIGURATION_VALUE_TYPES = [
    'CameraCapabilitiesData',
    'SupportedVideoStreamTiers',
    'SupportedAudioStreamTiers',
    'WebRTCSupportedVideoStreamTiers',
    'WebRTCSupportedAudioStreamTiers',
];
/**
 * Characteristic represents a particular typed variable that can be assigned to a Service. For instance, a
 * "Hue" Characteristic might store a 'float' value of type 'arcdegrees'. You could add the Hue Characteristic
 * to a {@link Service} in order to store that value. A particular Characteristic is distinguished from others by its
 * UUID. HomeKit provides a set of known Characteristic UUIDs defined in CharacteristicDefinitions.ts along with a
 * corresponding concrete subclass.
 *
 * You can also define custom Characteristics by providing your own UUID. Custom Characteristics can be added
 * to any native or custom Services, but Siri will likely not be able to work with these.
 *
 * @group Characteristic
 */
export class Characteristic extends EventEmitter {
    // Pattern below is for automatic detection of the section of defined characteristics. Used by the generator
    // -=-=-=-=-=-=-=-=-=-=-=-=-=-=-
    /**
     * @group Characteristic Definitions
     */
    static AccessCodeControlPoint;
    /**
     * @group Characteristic Definitions
     */
    static AccessCodeSupportedConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static AccessControlLevel;
    /**
     * @group Characteristic Definitions
     */
    static AccessoryFlags;
    /**
     * @group Characteristic Definitions
     */
    static AccessoryIdentifier;
    /**
     * @group Characteristic Definitions
     */
    static Active;
    /**
     * @group Characteristic Definitions
     */
    static ActiveIdentifier;
    /**
     * @group Characteristic Definitions
     */
    static ActivityInterval;
    /**
     * @group Characteristic Definitions
     */
    static AdministratorOnlyAccess;
    /**
     * @group Characteristic Definitions
     */
    static AirParticulateDensity;
    /**
     * @group Characteristic Definitions
     */
    static AirParticulateSize;
    /**
     * @group Characteristic Definitions
     */
    static AirPlayEnable;
    /**
     * @group Characteristic Definitions
     */
    static AirQuality;
    /**
     * @group Characteristic Definitions
     */
    static AppMatchingIdentifier;
    /**
     * @group Characteristic Definitions
     */
    static AssetUpdateReadiness;
    /**
     * @group Characteristic Definitions
     */
    static AudioFeedback;
    /**
     * @group Characteristic Definitions
     */
    static AVCStreamingControl;
    /**
     * @group Characteristic Definitions
     */
    static AVCStreamNegotiation;
    /**
     * @group Characteristic Definitions
     */
    static AVCViewerRegistration;
    /**
     * @group Characteristic Definitions
     */
    static BatteryLevel;
    /**
     * @group Characteristic Definitions
     */
    static Brightness;
    /**
     * @group Characteristic Definitions
     */
    static BufferActivityCommand;
    /**
     * @group Characteristic Definitions
     */
    static BufferEventCommand;
    /**
     * @group Characteristic Definitions
     */
    static BufferEventSequenceNumber;
    /**
     * @group Characteristic Definitions
     */
    static BufferUploadCommand;
    /**
     * @group Characteristic Definitions
     */
    static ButtonEvent;
    /**
     * @group Characteristic Definitions
     */
    static CameraCapabilitiesData;
    /**
     * @group Characteristic Definitions
     */
    static CameraClientCertificate;
    /**
     * @group Characteristic Definitions
     */
    static CameraClientCertificateStatus;
    /**
     * @group Characteristic Definitions
     */
    static CameraClientCSR;
    /**
     * @group Characteristic Definitions
     */
    static CameraICECandidates;
    /**
     * @group Characteristic Definitions
     */
    static CameraKey;
    /**
     * @group Characteristic Definitions
     */
    static CameraKeyID;
    /**
     * @group Characteristic Definitions
     */
    static CameraOperatingModeIndicator;
    /**
     * @group Characteristic Definitions
     */
    static CameraRecordingPublishingPoint;
    /**
     * @group Characteristic Definitions
     */
    static CameraZones;
    /**
     * @group Characteristic Definitions
     */
    static CarbonDioxideDetected;
    /**
     * @group Characteristic Definitions
     */
    static CarbonDioxideLevel;
    /**
     * @group Characteristic Definitions
     */
    static CarbonDioxidePeakLevel;
    /**
     * @group Characteristic Definitions
     */
    static CarbonMonoxideDetected;
    /**
     * @group Characteristic Definitions
     */
    static CarbonMonoxideLevel;
    /**
     * @group Characteristic Definitions
     */
    static CarbonMonoxidePeakLevel;
    /**
     * @group Characteristic Definitions
     */
    static CCAEnergyDetectThreshold;
    /**
     * @group Characteristic Definitions
     */
    static CCASignalDetectThreshold;
    /**
     * @group Characteristic Definitions
     */
    static CharacteristicValueActiveTransitionCount;
    /**
     * @group Characteristic Definitions
     */
    static CharacteristicValueTransitionControl;
    /**
     * @group Characteristic Definitions
     */
    static ChargingState;
    /**
     * @group Characteristic Definitions
     */
    static ClosedCaptions;
    /**
     * @group Characteristic Definitions
     */
    static ColorTemperature;
    /**
     * @group Characteristic Definitions
     */
    static ConfigurationState;
    /**
     * @group Characteristic Definitions
     */
    static ConfiguredName;
    /**
     * @group Characteristic Definitions
     */
    static ConnectionHealthMonitor;
    /**
     * @group Characteristic Definitions
     */
    static ContactSensorState;
    /**
     * @group Characteristic Definitions
     */
    static ContributingSensors;
    /**
     * @group Characteristic Definitions
     */
    static CoolingThresholdTemperature;
    /**
     * @group Characteristic Definitions
     */
    static CryptoHash;
    /**
     * @group Characteristic Definitions
     */
    static CurrentAirPurifierState;
    /**
     * @group Characteristic Definitions
     */
    static CurrentAmbientLightLevel;
    /**
     * @group Characteristic Definitions
     */
    static CurrentDoorState;
    /**
     * @group Characteristic Definitions
     */
    static CurrentFanState;
    /**
     * @group Characteristic Definitions
     */
    static CurrentHeaterCoolerState;
    /**
     * @group Characteristic Definitions
     */
    static CurrentHeatingCoolingState;
    /**
     * @group Characteristic Definitions
     */
    static CurrentHorizontalTiltAngle;
    /**
     * @group Characteristic Definitions
     */
    static CurrentHumidifierDehumidifierState;
    /**
     * @group Characteristic Definitions
     */
    static CurrentMediaState;
    /**
     * @group Characteristic Definitions
     */
    static CurrentPosition;
    /**
     * @group Characteristic Definitions
     */
    static CurrentRelativeHumidity;
    /**
     * @group Characteristic Definitions
     */
    static CurrentSlatState;
    /**
     * @group Characteristic Definitions
     */
    static CurrentTemperature;
    /**
     * @group Characteristic Definitions
     */
    static CurrentTiltAngle;
    /**
     * @group Characteristic Definitions
     */
    static CurrentTransport;
    /**
     * @group Characteristic Definitions
     */
    static CurrentVerticalTiltAngle;
    /**
     * @group Characteristic Definitions
     */
    static CurrentVisibilityState;
    /**
     * @group Characteristic Definitions
     */
    static DataStreamHAPTransport;
    /**
     * @group Characteristic Definitions
     */
    static DataStreamHAPTransportInterrupt;
    /**
     * @group Characteristic Definitions
     */
    static Dewarp;
    /**
     * @group Characteristic Definitions
     */
    static DiagonalFieldOfView;
    /**
     * @group Characteristic Definitions
     */
    static DigitalZoom;
    /**
     * @group Characteristic Definitions
     */
    static DisplayOrder;
    /**
     * @group Characteristic Definitions
     */
    static ErrorStatus;
    /**
     * @group Characteristic Definitions
     */
    static EventRetransmissionMaximum;
    /**
     * @group Characteristic Definitions
     */
    static EventSnapshotsActive;
    /**
     * @group Characteristic Definitions
     */
    static EventTransmissionCounters;
    /**
     * @group Characteristic Definitions
     */
    static FilterChangeIndication;
    /**
     * @group Characteristic Definitions
     */
    static FilterLifeLevel;
    /**
     * @group Characteristic Definitions
     */
    static FirmwareRevision;
    /**
     * @group Characteristic Definitions
     */
    static FirmwareUpdateEnabled;
    /**
     * @group Characteristic Definitions
     */
    static FirmwareUpdateProtocolList;
    /**
     * @group Characteristic Definitions
     */
    static FirmwareUpdateReadiness;
    /**
     * @group Characteristic Definitions
     */
    static FirmwareUpdateStatus;
    /**
     * @group Characteristic Definitions
     */
    static HardwareFinish;
    /**
     * @group Characteristic Definitions
     */
    static HardwareRevision;
    /**
     * @group Characteristic Definitions
     */
    static HeartBeat;
    /**
     * @group Characteristic Definitions
     */
    static HeatingThresholdTemperature;
    /**
     * @group Characteristic Definitions
     */
    static HoldPosition;
    /**
     * @group Characteristic Definitions
     */
    static HomeKitCameraActive;
    /**
     * @group Characteristic Definitions
     */
    static Hue;
    /**
     * @group Characteristic Definitions
     */
    static Identifier;
    /**
     * @group Characteristic Definitions
     */
    static Identify;
    /**
     * @group Characteristic Definitions
     */
    static ImageMirroring;
    /**
     * @group Characteristic Definitions
     */
    static ImageRotation;
    /**
     * @group Characteristic Definitions
     */
    static InputDeviceType;
    /**
     * @group Characteristic Definitions
     */
    static InputSourceType;
    /**
     * @group Characteristic Definitions
     */
    static InUse;
    /**
     * @group Characteristic Definitions
     */
    static IsConfigured;
    /**
     * @group Characteristic Definitions
     */
    static LeakDetected;
    /**
     * @group Characteristic Definitions
     */
    static ListPairings;
    /**
     * @group Characteristic Definitions
     */
    static LockControlPoint;
    /**
     * @group Characteristic Definitions
     */
    static LockCurrentState;
    /**
     * @group Characteristic Definitions
     */
    static LockLastKnownAction;
    /**
     * @group Characteristic Definitions
     */
    static LockManagementAutoSecurityTimeout;
    /**
     * @group Characteristic Definitions
     */
    static LockPhysicalControls;
    /**
     * @group Characteristic Definitions
     */
    static LockTargetState;
    /**
     * @group Characteristic Definitions
     */
    static Logs;
    /**
     * @group Characteristic Definitions
     */
    static MACRetransmissionMaximum;
    /**
     * @group Characteristic Definitions
     */
    static MACTransmissionCounters;
    /**
     * @group Characteristic Definitions
     */
    static ManagedNetworkEnable;
    /**
     * @group Characteristic Definitions
     */
    static ManuallyDisabled;
    /**
     * @group Characteristic Definitions
     */
    static Manufacturer;
    /**
     * @group Characteristic Definitions
     */
    static MatterFirmwareRevisionNumber;
    /**
     * @group Characteristic Definitions
     */
    static MatterFirmwareUpdateStatus;
    /**
     * @group Characteristic Definitions
     */
    static MaximumTransmitPower;
    /**
     * @group Characteristic Definitions
     */
    static MediaAccessControlLevel;
    /**
     * @group Characteristic Definitions
     */
    static MetricsBufferFullState;
    /**
     * @group Characteristic Definitions
     */
    static Model;
    /**
     * @group Characteristic Definitions
     */
    static MotionDetected;
    /**
     * @group Characteristic Definitions
     */
    static MotionEnabled;
    /**
     * @group Characteristic Definitions
     */
    static MultifunctionButton;
    /**
     * @group Characteristic Definitions
     */
    static Mute;
    /**
     * @group Characteristic Definitions
     */
    static Name;
    /**
     * @group Characteristic Definitions
     */
    static NetworkAccessViolationControl;
    /**
     * @group Characteristic Definitions
     */
    static NetworkClientProfileControl;
    /**
     * @group Characteristic Definitions
     */
    static NetworkClientStatusControl;
    /**
     * @group Characteristic Definitions
     */
    static NFCAccessControlPoint;
    /**
     * @group Characteristic Definitions
     */
    static NFCAccessSupportedConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static NightVision;
    /**
     * @group Characteristic Definitions
     */
    static NitrogenDioxideDensity;
    /**
     * @group Characteristic Definitions
     */
    static ObstructionDetected;
    /**
     * @group Characteristic Definitions
     */
    static OccupancyDetected;
    /**
     * @group Characteristic Definitions
     */
    static On;
    /**
     * @group Characteristic Definitions
     */
    static OperatingStateResponse;
    /**
     * @group Characteristic Definitions
     */
    static OpticalZoom;
    /**
     * @group Characteristic Definitions
     */
    static OutletInUse;
    /**
     * @group Characteristic Definitions
     */
    static OzoneDensity;
    /**
     * @group Characteristic Definitions
     */
    static PairingFeatures;
    /**
     * @group Characteristic Definitions
     */
    static PairSetup;
    /**
     * @group Characteristic Definitions
     */
    static PairVerify;
    /**
     * @group Characteristic Definitions
     */
    static PasswordSetting;
    /**
     * @group Characteristic Definitions
     */
    static PeriodicSnapshotsActive;
    /**
     * @group Characteristic Definitions
     */
    static PictureMode;
    /**
     * @group Characteristic Definitions
     */
    static Ping;
    /**
     * @group Characteristic Definitions
     */
    static PM10Density;
    /**
     * @group Characteristic Definitions
     */
    static PM2_5Density;
    /**
     * @group Characteristic Definitions
     */
    static PositionState;
    /**
     * @group Characteristic Definitions
     */
    static PowerModeSelection;
    /**
     * @group Characteristic Definitions
     */
    static PreferredWiFiList;
    /**
     * @group Characteristic Definitions
     */
    static ProductData;
    /**
     * @group Characteristic Definitions
     */
    static ProgrammableSwitchEvent;
    /**
     * @group Characteristic Definitions
     */
    static ProgrammableSwitchOutputState;
    /**
     * @group Characteristic Definitions
     */
    static ProgramMode;
    /**
     * @group Characteristic Definitions
     */
    static ProximityControlEnabled;
    /**
     * @group Characteristic Definitions
     */
    static ReceivedSignalStrengthIndication;
    /**
     * @group Characteristic Definitions
     */
    static ReceiverSensitivity;
    /**
     * @group Characteristic Definitions
     */
    static RecordingAudioActive;
    /**
     * @group Characteristic Definitions
     */
    static RelativeHumidityDehumidifierThreshold;
    /**
     * @group Characteristic Definitions
     */
    static RelativeHumidityHumidifierThreshold;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static RelayControlPoint;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static RelayEnabled;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static RelayState;
    /**
     * @group Characteristic Definitions
     */
    static RemainingDuration;
    /**
     * @group Characteristic Definitions
     */
    static RemoteKey;
    /**
     * @group Characteristic Definitions
     */
    static ResetFilterIndication;
    /**
     * @group Characteristic Definitions
     */
    static RotationDirection;
    /**
     * @group Characteristic Definitions
     */
    static RotationSpeed;
    /**
     * @group Characteristic Definitions
     */
    static RouterStatus;
    /**
     * @group Characteristic Definitions
     */
    static RTPStreamingControl;
    /**
     * @group Characteristic Definitions
     */
    static Saturation;
    /**
     * @group Characteristic Definitions
     */
    static SecuritySystemAlarmType;
    /**
     * @group Characteristic Definitions
     */
    static SecuritySystemCurrentState;
    /**
     * @group Characteristic Definitions
     */
    static SecuritySystemTargetState;
    /**
     * @group Characteristic Definitions
     */
    static SelectedAudioStreamConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SelectedCameraRecordingConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SelectedDiagnosticsModes;
    /**
     * @group Characteristic Definitions
     */
    static SelectedRTPStreamConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SelectedSessionKeepaliveConfigurationList;
    /**
     * @group Characteristic Definitions
     */
    static SelectedSleepConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SensorUUID;
    /**
     * @group Characteristic Definitions
     */
    static SerialNumber;
    /**
     * @group Characteristic Definitions
     */
    static ServiceLabelIndex;
    /**
     * @group Characteristic Definitions
     */
    static ServiceLabelNamespace;
    /**
     * @group Characteristic Definitions
     */
    static SessionTransportEndpointList;
    /**
     * @group Characteristic Definitions
     */
    static SetDuration;
    /**
     * @group Characteristic Definitions
     */
    static SetupDataStreamTransport;
    /**
     * @group Characteristic Definitions
     */
    static SetupEndpoints;
    /**
     * @group Characteristic Definitions
     */
    static SetupTransferTransport;
    /**
     * @group Characteristic Definitions
     */
    static SignalToNoiseRatio;
    /**
     * @group Characteristic Definitions
     */
    static SiriEnable;
    /**
     * @group Characteristic Definitions
     */
    static SiriEndpointSessionStatus;
    /**
     * @group Characteristic Definitions
     */
    static SiriEngineVersion;
    /**
     * @group Characteristic Definitions
     */
    static SiriInputType;
    /**
     * @group Characteristic Definitions
     */
    static SiriLightOnUse;
    /**
     * @group Characteristic Definitions
     */
    static SiriListening;
    /**
     * @group Characteristic Definitions
     */
    static SiriTouchToUse;
    /**
     * @group Characteristic Definitions
     */
    static SlatType;
    /**
     * @group Characteristic Definitions
     */
    static SleepDiscoveryMode;
    /**
     * @group Characteristic Definitions
     */
    static SleepInterval;
    /**
     * @group Characteristic Definitions
     */
    static SmokeDetected;
    /**
     * @group Characteristic Definitions
     */
    static SoftwareRevision;
    /**
     * @group Characteristic Definitions
     */
    static StagedFirmwareVersion;
    /**
     * @group Characteristic Definitions
     */
    static StatusActive;
    /**
     * @group Characteristic Definitions
     */
    static StatusFault;
    /**
     * @group Characteristic Definitions
     */
    static StatusJammed;
    /**
     * @group Characteristic Definitions
     */
    static StatusLowBattery;
    /**
     * @group Characteristic Definitions
     */
    static StatusTampered;
    /**
     * @group Characteristic Definitions
     */
    static StreamingEnabled;
    /**
     * @group Characteristic Definitions
     */
    static StreamingStatus;
    /**
     * @group Characteristic Definitions
     */
    static SulphurDioxideDensity;
    /**
     * @group Characteristic Definitions
     */
    static SupportedAssetTypes;
    /**
     * @group Characteristic Definitions
     */
    static SupportedAudioRecordingConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedAudioStreamConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedAudioStreamTiers;
    /**
     * @group Characteristic Definitions
     */
    static SupportedCameraRecordingConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedCharacteristicValueTransitionConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedDataStreamTransportConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedDiagnosticsModes;
    /**
     * @group Characteristic Definitions
     */
    static SupportedDiagnosticsSnapshot;
    /**
     * @group Characteristic Definitions
     */
    static SupportedFirmwareUpdateConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedMetrics;
    /**
     * @group Characteristic Definitions
     */
    static SupportedRouterConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedRTPConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedSessionKeepaliveConfigurationList;
    /**
     * @group Characteristic Definitions
     */
    static SupportedSleepConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedTransferTransportConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedVideoRecordingConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedVideoStreamConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static SupportedVideoStreamTiers;
    /**
     * @group Characteristic Definitions
     */
    static SwingMode;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static TapType;
    /**
     * @group Characteristic Definitions
     */
    static TargetAirPurifierState;
    /**
     * @group Characteristic Definitions
     */
    static TargetControlList;
    /**
     * @group Characteristic Definitions
     */
    static TargetControlSupportedConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static TargetDoorState;
    /**
     * @group Characteristic Definitions
     */
    static TargetFanState;
    /**
     * @group Characteristic Definitions
     */
    static TargetHeaterCoolerState;
    /**
     * @group Characteristic Definitions
     */
    static TargetHeatingCoolingState;
    /**
     * @group Characteristic Definitions
     */
    static TargetHorizontalTiltAngle;
    /**
     * @group Characteristic Definitions
     */
    static TargetHumidifierDehumidifierState;
    /**
     * @group Characteristic Definitions
     */
    static TargetMediaState;
    /**
     * @group Characteristic Definitions
     */
    static TargetPosition;
    /**
     * @group Characteristic Definitions
     */
    static TargetRelativeHumidity;
    /**
     * @group Characteristic Definitions
     */
    static TargetTemperature;
    /**
     * @group Characteristic Definitions
     */
    static TargetTiltAngle;
    /**
     * @group Characteristic Definitions
     */
    static TargetVerticalTiltAngle;
    /**
     * @group Characteristic Definitions
     */
    static TargetVisibilityState;
    /**
     * @group Characteristic Definitions
     */
    static TemperatureDisplayUnits;
    /**
     * @group Characteristic Definitions
     */
    static ThirdPartyCameraActive;
    /**
     * @group Characteristic Definitions
     */
    static ThirdPartyCameraInUse;
    /**
     * @group Characteristic Definitions
     */
    static ThirdPartyEcosystemEnabled;
    /**
     * @group Characteristic Definitions
     */
    static ThreadControlPoint;
    /**
     * @group Characteristic Definitions
     */
    static ThreadNodeCapabilities;
    /**
     * @group Characteristic Definitions
     */
    static ThreadOpenThreadVersion;
    /**
     * @group Characteristic Definitions
     */
    static ThreadStatus;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static Token;
    /**
     * @group Characteristic Definitions
     */
    static TransmitPower;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static TunnelConnectionTimeout;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static TunneledAccessoryAdvertising;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static TunneledAccessoryConnected;
    /**
     * @group Characteristic Definitions
     * @deprecated Removed
     */
    static TunneledAccessoryStateNumber;
    /**
     * @group Characteristic Definitions
     */
    static ValveType;
    /**
     * @group Characteristic Definitions
     */
    static Version;
    /**
     * @group Characteristic Definitions
     */
    static VideoAnalysisActive;
    /**
     * @group Characteristic Definitions
     */
    static VOCDensity;
    /**
     * @group Characteristic Definitions
     */
    static Volume;
    /**
     * @group Characteristic Definitions
     */
    static VolumeControlType;
    /**
     * @group Characteristic Definitions
     */
    static VolumeSelector;
    /**
     * @group Characteristic Definitions
     */
    static WakeConfiguration;
    /**
     * @group Characteristic Definitions
     */
    static WANConfigurationList;
    /**
     * @group Characteristic Definitions
     */
    static WANStatusList;
    /**
     * @group Characteristic Definitions
     */
    static WaterLevel;
    /**
     * @group Characteristic Definitions
     */
    static WebRTCNumberOfActiveSessions;
    /**
     * @group Characteristic Definitions
     */
    static WebRTCProvideAnswer;
    /**
     * @group Characteristic Definitions
     */
    static WebRTCReoffer;
    /**
     * @group Characteristic Definitions
     */
    static WebRTCSolicitOffer;
    /**
     * @group Characteristic Definitions
     */
    static WebRTCStreamingControl;
    /**
     * @group Characteristic Definitions
     */
    static WebRTCSupportedAudioStreamTiers;
    /**
     * @group Characteristic Definitions
     */
    static WebRTCSupportedVideoStreamTiers;
    /**
     * @group Characteristic Definitions
     */
    static WebRTCUpdateSession;
    /**
     * @group Characteristic Definitions
     */
    static WiFiCapabilities;
    /**
     * @group Characteristic Definitions
     */
    static WiFiConfigurationControl;
    /**
     * @group Characteristic Definitions
     */
    static WiFiSatelliteStatus;
    // =-=-=-=-=-=-=-=-=-=-=-=-=-=-=
    /* The class lends the one way to give a single characteristic a clean-up step of its own, which the library's guards install. Every path that stores
     * or answers a value a plugin supplies runs the class's step first, through the characteristic itself, which means that characteristic alone runs anything more:
     * its own step runs the class's and answers the guard's value for the result, and its disposal deletes it. The class's step shows again. An
     * accessory listing that asks no read handler answers the held value as stored, with no step.
     */
    static {
        lendGuardInstall((characteristic, guard) => {
            const clean = characteristic.validateUserInput.bind(characteristic);
            characteristic.validateUserInput = (value, warningType) => guard(clean(value, warningType));
            return {
                [Symbol.dispose]: () => {
                    Reflect.deleteProperty(characteristic, 'validateUserInput');
                },
            };
        });
        // A change listener's throw under a guarded update is the characteristic's error warning. It prints nothing when no one hears it, because a thrown
        // value's message can quote a value, as every warning but a declaration's can.
        lendListenerReport((characteristic, error) => {
            characteristic.characteristicWarning(`${CHANGE_LISTENER_FAILURE}: ${errorMessage(error)}`, CharacteristicWarningType.ERROR_MESSAGE, errorStack(error));
        });
    }
    // NOTICE: when adding/changing properties, remember to possibly adjust the serialize/deserialize functions
    displayName;
    UUID;
    iid = null;
    value = null;
    /**
     * @private
     */
    statusCode = HAPStatus.SUCCESS;
    props;
    /**
     * The {@link Characteristic.onGet} handler
     */
    getHandler;
    /**
     * The {@link Characteristic.onSet} handler
     */
    setHandler;
    subscriptions = 0;
    // The answers a transient characteristic holds, by the connection that wrote each. The map is created with the first answer: a characteristic no
    // connection ever answered, which is nearly every one on a large bridge, allocates none.
    transientAnswers;
    /**
     * @private
     */
    additionalAuthorizationHandler;
    constructor(displayName, UUID, props) {
        super();
        this.displayName = displayName;
        this.UUID = UUID;
        this.props = {
            format: Formats.INT,
            perms: [Perms.NOTIFY],
        };
        this.setProps(props || {}); // ensure sanity checks are called
    }
    /**
     * Accepts a function that will be called to retrieve the current value of a Characteristic.
     * The function must return a valid Characteristic value for the Characteristic type.
     * May optionally return a promise.
     *
     * @example
     * ```ts
     * Characteristic.onGet(async () => {
     *   return true;
     * });
     * ```
     * @param handler
     */
    onGet(handler) {
        if (typeof handler !== 'function') {
            this.characteristicWarning('.onGet handler must be a function');
            return this;
        }
        this.getHandler = handler;
        return this;
    }
    /**
     * Removes the {@link CharacteristicGetHandler} handler which was configured using {@link onGet}.
     */
    removeOnGet() {
        this.getHandler = undefined;
        return this;
    }
    /**
     * Accepts a function that will be called when setting the value of a Characteristic.
     * If the characteristic supports {@link Perms.WRITE_RESPONSE} and the request requests a write-response value,
     * the returned value will be used.
     * May optionally return a promise.
     *
     * @example
     * ```ts
     * Characteristic.onSet(async (value: CharacteristicValue) => {
     *   console.log(value);
     * });
     * ```
     * @param handler
     */
    onSet(handler) {
        if (typeof handler !== 'function') {
            this.characteristicWarning('.onSet handler must be a function');
            return this;
        }
        this.setHandler = handler;
        return this;
    }
    /**
     * Removes the {@link CharacteristicSetHandler} which was configured using {@link onSet}.
     */
    removeOnSet() {
        this.setHandler = undefined;
        return this;
    }
    /**
     * Updates the properties of this characteristic.
     * Properties passed via the parameter will be set. Any parameter set to null will be deleted.
     * See {@link CharacteristicProps}.
     *
     * @param props - Partial properties object with the desired updates.
     */
    setProps(props) {
        assert(props, 'props cannot be undefined when setting props');
        props = { ...props }; // values are corrected below, and that must not change the object of the caller
        let formatDidChange = false;
        // for every value "null" can be used to reset props, except for required props
        if (props.format) {
            formatDidChange = this.props.format !== props.format;
            this.props.format = props.format;
        }
        /* A malformed permissions array is reported through the characteristic warning channel and assigned anyway, so the model holds exactly what the plugin
         * declared and the accessories serving boundary - the one place that decides what HomeKit is shown - can quarantine the accessory until the permissions
         * are corrected. A throw here would surface inside plugin characteristic constructors and inside cached accessory restore, neither of which is wrapped
         * by anything that can recover.
         */
        if (props.perms) {
            if (!isValidPerms(props.perms)) {
                this.characteristicWarning(`characteristic contains invalid permissions: ${describePerms(props.perms)}`, CharacteristicWarningType.ERROR_MESSAGE, undefined, true);
            }
            /* Everything downstream treats `props.perms` as an array. A non-array is the dangerous shape rather than merely an invalid one: on a string
             * `includes` substring-matches, so a declared `"pr"` would answer true to a paired-read check and quietly grant access, and `push` would throw
             * out of {@link setupAdditionalAuthorization}. An empty array fails {@link isValidPerms} exactly as the declared value does, so the accessory is
             * still quarantined - it just fails closed on the way there. The warning above quotes what the plugin actually declared.
             */
            this.props.perms = Array.isArray(props.perms)
                ? props.perms
                : [];
        }
        if (props.unit !== undefined) {
            this.props.unit = props.unit ?? undefined;
        }
        if (props.description !== undefined) {
            this.props.description = props.description ?? undefined;
        }
        // check minValue is valid for the format type
        if (props.minValue !== undefined) {
            if (props.minValue === null) {
                props.minValue = undefined;
            }
            else if (!isNumericFormat(this.props.format)) {
                this.characteristicWarning(`Characteristic Property 'minValue' can only be set for characteristics with numeric format, but not for ${this.props.format}`, CharacteristicWarningType.ERROR_MESSAGE);
                props.minValue = undefined;
            }
            else if (typeof props.minValue !== 'number' || !Number.isFinite(props.minValue)) {
                this.characteristicWarning(`Characteristic Property 'minValue' must be a finite number, received "${props.minValue}" (${typeof props.minValue})`, CharacteristicWarningType.ERROR_MESSAGE);
                props.minValue = undefined;
            }
            else {
                if (props.minValue < numericLowerBound(this.props.format)) {
                    this.characteristicWarning(`Characteristic Property 'minValue' was set to ${props.minValue}, but for numeric format ${this.props.format} minimum possible is ${numericLowerBound(this.props.format)}`, CharacteristicWarningType.ERROR_MESSAGE);
                    props.minValue = numericLowerBound(this.props.format);
                }
                else if (props.minValue > numericUpperBound(this.props.format)) {
                    this.characteristicWarning(`Characteristic Property 'minValue' was set to ${props.minValue}, but for numeric format ${this.props.format} maximum possible is ${numericUpperBound(this.props.format)}`, CharacteristicWarningType.ERROR_MESSAGE);
                    props.minValue = numericLowerBound(this.props.format);
                }
            }
            this.props.minValue = props.minValue;
        }
        // check maxValue is valid for the format type
        if (props.maxValue !== undefined) {
            if (props.maxValue === null) {
                props.maxValue = undefined;
            }
            else if (!isNumericFormat(this.props.format)) {
                this.characteristicWarning(`Characteristic Property 'maxValue' can only be set for characteristics with numeric format, but not for ${this.props.format}`, CharacteristicWarningType.ERROR_MESSAGE);
                props.maxValue = undefined;
            }
            else if (typeof props.maxValue !== 'number' || !Number.isFinite(props.maxValue)) {
                this.characteristicWarning(`Characteristic Property 'maxValue' must be a finite number, received "${props.maxValue}" (${typeof props.maxValue})`, CharacteristicWarningType.ERROR_MESSAGE);
                props.maxValue = undefined;
            }
            else {
                if (props.maxValue > numericUpperBound(this.props.format)) {
                    this.characteristicWarning(`Characteristic Property 'maxValue' was set to ${props.maxValue}, but for numeric format ${this.props.format} maximum possible is ${numericUpperBound(this.props.format)}`, CharacteristicWarningType.ERROR_MESSAGE);
                    props.maxValue = numericUpperBound(this.props.format);
                }
                else if (props.maxValue < numericLowerBound(this.props.format)) {
                    this.characteristicWarning(`Characteristic Property 'maxValue' was set to ${props.maxValue}, but for numeric format ${this.props.format} minimum possible is ${numericLowerBound(this.props.format)}`, CharacteristicWarningType.ERROR_MESSAGE);
                    props.maxValue = numericUpperBound(this.props.format);
                }
            }
            this.props.maxValue = props.maxValue;
        }
        if (props.minStep !== undefined) {
            if (props.minStep === null) {
                this.props.minStep = undefined;
            }
            else if (!isNumericFormat(this.props.format)) {
                this.characteristicWarning(`Characteristic Property \`minStep\` can only be set for characteristics with numeric format, but not for ${this.props.format}`, CharacteristicWarningType.ERROR_MESSAGE);
            }
            else if (typeof props.minStep !== 'number' || !Number.isFinite(props.minStep) || props.minStep <= 0) {
                this.characteristicWarning(`Characteristic Property \`minStep\` must be a number above 0, but ${JSON.stringify(props.minStep)} was supplied. It is ignored.`, CharacteristicWarningType.ERROR_MESSAGE);
            }
            else if (isIntegerNumericFormat(this.props.format) && !Number.isInteger(props.minStep)) {
                // published, a step of 0.5 lets the Home app write 21.5, which an integer format refuses
                this.characteristicWarning(`Characteristic Property \`minStep\` must be a whole number for format \`${this.props.format}\`, `
                    + `but ${props.minStep} was supplied. It is ignored.`);
            }
            else {
                this.props.minStep = props.minStep;
            }
        }
        if (props.maxLen !== undefined) {
            if (props.maxLen === null) {
                this.props.maxLen = undefined;
            }
            else if (this.props.format !== Formats.STRING) {
                this.characteristicWarning(`Characteristic Property \`maxLen\` can only be set for characteristics with format \`STRING\`, but not for ${this.props.format}`, CharacteristicWarningType.ERROR_MESSAGE);
            }
            else {
                if (props.maxLen > 256) {
                    this.characteristicWarning('Characteristic Property string `maxLen` cannot be bigger than 256');
                    props.maxLen = 256;
                }
                this.props.maxLen = props.maxLen;
            }
        }
        if (props.maxDataLen !== undefined) {
            if (props.maxDataLen === null) {
                this.props.maxDataLen = undefined;
            }
            else if (this.props.format !== Formats.DATA) {
                this.characteristicWarning(`Characteristic Property \`maxDataLen\` can only be set for characteristics with format \`DATA\`, but not for ${this.props.format}`, CharacteristicWarningType.ERROR_MESSAGE);
            }
            else {
                this.props.maxDataLen = props.maxDataLen;
            }
        }
        if (props.validValues !== undefined) {
            if (props.validValues === null) {
                this.props.validValues = undefined;
            }
            else if (!isNumericFormat(this.props.format)) {
                this.characteristicWarning(`Characteristic Property \`validValues\` was supplied for non numeric format ${this.props.format}`);
            }
            else {
                assert(props.validValues.length, 'characteristic prop validValues cannot be empty array');
                this.props.validValues = props.validValues;
            }
        }
        if (props.validValueRanges !== undefined) {
            if (props.validValueRanges === null) {
                this.props.validValueRanges = undefined;
            }
            else if (!isNumericFormat(this.props.format)) {
                this.characteristicWarning(`Characteristic Property \`validValueRanges\` was supplied for non numeric format ${this.props.format}`);
            }
            else {
                assert(props.validValueRanges.length === 2, 'characteristic prop validValueRanges must have a length of 2');
                this.props.validValueRanges = props.validValueRanges;
            }
        }
        if (props.adminOnlyAccess !== undefined) {
            this.props.adminOnlyAccess = props.adminOnlyAccess ?? undefined;
        }
        if (props.transient !== undefined) {
            this.props.transient = props.transient ?? undefined;
        }
        if (props.sensitive !== undefined) {
            this.props.sensitive = props.sensitive ?? undefined;
        }
        if (this.props.minValue != null && this.props.maxValue != null) { // the eqeq instead of eqeqeq is important here
            if (this.props.minValue > this.props.maxValue) { // see https://github.com/homebridge/HAP-NodeJS/issues/690
                this.props.minValue = undefined;
                this.props.maxValue = undefined;
                throw new Error(`Error setting CharacteristicsProps for '${this.displayName}': 'minValue' cannot be greater than 'maxValue'!`);
            }
        }
        // the properties are part of the configuration HomeKit is served, so a published accessory must recompute its configuration number;
        // a call that changes nothing leaves the configuration hash and therefore the number as it was
        this.emit(CharacteristicEventTypes.CHARACTERISTIC_CONFIGURATION_CHANGE);
        if ((isNumericFormat(this.props.format) || this.props.format === Formats.STRING)
            && this.value != null
            && !formatDidChange
            && this.statusCode === HAPStatus.SUCCESS
            && this.UUID !== Characteristic.ProgrammableSwitchEvent.UUID) {
            // explaining the if statement above:
            // - We only do a check for numeric and string formats as they are the only ones affected by characteristic property restrictions.
            // - There must be a value to begin with. Otherwise, it should just stay not having a value at all (anything else is guess work).
            // - If the format is changed through `setProps` we rely on the user to supply a valid value after the `setProps` call!
            // - If the characteristic is marked as erroneous the value is not considered valid anyway, and we must not remove the `statusCode`.
            // - Special case for `ProgrammableSwitchEvent` where every change in value is considered an event which would result in ghost button presses
            // validateUserInput when called from setProps is intended to clamp the value within the allowed range. That is why warnings should not be displayed.
            const correctedValue = this.validateUserInput(this.value, CharacteristicWarningType.DEBUG_MESSAGE);
            if (correctedValue !== this.value) {
                // we don't want to emit a CHANGE event if the value didn't change at all!
                this.updateValue(correctedValue);
            }
        }
        return this;
    }
    /**
     * This method can be used to gain an Iterator to loop over all valid values defined for this characteristic.
     *
     * The range of valid values can be defined using three different ways via the {@link CharacteristicProps} object
     * (set via the {@link setProps} method):
     *  First method is to specifically list every valid value inside {@link CharacteristicProps.validValues}
     *  Second you can specify a range via {@link CharacteristicProps.minValue} and {@link CharacteristicProps.maxValue} (with optionally defining
     *    {@link CharacteristicProps.minStep})
     *  And lastly you can specify a range via {@link CharacteristicProps.validValueRanges}
     *  Implicitly a valid value range is predefined for characteristics with Format {@link Formats.UINT8}, {@link Formats.UINT16},
     *    {@link Formats.UINT32} and {@link Formats.UINT64}: starting at zero up to their respective maximum number
     *
     * The method will automatically detect which type of valid values definition is used and provide
     * the correct Iterator for that case.
     *
     * Note: This method is (obviously) only valid for numeric characteristics.
     *
     * @example
     * ```ts
     * // use the iterator to loop over every valid value...
     * for (const value of characteristic.validValuesIterator()) {
     *   // Insert logic to run for every
     * }
     *
     * // ... or collect them in an array for storage or manipulation
     * const validValues = Array.from(characteristic.validValuesIterator());
     * ```
     */
    validValuesIterator() {
        return new ValidValuesIterable(this.props);
    }
    // noinspection JSUnusedGlobalSymbols
    /**
     * This method can be used to set up additional authorization for a characteristic.
     * For one, it adds the {@link Perms.ADDITIONAL_AUTHORIZATION} permission to the characteristic
     * (if it wasn't already) to signal support for additional authorization to HomeKit.
     * Additionally, an {@link AdditionalAuthorizationHandler} is set up which is called
     * before a write request is performed.
     *
     * Additional Authorization Data can be added to SET request via a custom iOS App.
     * Before hap-nodejs executes a write request it will call the {@link AdditionalAuthorizationHandler}
     * with 'authData' supplied in the write request. The 'authData' is a base64 encoded string
     * (or undefined if no authData was supplied).
     * The {@link AdditionalAuthorizationHandler} must then return true or false to indicate if the write request
     * is authorized and should be accepted.
     *
     * @param handler - Handler called to check additional authorization data.
     */
    setupAdditionalAuthorization(handler) {
        if (!this.props.perms.includes(Perms.ADDITIONAL_AUTHORIZATION)) {
            this.props.perms.push(Perms.ADDITIONAL_AUTHORIZATION);
        }
        this.additionalAuthorizationHandler = handler;
    }
    setValue(value, callback, context) {
        if (value instanceof Error) {
            this.statusCode = value instanceof HapStatusError
                ? value.hapStatus
                : extractHAPStatusFromError(value);
            if (callback) {
                callback();
            }
            return this;
        }
        if (callback && !context && typeof callback !== 'function') {
            context = callback;
            callback = undefined;
        }
        try {
            value = this.validateUserInput(value);
        }
        catch (error) {
            this.characteristicWarning((error instanceof Error && error.message) || 'Unknown error', CharacteristicWarningType.ERROR_MESSAGE, errorStack(error));
            if (callback) {
                callback(error instanceof Error
                    ? error
                    : new Error(String(error)));
            }
            return this;
        }
        this.handleSetRequest(value, undefined, context).then((value) => {
            if (callback) {
                if (value != null) { // possible write response, which may well be 0, false or an empty string
                    callback(null, value);
                }
                else {
                    callback(null);
                }
            }
        }, (reason) => {
            if (callback) {
                callback(reason);
            }
        });
        return this;
    }
    updateValue(value, callback, context) {
        if (value instanceof Error) {
            this.statusCode = value instanceof HapStatusError
                ? value.hapStatus
                : extractHAPStatusFromError(value);
            if (callback) {
                callback();
            }
            return this;
        }
        if (callback && !context && typeof callback !== 'function') {
            context = callback;
            callback = undefined;
        }
        try {
            value = this.validateUserInput(value);
        }
        catch (error) {
            this.characteristicWarning((error instanceof Error && error.message) || 'Unknown error', CharacteristicWarningType.ERROR_MESSAGE, errorStack(error));
            if (callback) {
                callback();
            }
            return this;
        }
        this.statusCode = HAPStatus.SUCCESS;
        const oldValue = this.value;
        this.value = value;
        if (callback) {
            callback();
        }
        this.emit(CharacteristicEventTypes.CHANGE, {
            originator: undefined,
            oldValue,
            newValue: value,
            reason: ChangeReason.UPDATE,
            context,
        });
        return this; // for chaining
    }
    /**
     * This method acts similarly to {@link updateValue} by setting the current value of the characteristic
     * without calling any {@link CharacteristicEventTypes.SET} or {@link onSet} handlers.
     * The difference is that this method forces an event notification sent (updateValue only sends one if the value changed).
     * This is especially useful for characteristics like {@link Characteristic.ButtonEvent} or {@link Characteristic.ProgrammableSwitchEvent}.
     *
     * @param value - The new value.
     * @param context - Passed to the {@link CharacteristicEventTypes.CHANGE} event handler.
     */
    sendEventNotification(value, context) {
        value = this.validateUserInput(value); // may throw, and then nothing has changed
        this.statusCode = HAPStatus.SUCCESS;
        const oldValue = this.value;
        this.value = value;
        this.emit(CharacteristicEventTypes.CHANGE, {
            originator: undefined,
            oldValue,
            newValue: value,
            reason: ChangeReason.EVENT,
            context,
        });
        return this; // for chaining
    }
    /**
     * Called when a HAP request wants to know the current value of the characteristic.
     *
     * @param connection - The HAP connection from which the request originated from.
     * @param context - Passed on to the handler and to the listeners of the change event.
     * @private
     */
    async handleGetRequest(connection, context) {
        if (!this.props.perms.includes(Perms.PAIRED_READ)) { // check if we are allowed to read from this characteristic
            throw HAPStatus.WRITE_ONLY_CHARACTERISTIC;
        }
        // A transient characteristic answers its writer's plain read with the answer that writer holds, ahead of any read handler, because a plain read is the
        // only way an answer reaches a writer whose request asked for no write response.
        const held = this.props.transient && connection
            ? this.transientAnswers?.get(connection)
            : undefined;
        if (held) {
            this.statusCode = HAPStatus.SUCCESS;
            return held.value;
        }
        if (this.UUID === Characteristic.ProgrammableSwitchEvent.UUID) {
            // special workaround for event only programmable switch event, which must always return null
            return null;
        }
        if (this.getHandler) {
            if (this.listenerCount(CharacteristicEventTypes.GET) > 0) {
                this.characteristicWarning('Ignoring on(\'get\') handler as onGet handler was defined instead');
            }
            try {
                let value = await this.getHandler(context, connection);
                this.statusCode = HAPStatus.SUCCESS;
                try {
                    value = this.validateUserInput(value);
                }
                catch (error) {
                    this.characteristicWarning(`An illegal value was supplied by the read handler for characteristic: ${errorMessage(error)}`, CharacteristicWarningType.WARN_MESSAGE, errorStack(error));
                    this.statusCode = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
                    return Promise.reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                }
                if (this.props.transient) {
                    return value;
                }
                const oldValue = this.value;
                this.value = value;
                if (oldValue !== value) { // emit a change event if necessary
                    this.emit(CharacteristicEventTypes.CHANGE, {
                        originator: connection,
                        oldValue,
                        newValue: value,
                        reason: ChangeReason.READ,
                        context,
                    });
                }
                return value;
            }
            catch (error) {
                if (typeof error === 'number') {
                    const hapStatusError = new HapStatusError(error);
                    this.statusCode = hapStatusError.hapStatus;
                }
                else if (error instanceof HapStatusError) {
                    this.statusCode = error.hapStatus;
                }
                else {
                    this.characteristicWarning(`Unhandled error thrown inside read handler for characteristic: ${errorMessage(error)}`, CharacteristicWarningType.ERROR_MESSAGE, errorStack(error));
                    this.statusCode = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
                }
                throw this.statusCode;
            }
        }
        if (this.listenerCount(CharacteristicEventTypes.GET) === 0) {
            // A transient characteristic answers the default ahead of the status check: a status a refused write left never answers a read.
            if (this.props.transient) {
                return this.getDefaultValue();
            }
            if (this.statusCode) {
                throw this.statusCode;
            }
            try {
                return this.validateUserInput(this.value);
            }
            catch (error) {
                this.characteristicWarning(`An illegal value was supplied by setting \`value\` for characteristic: ${errorMessage(error)}`, CharacteristicWarningType.WARN_MESSAGE, errorStack(error));
                return Promise.reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
            }
        }
        return new Promise((resolve, reject) => {
            try {
                this.emit(CharacteristicEventTypes.GET, once((status, value) => {
                    if (status) {
                        if (typeof status === 'number') {
                            const hapStatusError = new HapStatusError(status);
                            this.statusCode = hapStatusError.hapStatus;
                        }
                        else if (status instanceof HapStatusError) {
                            this.statusCode = status.hapStatus;
                        }
                        else {
                            debug('[%s] Received error from get handler %s', this.displayName, status.stack);
                            this.statusCode = extractHAPStatusFromError(status);
                        }
                        reject(this.statusCode);
                        return;
                    }
                    this.statusCode = HAPStatus.SUCCESS;
                    try {
                        value = this.validateUserInput(value);
                    }
                    catch (error) {
                        // this runs inside the plugin's callback; a throw would land in the plugin and leave the request unanswered
                        this.characteristicWarning(`An illegal value was supplied by the read handler for characteristic: ${errorMessage(error)}`, CharacteristicWarningType.WARN_MESSAGE, errorStack(error));
                        this.statusCode = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
                        reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                        return;
                    }
                    if (this.props.transient) {
                        resolve(value);
                        return;
                    }
                    const oldValue = this.value;
                    this.value = value;
                    resolve(value);
                    if (oldValue !== value) { // emit a change event if necessary
                        this.emit(CharacteristicEventTypes.CHANGE, {
                            originator: connection,
                            oldValue,
                            newValue: value,
                            reason: ChangeReason.READ,
                            context,
                        });
                    }
                }), context, connection);
            }
            catch (error) {
                this.characteristicWarning(`Unhandled error thrown inside read handler for characteristic: ${errorMessage(error)}`, CharacteristicWarningType.ERROR_MESSAGE, errorStack(error));
                this.statusCode = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
                reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
            }
        });
    }
    /**
     * Called when a HAP request updates the current value of the characteristic.
     *
     * @param value - The updated value
     * @param connection - The connection from which the request originated from
     * @param context - Passed on to the handler and to the listeners of the change event.
     * @param unreadable - The accessory's report of a write a handler of the library refused as a value it could not read, called before the write is
     * rejected with the status that refusal carries, and never for a refusal of a plugin's own.
     * @returns Promise resolve to void in normal operation. When characteristic supports write-response, HAP
     * requests a write-response and the set handler returns a write-response value, the respective
     * write response value is resolved.
     * @private
     */
    async handleSetRequest(value, connection, context, unreadable) {
        if (connection !== undefined) {
            // if connection is undefined, the set "request" comes from the setValue method.
            // for setValue a value of "null" is allowed and checked via validateUserInput.
            try {
                value = this.validateClientSuppliedValue(value);
            }
            catch (e) {
                debug(`[${this.displayName}]`, errorMessage(e));
                this.answerTransientWrite(connection);
                return Promise.reject(HAPStatus.INVALID_VALUE_IN_REQUEST);
            }
        }
        // only now: a write which was refused above changes nothing, so it must not clear an error state either
        this.statusCode = HAPStatus.SUCCESS;
        const oldValue = this.value;
        if (this.setHandler) {
            if (this.listenerCount(CharacteristicEventTypes.SET) > 0) {
                this.characteristicWarning('Ignoring on(\'set\') handler as onSet handler was defined instead');
            }
            // A transient write's answer is held only while the handler that made it is still installed. A handler taken off or replaced while its write ran
            // belongs to an owner that has released its answers since, at its destroy among them, and an answer held then would outlive that release. The
            // write itself is answered either way.
            const handler = this.setHandler;
            try {
                const writeResponse = await this.setHandler(value, context, connection);
                const held = this.setHandler === handler;
                this.statusCode = HAPStatus.SUCCESS;
                if (writeResponse != null && this.props.perms.includes(Perms.WRITE_RESPONSE)) {
                    const response = this.validateUserInput(writeResponse);
                    if (this.props.transient) {
                        this.answerTransientWrite(connection, held ? response : undefined);
                    }
                    else {
                        this.value = response;
                    }
                    return response;
                }
                else {
                    if (this.props.transient) {
                        this.answerWithoutWriteResponse(connection, held ? writeResponse : undefined);
                        return;
                    }
                    if (writeResponse != null) {
                        this.characteristicWarning('SET handler returned write response value, though the characteristic doesn\'t support write response', CharacteristicWarningType.DEBUG_MESSAGE);
                    }
                    this.value = value;
                    this.emit(CharacteristicEventTypes.CHANGE, {
                        originator: connection,
                        oldValue,
                        newValue: value,
                        reason: ChangeReason.WRITE,
                        context,
                    });
                    return;
                }
            }
            catch (error) {
                this.answerTransientWrite(connection);
                if (typeof error === 'number') {
                    const hapStatusError = new HapStatusError(error);
                    this.statusCode = hapStatusError.hapStatus;
                }
                else if (error instanceof HapStatusError) {
                    this.statusCode = error.hapStatus;
                    if (error instanceof UnreadableWriteError) {
                        unreadable?.();
                    }
                }
                else {
                    this.characteristicWarning(`Unhandled error thrown inside write handler for characteristic: ${errorMessage(error)}`, CharacteristicWarningType.ERROR_MESSAGE, errorStack(error));
                    this.statusCode = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
                }
                throw this.statusCode;
            }
        }
        if (this.listenerCount(CharacteristicEventTypes.SET) === 0) {
            if (this.props.transient) {
                this.answerTransientWrite(connection);
                return Promise.resolve();
            }
            this.value = value;
            this.emit(CharacteristicEventTypes.CHANGE, {
                originator: connection,
                oldValue,
                newValue: value,
                reason: ChangeReason.WRITE,
                context,
            });
            return Promise.resolve();
        }
        else {
            return new Promise((resolve, reject) => {
                try {
                    this.emit(CharacteristicEventTypes.SET, value, once((status, writeResponse) => {
                        if (status) {
                            this.answerTransientWrite(connection);
                            if (typeof status === 'number') {
                                const hapStatusError = new HapStatusError(status);
                                this.statusCode = hapStatusError.hapStatus;
                            }
                            else if (status instanceof HapStatusError) {
                                this.statusCode = status.hapStatus;
                                if (status instanceof UnreadableWriteError) {
                                    unreadable?.();
                                }
                            }
                            else {
                                debug('[%s] Received error from set handler %s', this.displayName, status.stack);
                                this.statusCode = extractHAPStatusFromError(status);
                            }
                            reject(this.statusCode);
                            return;
                        }
                        this.statusCode = HAPStatus.SUCCESS;
                        if (writeResponse != null && this.props.perms.includes(Perms.WRITE_RESPONSE)) {
                            // support write response simply by letting the implementor pass the response as second argument to the callback
                            let response;
                            try {
                                response = this.validateUserInput(writeResponse);
                            }
                            catch (error) {
                                // this runs inside the plugin's callback; a throw would land in the plugin and leave the request unanswered
                                this.characteristicWarning(`An illegal write response value was supplied by the write handler for characteristic: ${errorMessage(error)}`, CharacteristicWarningType.WARN_MESSAGE, errorStack(error));
                                this.statusCode = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
                                this.answerTransientWrite(connection);
                                reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                                return;
                            }
                            if (this.props.transient) {
                                this.answerTransientWrite(connection, response);
                            }
                            else {
                                this.value = response;
                            }
                            resolve(response);
                        }
                        else {
                            if (this.props.transient) {
                                this.answerWithoutWriteResponse(connection, writeResponse);
                                resolve();
                                return;
                            }
                            if (writeResponse != null) {
                                this.characteristicWarning('SET handler returned write response value, though the characteristic doesn\'t support write response', CharacteristicWarningType.DEBUG_MESSAGE);
                            }
                            this.value = value;
                            resolve();
                            this.emit(CharacteristicEventTypes.CHANGE, {
                                originator: connection,
                                oldValue,
                                newValue: value,
                                reason: ChangeReason.WRITE,
                                context,
                            });
                        }
                    }), context, connection);
                }
                catch (error) {
                    this.characteristicWarning(`Unhandled error thrown inside write handler for characteristic: ${errorMessage(error)}`, CharacteristicWarningType.ERROR_MESSAGE, errorStack(error));
                    this.statusCode = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
                    this.answerTransientWrite(connection);
                    reject(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                }
            });
        }
    }
    /**
     * Releases the answers a transient characteristic holds for its writers: one connection's, its close listener and its extra max-listener slot with it,
     * or every connection's when none is given. A connection that holds no answer is left as it was, its listeners and its max listeners untouched. The
     * owning classes call this at each boundary that ends or bounds an answer, a session's end or the service's reset among them, and the connection's close
     * and its refused or answerless writes reach it as well.
     * @param connection - The connection whose answer goes, or `undefined` for every connection's.
     * @private
     */
    releaseTransientAnswers(connection) {
        const answers = this.transientAnswers;
        if (!answers) {
            return;
        }
        // The writers are read into an array first, which is why the loop deletes from a map it is not walking.
        const writers = connection
            ? [connection]
            : Array.from(answers.keys());
        for (const writer of writers) {
            const answer = answers.get(writer);
            if (answer) {
                answers.delete(writer);
                writer.removeListener(HAPConnectionEvent.CLOSED, answer.listener);
                writer.setMaxListeners(writer.getMaxListeners() - 1);
            }
        }
    }
    /* Settles a transient write's answer for its writer: an answer holds, replacing the one the connection held, and a write that is refused or answers
     * nothing releases it. A write without a connection, which a plugin makes, and a write to a characteristic that is not transient touch nothing.
     */
    answerTransientWrite(connection, answer) {
        if (!this.props.transient || connection === undefined) {
            return;
        }
        if (answer == null) {
            this.releaseTransientAnswers(connection);
            return;
        }
        // A connection that is not alive is closing or closed, and a closed one would never release an answer, because its close listeners have run and been
        // removed: it holds nothing.
        if (!connection.isAlive()) {
            this.releaseTransientAnswers(connection);
            return;
        }
        this.transientAnswers ??= new Map();
        const held = this.transientAnswers.get(connection);
        if (held) {
            held.value = answer;
            return;
        }
        // The first answer a connection holds adds one close listener and one max-listener slot, as ConnectionSessions does, and its release removes both.
        const listener = () => this.releaseTransientAnswers(connection);
        this.transientAnswers.set(connection, { listener, value: answer });
        connection.setMaxListeners(connection.getMaxListeners() + 1);
        connection.on(HAPConnectionEvent.CLOSED, listener);
    }
    /* A transient write's handler that returns an answer without the Write Response permission, Setup Endpoints' case, holds it once it validates as a write
     * response would, because a plain read is the only way it reaches its writer. One that fails validation holds nothing and logs the warning any handler
     * returning a response without the permission logs, and its author still hears of it.
     */
    answerWithoutWriteResponse(connection, writeResponse) {
        if (writeResponse == null) {
            this.answerTransientWrite(connection);
            return;
        }
        let answer;
        try {
            answer = this.validateUserInput(writeResponse);
        }
        catch {
            this.characteristicWarning('SET handler returned write response value, though the characteristic doesn\'t support write response', CharacteristicWarningType.DEBUG_MESSAGE);
            this.answerTransientWrite(connection);
            return;
        }
        this.answerTransientWrite(connection, answer);
    }
    /**
     * Called once a HomeKit controller subscribes to events of this characteristic.
     * @private
     */
    subscribe() {
        if (this.subscriptions === 0) {
            this.emit(CharacteristicEventTypes.SUBSCRIBE);
        }
        this.subscriptions++;
    }
    /**
     * Called once a HomeKit controller unsubscribes from events of this characteristic or a HomeKit controller
     * which was subscribed to this characteristic disconnects.
     * @private
     */
    unsubscribe() {
        const wasOne = this.subscriptions === 1;
        this.subscriptions--;
        this.subscriptions = Math.max(this.subscriptions, 0);
        if (wasOne) {
            this.emit(CharacteristicEventTypes.UNSUBSCRIBE);
        }
    }
    getDefaultValue() {
        // noinspection JSDeprecatedSymbols
        switch (this.props.format) {
            case Formats.BOOL:
                return false;
            case Formats.STRING:
                switch (this.UUID) {
                    case Characteristic.Manufacturer.UUID:
                        return 'Default-Manufacturer';
                    case Characteristic.Model.UUID:
                        return 'Default-Model';
                    case Characteristic.SerialNumber.UUID:
                        return 'Default-SerialNumber';
                    case Characteristic.FirmwareRevision.UUID:
                        return '0.0.0';
                    default:
                        return '';
                }
            case Formats.DATA:
                return ''; // who knows!
            case Formats.TLV8:
                return ''; // who knows!
            case Formats.INT:
            case Formats.FLOAT:
            case Formats.UINT8:
            case Formats.UINT16:
            case Formats.UINT32:
            case Formats.UINT64:
                switch (this.UUID) {
                    case Characteristic.CurrentTemperature.UUID:
                        return 0; // some existing integrations expect this to be 0 by default
                    default: {
                        if (this.props.validValues?.length && typeof this.props.validValues[0] === 'number') {
                            return this.props.validValues[0];
                        }
                        if (typeof this.props.minValue === 'number' && Number.isFinite(this.props.minValue)) {
                            return this.props.minValue;
                        }
                        return 0;
                    }
                }
            default:
                return 0;
        }
    }
    /**
     * Checks if the value received from the HAP request is valid.
     * If returned false the received value is not valid and {@link HAPStatus.INVALID_VALUE_IN_REQUEST}
     * must be returned.
     * @param value - Value supplied by the HomeKit controller
     */
    validateClientSuppliedValue(value) {
        if (value == null) {
            throw new Error(`Client supplied invalid value for ${this.props.format}: ${value}`);
        }
        switch (this.props.format) {
            case Formats.BOOL: {
                if (typeof value === 'boolean') {
                    return value;
                }
                if (typeof value === 'number' && (value === 1 || value === 0)) {
                    return Boolean(value);
                }
                throw new Error(`Client supplied invalid type for ${this.props.format}: "${value}" (${typeof value})`);
            }
            case Formats.INT:
            case Formats.FLOAT:
            case Formats.UINT8:
            case Formats.UINT16:
            case Formats.UINT32:
            case Formats.UINT64: {
                if (typeof value === 'boolean') {
                    value = value ? 1 : 0;
                }
                if (typeof value !== 'number' || !Number.isFinite(value)) {
                    throw new TypeError(`Client supplied invalid type for ${this.props.format}: "${value}" (${typeof value})`);
                }
                if (isIntegerNumericFormat(this.props.format) && !Number.isInteger(value)) {
                    throw new TypeError(`Client supplied a value of ${value}, which is not a whole number, for ${this.props.format}`);
                }
                const numericMin = maxWithUndefined(this.props.minValue, numericLowerBound(this.props.format));
                const numericMax = minWithUndefined(this.props.maxValue, numericUpperBound(this.props.format));
                if (typeof numericMin === 'number' && value < numericMin) {
                    throw new Error(`Client supplied value of ${value} is less than the minimum allowed value of ${numericMin}`);
                }
                if (typeof numericMax === 'number' && value > numericMax) {
                    throw new Error(`Client supplied value of ${value} is greater than the maximum allowed value of ${numericMax}`);
                }
                if (this.props.validValues && !this.props.validValues.includes(value)) {
                    throw new Error(`Client supplied value of ${value} is not in ${this.props.validValues.toString()}`);
                }
                if (this.props.validValueRanges && this.props.validValueRanges.length === 2) {
                    if (value < this.props.validValueRanges[0]) {
                        throw new Error(`Client supplied value of ${value} is less than the minimum allowed value of ${this.props.validValueRanges[0]}`);
                    }
                    if (value > this.props.validValueRanges[1]) {
                        throw new Error(`Client supplied value of ${value} is greater than the maximum allowed value of ${this.props.validValueRanges[1]}`);
                    }
                }
                return value;
            }
            case Formats.STRING: {
                if (typeof value !== 'string') {
                    throw new TypeError(`Client supplied invalid type for ${this.props.format}: "${value}" (${typeof value})`);
                }
                const maxLength = this.props.maxLen ?? 64; // default is 64; max is 256 which is set in setProps
                if (value.length > maxLength) {
                    throw new Error(`Client supplied value length of ${value.length} exceeds maximum length allowed of ${maxLength}`);
                }
                return value;
            }
            case Formats.DATA: {
                if (typeof value !== 'string') {
                    throw new TypeError(`Client supplied invalid type for ${this.props.format}: "${value}" (${typeof value})`);
                }
                // we don't validate base64 here
                const maxLength = this.props.maxDataLen ?? 0x200000; // default is 0x200000
                if (value.length > maxLength) {
                    throw new Error(`Client supplied value length of ${value.length} exceeds maximum length allowed of ${maxLength}`);
                }
                return value;
            }
            case Formats.TLV8:
                if (typeof value !== 'string') {
                    throw new TypeError(`Client supplied invalid type for ${this.props.format}: "${value}" (${typeof value})`);
                }
                return value;
        }
        return value;
    }
    /**
     * Checks if the value received from the API call is valid.
     * It adjusts the value where it makes sense, prints a warning where values may be rejected with an error
     * in the future and throws an error which can't be converted to a valid value.
     *
     * @param value - The value received from the API call
     * @param warningType - Optionally defines the warning type to use when raising a {@link CharacteristicEventTypes.CHARACTERISTIC_WARNING}.
     */
    validateUserInput(value, warningType = CharacteristicWarningType.WARN_MESSAGE) {
        if (value === null) {
            if (this.UUID === Characteristic.Model.UUID || this.UUID === Characteristic.SerialNumber.UUID) { // mirrors the statement in case: Formats.STRING
                this.characteristicWarning('characteristic must have a non null value otherwise HomeKit will reject this accessory, ignoring new value', CharacteristicWarningType.ERROR_MESSAGE);
                return this.value; // don't change the value
            }
            if (this.props.format === Formats.DATA || this.props.format === Formats.TLV8) {
                return value; // TLV8 and DATA formats are allowed to have null as a value
            }
            /**
             * A short disclaimer here.
             * null is actually a perfectly valid value for characteristics to have.
             * The Home app will show "no response" for some characteristics for which it can't handle null
             * but ultimately it's valid and the developer's decision what to return.
             * BUT: for historical reasons hap-nodejs did replace null with the last known value and thus
             * homebridge devs started adopting this method as a way of not changing the value in a GET handler.
             * As an intermediate step we kept the behavior but added a warning printed to the console.
             * In a future update we will do the breaking change of returning null below!
             */
            // The UUID is read once in uppercase, the case Apple's base and its definitions are written in. An Apple characteristic built with its UUID in
            // lowercase is then read as Apple's, and Programmable Switch Event keeps its exemption whatever the case of its UUID.
            const uuid = this.UUID.toUpperCase();
            if (uuid.endsWith(BASE_UUID)) { // we have an apple defined characteristic (at least assuming nobody else uses the UUID namespace)
                if (uuid === Characteristic.ProgrammableSwitchEvent.UUID) {
                    return value; // null is allowed as a value for ProgrammableSwitchEvent
                }
                this.characteristicWarning('characteristic was supplied illegal value: null! Home App will reject null for Apple defined characteristics', warningType);
                // if the value has been set previously, return it now, otherwise continue with validation to have a default value set.
                if (this.value !== null) {
                    return this.value;
                }
            }
            else {
                // we currently allow null for any custom defined characteristics
                return value;
            }
        }
        switch (this.props.format) {
            case Formats.BOOL: {
                if (typeof value === 'boolean') {
                    return value;
                }
                if (typeof value === 'number') {
                    return value === 1;
                }
                if (typeof value === 'string') {
                    return value === '1' || value === 'true';
                }
                this.characteristicWarning(`characteristic value expected boolean and received ${typeof value}`, warningType);
                return false;
            }
            case Formats.INT:
            case Formats.FLOAT:
            case Formats.UINT8:
            case Formats.UINT16:
            case Formats.UINT32:
            case Formats.UINT64: {
                if (typeof value === 'boolean') {
                    value = value ? 1 : 0;
                }
                if (typeof value === 'string') {
                    value = this.props.format === Formats.FLOAT
                        ? Number.parseFloat(value)
                        : parseInt(value, 10);
                }
                if (typeof value !== 'number' || !Number.isFinite(value)) {
                    this.characteristicWarning(`characteristic value expected valid finite number and received "${value}" (${typeof value})`, warningType);
                    value = typeof this.value === 'number'
                        ? this.value
                        : this.props.minValue || 0;
                }
                const numericMin = maxWithUndefined(this.props.minValue, numericLowerBound(this.props.format));
                let numericMax = minWithUndefined(this.props.maxValue, numericUpperBound(this.props.format));
                let stepValue;
                if (this.props.format === Formats.FLOAT) {
                    stepValue = this.props.minStep;
                }
                else {
                    stepValue = maxWithUndefined(this.props.minStep, 1);
                }
                if (stepValue != null && stepValue > 0) {
                    const minValue = this.props.minValue ?? 0;
                    if (numericMax != null) {
                        const steps = wholeSteps(numericMax - minValue, stepValue);
                        numericMax = Math.min(numericMax, stepValue * steps + minValue);
                    }
                    value = stepValue * Math.round((value - minValue) / stepValue) + minValue;
                    if (numericMax != null && value > numericMax && value - numericMax < 1e-9) {
                        value = numericMax; // 0.1 * 3 comes out as 0.30000000000000004, which is the maximum of 0.3 and not above it
                    }
                }
                if (numericMin != null && value < numericMin) {
                    this.characteristicWarning(`characteristic was supplied illegal value: number ${value} exceeded minimum of ${numericMin}`, warningType);
                    value = numericMin;
                }
                if (numericMax != null && value > numericMax) {
                    this.characteristicWarning(`characteristic was supplied illegal value: number ${value} exceeded maximum of ${numericMax}`, warningType);
                    value = numericMax;
                }
                if (this.props.validValues && !this.props.validValues.includes(value)) {
                    this.characteristicWarning(`characteristic value ${value} is not contained in valid values array`, warningType);
                    return this.props.validValues.includes(this.value)
                        ? this.value
                        : (this.props.validValues[0] || 0);
                }
                if (this.props.validValueRanges && this.props.validValueRanges.length === 2) {
                    if (value < this.props.validValueRanges[0]) {
                        this.characteristicWarning(`characteristic was supplied illegal value: number ${value} not contained in valid value range of `
                            + `${this.props.validValueRanges}, supplying illegal values will throw errors in the future`, warningType);
                        value = this.props.validValueRanges[0];
                    }
                    else if (value > this.props.validValueRanges[1]) {
                        this.characteristicWarning(`characteristic was supplied illegal value: number ${value} not contained in valid value range of `
                            + `${this.props.validValueRanges}, supplying illegal values will throw errors in the future`, warningType);
                        value = this.props.validValueRanges[1];
                    }
                }
                return value;
            }
            case Formats.STRING: {
                if (typeof value === 'number') {
                    this.characteristicWarning('characteristic was supplied illegal value: number instead of string, '
                        + 'supplying illegal values will throw errors in the future', warningType);
                    value = String(value);
                }
                if (typeof value !== 'string') {
                    this.characteristicWarning(`characteristic value expected string and received ${typeof value}`, warningType);
                    // keep what is there. Turning the value into text would store the words "undefined" or "null".
                    value = typeof this.value === 'string'
                        ? this.value
                        : '';
                }
                // mirrors the case value = null at the beginning
                if (value.length <= 1 && (this.UUID === Characteristic.Model.UUID || this.UUID === Characteristic.SerialNumber.UUID)) {
                    this.characteristicWarning('characteristic must have a length of more than 1 character otherwise'
                        + ' HomeKit will reject this accessory, ignoring new value', warningType);
                    return this.value; // just return the current value
                }
                const maxLength = this.props.maxLen ?? 64; // default is 64 (max is 256 which is set in setProps)
                if (value.length > maxLength) {
                    this.characteristicWarning(`characteristic was supplied illegal value: string '${value}' exceeded max length of ${maxLength}`, warningType);
                    value = value.substring(0, maxLength);
                    // an emoji (and any character past U+FFFF) takes two UTF-16 code units: when the cut fell between them,
                    // drop the first half too, as half a character is not valid text
                    const last = value.charCodeAt(value.length - 1);
                    if (last >= 0xD800 && last <= 0xDBFF) {
                        value = value.substring(0, value.length - 1);
                    }
                }
                return value;
            }
            case Formats.DATA:
                if (typeof value !== 'string') {
                    throw new TypeError('characteristic with DATA format must have string value');
                }
                if (this.props.maxDataLen != null && value.length > this.props.maxDataLen) {
                    // can't cut it as we would basically set binary rubbish afterwards
                    throw new Error('characteristic with DATA format exceeds specified maxDataLen');
                }
                return value;
            case Formats.TLV8:
                if (value === undefined) {
                    this.characteristicWarning('characteristic was supplied illegal value: undefined', warningType);
                    return this.value;
                }
                return value; // we trust that this is valid tlv8
        }
        // hopefully it shouldn't get to this point
        if (value === undefined) {
            this.characteristicWarning('characteristic was supplied illegal value: undefined', CharacteristicWarningType.ERROR_MESSAGE);
            return this.value;
        }
        return value;
    }
    /**
     * @private
     */
    _assignID(identifierCache, accessoryName, serviceUUID, serviceSubtype) {
        // generate our IID based on our UUID
        this.iid = identifierCache.getIID(accessoryName, serviceUUID, serviceSubtype, this.UUID);
    }
    /**
     * @param message - what went wrong.
     * @param type - the severity the subscribers see.
     * @param stack - where it was raised.
     * @param reportWhenUnheard - print to the console if nothing is subscribed, and hand the listeners the warning as a declaration's, which a service on no
     * accessory prints where nothing subscribes to it. **Only for a message that describes how a characteristic was DECLARED.** A characteristic that is
     * not part of a service yet has nothing subscribed to its warnings, and a declaration is made in the constructor, which is exactly where a plugin gets
     * it wrong - so those warnings would otherwise vanish. Every other warning quotes the offending characteristic VALUE (see {@link validateUserInput}),
     * and on something like {@link Characteristic.PasswordSetting} that value is the secret itself, so those keep the long-standing behavior of going
     * nowhere until an accessory is listening.
     */
    characteristicWarning(message, type = CharacteristicWarningType.WARN_MESSAGE, 
    // eslint-disable-next-line unicorn/error-message -- only here to capture the stack
    stack = new Error().stack, reportWhenUnheard = false) {
        const heard = this.emit(CharacteristicEventTypes.CHARACTERISTIC_WARNING, type, message, stack, reportWhenUnheard);
        if (!heard && reportWhenUnheard) {
            printDeclarationWarning(this, message, stack);
        }
    }
    /**
     * @param event
     * @private
     */
    removeAllListeners(event) {
        if (!event) {
            this.removeOnGet();
            this.removeOnSet();
        }
        return super.removeAllListeners(event);
    }
    /**
     * @param characteristic
     * @private
     */
    replaceBy(characteristic) {
        // a copy, lists included: otherwise a later setProps() on one of the two would change the other as well
        this.props = {
            ...characteristic.props,
            perms: [...characteristic.props.perms],
            validValues: characteristic.props.validValues && [...characteristic.props.validValues],
            validValueRanges: characteristic.props.validValueRanges && [...characteristic.props.validValueRanges],
            adminOnlyAccess: characteristic.props.adminOnlyAccess && [...characteristic.props.adminOnlyAccess],
        };
        this.updateValue(characteristic.value);
        const getListeners = characteristic.listeners(CharacteristicEventTypes.GET);
        if (getListeners.length) {
            // the callback can only be called once, so we remove all old listeners
            this.removeAllListeners(CharacteristicEventTypes.GET);
            for (const listener of getListeners) {
                this.addListener(CharacteristicEventTypes.GET, listener);
            }
        }
        this.removeOnGet();
        if (characteristic.getHandler) {
            this.onGet(characteristic.getHandler);
        }
        const setListeners = characteristic.listeners(CharacteristicEventTypes.SET);
        if (setListeners.length) {
            // the callback can only be called once, so we remove all old listeners
            this.removeAllListeners(CharacteristicEventTypes.SET);
            for (const listener of setListeners) {
                this.addListener(CharacteristicEventTypes.SET, listener);
            }
        }
        this.removeOnSet();
        if (characteristic.setHandler) {
            this.onSet(characteristic.setHandler);
        }
    }
    /**
     * Returns a JSON representation of this characteristic suitable for delivering to HAP clients. A characteristic the connection may not read, as the
     * accessory decides, answers its default value without its read handler being called.
     * @private
     */
    async toHAP(connection, contactGetHandlers = true, readable = true) {
        const object = this.internalHAPRepresentation();
        if (!this.props.perms.includes(Perms.PAIRED_READ)) {
            object.value = undefined;
        }
        else if (this.UUID === Characteristic.ProgrammableSwitchEvent.UUID) {
            // special workaround for event only programmable switch event, which must always return null
            object.value = null;
        }
        else if (!readable) {
            object.value = formatOutgoingCharacteristicValue(this.getDefaultValue(), this.props);
        }
        else { // query the current value
            const value = contactGetHandlers
                ? await this.handleGetRequest(connection).catch(() => {
                    const value = this.getDefaultValue();
                    debug('[%s] Error getting value for characteristic on /accessories request. Returning default value instead: %s', this.displayName, `${value}`);
                    return value; // use default value
                })
                : this.props.transient
                    ? this.getDefaultValue()
                    : this.value;
            object.value = formatOutgoingCharacteristicValue(value, this.props);
        }
        return object;
    }
    /**
     * Returns the JSON representation of this characteristic the configuration number is hashed from: its value is `null`, but for a type whose value
     * states a camera's configuration, `CONFIGURATION_VALUE_TYPES`, whose value it holds. A change to that value raises the number.
     * @private
     */
    internalHAPRepresentation() {
        assert(this.iid, `iid cannot be undefined for characteristic '${this.displayName}'`);
        // TODO the values of the AccessoryInformation service's characteristics state the accessory's configuration too, and could join the list.
        return {
            'type': toShortForm(this.UUID),
            'iid': this.iid,
            'value': CONFIGURATION_VALUE_TYPES.some(name => Characteristic[name].UUID === this.UUID)
                ? this.value
                : null,
            'perms': this.props.perms,
            'description': this.props.description || this.displayName,
            'format': this.props.format,
            'unit': this.props.unit,
            'minValue': this.props.minValue,
            'maxValue': this.props.maxValue,
            'minStep': this.props.minStep,
            'maxLen': this.props.maxLen,
            'maxDataLen': this.props.maxDataLen,
            'valid-values': this.props.validValues,
            'valid-values-range': this.props.validValueRanges,
        };
    }
    /**
     * Serialize characteristic into json string.
     *
     * @param characteristic - Characteristic object.
     * @private
     */
    static serialize(characteristic) {
        let constructorName;
        if (characteristic.constructor.name !== 'Characteristic') {
            constructorName = characteristic.constructor.name;
        }
        return {
            displayName: characteristic.displayName,
            UUID: characteristic.UUID,
            eventOnlyCharacteristic: characteristic.UUID === Characteristic.ProgrammableSwitchEvent.UUID, // support downgrades for now
            constructorName,
            value: characteristic.props.transient ? null : characteristic.value,
            props: clone({}, characteristic.props),
        };
    }
    /**
     * Deserialize characteristic from json string.
     *
     * @param json - Json string representing a characteristic.
     * @private
     */
    static deserialize(json) {
        let characteristic;
        // The saved name must be one of the characteristic definitions, and it must be the SAME characteristic:
        // a plugin's own class may share its name with a definition (e.g. "Version") while having its own UUID.
        const constructor = json.constructorName && Object.hasOwn(Characteristic, json.constructorName)
            ? Characteristic[json.constructorName]
            : undefined;
        if (typeof constructor === 'function' && constructor.UUID === json.UUID) {
            characteristic = new constructor();
            characteristic.displayName = json.displayName;
            characteristic.setProps(json.props);
        }
        else {
            characteristic = new Characteristic(json.displayName, json.UUID, json.props);
        }
        // A transient characteristic takes no value from the cache, which can predate its flag and hold a value a HAP request carried.
        if (!characteristic.props.transient) {
            characteristic.value = json.value;
        }
        return characteristic;
    }
}
//# sourceMappingURL=Characteristic.js.map