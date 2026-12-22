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
import { HAPConnectionEvent } from '../../util/eventedhttp.js';
import { releaseControlPointAnswers } from './controlPoint.js';
/**
 * The sessions a stream service holds and the session plane over them: each session keyed by its identifier and bound as it states, the mark that the
 * service is destroyed, the reads a write's handler is served by, and the one exit every path that ends a session takes. A connection that closes ends
 * each session bound to it through that exit, and it never leaves a session or a slot behind. Each connection carries one close listener and one extra
 * max-listener slot while a session here is bound to it, however many it opens. A session bound to its identifier gives its connection neither, since no
 * connection's close ends it.
 */
export class ConnectionSessions {
    sessions = new Map();
    connections = new Map();
    service;
    debug;
    kind;
    destroyed = false;
    /**
     * Holds one stream service's sessions.
     * @param service - The service whose control points hold the answers the table releases: a connection's when a session bound to it ends, and every one
     * when every session ends.
     * @param debug - The owner's debug writer. The exit's debug event goes on the owner's debug name's channel.
     * @param kind - The word the exit's debug event names a session by, such as `WebRTC`.
     */
    constructor(service, debug, kind) {
        this.service = service;
        this.debug = debug;
        this.kind = kind;
    }
    /**
     * The number of registered sessions.
     */
    get size() {
        return this.sessions.size;
    }
    /**
     * Registers a session under its identifier. A session bound to its connection is tied to that connection, which gains its close listener with the first
     * session bound to it, and a session bound to its identifier is registered under its identifier alone, its connection given no listener and no slot. An
     * identifier a registered session holds is refused with an `Error` and the table left as it was, because a caller checks the table first and only a
     * defect reaches it.
     * @param session - The session, whose identifier is unique among the registered sessions.
     */
    add(session) {
        const { binding, connection, sessionIdentifier } = session;
        if (this.sessions.has(sessionIdentifier)) {
            throw new Error(`The session identifier ${sessionIdentifier} is registered already, and the table refuses a second session under it.`);
        }
        if (binding === 'connection') {
            let entry = this.connections.get(connection);
            if (!entry) {
                entry = {
                    identifiers: new Set(),
                    listener: () => this.handleClosed(connection),
                };
                this.connections.set(connection, entry);
                connection.setMaxListeners(connection.getMaxListeners() + 1);
                connection.on(HAPConnectionEvent.CLOSED, entry.listener);
            }
            entry.identifiers.add(sessionIdentifier);
        }
        this.sessions.set(sessionIdentifier, session);
    }
    /**
     * The session registered under an identifier.
     * @param sessionIdentifier - The session's identifier.
     * @returns The session, or `undefined` when none is registered under the identifier.
     */
    get(sessionIdentifier) {
        return this.sessions.get(sessionIdentifier);
    }
    /**
     * Whether the table still holds a session, which a command reads after each await, because an exit can run while it waits.
     * @param session - The session.
     * @returns Whether the session is registered under its identifier.
     */
    holds(session) {
        return this.sessions.get(session.sessionIdentifier) === session;
    }
    /**
     * Removes a session, and with the last session bound to a connection that connection's close listener and its extra max-listener slot. A session bound
     * to its identifier touches no connection's entry.
     * @param sessionIdentifier - The session's identifier.
     * @returns The removed session, or `undefined` when none was registered under the identifier.
     */
    remove(sessionIdentifier) {
        const session = this.sessions.get(sessionIdentifier);
        if (!session) {
            return undefined;
        }
        this.sessions.delete(sessionIdentifier);
        if (session.binding === 'connection') {
            const { connection } = session;
            const connectionEntry = this.connections.get(connection);
            connectionEntry.identifiers.delete(sessionIdentifier);
            if (connectionEntry.identifiers.size === 0) {
                this.connections.delete(connection);
                connection.removeListener(HAPConnectionEvent.CLOSED, connectionEntry.listener);
                connection.setMaxListeners(connection.getMaxListeners() - 1);
            }
        }
        return session;
    }
    /**
     * The identifiers of the registered sessions.
     * @returns A snapshot, which later changes to the table leave as it is.
     */
    identifiers() {
        return Array.from(this.sessions.keys());
    }
    /**
     * Marks the service destroyed, and {@link serves} answers false from then on. It ends nothing: the owner ends its sessions after it.
     */
    markDestroyed() {
        this.destroyed = true;
    }
    /**
     * Whether a write's handler serves it. A write waits in the service's queue, which is why its handler serves it only while the service stands and the writer's
     * connection has not closed meanwhile, and a write it does not serve calls no delegate and registers nothing. Recording stays out of an unpaired
     * connection's reach, since the data stream's keys come from a paired session.
     * @param connection - The writer's connection.
     * @returns Whether the service is not destroyed and the connection is alive.
     */
    serves(connection) {
        return !this.destroyed && connection.isAlive();
    }
    /**
     * The session a command names, when the handler serves its writer and the session's binding lets the writer reach it. A session bound to its connection
     * is reached by the connection that opened it alone, and a session bound to its identifier by any connection the table serves, its opener or another,
     * paired or not, whether or not its opener has closed. The table reads no connection's authentication: the HAP server has authorized every write before
     * its handler runs, by its pairing or by the setup code on a connection that has not completed Pair Verify.
     * @param sessionIdentifier - The identifier the command names.
     * @param connection - The writer's connection.
     * @returns The session, or `undefined` when the command reaches none.
     */
    liveSession(sessionIdentifier, connection) {
        const session = this.serves(connection)
            ? this.sessions.get(sessionIdentifier)
            : undefined;
        return (session?.binding === 'identifier') || (session?.connection === connection)
            ? session
            : undefined;
    }
    /**
     * Ends a session through its disposal, the one exit every path that ends a session takes. The debug event comes first and on every call, a call for a
     * session already removed included. The disposal starts in the caller's turn, and the promise resolves once the whole disposal has.
     * @param session - The session.
     * @param reason - Why the session ends, for the debug event.
     */
    async exit(session, reason) {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            const ending = __addDisposableResource(env_1, session, true);
            this.debug('session-ending', () => {
                const { connection: { remoteAddress }, sessionIdentifier } = ending;
                return {
                    reason,
                    remoteAddress,
                    sentence: `Ending ${this.kind} session ${sessionIdentifier} from ${remoteAddress}: ${reason}.`,
                    sessionIdentifier,
                };
            });
        }
        catch (e_1) {
            env_1.error = e_1;
            env_1.hasError = true;
        }
        finally {
            const result_1 = __disposeResources(env_1);
            if (result_1)
                await result_1;
        }
    }
    /**
     * Opens a session's disposal. Removal comes first and guards the rest: a session the table holds goes, and for a session bound to its connection the
     * answers that connection holds on every control point go with it, another live session's answer on that connection among them, because an answer is
     * held per connection and not per session. A session bound to its identifier releases no connection's answers: the connections that wrote its commands
     * can hold another session's answer, each answer goes at its own connection's close, and only the connection that wrote an answer can read it. A
     * session the table does not hold is left alone, and so is whatever session is registered under its identifier by then. The second disposal of a
     * session whose identifier a later session has taken never removes that later session.
     * @param session - The session whose disposal opens.
     * @returns Whether the table held the session: a disposal that finds it gone has run already and does nothing more.
     */
    beginDisposal(session) {
        if (!this.holds(session)) {
            return false;
        }
        this.remove(session.sessionIdentifier);
        if (session.binding === 'connection') {
            releaseControlPointAnswers(this.service, session.connection);
        }
        return true;
    }
    /**
     * Ends the session registered under an identifier through the exit. An identifier no registered session carries is ignored.
     * @param sessionIdentifier - The session's identifier.
     * @param reason - Why the session ends, for the debug event.
     */
    async end(sessionIdentifier, reason) {
        const session = this.sessions.get(sessionIdentifier);
        if (session) {
            await this.exit(session, reason);
        }
    }
    /**
     * Releases every answer the service's control points hold, then starts every session's exit in one turn, over a snapshot of their identifiers. A
     * connection can hold an answer with no session left, which is why the release reaches every connection and not only those whose sessions end here.
     * @param reason - Why the sessions end, for each one's debug event.
     */
    async endAll(reason) {
        releaseControlPointAnswers(this.service);
        await Promise.all(this.identifiers().map(sessionIdentifier => this.end(sessionIdentifier, reason)));
    }
    // A connection's close exits each of its sessions over a snapshot of their identifiers: an exit may change the table as it runs, and a session an
    // earlier exit removed is passed over. The entry's last removal takes the listener with it, yet an emit under way still calls a listener that an earlier
    // listener of the same emit removed. A close that finds no entry has no session left to exit and does nothing.
    handleClosed(connection) {
        const entry = this.connections.get(connection);
        if (!entry) {
            return;
        }
        for (const sessionIdentifier of Array.from(entry.identifiers)) {
            const session = this.sessions.get(sessionIdentifier);
            if (session) {
                void this.exit(session, 'its connection closed');
            }
        }
    }
}
//# sourceMappingURL=ConnectionSessions.js.map