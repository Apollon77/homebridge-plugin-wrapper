import { createSuppressedError } from './disposableStack.js';
/* The platform's AsyncDisposableStack for an engines floor whose Node ships Symbol.asyncDispose but not the stack globals, which arrive with Node 24. The
 * library shares its process with every plugin, which is why it installs no global: every site imports the class by name, and a construction reads as it would
 * against the platform class. It shares no base class with the sync stack in disposableStack.ts, because the two retire as whole files, and
 * src/lib/util/runtimeFloor.spec.ts demands both deletions once the engines floor reaches Node 24.
 */
/**
 * A container of async and sync disposable resources that disposes them last in, first out, awaiting each before the next, when it is disposed itself. The
 * `implements` clause binds the class to the platform's `AsyncDisposableStack`, and the compiler holds it to the contract its name promises.
 */
export class AsyncDisposableStack {
    // The pending disposers in registration order, and null once the stack is disposed. One field carries both: a disposed stack with pending work cannot
    // be represented, and every member reads this field alone to decide whether it may still register or run work.
    #disposers = [];
    // The platform's tag, which Object.prototype.toString reports.
    [Symbol.toStringTag] = 'AsyncDisposableStack';
    /**
     * Whether the stack has been disposed.
     */
    get disposed() {
        return this.#disposers === null;
    }
    /**
     * Registers a resource whose disposal method runs when the stack is disposed: `[Symbol.asyncDispose]` when it has one, as the platform prefers, and
     * `[Symbol.dispose]` where that member is null or undefined, its return not awaited. Null and undefined pass through unregistered, and the method is
     * captured now and called with the value as its receiver: a later change to either member cannot change what runs.
     * @param value - The resource, or null or undefined to register nothing.
     * @returns The value, unchanged.
     */
    use(value) {
        if (this.#disposers === null) {
            throw new ReferenceError('Cannot use a resource on a disposed AsyncDisposableStack.');
        }
        if (value === null || typeof value === 'undefined') {
            return value;
        }
        // Each member is read through unknown because use() is a trust boundary: a value can satisfy the type and still carry a member that is not callable
        // at run time, which the spec refuses with a TypeError. The sync member is read only where the async one is null or undefined, as the platform reads
        // them: a value with a callable async member never has its sync member touched, and an async member that is anything else is refused.
        const asyncDisposeMethod = value[Symbol.asyncDispose];
        const fallsBack = asyncDisposeMethod === null || typeof asyncDisposeMethod === 'undefined';
        const disposeMethod = fallsBack
            ? value[Symbol.dispose]
            : asyncDisposeMethod;
        if (typeof disposeMethod !== 'function') {
            throw new TypeError('The value passed to AsyncDisposableStack.use() is not disposable.');
        }
        // What a sync member returns is not awaited, as on the platform: a sync disposal is done when it returns.
        this.#disposers.push(fallsBack
            ? () => void disposeMethod.call(value)
            : () => disposeMethod.call(value));
        return value;
    }
    /**
     * Registers a value with the callback that disposes it, called with the value and awaited when it returns a promise, when the stack is disposed.
     * @param value - The value.
     * @param onDisposeAsync - The callback, given the value.
     * @returns The value, unchanged.
     */
    adopt(value, onDisposeAsync) {
        if (this.#disposers === null) {
            throw new ReferenceError('Cannot adopt a resource on a disposed AsyncDisposableStack.');
        }
        if (typeof onDisposeAsync !== 'function') {
            throw new TypeError('The onDisposeAsync callback passed to AsyncDisposableStack.adopt() is not a function.');
        }
        this.#disposers.push(async () => onDisposeAsync(value));
        return value;
    }
    /**
     * Registers a callback to run when the stack is disposed, awaited when it returns a promise.
     * @param onDisposeAsync - The callback.
     */
    defer(onDisposeAsync) {
        if (this.#disposers === null) {
            throw new ReferenceError('Cannot defer a callback on a disposed AsyncDisposableStack.');
        }
        if (typeof onDisposeAsync !== 'function') {
            throw new TypeError('The onDisposeAsync callback passed to AsyncDisposableStack.defer() is not a function.');
        }
        this.#disposers.push(async () => onDisposeAsync());
    }
    /**
     * Moves every pending disposer, in registration order, into a new stack and marks this one disposed without running any of them. After an acquisition
     * succeeds, the move hands its resources to a stack that outlives the scope whose stack would otherwise release them.
     * @returns The new stack, which owns the moved disposers.
     */
    move() {
        if (this.#disposers === null) {
            throw new ReferenceError('Cannot move a disposed AsyncDisposableStack.');
        }
        const moved = new AsyncDisposableStack();
        moved.#disposers = this.#disposers;
        this.#disposers = null;
        return moved;
    }
    /**
     * Disposes every registered resource, last in, first out, awaiting each before the next begins, and does nothing once the stack is disposed. Every
     * disposer runs when an earlier one rejects: one failure is rethrown once the sweep ends, and several chain through a `SuppressedError`, the newest
     * wrapping the rest.
     */
    async disposeAsync() {
        if (this.#disposers === null) {
            return;
        }
        // The array is detached and the stack marked disposed synchronously, before the first await: a disposer that reaches back into the stack finds it
        // disposed and a registration made while a slow disposer runs is refused rather than queued behind a sweep that would never run it.
        const disposers = this.#disposers;
        this.#disposers = null;
        let hasError = false;
        let heldError;
        // The detached array is ours alone, which is why it is reversed in place. Each disposer is awaited before the next so resources release in dependency order.
        for (const disposer of disposers.reverse()) {
            try {
                await disposer();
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
     * Disposes the stack, which is what an `await using` declaration calls.
     */
    async [Symbol.asyncDispose]() {
        await this.disposeAsync();
    }
}
//# sourceMappingURL=asyncDisposableStack.js.map