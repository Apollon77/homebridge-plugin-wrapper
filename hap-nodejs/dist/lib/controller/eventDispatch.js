import { callListeners } from '../util/promise-utils.js';
/**
 * Dispatches one of a camera controller's guarded events: nothing is awaited, and each listener is called in turn, in the order it was added, through the guard, which
 * means a throw or the rejection of a promise it returns is the listener's failure and the next listener is still called. A camera with the camera
 * capabilities block hands its reporter, through which each failure is the plugin's on the camera's channel, and a camera without the block hands none:
 * `callListeners` logs it. A listener added with `once` is heard once, since its wrapper takes it off before it runs. The library's own work never waits on
 * a plugin's listener, and a listener's failure stops nothing.
 * @param emitter - The controller.
 * @param event - The event's name.
 * @param reporter - The camera's reporter, or none for a camera without the block.
 * @param args - The event's arguments.
 */
export function dispatchEvent(emitter, event, reporter, ...args) {
    callListeners(emitter, event, args, `A listener of the camera controller's ${event} event failed`, reporter?.sink('plugin-failure'));
}
//# sourceMappingURL=eventDispatch.js.map