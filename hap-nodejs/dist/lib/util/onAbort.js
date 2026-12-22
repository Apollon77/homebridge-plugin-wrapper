// The registration answered for a signal that had aborted already: the handler ran at once and no listener was added, which means its disposal has
// nothing to remove. One frozen object serves every such call, since disposing it changes nothing and a holder cannot reassign its disposal.
const NO_OP_DISPOSABLE = Object.freeze({
    [Symbol.dispose]: () => { },
});
/* A handler's registration on a signal that had not aborted: its disposal removes the listener, and does nothing once the listener has run, since the
 * `once` option took it off then. A class rather than an object holding a function of its own, because a wait that registers once for each fragment
 * then makes one small object and no function.
 */
class AbortRegistration {
    signal;
    handler;
    constructor(signal, handler) {
        this.signal = signal;
        this.handler = handler;
    }
    [Symbol.dispose]() {
        this.signal.removeEventListener('abort', this.handler);
    }
}
/**
 * Runs a handler once a signal aborts, and at once where it has aborted already, answering a registration whose disposal removes the listener. This is
 * the one way the library listens for an abort: a listener added to a signal that has aborted already never runs, which means a hand-written listener
 * misses that case unless its place checks the signal first.
 *
 * A lifetime holds the registration and disposes it where the lifetime ends without the abort, and a scope holds it with `using`, which disposes it as
 * the scope exits however it exits. The handler runs at most once, and runs before the call answers where the signal has aborted already: a handler
 * that disposes its own registration reads a binding declared before the call. Disposing the registration is safe to repeat, and does nothing once the
 * handler has run or where the signal had aborted at the call.
 * @param signal - The signal to listen on.
 * @param handler - Called once, at the abort or at once.
 * @returns The registration, whose disposal removes the listener.
 */
export function onAbort(signal, handler) {
    if (signal.aborted) {
        handler();
        return NO_OP_DISPOSABLE;
    }
    signal.addEventListener('abort', handler, { once: true });
    return new AbortRegistration(signal, handler);
}
//# sourceMappingURL=onAbort.js.map