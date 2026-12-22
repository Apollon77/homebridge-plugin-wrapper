import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Characteristic } from '../Characteristic.js';
import { Service } from '../Service.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import * as tlv from '../util/tlv.js';
var NFCAccessSupportedConfigurationTypes;
(function (NFCAccessSupportedConfigurationTypes) {
    NFCAccessSupportedConfigurationTypes[NFCAccessSupportedConfigurationTypes["MAXIMUM_ISSUER_KEYS"] = 1] = "MAXIMUM_ISSUER_KEYS";
    NFCAccessSupportedConfigurationTypes[NFCAccessSupportedConfigurationTypes["MAXIMUM_SUSPENDED_DEVICE_CREDENTIAL_KEYS"] = 2] = "MAXIMUM_SUSPENDED_DEVICE_CREDENTIAL_KEYS";
})(NFCAccessSupportedConfigurationTypes || (NFCAccessSupportedConfigurationTypes = {}));
var NFCAccessControlTypes;
(function (NFCAccessControlTypes) {
    NFCAccessControlTypes[NFCAccessControlTypes["OPERATION_TYPE"] = 1] = "OPERATION_TYPE";
    NFCAccessControlTypes[NFCAccessControlTypes["ISSUER_KEY_REQUEST"] = 2] = "ISSUER_KEY_REQUEST";
    NFCAccessControlTypes[NFCAccessControlTypes["ISSUER_KEY_RESPONSE"] = 3] = "ISSUER_KEY_RESPONSE";
    NFCAccessControlTypes[NFCAccessControlTypes["DEVICE_CREDENTIAL_KEY_REQUEST"] = 4] = "DEVICE_CREDENTIAL_KEY_REQUEST";
    NFCAccessControlTypes[NFCAccessControlTypes["DEVICE_CREDENTIAL_KEY_RESPONSE"] = 5] = "DEVICE_CREDENTIAL_KEY_RESPONSE";
    NFCAccessControlTypes[NFCAccessControlTypes["READER_KEY_REQUEST"] = 6] = "READER_KEY_REQUEST";
    NFCAccessControlTypes[NFCAccessControlTypes["READER_KEY_RESPONSE"] = 7] = "READER_KEY_RESPONSE";
})(NFCAccessControlTypes || (NFCAccessControlTypes = {}));
var IssuerKeyRequestTypes;
(function (IssuerKeyRequestTypes) {
    IssuerKeyRequestTypes[IssuerKeyRequestTypes["TYPE"] = 1] = "TYPE";
    IssuerKeyRequestTypes[IssuerKeyRequestTypes["KEY"] = 2] = "KEY";
    IssuerKeyRequestTypes[IssuerKeyRequestTypes["IDENTIFIER"] = 3] = "IDENTIFIER";
})(IssuerKeyRequestTypes || (IssuerKeyRequestTypes = {}));
var IssuerKeyResponseTypes;
(function (IssuerKeyResponseTypes) {
    IssuerKeyResponseTypes[IssuerKeyResponseTypes["IDENTIFIER"] = 1] = "IDENTIFIER";
    IssuerKeyResponseTypes[IssuerKeyResponseTypes["STATUS_CODE"] = 2] = "STATUS_CODE";
})(IssuerKeyResponseTypes || (IssuerKeyResponseTypes = {}));
var DeviceCredentialKeyRequestTypes;
(function (DeviceCredentialKeyRequestTypes) {
    DeviceCredentialKeyRequestTypes[DeviceCredentialKeyRequestTypes["TYPE"] = 1] = "TYPE";
    DeviceCredentialKeyRequestTypes[DeviceCredentialKeyRequestTypes["KEY"] = 2] = "KEY";
    DeviceCredentialKeyRequestTypes[DeviceCredentialKeyRequestTypes["ISSUER_KEY_IDENTIFIER"] = 3] = "ISSUER_KEY_IDENTIFIER";
    DeviceCredentialKeyRequestTypes[DeviceCredentialKeyRequestTypes["STATE"] = 4] = "STATE";
    DeviceCredentialKeyRequestTypes[DeviceCredentialKeyRequestTypes["IDENTIFIER"] = 5] = "IDENTIFIER";
})(DeviceCredentialKeyRequestTypes || (DeviceCredentialKeyRequestTypes = {}));
var DeviceCredentialKeyResponseTypes;
(function (DeviceCredentialKeyResponseTypes) {
    DeviceCredentialKeyResponseTypes[DeviceCredentialKeyResponseTypes["IDENTIFIER"] = 1] = "IDENTIFIER";
    DeviceCredentialKeyResponseTypes[DeviceCredentialKeyResponseTypes["ISSUER_KEY_IDENTIFIER"] = 2] = "ISSUER_KEY_IDENTIFIER";
    DeviceCredentialKeyResponseTypes[DeviceCredentialKeyResponseTypes["STATUS_CODE"] = 3] = "STATUS_CODE";
})(DeviceCredentialKeyResponseTypes || (DeviceCredentialKeyResponseTypes = {}));
var ReaderKeyRequestTypes;
(function (ReaderKeyRequestTypes) {
    ReaderKeyRequestTypes[ReaderKeyRequestTypes["TYPE"] = 1] = "TYPE";
    ReaderKeyRequestTypes[ReaderKeyRequestTypes["KEY"] = 2] = "KEY";
    ReaderKeyRequestTypes[ReaderKeyRequestTypes["READER_IDENTIFIER"] = 3] = "READER_IDENTIFIER";
    ReaderKeyRequestTypes[ReaderKeyRequestTypes["IDENTIFIER"] = 4] = "IDENTIFIER";
})(ReaderKeyRequestTypes || (ReaderKeyRequestTypes = {}));
var ReaderKeyResponseTypes;
(function (ReaderKeyResponseTypes) {
    ReaderKeyResponseTypes[ReaderKeyResponseTypes["IDENTIFIER"] = 1] = "IDENTIFIER";
    ReaderKeyResponseTypes[ReaderKeyResponseTypes["STATUS_CODE"] = 2] = "STATUS_CODE";
})(ReaderKeyResponseTypes || (ReaderKeyResponseTypes = {}));
var HardwareFinishTypes;
(function (HardwareFinishTypes) {
    HardwareFinishTypes[HardwareFinishTypes["RGB_COLOR_VALUE"] = 1] = "RGB_COLOR_VALUE";
})(HardwareFinishTypes || (HardwareFinishTypes = {}));
var NFCAccessOperation;
(function (NFCAccessOperation) {
    NFCAccessOperation[NFCAccessOperation["LIST"] = 1] = "LIST";
    NFCAccessOperation[NFCAccessOperation["ADD"] = 2] = "ADD";
    NFCAccessOperation[NFCAccessOperation["REMOVE"] = 3] = "REMOVE";
})(NFCAccessOperation || (NFCAccessOperation = {}));
var NFCAccessKeyType;
(function (NFCAccessKeyType) {
    NFCAccessKeyType[NFCAccessKeyType["ED25519"] = 1] = "ED25519";
    NFCAccessKeyType[NFCAccessKeyType["NIST256"] = 2] = "NIST256";
})(NFCAccessKeyType || (NFCAccessKeyType = {}));
var NFCAccessKeyState;
(function (NFCAccessKeyState) {
    NFCAccessKeyState[NFCAccessKeyState["SUSPENDED"] = 0] = "SUSPENDED";
    NFCAccessKeyState[NFCAccessKeyState["ACTIVE"] = 1] = "ACTIVE";
})(NFCAccessKeyState || (NFCAccessKeyState = {}));
/**
 * The result of one NFC Access operation, as sent back to the Home app.
 *
 * @group Lock
 */
export var NFCAccessResponseStatus;
(function (NFCAccessResponseStatus) {
    NFCAccessResponseStatus[NFCAccessResponseStatus["SUCCESS"] = 0] = "SUCCESS";
    NFCAccessResponseStatus[NFCAccessResponseStatus["OUT_OF_RESOURCES"] = 1] = "OUT_OF_RESOURCES";
    NFCAccessResponseStatus[NFCAccessResponseStatus["DUPLICATE"] = 2] = "DUPLICATE";
    NFCAccessResponseStatus[NFCAccessResponseStatus["DOES_NOT_EXIST"] = 3] = "DOES_NOT_EXIST";
    NFCAccessResponseStatus[NFCAccessResponseStatus["NOT_SUPPORTED"] = 4] = "NOT_SUPPORTED";
})(NFCAccessResponseStatus || (NFCAccessResponseStatus = {}));
/**
 * The colour of the home key card in Wallet. These four are the only values the Home app accepts.
 *
 * @group Lock
 */
export var HomeKeyFinish;
(function (HomeKeyFinish) {
    HomeKeyFinish[HomeKeyFinish["BLACK"] = 0] = "BLACK";
    HomeKeyFinish[HomeKeyFinish["TAN"] = 14341582] = "TAN";
    HomeKeyFinish[HomeKeyFinish["SILVER"] = 14935011] = "SILVER";
    HomeKeyFinish[HomeKeyFinish["GOLD"] = 15521450] = "GOLD";
})(HomeKeyFinish || (HomeKeyFinish = {}));
/**
 * @group Lock
 */
export var NFCAccessManagementEvent;
(function (NFCAccessManagementEvent) {
    NFCAccessManagementEvent["STATE_UPDATED"] = "update-state";
})(NFCAccessManagementEvent || (NFCAccessManagementEvent = {}));
const KEY_IDENTIFIER_PREFIX = Buffer.from('key-identifier', 'ascii');
/**
 * Builds the value of the Hardware Finish characteristic for a card colour.
 * Set it on the AccessoryInformation service of a lock with home keys.
 *
 * @example
 * ```ts
 * accessory.getService(Service.AccessoryInformation)!
 *   .setCharacteristic(Characteristic.HardwareFinish, encodeHardwareFinish(HomeKeyFinish.TAN));
 * ```
 * @param finish - the colour of the home key card in Wallet
 * @group Lock
 */
export function encodeHardwareFinish(finish) {
    return tlv.encode(HardwareFinishTypes.RGB_COLOR_VALUE, tlv.writeUInt32(finish)).toString('base64');
}
/**
 * Handles the NFCAccess service of a lock: the part of Apple Home Key which runs over HomeKit.
 * The Home app hands the lock a reader key, and the public key of the home key on each phone and watch.
 *
 * This is only half of Home Key. The other half is the NFC reader at the door, which talks to the phone with
 * those keys. HAP-NodeJS has no part in that: without a reader, the key shows in Wallet and opens nothing.
 *
 * Listen for {@link NFCAccessManagementEvent.STATE_UPDATED} to save the state and to hand it to the reader, and
 * pass the saved state back as {@link NFCAccessManagementOptions.state} on the next start.
 *
 * The state holds a private key. Save it in a file of your own which nobody has a reason to share. A Homebridge
 * plugin must not put it in the context of the accessory: that is written to the `cachedAccessories` file,
 * which people post in bug reports.
 *
 * The lock also needs a LockMechanism service, and the colour of the card comes from the Hardware Finish
 * characteristic of the AccessoryInformation service: see {@link encodeHardwareFinish}.
 *
 * HomeKit does not document this service. The layout comes from Apple's own HomeKit code, and the handling of
 * reader keys and device credential keys matches the plugin homebridge-fake-homekey. The handling of issuer keys
 * and the answers to a list of device credential keys are not confirmed against a Home app.
 *
 * @example
 * ```ts
 * // an accessory restored from the cache already has the service: hand it over, so no second one is added
 * const cachedService = accessory.getService(Service.NFCAccess);
 * const nfcAccess = new NFCAccessManagement({ state: savedState, service: cachedService });
 * if (!cachedService) {
 *   accessory.addService(nfcAccess.getService());
 * }
 * accessory.getService(Service.AccessoryInformation)!
 *   .setCharacteristic(Characteristic.HardwareFinish, encodeHardwareFinish(HomeKeyFinish.TAN));
 *
 * nfcAccess.on(NFCAccessManagementEvent.STATE_UPDATED, (state) => {
 *   // save the state in a file of your own (not in the accessory context), and hand it to the NFC reader
 * });
 * ```
 *
 * @group Lock
 */
export class NFCAccessManagement extends EventEmitter {
    nfcAccessService;
    maximumIssuerKeys;
    maximumSuspendedDeviceCredentialKeys;
    maximumDeviceCredentialKeys;
    state;
    /**
     * Instantiates a new NFCAccessManagement.
     *
     * @param {NFCAccessManagementOptions} options - the limits of the lock, its saved state and your own NFCAccess service
     */
    constructor(options = {}) {
        super();
        this.maximumIssuerKeys = options.maximumIssuerKeys ?? 16;
        this.maximumSuspendedDeviceCredentialKeys = options.maximumSuspendedDeviceCredentialKeys ?? 16;
        this.maximumDeviceCredentialKeys = options.maximumDeviceCredentialKeys ?? 16;
        this.state = {
            readerKey: options.state?.readerKey && { ...options.state.readerKey },
            issuerKeys: (options.state?.issuerKeys ?? []).map(key => ({ ...key })),
            deviceCredentialKeys: (options.state?.deviceCredentialKeys ?? []).map(key => ({ ...key })),
        };
        this.nfcAccessService = options.service || new Service.NFCAccess();
        this.setupServiceHandlers();
    }
    /**
     * The identifier of a reader key or an issuer key: the first 8 bytes of SHA-256("key-identifier" + key).
     *
     * @param key - the private key of a reader key, or the public key of an issuer key
     */
    static keyIdentifier(key) {
        return createHash('sha256').update(Buffer.concat([KEY_IDENTIFIER_PREFIX, key])).digest().subarray(0, 8);
    }
    /**
     * @returns the NFCAccess service
     */
    getService() {
        return this.nfcAccessService;
    }
    /**
     * @returns a copy of everything the Home app has stored on the lock. It holds a private key.
     */
    getState() {
        return {
            readerKey: this.state.readerKey && { ...this.state.readerKey },
            issuerKeys: this.state.issuerKeys.map(key => ({ ...key })),
            deviceCredentialKeys: this.state.deviceCredentialKeys.map(key => ({ ...key })),
        };
    }
    /**
     * This destroys the NFCAccessManagement.
     * It unregisters the SET handler it has associated with the given NFCAccess service.
     * It removes all event handlers which were registered to this object.
     * It releases the answers the control point holds for its writers.
     */
    destroy() {
        this.removeAllListeners();
        this.nfcAccessService.getCharacteristic(Characteristic.NFCAccessControlPoint)
            .removeOnSet()
            .releaseTransientAnswers();
    }
    handleControlPointWrite(value) {
        let response = Buffer.alloc(0);
        const before = JSON.stringify(this.state);
        try {
            const objects = tlv.decodeWithLists(Buffer.from(value, 'base64'));
            const operationData = objects[NFCAccessControlTypes.OPERATION_TYPE];
            const operation = operationData
                ? tlv.readVariableUIntLE(operationData)
                : undefined;
            // one write can hold several requests of one kind, as a list: each gets its own answer, in the same order
            const answer = (requestType, responseType, handle) => {
                const requests = objects[requestType];
                if (requests === undefined) {
                    return undefined;
                }
                const answers = (Array.isArray(requests)
                    ? requests
                    : [requests]).flatMap(data => handle(tlv.decode(data)));
                // an empty list is no entry at all, not an entry of zero length
                return answers.length > 0
                    ? tlv.encode(responseType, answers)
                    : Buffer.alloc(0);
            };
            response = answer(NFCAccessControlTypes.READER_KEY_REQUEST, NFCAccessControlTypes.READER_KEY_RESPONSE, fields => this.handleReaderKey(operation, fields))
                ?? answer(NFCAccessControlTypes.DEVICE_CREDENTIAL_KEY_REQUEST, NFCAccessControlTypes.DEVICE_CREDENTIAL_KEY_RESPONSE, fields => this.handleDeviceCredentialKey(operation, fields))
                ?? answer(NFCAccessControlTypes.ISSUER_KEY_REQUEST, NFCAccessControlTypes.ISSUER_KEY_RESPONSE, fields => this.handleIssuerKey(operation, fields))
                ?? Buffer.alloc(0);
        }
        catch {
            // a value which cannot be read is answered with nothing, as an unknown request is
        }
        if (JSON.stringify(this.state) !== before) {
            const state = this.getState();
            setTimeout(() => {
                // the state of this write, not the state at the time the timer fires: another write may have followed by then
                this.emit(NFCAccessManagementEvent.STATE_UPDATED, state);
            }, 0).unref();
        }
        return response.toString('base64');
    }
    /**
     * @returns the answers to one reader key request, without the type of the response around them
     */
    handleReaderKey(operation, fields) {
        const readerKey = this.state.readerKey;
        const answer = (status) => [
            tlv.encode(ReaderKeyResponseTypes.STATUS_CODE, status),
        ];
        switch (operation) {
            case NFCAccessOperation.LIST:
                // a lock without a reader key answers with nothing
                return readerKey
                    ? [
                        tlv.encode(ReaderKeyResponseTypes.IDENTIFIER, Buffer.from(readerKey.identifier, 'hex')),
                    ]
                    : [];
            case NFCAccessOperation.ADD: {
                const type = fields[ReaderKeyRequestTypes.TYPE];
                const privateKey = fields[ReaderKeyRequestTypes.KEY];
                if (!type || tlv.readVariableUIntLE(type) !== NFCAccessKeyType.NIST256 || privateKey?.length !== 32) {
                    return answer(NFCAccessResponseStatus.NOT_SUPPORTED);
                }
                const identifier = NFCAccessManagement.keyIdentifier(privateKey).toString('hex');
                if (readerKey?.identifier === identifier) {
                    return answer(NFCAccessResponseStatus.DUPLICATE);
                }
                this.state.readerKey = {
                    identifier,
                    privateKey: privateKey.toString('hex'),
                    readerIdentifier: (fields[ReaderKeyRequestTypes.READER_IDENTIFIER] ?? Buffer.alloc(0)).toString('hex'),
                };
                return answer(NFCAccessResponseStatus.SUCCESS);
            }
            case NFCAccessOperation.REMOVE: {
                const wanted = fields[ReaderKeyRequestTypes.IDENTIFIER]?.toString('hex');
                if (!readerKey || (wanted !== undefined && wanted !== readerKey.identifier)) {
                    return answer(NFCAccessResponseStatus.DOES_NOT_EXIST);
                }
                // without the reader key the device credential keys open nothing, so they go with it
                this.state.readerKey = undefined;
                this.state.deviceCredentialKeys = [];
                return answer(NFCAccessResponseStatus.SUCCESS);
            }
            default:
                return [];
        }
    }
    /**
     * @returns the answers to one device credential key request, without the type of the response around them
     */
    handleDeviceCredentialKey(operation, fields) {
        const issuerKeyIdentifier = fields[DeviceCredentialKeyRequestTypes.ISSUER_KEY_IDENTIFIER];
        const answer = (status) => [
            Buffer.concat([
                ...(issuerKeyIdentifier
                    ? [
                        tlv.encode(DeviceCredentialKeyResponseTypes.ISSUER_KEY_IDENTIFIER, issuerKeyIdentifier),
                    ]
                    : []),
                tlv.encode(DeviceCredentialKeyResponseTypes.STATUS_CODE, status),
            ]),
        ];
        switch (operation) {
            case NFCAccessOperation.LIST:
                return this.state.deviceCredentialKeys.map(key => Buffer.concat([
                    tlv.encode(DeviceCredentialKeyResponseTypes.IDENTIFIER, Buffer.from(key.identifier, 'hex')),
                    tlv.encode(DeviceCredentialKeyResponseTypes.ISSUER_KEY_IDENTIFIER, Buffer.from(key.issuerKeyIdentifier, 'hex')),
                    tlv.encode(DeviceCredentialKeyResponseTypes.STATUS_CODE, NFCAccessResponseStatus.SUCCESS),
                ]));
            case NFCAccessOperation.ADD: {
                const type = fields[DeviceCredentialKeyRequestTypes.TYPE];
                const publicKey = fields[DeviceCredentialKeyRequestTypes.KEY];
                if (!type || tlv.readVariableUIntLE(type) !== NFCAccessKeyType.NIST256 || publicKey?.length !== 64 || !issuerKeyIdentifier) {
                    return answer(NFCAccessResponseStatus.NOT_SUPPORTED);
                }
                const identifier = createHash('sha1').update(Buffer.concat([
                    Buffer.from([0x04]),
                    publicKey,
                ])).digest().subarray(0, 6).toString('hex');
                if (this.state.deviceCredentialKeys.some(key => key.identifier === identifier)) {
                    return answer(NFCAccessResponseStatus.DUPLICATE);
                }
                const state = fields[DeviceCredentialKeyRequestTypes.STATE];
                const active = !state || tlv.readVariableUIntLE(state) === NFCAccessKeyState.ACTIVE;
                const suspended = this.state.deviceCredentialKeys.filter(key => !key.active).length;
                if (this.state.deviceCredentialKeys.length >= this.maximumDeviceCredentialKeys
                    || (!active && suspended >= this.maximumSuspendedDeviceCredentialKeys)) {
                    return answer(NFCAccessResponseStatus.OUT_OF_RESOURCES);
                }
                this.state.deviceCredentialKeys.push({
                    identifier,
                    publicKey: publicKey.toString('hex'),
                    issuerKeyIdentifier: issuerKeyIdentifier.toString('hex'),
                    active,
                });
                return answer(NFCAccessResponseStatus.SUCCESS);
            }
            case NFCAccessOperation.REMOVE: {
                // which identifier the Home app sends is not confirmed, so the full public key is accepted too
                const wanted = fields[DeviceCredentialKeyRequestTypes.IDENTIFIER]?.toString('hex');
                const index = wanted === undefined
                    ? -1
                    : this.state.deviceCredentialKeys.findIndex(key => key.identifier === wanted || key.publicKey === wanted);
                if (index < 0) {
                    return answer(NFCAccessResponseStatus.DOES_NOT_EXIST);
                }
                this.state.deviceCredentialKeys.splice(index, 1);
                return answer(NFCAccessResponseStatus.SUCCESS);
            }
            default:
                return [];
        }
    }
    /**
     * @returns the answers to one issuer key request, without the type of the response around them
     */
    handleIssuerKey(operation, fields) {
        const answer = (status, identifier) => [
            Buffer.concat([
                ...(identifier
                    ? [
                        tlv.encode(IssuerKeyResponseTypes.IDENTIFIER, Buffer.from(identifier, 'hex')),
                    ]
                    : []),
                tlv.encode(IssuerKeyResponseTypes.STATUS_CODE, status),
            ]),
        ];
        switch (operation) {
            case NFCAccessOperation.LIST:
                return this.state.issuerKeys.map(key => Buffer.concat([
                    tlv.encode(IssuerKeyResponseTypes.IDENTIFIER, Buffer.from(key.identifier, 'hex')),
                    tlv.encode(IssuerKeyResponseTypes.STATUS_CODE, NFCAccessResponseStatus.SUCCESS),
                ]));
            case NFCAccessOperation.ADD: {
                const type = fields[IssuerKeyRequestTypes.TYPE];
                const publicKey = fields[IssuerKeyRequestTypes.KEY];
                if (!type || tlv.readVariableUIntLE(type) !== NFCAccessKeyType.ED25519 || publicKey?.length !== 32) {
                    return answer(NFCAccessResponseStatus.NOT_SUPPORTED);
                }
                const identifier = NFCAccessManagement.keyIdentifier(publicKey).toString('hex');
                if (this.state.issuerKeys.some(key => key.identifier === identifier)) {
                    return answer(NFCAccessResponseStatus.DUPLICATE, identifier);
                }
                if (this.state.issuerKeys.length >= this.maximumIssuerKeys) {
                    return answer(NFCAccessResponseStatus.OUT_OF_RESOURCES, identifier);
                }
                this.state.issuerKeys.push({
                    identifier,
                    publicKey: publicKey.toString('hex'),
                });
                return answer(NFCAccessResponseStatus.SUCCESS, identifier);
            }
            case NFCAccessOperation.REMOVE: {
                const wanted = fields[IssuerKeyRequestTypes.IDENTIFIER]?.toString('hex');
                const index = this.state.issuerKeys.findIndex(key => key.identifier === wanted);
                if (index < 0) {
                    return answer(NFCAccessResponseStatus.DOES_NOT_EXIST, wanted);
                }
                this.state.issuerKeys.splice(index, 1);
                return answer(NFCAccessResponseStatus.SUCCESS, wanted);
            }
            default:
                return [];
        }
    }
    setupServiceHandlers() {
        guardedUpdate(this.nfcAccessService.getCharacteristic(Characteristic.NFCAccessSupportedConfiguration), Buffer.concat([
            tlv.encode(NFCAccessSupportedConfigurationTypes.MAXIMUM_ISSUER_KEYS, this.maximumIssuerKeys),
            tlv.encode(NFCAccessSupportedConfigurationTypes.MAXIMUM_SUSPENDED_DEVICE_CREDENTIAL_KEYS, this.maximumSuspendedDeviceCredentialKeys),
        ]).toString('base64'));
        // Kept at 0, as the plugin homebridge-fake-homekey does, which works with the Home app.
        // AccessCodeManagement counts up instead. Which of the two the Home app needs is not confirmed.
        guardedUpdate(this.nfcAccessService.getCharacteristic(Characteristic.ConfigurationState), 0);
        const controlPoint = this.nfcAccessService.getCharacteristic(Characteristic.NFCAccessControlPoint)
            .onSet(value => this.handleControlPointWrite(value));
        guardedUpdate(controlPoint, '');
    }
}
//# sourceMappingURL=NFCAccessManagement.js.map