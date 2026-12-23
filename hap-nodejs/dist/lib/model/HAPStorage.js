import { accessSync, constants } from 'node:fs';
import { nounFor } from '../util/counted.js';
import { ApplicationRecordStore } from './ApplicationRecordStore.js';
import { HAPFileStorage } from './HAPFileStorage.js';
// The methods a store given to HAPStorage.setStore holds, each as a function.
const STORE_METHODS = ['getItem', 'setItem', 'removeItem'];
// Joins the methods a refused store lacks into one phrase.
const METHOD_LIST = new Intl.ListFormat('en', { type: 'conjunction' });
/**
 * @group Model
 */
export class HAPStorage {
    static INSTANCE = new HAPStorage();
    localStore;
    customStoragePath;
    applicationStore;
    /**
     * The library's file store, which keeps its records in the folder {@link setCustomStoragePath} set, or in `persist` in the working directory. It is
     * built at the first call and kept once it has read its files. A process that gave the library a store of its own through {@link setStore} has no file
     * store, and the call throws.
     */
    static storage() {
        return this.INSTANCE.storage();
    }
    /**
     * Sets the folder the library keeps its records in, an absolute path, in place of `persist` in the working directory. The process chooses once,
     * before the library first uses its store: a path is refused once the library's store is in use and in a process that gave the library a store of its
     * own through {@link setStore}, and a path set again before then replaces the one before it.
     *
     * @param path - The folder's absolute path.
     */
    static setCustomStoragePath(path) {
        this.INSTANCE.setCustomStoragePath(path);
    }
    /**
     * Gives the library a store of its own to keep its records in, in place of the library's files. The process chooses once, before the library first
     * uses its store: a store is refused in a process that set a path through {@link setCustomStoragePath}, a second store is refused, and a store is
     * refused once the library's store is in use. An application that gives a store awaits each published accessory's `unpublish()` before it exits.
     *
     * @param store - The application's store.
     * @throws TypeError for a store whose `getItem`, `setItem` or `removeItem` is not a function.
     */
    static setStore(store) {
        this.INSTANCE.setStore(store);
    }
    /**
     * The store every record of the library reads and saves through: the application's where one was given, and the library's file store otherwise.
     *
     * @private
     */
    static records() {
        return this.INSTANCE.records();
    }
    storage() {
        if (this.applicationStore) {
            throw new Error('HAPStorage.storage() answers HAP-NodeJS\'s file store, which a process that gave HAP-NodeJS a store of its own '
                + 'through HAPStorage.setStore() does not have.');
        }
        if (!this.localStore) {
            const localStore = new HAPFileStorage();
            if (this.customStoragePath) {
                localStore.initSync({
                    dir: this.customStoragePath,
                });
            }
            else {
                localStore.initSync();
            }
            // Only kept once it has read its files. A store whose init failed has nothing loaded, and returning it
            // on the next call would make a paired accessory look new, and its saved identity be overwritten.
            this.localStore = localStore;
            this.checkStorageIsWritable();
        }
        return this.localStore;
    }
    /**
     * The store every record of the library reads and saves through: the application's where one was given, and the library's file store otherwise.
     *
     * @private
     */
    records() {
        return this.applicationStore ?? this.storage();
    }
    /**
     * Warn early if the persist directory cannot be written to.
     *
     * Without this the first sign of trouble is a publish failing with an
     * unrelated-looking error, which is what happens when a container that
     * previously ran as root is switched to a non-root user and the existing
     * AccessoryInfo/IdentifierCache files stay owned by root.
     *
     * Only warns — an unwritable directory is not necessarily fatal at this
     * point, and throwing here would break consumers that never write.
     */
    checkStorageIsWritable() {
        // HAPFileStorage resolves its directory during init and keeps it private;
        // read that rather than recomputing it, falling back to whatever we asked
        // for if the shape ever changes.
        const dir = this.localStore?.dir
            ?? this.customStoragePath;
        if (!dir) {
            return;
        }
        try {
            accessSync(dir, constants.W_OK);
        }
        catch (error) {
            const code = error.code;
            // Only a permission problem is worth warning about. A missing directory
            // is not: HAPFileStorage creates it during init, so ENOENT here means we
            // are looking at a path it never used rather than a broken install.
            if (code !== 'EACCES' && code !== 'EPERM') {
                return;
            }
            console.warn(`HAP-NodeJS WARNING: The persist directory '${dir}' is not writable (${code}). `
                + 'Accessories will fail to publish or will lose their pairing state. This usually means the files are '
                + 'owned by a different user than the one running HAP-NodeJS — check the ownership and permissions of '
                + 'that directory and its contents.');
        }
    }
    setCustomStoragePath(path) {
        if (this.localStore) {
            throw new Error('Cannot change storage path after it has already been initialized!');
        }
        if (this.applicationStore) {
            throw new Error('HAPStorage.setCustomStoragePath() takes no path in a process that gave HAP-NodeJS a store of its own '
                + 'through HAPStorage.setStore().');
        }
        this.customStoragePath = path;
    }
    /**
     * Gives this HAPStorage a store, as the static `setStore` gives the process's one. The library reads the process's one alone.
     *
     * @private
     */
    setStore(store) {
        // a JavaScript caller can hand anything, null among it
        const given = store;
        const missing = STORE_METHODS.filter(method => typeof given?.[method] !== 'function');
        if (missing.length > 0) {
            throw new TypeError(`HAPStorage.setStore() takes a store that implements HAPStore, and the store given has no ${METHOD_LIST.format(missing)} `
                + `${nounFor(missing.length, 'function')}.`);
        }
        if (this.applicationStore) {
            throw new Error('HAPStorage.setStore() takes one store in a process, and this process gave it one already.');
        }
        if (this.customStoragePath !== undefined) {
            throw new Error('HAPStorage.setStore() takes no store in a process that set a storage path through HAPStorage.setCustomStoragePath().');
        }
        if (this.localStore) {
            throw new Error('HAPStorage.setStore() takes no store once HAP-NodeJS\'s store is in use, and this process keeps its records in HAP-NodeJS\'s files.');
        }
        this.applicationStore = new ApplicationRecordStore(store);
    }
}
//# sourceMappingURL=HAPStorage.js.map