/* global NodeJS */
import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { getNetAddress } from '../../../../mocks/unused.js';
import createDebug from 'debug';
import { errorMessage } from './errors.js';
import * as hapCrypto from './hapCrypto.js';
import { getOSLoopbackAddressIfAvailable } from './net-utils.js';
import * as uuid from './uuid.js';
const debug = createDebug('HAP-NodeJS:EventedHTTPServer');
const debugCon = createDebug('HAP-NodeJS:EventedHTTPServer:Connection');
const debugEvents = createDebug('HAP-NodeJS:EventEmitter');
/**
 * Simple struct to hold vars needed to support HAP encryption.
 *
 * @group Cryptography
 */
export class HAPEncryption {
    clientPublicKey;
    secretKey;
    publicKey;
    sharedSecret;
    hkdfPairEncryptionKey;
    accessoryToControllerCount = 0;
    controllerToAccessoryCount = 0;
    accessoryToControllerKey;
    controllerToAccessoryKey;
    incompleteFrame;
    constructor(clientPublicKey, secretKey, publicKey, sharedSecret, hkdfPairEncryptionKey) {
        this.clientPublicKey = clientPublicKey;
        this.secretKey = secretKey;
        this.publicKey = publicKey;
        this.sharedSecret = sharedSecret;
        this.hkdfPairEncryptionKey = hkdfPairEncryptionKey;
        this.accessoryToControllerKey = Buffer.alloc(0);
        this.controllerToAccessoryKey = Buffer.alloc(0);
    }
}
/**
 * @group HAP Accessory Server
 */
export var EventedHTTPServerEvent;
(function (EventedHTTPServerEvent) {
    EventedHTTPServerEvent["LISTENING"] = "listening";
    EventedHTTPServerEvent["CONNECTION_OPENED"] = "connection-opened";
    EventedHTTPServerEvent["REQUEST"] = "request";
    EventedHTTPServerEvent["CONNECTION_CLOSED"] = "connection-closed";
})(EventedHTTPServerEvent || (EventedHTTPServerEvent = {}));
/**
 * EventedHTTPServer provides an HTTP-like server that supports HAP "extensions" for security and events.
 *
 * Implementation
 * --------------
 * In order to implement the "custom HTTP" server required by the HAP protocol (see HAPServer.ts) without completely
 * reinventing the wheel, we create both a generic TCP socket server and a standard Node HTTP server.
 * The TCP socket server acts as a proxy, allowing users of this class to transform data (for encryption) as necessary
 * and passing through bytes directly to the HTTP server for processing. This way we get Node to do all
 * the "heavy lifting" of HTTP like parsing headers and formatting responses.
 *
 * Events are sent by simply waiting for current HTTP traffic to subside and then sending a custom response packet
 * directly down the wire via the socket.
 *
 * Each connection to the main TCP server gets its own internal HTTP server, so we can track ongoing requests/responses
 * for safe event insertion.
 *
 * @group HAP Accessory Server
 */
export class EventedHTTPServer extends EventEmitter {
    owner;
    static CONNECTION_TIMEOUT_LIMIT = 16; // if we have more (or equal) connections, we start the timeout
    static MAX_CONNECTION_IDLE_TIME = 60 * 60 * 1000; // 1h
    tcpServer;
    /**
     * Set of all currently connected HAP connections.
     */
    connections = new Set();
    /**
     * Session dictionary indexed by username/identifier. The username uniquely identifies every person added to the home.
     * So there can be multiple sessions open for a single username (multiple devices connected to the same Apple ID).
     */
    connectionsByUsername = new Map();
    connectionIdleTimeout;
    connectionLoggingInterval;
    /**
     * The port {@link listen} was asked for, to name it when the server fails before it has an address.
     */
    requestedPort;
    /**
     * @param owner - Names who the server belongs to, like the accessory. It is put in front of an error of the server.
     */
    constructor(owner) {
        super();
        this.owner = owner;
        this.tcpServer = net.createServer();
        this.tcpServer.on('error', this.onServerError.bind(this));
    }
    /**
     * An error of the server itself, like a port which is in use, ends the process: nothing can serve the accessory without it.
     * Without a listener Node.js throws the bare error, which names neither the accessory nor the server it came from.
     * This throws as well, so it reaches the same `uncaughtException` handler, but with a message which says whose server failed.
     */
    onServerError(error) {
        const address = this.tcpServer.address();
        const port = address?.port ?? this.requestedPort;
        const owner = this.owner?.();
        const failure = new Error(`${owner
            ? `[${owner}] `
            : ''}The HAP server ${address ? 'failed' : 'could not start'}${port != null
            ? ` on port ${port}`
            : ''}: ${error.message}`, { cause: error });
        // what code looking at the error of a server reads, like `code === 'EADDRINUSE'`
        for (const key of [
            'code',
            'errno',
            'syscall',
            'address',
            'port',
        ]) {
            const value = error[key];
            if (value !== undefined) {
                Object.assign(failure, { [key]: value });
            }
        }
        throw failure;
    }
    scheduleNextConnectionIdleTimeout() {
        this.connectionIdleTimeout = undefined;
        if (!this.tcpServer.listening) {
            return;
        }
        debug('Running idle timeout timer...');
        const currentTime = Date.now();
        let nextTimeout = Infinity; // the connection which reaches the idle time first
        for (const connection of this.connections) {
            const timeDelta = currentTime - connection.lastSocketOperation;
            if (timeDelta >= EventedHTTPServer.MAX_CONNECTION_IDLE_TIME) {
                debug(`[%s] Closing connection as it was inactive for ${timeDelta}ms`, connection.remoteAddress);
                connection.close();
            }
            else {
                nextTimeout = Math.min(nextTimeout, EventedHTTPServer.MAX_CONNECTION_IDLE_TIME - timeDelta);
            }
        }
        // without a connection left to time out, the next connection which reaches the limit starts the timer again
        if (this.connections.size >= EventedHTTPServer.CONNECTION_TIMEOUT_LIMIT && nextTimeout !== Infinity) {
            this.connectionIdleTimeout = setTimeout(this.scheduleNextConnectionIdleTimeout.bind(this), nextTimeout);
            this.connectionIdleTimeout.unref(); // the server socket keeps the process alive, this check must not
        }
    }
    address() {
        return this.tcpServer.address();
    }
    listen(targetPort, hostname) {
        return; // homebridge-plugin-wrapper: the bridge is not published
        this.requestedPort = targetPort;
        this.tcpServer.listen(targetPort, hostname, () => {
            const address = this.tcpServer.address(); // address() is only a string when listening to unix domain sockets
            debug('Server listening on %s:%s', address.family === 'IPv6'
                ? `[${address.address}]`
                : address.address, address.port);
            this.connectionLoggingInterval = setInterval(() => {
                const connectionInformation = [...this.connections]
                    .map(connection => `${connection.remoteAddress}:${connection.remotePort}`)
                    .join(', ');
                debug('Currently %d hap connections open: %s', this.connections.size, connectionInformation);
            }, 60_000);
            this.connectionLoggingInterval.unref();
            this.emit(EventedHTTPServerEvent.LISTENING, address.port, address.address);
        });
        this.tcpServer.on('connection', this.onConnection.bind(this));
    }
    stop() {
        if (this.connectionLoggingInterval != null) {
            clearInterval(this.connectionLoggingInterval);
            this.connectionLoggingInterval = undefined;
        }
        if (this.connectionIdleTimeout != null) {
            clearTimeout(this.connectionIdleTimeout);
            this.connectionIdleTimeout = undefined;
        }
        this.tcpServer.close();
        for (const connection of this.connections) {
            connection.close();
        }
    }
    destroy() {
        this.stop();
        this.removeAllListeners();
    }
    /**
     * Send an event notification for given characteristic and changed value to all connected clients.
     * If `originator` is specified, the given {@link HAPConnection} will be excluded from the broadcast.
     *
     * @param aid - The accessory id of the updated characteristic.
     * @param iid - The instance id of the updated characteristic.
     * @param value - The newly set value of the characteristic.
     * @param originator - If specified, the connection will not get an event message.
     * @param immediateDelivery - The HAP spec requires some characteristics to be delivered immediately.
     * Namely, for the {@link Characteristic.ButtonEvent} and the {@link Characteristic.ProgrammableSwitchEvent} characteristics.
     */
    broadcastEvent(aid, iid, value, originator, immediateDelivery) {
        for (const connection of this.connections) {
            if (connection === originator) {
                debug('[%s] Muting event \'%s\' notification for this connection since it originated here.', connection.remoteAddress, `${aid}.${iid}`);
                continue;
            }
            connection.sendEvent(aid, iid, value, immediateDelivery);
        }
    }
    /**
     * Removes the event registrations every connection holds for the accessory with the given aid.
     *
     * @param aid - The accessory id of the accessory.
     * @returns the instance ids of the removed registrations, once for every connection that held one.
     */
    disableEventNotificationsForAccessory(aid) {
        const iids = [];
        for (const connection of this.connections) {
            iids.push(...connection.disableEventNotificationsForAccessory(aid));
        }
        return iids;
    }
    /**
     * Removes the event registrations every connection holds for a characteristic which does not exist anymore.
     *
     * @param exists - Tells if the characteristic with the given ids still exists.
     * @returns the removed registrations, once for every connection that held one.
     */
    disableStaleEventNotifications(exists) {
        const removed = [];
        for (const connection of this.connections) {
            removed.push(...connection.disableStaleEventNotifications(exists));
        }
        return removed;
    }
    onConnection(socket) {
        // eslint-disable-next-line ts/no-use-before-define
        const connection = new HAPConnection(this, socket);
        connection.on(HAPConnectionEvent.REQUEST, (request, response) => {
            this.emit(EventedHTTPServerEvent.REQUEST, connection, request, response);
        });
        connection.on(HAPConnectionEvent.AUTHENTICATED, this.handleConnectionAuthenticated.bind(this, connection));
        connection.on(HAPConnectionEvent.CLOSED, this.handleConnectionClose.bind(this, connection));
        this.connections.add(connection);
        debug('[%s] New connection from client on interface %s (%s)', connection.remoteAddress, connection.networkInterface, connection.localAddress);
        this.emit(EventedHTTPServerEvent.CONNECTION_OPENED, connection);
        if (this.connections.size >= EventedHTTPServer.CONNECTION_TIMEOUT_LIMIT && !this.connectionIdleTimeout) {
            this.scheduleNextConnectionIdleTimeout();
        }
    }
    handleConnectionAuthenticated(connection, username) {
        const connections = this.connectionsByUsername.get(username);
        if (!connections) {
            this.connectionsByUsername.set(username, [connection]);
        }
        else if (!connections.includes(connection)) { // ensure this doesn't get added more than one time
            connections.push(connection);
        }
    }
    handleConnectionClose(connection) {
        this.emit(EventedHTTPServerEvent.CONNECTION_CLOSED, connection);
        this.connections.delete(connection);
        if (connection.username) { // aka connection was authenticated
            const connections = this.connectionsByUsername.get(connection.username);
            if (connections) {
                const index = connections.indexOf(connection);
                if (index !== -1) {
                    connections.splice(index, 1);
                }
                if (connections.length === 0) {
                    this.connectionsByUsername.delete(connection.username);
                }
            }
        }
    }
    /**
     * This method is to be called when a given {@link HAPConnection} performs a request that should result in the disconnection
     * of all other {@link HAPConnection} with the same {@link HAPUsername}.
     *
     * The initiator MUST be in the middle of a http request where the response was not served yet.
     * Otherwise, the initiator connection might reside in a state where it isn't disconnected and can't make any further requests.
     *
     * @param initiator - The connection that requested to disconnect all connections of the same username.
     * @param username - The username for which all connections shall be closed.
     */
    static destroyExistingConnectionsAfterUnpair(initiator, username) {
        const connections = initiator.server.connectionsByUsername.get(username);
        if (connections) {
            for (const connection of connections) {
                connection.closeConnectionAsOfUnpair(initiator);
            }
        }
    }
}
/**
 * @private
 * @group HAP Accessory Server
 */
export var HAPConnectionState;
(function (HAPConnectionState) {
    HAPConnectionState[HAPConnectionState["CONNECTING"] = 0] = "CONNECTING";
    HAPConnectionState[HAPConnectionState["FULLY_SET_UP"] = 1] = "FULLY_SET_UP";
    HAPConnectionState[HAPConnectionState["AUTHENTICATED"] = 2] = "AUTHENTICATED";
    // above signals represent an alive connection
    // below states are considered "closed or soon closed"
    HAPConnectionState[HAPConnectionState["TO_BE_TEARED_DOWN"] = 3] = "TO_BE_TEARED_DOWN";
    HAPConnectionState[HAPConnectionState["CLOSING"] = 4] = "CLOSING";
    HAPConnectionState[HAPConnectionState["CLOSED"] = 5] = "CLOSED";
})(HAPConnectionState || (HAPConnectionState = {}));
/**
 * @group HAP Accessory Server
 */
export var HAPConnectionEvent;
(function (HAPConnectionEvent) {
    HAPConnectionEvent["REQUEST"] = "request";
    HAPConnectionEvent["AUTHENTICATED"] = "authenticated";
    HAPConnectionEvent["CLOSED"] = "closed";
})(HAPConnectionEvent || (HAPConnectionEvent = {}));
/**
 * Manages a single iOS-initiated HTTP connection during its lifetime.
 * @group HAP Accessory Server
 */
export class HAPConnection extends EventEmitter {
    /**
     * Delay in milliseconds before queued (non-immediate) characteristic event notifications are coalesced and flushed on
     * the connection. HAP batches regular events so a burst of value changes produces a single notification rather than one
     * per change; events flagged for immediate delivery bypass this window entirely.
     */
    static EVENT_COALESCING_DELAY = 250;
    /**
     * Time in milliseconds after which data received from the controller, which did not turn into a request by then,
     * no longer holds back event notifications.
     */
    static INCOMING_DATA_TIMEOUT = 500;
    /**
     * Local addresses {@link getLocalNetworkInterface} has already warned about. An address can stay unmatchable for
     * good - Node.js leaves out interfaces that are up but have no link, like an unused docker0 bridge - and then
     * every connection to it would repeat the same warning.
     */
    static unmatchedLocalAddresses = new Set();
    /**
     * @private
     */
    server;
    sessionID; // uuid unique to every HAP connection
    state = HAPConnectionState.CONNECTING;
    localAddress;
    remoteAddress; // cache because it becomes undefined in 'onClientSocketClose'
    remotePort;
    networkInterface;
    tcpSocket;
    internalHttpServer;
    httpSocket; // set when in state FULLY_SET_UP
    internalHttpServerPort;
    internalHttpServerAddress;
    lastSocketOperation = Date.now();
    pendingClientSocketData = Buffer.alloc(0); // data received from client before HTTP proxy is fully setup
    handlingRequest = false; // true while we are composing an HTTP response (so events can wait)
    /**
     * The number of requests which arrived at the internal http server and were not answered yet.
     */
    pendingRequests = 0;
    /**
     * Runs out when data arrived which did not turn into a request, see {@link onTCPSocketData}.
     */
    incomingDataTimeout;
    /**
     * Byte offset in the stream read by {@link httpSocket} at which the last finished HTTP response ends.
     * The internal HTTP server hands us a response in chunks of at most 64 KiB, so the first chunk is not the whole response.
     */
    httpResponseEnd;
    username; // username is unique to every user in the home, basically identifies an Apple ID
    encryption; // created in handlePairVerifyM1
    /**
     * @private
     */
    srpServer;
    _pairSetupState;
    _pairVerifyState;
    registeredEvents = new Set();
    eventsTimer;
    queuedEvents = [];
    /**
     * If true, the above {@link queuedEvents} contains events which are set to be delivered immediately!
     */
    eventsQueuedForImmediateDelivery = false;
    timedWritePid;
    timedWriteTimeout;
    constructor(server, clientSocket) {
        super();
        this.server = server;
        this.sessionID = uuid.generate(`${clientSocket.remoteAddress}:${clientSocket.remotePort}`);
        this.localAddress = clientSocket.localAddress;
        this.remoteAddress = clientSocket.remoteAddress; // cache because it becomes undefined in 'onClientSocketClose'
        this.remotePort = clientSocket.remotePort;
        this.networkInterface = HAPConnection.getLocalNetworkInterface(clientSocket);
        // clientSocket is the socket connected to the actual iOS device
        this.tcpSocket = clientSocket;
        this.tcpSocket.on('data', this.onTCPSocketData.bind(this));
        this.tcpSocket.on('close', this.onTCPSocketClose.bind(this));
        // we MUST register for this event, otherwise the error will bubble up to the top and crash the node process entirely.
        this.tcpSocket.on('error', this.onTCPSocketError.bind(this));
        this.tcpSocket.setNoDelay(true); // disable Nagle algorithm
        // "HAP accessory servers must not use keepalive messages, which periodically wake up iOS devices".
        // Thus, we don't configure any tcp keepalive
        // create our internal HTTP server for this connection that we will proxy data to and from
        this.internalHttpServer = http.createServer();
        this.internalHttpServer.timeout = 0; // clients expect to hold connections open as long as they want
        this.internalHttpServer.keepAliveTimeout = 0; // workaround for https://github.com/nodejs/node/issues/13391
        this.internalHttpServer.on('listening', this.onHttpServerListening.bind(this));
        this.internalHttpServer.on('connection', this.onHttpServerConnection.bind(this));
        this.internalHttpServer.on('request', this.handleHttpServerRequest.bind(this));
        this.internalHttpServer.on('error', this.onHttpServerError.bind(this));
        // close event is added later on the "connect" event as possible listen retries would throw unnecessary close events
        this.internalHttpServer.listen(0, this.internalHttpServerAddress = HAPConnection.internalHttpServerListenAddress());
    }
    debugListenerRegistration(event, registration = true, beforeCount = -1) {
        if (!debugEvents.enabled) {
            return; // capturing a stack for every listener change is costly, and nobody reads it
        }
        // eslint-disable-next-line unicorn/error-message -- only here to capture the stack
        const stackTrace = new Error().stack.split('\n')[3];
        const eventCount = this.listenerCount(event);
        const tabs1 = event === HAPConnectionEvent.AUTHENTICATED
            ? '\t'
            : '\t\t';
        const tabs2 = !registration
            ? '\t'
            : '\t\t';
        debugEvents(`[${this.remoteAddress}] ${registration ? 'Registered' : 'Unregistered'} event '${String(event).toUpperCase()}' ${tabs1}(total: ${eventCount}${!registration
            ? ` Before: ${beforeCount}`
            : ''}) ${tabs2}${stackTrace}`);
    }
    on(event, listener) {
        const result = super.on(event, listener);
        this.debugListenerRegistration(event);
        return result;
    }
    addListener(event, listener) {
        const result = super.addListener(event, listener);
        this.debugListenerRegistration(event);
        return result;
    }
    removeListener(event, listener) {
        const beforeCount = this.listenerCount(event);
        const result = super.removeListener(event, listener);
        this.debugListenerRegistration(event, false, beforeCount);
        return result;
    }
    off(event, listener) {
        const beforeCount = this.listenerCount(event);
        const result = super.off(event, listener);
        this.debugListenerRegistration(event, false, beforeCount);
        return result;
    }
    /**
     * This method is called once the connection has gone through pair-verify.
     * As any HomeKit controller will initiate a pair-verify after the pair-setup procedure, this method is
     * not called on the initial pair-setup.
     *
     * Once this method has been called, the connection is authenticated and encryption is turned on.
     */
    connectionAuthenticated(username) {
        this.state = HAPConnectionState.AUTHENTICATED;
        this.username = username;
        this.emit(HAPConnectionEvent.AUTHENTICATED, username);
    }
    isAuthenticated() {
        return this.state === HAPConnectionState.AUTHENTICATED;
    }
    /**
     * Whether the connection is alive: connecting, set up or authenticated, and not yet to be torn down, closing or closed. It decides no access, which
     * the server's own checks decide: a connection a server in insecure mode lets through is alive and never authenticated.
     * @returns Whether the connection is alive.
     */
    isAlive() {
        return this.state <= HAPConnectionState.AUTHENTICATED;
    }
    close() {
        if (this.state >= HAPConnectionState.CLOSING) {
            return; // already closed/closing
        }
        this.state = HAPConnectionState.CLOSING;
        this.tcpSocket.destroy();
    }
    closeConnectionAsOfUnpair(initiator) {
        if (this === initiator) {
            // the initiator of the unpair request is this connection, meaning it unpaired itself.
            // we still need to send the response packet to the unpair request.
            this.state = HAPConnectionState.TO_BE_TEARED_DOWN;
        }
        else {
            // as HomeKit requires it, destroy any active session which got unpaired
            this.close();
        }
    }
    sendEvent(aid, iid, value, immediateDelivery) {
        assert(aid != null, 'HAPConnection.sendEvent: aid must be defined!');
        assert(iid != null, 'HAPConnection.sendEvent: iid must be defined!');
        const eventName = `${aid}.${iid}`;
        if (!this.registeredEvents.has(eventName)) {
            // non verified connections can't register events, so this case is covered!
            return;
        }
        const event = {
            aid,
            iid,
            value,
        };
        if (immediateDelivery) {
            // some characteristics are required to deliver notifications immediately
            // we will flush all other events too, on that occasion.
            this.queuedEvents.push(event);
            this.eventsQueuedForImmediateDelivery = true;
            if (this.eventsTimer) {
                clearTimeout(this.eventsTimer);
                this.eventsTimer = undefined;
            }
            this.handleEventsTimeout();
            return;
        }
        // we search the list of queued events in reverse order.
        // if the last element with the same aid and iid has the same value we don't want to send the event notification twice.
        // BUT, we do not want to override previous event notifications which have a different value. Automations must be executed!
        for (let i = this.queuedEvents.length - 1; i >= 0; i--) {
            const queuedEvent = this.queuedEvents[i];
            if (queuedEvent.aid === aid && queuedEvent.iid === iid) {
                if (queuedEvent.value === value) {
                    return; // the same event was already queued. do not add it again!
                }
                break; // we break in any case
            }
        }
        this.queuedEvents.push(event);
        // if there is already a timer running we just add it in the queue.
        if (!this.eventsTimer) {
            this.eventsTimer = setTimeout(this.handleEventsTimeout.bind(this), HAPConnection.EVENT_COALESCING_DELAY);
            this.eventsTimer.unref();
        }
    }
    handleEventsTimeout() {
        this.eventsTimer = undefined;
        if (this.state > HAPConnectionState.AUTHENTICATED) {
            // connection is closed or about to be closed. no need to send any further events
            return;
        }
        this.writeQueuedEventNotifications();
    }
    writeQueuedEventNotifications() {
        if (this.queuedEvents.length === 0 || this.handlingRequest) {
            return; // don't send empty event notifications or if we are currently handling a request
        }
        if (this.eventsTimer) {
            // this method might be called when we have enqueued data AND data that is queued for immediate delivery!
            clearTimeout(this.eventsTimer);
            this.eventsTimer = undefined;
        }
        const eventData = {
            characteristics: [],
        };
        for (const queuedEvent of this.queuedEvents) {
            if (!this.registeredEvents.has(`${queuedEvent.aid}.${queuedEvent.iid}`)) {
                continue; // client unregistered that event in the meantime
            }
            eventData.characteristics.push(queuedEvent);
        }
        this.queuedEvents.splice(0, this.queuedEvents.length);
        this.eventsQueuedForImmediateDelivery = false;
        if (eventData.characteristics.length === 0) {
            return; // the client unregistered every queued event in the meantime
        }
        this.writeEventNotification(eventData);
    }
    /**
     * This will create an EVENT/1.0 notification header with the provided event notification.
     * It must not be called while an HTTP request is in progress: the events wait in the queue until the response went out.
     *
     * @param notification - The event which should be sent out
     */
    writeEventNotification(notification) {
        debugCon('[%s] Sending HAP event notifications %o', this.remoteAddress, notification.characteristics);
        assert(!this.handlingRequest, 'Can\'t write event notifications while handling a request!');
        // Apple backend processes events in reverse order, so we need to reverse the array
        // so that events are processed in chronological order.
        notification.characteristics.reverse();
        const dataBuffer = Buffer.from(JSON.stringify(notification), 'utf8');
        const header = Buffer.from('EVENT/1.0 200 OK\r\n'
            + 'Content-Type: application/hap+json\r\n'
            + `Content-Length: ${dataBuffer.length}\r\n`
            + '\r\n', 'utf8');
        const buffer = Buffer.concat([header, dataBuffer]);
        this.tcpSocket.write(this.encrypt(buffer), this.handleTCPSocketWriteFulfilled.bind(this));
    }
    enableEventNotifications(aid, iid) {
        this.registeredEvents.add(`${aid}.${iid}`);
    }
    disableEventNotifications(aid, iid) {
        this.registeredEvents.delete(`${aid}.${iid}`);
    }
    /**
     * Removes all event registrations of this connection for the accessory with the given aid.
     *
     * @param aid - The accessory id of the accessory.
     * @returns the instance ids of the removed registrations.
     */
    disableEventNotificationsForAccessory(aid) {
        const prefix = `${aid}.`;
        const iids = [];
        for (const event of this.registeredEvents) {
            if (event.startsWith(prefix)) {
                this.registeredEvents.delete(event);
                iids.push(parseInt(event.slice(prefix.length), 10));
            }
        }
        return iids;
    }
    /**
     * Removes the event registrations of this connection for a characteristic which does not exist anymore.
     *
     * @param exists - Tells if the characteristic with the given ids still exists.
     * @returns the removed registrations.
     */
    disableStaleEventNotifications(exists) {
        const removed = [];
        for (const event of this.registeredEvents) {
            const [aid, iid] = event.split('.');
            if (!exists(parseInt(aid, 10), parseInt(iid, 10))) {
                this.registeredEvents.delete(event);
                removed.push(event);
            }
        }
        return removed;
    }
    hasEventNotifications(aid, iid) {
        return this.registeredEvents.has(`${aid}.${iid}`);
    }
    getRegisteredEvents() {
        return this.registeredEvents;
    }
    clearRegisteredEvents() {
        this.registeredEvents.clear();
    }
    encrypt(data) {
        // if accessoryToControllerKey is not empty, then encryption is enabled for this connection. However, we'll
        // need to be careful to ensure that we don't encrypt the last few bytes of the response from handlePairVerifyM3.
        // Since all communication calls are asynchronous, we could easily receive this 'encrypt' event for those bytes.
        // So we want to make sure that we aren't encrypting data until we have *received* some encrypted data from the client first.
        if (this.encryption && this.encryption.accessoryToControllerKey.length > 0 && this.encryption.controllerToAccessoryCount > 0) {
            return hapCrypto.layerEncrypt(data, this.encryption);
        }
        return data; // otherwise, we don't encrypt and return plaintext
    }
    decrypt(data) {
        if (this.encryption && this.encryption.controllerToAccessoryKey.length > 0) {
            // below call may throw an error if decryption failed
            return hapCrypto.layerDecrypt(data, this.encryption);
        }
        return data; // otherwise, we don't decrypt and return plaintext
    }
    onHttpServerListening() {
        const addressInfo = this.internalHttpServer.address(); // address() is only a string when listening to unix domain sockets
        const addressString = addressInfo.family === 'IPv6'
            ? `[${addressInfo.address}]`
            : addressInfo.address;
        this.internalHttpServerPort = addressInfo.port;
        debugCon('[%s] Internal HTTP server listening on %s:%s', this.remoteAddress, addressString, addressInfo.port);
        this.internalHttpServer.on('close', this.onHttpServerClose.bind(this));
        // now we can establish a connection to this running HTTP server for proxying data
        this.httpSocket = net.createConnection(this.internalHttpServerPort, this.internalHttpServerAddress); // previously we used addressInfo.address
        this.httpSocket.setNoDelay(true); // disable Nagle algorithm
        this.httpSocket.on('data', this.handleHttpServerResponse.bind(this));
        // we MUST register for this event, otherwise the error will bubble up to the top and crash the node process entirely.
        this.httpSocket.on('error', this.onHttpSocketError.bind(this));
        this.httpSocket.on('close', this.onHttpSocketClose.bind(this));
        this.httpSocket.on('connect', () => {
            // we are now fully set up:
            //  - clientSocket is connected to the iOS device
            //  - serverSocket is connected to the httpServer
            //  - ready to proxy data!
            this.state = HAPConnectionState.FULLY_SET_UP;
            debugCon('[%s] Internal HTTP socket connected. HAPConnection now fully set up!', this.remoteAddress);
            // start by flushing any pending buffered data received from the client while we were setting up
            if (this.pendingClientSocketData && this.pendingClientSocketData.length > 0) {
                this.httpSocket.write(this.pendingClientSocketData);
            }
            this.pendingClientSocketData = undefined;
        });
    }
    /**
     * This event handler is called when we receive data from a HomeKit controller on our tcp socket.
     * We store the data if the internal http server is not ready yet, or forward it to the http server.
     */
    onTCPSocketData(data) {
        if (this.state > HAPConnectionState.AUTHENTICATED) {
            // don't accept data of a connection which is about to be closed or already closed
            return;
        }
        // Events wait from here on, so that none is written between a request and its response. It is reverted once the
        // response was sent out. Data which never becomes a request (stray bytes, a request which stalls half way) gets
        // no response though, so the events are let go again when no request came out of it in time.
        this.handlingRequest = true;
        if (this.incomingDataTimeout) {
            clearTimeout(this.incomingDataTimeout);
        }
        if (this.pendingRequests === 0) {
            this.incomingDataTimeout = setTimeout(() => {
                this.incomingDataTimeout = undefined;
                // a stalled event loop runs this timer before the poll phase hands the forwarded bytes to the internal
                // http server, so let that phase run once before deciding that no request came out of them
                setImmediate(() => {
                    if (this.incomingDataTimeout === undefined && this.pendingRequests === 0 && this.httpResponseEnd === undefined
                        && this.state <= HAPConnectionState.AUTHENTICATED) {
                        this.requestHandlingFinished();
                    }
                });
            }, HAPConnection.INCOMING_DATA_TIMEOUT);
            this.incomingDataTimeout.unref();
        }
        this.lastSocketOperation = Date.now();
        try {
            data = this.decrypt(data);
        }
        catch (error) { // decryption and/or verification failed, disconnect the client
            debugCon('[%s] Error occurred trying to decrypt incoming packet: %s', this.remoteAddress, errorMessage(error));
            this.close();
            return;
        }
        if (this.state < HAPConnectionState.FULLY_SET_UP) { // we're not setup yet, so add this data to our intermediate buffer
            this.pendingClientSocketData = Buffer.concat([this.pendingClientSocketData, data]);
        }
        else {
            this.httpSocket.write(data); // proxy it along to the HTTP server
        }
    }
    /**
     * The internal HTTP server listens on a loopback port which any local process can connect to. Only our own proxy
     * socket may use it: a request on any other socket would run with the pairing state of this connection.
     */
    isProxySocket(socket) {
        return this.httpSocket?.localPort !== undefined
            && socket.remotePort === this.httpSocket.localPort
            && socket.remoteAddress === this.httpSocket.localAddress;
    }
    onHttpServerConnection(socket) {
        // the server can see our proxy socket before its "connect" event told us its local port, so until then
        // a foreign socket is left to handleHttpServerRequest, which only runs once the proxy is connected
        if (this.httpSocket?.localPort !== undefined && !this.isProxySocket(socket)) {
            debugCon('[%s] Rejected a connection to the internal HTTP server from %s:%s', this.remoteAddress, socket.remoteAddress, socket.remotePort);
            socket.destroy();
        }
    }
    /**
     * This event handler is called when the internal http server receives a request.
     * Meaning we received data from the HomeKit controller in {@link onTCPSocketData}, which then sent the
     * data unencrypted to the internal http server. And now it landed here, fully parsed as a http request.
     */
    handleHttpServerRequest(request, response) {
        if (!this.isProxySocket(request.socket)) {
            // a socket which connected before our proxy socket did, so onHttpServerConnection couldn't tell it apart yet
            debugCon('[%s] Rejected a request on the internal HTTP server which did not come through the proxy socket', this.remoteAddress);
            request.socket.destroy();
            return;
        }
        if (this.state > HAPConnectionState.AUTHENTICATED) {
            // don't accept data of a connection which is about to be closed or already closed
            return;
        }
        debugCon('[%s] HTTP request: %s', this.remoteAddress, request.url);
        request.socket.setNoDelay(true);
        this.handlingRequest = true;
        this.pendingRequests++;
        if (this.incomingDataTimeout) {
            clearTimeout(this.incomingDataTimeout);
            this.incomingDataTimeout = undefined;
        }
        response.once('finish', () => {
            this.pendingRequests--;
            // the response was handed to the server side of the proxy socket: it ends at the bytes written so far
            this.httpResponseEnd = request.socket.bytesWritten;
            this.handleHttpResponseCompleteIfReceived();
        });
        this.emit(HAPConnectionEvent.REQUEST, request, response);
    }
    /**
     * This event handler is called by the socket which is connected to our internal http server.
     * It is called with the response returned from the http server.
     * In this method we have to encrypt and forward the message back to the HomeKit controller.
     */
    handleHttpServerResponse(data) {
        data = this.encrypt(data);
        this.tcpSocket.write(data, this.handleTCPSocketWriteFulfilled.bind(this));
        this.handleHttpResponseCompleteIfReceived();
    }
    /**
     * Called when a response finished and whenever a chunk of it was forwarded to the HomeKit controller.
     * Event notifications may only be written once every byte of the response went out, otherwise they would land
     * in the middle of its body.
     */
    handleHttpResponseCompleteIfReceived() {
        if (this.httpResponseEnd === undefined || this.httpSocket.bytesRead < this.httpResponseEnd) {
            return;
        }
        this.httpResponseEnd = undefined;
        debugCon('[%s] HTTP Response is finished', this.remoteAddress);
        if (this.pendingRequests > 0) {
            return; // another request, sent along with this one, is still waiting for its response
        }
        this.requestHandlingFinished();
    }
    /**
     * Called once no request is left to answer: the events which had to wait may be written now.
     */
    requestHandlingFinished() {
        this.handlingRequest = false;
        if (this.state === HAPConnectionState.TO_BE_TEARED_DOWN) {
            setTimeout(() => this.close(), 10);
        }
        else if (this.state < HAPConnectionState.TO_BE_TEARED_DOWN) {
            if (!this.eventsTimer || this.eventsQueuedForImmediateDelivery) {
                // we deliver events if there is no eventsTimer (meaning it ran out in the meantime)
                // or when the queue contains events set to be delivered immediately
                this.writeQueuedEventNotifications();
            }
        }
    }
    handleTCPSocketWriteFulfilled() {
        this.lastSocketOperation = Date.now();
    }
    onTCPSocketError(err) {
        debugCon('[%s] Client connection error: %s', this.remoteAddress, err.message);
        // onTCPSocketClose will be called next
    }
    onTCPSocketClose() {
        this.state = HAPConnectionState.CLOSED;
        debugCon('[%s] Client connection closed', this.remoteAddress);
        if (this.timedWriteTimeout) {
            clearTimeout(this.timedWriteTimeout);
            this.timedWriteTimeout = undefined;
            this.timedWritePid = undefined;
        }
        if (this.incomingDataTimeout) {
            clearTimeout(this.incomingDataTimeout);
            this.incomingDataTimeout = undefined;
        }
        if (this.httpSocket) {
            this.httpSocket.destroy();
        }
        this.internalHttpServer.close();
        this.emit(HAPConnectionEvent.CLOSED); // sending final closed event
        this.removeAllListeners(); // cleanup listeners, we are officially dead now
    }
    onHttpServerError(err) {
        debugCon('[%s] HTTP server error: %s', this.remoteAddress, err.message);
        if (err.code === 'EADDRINUSE') {
            this.internalHttpServerPort = undefined;
            this.internalHttpServer.close();
            this.internalHttpServer.listen(0, this.internalHttpServerAddress = HAPConnection.internalHttpServerListenAddress());
        }
    }
    onHttpServerClose() {
        debugCon('[%s] HTTP server was closed', this.remoteAddress);
        // make sure the iOS side is closed as well
        this.close();
    }
    onHttpSocketError(err) {
        debugCon('[%s] HTTP connection error: ', this.remoteAddress, err.message);
        // onHttpSocketClose will be called next
    }
    onHttpSocketClose() {
        debugCon('[%s] HTTP connection was closed', this.remoteAddress);
        // we only support a single long-lived connection to our internal HTTP server. Since it's closed,
        // we'll need to shut it down entirely.
        this.internalHttpServer.close();
    }
    getLocalAddress(ipVersion) {
        const interfaceDetails = os.networkInterfaces()[this.networkInterface];
        if (!interfaceDetails) {
            throw new Error(`Could not find ${ipVersion} address for interface ${this.networkInterface}`);
        }
        // Find our first local IPv4 address.
        if (ipVersion === 'ipv4') {
            const ipv4Info = interfaceDetails.find(info => info.family === 'IPv4');
            if (ipv4Info) {
                return ipv4Info.address;
            }
            throw new Error(`Could not find ${ipVersion} address for interface ${this.networkInterface}.`);
        }
        let localUniqueAddress;
        for (const v6entry of interfaceDetails.filter(entry => entry.family === 'IPv6')) {
            if (!v6entry.scopeid) {
                return v6entry.address;
            }
            localUniqueAddress ??= v6entry.address;
        }
        if (localUniqueAddress) {
            return localUniqueAddress;
        }
        throw new Error(`Could not find ${ipVersion} address for interface ${this.networkInterface}`);
    }
    /**
     * The internal HTTP server must only ever be reachable locally. If no loopback interface could be detected,
     * we still bind to the IPv4 loopback address instead of letting Node.js listen on every interface.
     */
    static internalHttpServerListenAddress() {
        return getOSLoopbackAddressIfAvailable() ?? '127.0.0.1';
    }
    static getLocalNetworkInterface(socket) {
        let localAddress = socket.localAddress;
        // Grab the list of network interfaces.
        const interfaces = os.networkInterfaces();
        // Default to the first non-loopback interface we see.
        const defaultInterface = () => Object.entries(interfaces).find(([, addresses]) => addresses?.some(address => !address.internal))?.[0] ?? 'unknown';
        // No local address return our default.
        if (!localAddress) {
            return defaultInterface();
        }
        // Handle IPv4-mapped IPv6 addresses.
        localAddress = localAddress.replace(/^::ffff:/i, '');
        // Handle edge cases where we have an IPv4-mapped IPv6 address without the requisite prefix.
        if (/^::(?:\d{1,3}\.){3}\d{1,3}$/.test(localAddress)) {
            localAddress = localAddress.replace(/^::/, '');
        }
        // Handle link-local IPv6 addresses.
        localAddress = localAddress.split('%')[0];
        // Let's find an exact match using the IP.
        for (const [name, addresses] of Object.entries(interfaces)) {
            if (addresses?.some(({ address }) => address === localAddress)) {
                return name;
            }
        }
        // We couldn't find an interface to match the address from above, so we attempt to match subnets (see https://github.com/homebridge/HAP-NodeJS/issues/847).
        const family = net.isIPv4(localAddress)
            ? 'IPv4'
            : 'IPv6';
        // Let's find a match based on the subnet.
        for (const [name, addresses] of Object.entries(interfaces)) {
            if (addresses?.some(entry => entry.family === family && getNetAddress(localAddress, entry.netmask) === getNetAddress(entry.address, entry.netmask))) {
                return name;
            }
        }
        const message = `unable to determine which interface to use for socket coming from ${socket.remoteAddress}:${socket.remotePort} to ${socket.localAddress}.`;
        if (HAPConnection.unmatchedLocalAddresses.has(localAddress)) {
            debugCon(message);
        }
        else {
            HAPConnection.unmatchedLocalAddresses.add(localAddress);
            console.log(`WARNING: ${message} Using the default interface. This is only logged once per address.`);
        }
        return defaultInterface();
    }
}
//# sourceMappingURL=eventedhttp.js.map