import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import bonjour from '../../../mocks/unused.js';
import ciao from '../../../mocks/ciao.js';
import dbus, { variantValue } from '../../../mocks/unused.js';
import createDebug from 'debug';
import { CommandQueue } from './util/commandQueue.js';
import { errorStack } from './util/errors.js';
import { PromiseTimeout } from './util/promise-utils.js';
const debug = createDebug('HAP-NodeJS:Advertiser');
/**
 * This enum lists all bitmasks for all known status flags.
 * When the bit for the given bitmask is set, it represents the state described by the name.
 *
 * @group Advertiser
 */
export var StatusFlag;
(function (StatusFlag) {
    StatusFlag[StatusFlag["NOT_PAIRED"] = 1] = "NOT_PAIRED";
    StatusFlag[StatusFlag["NOT_JOINED_WIFI"] = 2] = "NOT_JOINED_WIFI";
    StatusFlag[StatusFlag["PROBLEM_DETECTED"] = 4] = "PROBLEM_DETECTED";
})(StatusFlag || (StatusFlag = {}));
/**
 * This enum lists all bitmasks for all known pairing feature flags.
 * When the bit for the given bitmask is set, it represents the state described by the name.
 *
 * @group Advertiser
 */
export var PairingFeatureFlag;
(function (PairingFeatureFlag) {
    PairingFeatureFlag[PairingFeatureFlag["SUPPORTS_HARDWARE_AUTHENTICATION"] = 1] = "SUPPORTS_HARDWARE_AUTHENTICATION";
    PairingFeatureFlag[PairingFeatureFlag["SUPPORTS_SOFTWARE_AUTHENTICATION"] = 2] = "SUPPORTS_SOFTWARE_AUTHENTICATION";
})(PairingFeatureFlag || (PairingFeatureFlag = {}));
/**
 * @group Advertiser
 */
export var AdvertiserEvent;
(function (AdvertiserEvent) {
    /**
     * Emitted if the underlying mDNS advertiser signals that the service name
     * was automatically changed due to some naming conflicts on the network.
     */
    AdvertiserEvent["UPDATED_NAME"] = "updated-name";
})(AdvertiserEvent || (AdvertiserEvent = {}));
/**
 * Advertiser uses mdns to broadcast the presence of an Accessory to the local network.
 *
 * Note that as of iOS 9, an accessory can only pair with a single client. Instead of pairing your
 * accessories with multiple iOS devices in your home, Apple intends for you to use Home Sharing.
 * To support this requirement, we provide the ability to be "discoverable" or not (via a "service flag" on the
 * mdns payload).
 *
 * @group Advertiser
 */
export class CiaoAdvertiser extends EventEmitter {
    static protocolVersion = '1.1';
    static protocolVersionService = '1.1.0';
    accessoryInfo;
    setupHash;
    responder;
    advertisedService;
    destroyPromise;
    constructor(accessoryInfo, responderOptions, serviceOptions) {
        super();
        this.accessoryInfo = accessoryInfo;
        this.setupHash = CiaoAdvertiser.computeSetupHash(accessoryInfo);
        this.responder = ciao.getResponder({
            ...responderOptions,
        });
        this.advertisedService = this.responder.createService({
            name: this.accessoryInfo.displayName,
            type: "hap" /* ServiceType.HAP */,
            txt: CiaoAdvertiser.createTxt(accessoryInfo, this.setupHash),
            // host will default now to <displayName>.local, spaces replaced with dashes
            ...serviceOptions,
        });
        this.advertisedService.on("name-change" /* ServiceEvent.NAME_CHANGED */, this.emit.bind(this, AdvertiserEvent.UPDATED_NAME));
        debug(`Preparing Advertiser for '${this.accessoryInfo.displayName}' using ciao backend!`);
    }
    initPort(port) {
        this.advertisedService.updatePort(port);
    }
    startAdvertising() {
        debug(`Starting to advertise '${this.accessoryInfo.displayName}' using ciao backend!`);
        return this.advertisedService.advertise();
    }
    updateAdvertisement(silent) {
        const txt = CiaoAdvertiser.createTxt(this.accessoryInfo, this.setupHash);
        debug('Updating txt record (txt: %o, silent: %d)', txt, silent);
        this.advertisedService.updateTxt(txt, silent);
    }
    destroy() {
        this.destroyPromise ??= this.destroyService();
        return this.destroyPromise;
    }
    async destroyService() {
        // The responder is shared with every other advertiser created with the same options, and its shutdown()
        // only does something for the last one of them. So the service must send its goodbye on its own first.
        // A goodbye that fails still releases this advertiser's hold on the responder, and the failure still rejects the destroy.
        try {
            await this.advertisedService.destroy();
        }
        finally {
            await this.responder.shutdown();
            this.removeAllListeners();
        }
    }
    static createTxt(accessoryInfo, setupHash) {
        const statusFlags = [];
        if (!accessoryInfo.paired()) {
            statusFlags.push(StatusFlag.NOT_PAIRED);
        }
        return {
            'c#': accessoryInfo.getConfigVersion(), // current configuration number
            'ff': CiaoAdvertiser.ff(), // pairing feature flags
            'id': accessoryInfo.username, // device id
            'md': accessoryInfo.model, // model name
            'pv': CiaoAdvertiser.protocolVersion, // protocol version
            's#': 1, // current state number (must be 1)
            'sf': CiaoAdvertiser.sf(...statusFlags), // status flags
            'ci': accessoryInfo.category,
            'sh': setupHash,
        };
    }
    static computeSetupHash(accessoryInfo) {
        const hash = crypto.createHash('sha512');
        hash.update(accessoryInfo.setupID + accessoryInfo.username.toUpperCase());
        return hash.digest().subarray(0, 4).toString('base64');
    }
    static ff(...flags) {
        let value = 0;
        for (const flag of flags) {
            value |= flag;
        }
        return value;
    }
    static sf(...flags) {
        let value = 0;
        for (const flag of flags) {
            value |= flag;
        }
        return value;
    }
}
/**
 * Advertiser based on the legacy "@homebridge/bonjour" library.
 *
 * @group Advertiser
 */
export class BonjourHAPAdvertiser extends EventEmitter {
    accessoryInfo;
    setupHash;
    serviceOptions;
    bonjour;
    advertisement;
    port;
    destroyed = false;
    destroyPromise;
    constructor(accessoryInfo, serviceOptions) {
        super();
        this.accessoryInfo = accessoryInfo;
        this.setupHash = CiaoAdvertiser.computeSetupHash(accessoryInfo);
        this.serviceOptions = serviceOptions;
        this.bonjour = bonjour();
        debug(`Preparing Advertiser for '${this.accessoryInfo.displayName}' using bonjour backend!`);
    }
    initPort(port) {
        this.port = port;
    }
    startAdvertising() {
        assert(!this.destroyed, 'Can\'t advertise on a destroyed bonjour instance!');
        if (this.port == null) {
            throw new Error('Tried starting bonjour advertisement without initializing port!');
        }
        debug(`Starting to advertise '${this.accessoryInfo.displayName}' using bonjour backend!`);
        if (this.advertisement) {
            // the old advertisement must be gone before the new one is published under the same name
            const port = this.port;
            return this.stopAdvertisement().then(() => this.publish(port));
        }
        return this.publish(this.port);
    }
    publish(port) {
        assert(!this.destroyed, 'Can\'t advertise on a destroyed bonjour instance!');
        if (this.accessoryInfo.displayName.includes('.')) {
            // bonjour splits a name at every dot when it builds the packet, so the name announced is not the one given
            console.warn(`[${this.accessoryInfo.displayName}] The name contains a dot, so Apple devices will not find this accessory `
                + 'with the "bonjour-hap" advertiser. Remove the dot from the name, or use the "ciao" advertiser.');
        }
        const hostname = `${this.accessoryInfo.username.replace(/:/g, '_')}.local`;
        this.advertisement = this.bonjour.publish({
            name: this.accessoryInfo.displayName,
            type: 'hap',
            port,
            txt: CiaoAdvertiser.createTxt(this.accessoryInfo, this.setupHash),
            host: hostname,
            addUnsafeServiceEnumerationRecord: true,
            ...this.serviceOptions,
        });
        return PromiseTimeout(1);
    }
    /**
     * Sends the goodbye for the current advertisement (if any) and resolves once it is out.
     */
    stopAdvertisement() {
        const advertisement = this.advertisement;
        if (!advertisement) {
            return Promise.resolve();
        }
        this.advertisement = undefined;
        return new Promise((resolve) => {
            advertisement.stop(() => {
                advertisement.destroy();
                resolve();
            });
        });
    }
    updateAdvertisement(silent) {
        const txt = CiaoAdvertiser.createTxt(this.accessoryInfo, this.setupHash);
        debug('Updating txt record (txt: %o, silent: %d)', txt, silent);
        if (this.advertisement) {
            this.advertisement.updateTxt(txt, silent);
        }
    }
    destroy() {
        this.destroyed = true;
        this.destroyPromise ??= this.stopAdvertisement()
            .then(() => new Promise(resolve => this.bonjour.destroy(() => resolve())));
        return this.destroyPromise;
    }
}
function messageBusConnectionResult(bus) {
    return new Promise((resolve, reject) => {
        const errorHandler = (error) => {
            // eslint-disable-next-line ts/no-use-before-define
            bus.connection.removeListener('connect', connectHandler);
            reject(error);
        };
        const connectHandler = () => {
            bus.connection.removeListener('error', errorHandler);
            resolve();
        };
        bus.connection.once('connect', connectHandler);
        bus.connection.once('error', errorHandler);
    });
}
/**
 * @group Advertiser
 */
export class DBusInvokeError extends Error {
    errorName;
    constructor(errorObject) {
        super();
        Object.setPrototypeOf(this, DBusInvokeError.prototype);
        this.name = 'DBusInvokeError';
        // dbus-native's DBusError carries the D-Bus error name in `dbusName`; its `name` is just "DBusError"
        this.errorName = errorObject.dbusName ?? errorObject.name;
        if (Array.isArray(errorObject.message) && errorObject.message.length === 1) {
            this.message = errorObject.message[0];
        }
        else {
            this.message = errorObject.message.toString();
        }
    }
}
/** Tells whether a value thrown by dbus-native has the shape `DBusInvokeError` reads. */
function isDBusErrorObject(error) {
    return typeof error === 'object' && error !== null && 'message' in error;
}
async function dbusInvoke(bus, destination, path, dbusInterface, member, others) {
    const command = {
        destination,
        path,
        interface: dbusInterface,
        member,
        ...(others || {}),
    };
    try {
        return await bus.invoke(command);
    }
    catch (error) {
        throw new DBusInvokeError(isDBusErrorObject(error)
            ? error
            : {
                name: 'Error',
                message: String(error),
            });
    }
}
/**
 * Connect to the system bus.
 *
 * dbus-native turns an exception raised while handling an incoming message into a `handlerError` event on the
 * connection, and crashes the process when nothing listens for it. The system bus refusing our Hello or a signal
 * subscription (see https://github.com/homebridge/HAP-NodeJS/issues/993) both arrive that way, so report them instead.
 *
 * The same goes for an `error` event, like the socket to the system bus failing.
 * A failure to connect in the first place is reported through the calls made on the bus, so it is only logged for debugging.
 */
function systemBus() {
    const bus = dbus.systemBus();
    let connected = false;
    bus.connection.once('connect', () => {
        connected = true;
    });
    bus.connection.on('handlerError', (error) => {
        console.warn(`The system D-Bus reported an error: ${error.message}`);
    });
    bus.connection.on('error', (error) => {
        if (connected) {
            console.warn(`The connection to the system D-Bus failed: ${error.message}`);
        }
        else {
            debug('Failed to connect to the system D-Bus: %s', error.message);
        }
    });
    return bus;
}
/**
 * AvahiServerState.
 *
 * Refer to https://github.com/lathiat/avahi/blob/fd482a74625b8db8547b8cfca3ee3d3c6c721423/avahi-common/defs.h#L220-L227.
 *
 * @group Advertiser
 */
var AvahiServerState;
(function (AvahiServerState) {
    // noinspection JSUnusedGlobalSymbols
    AvahiServerState[AvahiServerState["INVALID"] = 0] = "INVALID";
    AvahiServerState[AvahiServerState["REGISTERING"] = 1] = "REGISTERING";
    AvahiServerState[AvahiServerState["RUNNING"] = 2] = "RUNNING";
    AvahiServerState[AvahiServerState["COLLISION"] = 3] = "COLLISION";
    AvahiServerState[AvahiServerState["FAILURE"] = 4] = "FAILURE";
})(AvahiServerState || (AvahiServerState = {}));
/**
 * Advertiser based on the Avahi D-Bus library.
 * For (very crappy) docs on the interface, see the XML files at: https://github.com/lathiat/avahi/tree/master/avahi-daemon.
 *
 * Refer to https://github.com/lathiat/avahi/blob/fd482a74625b8db8547b8cfca3ee3d3c6c721423/avahi-common/defs.h#L120-L155 for a
 * rough API usage guide of Avahi.
 *
 * @group Advertiser
 */
export class AvahiAdvertiser extends EventEmitter {
    accessoryInfo;
    setupHash;
    port;
    bus;
    avahiServerInterface;
    path;
    started = false;
    stateChangeHandler;
    constructor(accessoryInfo) {
        super();
        this.accessoryInfo = accessoryInfo;
        this.setupHash = CiaoAdvertiser.computeSetupHash(accessoryInfo);
        debug(`Preparing Advertiser for '${this.accessoryInfo.displayName}' using Avahi backend!`);
        this.bus = systemBus();
        this.stateChangeHandler = this.handleStateChangedEvent.bind(this);
    }
    createTxt() {
        return Object
            .entries(CiaoAdvertiser.createTxt(this.accessoryInfo, this.setupHash))
            .map((el) => Buffer.from(`${el[0]}=${el[1]}`));
    }
    initPort(port) {
        this.port = port;
    }
    async startAdvertising() {
        if (this.port == null) {
            throw new Error('Tried starting avahi advertisement without initializing port!');
        }
        if (!this.bus) {
            throw new Error('Tried to start avahi advertisement on a destroyed advertiser!');
        }
        debug(`Starting to advertise '${this.accessoryInfo.displayName}' using Avahi backend!`);
        this.started = true;
        const bus = this.bus;
        // When Avahi reports "running" again without having been restarted, the old group still holds our name.
        // After a real restart it is gone, and freeing it just fails.
        await this.freeEntryGroup(bus);
        const path = await AvahiAdvertiser.avahiInvoke(bus, '/', 'Server', 'EntryGroupNew');
        try {
            await AvahiAdvertiser.avahiInvoke(bus, path, 'EntryGroup', 'AddService', {
                body: [
                    -1, // interface
                    -1, // protocol
                    0, // flags
                    this.accessoryInfo.displayName, // name
                    '_hap._tcp', // type
                    '', // domain
                    '', // host
                    this.port, // port
                    this.createTxt(), // txt
                ],
                signature: 'iiussssqaay',
            });
            await AvahiAdvertiser.avahiInvoke(bus, path, 'EntryGroup', 'Commit');
        }
        catch (error) {
            // don't keep a group which doesn't hold our service: later txt updates would go to it
            await AvahiAdvertiser.avahiInvoke(bus, path, 'EntryGroup', 'Free')
                .catch(reason => debug(`Freeing the unused Avahi entry group failed: ${reason}`));
            throw error;
        }
        this.path = path;
        try {
            if (!this.avahiServerInterface) {
                this.avahiServerInterface = await AvahiAdvertiser.avahiInterface(this.bus, 'Server');
                this.avahiServerInterface.on('StateChanged', this.stateChangeHandler);
            }
        }
        catch (error) {
            // We have some problem on Synology https://github.com/homebridge/HAP-NodeJS/issues/993
            console.warn('Failed to create listener for avahi-daemon server state. The system will not be notified about restarts of avahi-daemon '
                + `and will therefore stay undiscoverable in those instances. Error message: ${error}`);
            if (errorStack(error)) {
                debug(`Detailed error: ${errorStack(error)}`);
            }
        }
    }
    /**
     * Event handler for the `StateChanged` event of the `org.freedesktop.Avahi.Server` DBus interface.
     *
     * This is called once the state of the running avahi-daemon changes its running state.
     * @param state - The state the server changed into {@see AvahiServerState}.
     */
    handleStateChangedEvent(state) {
        if (state === AvahiServerState.RUNNING && this.started) {
            debug('Found Avahi daemon to have restarted!');
            this.startAdvertising()
                .catch(reason => console.error(`Could not (re-)create mDNS advertisement. The HAP-Server won't be discoverable: ${reason}`));
        }
    }
    async updateAdvertisement(silent) {
        if (!this.bus) {
            throw new Error('Tried to update Avahi advertisement on a destroyed advertiser!');
        }
        if (!this.path) {
            debug('Tried to update advertisement without a valid `path`!');
            return;
        }
        debug('Updating txt record (txt: %o, silent: %d)', CiaoAdvertiser.createTxt(this.accessoryInfo, this.setupHash), silent);
        try {
            await AvahiAdvertiser.avahiInvoke(this.bus, this.path, 'EntryGroup', 'UpdateServiceTxt', {
                body: [
                    -1,
                    -1,
                    0,
                    this.accessoryInfo.displayName,
                    '_hap._tcp',
                    '',
                    this.createTxt(),
                ],
                signature: 'iiusssaay',
            });
        }
        catch (error) {
            console.error(`Failed to update avahi advertisement: ${error}`);
        }
    }
    async freeEntryGroup(bus) {
        if (this.path) {
            const path = this.path;
            this.path = undefined;
            try {
                await AvahiAdvertiser.avahiInvoke(bus, path, 'EntryGroup', 'Free');
            }
            catch (error) {
                // Typically, this fails if e.g. avahi service was stopped in the meantime.
                debug(`Destroying Avahi advertisement failed: ${error}`);
            }
        }
    }
    async destroy() {
        if (!this.bus) {
            throw new Error('Tried to destroy Avahi advertisement on a destroyed advertiser!');
        }
        this.started = false;
        await this.freeEntryGroup(this.bus);
        if (this.avahiServerInterface) {
            this.avahiServerInterface.removeListener('StateChanged', this.stateChangeHandler);
            this.avahiServerInterface = undefined;
        }
        this.bus.connection.stream.destroy();
        this.bus = undefined;
    }
    static async isAvailable() {
        const bus = systemBus();
        try {
            try {
                await messageBusConnectionResult(bus);
            }
            catch (error) {
                debug('Avahi/DBus classified unavailable due to missing dbus interface!');
                return false;
            }
            try {
                const version = await this.avahiInvoke(bus, '/', 'Server', 'GetVersionString');
                debug('Detected Avahi over DBus interface running version \'%s\'.', version);
            }
            catch (error) {
                debug('Avahi/DBus classified unavailable due to missing avahi interface!');
                return false;
            }
            return true;
        }
        finally {
            bus.connection.stream.destroy();
        }
    }
    static avahiInvoke(bus, path, dbusInterface, member, others) {
        return dbusInvoke(bus, 'org.freedesktop.Avahi', path, `org.freedesktop.Avahi.${dbusInterface}`, member, others);
    }
    static avahiInterface(bus, dbusInterface) {
        return new Promise((resolve, reject) => {
            bus
                .getService('org.freedesktop.Avahi')
                .getInterface('/', `org.freedesktop.Avahi.${dbusInterface}`, (error, iface) => {
                if (error || !iface) {
                    reject(error ?? new Error('Interface not present!'));
                }
                else {
                    resolve(iface);
                }
            });
        });
    }
}
const RESOLVED_PERMISSIONS_ERRORS = [
    'org.freedesktop.DBus.Error.AccessDenied',
    'org.freedesktop.DBus.Error.AuthFailed',
    'org.freedesktop.DBus.Error.InteractiveAuthorizationRequired',
];
/**
 * Advertiser based on the systemd-resolved D-Bus library.
 * For docs on the interface, see: https://www.freedesktop.org/software/systemd/man/org.freedesktop.resolve1.html
 *
 * @group Advertiser
 */
export class ResolvedAdvertiser extends EventEmitter {
    accessoryInfo;
    setupHash;
    port;
    bus;
    path;
    /**
     * systemd-resolved can't change a record, so an update is "unregister, then register again".
     * Every operation waits for the one before it, otherwise two updates at once would both register the service.
     */
    queue = new CommandQueue();
    constructor(accessoryInfo) {
        super();
        this.accessoryInfo = accessoryInfo;
        this.setupHash = CiaoAdvertiser.computeSetupHash(accessoryInfo);
        this.bus = systemBus();
        debug(`Preparing Advertiser for '${this.accessoryInfo.displayName}' using systemd-resolved backend!`);
    }
    createTxt() {
        return Object
            .entries(CiaoAdvertiser.createTxt(this.accessoryInfo, this.setupHash))
            .map((el) => [
            el[0].toString(),
            Buffer.from(el[1].toString()),
        ]);
    }
    initPort(port) {
        this.port = port;
    }
    async startAdvertising() {
        if (this.port == null) {
            throw new Error('Tried starting systemd-resolved advertisement without initializing port!');
        }
        if (!this.bus) {
            throw new Error('Tried to start systemd-resolved advertisement on a destroyed advertiser!');
        }
        debug(`Starting to advertise '${this.accessoryInfo.displayName}' using systemd-resolved backend!`);
        await this.queue.run(() => this.registerService());
    }
    async registerService() {
        if (!this.bus) {
            return; // destroyed while waiting for its turn
        }
        try {
            this.path = await ResolvedAdvertiser.managerInvoke(this.bus, 'RegisterService', {
                body: [
                    // id: only a local identifier, and it must be a valid file name, which a display name with a "/" is not
                    this.accessoryInfo.username.replace(/:/g, '_'),
                    // name_template: systemd expands "%" specifiers in it, so a literal "%" is written as "%%"
                    this.accessoryInfo.displayName.replace(/%/g, '%%'),
                    '_hap._tcp', // type
                    this.port, // service_port
                    0, // service_priority
                    0, // service_weight
                    [
                        this.createTxt(),
                    ], // txt_datas
                ],
                signature: 'sssqqqaa{say}',
            });
        }
        catch (error) {
            if (error instanceof DBusInvokeError) {
                if (RESOLVED_PERMISSIONS_ERRORS.includes(error.errorName)) {
                    error.message = `Permissions issue. See https://homebridge.io/w/mDNS-Options for more info. ${error.message}`;
                }
            }
            throw error;
        }
    }
    async updateAdvertisement(silent) {
        if (!this.bus) {
            throw new Error('Tried to update systemd-resolved advertisement on a destroyed advertiser!');
        }
        debug('Updating txt record (txt: %o, silent: %d)', CiaoAdvertiser.createTxt(this.accessoryInfo, this.setupHash), silent);
        // Currently, systemd-resolved has no way to update an existing record.
        try {
            await this.queue.run(async () => {
                await this.unregisterService();
                await this.registerService();
            });
        }
        catch (error) {
            // the callers do not wait for this promise, so a rejection here would end the process
            console.error(`Failed to update systemd-resolved advertisement: ${error}`);
        }
    }
    async unregisterService() {
        if (this.bus && this.path) {
            const path = this.path;
            this.path = undefined;
            try {
                await ResolvedAdvertiser.managerInvoke(this.bus, 'UnregisterService', {
                    body: [path],
                    signature: 'o',
                });
            }
            catch (error) {
                // Typically, this fails if e.g. systemd-resolved service was stopped in the meantime.
                debug(`Destroying systemd-resolved advertisement failed: ${error}`);
            }
        }
    }
    async destroy() {
        if (!this.bus) {
            throw new Error('Tried to destroy systemd-resolved advertisement on a destroyed advertiser!');
        }
        await this.queue.run(async () => {
            await this.unregisterService();
            this.bus?.connection.stream.destroy();
            this.bus = undefined;
        });
    }
    static async isAvailable() {
        const bus = systemBus();
        try {
            try {
                await messageBusConnectionResult(bus);
            }
            catch (error) {
                debug('systemd-resolved/DBus classified unavailable due to missing dbus interface!');
                return false;
            }
            try {
                // Ensure that systemd-resolved is accessible.
                await this.managerInvoke(bus, 'ResolveHostname', {
                    body: [0, '127.0.0.1', 0, 0],
                    signature: 'isit',
                });
                debug('Detected systemd-resolved over DBus interface running version.');
            }
            catch (error) {
                debug('systemd-resolved/DBus classified unavailable due to missing systemd-resolved interface!');
                return false;
            }
            try {
                const mdnsStatus = await this.resolvedInvoke(bus, 'org.freedesktop.DBus.Properties', 'Get', {
                    body: ['org.freedesktop.resolve1.Manager', 'MulticastDNS'],
                    signature: 'ss',
                });
                const multicastDNS = variantValue(mdnsStatus);
                if (typeof multicastDNS !== 'string') {
                    throw new TypeError('Invalid type for MulticastDNS');
                }
                if (multicastDNS !== 'yes') {
                    debug('systemd-resolved/DBus classified unavailable because MulticastDNS is not enabled!');
                    return false;
                }
            }
            catch (error) {
                debug(`systemd-resolved/DBus classified unavailable due to failure checking system status: ${error}`);
                return false;
            }
            return true;
        }
        finally {
            bus.connection.stream.destroy();
        }
    }
    static resolvedInvoke(bus, dbusInterface, member, others) {
        return dbusInvoke(bus, 'org.freedesktop.resolve1', '/org/freedesktop/resolve1', dbusInterface, member, others);
    }
    static managerInvoke(bus, member, others) {
        return this.resolvedInvoke(bus, 'org.freedesktop.resolve1.Manager', member, others);
    }
}
//# sourceMappingURL=Advertiser.js.map