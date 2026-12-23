import assert from 'node:assert';
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import util from 'node:util';
import createDebug from 'debug';
import { Categories } from '../Accessory.js';
import { EventedHTTPServer } from '../util/eventedhttp.js';
import { generateEd25519KeyPair } from '../util/hapCrypto.js';
import { libraryVersion } from '../util/libraryVersion.js';
import { HAPStorage } from './HAPStorage.js';
import { isPlainObject } from './plainObject.js';
const debug = createDebug('HAP-NodeJS:AccessoryInfo');
// The sizes signing requires of the accessory's Ed25519 keys: the secret key in tweetnacl's layout, its seed followed by its public key, and the
// public key alone.
const SECRET_KEY_BYTES = 64;
const PUBLIC_KEY_BYTES = 32;
// Whether a stored key is hex text, lowercase or uppercase, of the given number of bytes.
function isStoredKey(value, bytes) {
    return typeof value === 'string' && value.length === 2 * bytes && /^[\da-f]*$/i.test(value);
}
/* Whether a stored value is a pairing record: a plain object holding the accessory's secret and public keys at the sizes signing requires. Only what an
 * accessory cannot work without is checked. Every other field keeps the default a load gives it, as a record an older release saved lacks the fields
 * that came later, and every release saved the keys under these names.
 */
function isPairingRecord(value) {
    return isPlainObject(value) && isStoredKey(value.signSk, SECRET_KEY_BYTES) && isStoredKey(value.signPk, PUBLIC_KEY_BYTES);
}
/**
 * @group Model
 */
export var PermissionTypes;
(function (PermissionTypes) {
    // noinspection JSUnusedGlobalSymbols
    PermissionTypes[PermissionTypes["USER"] = 0] = "USER";
    PermissionTypes[PermissionTypes["ADMIN"] = 1] = "ADMIN";
})(PermissionTypes || (PermissionTypes = {}));
/**
 * AccessoryInfo is a model class containing a subset of Accessory data relevant to the internal HAP server,
 * such as encryption keys and username. It is persisted in the library's files, or in the store an application gave the library.
 * @group Model
 */
export class AccessoryInfo {
    static deviceIdPattern = /^([0-9A-F]{2}[:-]){5}([0-9A-F]{2})$/i;
    username;
    displayName;
    model; // this property is currently not saved to disk
    category;
    pincode;
    signSk;
    signPk;
    pairedClients;
    configVersion = 1;
    configHash;
    setupID;
    lastFirmwareVersion = '';
    constructor(username) {
        this.username = username;
        this.displayName = '';
        this.model = '';
        this.category = Categories.OTHER;
        this.pincode = '';
        this.signSk = Buffer.alloc(0);
        this.signPk = Buffer.alloc(0);
        this.pairedClients = {};
        this.configHash = '';
        this.setupID = '';
    }
    /**
     * The count of admin pairings, read from the pairings at each call: every change to the pairings, an undo that puts them back included, changes the
     * count with it.
     */
    get pairedAdminClients() {
        return Object.values(this.pairedClients).filter(({ permission }) => permission === PermissionTypes.ADMIN).length;
    }
    /**
     * Add a paired client to memory.
     * @param {HAPUsername} username
     * @param {Buffer} publicKey
     * @param {PermissionTypes} permission
     */
    addPairedClient(username, publicKey, permission) {
        this.pairedClients[username] = {
            username,
            publicKey,
            permission,
        };
    }
    updatePermission(username, permission) {
        const pairingInformation = this.pairedClients[username];
        if (pairingInformation) {
            pairingInformation.permission = permission;
        }
    }
    listPairings() {
        const array = [];
        for (const pairingInformation of Object.values(this.pairedClients)) {
            array.push(pairingInformation);
        }
        return array;
    }
    /**
     * Remove a paired client from memory.
     * @param connection - the session of the connection which initiated the removal of the pairing
     * @param {string} username
     */
    removePairedClient(connection, username) {
        this._removePairedClient0(connection, username);
        if (this.pairedAdminClients === 0) { // if we don't have any admin clients left paired it is required to kill all normal clients
            for (const username0 of Object.keys(this.pairedClients)) {
                this._removePairedClient0(connection, username0);
            }
        }
    }
    _removePairedClient0(connection, username) {
        delete this.pairedClients[username];
        EventedHTTPServer.destroyExistingConnectionsAfterUnpair(connection, username);
    }
    /**
     * Check if username is paired
     * @param username
     */
    isPaired(username) {
        return !!this.pairedClients[username];
    }
    hasAdminPermissions(username) {
        if (!username) {
            return false;
        }
        const pairingInformation = this.pairedClients[username];
        return !!pairingInformation && pairingInformation.permission === PermissionTypes.ADMIN;
    }
    // Gets the public key for a paired client as a Buffer, or falsy value if not paired.
    getClientPublicKey(username) {
        const pairingInformation = this.pairedClients[username];
        if (pairingInformation) {
            return pairingInformation.publicKey;
        }
        else {
            return undefined;
        }
    }
    // Returns a boolean indicating whether this accessory has been paired with a client.
    paired = () => {
        return Object.keys(this.pairedClients).length > 0; // if we have any paired clients, we're paired.
    };
    /**
     * Checks based on the current accessory configuration if the current configuration number needs to be incremented.
     * Additionally, if desired, it checks whether the HAP-NodeJS version differs from the one stored, which raises the number as well.
     *
     * @param configuration - The current accessory configuration.
     * @param checkFirmwareIncrement - Whether a HAP-NodeJS version that differs from the stored one raises the number, as a publish asks.
     * @returns True if the configuration number rose, and thus a new TXT record must be advertised.
     */
    checkForCurrentConfigurationNumberIncrement(configuration, checkFirmwareIncrement) {
        const shasum = crypto.createHash('sha1');
        shasum.update(JSON.stringify(AccessoryInfo.canonicalizeConfiguration(configuration)));
        const configHash = shasum.digest('hex');
        // The HAP-NodeJS version is the accessory server's firmware, and the specification has an accessory raise its configuration number after a
        // firmware update, the number being what tells a controller to read the accessory again. A version that differs raises it whether it is newer or
        // older, because a controller holding what another library served has to read the accessory again all the same.
        const version = checkFirmwareIncrement
            ? libraryVersion()
            : this.lastFirmwareVersion;
        if (configHash === this.configHash && version === this.lastFirmwareVersion) {
            return false;
        }
        const previousHash = this.configHash;
        const previousVersion = this.lastFirmwareVersion;
        this.configVersion++;
        this.configHash = configHash;
        this.lastFirmwareVersion = version;
        this.ensureConfigVersionBounds();
        // the increment is otherwise invisible: a bridge whose configuration churns bumps c# (and re-advertises)
        // with no trace in any log, which is exactly what made homebridge/homebridge#3984 hard to diagnose
        debug('[%s] Configuration number incremented to %d (configuration hash %s -> %s, HAP-NodeJS version %s -> %s)', this.username, this.configVersion, previousHash || '<none>', configHash, previousVersion, version);
        // nothing waits on the number reaching the disk: the advertisement carries it from memory
        void this.save();
        return true;
    }
    getConfigVersion() {
        return this.configVersion;
    }
    /**
     * Returns a copy of the configuration with every order-independent array sorted, so that two representations
     * of the same configuration always produce the same hash. Nothing guarantees plugins rebuild their accessories,
     * services or characteristic properties in the same order on every start, and each reordering would otherwise
     * increment the configuration number (and re-advertise) without any real change. Sorting is by aid/iid, which
     * are persisted in the IdentifierCache and therefore stable across restarts. Only the hash input is
     * canonicalized - the wire format of /accessories is untouched.
     */
    static canonicalizeConfiguration(configuration) {
        return configuration
            .map((accessory) => ({
            ...accessory,
            services: accessory.services
                .map((service) => ({
                ...service,
                characteristics: service.characteristics
                    .map((characteristic) => ({
                    ...characteristic,
                    'perms': [...characteristic.perms].sort(),
                    'valid-values': characteristic['valid-values'] && [...characteristic['valid-values']].sort((a, b) => a - b),
                }))
                    .sort((a, b) => a.iid - b.iid),
                linked: service.linked && [...service.linked].sort((a, b) => a - b),
            }))
                .sort((a, b) => a.iid - b.iid),
        }))
            .sort((a, b) => a.aid - b.aid);
    }
    ensureConfigVersionBounds() {
        // current configuration number must be in the range of 1-65535 and wrap to 1 when it overflows
        this.configVersion = this.configVersion % (0xFFFF + 1);
        if (this.configVersion === 0) {
            this.configVersion = 1;
        }
    }
    /**
     * Saves the record in the background: the store holds it from this call on, and its write is made off the calling thread.
     *
     * @returns The store's promise for this save, which settles once this state or a later one of the record is saved, and rejects where that write
     * failed. It is marked handled: a caller that does not wait on it never ends the process, and the store warns of a failed write itself.
     */
    save() {
        const saved = {
            displayName: this.displayName,
            category: this.category,
            pincode: this.pincode,
            signSk: this.signSk.toString('hex'),
            signPk: this.signPk.toString('hex'),
            pairedClients: {},
            // moving permissions into an extra object, so there is nothing to migrate from old files.
            // if the legacy storage format should be upgraded some time, it would be reasonable to combine the storage
            // of public keys (pairedClients object) and permissions.
            pairedClientsPermission: {},
            configVersion: this.configVersion,
            configHash: this.configHash,
            setupID: this.setupID,
            lastFirmwareVersion: this.lastFirmwareVersion,
        };
        for (const [username, pairingInformation] of Object.entries(this.pairedClients)) {
            saved.pairedClients[username] = pairingInformation.publicKey.toString('hex');
            saved.pairedClientsPermission[username] = pairingInformation.permission;
        }
        const key = AccessoryInfo.persistKey(this.username);
        return HAPStorage.records().setItem(key, saved);
    }
    // Gets a key for storing this AccessoryInfo in the filesystem, like "AccessoryInfo.CC223DE3CEF3.json"
    static persistKey(username) {
        return util.format('AccessoryInfo.%s.json', username.replace(/:/g, '').toUpperCase());
    }
    static create(username) {
        AccessoryInfo.assertValidUsername(username);
        const accessoryInfo = new AccessoryInfo(username);
        accessoryInfo.lastFirmwareVersion = libraryVersion();
        // Create a new unique key pair for this accessory.
        const keyPair = generateEd25519KeyPair();
        accessoryInfo.signSk = Buffer.from(keyPair.secretKey);
        accessoryInfo.signPk = Buffer.from(keyPair.publicKey);
        return accessoryInfo;
    }
    static load(username) {
        AccessoryInfo.assertValidUsername(username);
        const key = AccessoryInfo.persistKey(username);
        // a file written by an older version, or one edited by hand, may lack any of the fields
        const saved = HAPStorage.records().getItem(key);
        // a value that parses and is no pairing record is set aside, as a file that does not parse is, and the accessory starts as a new one
        if (saved && !isPairingRecord(saved)) {
            HAPStorage.records().markUnreadable(key);
            return null;
        }
        if (saved) {
            const info = new AccessoryInfo(username);
            info.displayName = saved.displayName || '';
            info.category = saved.category || Categories.OTHER;
            info.pincode = saved.pincode || '';
            info.signSk = Buffer.from(saved.signSk || '', 'hex');
            info.signPk = Buffer.from(saved.signPk || '', 'hex');
            info.pairedClients = {};
            const savedPairedClients = saved.pairedClients || {};
            for (const username of Object.keys(savedPairedClients)) {
                const publicKey = savedPairedClients[username];
                let permission = saved.pairedClientsPermission ? saved.pairedClientsPermission[username] : undefined;
                if (permission === undefined) {
                    permission = PermissionTypes.ADMIN;
                } // defaulting to admin permissions is the only suitable solution, there is no way to recover permissions
                info.pairedClients[username] = {
                    username,
                    publicKey: Buffer.from(publicKey, 'hex'),
                    permission,
                };
            }
            info.configVersion = saved.configVersion || 1;
            info.configHash = saved.configHash || '';
            info.setupID = saved.setupID || '';
            info.lastFirmwareVersion = saved.lastFirmwareVersion || libraryVersion();
            info.ensureConfigVersionBounds();
            return info;
        }
        else {
            return null;
        }
    }
    /**
     * Removes the record in the background.
     *
     * @returns The store's promise for the removal, settled once the record is removed, marked handled as every save's is.
     */
    static remove(username) {
        const key = AccessoryInfo.persistKey(username);
        return HAPStorage.records().removeItem(key);
    }
    static assertValidUsername(username) {
        assert.ok(AccessoryInfo.deviceIdPattern.test(username), `The supplied username (${username}) is not valid `
            + '(expected a format like \'XX:XX:XX:XX:XX:XX\' with XX being a valid hexadecimal string). '
            + 'Note that, if you had this accessory already paired with the invalid username, you will need to repair '
            + 'the accessory and reconfigure your services in the Home app. '
            + 'Using an invalid username will lead to unexpected behaviour.');
    }
}
//# sourceMappingURL=AccessoryInfo.js.map