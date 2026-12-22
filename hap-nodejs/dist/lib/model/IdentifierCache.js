import util from 'node:util';
import { HAPStorage } from './HAPStorage.js';
import { isPlainObject } from './plainObject.js';
/**
 * IdentifierCache is a model class that manages a system of associating HAP "Accessory IDs" and "Instance IDs"
 * with other values that don't usually change. HomeKit Clients use Accessory/Instance IDs as a primary key of
 * sorts, so the IDs need to remain "stable". For instance, if you create a HomeKit "Scene" called "Leaving Home"
 * that sets your Alarm System's "Target Alarm State" Characteristic to "Arm Away", that Scene will store whatever
 * "Instance ID" it was given for the "Target Alarm State" Characteristic. If the ID changes later on this server,
 * the scene will stop working.
 * @group Model
 */
export class IdentifierCache {
    username;
    _cache = {}; // cache[key:string] = id:number
    _usedCache = null; // for usage tracking and expiring old keys
    // true when the cache differs from the saved file, so save() does not have to compare the whole cache on every call
    dirty = true;
    constructor(username) {
        this.username = username;
    }
    startTrackingUsage() {
        this._usedCache = {};
    }
    stopTrackingUsageAndExpireUnused() {
        // The counter for the next accessory id is only touched when an id is handed out, so a pass without any bridged
        // accessory would expire it, and an id HomeKit knows for a removed accessory would be given to a new one.
        if (this._usedCache && this._cache['|nextAID'] !== undefined) {
            this._usedCache['|nextAID'] = this._cache['|nextAID'];
        }
        // simply rotate in the new cache that was built during our normal getXYZ() calls.
        if (this._usedCache) {
            // the new cache only holds keys of the old one, so a different number of keys means some of them expired
            if (Object.keys(this._usedCache).length !== Object.keys(this._cache).length) {
                this.dirty = true;
            }
            this._cache = this._usedCache;
        }
        this._usedCache = null;
    }
    getCache(key) {
        const value = this._cache[key];
        // track this cache item if needed
        if (this._usedCache && typeof value !== 'undefined') {
            this._usedCache[key] = value;
        }
        return value;
    }
    setCache(key, value) {
        if (this._cache[key] !== value) {
            this.dirty = true;
        }
        this._cache[key] = value;
        // track this cache item if needed
        if (this._usedCache) {
            this._usedCache[key] = value;
        }
        return value;
    }
    getAID(accessoryUUID) {
        const key = accessoryUUID;
        // ensure that our "next AID" field is not expired
        this.getCache('|nextAID');
        return this.getCache(key) || this.setCache(key, this.getNextAID());
    }
    getIID(accessoryUUID, serviceUUID, serviceSubtype, characteristicUUID) {
        const key = IdentifierCache.iidKey(accessoryUUID, serviceUUID, serviceSubtype, characteristicUUID);
        // ensure that our "next IID" field for this accessory is not expired
        this.getCache(`${accessoryUUID}|nextIID`);
        return this.getCache(key) || this.setCache(key, this.getNextIID(accessoryUUID));
    }
    /**
     * Whether the cache holds an instance ID for an accessory's service of a type that has no subtype, read without marking the key used. A publisher that
     * purges unused IDs expires, at every pass, the keys of each service the pass does not serve, which is why the answer between the cache's load and the
     * publish's first pass tells whether the accessory's last run served such a service. A publisher that keeps unused IDs expires none, and the answer then
     * tells only that some run served one.
     * @param accessoryUUID - The accessory's UUID.
     * @param serviceUUID - The UUID of the service's type.
     * @returns Whether the cache holds the service's instance ID.
     */
    holdsService(accessoryUUID, serviceUUID) {
        return this._cache[IdentifierCache.iidKey(accessoryUUID, serviceUUID)] !== undefined;
    }
    // The key an instance ID is cached under: the accessory's UUID and the service's, then the service's subtype and the characteristic's UUID where given.
    static iidKey(accessoryUUID, serviceUUID, serviceSubtype, characteristicUUID) {
        return `${accessoryUUID}|${serviceUUID}${serviceSubtype
            ? `|${serviceSubtype}`
            : ''}${characteristicUUID
            ? `|${characteristicUUID}`
            : ''}`;
    }
    getNextAID() {
        const key = '|nextAID';
        const nextAID = this.getCache(key) || 2; // start at 2 because the root Accessory or Bridge must be 1
        this.setCache(key, nextAID + 1); // increment
        return nextAID;
    }
    getNextIID(accessoryUUID) {
        const key = `${accessoryUUID}|nextIID`;
        const nextIID = this.getCache(key) || 2; // iid 1 is reserved for the Accessory Information service
        this.setCache(key, nextIID + 1); // increment
        return nextIID;
    }
    /**
     * Saves the cache in the background where it changed since its last save.
     *
     * @returns The store's promise for the save, which settles once the disk holds the cache, and rejects where that write failed. An unchanged cache
     * answers the record's pending settlement, which tries a failed write of it again. It is marked handled, as every promise of the store is.
     */
    save() {
        const key = IdentifierCache.persistKey(this.username);
        if (!this.dirty) {
            // called on every pass over the accessories, which rarely changes an id. The store's comparison with the disk is the one skip, which leaves the
            // answer to the record's last save
            return HAPStorage.records().settled(key);
        }
        const saved = {
            cache: this._cache,
        };
        const promise = HAPStorage.records().setItem(key, saved);
        this.dirty = false;
        return promise;
    }
    /**
     * Persisting to File System
     */
    // Gets a key for storing this IdentifierCache in the filesystem, like "IdentifierCache.CC223DE3CEF3.json"
    static persistKey(username) {
        return util.format('IdentifierCache.%s.json', username.replace(/:/g, '').toUpperCase());
    }
    static load(username) {
        const key = IdentifierCache.persistKey(username);
        const saved = HAPStorage.records().getItem(key);
        // a value that parses and holds no cache object is set aside, as a file that does not parse is, and the ids start anew
        if (saved && !(isPlainObject(saved) && isPlainObject(saved.cache))) {
            HAPStorage.records().markUnreadable(key);
            return null;
        }
        if (saved) {
            const info = new IdentifierCache(username);
            info._cache = saved.cache;
            info.dirty = false; // the cache is what the file holds
            return info;
        }
        else {
            return null;
        }
    }
    /**
     * Removes the cache in the background.
     *
     * @returns The store's promise for the removal, settled once the disk holds no file for the cache, marked handled as every save's is.
     */
    static remove(username) {
        const key = this.persistKey(username);
        return HAPStorage.records().removeItem(key);
    }
}
//# sourceMappingURL=IdentifierCache.js.map