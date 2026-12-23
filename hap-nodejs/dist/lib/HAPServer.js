import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { URL } from 'node:url';
import createDebug from 'debug';
import { consideredTrue, HAPMimeTypes, PairingStates, PairMethods, TLVValues } from '../internal-types.js';
import { errorMessage, errorStack } from './util/errors.js';
import { EventedHTTPServer, EventedHTTPServerEvent, HAPEncryption } from './util/eventedhttp.js';
import * as hapCrypto from './util/hapCrypto.js';
import { once } from './util/once.js';
import { SRPServer } from './util/srp.js';
import * as tlv from './util/tlv.js';
const debug = createDebug('HAP-NodeJS:HAPServer');
/**
 * TLV error codes for the `TLVValues.ERROR_CODE` field.
 *
 * @group HAP Accessory Server
 */
export var TLVErrorCode;
(function (TLVErrorCode) {
    // noinspection JSUnusedGlobalSymbols
    TLVErrorCode[TLVErrorCode["UNKNOWN"] = 1] = "UNKNOWN";
    TLVErrorCode[TLVErrorCode["INVALID_REQUEST"] = 2] = "INVALID_REQUEST";
    // eslint-disable-next-line ts/no-duplicate-enum-values
    TLVErrorCode[TLVErrorCode["AUTHENTICATION"] = 2] = "AUTHENTICATION";
    TLVErrorCode[TLVErrorCode["BACKOFF"] = 3] = "BACKOFF";
    TLVErrorCode[TLVErrorCode["MAX_PEERS"] = 4] = "MAX_PEERS";
    TLVErrorCode[TLVErrorCode["MAX_TRIES"] = 5] = "MAX_TRIES";
    TLVErrorCode[TLVErrorCode["UNAVAILABLE"] = 6] = "UNAVAILABLE";
    TLVErrorCode[TLVErrorCode["BUSY"] = 7] = "BUSY";
})(TLVErrorCode || (TLVErrorCode = {}));
/**
 * @group HAP Accessory Server
 */
export var HAPStatus;
(function (HAPStatus) {
    // noinspection JSUnusedGlobalSymbols
    /**
     * Success of the request.
     */
    HAPStatus[HAPStatus["SUCCESS"] = 0] = "SUCCESS";
    /**
     * The request was rejected due to insufficient privileges.
     */
    HAPStatus[HAPStatus["INSUFFICIENT_PRIVILEGES"] = -70401] = "INSUFFICIENT_PRIVILEGES";
    /**
     * Operation failed due to some communication failure with the characteristic.
     */
    HAPStatus[HAPStatus["SERVICE_COMMUNICATION_FAILURE"] = -70402] = "SERVICE_COMMUNICATION_FAILURE";
    /**
     * The resource is busy. Try again.
     */
    HAPStatus[HAPStatus["RESOURCE_BUSY"] = -70403] = "RESOURCE_BUSY";
    /**
     * Cannot write a read-only characteristic ({@link Perms.PAIRED_WRITE} not defined).
     */
    HAPStatus[HAPStatus["READ_ONLY_CHARACTERISTIC"] = -70404] = "READ_ONLY_CHARACTERISTIC";
    /**
     * Cannot read from a write-only characteristic ({@link Perms.PAIRED_READ} not defined).
     */
    HAPStatus[HAPStatus["WRITE_ONLY_CHARACTERISTIC"] = -70405] = "WRITE_ONLY_CHARACTERISTIC";
    /**
     * Event notifications are not supported for the requested characteristic ({@link Perms.NOTIFY} not defined).
     */
    HAPStatus[HAPStatus["NOTIFICATION_NOT_SUPPORTED"] = -70406] = "NOTIFICATION_NOT_SUPPORTED";
    /**
     * The device is out of resources to process the request.
     */
    HAPStatus[HAPStatus["OUT_OF_RESOURCE"] = -70407] = "OUT_OF_RESOURCE";
    /**
     * The operation timed out.
     */
    HAPStatus[HAPStatus["OPERATION_TIMED_OUT"] = -70408] = "OPERATION_TIMED_OUT";
    /**
     * The given resource does not exist.
     */
    HAPStatus[HAPStatus["RESOURCE_DOES_NOT_EXIST"] = -70409] = "RESOURCE_DOES_NOT_EXIST";
    /**
     * Received an invalid value in the given request for the given characteristic.
     */
    HAPStatus[HAPStatus["INVALID_VALUE_IN_REQUEST"] = -70410] = "INVALID_VALUE_IN_REQUEST";
    /**
     * Insufficient authorization.
     */
    HAPStatus[HAPStatus["INSUFFICIENT_AUTHORIZATION"] = -70411] = "INSUFFICIENT_AUTHORIZATION";
    /**
     * Operation not allowed in the current state.
     */
    HAPStatus[HAPStatus["NOT_ALLOWED_IN_CURRENT_STATE"] = -70412] = "NOT_ALLOWED_IN_CURRENT_STATE";
    // when adding new status codes, remember to update bounds in IsKnownHAPStatusError below
})(HAPStatus || (HAPStatus = {}));
/**
 * Determines if the given status code is a known {@link HAPStatus} error code.
 *
 * @group HAP Accessory Server
 */
export function IsKnownHAPStatusError(status) {
    return (
    // Lower bound (most negative error code)
    status >= HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE
        // Upper bound (negative error code closest to zero)
        && status <= HAPStatus.INSUFFICIENT_PRIVILEGES);
}
/**
 * Those status codes are the ones listed as appropriate for the HAP spec!
 *
 * When the response is a client error 4xx or server error 5xx, the response
 * must include a status {@link HAPStatus} property.
 *
 * When the response is a MULTI_STATUS EVERY entry in the characteristics property MUST include a status property (even success).
 *
 * @group HAP Accessory Server
 */
export var HAPHTTPCode;
(function (HAPHTTPCode) {
    // noinspection JSUnusedGlobalSymbols
    HAPHTTPCode[HAPHTTPCode["OK"] = 200] = "OK";
    HAPHTTPCode[HAPHTTPCode["NO_CONTENT"] = 204] = "NO_CONTENT";
    HAPHTTPCode[HAPHTTPCode["MULTI_STATUS"] = 207] = "MULTI_STATUS";
    // client error
    HAPHTTPCode[HAPHTTPCode["BAD_REQUEST"] = 400] = "BAD_REQUEST";
    HAPHTTPCode[HAPHTTPCode["NOT_FOUND"] = 404] = "NOT_FOUND";
    HAPHTTPCode[HAPHTTPCode["UNPROCESSABLE_ENTITY"] = 422] = "UNPROCESSABLE_ENTITY";
    // server error
    HAPHTTPCode[HAPHTTPCode["INTERNAL_SERVER_ERROR"] = 500] = "INTERNAL_SERVER_ERROR";
    HAPHTTPCode[HAPHTTPCode["SERVICE_UNAVAILABLE"] = 503] = "SERVICE_UNAVAILABLE";
})(HAPHTTPCode || (HAPHTTPCode = {}));
/**
 * When in a request is made to the pairing endpoints, and mime type is 'application/pairing+tlv8'
 * one should use the below status codes.
 *
 * @group HAP Accessory Server
 */
export var HAPPairingHTTPCode;
(function (HAPPairingHTTPCode) {
    // noinspection JSUnusedGlobalSymbols
    HAPPairingHTTPCode[HAPPairingHTTPCode["OK"] = 200] = "OK";
    HAPPairingHTTPCode[HAPPairingHTTPCode["BAD_REQUEST"] = 400] = "BAD_REQUEST";
    HAPPairingHTTPCode[HAPPairingHTTPCode["METHOD_NOT_ALLOWED"] = 405] = "METHOD_NOT_ALLOWED";
    HAPPairingHTTPCode[HAPPairingHTTPCode["TOO_MANY_REQUESTS"] = 429] = "TOO_MANY_REQUESTS";
    HAPPairingHTTPCode[HAPPairingHTTPCode["CONNECTION_AUTHORIZATION_REQUIRED"] = 470] = "CONNECTION_AUTHORIZATION_REQUIRED";
    HAPPairingHTTPCode[HAPPairingHTTPCode["INTERNAL_SERVER_ERROR"] = 500] = "INTERNAL_SERVER_ERROR";
})(HAPPairingHTTPCode || (HAPPairingHTTPCode = {}));
/**
 * @group HAP Accessory Server
 */
export var HAPServerEventTypes;
(function (HAPServerEventTypes) {
    /**
     * Emitted when the server is fully set up and ready to receive connections.
     */
    HAPServerEventTypes["LISTENING"] = "listening";
    /**
     * Emitted when a client wishes for this server to identify itself before pairing. You must call the
     * callback to respond to the client with success.
     */
    HAPServerEventTypes["IDENTIFY"] = "identify";
    HAPServerEventTypes["ADD_PAIRING"] = "add-pairing";
    HAPServerEventTypes["REMOVE_PAIRING"] = "remove-pairing";
    HAPServerEventTypes["LIST_PAIRINGS"] = "list-pairings";
    /**
     * This event is emitted when a client completes the "pairing" process and exchanges encryption keys.
     * Note that this does not mean the "Add Accessory" process in iOS has completed.
     * You must call the callback to complete the process.
     */
    HAPServerEventTypes["PAIR"] = "pair";
    /**
     * This event is emitted when a client requests the complete representation of Accessory data for
     * this Accessory (for instance, what services, characteristics, etc. are supported) and any bridged
     * Accessories in the case of a Bridge Accessory. The listener must call the provided callback function
     * when the accessory data is ready. We will automatically JSON.stringify the data.
     */
    HAPServerEventTypes["ACCESSORIES"] = "accessories";
    /**
     * This event is emitted when a client wishes to retrieve the current value of one or more characteristics.
     * The listener must call the provided callback function when the values are ready. iOS clients can typically
     * wait up to 10 seconds for this call to return. We will automatically JSON.stringify the data (which must
     * be an array) and wrap it in an object with a top-level "characteristics" property.
     */
    HAPServerEventTypes["GET_CHARACTERISTICS"] = "get-characteristics";
    /**
     * This event is emitted when a client wishes to set the current value of one or more characteristics and/or
     * subscribe to one or more events. The 'events' param is an initially-empty object, associated with the current
     * connection, on which you may store event registration keys for later processing. The listener must call
     * the provided callback when the request has been processed.
     */
    HAPServerEventTypes["SET_CHARACTERISTICS"] = "set-characteristics";
    HAPServerEventTypes["REQUEST_RESOURCE"] = "request-resource";
    HAPServerEventTypes["CONNECTION_CLOSED"] = "connection-closed";
})(HAPServerEventTypes || (HAPServerEventTypes = {}));
/**
 * The actual HAP server that iOS devices talk to.
 *
 * Notes
 * -----
 * It turns out that the IP-based version of HomeKit's HAP protocol operates over a sort of pseudo-HTTP.
 * Accessories are meant to host a TCP socket server that initially behaves exactly as an HTTP/1.1 server.
 * So iOS devices will open up a long-lived connection to this server and begin issuing HTTP requests.
 * So far, this conforms with HTTP/1.1 Keepalive. However, after the "pairing" process is complete, the
 * connection is expected to be "upgraded" to support full-packet encryption of both HTTP headers and data.
 * This encryption is NOT SSL. It is a customized ChaCha20+Poly1305 encryption layer.
 *
 * Additionally, this "HTTP Server" supports sending "event" responses at any time without warning. The iOS
 * device simply keeps the connection open after it's finished with HTTP request/response traffic, and while
 * the connection is open, the server can elect to issue "EVENT/1.0 200 OK" HTTP-style responses. These are
 * typically sent to inform the iOS device of a characteristic change for the accessory (like "Door was Unlocked").
 *
 * See {@link EventedHTTPServer} for more detail on the implementation of this protocol.
 *
 * @group HAP Accessory Server
 */
export class HAPServer extends EventEmitter {
    accessoryInfo;
    httpServer;
    /**
     * Request bodies are buffered in memory before a route handler runs. A pairing request is well below 1 KiB,
     * so a connection which hasn't gone through pair-verify gets a much lower limit than an authenticated one.
     */
    static MAX_UNAUTHENTICATED_REQUEST_BODY_SIZE = 64 * 1024;
    static MAX_REQUEST_BODY_SIZE = 1024 * 1024;
    /**
     * The longest delay a Node.js timer supports. Above it, the timer fires after 1 ms and the timed write would expire at once.
     */
    static MAX_TIMED_WRITE_TTL = 0x7FFFFFFF;
    unsuccessfulPairAttempts = 0; // after more than 100 unsuccessful attempts the server won't accept any further attempts. Will currently be reset on a reboot
    allowInsecureRequest;
    constructor(accessoryInfo) {
        super();
        this.accessoryInfo = accessoryInfo;
        this.allowInsecureRequest = false;
        // internal server that does all the actual communication
        this.httpServer = new EventedHTTPServer(() => `${accessoryInfo.displayName} ${accessoryInfo.username}`.trim());
        this.httpServer.on(EventedHTTPServerEvent.LISTENING, this.onListening.bind(this));
        this.httpServer.on(EventedHTTPServerEvent.REQUEST, this.handleRequestOnHAPConnection.bind(this));
        this.httpServer.on(EventedHTTPServerEvent.CONNECTION_CLOSED, this.handleConnectionClosed.bind(this));
    }
    listen(port = 0, host) {
        if (host === '::') {
            // this will work around "EAFNOSUPPORT: address family not supported" errors
            // on systems where IPv6 is not supported/enabled, we just use the node default then by supplying undefined
            host = undefined;
        }
        this.httpServer.listen(port, host);
    }
    stop() {
        this.httpServer.stop();
    }
    destroy() {
        this.stop();
        this.removeAllListeners();
    }
    /**
     * Removes the event registrations every connected client holds for the accessory with the given aid.
     *
     * @param aid - The accessory id of the accessory.
     * @returns the instance ids of the removed registrations, once for every connection that held one.
     */
    disableEventNotificationsForAccessory(aid) {
        return this.httpServer.disableEventNotificationsForAccessory(aid);
    }
    /**
     * Removes the event registrations every connected client holds for a characteristic which does not exist anymore.
     *
     * @param exists - Tells if the characteristic with the given ids still exists.
     * @returns the removed registrations as `<aid>.<iid>`, once for every connection that held one.
     */
    disableStaleEventNotifications(exists) {
        return this.httpServer.disableStaleEventNotifications(exists);
    }
    /**
     * Send an event notification for the given characteristic and changed value to all connected clients.
     * If `originator` is specified, the given {@link HAPConnection} will be excluded from the broadcast.
     *
     * @param aid - The accessory id of the updated characteristic.
     * @param iid - The instance id of the updated characteristic.
     * @param value - The newly set value of the characteristic.
     * @param originator - If specified, the connection will not get an event message.
     * @param immediateDelivery - The HAP spec requires some characteristics to be delivered immediately.
     * Namely, for the {@link Characteristic.ButtonEvent} and the {@link Characteristic.ProgrammableSwitchEvent} characteristics.
     */
    sendEventNotifications(aid, iid, value, originator, immediateDelivery) {
        try {
            this.httpServer.broadcastEvent(aid, iid, value, originator, immediateDelivery);
        }
        catch (error) {
            console.warn(`[${this.accessoryInfo.username}] Error when sending event notifications: ${errorMessage(error)}`);
        }
    }
    onListening(port, hostname) {
        this.emit(HAPServerEventTypes.LISTENING, port, hostname);
    }
    // Called when an HTTP request was detected.
    handleRequestOnHAPConnection(connection, request, response) {
        debug('[%s] HAP Request: %s %s', this.accessoryInfo.username, request.method, request.url);
        const maxBodySize = connection.isAuthenticated() || this.allowInsecureRequest
            ? HAPServer.MAX_REQUEST_BODY_SIZE
            : HAPServer.MAX_UNAUTHENTICATED_REQUEST_BODY_SIZE;
        const buffers = [];
        let bodySize = 0;
        let bodyTooLarge = false;
        request.on('data', (data) => {
            if (bodyTooLarge) {
                return;
            }
            bodySize += data.length;
            if (bodySize > maxBodySize) {
                bodyTooLarge = true;
                buffers.length = 0;
                debug('[%s] Rejecting request %s as its body exceeds %d bytes', this.accessoryInfo.username, request.url, maxBodySize);
                // closing the connection stops the client from sending the rest of the body
                response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON, 'Connection': 'close' });
                response.end(JSON.stringify({ status: HAPStatus.OUT_OF_RESOURCE }));
                return;
            }
            buffers.push(data);
        });
        request.on('end', () => {
            if (bodyTooLarge) {
                return;
            }
            let url;
            try {
                url = new URL(request.url, 'http://hap-nodejs.local'); // parse the url (query strings etc)
            }
            catch {
                // e.g. "//[" parses as an invalid host. this runs in an event listener, so a throw here would crash the process
                debug('[%s] Received request with an invalid url: %s', this.accessoryInfo.username, request.url);
                response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
                return;
            }
            const handler = this.getHandler(url);
            if (!handler) {
                debug('[%s] WARNING: Handler for %s not implemented', this.accessoryInfo.username, request.url);
                response.writeHead(HAPHTTPCode.NOT_FOUND, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.RESOURCE_DOES_NOT_EXIST }));
            }
            else {
                const data = Buffer.concat(buffers);
                try {
                    handler(connection, url, request, data, response);
                }
                catch (error) {
                    debug('[%s] Error executing route handler: %s', this.accessoryInfo.username, errorStack(error) ?? errorMessage(error));
                    response.writeHead(HAPHTTPCode.INTERNAL_SERVER_ERROR, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                    response.end(JSON.stringify({ status: HAPStatus.RESOURCE_BUSY })); // resource busy try again, does somehow fit?
                }
            }
        });
    }
    handleConnectionClosed(connection) {
        this.emit(HAPServerEventTypes.CONNECTION_CLOSED, connection);
    }
    getHandler(url) {
        switch (url.pathname.toLowerCase()) {
            case '/identify':
                return this.handleIdentifyRequest.bind(this);
            case '/pair-setup':
                return this.handlePairSetup.bind(this);
            case '/pair-verify':
                return this.handlePairVerify.bind(this);
            case '/pairings':
                return this.handlePairings.bind(this);
            case '/accessories':
                return this.handleAccessories.bind(this);
            case '/characteristics':
                return this.handleCharacteristics.bind(this);
            case '/prepare':
                return this.handlePrepareWrite.bind(this);
            case '/resource':
                return this.handleResource.bind(this);
            default:
                return undefined;
        }
    }
    /**
     * UNPAIRED Accessory identification.
     */
    handleIdentifyRequest(_connection, _url, _request, _data, response) {
        // POST body is empty
        if (this.accessoryInfo.paired() && !this.allowInsecureRequest) {
            response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
            response.end(JSON.stringify({ status: HAPStatus.INSUFFICIENT_PRIVILEGES }));
            return;
        }
        this.emit(HAPServerEventTypes.IDENTIFY, once((err) => {
            if (!err) {
                debug('[%s] Identification success', this.accessoryInfo.username);
                response.writeHead(HAPHTTPCode.NO_CONTENT);
                response.end();
            }
            else {
                debug('[%s] Identification error: %s', this.accessoryInfo.username, err.message);
                response.writeHead(HAPHTTPCode.INTERNAL_SERVER_ERROR, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.RESOURCE_BUSY }));
            }
        }));
    }
    handlePairSetup(connection, _url, _request, data, response) {
        // Can only be directly paired with one iOS device
        if (!this.allowInsecureRequest && this.accessoryInfo.paired()) {
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNAVAILABLE));
            return;
        }
        if (this.unsuccessfulPairAttempts > 100) {
            debug('[%s] Reached maximum amount of unsuccessful pair attempts!', this.accessoryInfo.username);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.MAX_TRIES));
            return;
        }
        let tlvData;
        try {
            tlvData = tlv.decode(data);
        }
        catch (error) {
            debug('[%s] Pair-Setup: failed to decode TLV request: %s', this.accessoryInfo.username, errorMessage(error));
            response.writeHead(HAPPairingHTTPCode.BAD_REQUEST, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        if (!tlvData[TLVValues.SEQUENCE_NUM]?.length) {
            response.writeHead(HAPPairingHTTPCode.BAD_REQUEST, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        const sequence = tlvData[TLVValues.SEQUENCE_NUM][0]; // value is single byte with sequence number
        if (sequence === PairingStates.M1 && !connection._pairSetupState) {
            this.handlePairSetupM1(connection, response);
        }
        else if (sequence === PairingStates.M3 && connection._pairSetupState === PairingStates.M2) {
            this.handlePairSetupM3(connection, response, tlvData);
        }
        else if (sequence === PairingStates.M5 && connection._pairSetupState === PairingStates.M4) {
            this.handlePairSetupM5(connection, response, tlvData);
        }
        else {
            // Invalid state/sequence number
            response.writeHead(HAPPairingHTTPCode.BAD_REQUEST, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, sequence + 1, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
        }
    }
    /**
     * Ends a pair-setup on the connection, whether it worked or not. The SRP session holds the verifier of the setup
     * code and the shared key, so it is dropped here rather than kept for as long as the connection stays open.
     */
    static endPairSetup(connection) {
        connection._pairSetupState = undefined;
        connection.srpServer = undefined;
    }
    handlePairSetupM1(connection, response) {
        debug('[%s] Pair step 1/5', this.accessoryInfo.username);
        const salt = crypto.randomBytes(16);
        let srpServer;
        try {
            srpServer = new SRPServer(salt, Buffer.from('Pair-Setup'), Buffer.from(this.accessoryInfo.pincode), crypto.randomBytes(32));
        }
        catch (error) {
            debug('[%s] Error occurred when generating srp key: %s', this.accessoryInfo.username, errorMessage(error));
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        // attach it to the current TCP session
        connection.srpServer = srpServer;
        response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
        response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M2, TLVValues.SALT, salt, TLVValues.PUBLIC_KEY, srpServer.computeB()));
        connection._pairSetupState = PairingStates.M2;
    }
    handlePairSetupM3(connection, response, tlvData) {
        debug('[%s] Pair step 2/5', this.accessoryInfo.username);
        const A = tlvData[TLVValues.PUBLIC_KEY]; // "A is a public key that exists only for a single login session."
        const M1 = tlvData[TLVValues.PASSWORD_PROOF]; // "M1 is the proof that you actually know your own password."
        // pull the SRP server we created in handlePairSetupM1 out of the current session
        const srpServer = connection.srpServer;
        try {
            if (!A || !M1) {
                throw new Error('the public key or the proof is missing');
            }
            srpServer.setA(A); // throws for a key the SRP exchange cannot use, like one of only zero bytes
        }
        catch (err) {
            debug('[%s] M3: Invalid request: %s', this.accessoryInfo.username, errorMessage(err));
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M4, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            HAPServer.endPairSetup(connection);
            return;
        }
        try {
            srpServer.checkM1(M1);
        }
        catch (err) {
            // most likely the client supplied an incorrect pincode.
            this.unsuccessfulPairAttempts++;
            debug('[%s] Error while checking pincode: %s', this.accessoryInfo.username, errorMessage(err));
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M4, TLVValues.ERROR_CODE, TLVErrorCode.AUTHENTICATION));
            HAPServer.endPairSetup(connection);
            return;
        }
        // "M2 is the proof that the server actually knows your password."
        const M2 = srpServer.computeM2();
        response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
        response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M4, TLVValues.PASSWORD_PROOF, M2));
        connection._pairSetupState = PairingStates.M4;
    }
    handlePairSetupM5(connection, response, tlvData) {
        debug('[%s] Pair step 3/5', this.accessoryInfo.username);
        // pull the SRP server we created in handlePairSetupM1 out of the current session
        const srpServer = connection.srpServer;
        const encryptedData = tlvData[TLVValues.ENCRYPTED_DATA];
        if (!encryptedData || encryptedData.length < 16) {
            debug('[%s] M5: Encrypted data missing or too short', this.accessoryInfo.username);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M6, TLVValues.ERROR_CODE, TLVErrorCode.AUTHENTICATION));
            HAPServer.endPairSetup(connection);
            return;
        }
        const messageData = Buffer.alloc(encryptedData.length - 16);
        const authTagData = Buffer.alloc(16);
        encryptedData.copy(messageData, 0, 0, encryptedData.length - 16);
        encryptedData.copy(authTagData, 0, encryptedData.length - 16, encryptedData.length);
        const S_private = srpServer.computeK();
        const encSalt = Buffer.from('Pair-Setup-Encrypt-Salt');
        const encInfo = Buffer.from('Pair-Setup-Encrypt-Info');
        const outputKey = hapCrypto.HKDF('sha512', encSalt, S_private, encInfo, 32);
        let plaintext;
        try {
            plaintext = hapCrypto.chacha20_poly1305_decryptAndVerify(outputKey, Buffer.from('PS-Msg05'), null, messageData, authTagData);
        }
        catch (error) {
            debug('[%s] Error while decrypting and verifying M5 subTlv: %s', this.accessoryInfo.username, error);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M6, TLVValues.ERROR_CODE, TLVErrorCode.AUTHENTICATION));
            HAPServer.endPairSetup(connection);
            return;
        }
        // decode the client payload and pass it on to the next step
        let M5Packet;
        try {
            M5Packet = tlv.decode(plaintext);
        }
        catch (error) {
            debug('[%s] M5: Failed to decode decrypted TLV payload: %s', this.accessoryInfo.username, errorMessage(error));
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M6, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            HAPServer.endPairSetup(connection);
            return;
        }
        const clientUsername = M5Packet[TLVValues.USERNAME];
        const clientLTPK = M5Packet[TLVValues.PUBLIC_KEY];
        const clientProof = M5Packet[TLVValues.PROOF];
        if (!clientUsername || !clientLTPK || !clientProof) {
            debug('[%s] M5: Missing required TLV fields in decrypted payload', this.accessoryInfo.username);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M6, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            HAPServer.endPairSetup(connection);
            return;
        }
        this.handlePairSetupM5_2(connection, response, clientUsername, clientLTPK, clientProof, outputKey);
    }
    // M5-2
    handlePairSetupM5_2(connection, response, clientUsername, clientLTPK, clientProof, hkdfEncKey) {
        debug('[%s] Pair step 4/5', this.accessoryInfo.username);
        const S_private = connection.srpServer.computeK();
        const controllerSalt = Buffer.from('Pair-Setup-Controller-Sign-Salt');
        const controllerInfo = Buffer.from('Pair-Setup-Controller-Sign-Info');
        const outputKey = hapCrypto.HKDF('sha512', controllerSalt, S_private, controllerInfo, 32);
        const completeData = Buffer.concat([outputKey, clientUsername, clientLTPK]);
        if (!hapCrypto.ed25519Verify(completeData, clientProof, clientLTPK)) {
            debug('[%s] Invalid signature', this.accessoryInfo.username);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M6, TLVValues.ERROR_CODE, TLVErrorCode.AUTHENTICATION));
            HAPServer.endPairSetup(connection);
            return;
        }
        this.handlePairSetupM5_3(connection, response, clientUsername, clientLTPK, hkdfEncKey);
    }
    // M5 - F + M6
    handlePairSetupM5_3(connection, response, clientUsername, clientLTPK, hkdfEncKey) {
        debug('[%s] Pair step 5/5', this.accessoryInfo.username);
        const S_private = connection.srpServer.computeK();
        const accessorySalt = Buffer.from('Pair-Setup-Accessory-Sign-Salt');
        const accessoryInfo = Buffer.from('Pair-Setup-Accessory-Sign-Info');
        const outputKey = hapCrypto.HKDF('sha512', accessorySalt, S_private, accessoryInfo, 32);
        const serverLTPK = this.accessoryInfo.signPk;
        const usernameData = Buffer.from(this.accessoryInfo.username);
        const material = Buffer.concat([outputKey, usernameData, serverLTPK]);
        const privateKey = Buffer.from(this.accessoryInfo.signSk);
        const serverProof = hapCrypto.ed25519Sign(material, privateKey);
        const message = tlv.encode(TLVValues.USERNAME, usernameData, TLVValues.PUBLIC_KEY, serverLTPK, TLVValues.PROOF, serverProof);
        const encrypted = hapCrypto.chacha20_poly1305_encryptAndSeal(hkdfEncKey, Buffer.from('PS-Msg06'), null, message);
        // finally, notify listeners that we have been paired with a client
        this.emit(HAPServerEventTypes.PAIR, clientUsername.toString(), clientLTPK, once((err) => {
            if (err) {
                debug('[%s] Error adding pairing info: %s', this.accessoryInfo.username, err.message);
                response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
                response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M6, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
                HAPServer.endPairSetup(connection);
                return;
            }
            // send final pairing response to client
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M6, TLVValues.ENCRYPTED_DATA, Buffer.concat([encrypted.ciphertext, encrypted.authTag])));
            HAPServer.endPairSetup(connection);
        }));
    }
    handlePairVerify(connection, _url, _request, data, response) {
        let tlvData;
        try {
            tlvData = tlv.decode(data);
        }
        catch (error) {
            debug('[%s] Pair-Verify: failed to decode TLV request: %s', this.accessoryInfo.username, errorMessage(error));
            response.writeHead(HAPPairingHTTPCode.BAD_REQUEST, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        if (!tlvData[TLVValues.SEQUENCE_NUM]?.length) {
            response.writeHead(HAPPairingHTTPCode.BAD_REQUEST, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        const sequence = tlvData[TLVValues.SEQUENCE_NUM][0]; // value is single byte with sequence number
        if (connection.isAuthenticated()) {
            // M1 would replace the session keys of this connection with empty ones: it would keep counting as
            // authenticated while accepting and sending plaintext
            debug('[%s] Pair-Verify: rejecting pair-verify on an already verified connection', this.accessoryInfo.username);
            response.writeHead(HAPPairingHTTPCode.BAD_REQUEST, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, sequence + 1, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        if (sequence === PairingStates.M1) {
            this.handlePairVerifyM1(connection, response, tlvData);
        }
        else if (sequence === PairingStates.M3 && connection._pairVerifyState === PairingStates.M2) {
            this.handlePairVerifyM3(connection, response, tlvData);
        }
        else {
            // Invalid state/sequence number
            response.writeHead(HAPPairingHTTPCode.BAD_REQUEST, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, sequence + 1, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
        }
    }
    handlePairVerifyM1(connection, response, tlvData) {
        debug('[%s] Pair verify step 1/2', this.accessoryInfo.username);
        const clientPublicKey = tlvData[TLVValues.PUBLIC_KEY]; // Buffer
        if (!clientPublicKey || clientPublicKey.length !== 32) {
            debug('[%s] M1: The Curve25519 public key is missing or does not have 32 bytes', this.accessoryInfo.username);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            connection._pairVerifyState = undefined;
            return;
        }
        // generate new encryption keys for this session
        const keyPair = hapCrypto.generateCurve25519KeyPair();
        const secretKey = Buffer.from(keyPair.secretKey);
        const publicKey = Buffer.from(keyPair.publicKey);
        const sharedSec = Buffer.from(hapCrypto.generateCurve25519SharedSecKey(secretKey, clientPublicKey));
        const usernameData = Buffer.from(this.accessoryInfo.username);
        const material = Buffer.concat([publicKey, usernameData, clientPublicKey]);
        const privateKey = Buffer.from(this.accessoryInfo.signSk);
        const serverProof = hapCrypto.ed25519Sign(material, privateKey);
        const encSalt = Buffer.from('Pair-Verify-Encrypt-Salt');
        const encInfo = Buffer.from('Pair-Verify-Encrypt-Info');
        const outputKey = hapCrypto.HKDF('sha512', encSalt, sharedSec, encInfo, 32).subarray(0, 32);
        connection.encryption = new HAPEncryption(clientPublicKey, secretKey, publicKey, sharedSec, outputKey);
        // compose the response data in TLV format
        const message = tlv.encode(TLVValues.USERNAME, usernameData, TLVValues.PROOF, serverProof);
        const encrypted = hapCrypto.chacha20_poly1305_encryptAndSeal(outputKey, Buffer.from('PV-Msg02'), null, message);
        response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
        response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M2, TLVValues.ENCRYPTED_DATA, Buffer.concat([encrypted.ciphertext, encrypted.authTag]), TLVValues.PUBLIC_KEY, publicKey));
        connection._pairVerifyState = PairingStates.M2;
    }
    handlePairVerifyM3(connection, response, objects) {
        debug('[%s] Pair verify step 2/2', this.accessoryInfo.username);
        const encryptedData = objects[TLVValues.ENCRYPTED_DATA];
        if (!encryptedData || encryptedData.length < 16) {
            debug('[%s] M3: Encrypted data missing or too short', this.accessoryInfo.username);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M4, TLVValues.ERROR_CODE, TLVErrorCode.AUTHENTICATION));
            connection._pairVerifyState = undefined;
            return;
        }
        const messageData = Buffer.alloc(encryptedData.length - 16);
        const authTagData = Buffer.alloc(16);
        encryptedData.copy(messageData, 0, 0, encryptedData.length - 16);
        encryptedData.copy(authTagData, 0, encryptedData.length - 16, encryptedData.length);
        // instance of HAPEncryption (created in handlePairVerifyM1)
        const enc = connection.encryption;
        let plaintext;
        try {
            plaintext = hapCrypto.chacha20_poly1305_decryptAndVerify(enc.hkdfPairEncryptionKey, Buffer.from('PV-Msg03'), null, messageData, authTagData);
        }
        catch (error) {
            debug('[%s] M3: Failed to decrypt and/or verify: %s', this.accessoryInfo.username, error);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M4, TLVValues.ERROR_CODE, TLVErrorCode.AUTHENTICATION));
            connection._pairVerifyState = undefined;
            return;
        }
        let decoded;
        try {
            decoded = tlv.decode(plaintext);
        }
        catch (error) {
            debug('[%s] M3: Failed to decode decrypted TLV payload: %s', this.accessoryInfo.username, errorMessage(error));
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M4, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            connection._pairVerifyState = undefined;
            return;
        }
        const clientUsername = decoded[TLVValues.USERNAME];
        const proof = decoded[TLVValues.PROOF];
        if (!clientUsername || !proof) {
            debug('[%s] M3: Missing required TLV fields in decrypted payload', this.accessoryInfo.username);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M4, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            connection._pairVerifyState = undefined;
            return;
        }
        const material = Buffer.concat([enc.clientPublicKey, clientUsername, enc.publicKey]);
        // since we're paired, we should have the public key stored for this client
        const clientPublicKey = this.accessoryInfo.getClientPublicKey(clientUsername.toString());
        // if we're not actually paired, then there's nothing to verify - this client thinks it's paired with us, but we
        // disagree. Respond with invalid request (seems to match HomeKit Accessory Simulator behavior)
        if (!clientPublicKey) {
            debug('[%s] Client %s attempting to verify, but we are not paired; rejecting client', this.accessoryInfo.username, clientUsername);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M4, TLVValues.ERROR_CODE, TLVErrorCode.AUTHENTICATION));
            connection._pairVerifyState = undefined;
            return;
        }
        if (!hapCrypto.ed25519Verify(material, proof, clientPublicKey)) {
            debug('[%s] Client %s provided an invalid signature', this.accessoryInfo.username, clientUsername);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M4, TLVValues.ERROR_CODE, TLVErrorCode.AUTHENTICATION));
            connection._pairVerifyState = undefined;
            return;
        }
        debug('[%s] Client %s verification complete', this.accessoryInfo.username, clientUsername);
        response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
        response.end(tlv.encode(TLVValues.SEQUENCE_NUM, PairingStates.M4));
        // now that the client has been verified, we must "upgrade" our pseudo-HTTP connection to include
        // TCP-level encryption. We'll do this by adding some more encryption vars to the session, and using them
        // in future calls to encrypt and decrypt of the HAPConnection.
        const encSalt = Buffer.from('Control-Salt');
        const infoRead = Buffer.from('Control-Read-Encryption-Key');
        const infoWrite = Buffer.from('Control-Write-Encryption-Key');
        enc.accessoryToControllerKey = hapCrypto.HKDF('sha512', encSalt, enc.sharedSecret, infoRead, 32);
        enc.controllerToAccessoryKey = hapCrypto.HKDF('sha512', encSalt, enc.sharedSecret, infoWrite, 32);
        // Our connection is now completely set up.
        connection.connectionAuthenticated(clientUsername.toString());
        connection._pairVerifyState = undefined;
    }
    handlePairings(connection, _url, _request, data, response) {
        // Only accept a /pairings request if there is a secure session
        if (!this.allowInsecureRequest && !connection.isAuthenticated()) {
            response.writeHead(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED, { 'Content-Type': HAPMimeTypes.HAP_JSON });
            response.end(JSON.stringify({ status: HAPStatus.INSUFFICIENT_PRIVILEGES }));
            return;
        }
        let objects;
        try {
            objects = tlv.decode(data);
        }
        catch (error) {
            debug('[%s] Pairings: failed to decode TLV request: %s', this.accessoryInfo.username, errorMessage(error));
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        if (!objects[TLVValues.METHOD]?.length || !objects[TLVValues.STATE]?.length) {
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        const method = objects[TLVValues.METHOD][0]; // value is single byte with request type
        const state = objects[TLVValues.STATE][0];
        if (state !== PairingStates.M1) {
            debug('[%s] Pairings: received unexpected state %d', this.accessoryInfo.username, state);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
            return;
        }
        if (method === PairMethods.ADD_PAIRING) {
            // an empty or unknown permission would be stored as it is: an admin given one stops counting as admin, and the stored
            // value makes every later LIST_PAIRINGS fail. A controller's long-term public key is an Ed25519 key of 32 bytes.
            // 0 and 1 are PermissionTypes.USER and ADMIN (a type import only: AccessoryInfo loads Accessory, which loads this file)
            const permissionsValue = objects[TLVValues.PERMISSIONS];
            if (!objects[TLVValues.IDENTIFIER] || objects[TLVValues.PUBLIC_KEY]?.length !== 32 || permissionsValue?.length !== 1
                || permissionsValue[0] > 1) {
                response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
                response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
                return;
            }
            const identifier = objects[TLVValues.IDENTIFIER].toString();
            const publicKey = objects[TLVValues.PUBLIC_KEY];
            const permissions = objects[TLVValues.PERMISSIONS][0];
            this.emit(HAPServerEventTypes.ADD_PAIRING, connection, identifier, publicKey, permissions, once((error) => {
                if (error > 0) {
                    debug('[%s] Pairings: failed ADD_PAIRING with code %d', this.accessoryInfo.username, error);
                    response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
                    response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, error));
                    return;
                }
                response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
                response.end(tlv.encode(TLVValues.STATE, PairingStates.M2));
                debug('[%s] Pairings: successfully executed ADD_PAIRING', this.accessoryInfo.username);
            }));
        }
        else if (method === PairMethods.REMOVE_PAIRING) {
            if (!objects[TLVValues.IDENTIFIER]) {
                response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
                response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
                return;
            }
            const identifier = objects[TLVValues.IDENTIFIER].toString();
            this.emit(HAPServerEventTypes.REMOVE_PAIRING, connection, identifier, once((error) => {
                if (error > 0) {
                    debug('[%s] Pairings: failed REMOVE_PAIRING with code %d', this.accessoryInfo.username, error);
                    response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
                    response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, error));
                    return;
                }
                response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
                response.end(tlv.encode(TLVValues.STATE, PairingStates.M2));
                debug('[%s] Pairings: successfully executed REMOVE_PAIRING', this.accessoryInfo.username);
            }));
        }
        else if (method === PairMethods.LIST_PAIRINGS) {
            this.emit(HAPServerEventTypes.LIST_PAIRINGS, connection, once((error, data) => {
                if (error > 0) {
                    debug('[%s] Pairings: failed LIST_PAIRINGS with code %d', this.accessoryInfo.username, error);
                    response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
                    response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, error));
                    return;
                }
                const tlvList = [];
                for (const [index, value] of data.entries()) {
                    if (index > 0) {
                        tlvList.push(TLVValues.SEPARATOR, Buffer.alloc(0));
                    }
                    tlvList.push(TLVValues.IDENTIFIER, value.username, TLVValues.PUBLIC_KEY, value.publicKey, TLVValues.PERMISSIONS, value.permission);
                }
                const list = tlv.encode(TLVValues.STATE, PairingStates.M2, ...tlvList);
                response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': HAPMimeTypes.PAIRING_TLV8 });
                response.end(list);
                debug('[%s] Pairings: successfully executed LIST_PAIRINGS', this.accessoryInfo.username);
            }));
        }
        else {
            debug('[%s] Pairings: received unsupported method %d', this.accessoryInfo.username, method);
            response.writeHead(HAPPairingHTTPCode.OK, { 'Content-Type': 'application/pairing+tlv8' });
            response.end(tlv.encode(TLVValues.STATE, PairingStates.M2, TLVValues.ERROR_CODE, TLVErrorCode.UNKNOWN));
        }
    }
    handleAccessories(connection, _url, _request, _data, response) {
        if (!this.allowInsecureRequest && !connection.isAuthenticated()) {
            response.writeHead(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED, { 'Content-Type': HAPMimeTypes.HAP_JSON });
            response.end(JSON.stringify({ status: HAPStatus.INSUFFICIENT_PRIVILEGES }));
            return;
        }
        // call out to listeners to retrieve the latest accessories JSON
        this.emit(HAPServerEventTypes.ACCESSORIES, connection, once((error, result) => {
            if (error) {
                response.writeHead(error.httpCode, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: error.status }));
            }
            else {
                response.writeHead(HAPHTTPCode.OK, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify(result));
            }
        }));
    }
    handleCharacteristics(connection, url, request, data, response) {
        if (!this.allowInsecureRequest && !connection.isAuthenticated()) {
            response.writeHead(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED, { 'Content-Type': HAPMimeTypes.HAP_JSON });
            response.end(JSON.stringify({ status: HAPStatus.INSUFFICIENT_PRIVILEGES }));
            return;
        }
        if (request.method === 'GET') {
            const searchParams = url.searchParams;
            const idParam = searchParams.get('id');
            if (!idParam) {
                response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
                return;
            }
            const ids = [];
            for (const entry of idParam.split(',')) { // ["1.9","2.14"]
                const split = entry.split('.'); // ["1","9"]
                if (split.length !== 2 || !/^\d+$/.test(split[0]) || !/^\d+$/.test(split[1])) {
                    response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                    response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
                    return;
                }
                ids.push({
                    aid: parseInt(split[0], 10), // accessory id
                    iid: parseInt(split[1], 10), // (characteristic) instance id
                });
            }
            const readRequest = {
                ids,
                includeMeta: consideredTrue(searchParams.get('meta')),
                includePerms: consideredTrue(searchParams.get('perms')),
                includeType: consideredTrue(searchParams.get('type')),
                includeEvent: consideredTrue(searchParams.get('ev')),
            };
            this.emit(HAPServerEventTypes.GET_CHARACTERISTICS, connection, readRequest, once((error, readResponse) => {
                if (error) {
                    response.writeHead(error.httpCode, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                    response.end(JSON.stringify({ status: error.status }));
                    return;
                }
                const characteristics = readResponse.characteristics;
                let errorOccurred = false; // determine if we send a 207 Multi-Status
                for (const data of characteristics) {
                    if (data.status) {
                        errorOccurred = true;
                        break;
                    }
                }
                if (errorOccurred) { // on a 207 Multi-Status EVERY characteristic MUST include a status property
                    for (const data of characteristics) {
                        if (!data.status) { // a status is undefined if the request was successful
                            data.status = HAPStatus.SUCCESS; // a value of zero indicates success
                        }
                    }
                }
                // 207 "multi-status" is returned when an error occurs reading a characteristic. otherwise 200 is returned
                response.writeHead(errorOccurred ? HAPHTTPCode.MULTI_STATUS : HAPHTTPCode.OK, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ characteristics }));
            }));
        }
        else if (request.method === 'PUT') {
            if (!connection.isAuthenticated()) {
                const authorization = request.headers?.authorization;
                const authorizationBuffer = authorization
                    ? Buffer.from(authorization)
                    : undefined;
                const pincodeBuffer = Buffer.from(this.accessoryInfo.pincode);
                if (!authorizationBuffer
                    || authorizationBuffer.length !== pincodeBuffer.length
                    || !crypto.timingSafeEqual(authorizationBuffer, pincodeBuffer)) {
                    response.writeHead(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                    response.end(JSON.stringify({ status: HAPStatus.INSUFFICIENT_PRIVILEGES }));
                    return;
                }
            }
            const writeRequest = parseJsonObject(data);
            if (!writeRequest || !Array.isArray(writeRequest.characteristics)) {
                response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
                return;
            }
            this.emit(HAPServerEventTypes.SET_CHARACTERISTICS, connection, writeRequest, once((error, writeResponse) => {
                if (error) {
                    response.writeHead(error.httpCode, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                    response.end(JSON.stringify({ status: error.status }));
                    return;
                }
                const characteristics = writeResponse.characteristics;
                let multiStatus = false;
                for (const data of characteristics) {
                    if (data.status || data.value !== undefined) {
                        // also send multiStatus on write response requests
                        multiStatus = true;
                        break;
                    }
                }
                if (multiStatus) {
                    // 207 is "multi-status" since HomeKit may be setting multiple things and any one can fail independently
                    response.writeHead(HAPHTTPCode.MULTI_STATUS, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                    response.end(JSON.stringify({ characteristics }));
                }
                else {
                    // if everything went fine send 204 no content response
                    response.writeHead(HAPHTTPCode.NO_CONTENT);
                    response.end();
                }
            }));
        }
        else {
            response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON }); // method not allowed
            response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
        }
    }
    handlePrepareWrite(connection, _url, request, data, response) {
        if (!this.allowInsecureRequest && !connection.isAuthenticated()) {
            response.writeHead(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED, { 'Content-Type': HAPMimeTypes.HAP_JSON });
            response.end(JSON.stringify({ status: HAPStatus.INSUFFICIENT_PRIVILEGES }));
            return;
        }
        if (request.method === 'PUT') {
            const prepareRequest = parseJsonObject(data);
            if (!prepareRequest) {
                response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
                return;
            }
            const ttl = prepareRequest.ttl;
            // the pid is a number picked at random by the controller, so 0 is as good as any other
            if (typeof prepareRequest.pid === 'number' && typeof ttl === 'number' && ttl > 0 && ttl <= HAPServer.MAX_TIMED_WRITE_TTL) {
                debug('[%s] Received prepare write request with pid %d and ttl %d', this.accessoryInfo.username, prepareRequest.pid, prepareRequest.ttl);
                if (connection.timedWriteTimeout) { // clear any currently existing timeouts
                    clearTimeout(connection.timedWriteTimeout);
                }
                connection.timedWritePid = prepareRequest.pid;
                connection.timedWriteTimeout = setTimeout(() => {
                    debug('[%s] Timed write request timed out for pid %d', this.accessoryInfo.username, prepareRequest.pid);
                    connection.timedWritePid = undefined;
                    connection.timedWriteTimeout = undefined;
                }, ttl);
                connection.timedWriteTimeout.unref(); // the HAPConnection clears it when it closes
                response.writeHead(HAPHTTPCode.OK, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.SUCCESS }));
            }
            else {
                response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
            }
        }
        else {
            response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
            response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
        }
    }
    handleResource(connection, _url, request, data, response) {
        if (!connection.isAuthenticated()) {
            const authorization = request.headers?.authorization;
            const authorizationBuffer = authorization
                ? Buffer.from(authorization)
                : undefined;
            const pincodeBuffer = Buffer.from(this.accessoryInfo.pincode);
            if (!(this.allowInsecureRequest && authorizationBuffer
                && authorizationBuffer.length === pincodeBuffer.length
                && crypto.timingSafeEqual(authorizationBuffer, pincodeBuffer))) {
                response.writeHead(HAPPairingHTTPCode.CONNECTION_AUTHORIZATION_REQUIRED, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.INSUFFICIENT_PRIVILEGES }));
                return;
            }
        }
        if (request.method === 'POST') {
            const resourceRequest = parseJsonObject(data);
            if (!resourceRequest) {
                response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
                return;
            }
            // call out to listeners to retrieve the resource, snapshot only right now
            this.emit(HAPServerEventTypes.REQUEST_RESOURCE, resourceRequest, once((error, resource) => {
                if (error) {
                    response.writeHead(error.httpCode, { 'Content-Type': HAPMimeTypes.HAP_JSON });
                    response.end(JSON.stringify({ status: error.status }));
                }
                else {
                    response.writeHead(HAPHTTPCode.OK, { 'Content-Type': HAPMimeTypes.IMAGE_JPEG });
                    response.end(resource);
                }
            }), connection);
        }
        else {
            response.writeHead(HAPHTTPCode.BAD_REQUEST, { 'Content-Type': HAPMimeTypes.HAP_JSON }); // method not allowed
            response.end(JSON.stringify({ status: HAPStatus.INVALID_VALUE_IN_REQUEST }));
        }
    }
}
/**
 * Parses a request body which must be a JSON object.
 *
 * @returns undefined for an empty body, for malformed JSON and for JSON that is not an object (e.g. `null` or an array).
 */
function parseJsonObject(data) {
    try {
        const parsed = JSON.parse(data.toString('utf8'));
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? parsed
            : undefined;
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=HAPServer.js.map