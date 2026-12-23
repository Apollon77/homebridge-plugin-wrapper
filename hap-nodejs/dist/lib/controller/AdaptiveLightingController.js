/* global NodeJS */
import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import createDebug from 'debug';
import { ChangeReason, Characteristic, CharacteristicEventTypes, } from '../Characteristic.js';
import { HAPStatus } from '../HAPServer.js';
import { ColorUtils } from '../util/color-utils.js';
import { errorMessage, errorStack } from '../util/errors.js';
import { guardedEventNotification, guardedUpdate } from '../util/guardedUpdate.js';
import { HapStatusError } from '../util/hapStatusError.js';
import { epochMillisFromMillisSince2001_01_01Buffer } from '../util/time.js';
import * as tlv from '../util/tlv.js';
import { UnreadableWriteError } from '../util/unreadableWriteError.js';
import * as uuid from '../util/uuid.js';
import { DefaultControllerType, } from './Controller.js';
const debug = createDebug('HAP-NodeJS:Controller:TransitionControl');
// lower bound for the update timer, an update interval of zero sent by the controller would otherwise result in a busy loop
const MINIMUM_UPDATE_INTERVAL = 1000;
/**
 * The longest delay a node.js timer holds (about 24.8 days). Node.js fires a timer with a longer delay after 1 ms.
 */
const MAXIMUM_TIMER_DELAY = 2 ** 31 - 1;
var SupportedCharacteristicValueTransitionConfigurationsTypes;
(function (SupportedCharacteristicValueTransitionConfigurationsTypes) {
    SupportedCharacteristicValueTransitionConfigurationsTypes[SupportedCharacteristicValueTransitionConfigurationsTypes["SUPPORTED_TRANSITION_CONFIGURATION"] = 1] = "SUPPORTED_TRANSITION_CONFIGURATION";
})(SupportedCharacteristicValueTransitionConfigurationsTypes || (SupportedCharacteristicValueTransitionConfigurationsTypes = {}));
var SupportedValueTransitionConfigurationTypes;
(function (SupportedValueTransitionConfigurationTypes) {
    SupportedValueTransitionConfigurationTypes[SupportedValueTransitionConfigurationTypes["CHARACTERISTIC_IID"] = 1] = "CHARACTERISTIC_IID";
    SupportedValueTransitionConfigurationTypes[SupportedValueTransitionConfigurationTypes["TRANSITION_TYPE"] = 2] = "TRANSITION_TYPE";
})(SupportedValueTransitionConfigurationTypes || (SupportedValueTransitionConfigurationTypes = {}));
var TransitionType;
(function (TransitionType) {
    TransitionType[TransitionType["BRIGHTNESS"] = 1] = "BRIGHTNESS";
    TransitionType[TransitionType["COLOR_TEMPERATURE"] = 2] = "COLOR_TEMPERATURE";
})(TransitionType || (TransitionType = {}));
var TransitionControlTypes;
(function (TransitionControlTypes) {
    TransitionControlTypes[TransitionControlTypes["READ_CURRENT_VALUE_TRANSITION_CONFIGURATION"] = 1] = "READ_CURRENT_VALUE_TRANSITION_CONFIGURATION";
    TransitionControlTypes[TransitionControlTypes["UPDATE_VALUE_TRANSITION_CONFIGURATION"] = 2] = "UPDATE_VALUE_TRANSITION_CONFIGURATION";
})(TransitionControlTypes || (TransitionControlTypes = {}));
var ReadValueTransitionConfiguration;
(function (ReadValueTransitionConfiguration) {
    ReadValueTransitionConfiguration[ReadValueTransitionConfiguration["CHARACTERISTIC_IID"] = 1] = "CHARACTERISTIC_IID";
})(ReadValueTransitionConfiguration || (ReadValueTransitionConfiguration = {}));
var UpdateValueTransitionConfigurationsTypes;
(function (UpdateValueTransitionConfigurationsTypes) {
    UpdateValueTransitionConfigurationsTypes[UpdateValueTransitionConfigurationsTypes["VALUE_TRANSITION_CONFIGURATION"] = 1] = "VALUE_TRANSITION_CONFIGURATION";
})(UpdateValueTransitionConfigurationsTypes || (UpdateValueTransitionConfigurationsTypes = {}));
var ValueTransitionConfigurationTypes;
(function (ValueTransitionConfigurationTypes) {
    // noinspection JSUnusedGlobalSymbols
    ValueTransitionConfigurationTypes[ValueTransitionConfigurationTypes["CHARACTERISTIC_IID"] = 1] = "CHARACTERISTIC_IID";
    ValueTransitionConfigurationTypes[ValueTransitionConfigurationTypes["TRANSITION_PARAMETERS"] = 2] = "TRANSITION_PARAMETERS";
    ValueTransitionConfigurationTypes[ValueTransitionConfigurationTypes["UNKNOWN_3"] = 3] = "UNKNOWN_3";
    ValueTransitionConfigurationTypes[ValueTransitionConfigurationTypes["UNKNOWN_4"] = 4] = "UNKNOWN_4";
    ValueTransitionConfigurationTypes[ValueTransitionConfigurationTypes["TRANSITION_CURVE_CONFIGURATION"] = 5] = "TRANSITION_CURVE_CONFIGURATION";
    ValueTransitionConfigurationTypes[ValueTransitionConfigurationTypes["UPDATE_INTERVAL"] = 6] = "UPDATE_INTERVAL";
    ValueTransitionConfigurationTypes[ValueTransitionConfigurationTypes["UNKNOWN_7"] = 7] = "UNKNOWN_7";
    ValueTransitionConfigurationTypes[ValueTransitionConfigurationTypes["NOTIFY_INTERVAL_THRESHOLD"] = 8] = "NOTIFY_INTERVAL_THRESHOLD";
})(ValueTransitionConfigurationTypes || (ValueTransitionConfigurationTypes = {}));
var ValueTransitionParametersTypes;
(function (ValueTransitionParametersTypes) {
    ValueTransitionParametersTypes[ValueTransitionParametersTypes["TRANSITION_ID"] = 1] = "TRANSITION_ID";
    ValueTransitionParametersTypes[ValueTransitionParametersTypes["START_TIME"] = 2] = "START_TIME";
    ValueTransitionParametersTypes[ValueTransitionParametersTypes["UNKNOWN_3"] = 3] = "UNKNOWN_3";
})(ValueTransitionParametersTypes || (ValueTransitionParametersTypes = {}));
var TransitionCurveConfigurationTypes;
(function (TransitionCurveConfigurationTypes) {
    TransitionCurveConfigurationTypes[TransitionCurveConfigurationTypes["TRANSITION_ENTRY"] = 1] = "TRANSITION_ENTRY";
    TransitionCurveConfigurationTypes[TransitionCurveConfigurationTypes["ADJUSTMENT_CHARACTERISTIC_IID"] = 2] = "ADJUSTMENT_CHARACTERISTIC_IID";
    TransitionCurveConfigurationTypes[TransitionCurveConfigurationTypes["ADJUSTMENT_MULTIPLIER_RANGE"] = 3] = "ADJUSTMENT_MULTIPLIER_RANGE";
})(TransitionCurveConfigurationTypes || (TransitionCurveConfigurationTypes = {}));
var TransitionEntryTypes;
(function (TransitionEntryTypes) {
    TransitionEntryTypes[TransitionEntryTypes["ADJUSTMENT_FACTOR"] = 1] = "ADJUSTMENT_FACTOR";
    TransitionEntryTypes[TransitionEntryTypes["VALUE"] = 2] = "VALUE";
    TransitionEntryTypes[TransitionEntryTypes["TRANSITION_OFFSET"] = 3] = "TRANSITION_OFFSET";
    TransitionEntryTypes[TransitionEntryTypes["DURATION"] = 4] = "DURATION";
})(TransitionEntryTypes || (TransitionEntryTypes = {}));
var TransitionAdjustmentMultiplierRange;
(function (TransitionAdjustmentMultiplierRange) {
    TransitionAdjustmentMultiplierRange[TransitionAdjustmentMultiplierRange["MINIMUM_ADJUSTMENT_MULTIPLIER"] = 1] = "MINIMUM_ADJUSTMENT_MULTIPLIER";
    TransitionAdjustmentMultiplierRange[TransitionAdjustmentMultiplierRange["MAXIMUM_ADJUSTMENT_MULTIPLIER"] = 2] = "MAXIMUM_ADJUSTMENT_MULTIPLIER";
})(TransitionAdjustmentMultiplierRange || (TransitionAdjustmentMultiplierRange = {}));
var ValueTransitionConfigurationResponseTypes;
(function (ValueTransitionConfigurationResponseTypes) {
    ValueTransitionConfigurationResponseTypes[ValueTransitionConfigurationResponseTypes["VALUE_CONFIGURATION_STATUS"] = 1] = "VALUE_CONFIGURATION_STATUS";
})(ValueTransitionConfigurationResponseTypes || (ValueTransitionConfigurationResponseTypes = {}));
var ValueTransitionConfigurationStatusTypes;
(function (ValueTransitionConfigurationStatusTypes) {
    ValueTransitionConfigurationStatusTypes[ValueTransitionConfigurationStatusTypes["CHARACTERISTIC_IID"] = 1] = "CHARACTERISTIC_IID";
    ValueTransitionConfigurationStatusTypes[ValueTransitionConfigurationStatusTypes["TRANSITION_PARAMETERS"] = 2] = "TRANSITION_PARAMETERS";
    ValueTransitionConfigurationStatusTypes[ValueTransitionConfigurationStatusTypes["TIME_SINCE_START"] = 3] = "TIME_SINCE_START";
})(ValueTransitionConfigurationStatusTypes || (ValueTransitionConfigurationStatusTypes = {}));
function isAdaptiveLightingContext(context) {
    // a plugin may pass anything as context, and `in` throws for a string or a number
    return typeof context === 'object' && context !== null && 'controller' in context;
}
/**
 * Defines in which mode the {@link AdaptiveLightingController} will operate.
 * @group Adaptive Lighting
 */
export var AdaptiveLightingControllerMode;
(function (AdaptiveLightingControllerMode) {
    /**
     * In automatic mode pretty much everything from setup to transition scheduling is done by the controller.
     */
    AdaptiveLightingControllerMode[AdaptiveLightingControllerMode["AUTOMATIC"] = 1] = "AUTOMATIC";
    /**
     * In manual mode setup is done by the controller but the actual transition must be done by the user.
     * This is useful for lights which natively support transitions.
     */
    AdaptiveLightingControllerMode[AdaptiveLightingControllerMode["MANUAL"] = 2] = "MANUAL";
})(AdaptiveLightingControllerMode || (AdaptiveLightingControllerMode = {}));
/**
 * @group Adaptive Lighting
 */
export var AdaptiveLightingControllerEvents;
(function (AdaptiveLightingControllerEvents) {
    /**
     * This event is called once a HomeKit controller enables Adaptive Lighting
     * or a HomeHub sends an updated transition schedule for the next 24 hours.
     * This is also called on startup when AdaptiveLighting was previously enabled.
     */
    AdaptiveLightingControllerEvents["UPDATE"] = "update";
    /**
     * In yet unknown circumstances HomeKit may also send a dedicated disable command
     * via the control point characteristic. You may want to handle that in manual mode as well.
     * The current transition will still be associated with the controller object when this event is called.
     */
    AdaptiveLightingControllerEvents["DISABLED"] = "disable";
})(AdaptiveLightingControllerEvents || (AdaptiveLightingControllerEvents = {}));
/* Reads a transition update whole, changing nothing, and throws for a value it cannot read: a missing entry, an empty one and one too short for its
 * reader. Whether the characteristic it names is the lightbulb's, and whether its curve has the points a transition needs, are the apply's to refuse.
 */
function parseTransitionUpdate(buffer) {
    const updateTransition = tlv.decode(buffer);
    const transitionConfiguration = tlv.decode(updateTransition[UpdateValueTransitionConfigurationsTypes.VALUE_TRANSITION_CONFIGURATION]);
    const iid = tlv.readVariableUIntLE(transitionConfiguration[ValueTransitionConfigurationTypes.CHARACTERISTIC_IID]);
    const param3 = transitionConfiguration[ValueTransitionConfigurationTypes.UNKNOWN_3]?.readUInt8(0); // when present it is always 1
    if (!param3) {
        return { iid };
    }
    const parametersTLV = tlv.decode(transitionConfiguration[ValueTransitionConfigurationTypes.TRANSITION_PARAMETERS]);
    const curveConfiguration = tlv.decodeWithLists(transitionConfiguration[ValueTransitionConfigurationTypes.TRANSITION_CURVE_CONFIGURATION]);
    // both are integers of variable size (and we answer a read with one): read them by the length which was sent
    const updateIntervalBuffer = transitionConfiguration[ValueTransitionConfigurationTypes.UPDATE_INTERVAL];
    const updateInterval = updateIntervalBuffer
        ? tlv.readVariableUIntLE(updateIntervalBuffer)
        : undefined;
    const notifyIntervalThreshold = tlv.readVariableUIntLE(transitionConfiguration[ValueTransitionConfigurationTypes.NOTIFY_INTERVAL_THRESHOLD]);
    const transitionId = parametersTLV[ValueTransitionParametersTypes.TRANSITION_ID];
    const startTime = parametersTLV[ValueTransitionParametersTypes.START_TIME];
    const id3 = parametersTLV[ValueTransitionParametersTypes.UNKNOWN_3]; // this may be undefined
    const startTimeMillis = epochMillisFromMillisSince2001_01_01Buffer(startTime);
    const timeMillisOffset = Date.now() - startTimeMillis;
    const transitionCurve = [];
    let previous;
    // decodeWithLists() only returns a list when the type occurred more than once: a curve of one entry is a plain Buffer
    const transitions = [curveConfiguration[TransitionCurveConfigurationTypes.TRANSITION_ENTRY]].flat();
    for (const entry of transitions) {
        const tlvEntry = tlv.decode(entry);
        const adjustmentFactor = tlvEntry[TransitionEntryTypes.ADJUSTMENT_FACTOR].readFloatLE(0);
        const value = tlvEntry[TransitionEntryTypes.VALUE].readFloatLE(0);
        const transitionOffset = tlv.readVariableUIntLE(tlvEntry[TransitionEntryTypes.TRANSITION_OFFSET]);
        const duration = tlvEntry[TransitionEntryTypes.DURATION]
            ? tlv.readVariableUIntLE(tlvEntry[TransitionEntryTypes.DURATION])
            : undefined;
        if (previous) {
            previous.duration = duration;
        }
        previous = {
            temperature: value,
            brightnessAdjustmentFactor: adjustmentFactor,
            transitionTime: transitionOffset,
        };
        transitionCurve.push(previous);
    }
    const adjustmentIID = tlv.readVariableUIntLE(curveConfiguration[TransitionCurveConfigurationTypes.ADJUSTMENT_CHARACTERISTIC_IID]);
    const adjustmentMultiplierRange = tlv.decode(curveConfiguration[TransitionCurveConfigurationTypes.ADJUSTMENT_MULTIPLIER_RANGE]);
    const minAdjustmentMultiplier = adjustmentMultiplierRange[TransitionAdjustmentMultiplierRange.MINIMUM_ADJUSTMENT_MULTIPLIER].readUInt32LE(0);
    const maxAdjustmentMultiplier = adjustmentMultiplierRange[TransitionAdjustmentMultiplierRange.MAXIMUM_ADJUSTMENT_MULTIPLIER].readUInt32LE(0);
    return {
        iid,
        transition: {
            iid,
            transitionStartMillis: startTimeMillis,
            timeMillisOffset,
            transitionId: uuid.unparse(transitionId),
            transitionStartBuffer: startTime.toString('hex'),
            id3: id3?.toString('hex'),
            brightnessCharacteristicIID: adjustmentIID,
            brightnessAdjustmentRange: {
                minBrightnessValue: minAdjustmentMultiplier,
                maxBrightnessValue: maxAdjustmentMultiplier,
            },
            transitionCurve,
            updateInterval: updateInterval ?? 60000,
            notifyIntervalThreshold,
        },
    };
}
/**
 * This class allows adding Adaptive Lighting support to Lightbulb services.
 * The Lightbulb service MUST have the {@link Characteristic.ColorTemperature} characteristic AND
 * the {@link Characteristic.Brightness} characteristic added.
 * The light may also expose {@link Characteristic.Hue} and {@link Characteristic.Saturation} characteristics
 * (though additional work is required to keep them in sync with the color temperature characteristic. see below)
 *
 * How Adaptive Lighting works:
 *  When enabling AdaptiveLighting the iDevice will send a transition schedule for the next 24 hours.
 *  This schedule will be renewed every 24 hours by a HomeHub in your home
 *  (updating the schedule according to your current day/night situation).
 *  Once enabled the lightbulb will execute the provided transitions. The color temperature value set is always
 *  dependent on the current brightness value. Meaning brighter light will be colder and darker light will be warmer.
 *  HomeKit considers Adaptive Lighting to be disabled as soon as a write happens to either the
 *  Hue/Saturation or the ColorTemperature characteristics.
 *  The AdaptiveLighting state must persist across reboots.
 *
 * The AdaptiveLightingController can be operated in two modes: {@link AdaptiveLightingControllerMode.AUTOMATIC} and
 * {@link AdaptiveLightingControllerMode.MANUAL} with AUTOMATIC being the default.
 * The goal would be that the color transition is done DIRECTLY on the light itself, thus not creating any
 * additional/heavy traffic on the network.
 * So if your light hardware/API supports transitions please go the extra mile and use MANUAL mode.
 *
 *
 *
 * Below is an overview of what you need to do or consider when enabling AdaptiveLighting (categorized by mode).
 * The {@link AdaptiveLightingControllerMode} can be defined with the second constructor argument.
 *
 * <b>AUTOMATIC (Default mode):</b>
 *
 *  This is the easiest mode to setup and needs little to no work from your side for AdaptiveLighting to work.
 *  The AdaptiveLightingController will go through setup procedure with HomeKit and automatically update
 *  the color temperature characteristic based on the current transition schedule.
 *  It is also adjusting the color temperature when a write to the brightness characteristic happens.
 *  Additionally, it will also handle turning off AdaptiveLighting, when it detects a write happening to the
 *  ColorTemperature, Hue or Saturation characteristic (though it can only detect writes coming from HomeKit and
 *  can't detect changes done to the physical devices directly! See below).
 *
 *  So what do you need to consider in automatic mode:
 *   - Brightness and ColorTemperature characteristics MUST be set up. Hue and Saturation may be added for color support.
 *   - Color temperature will be updated every 60 seconds by calling the SET handler of the ColorTemperature characteristic.
 *    So every transition behaves like a regular write to the ColorTemperature characteristic.
 *   - Every transition step is dependent on the current brightness value. Try to keep the internal cache updated
 *    as the controller won't call the GET handler every 60 seconds.
 *    (The cached brightness value is updated on SET/GET operations or by manually calling {@link Characteristic.updateValue}
 *    on the brightness characteristic).
 *   - Detecting changes on the lightbulb side:
 *    Any manual change to ColorTemperature or Hue/Saturation is considered as a signal to turn AdaptiveLighting off.
 *    In order to notify the AdaptiveLightingController of such an event happening OUTSIDE of HomeKit
 *    you must call {@link disableAdaptiveLighting} manually!
 *   - Be aware that even when the light is turned off the transition will continue to call the SET handler
 *    of the ColorTemperature characteristic.
 *   - When using Hue/Saturation:
 *    When using Hue/Saturation in combination with the ColorTemperature characteristic you need to update the
 *    respective other in a particular way depending on if being in "color mode" or "color temperature mode".
 *    When a write happens to Hue/Saturation characteristic it is advised to set the internal value of the
 *    ColorTemperature to the minimal (NOT RAISING an event).
 *    When a write happens to the ColorTemperature characteristic you MUST convert to a proper representation
 *    in hue and saturation values, with RAISING an event.
 *    As noted above you MUST NOT call the {@link Characteristic.setValue} method for this, as this will be considered
 *    a write to the characteristic and will turn off AdaptiveLighting. Instead, you should use
 *    {@link Characteristic.updateValue} for this.
 *    You can and SHOULD use the supplied utility method {@link ColorUtils.colorTemperatureToHueAndSaturation}
 *    for converting mired to hue and saturation values.
 *
 *
 * <b>MANUAL mode:</b>
 *
 *  Manual mode is recommended for any accessories which support transitions natively on the device's end.
 *  Like for example ZigBee lights which support sending transitions directly to the lightbulb which
 *  then get executed ON the lightbulb itself reducing unnecessary network traffic.
 *  Here is a quick overview of what you have to consider to successfully implement AdaptiveLighting support.
 *  The AdaptiveLightingController will also in manual mode do all the setup procedure.
 *  It will also save the transition schedule to keep AdaptiveLighting enabled across reboots.
 *  The "only" thing you have to do yourself is handling the actual transitions, check that event notifications
 *  are only sent in the defined interval threshold, adjust the color temperature when brightness is changed
 *  and signal that Adaptive Lighting should be disabled if ColorTemperature, Hue or Saturation is changed manually.
 *
 *  First step is to set up an event handler for the {@link AdaptiveLightingControllerEvents.UPDATE}, which is called
 *  when AdaptiveLighting is enabled, the HomeHub updates the schedule for the next 24 hours or AdaptiveLighting
 *  is restored on startup.
 *  In the event handler you can get the current schedule via {@link AdaptiveLightingController.getAdaptiveLightingTransitionCurve},
 *  retrieve current intervals like {@link AdaptiveLightingController.getAdaptiveLightingUpdateInterval} or
 *  {@link AdaptiveLightingController.getAdaptiveLightingNotifyIntervalThreshold} and get the date in epoch millis
 *  when the current transition curve started using {@link AdaptiveLightingController.getAdaptiveLightingStartTimeOfTransition}.
 *  Additionally {@link AdaptiveLightingController.getAdaptiveLightingBrightnessMultiplierRange} can be used
 *  to get the valid range for the brightness value to calculate the brightness adjustment factor.
 *  The method {@link AdaptiveLightingController.isAdaptiveLightingActive} can be used to check if AdaptiveLighting is enabled.
 *  Besides actually running the transition (see {@link AdaptiveLightingTransitionCurveEntry}) you must correctly update
 *  the color temperature when the brightness of the lightbulb changes (see {@link AdaptiveLightingTransitionCurveEntry.brightnessAdjustmentFactor}),
 *  and signal when AdaptiveLighting got disabled by calling {@link AdaptiveLightingController.disableAdaptiveLighting}
 *  when ColorTemperature, Hue or Saturation were changed manually.
 *  Lastly you should set up an event handler for the {@link AdaptiveLightingControllerEvents.DISABLED} event.
 *  In yet unknown circumstances HomeKit may also send a dedicated disable command via the control point characteristic.
 *  Be prepared to handle that.
 *
 *  @group Adaptive Lighting
 */
export class AdaptiveLightingController extends EventEmitter {
    stateChangeDelegate;
    lightbulb;
    mode;
    customTemperatureAdjustment;
    adjustmentFactorChangedListener;
    characteristicManualWrittenChangeListener;
    supportedTransitionConfiguration;
    transitionControl;
    activeTransitionCount;
    colorTemperatureCharacteristic;
    brightnessCharacteristic;
    saturationCharacteristic;
    hueCharacteristic;
    activeTransition;
    didRunFirstInitializationStep = false;
    updateTimeout;
    lastTransitionPointInfo;
    lastEventNotificationSent = 0;
    lastNotifiedTemperatureValue = 0;
    lastNotifiedSaturationValue = 0;
    lastNotifiedHueValue = 0;
    /**
     * Creates a new instance of the AdaptiveLightingController.
     * Refer to the {@link AdaptiveLightingController} documentation on how to use it.
     *
     * @param service - The lightbulb to which Adaptive Lighting support should be added.
     * @param options - Optional options to define the operating mode (automatic vs manual).
     */
    constructor(service, options) {
        super();
        this.lightbulb = service;
        this.mode = options?.controllerMode ?? AdaptiveLightingControllerMode.AUTOMATIC;
        this.customTemperatureAdjustment = options?.customTemperatureAdjustment ?? 0;
        assert(this.lightbulb.testCharacteristic(Characteristic.ColorTemperature), 'Lightbulb must have the ColorTemperature characteristic added!');
        assert(this.lightbulb.testCharacteristic(Characteristic.Brightness), 'Lightbulb must have the Brightness characteristic added!');
        this.adjustmentFactorChangedListener = this.handleAdjustmentFactorChanged.bind(this);
        this.characteristicManualWrittenChangeListener = this.handleCharacteristicManualWritten.bind(this);
    }
    /**
     * @private
     */
    controllerId() {
        return `${DefaultControllerType.CHARACTERISTIC_TRANSITION}-${this.lightbulb.getServiceId()}`;
    }
    // ----------- PUBLIC API START -----------
    /**
     * Returns if an Adaptive Lighting transition is currently active.
     */
    isAdaptiveLightingActive() {
        return !!this.activeTransition;
    }
    /**
     * This method can be called to manually disable the current active Adaptive Lighting transition.
     * When using {@link AdaptiveLightingControllerMode.AUTOMATIC} you won't need to call this method.
     * In {@link AdaptiveLightingControllerMode.MANUAL} you must call this method when Adaptive Lighting should be disabled.
     * This is the case when the user manually changes the value of Hue, Saturation or ColorTemperature characteristics
     * (or if any of those values is changed by physical interaction with the lightbulb).
     */
    disableAdaptiveLighting() {
        if (this.updateTimeout) {
            clearTimeout(this.updateTimeout);
            this.updateTimeout = undefined;
        }
        if (this.activeTransition) {
            this.colorTemperatureCharacteristic?.removeListener(CharacteristicEventTypes.CHANGE, this.characteristicManualWrittenChangeListener);
            this.brightnessCharacteristic?.removeListener(CharacteristicEventTypes.CHANGE, this.adjustmentFactorChangedListener);
            this.hueCharacteristic?.removeListener(CharacteristicEventTypes.CHANGE, this.characteristicManualWrittenChangeListener);
            this.saturationCharacteristic?.removeListener(CharacteristicEventTypes.CHANGE, this.characteristicManualWrittenChangeListener);
            this.activeTransition = undefined;
            this.stateChangeDelegate?.();
        }
        this.colorTemperatureCharacteristic = undefined;
        this.brightnessCharacteristic = undefined;
        this.hueCharacteristic = undefined;
        this.saturationCharacteristic = undefined;
        this.lastTransitionPointInfo = undefined;
        this.lastEventNotificationSent = 0;
        this.lastNotifiedTemperatureValue = 0;
        this.lastNotifiedSaturationValue = 0;
        this.lastNotifiedHueValue = 0;
        this.didRunFirstInitializationStep = false;
        if (this.activeTransitionCount) {
            guardedEventNotification(this.activeTransitionCount, 0);
        }
        debug('[%s] Disabling adaptive lighting', this.lightbulb.displayName);
    }
    /**
     * Returns the time where the current transition curve was started in epoch time millis.
     * A transition curve is active for 24 hours typically and is renewed every 24 hours by a HomeHub.
     * Additionally see {@link getAdaptiveLightingTimeOffset}.
     */
    getAdaptiveLightingStartTimeOfTransition() {
        if (!this.activeTransition) {
            throw new Error('There is no active transition!');
        }
        return this.activeTransition.transitionStartMillis;
    }
    /**
     * It is not necessarily given, that we have the same time (or rather the correct time) as the HomeKit controller
     * who set up the transition schedule.
     * Thus we record the delta between our current time and the time sent with the setup request.
     * <code>timeOffset</code> is defined as <code>Date.now() - getAdaptiveLightingStartTimeOfTransition();</code>.
     * So in the case where we actually have a correct local time, it most likely will be positive (due to network latency).
     * But of course it can also be negative.
     */
    getAdaptiveLightingTimeOffset() {
        if (!this.activeTransition) {
            throw new Error('There is no active transition!');
        }
        return this.activeTransition.timeMillisOffset;
    }
    getAdaptiveLightingTransitionCurve() {
        if (!this.activeTransition) {
            throw new Error('There is no active transition!');
        }
        return this.activeTransition.transitionCurve;
    }
    getAdaptiveLightingBrightnessMultiplierRange() {
        if (!this.activeTransition) {
            throw new Error('There is no active transition!');
        }
        return this.activeTransition.brightnessAdjustmentRange;
    }
    /**
     * This method returns the interval (in milliseconds) in which the light should update its internal color temperature
     * (aka changes its physical color).
     * A lightbulb should ideally change this also when turned off in order to have a smooth transition when turning the light on.
     *
     * Typically this evaluates to 60000 milliseconds (60 seconds).
     */
    getAdaptiveLightingUpdateInterval() {
        if (!this.activeTransition) {
            throw new Error('There is no active transition!');
        }
        return this.activeTransition.updateInterval;
    }
    /**
     * Returns the minimum interval threshold (in milliseconds) an accessory may notify HomeKit controllers about a new
     * color temperature value via event notifications (what happens when you call {@link Characteristic.updateValue}).
     * Meaning the accessory should only send event notifications to subscribed HomeKit controllers at the specified interval.
     *
     * Typically this evaluates to 600000 milliseconds (10 minutes).
     */
    getAdaptiveLightingNotifyIntervalThreshold() {
        if (!this.activeTransition) {
            throw new Error('There is no active transition!');
        }
        return this.activeTransition.notifyIntervalThreshold;
    }
    // ----------- PUBLIC API END -----------
    handleActiveTransitionUpdated(calledFromDeserializer = false) {
        if (this.activeTransitionCount) {
            if (!calledFromDeserializer) {
                guardedEventNotification(this.activeTransitionCount, 1);
            }
            else {
                this.activeTransitionCount.value = 1;
            }
        }
        if (this.mode === AdaptiveLightingControllerMode.AUTOMATIC) {
            this.scheduleNextUpdate();
        }
        else if (this.mode === AdaptiveLightingControllerMode.MANUAL) {
            if (!this.activeTransition) {
                throw new Error('There is no active transition!');
            }
            const update = {
                transitionStartMillis: this.activeTransition.transitionStartMillis,
                timeMillisOffset: this.activeTransition.timeMillisOffset,
                transitionCurve: this.activeTransition.transitionCurve,
                brightnessAdjustmentRange: this.activeTransition.brightnessAdjustmentRange,
                updateInterval: this.activeTransition.updateInterval,
                notifyIntervalThreshold: this.activeTransition.notifyIntervalThreshold,
            };
            this.emit(AdaptiveLightingControllerEvents.UPDATE, update);
        }
        else {
            throw new Error(`Unsupported adaptive lighting controller mode: ${this.mode}`);
        }
        if (!calledFromDeserializer) {
            this.stateChangeDelegate?.();
        }
    }
    handleAdaptiveLightingEnabled() {
        if (!this.activeTransition) {
            throw new Error('There is no active transition!');
        }
        this.colorTemperatureCharacteristic = this.lightbulb.getCharacteristic(Characteristic.ColorTemperature);
        this.brightnessCharacteristic = this.lightbulb.getCharacteristic(Characteristic.Brightness);
        this.colorTemperatureCharacteristic.on(CharacteristicEventTypes.CHANGE, this.characteristicManualWrittenChangeListener);
        this.brightnessCharacteristic.on(CharacteristicEventTypes.CHANGE, this.adjustmentFactorChangedListener);
        if (this.lightbulb.testCharacteristic(Characteristic.Hue)) {
            this.hueCharacteristic = this.lightbulb.getCharacteristic(Characteristic.Hue)
                .on(CharacteristicEventTypes.CHANGE, this.characteristicManualWrittenChangeListener);
        }
        if (this.lightbulb.testCharacteristic(Characteristic.Saturation)) {
            this.saturationCharacteristic = this.lightbulb.getCharacteristic(Characteristic.Saturation)
                .on(CharacteristicEventTypes.CHANGE, this.characteristicManualWrittenChangeListener);
        }
    }
    /* A plugin in MANUAL mode hears the disable, while a transition runs, with that transition still associated, as the DISABLED event's doc promises, which
     * is why the event comes first. The controller's own disable runs in the finally whatever a listener throws: the throw goes on to the caller, a
     * factory reset's guard or the transition write's own handler, and adaptive lighting is off by then.
     */
    handleAdaptiveLightingDisabled() {
        try {
            if (this.mode === AdaptiveLightingControllerMode.MANUAL && this.activeTransition) {
                this.emit(AdaptiveLightingControllerEvents.DISABLED);
            }
        }
        finally {
            this.disableAdaptiveLighting();
        }
    }
    handleAdjustmentFactorChanged(change) {
        if (change.newValue === change.oldValue) {
            return;
        }
        // consider the following scenario:
        // a HomeKit controller queries the light (meaning e.g. Brightness, Hue and Saturation characteristics).
        // As of the implementation of the light the brightness characteristic get handler returns first
        // (and returns a value different than the cached value).
        // This change handler gets called and we will update the color temperature accordingly
        // (which also adjusts the internal cached values for Hue and Saturation).
        // After some short time the Hue or Saturation get handler return with the last known value to the plugin.
        // As those values now differ from the cached values (we already updated) we get a call to handleCharacteristicManualWritten
        // which again disables adaptive lighting.
        if (change.reason === ChangeReason.READ) {
            // if the reason is a read request, we expect that Hue/Saturation are also read
            // thus we postpone our update to ColorTemperature a bit.
            // It doesn't ensure that those race conditions do not happen anymore, but with a 1s delay it reduces the possibility by a bit
            setTimeout(() => {
                if (!this.activeTransition) {
                    return; // was disabled in the meantime
                }
                this.scheduleNextUpdate(true);
            }, 1000).unref();
        }
        else {
            this.scheduleNextUpdate(true); // run a dry scheduleNextUpdate to adjust the colorTemperature using the new brightness value
        }
    }
    /**
     * This method is called when a change happens to the Hue/Saturation or ColorTemperature characteristic.
     * When such a write happens (caused by the user changing the color/temperature) Adaptive Lighting must be disabled.
     *
     * @param change
     */
    handleCharacteristicManualWritten(change) {
        // we ignore changes which are the result of calls made to updateValue or sendEventNotification
        // or the result of a changed value returned by a read handler
        // or the change was done by the controller itself
        if (change.reason === ChangeReason.WRITE && !(isAdaptiveLightingContext(change.context) && change.context.controller === this)) {
            debug('[%s] Received a manual write to an characteristic (newValue: %d, oldValue: %d, reason: %s). Thus disabling adaptive lighting!', this.lightbulb.displayName, change.newValue, change.oldValue, change.reason);
            this.disableAdaptiveLighting();
        }
    }
    /**
     * Retrieve the {@link AdaptiveLightingTransitionPoint} for the current timestamp.
     * Returns undefined if the current transition schedule reached its end.
     */
    getCurrentAdaptiveLightingTransitionPoint() {
        if (!this.activeTransition) {
            throw new Error('Cannot calculate current transition point if no transition is active!');
        }
        // adjustedNow is the now() date corrected to the time of the initiating controller
        const adjustedNow = Date.now() - this.activeTransition.timeMillisOffset;
        // "offset" since the start of the transition schedule.
        // Before the first point of the curve (the clock was set back since the schedule arrived, or the first point lies
        // in the future) the schedule has not started yet: stay on the first point instead of taking it for finished.
        const offset = Math.max(adjustedNow - this.activeTransition.transitionStartMillis, this.activeTransition.transitionCurve[0]?.transitionTime ?? 0);
        let i = this.lastTransitionPointInfo?.curveIndex ?? 0;
        let lowerBoundTimeOffset = this.lastTransitionPointInfo?.lowerBoundTimeOffset ?? 0; // time offset to the lowerBound transition entry
        let lowerBound;
        let upperBound;
        for (; i + 1 < this.activeTransition.transitionCurve.length; i++) {
            const lowerBound0 = this.activeTransition.transitionCurve[i];
            const upperBound0 = this.activeTransition.transitionCurve[i + 1];
            const lowerBoundDuration = lowerBound0.duration ?? 0;
            lowerBoundTimeOffset += lowerBound0.transitionTime;
            if (offset >= lowerBoundTimeOffset) {
                if (offset <= lowerBoundTimeOffset + lowerBoundDuration + upperBound0.transitionTime) {
                    lowerBound = lowerBound0;
                    upperBound = upperBound0;
                    break;
                }
            }
            else if (this.lastTransitionPointInfo) {
                // if we reached here the entry in the transitionCurve we are searching for is somewhere before current i.
                // This can only happen when we have a faulty lastTransitionPointInfo (otherwise we would start from i=0).
                // Thus we try again by searching from i=0
                this.lastTransitionPointInfo = undefined;
                return this.getCurrentAdaptiveLightingTransitionPoint();
            }
            lowerBoundTimeOffset += lowerBoundDuration;
        }
        if (!lowerBound || !upperBound) {
            this.lastTransitionPointInfo = undefined;
            return undefined;
        }
        this.lastTransitionPointInfo = {
            curveIndex: i,
            // we need to subtract lowerBound.transitionTime. When we start the loop above
            // with a saved transition point, we will always add lowerBound.transitionTime as first step.
            // Otherwise our calculations are simply wrong.
            lowerBoundTimeOffset: lowerBoundTimeOffset - lowerBound.transitionTime,
        };
        return {
            lowerBoundTimeOffset,
            transitionOffset: offset - lowerBoundTimeOffset,
            lowerBound,
            upperBound,
        };
    }
    /**
     * The update interval is sent by the controller and may be any number up to 2^64. It is kept as sent, as the
     * controller reads it back, but the timer waits at most {@link MAXIMUM_TIMER_DELAY}.
     */
    nextUpdateDelay(updateInterval) {
        return Math.min(MAXIMUM_TIMER_DELAY, Math.max(MINIMUM_UPDATE_INTERVAL, updateInterval));
    }
    scheduleNextUpdate(dryRun = false) {
        if (!this.activeTransition) {
            throw new Error('tried scheduling transition when no transition was active!');
        }
        if (!dryRun) {
            this.updateTimeout = undefined;
        }
        if (!this.didRunFirstInitializationStep) {
            this.didRunFirstInitializationStep = true;
            this.handleAdaptiveLightingEnabled();
        }
        const transitionPoint = this.getCurrentAdaptiveLightingTransitionPoint();
        if (!transitionPoint) {
            debug('[%s] Reached end of transition curve!', this.lightbulb.displayName);
            if (!dryRun) {
                // the transition schedule is only for 24 hours, we reached the end?
                this.disableAdaptiveLighting();
            }
            return;
        }
        const lowerBound = transitionPoint.lowerBound;
        const upperBound = transitionPoint.upperBound;
        let interpolatedTemperature;
        let interpolatedAdjustmentFactor;
        if (lowerBound.duration && transitionPoint.transitionOffset <= lowerBound.duration) {
            interpolatedTemperature = lowerBound.temperature;
            interpolatedAdjustmentFactor = lowerBound.brightnessAdjustmentFactor;
        }
        else {
            // a transition time of zero means the upper bound is reached immediately (and avoids dividing by zero)
            const timePercentage = upperBound.transitionTime > 0
                ? (transitionPoint.transitionOffset - (lowerBound.duration ?? 0)) / upperBound.transitionTime
                : 1;
            interpolatedTemperature = lowerBound.temperature + (upperBound.temperature - lowerBound.temperature) * timePercentage;
            interpolatedAdjustmentFactor = lowerBound.brightnessAdjustmentFactor
                + (upperBound.brightnessAdjustmentFactor - lowerBound.brightnessAdjustmentFactor) * timePercentage;
        }
        const adjustmentMultiplier = Math.max(this.activeTransition.brightnessAdjustmentRange.minBrightnessValue, Math.min(this.activeTransition.brightnessAdjustmentRange.maxBrightnessValue, this.brightnessCharacteristic?.value));
        let temperature = Math.round(interpolatedTemperature + interpolatedAdjustmentFactor * adjustmentMultiplier);
        // apply any manually applied temperature adjustments
        temperature += this.customTemperatureAdjustment;
        if (Number.isNaN(temperature)) { // infinite values are fine, they get clamped below
            // e.g. the cached brightness value isn't a number; skip this step instead of throwing inside the update timer
            debug('[%s] Skipping adaptive lighting update as the calculated temperature is %d (for brightness %d)', this.lightbulb.displayName, temperature, adjustmentMultiplier);
            if (!dryRun) {
                this.updateTimeout = setTimeout(this.scheduleNextUpdate.bind(this), this.nextUpdateDelay(this.activeTransition.updateInterval));
                this.updateTimeout.unref();
            }
            return;
        }
        const min = this.colorTemperatureCharacteristic?.props.minValue ?? 140;
        const max = this.colorTemperatureCharacteristic?.props.maxValue ?? 500;
        temperature = Math.max(min, Math.min(max, temperature));
        const color = ColorUtils.colorTemperatureToHueAndSaturation(temperature);
        debug('[%s] Next temperature value is %d (for brightness %d adj: %s)', this.lightbulb.displayName, temperature, adjustmentMultiplier, this.customTemperatureAdjustment);
        const context = {
            controller: this,
            omitEventUpdate: true,
        };
        /*
         * We set saturation and hue values BEFORE we call the ColorTemperature SET handler (via setValue).
         * First thought was so the API user could get the values in the SET handler of the color temperature characteristic.
         * Doing this is probably not really elegant because this would only work when Adaptive Lighting is turned on
         * and the accessory MUST in any case update the Hue/Saturation values on a ColorTemperature write
         * (obviously only if Hue/Saturation characteristics are added to the service).
         *
         * The clever thing about this though is that it prevents notifications from being sent for Hue and Saturation
         * outside the specified notifyIntervalThreshold (see below where notifications are manually sent).
         * As the dev will or must call something like updateValue to propagate the updated hue and saturation values
         * to all HomeKit clients (so that the color is reflected in the UI), HAP-NodeJS won't send notifications
         * as the values are the same.
         * This of course only works if the plugin uses the exact same algorithm of "converting" the color temperature
         * value to the hue and saturation representation.
         */
        if (this.saturationCharacteristic) {
            this.saturationCharacteristic.value = color.saturation;
        }
        if (this.hueCharacteristic) {
            this.hueCharacteristic.value = color.hue;
        }
        this.colorTemperatureCharacteristic?.handleSetRequest(temperature, undefined, context).catch((reason) => {
            debug('[%s] Failed to set the next adaptive lighting transition point: %d', this.lightbulb.displayName, reason);
        });
        if (!this.activeTransition) {
            console.warn(`[${this.lightbulb.displayName}] Adaptive Lighting was probably disabled by mistake by some call in `
                + 'the SET handler of the ColorTemperature characteristic! '
                + 'Please check that you don\'t call setValue/setCharacteristic on the Hue, Saturation or ColorTemperature characteristic!');
            return;
        }
        const now = Date.now();
        if (!dryRun && now - this.lastEventNotificationSent >= this.activeTransition.notifyIntervalThreshold) {
            debug('[%s] Sending event notifications for current transition!', this.lightbulb.displayName);
            this.lastEventNotificationSent = now;
            const eventContext = {
                controller: this,
            };
            if (this.lastNotifiedTemperatureValue !== temperature) {
                if (this.colorTemperatureCharacteristic) {
                    guardedEventNotification(this.colorTemperatureCharacteristic, temperature, eventContext);
                }
                this.lastNotifiedTemperatureValue = temperature;
            }
            if (this.saturationCharacteristic && this.lastNotifiedSaturationValue !== color.saturation) {
                guardedEventNotification(this.saturationCharacteristic, color.saturation, eventContext);
                this.lastNotifiedSaturationValue = color.saturation;
            }
            if (this.hueCharacteristic && this.lastNotifiedHueValue !== color.hue) {
                guardedEventNotification(this.hueCharacteristic, color.hue, eventContext);
                this.lastNotifiedHueValue = color.hue;
            }
        }
        if (!dryRun) {
            this.updateTimeout = setTimeout(this.scheduleNextUpdate.bind(this), this.nextUpdateDelay(this.activeTransition.updateInterval));
            this.updateTimeout.unref(); // the next update must not keep the process alive
        }
    }
    /**
     * @private
     */
    constructServices() {
        return {};
    }
    /**
     * @private
     */
    // eslint-disable-next-line unused-imports/no-unused-vars
    initWithServices(_serviceMap) {
        // do nothing
    }
    /**
     * @private
     */
    configureServices() {
        this.supportedTransitionConfiguration = this.lightbulb.getCharacteristic(Characteristic.SupportedCharacteristicValueTransitionConfiguration);
        this.transitionControl = this.lightbulb.getCharacteristic(Characteristic.CharacteristicValueTransitionControl);
        guardedUpdate(this.transitionControl, '');
        this.activeTransitionCount = this.lightbulb.getCharacteristic(Characteristic.CharacteristicValueActiveTransitionCount);
        guardedUpdate(this.activeTransitionCount, 0);
        this.supportedTransitionConfiguration
            .onGet(this.handleSupportedTransitionConfigurationRead.bind(this));
        this.transitionControl
            .onGet(() => {
            return this.buildTransitionControlResponseBuffer().toString('base64');
        })
            .onSet((value) => {
            try {
                return this.handleTransitionControlWrite(value);
            }
            catch (error) {
                if (error instanceof HapStatusError) {
                    throw error; // the request was rejected on purpose, the active transition stays untouched
                }
                debug('[%s] Failed CharacteristicValueTransitionControl write: \'%s\'', this.lightbulb.displayName, value);
                console.warn(`[${this.lightbulb.displayName}] Encountered error on CharacteristicValueTransitionControl characteristic: ${errorStack(error) ?? errorMessage(error)}`);
                this.handleAdaptiveLightingDisabled(); // also tells a plugin in MANUAL mode, which runs the transition itself
                throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
            }
        });
    }
    /**
     * @private
     */
    handleControllerRemoved() {
        this.lightbulb.removeCharacteristic(this.supportedTransitionConfiguration);
        this.lightbulb.removeCharacteristic(this.transitionControl);
        this.lightbulb.removeCharacteristic(this.activeTransitionCount);
        this.supportedTransitionConfiguration = undefined;
        this.transitionControl = undefined;
        this.activeTransitionCount = undefined;
        // The listeners stay: they belong to the plugin, and the controller must work when it is added again.
    }
    /**
     * @private
     */
    handleFactoryReset() {
        this.handleAdaptiveLightingDisabled();
    }
    /**
     * @private
     */
    serialize() {
        if (!this.activeTransition) {
            return undefined;
        }
        return {
            activeTransition: this.activeTransition,
        };
    }
    /**
     * @private
     */
    deserialize(serialized) {
        this.activeTransition = serialized.activeTransition;
        // Data migrations from beta builds
        if (!this.activeTransition.transitionId) {
            // @ts-expect-error: data migration from beta builds
            this.activeTransition.transitionId = this.activeTransition.id1;
            // @ts-expect-error: data migration from beta builds
            delete this.activeTransition.id1;
        }
        if (!this.activeTransition.timeMillisOffset) { // compatibility to data produced by early betas
            this.activeTransition.timeMillisOffset = 0;
        }
        this.handleActiveTransitionUpdated(true);
    }
    /**
     * @private
     */
    setupStateChangeDelegate(delegate) {
        this.stateChangeDelegate = delegate;
    }
    handleSupportedTransitionConfigurationRead() {
        const brightnessIID = this.lightbulb?.getCharacteristic(Characteristic.Brightness).iid;
        const temperatureIID = this.lightbulb?.getCharacteristic(Characteristic.ColorTemperature).iid;
        assert(brightnessIID, 'iid for brightness characteristic is undefined');
        assert(temperatureIID, 'iid for temperature characteristic is undefined');
        return tlv.encode(SupportedCharacteristicValueTransitionConfigurationsTypes.SUPPORTED_TRANSITION_CONFIGURATION, [
            tlv.encode(SupportedValueTransitionConfigurationTypes.CHARACTERISTIC_IID, tlv.writeVariableUIntLE(brightnessIID), SupportedValueTransitionConfigurationTypes.TRANSITION_TYPE, TransitionType.BRIGHTNESS),
            tlv.encode(SupportedValueTransitionConfigurationTypes.CHARACTERISTIC_IID, tlv.writeVariableUIntLE(temperatureIID), SupportedValueTransitionConfigurationTypes.TRANSITION_TYPE, TransitionType.COLOR_TEMPERATURE),
        ]).toString('base64');
    }
    buildTransitionControlResponseBuffer(time) {
        if (!this.activeTransition) {
            return Buffer.alloc(0);
        }
        const active = this.activeTransition;
        // never negative (see getCurrentAdaptiveLightingTransitionPoint), which an unsigned integer could not hold
        const timeSinceStart = Math.max(0, time ?? (Date.now() - active.timeMillisOffset - active.transitionStartMillis));
        const timeSinceStartBuffer = tlv.writeVariableUIntLE(timeSinceStart);
        let parameters = tlv.encode(ValueTransitionParametersTypes.TRANSITION_ID, uuid.write(active.transitionId), ValueTransitionParametersTypes.START_TIME, Buffer.from(active.transitionStartBuffer, 'hex'));
        if (active.id3) {
            parameters = Buffer.concat([
                parameters,
                tlv.encode(ValueTransitionParametersTypes.UNKNOWN_3, Buffer.from(active.id3, 'hex')),
            ]);
        }
        const status = tlv.encode(ValueTransitionConfigurationStatusTypes.CHARACTERISTIC_IID, tlv.writeVariableUIntLE(active.iid), ValueTransitionConfigurationStatusTypes.TRANSITION_PARAMETERS, parameters, ValueTransitionConfigurationStatusTypes.TIME_SINCE_START, timeSinceStartBuffer);
        return tlv.encode(ValueTransitionConfigurationResponseTypes.VALUE_CONFIGURATION_STATUS, status);
    }
    /* The value is read whole before anything acts on it: a missing entry, an empty one and one too short for its reader are a write the library could not
     * read, answered as an invalid value with adaptive lighting left as it stands. What the value states is then applied, and a request the library read
     * and refuses for what it says, or a throw of the library's own in that apply step, is answered as it always is.
     */
    handleTransitionControlWrite(value) {
        if (typeof value !== 'string') {
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        let readIID;
        let update;
        try {
            const tlvData = tlv.decode(Buffer.from(value, 'base64'));
            const readTransition = tlvData[TransitionControlTypes.READ_CURRENT_VALUE_TRANSITION_CONFIGURATION];
            const updateTransition = tlvData[TransitionControlTypes.UPDATE_VALUE_TRANSITION_CONFIGURATION];
            readIID = readTransition === undefined
                ? undefined
                : tlv.readVariableUIntLE(tlv.decode(readTransition)[ReadValueTransitionConfiguration.CHARACTERISTIC_IID]);
            update = updateTransition === undefined
                ? undefined
                : parseTransitionUpdate(updateTransition);
        }
        catch (error) {
            debug('[%s] Received a CharacteristicValueTransitionControl write that cannot be read: %s', this.lightbulb.displayName, errorMessage(error));
            throw new UnreadableWriteError();
        }
        const responseBuffers = [];
        if (readIID !== undefined) {
            const readTransitionResponse = this.handleTransitionControlReadTransition(readIID);
            if (readTransitionResponse) {
                responseBuffers.push(readTransitionResponse);
            }
        }
        if (update !== undefined) {
            responseBuffers.push(this.handleTransitionControlUpdateTransition(update));
        }
        return Buffer.concat(responseBuffers).toString('base64');
    }
    handleTransitionControlReadTransition(iid) {
        if (this.activeTransition) {
            if (this.activeTransition.iid !== iid) {
                console.warn(`[${this.lightbulb.displayName}] iid of current adaptive lighting transition (${this.activeTransition.iid}) doesn't match the requested one ${iid}`);
                throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
            }
            let parameters = tlv.encode(ValueTransitionParametersTypes.TRANSITION_ID, uuid.write(this.activeTransition.transitionId), ValueTransitionParametersTypes.START_TIME, Buffer.from(this.activeTransition.transitionStartBuffer, 'hex'));
            if (this.activeTransition.id3) {
                parameters = Buffer.concat([
                    parameters,
                    tlv.encode(ValueTransitionParametersTypes.UNKNOWN_3, Buffer.from(this.activeTransition.id3, 'hex')),
                ]);
            }
            return tlv.encode(TransitionControlTypes.READ_CURRENT_VALUE_TRANSITION_CONFIGURATION, tlv.encode(ValueTransitionConfigurationTypes.CHARACTERISTIC_IID, tlv.writeVariableUIntLE(this.activeTransition.iid), ValueTransitionConfigurationTypes.TRANSITION_PARAMETERS, parameters, ValueTransitionConfigurationTypes.UNKNOWN_3, 1, ValueTransitionConfigurationTypes.TRANSITION_CURVE_CONFIGURATION, tlv.encode(TransitionCurveConfigurationTypes.TRANSITION_ENTRY, this.activeTransition.transitionCurve.map((entry, index, array) => {
                const duration = array[index - 1]?.duration ?? 0; // we store stuff differently :sweat_smile:
                return tlv.encode(TransitionEntryTypes.ADJUSTMENT_FACTOR, tlv.writeFloat32LE(entry.brightnessAdjustmentFactor), TransitionEntryTypes.VALUE, tlv.writeFloat32LE(entry.temperature), TransitionEntryTypes.TRANSITION_OFFSET, tlv.writeVariableUIntLE(entry.transitionTime), TransitionEntryTypes.DURATION, tlv.writeVariableUIntLE(duration));
            }), TransitionCurveConfigurationTypes.ADJUSTMENT_CHARACTERISTIC_IID, tlv.writeVariableUIntLE(this.activeTransition.brightnessCharacteristicIID), TransitionCurveConfigurationTypes.ADJUSTMENT_MULTIPLIER_RANGE, tlv.encode(TransitionAdjustmentMultiplierRange.MINIMUM_ADJUSTMENT_MULTIPLIER, tlv.writeUInt32(this.activeTransition.brightnessAdjustmentRange.minBrightnessValue), TransitionAdjustmentMultiplierRange.MAXIMUM_ADJUSTMENT_MULTIPLIER, tlv.writeUInt32(this.activeTransition.brightnessAdjustmentRange.maxBrightnessValue))), ValueTransitionConfigurationTypes.UPDATE_INTERVAL, tlv.writeVariableUIntLE(this.activeTransition.updateInterval), ValueTransitionConfigurationTypes.NOTIFY_INTERVAL_THRESHOLD, tlv.writeVariableUIntLE(this.activeTransition.notifyIntervalThreshold)));
        }
        else {
            return undefined; // returns empty string
        }
    }
    handleTransitionControlUpdateTransition({ iid, transition }) {
        if (!this.lightbulb.getCharacteristicByIID(iid)) {
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        if (transition === undefined) { // if HomeKit just sends the iid, we consider that as "disable adaptive lighting" (assumption)
            this.handleAdaptiveLightingDisabled();
            return tlv.encode(TransitionControlTypes.UPDATE_VALUE_TRANSITION_CONFIGURATION, Buffer.alloc(0));
        }
        if (transition.transitionCurve.length < 2) {
            // a curve needs two points to go from one to the next. With one, AUTOMATIC mode would answer the write with success
            // and turn Adaptive Lighting off at once: refuse it and keep the transition which is running
            throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
        }
        this.activeTransition = transition;
        // the saved position belongs to the previous curve
        this.lastTransitionPointInfo = undefined;
        if (this.updateTimeout) {
            clearTimeout(this.updateTimeout);
            this.updateTimeout = undefined;
            debug('[%s] Adaptive lighting was renewed.', this.lightbulb.displayName);
        }
        else {
            debug('[%s] Adaptive lighting was enabled.', this.lightbulb.displayName);
        }
        this.handleActiveTransitionUpdated();
        return tlv.encode(TransitionControlTypes.UPDATE_VALUE_TRANSITION_CONFIGURATION, this.buildTransitionControlResponseBuffer(0));
    }
}
//# sourceMappingURL=AdaptiveLightingController.js.map