import { Formats } from '../Characteristic.js';
import { HAPStatus, IsKnownHAPStatusError } from '../HAPServer.js';
/**
 * The time a characteristic's handler may take before it is reported as slow, in milliseconds.
 * @private
 */
export const CHARACTERISTIC_TIMEOUT_WARNING = 3000;
/**
 * The time after {@link CHARACTERISTIC_TIMEOUT_WARNING} at which a request whose handler is still running is answered as timed out, in milliseconds.
 * @private
 */
export const CHARACTERISTIC_TIMEOUT_AFTER_WARNING = 6000;
export function formatOutgoingCharacteristicValue(value, props) {
    if (typeof value === 'boolean') {
        return value ? 1 : 0;
    }
    else if (typeof value === 'number') {
        if (!props.minStep || props.minStep >= 1) {
            return value;
        }
        const base = props.minValue ?? 0;
        const inverse = 1 / props.minStep;
        return Math.round(((Math.round((value - base) * inverse) / inverse) + base) * 10000) / 10000;
    }
    return value;
}
/**
 * @group Utils
 */
export function isNumericFormat(format) {
    switch (format) {
        case Formats.INT:
        case Formats.FLOAT:
        case Formats.UINT8:
        case Formats.UINT16:
        case Formats.UINT32:
        case Formats.UINT64:
            return true;
        default:
            return false;
    }
}
/**
 * @group Utils
 */
export function isUnsignedNumericFormat(format) {
    switch (format) {
        case Formats.UINT8:
        case Formats.UINT16:
        case Formats.UINT32:
        case Formats.UINT64:
            return true;
        default:
            return false;
    }
}
/**
 * @group Utils
 */
export function isIntegerNumericFormat(format) {
    switch (format) {
        case Formats.INT:
        case Formats.UINT8:
        case Formats.UINT16:
        case Formats.UINT32:
        case Formats.UINT64:
            return true;
        default:
            return false;
    }
}
/**
 * @group Utils
 */
export function numericLowerBound(format) {
    switch (format) {
        case Formats.INT:
            return -2147483648;
        case Formats.FLOAT:
            return -Number.MAX_VALUE;
        case Formats.UINT8:
        case Formats.UINT16:
        case Formats.UINT32:
        case Formats.UINT64:
            return 0;
        default:
            throw new Error(`Unable to determine numeric lower bound for ${format}`);
    }
}
/**
 * @group Utils
 */
export function numericUpperBound(format) {
    switch (format) {
        case Formats.INT:
            return 2147483647;
        case Formats.FLOAT:
            return Number.MAX_VALUE;
        case Formats.UINT8:
            return 255;
        case Formats.UINT16:
            return 65535;
        case Formats.UINT32:
            return 4294967295;
        case Formats.UINT64:
            // eslint-disable-next-line no-loss-of-precision
            return 18446744073709551615; // don't get fooled, javascript uses 18446744073709552000 here
        default:
            throw new Error(`Unable to determine numeric upper bound for ${format}`);
    }
}
const numberPattern = /^-?\d+$/;
/**
 * Extracts the {@link HAPStatus} a handler reported through a generic error whose message is the status number.
 *
 * @param error - The error reported by the handler.
 * @returns the status, or {@link HAPStatus.SERVICE_COMMUNICATION_FAILURE} if the message isn't a known status.
 * @private
 */
export function extractHAPStatusFromError(error) {
    let errorValue = HAPStatus.SERVICE_COMMUNICATION_FAILURE;
    if (numberPattern.test(error.message)) {
        const value = parseInt(error.message, 10);
        if (IsKnownHAPStatusError(value)) {
            errorValue = value;
        }
    }
    return errorValue;
}
//# sourceMappingURL=request-util.js.map