import { channel } from 'node:diagnostics_channel';
import { Characteristic } from '../../Characteristic.js';
import { callDelegate, logDelegateRejection, renderThrown } from '../../util/promise-utils.js';
import { cameraProblemsChannel } from './problems.js';
// The Name of an accessory's Accessory Information service, as a camera's lines open with it, and empty where the service holds none.
function accessoryNameOf(context) {
    return String(context.accessoryInformation.getCharacteristic(Characteristic.Name).value ?? '');
}
/**
 * How a camera with the camera capabilities block reports, one for each configuration of its controller, which hands it to every part it builds. It reads
 * the camera's accessory from the context the controller holds, and the camera's identity has one source: a problem is published on the camera's channel
 * where that channel has a subscriber and printed opened by the camera's name where it has none, a problem of a camera that holds no accessory yet prints
 * its sentence alone, and a debug event is built and published only where its channel has a subscriber. The reporter reports nothing of its own.
 *
 * A problem raised while the camera restores its saved state before its accessory hands it a context is held, from {@link holdProblems} to its release,
 * and reported once that context arrives, named by it, or bare at the end of that step where none arrives. The restore's problems reach the camera's
 * channel. The reporter keeps such problems for that step alone, and a reporter never told to hold reports each problem at once, as a class built alone
 * does.
 */
export class CameraReporter {
    context;
    // The problems a hold keeps, in the order raised, and none while no hold stands.
    held;
    /**
     * @param context - The reader of the context the controller holds, none before its first and after its removal.
     */
    constructor(context) {
        this.context = context;
    }
    /**
     * The camera's Name from its Accessory Information, and none where the camera holds no accessory.
     */
    get name() {
        const context = this.context();
        return context && accessoryNameOf(context);
    }
    /**
     * Reports a problem. Whether it is published or printed is read from the camera's channel at each problem: nothing is kept between them, and a
     * problem raised while a hold stands and the reporter reads no context is kept for the hold's release.
     * @param problem - The problem, without the accessory's UUID.
     */
    problem(problem) {
        const context = this.context();
        if (!context) {
            if (this.held) {
                this.held.push(problem);
            }
            else {
                print(problem.level, problem.sentence);
            }
            return;
        }
        const { accessoryUUID } = context;
        const problems = channel(cameraProblemsChannel(accessoryUUID));
        if (problems.hasSubscribers) {
            problems.publish(Object.freeze({ ...problem, accessoryUUID }));
            return;
        }
        print(problem.level, `[${accessoryNameOf(context)}] ${problem.sentence}`);
    }
    /**
     * Reports a failed call as a problem at the level `error`, its sentence the failure's followed by the thrown value as it renders.
     * @param kind - Whose code failed.
     * @param failure - The failure's sentence without its closing period.
     * @param error - The value the call threw or rejected with.
     * @param fields - What the failure concerns.
     */
    failure(kind, failure, error, fields) {
        this.problem({
            ...fields,
            error,
            kind,
            level: 'error',
            sentence: `${failure}: ${renderThrown(error)}`,
        });
    }
    /**
     * A function that reports each failure it is handed as a {@link failure} of the kind and the fields given, for a guard of `promise-utils` to report
     * through.
     * @param kind - Whose code the guarded call runs.
     * @param fields - What the guarded call concerns.
     * @returns The report.
     */
    sink(kind, fields) {
        return (failure, error) => this.failure(kind, failure, error, fields);
    }
    /**
     * Runs one call through `callDelegate`: the call's synchronous throw and the rejection of the thenable it returns are each a failure of the kind given.
     * @param kind - Whose code the call runs.
     * @param call - The call.
     * @param failure - The failure's sentence without its closing period.
     * @param fields - What the call concerns.
     */
    guard(kind, call, failure, fields) {
        callDelegate(call, failure, this.sink(kind, fields));
    }
    /**
     * Reports the rejection of a thenable a call returned through `logDelegateRejection`, as a failure of the kind given, and nothing for a rejection that
     * settles while the signal given reads aborted.
     * @param kind - Whose code the call ran.
     * @param result - What the call returned.
     * @param failure - The failure's sentence without its closing period.
     * @param signal - The call's cancel signal, if it has one.
     * @param fields - What the call concerns.
     */
    rejection(kind, result, failure, signal, fields) {
        logDelegateRejection(result, failure, signal, this.sink(kind, fields));
    }
    /**
     * Publishes a debug event on the channel given, built only where that channel has a subscriber: a quiet camera makes no event and no value for one.
     * @param channel - The channel of the event's debug name.
     * @param kind - The event's kind.
     * @param build - Builds the event's sentence and the values it names.
     */
    debug(channel, kind, build) {
        if (!channel.hasSubscribers) {
            return;
        }
        const { sentence, ...details } = build();
        const context = this.context();
        channel.publish(Object.freeze({
            ...details,
            ...(context && { accessoryUUID: context.accessoryUUID }),
            kind,
            sentence,
        }));
    }
    /**
     * The reporter's {@link debug} bound to one channel.
     * @param channel - The channel of the owner's debug name.
     * @returns The writer.
     */
    writer(channel) {
        return (kind, build) => this.debug(channel, kind, build);
    }
    /**
     * Begins holding each problem raised while the reporter reads no context, for a restore of the camera's saved state that runs before its accessory hands
     * it a context, and changes nothing while a hold already stands. The hold ends with the step that began it: a microtask queued here releases whatever
     * that hold still keeps, bare where no context arrived, and a step that ends before its context, as a throw out of the restore's own factory reset ends
     * it, still prints its problems.
     */
    holdProblems() {
        if (this.held) {
            return;
        }
        const held = [];
        this.held = held;
        queueMicrotask(() => {
            if (this.held === held) {
                this.releaseProblems();
            }
        });
    }
    /**
     * Reports each problem the hold keeps, in the order raised, through {@link problem} as the reporter reads its context then, and holds nothing after:
     * the first context names the restore's problems. A call while no hold stands does nothing.
     */
    releaseProblems() {
        const held = this.held;
        this.held = undefined;
        for (const problem of held ?? []) {
            this.problem(problem);
        }
    }
    /**
     * Holds the context the reader answers at this call in place of the reader. Every later report of a configuration the controller lets go names the
     * camera it belonged to, whatever the controller holds after.
     */
    retire() {
        const context = this.context();
        this.context = () => context;
    }
}
// Prints a problem's line at its level.
function print(level, line) {
    if (level === 'error') {
        console.error(line);
    }
    else {
        console.warn(line);
    }
}
//# sourceMappingURL=CameraReporter.js.map