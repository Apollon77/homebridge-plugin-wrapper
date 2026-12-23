// The refusals of a registration of the wrong shape, which a plugin reads behind the failure sentence of the start or the call its throw refuses.
const NOT_DISPOSABLE = 'The value registered with use is not disposable: its [Symbol.asyncDispose], or its [Symbol.dispose] where that is absent, is not a function.';
const NOT_A_FUNCTION = 'The cleanup registered with defer is not a function.';
/**
 * The list of what a plugin registered on one handle the library gives it, and its release, which the handle's owner calls where the handle's life ends.
 * The release calls every cleanup in its one call, newest first, each through the reporter's guard and none awaited: a cleanup's throw or rejection is
 * a plugin-failure problem under the handle's sentence and every other cleanup is still called, and whatever the owner does after the release comes after
 * every cleanup has been called. A registration made once the release has begun is released in a microtask of its own. A resource a plugin makes after
 * the handle's end is still released, and the line after its registration runs first.
 */
export class HandleScope {
    // The sentence a cleanup's throw or rejection is reported under, the handle's own.
    failure;
    // The camera's reporter, through which a cleanup's failure is the plugin's, with what the handle concerns.
    reporter;
    fields;
    // The cleanups in registration order: absent until the first registration, a list while the handle is open, and null once its release has begun. A
    // released handle with cleanups still pending cannot be represented.
    cleanups;
    /**
     * Makes an open scope, which holds nothing until its first registration.
     * @param failure - The sentence a cleanup's throw or rejection is reported under.
     * @param reporter - The camera's reporter, which reports a cleanup's failure as the plugin's.
     * @param fields - What the handle concerns, which each failure of its cleanups carries.
     */
    constructor(failure, reporter, fields) {
        this.failure = failure;
        this.reporter = reporter;
        this.fields = fields;
    }
    /**
     * Registers a disposable, its shape read first: null and undefined pass through, and the value's `[Symbol.asyncDispose]`, or its `[Symbol.dispose]`
     * where that member is null or undefined, is read as the value is registered and called on the value at the release, which means a method the value
     * takes later changes nothing. The member is chosen as the platform's own stacks choose it: a value whose chosen member is no function throws a
     * `TypeError`, open or released alike, and registers nothing.
     * @param value - The disposable, or null or undefined.
     * @returns The value, unchanged.
     */
    use(value) {
        if ((value === null) || (value === undefined)) {
            return value;
        }
        // Each member is read through unknown, since a plugin's value can satisfy the type and still carry a member that is not callable at run time. The
        // sync member is read only where the async one is null or undefined: an async member that is anything else is the value's disposal, callable or not.
        const dispose = value[Symbol.asyncDispose] ?? value[Symbol.dispose];
        if (typeof dispose !== 'function') {
            throw new TypeError(NOT_DISPOSABLE);
        }
        this.register(() => dispose.call(value));
        return value;
    }
    /**
     * Registers a function, called with no argument at the release. A value that is no function throws a `TypeError`, open or released alike, and registers
     * nothing.
     * @param release - The function.
     */
    defer(release) {
        if (typeof release !== 'function') {
            throw new TypeError(NOT_A_FUNCTION);
        }
        this.register(release);
    }
    /**
     * Releases every registration, newest first, in this one call, and closes the scope before the first cleanup is called: a cleanup that registers
     * again is released in a microtask and a second release calls nothing.
     */
    release() {
        const cleanups = this.cleanups;
        this.cleanups = null;
        // The list is the release's own once the field is closed, which is why it is reversed in place.
        for (const cleanup of cleanups?.reverse() ?? []) {
            this.guard(cleanup);
        }
    }
    // An open scope keeps a cleanup for its release, and a released one calls it through the guard in a microtask, never inside the registering call.
    register(cleanup) {
        if (this.cleanups === null) {
            queueMicrotask(() => this.guard(cleanup));
            return;
        }
        (this.cleanups ??= []).push(cleanup);
    }
    // Calls one cleanup through the reporter's guard, its throw and its rejection each the plugin's failure under the handle's sentence.
    guard(cleanup) {
        this.reporter.guard('plugin-failure', cleanup, this.failure, this.fields);
    }
}
//# sourceMappingURL=HandleScope.js.map