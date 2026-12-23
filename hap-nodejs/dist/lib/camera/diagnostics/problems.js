import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { callDelegate } from '../../util/promise-utils.js';
// The opening of every camera's problems channel, which the accessory's UUID completes.
const PROBLEMS_CHANNEL = 'HAP-NodeJS:Camera:Problems:';
/**
 * The name of the channel of `node:diagnostics_channel` a camera's problems are published on, for a tool that subscribes to that channel itself.
 *
 * A subscriber on the bare channel is called inside the library's own work as each problem is published: it must not call back into the camera, and a
 * throw from it or the rejection of a promise it returns raises an uncaught exception or an unhandled rejection, which ends a Homebridge bridge. A plugin
 * subscribes through {@link onCameraProblem}, which guards its subscriber and calls it after the library's work.
 *
 * @param accessoryUUID - The UUID of the camera's accessory, as the accessory holds it.
 * @returns The channel's name.
 *
 * @group Camera
 */
export function cameraProblemsChannel(accessoryUUID) {
    return `${PROBLEMS_CHANNEL}${accessoryUUID}`;
}
/**
 * Subscribes a plugin's function to the problems of the camera whose accessory has the UUID given, from the subscription on, with nothing replayed. The
 * subscription is by the accessory's UUID. A plugin may make it before the camera's controller exists, and it outlasts a controller made again for that
 * accessory. A plugin subscribes before it configures the camera's controller on its accessory: it hears a problem the camera's restore of its saved
 * state raises, which the library holds until the accessory hands the camera its context.
 *
 * The subscriber is called once the library's call that raised a problem has finished, in the order the problems were raised. It may call back into the
 * camera, and a problem can reach it after a controller event the same call raised. A throw from the subscriber or the rejection of a promise it returns is
 * logged under a sentence of its own, which carries the problem's, and the next subscriber is still called. While any subscriber of a camera stands, the
 * library prints none of that camera's problems.
 *
 * ```ts
 * const problems = hap.onCameraProblem(accessory.UUID, problem => log.warn(problem.sentence))
 * ```
 *
 * @param accessoryUUID - The UUID of the camera's accessory, as the accessory holds it.
 * @param subscriber - The function each problem is handed to.
 * @returns A disposable that ends the subscription at once, a problem raised and not yet handed over among those it drops, and a second disposal does
 * nothing.
 *
 * @group Camera
 */
export function onCameraProblem(accessoryUUID, subscriber) {
    const name = cameraProblemsChannel(accessoryUUID);
    let live = true;
    const deliver = (message) => {
        const problem = message;
        queueMicrotask(() => {
            if (live) {
                callDelegate(() => subscriber(problem), `A subscriber of the problems of the camera ${accessoryUUID} failed on the problem "${problem.sentence}"`);
            }
        });
    };
    subscribe(name, deliver);
    return {
        [Symbol.dispose]: () => {
            live = false;
            unsubscribe(name, deliver);
        },
    };
}
//# sourceMappingURL=problems.js.map