import util from 'node:util';
import createDebug from 'debug';
import { errorMessage, errorStack } from '../util/errors.js';
import { callFactoryReset } from '../util/promise-utils.js';
import { HAPStorage } from './HAPStorage.js';
const debug = createDebug('HAP-NodeJS:ControllerStorage');
const hksvDebug = createDebug('HAP-NodeJS:HKSV');
/**
 * @group Model
 */
export class ControllerStorage {
    // The accessory whose controllers the storage keeps, its name read as it stands where a reset's failure is logged, and its UUID, which keys its data.
    accessory;
    accessoryUUID;
    initialized = false;
    // The root storage's own: a bridge's, or a lone accessory's. A bridged accessory's storage saves through its bridge's and sets none of them.
    username;
    fileCreated = false;
    purgeUnidentifiedAccessoryData = true;
    // Set as the load ends, after its username is taken and its own storage and each linked one are initialized, which is what tells a whole load from one
    // that threw partway.
    loadCompleted = false;
    trackedControllers = []; // used to track controllers before data was loaded from disk
    // The ids of the controllers restored while the load's walk runs, a controller configured inside another's restore among them, which the walk's end
    // reads to mark the data no controller took. It stands only for the walk.
    restoredControllers;
    controllerData = {};
    restoredAccessories; // indexed by accessory UUID
    // deserializing a controller updates its characteristics, which can report state changes (its own, or
    // those of another controller listening on a shared service) before the restore is complete.
    // Those must not overwrite the stored data with a partially restored state.
    restoring = false;
    parent;
    linkedAccessories;
    // Whether a change waits for the save at the end of its turn, and whether the storage was retired. A retired storage saves nothing more, and is told
    // apart from one that has no username for another reason, a bridged accessory's taken off its bridge or one never loaded, which has never saved.
    changed = false;
    retired = false;
    constructor(accessory) {
        this.accessory = accessory;
        this.accessoryUUID = accessory.UUID;
    }
    /* Marks the root storage changed, a bridged accessory's through its bridge's. The root saves once at the end of the turn the change was made in, after
     * whatever load, link or restore made it has returned, which holds every change of the turn to one serialization of the file and keeps a save out of a
     * half-finished load. A storage with no username has nowhere to save to, a bridged accessory's taken off its bridge and a retired one among them: the
     * mark stops here, before anything is serialized.
     */
    markChanged() {
        if (this.parent) {
            this.parent.markChanged();
            return;
        }
        const { username } = this;
        if (username === undefined || this.changed) {
            return;
        }
        this.changed = true;
        queueMicrotask(() => {
            this.saveChanges(username);
        });
    }
    // The save at the end of a turn that changed the storage, under the username the change was marked under. A save made since the mark covers the change,
    // and a storage retired since then writes nothing back.
    saveChanges(username) {
        if (!this.changed) {
            return;
        }
        this.changed = false;
        if (this.retired) {
            return;
        }
        void this.writeFile(username);
    }
    /**
     * Links a bridged accessory to the ControllerStorage of the bridge accessory.
     *
     * @param accessory
     */
    linkAccessory(accessory) {
        if (!this.linkedAccessories) {
            this.linkedAccessories = [];
        }
        const storage = accessory.controllerStorage;
        this.linkedAccessories.push(storage);
        storage.parent = this;
        if (storage.initialized) {
            // the accessory was bridged before and removed again; its storage still holds the live controller data
            this.markChanged();
            return;
        }
        const saved = this.restoredAccessories && this.restoredAccessories[accessory.UUID];
        if (this.initialized) {
            storage.init(saved);
        }
        if (this.restoredAccessories) {
            // the linked storage owns this data now; a copy left here would be saved again after the controller cleared it
            delete this.restoredAccessories[accessory.UUID];
        }
    }
    /**
     * Unlinks a bridged accessory from the ControllerStorage of the bridge accessory, the counterpart of {@link linkAccessory}.
     * Its controller data is no longer saved with the bridge.
     *
     * @param accessory
     */
    unlinkAccessory(accessory) {
        const storage = accessory.controllerStorage;
        const linkedAccessories = this.linkedAccessories;
        const index = linkedAccessories?.indexOf(storage) ?? -1;
        if (!linkedAccessories || index === -1) {
            return;
        }
        linkedAccessories.splice(index, 1);
        storage.parent = undefined;
        if (this.initialized) {
            this.markChanged();
        }
    }
    trackController(controller) {
        controller.setupStateChangeDelegate(this.handleStateChange.bind(this, controller)); // setup delegate
        hksvDebug('trackController acc=%s ctrl=%s initialized=%s', this.accessoryUUID, controller.controllerId(), this.initialized);
        if (!this.initialized) { // track controller if data isn't loaded yet
            this.trackedControllers.push(controller);
        }
        else {
            this.restoreController(controller);
        }
    }
    untrackController(controller) {
        this.detach(controller);
        this.purgeControllerData(controller);
    }
    /**
     * Lets go of a controller another takes the place of, keeping its data for that one: its state is saved as it reads now where the storage has loaded,
     * and a storage still to load keeps what the disk holds. The controller configured in its place restores the data as it would at a restart, and
     * nothing is purged.
     * @param controller - The controller leaving the accessory.
     * @private
     */
    releaseController(controller) {
        if (this.initialized) {
            this.handleStateChange(controller);
        }
        this.detach(controller);
    }
    // Takes a controller off the tracking list, where the storage has not loaded yet, and takes its state-change delegate away, the step an untrack and a
    // release share.
    detach(controller) {
        const index = this.trackedControllers.indexOf(controller);
        if (index !== -1) {
            this.trackedControllers.splice(index, 1);
        }
        controller.setupStateChangeDelegate(undefined);
    }
    purgeControllerData(controller) {
        delete this.controllerData[controller.controllerId()];
        if (this.initialized) {
            this.markChanged();
        }
    }
    handleStateChange(controller) {
        if (this.restoring) {
            return;
        }
        const id = controller.controllerId();
        const serialized = controller.serialize();
        hksvDebug('handleStateChange acc=%s ctrl=%s hasSerialized=%s initialized=%s hasParent=%s', this.accessoryUUID, id, !!serialized, this.initialized, !!this.parent);
        if (!serialized) { // can be undefined when controller wishes to delete data
            delete this.controllerData[id];
        }
        else {
            const controllerData = this.controllerData[id];
            if (!controllerData) {
                this.controllerData[id] = {
                    data: serialized,
                };
            }
            else {
                controllerData.data = serialized;
            }
        }
        if (this.initialized) { // only save if data was loaded
            // the change is saved at the end of the turn, after the request that caused it has been answered
            this.markChanged();
        }
        else {
            hksvDebug('handleStateChange acc=%s: no save marked, the storage is not loaded yet', this.accessoryUUID);
        }
    }
    restoreController(controller) {
        if (!this.initialized) {
            throw new Error('Illegal state. Controller data wasn\'t loaded yet!');
        }
        const controllerData = this.controllerData[controller.controllerId()];
        this.restoredControllers?.push(controller.controllerId());
        hksvDebug('restoreController acc=%s ctrl=%s hasStoredData=%s', this.accessoryUUID, controller.controllerId(), !!controllerData);
        if (controllerData) {
            const wasRestoring = this.restoring;
            this.restoring = true;
            // The restore and the reset of one that fails are calls into the controller, which the accessory counts, a linked storage's on its bridged accessory.
            this.accessory.callControllers(() => {
                try {
                    controller.deserialize(controllerData.data);
                }
                catch (error) {
                    console.warn(`Could not initialize controller of type '${controller.controllerId()}' from data stored on disk. Resetting to default: `
                        + `${errorStack(error) ?? errorMessage(error)}`);
                    // The reset must be saved, otherwise the unreadable data stays on disk. It runs through its guard under the accessory's name as it reads at this
                    // call, a name Homebridge can change: a failure is logged, and the restore of every controller after this one runs on.
                    this.restoring = false;
                    callFactoryReset(controller, this.accessory.displayName);
                }
                finally {
                    this.restoring = wasRestoring;
                }
            });
            // A purge mark the disk holds would drop this data at the next start, which is why a restore that clears one saves.
            if (controllerData.purgeOnNextLoad) {
                controllerData.purgeOnNextLoad = undefined;
                this.markChanged();
            }
            // State changes are ignored while restoring, so a controller which found its stored data to be of no use any
            // more (like an adaptive lighting schedule which ran out while the accessory was off) could not have it removed.
            if (controller.serialize() === undefined && this.controllerData[controller.controllerId()] === controllerData) {
                delete this.controllerData[controller.controllerId()];
                this.markChanged();
            }
        }
    }
    /**
     * Called when this particular Storage object is fed with data loaded from disk.
     * This method is only called once.
     *
     * @param data - array of {@link StoredControllerData}. undefined if nothing was stored on disk for this particular storage object
     */
    init(data) {
        if (this.initialized) {
            throw new Error(`ControllerStorage for accessory ${this.accessoryUUID} was already initialized!`);
        }
        this.initialized = true;
        // storing data into our local controllerData Record
        if (data) {
            for (const saved of data) {
                this.controllerData[saved.type] = saved.controllerData;
            }
        }
        /* Each controller leaves the tracking list as its restore begins, which empties the list by the walk's end and keeps the walk right where a plugin
         * removes or configures a controller inside a restore: a removed controller is off the list, whether restored already or never, and one configured
         * meanwhile is restored at once and counted among the restored.
         */
        const restoredControllers = [];
        this.restoredControllers = restoredControllers;
        this.restoring = true;
        try {
            for (let controller = this.trackedControllers.shift(); controller; controller = this.trackedControllers.shift()) {
                this.restoreController(controller);
            }
        }
        finally {
            this.restoring = false;
            this.restoredControllers = undefined;
        }
        let purgedData = false;
        for (const [id, data] of Object.entries(this.controllerData)) {
            if (data.purgeOnNextLoad) {
                delete this.controllerData[id];
                purgedData = true;
                continue;
            }
            if (!restoredControllers.includes(id)) {
                data.purgeOnNextLoad = true;
            }
        }
        if (purgedData) {
            this.markChanged();
        }
    }
    /**
     * Whether {@link load} has run to its end on this storage, which it does once: a second call throws, and a load that threw partway leaves this false.
     * @private
     */
    get loaded() {
        return this.loadCompleted;
    }
    load(username) {
        if (this.username) {
            throw new Error('ControllerStorage was already loaded!');
        }
        this.username = username;
        const key = ControllerStorage.persistKey(username);
        const stored = HAPStorage.records().getItem(key);
        // Entries are removed below as they are handed to their accessories, from a map of the load's own: the removals stay off what the storage
        // answered, whatever the storage hands out, and the next load in this process finds every entry.
        const saved = stored && {
            accessories: { ...stored.accessories },
        };
        let ownData;
        if (saved) {
            this.fileCreated = true;
            ownData = saved.accessories[this.accessoryUUID];
            delete saved.accessories[this.accessoryUUID];
        }
        hksvDebug('load username=%s key=%s fileExisted=%s thisAcc=%s ownEntries=%s otherAccsInFile=%j', username, key, !!saved, this.accessoryUUID, ownData ? ownData.length : 'none', saved
            ? Object.keys(saved.accessories)
            : []);
        this.init(ownData);
        if (this.linkedAccessories) {
            for (const linkedStorage of this.linkedAccessories) {
                const savedData = saved && saved.accessories[linkedStorage.accessoryUUID];
                linkedStorage.init(savedData);
                if (saved) {
                    delete saved.accessories[linkedStorage.accessoryUUID];
                }
            }
        }
        if (saved && Object.keys(saved.accessories).length > 0) {
            if (!this.purgeUnidentifiedAccessoryData) {
                this.restoredAccessories = saved.accessories; // save data for controllers which aren't linked yet
            }
            else {
                debug('Purging unidentified controller data for bridge %s', username);
            }
        }
        this.loadCompleted = true;
    }
    /**
     * Saves the controller data of the root storage and every storage linked to it in the background, a save at the end of the turn being due no more.
     * A retired storage writes nothing and answers at once, and one never loaded, or one with no username that was never retired, throws.
     *
     * @returns The store's promise for the save, which settles once the disk holds the file, or holds none where no controller data is left.
     */
    save() {
        if (this.parent) {
            return this.parent.save();
        }
        if (!this.initialized) {
            throw new Error('ControllerStorage has not yet been loaded!');
        }
        if (this.retired) {
            return Promise.resolve();
        }
        if (!this.username) {
            throw new Error('Cannot save controllerData for a storage without a username!');
        }
        this.changed = false;
        return this.writeFile(this.username);
    }
    // Builds the file from the root storage's controller data and every linked storage's, and saves it through the store in the background, or removes
    // it once no controller data is left. A file that never stood and holds nothing saves nothing, and answers the record's pending settlement.
    writeFile(username) {
        const accessories = {
            [this.accessoryUUID]: this.controllerData,
        };
        if (this.linkedAccessories) { // grab data from all linked storage objects
            for (const accessory of this.linkedAccessories) {
                accessories[accessory.accessoryUUID] = accessory.controllerData;
            }
        }
        // A copy: what is written here must not end up in the restored data, or an entry that is cleared later comes back
        // with every save. The restored data only holds the accessories which were not seen (again) yet.
        const accessoryData = { ...this.restoredAccessories };
        for (const [uuid, controllerData] of Object.entries(accessories)) {
            const entries = Object.entries(controllerData);
            if (entries.length > 0) {
                accessoryData[uuid] = entries.map(([id, data]) => ({
                    type: id,
                    controllerData: data,
                }));
            }
        }
        const store = HAPStorage.records();
        const key = ControllerStorage.persistKey(username);
        if (Object.keys(accessoryData).length > 0) {
            const saved = {
                accessories: accessoryData,
            };
            if (hksvDebug.enabled) {
                // Only build the per-accessory controller-id map when the namespace is enabled,
                // since the file is built at the end of every turn that changed the storage.
                hksvDebug('save write %s accs=%j ctrlsPerAcc=%j', key, Object.keys(accessoryData), Object.fromEntries(Object.entries(accessoryData).map(([acc, entries]) => [
                    acc,
                    entries.map(e => e.type),
                ])));
            }
            this.fileCreated = true;
            return store.setItem(key, saved);
        }
        if (this.fileCreated) {
            hksvDebug('save remove %s (no controller data left)', key);
            this.fileCreated = false;
            return store.removeItem(key);
        }
        return store.settled(key);
    }
    /**
     * Retires the storage of an accessory whose data was removed from disk. Its controllers still report their state changes to it, and any save it
     * made would write the removed file again: the username is cleared, which makes every later change stop at the mark, a linked storage's through this
     * one among them, and a save due at the end of the turn is dropped as it runs.
     *
     * @private
     */
    retire() {
        this.retired = true;
        this.username = undefined;
    }
    static persistKey(username) {
        return util.format('ControllerStorage.%s.json', username.replace(/:/g, '').toUpperCase());
    }
    /**
     * Removes a username's controller file in the background.
     * @param username - The publishing username.
     * @returns The store's promise for the removal.
     */
    static remove(username) {
        return HAPStorage.records().removeItem(ControllerStorage.persistKey(username));
    }
}
//# sourceMappingURL=ControllerStorage.js.map