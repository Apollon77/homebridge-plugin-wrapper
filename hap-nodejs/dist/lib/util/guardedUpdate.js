import { logDelegateFailure } from './promise-utils.js';
/* The one way the library updates a characteristic itself. A change listener runs inside the update that raised its change, and a throw from it would
 * otherwise reach whatever made the update: a timer, a connection's close, a promise no one awaits, a HomeKit request's handler, a restore or a
 * controller's configure. A guarded update reports the throw as the characteristic's warning and returns. The listeners after the one that threw, at its
 * level, are not called for that change, and a promise a listener returns is not followed. A plugin's own update is no guarded update, and its listener's
 * throw reaches the plugin. `Characteristic` lends the report as it loads, and a caller already holds a characteristic, which is why it is always lent here.
 */
// The line a change listener's failure is logged under when its report throws, as a warning listener that throws makes it.
const UNREPORTED_FAILURE = 'A change listener failed and its failure could not be reported';
// The report the class lent as it loaded.
let report;
/**
 * Takes the report `Characteristic` lends from its static block as the class loads.
 * @param lent - The report.
 */
export function lendListenerReport(lent) {
    report = lent;
}
/**
 * Updates a characteristic as `updateValue` does, and reports a change listener's throw as the characteristic's warning.
 * @param characteristic - The characteristic.
 * @param value - The new value.
 */
export function guardedUpdate(characteristic, value) {
    try {
        characteristic.updateValue(value);
    }
    catch (error) {
        reportListenerFailure(characteristic, error);
    }
}
/**
 * Sends a characteristic's value as an event notification, as `sendEventNotification` does, and reports a change listener's throw as the characteristic's
 * warning.
 * @param characteristic - The characteristic.
 * @param value - The value.
 * @param context - Passed to the listeners of the change event.
 */
export function guardedEventNotification(characteristic, value, context) {
    try {
        characteristic.sendEventNotification(value, context);
    }
    catch (error) {
        reportListenerFailure(characteristic, error);
    }
}
// Reports a change listener's failure through the lent report, and logs the failure where the report throws, because a guarded update returns.
function reportListenerFailure(characteristic, error) {
    try {
        report(characteristic, error);
    }
    catch {
        logDelegateFailure(UNREPORTED_FAILURE, error);
    }
}
//# sourceMappingURL=guardedUpdate.js.map