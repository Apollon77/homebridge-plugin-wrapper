import { Buffer } from 'node:buffer';
import * as tlv from './tlv.js';
var ErrorStatusTypes;
(function (ErrorStatusTypes) {
    ErrorStatusTypes[ErrorStatusTypes["ERROR_ENTRY"] = 1] = "ERROR_ENTRY";
})(ErrorStatusTypes || (ErrorStatusTypes = {}));
var ErrorEntryTypes;
(function (ErrorEntryTypes) {
    ErrorEntryTypes[ErrorEntryTypes["ERROR_CODE"] = 1] = "ERROR_CODE";
    ErrorEntryTypes[ErrorEntryTypes["MANUFACTURER_ERROR_INFO"] = 2] = "MANUFACTURER_ERROR_INFO";
})(ErrorEntryTypes || (ErrorEntryTypes = {}));
/**
 * The faults an accessory can report with the Error Status characteristic.
 * The Home app turns a fault which was not there before into a notification, like "Front Door Jammed".
 *
 * @group Utils
 */
export var ErrorStatusCode;
(function (ErrorStatusCode) {
    ErrorStatusCode[ErrorStatusCode["SENSOR_FAILURE"] = 0] = "SENSOR_FAILURE";
    ErrorStatusCode[ErrorStatusCode["AUDIO_FAILURE"] = 1] = "AUDIO_FAILURE";
    ErrorStatusCode[ErrorStatusCode["BULB_FAILURE"] = 2] = "BULB_FAILURE";
    ErrorStatusCode[ErrorStatusCode["POWER_INSTABILITY"] = 3] = "POWER_INSTABILITY";
    ErrorStatusCode[ErrorStatusCode["EXCESSIVE_BATTERY_DRAIN"] = 4] = "EXCESSIVE_BATTERY_DRAIN";
    ErrorStatusCode[ErrorStatusCode["CONNECTIVITY_FAILURE"] = 5] = "CONNECTIVITY_FAILURE";
    ErrorStatusCode[ErrorStatusCode["COOLING_FAILURE"] = 6] = "COOLING_FAILURE";
    ErrorStatusCode[ErrorStatusCode["HEATING_FAILURE"] = 7] = "HEATING_FAILURE";
    ErrorStatusCode[ErrorStatusCode["JAMMED"] = 8] = "JAMMED";
    ErrorStatusCode[ErrorStatusCode["DEVICE_OVERHEATING"] = 9] = "DEVICE_OVERHEATING";
    ErrorStatusCode[ErrorStatusCode["SAFETY_TEMPERATURE_EXCEEDED"] = 10] = "SAFETY_TEMPERATURE_EXCEEDED";
    ErrorStatusCode[ErrorStatusCode["SUDDEN_TEMPERATURE_CHANGE"] = 11] = "SUDDEN_TEMPERATURE_CHANGE";
    ErrorStatusCode[ErrorStatusCode["FREEZE_RISK"] = 12] = "FREEZE_RISK";
    ErrorStatusCode[ErrorStatusCode["CALIBRATION_ERROR"] = 13] = "CALIBRATION_ERROR";
    ErrorStatusCode[ErrorStatusCode["DEVICE_DAMAGED"] = 14] = "DEVICE_DAMAGED";
})(ErrorStatusCode || (ErrorStatusCode = {}));
/**
 * Builds the value of the Error Status characteristic from the faults an accessory has right now.
 * No faults is an empty value.
 *
 * No service lists the characteristic, so add it to the service the fault belongs to, and update it when a
 * fault starts or ends.
 *
 * HomeKit does not document this characteristic, which is new in iOS 27. The layout comes from Apple's own
 * HomeKit code.
 *
 * @example
 * ```ts
 * const errorStatus = lockService.addCharacteristic(Characteristic.ErrorStatus);
 *
 * // when the lock jams
 * errorStatus.updateValue(encodeErrorStatus([{ code: ErrorStatusCode.JAMMED }]));
 *
 * // when the fault ends
 * errorStatus.updateValue(encodeErrorStatus([]));
 * ```
 * @param entries - the faults the accessory has right now
 * @group Utils
 */
export function encodeErrorStatus(entries) {
    if (entries.length === 0) {
        return '';
    }
    return tlv.encode(ErrorStatusTypes.ERROR_ENTRY, entries.map(entry => Buffer.concat([
        tlv.encode(ErrorEntryTypes.ERROR_CODE, tlv.writeVariableUIntLE(entry.code)),
        ...(entry.manufacturerErrorInfo
            ? [
                tlv.encode(ErrorEntryTypes.MANUFACTURER_ERROR_INFO, entry.manufacturerErrorInfo),
            ]
            : []),
    ]))).toString('base64');
}
/**
 * Reads the value of the Error Status characteristic back into its faults.
 *
 * @param value - the value of the characteristic, as base64
 * @group Utils
 */
export function decodeErrorStatus(value) {
    const entries = tlv.decodeWithLists(Buffer.from(value, 'base64'))[ErrorStatusTypes.ERROR_ENTRY];
    if (entries === undefined) {
        return [];
    }
    return (Array.isArray(entries)
        ? entries
        : [entries]).map((data) => {
        const fields = tlv.decode(data);
        const code = fields[ErrorEntryTypes.ERROR_CODE];
        if (!code) {
            throw new Error('Error Status entry without an error code');
        }
        const info = fields[ErrorEntryTypes.MANUFACTURER_ERROR_INFO];
        return {
            code: tlv.readVariableUIntLE(code),
            ...(info && {
                manufacturerErrorInfo: info.toString('utf8'),
            }),
        };
    });
}
//# sourceMappingURL=error-status.js.map