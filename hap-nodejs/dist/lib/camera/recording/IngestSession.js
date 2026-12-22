import { Buffer } from 'node:buffer';
import { X509Certificate } from 'node:crypto';
import http2 from 'node:http2';
import { AsyncDisposableStack } from '../../util/asyncDisposableStack.js';
import { onAbort } from '../../util/onAbort.js';
import { CMAFError } from '../capabilities/cameraBuffer.js';
import { debugChannel } from '../diagnostics/debugChannels.js';
import { settleWithin } from '../session/settleWithin.js';
const INGEST_DEBUG = debugChannel('HAP-NodeJS:Camera:Ingest');
// The default window is one object in flight at a time, which means a slow uplink slows the clip rather than growing the heap. The default response bound is long enough
// for a slow uplink to stall between writes without failing the object.
const DEFAULT_WINDOW = 1;
const DEFAULT_CONNECT_TIMEOUT = 10 * 1000;
const DEFAULT_RESPONSE_TIMEOUT = 30 * 1000;
/**
 * How long disposal waits for the session to close before it destroys it.
 */
export const CLOSE_TIMEOUT = 5 * 1000;
// The most of an answer's body the client reads, and keeps as a failure's excerpt.
const BODY_EXCERPT_LENGTH = 4 * 1024;
// An object's path beneath the publishing point: segments of word characters, dots and hyphens joined by slashes, none of them a dot segment.
const OBJECT_PATH = /^[\w.-]+(?:\/[\w.-]+)*$/;
const DOT_SEGMENTS = new Set(['.', '..']);
// The codes of a failed name resolution and of a failed socket, read from an error's code before the session connects.
const NAME_RESOLUTION_CODES = new Set(['EAI_AGAIN', 'ENOTFOUND']);
const SOCKET_CODES = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EPIPE',
    'ETIMEDOUT',
]);
/**
 * The one failure of an ingest session, carrying the CMAF error a camera reports for it.
 */
export class IngestError extends Error {
    /**
     * The CMAF error the failure maps to.
     */
    cmafError;
    /**
     * The status the publishing point answered, when it answered.
     */
    status;
    /**
     * The start of the answer's body, decoded as UTF-8, when the publishing point answered.
     */
    body;
    constructor(message, { body, cause, cmafError, status }) {
        super(message, { cause });
        this.name = 'IngestError';
        this.cmafError = cmafError;
        this.status = status;
        this.body = body;
    }
}
// The CMAF error of each answer the spec names a value for; any other status takes its class's value.
const STATUS_ERRORS = new Map([
    [400, CMAFError.HTTP_BAD_REQUEST],
    [401, CMAFError.HTTP_INVALID_TOKEN],
    [403, CMAFError.HTTP_BLOCKED],
    [404, CMAFError.HTTP_NOT_FOUND],
    [415, CMAFError.HTTP_UNSUPPORTED_MEDIA_TYPE],
    [429, CMAFError.REQUIRES_RETRY],
    [500, CMAFError.HTTP_INTERNAL_SERVER_ERROR],
    [502, CMAFError.HTTP_SERVICE_UNAVAILABLE],
    [503, CMAFError.HTTP_SERVICE_UNAVAILABLE],
    [504, CMAFError.HTTP_SERVICE_UNAVAILABLE],
]);
/* The one mapping from what the client observes to the CMAF error it reports. It reads an error's code and a stream's reset code, never an error's class,
 * because a refused connection to a name with several addresses surfaces as an AggregateError carrying the same code as a plain one. The publishing point's
 * service documents none of its answers: each value is the spec's name that matches what the client saw, kept in this one function so the mapping
 * changes in one place.
 */
function cmafErrorOf(observation) {
    switch (observation.kind) {
        case 'canceled':
            return CMAFError.CANCELED;
        case 'connect':
            if (observation.code !== undefined && NAME_RESOLUTION_CODES.has(observation.code)) {
                return CMAFError.CANNOT_FIND_HOST;
            }
            // Anything else before the session connects is the handshake: a chain not under the hub's CAs, a name that does not match, a refused handshake.
            return observation.code !== undefined && SOCKET_CODES.has(observation.code)
                ? CMAFError.CONNECTION_FAILED
                : CMAFError.CERT_CONNECTION_FAILURE;
        case 'connectTimeout':
            return CMAFError.TIMEOUT;
        case 'credential':
            return CMAFError.CANNOT_CERTIFY;
        case 'ended':
            // TLS 1.3 finishes client authentication after the session connects. A refused client certificate arrives as an alert on the first request.
            if (observation.code?.startsWith('ERR_SSL_')) {
                return CMAFError.CERT_CONNECTION_FAILURE;
            }
            return observation.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM
                ? CMAFError.REQUIRES_RETRY
                : CMAFError.CONNECTION_FAILED;
        case 'responseTimeout':
            return CMAFError.NO_RESPONSE;
        case 'status': {
            const { status } = observation;
            const named = STATUS_ERRORS.get(status);
            if (named !== undefined) {
                return named;
            }
            if (status >= 400 && status < 500) {
                return CMAFError.HTTP_BAD_REQUEST;
            }
            return status >= 500 && status < 600
                ? CMAFError.HTTP_INTERNAL_SERVER_ERROR
                : CMAFError.UNKNOWN;
        }
    }
}
// The sentence each kind of failure is reported with, naming no URL, path, key or certificate, because users paste their logs and debug output into
// public issues.
const FAILURE_MESSAGES = {
    canceled: 'The ingest session was canceled.',
    connect: 'The ingest session could not connect to the publishing point.',
    connectTimeout: 'The ingest session timed out connecting to the publishing point.',
    credential: 'The ingest session could not use its credential to connect.',
    ended: 'The connection to the publishing point ended without an answer.',
    responseTimeout: 'The publishing point did not answer an object in time.',
    status: 'The publishing point did not accept an object.',
};
function failureOf(observation, { body, cause } = {}) {
    return new IngestError(FAILURE_MESSAGES[observation.kind], {
        body,
        cause,
        cmafError: cmafErrorOf(observation),
        status: observation.kind === 'status'
            ? observation.status
            : undefined,
    });
}
function codeOf(error) {
    return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
}
/**
 * Reads a publishing point's URL as the spec has it: well formed, https, ending in a slash, and carrying no query, fragment or credentials. Every
 * object's path sits beneath it.
 * @param url - The URL a hub wrote.
 * @returns The parsed URL.
 */
export function parsePublishingPointURL(url) {
    if (!URL.canParse(url)) {
        throw new TypeError('The publishing point\'s URL is not a URL.');
    }
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
        throw new TypeError('The publishing point\'s URL must use https.');
    }
    if (!parsed.pathname.endsWith('/')) {
        throw new TypeError('The publishing point\'s URL must end in a slash.');
    }
    if (parsed.search !== '' || parsed.hash !== '' || parsed.username !== '' || parsed.password !== '') {
        throw new TypeError('The publishing point\'s URL must carry no query, fragment or credentials.');
    }
    return parsed;
}
/* Waits for the session to connect, answering undefined once it has, or what ended the wait: an error, a close, the connect bound or the caller's signal.
 * Its error listener stays for the session's life and does nothing once the wait is over: an error emitted before the session's own listener is
 * attached, or by a session destroyed after a failed wait, still finds one.
 */
async function connected(session, signal, bound) {
    return new Promise((resolve) => {
        let registration;
        function end(outcome) {
            session.off('connect', onConnect);
            session.off('close', onClose);
            registration?.[Symbol.dispose]();
            resolve(outcome);
        }
        function onConnect() {
            end();
        }
        function onError(error) {
            end({
                cause: error,
                observation: {
                    code: codeOf(error),
                    kind: 'connect',
                },
            });
        }
        function onClose() {
            end({
                observation: { kind: 'connect' },
            });
        }
        // A caller's own AbortSignal.timeout aborts with the same reason name as the connect bound, which is why the bound's own signal tells the two apart.
        function onSignalAbort() {
            end({
                observation: {
                    kind: bound.aborted ? 'connectTimeout' : 'canceled',
                },
            });
        }
        session.once('connect', onConnect);
        session.on('error', onError);
        session.once('close', onClose);
        registration = onAbort(signal, onSignalAbort);
    });
}
// Closes a session, waiting for the close up to CLOSE_TIMEOUT and destroying it past that. A session a TLS alert destroyed never emits close, and it is
// not waited for.
async function closeSession(session, reporter) {
    if (session.destroyed) {
        return;
    }
    const closed = new Promise(resolve => session.once('close', () => resolve()));
    session.close();
    if (await settleWithin(closed, AbortSignal.timeout(CLOSE_TIMEOUT)) === undefined) {
        reporter.debug(INGEST_DEBUG, 'session-destroyed', () => ({ sentence: 'The ingest session did not close in time, and it is destroyed.' }));
        session.destroy();
    }
}
/**
 * One HTTP/2 session with mutual TLS to a publishing point, carrying the objects of one clip. It knows no playlist and no path of its own: its caller names
 * every object's path beneath the point. The hub's server CAs replace Node's bundled roots for the session, hostname verification applies as usual, a
 * redirect is never followed, and at most a window of objects is in flight. A caller that awaits each {@link put} sends no faster than the uplink
 * drains. Each put answers the object it sent, whose answer tells the caller when the publishing point accepted that object without waiting for
 * {@link finish}.
 *
 * The session holds at most one failure, set by whatever ends it first: an answer other than 2xx, a request's stream ending without one, a request idle
 * past its response bound, the session's own GOAWAY, close or error, the caller's signal, or disposal. The failure is kept as a value and handed to every
 * waiting and later {@link put} and {@link finish}, and it cancels every stream still in flight. A failure after {@link finish} resolved is a debug event
 * and nothing more.
 *
 * One failure leaves {@link finish} resolving: the session's own GOAWAY, close or error while no object is in flight and none waits. Such a session ended
 * idle, with every object it sent answered 2xx: its objects are whole at the publishing point, and only a later put fails. A cancel by the caller's
 * signal or by disposal is never idle, because the caller ended the session rather than the publishing point.
 */
export class IngestSession {
    session;
    // The publishing point's path, which every object's path extends.
    base;
    userAgent;
    window;
    responseTimeout;
    reporter;
    stack = new AsyncDisposableStack();
    // Each request in flight with the resolver of its object's answer.
    inFlight = new Map();
    // The puts waiting for a slot in the window, and the finishes waiting for every object to be answered.
    waiting = [];
    draining = [];
    // The slots in use: each request holds one from its send to its outcome, and a put woken for a slot holds it from the moment it is handed over.
    held = 0;
    failure;
    // Whether the failure is the session's own end while it was idle, which finish reads as every object answered.
    endedIdle = false;
    finishing = false;
    finished = false;
    disposed = false;
    constructor(session, base, { reporter, responseTimeout, signal, userAgent, window }) {
        this.session = session;
        this.base = base;
        this.userAgent = userAgent;
        this.window = window;
        this.responseTimeout = responseTimeout;
        this.reporter = reporter;
        session.on('goaway', () => this.end());
        session.on('close', () => this.end());
        session.on('error', error => this.end(error));
        this.stack.adopt(session, session => closeSession(session, reporter));
        if (signal !== undefined) {
            this.stack.use(onAbort(signal, () => this.fail(failureOf({ kind: 'canceled' }))));
        }
    }
    /**
     * Connects to a publishing point with the hub-issued credential.
     * @param options - The session's options.
     * @returns The connected session.
     */
    static async open(options) {
        const { clientCA, clientCertificate, connectTimeout = DEFAULT_CONNECT_TIMEOUT, privateKey, reporter, responseTimeout = DEFAULT_RESPONSE_TIMEOUT, serverCAs, signal, url, userAgent, window = DEFAULT_WINDOW, } = options;
        const point = parsePublishingPointURL(url);
        if (serverCAs.length === 0) {
            throw new TypeError('An ingest session needs at least one server CA certificate.');
        }
        if (userAgent === '') {
            throw new TypeError('An ingest session needs a user agent.');
        }
        if (!Number.isInteger(window) || window < 1) {
            throw new TypeError('An ingest session\'s window must be a positive integer.');
        }
        if (!(connectTimeout > 0) || !(responseTimeout > 0)) {
            throw new TypeError('An ingest session\'s timeouts must be positive.');
        }
        const bound = AbortSignal.timeout(connectTimeout);
        const connecting = AbortSignal.any(signal === undefined
            ? [bound]
            : [bound, signal]);
        if (connecting.aborted) {
            throw failureOf({ kind: 'canceled' });
        }
        let session;
        // Node reads a CA or a certificate given as DER as no certificate at all: each goes to TLS as PEM, the client certificate's chain one string.
        try {
            session = http2.connect(point.origin, {
                ca: serverCAs.map(certificate => new X509Certificate(certificate).toString()),
                cert: new X509Certificate(clientCertificate).toString() + new X509Certificate(clientCA).toString(),
                key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
            });
        }
        catch (error) {
            throw failureOf({ kind: 'credential' }, { cause: error });
        }
        const ended = await connected(session, connecting, bound);
        if (ended !== undefined) {
            session.destroy();
            throw failureOf(ended.observation, { cause: ended.cause });
        }
        reporter.debug(INGEST_DEBUG, 'session-connected', () => ({ sentence: 'The ingest session connected.' }));
        return new IngestSession(session, point.pathname, {
            reporter,
            responseTimeout,
            signal,
            userAgent,
            window,
        });
    }
    /**
     * Sends one object once a slot in the window is free.
     * @param path - The object's path beneath the publishing point.
     * @param contentType - The object's content type.
     * @param body - The object.
     * @param headers - Headers for this object's request alone, each a name and its value, sent beside the session's own.
     * @returns A promise that resolves with the object once its request is in flight.
     */
    async put(path, contentType, body, headers = {}) {
        if (this.finishing) {
            throw new TypeError('An ingest session takes no object once it is finishing.');
        }
        if (!OBJECT_PATH.test(path) || path.split('/').some(segment => DOT_SEGMENTS.has(segment))) {
            throw new TypeError('An object\'s path must be relative segments of letters, digits, underscores, dots and hyphens, none of them a dot segment.');
        }
        await this.acquire();
        // A session that ended without an event to say so fails here, and a failure set since the slot was taken, an abort or a disposal in the same turn
        // as this put, is read here too. A request is only ever made on a live session and a failed put gives its slot back.
        if (this.failure === undefined && (this.session.closed || this.session.destroyed)) {
            this.fail(failureOf({ kind: 'ended' }));
        }
        if (this.failure !== undefined) {
            this.release();
            throw this.failure;
        }
        return this.send(path, contentType, body, headers);
    }
    /**
     * Waits for every object sent to be answered.
     * @returns A promise that resolves once every object is answered 2xx, a session that ended idle among them, and rejects with the session's failure.
     */
    async finish() {
        this.finishing = true;
        if (this.failure !== undefined && !this.endedIdle) {
            throw this.failure;
        }
        if (this.held > 0) {
            await new Promise((resolve, reject) => this.draining.push({ reject, resolve }));
        }
        this.finished = true;
        this.reporter.debug(INGEST_DEBUG, 'objects-accepted', () => ({ sentence: 'The publishing point accepted every object of the ingest session.' }));
    }
    /**
     * Cancels whatever is in flight and closes the session.
     */
    async [Symbol.asyncDispose]() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.fail(failureOf({ kind: 'canceled' }));
        await this.stack.disposeAsync();
    }
    // Takes a slot in the window, waiting in turn for one when the window is full.
    async acquire() {
        if (this.failure !== undefined) {
            throw this.failure;
        }
        if (this.held < this.window) {
            this.held++;
        }
        else {
            await new Promise((resolve, reject) => this.waiting.push({ reject, resolve }));
        }
    }
    // Hands a freed slot to the next waiting put, or gives it up and wakes the finishes once no slot is held.
    release() {
        const next = this.waiting.shift();
        if (next !== undefined) {
            next.resolve();
            return;
        }
        this.held--;
        if (this.held === 0) {
            for (const waiter of this.draining.splice(0)) {
                waiter.resolve();
            }
        }
    }
    send(path, contentType, body, headers) {
        let stream;
        // A request refused as it is made, a header it cannot carry among them, gives its slot back at once; any later outcome gives it back as it settles.
        // The session's own headers come after the caller's, which is why a caller's header of the same name never replaces one of them.
        try {
            stream = this.session.request({
                ...headers,
                ':method': 'PUT',
                ':path': `${this.base}${path}`,
                'content-length': body.byteLength,
                'content-type': contentType,
                'user-agent': this.userAgent,
            });
        }
        catch (error) {
            this.release();
            throw error;
        }
        const excerpt = [];
        let read = 0;
        let status;
        let streamError;
        let settled = false;
        let answerWith;
        const objectAnswer = new Promise((resolve) => {
            answerWith = resolve;
        });
        // A request's outcome frees its slot whatever it is: an answer, an error, a cancel or the bound. Its object's answer is the status of a 2xx alone.
        const settle = (failure) => {
            if (settled) {
                return;
            }
            settled = true;
            this.inFlight.delete(stream);
            answerWith(failure === undefined
                ? status
                : undefined);
            if (failure === undefined) {
                this.reporter.debug(INGEST_DEBUG, 'object-accepted', () => ({
                    path,
                    sentence: `The publishing point accepted ${path}.`,
                }));
            }
            else {
                this.reporter.debug(INGEST_DEBUG, 'object-refused', () => ({
                    message: failure.message,
                    path,
                    sentence: `The publishing point did not accept ${path}: ${failure.message}`,
                }));
                this.fail(failure);
            }
            this.release();
        };
        // An answer's outcome is its status, its excerpt the start of its body.
        const answered = (answer) => answer >= 200 && answer < 300
            ? undefined
            : failureOf({ kind: 'status', status: answer }, {
                body: Buffer.concat(excerpt).subarray(0, BODY_EXCERPT_LENGTH).toString('utf8'),
            });
        this.inFlight.set(stream, answerWith);
        // The bound is on inactivity from the request until its answer is read, and a slow but moving upload never trips it.
        stream.setTimeout(this.responseTimeout, () => {
            settle(status === undefined
                ? failureOf({ kind: 'responseTimeout' })
                : answered(status));
            stream.close(http2.constants.NGHTTP2_CANCEL);
        });
        stream.on('response', (headers) => {
            status = Number(headers[':status']);
        });
        stream.on('data', (chunk) => {
            if (read >= BODY_EXCERPT_LENGTH) {
                return;
            }
            excerpt.push(chunk);
            read += chunk.length;
            if (read >= BODY_EXCERPT_LENGTH) {
                stream.close(http2.constants.NGHTTP2_CANCEL);
            }
        });
        stream.on('error', (error) => {
            streamError = error;
        });
        stream.on('close', () => {
            settle(status === undefined
                ? failureOf({
                    code: codeOf(streamError),
                    kind: 'ended',
                    rstCode: stream.rstCode,
                }, { cause: streamError })
                : answered(status));
        });
        stream.end(body);
        return { answer: objectAnswer };
    }
    // The session's own GOAWAY, close or error, which ends an idle session when it sets the failure while no slot is held: no object is in flight then, and
    // no put waits, because a put waits only on a full window.
    end(error) {
        if (this.failure === undefined && !this.finished) {
            this.endedIdle = this.held === 0;
        }
        this.fail(failureOf({
            code: codeOf(error),
            kind: 'ended',
        }, { cause: error }));
    }
    // Sets the session's one failure, answers every object in flight with none and cancels its stream, and rejects every waiting put and finish.
    fail(failure) {
        if (this.failure !== undefined) {
            return;
        }
        if (this.finished) {
            if (!this.disposed) {
                this.reporter.debug(INGEST_DEBUG, 'failed-after-finish', () => ({
                    message: failure.message,
                    sentence: `The ingest session ended after it finished: ${failure.message}`,
                }));
            }
            return;
        }
        this.failure = failure;
        this.reporter.debug(INGEST_DEBUG, 'session-failed', () => ({
            message: failure.message,
            sentence: `The ingest session failed: ${failure.message}`,
        }));
        for (const [stream, answerWith] of this.inFlight) {
            answerWith(undefined);
            stream.close(http2.constants.NGHTTP2_CANCEL);
        }
        for (const waiter of [
            ...this.waiting.splice(0),
            ...this.draining.splice(0),
        ]) {
            waiter.reject(failure);
        }
    }
}
//# sourceMappingURL=IngestSession.js.map