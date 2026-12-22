var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { onAbort } from '../../util/onAbort.js';
/**
 * The bound an awaited delegate call is cut at. A service runs its commands one at a time: a call that never settles would hold every later write behind
 * it.
 */
export const DELEGATE_CALL_TIMEOUT = 30 * 1000;
/**
 * Awaits a delegate call until it settles or the signal aborts, answering its value, or undefined for a rejection or a cut. A late result is dropped.
 * @param pending - The delegate call's promise.
 * @param signal - The signal that cuts the wait.
 * @returns An object holding the call's value, or `undefined` when it rejected or the wait was cut.
 */
export async function settleWithin(pending, signal) {
    const env_1 = { stack: [], error: void 0, hasError: false };
    try {
        if (signal.aborted) {
            return undefined;
        }
        let abort;
        const aborted = new Promise((resolve) => {
            abort = () => resolve(undefined);
        });
        const registration = __addDisposableResource(env_1, onAbort(signal, abort), false);
        return await Promise.race([
            pending.then(value => ({ value }), () => undefined),
            aborted,
        ]);
    }
    catch (e_1) {
        env_1.error = e_1;
        env_1.hasError = true;
    }
    finally {
        __disposeResources(env_1);
    }
}
/**
 * Awaits a delegate call until it settles, the caller's signal aborts or `DELEGATE_CALL_TIMEOUT` passes, the bound counted from this call. Time a command
 * spent queued before it takes nothing from its delegate's bound. A caller words its own warning on `cutAtBound`, because each sentence names its own service.
 * @param pending - The delegate call's promise.
 * @param signal - A signal that also cuts the wait, such as the session's or the service's own.
 * @returns The call's outcome and whether the bound cut the wait.
 */
export async function settleWithinBound(pending, signal) {
    const bound = AbortSignal.timeout(DELEGATE_CALL_TIMEOUT);
    const cut = signal
        ? AbortSignal.any([signal, bound])
        : bound;
    const outcome = await settleWithin(pending, cut);
    return {
        cutAtBound: outcome === undefined && bound.aborted && !signal?.aborted,
        outcome,
    };
}
//# sourceMappingURL=settleWithin.js.map