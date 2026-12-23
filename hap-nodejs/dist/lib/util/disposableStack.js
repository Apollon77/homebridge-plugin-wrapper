/* The platform's DisposableStack and SuppressedError for an engines floor whose Node ships Symbol.dispose and Symbol.asyncDispose but not the stack
 * globals, which arrive with Node 24. The library shares its process with every plugin, which is why it installs no global: every site imports these by name, and a
 * construction reads as it would against the platform class. src/lib/util/runtimeFloor.spec.ts demands this module's deletion, with the async stack's,
 * once the engines floor reaches Node 24.
 */
// The prototype every instance shares. It descends from Error.prototype, which means an instance is an Error and inherits its behavior. The prototype also carries the
// spec's `name` with a class member's flags, non-enumerable, writable and configurable, as the platform constructor's prototype does.
const suppressedErrorPrototype = Object.create(Error.prototype, {
    name: {
        configurable: true,
        enumerable: false,
        value: 'SuppressedError',
        writable: true,
    },
});
/* Builds an instance. A real Error gives it a stack trace from the construction site, which Object.create alone would not, and re-pointing its prototype
 * makes it a SuppressedError. The message passes through untouched, and an omitted one leaves the inherited empty message rather than the string
 * "undefined". The function shape is the contract's rather than a taste: the platform's SuppressedErrorConstructor declares a construct signature and a bare
 * call signature, a class throws when it is called without `new`, and a function that returns the object it built answers both, because a construct call
 * takes the returned object in place of the one it allocated.
 */
function constructSuppressedError(error, suppressed, message) {
    const instance = new Error(message);
    Object.setPrototypeOf(instance, suppressedErrorPrototype);
    // The spec makes `error` and `suppressed` non-enumerable own data properties, as Error makes `message`, and neither spills into a structural walk of the
    // caught failure. A plain assignment would make them enumerable, which is the difference the differential oracle reads.
    Object.defineProperties(instance, {
        error: {
            configurable: true,
            enumerable: false,
            value: error,
            writable: true,
        },
        suppressed: {
            configurable: true,
            enumerable: false,
            value: suppressed,
            writable: true,
        },
    });
    return instance;
}
// The constructor and its prototype link both ways through defineProperty. `prototype` stays read-only and `constructor` non-enumerable, the platform's
// own shape, rather than enumerable properties a structural comparison would read.
Object.defineProperty(constructSuppressedError, 'prototype', { value: suppressedErrorPrototype, writable: false });
Object.defineProperty(suppressedErrorPrototype, 'constructor', { configurable: true, value: constructSuppressedError, writable: true });
/**
 * The spec's `SuppressedError` constructor, which links a newer failure to the one it supersedes: a disposal that fails more than once loses none of its
 * failures. Both `new SuppressedError(error, suppressed)` and `SuppressedError(error, suppressed)` construct, and an instance is an `Error` named
 * `SuppressedError`. The one type assertion is a boundary the compiler cannot check: only a class carries a construct signature and a class refuses the bare
 * call. The construct half rests on the duality rows and the differential oracle against the platform global.
 */
export const SuppressedError = constructSuppressedError;
/**
 * Builds the `SuppressedError` that links a newer disposal failure to the one it supersedes, for this stack and the async stack, which owe their callers the
 * same aggregation.
 * @param error - The newest failure.
 * @param suppressed - The failure it supersedes.
 * @returns The chained error.
 */
export function createSuppressedError(error, suppressed) {
    // The global is read at every call rather than cached, because it belongs to the surface Node 22 lacks; the optional type states what the platform lib
    // cannot, that it may be absent here.
    const platformConstructor = globalThis.SuppressedError;
    if (platformConstructor !== undefined) {
        return new platformConstructor(error, suppressed);
    }
    // Without the global the local constructor answers, and the aggregation reads the same whether or not the platform ships one.
    return new SuppressedError(error, suppressed);
}
/**
 * A container of disposable resources that disposes them last in, first out, when it is disposed itself. The `implements` clause binds the class to the
 * platform's `DisposableStack`, and the compiler holds it to the contract its name promises.
 */
export class DisposableStack {
    // The pending disposers in registration order, and null once the stack is disposed. One field carries both: a disposed stack with pending work cannot
    // be represented, and every member reads this field alone to decide whether it may still register or run work.
    #disposers = [];
    // The platform's tag, which Object.prototype.toString reports.
    [Symbol.toStringTag] = 'DisposableStack';
    /**
     * Whether the stack has been disposed.
     */
    get disposed() {
        return this.#disposers === null;
    }
    /**
     * Registers a resource whose `[Symbol.dispose]()` runs when the stack is disposed. Null and undefined pass through unregistered, and the dispose method is
     * captured now and called with the value as its receiver: a later change to the value's member cannot change what runs.
     * @param value - The resource, or null or undefined to register nothing.
     * @returns The value, unchanged.
     */
    use(value) {
        if (this.#disposers === null) {
            throw new ReferenceError('Cannot use a resource on a disposed DisposableStack.');
        }
        if (value === null || typeof value === 'undefined') {
            return value;
        }
        // The member is read through unknown because use() is a trust boundary: a value can satisfy the type and still carry a member that is not callable at
        // run time, which the spec refuses with a TypeError.
        const disposeMethod = value[Symbol.dispose];
        if (typeof disposeMethod !== 'function') {
            throw new TypeError('The value passed to DisposableStack.use() is not disposable.');
        }
        this.#disposers.push(() => {
            disposeMethod.call(value);
        });
        return value;
    }
    /**
     * Registers a value with the callback that disposes it, called with the value when the stack is disposed.
     * @param value - The value.
     * @param onDispose - The callback, given the value.
     * @returns The value, unchanged.
     */
    adopt(value, onDispose) {
        if (this.#disposers === null) {
            throw new ReferenceError('Cannot adopt a resource on a disposed DisposableStack.');
        }
        if (typeof onDispose !== 'function') {
            throw new TypeError('The onDispose callback passed to DisposableStack.adopt() is not a function.');
        }
        this.#disposers.push(() => onDispose(value));
        return value;
    }
    /**
     * Registers a callback to run when the stack is disposed.
     * @param onDispose - The callback.
     */
    defer(onDispose) {
        if (this.#disposers === null) {
            throw new ReferenceError('Cannot defer a callback on a disposed DisposableStack.');
        }
        if (typeof onDispose !== 'function') {
            throw new TypeError('The onDispose callback passed to DisposableStack.defer() is not a function.');
        }
        this.#disposers.push(onDispose);
    }
    /**
     * Moves every pending disposer, in registration order, into a new stack and marks this one disposed without running any of them. After an acquisition
     * succeeds, the move hands its resources to a stack that outlives the scope whose stack would otherwise release them.
     * @returns The new stack, which owns the moved disposers.
     */
    move() {
        if (this.#disposers === null) {
            throw new ReferenceError('Cannot move a disposed DisposableStack.');
        }
        const moved = new DisposableStack();
        moved.#disposers = this.#disposers;
        this.#disposers = null;
        return moved;
    }
    /**
     * Disposes every registered resource, last in, first out, and does nothing once the stack is disposed. Every disposer runs when an earlier one throws: one
     * failure is rethrown once the sweep ends, and several chain through a `SuppressedError`, the newest wrapping the rest.
     */
    dispose() {
        if (this.#disposers === null) {
            return;
        }
        // The array is detached and the stack marked disposed before anything runs: a disposer that reaches back into the stack finds it disposed.
        const disposers = this.#disposers;
        this.#disposers = null;
        let hasError = false;
        let heldError;
        // The detached array is ours alone, which is why it is reversed in place.
        for (const disposer of disposers.reverse()) {
            try {
                disposer();
            }
            catch (error) {
                heldError = hasError
                    ? createSuppressedError(error, heldError)
                    : error;
                hasError = true;
            }
        }
        if (hasError) {
            throw heldError;
        }
    }
    /**
     * Disposes the stack, which is what a `using` declaration calls.
     */
    [Symbol.dispose]() {
        this.dispose();
    }
}
//# sourceMappingURL=disposableStack.js.map