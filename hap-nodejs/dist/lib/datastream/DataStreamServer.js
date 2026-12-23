/* global NodeJS */
import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import createDebug from 'debug';
import { DisposableStack } from '../util/disposableStack.js';
import { errorMessage } from '../util/errors.js';
import { HAPConnectionEvent } from '../util/eventedhttp.js';
import * as hapCrypto from '../util/hapCrypto.js';
import { onAbort } from '../util/onAbort.js';
import { callDelegate, callListeners, logDelegateFailure } from '../util/promise-utils.js';
import { DataStreamParser, DataStreamReader, DataStreamWriter, Int64 } from './DataStreamParser.js';
const debug = createDebug('HAP-NodeJS:DataStream:Server');
// A destroyed server answers every prepare it still holds, and every later one, with this message.
const SERVER_DESTROYED_MESSAGE = 'The data stream server was destroyed.';
// A prepare still waiting for the TCP server's port is answered with the message of the drop that ended its session.
const SESSION_TIMED_OUT_MESSAGE = 'The data stream session timed out before its controller connected.';
const SESSION_CONNECTION_CLOSED_MESSAGE = 'The HAP connection of the data stream session closed before its controller connected.';
// The sentence a response handler's failure is logged under, at its response, its request's timeout and its socket's close alike.
const RESPONSE_HANDLER_FAILURE = 'A response handler of a data stream request failed';
/**
 * Tells whether a decoded value is a dictionary, which is the shape of the header and of the body of a message.
 */
function isHDSMessage(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value);
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export var Protocols;
(function (Protocols) {
    Protocols["CONTROL"] = "control";
    Protocols["TARGET_CONTROL"] = "targetControl";
    Protocols["DATA_SEND"] = "dataSend";
})(Protocols || (Protocols = {}));
/**
 * @group HomeKit Data Streams (HDS)
 */
export var Topics;
(function (Topics) {
    // control
    Topics["HELLO"] = "hello";
    // targetControl
    Topics["WHOAMI"] = "whoami";
    // dataSend
    Topics["OPEN"] = "open";
    Topics["DATA"] = "data";
    Topics["ACK"] = "ack";
    Topics["CLOSE"] = "close";
})(Topics || (Topics = {}));
/**
 * @group HomeKit Data Streams (HDS)
 */
export var HDSStatus;
(function (HDSStatus) {
    // noinspection JSUnusedGlobalSymbols
    HDSStatus[HDSStatus["SUCCESS"] = 0] = "SUCCESS";
    HDSStatus[HDSStatus["OUT_OF_MEMORY"] = 1] = "OUT_OF_MEMORY";
    HDSStatus[HDSStatus["TIMEOUT"] = 2] = "TIMEOUT";
    HDSStatus[HDSStatus["HEADER_ERROR"] = 3] = "HEADER_ERROR";
    HDSStatus[HDSStatus["PAYLOAD_ERROR"] = 4] = "PAYLOAD_ERROR";
    HDSStatus[HDSStatus["MISSING_PROTOCOL"] = 5] = "MISSING_PROTOCOL";
    HDSStatus[HDSStatus["PROTOCOL_SPECIFIC_ERROR"] = 6] = "PROTOCOL_SPECIFIC_ERROR";
})(HDSStatus || (HDSStatus = {}));
/**
 * @group HomeKit Data Streams (HDS)
 */
export var HDSProtocolSpecificErrorReason;
(function (HDSProtocolSpecificErrorReason) {
    // noinspection JSUnusedGlobalSymbols
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["NORMAL"] = 0] = "NORMAL";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["NOT_ALLOWED"] = 1] = "NOT_ALLOWED";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["BUSY"] = 2] = "BUSY";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["CANCELLED"] = 3] = "CANCELLED";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["UNSUPPORTED"] = 4] = "UNSUPPORTED";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["UNEXPECTED_FAILURE"] = 5] = "UNEXPECTED_FAILURE";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["TIMEOUT"] = 6] = "TIMEOUT";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["BAD_DATA"] = 7] = "BAD_DATA";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["PROTOCOL_ERROR"] = 8] = "PROTOCOL_ERROR";
    HDSProtocolSpecificErrorReason[HDSProtocolSpecificErrorReason["INVALID_CONFIGURATION"] = 9] = "INVALID_CONFIGURATION";
})(HDSProtocolSpecificErrorReason || (HDSProtocolSpecificErrorReason = {}));
/**
 * An error indicating a protocol level HDS error.
 * E.g. it may be used to encode a {@link HDSStatus.PROTOCOL_SPECIFIC_ERROR} in the {@link Protocols.DATA_SEND} protocol.
 * @group HomeKit Data Streams (HDS)
 */
export class HDSProtocolError extends Error {
    reason;
    /**
     * Initializes a new `HDSProtocolError`
     * @param reason - The {@link HDSProtocolSpecificErrorReason}.
     * Values MUST NOT be {@link HDSProtocolSpecificErrorReason.NORMAL}.
     */
    constructor(reason) {
        super(`HDSProtocolError: ${reason}`);
        assert(reason !== HDSProtocolSpecificErrorReason.NORMAL, 'Cannot initialize a HDSProtocolError with NORMAL!');
        this.reason = reason;
    }
}
var ServerState;
(function (ServerState) {
    ServerState[ServerState["UNINITIALIZED"] = 0] = "UNINITIALIZED";
    ServerState[ServerState["BINDING"] = 1] = "BINDING";
    ServerState[ServerState["LISTENING"] = 2] = "LISTENING";
    ServerState[ServerState["CLOSING"] = 3] = "CLOSING";
    // The server was destroyed and never starts again. It comes last: a check for a state below CLOSING never matches a destroyed server.
    ServerState[ServerState["DESTROYED"] = 4] = "DESTROYED";
})(ServerState || (ServerState = {}));
var ConnectionState;
(function (ConnectionState) {
    ConnectionState[ConnectionState["UNIDENTIFIED"] = 0] = "UNIDENTIFIED";
    ConnectionState[ConnectionState["EXPECTING_HELLO"] = 1] = "EXPECTING_HELLO";
    ConnectionState[ConnectionState["READY"] = 2] = "READY";
    ConnectionState[ConnectionState["CLOSING"] = 3] = "CLOSING";
    ConnectionState[ConnectionState["CLOSED"] = 4] = "CLOSED";
})(ConnectionState || (ConnectionState = {}));
/**
 * @group HomeKit Data Streams (HDS)
 */
export var MessageType;
(function (MessageType) {
    MessageType[MessageType["EVENT"] = 1] = "EVENT";
    MessageType[MessageType["REQUEST"] = 2] = "REQUEST";
    MessageType[MessageType["RESPONSE"] = 3] = "RESPONSE";
})(MessageType || (MessageType = {}));
/**
 * Tells a dropped request from a message a handler can read.
 */
function isDroppedRequest(message) {
    return 'dropped' in message;
}
/**
 * Reads the fields of the header of a message.
 *
 * @returns undefined for a header which is neither an event, a request nor a response, or which has a field of the wrong type.
 */
function parseHeader(header) {
    const protocol = header.protocol;
    const id = header.id;
    const status = header.status;
    if (typeof protocol !== 'string') {
        return undefined;
    }
    if (header.event !== undefined) {
        return typeof header.event === 'string'
            ? {
                type: MessageType.EVENT,
                protocol,
                topic: header.event,
                id: undefined,
                status: undefined,
            }
            : undefined;
    }
    else if (header.request !== undefined) {
        return typeof header.request === 'string' && typeof id === 'number'
            ? {
                type: MessageType.REQUEST,
                protocol,
                topic: header.request,
                id,
                status: undefined,
            }
            : undefined;
    }
    else if (header.response !== undefined) {
        // a response without a status is passed on like before
        return typeof header.response === 'string' && typeof id === 'number' && (status === undefined || typeof status === 'number')
            ? {
                type: MessageType.RESPONSE,
                protocol,
                topic: header.response,
                id,
                status,
            }
            : undefined;
    }
    return undefined;
}
/**
 * The key of the global handlers of one kind, protocol and topic on the server's internal emitter. A JSON array, which distinct triples never share: a
 * key joined with a separator would let a protocol or a topic that holds the separator meet another pair's handlers.
 */
function globalHandlerKey(kind, protocol, topic) {
    return JSON.stringify([kind, protocol, topic]);
}
// The sentence the failure of a handler of a controller's event or request is logged under, a global handler's and a connection's own alike.
function handlerFailure(kind, message) {
    return `A handler of the data stream's ${message.protocol} ${message.topic} ${kind} failed`;
}
// The sentence the failure of a listener of one of a connection's own events is logged under.
function connectionListenerFailure(event) {
    return `A listener of the data stream connection's ${event} event failed`;
}
// The report of a handler's failure for one message, a synchronous throw and a returned promise's rejection alike: logged as every delegate failure is,
// and handed to the message's connection, which answers a request no response has answered with a failure and an event with nothing.
function handlerFailureReport(connection, message) {
    return (failure, error) => {
        logDelegateFailure(failure, error);
        connection.respondToFailedRequest(message);
    };
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export var DataStreamServerEvent;
(function (DataStreamServerEvent) {
    /**
     * This event is emitted when a new client socket is received. At this point we have no idea to what
     * hap session this connection will be matched.
     */
    DataStreamServerEvent["CONNECTION_OPENED"] = "connection-opened";
    /**
     * This event is emitted when the socket of a connection gets closed.
     */
    DataStreamServerEvent["CONNECTION_CLOSED"] = "connection-closed";
})(DataStreamServerEvent || (DataStreamServerEvent = {}));
/**
 * DataStreamServer which listens for incoming tcp connections and handles identification of new connections
 * @group HomeKit Data Streams (HDS)
 */
export class DataStreamServer extends EventEmitter {
    static version = '1.0';
    state = ServerState.UNINITIALIZED;
    static accessoryToControllerInfo = Buffer.from('HDS-Read-Encryption-Key');
    static controllerToAccessoryInfo = Buffer.from('HDS-Write-Encryption-Key');
    tcpServer;
    tcpPort;
    /**
     * The prepared sessions which wait for a TCP server to start listening: the one that binds, or the one that starts once the closing one closed.
     */
    pendingBinds = [];
    preparedSessions = [];
    // What each prepared session releases at its drop: its HAP connection's close listener with the listener allowance made for it. The stacks are held here
    // rather than on the session, which is an exported shape a plugin's callback receives.
    preparedSessionStacks = new Map();
    connections = [];
    internalEventEmitter = new EventEmitter(); // used for message event and message request handlers
    constructor() {
        super();
    }
    /**
     * Registers a new event handler to handle incoming event messages.
     * The handler is only called for a connection if for the given protocol no ProtocolHandler
     * was registered on the connection level.
     *
     * @param protocol - name of the protocol to register the handler for
     * @param event - name of the event (also referred to as topic. See {@link Topics} for some known ones)
     * @param handler - function to be called for every occurring event
     */
    onEventMessage(protocol, event, handler) {
        this.internalEventEmitter.on(globalHandlerKey('event', protocol, event), handler);
        return this;
    }
    /**
     * Removes a registered event handler.
     *
     * @param protocol - name of the protocol to unregister the handler for
     * @param event - name of the event (also referred to as topic. See {@link Topics} for some known ones)
     * @param handler - registered event handler
     */
    removeEventHandler(protocol, event, handler) {
        this.internalEventEmitter.removeListener(globalHandlerKey('event', protocol, event), handler);
        return this;
    }
    /**
     * Registers a new request handler to handle incoming request messages.
     * The handler is only called for a connection if for the given protocol no ProtocolHandler
     * was registered on the connection level.
     *
     * @param protocol - name of the protocol to register the handler for
     * @param request - name of the request (also referred to as topic. See {@link Topics} for some known ones)
     * @param handler - function to be called for every occurring request
     */
    onRequestMessage(protocol, request, handler) {
        this.internalEventEmitter.on(globalHandlerKey('request', protocol, request), handler);
        return this;
    }
    /**
     * Removes a registered request handler.
     *
     * @param protocol - name of the protocol to unregister the handler for
     * @param request - name of the request (also referred to as topic. See {@link Topics} for some known ones)
     * @param handler - registered request handler
     */
    removeRequestHandler(protocol, request, handler) {
        this.internalEventEmitter.removeListener(globalHandlerKey('request', protocol, request), handler);
        return this;
    }
    prepareSession(connection, controllerKeySalt, callback) {
        debug('Preparing for incoming HDS connection from %s', connection.sessionID);
        const accessoryKeySalt = crypto.randomBytes(32);
        const salt = Buffer.concat([controllerKeySalt, accessoryKeySalt]);
        const accessoryToControllerEncryptionKey = hapCrypto.HKDF('sha512', salt, connection.encryption.sharedSecret, DataStreamServer.accessoryToControllerInfo, 32);
        const controllerToAccessoryEncryptionKey = hapCrypto.HKDF('sha512', salt, connection.encryption.sharedSecret, DataStreamServer.controllerToAccessoryInfo, 32);
        const preparedSession = {
            connection,
            accessoryToControllerEncryptionKey,
            controllerToAccessoryEncryptionKey,
            accessoryKeySalt,
            connectTimeout: setTimeout(() => this.timeoutPreparedSession(preparedSession), 10000).unref(),
        };
        this.preparedSessions.push(preparedSession);
        // The HAP connection's close drops the session, which is how an unpublish, closing every HAP connection, drops every prepared session. Its listener and
        // the allowance made for it are released from the session's stack at the drop.
        const stack = new DisposableStack();
        const hapConnectionClosed = () => {
            debug('The HAP connection of a prepared HDS session closed before its controller connected (%s)', connection.sessionID);
            this.dropPreparedSession(preparedSession, new Error(SESSION_CONNECTION_CLOSED_MESSAGE));
            this.checkCloseable();
        };
        connection.setMaxListeners(connection.getMaxListeners() + 1);
        connection.on(HAPConnectionEvent.CLOSED, hapConnectionClosed);
        stack.defer(() => {
            connection.removeListener(HAPConnectionEvent.CLOSED, hapConnectionClosed);
            connection.setMaxListeners(connection.getMaxListeners() - 1);
        });
        this.preparedSessionStacks.set(preparedSession, stack);
        this.checkTCPServerEstablished(preparedSession, (error) => {
            if (error) {
                callback(error);
            }
            else {
                callback(undefined, preparedSession);
            }
        });
    }
    timeoutPreparedSession(preparedSession) {
        debug('Prepared HDS session timed out since no connection was opened for 10 seconds (%s)', preparedSession.connection.sessionID);
        this.dropPreparedSession(preparedSession, new Error(SESSION_TIMED_OUT_MESSAGE));
        this.checkCloseable();
    }
    /* Forgets a prepared session, stops its connect timer and releases its HAP connection's close listener: it neither identifies a later connection nor
     * times out into checkCloseable. Every end of a session takes this one path. A session that ends before its controller connected hands the error its
     * prepare is answered with, which reaches the prepare only while it still waits for a TCP server's port...one the listening server already answered is
     * answered nothing more. An identified session hands none, since a controller connects only to a listening server, whose `listening` answered every
     * waiting prepare, and so does a prepare a destroyed server refuses before it waits.
     */
    dropPreparedSession(preparedSession, error) {
        clearTimeout(preparedSession.connectTimeout);
        preparedSession.connectTimeout = undefined;
        // A session the server did not prepare itself holds no stack, and its drop releases nothing.
        this.preparedSessionStacks.get(preparedSession)?.dispose();
        this.preparedSessionStacks.delete(preparedSession);
        const index = this.preparedSessions.indexOf(preparedSession);
        if (index >= 0) {
            this.preparedSessions.splice(index, 1);
            if (this.preparedSessions.length === 0) {
                this.closeUnidentifiedConnections();
            }
        }
        const waiting = this.pendingBinds.findIndex(pendingBind => pendingBind.preparedSession === preparedSession);
        if (error && waiting >= 0) {
            const [{ callback }] = this.pendingBinds.splice(waiting, 1);
            callback(error);
        }
    }
    checkTCPServerEstablished(preparedSession, callback) {
        switch (this.state) {
            case ServerState.UNINITIALIZED:
                this.pendingBinds.push({ preparedSession, callback });
                this.startTCPServer();
                break;
            case ServerState.BINDING:
                debug('TCP server already running. Waiting for it to bind.');
                this.pendingBinds.push({ preparedSession, callback });
                break;
            case ServerState.LISTENING:
                debug('Instructing client to connect to already running TCP server');
                preparedSession.port = this.tcpPort;
                callback();
                break;
            case ServerState.CLOSING:
                // The prepare waits on the list a binding server answers: the closing server's close restarts a server for it, and a drop of its session in the
                // meantime takes it off the list, which leaves no server to start.
                debug('TCP socket is currently closing. Waiting for it to close and starting a new one then.');
                this.pendingBinds.push({ preparedSession, callback });
                break;
            case ServerState.DESTROYED:
                debug('Refusing to prepare a data stream session on a destroyed server (%s)', preparedSession.connection.sessionID);
                this.dropPreparedSession(preparedSession);
                callback(new Error(SERVER_DESTROYED_MESSAGE));
                break;
        }
    }
    // Starts a TCP server for the prepares waiting on the list.
    startTCPServer() {
        debug('Starting up TCP server.');
        this.tcpServer = net.createServer();
        this.tcpServer.once('listening', this.listening.bind(this));
        this.tcpServer.on('connection', this.onConnection.bind(this));
        this.tcpServer.on('close', this.closed.bind(this));
        this.tcpServer.on('error', this.onServerError.bind(this, this.tcpServer));
        this.tcpServer.listen();
        this.state = ServerState.BINDING;
    }
    listening() {
        this.state = ServerState.LISTENING;
        const address = this.tcpServer.address();
        if (address && typeof address !== 'string') { // address is only typeof string when listening to a pipe or unix socket
            this.tcpPort = address.port;
            debug('TCP server is now listening for new data stream connections on port %s', address.port);
            for (const { preparedSession, callback } of this.pendingBinds.splice(0)) {
                preparedSession.port = address.port;
                callback();
            }
        }
    }
    /**
     * Without a listener, an `error` event of the TCP server (it can't listen, or it can't accept a connection,
     * e.g. because the process ran out of file descriptors) is an uncaught exception.
     */
    onServerError(server, error) {
        console.warn(`The HomeKit Data Stream server reported an error: ${error.message}`);
        if (this.state !== ServerState.BINDING || server !== this.tcpServer) {
            return;
        }
        // The server never started to listen, so neither `listening` nor `close` will follow.
        // Answer everybody who waits for it and start with a new server on the next attempt.
        server.removeAllListeners();
        server.on('error', () => undefined);
        server.close();
        this.tcpServer = undefined;
        this.tcpPort = undefined;
        this.state = ServerState.UNINITIALIZED;
        this.failPendingBinds(error);
    }
    /**
     * Answers everybody who waits for the TCP server to start listening with the given error, each of them once.
     */
    failPendingBinds(error) {
        for (const { preparedSession } of [...this.pendingBinds]) {
            this.dropPreparedSession(preparedSession, error);
        }
    }
    onConnection(socket) {
        debug('[%s] New DataStream connection was established', socket.remoteAddress);
        // eslint-disable-next-line ts/no-use-before-define
        const connection = new DataStreamConnection(socket);
        connection.on(DataStreamConnectionEvent.IDENTIFICATION, this.handleSessionIdentification.bind(this, connection));
        connection.on(DataStreamConnectionEvent.HANDLE_MESSAGE_GLOBALLY, this.handleMessageGlobally.bind(this, connection));
        connection.on(DataStreamConnectionEvent.CLOSED, this.connectionClosed.bind(this, connection));
        this.connections.push(connection);
        // The connection is listed before any listener runs, and a listener's failure stops nothing.
        this.emitGuarded(DataStreamServerEvent.CONNECTION_OPENED, connection);
        // A controller learns the port and the accessory's key salt only from a Setup Data Stream Transport write's answer, which prepares a session first.
        // A connection that arrives while no session is prepared can never be identified, and it is closed at once rather than at its hello timer.
        if (this.preparedSessions.length === 0) {
            connection.close();
        }
    }
    // Closes every connection still unidentified once no session is left to identify it, which handleSessionIdentification matches against alone.
    closeUnidentifiedConnections() {
        for (const connection of [...this.connections]) {
            if (connection.isUnidentified()) {
                connection.close();
            }
        }
    }
    handleSessionIdentification(connection, firstFrame, callback) {
        let identifiedSession;
        for (let i = 0; i < this.preparedSessions.length; i++) {
            const preparedSession = this.preparedSessions[i];
            // if we successfully decrypt the first frame with this key we know to which session this connection belongs
            if (connection.decryptHDSFrame(firstFrame, preparedSession.controllerToAccessoryEncryptionKey)) {
                identifiedSession = preparedSession;
                break;
            }
        }
        callback(identifiedSession);
        if (identifiedSession) {
            debug('[%s] Connection was successfully identified (linked with sessionId: %s)', connection.remoteAddress, identifiedSession.connection.sessionID);
            this.dropPreparedSession(identifiedSession);
            // we have currently no experience with data stream connections, maybe it would be good to index active connections
            // by their hap sessionId in order to clear out old but still open connections when the controller opens a new one
            // on the other hand the keepAlive should handle that also :thinking:
        }
        else { // we looped through all sessions and didn't find anything
            debug('[%s] Could not identify connection. Terminating.', connection.remoteAddress);
            connection.close(); // disconnecting since first message was not a valid hello
        }
    }
    handleMessageGlobally(connection, message) {
        assert.notStrictEqual(message.type, MessageType.RESPONSE); // responses can't physically get here
        const kind = message.type === MessageType.REQUEST
            ? 'request'
            : 'event';
        const key = globalHandlerKey(kind, message.protocol, message.topic);
        if (this.internalEventEmitter.listenerCount(key) === 0) {
            debug('[%s] WARNING no handler was found for message: %o', connection.remoteAddress, message);
            connection.respondToUnhandledRequest(message);
            return;
        }
        // A handler's throw stops no later handler of its topic. Each failure, a throw or the rejection of a promise a handler returns, goes to the connection,
        // which answers a request no handler has answered with a failure, after the request's synchronous dispatch for a throw and as it comes for a rejection.
        const args = kind === 'request'
            ? [connection, message.id, message.message]
            : [connection, message.message];
        callListeners(this.internalEventEmitter, key, args, handlerFailure(kind, message), handlerFailureReport(connection, message));
    }
    connectionClosed(connection) {
        debug('[%s] DataStream connection closed', connection.remoteAddress);
        const index = this.connections.indexOf(connection);
        if (index >= 0) {
            this.connections.splice(index, 1);
        }
        // Whatever a listener does, the server still checks whether it can close and releases its own listeners once destroyed.
        this.emitGuarded(DataStreamServerEvent.CONNECTION_CLOSED, connection);
        this.checkCloseable();
        this.releaseListenersOnceDestroyed();
    }
    // Calls each listener of one of the server's events through the delegate guard, which reports a listener's throw or rejection and stops nothing.
    emitGuarded(event, connection) {
        callListeners(this, event, [connection], `A listener of the data stream server's ${event} event failed`);
    }
    // A destroyed server drops its own listeners once it holds no connection: at the destroy itself when it holds none, and otherwise after its last
    // connection's CONNECTION_CLOSED, which is why a listener registered before the destroy still hears the close of every connection the destroy ends.
    releaseListenersOnceDestroyed() {
        if (this.state === ServerState.DESTROYED && this.connections.length === 0) {
            this.removeAllListeners();
        }
    }
    checkCloseable() {
        // without a TCP server (it never started, or failed to listen) there is nothing to close
        if (this.tcpServer && this.connections.length === 0 && this.preparedSessions.length === 0 && this.state < ServerState.CLOSING) {
            debug('Last connection disconnected. Closing the server now.');
            this.state = ServerState.CLOSING;
            this.tcpServer.close();
        }
    }
    /**
     * This method will fully stop the DataStreamServer.
     * A destroyed server stays destroyed: it never starts a TCP server again, and every later `prepareSession` is answered with an error.
     */
    destroy() {
        if (this.tcpServer && this.state < ServerState.CLOSING) {
            // Only a running TCP server is closed, and the closing state holds while its connections close.
            this.state = ServerState.CLOSING;
            this.tcpServer.close();
            for (const connection of this.connections) {
                connection.close();
            }
        }
        // The server reads destroyed before it answers any prepare: a prepare made from inside an answer is refused at once, where a closing server would
        // leave it on a list no server answers once the destroy is done. A prepare still waiting for the TCP server's port is answered here whatever state the
        // destroy finds, since a destroyed server never listens again.
        this.state = ServerState.DESTROYED;
        this.failPendingBinds(new Error(SERVER_DESTROYED_MESSAGE));
        for (const preparedSession of [...this.preparedSessions]) {
            this.dropPreparedSession(preparedSession);
        }
        this.internalEventEmitter.removeAllListeners();
        this.releaseListenersOnceDestroyed();
    }
    closed() {
        this.tcpServer = undefined;
        this.tcpPort = undefined;
        if (this.state === ServerState.DESTROYED) {
            return;
        }
        this.state = ServerState.UNINITIALIZED;
        // A prepare made while the server closed waits on the list, and a new server starts for it once the restart below comes due. Until then a drop of its
        // session leaves the list empty, and a prepare made meanwhile starts a server at once, which answers every waiting prepare, so the restart starts one
        // only where the list still holds a prepare and no server was started since. Nothing clears it: a destroy in the meantime leaves it a destroyed server
        // and an empty list.
        if (this.pendingBinds.length > 0) {
            setTimeout(() => {
                if (this.state === ServerState.UNINITIALIZED && this.pendingBinds.length > 0) {
                    this.startTCPServer();
                }
            }, 10);
        }
    }
}
/**
 * @group HomeKit Data Streams (HDS)
 */
export var DataStreamConnectionEvent;
(function (DataStreamConnectionEvent) {
    /**
     * This event is emitted when the first HDSFrame is received from a new connection.
     * The connection expects the handler to identify the connection by trying to match the decryption keys.
     * If identification was successful the PreparedDataStreamSession should be supplied to the callback,
     * otherwise undefined should be supplied.
     */
    DataStreamConnectionEvent["IDENTIFICATION"] = "identification";
    /**
     * This event is emitted when no handler could be found for the given protocol of an event or request message.
     */
    DataStreamConnectionEvent["HANDLE_MESSAGE_GLOBALLY"] = "handle-message-globally";
    /**
     * This event is emitted when the socket of the connection was closed.
     */
    DataStreamConnectionEvent["CLOSED"] = "closed";
})(DataStreamConnectionEvent || (DataStreamConnectionEvent = {}));
/**
 * @group HomeKit Data Streams (HDS)
 */
export var HDSConnectionErrorType;
(function (HDSConnectionErrorType) {
    HDSConnectionErrorType[HDSConnectionErrorType["ILLEGAL_STATE"] = 1] = "ILLEGAL_STATE";
    HDSConnectionErrorType[HDSConnectionErrorType["CLOSED_SOCKET"] = 2] = "CLOSED_SOCKET";
    HDSConnectionErrorType[HDSConnectionErrorType["MAX_PAYLOAD_LENGTH"] = 3] = "MAX_PAYLOAD_LENGTH";
})(HDSConnectionErrorType || (HDSConnectionErrorType = {}));
/**
 * @group HomeKit Data Streams (HDS)
 */
export class HDSConnectionError extends Error {
    type;
    constructor(message, type) {
        super(message);
        this.type = type;
    }
}
/**
 * DataStream connection which holds any necessary state information, encryption and decryption keys, manages
 * protocol handlers and also handles sending and receiving of data stream frames.
 *
 * @group HomeKit Data Streams (HDS)
 */
export class DataStreamConnection extends EventEmitter {
    static MAX_PAYLOAD_LENGTH = 0b11111111111111111111;
    // time we give the remote to close its side of the socket after we called `end()`, before we destroy the socket
    static SOCKET_END_TIMEOUT = 5000;
    socket;
    connection; // reference to the hap connection. is present when state > UNIDENTIFIED
    remoteAddress;
    /*
          Since our DataStream server does only listen on one port and this port is supplied to every client
          which wants to connect, we do not really know which client is who when we receive a tcp connection.
          Thus, we find the correct PreparedDataStreamSession object by testing the encryption keys of all available
          prepared sessions. Then we can reference this hds connection with the correct hap connection and mark it as identified.
       */
    state = ConnectionState.UNIDENTIFIED;
    accessoryToControllerEncryptionKey;
    controllerToAccessoryEncryptionKey;
    accessoryToControllerNonce;
    accessoryToControllerNonceBuffer;
    controllerToAccessoryNonce;
    controllerToAccessoryNonceBuffer;
    // The received bytes of an HDS frame which is not complete yet, at the start of incompleteFrame. It grows by doubling: joining
    // every chunk with what is there already would copy a large frame which arrives in small chunks over and over again, and a
    // list of the chunks costs an object for every chunk, which a sender of tiny chunks turns into hundreds of bytes per byte.
    // This way every byte is copied a few times at most, and it never holds more than twice what arrived
    incompleteFrame = Buffer.alloc(0);
    incompleteFrameLength = 0;
    incompleteFrameNeeded = 0; // the total length the bytes need before there is something new to decode
    // What the connection releases once its socket closes: the hello timer, the HAP connection's close listener with the listener allowance made for it, and
    // the socket's end timer. Each release is deferred as its resource is taken.
    stack = new DisposableStack();
    // The protocol handlers by their protocol's name. A map holds a protocol of any name as an entry of its own, where a plain record would find what every
    // object inherits under a name like "toString" and would set its own prototype under "__proto__".
    protocolHandlers = new Map();
    responseHandlers = {}; // used to store responseHandlers indexed by their respective requestId
    responseTimers = {}; // used to store response timeouts indexed by their respective requestId
    // The ids of the controller's requests no response has answered yet, each marked as its dispatch begins and kept until a response answers it; a closed
    // connection answers nothing, and its marks stay. A handler that fails, by a throw or by its promise's rejection, leaves its request answered with a failure
    // only while its id stands here, so a handler that answered and then failed is answered once. A request whose handlers return without answering keeps its
    // mark while the connection lives.
    unansweredRequests = new Set();
    // The request whose synchronous dispatch is running, and whether a handler failed during it: that failure is answered once the dispatch returns, which
    // lets a later handler of the same request answer it first.
    dispatching;
    helloTimer;
    constructor(socket) {
        super();
        this.socket = socket;
        this.remoteAddress = socket.remoteAddress;
        this.socket.setNoDelay(true); // disable Nagle algorithm
        this.socket.setKeepAlive(true);
        this.accessoryToControllerNonce = 0;
        this.accessoryToControllerNonceBuffer = Buffer.alloc(8);
        this.controllerToAccessoryNonce = 0;
        this.controllerToAccessoryNonceBuffer = Buffer.alloc(8);
        this.addProtocolHandler(Protocols.CONTROL, {
            requestHandler: {
                [Topics.HELLO]: this.handleHello.bind(this),
            },
        });
        this.helloTimer = setTimeout(() => {
            debug('[%s] Hello message did not arrive in time. Killing the connection', this.remoteAddress);
            this.close();
        }, 10000);
        this.stack.defer(() => clearTimeout(this.helloTimer));
        this.socket.on('data', this.onSocketData.bind(this));
        this.socket.on('error', this.onSocketError.bind(this));
        this.socket.on('close', this.onSocketClose.bind(this));
        // this is to mitigate the event emitter "memory leak warning".
        // e.g. with HSV there might be multiple cameras subscribing to the CLOSE event. one subscription for
        // every active recording stream on a camera. The default limit of 10 might be easily reached.
        // Setting a high limit isn't the perfect solution, but it will avoid false positives and ensures that
        // a warning is still printed if running long enough.
        this.setMaxListeners(100);
    }
    handleHello(id, message) {
        // that hello is indeed the _first_ message received is verified in onSocketData(...)
        debug('[%s] Received hello message from client: %o', this.remoteAddress, message);
        clearTimeout(this.helloTimer);
        this.helloTimer = undefined;
        this.state = ConnectionState.READY;
        this.sendResponse(Protocols.CONTROL, Topics.HELLO, id);
    }
    /**
     * Registers a new protocol handler to handle incoming messages.
     * The same protocol cannot be registered multiple times.
     *
     * @param protocol - name of the protocol to register the handler for
     * @param protocolHandler - object to be registered as protocol handler
     */
    addProtocolHandler(protocol, protocolHandler) {
        if (this.protocolHandlers.has(protocol)) {
            return false;
        }
        this.protocolHandlers.set(protocol, protocolHandler);
        return true;
    }
    /**
     * Removes a protocol handler if it is registered.
     *
     * @param protocol - name of the protocol to unregister the handler for
     * @param protocolHandler - object which will be unregistered
     */
    removeProtocolHandler(protocol, protocolHandler) {
        if (this.protocolHandlers.get(protocol) === protocolHandler) {
            this.protocolHandlers.delete(protocol);
        }
    }
    /**
     * Sends a new event message to the connected client.
     *
     * Answers whether the socket took the frame with room to spare. A full socket still queues the frame and answers `false`, and a sender with much to
     * send waits for {@link drained} before its next frame. A connection that is not ready writes nothing and answers `true`, since there is nothing to
     * wait for.
     *
     * @param protocol - name of the protocol
     * @param event - name of the event (also referred to as topic. See {@link Topics} for some known ones)
     * @param message - message dictionary which gets sent along the event
     * @returns `false` where the socket's buffer is full, and `true` otherwise
     */
    sendEvent(protocol, event, message = {}) {
        const header = {};
        header.protocol = protocol;
        header.event = event;
        if (this.state !== ConnectionState.READY) {
            return true;
        }
        return this.sendHDSFrame(header, message);
    }
    /**
     * Waits for the socket to take more after a send that answered `false`. The wait settles at the socket's drain, at its close or at the signal's abort,
     * whichever comes first, and at once where the signal is aborted already or the socket has closed, and it never rejects. A full socket emits no drain
     * once it is ending, which is why its close settles the wait: the end timer of {@link close} destroys a socket whose remote never closes it.
     *
     * @param signal - the sender's signal, whose abort ends the wait
     * @returns a promise that settles once the wait ends, leaving no listener on the socket or the signal
     */
    async drained(signal) {
        if (signal.aborted || (this.state === ConnectionState.CLOSED)) {
            return;
        }
        return new Promise((resolve) => {
            let registration;
            // Safe to run more than once: a close the socket is already emitting can still reach its listener here once an earlier listener of that close
            // aborted the signal and took it off.
            const end = () => {
                this.socket.off('drain', end);
                this.socket.off('close', end);
                registration?.[Symbol.dispose]();
                resolve();
            };
            this.socket.once('drain', end);
            this.socket.once('close', end);
            registration = onAbort(signal, end);
        });
    }
    /**
     * Sends a new request message to the connected client.
     *
     * Throws an {@link HDSConnectionError} when the connection is closing or closed, is not identified yet, or the message is
     * too large, and the encoder's plain error for a message holding `undefined` inside a list. The callback is not called for
     * such a request.
     *
     * @param protocol - name of the protocol
     * @param request - name of the request (also referred to as topic. See {@link Topics} for some known ones)
     * @param message - message dictionary which gets sent along the request
     * @param callback - handler which gets supplied with the status and the message dictionary of the response, or with an
     * error when the response did not arrive within 10 seconds or the connection closed before it arrived
     */
    sendRequest(protocol, request, message = {}, callback) {
        if (this.state >= ConnectionState.CLOSING) {
            // before anything is registered: the caller gets this error, and must not get a timeout for the same request later
            throw new HDSConnectionError('Cannot send message on closing/closed socket!', HDSConnectionErrorType.CLOSED_SOCKET);
        }
        let requestId;
        do { // generate unused requestId
            // 32 bits are plenty for the requests waiting at one time (the writer could encode up to 64 bits)
            requestId = Math.floor(Math.random() * 4294967295);
        } while (this.responseHandlers[requestId] !== undefined);
        this.responseHandlers[requestId] = callback;
        this.responseTimers[requestId] = setTimeout(() => {
            // we did not receive a response => close socket
            this.close();
            const handler = this.responseHandlers[requestId];
            delete this.responseHandlers[requestId];
            delete this.responseTimers[requestId];
            // handlers should be able to clean up their stuff. Thrown inside a timer, an error would end the process
            callDelegate(() => handler(new Error('timeout'), undefined, {}), RESPONSE_HANDLER_FAILURE);
        }, 10000); // 10s timer
        const header = {};
        header.protocol = protocol;
        header.request = request;
        header.id = new Int64(requestId);
        try {
            this.sendHDSFrame(header, message);
        }
        catch (error) {
            // the request never left (e.g. it is too large): the caller gets the error, so the handler is not needed
            clearTimeout(this.responseTimers[requestId]);
            delete this.responseHandlers[requestId];
            delete this.responseTimers[requestId];
            throw error;
        }
    }
    /**
     * Send a new response message to a received request message to the client.
     *
     * @param protocol - name of the protocol
     * @param response - name of the response (also referred to as topic. See {@link Topics} for some known ones)
     * @param id - id from the request, to associate the response to the request
     * @param status - status indication if the request was successful. A status of zero indicates success.
     * @param message - message dictionary which gets sent along the response
     */
    sendResponse(protocol, response, id, status = HDSStatus.SUCCESS, message = {}) {
        const header = {};
        header.protocol = protocol;
        header.response = response;
        header.id = new Int64(id);
        header.status = new Int64(status);
        this.sendHDSFrame(header, message);
        // The request is answered once its response is written: a response that could not be written leaves a handler's later throw to answer it.
        this.unansweredRequests.delete(id);
    }
    onSocketData(data) {
        if (this.state >= ConnectionState.CLOSING) {
            return;
        }
        let frameIndex = 0;
        const frames = this.decodeHDSFrames(data);
        if (frames.length === 0) { // not enough data
            return;
        }
        if (this.state === ConnectionState.UNIDENTIFIED) {
            // at the beginning we are only interested in trying to decrypt the first frame in order to test decryption keys
            const firstFrame = frames[frameIndex++];
            this.emitGuarded(DataStreamConnectionEvent.IDENTIFICATION, firstFrame, (identifiedSession) => {
                if (identifiedSession) {
                    // hooray, we found our connection
                    this.connection = identifiedSession.connection;
                    this.accessoryToControllerEncryptionKey = identifiedSession.accessoryToControllerEncryptionKey;
                    this.controllerToAccessoryEncryptionKey = identifiedSession.controllerToAccessoryEncryptionKey;
                    this.state = ConnectionState.EXPECTING_HELLO;
                    // The HAP connection's close closes this connection too. Its listener and the allowance made for it are released from the stack once the
                    // socket closes.
                    const hapConnection = identifiedSession.connection;
                    const hapConnectionClosed = () => this.onHAPSessionClosed();
                    hapConnection.setMaxListeners(hapConnection.getMaxListeners() + 1);
                    hapConnection.on(HAPConnectionEvent.CLOSED, hapConnectionClosed);
                    this.stack.defer(() => {
                        hapConnection.removeListener(HAPConnectionEvent.CLOSED, hapConnectionClosed);
                        hapConnection.setMaxListeners(hapConnection.getMaxListeners() - 1);
                    });
                    debug('[%s] Registering CLOSED handler to HAP connection. Connection currently has %d close handlers!', this.remoteAddress, this.connection.listenerCount(HAPConnectionEvent.CLOSED));
                }
            });
            // the cast is needed as typescript doesn't know that the callback above changes the state
            if (this.state !== ConnectionState.EXPECTING_HELLO) {
                // did not find a prepared connection, server already closed this connection (state is CLOSING); nothing to do here
                return;
            }
        }
        for (; frameIndex < frames.length; frameIndex++) { // decrypt all remaining frames
            if (!this.decryptHDSFrame(frames[frameIndex])) {
                debug('[%s] HDS frame decryption or authentication failed. Connection will be terminated!', this.remoteAddress);
                this.close();
                return;
            }
        }
        const messages = this.decodePayloads(frames); // decode contents of payload
        if (this.state === ConnectionState.EXPECTING_HELLO) {
            const firstMessage = messages[0];
            // A dropped request never counts as the hello, whatever its header names.
            if (!firstMessage || isDroppedRequest(firstMessage) || firstMessage.protocol !== Protocols.CONTROL || firstMessage.type !== MessageType.REQUEST
                || firstMessage.topic !== Topics.HELLO) {
                // first message is not the expected hello request
                debug('[%s] First message received was not the expected hello message. Instead got: %o', this.remoteAddress, firstMessage);
                this.close();
                return;
            }
        }
        for (const message of messages) {
            if (this.state >= ConnectionState.CLOSING) {
                // a handler of an earlier message in this chunk closed the connection: the rest is not for anybody anymore
                continue;
            }
            if (isDroppedRequest(message)) {
                this.respondWithStatus(message.protocol, message.request, message.id, message.dropped);
            }
            else if (message.type === MessageType.RESPONSE) {
                // protocol and topic are currently not tested here; just assumed they are correct;
                // probably they are as the requestId is unique per connection no matter what protocol is used
                const responseHandler = this.responseHandlers[message.id];
                const responseTimer = this.responseTimers[message.id];
                if (responseTimer) {
                    clearTimeout(responseTimer);
                    delete this.responseTimers[message.id];
                }
                if (!responseHandler) {
                    // we got a response to a request we did not send; we ignore it for now, since nobody will be hurt
                    debug('WARNING we received a response to a request we have not sent: %o', message);
                    continue;
                }
                callDelegate(() => responseHandler(undefined, message.status, message.message), RESPONSE_HANDLER_FAILURE);
                delete this.responseHandlers[message.id];
            }
            else {
                // Object.hasOwn() below: a handler's topic records are a plugin's own objects, and a topic the controller picks, like "toString" or
                // "constructor", must not find what every object inherits
                const handler = this.protocolHandlers.get(message.protocol);
                if (handler === undefined) {
                    // send message to the server to check if there are some global handlers for it
                    this.dispatchMessage(message, report => callListeners(this, DataStreamConnectionEvent.HANDLE_MESSAGE_GLOBALLY, [message], connectionListenerFailure(DataStreamConnectionEvent.HANDLE_MESSAGE_GLOBALLY), report));
                    continue;
                }
                if (message.type === MessageType.EVENT) {
                    let eventHandler;
                    // eslint-disable-next-line no-cond-assign
                    if (!handler.eventHandler || !Object.hasOwn(handler.eventHandler, message.topic) || !(eventHandler = handler.eventHandler[message.topic])) {
                        debug('[%s] WARNING no event handler was found for message: %o', this.remoteAddress, message);
                        continue;
                    }
                    callDelegate(() => eventHandler(message.message), handlerFailure('event', message));
                }
                else if (message.type === MessageType.REQUEST) {
                    let requestHandler;
                    // eslint-disable-next-line no-cond-assign
                    if (!handler.requestHandler || !Object.hasOwn(handler.requestHandler, message.topic) || !(requestHandler = handler.requestHandler[message.topic])) {
                        debug('[%s] WARNING no request handler was found for message: %o', this.remoteAddress, message);
                        this.respondToUnhandledRequest(message);
                        continue;
                    }
                    this.dispatchMessage(message, report => callDelegate(() => requestHandler(message.id, message.message), handlerFailure('request', message), report));
                }
                else {
                    debug('[%s] Encountered unknown message type with id %d', this.remoteAddress, message.type);
                }
            }
        }
    }
    decodeHDSFrames(data) {
        if (this.incompleteFrameLength > 0) {
            const length = this.incompleteFrameLength + data.length;
            if (length > this.incompleteFrame.length) {
                const grown = Buffer.allocUnsafe(Math.max(length, 2 * this.incompleteFrame.length));
                this.incompleteFrame.copy(grown, 0, 0, this.incompleteFrameLength);
                this.incompleteFrame = grown;
            }
            data.copy(this.incompleteFrame, this.incompleteFrameLength);
            this.incompleteFrameLength = length;
            if (length < this.incompleteFrameNeeded) {
                return []; // still not enough data for the frame header, or for the frame
            }
            data = this.incompleteFrame.subarray(0, length);
            this.incompleteFrame = Buffer.alloc(0);
            this.incompleteFrameLength = 0;
        }
        const totalBufferLength = data.length;
        const frames = [];
        for (let frameBegin = 0; frameBegin < totalBufferLength;) {
            if (frameBegin + 4 > totalBufferLength) {
                // we don't have enough data in the buffer for the next header
                this.keepIncompleteFrame(data.subarray(frameBegin), 4);
                break;
            }
            const payloadType = data.readUInt8(frameBegin); // type defining structure of payload; 8-bit; currently expected to be 1
            const payloadLength = data.readUIntBE(frameBegin + 1, 3); // read 24-bit big-endian uint length field
            if (payloadLength > DataStreamConnection.MAX_PAYLOAD_LENGTH) {
                debug('[%s] Connection sent payload with size bigger than the maximum allowed for data stream', this.remoteAddress);
                this.close();
                return [];
            }
            const remainingBufferLength = totalBufferLength - frameBegin - 4; // subtract 4 for payloadType (1-byte) and payloadLength (3-byte)
            // check if the data from this frame is already there (payload + 16-byte authTag)
            if (payloadLength + 16 > remainingBufferLength) {
                // Frame is fragmented, so we wait until we receive more
                this.keepIncompleteFrame(data.subarray(frameBegin), 4 + payloadLength + 16);
                break;
            }
            const payloadBegin = frameBegin + 4;
            const authTagBegin = payloadBegin + payloadLength;
            const header = data.subarray(frameBegin, payloadBegin); // header is also authenticated using authTag
            const cipheredPayload = data.subarray(payloadBegin, authTagBegin);
            const authTag = data.subarray(authTagBegin, authTagBegin + 16);
            frameBegin = authTagBegin + 16; // move to next frame
            if (payloadType === 1) {
                const hdsFrame = {
                    header,
                    cipheredPayload,
                    authTag,
                };
                frames.push(hdsFrame);
            }
            else {
                debug('[%s] Encountered unknown payload type %d with a payload of %d bytes', this.remoteAddress, payloadType, payloadLength);
            }
        }
        return frames;
    }
    keepIncompleteFrame(data, neededLength) {
        this.incompleteFrame = data; // kept as it is: it is only copied once more data arrives
        this.incompleteFrameLength = data.length;
        this.incompleteFrameNeeded = neededLength;
    }
    /**
     * Answers a request which no handler took care of, so the controller doesn't wait for a response which never comes.
     *
     * @private
     */
    respondToUnhandledRequest(message) {
        if (message.type === MessageType.REQUEST && typeof message.id === 'number') {
            this.respondWithStatus(message.protocol, message.topic, message.id, HDSStatus.MISSING_PROTOCOL);
        }
    }
    /**
     * Answers a request whose handler failed before any response answered it, by a throw or by the rejection of a promise it returned, with the
     * protocol-specific status of an unexpected failure, which keeps the controller from waiting for a response that never comes. A request a response
     * answered is answered nothing more. A failure during the request's synchronous dispatch is answered once that dispatch returns, and one after it at once.
     *
     * @private
     */
    respondToFailedRequest(message) {
        if (message.type !== MessageType.REQUEST || typeof message.id !== 'number' || !this.unansweredRequests.has(message.id)) {
            return;
        }
        if (this.dispatching?.id === message.id) {
            this.dispatching.failed = true;
            return;
        }
        this.respondWithStatus(message.protocol, message.topic, message.id, HDSStatus.PROTOCOL_SPECIFIC_ERROR, {
            status: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
        });
    }
    /* Answers a request with a status of the connection's own while the connection is open, and a send that fails is logged rather than thrown into the
     * dispatch. A dropped request's protocol and request are echoed as the controller sent them, whatever their type, which the encoder writes as it writes
     * any value.
     */
    respondWithStatus(protocol, request, id, status, message = {}) {
        if (this.isConsideredClosed()) {
            return;
        }
        try {
            this.sendResponse(protocol, request, id, status, message);
        }
        catch (error) {
            debug('[%s] Failed to answer the request %d with the status %d: %s', this.remoteAddress, id, status, errorMessage(error));
        }
    }
    /* Runs the dispatch of a controller's message to its handlers, handing it the report of a handler's failure for this message. A request's id is marked
     * unanswered as its dispatch begins, and the mark stands until a response answers it. A failure reported during the synchronous dispatch is answered
     * once the dispatch returns, while the request stands unanswered, and one reported later, the rejection of a promise a handler returned, as it comes.
     */
    dispatchMessage(message, dispatch) {
        const report = handlerFailureReport(this, message);
        if (message.type !== MessageType.REQUEST || typeof message.id !== 'number') {
            dispatch(report);
            return;
        }
        const dispatching = { failed: false, id: message.id };
        this.unansweredRequests.add(message.id);
        this.dispatching = dispatching;
        try {
            dispatch(report);
        }
        finally {
            this.dispatching = undefined;
        }
        if (dispatching.failed) {
            this.respondToFailedRequest(message);
        }
    }
    /**
     * @private
     */
    decryptHDSFrame(frame, keyOverwrite) {
        hapCrypto.writeUInt64LE(this.controllerToAccessoryNonce, this.controllerToAccessoryNonceBuffer, 0); // update nonce buffer
        const key = keyOverwrite || this.controllerToAccessoryEncryptionKey;
        try {
            frame.plaintextPayload = hapCrypto.chacha20_poly1305_decryptAndVerify(key, this.controllerToAccessoryNonceBuffer, frame.header, frame.cipheredPayload, frame.authTag);
            this.controllerToAccessoryNonce++; // we had a successful decryption, increment the nonce
            return true;
        }
        catch (error) {
            // frame decryption or authentication failed. Could happen when our guess for a PreparedDataStreamSession is wrong
            return false;
        }
    }
    decodePayloads(frames) {
        const messages = [];
        for (const frame of frames) {
            const payload = frame.plaintextPayload;
            if (!payload) {
                throw new HDSConnectionError('Reached illegal state. Encountered HDSFrame which wasn\'t decrypted yet!', HDSConnectionErrorType.ILLEGAL_STATE);
            }
            if (payload.length < 1 || payload.readUInt8(0) > payload.length - 1) {
                debug('[%s] Encountered HDS payload with a missing or too long header (payload: %s)', this.remoteAddress, payload.toString('hex'));
                continue;
            }
            const headerLength = payload.readUInt8(0);
            const messageLength = payload.length - headerLength - 1;
            const headerBegin = 1;
            const messageBegin = headerBegin + headerLength;
            const headerPayload = new DataStreamReader(payload.subarray(headerBegin, headerBegin + headerLength));
            const messagePayload = new DataStreamReader(payload.subarray(messageBegin, messageBegin + messageLength));
            let headerDictionary;
            let messageDictionary;
            try {
                headerDictionary = DataStreamParser.decode(headerPayload);
                headerPayload.finished();
            }
            catch (error) {
                debug('[%s] Failed to decode header payload: %s', this.remoteAddress, errorMessage(error));
                continue;
            }
            // A body that does not decode drops its message as one that decodes to something other than a dictionary does, once the header is read.
            let bodyDecoded = true;
            try {
                messageDictionary = DataStreamParser.decode(messagePayload);
                messagePayload.finished();
            }
            catch (error) {
                debug('[%s] Failed to decode message payload: %s (header: %o)', this.remoteAddress, errorMessage(error), headerDictionary);
                bodyDecoded = false;
            }
            if (!isHDSMessage(headerDictionary)) {
                debug('[%s] Encountered payload header which is not a dictionary: %o', this.remoteAddress, headerDictionary);
                continue;
            }
            // the payload is sent by the controller, so nothing is known about its shape before it is checked.
            // a message which is not of the expected shape is dropped, so that no handler is called with something it cannot read.
            // A dropped request whose header still names a request and a numeric id is kept in its place, to be answered with what failed.
            const header = parseHeader(headerDictionary);
            if (!header) {
                debug('[%s] Encountered unknown payload header format: %o (message: %o)', this.remoteAddress, headerDictionary, messageDictionary);
                if (headerDictionary.request !== undefined && typeof headerDictionary.id === 'number') {
                    messages.push({
                        dropped: HDSStatus.HEADER_ERROR,
                        id: headerDictionary.id,
                        protocol: headerDictionary.protocol,
                        request: headerDictionary.request,
                    });
                }
                continue;
            }
            if (!bodyDecoded || !isHDSMessage(messageDictionary)) {
                debug('[%s] Encountered message which is not a dictionary: %o (header: %o)', this.remoteAddress, messageDictionary, headerDictionary);
                if (header.type === MessageType.REQUEST) {
                    messages.push({
                        dropped: HDSStatus.PAYLOAD_ERROR,
                        id: header.id,
                        protocol: header.protocol,
                        request: header.topic,
                    });
                }
                continue;
            }
            messages.push({
                ...header,
                message: messageDictionary,
            });
        }
        return messages;
    }
    // Writes one frame and answers the socket write's answer: false where the socket's buffer is full, the frame queued all the same.
    sendHDSFrame(header, message) {
        if (this.state >= ConnectionState.CLOSING) {
            throw new HDSConnectionError('Cannot send message on closing/closed socket!', HDSConnectionErrorType.CLOSED_SOCKET);
        }
        if (!this.accessoryToControllerEncryptionKey) {
            // the keys are only known once the hello message identified the connection
            throw new HDSConnectionError('Cannot send message on a connection which was not identified yet!', HDSConnectionErrorType.ILLEGAL_STATE);
        }
        const headerWriter = new DataStreamWriter();
        const messageWriter = new DataStreamWriter();
        DataStreamParser.encode(header, headerWriter);
        DataStreamParser.encode(message, messageWriter);
        const payloadHeaderBuffer = Buffer.alloc(1);
        payloadHeaderBuffer.writeUInt8(headerWriter.length(), 0);
        const payloadBuffer = Buffer.concat([
            payloadHeaderBuffer,
            headerWriter.getData(),
            messageWriter.getData(),
        ]);
        if (payloadBuffer.length > DataStreamConnection.MAX_PAYLOAD_LENGTH) {
            throw new HDSConnectionError('Tried sending payload with length larger than the maximum allowed for data stream', HDSConnectionErrorType.MAX_PAYLOAD_LENGTH);
        }
        const frameTypeBuffer = Buffer.alloc(1);
        frameTypeBuffer.writeUInt8(1, 0);
        let frameLengthBuffer = Buffer.alloc(4);
        frameLengthBuffer.writeUInt32BE(payloadBuffer.length, 0);
        frameLengthBuffer = frameLengthBuffer.subarray(1, 4); // a bit hacky but the only real way to write 24-bit int in node
        const frameHeader = Buffer.concat([frameTypeBuffer, frameLengthBuffer]);
        hapCrypto.writeUInt64LE(this.accessoryToControllerNonce++, this.accessoryToControllerNonceBuffer);
        const encrypted = hapCrypto.chacha20_poly1305_encryptAndSeal(this.accessoryToControllerEncryptionKey, this.accessoryToControllerNonceBuffer, frameHeader, payloadBuffer);
        return this.socket.write(Buffer.concat([frameHeader, encrypted.ciphertext, encrypted.authTag]));
    }
    close() {
        if (this.state >= ConnectionState.CLOSING) {
            return; // connection is already closing/closed
        }
        const unidentified = this.state === ConnectionState.UNIDENTIFIED;
        this.state = ConnectionState.CLOSING;
        // The half-close lets an encrypted session end cleanly, which an unidentified connection never began, so its socket is destroyed at once and nothing
        // waits on its remote.
        if (unidentified) {
            this.socket.destroy();
            return;
        }
        this.socket.end();
        // a remote which never closes its side would otherwise keep the half-closed socket (and this connection) around forever
        const socketEndTimer = setTimeout(() => {
            debug('[%s] Remote did not close the socket in time. Destroying it now.', this.remoteAddress);
            this.socket.destroy();
        }, DataStreamConnection.SOCKET_END_TIMEOUT);
        socketEndTimer.unref();
        this.stack.defer(() => clearTimeout(socketEndTimer));
    }
    isConsideredClosed() {
        return this.state >= ConnectionState.CLOSING;
    }
    /**
     * Whether the connection still waits for the first frame that identifies its prepared session.
     *
     * @private
     */
    isUnidentified() {
        return this.state === ConnectionState.UNIDENTIFIED;
    }
    onHAPSessionClosed() {
        // If the hap connection is closed it is probably also a good idea to close the data stream connection
        debug('[%s] HAP connection disconnected. Also closing DataStream connection now.', this.remoteAddress);
        this.close();
    }
    onSocketError(error) {
        debug('[%s] Encountered socket error: %s', this.remoteAddress, error.message);
        // onSocketClose will be called next
    }
    onSocketClose() {
        // this instance is now considered completely dead
        this.state = ConnectionState.CLOSED;
        // no response will arrive anymore: answer the waiting requests now instead of when their timeout runs out
        const pendingHandlers = Object.values(this.responseHandlers);
        for (const timer of Object.values(this.responseTimers)) {
            clearTimeout(timer);
        }
        this.responseHandlers = {};
        this.responseTimers = {};
        for (const handler of pendingHandlers) {
            callDelegate(() => handler(new HDSConnectionError('The connection was closed', HDSConnectionErrorType.CLOSED_SOCKET), undefined, {}), RESPONSE_HANDLER_FAILURE);
        }
        // Every listener hears the close whatever an earlier one does, and the connection's releases run whatever the guard itself meets.
        try {
            this.emitGuarded(DataStreamConnectionEvent.CLOSED);
        }
        finally {
            this.stack.dispose();
            this.removeAllListeners();
        }
    }
    // Calls each listener of one of the connection's own events through the delegate guard, which logs a listener's throw or rejection and stops nothing.
    emitGuarded(event, ...args) {
        callListeners(this, event, args, connectionListenerFailure(event));
    }
}
//# sourceMappingURL=DataStreamServer.js.map