import { EventEmitter } from 'node:events';
import { Accessory, AccessoryEventTypes, Categories } from '../../hap-nodejs/dist/index.js';
/**
 * The events a plugin can listen for on a {@link PlatformAccessory}.
 *
 * This is a `const enum`. A plugin built with plain `tsc` gets the value written into its code at
 * compile time. A plugin built with `isolatedModules` or `verbatimModuleSyntax` (esbuild, tsx, swc,
 * Vite) can not use it: TypeScript reports TS2748 ("Cannot access ambient const enums"). Write the text
 * value instead, which is typed the same: `accessory.on('identify', ...)`.
 * It stays a `const enum` for now: as a normal enum, every plugin built with plain `tsc` would start
 * to import the `homebridge` package at run time.
 */
// eslint-disable-next-line no-restricted-syntax
export var PlatformAccessoryEvent;
(function (PlatformAccessoryEvent) {
    PlatformAccessoryEvent["IDENTIFY"] = "identify";
})(PlatformAccessoryEvent || (PlatformAccessoryEvent = {}));
// eslint-disable-next-line ts/no-unsafe-declaration-merging
export class PlatformAccessory extends EventEmitter {
    // somewhat ugly way to inject custom Accessory object, while not changing the publicly exposed constructor signature
    static injectedAccessory;
    _associatedPlugin; // present as soon as it is registered
    _associatedPlatform; // not present for external accessories
    _associatedHAPAccessory;
    // ---------------- HAP Accessory mirror ----------------
    /**
     * The name of the accessory. Change it with {@link updateDisplayName}.
     *
     * For an external accessory HAP-NodeJS may add a few characters to its own
     * copy of the name when the accessory is published (to keep names on the
     * network unique). This property keeps the text the plugin gave.
     */
    displayName;
    UUID;
    category;
    services = [];
    // ------------------------------------------------------
    /**
     * This is a way for Plugin developers to store custom data with their accessory
     */
    context = {}; // providing something to store
    constructor(displayName, uuid, category) {
        super();
        this._associatedHAPAccessory = PlatformAccessory.injectedAccessory
            ? PlatformAccessory.injectedAccessory
            : new Accessory(displayName, uuid);
        if (category) {
            this._associatedHAPAccessory.category = category;
        }
        this.displayName = this._associatedHAPAccessory.displayName;
        this.UUID = this._associatedHAPAccessory.UUID;
        this.category = category || Categories.OTHER;
        this.services = this._associatedHAPAccessory.services;
        // forward identify event
        this._associatedHAPAccessory.on(AccessoryEventTypes.IDENTIFY, (paired, callback) => {
            // empty callback for backwards compatibility
            this.emit("identify" /* PlatformAccessoryEvent.IDENTIFY */, paired, () => { });
            callback();
        });
    }
    /**
     * Change the display name of the accessory, here and on the HAP accessory.
     * An empty name is ignored.
     *
     * This does NOT change the `Name` characteristic of the
     * `AccessoryInformation` service; set that yourself when it should follow.
     * The Home app keeps the name it showed when the accessory was added.
     */
    updateDisplayName(name) {
        if (name) {
            this.displayName = name;
            this._associatedHAPAccessory.displayName = name;
        }
    }
    addService(service, ...constructorArgs) {
        // @ts-expect-error: while the HAP-NodeJS interface was refined, the underlying implementation
        //  still only operates on an any[] array. Therefore, do not require any additional checks here
        //  we force the parameter unpack with expecting a ts-error.
        return this._associatedHAPAccessory.addService(service, ...constructorArgs);
    }
    removeService(service) {
        this._associatedHAPAccessory.removeService(service);
    }
    getService(name) {
        return this._associatedHAPAccessory.getService(name);
    }
    getServiceById(uuid, subType) {
        return this._associatedHAPAccessory.getServiceById(uuid, subType);
    }
    /**
     * Configures a new controller for the given accessory.
     * See {@link https://developers.homebridge.io/hap-nodejs/classes/Accessory.html#configurecontroller | Accessory.configureController}.
     *
     * @param controller
     */
    configureController(controller) {
        this._associatedHAPAccessory.configureController(controller);
    }
    /**
     * Removes a configured controller from the given accessory.
     * See {@link https://developers.homebridge.io/hap-nodejs/classes/Accessory.html#removecontroller | Accessory.removeController}.
     *
     * @param controller
     */
    removeController(controller) {
        this._associatedHAPAccessory.removeController(controller);
    }
    /**
     * Replaces a camera's configured controller with another while Homebridge runs, for a camera whose options changed.
     * See {@link https://developers.homebridge.io/hap-nodejs/classes/Accessory.html#replacecontroller | Accessory.replaceController}.
     *
     * @param controller
     * @param replacement
     */
    replaceController(controller, replacement) {
        this._associatedHAPAccessory.replaceController(controller, replacement);
    }
    /**
     * For Homebridge itself, not for plugins.
     *
     * Note the side effect: the `displayName` of the platform accessory is
     * copied onto the HAP accessory first, so a name a plugin assigned straight
     * to `displayName` is what gets saved.
     *
     * @private
     */
    static serialize(accessory) {
        if (!accessory._associatedPlugin) {
            throw new Error(`Cannot serialize accessory '${accessory.displayName}' - missing associated plugin`);
        }
        if (!accessory._associatedPlatform) {
            throw new Error(`Cannot serialize accessory '${accessory.displayName}' - missing associated platform`);
        }
        accessory._associatedHAPAccessory.displayName = accessory.displayName;
        return {
            plugin: accessory._associatedPlugin,
            platform: accessory._associatedPlatform,
            context: accessory.context,
            ...Accessory.serialize(accessory._associatedHAPAccessory),
        };
    }
    static deserialize(json) {
        const accessory = Accessory.deserialize(json);
        PlatformAccessory.injectedAccessory = accessory;
        const platformAccessory = new PlatformAccessory(accessory.displayName, accessory.UUID);
        PlatformAccessory.injectedAccessory = undefined;
        platformAccessory._associatedPlugin = json.plugin;
        platformAccessory._associatedPlatform = json.platform;
        platformAccessory.context = json.context;
        platformAccessory.category = json.category;
        return platformAccessory;
    }
}
//# sourceMappingURL=platformAccessory.js.map